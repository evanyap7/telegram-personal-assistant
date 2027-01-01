/**
 * Receipt sweep tests: retry rounds, the time budget, the owner alert and the dismiss button id.
 * Everything runs against an in-memory fake, so there are no Gmail, Sheets or Telegram calls.
 *
 * Usage:
 *   node --experimental-strip-types --import ./scripts/bench/register.mjs scripts/test-receipt-sweep.ts
 */

import assert from "node:assert/strict";
import {
  MAX_EMAIL_ATTEMPTS,
  STALE_CLAIM_MS,
  failureStatus,
  type EmailClaimStatus,
  type ExternalRecord,
} from "../lib/email-claims";
import {
  SWEEP_BATCH_SIZE,
  SWEEP_BUDGET_MS,
  formatSweepAlert,
  parseSweepDismissId,
  runReceiptSweep,
  type SweepDeps,
  type SweepEmailMeta,
  type SweepKeyboard,
} from "../lib/receipt-sweep";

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

const START = Date.parse("2027-01-02T12:00:00Z");

type Outcome = "log" | "fail";

/** An in-memory mailbox and UpdateLog. Emails are logged unless `outcomes` says otherwise. */
function createFake(ids: string[]) {
  const records = new Map<string, ExternalRecord>();
  const outcomes = new Map<string, Outcome>();
  const syncCalls: string[][] = [];
  const alerts: Array<{ text: string; keyboard: SweepKeyboard }> = [];
  const alertedIds: string[] = [];
  const clock = { now: START };

  function setRecord(
    id: string,
    status: EmailClaimStatus,
    options: { attempts?: number; ageMs?: number; details?: string } = {}
  ) {
    const externalId = `gmail_${id}`;
    records.set(externalId, {
      externalId,
      rowNumber: records.get(externalId)?.rowNumber ?? records.size + 2,
      status,
      startedAt: clock.now - (options.ageMs ?? 0),
      details: options.details ?? "",
      attempts: options.attempts ?? 1,
    });
  }

  const deps: SweepDeps = {
    listMessageIds: async () => ids,
    getRecords: async () => new Map(records),
    syncMessages: async (messageIds) => {
      syncCalls.push([...messageIds]);
      let logged = 0;
      for (const id of messageIds) {
        const attempts = (records.get(`gmail_${id}`)?.attempts ?? 0) + 1;
        if (outcomes.get(id) === "fail") {
          setRecord(id, failureStatus(attempts), { attempts });
        } else {
          setRecord(id, "completed", { attempts });
          logged++;
        }
      }
      return { logged };
    },
    getMessageMeta: async (messageId) => meta(messageId),
    markAlerted: async (externalId) => {
      alertedIds.push(externalId);
      const record = records.get(externalId);
      if (record) records.set(externalId, { ...record, status: "alerted" });
    },
    sendAlert: async (text, keyboard) => {
      alerts.push({ text, keyboard });
    },
    now: () => clock.now,
  };

  return { deps, records, outcomes, syncCalls, alerts, alertedIds, clock, setRecord };
}

function meta(messageId: string, overrides: Partial<SweepEmailMeta> = {}): SweepEmailMeta {
  return {
    messageId,
    from: "FairPrice Group <noreply@fairprice.com.sg>",
    subject: "Your FairPrice Group app receipt",
    date: "1 Jan 2027, 7:42 pm",
    ...overrides,
  };
}

const A = "18c2f0aa11bb22c1";
const B = "18c2f0aa11bb22c2";
const C = "18c2f0aa11bb22c3";
const D = "18c2f0aa11bb22c4";
const DAY_MS = 24 * 60 * 60 * 1000;

/** Keeps expected error logs out of the test output and returns them. */
async function captureErrors(run: () => Promise<unknown>): Promise<unknown[][]> {
  const original = console.error;
  const errors: unknown[][] = [];
  console.error = (...args: unknown[]) => {
    errors.push(args);
  };
  try {
    await run();
  } finally {
    console.error = original;
  }
  return errors;
}

/** The email ids behind an alert's buttons, in the order shown. */
function dismissIds(keyboard: SweepKeyboard): Array<string | null> {
  return keyboard.inline_keyboard.map(([button]) => parseSweepDismissId(button.callback_data));
}

async function main() {
  console.log("\n=======================================================");
  console.log("  Receipt Sweep Tests");
  console.log("=======================================================\n");

  await test("nothing pending: no sync and no alert", async () => {
    const fake = createFake([A, B]);
    fake.setRecord(A, "completed");
    fake.setRecord(B, "alerted", { attempts: 3 });
    assert.deepEqual(await runReceiptSweep(fake.deps), {
      scanned: 2,
      attempted: 0,
      logged: 0,
      alerted: 0,
      unresolved: 0,
      timedOut: false,
    });
    assert.equal(fake.syncCalls.length, 0);
    assert.equal(fake.alerts.length, 0);
  });

  await test("an email with no record is synced once and counted as logged", async () => {
    const fake = createFake([A]);
    const result = await runReceiptSweep(fake.deps);
    assert.deepEqual(fake.syncCalls, [[A]]);
    assert.deepEqual(result, {
      scanned: 1,
      attempted: 1,
      logged: 1,
      alerted: 0,
      unresolved: 0,
      timedOut: false,
    });
  });

  await test("an email that always fails is tried 3 times, then reported once", async () => {
    const fake = createFake([A]);
    fake.outcomes.set(A, "fail");
    const result = await runReceiptSweep(fake.deps);
    assert.deepEqual(fake.syncCalls, [[A], [A], [A]]);
    assert.equal(fake.alerts.length, 1);
    assert.deepEqual(fake.alertedIds, [`gmail_${A}`]);
    assert.deepEqual(result, {
      scanned: 1,
      attempted: 3,
      logged: 0,
      alerted: 1,
      unresolved: 0,
      timedOut: false,
    });
  });

  await test("an email that never gets a record stops after 3 rounds and counts as unresolved", async () => {
    const fake = createFake([A]);
    let calls = 0;
    fake.deps.syncMessages = async () => {
      calls++;
      return { logged: 0 };
    };
    const result = await runReceiptSweep(fake.deps);
    assert.equal(calls, MAX_EMAIL_ATTEMPTS);
    assert.equal(fake.alerts.length, 0);
    assert.deepEqual(result, {
      scanned: 1,
      attempted: 3,
      logged: 0,
      alerted: 0,
      unresolved: 1,
      timedOut: false,
    });
  });

  await test("a stale processing record is retried, a fresh one is not", async () => {
    const fake = createFake([A, B]);
    fake.setRecord(A, "processing", { ageMs: STALE_CLAIM_MS + 1 });
    fake.setRecord(B, "processing", { ageMs: 1000 });
    await runReceiptSweep(fake.deps);
    assert.deepEqual(fake.syncCalls, [[A]]);
    assert.equal(fake.alerts.length, 0);
  });

  await test("a second sweep does nothing", async () => {
    const fake = createFake([A, B]);
    fake.outcomes.set(B, "fail");
    await runReceiptSweep(fake.deps);
    assert.equal(fake.records.get(`gmail_${A}`)?.status, "completed");
    assert.equal(fake.records.get(`gmail_${B}`)?.status, "alerted");

    fake.syncCalls.length = 0;
    fake.alerts.length = 0;
    await runReceiptSweep(fake.deps);
    assert.equal(fake.syncCalls.length, 0);
    assert.equal(fake.alerts.length, 0);
  });

  await test("a failed alert rejects and marks nothing as alerted", async () => {
    const fake = createFake([A]);
    fake.setRecord(A, "needs_review", { attempts: 3 });
    fake.deps.sendAlert = async () => {
      throw new Error("telegram down");
    };
    await assert.rejects(runReceiptSweep(fake.deps), /telegram down/);
    assert.deepEqual(fake.alertedIds, []);
  });

  await test("running past the budget stops syncing and sets timedOut", async () => {
    const ids = Array.from({ length: 25 }, (_, i) => `18c2f0aa11bb2${100 + i}`);
    const fake = createFake(ids);
    const sync = fake.deps.syncMessages;
    fake.deps.syncMessages = async (messageIds) => {
      const result = await sync(messageIds);
      fake.clock.now += SWEEP_BUDGET_MS + 1;
      return result;
    };
    const result = await runReceiptSweep(fake.deps);
    assert.deepEqual(fake.syncCalls, [ids.slice(0, 3)]);
    assert.deepEqual(result, {
      scanned: 25,
      attempted: 3,
      logged: 3,
      alerted: 0,
      unresolved: 22,
      timedOut: true,
    });
  });

  await test("budgetMs and batchSize options are honoured", async () => {
    const fake = createFake([A, B]);
    const sync = fake.deps.syncMessages;
    fake.deps.syncMessages = async (messageIds) => {
      const result = await sync(messageIds);
      fake.clock.now += 50;
      return result;
    };
    const result = await runReceiptSweep(fake.deps, { budgetMs: 10, batchSize: 1 });
    assert.deepEqual(fake.syncCalls, [[A]]);
    assert.equal(result.timedOut, true);
    assert.equal(result.unresolved, 1);
  });

  await test("emails are synced 3 at a time by default", async () => {
    assert.equal(SWEEP_BATCH_SIZE, 3);
    const fake = createFake([A, B, C, D]);
    await runReceiptSweep(fake.deps);
    assert.deepEqual(fake.syncCalls, [[A, B, C], [D]]);
  });

  await test("the budget leaves a minute of the 120s limit for the alert", () => {
    assert.equal(SWEEP_BUDGET_MS, 60_000);
  });

  await test("a stale claim on its last attempt is reported, not retried", async () => {
    const fake = createFake([A]);
    fake.setRecord(A, "processing", { attempts: 3, ageMs: STALE_CLAIM_MS + 1 });
    const result = await runReceiptSweep(fake.deps);
    assert.equal(fake.syncCalls.length, 0);
    assert.equal(fake.alerts.length, 1);
    assert.deepEqual(fake.alertedIds, [`gmail_${A}`]);
    assert.equal(result.alerted, 1);
    assert.equal(result.unresolved, 0);
  });

  await test("an email that left Gmail's 3 day list is still reported", async () => {
    const fake = createFake([]);
    fake.setRecord(A, "needs_review", { attempts: 3, ageMs: 5 * DAY_MS });
    const result = await runReceiptSweep(fake.deps);
    assert.deepEqual(dismissIds(fake.alerts[0].keyboard), [A]);
    assert.deepEqual(fake.alertedIds, [`gmail_${A}`]);
    assert.equal(fake.syncCalls.length, 0);
    assert.deepEqual(result, {
      scanned: 0,
      attempted: 0,
      logged: 0,
      alerted: 1,
      unresolved: 0,
      timedOut: false,
    });
  });

  await test("records that are not emails are never reported", async () => {
    const fake = createFake([]);
    fake.setRecord(A, "needs_review", { attempts: 3 });
    const record = fake.records.get(`gmail_${A}`)!;
    fake.records.clear();
    fake.records.set("12345", { ...record, externalId: "12345" });
    await runReceiptSweep(fake.deps);
    assert.equal(fake.alerts.length, 0);
  });

  await test("the alert lists the oldest email first, unknown start times before all", async () => {
    const fake = createFake([A, B, C, D]);
    fake.setRecord(A, "needs_review", { attempts: 3, ageMs: 2 * DAY_MS });
    fake.setRecord(B, "needs_review", { attempts: 3, ageMs: DAY_MS });
    fake.setRecord(C, "needs_review", { attempts: 3, ageMs: 3 * DAY_MS });
    fake.setRecord(D, "needs_review", { attempts: 3 });
    fake.records.set(`gmail_${D}`, { ...fake.records.get(`gmail_${D}`)!, startedAt: null });
    await runReceiptSweep(fake.deps);
    assert.deepEqual(dismissIds(fake.alerts[0].keyboard), [D, C, A, B]);
  });

  await test("12 emails to review: the 10 oldest are listed and marked, the 2 newest wait", async () => {
    const ids = Array.from({ length: 12 }, (_, i) => `18c2f0aa11bb2${100 + i}`);
    const fake = createFake(ids);
    // Newest first, as Gmail lists them.
    ids.forEach((id, i) => fake.setRecord(id, "needs_review", { attempts: 3, ageMs: i * 60_000 }));
    const oldest = [...ids].reverse().slice(0, 10);
    const result = await runReceiptSweep(fake.deps);
    const { text, keyboard } = fake.alerts[0];
    assert.match(text, /could not log \(12\)/);
    assert.match(text, /\n10\. /);
    assert.doesNotMatch(text, /\n11\. /);
    assert.match(text, /and 2 more, shown after tomorrow's check\./);
    assert.deepEqual(dismissIds(keyboard), oldest);
    assert.deepEqual(fake.alertedIds, oldest.map((id) => `gmail_${id}`));
    for (const id of ids.slice(0, 2)) {
      assert.equal(fake.records.get(`gmail_${id}`)?.status, "needs_review");
    }
    assert.equal(result.alerted, 10);
    assert.equal(result.unresolved, 0);
  });

  await test("an email whose details cannot be loaded is still reported", async () => {
    const fake = createFake([A, B]);
    fake.setRecord(A, "needs_review", { attempts: 3 });
    fake.setRecord(B, "needs_review", { attempts: 3 });
    fake.deps.getMessageMeta = async (messageId) => {
      if (messageId === A) throw new Error("404");
      return meta(messageId);
    };
    await captureErrors(() => runReceiptSweep(fake.deps));
    assert.match(fake.alerts[0].text, /\n1\. \(could not load this email\)\n\n2\. FairPrice/);
    assert.deepEqual(fake.alertedIds, [`gmail_${A}`, `gmail_${B}`]);
  });

  await test("an email that cannot be loaded is described by its recorded details, and logged", async () => {
    const details = "No amount found: Your FairPrice Group app receipt";
    const metaError = new Error("404");
    const fake = createFake([A]);
    fake.setRecord(A, "needs_review", { details });
    fake.deps.getMessageMeta = async () => {
      throw metaError;
    };
    const errors = await captureErrors(() => runReceiptSweep(fake.deps));
    assert.ok(fake.alerts[0].text.includes(`\n1. ${details}\n`), fake.alerts[0].text);
    assert.deepEqual(errors, [["sweep.meta_failed", A, metaError]]);
  });

  await test("formatSweepAlert: exact copy", () => {
    const { text, keyboard } = formatSweepAlert(
      [meta(A), meta(B, { from: "", subject: "Order 42", date: "" })],
      2
    );
    assert.equal(
      text,
      [
        "⚠️ Payment emails I could not log (2)",
        "",
        "1. FairPrice Group <noreply@fairprice.com.sg>",
        "   Your FairPrice Group app receipt",
        "   1 Jan 2027, 7:42 pm",
        "",
        "2. Order 42",
        "",
        'To log one, send it as usual, for example "6.57 fairprice".',
      ].join("\n")
    );
    assert.deepEqual(keyboard.inline_keyboard, [
      [{ text: "1: Not a payment", callback_data: `sweep_dismiss:${A}` }],
      [{ text: "2: Not a payment", callback_data: `sweep_dismiss:${B}` }],
    ]);
  });

  await test("formatSweepAlert: the 'and N more' line sits right before the last line", () => {
    const { text } = formatSweepAlert([meta(A)], 4);
    assert.ok(
      text.endsWith(
        '\n\nand 3 more, shown after tomorrow\'s check.\nTo log one, send it as usual, for example "6.57 fairprice".'
      )
    );
  });

  await test("formatSweepAlert: Markdown characters in a subject are left alone", () => {
    const subject = "Your_receipt *50%* [now]";
    const { text, keyboard } = formatSweepAlert([meta(A, { subject })], 1);
    assert.ok(text.includes(`   ${subject}\n`));
    assert.deepEqual(keyboard.inline_keyboard, [
      [{ text: "1: Not a payment", callback_data: `sweep_dismiss:${A}` }],
    ]);
  });

  await test("parseSweepDismissId accepts only a dismiss action with a hex id", () => {
    assert.equal(parseSweepDismissId("sweep_dismiss:18c2f0aa11bb22cc"), "18c2f0aa11bb22cc");
    for (const data of [
      "sweep_dismiss:",
      "sweep_dismiss:zz",
      "wallet_undo:18c2f0aa11bb22cc",
      "sweep_dismiss:18c2f0aa11bb22cc:extra",
      "sweep_dismiss:18c2f0aa11bb22cc\n",
      "sweep_dismiss:18c2f0a",
      `sweep_dismiss:${"a".repeat(33)}`,
    ]) {
      assert.equal(parseSweepDismissId(data), null, JSON.stringify(data));
    }
  });

  console.log(`\n  ${passed} passed, ${failed} failed\n`);
  if (failed > 0) process.exit(1);
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
