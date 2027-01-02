import { getSheetsClient, withExponentialBackoff } from "./google";
import { deleteSheetRows } from "./sheet-rows";
import { maskSensitiveFinancialData } from "./security";
import { parseSingaporeDate } from "./date-parser";
import { getMonthlyBudgetStatus, type MonthlyBudgetStatus } from "./budget";
import { isShortLivedUpdateId } from "./update-log-ids";
import {
  decideClaim,
  failureStatus,
  formatAttempt,
  needsOwnerReview,
  parseExternalRecords,
  selectRowsToTrim,
  type EmailClaimStatus,
  type ExternalRecord,
} from "./email-claims";
import { timeStage } from "./timing";

export { getMonthlyBudgetStatus, type MonthlyBudgetStatus };

export const UPDATE_LOG_SHEET = "UpdateLog";

export type TransactionInput = {
  type: "income" | "expense";
  amount: number;
  currency: string;
  category: string;
  description: string;
  explicitDate?: string;
  transactionDate?: string;
  transactionTimestamp?: Date | string | number;
  /** A fixed ledger id, for callers that may retry. A random one is made when omitted. */
  transactionId?: string;
};

export type TransactionUpdateInput = {
  type?: "income" | "expense";
  amount?: number;
  currency?: string;
  category?: string;
  description?: string;
  explicitDate?: string;
};

export type FinanceTransaction = {
  rowNumber: number;
  sheetName?: string;
  transactionId: string;
  timestamp: string;
  type: string;
  amount: string;
  currency: string;
  category: string;
  description: string;
  status: string;
  deletedAt: string;
};

function getSpreadsheetId(): string {
  const spreadsheetId = process.env.GOOGLE_SHEET_ID;

  if (!spreadsheetId) {
    throw new Error("GOOGLE_SHEET_ID is missing.");
  }

  return spreadsheetId;
}

function createTransactionId(): string {
  return `txn_${crypto.randomUUID()}`;
}

export function formatSingaporeTimestamp(date?: Date | string | number | null): string {
  const safeDate = parseSingaporeDate(date);
  const parts = new Intl.DateTimeFormat("en-SG", {
    timeZone: "Asia/Singapore",
    day: "2-digit",
    month: "short",
    year: "numeric",
    hour: "numeric",
    minute: "2-digit",
    hour12: true,
  }).formatToParts(safeDate);

  const getPart = (type: Intl.DateTimeFormatPartTypes): string =>
    parts.find((part) => part.type === type)?.value ?? "";

  const day = getPart("day");
  const month = getPart("month");
  const year = getPart("year");
  const hour = getPart("hour");
  const minute = getPart("minute");
  const dayPeriod = getPart("dayPeriod").toUpperCase();

  return `${day} ${month} ${year} @ ${hour}:${minute} ${dayPeriod}`;
}

export function getSingaporeDateString(date: Date = new Date()): string {
  return new Intl.DateTimeFormat("en-CA", {
    timeZone: "Asia/Singapore",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).format(date);
}

export function resolveTransactionDateObj(input: TransactionInput): Date {
  const baseDate = parseSingaporeDate(input.transactionTimestamp);

  const customDate = input.explicitDate || input.transactionDate;
  if (!customDate) {
    return baseDate;
  }

  const todaySg = getSingaporeDateString(baseDate);
  if (customDate === todaySg) {
    return baseDate;
  }

  const parsedCustom = parseSingaporeDate(customDate);
  if (!Number.isNaN(parsedCustom.getTime())) {
    // Retain the time-of-day from baseDate
    const parts = new Intl.DateTimeFormat("en-SG", {
      timeZone: "Asia/Singapore",
      hour: "2-digit",
      minute: "2-digit",
      second: "2-digit",
      hour12: false,
    }).formatToParts(baseDate);

    const hh = parts.find((p) => p.type === "hour")?.value ?? "12";
    const mm = parts.find((p) => p.type === "minute")?.value ?? "00";
    const ss = parts.find((p) => p.type === "second")?.value ?? "00";

    const sgDateStr = getSingaporeDateString(parsedCustom);
    const withTime = new Date(`${sgDateStr}T${hh}:${mm}:${ss}+08:00`);
    if (!Number.isNaN(withTime.getTime())) {
      return withTime;
    }
    return parsedCustom;
  }

  return baseDate;
}

const SHORT_MONTHS = [
  "Jan", "Feb", "Mar", "Apr", "May", "Jun",
  "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"
];

export function getMonthSheetName(date?: Date | string | number | null): string {
  const safeDate = parseSingaporeDate(date);
  const parts = new Intl.DateTimeFormat("en-SG", {
    timeZone: "Asia/Singapore",
    month: "numeric",
    year: "numeric",
  }).formatToParts(safeDate);

  const monthNum = parseInt(parts.find((p) => p.type === "month")?.value ?? "1", 10);
  const year = parts.find((p) => p.type === "year")?.value ?? "2026";
  const month = SHORT_MONTHS[monthNum - 1] ?? "Sep";
  return `${month} ${year}`;
}

export function isTransactionSheetTitle(title: string): boolean {
  if (!title) return false;
  const trimmed = title.trim();
  if (trimmed === "Transactions" || trimmed.startsWith("Transactions - ")) return true;
  return /^(Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)[a-z]*\s+\d{4}$/i.test(trimmed);
}

export function parseMonthYearFromTitle(title: string): Date {
  const match = title.match(/([A-Za-z]+)\s+(\d{4})/);
  if (match) {
    const [, monthStr, yearStr] = match;
    const key = monthStr.toLowerCase().slice(0, 3);
    const months: Record<string, number> = {
      jan: 0, feb: 1, mar: 2, apr: 3, may: 4, jun: 5,
      jul: 6, aug: 7, sep: 8, sept: 8, oct: 9, nov: 10, dec: 11,
    };
    const m = months[key] ?? 0;
    const y = parseInt(yearStr, 10) || 2026;
    return new Date(Date.UTC(y, m, 1));
  }
  return new Date(0);
}

let knownSheetNamesCache: Set<string> | null = null;
let lastSheetCacheFetch = 0;
const CACHE_TTL_MS = 30 * 1000;

export function invalidateSheetCache(): void {
  knownSheetNamesCache = null;
  lastSheetCacheFetch = 0;
}

export async function getAllSheetTitles(forceRefresh = false): Promise<string[]> {
  const now = Date.now();
  if (!forceRefresh && knownSheetNamesCache && now - lastSheetCacheFetch < CACHE_TTL_MS) {
    return Array.from(knownSheetNamesCache);
  }

  const sheets = getSheetsClient();
  const spreadsheetId = getSpreadsheetId();

  const meta = await withExponentialBackoff(() =>
    sheets.spreadsheets.get({ spreadsheetId })
  );

  const titles = (meta.data.sheets ?? [])
    .map((s) => s.properties?.title?.trim() ?? "")
    .filter(Boolean);

  knownSheetNamesCache = new Set(titles);
  lastSheetCacheFetch = now;
  return titles;
}

export async function getAllTransactionSheetNames(): Promise<string[]> {
  const allTitles = await getAllSheetTitles();
  const txnTitles = allTitles.filter(isTransactionSheetTitle);

  return txnTitles.sort((a, b) => {
    const da = parseMonthYearFromTitle(a);
    const db = parseMonthYearFromTitle(b);
    return db.getTime() - da.getTime();
  });
}

export async function resolveMonthSheetName(
  date?: Date | string | number | null
): Promise<string> {
  const preferred = getMonthSheetName(date);
  const titles = await getAllSheetTitles();

  if (titles.includes(preferred)) {
    return preferred;
  }

  if (preferred.startsWith("Sep ")) {
    const septVariant = preferred.replace("Sep ", "Sept ");
    if (titles.includes(septVariant)) {
      return septVariant;
    }
  }

  const safeDate = parseSingaporeDate(date);
  const fullMonth = new Intl.DateTimeFormat("en-SG", {
    timeZone: "Asia/Singapore",
    month: "long",
    year: "numeric",
  }).format(safeDate);

  if (titles.includes(fullMonth)) {
    return fullMonth;
  }

  const prefixVariant = `Transactions - ${preferred}`;
  if (titles.includes(prefixVariant)) {
    return prefixVariant;
  }

  if (
    titles.includes("Transactions") &&
    !titles.some((t) => isTransactionSheetTitle(t) && t !== "Transactions")
  ) {
    return "Transactions";
  }

  return preferred;
}

export async function ensureMonthlyTransactionsSheet(
  sheetName: string
): Promise<void> {
  const titles = await getAllSheetTitles();
  if (titles.includes(sheetName)) {
    return;
  }

  const sheets = getSheetsClient();
  const spreadsheetId = getSpreadsheetId();
  const insertIndex = titles.some((t) => t.includes("Dashboard")) ? 1 : 0;

  const addSheetRes = await withExponentialBackoff(() =>
    sheets.spreadsheets.batchUpdate({
      spreadsheetId,
      requestBody: {
        requests: [
          {
            addSheet: {
              properties: {
                title: sheetName,
                index: insertIndex,
                gridProperties: {
                  rowCount: 1000,
                  columnCount: 26,
                  frozenRowCount: 1,
                },
              },
            },
          },
        ],
      },
    })
  );

  const newSheetId = addSheetRes.data.replies?.[0]?.addSheet?.properties?.sheetId;

  await withExponentialBackoff(() =>
    sheets.spreadsheets.values.update({
      spreadsheetId,
      range: `${sheetName}!A1:J2`,
      valueInputOption: "USER_ENTERED",
      requestBody: {
        values: [
          [
            "Transaction ID",
            "Timestamp",
            "Type",
            "Amount",
            "Currency",
            "Category",
            "Description",
            "Status",
            "Deleted At",
            "Total Expenditure",
          ],
          [
            "",
            "",
            "",
            "",
            "",
            "",
            "",
            "",
            "",
            '=SUMIFS(D2:D, C2:C, "expense", H2:H, "<>deleted")',
          ],
        ],
      },
    })
  );

  if (newSheetId !== undefined && newSheetId !== null) {
    const colWidths = [278, 169, 57, 57, 66, 65, 150, 100, 100, 133];
    await withExponentialBackoff(() =>
      sheets.spreadsheets.batchUpdate({
        spreadsheetId,
        requestBody: {
          requests: [
            {
              repeatCell: {
                range: {
                  sheetId: newSheetId,
                  startRowIndex: 0,
                  endRowIndex: 1,
                  startColumnIndex: 0,
                  endColumnIndex: 10,
                },
                cell: {
                  userEnteredFormat: {
                    textFormat: { bold: true },
                  },
                },
                fields: "userEnteredFormat.textFormat.bold",
              },
            },
            // J2 style: red color, font size 32
            {
              repeatCell: {
                range: {
                  sheetId: newSheetId,
                  startRowIndex: 1,
                  endRowIndex: 2,
                  startColumnIndex: 9,
                  endColumnIndex: 10,
                },
                cell: {
                  userEnteredFormat: {
                    textFormat: {
                      fontSize: 32,
                      foregroundColor: { red: 1, green: 0, blue: 0 },
                    },
                  },
                },
                fields: "userEnteredFormat.textFormat(fontSize,foregroundColor)",
              },
            },
            ...colWidths.map((pixelSize, idx) => ({
              updateDimensionProperties: {
                range: {
                  sheetId: newSheetId,
                  dimension: "COLUMNS",
                  startIndex: idx,
                  endIndex: idx + 1,
                },
                properties: { pixelSize },
                fields: "pixelSize",
              },
            })),
          ],
        },
      })
    );
  }

  if (knownSheetNamesCache) {
    knownSheetNamesCache.add(sheetName);
  }

  await syncDashboardMonthSelector().catch((err) => {
    console.warn("Could not sync dashboard for new month:", err);
  });
}

/**
 * Keeps the Google Sheets '📊 Dashboard' synchronized with available monthly sheets:
 * 1. Updates L2's validation dropdown to include "Auto (Current)" and all active months
 * 2. Ensures M2 formula dynamically falls back to TEXT(TODAY(), "mmm yyyy")
 * 3. Appends new month rows to the Monthly Budget Tracking & History table
 */
export async function syncDashboardMonthSelector(): Promise<void> {
  const titles = await getAllSheetTitles(true);
  const dashboardTitle = titles.find((t) => t === "📊 Dashboard" || t === "Dashboard");
  if (!dashboardTitle) return;

  const sheets = getSheetsClient();
  const spreadsheetId = getSpreadsheetId();

  const txnSheets = titles.filter(isTransactionSheetTitle).filter((t) => {
    const d = parseMonthYearFromTitle(t);
    return d.getUTCFullYear() >= 2026;
  });

  if (txnSheets.length === 0) return;

  const sortedAsc = [...txnSheets].sort((a, b) => {
    return parseMonthYearFromTitle(a).getTime() - parseMonthYearFromTitle(b).getTime();
  });
  const sortedDesc = [...sortedAsc].reverse();

  const meta = await withExponentialBackoff(() =>
    sheets.spreadsheets.get({
      spreadsheetId,
      fields: "sheets(properties(sheetId,title))",
    })
  );
  const dashSheet = meta.data.sheets?.find((s) => s.properties?.title === dashboardTitle);
  const dashboardSheetId = dashSheet?.properties?.sheetId;
  if (dashboardSheetId === undefined || dashboardSheetId === null) return;

  const dropdownValues = ["Auto (Current)", ...sortedDesc];
  await withExponentialBackoff(() =>
    sheets.spreadsheets.batchUpdate({
      spreadsheetId,
      requestBody: {
        requests: [
          {
            setDataValidation: {
              range: {
                sheetId: dashboardSheetId,
                startRowIndex: 1,
                endRowIndex: 2,
                startColumnIndex: 11,
                endColumnIndex: 12,
              },
              rule: {
                condition: {
                  type: "ONE_OF_LIST",
                  values: dropdownValues.map((v) => ({ userEnteredValue: v })),
                },
                strict: false,
                showCustomUi: true,
              },
            },
          },
        ],
      },
    })
  );

  const m2Formula =
    '=IF(OR(ISBLANK($L$2), $L$2="", $L$2="Auto (Current)", $L$2="Current Month"), TEXT(TODAY(), "mmm yyyy"), IF(ISNUMBER($L$2), TEXT($L$2, "mmm yyyy"), TO_TEXT($L$2)))';
  await withExponentialBackoff(() =>
    sheets.spreadsheets.values.update({
      spreadsheetId,
      range: `'${dashboardTitle}'!M2`,
      valueInputOption: "USER_ENTERED",
      requestBody: { values: [[m2Formula]] },
    })
  );

  // Sync the "MONTHLY BUDGET TRACKING & HISTORY" table (Rows 33+)
  const historyRes = await withExponentialBackoff(() =>
    sheets.spreadsheets.values.get({
      spreadsheetId,
      range: `'${dashboardTitle}'!B33:B`,
    })
  );
  const existingHistoryMonths = (historyRes.data.values ?? []).map((r) => r[0]?.trim()).filter(Boolean);

  for (let i = 0; i < sortedAsc.length; i++) {
    const m = sortedAsc[i];
    const rowNum = 33 + i;
    if (!existingHistoryMonths.includes(m)) {
      const isSep = m === "Sep 2026";
      const budgetFormula = isSep
        ? "Uncapped"
        : '=IFERROR(VLOOKUP("overall_budget", BudgetConfig!A:B, 2, FALSE), 700)';
      const spentFormula = `=IFERROR(SUMIFS('${m}'!D2:D, '${m}'!C2:C, "expense", '${m}'!H2:H, "<>deleted"), 0)`;
      const varianceFormula = `=IF(ISNUMBER(C${rowNum}), C${rowNum} - D${rowNum}, "—")`;
      const statusFormula = isSep
        ? "📊 Baseline (No Cap)"
        : `=IF(D${rowNum}=0, "🎯 No Expenses Yet", IF(E${rowNum}>=0, "✅ On Track", "🚨 Budget Exceeded"))`;

      await withExponentialBackoff(() =>
        sheets.spreadsheets.values.update({
          spreadsheetId,
          range: `'${dashboardTitle}'!B${rowNum}:F${rowNum}`,
          valueInputOption: "USER_ENTERED",
          requestBody: {
            values: [[m, budgetFormula, spentFormula, varianceFormula, statusFormula]],
          },
        })
      );
    }
  }
}

function normaliseCell(value: string | undefined): string {
  return value?.trim() ?? "";
}

function rowToTransaction(
  row: string[],
  rowNumber: number,
  sheetName?: string
): FinanceTransaction {
  return {
    rowNumber,
    sheetName,
    transactionId: normaliseCell(row[0]),
    timestamp: normaliseCell(row[1]),
    type: normaliseCell(row[2]),
    amount: normaliseCell(row[3]),
    currency: normaliseCell(row[4]),
    category: normaliseCell(row[5]),
    description: normaliseCell(row[6]),
    status: normaliseCell(row[7]) || "active",
    deletedAt: normaliseCell(row[8]),
  };
}

export async function addTransaction(input: TransactionInput): Promise<{
  transactionId: string;
  timestamp: string;
  sheetName: string;
  budgetStatus?: MonthlyBudgetStatus;
}> {
  const sheets = getSheetsClient();
  const spreadsheetId = getSpreadsheetId();

  const transactionId = input.transactionId ?? createTransactionId();
  const dateObj = resolveTransactionDateObj(input);
  const timestamp = formatSingaporeTimestamp(dateObj);
  const sanitizedDescription = maskSensitiveFinancialData(input.description);

  const targetSheet = await resolveMonthSheetName(dateObj);

  // Concurrency guard: prevent duplicate rows if exact same transaction was logged within the last 15 minutes
  const existingDup = await findRecentDuplicateTransaction(
    sanitizedDescription,
    Number(input.amount) || 0,
    input.type,
    0.01
  );
  if (
    existingDup &&
    existingDup.description.toLowerCase() === sanitizedDescription.toLowerCase()
  ) {
    console.warn(
      `[addTransaction] Suppressed duplicate transaction insert: ${sanitizedDescription} ($${input.amount})`
    );
    return {
      transactionId: existingDup.transactionId,
      timestamp: existingDup.timestamp,
      sheetName: existingDup.sheetName || targetSheet,
    };
  }

  await ensureMonthlyTransactionsSheet(targetSheet);

  await withExponentialBackoff(async () => {
    return sheets.spreadsheets.values.append({
      spreadsheetId,
      range: `${targetSheet}!A:I`,
      valueInputOption: "USER_ENTERED",
      requestBody: {
        values: [
          [
            transactionId,
            timestamp,
            input.type,
            input.amount,
            input.currency.toUpperCase(),
            input.category,
            sanitizedDescription,
            "active",
            "",
          ],
        ],
      },
    });
  });

  let budgetStatus: MonthlyBudgetStatus | undefined = undefined;
  try {
    budgetStatus = await getMonthlyBudgetStatus(
      targetSheet,
      dateObj,
      input.type === "expense"
        ? { amount: Number(input.amount) || 0, category: input.category }
        : undefined
    );
  } catch (err) {
    console.warn("Could not calculate budget status after adding transaction:", err);
  }

  return {
    transactionId,
    timestamp,
    sheetName: targetSheet,
    budgetStatus,
  };
}

export async function addTransactionsBatch(
  items: TransactionInput[]
): Promise<Array<{ transactionId: string; timestamp: string; sheetName: string; budgetStatus?: MonthlyBudgetStatus }>> {
  if (items.length === 0) return [];

  const sheets = getSheetsClient();
  const spreadsheetId = getSpreadsheetId();

  const results: Array<{ transactionId: string; timestamp: string; sheetName: string; budgetStatus?: MonthlyBudgetStatus }> = [];
  const groups = new Map<string, (string | number)[][]>();

  for (const input of items) {
    const transactionId = input.transactionId ?? createTransactionId();
    const dateObj = resolveTransactionDateObj(input);
    const timestamp = formatSingaporeTimestamp(dateObj);
    const targetSheet = await resolveMonthSheetName(dateObj);

    results.push({ transactionId, timestamp, sheetName: targetSheet });

    const row = [
      transactionId,
      timestamp,
      input.type,
      input.amount,
      input.currency.toUpperCase(),
      input.category,
      input.description,
      "active",
      "",
    ];

    const group = groups.get(targetSheet) ?? [];
    group.push(row);
    groups.set(targetSheet, group);
  }

  for (const [sheetName, rows] of groups.entries()) {
    await ensureMonthlyTransactionsSheet(sheetName);
    await withExponentialBackoff(() =>
      sheets.spreadsheets.values.append({
        spreadsheetId,
        range: `${sheetName}!A:I`,
        valueInputOption: "USER_ENTERED",
        requestBody: {
          values: rows,
        },
      })
    );

    try {
      const addedExpense = rows.reduce(
        (sum, row) => (row[2] === "expense" ? sum + (Number(row[3]) || 0) : sum),
        0
      );
      const budgetStatus = await getMonthlyBudgetStatus(sheetName, undefined, {
        amount: addedExpense,
      });
      for (const res of results) {
        if (res.sheetName === sheetName) {
          res.budgetStatus = budgetStatus;
        }
      }
    } catch (err) {
      console.warn(`Could not compute budget status for ${sheetName}:`, err);
    }
  }

  return results;
}

export type LedgerReadOptions = {
  /** Throw when the ledger cannot be read, instead of treating it as empty. */
  failOnReadError?: boolean;
};

export async function listTransactionsFromSheet(
  sheetName: string,
  options?: LedgerReadOptions
): Promise<FinanceTransaction[]> {
  const sheets = getSheetsClient();
  const spreadsheetId = getSpreadsheetId();

  try {
    const response = await withExponentialBackoff(() =>
      sheets.spreadsheets.values.get({
        spreadsheetId,
        range: `${sheetName}!A2:I`,
      })
    );

    const rows = response.data.values ?? [];
    return rows
      .map((row, index) => rowToTransaction(row, index + 2, sheetName))
      .filter((transaction) => transaction.status.toLowerCase() === "active");
  } catch (error) {
    if (options?.failOnReadError) throw error;
    return [];
  }
}

export async function listRecentTransactions(
  limit = 20,
  targetSheet?: string,
  options?: LedgerReadOptions
): Promise<FinanceTransaction[]> {
  if (targetSheet) {
    const txns = await listTransactionsFromSheet(targetSheet, options);
    return txns.slice(-limit);
  }

  const transactionSheets = await getAllTransactionSheetNames();
  if (transactionSheets.length === 0) {
    return [];
  }

  const collectedBatches: FinanceTransaction[][] = [];
  let remaining = limit;

  // transactionSheets is sorted newest month first
  for (const sheet of transactionSheets) {
    const sheetTxns = await listTransactionsFromSheet(sheet, options);
    if (sheetTxns.length === 0) continue;

    if (sheetTxns.length <= remaining) {
      collectedBatches.unshift(sheetTxns);
      remaining -= sheetTxns.length;
    } else {
      collectedBatches.unshift(sheetTxns.slice(-remaining));
      remaining = 0;
    }

    if (remaining <= 0) {
      break;
    }
  }

  return collectedBatches.flat();
}

/**
 * Finds a matching row within `withinDays` of `referenceTimeMs`, which defaults to now.
 * A failed ledger read counts as "no duplicate" unless `failOnReadError` is set.
 */
export async function findRecentDuplicateTransaction(
  merchant: string,
  amount: number,
  type: "income" | "expense",
  withinDays = 14,
  referenceTimeMs: number = Date.now(),
  options?: LedgerReadOptions
): Promise<FinanceTransaction | null> {
  const normalizedMerchant = merchant.trim().toLowerCase();
  if (!normalizedMerchant) return null;

  const transactions = await listRecentTransactions(50, undefined, options);
  const windowMs = withinDays * 24 * 60 * 60 * 1000;

  for (let i = transactions.length - 1; i >= 0; i--) {
    const txn = transactions[i];
    if (txn.type !== type) continue;

    const txnAmount = parseFloat(txn.amount);
    if (Number.isNaN(txnAmount) || Math.abs(txnAmount - amount) > 0.005) continue;

    if (!txn.description.toLowerCase().includes(normalizedMerchant)) continue;

    const txnDate = parseSingaporeTimestamp(txn.timestamp);
    if (!txnDate) continue;

    if (Math.abs(referenceTimeMs - txnDate.getTime()) <= windowMs) {
      return txn;
    }
  }

  return null;
}

export async function searchActiveTransactions(
  query: string
): Promise<FinanceTransaction[]> {
  const normalizedQuery = query.trim().toLowerCase();
  const transactions = await listRecentTransactions(50);

  if (!normalizedQuery) {
    return transactions.slice(0, 10);
  }

  return transactions
    .filter((transaction) => {
      const searchableText = [
        transaction.transactionId,
        transaction.type,
        transaction.amount,
        transaction.currency,
        transaction.category,
        transaction.description,
      ]
        .join(" ")
        .toLowerCase();

      return searchableText.includes(normalizedQuery);
    })
    .slice(0, 10);
}

export type CategorySpending = {
  category: string;
  amount: number;
  percentage: number;
};

export type FinanceSummary = {
  period: "today" | "week" | "month" | "all";
  targetMonth?: string;
  totalIncome: number;
  totalExpense: number;
  netSavings: number;
  currency: string;
  transactionCount: number;
  categories: CategorySpending[];
};

export function parseSingaporeTimestamp(str: string): Date | null {
  if (!str) return null;
  const trimmed = str.trim();

  const match = trimmed.match(
    /^(\d{1,2})\s+([A-Za-z]+)\s+(\d{4})(?:\s*@|\s+)?\s*(\d{1,2}):(\d{2})(?::(\d{2}))?\s*(AM|PM)?$/i
  );

  if (match) {
    const [, dayStr, monthStr, yearStr, hourStr, minStr, secStr, ampm] = match;
    const months: Record<string, number> = {
      jan: 0, january: 0,
      feb: 1, february: 1,
      mar: 2, march: 2,
      apr: 3, april: 3,
      may: 4,
      jun: 5, june: 5,
      jul: 6, july: 6,
      aug: 7, august: 7,
      sep: 8, sept: 8, september: 8,
      oct: 9, october: 9,
      nov: 10, november: 10,
      dec: 11, december: 11,
    };

    const monthKey = monthStr.toLowerCase();
    const month = months[monthKey];

    if (month !== undefined) {
      let hour = parseInt(hourStr, 10);
      if (ampm) {
        if (ampm.toUpperCase() === "PM" && hour < 12) hour += 12;
        if (ampm.toUpperCase() === "AM" && hour === 12) hour = 0;
      }
      const day = parseInt(dayStr, 10);
      const min = parseInt(minStr, 10);
      const sec = secStr ? parseInt(secStr, 10) : 0;
      const year = parseInt(yearStr, 10);

      const iso = `${year}-${String(month + 1).padStart(2, "0")}-${String(day).padStart(2, "0")}T${String(hour).padStart(2, "0")}:${String(min).padStart(2, "0")}:${String(sec).padStart(2, "0")}+08:00`;
      const date = new Date(iso);
      if (!Number.isNaN(date.getTime())) {
        return date;
      }
    }
  }

  const dateOnlyMatch = trimmed.match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (dateOnlyMatch) {
    const date = new Date(`${trimmed}T12:00:00+08:00`);
    if (!Number.isNaN(date.getTime())) {
      return date;
    }
  }

  return null;
}

export async function getFinanceSummary(
  period: "today" | "week" | "month" | "all" = "month"
): Promise<FinanceSummary> {
  const now = new Date();
  const currentMonthSheet = await resolveMonthSheetName(now);
  let transactions: FinanceTransaction[] = [];
  let targetMonthName: string | undefined = undefined;

  if (period === "month") {
    targetMonthName = currentMonthSheet;
    transactions = await listTransactionsFromSheet(currentMonthSheet);
  } else if (period === "today") {
    targetMonthName = currentMonthSheet;
    transactions = await listTransactionsFromSheet(currentMonthSheet);
  } else if (period === "week") {
    targetMonthName = currentMonthSheet;
    transactions = await listTransactionsFromSheet(currentMonthSheet);

    const dayOfMonth = parseInt(
      new Intl.DateTimeFormat("en-SG", {
        timeZone: "Asia/Singapore",
        day: "numeric",
      }).format(now),
      10
    );

    if (dayOfMonth <= 7) {
      const prevMonthDate = new Date(now.getTime() - 10 * 24 * 60 * 60 * 1000);
      const prevMonthSheet = await resolveMonthSheetName(prevMonthDate);
      if (prevMonthSheet !== currentMonthSheet) {
        const prevTxns = await listTransactionsFromSheet(prevMonthSheet);
        transactions = [...transactions, ...prevTxns];
      }
    }
  } else {
    // "all"
    const allSheets = await getAllTransactionSheetNames();
    for (const sheet of allSheets) {
      const sheetTxns = await listTransactionsFromSheet(sheet);
      transactions.push(...sheetTxns);
    }
  }

  const sgToday = new Intl.DateTimeFormat("en-CA", {
    timeZone: "Asia/Singapore",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).format(now);

  const sgCurrentMonth = sgToday.slice(0, 7);
  const todaySgMidnight = new Date(`${sgToday}T00:00:00+08:00`);
  const sevenDaysAgoMidnight = new Date(
    todaySgMidnight.getTime() - 7 * 24 * 60 * 60 * 1000
  );

  const filtered = transactions.filter((txn) => {
    if (period === "all") return true;

    const txnDate = parseSingaporeTimestamp(txn.timestamp);
    if (!txnDate) return false;

    const txnSgDate = new Intl.DateTimeFormat("en-CA", {
      timeZone: "Asia/Singapore",
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
    }).format(txnDate);

    if (period === "today") {
      return txnSgDate === sgToday;
    }

    if (period === "month") {
      return txnSgDate.startsWith(sgCurrentMonth);
    }

    if (period === "week") {
      return txnDate >= sevenDaysAgoMidnight;
    }

    return true;
  });

  let totalIncome = 0;
  let totalExpense = 0;
  const categoryMap: Record<string, number> = {};
  let defaultCurrency = "SGD";

  for (const txn of filtered) {
    const amount = parseFloat(txn.amount) || 0;
    if (txn.currency) {
      defaultCurrency = txn.currency.toUpperCase();
    }

    if (txn.type.toLowerCase() === "income") {
      totalIncome += amount;
    } else {
      totalExpense += amount;
      const category = txn.category.trim() || "Uncategorized";
      categoryMap[category] = (categoryMap[category] || 0) + amount;
    }
  }

  const categories: CategorySpending[] = Object.entries(categoryMap)
    .map(([category, amount]) => ({
      category,
      amount,
      percentage: totalExpense > 0 ? (amount / totalExpense) * 100 : 0,
    }))
    .sort((a, b) => b.amount - a.amount);

  return {
    period,
    targetMonth: targetMonthName,
    totalIncome,
    totalExpense,
    netSavings: totalIncome - totalExpense,
    currency: defaultCurrency,
    transactionCount: filtered.length,
    categories,
  };
}

export async function findTransactionLocation(
  transactionId: string
): Promise<{
  transaction: FinanceTransaction;
  sheetName: string;
  rowNumber: number;
} | null> {
  const sheets = getSheetsClient();
  const spreadsheetId = getSpreadsheetId();
  const transactionSheets = await getAllTransactionSheetNames();

  for (const sheetName of transactionSheets) {
    try {
      const response = await withExponentialBackoff(() =>
        sheets.spreadsheets.values.get({
          spreadsheetId,
          range: `${sheetName}!A2:I`,
        })
      );

      const rows = response.data.values ?? [];
      const rowIndex = rows.findIndex((row) => {
        const rowTransactionId = normaliseCell(row[0]);
        const rowStatus = normaliseCell(row[7]) || "active";
        return (
          rowTransactionId === transactionId &&
          rowStatus.toLowerCase() === "active"
        );
      });

      if (rowIndex !== -1) {
        const rowNumber = rowIndex + 2;
        const transaction = rowToTransaction(rows[rowIndex], rowNumber, sheetName);
        return { transaction, sheetName, rowNumber };
      }
    } catch {
      continue;
    }
  }

  return null;
}

export async function softDeleteTransaction(
  transactionId: string
): Promise<FinanceTransaction | null> {
  const loc = await findTransactionLocation(transactionId);
  if (!loc) {
    return null;
  }

  const { transaction, sheetName, rowNumber } = loc;
  const sheets = getSheetsClient();
  const spreadsheetId = getSpreadsheetId();
  const deletedAt = new Date().toISOString();

  await withExponentialBackoff(() =>
    sheets.spreadsheets.values.update({
      spreadsheetId,
      range: `${sheetName}!H${rowNumber}:I${rowNumber}`,
      valueInputOption: "USER_ENTERED",
      requestBody: {
        values: [["deleted", deletedAt]],
      },
    })
  );

  return {
    ...transaction,
    status: "deleted",
    deletedAt,
  };
}

export async function restoreTransaction(
  transactionId: string
): Promise<boolean> {
  const sheets = getSheetsClient();
  const spreadsheetId = getSpreadsheetId();
  const transactionSheets = await getAllTransactionSheetNames();

  for (const sheetName of transactionSheets) {
    try {
      const response = await withExponentialBackoff(() =>
        sheets.spreadsheets.values.get({
          spreadsheetId,
          range: `${sheetName}!A2:I`,
        })
      );
      const rows = response.data.values ?? [];
      const rowIndex = rows.findIndex(
        (row) => normaliseCell(row[0]) === transactionId
      );
      if (rowIndex === -1) continue;

      const rowNumber = rowIndex + 2;
      await withExponentialBackoff(() =>
        sheets.spreadsheets.values.update({
          spreadsheetId,
          range: `${sheetName}!H${rowNumber}:I${rowNumber}`,
          valueInputOption: "USER_ENTERED",
          requestBody: { values: [["active", ""]] },
        })
      );
      return true;
    } catch {
      continue;
    }
  }

  return false;
}

export async function getTransactionById(
  transactionId: string
): Promise<FinanceTransaction | null> {
  const loc = await findTransactionLocation(transactionId);
  return loc ? loc.transaction : null;
}

/** Finds a ledger row by id in any status, including deleted. Throws if a tab cannot be read. */
export async function findTransactionRowById(
  transactionId: string
): Promise<FinanceTransaction | null> {
  const sheets = getSheetsClient();
  const spreadsheetId = getSpreadsheetId();

  for (const sheetName of await getAllTransactionSheetNames()) {
    const response = await withExponentialBackoff(() =>
      sheets.spreadsheets.values.get({
        spreadsheetId,
        range: `${sheetName}!A2:I`,
      })
    );
    const rows = response.data.values ?? [];
    const rowIndex = rows.findIndex((row) => normaliseCell(row[0]) === transactionId);
    if (rowIndex !== -1) {
      return rowToTransaction(rows[rowIndex], rowIndex + 2, sheetName);
    }
  }

  return null;
}

/** Which of these ledger ids already exist, in any status. One read covers every tab; throws if it fails. */
export async function findExistingTransactionIds(ids: string[]): Promise<Set<string>> {
  return new Set((await locateTransactionRows(ids)).keys());
}

export type TransactionRowRef = { sheetName: string; rowNumber: number; status: string };

function quoteSheetName(name: string): string {
  return `'${name.replace(/'/g, "''")}'`;
}

/** Every row holding one of these ids, in any status, in tab then row order. Throws if the read fails. */
async function locateTransactionRows(ids: string[]): Promise<Map<string, TransactionRowRef[]>> {
  const wanted = new Set(ids);
  const found = new Map<string, TransactionRowRef[]>();
  if (wanted.size === 0) return found;

  const sheetNames = await getAllTransactionSheetNames();
  if (sheetNames.length === 0) return found;

  const response = await withExponentialBackoff(() =>
    getSheetsClient().spreadsheets.values.batchGet({
      spreadsheetId: getSpreadsheetId(),
      ranges: sheetNames.map((name) => `${quoteSheetName(name)}!A2:H`),
    })
  );

  // The reply lists the tabs in the order they were asked for.
  const valueRanges = response.data.valueRanges ?? [];
  return collectTransactionRowRefs(
    ids,
    sheetNames.map((sheetName, index) => ({ sheetName, rows: valueRanges[index]?.values ?? [] }))
  );
}

/**
 * Where each wanted id sits, given every tab's rows from row 2 down (row 1 is the header).
 * Column A is the id and column H the status; a blank status means active.
 */
export function collectTransactionRowRefs(
  ids: string[],
  tabs: Array<{ sheetName: string; rows: string[][] }>
): Map<string, TransactionRowRef[]> {
  const wanted = new Set(ids);
  const found = new Map<string, TransactionRowRef[]>();
  for (const { sheetName, rows } of tabs) {
    rows.forEach((row, rowIndex) => {
      const id = normaliseCell(row[0]);
      if (!id || !wanted.has(id)) return;
      const refs = found.get(id) ?? [];
      refs.push({
        sheetName,
        rowNumber: rowIndex + 2,
        status: (normaliseCell(row[7]) || "active").toLowerCase(),
      });
      found.set(id, refs);
    });
  }
  return found;
}

/** Every active copy of each id after the first: the rows a duplicate cleanup removes. */
export function extraActiveCopies(located: Map<string, TransactionRowRef[]>): TransactionRowRef[] {
  const extras: TransactionRowRef[] = [];
  for (const refs of located.values()) {
    extras.push(...refs.filter((ref) => ref.status === "active").slice(1));
  }
  return extras;
}

async function markRowsDeleted(refs: TransactionRowRef[]): Promise<void> {
  if (refs.length === 0) return;
  const deletedAt = new Date().toISOString();

  await withExponentialBackoff(() =>
    getSheetsClient().spreadsheets.values.batchUpdate({
      spreadsheetId: getSpreadsheetId(),
      requestBody: {
        valueInputOption: "RAW",
        data: refs.map((ref) => ({
          range: `${quoteSheetName(ref.sheetName)}!H${ref.rowNumber}:I${ref.rowNumber}`,
          values: [["deleted", deletedAt]],
        })),
      },
    })
  );
}

/**
 * Soft-deletes every active row holding one of these ids, with one read and one write
 * however many ids there are. Returns how many rows it deleted. Throws if the read fails.
 */
export async function softDeleteTransactions(ids: string[]): Promise<number> {
  const located = await locateTransactionRows(ids);
  const active = [...located.values()].flat().filter((ref) => ref.status === "active");
  await markRowsDeleted(active);
  return active.length;
}

/**
 * Two server instances handling the same tap can each append a row with the same id.
 * This keeps the first active copy of each id and soft-deletes the rest, and returns how
 * many it removed. Both instances pick the same copies, so running it twice is harmless.
 */
export async function softDeleteDuplicateTransactions(ids: string[]): Promise<number> {
  const extras = extraActiveCopies(await locateTransactionRows(ids));
  await markRowsDeleted(extras);
  return extras.length;
}

/** True for a sheet row that holds no transaction at all: no id, no time and no amount. */
export function isBlankLedgerRow(
  row: Pick<FinanceTransaction, "transactionId" | "timestamp" | "amount">
): boolean {
  return !row.transactionId && !row.timestamp && !row.amount;
}

function shiftMonthKey(monthKey: string, months: number): string {
  const [year, month] = monthKey.split("-").map(Number);
  return new Date(Date.UTC(year, month - 1 + months, 1)).toISOString().slice(0, 7);
}

/**
 * Active ledger rows dated from `from` to `to` inclusive (YYYY-MM-DD, Singapore time).
 * Throws if a tab cannot be read, so a failed read is never mistaken for an empty ledger.
 * `undated` counts rows in those tabs whose date could not be read at all.
 */
export async function listTransactionsBetween(
  from: string,
  to: string
): Promise<{ transactions: FinanceTransaction[]; undated: number }> {
  // A row whose date was edited stays in its original tab, so read one month either side.
  const firstMonth = shiftMonthKey(from.slice(0, 7), -1);
  const lastMonth = shiftMonthKey(to.slice(0, 7), 1);
  const results: FinanceTransaction[] = [];
  let undated = 0;

  for (const sheetName of await getAllTransactionSheetNames()) {
    const monthStart = parseMonthYearFromTitle(sheetName);
    if (monthStart.getTime() > 0) {
      const monthKey = monthStart.toISOString().slice(0, 7);
      if (monthKey < firstMonth || monthKey > lastMonth) continue;
    }

    const rows = await listTransactionsFromSheet(sheetName, { failOnReadError: true });
    for (const row of rows) {
      // A tab can hold a row with nothing but a formula far to the right; it is not a payment.
      if (isBlankLedgerRow(row)) continue;
      const date = parseSingaporeTimestamp(row.timestamp);
      if (!date) {
        undated++;
        continue;
      }
      const day = getSingaporeDateString(date);
      if (day >= from && day <= to) results.push(row);
    }
  }

  return { transactions: results, undated };
}

export async function getLatestTransaction(): Promise<FinanceTransaction | null> {
  const recent = await listRecentTransactions(1);
  if (recent.length === 0) return null;
  return recent[0];
}

export async function updateTransaction(
  transactionId: string,
  updates: TransactionUpdateInput
): Promise<FinanceTransaction | null> {
  const loc = await findTransactionLocation(transactionId);
  if (!loc) {
    return null;
  }

  const { transaction: current, sheetName, rowNumber } = loc;
  const sheets = getSheetsClient();
  const spreadsheetId = getSpreadsheetId();

  let newTimestamp = current.timestamp;
  if (updates.explicitDate) {
    const dateObj = new Date(`${updates.explicitDate}T12:00:00+08:00`);
    if (!Number.isNaN(dateObj.getTime())) {
      newTimestamp = formatSingaporeTimestamp(dateObj);
    }
  }

  const updated: FinanceTransaction = {
    ...current,
    timestamp: newTimestamp,
    type: updates.type ?? current.type,
    amount:
      updates.amount !== undefined ? updates.amount.toFixed(2) : current.amount,
    currency: updates.currency ? updates.currency.toUpperCase() : current.currency,
    category: updates.category ?? current.category,
    description: updates.description ?? current.description,
  };

  await withExponentialBackoff(() =>
    sheets.spreadsheets.values.update({
      spreadsheetId,
      range: `${sheetName}!B${rowNumber}:G${rowNumber}`,
      valueInputOption: "USER_ENTERED",
      requestBody: {
        values: [
          [
            updated.timestamp,
            updated.type,
            updated.amount,
            updated.currency,
            updated.category,
            updated.description,
          ],
        ],
      },
    })
  );

  return updated;
}

export const UPDATE_LOG_CAP = 500;

export async function capUpdateLogSheet(
  maxRows: number = UPDATE_LOG_CAP
): Promise<number> {
  const sheets = getSheetsClient();
  const spreadsheetId = getSpreadsheetId();

  const response = await withExponentialBackoff(() =>
    sheets.spreadsheets.values.get({
      spreadsheetId,
      range: `${UPDATE_LOG_SHEET}!A2:C`,
    })
  );

  const rowNumbers = selectRowsToTrim(response.data.values ?? [], maxRows, Date.now());

  await deleteSheetRows({
    spreadsheetId,
    sheetTitle: UPDATE_LOG_SHEET,
    rowNumbers,
  });

  return rowNumbers.length;
}

export async function hasProcessedUpdate(updateId: number): Promise<boolean> {
  const sheets = getSheetsClient();
  const spreadsheetId = getSpreadsheetId();

  const response = await withExponentialBackoff(() =>
    sheets.spreadsheets.values.get({
      spreadsheetId,
      range: `${UPDATE_LOG_SHEET}!A2:A`,
    })
  );

  const existingIds = response.data.values ?? [];

  if (existingIds.length > UPDATE_LOG_CAP + 100) {
    void capUpdateLogSheet(UPDATE_LOG_CAP).catch(() => {});
  }

  return existingIds.some((row) => row[0] === String(updateId));
}

export interface UpdateRecord {
  status: string;
  /** Epoch ms parsed from the started-at ISO column, or null if it was missing or malformed. */
  startedAt: number | null;
}

/** A turn still "processing" after this long was almost certainly killed by the platform (maxDuration 120s). */
export const STALE_PROCESSING_MS = 150_000;

export function isStaleProcessing(
  record: UpdateRecord,
  now: number = Date.now()
): boolean {
  return (
    record.status === "processing" &&
    record.startedAt !== null &&
    now - record.startedAt > STALE_PROCESSING_MS
  );
}

/** Like hasProcessedUpdate, but returns the row's status so callers can tell a crashed turn from a finished one. */
export async function getUpdateRecord(updateId: number): Promise<UpdateRecord | null> {
  const sheets = getSheetsClient();
  const spreadsheetId = getSpreadsheetId();

  const response = await withExponentialBackoff(() =>
    sheets.spreadsheets.values.get({
      spreadsheetId,
      range: `${UPDATE_LOG_SHEET}!A2:C`,
    })
  );

  const row = (response.data.values ?? []).find((r) => r[0] === String(updateId));
  if (!row) return null;

  const startedMs = new Date(String(row[2] ?? "")).getTime();
  return {
    status: String(row[1] ?? ""),
    startedAt: Number.isNaN(startedMs) ? null : startedMs,
  };
}

export async function getProcessedExternalIds(): Promise<Set<string>> {
  const sheets = getSheetsClient();
  const spreadsheetId = getSpreadsheetId();

  const response = await withExponentialBackoff(() =>
    sheets.spreadsheets.values.get({
      spreadsheetId,
      range: `${UPDATE_LOG_SHEET}!A2:A`,
    })
  );

  const existingIds = response.data.values ?? [];
  return new Set(existingIds.map((row) => String(row[0])));
}

/** Every UpdateLog row keyed by id, with its status and attempt count. */
export async function getExternalRecords(): Promise<Map<string, ExternalRecord>> {
  const sheets = getSheetsClient();
  const spreadsheetId = getSpreadsheetId();

  const response = await withExponentialBackoff(() =>
    sheets.spreadsheets.values.get({
      spreadsheetId,
      range: `${UPDATE_LOG_SHEET}!A2:F`,
    })
  );

  return parseExternalRecords(response.data.values ?? []);
}

const inFlightExternalClaims = new Set<string>();

/**
 * Takes an email for processing and returns the attempt number: 1 first, 2 or 3 for a retry.
 * Returns 0 when it is finished, out of attempts, or still being worked on.
 * A failed or abandoned attempt can be claimed again.
 */
export async function claimExternalIdAttempt(externalId: string): Promise<number> {
  const normId = String(externalId);
  if (inFlightExternalClaims.has(normId)) {
    return 0;
  }
  inFlightExternalClaims.add(normId);

  try {
    const sheets = getSheetsClient();
    const spreadsheetId = getSpreadsheetId();

    const decision = decideClaim((await getExternalRecords()).get(normId), Date.now());
    if (!decision.claim) {
      inFlightExternalClaims.delete(normId);
      return 0;
    }

    const { attempt, rowNumber } = decision;
    const claimCells = [
      "processing",
      new Date().toISOString(),
      "",
      "Sync in progress",
      formatAttempt(attempt),
    ];

    if (rowNumber === null) {
      await withExponentialBackoff(() =>
        sheets.spreadsheets.values.append({
          spreadsheetId,
          range: `${UPDATE_LOG_SHEET}!A:F`,
          valueInputOption: "USER_ENTERED",
          requestBody: {
            values: [[normId, ...claimCells]],
          },
        })
      );
    } else {
      await withExponentialBackoff(() =>
        sheets.spreadsheets.values.update({
          spreadsheetId,
          range: `${UPDATE_LOG_SHEET}!B${rowNumber}:F${rowNumber}`,
          valueInputOption: "USER_ENTERED",
          requestBody: {
            values: [claimCells],
          },
        })
      );
    }

    return attempt;
  } catch (err) {
    inFlightExternalClaims.delete(normId);
    throw err;
  }
}

/** Like claimExternalIdAttempt, for callers that only need to know whether they got it. */
export async function claimExternalId(externalId: string): Promise<boolean> {
  return (await claimExternalIdAttempt(externalId)) > 0;
}

export async function hasProcessedExternalId(
  externalId: string
): Promise<boolean> {
  const normId = String(externalId);
  if (inFlightExternalClaims.has(normId)) {
    return true;
  }

  const sheets = getSheetsClient();
  const spreadsheetId = getSpreadsheetId();

  const response = await withExponentialBackoff(() =>
    sheets.spreadsheets.values.get({
      spreadsheetId,
      range: `${UPDATE_LOG_SHEET}!A2:A`,
    })
  );

  const existingIds = response.data.values ?? [];
  return existingIds.some((row) => row[0] === normId);
}

export async function markExternalIdProcessed(
  externalId: string,
  details: string
): Promise<void> {
  const normId = String(externalId);
  inFlightExternalClaims.delete(normId);

  const sheets = getSheetsClient();
  const spreadsheetId = getSpreadsheetId();
  const now = new Date().toISOString();

  const response = await withExponentialBackoff(() =>
    sheets.spreadsheets.values.get({
      spreadsheetId,
      range: `${UPDATE_LOG_SHEET}!A2:A`,
    })
  );

  const rows = response.data.values ?? [];
  let matchingRowIndex = -1;
  for (let i = rows.length - 1; i >= 0; i--) {
    if (rows[i][0] === normId) {
      matchingRowIndex = i;
      break;
    }
  }

  if (matchingRowIndex !== -1) {
    const rowNumber = matchingRowIndex + 2;
    await withExponentialBackoff(() =>
      sheets.spreadsheets.values.update({
        spreadsheetId,
        range: `${UPDATE_LOG_SHEET}!B${rowNumber}:F${rowNumber}`,
        valueInputOption: "USER_ENTERED",
        requestBody: {
          values: [["completed", now, now, details, ""]],
        },
      })
    );
  } else {
    await withExponentialBackoff(() =>
      sheets.spreadsheets.values.append({
        spreadsheetId,
        range: `${UPDATE_LOG_SHEET}!A:F`,
        valueInputOption: "USER_ENTERED",
        requestBody: {
          values: [[normId, "completed", now, now, details, ""]],
        },
      })
    );
  }
}

/**
 * Writes an unsuccessful outcome to the email's row, or appends one if it has none.
 * Column F is only rewritten when attemptCell is given.
 * RAW, because the reason can quote email text and must never be read as a formula.
 */
async function writeUnresolvedEmail(
  externalId: string,
  record: ExternalRecord | undefined,
  status: EmailClaimStatus,
  reason: string,
  attemptCell?: string
): Promise<void> {
  const sheets = getSheetsClient();
  const spreadsheetId = getSpreadsheetId();
  const now = new Date().toISOString();
  const startedAt = record?.startedAt ?? null;
  const cells = [
    status,
    startedAt === null ? now : new Date(startedAt).toISOString(),
    now,
    reason.slice(0, 300),
  ];

  if (!record) {
    await withExponentialBackoff(() =>
      sheets.spreadsheets.values.append({
        spreadsheetId,
        range: `${UPDATE_LOG_SHEET}!A:F`,
        valueInputOption: "RAW",
        requestBody: {
          values: [[externalId, ...cells, attemptCell ?? formatAttempt(1)]],
        },
      })
    );
    return;
  }

  const { rowNumber } = record;
  const lastColumn = attemptCell === undefined ? "E" : "F";
  await withExponentialBackoff(() =>
    sheets.spreadsheets.values.update({
      spreadsheetId,
      range: `${UPDATE_LOG_SHEET}!B${rowNumber}:${lastColumn}${rowNumber}`,
      valueInputOption: "RAW",
      requestBody: {
        values: [attemptCell === undefined ? cells : [...cells, attemptCell]],
      },
    })
  );
}

/** Records a failed attempt. Returns "needs_review" once the email is out of attempts. */
export async function markExternalIdFailed(
  externalId: string,
  reason: string
): Promise<"failed" | "needs_review"> {
  const normId = String(externalId);
  inFlightExternalClaims.delete(normId);

  const record = (await getExternalRecords()).get(normId);
  const attempts = record?.attempts ?? 1;
  const status = failureStatus(attempts);
  await writeUnresolvedEmail(normId, record, status, reason, formatAttempt(attempts));
  return status;
}

/** Stops retrying an email that another attempt would not fix. */
export async function markExternalIdNeedsReview(
  externalId: string,
  reason: string
): Promise<void> {
  const normId = String(externalId);
  inFlightExternalClaims.delete(normId);

  const record = (await getExternalRecords()).get(normId);
  await writeUnresolvedEmail(normId, record, "needs_review", reason);
}

/**
 * Records that the owner has been told about an email, so it is not reported twice.
 * Does nothing if the email was logged or dismissed in the meantime.
 */
export async function markExternalIdAlerted(externalId: string): Promise<void> {
  const record = (await getExternalRecords()).get(String(externalId));
  if (!record || !needsOwnerReview(record, Date.now())) return;

  const sheets = getSheetsClient();
  const spreadsheetId = getSpreadsheetId();
  const status: EmailClaimStatus = "alerted";

  await withExponentialBackoff(() =>
    sheets.spreadsheets.values.update({
      spreadsheetId,
      range: `${UPDATE_LOG_SHEET}!B${record.rowNumber}`,
      valueInputOption: "RAW",
      requestBody: {
        values: [[status]],
      },
    })
  );
}

const inFlightStartedUpdateIds = new Set<number>();

export async function markUpdateStarted(updateId: number): Promise<void> {
  inFlightStartedUpdateIds.add(updateId);
  const sheets = getSheetsClient();
  const spreadsheetId = getSpreadsheetId();

  await withExponentialBackoff(() =>
    sheets.spreadsheets.values.append({
      spreadsheetId,
      range: `${UPDATE_LOG_SHEET}!A:F`,
      valueInputOption: "USER_ENTERED",
      requestBody: {
        values: [
          [
            String(updateId),
            "processing",
            new Date().toISOString(),
            "",
            "",
            "",
          ],
        ],
      },
    })
  );
}

async function updateLogRow(
  updateId: number,
  values: [string, string, string, string, string]
): Promise<void> {
  const sheets = getSheetsClient();
  const spreadsheetId = getSpreadsheetId();

  const response = await withExponentialBackoff(() =>
    sheets.spreadsheets.values.get({
      spreadsheetId,
      range: `${UPDATE_LOG_SHEET}!A2:F`,
    })
  );

  const rows = response.data.values ?? [];
  const rowIndex = rows.findIndex((row) => row[0] === String(updateId));

  if (rowIndex === -1) {
    return;
  }

  const rowNumber = rowIndex + 2;

  await withExponentialBackoff(() =>
    sheets.spreadsheets.values.update({
      spreadsheetId,
      range: `${UPDATE_LOG_SHEET}!B${rowNumber}:F${rowNumber}`,
      valueInputOption: "USER_ENTERED",
      requestBody: {
        values: [values],
      },
    })
  );
}

async function recordUpdateLog(
  updateId: number,
  values: [string, string, string, string, string]
): Promise<void> {
  const sheets = getSheetsClient();
  const spreadsheetId = getSpreadsheetId();

  if (inFlightStartedUpdateIds.has(updateId)) {
    inFlightStartedUpdateIds.delete(updateId);
    await updateLogRow(updateId, values);
    return;
  }

  await withExponentialBackoff(() =>
    sheets.spreadsheets.values.append({
      spreadsheetId,
      range: `${UPDATE_LOG_SHEET}!A:F`,
      valueInputOption: "USER_ENTERED",
      requestBody: {
        values: [[String(updateId), ...values]],
      },
    })
  );
}

export async function markUpdateCompleted(
  updateId: number,
  action: string
): Promise<void> {
  const now = new Date().toISOString();
  await timeStage(
    "sheets_write",
    () => recordUpdateLog(updateId, ["completed", now, now, action, ""]),
    { operation: "markUpdateCompleted", updateId }
  );
}

export async function markUpdateFailed(
  updateId: number,
  errorMessage: string
): Promise<void> {
  const now = new Date().toISOString();
  await timeStage(
    "sheets_write",
    () => recordUpdateLog(updateId, ["failed", now, now, "", errorMessage.slice(0, 500)]),
    { operation: "markUpdateFailed", updateId }
  );
}

/**
 * Prunes UpdateLog rows that only exist for short-term idempotency:
 * numeric Telegram and app update IDs (Telegram stops retrying within a day) and
 * leave-now notice keys. If more than maxRows remain, the oldest rows go too, except
 * recent email rows: they prevent receipts from being imported twice.
 */
export async function pruneUpdateLog(
  daysToKeep = 7,
  maxRows = UPDATE_LOG_CAP
): Promise<{ prunedCount: number; remainingCount: number }> {
  const sheets = getSheetsClient();
  const spreadsheetId = getSpreadsheetId();

  const response = await withExponentialBackoff(() =>
    sheets.spreadsheets.values.get({
      spreadsheetId,
      range: `${UPDATE_LOG_SHEET}!A2:C`,
    })
  );

  const rows = response.data.values ?? [];
  const cutoffMs = Date.now() - daysToKeep * 24 * 60 * 60 * 1000;
  const pruneRowNumbers = new Set<number>();

  rows.forEach((row, index) => {
    const id = String(row[0] ?? "");
    const isShortLived = isShortLivedUpdateId(id) || id.startsWith("leave_now:");
    const startedMs = new Date(row[2]).getTime();
    if (isShortLived && !Number.isNaN(startedMs) && startedMs < cutoffMs) {
      pruneRowNumbers.add(index + 2);
    }
  });

  const kept = rows
    .map((row, index) => ({ row, rowNumber: index + 2 }))
    .filter(({ rowNumber }) => !pruneRowNumbers.has(rowNumber));
  // selectRowsToTrim numbers rows by position in the list it is given, so map back to the sheet.
  for (const position of selectRowsToTrim(kept.map(({ row }) => row), maxRows, Date.now())) {
    pruneRowNumbers.add(kept[position - 2].rowNumber);
  }

  await deleteSheetRows({
    spreadsheetId,
    sheetTitle: UPDATE_LOG_SHEET,
    rowNumbers: Array.from(pruneRowNumbers),
  });

  return {
    prunedCount: pruneRowNumbers.size,
    remainingCount: rows.length - pruneRowNumbers.size,
  };
}

export function parseSwipeReplyTransactionUpdate(
  text: string,
  targetTxn: FinanceTransaction
): { description?: string; category?: string; amount?: number } | null {
  const trimmed = text.trim();
  const lower = trimmed.toLowerCase();

  // If it's a command, question, or deletion, do not treat as inline rename
  if (
    lower.startsWith("/") ||
    lower.startsWith("what") ||
    lower.startsWith("how") ||
    lower.startsWith("why") ||
    lower.startsWith("when") ||
    lower.startsWith("where") ||
    lower === "delete" ||
    lower === "undo" ||
    lower === "cancel" ||
    lower.startsWith("delete ") ||
    lower.startsWith("remove ")
  ) {
    return null;
  }

  // 1. Explicit Category Change: e.g. "category: dining", "change category to dining"
  const catMatch = trimmed.match(/(?:change\s+category\s+to|category:?|make\s+it)\s+([a-zA-Z\s]+)/i);
  if (catMatch && !catMatch[1].toLowerCase().includes("dollar") && !catMatch[1].toLowerCase().includes("sgd")) {
    const rawCat = catMatch[1].trim();
    return { category: rawCat };
  }

  // 2. Explicit Amount Change: e.g. "$12", "$12.50", "amount: $12"
  const pureAmt = trimmed.match(/^\$?([0-9]+(?:\.[0-9]{2})?)$/);
  if (pureAmt) {
    return { amount: parseFloat(pureAmt[1]) };
  }

  // 3. Item Rename: e.g. "i had supper", "supper", "chicken rice", "for dinner", "it was lunch", "bought bubble tea"
  const item = trimmed
    .replace(/^(?:i\s+had|it\s+was|item\s+is|item:|rename\s+to|change\s+to|change\s+item\s+to|change\s+description\s+to|bought|got|ate|for)\s+/i, "")
    .trim();

  if (!item) return null;

  let category: string | undefined = undefined;
  const itemLower = item.toLowerCase();
  if (
    itemLower.includes("supper") ||
    itemLower.includes("lunch") ||
    itemLower.includes("dinner") ||
    itemLower.includes("breakfast") ||
    itemLower.includes("food") ||
    itemLower.includes("meal") ||
    itemLower.includes("rice") ||
    itemLower.includes("noodle") ||
    itemLower.includes("coffee") ||
    itemLower.includes("cafe") ||
    itemLower.includes("toast") ||
    itemLower.includes("drink") ||
    itemLower.includes("tea") ||
    itemLower.includes("snack") ||
    itemLower.includes("mcdonald") ||
    itemLower.includes("burger") ||
    itemLower.includes("pizza") ||
    itemLower.includes("sushi")
  ) {
    category = "Dining";
  } else if (
    itemLower.includes("grab") ||
    itemLower.includes("gojek") ||
    itemLower.includes("taxi") ||
    itemLower.includes("cab") ||
    itemLower.includes("mrt") ||
    itemLower.includes("bus") ||
    itemLower.includes("petrol") ||
    itemLower.includes("fuel") ||
    itemLower.includes("parking")
  ) {
    category = "Transport";
  } else if (
    itemLower.includes("groceries") ||
    itemLower.includes("supermarket") ||
    itemLower.includes("mart") ||
    itemLower.includes("fairprice") ||
    itemLower.includes("cold storage") ||
    itemLower.includes("sheng siong")
  ) {
    category = "Groceries";
  }

  // Construct updated description retaining merchant and payment context if present
  const currentDesc = targetTxn.description || "";
  let newDesc = item;
  const paymentTagMatch = currentDesc.match(
    /\((DBS PayLah|Apple Pay|GrabFood|GrabPay|Grab|GrabMart|DBS PayNow|DBS GIRO|DBS Card)\)/i
  );
  if (paymentTagMatch && !item.toLowerCase().includes(paymentTagMatch[1].toLowerCase())) {
    if (currentDesc.includes(" @ ")) {
      const parts = currentDesc.split(" @ ");
      newDesc = `${item} @ ${parts.slice(1).join(" @ ")}`;
    } else {
      newDesc = `${item} @ ${currentDesc}`;
    }
  }

  return {
    description: newDesc,
    category,
  };
}

export interface FinanceQueryFilters {
  merchant?: string;
  category?: string;
  month?: string;
  type?: "income" | "expense";
}

export interface FilteredFinanceSummary {
  totalAmount: number;
  count: number;
  average: number;
  currency: string;
  transactions: FinanceTransaction[];
  filterDescription: string;
}

export async function queryFilteredTransactions(
  filters: FinanceQueryFilters
): Promise<FilteredFinanceSummary> {
  const allSheets = await getAllTransactionSheetNames();
  let targetSheets: string[] = [];

  const now = new Date();
  const currentSheet = await resolveMonthSheetName(now);

  if (filters.month) {
    const mLower = filters.month.trim().toLowerCase();
    if (mLower === "this month" || mLower === "current") {
      targetSheets = [currentSheet];
    } else if (
      mLower === "last month" ||
      mLower === "prev" ||
      mLower === "previous"
    ) {
      const prevDate = new Date(now.getFullYear(), now.getMonth() - 1, 1);
      const prevSheet = await resolveMonthSheetName(prevDate);
      targetSheets = [prevSheet];
    } else {
      const matched = allSheets.filter((s) => s.toLowerCase().includes(mLower));
      targetSheets = matched.length > 0 ? matched : [currentSheet];
    }
  } else {
    targetSheets = allSheets;
  }

  const transactions: FinanceTransaction[] = [];
  for (const sheet of targetSheets) {
    const txns = await listTransactionsFromSheet(sheet);
    transactions.push(...txns);
  }

  const merchantLower = filters.merchant?.trim().toLowerCase();
  const categoryLower = filters.category?.trim().toLowerCase();
  const typeLower = filters.type?.trim().toLowerCase();

  const filtered = transactions.filter((txn) => {
    if (txn.status !== "active") return false;

    if (typeLower && txn.type.toLowerCase() !== typeLower) {
      return false;
    }

    if (categoryLower && !txn.category.toLowerCase().includes(categoryLower)) {
      return false;
    }

    if (merchantLower) {
      const descLower = txn.description.toLowerCase();
      if (!descLower.includes(merchantLower)) {
        return false;
      }
    }

    return true;
  });

  let totalAmount = 0;
  let currency = "SGD";
  for (const txn of filtered) {
    totalAmount += parseFloat(txn.amount) || 0;
    if (txn.currency) currency = txn.currency.toUpperCase();
  }

  const count = filtered.length;
  const average = count > 0 ? totalAmount / count : 0;

  const descParts: string[] = [];
  if (filters.type) descParts.push(filters.type);
  if (filters.merchant) descParts.push(`"${filters.merchant}"`);
  if (filters.category) descParts.push(`category "${filters.category}"`);
  if (filters.month) descParts.push(`in ${filters.month}`);

  const filterDescription =
    descParts.length > 0 ? descParts.join(" ") : "all transactions";

  return {
    totalAmount,
    count,
    average,
    currency,
    transactions: filtered,
    filterDescription,
  };
}

export function formatFilteredFinanceSummary(
  summary: FilteredFinanceSummary
): string {
  if (summary.count === 0) {
    return `🔍 No transactions found for ${summary.filterDescription}.`;
  }

  const lines: string[] = [
    `🔍 *Finance Summary: ${summary.filterDescription}*`,
    "",
    `💰 *Total:* $${summary.totalAmount.toFixed(2)} ${summary.currency}`,
    `🔢 *Transactions:* ${summary.count}`,
    `📊 *Average:* $${summary.average.toFixed(2)} / transaction`,
  ];

  if (summary.transactions.length > 0) {
    lines.push("", "📋 *Recent Matching Transactions:*");
    const preview = summary.transactions.slice(0, 5);
    for (const txn of preview) {
      lines.push(
        `• ${txn.timestamp.split("@")[0].trim()}: $${parseFloat(
          txn.amount
        ).toFixed(2)} — ${txn.description}`
      );
    }
    if (summary.transactions.length > 5) {
      lines.push(`...and ${summary.transactions.length - 5} more`);
    }
  }

  return lines.join("\n");
}