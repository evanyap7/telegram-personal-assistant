/**
 * Reliability regression tests: Phase 1 hardening (stale-update detection, error reporting,
 * Telegram timeouts/429 cap, workout "unreadable" context, credential redaction).
 * Route-level tests (webhook, crons) are not here: those modules can't load under this
 * runner (extensionless "next/server", multi-line type imports) until handlers are extracted.
 *
 * Usage:
 *   node --experimental-strip-types --import ./scripts/bench/register.mjs scripts/test-reliability.ts
 */

import assert from "node:assert/strict";
import { describeWorkoutContext } from "../lib/agent/ego-prompt";
import { resolveFailureReply } from "../lib/agent/ego-reply";
import {
  STALE_PROCESSING_MS,
  UPDATE_LOG_CAP,
  findRecentDuplicateTransaction,
  formatSingaporeTimestamp,
  invalidateSheetCache,
  isStaleProcessing,
} from "../lib/finance";
import { timeStage } from "../lib/timing";
import {
  REPORT_COOLDOWN_MS,
  formatErrorReport,
  reportError,
  resetReportThrottle,
  shouldReport,
} from "../lib/report-error";
import { redactForPersistence } from "../lib/chat-history";
import { getGmailClient, getSheetsClient } from "../lib/google";
import { parseSingaporeDate } from "../lib/date-parser";
import { answerTelegramCallback, sendTelegramMessage } from "../lib/telegram";
import {
  buildPaymentEmailQuery,
  classifyParsedEmail,
  emailLedgerId,
  getNotificationHeader,
  listPaymentEmailIds,
  parseAiEmailReply,
  parseEmailTransactionRegex,
  resolveTransactionDate,
  syncEmailTransactions,
} from "../lib/paylah-sync";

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

type FetchCall = { url: string; body: string; hasSignal: boolean };

async function withFetch<T>(
  responder: (call: FetchCall, index: number) => Response,
  run: (calls: FetchCall[]) => Promise<T>
): Promise<T> {
  const original = globalThis.fetch;
  const calls: FetchCall[] = [];
  globalThis.fetch = (async (input: unknown, init?: RequestInit) => {
    const call: FetchCall = {
      url: String(input),
      body: typeof init?.body === "string" ? init.body : "",
      hasSignal: init?.signal instanceof AbortSignal,
    };
    calls.push(call);
    return responder(call, calls.length - 1);
  }) as typeof fetch;
  try {
    return await run(calls);
  } finally {
    globalThis.fetch = original;
  }
}

const ok = () => new Response(JSON.stringify({ ok: true, result: {} }), { status: 200 });

/** A Claude API response whose reply is the given text. */
const claudeReply = (text: string) =>
  new Response(
    JSON.stringify({
      type: "message",
      id: "msg_test",
      role: "assistant",
      model: "test-model",
      content: [{ type: "text", text }],
      stop_reason: "end_turn",
      stop_sequence: null,
      usage: { input_tokens: 1, output_tokens: 1 },
    }),
    { status: 200, headers: { "content-type": "application/json" } }
  );

/** Keeps expected error logs and timing lines out of the test output. Passes the errors to `run`. */
async function withMutedConsole<T>(run: (errors: string[]) => Promise<T>): Promise<T> {
  const { error, log } = console;
  const errors: string[] = [];
  console.error = (...args: unknown[]) => errors.push(args.map(String).join(" "));
  console.log = () => {};
  try {
    return await run(errors);
  } finally {
    Object.assign(console, { error, log });
  }
}

/** Runs with Date.now() fixed at the given time. */
async function withClockAt<T>(nowMs: number, run: () => Promise<T>): Promise<T> {
  const original = Date.now;
  Date.now = () => nowMs;
  try {
    return await run();
  } finally {
    Date.now = original;
  }
}

/** Replaces the cached Gmail client's message methods, so nothing reaches Google. */
function installFakeGmail(methods: Record<string, unknown>) {
  process.env.GOOGLE_CLIENT_ID = "test-client";
  process.env.GOOGLE_CLIENT_SECRET = "test-secret";
  process.env.GOOGLE_REFRESH_TOKEN = "test-refresh";
  Object.assign(getGmailClient().users.messages, methods);
}

type SheetWrite = { range: string; requestBody: { values: string[][] } };

const LEDGER_TAB = "Jan 2027";

/** Replaces the cached Sheets client's methods with in-memory UpdateLog and ledger tabs. */
function installFakeSheets(rows: string[][], ledger: string[][] = []) {
  invalidateSheetCache();
  process.env.GOOGLE_SERVICE_ACCOUNT_EMAIL = "test@example.com";
  process.env.GOOGLE_PRIVATE_KEY = "test-key";
  process.env.GOOGLE_SHEET_ID = "test-sheet";

  const tabFor = (range: string) =>
    range.startsWith("UpdateLog!") ? rows : range.includes(LEDGER_TAB) ? ledger : [];
  Object.assign(getSheetsClient().spreadsheets, {
    get: async () => ({ data: { sheets: [{ properties: { sheetId: 1, title: LEDGER_TAB } }] } }),
    batchUpdate: async () => ({ data: {} }),
    values: {
      get: async ({ range }: { range: string }) => ({
        // Like the real API, which returns every cell as text.
        data: { values: tabFor(range).map((row) => row.map(String)) },
      }),
      append: async ({ range, requestBody }: SheetWrite) => {
        tabFor(range).push(...requestBody.values.map((row) => [...row]));
      },
      update: async ({ range, requestBody }: SheetWrite) => {
        const match = /^UpdateLog!B(\d+)/.exec(range);
        if (match) rows[Number(match[1]) - 2].splice(1, requestBody.values[0].length, ...requestBody.values[0]);
      },
    },
  });
}

/** Makes the next ledger read fail once. Call after installFakeSheets. */
function installFailingLedgerRead(): { failed: boolean } {
  const state = { failed: false };
  const { values } = getSheetsClient().spreadsheets;
  const get = values.get as unknown as (params: { range: string }) => Promise<unknown>;
  Object.assign(values, {
    get: async (params: { range: string }) => {
      if (!state.failed && params.range.includes(LEDGER_TAB)) {
        state.failed = true;
        throw new Error("ledger read failed");
      }
      return get(params);
    },
  });
  return state;
}

async function main() {
  console.log("\n=======================================================");
  console.log("  Reliability Tests");
  console.log("=======================================================\n");

  process.env.TELEGRAM_BOT_TOKEN = "test-token";
  process.env.TELEGRAM_ALLOWED_USER_ID = "111";
  process.env.TELEGRAM_WEBHOOK_SECRET = "hook-secret";
  process.env.CRON_SECRET = "cron-secret";

  await test("describeWorkoutContext(undefined) says the store is unreadable", () => {
    const text = describeWorkoutContext(undefined);
    assert.match(text, /could not be read/);
    assert.doesNotMatch(text, /There is no active workout session/);
  });
  await test("describeWorkoutContext(null) still means no session", () => {
    assert.equal(describeWorkoutContext(null), "There is no active workout session.");
  });
  await test("resolveFailureReply only replies when something already happened", () => {
    assert.equal(resolveFailureReply(false), null);
    assert.ok(resolveFailureReply(true));
  });

  await test("isStaleProcessing: only old processing rows are stale", () => {
    const now = 1_000_000_000;
    const old = now - STALE_PROCESSING_MS - 1;
    const fresh = now - STALE_PROCESSING_MS + 1;
    assert.equal(isStaleProcessing({ status: "processing", startedAt: old }, now), true);
    assert.equal(isStaleProcessing({ status: "processing", startedAt: fresh }, now), false);
    assert.equal(isStaleProcessing({ status: "completed", startedAt: old }, now), false);
    assert.equal(isStaleProcessing({ status: "failed", startedAt: old }, now), false);
    assert.equal(isStaleProcessing({ status: "processing", startedAt: null }, now), false);
  });

  await test("UPDATE_LOG_CAP is positive and bounded", () => {
    assert.ok(UPDATE_LOG_CAP >= 100 && UPDATE_LOG_CAP <= 2000);
  });
  await test("timeStage measures duration and returns result", async () => {
    const res = await withMutedConsole(() => timeStage("dedupe", async () => 42));
    assert.equal(res, 42);
  });

  await test("shouldReport throttles the same event inside the cooldown", () => {
    resetReportThrottle();
    assert.equal(shouldReport("a", 0), true);
    assert.equal(shouldReport("a", REPORT_COOLDOWN_MS - 1), false);
    assert.equal(shouldReport("b", 1), true);
    assert.equal(shouldReport("a", REPORT_COOLDOWN_MS + 1), true);
  });
  await test("formatErrorReport truncates long details", () => {
    const text = formatErrorReport("cron.x", new Error("e".repeat(1000)), "update 5");
    assert.ok(text.includes("cron.x (update 5)"));
    assert.ok(text.length < 400);
  });
  await test("reportError DMs the owner once, then stays quiet", async () => {
    resetReportThrottle();
    await withFetch(ok, async (calls) => {
      await reportError("cron.test", new Error("boom"));
      await reportError("cron.test", new Error("boom again"));
      assert.equal(calls.length, 1);
      assert.match(calls[0].body, /"chat_id":111/);
      assert.match(calls[0].body, /boom/);
    });
  });
  await test("reportError never throws when Telegram is down", async () => {
    resetReportThrottle();
    await withFetch(
      () => new Response("nope", { status: 500 }),
      async () => {
        await reportError("cron.down", new Error("x"));
      }
    );
  });

  await test("redactForPersistence hides credential-looking text only", () => {
    assert.equal(redactForPersistence("my wifi password is hunter2"), "[redacted: possible credential]");
    assert.equal(redactForPersistence("locker PIN 4821"), "[redacted: possible credential]");
    assert.equal(redactForPersistence("lunch was $12"), "lunch was $12");
  });

  await test("Telegram calls carry an abort signal", async () => {
    await withFetch(ok, async (calls) => {
      await sendTelegramMessage(1, "hi");
      assert.equal(calls.length, 1);
      assert.equal(calls[0].hasSignal, true);
    });
  });
  await test("429 with a long retry_after fails fast instead of sleeping", async () => {
    const started = Date.now();
    await withFetch(
      () =>
        new Response(JSON.stringify({ ok: false, parameters: { retry_after: 60 } }), {
          status: 429,
        }),
      async (calls) => {
        await assert.rejects(sendTelegramMessage(1, "hi"), /429/);
        assert.equal(calls.length, 1);
      }
    );
    assert.ok(Date.now() - started < 2000, "must not wait out a 60s retry_after");
  });
  await test("429 with a short retry_after retries once and succeeds", async () => {
    await withFetch(
      (_call, index) =>
        index === 0
          ? new Response(JSON.stringify({ ok: false, parameters: { retry_after: 1 } }), {
              status: 429,
            })
          : ok(),
      async (calls) => {
        await sendTelegramMessage(1, "hi");
        assert.equal(calls.length, 2);
      }
    );
  });

  const dropped = () =>
    new TypeError("fetch failed", {
      cause: Object.assign(new Error("read ECONNRESET"), { code: "ECONNRESET" }),
    });
  await test("a dropped Telegram connection is retried", async () => {
    await withFetch(
      (_call, index) => {
        if (index === 0) throw dropped();
        return ok();
      },
      async (calls) => {
        await answerTelegramCallback("cb", "Expense removed!");
        assert.equal(calls.length, 2);
      }
    );
  });
  await test("a lasting Telegram outage gives up and names the method and cause", async () => {
    await withFetch(
      () => {
        throw dropped();
      },
      async (calls) => {
        await assert.rejects(
          answerTelegramCallback("cb"),
          /Telegram answerCallbackQuery failed: fetch failed \(ECONNRESET\)/
        );
        assert.equal(calls.length, 3);
      }
    );
  });
  await test("a Telegram timeout is not retried", async () => {
    await withFetch(
      () => {
        throw new DOMException("The operation was aborted due to timeout", "TimeoutError");
      },
      async (calls) => {
        await assert.rejects(sendTelegramMessage(1, "hi"), /timeout/);
        assert.equal(calls.length, 1);
      }
    );
  });

  const fairPriceSubject = "Your FairPrice Group app receipt";
  const fairPriceBody = (summary: string) =>
    `Your FairPrice Group receipt Your payment is complete Hi Alex, This is your summary for Payment Ref. C-12345678 . Summary ${summary} Apple Pay (**** 1234) Total savings $0.73 View purchase details Note: Do not reply to this email. For further assistance, please visit our Help Center .`;
  await test("FairPrice receipt: merchant, method and reference", () => {
    const parsed = parseEmailTransactionRegex(
      fairPriceSubject,
      fairPriceBody("Total $6.57 Paid By $6.57")
    );
    assert.equal(parsed?.merchant, "FairPrice");
    assert.equal(parsed?.amount, 6.57);
    assert.equal(parsed?.paymentMethod, "Apple Pay");
    assert.equal(parsed?.referenceNumber, "C-12345678");
  });
  await test("FairPrice receipt: logs what was paid, not a discount or pre-promo total", () => {
    const amount = (summary: string) =>
      parseEmailTransactionRegex(fairPriceSubject, fairPriceBody(summary))?.amount;
    assert.equal(amount("Discounts 20% Off Discount PP -$1.70 Total $6.80 Paid By $6.80"), 6.8);
    assert.equal(amount("Total $3.85 PromoCode: ABC123 -$3.75 Paid By $0.10"), 0.1);
    assert.equal(amount("Total $1,234.50 Paid By $1,234.50"), 1234.5);
  });
  await test("'Do not reply to this email' is never taken as a merchant", () => {
    assert.equal(
      parseEmailTransactionRegex("Your receipt", "Total $5.00 paid. Do not reply to this email. Thanks"),
      null
    );
  });
  await test("card alerts still parse their merchant", () => {
    const parsed = parseEmailTransactionRegex("Card alert", "SGD 12.30 was charged at Toast Box on 01 Jan");
    assert.equal(parsed?.merchant, "Toast Box");
    assert.equal(parsed?.amount, 12.3);
  });
  await test("paying with Apple Pay does not make it an Apple receipt", () => {
    assert.doesNotMatch(getNotificationHeader("FairPrice", "Apple Pay", "expense"), /Apple/);
    assert.match(getNotificationHeader("Apple", "Credit Card", "expense"), /Apple Receipt/);
  });

  await test("parseAiEmailReply reads a plain JSON reply", () => {
    const parsed = parseAiEmailReply('{"isTransaction":true,"amount":6.57,"merchant":"FairPrice"}');
    assert.equal(parsed.amount, 6.57);
    assert.equal(parsed.unreadable, undefined);
    assert.deepEqual(parseAiEmailReply('{"isTransaction":false}'), { isTransaction: false });
  });
  await test("parseAiEmailReply reads JSON inside a code fence or prose", () => {
    const expected = { isTransaction: true, amount: 6.57 };
    const json = JSON.stringify(expected);
    assert.deepEqual(parseAiEmailReply("```json\n" + json + "\n```"), expected);
    assert.deepEqual(parseAiEmailReply(`Here you go: ${json} Hope that helps`), expected);
  });
  await test("parseAiEmailReply marks anything else as unreadable", () => {
    const replies = [
      "I could not find a transaction",
      "",
      '{"isTransaction":"yes"}',
      "[1,2]",
      '{"isTransaction":true,"amount":',
      '{"isTransaction":true,}',
    ];
    for (const reply of replies) {
      assert.deepEqual(parseAiEmailReply(reply), { isTransaction: false, unreadable: true }, reply);
    }
  });

  await test("classifyParsedEmail: a payment with an amount is a transaction", () => {
    assert.equal(classifyParsedEmail("Your receipt", { isTransaction: true, amount: 6.57 }), "transaction");
  });
  await test("classifyParsedEmail: an unreadable reply is retried, even for a receipt", () => {
    assert.equal(
      classifyParsedEmail("Your receipt", { isTransaction: false, unreadable: true }),
      "unreadable"
    );
  });
  await test("classifyParsedEmail: a payment without a positive amount needs review", () => {
    assert.equal(classifyParsedEmail("Order placed", { isTransaction: true }), "needs_review");
    assert.equal(classifyParsedEmail("Order placed", { isTransaction: true, amount: 0 }), "needs_review");
  });
  await test("classifyParsedEmail: a receipt or alert read as no payment needs review", () => {
    assert.equal(
      classifyParsedEmail("Your FairPrice Group app receipt", { isTransaction: false }),
      "needs_review"
    );
    assert.equal(classifyParsedEmail("TRANSACTION ALERT", { isTransaction: false }), "needs_review");
  });
  await test("classifyParsedEmail: other mail is not a payment", () => {
    assert.equal(classifyParsedEmail("50% off this weekend", { isTransaction: false }), "not_payment");
  });

  await test("buildPaymentEmailQuery keeps the senders and adds the time window", () => {
    const query = buildPaymentEmailQuery("3d");
    assert.ok(query.endsWith("newer_than:3d"));
    assert.ok(query.includes("from:(dbs.com"));
  });

  await test("listPaymentEmailIds follows pages and stops at maxResults", async () => {
    const pages: Record<string, { messages: { id: string }[]; nextPageToken?: string }> = {
      first: { messages: [{ id: "a" }, { id: "b" }], nextPageToken: "second" },
      second: { messages: [{ id: "c" }, { id: "d" }] },
    };
    const tokens: string[] = [];
    installFakeGmail({
      list: async ({ pageToken = "first" }: { pageToken?: string }) => {
        tokens.push(pageToken);
        return { data: pages[pageToken] };
      },
    });
    assert.deepEqual(await listPaymentEmailIds({ newerThan: "3d", maxResults: 10 }), ["a", "b", "c", "d"]);
    assert.deepEqual(await listPaymentEmailIds({ newerThan: "3d", maxResults: 3 }), ["a", "b", "c"]);
    assert.deepEqual(await listPaymentEmailIds({ newerThan: "3d", maxResults: 2 }), ["a", "b"]);
    assert.deepEqual(tokens, ["first", "second", "first", "second", "first"]);
  });
  await test("syncEmailTransactions records every email it cannot log", async () => {
    process.env.ANTHROPIC_API_KEY = "test-key";

    const subjects: Record<string, string> = {
      garbled: "Hello",
      receipt: "Your receipt",
      promo: "Weekend picks",
    };
    installFakeGmail({
      get: async ({ id }: { id: string }) => {
        if (!subjects[id]) throw new Error("gmail down");
        return { data: { payload: { headers: [{ name: "Subject", value: subjects[id] }] } } };
      },
    });
    const rows: string[][] = [];
    installFakeSheets(rows);

    const aiReply = (call: FetchCall) =>
      claudeReply(call.body.includes(subjects.garbled) ? "Sorry, no idea" : '{"isTransaction":false}');
    try {
      await withMutedConsole(async (errors) => {
        const result = await withFetch(aiReply, () =>
          syncEmailTransactions({ messageIds: ["broken", "garbled", "receipt", "promo"] })
        );
        assert.deepEqual(result, { scanned: 4, logged: 0, items: [] });
        assert.deepEqual(errors, ["Failed to process Gmail message broken: Error: gmail down"]);
      });
    } finally {
      delete process.env.ANTHROPIC_API_KEY;
    }

    const recorded = Object.fromEntries(rows.map((row) => [row[0], [row[1], row[4]]]));
    assert.deepEqual(recorded, {
      gmail_broken: ["failed", "gmail down"],
      gmail_garbled: ["failed", "Could not read the email"],
      gmail_receipt: ["needs_review", "No amount found: Your receipt"],
      gmail_promo: ["completed", "Non-transaction email: Weekend picks"],
    });
  });

  // A bank alert that carries no date of its own, received on 1 Jan 2027 at 6:40 PM.
  const ALERT_RECEIVED_AT = 1798800000000;
  const bankAlert = async () => ({
    data: {
      internalDate: String(ALERT_RECEIVED_AT),
      payload: {
        headers: [{ name: "Subject", value: "Transaction Alerts" }],
        body: {
          data: Buffer.from("PayLah! Transaction Ref: ABC123 Amount: SGD 5.00 To: Toast Box").toString("base64url"),
        },
      },
    },
  });
  const syncBankAlert = (responder: (call: FetchCall) => Response = ok) =>
    withMutedConsole(() =>
      withFetch(responder, async (calls) => {
        const { logged } = await syncEmailTransactions({ messageIds: ["m1"] });
        return { logged, cards: calls.filter((call) => call.url.includes("api.telegram.org")).length };
      })
    );
  // First attempt: the ledger row is written, then marking the email as done fails.
  const failAfterLedgerWrite = async () => {
    installFakeGmail({ get: bankAlert });
    const rows: string[][] = [];
    const ledger: string[][] = [];
    installFakeSheets(rows, ledger);

    const { values } = getSheetsClient().spreadsheets;
    const update = values.update as unknown as (params: SheetWrite) => Promise<void>;
    let markerFailed = false;
    Object.assign(values, {
      update: async (params: SheetWrite) => {
        if (!markerFailed && params.requestBody.values[0][0] === "completed") {
          markerFailed = true;
          throw new Error("marker write failed");
        }
        return update(params);
      },
    });
    const { logged } = await syncBankAlert();
    assert.equal(logged, 0);
    assert.equal(rows[0][1], "failed");
    assert.deepEqual(ledger.map((row) => row[0]), ["txn_gmail_m1"]);
    return { rows, ledger };
  };

  await test("a bank alert retried after its ledger row was written is not logged twice", async () => {
    const { rows, ledger } = await failAfterLedgerWrite();
    assert.deepEqual(await syncBankAlert(), { logged: 0, cards: 0 });
    assert.equal(ledger.length, 1);
    assert.equal(rows[0][1], "completed");
    assert.equal(rows[0][4], "Already logged on an earlier attempt (Txn: txn_gmail_m1)");
  });
  await test("a retried bank alert whose ledger row was deleted is not logged again", async () => {
    const { rows, ledger } = await failAfterLedgerWrite();
    ledger[0][7] = "deleted";
    assert.deepEqual(await syncBankAlert(), { logged: 0, cards: 0 });
    assert.equal(ledger.length, 1);
    assert.equal(rows[0][1], "completed");
    assert.equal(rows[0][4], "Already logged on an earlier attempt (Txn: txn_gmail_m1)");
  });
  await test("a retried bank alert logs nothing when the ledger cannot be read", async () => {
    const { rows, ledger } = await failAfterLedgerWrite();
    const ledgerRead = installFailingLedgerRead();
    assert.deepEqual(await syncBankAlert(), { logged: 0, cards: 0 });
    assert.equal(ledgerRead.failed, true);
    assert.equal(ledger.length, 1);
    assert.equal(rows[0][1], "failed");
  });

  await test("a retried email that was already logged is not reported when it reads badly", async () => {
    const { rows, ledger } = await failAfterLedgerWrite();
    installFakeGmail({
      get: async () => ({ data: { payload: { headers: [{ name: "Subject", value: "Hello" }] } } }),
    });
    process.env.ANTHROPIC_API_KEY = "test-key";
    try {
      const result = await syncBankAlert((call) =>
        call.url.includes("api.telegram.org") ? ok() : claudeReply("Sorry, no idea")
      );
      assert.deepEqual(result, { logged: 0, cards: 0 });
    } finally {
      delete process.env.ANTHROPIC_API_KEY;
    }
    assert.equal(ledger.length, 1);
    assert.deepEqual([rows[0][1], rows[0][4]], [
      "completed",
      "Already logged on an earlier attempt (Txn: txn_gmail_m1)",
    ]);
  });
  await test("a late retry of a bank alert skips a payment Apple Wallet already logged", async () => {
    const rows: string[][] = [];
    const walletTime = formatSingaporeTimestamp(ALERT_RECEIVED_AT - 2 * 60_000);
    const ledger = [
      ["txn_wallet", walletTime, "expense", "5", "SGD", "Food", "Toast Box (Apple Pay)", "active", ""],
    ];
    installFakeSheets(rows, ledger);

    installFakeGmail({
      get: async () => {
        throw new Error("gmail down");
      },
    });
    await withClockAt(ALERT_RECEIVED_AT + 60_000, () => syncBankAlert());
    assert.equal(rows[0][1], "failed");

    installFakeGmail({ get: bankAlert });
    const retry = await withClockAt(ALERT_RECEIVED_AT + 6 * 60 * 60_000, () => syncBankAlert());
    assert.deepEqual(retry, { logged: 0, cards: 0 });
    assert.deepEqual(ledger.map((row) => row[0]), ["txn_wallet"]);
    assert.equal(rows[0][1], "completed");
    assert.match(rows[0][4], /^Skipped duplicate/);
  });
  await test("a first attempt logs nothing when the duplicate check cannot read the ledger", async () => {
    const rows: string[][] = [];
    const walletTime = formatSingaporeTimestamp(ALERT_RECEIVED_AT - 2 * 60_000);
    const ledger = [
      ["txn_wallet", walletTime, "expense", "5", "SGD", "Food", "Toast Box (Apple Pay)", "active", ""],
    ];
    installFakeGmail({ get: bankAlert });
    installFakeSheets(rows, ledger);
    const ledgerRead = installFailingLedgerRead();

    assert.deepEqual(await syncBankAlert(), { logged: 0, cards: 0 });
    assert.equal(ledgerRead.failed, true);
    assert.deepEqual(ledger.map((row) => row[0]), ["txn_wallet"]);
    assert.deepEqual([rows[0][1], rows[0][4]], ["failed", "ledger read failed"]);
  });
  await test("the duplicate check only throws on a failed ledger read when asked to", async () => {
    installFakeSheets([]);
    installFailingLedgerRead();
    assert.equal(await findRecentDuplicateTransaction("Toast Box", 5, "expense"), null);

    installFailingLedgerRead();
    await assert.rejects(
      findRecentDuplicateTransaction("Toast Box", 5, "expense", 14, Date.now(), { failOnReadError: true }),
      /ledger read failed/
    );
  });
  await test("a payment email with no date is logged at the time it arrived", async () => {
    const { ledger } = await failAfterLedgerWrite();
    assert.equal(ledger[0][1], "01 Jan 2027 @ 6:40 PM");
  });

  await test("emailLedgerId gives each email one fixed ledger id", () => {
    assert.equal(emailLedgerId("18c2f0aa11bb22cc"), "txn_gmail_18c2f0aa11bb22cc");
    assert.match(emailLedgerId("18c2f0aa11bb22cc"), /^txn_[a-zA-Z0-9_-]+$/);
  });
  await test("resolveTransactionDate falls back to when the email arrived", () => {
    const receivedAt = 1798800000000;
    assert.equal(resolveTransactionDate(undefined, receivedAt).getTime(), receivedAt);
    assert.equal(resolveTransactionDate("", receivedAt).getTime(), receivedAt);
    assert.deepEqual(resolveTransactionDate("2027-01-01", receivedAt), parseSingaporeDate("2027-01-01"));
    assert.ok(Math.abs(resolveTransactionDate(undefined, null).getTime() - Date.now()) < 5_000);
  });

  console.log(`\n  ${passed} passed, ${failed} failed\n`);
  if (failed > 0) process.exit(1);
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
