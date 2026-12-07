import { getSheetsClient } from "../google";
import type { AlertState, BalanceRow, CreditProvider, LedgerStore, UsageRow } from "./ledger";
import type { Provider, WarningLevel } from "./mode";

const CREDITS_SHEET = "AICredits";
const USAGE_SHEET = "AIUsage";
// AICredits row 2 = anthropic. Columns: provider | startBalanceUsd | setAt | warnedLevel | alertedAt
// Row 3 held Perplexity before EGO dropped web search; it is no longer read or written.
const ROW: Record<CreditProvider, number> = { anthropic: 2 };

const CREDITS_VALUES = [
  ["provider", "startBalanceUsd", "setAt", "warnedLevel", "alertedAt"],
  ["anthropic", "", "", "0", ""],
];

/**
 * The first version of this sheet had a Gemini row 2. Returns the rows to write for A1:E2,
 * or null when nothing should change. Only an empty sheet or the old layout is touched;
 * anything else is left alone rather than wiped.
 */
export function migrateCreditsRows(old: string[][]): string[][] | null {
  const a2 = old[0]?.[0];
  if (a2 === "anthropic") return null;
  if (a2 !== undefined && a2 !== "" && a2 !== "gemini") return null;
  return [CREDITS_VALUES[0], CREDITS_VALUES[1]];
}

function spreadsheetId(): string {
  const id = process.env.GOOGLE_SHEET_ID;
  if (!id) throw new Error("GOOGLE_SHEET_ID is missing.");
  return id;
}

let ensured = false;

async function ensureSheets(): Promise<void> {
  if (ensured) return;
  const sheets = getSheetsClient();
  const id = spreadsheetId();
  const meta = await sheets.spreadsheets.get({ spreadsheetId: id });
  const titles = (meta.data.sheets || []).map((s) => s.properties?.title);

  if (!titles.includes(CREDITS_SHEET)) {
    await sheets.spreadsheets.batchUpdate({
      spreadsheetId: id,
      requestBody: { requests: [{ addSheet: { properties: { title: CREDITS_SHEET } } }] },
    });
    await sheets.spreadsheets.values.update({
      spreadsheetId: id,
      range: `${CREDITS_SHEET}!A1:E2`,
      valueInputOption: "RAW",
      requestBody: { values: CREDITS_VALUES },
    });
  } else {
    const head = await sheets.spreadsheets.values.get({
      spreadsheetId: id,
      range: `${CREDITS_SHEET}!A2:E2`,
    });
    const migrated = migrateCreditsRows((head.data.values ?? []) as string[][]);
    if (migrated) {
      await sheets.spreadsheets.values.update({
        spreadsheetId: id,
        range: `${CREDITS_SHEET}!A1:E2`,
        valueInputOption: "RAW",
        requestBody: { values: migrated },
      });
    }
  }

  if (!titles.includes(USAGE_SHEET)) {
    await sheets.spreadsheets.batchUpdate({
      spreadsheetId: id,
      requestBody: { requests: [{ addSheet: { properties: { title: USAGE_SHEET } } }] },
    });
    await sheets.spreadsheets.values.update({
      spreadsheetId: id,
      range: `${USAGE_SHEET}!A1:G1`,
      valueInputOption: "RAW",
      requestBody: {
        values: [["timestamp", "provider", "model", "inputTokens", "outputTokens", "costUsd", "role"]],
      },
    });
  }
  ensured = true;
}

async function readCredits(): Promise<string[][]> {
  await ensureSheets();
  const res = await getSheetsClient().spreadsheets.values.get({
    spreadsheetId: spreadsheetId(),
    range: `${CREDITS_SHEET}!A2:E2`,
  });
  return (res.data.values ?? []) as string[][];
}

function toLevel(raw: string | undefined): WarningLevel {
  const n = parseInt(raw ?? "", 10);
  return n === 5 ? 5 : n === 10 ? 10 : 0;
}

export function createSheetsLedgerStore(): LedgerStore {
  return {
    async readBalances() {
      const rows = await readCredits();
      const out: Partial<Record<CreditProvider, BalanceRow>> = {};
      const r = rows[0] ?? [];
      const balance = parseFloat(r[1] ?? "");
      if (Number.isFinite(balance) && r[2]) out.anthropic = { startBalanceUsd: balance, setAt: r[2] };
      return out;
    },

    async readUsage() {
      await ensureSheets();
      const res = await getSheetsClient().spreadsheets.values.get({
        spreadsheetId: spreadsheetId(),
        range: `${USAGE_SHEET}!A2:G`,
      });
      return ((res.data.values ?? []) as string[][]).map(
        (r): UsageRow => ({
          timestamp: r[0] ?? "",
          provider: (r[1] ?? "anthropic") as Provider,
          model: r[2] ?? "",
          inputTokens: Number(r[3]) || 0,
          outputTokens: Number(r[4]) || 0,
          costUsd: Number(r[5]) || 0,
          role: r[6] ?? "",
        })
      );
    },

    async readAlertState() {
      const rows = await readCredits();
      const anthropic: AlertState = {
        warnedLevel: toLevel(rows[0]?.[3]),
        alertedAt: rows[0]?.[4] || undefined,
      };
      return { anthropic };
    },

    async setBalance(provider, usd, setAtIso) {
      await ensureSheets();
      await getSheetsClient().spreadsheets.values.update({
        spreadsheetId: spreadsheetId(),
        range: `${CREDITS_SHEET}!B${ROW[provider]}:E${ROW[provider]}`,
        valueInputOption: "RAW",
        requestBody: { values: [[usd, setAtIso, "0", ""]] },
      });
    },

    async setWarnedLevel(provider, level) {
      await ensureSheets();
      await getSheetsClient().spreadsheets.values.update({
        spreadsheetId: spreadsheetId(),
        range: `${CREDITS_SHEET}!D${ROW[provider]}`,
        valueInputOption: "RAW",
        requestBody: { values: [[String(level)]] },
      });
    },

    async setAlertedAt(provider, iso) {
      await ensureSheets();
      await getSheetsClient().spreadsheets.values.update({
        spreadsheetId: spreadsheetId(),
        range: `${CREDITS_SHEET}!E${ROW[provider]}`,
        valueInputOption: "RAW",
        requestBody: { values: [[iso]] },
      });
    },

    async appendUsage(row) {
      await ensureSheets();
      await getSheetsClient().spreadsheets.values.append({
        spreadsheetId: spreadsheetId(),
        range: `${USAGE_SHEET}!A:G`,
        valueInputOption: "RAW",
        requestBody: {
          values: [[row.timestamp, row.provider, row.model, row.inputTokens, row.outputTokens, row.costUsd, row.role]],
        },
      });
    },
  };
}
