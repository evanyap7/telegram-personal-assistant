/**
 * Compares the rows of a bank statement with the ledger: what is missing, and what has a different
 * amount. Pure code with no imports, so the offline tests can load it on its own.
 */

/** A ledger row may be dated up to this many days before the statement row (banks post late). */
export const LEDGER_DAYS_BEFORE = 4;
/** ...or up to this many days after it. */
export const LEDGER_DAYS_AFTER = 1;
/**
 * A ledger row in another currency matches when its converted amount is within this share of the
 * statement amount. Banks add about 3% in fees on top of the rate, and the rate itself moves.
 */
export const FX_TOLERANCE = 0.05;
/** Lowest merchantSimilarity at which two rows count as the same merchant. */
export const SAME_MERCHANT_SCORE = 0.5;

export interface StatementRow {
  /** YYYY-MM-DD, as printed on the statement. */
  date: string;
  description: string;
  /** Positive, in the statement's currency. */
  amount: number;
  /** Money leaving or entering the account. */
  direction: "out" | "in";
  /** Own-account transfer, card bill payment or wallet top-up: never compared. */
  internal: boolean;
  category: string;
}

export interface LedgerRow {
  transactionId: string;
  /** YYYY-MM-DD */
  date: string;
  type: "income" | "expense";
  /** Positive, in `currency`. */
  amount: number;
  /** 3-letter code. */
  currency: string;
  description: string;
  /** The amount in the statement's currency, set by the caller when the row is in another currency and a rate was available. */
  convertedAmount?: number;
}

export interface MatchedPair {
  statement: StatementRow;
  ledger: LedgerRow;
}

export interface ReconcileResult {
  /** Same amount, inside the date window. */
  matched: MatchedPair[];
  /** Same merchant inside the date window, different amount. */
  mismatched: MatchedPair[];
  /** On the statement, nothing in the ledger. */
  missing: StatementRow[];
  /** Skipped rows (internal === true). */
  internal: StatementRow[];
  /** Unused ledger rows dated inside [periodStart, periodEnd]. */
  ledgerOnly: LedgerRow[];
}

export type TotalsStatus = "ok" | "off" | "unknown";

/** A row with its date as a day number, so the input objects stay untouched. */
interface Dated<Row> {
  row: Row;
  day: number;
}

/** A statement row and a ledger row of the right type inside its date window. */
interface Candidate {
  statement: Dated<StatementRow>;
  ledger: Dated<LedgerRow>;
  /** Whole days between the two rows, in either direction. */
  distance: number;
  similarity: number;
}

/** Lower is better. Compared entry by entry: the first entry that differs decides. */
type Cost = readonly [number, number, number, number, number, number];

/** A slot a statement row may take, and what that costs. */
interface Option {
  slot: number;
  cost: Cost;
}

/** The cheapest way found so far to free a slot, and the statement row that would take it. */
interface Reach {
  cost: Cost;
  row: number;
}

const DAY_MS = 24 * 60 * 60 * 1000;

/** Words that appear on many statement rows and say nothing about the merchant or person. */
const STOP_WORDS = new Set([
  "sg",
  "sgp",
  "singapore",
  "pte",
  "ltd",
  "the",
  "and",
  "for",
  "pay",
  "payment",
  "www",
  "com",
  "card",
  "nets",
  "visa",
  "mastercard",
  "paynow",
  "transfer",
  "trf",
  "fast",
  "giro",
  "funds",
  "bank",
  "dbs",
  "posb",
  "ocbc",
  "uob",
  "ref",
  "via",
  "from",
]);

/** Shorter prefixes join unrelated merchants, for example "star" is fine but "sta" is not. */
const MIN_PREFIX_LENGTH = 4;

/**
 * Similarity is counted in whole units, because adding fractions as floats would turn ties into
 * tiny differences. This number divides evenly by every word count up to 16.
 */
const SIMILARITY_UNITS = 720_720;

const NO_COST: Cost = [0, 0, 0, 0, 0, 0];
/** What leaving a statement row unpaired costs. Only the same-merchant count ranks above it. */
const UNPAIRED: Cost = [0, 1, 0, 0, 0, 0];

function toCents(amount: number): number {
  return Math.round(amount * 100);
}

function formatDay(day: number): string {
  return new Date(day * DAY_MS).toISOString().slice(0, 10);
}

/** Days since 1970 in UTC. A bad date is Infinity, which sorts last and is outside every window. */
function toDay(date: string): number {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) return Infinity;
  const day = Date.parse(`${date}T00:00:00Z`) / DAY_MS;
  // Date.parse can roll 30 Feb over to March, so check that the date survives a round trip.
  return Number.isFinite(day) && formatDay(day) === date ? day : Infinity;
}

/** A bad period would quietly hide ledger rows, so it is an error, unlike a bad row. */
function periodDay(date: string): number {
  const day = toDay(date);
  if (day === Infinity) throw new RangeError(`Invalid statement period date: ${date}`);
  return day;
}

function withDay<Row extends { date: string }>(row: Row): Dated<Row> {
  return { row, day: toDay(row.date) };
}

function byDay(a: Dated<unknown>, b: Dated<unknown>): number {
  if (a.day === b.day) return 0;
  return a.day < b.day ? -1 : 1;
}

function merchantTokens(description: string): string[] {
  return description
    .toLowerCase()
    .split(/[^\p{L}\p{N}]+/u)
    .filter((token) => token.length >= 3 && !/^\p{N}+$/u.test(token) && !STOP_WORDS.has(token));
}

function isSharedToken(a: string, b: string): boolean {
  if (a === b) return true;
  const [short, long] = a.length <= b.length ? [a, b] : [b, a];
  return short.length >= MIN_PREFIX_LENGTH && long.startsWith(short);
}

function sharedShare(tokens: string[], others: string[]): number {
  const shared = tokens.filter((token) => others.some((other) => isSharedToken(token, other)));
  return shared.length / tokens.length;
}

/** 0 to 1. How likely two descriptions name the same merchant. */
export function merchantSimilarity(a: string, b: string): number {
  const first = merchantTokens(a);
  const second = merchantTokens(b);
  if (first.length === 0 || second.length === 0) return 0;
  if (first.length < second.length) return sharedShare(first, second);
  if (second.length < first.length) return sharedShare(second, first);
  // With equal lengths the two directions can differ ("grab grabpay" and "grab ride"). The lower
  // one keeps the score the same whichever way round the descriptions are passed.
  return Math.min(sharedShare(first, second), sharedShare(second, first));
}

function isSameCurrency(ledger: LedgerRow, currency: string): boolean {
  return ledger.currency.toUpperCase() === currency.toUpperCase();
}

function isSameAmount(statement: StatementRow, ledger: LedgerRow, currency: string): boolean {
  const statementCents = toCents(statement.amount);
  if (isSameCurrency(ledger, currency)) {
    return toCents(ledger.amount) === statementCents;
  }
  if (ledger.convertedAmount === undefined) return false;
  const difference = Math.abs(toCents(ledger.convertedAmount) - statementCents);
  // The tiny allowance stops float noise in the product from rejecting a difference right at the limit.
  return difference <= FX_TOLERANCE * statementCents + 1e-6;
}

function findCandidates(
  statement: Dated<StatementRow>,
  ledger: Dated<LedgerRow>[]
): Candidate[] {
  const type = statement.row.direction === "out" ? "expense" : "income";
  const candidates: Candidate[] = [];
  for (const entry of ledger) {
    const daysBefore = statement.day - entry.day;
    const inWindow = daysBefore >= -LEDGER_DAYS_AFTER && daysBefore <= LEDGER_DAYS_BEFORE;
    if (!inWindow || entry.row.type !== type) continue;
    candidates.push({
      statement,
      ledger: entry,
      distance: Math.abs(daysBefore),
      similarity: merchantSimilarity(statement.row.description, entry.row.description),
    });
  }
  return candidates;
}

function isSameMerchant(candidate: Candidate): boolean {
  return candidate.similarity >= SAME_MERCHANT_SCORE;
}

function dissimilarity(candidate: Candidate): number {
  return Math.round((1 - candidate.similarity) * SIMILARITY_UNITS);
}

function plus(a: Cost, b: Cost): Cost {
  return [a[0] + b[0], a[1] + b[1], a[2] + b[2], a[3] + b[3], a[4] + b[4], a[5] + b[5]];
}

function minus(a: Cost, b: Cost): Cost {
  return [a[0] - b[0], a[1] - b[1], a[2] - b[2], a[3] - b[3], a[4] - b[4], a[5] - b[5]];
}

function isCheaper(a: Cost, b: Cost): boolean {
  for (let i = 0; i < a.length; i++) {
    if (a[i] !== b[i]) return a[i] < b[i];
  }
  return false;
}

/**
 * Gives every row one slot, no slot twice, at the lowest total cost (the Hungarian method). Rows
 * are added one at a time, and a new row may push earlier rows on to other slots when that is
 * cheaper overall. The prices keep each search short, so 300 equal rows still finish quickly.
 * Every row needs one slot that no other row can take, or it could end up without any.
 */
function cheapestSlots(options: Option[][]): number[] {
  const slots: number[] = [];
  const holders = new Map<number, number>();
  const rowPrices = options.map(() => NO_COST);
  const slotPrices = new Map<number, Cost>();
  const slotPrice = (slot: number) => slotPrices.get(slot) ?? NO_COST;

  for (let newRow = 0; newRow < options.length; newRow++) {
    const open = new Map<number, Reach>();
    const settled = new Map<number, Reach>();
    let row: number | undefined = newRow;
    let slot = -1;
    let total = NO_COST;

    // Settle the cheapest slot each time, then look at where its holder could go instead.
    while (row !== undefined) {
      const base = minus(total, rowPrices[row]);
      for (const option of options[row]) {
        if (settled.has(option.slot)) continue;
        const cost = plus(base, minus(option.cost, slotPrice(option.slot)));
        const known = open.get(option.slot);
        if (!known || isCheaper(cost, known.cost)) open.set(option.slot, { cost, row });
      }
      let best: Reach | undefined;
      for (const [candidate, reach] of open) {
        if (best && !isCheaper(reach.cost, best.cost)) continue;
        best = reach;
        slot = candidate;
      }
      if (!best) throw new Error("A statement row has no slot of its own");
      open.delete(slot);
      settled.set(slot, best);
      total = best.cost;
      row = holders.get(slot);
    }

    rowPrices[newRow] = plus(rowPrices[newRow], total);
    for (const [settledSlot, reach] of settled) {
      const change = minus(total, reach.cost);
      slotPrices.set(settledSlot, minus(slotPrice(settledSlot), change));
      const holder = holders.get(settledSlot);
      if (holder !== undefined) rowPrices[holder] = plus(rowPrices[holder], change);
    }

    // Walk back from the free slot: each row takes its new slot and hands its old one over.
    for (let taker = -1; taker !== newRow; ) {
      taker = settled.get(slot)!.row;
      const handedOver = slots[taker];
      slots[taker] = slot;
      holders.set(slot, taker);
      slot = handedOver;
    }
  }
  return slots;
}

/**
 * Picks the best one to one pairing among the allowed candidates: most same-merchant pairs, then
 * most pairs, then the lowest total of each `rank` number in turn, then input order. Same-merchant
 * pairs come first so that an unrelated ledger row of the same amount cannot hide a purchase that
 * really is missing.
 */
function pairRows(
  statement: Dated<StatementRow>[],
  ledger: Dated<LedgerRow>[],
  isAllowed: (candidate: Candidate) => boolean,
  rank: (candidate: Candidate) => [number, number, number]
): Map<Dated<StatementRow>, Dated<LedgerRow>> {
  const ledgerIndex = new Map(ledger.map((entry, index) => [entry, index]));
  const options = statement.map((entry, index) => {
    const choices = findCandidates(entry, ledger)
      .filter(isAllowed)
      .map((candidate): Option => {
        const slot = ledgerIndex.get(candidate.ledger)!;
        // The product is largest when early rows pair with early rows, which settles full ties.
        const earliness = (statement.length - index) * (ledger.length - slot);
        const sameMerchant = isSameMerchant(candidate) ? -1 : 0;
        return { slot, cost: [sameMerchant, 0, ...rank(candidate), -earliness] };
      });
    // The slots after the ledger rows stand for staying unpaired, one for each statement row.
    return [...choices, { slot: ledger.length + index, cost: UNPAIRED }];
  });

  const pairs = new Map<Dated<StatementRow>, Dated<LedgerRow>>();
  cheapestSlots(options).forEach((slot, index) => {
    if (slot < ledger.length) pairs.set(statement[index], ledger[slot]);
  });
  return pairs;
}

export function reconcileStatement(input: {
  rows: StatementRow[];
  ledger: LedgerRow[];
  /** The statement's currency, e.g. "SGD". */
  currency: string;
  /** YYYY-MM-DD */
  periodStart: string;
  /** YYYY-MM-DD */
  periodEnd: string;
}): ReconcileResult {
  const firstDay = periodDay(input.periodStart);
  const lastDay = periodDay(input.periodEnd);
  const statement = input.rows.map(withDay);
  const ledger = input.ledger.map(withDay);

  const exact = pairRows(
    statement.filter((entry) => !entry.row.internal),
    ledger,
    (pair) => isSameAmount(pair.statement.row, pair.ledger.row, input.currency),
    // A converted amount only has to be close, so an amount equal to the cent is better evidence.
    (pair) => [
      isSameCurrency(pair.ledger.row, input.currency) ? 0 : 1,
      pair.distance,
      dissimilarity(pair),
    ]
  );
  const taken = new Set(exact.values());
  // No amount check needed: if two rows left over here had equal amounts, pairing them above would
  // have added a pair at no loss, so they would not be left over.
  const different = pairRows(
    statement.filter((entry) => !entry.row.internal && !exact.has(entry)),
    ledger.filter((entry) => !taken.has(entry)),
    isSameMerchant,
    (pair) => [dissimilarity(pair), pair.distance, 0]
  );
  for (const entry of different.values()) taken.add(entry);

  const result: ReconcileResult = {
    matched: [],
    mismatched: [],
    missing: [],
    internal: [],
    ledgerOnly: ledger
      .filter((entry) => !taken.has(entry) && entry.day >= firstDay && entry.day <= lastDay)
      .sort(byDay)
      .map((entry) => entry.row),
  };
  for (const entry of [...statement].sort(byDay)) {
    const exactEntry = exact.get(entry);
    const differentEntry = different.get(entry);
    if (entry.row.internal) result.internal.push(entry.row);
    else if (exactEntry) result.matched.push({ statement: entry.row, ledger: exactEntry.row });
    else if (differentEntry) {
      result.mismatched.push({ statement: entry.row, ledger: differentEntry.row });
    } else result.missing.push(entry.row);
  }
  return result;
}

/** The ledger date range worth loading for a statement period: the period widened by the two day constants. */
export function ledgerWindow(periodStart: string, periodEnd: string): { from: string; to: string } {
  return {
    from: formatDay(periodDay(periodStart) - LEDGER_DAYS_BEFORE),
    to: formatDay(periodDay(periodEnd) + LEDGER_DAYS_AFTER),
  };
}

/** Whether the rows read add up to the balances printed on the statement. */
export function checkStatementTotals(input: {
  accountType: "deposit" | "card";
  openingBalance?: number;
  closingBalance?: number;
  rows: StatementRow[];
}): { status: TotalsStatus; difference: number } {
  const { accountType, openingBalance, closingBalance, rows } = input;
  if (
    openingBalance === undefined ||
    closingBalance === undefined ||
    !Number.isFinite(openingBalance) ||
    !Number.isFinite(closingBalance)
  ) {
    return { status: "unknown", difference: 0 };
  }

  // A card balance is what is owed, so spending raises it. A deposit balance falls instead.
  const raisesBalance = accountType === "card" ? "out" : "in";
  let expectedCents = toCents(openingBalance);
  for (const row of rows) {
    const cents = toCents(row.amount);
    expectedCents += row.direction === raisesBalance ? cents : -cents;
  }
  const differenceCents = toCents(closingBalance) - expectedCents;
  return { status: differenceCents === 0 ? "ok" : "off", difference: differenceCents / 100 };
}
