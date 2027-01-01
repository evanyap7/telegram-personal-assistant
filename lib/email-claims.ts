/**
 * Claim rules for payment emails, kept free of Sheets and Gmail calls so they can be tested offline.
 *
 * Each email has one UpdateLog row: A id, B status, C started, D finished, E details, F attempt.
 * A failed or abandoned read is retried until MAX_EMAIL_ATTEMPTS, then left for the owner.
 */

export const MAX_EMAIL_ATTEMPTS = 3;
export const SWEEP_WINDOW_DAYS = 3;
export const EMAIL_RECORD_KEEP_DAYS = 7;
/** A claim still "processing" after this long was almost certainly killed by the platform (maxDuration 120s). */
export const STALE_CLAIM_MS = 150_000;
export const EMAIL_ID_PREFIX = "gmail_";

const DAY_MS = 24 * 60 * 60 * 1000;

export type EmailClaimStatus = "processing" | "completed" | "failed" | "needs_review" | "alerted";

export interface ExternalRecord {
  /** Column A, e.g. "gmail_18c2f..." */
  externalId: string;
  /** 1-based sheet row (the first data row is 2). */
  rowNumber: number;
  /** Column B. A plain string because the sheet can hold anything. */
  status: string;
  /** Epoch ms from column C, or null if it was missing or malformed. */
  startedAt: number | null;
  /** Column E. */
  details: string;
  /** From "attempt N/3" in column F, or 1 when absent. */
  attempts: number;
}

/** rowNumber null means the claim needs a new row. */
export type ClaimDecision =
  | { claim: false }
  | { claim: true; attempt: number; rowNumber: number | null };

export interface EmailSyncSummary {
  seen: number;
  logged: number;
  duplicates: number;
  /** The owner has been told about these. */
  flagged: number;
  /** Still being retried, or waiting for the owner to be told. */
  unresolved: number;
}

function parseTime(cell: string | undefined): number | null {
  const ms = new Date(String(cell ?? "")).getTime();
  return Number.isNaN(ms) ? null : ms;
}

function isStaleClaim(record: ExternalRecord, now: number): boolean {
  return (
    record.status === "processing" &&
    record.startedAt !== null &&
    now - record.startedAt > STALE_CLAIM_MS
  );
}

/** Takes the UpdateLog!A2:F values. The last row for an id wins. Rows with an empty id are skipped. */
export function parseExternalRecords(rows: string[][]): Map<string, ExternalRecord> {
  const records = new Map<string, ExternalRecord>();
  rows.forEach((row, index) => {
    const externalId = String(row[0] ?? "");
    if (!externalId) return;
    const attemptMatch = /^attempt (\d+)/.exec(String(row[5] ?? ""));
    records.set(externalId, {
      externalId,
      rowNumber: index + 2,
      status: String(row[1] ?? ""),
      startedAt: parseTime(row[2]),
      details: String(row[4] ?? ""),
      attempts: attemptMatch ? Number(attemptMatch[1]) : 1,
    });
  });
  return records;
}

export function formatAttempt(attempt: number, reason?: string): string {
  const count = `attempt ${attempt}/${MAX_EMAIL_ATTEMPTS}`;
  return reason ? `${count}: ${reason}` : count;
}

export function decideClaim(record: ExternalRecord | undefined, now: number): ClaimDecision {
  if (!record) return { claim: true, attempt: 1, rowNumber: null };

  const retryable = record.status === "failed" || isStaleClaim(record, now);
  if (!retryable || record.attempts >= MAX_EMAIL_ATTEMPTS) return { claim: false };

  return { claim: true, attempt: record.attempts + 1, rowNumber: record.rowNumber };
}

export function failureStatus(attempt: number): "failed" | "needs_review" {
  return attempt >= MAX_EMAIL_ATTEMPTS ? "needs_review" : "failed";
}

/** True when nothing will retry this email any more and the owner has not been told yet. */
export function needsOwnerReview(record: ExternalRecord | undefined, now: number): boolean {
  if (!record) return false;
  if (record.status === "needs_review") return true;
  if (record.status !== "failed" && !isStaleClaim(record, now)) return false;
  if (record.attempts >= MAX_EMAIL_ATTEMPTS) return true;

  // The sweep no longer lists this email, so its remaining attempts will never be used.
  // The upper limit keeps old rows from before the sweep existed out of the alert.
  if (record.startedAt === null) return false;
  const age = now - record.startedAt;
  return age > SWEEP_WINDOW_DAYS * DAY_MS && age < EMAIL_RECORD_KEEP_DAYS * DAY_MS;
}

/** Counts recent payment emails. Non-transaction, dismissed and still-running emails are left out. */
export function summarizeEmailSync(
  records: Iterable<ExternalRecord>,
  now: number,
  days: number = 7
): EmailSyncSummary {
  let logged = 0;
  let duplicates = 0;
  let flagged = 0;
  let unresolved = 0;

  for (const record of records) {
    if (!record.externalId.startsWith(EMAIL_ID_PREFIX)) continue;
    if (record.startedAt === null || now - record.startedAt > days * DAY_MS) continue;

    if (record.status === "completed") {
      if (record.details.startsWith("Skipped duplicate")) duplicates++;
      else if (record.details.includes("(Txn:")) logged++;
    } else if (record.status === "alerted") {
      flagged++;
    } else if (
      record.status === "failed" ||
      record.status === "needs_review" ||
      isStaleClaim(record, now)
    ) {
      unresolved++;
    }
  }

  return {
    seen: logged + duplicates + flagged + unresolved,
    logged,
    duplicates,
    flagged,
    unresolved,
  };
}

/**
 * 1-based row numbers to delete so at most maxRows remain, oldest first.
 * Recent email rows are never picked, because losing one would import its email twice,
 * so more than maxRows can remain.
 */
export function selectRowsToTrim(rows: string[][], maxRows: number, now: number): number[] {
  const excess = rows.length - maxRows;
  const rowNumbers: number[] = [];

  for (let i = 0; i < rows.length && rowNumbers.length < excess; i++) {
    const startedAt = parseTime(rows[i][2]);
    const isProtected =
      String(rows[i][0] ?? "").startsWith(EMAIL_ID_PREFIX) &&
      startedAt !== null &&
      now - startedAt <= EMAIL_RECORD_KEEP_DAYS * DAY_MS;
    if (!isProtected) rowNumbers.push(i + 2);
  }

  return rowNumbers;
}
