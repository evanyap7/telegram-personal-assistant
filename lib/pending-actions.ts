import { getSheetsClient } from "./google";
import { deleteSheetRows } from "./sheet-rows";

const SHEET_NAME = "PendingActions";
const EXPIRY_MS = 5 * 60 * 1000;

export type FinanceAddPayload = {
  type: "income" | "expense";
  amount: number;
  currency: string;
  category: string;
  description: string;
  transactionDate: string;
};

export type FinanceSelectionPayload = {
  transactionIds: string[];
};

export type FinanceDeletePayload = {
  transactionId: string;
};

export type UndoPayload = {
  type:
    | "finance_transaction_created"
    | "finance_batch_created"
    | "finance_transaction_deleted"
    | "finance_transaction_updated"
    | "workout_logged"
    | "recurring_batch_created";
  description: string;
  data: Record<string, string>;
};

export type PendingImagePayload = {
  fileId: string;
  fileIds?: string[];
  mediaType?: string;
  sentAt: string;
};

export type FinanceBatchItemPayload = {
  type: "income" | "expense";
  amount: number;
  currency: string;
  category: string;
  description: string;
  transactionDate: string;
};

export type FinanceBatchAddPayload = {
  transactions: FinanceBatchItemPayload[];
};

type PendingActionType =
  | "finance_add"
  | "finance_batch_add"
  | "pending_image"
  | "finance_select"
  | "finance_delete"
  | "statement_reconcile"
  | "undo";

type PendingStatus = "pending" | "selected" | "confirmed" | "cancelled";

type PendingRow = {
  token: string;
  userId: number;
  actionType: PendingActionType;
  payloadJson: string;
  expiresAt: string;
  status: string;
  rowNumber: number;
};

function getSpreadsheetId(): string {
  const spreadsheetId = process.env.GOOGLE_SHEET_ID;

  if (!spreadsheetId) {
    throw new Error("GOOGLE_SHEET_ID is missing.");
  }

  return spreadsheetId;
}

function createToken(): string {
  return crypto.randomUUID().replace(/-/g, "").slice(0, 16);
}

function isExpired(expiresAt: string): boolean {
  const expiresAtMs = new Date(expiresAt).getTime();

  return Number.isNaN(expiresAtMs) || expiresAtMs < Date.now();
}

async function savePendingAction(input: {
  userId: number;
  actionType: PendingActionType;
  payload: unknown;
  status?: PendingStatus;
  expiryMs?: number;
}): Promise<string> {
  const token = createToken();
  const sheets = getSheetsClient();

  await sheets.spreadsheets.values.append({
    spreadsheetId: getSpreadsheetId(),
    range: `${SHEET_NAME}!A:F`,
    valueInputOption: "USER_ENTERED",
    requestBody: {
      values: [
        [
          token,
          String(input.userId),
          input.actionType,
          JSON.stringify(input.payload),
          new Date(Date.now() + (input.expiryMs ?? EXPIRY_MS)).toISOString(),
          input.status ?? "pending",
        ],
      ],
    },
  });

  return token;
}

async function findPendingRow(token: string): Promise<PendingRow | null> {
  const sheets = getSheetsClient();

  const response = await sheets.spreadsheets.values.get({
    spreadsheetId: getSpreadsheetId(),
    range: `${SHEET_NAME}!A2:F`,
  });

  const rows = response.data.values ?? [];
  const rowIndex = rows.findIndex((row) => row[0] === token);

  if (rowIndex === -1) {
    return null;
  }

  const row = rows[rowIndex];

  return {
    token: row[0] ?? "",
    userId: Number(row[1]),
    actionType: (row[2] ?? "") as PendingActionType,
    payloadJson: row[3] ?? "",
    expiresAt: row[4] ?? "",
    status: row[5] ?? "",
    rowNumber: rowIndex + 2,
  };
}

async function setPendingStatus(
  rowNumber: number,
  status: PendingStatus
): Promise<void> {
  const sheets = getSheetsClient();

  await sheets.spreadsheets.values.update({
    spreadsheetId: getSpreadsheetId(),
    range: `${SHEET_NAME}!F${rowNumber}`,
    valueInputOption: "USER_ENTERED",
    requestBody: {
      values: [[status]],
    },
  });
}

function parsePayload<T>(payloadJson: string): T {
  try {
    return JSON.parse(payloadJson) as T;
  } catch {
    throw new Error("Stored confirmation data is invalid.");
  }
}

async function takePendingAction<T>(input: {
  token: string;
  userId: number;
  actionType: PendingActionType;
  allowedStatuses?: PendingStatus[];
  nextStatus?: PendingStatus;
}): Promise<{ payload: T; rowNumber: number } | null> {
  const row = await findPendingRow(input.token);

  if (
    !row ||
    row.userId !== input.userId ||
    row.actionType !== input.actionType ||
    isExpired(row.expiresAt) ||
    !(input.allowedStatuses ?? ["pending"]).includes(
      row.status as PendingStatus
    )
  ) {
    return null;
  }

  const payload = parsePayload<T>(row.payloadJson);

  if (input.nextStatus) {
    await setPendingStatus(row.rowNumber, input.nextStatus);
  }

  return {
    payload,
    rowNumber: row.rowNumber,
  };
}

async function cancelPendingAction(input: {
  token: string;
  userId: number;
  actionType: PendingActionType;
  allowedStatuses?: PendingStatus[];
}): Promise<boolean> {
  const row = await findPendingRow(input.token);

  if (
    !row ||
    row.userId !== input.userId ||
    row.actionType !== input.actionType ||
    isExpired(row.expiresAt) ||
    !(input.allowedStatuses ?? ["pending"]).includes(
      row.status as PendingStatus
    )
  ) {
    return false;
  }

  await setPendingStatus(row.rowNumber, "cancelled");

  return true;
}

export async function savePendingFinanceAddAction(input: {
  userId: number;
  payload: FinanceAddPayload;
}): Promise<string> {
  return savePendingAction({
    userId: input.userId,
    actionType: "finance_add",
    payload: input.payload,
  });
}

export async function takePendingFinanceAddAction(
  token: string,
  userId: number
): Promise<FinanceAddPayload | null> {
  const result = await takePendingAction<FinanceAddPayload>({
    token,
    userId,
    actionType: "finance_add",
    nextStatus: "confirmed",
  });

  return result?.payload ?? null;
}

export async function cancelPendingFinanceAddAction(
  token: string,
  userId: number
): Promise<boolean> {
  return cancelPendingAction({
    token,
    userId,
    actionType: "finance_add",
  });
}

export async function savePendingFinanceBatchAction(input: {
  userId: number;
  payload: FinanceBatchAddPayload;
}): Promise<string> {
  return savePendingAction({
    userId: input.userId,
    actionType: "finance_batch_add",
    payload: input.payload,
  });
}

export async function takePendingFinanceBatchAction(
  token: string,
  userId: number
): Promise<FinanceBatchAddPayload | null> {
  const result = await takePendingAction<FinanceBatchAddPayload>({
    token,
    userId,
    actionType: "finance_batch_add",
    nextStatus: "confirmed",
  });

  return result?.payload ?? null;
}

export async function cancelPendingFinanceBatchAction(
  token: string,
  userId: number
): Promise<boolean> {
  return cancelPendingAction({
    token,
    userId,
    actionType: "finance_batch_add",
  });
}

export async function savePendingImageAction(input: {
  userId: number;
  payload: PendingImagePayload;
}): Promise<string> {
  const newFileIds = input.payload.fileIds?.length
    ? input.payload.fileIds
    : [input.payload.fileId];

  const latest = await getLatestPendingImage(input.userId);
  if (latest) {
    const existingFileIds = latest.payload.fileIds?.length
      ? latest.payload.fileIds
      : [latest.payload.fileId];

    const combinedFileIds = Array.from(
      new Set([...existingFileIds, ...newFileIds])
    );

    const updatedPayload: PendingImagePayload = {
      fileId: combinedFileIds[0],
      fileIds: combinedFileIds,
      mediaType: input.payload.mediaType ?? latest.payload.mediaType,
      sentAt: new Date().toISOString(),
    };

    const sheets = getSheetsClient();
    await sheets.spreadsheets.values.update({
      spreadsheetId: getSpreadsheetId(),
      range: `${SHEET_NAME}!D${latest.rowNumber}`,
      valueInputOption: "USER_ENTERED",
      requestBody: {
        values: [[JSON.stringify(updatedPayload)]],
      },
    });

    return latest.token;
  }

  return savePendingAction({
    userId: input.userId,
    actionType: "pending_image",
    payload: {
      ...input.payload,
      fileIds: newFileIds,
    },
  });
}

export async function getLatestPendingImage(
  userId: number
): Promise<{ token: string; payload: PendingImagePayload; rowNumber: number } | null> {
  const sheets = getSheetsClient();
  const spreadsheetId = getSpreadsheetId();

  const response = await sheets.spreadsheets.values.get({
    spreadsheetId,
    range: `${SHEET_NAME}!A2:F`,
  });

  const rows = response.data.values ?? [];
  for (let i = rows.length - 1; i >= 0; i--) {
    const row = rows[i];
    const rowUserId = Number(row[1]);
    const actionType = row[2];
    const payloadJson = row[3] ?? "{}";
    const expiresAt = row[4] ?? "";
    const status = row[5] ?? "";

    if (
      rowUserId === userId &&
      actionType === "pending_image" &&
      status === "pending" &&
      !isExpired(expiresAt)
    ) {
      try {
        const payload = JSON.parse(payloadJson) as PendingImagePayload;
        return { token: row[0], payload, rowNumber: i + 2 };
      } catch {}
    }
  }
  return null;
}

export async function consumePendingImage(token: string): Promise<boolean> {
  const row = await findPendingRow(token);
  if (!row) return false;
  await setPendingStatus(row.rowNumber, "confirmed");
  return true;
}

export async function savePendingFinanceSelection(input: {
  userId: number;
  transactionIds: string[];
}): Promise<string> {
  return savePendingAction({
    userId: input.userId,
    actionType: "finance_select",
    payload: {
      transactionIds: input.transactionIds,
    } satisfies FinanceSelectionPayload,
  });
}

export async function takePendingFinanceSelection(
  token: string,
  userId: number
): Promise<FinanceSelectionPayload | null> {
  const result = await takePendingAction<FinanceSelectionPayload>({
    token,
    userId,
    actionType: "finance_select",
    nextStatus: "selected",
  });

  return result?.payload ?? null;
}

export async function savePendingFinanceDeleteAction(input: {
  userId: number;
  payload: FinanceDeletePayload;
}): Promise<string> {
  return savePendingAction({
    userId: input.userId,
    actionType: "finance_delete",
    payload: input.payload,
  });
}

export async function takePendingFinanceDeleteAction(
  token: string,
  userId: number
): Promise<FinanceDeletePayload | null> {
  const result = await takePendingAction<FinanceDeletePayload>({
    token,
    userId,
    actionType: "finance_delete",
    nextStatus: "confirmed",
  });

  return result?.payload ?? null;
}

export async function cancelPendingFinanceDeleteAction(
  token: string,
  userId: number
): Promise<boolean> {
  return cancelPendingAction({
    token,
    userId,
    actionType: "finance_delete",
  });
}

export async function pruneExpiredPendingActions(
  hoursToKeep = 24
): Promise<{ prunedCount: number; remainingCount: number }> {
  const sheets = getSheetsClient();
  const spreadsheetId = getSpreadsheetId();

  const response = await sheets.spreadsheets.values.get({
    spreadsheetId,
    range: `${SHEET_NAME}!A2:F`,
  });

  const rows = response.data.values ?? [];
  if (rows.length === 0) {
    return { prunedCount: 0, remainingCount: 0 };
  }

  const nowMs = Date.now();
  const cutoffMs = nowMs - hoursToKeep * 60 * 60 * 1000;
  const pruneRowNumbers: number[] = [];

  rows.forEach((row, index) => {
    const expiresAtMs = new Date(row[4]).getTime();
    const isLivePending = row[5] === "pending" && expiresAtMs > nowMs;
    if (!isLivePending && !Number.isNaN(expiresAtMs) && expiresAtMs < cutoffMs) {
      pruneRowNumbers.push(index + 2);
    }
  });

  await deleteSheetRows({
    spreadsheetId,
    sheetTitle: SHEET_NAME,
    rowNumbers: pruneRowNumbers,
  });

  return {
    prunedCount: pruneRowNumbers.length,
    remainingCount: rows.length - pruneRowNumbers.length,
  };
}

const STATEMENT_RECONCILE_EXPIRY_MS = 7 * 24 * 60 * 60 * 1000;

/** Saves the open rows of a statement reconcile so its buttons keep working for a week. */
export async function saveStatementReconcileState(input: {
  userId: number;
  payload: unknown;
}): Promise<string> {
  return savePendingAction({
    userId: input.userId,
    actionType: "statement_reconcile",
    payload: input.payload,
    expiryMs: STATEMENT_RECONCILE_EXPIRY_MS,
  });
}

export async function loadStatementReconcileState<T>(
  token: string,
  userId: number
): Promise<T | null> {
  const result = await takePendingAction<T>({
    token,
    userId,
    actionType: "statement_reconcile",
  });

  return result?.payload ?? null;
}

/** Rewrites the saved rows. Finds the row again by token, since a prune can shift row numbers. */
export async function updateStatementReconcileState(
  token: string,
  userId: number,
  payload: unknown
): Promise<boolean> {
  const row = await findPendingRow(token);

  if (!row || row.userId !== userId || row.actionType !== "statement_reconcile") {
    return false;
  }

  await getSheetsClient().spreadsheets.values.update({
    spreadsheetId: getSpreadsheetId(),
    range: `${SHEET_NAME}!D${row.rowNumber}`,
    valueInputOption: "RAW",
    requestBody: {
      values: [[JSON.stringify(payload)]],
    },
  });

  return true;
}

const UNDO_EXPIRY_MS = 10 * 60 * 1000;

/**
 * Undo tokens are persisted in the PendingActions sheet (not process memory)
 * so an Undo tap works even when it lands on a different serverless instance.
 */
export async function saveUndoAction(input: {
  userId: number;
  payload: UndoPayload;
}): Promise<string> {
  return savePendingAction({
    userId: input.userId,
    actionType: "undo",
    payload: input.payload,
    expiryMs: UNDO_EXPIRY_MS,
  });
}

export async function takeUndoAction(
  token: string,
  userId: number
): Promise<UndoPayload | null> {
  const result = await takePendingAction<UndoPayload>({
    token,
    userId,
    actionType: "undo",
    nextStatus: "confirmed",
  });
  return result?.payload ?? null;
}

export async function takeLatestUndoAction(
  userId: number
): Promise<{ token: string; payload: UndoPayload } | null> {
  const sheets = getSheetsClient();
  const spreadsheetId = getSpreadsheetId();

  const response = await sheets.spreadsheets.values.get({
    spreadsheetId,
    range: `${SHEET_NAME}!A2:F`,
  });

  const rows = response.data.values ?? [];

  for (let i = rows.length - 1; i >= 0; i--) {
    const row = rows[i];
    const token = row[0] ?? "";
    const rowUserId = Number(row[1]);
    const actionType = row[2] as PendingActionType;
    const payloadJson = row[3] ?? "{}";
    const expiresAt = row[4] ?? "";
    const status = row[5] ?? "";

    if (
      rowUserId === userId &&
      actionType === "undo" &&
      status === "pending" &&
      !isExpired(expiresAt)
    ) {
      await setPendingStatus(i + 2, "confirmed");
      try {
        return {
          token,
          payload: parsePayload<UndoPayload>(payloadJson),
        };
      } catch {
        return null;
      }
    }
  }

  return null;
}
