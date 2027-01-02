/**
 * Statement reconcile tests: reading the model's reply, the Telegram message and buttons,
 * and the add, fix and close taps. Everything runs against in-memory fakes, so there are
 * no Telegram, Sheets or model calls.
 *
 * Usage:
 *   node --experimental-strip-types --import ./scripts/bench/register.mjs scripts/test-statement-reconcile.ts
 */

import assert from "node:assert/strict";
import type { FinanceTransaction, TransactionInput } from "../lib/finance";
import type { UndoPayload } from "../lib/pending-actions";
import type { InlineKeyboardMarkup } from "../lib/telegram";
import { DocumentTooLargeError, MAX_DOCUMENT_BYTES } from "../lib/telegram-files";
import type { LedgerRow, StatementRow } from "../lib/statement-match";
import {
  StatementTooLongError,
  isEncryptedPdf,
  looksLikePdf,
  parseStatementReply,
  type StatementRead,
  type StatementReadResult,
} from "../lib/statement-reader";
import {
  MAX_MESSAGE_LENGTH,
  MAX_MISMATCH_LISTED,
  MAX_MISSING_LISTED,
  buildReconcileKeyboard,
  formatReconcileMessage,
  handleReconcileCallback,
  handleStatementPdf,
  isPdfDocument,
  parseReconcileCallback,
  statementRowId,
  toLedgerRows,
  type ReconcileDeps,
  type ReconcileState,
} from "../lib/statement-reconcile";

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

const OWNER = 111;
const CHAT = 222;
const PDF = new TextEncoder().encode("%PDF-1.7\n1 0 obj\n<< /Type /Catalog >>\nendobj\n");
const LOCKED_PDF = new TextEncoder().encode("%PDF-1.7\ntrailer\n<< /Encrypt 5 0 R >>\n");

function row(
  date: string,
  description: string,
  amount: number,
  extra: Partial<StatementRow> = {}
): StatementRow {
  return { date, description, amount, direction: "out", internal: false, category: "Other", ...extra };
}

/** One of each outcome: two missing (one income), one different amount, one match, one internal. */
function sampleStatement(): StatementRead {
  return {
    account: "DBS Multiplier 1234",
    accountType: "deposit",
    currency: "SGD",
    periodStart: "2026-12-01",
    periodEnd: "2026-12-31",
    openingBalance: 1000,
    closingBalance: 3923.73,
    rows: [
      row("2026-12-03", "FAIRPRICE XTRA", 6.57, { category: "Groceries" }),
      row("2026-12-05", "GRAB*RIDE", 14.2, { category: "Transport" }),
      row("2026-12-07", "KOUFU", 5.5, { category: "Dining" }),
      row("2026-12-10", "PAYLAH TOP-UP", 50, { internal: true }),
      row("2026-12-15", "SALARY ACME", 3000, { direction: "in", category: "Salary" }),
    ],
  };
}

function sampleLedger(): LedgerRow[] {
  return [
    { transactionId: "txn_a", date: "2026-12-07", type: "expense", amount: 5.5, currency: "SGD", description: "Koufu lunch" },
    { transactionId: "txn_b", date: "2026-12-05", type: "expense", amount: 12.4, currency: "SGD", description: "Grab ride" },
    { transactionId: "txn_c", date: "2026-12-20", type: "expense", amount: 9, currency: "SGD", description: "Cash hawker" },
  ];
}

interface FakeOptions {
  pdf?: Uint8Array;
  download?: Error;
  read?: StatementReadResult | Error;
  ledger?: LedgerRow[] | Error;
  rates?: Record<string, number>;
}

/** In-memory Telegram, ledger and saved state. Saved state is copied, as a sheet would. */
function createFake(options: FakeOptions = {}) {
  const sent: Array<{ text: string; keyboard?: InlineKeyboardMarkup }> = [];
  const edits: Array<{ text: string; keyboard?: InlineKeyboardMarkup }> = [];
  const removedKeyboards: number[] = [];
  const answers: string[] = [];
  const completed: string[] = [];
  const reports: string[] = [];
  const states = new Map<string, { userId: number; state: ReconcileState }>();
  const ledgerIds = new Set<string>();
  const added: TransactionInput[][] = [];
  const amountChanges: Array<{ transactionId: string; amount: number; currency: string }> = [];
  const undos: UndoPayload[] = [];
  const calls = { download: 0, read: 0, existingIds: 0 };
  const switches = {
    dropStateUpdates: false,
    existingIdsError: false,
    editError: false,
    undoError: false,
    amountRowGone: false,
    holdExistingIds: null as Promise<void> | null,
  };

  const deps: ReconcileDeps = {
    send: async (_chatId, text, keyboard) => {
      sent.push({ text, keyboard });
    },
    edit: async (_chatId, _messageId, text, keyboard) => {
      if (switches.editError) throw new Error("message is not modified");
      edits.push({ text, keyboard });
    },
    removeKeyboard: async (_chatId, messageId) => {
      removedKeyboards.push(messageId);
    },
    answer: async (_callbackId, text) => {
      answers.push(text ?? "");
    },
    downloadPdf: async () => {
      calls.download++;
      if (options.download) throw options.download;
      return options.pdf ?? PDF;
    },
    readStatement: async () => {
      calls.read++;
      const read = options.read ?? { kind: "statement", statement: sampleStatement() };
      if (read instanceof Error) throw read;
      return read;
    },
    loadLedger: async () => {
      const ledger = options.ledger ?? sampleLedger();
      if (ledger instanceof Error) throw ledger;
      return ledger;
    },
    convert: async (amount, from) => {
      const rate = options.rates?.[from];
      return rate === undefined ? undefined : Math.round(amount * rate * 100) / 100;
    },
    saveState: async (userId, state) => {
      const token = `00000000000000a${states.size}`;
      states.set(token, { userId, state: structuredClone(state) });
      return token;
    },
    loadState: async (token, userId) => {
      const saved = states.get(token);
      return saved && saved.userId === userId ? structuredClone(saved.state) : null;
    },
    updateState: async (token, userId, state) => {
      if (switches.dropStateUpdates) return;
      states.set(token, { userId, state: structuredClone(state) });
    },
    existingIds: async (ids) => {
      calls.existingIds++;
      if (switches.holdExistingIds) await switches.holdExistingIds;
      if (switches.existingIdsError) throw new Error("Sheets is down");
      return new Set(ids.filter((id) => ledgerIds.has(id)));
    },
    addRows: async (rows) => {
      added.push(rows);
      for (const item of rows) ledgerIds.add(item.transactionId ?? "");
    },
    setAmount: async (transactionId, amount, currency) => {
      if (switches.amountRowGone) return false;
      amountChanges.push({ transactionId, amount, currency });
      return true;
    },
    registerUndo: async (_userId, action) => {
      if (switches.undoError) throw new Error("undo store is down");
      undos.push(action);
    },
    markCompleted: async (_updateId, status) => {
      completed.push(status);
    },
    report: async (event) => {
      reports.push(event);
    },
  };

  return {
    deps, sent, edits, removedKeyboards, answers, completed, reports, states, ledgerIds,
    added, amountChanges, undos, calls, switches,
  };
}

type Fake = ReturnType<typeof createFake>;

async function sendStatement(fake: Fake, fileSize?: number) {
  await handleStatementPdf(
    { chatId: CHAT, userId: OWNER, fileId: "file-1", fileSize, updateId: 1 },
    fake.deps
  );
}

/** Sends the sample statement and returns the token its buttons carry. */
async function openList(fake: Fake): Promise<string> {
  await sendStatement(fake);
  const token = [...fake.states.keys()][0];
  assert.ok(token, "a list should have been saved");
  return token;
}

async function tap(fake: Fake, data: string, userId = OWNER) {
  await handleReconcileCallback(
    { callbackId: "cb", callbackData: data, userId, chatId: CHAT, messageId: 9, updateId: 2 },
    fake.deps
  );
}

function buttonTexts(keyboard?: InlineKeyboardMarkup): string[] {
  return (keyboard?.inline_keyboard ?? []).flat().map((button) => button.text);
}

function reply(rows: unknown[], extra: Record<string, unknown> = {}): string {
  return JSON.stringify({
    kind: "statement",
    account: " DBS Multiplier 1234 ",
    accountType: "deposit",
    currency: "SGD",
    periodStart: "2026-12-01",
    periodEnd: "2026-12-31",
    openingBalance: 1000,
    closingBalance: 990,
    rows,
    ...extra,
  });
}

async function main() {
  console.log("\n🧪 Statement reconcile tests\n");

  // ---- reading the model's reply ----

  await test("a reply becomes statement rows with direction and internal flags", () => {
    const result = parseStatementReply(
      reply([
        { d: "2026-12-03", t: " FAIRPRICE XTRA ", a: 6.57, o: true, i: false, c: "Groceries" },
        { d: "2026-12-15", t: "SALARY", a: 3000, o: false, i: false, c: "Salary" },
        { d: "2026-12-10", t: "PAYLAH TOP-UP", a: 50, o: true, i: true, c: "Other" },
      ])
    );
    assert.equal(result.kind, "statement");
    if (result.kind !== "statement") return;
    assert.equal(result.statement.account, "DBS Multiplier 1234");
    assert.deepEqual(result.statement.rows[0], {
      date: "2026-12-03",
      description: "FAIRPRICE XTRA",
      amount: 6.57,
      direction: "out",
      internal: false,
      category: "Groceries",
    });
    assert.equal(result.statement.rows[1].direction, "in");
    assert.equal(result.statement.rows[2].internal, true);
    assert.equal(result.statement.openingBalance, 1000);
  });

  await test("the period is put in order and widened to cover every row", () => {
    const result = parseStatementReply(
      reply(
        [
          { d: "2026-11-29", t: "EARLY", a: 1, o: true, i: false, c: "Other" },
          { d: "2027-01-02", t: "LATE", a: 1, o: true, i: false, c: "Other" },
        ],
        { periodStart: "2026-12-31", periodEnd: "2026-12-01" }
      )
    );
    assert.equal(result.kind, "statement");
    if (result.kind !== "statement") return;
    assert.equal(result.statement.periodStart, "2026-11-29");
    assert.equal(result.statement.periodEnd, "2027-01-02");
  });

  await test("a null balance is read as no balance", () => {
    const result = parseStatementReply(reply([], { openingBalance: null, closingBalance: null }));
    assert.equal(result.kind, "statement");
    if (result.kind !== "statement") return;
    assert.equal(result.statement.openingBalance, undefined);
    assert.equal(result.statement.closingBalance, undefined);
  });

  await test("a reply wrapped in a code fence is still read", () => {
    const result = parseStatementReply("```json\n" + reply([]) + "\n```");
    assert.equal(result.kind, "statement");
  });

  await test("a file that is not a statement is passed through with its message", () => {
    const result = parseStatementReply('{"kind":"not_statement","message":"This is a receipt."}');
    assert.deepEqual(result, { kind: "not_statement", message: "This is a receipt." });
  });

  await test("a reply with a bad date, a negative amount or no JSON is rejected", () => {
    const good = { d: "2026-12-03", t: "X", a: 1, o: true, i: false, c: "Other" };
    assert.throws(() => parseStatementReply(reply([{ ...good, d: "3 Dec" }])));
    assert.throws(() => parseStatementReply(reply([{ ...good, a: -5 }])));
    assert.throws(() => parseStatementReply(reply([{ ...good, a: "6.57" }])));
    assert.throws(() => parseStatementReply("I could not read this file."));
  });

  // ---- small checks ----

  await test("PDF and password checks read the file's own markers", () => {
    assert.equal(looksLikePdf(PDF), true);
    assert.equal(looksLikePdf(new TextEncoder().encode("PK\u0003\u0004 not a pdf")), false);
    assert.equal(isEncryptedPdf(PDF), false);
    assert.equal(isEncryptedPdf(LOCKED_PDF), true);
  });

  await test("a document counts as a PDF by type or by file name", () => {
    assert.equal(isPdfDocument({ mime_type: "application/pdf" }), true);
    assert.equal(isPdfDocument({ file_name: "Statement DEC.PDF" }), true);
    assert.equal(isPdfDocument({ mime_type: "image/jpeg", file_name: "photo.jpg" }), false);
    assert.equal(isPdfDocument({}), false);
  });

  await test("button data is parsed strictly", () => {
    const token = "00000000000000a0";
    assert.deepEqual(parseReconcileCallback(`recon:${token}:a:3`), { token, op: "add", index: 3 });
    assert.deepEqual(parseReconcileCallback(`recon:${token}:f:0`), { token, op: "fix", index: 0 });
    assert.deepEqual(parseReconcileCallback(`recon:${token}:all`), { token, op: "all" });
    assert.deepEqual(parseReconcileCallback(`recon:${token}:x`), { token, op: "close" });
    for (const bad of [
      "",
      "recon",
      `recon:${token}`,
      `recon:${token}:a`,
      `recon:${token}:a:-1`,
      `recon:${token}:a:1.5`,
      `recon:${token}:a:100`,
      `recon:${token}:z:1`,
      `recon:${token}:all:1`,
      "recon:short:a:1",
      `recon:${token.toUpperCase()}:a:1`,
      `other:${token}:a:1`,
    ]) {
      assert.equal(parseReconcileCallback(bad), null, JSON.stringify(bad));
    }
  });

  await test("ledger rows are mapped to dates and amounts, and unreadable ones left out", () => {
    const base: FinanceTransaction = {
      rowNumber: 2,
      transactionId: "txn_1",
      timestamp: "07 Dec 2026 @ 1:05 PM",
      type: "expense",
      amount: "1,234.50",
      currency: "sgd",
      category: "Dining",
      description: "Koufu",
      status: "active",
      deletedAt: "",
    };
    const rows = toLedgerRows([
      base,
      { ...base, transactionId: "txn_2", timestamp: "not a date" },
      { ...base, transactionId: "txn_3", amount: "abc" },
      { ...base, transactionId: "txn_4", type: "transfer" },
      { ...base, transactionId: "txn_5", type: "Income", amount: "50", currency: "" },
    ]);
    assert.deepEqual(rows, [
      { transactionId: "txn_1", date: "2026-12-07", type: "expense", amount: 1234.5, currency: "SGD", description: "Koufu" },
      { transactionId: "txn_5", date: "2026-12-07", type: "income", amount: 50, currency: "SGD", description: "Koufu" },
    ]);
  });

  // ---- sending a statement ----

  await test("a statement is compared and reported with one button per open row", async () => {
    const fake = createFake();
    await sendStatement(fake);

    assert.equal(fake.sent.length, 2);
    assert.match(fake.sent[0].text, /Reading your statement/);

    const { text, keyboard } = fake.sent[1];
    assert.match(text, /DBS Multiplier 1234/);
    assert.match(text, /1 Dec 2026 to 31 Dec 2026/);
    assert.match(text, /5 rows read/);
    assert.match(text, /• 1 already in your ledger/);
    assert.match(text, /• 1 skipped as transfers/);
    assert.match(text, /• 2 not in your ledger/);
    assert.match(text, /• 1 with a different amount/);
    assert.match(text, /add up to the statement's closing balance/);
    assert.match(text, /1\. 03 Dec · FAIRPRICE XTRA · \$6\.57 · Groceries/);
    assert.match(text, /2\. 15 Dec · SALARY ACME · \+\$3000\.00 · Salary/);
    assert.match(text, /A\. 05 Dec · GRAB\*RIDE · statement \$14\.20, ledger \$12\.40/);
    assert.match(text, /1 ledger row from this period is not on this statement/);
    assert.doesNotMatch(text, /PAYLAH TOP-UP/);

    assert.deepEqual(buttonTexts(keyboard), ["➕ 1", "➕ 2", "✏️ A", "➕ Add all 2", "Done"]);
    assert.equal(fake.states.size, 1);
    assert.deepEqual(fake.completed, ["statement_reconciled"]);
    assert.equal(fake.added.length, 0, "reading a statement never writes to the ledger");
  });

  await test("a statement that is all in the ledger gets no buttons and saves nothing", async () => {
    const statement = sampleStatement();
    statement.rows = [statement.rows[2]];
    statement.openingBalance = undefined;
    const fake = createFake({ read: { kind: "statement", statement } });
    await sendStatement(fake);

    assert.match(fake.sent[1].text, /Every row on this statement is in your ledger/);
    assert.match(fake.sent[1].text, /no closing balance to check/);
    assert.equal(fake.sent[1].keyboard, undefined);
    assert.equal(fake.states.size, 0);
    assert.deepEqual(fake.completed, ["statement_clean"]);
  });

  await test("a match on amount and date alone is counted separately from a named match", async () => {
    const statement = sampleStatement();
    statement.rows = [row("2026-12-07", "KOUFU", 5.5), row("2026-12-08", "SHENG SIONG", 21.3)];
    statement.openingBalance = undefined;
    const ledger: LedgerRow[] = [
      { transactionId: "txn_a", date: "2026-12-07", type: "expense", amount: 5.5, currency: "SGD", description: "Koufu lunch" },
      { transactionId: "txn_b", date: "2026-12-08", type: "expense", amount: 21.3, currency: "SGD", description: "Groceries" },
    ];
    const fake = createFake({ read: { kind: "statement", statement }, ledger });
    await sendStatement(fake);
    assert.match(
      fake.sent[1].text,
      /• 2 already in your ledger \(1 matched on amount and date only, the names differ\)/
    );
  });

  await test("rows that do not add up to the closing balance are flagged with the gap", async () => {
    const statement = sampleStatement();
    statement.closingBalance = 3900;
    const fake = createFake({ read: { kind: "statement", statement } });
    await sendStatement(fake);
    assert.match(fake.sent[1].text, /\$23\.73 off the statement's closing balance/);
  });

  await test("a password-protected PDF is refused before the model sees it", async () => {
    const fake = createFake({ pdf: LOCKED_PDF });
    await sendStatement(fake);
    assert.match(fake.sent[1].text, /password protected/);
    assert.equal(fake.calls.read, 0);
    assert.deepEqual(fake.completed, ["statement_encrypted"]);
  });

  await test("a file that is not a PDF inside is refused", async () => {
    const fake = createFake({ pdf: new TextEncoder().encode("hello") });
    await sendStatement(fake);
    assert.match(fake.sent[1].text, /isn't a PDF/);
    assert.equal(fake.calls.read, 0);
  });

  await test("an oversized file is refused without downloading it", async () => {
    const fake = createFake();
    await sendStatement(fake, MAX_DOCUMENT_BYTES + 1);
    assert.equal(fake.calls.download, 0);
    assert.equal(fake.sent.length, 1);
    assert.match(fake.sent[0].text, /too large/);
    assert.deepEqual(fake.completed, ["statement_too_large"]);
  });

  await test("a download that turns out too large says so", async () => {
    const fake = createFake({ download: new DocumentTooLargeError() });
    await sendStatement(fake);
    assert.match(fake.sent[1].text, /too large/);
    assert.deepEqual(fake.reports, []);
  });

  await test("a failed download is reported and nothing is read", async () => {
    const fake = createFake({ download: new Error("Telegram is down") });
    await sendStatement(fake);
    assert.match(fake.sent[1].text, /couldn't download/);
    assert.deepEqual(fake.reports, ["statement.download_failed"]);
    assert.equal(fake.calls.read, 0);
  });

  await test("a failed read says nothing was changed", async () => {
    const fake = createFake({ read: new Error("model error") });
    await sendStatement(fake);
    assert.match(fake.sent[1].text, /Nothing was changed/);
    assert.deepEqual(fake.reports, ["statement.read_failed"]);
    assert.deepEqual(fake.completed, ["statement_read_error"]);
    assert.equal(fake.states.size, 0);
  });

  await test("a statement too long for one reply asks for fewer pages", async () => {
    const fake = createFake({ read: new StatementTooLongError() });
    await sendStatement(fake);
    assert.match(fake.sent[1].text, /few pages at a time/);
    assert.deepEqual(fake.reports, []);
  });

  await test("a file that is not a statement is named as such", async () => {
    const fake = createFake({ read: { kind: "not_statement", message: "This is a receipt." } });
    await sendStatement(fake);
    assert.match(fake.sent[1].text, /doesn't look like a bank or card statement\. This is a receipt\./);
    assert.equal(fake.states.size, 0);
  });

  await test("an unreadable ledger is never reported as missing rows", async () => {
    const fake = createFake({ ledger: new Error("Sheets is down") });
    await sendStatement(fake);
    assert.equal(fake.sent.length, 2);
    assert.match(fake.sent[1].text, /couldn't read your ledger/);
    assert.doesNotMatch(fake.sent[1].text, /not in your ledger/);
    assert.equal(fake.states.size, 0);
    assert.deepEqual(fake.reports, ["statement.ledger_unreadable"]);
    assert.deepEqual(fake.completed, ["statement_ledger_unreadable"]);
  });

  await test("a ledger row in another currency matches through its converted amount", async () => {
    const statement = sampleStatement();
    statement.rows = [row("2026-12-09", "AMAZON US", 13.6)];
    statement.openingBalance = undefined;
    const ledger: LedgerRow[] = [
      { transactionId: "txn_usd", date: "2026-12-09", type: "expense", amount: 10, currency: "USD", description: "Book order" },
    ];

    const withRate = createFake({ read: { kind: "statement", statement }, ledger, rates: { USD: 1.34 } });
    await sendStatement(withRate);
    assert.match(withRate.sent[1].text, /Every row on this statement is in your ledger/);

    const noRate = createFake({ read: { kind: "statement", statement }, ledger });
    await sendStatement(noRate);
    assert.match(noRate.sent[1].text, /• 1 not in your ledger/);
  });

  await test("card numbers in a description are masked before anything is saved", async () => {
    const statement = sampleStatement();
    statement.rows = [row("2026-12-03", "PAYMENT 4111 2222 3333 4444 SHOP", 20)];
    statement.openingBalance = undefined;
    const fake = createFake({ read: { kind: "statement", statement }, ledger: [] });
    const token = await openList(fake);
    const saved = fake.states.get(token)?.state;
    assert.ok(saved);
    assert.doesNotMatch(saved.missing[0].description, /4111/);
    assert.match(saved.missing[0].description, /4444/);
    assert.doesNotMatch(fake.sent[1].text, /4111/);
  });

  await test("bank text that starts like a spreadsheet formula is defused before it is saved", async () => {
    const statement = sampleStatement();
    statement.rows = [
      row("2026-12-03", '=HYPERLINK("http://x") SHOP', 20),
      row("2026-12-04", "+65 9123 4567 TRANSFER", 30),
      row("2026-12-05", "=+-@", 40),
    ];
    statement.openingBalance = undefined;
    const fake = createFake({ read: { kind: "statement", statement }, ledger: [] });
    const token = await openList(fake);
    const saved = fake.states.get(token)?.state;
    assert.ok(saved);
    assert.equal(saved.missing[0].description, 'HYPERLINK("http://x") SHOP');
    assert.equal(saved.missing[1].description, "65 9123 4567 TRANSFER");
    assert.equal(saved.missing[2].description, "Unknown");
  });

  await test("a long list is capped, says how many are hidden, and fits one message", async () => {
    const statement = sampleStatement();
    statement.openingBalance = undefined;
    statement.rows = Array.from({ length: 40 }, (_, index) =>
      row(`2026-12-${String((index % 28) + 1).padStart(2, "0")}`, `MERCHANT NUMBER ${index} WITH A VERY LONG TRADING NAME PTE LTD`, 100 + index)
    );
    const fake = createFake({ read: { kind: "statement", statement }, ledger: [] });
    const token = await openList(fake);

    const saved = fake.states.get(token)?.state;
    assert.ok(saved);
    assert.equal(saved.missing.length, MAX_MISSING_LISTED);
    assert.equal(saved.missingTotal, 40);
    assert.match(fake.sent[1].text, /…and 15 more\. Add these, then send the statement again\./);
    assert.equal(buttonTexts(fake.sent[1].keyboard).length, MAX_MISSING_LISTED + 2);
  });

  await test("the fullest possible message stays under Telegram's limit untruncated", () => {
    const long = "W".repeat(80);
    const state: ReconcileState = {
      account: long,
      currency: "SGD",
      periodStart: "2026-12-01",
      periodEnd: "2026-12-31",
      read: 300,
      matched: 200,
      amountOnly: 150,
      internal: 20,
      ledgerOnly: 99,
      missingTotal: 60,
      mismatchTotal: 20,
      totals: "off",
      totalsDifference: -123456.78,
      missing: Array.from({ length: MAX_MISSING_LISTED }, () => ({
        date: "2026-12-28",
        description: long,
        amount: 123456.78,
        direction: "in" as const,
        category: "Entertainment",
      })),
      mismatched: Array.from({ length: MAX_MISMATCH_LISTED }, (_, index) => ({
        date: "2026-12-28",
        description: long,
        statementAmount: 123456.78,
        transactionId: `txn_${index}`,
        ledgerAmount: 123456.78,
        ledgerCurrency: "USD",
      })),
    };
    const text = formatReconcileMessage(state);
    assert.ok(text.length < MAX_MESSAGE_LENGTH, `message is ${text.length} characters`);
    assert.match(text, /paid from another account\.$/);
    const keyboard = buildReconcileKeyboard("00000000000000a0", state);
    const buttons = (keyboard?.inline_keyboard ?? []).flat();
    assert.ok(buttons.length <= 100, "Telegram allows 100 buttons");
    for (const button of buttons) {
      assert.ok(button.callback_data.length <= 64, button.callback_data);
    }
  });

  // ---- tapping the buttons ----

  await test("adding one row writes it once, with a fixed id, and ticks it off", async () => {
    const fake = createFake();
    const token = await openList(fake);
    await tap(fake, `recon:${token}:a:0`);

    assert.deepEqual(fake.added, [
      [
        {
          type: "expense",
          amount: 6.57,
          currency: "SGD",
          category: "Groceries",
          description: "FAIRPRICE XTRA",
          transactionDate: "2026-12-03",
          transactionId: statementRowId(token, 0),
        },
      ],
    ]);
    assert.equal(fake.states.get(token)?.state.missing[0].done, true);
    assert.match(fake.answers[0], /Added FAIRPRICE XTRA \$6\.57/);
    assert.equal(fake.edits.length, 1);
    assert.match(fake.edits[0].text, /✅ 03 Dec · FAIRPRICE XTRA/);
    assert.deepEqual(buttonTexts(fake.edits[0].keyboard), ["➕ 2", "✏️ A", "Done"]);
    assert.deepEqual(fake.undos, [
      {
        type: "finance_transaction_created",
        description: "FAIRPRICE XTRA ($6.57)",
        data: { transactionId: statementRowId(token, 0) },
      },
    ]);
    assert.deepEqual(fake.completed, ["statement_reconciled", "statement_recon_add"]);
  });

  await test("tapping the same row again adds nothing", async () => {
    const fake = createFake();
    const token = await openList(fake);
    await tap(fake, `recon:${token}:a:0`);
    await tap(fake, `recon:${token}:a:0`);
    assert.equal(fake.added.length, 1);
    assert.equal(fake.answers[1], "Already added.");
    assert.equal(fake.edits.length, 1);
  });

  await test("a lost tick still cannot add a row twice, because the ledger is checked first", async () => {
    const fake = createFake();
    const token = await openList(fake);
    fake.switches.dropStateUpdates = true;
    await tap(fake, `recon:${token}:a:0`);
    assert.equal(fake.states.get(token)?.state.missing[0].done, undefined, "the tick was lost");

    await tap(fake, `recon:${token}:a:0`);
    assert.equal(fake.added.length, 1);
    assert.equal(fake.answers[1], "Already in your ledger.");
    assert.equal(fake.undos.length, 1);
  });

  await test("money coming in is added as income", async () => {
    const fake = createFake();
    const token = await openList(fake);
    await tap(fake, `recon:${token}:a:1`);
    assert.equal(fake.added[0][0].type, "income");
    assert.equal(fake.added[0][0].amount, 3000);
    assert.equal(fake.added[0][0].transactionDate, "2026-12-15");
  });

  await test("add all writes every open row in one batch with one undo", async () => {
    const fake = createFake();
    const token = await openList(fake);
    await tap(fake, `recon:${token}:all`);

    assert.equal(fake.added.length, 1);
    assert.deepEqual(
      fake.added[0].map((item) => item.transactionId),
      [statementRowId(token, 0), statementRowId(token, 1)]
    );
    assert.match(fake.answers[0], /Added 2 rows/);
    assert.deepEqual(buttonTexts(fake.edits[0].keyboard), ["✏️ A", "Done"]);
    assert.equal(fake.undos[0].type, "finance_batch_created");
    assert.deepEqual(JSON.parse(fake.undos[0].data.transactionIds), [
      statementRowId(token, 0),
      statementRowId(token, 1),
    ]);
  });

  await test("add all skips rows already added and says so when none are left", async () => {
    const fake = createFake();
    const token = await openList(fake);
    await tap(fake, `recon:${token}:a:0`);
    await tap(fake, `recon:${token}:all`);
    assert.deepEqual(fake.added[1].map((item) => item.transactionId), [statementRowId(token, 1)]);
    assert.equal(fake.undos[1].type, "finance_transaction_created");

    await tap(fake, `recon:${token}:all`);
    assert.equal(fake.added.length, 2);
    assert.equal(fake.answers[2], "Nothing left to add.");
  });

  await test("fixing an amount sets the ledger row to the statement's and keeps the old one for undo", async () => {
    const fake = createFake();
    const token = await openList(fake);
    await tap(fake, `recon:${token}:f:0`);

    assert.deepEqual(fake.amountChanges, [{ transactionId: "txn_b", amount: 14.2, currency: "SGD" }]);
    assert.match(fake.edits[0].text, /✅ 05 Dec · GRAB\*RIDE · ledger changed to \$14\.20/);
    assert.deepEqual(buttonTexts(fake.edits[0].keyboard), ["➕ 1", "➕ 2", "➕ Add all 2", "Done"]);
    assert.equal(fake.undos[0].type, "finance_transaction_updated");
    assert.equal(fake.undos[0].data.transactionId, "txn_b");
    assert.deepEqual(JSON.parse(fake.undos[0].data.previous), { amount: 12.4, currency: "SGD" });
    assert.equal(fake.added.length, 0);

    await tap(fake, `recon:${token}:f:0`);
    assert.equal(fake.amountChanges.length, 1);
    assert.equal(fake.answers[1], "Already changed.");
  });

  await test("fixing a row that has gone from the ledger changes nothing", async () => {
    const fake = createFake();
    const token = await openList(fake);
    fake.switches.amountRowGone = true;
    await tap(fake, `recon:${token}:f:0`);
    assert.match(fake.answers[0], /couldn't find that ledger row/);
    assert.equal(fake.states.get(token)?.state.mismatched[0].done, undefined);
    assert.equal(fake.edits.length, 0);
    assert.equal(fake.undos.length, 0);
  });

  await test("the keyboard goes away once every row is handled", async () => {
    const fake = createFake();
    const token = await openList(fake);
    await tap(fake, `recon:${token}:all`);
    await tap(fake, `recon:${token}:f:0`);
    assert.equal(fake.edits[1].keyboard, undefined);
    assert.doesNotMatch(fake.edits[1].text, /Tap ➕/);
  });

  await test("done closes the list and removes the buttons without touching the ledger", async () => {
    const fake = createFake();
    const token = await openList(fake);
    await tap(fake, `recon:${token}:x`);
    assert.equal(fake.states.get(token)?.state.closed, true);
    assert.equal(fake.edits[0].keyboard, undefined);
    assert.equal(fake.added.length, 0);
    assert.deepEqual(fake.completed, ["statement_reconciled", "statement_recon_close"]);
  });

  await test("an unknown or expired list removes its buttons and adds nothing", async () => {
    const fake = createFake();
    await openList(fake);
    await tap(fake, "recon:ffffffffffffffff:a:0");
    assert.match(fake.answers[0], /expired/);
    assert.deepEqual(fake.removedKeyboards, [9]);
    assert.equal(fake.added.length, 0);
  });

  await test("another user's tap on a list is treated as expired", async () => {
    const fake = createFake();
    const token = await openList(fake);
    await tap(fake, `recon:${token}:all`, 999);
    assert.match(fake.answers[0], /expired/);
    assert.equal(fake.added.length, 0);
  });

  await test("malformed button data is answered and ignored", async () => {
    const fake = createFake();
    await openList(fake);
    await tap(fake, "recon:nonsense");
    assert.equal(fake.answers[0], "Unknown or expired action.");
    assert.equal(fake.calls.existingIds, 0);
    assert.equal(fake.added.length, 0);
  });

  await test("a row index past the end of the list is refused", async () => {
    const fake = createFake();
    const token = await openList(fake);
    await tap(fake, `recon:${token}:a:7`);
    await tap(fake, `recon:${token}:f:7`);
    assert.deepEqual(fake.answers, ["That row is no longer on the list.", "That row is no longer on the list."]);
    assert.equal(fake.added.length, 0);
    assert.equal(fake.amountChanges.length, 0);
  });

  await test("when the ledger cannot be checked nothing is added, and a later tap works", async () => {
    const fake = createFake();
    const token = await openList(fake);
    fake.switches.existingIdsError = true;
    await assert.rejects(() => tap(fake, `recon:${token}:a:0`), /Sheets is down/);
    assert.equal(fake.added.length, 0);
    assert.equal(fake.answers[0], "Something went wrong. It is safe to tap again.");
    assert.equal(fake.states.get(token)?.state.missing[0].done, undefined);

    fake.switches.existingIdsError = false;
    await tap(fake, `recon:${token}:a:0`);
    assert.equal(fake.added.length, 1);
  });

  await test("a second tap while the first is still running is turned away", async () => {
    const fake = createFake();
    const token = await openList(fake);
    let release: () => void = () => {};
    fake.switches.holdExistingIds = new Promise<void>((resolve) => {
      release = resolve;
    });

    const first = tap(fake, `recon:${token}:a:0`);
    await new Promise((resolve) => setTimeout(resolve, 5));
    await tap(fake, `recon:${token}:a:0`);
    assert.match(fake.answers[0], /Still working on your last tap/);

    release();
    await first;
    assert.equal(fake.added.length, 1);
  });

  await test("a failed message edit or undo save does not undo the ledger change", async () => {
    const fake = createFake();
    const token = await openList(fake);
    fake.switches.editError = true;
    fake.switches.undoError = true;
    await tap(fake, `recon:${token}:a:0`);

    assert.equal(fake.added.length, 1);
    assert.equal(fake.states.get(token)?.state.missing[0].done, true);
    assert.deepEqual(fake.reports, ["statement.undo_register_failed", "statement.message_edit_failed"]);
    assert.deepEqual(fake.completed, ["statement_reconciled", "statement_recon_add"]);
  });

  console.log(`\n  ${passed} passed, ${failed} failed\n`);
  if (failed > 0) process.exit(1);
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
