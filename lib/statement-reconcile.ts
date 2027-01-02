import {
  answerTelegramCallback,
  editTelegramMessage,
  removeTelegramInlineKeyboard,
  sendTelegramMessage,
  type InlineKeyboardButton,
  type InlineKeyboardMarkup,
} from "./telegram";
import {
  DocumentTooLargeError,
  MAX_DOCUMENT_BYTES,
  downloadTelegramDocument,
} from "./telegram-files";
import {
  addTransactionsBatch,
  findExistingTransactionIds,
  getSingaporeDateString,
  listTransactionsBetween,
  markUpdateCompleted,
  parseSingaporeTimestamp,
  updateTransaction,
  type FinanceTransaction,
  type TransactionInput,
} from "./finance";
import { convertCurrencyToSgd } from "./currency";
import {
  loadStatementReconcileState,
  saveStatementReconcileState,
  updateStatementReconcileState,
  type UndoPayload,
} from "./pending-actions";
import { registerUndoAction } from "./undo";
import { reportError } from "./report-error";
import { maskSensitiveFinancialData } from "./security";
import {
  checkStatementTotals,
  ledgerWindow,
  SAME_MERCHANT_SCORE,
  merchantSimilarity,
  reconcileStatement,
  type LedgerRow,
  type ReconcileResult,
  type TotalsStatus,
} from "./statement-match";
import {
  StatementTooLongError,
  isEncryptedPdf,
  looksLikePdf,
  readStatementPdf,
  type StatementRead,
  type StatementReadResult,
} from "./statement-reader";

export const RECONCILE_ACTION = "recon";
/** Listed rows each get a button, and the whole message must fit one Telegram message. */
export const MAX_MISSING_LISTED = 25;
export const MAX_MISMATCH_LISTED = 10;
/** Telegram allows 4096 characters; an edit cannot be split across messages. */
export const MAX_MESSAGE_LENGTH = 3900;

const STORED_DESCRIPTION_LENGTH = 80;
const SHOWN_DESCRIPTION_LENGTH = 30;
const BUTTONS_PER_ROW = 5;
const MISMATCH_LABELS = "ABCDEFGHIJ";
const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

export interface MissingItem {
  date: string;
  description: string;
  amount: number;
  direction: "out" | "in";
  category: string;
  done?: boolean;
}

export interface MismatchItem {
  date: string;
  description: string;
  statementAmount: number;
  transactionId: string;
  ledgerAmount: number;
  ledgerCurrency: string;
  done?: boolean;
}

/** What one reconcile found. Saved so the buttons still work on another server instance. */
export interface ReconcileState {
  account: string;
  currency: string;
  periodStart: string;
  periodEnd: string;
  read: number;
  matched: number;
  /** Matched pairs whose names do not look alike: right amount and date, but weaker proof. */
  amountOnly: number;
  internal: number;
  ledgerOnly: number;
  missingTotal: number;
  mismatchTotal: number;
  totals: TotalsStatus;
  totalsDifference: number;
  missing: MissingItem[];
  mismatched: MismatchItem[];
  closed?: boolean;
}

export interface ReconcileDeps {
  send(chatId: number, text: string, keyboard?: InlineKeyboardMarkup): Promise<void>;
  edit(
    chatId: number,
    messageId: number,
    text: string,
    keyboard?: InlineKeyboardMarkup
  ): Promise<void>;
  removeKeyboard(chatId: number, messageId: number): Promise<void>;
  answer(callbackId: string, text?: string): Promise<void>;
  downloadPdf(fileId: string): Promise<Uint8Array>;
  readStatement(data: Uint8Array): Promise<StatementReadResult>;
  /** Active ledger rows in the date range. Must throw when the ledger cannot be read. */
  loadLedger(from: string, to: string): Promise<LedgerRow[]>;
  /** The amount in the statement's currency, or undefined when no real rate is known. */
  convert(amount: number, from: string, to: string): Promise<number | undefined>;
  saveState(userId: number, state: ReconcileState): Promise<string>;
  loadState(token: string, userId: number): Promise<ReconcileState | null>;
  updateState(token: string, userId: number, state: ReconcileState): Promise<void>;
  /** Which of these ledger ids already exist. Must throw when the ledger cannot be read. */
  existingIds(ids: string[]): Promise<Set<string>>;
  addRows(rows: TransactionInput[]): Promise<void>;
  setAmount(transactionId: string, amount: number, currency: string): Promise<boolean>;
  registerUndo(userId: number, action: UndoPayload): Promise<void>;
  markCompleted(updateId: number, status: string): Promise<void>;
  report(event: string, error: unknown): Promise<void>;
}

export function isPdfDocument(document: { mime_type?: string; file_name?: string }): boolean {
  return (
    document.mime_type === "application/pdf" ||
    (document.file_name ?? "").toLowerCase().endsWith(".pdf")
  );
}

/**
 * The ledger id for a row added from a statement. It is fixed by the list and the row's
 * place in it, so a second tap finds the first tap's row instead of adding another.
 */
export function statementRowId(token: string, index: number): string {
  return `txn_stmt_${token}_${index}`;
}

function cleanText(text: string): string {
  const cleaned = maskSensitiveFinancialData(text)
    .replace(/\s+/g, " ")
    .trim()
    // The sheet would run bank text that starts like a formula, so drop those characters.
    .replace(/^[=+\-@\s]+/, "");
  return cleaned.slice(0, STORED_DESCRIPTION_LENGTH) || "Unknown";
}

export function buildReconcileState(
  statement: StatementRead,
  result: ReconcileResult
): ReconcileState {
  const totals = checkStatementTotals({
    accountType: statement.accountType,
    openingBalance: statement.openingBalance,
    closingBalance: statement.closingBalance,
    rows: statement.rows,
  });

  return {
    account: cleanText(statement.account),
    currency: statement.currency,
    periodStart: statement.periodStart,
    periodEnd: statement.periodEnd,
    read: statement.rows.length,
    matched: result.matched.length,
    amountOnly: result.matched.filter(
      (pair) =>
        merchantSimilarity(pair.statement.description, pair.ledger.description) <
        SAME_MERCHANT_SCORE
    ).length,
    internal: result.internal.length,
    ledgerOnly: result.ledgerOnly.length,
    missingTotal: result.missing.length,
    mismatchTotal: result.mismatched.length,
    totals: totals.status,
    totalsDifference: totals.difference,
    missing: result.missing.slice(0, MAX_MISSING_LISTED).map((row) => ({
      date: row.date,
      description: cleanText(row.description),
      amount: row.amount,
      direction: row.direction,
      category: row.category.trim() || "Other",
    })),
    mismatched: result.mismatched.slice(0, MAX_MISMATCH_LISTED).map((pair) => ({
      date: pair.statement.date,
      description: cleanText(pair.statement.description),
      statementAmount: pair.statement.amount,
      transactionId: pair.ledger.transactionId,
      ledgerAmount: pair.ledger.amount,
      ledgerCurrency: pair.ledger.currency.toUpperCase(),
    })),
  };
}

function money(amount: number, currency: string): string {
  const fixed = amount.toFixed(2);
  const code = currency.toUpperCase();
  return code === "SGD" ? `$${fixed}` : `${code} ${fixed}`;
}

function shortDate(date: string): string {
  const [, month, day] = date.split("-");
  return `${day} ${MONTHS[Number(month) - 1] ?? "?"}`;
}

function longDate(date: string): string {
  const [year, month, day] = date.split("-");
  return `${Number(day)} ${MONTHS[Number(month) - 1] ?? "?"} ${year}`;
}

function count(n: number, one: string, many: string): string {
  return `${n} ${n === 1 ? one : many}`;
}

function shown(description: string): string {
  return description.length > SHOWN_DESCRIPTION_LENGTH
    ? `${description.slice(0, SHOWN_DESCRIPTION_LENGTH - 1)}…`
    : description;
}

/** The whole reconcile as one plain-text message. Plain, because bank text is not ours to trust. */
export function formatReconcileMessage(state: ReconcileState): string {
  const lines: string[] = [
    `📄 ${state.account}`,
    `${longDate(state.periodStart)} to ${longDate(state.periodEnd)}`,
    "",
    `${count(state.read, "row", "rows")} read`,
    state.amountOnly > 0
      ? `• ${state.matched} already in your ledger (${state.amountOnly} matched on amount and date only, the names differ)`
      : `• ${state.matched} already in your ledger`,
  ];

  if (state.internal > 0) {
    lines.push(`• ${state.internal} skipped as transfers, card payments or top-ups`);
  }
  if (state.missingTotal > 0) {
    lines.push(`• ${state.missingTotal} not in your ledger`);
  }
  if (state.mismatchTotal > 0) {
    lines.push(`• ${state.mismatchTotal} with a different amount`);
  }

  lines.push("");
  if (state.totals === "ok") {
    lines.push("✅ The rows I read add up to the statement's closing balance.");
  } else if (state.totals === "off") {
    lines.push(
      `⚠️ The rows I read are ${money(Math.abs(state.totalsDifference), state.currency)} off the statement's closing balance, so I may have misread or skipped a row.`
    );
  } else {
    lines.push("ℹ️ This statement gave me no closing balance to check my reading against.");
  }

  if (state.missingTotal === 0 && state.mismatchTotal === 0) {
    lines.push("✅ Every row on this statement is in your ledger.");
  }

  if (state.missing.length > 0) {
    lines.push("", "Not in your ledger:");
    state.missing.forEach((item, index) => {
      const label = item.done ? "✅" : `${index + 1}.`;
      const sign = item.direction === "in" ? "+" : "";
      lines.push(
        `${label} ${shortDate(item.date)} · ${shown(item.description)} · ${sign}${money(item.amount, state.currency)} · ${item.category}`
      );
    });
    const hidden = state.missingTotal - state.missing.length;
    if (hidden > 0) {
      lines.push(`…and ${hidden} more. Add these, then send the statement again.`);
    }
  }

  if (state.mismatched.length > 0) {
    lines.push("", "Different amount:");
    state.mismatched.forEach((item, index) => {
      const statementAmount = money(item.statementAmount, state.currency);
      lines.push(
        item.done
          ? `✅ ${shortDate(item.date)} · ${shown(item.description)} · ledger changed to ${statementAmount}`
          : `${MISMATCH_LABELS[index]}. ${shortDate(item.date)} · ${shown(item.description)} · statement ${statementAmount}, ledger ${money(item.ledgerAmount, item.ledgerCurrency)}`
      );
    });
    const hidden = state.mismatchTotal - state.mismatched.length;
    if (hidden > 0) {
      lines.push(`…and ${hidden} more. Fix these, then send the statement again.`);
    }
  }

  if (!state.closed) {
    const canAdd = state.missing.some((item) => !item.done);
    const canFix = state.mismatched.some((item) => !item.done);
    if (canAdd || canFix) lines.push("");
    if (canAdd) lines.push("Tap ➕ to add a row as the statement shows it.");
    if (canFix) lines.push("Tap ✏️ to change the ledger row to the statement's amount.");
  }

  if (state.ledgerOnly > 0) {
    lines.push(
      "",
      `${count(state.ledgerOnly, "ledger row", "ledger rows")} from this period ${state.ledgerOnly === 1 ? "is" : "are"} not on this statement. That is normal for anything paid from another account.`
    );
  }

  return lines.join("\n").slice(0, MAX_MESSAGE_LENGTH);
}

function chunk<T>(items: T[], size: number): T[][] {
  const rows: T[][] = [];
  for (let i = 0; i < items.length; i += size) {
    rows.push(items.slice(i, i + size));
  }
  return rows;
}

/** One button per open row, or no keyboard once nothing is left to do. */
export function buildReconcileKeyboard(
  token: string,
  state: ReconcileState
): InlineKeyboardMarkup | undefined {
  if (state.closed) return undefined;

  const addButtons: InlineKeyboardButton[] = [];
  state.missing.forEach((item, index) => {
    if (!item.done) {
      addButtons.push({
        text: `➕ ${index + 1}`,
        callback_data: `${RECONCILE_ACTION}:${token}:a:${index}`,
      });
    }
  });

  const fixButtons: InlineKeyboardButton[] = [];
  state.mismatched.forEach((item, index) => {
    if (!item.done) {
      fixButtons.push({
        text: `✏️ ${MISMATCH_LABELS[index]}`,
        callback_data: `${RECONCILE_ACTION}:${token}:f:${index}`,
      });
    }
  });

  if (addButtons.length === 0 && fixButtons.length === 0) return undefined;

  const lastRow: InlineKeyboardButton[] = [];
  if (addButtons.length > 1) {
    lastRow.push({
      text: `➕ Add all ${addButtons.length}`,
      callback_data: `${RECONCILE_ACTION}:${token}:all`,
    });
  }
  lastRow.push({ text: "Done", callback_data: `${RECONCILE_ACTION}:${token}:x` });

  return {
    inline_keyboard: [
      ...chunk(addButtons, BUTTONS_PER_ROW),
      ...chunk(fixButtons, BUTTONS_PER_ROW),
      lastRow,
    ],
  };
}

export type ReconcileOp =
  | { token: string; op: "add"; index: number }
  | { token: string; op: "fix"; index: number }
  | { token: string; op: "all" }
  | { token: string; op: "close" };

export function parseReconcileCallback(data: string): ReconcileOp | null {
  const parts = data.split(":");
  if (parts[0] !== RECONCILE_ACTION) return null;

  const token = parts[1] ?? "";
  if (!/^[a-f0-9]{16}$/.test(token)) return null;

  if (parts.length === 3 && parts[2] === "all") return { token, op: "all" };
  if (parts.length === 3 && parts[2] === "x") return { token, op: "close" };
  if (
    parts.length === 4 &&
    (parts[2] === "a" || parts[2] === "f") &&
    /^\d{1,2}$/.test(parts[3])
  ) {
    return { token, op: parts[2] === "a" ? "add" : "fix", index: Number(parts[3]) };
  }

  return null;
}

/** Ledger rows in the shape the matcher wants. Rows with no readable date or amount are left out. */
export function toLedgerRows(transactions: FinanceTransaction[]): LedgerRow[] {
  const rows: LedgerRow[] = [];

  for (const txn of transactions) {
    const type = txn.type.trim().toLowerCase();
    if (type !== "income" && type !== "expense") continue;

    const amount = parseFloat(txn.amount.replace(/,/g, ""));
    if (!Number.isFinite(amount) || amount <= 0) continue;

    const date = parseSingaporeTimestamp(txn.timestamp);
    if (!date) continue;

    rows.push({
      transactionId: txn.transactionId,
      date: getSingaporeDateString(date),
      type,
      amount,
      currency: (txn.currency || "SGD").toUpperCase(),
      description: txn.description,
    });
  }

  return rows;
}

async function withConvertedAmounts(
  ledger: LedgerRow[],
  statementCurrency: string,
  deps: ReconcileDeps
): Promise<LedgerRow[]> {
  const target = statementCurrency.toUpperCase();
  const prepared: LedgerRow[] = [];

  for (const row of ledger) {
    if (row.currency.toUpperCase() === target) {
      prepared.push(row);
      continue;
    }
    let convertedAmount: number | undefined;
    try {
      convertedAmount = await deps.convert(row.amount, row.currency, target);
    } catch {
      // No rate means this row simply cannot match by amount.
      convertedAmount = undefined;
    }
    prepared.push({ ...row, convertedAmount });
  }

  return prepared;
}

/** Reads a statement PDF the owner sent and reports how it compares with the ledger. */
export async function handleStatementPdf(
  input: {
    chatId: number;
    userId: number;
    fileId: string;
    fileSize?: number;
    updateId: number;
  },
  deps: ReconcileDeps
): Promise<void> {
  const { chatId, userId, updateId } = input;

  const stop = async (text: string, status: string): Promise<void> => {
    await deps.send(chatId, text);
    await deps.markCompleted(updateId, status);
  };

  if (input.fileSize !== undefined && input.fileSize > MAX_DOCUMENT_BYTES) {
    return stop(new DocumentTooLargeError().message, "statement_too_large");
  }

  await deps.send(chatId, "📄 Reading your statement. This can take up to a minute.");

  let data: Uint8Array;
  try {
    data = await deps.downloadPdf(input.fileId);
  } catch (error) {
    if (error instanceof DocumentTooLargeError) {
      return stop(error.message, "statement_too_large");
    }
    await deps.report("statement.download_failed", error);
    return stop(
      "⚠️ I couldn't download that file from Telegram. Please send it again.",
      "statement_download_error"
    );
  }

  if (!looksLikePdf(data)) {
    return stop(
      "That file isn't a PDF I can read. Send the statement as a PDF file.",
      "statement_not_pdf"
    );
  }

  if (isEncryptedPdf(data)) {
    return stop(
      "🔒 That PDF is password protected, so I can't open it. Open it yourself, print it to a new PDF without the password, and send me that copy.",
      "statement_encrypted"
    );
  }

  let read: StatementReadResult;
  try {
    read = await deps.readStatement(data);
  } catch (error) {
    if (error instanceof StatementTooLongError) {
      return stop(
        "That statement has too many rows for me to read in one go. Send it a few pages at a time.",
        "statement_too_long"
      );
    }
    await deps.report("statement.read_failed", error);
    return stop(
      "⚠️ I couldn't read that statement. Nothing was changed in your ledger. Please try again.",
      "statement_read_error"
    );
  }

  if (read.kind === "not_statement") {
    return stop(
      `That doesn't look like a bank or card statement. ${read.message}`,
      "statement_not_statement"
    );
  }

  const statement = read.statement;
  if (statement.rows.length === 0) {
    return stop("I found no transactions on that statement.", "statement_empty");
  }

  const window = ledgerWindow(statement.periodStart, statement.periodEnd);

  let ledger: LedgerRow[];
  try {
    ledger = await deps.loadLedger(window.from, window.to);
  } catch (error) {
    // An unreadable ledger must never be reported as "every row is missing".
    await deps.report("statement.ledger_unreadable", error);
    return stop(
      "⚠️ I read the statement but couldn't read your ledger, so I can't compare them. Nothing was changed. Please try again in a minute.",
      "statement_ledger_unreadable"
    );
  }

  const result = reconcileStatement({
    rows: statement.rows,
    ledger: await withConvertedAmounts(ledger, statement.currency, deps),
    currency: statement.currency,
    periodStart: statement.periodStart,
    periodEnd: statement.periodEnd,
  });

  const state = buildReconcileState(statement, result);
  const text = formatReconcileMessage(state);

  if (state.missing.length === 0 && state.mismatched.length === 0) {
    await deps.send(chatId, text);
    await deps.markCompleted(updateId, "statement_clean");
    return;
  }

  const token = await deps.saveState(userId, state);
  await deps.send(chatId, text, buildReconcileKeyboard(token, state));
  await deps.markCompleted(updateId, "statement_reconciled");
}

/**
 * Adds the listed rows that are not in the ledger yet, and returns how many were added.
 * The ledger is checked first, so a repeated tap or a lost "done" mark cannot add a row twice.
 */
async function addMissingRows(
  token: string,
  indexes: number[],
  state: ReconcileState,
  userId: number,
  deps: ReconcileDeps
): Promise<number> {
  const existing = await deps.existingIds(indexes.map((index) => statementRowId(token, index)));
  const fresh = indexes.filter((index) => !existing.has(statementRowId(token, index)));

  if (fresh.length > 0) {
    await deps.addRows(
      fresh.map((index) => {
        const item = state.missing[index];
        return {
          type: item.direction === "out" ? "expense" : "income",
          amount: item.amount,
          currency: state.currency,
          category: item.category,
          description: item.description,
          transactionDate: item.date,
          transactionId: statementRowId(token, index),
        };
      })
    );
  }

  for (const index of indexes) {
    state.missing[index].done = true;
  }
  await deps.updateState(token, userId, state);

  if (fresh.length > 0) {
    const ids = fresh.map((index) => statementRowId(token, index));
    const first = state.missing[fresh[0]];
    const action: UndoPayload =
      fresh.length === 1
        ? {
            type: "finance_transaction_created",
            description: `${first.description} (${money(first.amount, state.currency)})`,
            data: { transactionId: ids[0] },
          }
        : {
            type: "finance_batch_created",
            description: `${fresh.length} rows from a statement`,
            data: { transactionIds: JSON.stringify(ids) },
          };
    try {
      await deps.registerUndo(userId, action);
    } catch (error) {
      // The rows are in the ledger either way; only the /undo shortcut is lost.
      await deps.report("statement.undo_register_failed", error);
    }
  }

  return fresh.length;
}

async function applyReconcileOp(
  parsed: ReconcileOp,
  state: ReconcileState,
  userId: number,
  deps: ReconcileDeps
): Promise<{ toast: string; changed: boolean }> {
  if (parsed.op === "close") {
    state.closed = true;
    await deps.updateState(parsed.token, userId, state);
    return { toast: "Closed. Send the statement again any time.", changed: true };
  }

  if (parsed.op === "all") {
    const open = state.missing.flatMap((item, index) => (item.done ? [] : [index]));
    if (open.length === 0) return { toast: "Nothing left to add.", changed: false };

    const added = await addMissingRows(parsed.token, open, state, userId, deps);
    return {
      toast: `Added ${count(added, "row", "rows")}. /undo within 10 minutes removes them.`,
      changed: true,
    };
  }

  if (parsed.op === "add") {
    const item = state.missing[parsed.index];
    if (!item) return { toast: "That row is no longer on the list.", changed: false };
    if (item.done) return { toast: "Already added.", changed: false };

    const added = await addMissingRows(parsed.token, [parsed.index], state, userId, deps);
    return {
      toast:
        added === 0
          ? "Already in your ledger."
          : `Added ${shown(item.description)} ${money(item.amount, state.currency)}.`,
      changed: true,
    };
  }

  const item = state.mismatched[parsed.index];
  if (!item) return { toast: "That row is no longer on the list.", changed: false };
  if (item.done) return { toast: "Already changed.", changed: false };

  const updated = await deps.setAmount(item.transactionId, item.statementAmount, state.currency);
  if (!updated) {
    return { toast: "I couldn't find that ledger row. It may have been deleted.", changed: false };
  }

  item.done = true;
  await deps.updateState(parsed.token, userId, state);

  try {
    await deps.registerUndo(userId, {
      type: "finance_transaction_updated",
      description: `${item.description} amount`,
      data: {
        transactionId: item.transactionId,
        previous: JSON.stringify({ amount: item.ledgerAmount, currency: item.ledgerCurrency }),
      },
    });
  } catch (error) {
    await deps.report("statement.undo_register_failed", error);
  }

  return {
    toast: `Ledger changed to ${money(item.statementAmount, state.currency)}. /undo within 10 minutes reverts it.`,
    changed: true,
  };
}

/** Lists being worked on in this server instance, so two quick taps do not run side by side. */
const listsInFlight = new Set<string>();

/** Handles a tap on one of the reconcile message's buttons. */
export async function handleReconcileCallback(
  input: {
    callbackId: string;
    callbackData: string;
    userId: number;
    chatId: number;
    messageId: number;
    updateId: number;
  },
  deps: ReconcileDeps
): Promise<void> {
  // Telegram drops a callback answer that arrives late; that must not fail the tap itself.
  const answer = async (text: string): Promise<void> => {
    try {
      await deps.answer(input.callbackId, text);
    } catch {}
  };

  const parsed = parseReconcileCallback(input.callbackData);
  if (!parsed) {
    await answer("Unknown or expired action.");
    await deps.markCompleted(input.updateId, "statement_recon_invalid");
    return;
  }

  if (listsInFlight.has(parsed.token)) {
    await answer("Still working on your last tap. Try again in a moment.");
    await deps.markCompleted(input.updateId, "statement_recon_busy");
    return;
  }

  listsInFlight.add(parsed.token);
  try {
    const state = await deps.loadState(parsed.token, input.userId);
    if (!state) {
      await answer("This list has expired. Send the statement again.");
      try {
        await deps.removeKeyboard(input.chatId, input.messageId);
      } catch {}
      await deps.markCompleted(input.updateId, "statement_recon_expired");
      return;
    }

    const outcome = await applyReconcileOp(parsed, state, input.userId, deps);
    await answer(outcome.toast);

    if (outcome.changed) {
      try {
        await deps.edit(
          input.chatId,
          input.messageId,
          formatReconcileMessage(state),
          buildReconcileKeyboard(parsed.token, state)
        );
      } catch (error) {
        // The ledger change is already saved; a stale message is only cosmetic.
        await deps.report("statement.message_edit_failed", error);
      }
    }

    await deps.markCompleted(input.updateId, `statement_recon_${parsed.op}`);
  } catch (error) {
    // Rows carry fixed ids, so a second tap after a failure cannot add anything twice.
    await answer("Something went wrong. It is safe to tap again.");
    throw error;
  } finally {
    listsInFlight.delete(parsed.token);
  }
}

export function createDefaultReconcileDeps(): ReconcileDeps {
  return {
    send: (chatId, text, keyboard) => sendTelegramMessage(chatId, text, keyboard, null),
    edit: (chatId, messageId, text, keyboard) =>
      editTelegramMessage(chatId, messageId, text, keyboard, null),
    removeKeyboard: removeTelegramInlineKeyboard,
    answer: answerTelegramCallback,
    downloadPdf: downloadTelegramDocument,
    readStatement: readStatementPdf,
    loadLedger: async (from, to) => toLedgerRows(await listTransactionsBetween(from, to)),
    convert: async (amount, from, to) => {
      if (to.toUpperCase() !== "SGD") return undefined;
      const result = await convertCurrencyToSgd(amount, from);
      // An unknown currency comes back at a made-up 1:1 rate, which is worse than no rate.
      return result.isEstimated && result.rate === 1 ? undefined : result.sgdAmount;
    },
    saveState: (userId, state) => saveStatementReconcileState({ userId, payload: state }),
    loadState: (token, userId) => loadStatementReconcileState<ReconcileState>(token, userId),
    updateState: async (token, userId, state) => {
      await updateStatementReconcileState(token, userId, state);
    },
    existingIds: findExistingTransactionIds,
    addRows: async (rows) => {
      await addTransactionsBatch(rows);
    },
    setAmount: async (transactionId, amount, currency) =>
      (await updateTransaction(transactionId, { amount, currency })) !== null,
    registerUndo: async (userId, action) => {
      await registerUndoAction(userId, action);
    },
    markCompleted: markUpdateCompleted,
    report: (event, error) => reportError(event, error),
  };
}
