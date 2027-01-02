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
  getTransactionById,
  listTransactionsBetween,
  markUpdateCompleted,
  markUpdateStarted,
  parseSingaporeTimestamp,
  softDeleteDuplicateTransactions,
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
  SAME_MERCHANT_SCORE,
  checkStatementTotals,
  ledgerWindow,
  merchantSimilarity,
  reconcileStatement,
  type LedgerRow,
  type ReconcileResult,
  type StatementRow,
  type TotalsStatus,
} from "./statement-match";
import {
  StatementTooLongError,
  isEncryptedPdf,
  looksLikePdf,
  normaliseCategory,
  readStatementPdf,
  type StatementRead,
  type StatementReadResult,
} from "./statement-reader";

export const RECONCILE_ACTION = "recon";
/** Rows kept in the saved list. Button data carries a two-digit index, so 100 is the ceiling. */
export const MAX_MISSING_STORED = 100;
export const MAX_MISMATCH_STORED = 30;
/** Rows shown at once, each with a button. The next ones surface as these are handled. */
export const MAX_MISSING_SHOWN = 15;
export const MAX_MISMATCH_SHOWN = 5;
export const MAX_AMOUNT_ONLY_SHOWN = 4;
export const MAX_SKIPPED_SHOWN = 4;
/** Telegram allows 4096 characters; an edit cannot be split across messages. */
export const MAX_MESSAGE_LENGTH = 3900;
/** A sheet cell holds 50,000 characters; the saved list must stay well inside that. */
export const MAX_STATE_LENGTH = 45_000;

const STORED_DESCRIPTION_LENGTH = 80;
const BUTTONS_PER_ROW = 5;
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
  direction: "out" | "in";
  category: string;
  transactionId: string;
  ledgerDate: string;
  ledgerDescription: string;
  ledgerAmount: number;
  ledgerCurrency: string;
  done?: boolean;
}

/** A row shown for information only. `other` is the ledger row's name, where there is one. */
export interface NoteRow {
  date: string;
  description: string;
  amount: number;
  other?: string;
}

/** What one reconcile found. Saved so the buttons still work on another server instance. */
export interface ReconcileState {
  account: string;
  currency: string;
  periodStart: string;
  periodEnd: string;
  read: number;
  /** Statement rows the reader could not use. */
  unreadable: number;
  matched: number;
  /** Matched pairs whose names do not look alike: right amount and date, but weaker proof. */
  amountOnly: number;
  internal: number;
  ledgerOnly: number;
  /** Ledger rows in the period's tabs whose date, type or amount could not be read. */
  ledgerUnreadable: number;
  missingTotal: number;
  mismatchTotal: number;
  totals: TotalsStatus;
  totalsDifference: number;
  missing: MissingItem[];
  mismatched: MismatchItem[];
  amountOnlyRows: NoteRow[];
  skippedRows: NoteRow[];
  /** Ledger rows already paired with a statement row, so a later tap cannot pair them again. */
  usedLedgerIds: string[];
  closed?: boolean;
}

/** "already" means the ledger row holds the statement amount already, so nothing was written. */
export type FixOutcome = "updated" | "already" | "gone" | "changed";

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
  loadLedger(from: string, to: string): Promise<{ rows: LedgerRow[]; unreadable: number }>;
  /** The amount in the statement's currency, or undefined when no real rate is known. */
  convert(amount: number, from: string, to: string): Promise<number | undefined>;
  saveState(userId: number, state: ReconcileState): Promise<string>;
  loadState(token: string, userId: number): Promise<ReconcileState | null>;
  updateState(token: string, userId: number, state: ReconcileState): Promise<void>;
  /** Which of these ledger ids already exist. Must throw when the ledger cannot be read. */
  existingIds(ids: string[]): Promise<Set<string>>;
  addRows(rows: TransactionInput[]): Promise<void>;
  /** Removes extra copies of these ids, keeping one of each. Returns how many it removed. */
  removeDuplicates(ids: string[]): Promise<number>;
  /** Sets a ledger row to `next`, but only if it still holds `expected`. */
  fixAmount(
    transactionId: string,
    expected: { amount: number; currency: string },
    next: { amount: number; currency: string }
  ): Promise<FixOutcome>;
  registerUndo(userId: number, action: UndoPayload): Promise<void>;
  markStarted(updateId: number): Promise<void>;
  markCompleted(updateId: number, status: string): Promise<void>;
  report(event: string, error: unknown): Promise<void>;
}

export function isPdfDocument(document: { mime_type?: string; file_name?: string }): boolean {
  return (
    document.mime_type === "application/pdf" ||
    (document.file_name ?? "").toLowerCase().endsWith(".pdf")
  );
}

function ownIdPrefix(token: string): string {
  return `txn_stmt_${token}_`;
}

/**
 * The ledger id for a row added from a statement. It is fixed by the list and the row's
 * place in it, so a second tap finds the first tap's row instead of adding another.
 */
export function statementRowId(token: string, key: number | string): string {
  return `${ownIdPrefix(token)}${key}`;
}

/** Account and reference numbers have no place in the ledger; keep only their last four digits. */
function maskDigitRuns(text: string): string {
  return text.replace(/\d[\d-]{5,}\d/g, (run) => {
    const digits = run.replace(/\D/g, "");
    return digits.length >= 7 ? `****${digits.slice(-4)}` : run;
  });
}

/**
 * True when two descriptions name the same payee. Descriptions with no name words to compare
 * ("NETS", "7-11", "PAYNOW TRANSFER") score nothing on similarity, so the same text counts too.
 */
function namesSamePayee(a: string, b: string): boolean {
  if (merchantSimilarity(a, b) >= SAME_MERCHANT_SCORE) return true;
  const plain = (text: string) => text.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, " ").trim();
  const first = plain(a);
  return first.length > 0 && first === plain(b);
}

function cleanText(text: string): string {
  const cleaned = maskDigitRuns(maskSensitiveFinancialData(text))
    .replace(/\s+/g, " ")
    .trim()
    // The sheet would run bank text that starts like a formula, so drop those characters.
    .replace(/^[=+\-@\s]+/, "");
  return cleaned.slice(0, STORED_DESCRIPTION_LENGTH) || "Unknown";
}

export function buildReconcileState(
  statement: StatementRead,
  result: ReconcileResult,
  ledgerUnreadable = 0
): ReconcileState {
  const totals = checkStatementTotals({
    accountType: statement.accountType,
    openingBalance: statement.openingBalance,
    closingBalance: statement.closingBalance,
    rows: statement.rows,
  });

  const amountOnlyPairs = result.matched.filter(
    (pair) => !namesSamePayee(pair.statement.description, pair.ledger.description)
  );

  const state: ReconcileState = {
    account: cleanText(statement.account),
    currency: statement.currency,
    periodStart: statement.periodStart,
    periodEnd: statement.periodEnd,
    read: statement.rows.length,
    unreadable: statement.unreadableRows,
    matched: result.matched.length,
    amountOnly: amountOnlyPairs.length,
    internal: result.internal.length,
    ledgerOnly: result.ledgerOnly.length,
    ledgerUnreadable,
    missingTotal: result.missing.length,
    mismatchTotal: result.mismatched.length,
    totals: totals.status,
    totalsDifference: totals.difference,
    missing: result.missing.slice(0, MAX_MISSING_STORED).map((row) => ({
      date: row.date,
      description: cleanText(row.description),
      amount: row.amount,
      direction: row.direction,
      category: normaliseCategory(row.category),
    })),
    mismatched: result.mismatched.slice(0, MAX_MISMATCH_STORED).map((pair) => ({
      date: pair.statement.date,
      description: cleanText(pair.statement.description),
      statementAmount: pair.statement.amount,
      direction: pair.statement.direction,
      category: normaliseCategory(pair.statement.category),
      transactionId: pair.ledger.transactionId,
      ledgerDate: pair.ledger.date,
      ledgerDescription: cleanText(pair.ledger.description),
      ledgerAmount: pair.ledger.amount,
      ledgerCurrency: pair.ledger.currency.toUpperCase(),
    })),
    amountOnlyRows: amountOnlyPairs.slice(0, MAX_AMOUNT_ONLY_SHOWN).map((pair) => ({
      date: pair.statement.date,
      description: cleanText(pair.statement.description),
      amount: pair.statement.amount,
      other: cleanText(pair.ledger.description),
    })),
    skippedRows: result.internal.slice(0, MAX_SKIPPED_SHOWN).map((row) => ({
      date: row.date,
      description: cleanText(row.description),
      amount: row.amount,
    })),
    usedLedgerIds: [...result.matched, ...result.mismatched].map(
      (pair) => pair.ledger.transactionId
    ),
  };

  // Drop rows off the end of the lists until the saved copy fits one sheet cell. The totals
  // keep the true counts, so the message still says how many are not listed.
  while (
    JSON.stringify(state).length > MAX_STATE_LENGTH &&
    (state.missing.length > MAX_MISSING_SHOWN || state.mismatched.length > MAX_MISMATCH_SHOWN)
  ) {
    if (state.missing.length > MAX_MISSING_SHOWN) state.missing.pop();
    else state.mismatched.pop();
  }

  return state;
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

function shown(description: string, length: number): string {
  return description.length > length ? `${description.slice(0, length - 1)}…` : description;
}

function openIndexes(items: Array<{ done?: boolean }>): number[] {
  return items.flatMap((item, index) => (item.done ? [] : [index]));
}

/** The open rows on screen right now: the first few that have not been handled. */
export function shownMissingIndexes(state: ReconcileState): number[] {
  return openIndexes(state.missing).slice(0, MAX_MISSING_SHOWN);
}

export function shownMismatchIndexes(state: ReconcileState): number[] {
  return openIndexes(state.mismatched).slice(0, MAX_MISMATCH_SHOWN);
}

/** Lines under a list: how many wait off screen, are handled, or never fitted in the list. */
function listFooter(
  total: number,
  items: Array<{ done?: boolean }>,
  shownCount: number
): string[] {
  const lines: string[] = [];
  const waiting = openIndexes(items).length - shownCount;
  const handled = items.length - openIndexes(items).length;
  const unlisted = total - items.length;
  if (waiting > 0) lines.push(`…${waiting} more will appear as you handle these.`);
  if (handled > 0) lines.push(`✅ ${handled} handled.`);
  if (unlisted > 0) {
    lines.push(`${unlisted} more did not fit this list. Send the statement again after these.`);
  }
  return lines;
}

/** The whole reconcile as one plain-text message. Plain, because bank text is not ours to trust. */
export function formatReconcileMessage(state: ReconcileState): string {
  const lines: string[] = [
    `📄 ${state.account}`,
    `${longDate(state.periodStart)} to ${longDate(state.periodEnd)}`,
    "",
    `${count(state.read, "row", "rows")} read`,
    state.amountOnly > 0
      ? `• ${state.matched} already in your ledger (${state.amountOnly} on amount and date only)`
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
  if (state.unreadable > 0) {
    lines.push(
      `⚠️ ${count(state.unreadable, "statement row", "statement rows")} could not be read, so ${state.unreadable === 1 ? "it is" : "they are"} not compared.`
    );
  }
  if (state.ledgerUnreadable > 0) {
    lines.push(
      `⚠️ ${count(state.ledgerUnreadable, "ledger row has", "ledger rows have")} a date, type or amount I could not read, so ${state.ledgerUnreadable === 1 ? "it" : "they"} may be listed here as missing.`
    );
  }
  if (state.currency.toUpperCase() !== "SGD") {
    lines.push(
      `ℹ️ This statement is in ${state.currency}. Ledger rows kept in another currency cannot be matched to it.`
    );
  }

  if (state.missingTotal === 0 && state.mismatchTotal === 0) {
    const nothingUnconfirmed =
      state.totals === "ok" &&
      state.amountOnly === 0 &&
      state.internal === 0 &&
      state.unreadable === 0 &&
      state.ledgerUnreadable === 0;
    lines.push(
      nothingUnconfirmed
        ? "✅ Every row on this statement is in your ledger."
        : "Nothing to add: every row I compared has a ledger row with the same amount and date. The notes in this message say what I skipped or could not confirm."
    );
  }

  if (state.missing.length > 0) {
    lines.push("", "Not in your ledger:");
    const visible = shownMissingIndexes(state);
    for (const index of visible) {
      const item = state.missing[index];
      const sign = item.direction === "in" ? "+" : "";
      lines.push(
        `${index + 1}. ${shortDate(item.date)} · ${shown(item.description, 28)} · ${sign}${money(item.amount, state.currency)} · ${item.category}`
      );
    }
    lines.push(...listFooter(state.missingTotal, state.missing, visible.length));
  }

  if (state.mismatched.length > 0) {
    lines.push("", "Different amount:");
    const visible = shownMismatchIndexes(state);
    for (const index of visible) {
      const item = state.mismatched[index];
      lines.push(
        `D${index + 1}. ${shortDate(item.date)} · ${shown(item.description, 24)} · ${money(item.statementAmount, state.currency)} on the statement`,
        `    ledger has ${shortDate(item.ledgerDate)} · ${shown(item.ledgerDescription, 24)} · ${money(item.ledgerAmount, item.ledgerCurrency)}`
      );
    }
    lines.push(...listFooter(state.mismatchTotal, state.mismatched, visible.length));
  }

  if (state.amountOnlyRows.length > 0) {
    lines.push("", "Matched on amount and date only, so check the names:");
    for (const row of state.amountOnlyRows) {
      lines.push(
        `• ${shortDate(row.date)} · ${shown(row.description, 20)} ${money(row.amount, state.currency)} = ${shown(row.other ?? "", 20)}`
      );
    }
    const more = state.amountOnly - state.amountOnlyRows.length;
    if (more > 0) lines.push(`…and ${more} more.`);
  }

  if (state.skippedRows.length > 0) {
    lines.push("", "Skipped as transfers, card payments or top-ups:");
    for (const row of state.skippedRows) {
      lines.push(
        `• ${shortDate(row.date)} · ${shown(row.description, 28)} · ${money(row.amount, state.currency)}`
      );
    }
    const more = state.internal - state.skippedRows.length;
    if (more > 0) lines.push(`…and ${more} more.`);
    lines.push("If one of these was a real purchase, log it yourself.");
  }

  if (!state.closed) {
    const canAdd = shownMissingIndexes(state).length > 0;
    const canFix = shownMismatchIndexes(state).length > 0;
    if (canAdd || canFix) lines.push("");
    if (canAdd) lines.push("➕ adds a row as the statement shows it.");
    if (canFix) {
      lines.push(
        "Different amount: ✏️ sets the ledger row to the statement's amount, ➕ adds the statement row as a separate purchase."
      );
    }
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

/** Buttons for the rows on screen, or no keyboard once nothing is left to do. */
export function buildReconcileKeyboard(
  token: string,
  state: ReconcileState
): InlineKeyboardMarkup | undefined {
  if (state.closed) return undefined;

  const missing = shownMissingIndexes(state);
  const mismatched = shownMismatchIndexes(state);
  if (missing.length === 0 && mismatched.length === 0) return undefined;

  const addButtons: InlineKeyboardButton[] = missing.map((index) => ({
    text: `➕ ${index + 1}`,
    callback_data: `${RECONCILE_ACTION}:${token}:a:${index}`,
  }));

  const fixRows: InlineKeyboardButton[][] = mismatched.map((index) => [
    { text: `✏️ D${index + 1} fix`, callback_data: `${RECONCILE_ACTION}:${token}:f:${index}` },
    { text: `➕ D${index + 1} add`, callback_data: `${RECONCILE_ACTION}:${token}:n:${index}` },
  ]);

  const lastRow: InlineKeyboardButton[] = [];
  if (addButtons.length > 1) {
    lastRow.push({
      text: `➕ Add these ${addButtons.length}`,
      callback_data: `${RECONCILE_ACTION}:${token}:all`,
    });
  }
  lastRow.push({ text: "Done", callback_data: `${RECONCILE_ACTION}:${token}:x` });

  return {
    inline_keyboard: [...chunk(addButtons, BUTTONS_PER_ROW), ...fixRows, lastRow],
  };
}

export type ReconcileOp =
  | { token: string; op: "add"; index: number }
  | { token: string; op: "fix"; index: number }
  | { token: string; op: "addnew"; index: number }
  | { token: string; op: "all" }
  | { token: string; op: "close" };

const INDEXED_OPS: Record<string, "add" | "fix" | "addnew"> = { a: "add", f: "fix", n: "addnew" };

export function parseReconcileCallback(data: string): ReconcileOp | null {
  const parts = data.split(":");
  if (parts[0] !== RECONCILE_ACTION) return null;

  const token = parts[1] ?? "";
  if (!/^[a-f0-9]{16}$/.test(token)) return null;

  if (parts.length === 3 && parts[2] === "all") return { token, op: "all" };
  if (parts.length === 3 && parts[2] === "x") return { token, op: "close" };
  if (parts.length === 4 && Object.hasOwn(INDEXED_OPS, parts[2]) && /^\d{1,2}$/.test(parts[3])) {
    return { token, op: INDEXED_OPS[parts[2]], index: Number(parts[3]) };
  }

  return null;
}

function parseLedgerAmount(amount: string): number {
  return parseFloat(amount.replace(/[^0-9.\-]/g, ""));
}

/**
 * Ledger rows in the shape the matcher wants. Rows whose date, type or amount cannot be
 * read are counted, not silently dropped, because the statement would show them as missing.
 */
export function toLedgerRows(transactions: FinanceTransaction[]): {
  rows: LedgerRow[];
  unreadable: number;
} {
  const rows: LedgerRow[] = [];
  let unreadable = 0;

  for (const txn of transactions) {
    const rawType = txn.type.trim().toLowerCase();
    const type = rawType.startsWith("expense")
      ? "expense"
      : rawType.startsWith("income")
        ? "income"
        : null;
    const amount = parseLedgerAmount(txn.amount);
    const date = parseSingaporeTimestamp(txn.timestamp);

    if (!type || !Number.isFinite(amount) || amount <= 0 || !date) {
      unreadable++;
      continue;
    }

    rows.push({
      transactionId: txn.transactionId,
      date: getSingaporeDateString(date),
      type,
      amount,
      currency: (txn.currency || "SGD").toUpperCase(),
      description: txn.description,
    });
  }

  return { rows, unreadable };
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

  // The read can outlast Telegram's patience. Recording the update first means a resend
  // of the same file is recognised and dropped instead of being read and listed twice.
  await deps.markStarted(updateId);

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
    return stop(
      statement.unreadableRows > 0
        ? "I couldn't read any of the rows on that statement. Nothing was changed in your ledger."
        : "I found no transactions on that statement.",
      "statement_empty"
    );
  }

  const window = ledgerWindow(statement.periodStart, statement.periodEnd);

  let ledger: { rows: LedgerRow[]; unreadable: number };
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
    ledger: await withConvertedAmounts(ledger.rows, statement.currency, deps),
    currency: statement.currency,
    periodStart: statement.periodStart,
    periodEnd: statement.periodEnd,
  });

  const state = buildReconcileState(statement, result, ledger.unreadable);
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

/** One statement row the owner asked to add, and how to tick it off in the saved list. */
interface AddTarget {
  key: string;
  row: StatementRow;
  /** For a different-amount row: the ledger row it was paired with when the list was made. */
  pairedLedgerId?: string;
  markDone(): void;
}

function missingTarget(state: ReconcileState, index: number): AddTarget {
  const item = state.missing[index];
  return {
    key: String(index),
    row: {
      date: item.date,
      description: item.description,
      amount: item.amount,
      direction: item.direction,
      internal: false,
      category: item.category,
    },
    markDone: () => {
      item.done = true;
    },
  };
}

/** The key of a different-amount row added as its own purchase. */
function mismatchKey(index: number): string {
  return `m${index}`;
}

function sameMoney(amount: number, currency: string, otherAmount: number, otherCurrency: string): boolean {
  return (
    currency.toUpperCase() === otherCurrency.toUpperCase() &&
    Math.round(amount * 100) === Math.round(otherAmount * 100)
  );
}

function mismatchTarget(state: ReconcileState, index: number): AddTarget {
  const item = state.mismatched[index];
  return {
    key: mismatchKey(index),
    pairedLedgerId: item.transactionId,
    row: {
      date: item.date,
      description: item.description,
      amount: item.statementAmount,
      direction: item.direction,
      internal: false,
      category: item.category,
    },
    markDone: () => {
      item.done = true;
    },
  };
}

interface AddOutcome {
  added: number;
  /** Rows this list had already written (a repeated tap or a lost tick). */
  repeated: number;
  /** Rows that reached the ledger some other way since the list was made. */
  elsewhere: LedgerRow[];
}

/**
 * Adds the rows that are not in the ledger yet. Two checks run first, so nothing is added
 * twice: the row's own fixed id (a repeated tap on this list), and a fresh look at the
 * ledger for the same merchant, amount and date (another list, the email sweep, or the
 * owner logged it in the meantime).
 */
async function addStatementRows(
  token: string,
  targets: AddTarget[],
  state: ReconcileState,
  userId: number,
  deps: ReconcileDeps
): Promise<AddOutcome> {
  const idOf = (target: AddTarget) => statementRowId(token, target.key);

  const existing = await deps.existingIds(targets.map(idOf));
  const candidates = targets.filter((target) => !existing.has(idOf(target)));

  const elsewhere = new Map<AddTarget, LedgerRow>();
  if (candidates.length > 0) {
    const window = ledgerWindow(state.periodStart, state.periodEnd);
    const loaded = await deps.loadLedger(window.from, window.to);
    const current = await withConvertedAmounts(loaded.rows, state.currency, deps);

    // A different-amount row whose paired ledger row has since been corrected to the
    // statement's amount is in the ledger already, whoever corrected it.
    for (const target of candidates) {
      if (!target.pairedLedgerId) continue;
      const paired = current.find((row) => row.transactionId === target.pairedLedgerId);
      if (paired && sameMoney(paired.amount, paired.currency, target.row.amount, state.currency)) {
        elsewhere.set(target, paired);
      }
    }

    const used = new Set(state.usedLedgerIds);
    const usable = current.filter(
      (row) => !used.has(row.transactionId) && !row.transactionId.startsWith(ownIdPrefix(token))
    );

    const open = candidates.filter((target) => !elsewhere.has(target));
    const byRow = new Map(open.map((target) => [target.row, target]));
    const recheck = reconcileStatement({
      rows: open.map((target) => target.row),
      ledger: usable,
      currency: state.currency,
      periodStart: state.periodStart,
      periodEnd: state.periodEnd,
    });

    for (const pair of recheck.matched) {
      const target = byRow.get(pair.statement);
      if (!target) continue;
      // The owner asked for this row by name, so only a ledger row that also names the
      // same payee is proof enough to refuse. An equal amount alone is not.
      if (!namesSamePayee(pair.statement.description, pair.ledger.description)) continue;
      elsewhere.set(target, pair.ledger);
      state.usedLedgerIds.push(pair.ledger.transactionId);
    }
  }

  const fresh = candidates.filter((target) => !elsewhere.has(target));
  const freshIds = fresh.map(idOf);

  if (fresh.length > 0) {
    await deps.addRows(
      fresh.map((target) => ({
        type: target.row.direction === "out" ? "expense" : "income",
        amount: target.row.amount,
        currency: state.currency,
        category: target.row.category,
        description: target.row.description,
        transactionDate: target.row.date,
        transactionId: idOf(target),
      }))
    );

    // Another server instance may have handled the same tap at the same moment.
    try {
      const removed = await deps.removeDuplicates(freshIds);
      if (removed > 0) {
        await deps.report(
          "statement.duplicate_rows_removed",
          new Error(`${removed} duplicate statement rows were removed after a double tap.`)
        );
      }
    } catch (error) {
      await deps.report("statement.duplicate_check_failed", error);
    }
  }

  // The undo is saved before the list, so a failed list save cannot cost the owner the /undo.
  if (fresh.length > 0) {
    const first = fresh[0].row;
    const action: UndoPayload =
      fresh.length === 1
        ? {
            type: "finance_transaction_created",
            description: `${first.description} (${money(first.amount, state.currency)})`,
            data: { transactionId: freshIds[0] },
          }
        : {
            type: "finance_batch_created",
            description: `${fresh.length} rows from a statement`,
            data: { transactionIds: JSON.stringify(freshIds) },
          };
    try {
      await deps.registerUndo(userId, action);
    } catch (error) {
      // The rows are in the ledger either way; only the /undo shortcut is lost.
      await deps.report("statement.undo_register_failed", error);
    }
  }

  for (const target of targets) target.markDone();
  await deps.updateState(token, userId, state);

  return {
    added: fresh.length,
    repeated: targets.length - candidates.length,
    elsewhere: [...elsewhere.values()],
  };
}

function singleAddToast(row: StatementRow, outcome: AddOutcome, currency: string): string {
  if (outcome.added > 0) {
    return `Added ${shown(row.description, 40)} ${money(row.amount, currency)}.`;
  }
  const found = outcome.elsewhere[0];
  if (found) {
    return `Not added: your ledger already has "${shown(found.description, 40)}" on ${shortDate(found.date)} for this amount.`;
  }
  return "Already in your ledger.";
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
    const visible = shownMissingIndexes(state);
    if (visible.length === 0) return { toast: "Nothing left to add.", changed: false };

    const outcome = await addStatementRows(
      parsed.token,
      visible.map((index) => missingTarget(state, index)),
      state,
      userId,
      deps
    );
    const already = outcome.repeated + outcome.elsewhere.length;
    const parts = [
      outcome.added > 0
        ? `Added ${count(outcome.added, "row", "rows")}.`
        : "Nothing added: these were already in your ledger.",
    ];
    if (outcome.added > 0 && already > 0) {
      parts.push(`${already} already in your ledger.`);
    }
    if (outcome.added > 0) parts.push("/undo within 10 minutes removes them.");
    return { toast: parts.join(" "), changed: true };
  }

  if (parsed.op === "add") {
    const item = state.missing[parsed.index];
    if (!item) return { toast: "That row is no longer on the list.", changed: false };
    if (item.done) return { toast: "Already handled.", changed: false };

    const target = missingTarget(state, parsed.index);
    const outcome = await addStatementRows(parsed.token, [target], state, userId, deps);
    return { toast: singleAddToast(target.row, outcome, state.currency), changed: true };
  }

  const item = state.mismatched[parsed.index];
  if (!item) return { toast: "That row is no longer on the list.", changed: false };
  if (item.done) return { toast: "Already handled.", changed: false };

  if (parsed.op === "addnew") {
    const target = mismatchTarget(state, parsed.index);
    const outcome = await addStatementRows(parsed.token, [target], state, userId, deps);
    return { toast: singleAddToast(target.row, outcome, state.currency), changed: true };
  }

  // If this row was added as its own purchase and the tick was lost, changing the paired
  // ledger row as well would count the purchase twice.
  const ownId = statementRowId(parsed.token, mismatchKey(parsed.index));
  if ((await deps.existingIds([ownId])).has(ownId)) {
    item.done = true;
    await deps.updateState(parsed.token, userId, state);
    return {
      toast: "This was already added as its own purchase, so I left the ledger row alone.",
      changed: true,
    };
  }

  const outcome = await deps.fixAmount(
    item.transactionId,
    { amount: item.ledgerAmount, currency: item.ledgerCurrency },
    { amount: item.statementAmount, currency: state.currency }
  );
  if (outcome === "gone") {
    return {
      toast: "I couldn't find that ledger row: it was deleted, or the sheet could not be read. Nothing was changed.",
      changed: false,
    };
  }
  if (outcome === "changed") {
    return {
      toast: "That ledger row has changed since this list was made, so I left it alone. Send the statement again.",
      changed: false,
    };
  }

  // The undo is saved before the list, so a failed list save cannot cost the owner the /undo.
  // When the row already held the statement amount, an earlier tap on this button may have
  // written it without saving its undo, so the undo is offered in that case too.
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

  item.done = true;
  await deps.updateState(parsed.token, userId, state);

  const amount = money(item.statementAmount, state.currency);
  return {
    toast:
      outcome === "already"
        ? `Your ledger row already shows ${amount}. /undo within 10 minutes puts back ${money(item.ledgerAmount, item.ledgerCurrency)}.`
        : `Ledger changed to ${amount}. /undo within 10 minutes reverts it.`,
    changed: true,
  };
}

/**
 * What Fix should do with the ledger row as it stands now. It writes only when the row still
 * holds the amount the list showed; a row that already holds the statement amount needs no
 * write, and any other amount means someone changed it and it is left alone.
 */
export function decideFix(
  current: Pick<FinanceTransaction, "amount" | "currency" | "status"> | null,
  expected: { amount: number; currency: string },
  next: { amount: number; currency: string }
): "write" | "already" | "gone" | "changed" {
  if (!current || current.status.toLowerCase() !== "active") return "gone";
  const amount = parseLedgerAmount(current.amount);
  const currency = current.currency || "SGD";
  if (sameMoney(amount, currency, next.amount, next.currency)) return "already";
  if (sameMoney(amount, currency, expected.amount, expected.currency)) return "write";
  return "changed";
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
      await deps.answer(input.callbackId, text.slice(0, 190));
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
    // Every row is checked against the ledger before it is written, so a second tap after
    // a failure cannot add anything twice.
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
    loadLedger: async (from, to) => {
      const { transactions, undated } = await listTransactionsBetween(from, to);
      const mapped = toLedgerRows(transactions);
      return { rows: mapped.rows, unreadable: mapped.unreadable + undated };
    },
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
    removeDuplicates: softDeleteDuplicateTransactions,
    fixAmount: async (transactionId, expected, next) => {
      const decision = decideFix(await getTransactionById(transactionId), expected, next);
      if (decision !== "write") return decision;
      return (await updateTransaction(transactionId, next)) ? "updated" : "gone";
    },
    registerUndo: async (userId, action) => {
      await registerUndoAction(userId, action);
    },
    markStarted: markUpdateStarted,
    markCompleted: markUpdateCompleted,
    report: (event, error) => reportError(event, error),
  };
}
