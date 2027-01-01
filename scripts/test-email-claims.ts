/**
 * Payment email claim tests: which emails may be read again, when to stop retrying,
 * what the weekly summary counts, which UpdateLog rows may be trimmed, and what the
 * storage functions write. The sheet is an in-memory fake: nothing here uses the network.
 *
 * Usage:
 *   node --experimental-strip-types --import ./scripts/bench/register.mjs scripts/test-email-claims.ts
 */

import assert from "node:assert/strict";
import {
  decideClaim,
  failureStatus,
  formatAttempt,
  needsOwnerReview,
  parseExternalRecords,
  selectRowsToTrim,
  summarizeEmailSync,
  type ExternalRecord,
} from "../lib/email-claims";
import {
  capUpdateLogSheet,
  claimExternalId,
  claimExternalIdAttempt,
  getExternalRecords,
  markExternalIdAlerted,
  markExternalIdFailed,
  markExternalIdNeedsReview,
  markExternalIdProcessed,
  pruneUpdateLog,
} from "../lib/finance";
import { getSheetsClient } from "../lib/google";
import {
  aggregateWeeklyReport,
  formatEmailSyncLines,
  formatWeeklyReport,
  type WeeklyReportData,
} from "../lib/proactive";

let passed = 0;
let failed = 0;

async function test(name: string, fn: () => void | Promise<void>) {
  try {
    await fn();
    console.log(`  ✅ PASS: ${name}`);
    passed++;
  } catch (error) {
    console.error(`  ❌ FAIL: ${name}`);
    console.error(error instanceof Error ? error.message : error);
    failed++;
  }
}

const now = Date.parse("2027-01-02T12:00:00.000Z");
const FRESH = now - 10_000;
const STALE = now - 200_000;
const DAY_MS = 24 * 60 * 60 * 1000;
const iso = (ms: number) => new Date(ms).toISOString();

function record(overrides: Partial<ExternalRecord>): ExternalRecord {
  return {
    externalId: "gmail_x",
    rowNumber: 7,
    status: "processing",
    startedAt: FRESH,
    details: "",
    attempts: 1,
    ...overrides,
  };
}

type DeleteRequest = { deleteDimension: { range: { startIndex: number; endIndex: number } } };

/** Replaces the cached Sheets client's methods with an in-memory UpdateLog tab. Returns its data rows. */
function installFakeUpdateLog(rows: string[][]): string[][] {
  process.env.GOOGLE_SERVICE_ACCOUNT_EMAIL = "test@example.com";
  process.env.GOOGLE_PRIVATE_KEY = "test-key";
  process.env.GOOGLE_SHEET_ID = "test-sheet";

  const column = (letter: string) => letter.charCodeAt(0) - 65;
  Object.assign(getSheetsClient().spreadsheets, {
    get: async () => ({ data: { sheets: [{ properties: { sheetId: 1, title: "UpdateLog" } }] } }),
    batchUpdate: async (params: { requestBody: { requests: DeleteRequest[] } }) => {
      for (const { deleteDimension } of params.requestBody.requests) {
        const { startIndex, endIndex } = deleteDimension.range;
        rows.splice(startIndex - 1, endIndex - startIndex);
      }
    },
    values: {
      get: async ({ range }: { range: string }) => {
        const match = /^UpdateLog!A2:([A-F])$/.exec(range);
        assert.ok(match, `unexpected read range ${range}`);
        return { data: { values: rows.map((row) => row.slice(0, column(match[1]) + 1)) } };
      },
      append: async (params: { requestBody: { values: string[][] } }) => {
        rows.push(...params.requestBody.values.map((row) => [...row]));
      },
      update: async (params: { range: string; requestBody: { values: string[][] } }) => {
        const match = /^UpdateLog!([A-F])(\d+)(?::([A-F])\2)?$/.exec(params.range);
        assert.ok(match, `unexpected write range ${params.range}`);
        const values = params.requestBody.values[0];
        assert.equal(values.length, column(match[3] ?? match[1]) - column(match[1]) + 1);
        rows[Number(match[2]) - 2].splice(column(match[1]), values.length, ...values);
      },
    },
  });
  return rows;
}

/** Serves UpdateLog reads from readUpdateLog and leaves every month sheet empty. */
function installWeeklyReportSheets(readUpdateLog: () => string[][]): void {
  installFakeUpdateLog([]);
  Object.assign(getSheetsClient().spreadsheets.values, {
    get: async ({ range }: { range: string }) => ({
      data: { values: range.startsWith("UpdateLog!") ? readUpdateLog() : [] },
    }),
  });
}

async function main() {
  console.log("\n=======================================================");
  console.log("  Email Claim Tests");
  console.log("=======================================================\n");

  // decideClaim
  await test("an email with no record is claimed as attempt 1 on a new row", () => {
    assert.deepEqual(decideClaim(undefined, now), { claim: true, attempt: 1, rowNumber: null });
  });
  for (const status of ["completed", "alerted", "needs_review"]) {
    await test(`an email with status ${status} is never claimed again`, () => {
      assert.deepEqual(decideClaim(record({ status, startedAt: STALE }), now), { claim: false });
    });
  }
  await test("a failed email under the limit is claimed as the next attempt on its own row", () => {
    const row = ["gmail_x", "failed", iso(FRESH), iso(FRESH), "boom", "attempt 2/3: boom"];
    const parsed = parseExternalRecords([row]).get("gmail_x");
    assert.deepEqual(decideClaim(parsed, now), { claim: true, attempt: 3, rowNumber: 2 });
  });
  await test("a failed email at the limit is not claimed", () => {
    const row = ["gmail_x", "failed", iso(STALE), iso(STALE), "boom", "attempt 3/3"];
    const parsed = parseExternalRecords([row]).get("gmail_x");
    assert.deepEqual(decideClaim(parsed, now), { claim: false });
  });
  await test("a legacy row stuck in processing is claimed as attempt 2", () => {
    const row = ["gmail_x", "processing", iso(STALE), "", "Sync in progress", ""];
    const parsed = parseExternalRecords([row]).get("gmail_x");
    assert.deepEqual(decideClaim(parsed, now), { claim: true, attempt: 2, rowNumber: 2 });
  });
  await test("a stale third try is not claimed", () => {
    assert.deepEqual(decideClaim(record({ startedAt: STALE, attempts: 3 }), now), { claim: false });
  });
  await test("a processing email becomes claimable only after 150 seconds", () => {
    assert.deepEqual(decideClaim(record({ startedAt: FRESH }), now), { claim: false });
    assert.deepEqual(decideClaim(record({ startedAt: now - 150_000 }), now), { claim: false });
    assert.deepEqual(decideClaim(record({ startedAt: now - 150_001 }), now), {
      claim: true,
      attempt: 2,
      rowNumber: 7,
    });
  });
  await test("a processing email with no readable start time is not claimed", () => {
    assert.deepEqual(decideClaim(record({ startedAt: null }), now), { claim: false });
  });
  await test("an unknown status is not claimed", () => {
    assert.deepEqual(decideClaim(record({ status: "mystery", startedAt: STALE }), now), { claim: false });
    assert.deepEqual(decideClaim(record({ status: "", startedAt: STALE }), now), { claim: false });
  });

  // failureStatus
  await test("failureStatus asks for review from the third attempt", () => {
    assert.equal(failureStatus(1), "failed");
    assert.equal(failureStatus(2), "failed");
    assert.equal(failureStatus(3), "needs_review");
    assert.equal(failureStatus(4), "needs_review");
  });

  // needsOwnerReview
  await test("needs_review needs the owner", () => {
    assert.equal(needsOwnerReview(record({ status: "needs_review" }), now), true);
  });
  await test("failed needs the owner only at the attempt limit", () => {
    assert.equal(needsOwnerReview(record({ status: "failed", attempts: 3 }), now), true);
    assert.equal(needsOwnerReview(record({ status: "failed", attempts: 2 }), now), false);
  });
  await test("a third try killed mid-flight needs the owner", () => {
    assert.equal(needsOwnerReview(record({ startedAt: STALE, attempts: 3 }), now), true);
  });
  await test("processing that is fresh, undated or under the limit does not need the owner", () => {
    assert.equal(needsOwnerReview(record({ startedAt: FRESH, attempts: 3 }), now), false);
    assert.equal(needsOwnerReview(record({ startedAt: null, attempts: 3 }), now), false);
    assert.equal(needsOwnerReview(record({ startedAt: STALE, attempts: 2 }), now), false);
  });
  await test("missing, alerted and completed records do not need the owner", () => {
    assert.equal(needsOwnerReview(undefined, now), false);
    assert.equal(needsOwnerReview(record({ status: "alerted", attempts: 3 }), now), false);
    assert.equal(needsOwnerReview(record({ status: "completed", attempts: 3 }), now), false);
  });
  for (const [status, ageDays, expected] of [
    ["failed", 4, true],
    ["processing", 4, true],
    ["failed", 2, false],
    ["failed", 8, false],
    ["processing", 8, false],
    ["completed", 4, false],
    ["alerted", 4, false],
  ] as const) {
    const verb = expected ? "needs" : "does not need";
    await test(`a first attempt left ${status} for ${ageDays} days ${verb} the owner`, () => {
      const old = record({ status, attempts: 1, startedAt: now - ageDays * DAY_MS });
      assert.equal(needsOwnerReview(old, now), expected);
    });
  }

  // parseExternalRecords and formatAttempt
  await test("a legacy row parses to attempt 1", () => {
    const records = parseExternalRecords([
      ["gmail_x", "processing", "2026-12-31T10:00:00.000Z", "", "Sync in progress", ""],
    ]);
    assert.deepEqual(records.get("gmail_x"), {
      externalId: "gmail_x",
      rowNumber: 2,
      status: "processing",
      startedAt: Date.parse("2026-12-31T10:00:00.000Z"),
      details: "Sync in progress",
      attempts: 1,
    });
  });
  await test("column F is only an attempt count when it starts with one", () => {
    const attemptsFor = (cell: string) =>
      parseExternalRecords([["gmail_x", "failed", "", "", "", cell]]).get("gmail_x")?.attempts;
    assert.equal(attemptsFor("attempt 2/3"), 2);
    assert.equal(attemptsFor("attempt 3/3: boom"), 3);
    assert.equal(attemptsFor("error on attempt 3"), 1);
  });
  await test("the last row wins when an id appears twice", () => {
    const records = parseExternalRecords([
      ["gmail_x", "processing", iso(STALE), "", "", ""],
      ["gmail_y", "completed", iso(STALE), "", "", ""],
      ["gmail_x", "completed", iso(FRESH), "", "", ""],
    ]);
    assert.equal(records.size, 2);
    assert.equal(records.get("gmail_x")?.status, "completed");
    assert.equal(records.get("gmail_x")?.rowNumber, 4);
  });
  await test("short rows parse and rows with an empty id are skipped without shifting row numbers", () => {
    const records = parseExternalRecords([[], ["", "completed"], ["gmail_x"], ["gmail_y", "failed", "not a date"]]);
    assert.deepEqual([...records.keys()], ["gmail_x", "gmail_y"]);
    assert.deepEqual(records.get("gmail_x"), {
      externalId: "gmail_x",
      rowNumber: 4,
      status: "",
      startedAt: null,
      details: "",
      attempts: 1,
    });
    assert.equal(records.get("gmail_y")?.startedAt, null);
  });
  await test("formatAttempt writes the count and an optional reason", () => {
    assert.equal(formatAttempt(2), "attempt 2/3");
    assert.equal(formatAttempt(2, "boom"), "attempt 2/3: boom");
  });

  // summarizeEmailSync
  const LOGGED = "Card expense: SGD 5 at Toast Box (Txn: txn_1)";
  await test("the summary counts logged, duplicate and flagged payment emails only", () => {
    const records = parseExternalRecords([
      ["gmail_1", "completed", iso(now - DAY_MS), "", LOGGED, ""],
      ["gmail_2", "completed", iso(now - DAY_MS), "", "Skipped duplicate: Card expense SGD 5 at Toast Box", ""],
      ["gmail_3", "alerted", iso(now - DAY_MS), "", "boom", "attempt 3/3"],
      ["gmail_4", "completed", iso(now - DAY_MS), "", "Non-transaction email: Newsletter", ""],
      ["gmail_5", "completed", iso(now - 8 * DAY_MS), "", LOGGED, ""],
      ["123456789", "completed", iso(now - DAY_MS), "", LOGGED, ""],
    ]);
    assert.deepEqual(summarizeEmailSync(records.values(), now), {
      seen: 3,
      logged: 1,
      duplicates: 1,
      flagged: 1,
      unresolved: 0,
    });
  });
  for (const status of ["failed", "needs_review"]) {
    await test(`a ${status} email counts as unresolved, not flagged`, () => {
      assert.deepEqual(summarizeEmailSync([record({ status })], now), {
        seen: 1,
        logged: 0,
        duplicates: 0,
        flagged: 0,
        unresolved: 1,
      });
    });
  }
  await test("failed, needs_review and stale processing are unresolved, fresh processing is not counted", () => {
    const records = [
      record({ status: "failed" }),
      record({ status: "needs_review" }),
      record({ status: "processing", startedAt: STALE }),
      record({ status: "processing", startedAt: FRESH }),
    ];
    assert.deepEqual(summarizeEmailSync(records, now), { seen: 3, logged: 0, duplicates: 0, flagged: 0, unresolved: 3 });
  });
  await test("the summary window follows the days argument and skips undated records", () => {
    const records = [
      record({ status: "failed", startedAt: now - 2 * DAY_MS }),
      record({ status: "failed", startedAt: null }),
    ];
    assert.equal(summarizeEmailSync(records, now, 1).seen, 0);
    assert.equal(summarizeEmailSync(records, now, 3).seen, 1);
  });

  // selectRowsToTrim
  const yesterday = iso(now - DAY_MS);
  await test("trimming skips recent email rows and takes the oldest others", () => {
    const rows = [
      ["gmail_1", "completed", yesterday],
      ["gmail_2", "completed", yesterday],
      ["101", "completed", yesterday],
      ["102", "completed", yesterday],
      ["103", "completed", yesterday],
      ["104", "completed", yesterday],
    ];
    assert.deepEqual(selectRowsToTrim(rows, 3, now), [4, 5, 6]);
  });
  await test("nothing is trimmed at or under the cap", () => {
    const rows = [["101", "completed", yesterday], ["102", "completed", yesterday]];
    assert.deepEqual(selectRowsToTrim(rows, 3, now), []);
    assert.deepEqual(selectRowsToTrim(rows, 2, now), []);
  });
  await test("email rows older than 7 days or with no readable date can be trimmed", () => {
    const rows = [
      ["gmail_old", "completed", iso(now - 8 * DAY_MS)],
      ["gmail_undated", "completed"],
      ["gmail_new", "completed", yesterday],
    ];
    assert.deepEqual(selectRowsToTrim(rows, 1, now), [2, 3]);
  });
  await test("trimming stops when only protected rows are left", () => {
    const rows = [
      ["gmail_1", "completed", yesterday],
      ["101", "completed", yesterday],
      ["gmail_2", "completed", yesterday],
    ];
    assert.deepEqual(selectRowsToTrim(rows, 1, now), [3]);
  });

  // Storage functions in lib/finance.ts, which use the real clock
  const startedLongAgo = iso(Date.now() - 200_000);
  const startedJustNow = iso(Date.now() - 10_000);
  const isRecent = (cell: string) => Math.abs(Date.now() - Date.parse(cell)) < 5_000;

  await test("claiming a new email appends a processing row and blocks a second claim in this process", async () => {
    const rows = installFakeUpdateLog([]);
    assert.equal(await claimExternalId("gmail_new"), true);
    assert.equal(rows.length, 1);
    const [id, status, started, finished, details, attempt] = rows[0];
    assert.deepEqual(
      [id, status, finished, details, attempt],
      ["gmail_new", "processing", "", "Sync in progress", "attempt 1/3"]
    );
    assert.ok(isRecent(started));

    // Even if the sheet row now looks retryable, this process is still working on it.
    rows[0][1] = "failed";
    assert.equal(await claimExternalId("gmail_new"), false);
    assert.equal(rows.length, 1);
  });
  await test("claiming a stuck legacy email reuses its row as attempt 2", async () => {
    const rows = installFakeUpdateLog([
      ["101", "completed", startedLongAgo, startedLongAgo, "", ""],
      ["gmail_stuck", "processing", startedLongAgo, "", "Sync in progress", ""],
    ]);
    assert.equal(await claimExternalId("gmail_stuck"), true);
    assert.equal(rows.length, 2);
    assert.equal(rows[1][1], "processing");
    assert.ok(isRecent(rows[1][2]));
    assert.equal(rows[1][5], "attempt 2/3");
  });
  await test("a refused claim writes nothing and does not block a later claim", async () => {
    const rows = installFakeUpdateLog([["gmail_busy", "processing", startedJustNow, "", "Sync in progress", "attempt 1/3"]]);
    const before = structuredClone(rows);
    assert.equal(await claimExternalId("gmail_busy"), false);
    assert.deepEqual(rows, before);
    rows[0][2] = startedLongAgo;
    assert.equal(await claimExternalId("gmail_busy"), true);
  });
  await test("an email that keeps failing is claimed three times, then left for review", async () => {
    const rows = installFakeUpdateLog([]);
    const outcomes: string[] = [];
    for (let i = 0; i < 3; i++) {
      assert.equal(await claimExternalId("gmail_bad"), true);
      outcomes.push(await markExternalIdFailed("gmail_bad", "boom"));
    }
    assert.deepEqual(outcomes, ["failed", "failed", "needs_review"]);
    assert.equal(await claimExternalId("gmail_bad"), false);
    assert.equal(rows.length, 1);
    assert.equal(rows[0][1], "needs_review");
    assert.equal(rows[0][5], "attempt 3/3");
  });
  await test("a failure keeps the start time and shortens the reason", async () => {
    const rows = installFakeUpdateLog([["gmail_f", "processing", startedLongAgo, "", "Sync in progress", "attempt 2/3"]]);
    assert.equal(await markExternalIdFailed("gmail_f", "x".repeat(400)), "failed");
    assert.equal(rows[0][2], startedLongAgo);
    assert.ok(isRecent(rows[0][3]));
    assert.equal(rows[0][4], "x".repeat(300));
    assert.equal(rows[0][5], "attempt 2/3");
  });
  await test("a failure or review with no existing row appends a full one", async () => {
    const rows = installFakeUpdateLog([]);
    assert.equal(await markExternalIdFailed("gmail_a", "boom"), "failed");
    await markExternalIdNeedsReview("gmail_b", "unreadable");
    assert.deepEqual(
      rows.map(([id, status, , , details, attempt]) => [id, status, details, attempt]),
      [
        ["gmail_a", "failed", "boom", "attempt 1/3"],
        ["gmail_b", "needs_review", "unreadable", "attempt 1/3"],
      ]
    );
    assert.ok(rows.every((row) => isRecent(row[2]) && isRecent(row[3])));
  });
  await test("needs_review sets the reason and keeps column F", async () => {
    const rows = installFakeUpdateLog([["gmail_r", "processing", startedLongAgo, "", "Sync in progress", "attempt 2/3: boom"]]);
    await markExternalIdNeedsReview("gmail_r", "no amount found");
    assert.ok(isRecent(rows[0][3]));
    rows[0][3] = "";
    assert.deepEqual(rows[0], ["gmail_r", "needs_review", startedLongAgo, "", "no amount found", "attempt 2/3: boom"]);
  });
  await test("alerted changes only the status, and a missing row is left alone", async () => {
    const rows = installFakeUpdateLog([["gmail_r", "needs_review", startedLongAgo, startedJustNow, "boom", "attempt 3/3"]]);
    await markExternalIdAlerted("gmail_missing");
    await markExternalIdAlerted("gmail_r");
    assert.deepEqual(rows, [["gmail_r", "alerted", startedLongAgo, startedJustNow, "boom", "attempt 3/3"]]);
  });
  await test("alerted never overwrites an email that was resolved meanwhile", async () => {
    const rows = installFakeUpdateLog([
      ["gmail_done", "completed", startedLongAgo, startedJustNow, "Not a payment", ""],
      ["gmail_r", "needs_review", startedLongAgo, startedJustNow, "boom", "attempt 3/3"],
    ]);
    await markExternalIdAlerted("gmail_done");
    await markExternalIdAlerted("gmail_r");
    assert.deepEqual(rows.map((row) => row[1]), ["completed", "alerted"]);
  });
  await test("a processed email is not claimed again", async () => {
    installFakeUpdateLog([]);
    assert.equal(await claimExternalId("gmail_done"), true);
    await markExternalIdProcessed("gmail_done", "Card expense (Txn: txn_1)");
    assert.equal(await claimExternalId("gmail_done"), false);
    assert.equal((await getExternalRecords()).get("gmail_done")?.details, "Card expense (Txn: txn_1)");
  });
  await test("claimExternalIdAttempt returns the attempt number, or 0 when refused", async () => {
    installFakeUpdateLog([]);
    assert.equal(await claimExternalIdAttempt("gmail_n"), 1);
    assert.equal(await claimExternalIdAttempt("gmail_n"), 0);
    await markExternalIdFailed("gmail_n", "boom");
    assert.equal(await claimExternalIdAttempt("gmail_n"), 2);
    await markExternalIdFailed("gmail_n", "boom");
    assert.equal(await claimExternalIdAttempt("gmail_n"), 3);
    await markExternalIdFailed("gmail_n", "boom");
    assert.equal(await claimExternalIdAttempt("gmail_n"), 0);
  });
  await test("claimExternalId still answers true, then false for an immediate second claim", async () => {
    installFakeUpdateLog([]);
    assert.equal(await claimExternalId("gmail_bool"), true);
    assert.equal(await claimExternalId("gmail_bool"), false);
  });
  await test("the row cap never deletes recent email rows", async () => {
    const rows = installFakeUpdateLog([
      ["gmail_1", "completed", startedJustNow],
      ["101", "completed", startedJustNow],
      ["102", "completed", startedJustNow],
    ]);
    assert.equal(await capUpdateLogSheet(2), 1);
    assert.deepEqual(rows.map((row) => row[0]), ["gmail_1", "102"]);
    assert.equal(await capUpdateLogSheet(2), 0);
  });
  await test("pruning drops expired Telegram ids, then trims around recent email rows", async () => {
    const rows = installFakeUpdateLog([
      ["101", "completed", iso(Date.now() - 8 * DAY_MS)],
      ["gmail_1", "completed", startedJustNow],
      ["102", "completed", startedJustNow],
      ["103", "completed", startedJustNow],
    ]);
    assert.deepEqual(await pruneUpdateLog(7, 2), { prunedCount: 2, remainingCount: 2 });
    assert.deepEqual(rows.map((row) => row[0]), ["gmail_1", "103"]);
  });

  // Weekly report line in lib/proactive.ts
  await test("the weekly line is left out when the records could not be read", () => {
    assert.deepEqual(formatEmailSyncLines(null), []);
  });
  await test("the weekly line counts seen and logged emails", () => {
    assert.deepEqual(formatEmailSyncLines({ seen: 23, logged: 23, duplicates: 0, flagged: 0, unresolved: 0 }), [
      "📬 Payment emails: 23 seen, 23 logged",
    ]);
  });
  await test("the weekly line mentions skipped duplicates", () => {
    assert.deepEqual(formatEmailSyncLines({ seen: 25, logged: 23, duplicates: 2, flagged: 0, unresolved: 0 }), [
      "📬 Payment emails: 25 seen, 23 logged, 2 duplicates skipped",
    ]);
    assert.deepEqual(formatEmailSyncLines({ seen: 24, logged: 23, duplicates: 1, flagged: 0, unresolved: 0 }), [
      "📬 Payment emails: 24 seen, 23 logged, 1 duplicate skipped",
    ]);
  });
  await test("the weekly line mentions emails flagged to the owner, after any duplicates", () => {
    assert.deepEqual(formatEmailSyncLines({ seen: 26, logged: 23, duplicates: 1, flagged: 2, unresolved: 0 }), [
      "📬 Payment emails: 26 seen, 23 logged, 1 duplicate skipped, 2 flagged to you",
    ]);
    assert.deepEqual(formatEmailSyncLines({ seen: 24, logged: 23, duplicates: 0, flagged: 1, unresolved: 0 }), [
      "📬 Payment emails: 24 seen, 23 logged, 1 flagged to you",
    ]);
  });
  await test("unresolved emails add a second line", () => {
    assert.deepEqual(formatEmailSyncLines({ seen: 24, logged: 23, duplicates: 0, flagged: 0, unresolved: 1 }), [
      "📬 Payment emails: 24 seen, 23 logged",
      "⚠️ 1 not logged yet. I retry these each night and message you about any I can't read.",
    ]);
    assert.deepEqual(formatEmailSyncLines({ seen: 26, logged: 23, duplicates: 0, flagged: 0, unresolved: 3 }), [
      "📬 Payment emails: 26 seen, 23 logged",
      "⚠️ 3 not logged yet. I retry these each night and message you about any I can't read.",
    ]);
  });

  const weekly: WeeklyReportData = {
    thisWeekExpenses: 120,
    lastWeekExpenses: 100,
    percentChange: 20,
    currency: "SGD",
    topCategories: [{ category: "Food", amount: 120, percentage: 100 }],
    transactionCount: 4,
    emailSync: null,
  };
  const weeklyText = [
    "📊 Weekly Spending Report:",
    "",
    "• This week: $120.00 SGD (4 transactions)",
    "• Last week: $100.00 SGD (+20.0% vs last week)",
    "",
    "🏷️ Top Spending Categories:",
    "  1. Food: $120.00 (100.0%)",
  ].join("\n");
  await test("the weekly report is unchanged without an email summary", () => {
    assert.equal(formatWeeklyReport(weekly), weeklyText);
  });
  await test("the weekly report ends with the payment email line after a blank line", () => {
    const emailSync = { seen: 23, logged: 23, duplicates: 0, flagged: 0, unresolved: 0 };
    assert.equal(
      formatWeeklyReport({ ...weekly, emailSync }),
      `${weeklyText}\n\n📬 Payment emails: 23 seen, 23 logged`
    );
  });
  await test("the weekly report data counts this week's email records", async () => {
    installWeeklyReportSheets(() => [
      ["gmail_1", "completed", startedJustNow, startedJustNow, LOGGED, "attempt 1/3"],
    ]);
    const data = await aggregateWeeklyReport();
    assert.deepEqual(data.emailSync, { seen: 1, logged: 1, duplicates: 0, flagged: 0, unresolved: 0 });
  });
  await test("the weekly report still builds when the email records cannot be read", async () => {
    const readError = new Error("sheet unavailable");
    installWeeklyReportSheets(() => {
      throw readError;
    });
    const logged: unknown[][] = [];
    const originalError = console.error;
    console.error = (...args: unknown[]) => {
      logged.push(args);
    };
    try {
      const data = await aggregateWeeklyReport();
      assert.equal(data.emailSync, null);
      assert.equal(data.transactionCount, 0);
    } finally {
      console.error = originalError;
    }
    assert.deepEqual(logged, [["weekly.email_sync_failed", readError]]);
  });

  console.log(`\n  ${passed} passed, ${failed} failed\n`);
  if (failed > 0) process.exit(1);
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
