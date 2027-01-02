/**
 * Statement match tests: pairing statement rows with ledger rows, merchant names, the ledger date
 * window and the balance check. Pure code, so there are no Sheets, Telegram or model calls.
 *
 * Usage:
 *   node --experimental-strip-types --import ./scripts/bench/register.mjs scripts/test-statement-match.ts
 */

import assert from "node:assert/strict";
import {
  FX_TOLERANCE,
  LEDGER_DAYS_AFTER,
  LEDGER_DAYS_BEFORE,
  SAME_MERCHANT_SCORE,
  checkStatementTotals,
  ledgerWindow,
  merchantSimilarity,
  reconcileStatement,
  type LedgerRow,
  type MatchedPair,
  type ReconcileResult,
  type StatementRow,
} from "../lib/statement-match";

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

/** A statement row: money out on 10 Dec unless told otherwise. */
function bank(overrides: Partial<StatementRow> = {}): StatementRow {
  return {
    date: "2026-12-10",
    description: "GRAB*RIDE 1234",
    amount: 12.5,
    direction: "out",
    internal: false,
    category: "Transport",
    ...overrides,
  };
}

/** A ledger row: an SGD expense on 10 Dec unless told otherwise. */
function logged(transactionId: string, overrides: Partial<LedgerRow> = {}): LedgerRow {
  return {
    transactionId,
    date: "2026-12-10",
    type: "expense",
    amount: 12.5,
    currency: "SGD",
    description: "Grab ride",
    ...overrides,
  };
}

/** Reconciles a December 2026 SGD statement. */
function reconcile(rows: StatementRow[], ledger: LedgerRow[]): ReconcileResult {
  return reconcileStatement({
    rows,
    ledger,
    currency: "SGD",
    periodStart: "2026-12-01",
    periodEnd: "2026-12-31",
  });
}

/** The result as short strings, so a failed assertion shows the whole picture. */
function summary(result: ReconcileResult) {
  const pair = ({ statement, ledger }: ReconcileResult["matched"][number]) =>
    `${statement.date} ${ledger.transactionId}`;
  return {
    matched: result.matched.map(pair),
    mismatched: result.mismatched.map(pair),
    missing: result.missing.map((row) => row.date),
    internal: result.internal.map((row) => row.date),
    ledgerOnly: result.ledgerOnly.map((row) => row.transactionId),
  };
}

/** A repeatable stand-in for Math.random (mulberry32), so a failure can be reproduced. */
function seededRandom(seed: number): () => number {
  let state = seed;
  return () => {
    state = (state + 0x6d2b79f5) | 0;
    let mixed = Math.imul(state ^ (state >>> 15), 1 | state);
    mixed = (mixed + Math.imul(mixed ^ (mixed >>> 7), 61 | mixed)) ^ mixed;
    return ((mixed ^ (mixed >>> 14)) >>> 0) / 2 ** 32;
  };
}

/** Days from the ledger row to the statement row: positive when the bank posted later. */
function postingLag(statement: StatementRow, ledger: LedgerRow): number {
  return (Date.parse(statement.date) - Date.parse(ledger.date)) / (24 * 60 * 60 * 1000);
}

function daysApart(statement: StatementRow, ledger: LedgerRow): number {
  return Math.abs(postingLag(statement, ledger));
}

/** Similarity in twelfths, so totals are whole numbers (the random names have at most 4 words). */
function likeness(statement: StatementRow, ledger: LedgerRow): number {
  return Math.round(merchantSimilarity(statement.description, ledger.description) * 12);
}

/** Five numbers a pair adds to the total, most important first, or null if it may not pair. */
type PairScore = (pair: MatchedPair) => number[] | null;

/** The sum over all pairs: lower is better, left to right. */
function totalScore(pairs: MatchedPair[], score: PairScore): number[] {
  const total = [0, 0, 0, 0, 0];
  for (const pair of pairs) {
    const added = score(pair);
    total.forEach((_, i) => (total[i] += added ? added[i] : NaN));
  }
  return total;
}

/** The best total over every possible one to one pairing, found by trying them all. */
function bestScore(rows: StatementRow[], ledger: LedgerRow[], score: PairScore): number[] {
  const isLower = (a: number[], b: number[]) => {
    const i = a.findIndex((value, index) => value !== b[index]);
    return i !== -1 && a[i] < b[i];
  };
  let best = [0, 0, 0, 0, 0];
  const visit = (index: number, free: LedgerRow[], pairs: MatchedPair[]) => {
    if (index === rows.length) {
      const total = totalScore(pairs, score);
      if (isLower(total, best)) best = total;
      return;
    }
    visit(index + 1, free, pairs);
    for (const entry of free) {
      const pair = { statement: rows[index], ledger: entry };
      const lag = postingLag(pair.statement, entry);
      if (lag < -LEDGER_DAYS_AFTER || lag > LEDGER_DAYS_BEFORE || !score(pair)) continue;
      visit(index + 1, free.filter((other) => other !== entry), [...pairs, pair]);
    }
  };
  visit(0, ledger, []);
  return best;
}

const NOTHING = { matched: [], mismatched: [], missing: [], internal: [], ledgerOnly: [] };

async function main() {
  console.log("\n=======================================================");
  console.log("  Statement Match Tests");
  console.log("=======================================================\n");

  await test("the date window and merchant constants hold the agreed values", () => {
    assert.deepEqual([LEDGER_DAYS_BEFORE, LEDGER_DAYS_AFTER, SAME_MERCHANT_SCORE], [4, 1, 0.5]);
  });

  await test("empty inputs give an empty result", () => {
    assert.deepEqual(reconcile([], []), NOTHING);
  });

  await test("same day, same amount: matched, and the original rows are returned", () => {
    const row = bank();
    const entry = logged("a");
    const result = reconcile([row], [entry]);
    assert.deepEqual(summary(result), { ...NOTHING, matched: ["2026-12-10 a"] });
    assert.equal(result.matched[0].statement, row);
    assert.equal(result.matched[0].ledger, entry);
  });

  await test("three equal amounts on neighbouring days: the unlogged day is the missing one", () => {
    const fare = { amount: 1.09, description: "BUS/MRT" };
    const result = reconcile(
      [
        bank({ ...fare, date: "2026-12-01" }),
        bank({ ...fare, date: "2026-12-02" }),
        bank({ ...fare, date: "2026-12-03" }),
      ],
      [
        logged("first", { ...fare, date: "2026-12-01" }),
        logged("third", { ...fare, date: "2026-12-03" }),
      ]
    );
    assert.deepEqual(summary(result), {
      ...NOTHING,
      matched: ["2026-12-01 first", "2026-12-03 third"],
      missing: ["2026-12-02"],
    });
  });

  await test("two equal amounts posted 3 days late: both pair, nothing is missing", () => {
    const fare = { amount: 1.09, description: "BUS/MRT" };
    const result = reconcile(
      [bank({ ...fare, date: "2026-12-05" }), bank({ ...fare, date: "2026-12-08" })],
      [logged("dec2", { ...fare, date: "2026-12-02" }), logged("dec5", { ...fare, date: "2026-12-05" })]
    );
    assert.deepEqual(summary(result), {
      ...NOTHING,
      matched: ["2026-12-05 dec2", "2026-12-08 dec5"],
    });
  });

  await test("a month of equal fares posted 3 days late: every one pairs", () => {
    const fare = { amount: 1.09, description: "BUS/MRT" };
    const day = (n: number) => `2026-12-${String(n).padStart(2, "0")}`;
    const days = Array.from({ length: 28 }, (_, i) => i + 1);
    const result = reconcile(
      days.map((n) => bank({ ...fare, date: day(n + 3) })),
      days.map((n) => logged(`dec${n}`, { ...fare, date: day(n) }))
    );
    assert.equal(result.matched.length, 28);
    assert.deepEqual(result.missing, []);
    assert.deepEqual(result.ledgerOnly, []);
  });

  await test("two shops, same day and amount, one logged: the right shop is missing", () => {
    const koufu = bank({ description: "KOUFU", amount: 5 });
    const grab = bank({ description: "GRAB RIDE", amount: 5 });
    for (const rows of [
      [koufu, grab],
      [grab, koufu],
    ]) {
      const result = reconcile(rows, [logged("grab", { description: "Grab", amount: 5 })]);
      assert.deepEqual(result.matched.map((pair) => pair.statement.description), ["GRAB RIDE"]);
      assert.deepEqual(result.missing.map((row) => row.description), ["KOUFU"]);
    }
  });

  await test("the same merchant a day earlier beats another merchant on the same day", () => {
    const result = reconcile(
      [bank()],
      [logged("grab", { date: "2026-12-09" }), logged("lunch", { description: "Lunch" })]
    );
    assert.deepEqual(summary(result).matched, ["2026-12-10 grab"]);
  });

  await test("between two rows of the same merchant, the nearer one beats the closer name", () => {
    const result = reconcile(
      [bank()],
      [logged("ride", { date: "2026-12-09" }), logged("food", { description: "Grab food" })]
    );
    assert.deepEqual(summary(result).matched, ["2026-12-10 food"]);
  });

  await test("an unrelated row of the same amount does not hide a missing purchase", () => {
    const result = reconcile(
      [
        bank({ date: "2026-12-05", description: "GRAB RIDE", amount: 5 }),
        bank({ date: "2026-12-08", description: "KOUFU", amount: 5 }),
      ],
      [
        logged("grab", { date: "2026-12-05", description: "Grab ride", amount: 5 }),
        logged("laundry", { date: "2026-12-02", description: "Laundry", amount: 5 }),
      ]
    );
    assert.deepEqual(summary(result), {
      ...NOTHING,
      matched: ["2026-12-05 grab"],
      missing: ["2026-12-08"],
      ledgerOnly: ["laundry"],
    });
  });

  await test("a generic description still matches on amount and date", () => {
    const result = reconcile(
      [bank({ date: "2026-12-08", description: "KOUFU", amount: 5 })],
      [logged("lunch", { date: "2026-12-08", description: "Lunch", amount: 5 })]
    );
    assert.deepEqual(summary(result), { ...NOTHING, matched: ["2026-12-08 lunch"] });
  });

  await test("an exact amount beats a nearer converted one, with or without a known merchant", () => {
    const books = logged("books", {
      date: "2026-12-05",
      description: "Books",
      amount: 7.5,
      currency: "USD",
      convertedAmount: 9.6,
    });
    const cases: Array<[string, string]> = [
      ["STARBUCKS", "Starbucks"],
      ["SHOP A", "Lunch"],
    ];
    for (const [printed, description] of cases) {
      const row = bank({ date: "2026-12-05", description: printed, amount: 10 });
      const exact = logged("exact", { date: "2026-12-04", description, amount: 10 });
      // On its own the converted row does match, so the exact row really is chosen over it.
      assert.deepEqual(summary(reconcile([row], [books])).matched, ["2026-12-05 books"], printed);
      assert.deepEqual(
        summary(reconcile([row], [books, exact])),
        { ...NOTHING, matched: ["2026-12-05 exact"], ledgerOnly: ["books"] },
        printed
      );
    }
  });

  await test("the same merchant in another currency beats an exact amount elsewhere", () => {
    const result = reconcile(
      [bank({ description: "AMAZON", amount: 13.4 })],
      [
        logged("lunch", { description: "Lunch", amount: 13.4 }),
        logged("amazon", {
          description: "Amazon",
          amount: 10,
          currency: "USD",
          convertedAmount: 13.35,
        }),
      ]
    );
    assert.deepEqual(summary(result).matched, ["2026-12-10 amazon"]);
  });

  await test("a full tie is settled by input order, and the same input gives the same answer", () => {
    const rows = [bank({ date: "2026-12-05" }), bank({ date: "2026-12-06" })];
    const dec3 = logged("dec3", { date: "2026-12-03" });
    const dec4 = logged("dec4", { date: "2026-12-04" });
    // Both pairings are 4 days apart in total.
    const expected = ["2026-12-05 dec3", "2026-12-06 dec4"];
    assert.deepEqual(summary(reconcile(rows, [dec3, dec4])).matched, expected);
    assert.deepEqual(summary(reconcile(rows, [dec3, dec4])).matched, expected);
    assert.deepEqual(summary(reconcile(rows, [dec4, dec3])).matched, [
      "2026-12-05 dec4",
      "2026-12-06 dec3",
    ]);
  });

  await test("date window: 4 days before to 1 day after matches, one day further does not", () => {
    const cases: Array<[string, boolean]> = [
      ["2026-12-05", false],
      ["2026-12-06", true],
      ["2026-12-07", true],
      ["2026-12-11", true],
      ["2026-12-12", false],
    ];
    for (const [date, matches] of cases) {
      const result = summary(reconcile([bank()], [logged("a", { date })]));
      assert.deepEqual(
        result,
        matches
          ? { ...NOTHING, matched: ["2026-12-10 a"] }
          : { ...NOTHING, missing: ["2026-12-10"], ledgerOnly: ["a"] },
        date
      );
    }
  });

  await test("date window: works across a year boundary", () => {
    const result = reconcileStatement({
      rows: [bank({ date: "2027-01-02" })],
      ledger: [logged("a", { date: "2026-12-30" })],
      currency: "SGD",
      periodStart: "2027-01-01",
      periodEnd: "2027-01-31",
    });
    assert.deepEqual(summary(result).matched, ["2027-01-02 a"]);
  });

  await test("the nearest ledger row wins, whichever side it is on", () => {
    const result = reconcile(
      [bank()],
      [logged("far", { date: "2026-12-07" }), logged("near", { date: "2026-12-11" })]
    );
    assert.deepEqual(summary(result), {
      ...NOTHING,
      matched: ["2026-12-10 near"],
      ledgerOnly: ["far"],
    });
  });

  await test("equal distance: the more similar merchant wins, then the earlier ledger row", () => {
    const before = { date: "2026-12-09" };
    const after = { date: "2026-12-11" };
    const similar = reconcile(
      [bank()],
      [logged("lunch", { ...before, description: "Lunch" }), logged("grab", after)]
    );
    assert.deepEqual(summary(similar).matched, ["2026-12-10 grab"]);

    const tied = reconcile([bank()], [logged("one", after), logged("two", before)]);
    assert.deepEqual(summary(tied).matched, ["2026-12-10 one"]);
  });

  await test("two equal amounts on the same day: the more similar merchant wins", () => {
    const result = reconcile([bank()], [logged("lunch", { description: "Lunch" }), logged("grab")]);
    assert.deepEqual(summary(result), {
      ...NOTHING,
      matched: ["2026-12-10 grab"],
      ledgerOnly: ["lunch"],
    });
  });

  await test("money out never pairs with income, money in never pairs with an expense", () => {
    const result = reconcile(
      [bank({ direction: "out" }), bank({ date: "2026-12-20", direction: "in" })],
      [logged("income", { type: "income" }), logged("expense", { date: "2026-12-20" })]
    );
    assert.deepEqual(summary(result), {
      ...NOTHING,
      missing: ["2026-12-10", "2026-12-20"],
      ledgerOnly: ["income", "expense"],
    });
  });

  await test("money in pairs with income", () => {
    const result = reconcile([bank({ direction: "in" })], [logged("a", { type: "income" })]);
    assert.deepEqual(summary(result).matched, ["2026-12-10 a"]);
  });

  await test("amounts are compared in cents, not as floats", () => {
    assert.notEqual(0.1 + 0.2, 0.3);
    const sums: Array<[number, number]> = [
      [0.1 + 0.2, 0.3],
      [2.19 * 3, 6.57],
      [1.1 + 2.2, 3.3],
    ];
    for (const [built, printed] of sums) {
      const result = reconcile([bank({ amount: printed })], [logged("a", { amount: built })]);
      assert.deepEqual(summary(result).matched, ["2026-12-10 a"], String(printed));
    }
    const offByOneCent = reconcile([bank({ amount: 6.57 })], [logged("a", { amount: 6.58 })]);
    assert.deepEqual(summary(offByOneCent).matched, []);
  });

  await test("one ledger row covers only one of two equal statement rows", () => {
    const result = reconcile([bank(), bank()], [logged("a")]);
    assert.deepEqual(summary(result), {
      ...NOTHING,
      matched: ["2026-12-10 a"],
      missing: ["2026-12-10"],
    });
  });

  await test("one ledger row is not reused by the mismatch pass", () => {
    const result = reconcile([bank({ amount: 20 }), bank({ amount: 30 })], [logged("a")]);
    assert.deepEqual(summary(result), {
      ...NOTHING,
      mismatched: ["2026-12-10 a"],
      missing: ["2026-12-10"],
    });
  });

  await test("the ledger currency is compared without regard to case", () => {
    const result = reconcile([bank()], [logged("a", { currency: "sgd" })]);
    assert.deepEqual(summary(result).matched, ["2026-12-10 a"]);
  });

  await test("foreign currency: matches up to FX_TOLERANCE either way, not one cent beyond", () => {
    const limit = 100 * FX_TOLERANCE;
    const cases: Array<[number, boolean]> = [
      [100, true],
      [100 + limit, true],
      [100 - limit, true],
      [100 + limit + 0.01, false],
      [100 - limit - 0.01, false],
    ];
    for (const [convertedAmount, matches] of cases) {
      const result = reconcile(
        [bank({ amount: 100, description: "AMZN MKTP" })],
        [logged("usd", { amount: 75, currency: "USD", description: "Books", convertedAmount })]
      );
      assert.equal(result.matched.length, matches ? 1 : 0, String(convertedAmount));
      assert.equal(result.missing.length, matches ? 0 : 1, String(convertedAmount));
    }
  });

  await test("foreign currency: a difference right at the limit matches at every whole amount", () => {
    const percent = Math.round(FX_TOLERANCE * 100);
    for (let amount = 1; amount <= 1000; amount++) {
      const convertedAmount = (amount * (100 + percent)) / 100;
      const result = reconcile(
        [bank({ amount })],
        [logged("usd", { currency: "USD", convertedAmount })]
      );
      assert.equal(result.matched.length, 1, String(amount));
    }
  });

  await test("foreign currency without a converted amount is never an exact match", () => {
    const foreign = { currency: "USD", amount: 12.5 };
    const otherMerchant = reconcile([bank()], [logged("usd", { ...foreign, description: "Books" })]);
    assert.deepEqual(summary(otherMerchant), {
      ...NOTHING,
      missing: ["2026-12-10"],
      ledgerOnly: ["usd"],
    });

    const sameMerchant = reconcile([bank()], [logged("usd", foreign)]);
    assert.deepEqual(summary(sameMerchant), { ...NOTHING, mismatched: ["2026-12-10 usd"] });
  });

  await test("same merchant, different amount: mismatched, not missing", () => {
    const result = reconcile([bank({ amount: 15.2 })], [logged("a", { date: "2026-12-08" })]);
    assert.deepEqual(summary(result), { ...NOTHING, mismatched: ["2026-12-10 a"] });
  });

  await test("same merchant, different amount, outside the window: missing", () => {
    const result = reconcile([bank({ amount: 15.2 })], [logged("a", { date: "2026-12-05" })]);
    assert.deepEqual(summary(result), {
      ...NOTHING,
      missing: ["2026-12-10"],
      ledgerOnly: ["a"],
    });
  });

  await test("different merchant, different amount: missing", () => {
    const result = reconcile([bank({ description: "SHENG SIONG", amount: 15.2 })], [logged("a")]);
    assert.deepEqual(summary(result), {
      ...NOTHING,
      missing: ["2026-12-10"],
      ledgerOnly: ["a"],
    });
  });

  await test("mismatch: highest similarity first, then nearest date, then ledger order", () => {
    const row = bank({ amount: 99 });
    const similar = reconcile(
      [row],
      [
        logged("half", { description: "Grab food" }),
        logged("full", { date: "2026-12-07", description: "Grab ride" }),
      ]
    );
    assert.deepEqual(summary(similar).mismatched, ["2026-12-10 full"]);

    const nearest = reconcile(
      [row],
      [logged("far", { date: "2026-12-07" }), logged("near", { date: "2026-12-09" })]
    );
    assert.deepEqual(summary(nearest).mismatched, ["2026-12-10 near"]);

    const tied = reconcile([row], [logged("one"), logged("two")]);
    assert.deepEqual(summary(tied).mismatched, ["2026-12-10 one"]);
  });

  await test("mismatch: two equally similar rows, the one nearer the ledger row takes it", () => {
    const result = reconcile(
      [
        bank({ date: "2026-12-05", description: "GRAB", amount: 9 }),
        bank({ date: "2026-12-06", description: "GRAB", amount: 14 }),
      ],
      [logged("grab", { date: "2026-12-06", description: "Grab", amount: 14.5 })]
    );
    assert.deepEqual(summary(result), {
      ...NOTHING,
      mismatched: ["2026-12-06 grab"],
      missing: ["2026-12-05"],
    });
  });

  await test("mismatch: two pairs beat one better pair", () => {
    const result = reconcile(
      [
        bank({ date: "2026-12-10", description: "GRAB RIDE", amount: 20 }),
        bank({ date: "2026-12-13", description: "GRAB RIDE", amount: 30 }),
      ],
      [
        logged("dec10", { date: "2026-12-10", description: "Grab ride" }),
        logged("dec7", { date: "2026-12-07", description: "Grab food" }),
      ]
    );
    assert.deepEqual(summary(result), {
      ...NOTHING,
      mismatched: ["2026-12-10 dec7", "2026-12-13 dec10"],
    });
  });

  await test("pairing agrees with trying every combination on 400 small random statements", () => {
    const random = seededRandom(20270102);
    const pick = <T>(values: T[]): T => values[Math.floor(random() * values.length)];
    const dates = ["2026-12-08", "2026-12-09", "2026-12-10", "2026-12-11", "2026-12-12", "2026-12-14"];
    const names = ["GRAB RIDE", "Grab food", "Grab ride home", "KOUFU", "Koufu lunch set"];
    const amounts = [5, 5, 5, 9];
    const size = () => 1 + Math.floor(random() * 5);
    let pairs = 0;

    for (let round = 0; round < 400; round++) {
      const shared = () => ({ date: pick(dates), description: pick(names), amount: pick(amounts) });
      const rows = Array.from({ length: size() }, () => bank(shared()));
      const ledger = Array.from({ length: size() }, (_, i) => {
        const row = shared();
        const convertedAmount = row.amount * (1 + FX_TOLERANCE / 2);
        const foreign = random() < 0.3 ? { currency: "USD", convertedAmount } : {};
        return logged(String(i), { ...row, ...foreign });
      });
      const result = reconcile(rows, ledger);

      const isSameShop = ({ statement, ledger: entry }: MatchedPair) =>
        merchantSimilarity(statement.description, entry.description) >= SAME_MERCHANT_SCORE;
      const exactScore = (pair: MatchedPair) =>
        pair.statement.amount === pair.ledger.amount
          ? [
              isSameShop(pair) ? -1 : 0,
              -1,
              pair.ledger.currency === "SGD" ? 0 : 1,
              daysApart(pair.statement, pair.ledger),
              -likeness(pair.statement, pair.ledger),
            ]
          : null;
      assert.deepEqual(
        totalScore(result.matched, exactScore),
        bestScore(rows, ledger, exactScore),
        `matched, round ${round}`
      );

      const mismatchScore = (pair: MatchedPair) =>
        isSameShop(pair)
          ? [
              -1,
              -likeness(pair.statement, pair.ledger),
              daysApart(pair.statement, pair.ledger),
              0,
              0,
            ]
          : null;
      const matchedRows = new Set(result.matched.map((pair) => pair.statement));
      const matchedLedger = new Set(result.matched.map((pair) => pair.ledger));
      assert.deepEqual(
        totalScore(result.mismatched, mismatchScore),
        bestScore(
          rows.filter((row) => !matchedRows.has(row)),
          ledger.filter((entry) => !matchedLedger.has(entry)),
          mismatchScore
        ),
        `mismatched, round ${round}`
      );
      pairs += result.matched.length + result.mismatched.length;
    }
    // Guards against a generator that never produces anything to pair.
    assert.ok(pairs > 400, String(pairs));
  });

  await test("300 equal rows on one day finish without a long search", () => {
    const fare = { amount: 1.09, description: "BUS/MRT" };
    const result = reconcile(
      Array.from({ length: 300 }, () => bank({ ...fare, date: "2026-12-05" })),
      Array.from({ length: 250 }, (_, i) =>
        logged(String(i), { ...fare, date: `2026-12-0${2 + (i % 4)}` })
      )
    );
    assert.equal(result.matched.length, 250);
    assert.equal(result.missing.length, 50);
  });

  await test("an exact amount beats the same merchant with a different amount", () => {
    const result = reconcile(
      [bank()],
      [
        logged("sameMerchant", { amount: 15 }),
        logged("sameAmount", { date: "2026-12-07", description: "Taxi" }),
      ]
    );
    assert.deepEqual(summary(result), {
      ...NOTHING,
      matched: ["2026-12-10 sameAmount"],
      ledgerOnly: ["sameMerchant"],
    });
  });

  await test("a later row's exact match is not taken by an earlier row's mismatch", () => {
    const result = reconcile(
      [bank({ date: "2026-12-09", amount: 20 }), bank({ date: "2026-12-10" })],
      [logged("a", { date: "2026-12-09" })]
    );
    assert.deepEqual(summary(result), {
      ...NOTHING,
      matched: ["2026-12-10 a"],
      missing: ["2026-12-09"],
    });
  });

  await test("internal rows are skipped, even when a ledger row has the same amount", () => {
    const result = reconcile([bank({ internal: true })], [logged("a")]);
    assert.deepEqual(summary(result), {
      ...NOTHING,
      internal: ["2026-12-10"],
      ledgerOnly: ["a"],
    });
  });

  await test("ledgerOnly covers the period, both ends included, and not the fringe", () => {
    const result = reconcile(
      [],
      [
        logged("after", { date: "2027-01-01" }),
        logged("last", { date: "2026-12-31" }),
        logged("first", { date: "2026-12-01" }),
        logged("before", { date: "2026-11-30" }),
      ]
    );
    assert.deepEqual(summary(result), { ...NOTHING, ledgerOnly: ["first", "last"] });
  });

  await test("a fringe ledger row can still be matched", () => {
    const result = reconcile(
      [bank({ date: "2026-12-01" })],
      [logged("a", { date: "2026-11-28" })]
    );
    assert.deepEqual(summary(result), { ...NOTHING, matched: ["2026-12-01 a"] });
  });

  await test("every list is in ascending date order, equal dates in input order", () => {
    const result = reconcile(
      [
        bank({ date: "2026-12-20", amount: 1 }),
        bank({ date: "2026-12-05", amount: 2 }),
        bank({ date: "2026-12-21", amount: 300 }),
        bank({ date: "2026-12-06", amount: 400 }),
        bank({ date: "2026-12-25", description: "ZARA" }),
        bank({ date: "2026-12-15", description: "IKEA" }),
        bank({ date: "2026-12-15", description: "UNIQLO" }),
        bank({ date: "2026-12-30", internal: true }),
        bank({ date: "2026-12-29", internal: true }),
      ],
      [
        logged("m2", { date: "2026-12-18", amount: 1 }),
        logged("m1", { date: "2026-12-05", amount: 2 }),
        logged("d2", { date: "2026-12-21", amount: 30 }),
        logged("d1", { date: "2026-12-06", amount: 40 }),
        logged("o3", { date: "2026-12-28", amount: 7, description: "Lunch" }),
        logged("o1", { date: "2026-12-27", amount: 8, description: "Dinner" }),
        logged("o2", { date: "2026-12-27", amount: 9, description: "Snack" }),
      ]
    );
    assert.deepEqual(summary(result), {
      matched: ["2026-12-05 m1", "2026-12-20 m2"],
      mismatched: ["2026-12-06 d1", "2026-12-21 d2"],
      missing: ["2026-12-15", "2026-12-15", "2026-12-25"],
      internal: ["2026-12-29", "2026-12-30"],
      ledgerOnly: ["o1", "o2", "o3"],
    });
    assert.deepEqual(
      result.missing.map((row) => row.description),
      ["IKEA", "UNIQLO", "ZARA"]
    );
  });

  await test("bad dates: a statement row is missing and listed last, a ledger row is ignored", () => {
    for (const date of ["", "10 Dec 2026", "2026-02-30", "2026-13-01", "2026-12-10T00:00"]) {
      const result = reconcile([bank({ date }), bank()], [logged("bad", { date }), logged("good")]);
      assert.deepEqual(
        summary(result),
        { ...NOTHING, matched: ["2026-12-10 good"], missing: [date] },
        JSON.stringify(date)
      );
    }
    const order = reconcile([bank({ date: "bad" }), bank({ date: "2026-12-31" })], []);
    assert.deepEqual(summary(order).missing, ["2026-12-31", "bad"]);
  });

  await test("a bad period date is an error, not an empty answer", () => {
    assert.throws(() => ledgerWindow("2026-12-01", "Dec 2026"), /Invalid statement period/);
    assert.throws(
      () =>
        reconcileStatement({
          rows: [],
          ledger: [],
          currency: "SGD",
          periodStart: "",
          periodEnd: "2026-12-31",
        }),
      /Invalid statement period/
    );
  });

  await test("the inputs are not changed", () => {
    const input = {
      rows: [
        bank({ date: "2026-12-20" }),
        bank({ date: "2026-12-10", amount: 40 }),
        bank({ date: "2026-12-05", internal: true }),
        bank({ date: "bad" }),
      ],
      ledger: [
        logged("b", { date: "2026-12-19" }),
        logged("a", { date: "2026-12-09" }),
        logged("c", { date: "2026-12-02", currency: "USD", convertedAmount: 17 }),
      ],
      currency: "SGD",
      periodStart: "2026-12-01",
      periodEnd: "2026-12-31",
    };
    const before = structuredClone(input);
    reconcileStatement(input);
    assert.deepEqual(input, before);
  });

  await test("merchantSimilarity: known pairs", () => {
    const cases: Array<[string, string, number]> = [
      ["GRAB*RIDE 1234", "Grab ride to office", 1],
      ["FAIRPRICE XTRA SG", "FairPrice", 1],
      ["SHENG SIONG", "Grab ride", 0],
      ["GrabPay", "grab", 1],
      ["fairpricextra", "FairPrice", 1],
      ["Grab ride", "Grab food", 0.5],
      // A 3 letter prefix is too short to count.
      ["KOI", "Koisan", 0],
      ["KOI Thé", "koi", 1],
      // Nothing left once stop words, numbers and short words are dropped.
      ["NETS PAYMENT 123456 SG", "NETS PAYMENT 123456 SG", 0],
      ["PAYNOW TRANSFER JOHN", "paynow transfer mary", 0],
      ["PAYNOW TRANSFER JOHN", "paynow to john", 1],
      [
        "TRF FAST GIRO FUNDS BANK DBS POSB OCBC UOB REF VIA FROM",
        "TRF FAST GIRO FUNDS BANK DBS POSB OCBC UOB REF VIA FROM",
        0,
      ],
      ["", "Grab", 0],
      ["Grab", "", 0],
      ["", "", 0],
    ];
    for (const [a, b, expected] of cases) {
      assert.equal(merchantSimilarity(a, b), expected, `${a} / ${b}`);
    }
  });

  await test("merchantSimilarity: the order of the two descriptions does not matter", () => {
    const names = [
      "GRAB*RIDE 1234",
      "Grab ride to office",
      "FAIRPRICE XTRA SG",
      "FairPrice",
      "SHENG SIONG",
      // Equal lengths where a plain count would give 1 one way and 0.5 the other.
      "Grab GrabPay",
      "Grab lunch",
      "",
    ];
    for (const a of names) {
      for (const b of names) {
        assert.equal(merchantSimilarity(a, b), merchantSimilarity(b, a), `${a} / ${b}`);
      }
    }
    assert.equal(merchantSimilarity("Grab GrabPay", "Grab lunch"), 0.5);
  });

  await test("ledgerWindow: crosses month, year and leap day boundaries", () => {
    assert.deepEqual(ledgerWindow("2026-11-01", "2026-11-30"), {
      from: "2026-10-28",
      to: "2026-12-01",
    });
    assert.deepEqual(ledgerWindow("2027-01-01", "2027-01-31"), {
      from: "2026-12-28",
      to: "2027-02-01",
    });
    assert.deepEqual(ledgerWindow("2026-12-01", "2026-12-31"), {
      from: "2026-11-27",
      to: "2027-01-01",
    });
    assert.deepEqual(ledgerWindow("2028-03-01", "2028-03-31"), {
      from: "2028-02-26",
      to: "2028-04-01",
    });
  });

  await test("checkStatementTotals: a deposit account that adds up", () => {
    const rows = [
      bank({ amount: 0.1 }),
      bank({ amount: 0.2 }),
      bank({ amount: 50, direction: "in" }),
    ];
    assert.deepEqual(
      checkStatementTotals({
        accountType: "deposit",
        openingBalance: 100,
        closingBalance: 149.7,
        rows,
      }),
      { status: "ok", difference: 0 }
    );
  });

  await test("checkStatementTotals: a deposit account that is off, with the signed difference", () => {
    const check = (closingBalance: number) =>
      checkStatementTotals({
        accountType: "deposit",
        openingBalance: 100,
        closingBalance,
        rows: [bank({ amount: 12.5 })],
      });
    assert.deepEqual(check(80.93), { status: "off", difference: -6.57 });
    assert.deepEqual(check(87.51), { status: "off", difference: 0.01 });
  });

  await test("checkStatementTotals: on a card, spending raises the balance and a payment lowers it", () => {
    const rows = [bank({ amount: 30.45 }), bank({ amount: 200, direction: "in" })];
    assert.deepEqual(
      checkStatementTotals({
        accountType: "card",
        openingBalance: 200,
        closingBalance: 30.45,
        rows,
      }),
      { status: "ok", difference: 0 }
    );
  });

  await test("checkStatementTotals: unknown when a balance is missing or not a number", () => {
    const unknown = { status: "unknown", difference: 0 };
    const base = { accountType: "deposit" as const, rows: [bank()] };
    assert.deepEqual(checkStatementTotals(base), unknown);
    assert.deepEqual(checkStatementTotals({ ...base, openingBalance: 100 }), unknown);
    assert.deepEqual(checkStatementTotals({ ...base, closingBalance: 100 }), unknown);
    assert.deepEqual(
      checkStatementTotals({ ...base, openingBalance: NaN, closingBalance: 100 }),
      unknown
    );
    assert.deepEqual(
      checkStatementTotals({ ...base, openingBalance: 100, closingBalance: Infinity }),
      unknown
    );
  });

  await test("checkStatementTotals: a zero balance counts as known", () => {
    assert.deepEqual(
      checkStatementTotals({
        accountType: "card",
        openingBalance: 0,
        closingBalance: 12.5,
        rows: [bank()],
      }),
      { status: "ok", difference: 0 }
    );
  });

  await test("checkStatementTotals: internal rows count toward the totals", () => {
    assert.deepEqual(
      checkStatementTotals({
        accountType: "deposit",
        openingBalance: 100,
        closingBalance: 60,
        rows: [bank({ amount: 40, internal: true })],
      }),
      { status: "ok", difference: 0 }
    );
  });

  console.log(`\n  ${passed} passed, ${failed} failed\n`);
  if (failed > 0) process.exit(1);
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
