/**
 * Nightly safety net for payment emails: retries the unfinished ones from the last few days,
 * then sends the owner one message listing whatever still could not be logged.
 */

import {
  EMAIL_ID_PREFIX,
  MAX_EMAIL_ATTEMPTS,
  SWEEP_WINDOW_DAYS,
  decideClaim,
  needsOwnerReview,
  type ExternalRecord,
} from "./email-claims";
import { getExternalRecords, markExternalIdAlerted } from "./finance";
import { getGmailClient } from "./google";
import { listPaymentEmailIds, syncEmailTransactions } from "./paylah-sync";
import { sendTelegramMessage } from "./telegram";

export interface SweepEmailMeta {
  messageId: string;
  from: string;
  subject: string;
  date: string;
}

export interface SweepKeyboard {
  inline_keyboard: Array<Array<{ text: string; callback_data: string }>>;
}

export interface SweepDeps {
  /** Payment emails from the last SWEEP_WINDOW_DAYS days, newest first. */
  listMessageIds(): Promise<string[]>;
  /** Keyed by "gmail_<messageId>". */
  getRecords(): Promise<Map<string, ExternalRecord>>;
  syncMessages(messageIds: string[]): Promise<{ logged: number }>;
  getMessageMeta(messageId: string): Promise<SweepEmailMeta>;
  markAlerted(externalId: string): Promise<void>;
  sendAlert(text: string, keyboard: SweepKeyboard): Promise<void>;
  now(): number;
}

export interface SweepResult {
  scanned: number;
  attempted: number;
  logged: number;
  alerted: number;
  /** Listed emails that still need an attempt now that the sweep has finished. */
  unresolved: number;
  timedOut: boolean;
}

/** Emails in a batch run in parallel, so a small batch eases the load on the Sheets read quota. */
export const SWEEP_BATCH_SIZE = 3;
/** Checked before each batch, so the route's maxDuration (120s) leaves room for the last one and the alert. */
export const SWEEP_BUDGET_MS = 60_000;
export const SWEEP_ALERT_LIMIT = 10;
export const SWEEP_LIST_LIMIT = 200;

export const SWEEP_DISMISS_ACTION = "sweep_dismiss";
const DISMISS_PATTERN = new RegExp(`^${SWEEP_DISMISS_ACTION}:([0-9a-f]{8,32})$`, "i");

export async function runReceiptSweep(
  deps: SweepDeps,
  options?: { budgetMs?: number; batchSize?: number }
): Promise<SweepResult> {
  const budgetMs = options?.budgetMs ?? SWEEP_BUDGET_MS;
  const batchSize = options?.batchSize ?? SWEEP_BATCH_SIZE;

  const start = deps.now();
  const ids = await deps.listMessageIds();
  let attempted = 0;
  let logged = 0;
  let timedOut = false;

  // One round per allowed attempt, so an email that keeps failing is settled within a single run.
  for (let round = 0; round < MAX_EMAIL_ATTEMPTS && !timedOut; round++) {
    const records = await deps.getRecords();
    const pending = ids.filter(
      (id) => decideClaim(records.get(EMAIL_ID_PREFIX + id), deps.now()).claim
    );
    if (pending.length === 0) break;

    for (let i = 0; i < pending.length; i += batchSize) {
      if (deps.now() - start > budgetMs) {
        timedOut = true;
        break;
      }
      const batch = pending.slice(i, i + batchSize);
      const result = await deps.syncMessages(batch);
      logged += result.logged;
      attempted += batch.length;
    }
  }

  const records = await deps.getRecords();
  const unresolved = ids.filter(
    (id) => decideClaim(records.get(EMAIL_ID_PREFIX + id), deps.now()).claim
  ).length;

  // Taken from the sheet, not from `ids`, so an email that has left Gmail's list is still reported.
  // Oldest first, with unknown start times before all.
  const review = [...records.values()]
    .filter(
      (record) =>
        record.externalId.startsWith(EMAIL_ID_PREFIX) && needsOwnerReview(record, deps.now())
    )
    .sort((a, b) => (a.startedAt ?? 0) - (b.startedAt ?? 0));

  let alerted = 0;
  if (review.length > 0) {
    const metas = await Promise.all(
      review
        .slice(0, SWEEP_ALERT_LIMIT)
        .map((record) => loadMeta(deps, record))
    );
    const { text, keyboard } = formatSweepAlert(metas, review.length);

    // A failed send must propagate before anything is marked, so tomorrow's run reports these again.
    await deps.sendAlert(text, keyboard);
    for (const { messageId } of metas) {
      await deps.markAlerted(EMAIL_ID_PREFIX + messageId);
    }
    alerted = metas.length;
  }

  return { scanned: ids.length, attempted, logged, alerted, unresolved, timedOut };
}

/** Falls back to the record's details, which hold the subject when no amount was found. */
async function loadMeta(deps: SweepDeps, record: ExternalRecord): Promise<SweepEmailMeta> {
  const messageId = record.externalId.slice(EMAIL_ID_PREFIX.length);
  try {
    return await deps.getMessageMeta(messageId);
  } catch (error) {
    console.error("sweep.meta_failed", messageId, error);
    return {
      messageId,
      from: "",
      subject: record.details || "(could not load this email)",
      date: "",
    };
  }
}

/** Plain text: subjects can hold Markdown characters, so send it without a parse mode. */
export function formatSweepAlert(
  items: SweepEmailMeta[],
  total: number
): { text: string; keyboard: SweepKeyboard } {
  const lines = [`⚠️ Payment emails I could not log (${total})`, ""];

  items.forEach(({ from, subject, date }, index) => {
    const details = [from, subject, date].filter((line) => line !== "");
    lines.push(`${index + 1}. ${details.join("\n   ")}`, "");
  });

  if (total > items.length) {
    lines.push(`and ${total - items.length} more, shown after tomorrow's check.`);
  }
  lines.push('To log one, send it as usual, for example "6.57 fairprice".');

  return {
    text: lines.join("\n"),
    keyboard: {
      inline_keyboard: items.map(({ messageId }, index) => [
        {
          text: `${index + 1}: Not a payment`,
          callback_data: `${SWEEP_DISMISS_ACTION}:${messageId}`,
        },
      ]),
    },
  };
}

/** The Gmail message id from a "Not a payment" button, or null if the data is malformed. */
export function parseSweepDismissId(callbackData: string): string | null {
  return DISMISS_PATTERN.exec(callbackData)?.[1] ?? null;
}

/** Formats an email Date header like "1 Jan 2027, 7:42 pm", or "" if it cannot be read. */
function formatEmailDate(header: string): string {
  const date = new Date(header);
  if (Number.isNaN(date.getTime())) return "";
  return date.toLocaleString("en-SG", {
    timeZone: "Asia/Singapore",
    day: "numeric",
    month: "short",
    year: "numeric",
    hour: "numeric",
    minute: "2-digit",
    hour12: true,
  });
}

export function createDefaultSweepDeps(): SweepDeps {
  return {
    listMessageIds: () =>
      listPaymentEmailIds({
        newerThan: `${SWEEP_WINDOW_DAYS}d`,
        maxResults: SWEEP_LIST_LIMIT,
      }),
    getRecords: getExternalRecords,
    syncMessages: (messageIds) => syncEmailTransactions({ messageIds }),
    getMessageMeta: async (messageId) => {
      const response = await getGmailClient().users.messages.get({
        userId: "me",
        id: messageId,
        format: "metadata",
        metadataHeaders: ["From", "Subject", "Date"],
      });
      const headers = response.data.payload?.headers ?? [];
      const getHeader = (name: string) =>
        headers.find((header) => header.name?.toLowerCase() === name)?.value?.trim() ?? "";

      return {
        messageId,
        from: getHeader("from"),
        subject: getHeader("subject") || "(no subject)",
        date: formatEmailDate(getHeader("date")),
      };
    },
    markAlerted: markExternalIdAlerted,
    sendAlert: async (text, keyboard) => {
      const ownerId = Number(process.env.TELEGRAM_ALLOWED_USER_ID);
      if (!ownerId) {
        throw new Error("TELEGRAM_ALLOWED_USER_ID is missing.");
      }
      await sendTelegramMessage(ownerId, text, keyboard, null);
    },
    now: Date.now,
  };
}
