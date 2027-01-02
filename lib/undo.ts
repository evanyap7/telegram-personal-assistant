import {
  softDeleteTransaction,
  softDeleteTransactions,
  restoreTransaction,
  updateTransaction,
} from "./finance";
import {
  saveUndoAction,
  takeUndoAction,
  takeLatestUndoAction,
  type UndoPayload,
} from "./pending-actions";

export type UndoActionType = UndoPayload["type"];

/**
 * Registers an undoable action and returns its token. Tokens live in the
 * PendingActions sheet (10 minute expiry, single use) so they survive
 * serverless cold starts and cross-instance callbacks.
 */
export async function registerUndoAction(
  userId: number | string,
  action: UndoPayload
): Promise<string> {
  return saveUndoAction({ userId: Number(userId), payload: action });
}

async function executeUndoPayload(
  action: UndoPayload
): Promise<{ success: boolean; message: string }> {
  try {
    switch (action.type) {
      case "finance_transaction_created": {
        const { transactionId } = action.data;
        if (!transactionId) {
          return { success: false, message: "Missing transaction ID for finance undo." };
        }
        const removed = await softDeleteTransaction(transactionId);
        if (!removed) {
          return {
            success: false,
            message: `I could not find that transaction (${action.description}), so nothing was removed.`,
          };
        }
        return {
          success: true,
          message: `↩️ Undone: Removed transaction (${action.description}).`,
        };
      }

      case "finance_batch_created": {
        const transactionIds: string[] = JSON.parse(action.data.transactionIds || "[]");
        // One read and one write for the whole batch, and the count is what was really removed.
        const removed = await softDeleteTransactions(transactionIds);
        return {
          success: removed > 0,
          message:
            removed === transactionIds.length
              ? `↩️ Undone: Removed ${removed} logged transactions.`
              : `↩️ Removed ${removed} of ${transactionIds.length} logged transactions. I could not find the rest.`,
        };
      }

      case "finance_transaction_deleted": {
        const { transactionId } = action.data;
        if (!transactionId) {
          return { success: false, message: "Missing transaction ID for finance undo." };
        }
        const restored = await restoreTransaction(transactionId);
        return restored
          ? {
              success: true,
              message: `↩️ Undone: Restored transaction (${action.description}).`,
            }
          : { success: false, message: "Couldn't find that transaction to restore." };
      }

      case "finance_transaction_updated": {
        const { transactionId, previous } = action.data;
        if (!transactionId || !previous) {
          return { success: false, message: "Missing data for finance undo." };
        }
        const reverted = await updateTransaction(transactionId, JSON.parse(previous));
        return reverted
          ? {
              success: true,
              message: `↩️ Undone: Reverted edit (${action.description}).`,
            }
          : { success: false, message: "Couldn't find that transaction to revert." };
      }

      case "workout_logged": {
        const { deleteWorkoutRows } = await import("./workout/workout-service");
        const rowIds: string[] = JSON.parse(action.data.rowIds || "[]");
        await deleteWorkoutRows(rowIds);
        return {
          success: true,
          message: `↩️ Undone: Reverted logged workout (${action.description}).`,
        };
      }

      case "recurring_batch_created": {
        const { deleteRecurringSchedules } = await import("./recurring");
        const scheduleIds: string[] = JSON.parse(action.data.scheduleIds || "[]");
        await deleteRecurringSchedules(scheduleIds);
        return {
          success: true,
          message: `↩️ Undone: Removed ${scheduleIds.length} subscriptions.`,
        };
      }

      default:
        return { success: false, message: "Unknown undo action type." };
    }
  } catch (error: unknown) {
    const errMessage = error instanceof Error ? error.message : "Unknown error";
    return {
      success: false,
      message: `Failed to undo action: ${errMessage}`,
    };
  }
}

export async function executeUndo(
  token: string,
  userId: number | string
): Promise<{ success: boolean; message: string }> {
  const action = await takeUndoAction(token, Number(userId));

  if (!action) {
    return {
      success: false,
      message: "⚠️ This undo action has expired or has already been used.",
    };
  }

  return executeUndoPayload(action);
}

export async function executeLatestUndo(
  userId: number | string
): Promise<{ success: boolean; message: string }> {
  const latest = await takeLatestUndoAction(Number(userId));
  if (!latest) {
    return {
      success: false,
      message: "⚠️ No recent actions found to undo (or action has expired).",
    };
  }
  return executeUndoPayload(latest.payload);
}

export function buildUndoInlineKeyboard(undoToken: string) {
  return {
    inline_keyboard: [
      [
        {
          text: "↩️ Undo",
          callback_data: `undo:${undoToken}`,
        },
      ],
    ],
  };
}
