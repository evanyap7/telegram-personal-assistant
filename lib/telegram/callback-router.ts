import {
  answerTelegramCallback,
  editTelegramMessage,
  removeTelegramInlineKeyboard,
  sendTelegramMessage,
} from "../telegram";
import { defaultRegistry } from "../handlers/dispatcher";
import {
  getCompactDashboardMarkup,
  getCompactDashboardText,
  getSubmenuMarkup,
} from "./menu-builder";
import {
  cancelPendingFinanceDeleteAction,
  savePendingFinanceDeleteAction,
  takePendingFinanceDeleteAction,
  takePendingFinanceSelection,
} from "../pending-actions";
import { EMAIL_ID_PREFIX } from "../email-claims";
import {
  markExternalIdProcessed,
  markUpdateCompleted,
  searchActiveTransactions,
  softDeleteTransaction,
  updateTransaction,
} from "../finance";
import { SWEEP_DISMISS_ACTION, parseSweepDismissId } from "../receipt-sweep";
import {
  RECONCILE_ACTION,
  createDefaultReconcileDeps,
  handleReconcileCallback,
} from "../statement-reconcile";
import { formatFinanceTransaction } from "../handlers/finance-handler";
import {
  handleWorkoutViewAction,
} from "../workout/workout-handler";
import { setupWorkoutDashboardSheet } from "../workout/workout-dashboard";
import { startRestTimer } from "../workout/rest-timer-store";
import {
  startPH3Workout,
  loadSession,
  skipSet,
  skipExercise,
  endSession,
} from "../workout/workout-session";
import { dispatchCommand } from "./command-router";

export interface CallbackDispatchInput {
  callbackId: string;
  callbackData: string;
  userId: number;
  chatId: number;
  messageId: number;
  updateId: number;
  startedAt: number;
}

export async function dispatchCallback(input: CallbackDispatchInput): Promise<void> {
  const parts = input.callbackData.split(":");
  const action = parts[0];

  const handledByRegistry = await defaultRegistry.dispatchCallback({
    callbackId: input.callbackId,
    callbackData: input.callbackData,
    action,
    parts,
    userId: input.userId,
    chatId: input.chatId,
    messageId: input.messageId,
    updateId: input.updateId,
    startedAt: input.startedAt,
  });
  if (handledByRegistry) {
    return;
  }

  if (action === "menu") {
    const subAction = parts[1] || "home";

    if (subAction === "home") {
      await answerTelegramCallback(input.callbackId);
      await editTelegramMessage(
        input.chatId,
        input.messageId,
        getCompactDashboardText(),
        getCompactDashboardMarkup()
      );
      await markUpdateCompleted(input.updateId, "menu_home");
      return;
    }

    if (subAction === "finance" || subAction === "workout") {
      await answerTelegramCallback(input.callbackId);
      const sub = getSubmenuMarkup(subAction);
      await editTelegramMessage(input.chatId, input.messageId, sub.text, sub.markup);
      await markUpdateCompleted(input.updateId, `menu_${subAction}`);
      return;
    }

    if (subAction === "workout_start") {
      await answerTelegramCallback(input.callbackId);
      await startPH3Workout({ chatId: input.chatId });
      await markUpdateCompleted(input.updateId, "menu_workout_start");
      return;
    }

    if (subAction === "workout_stats") {
      await answerTelegramCallback(input.callbackId);
      await handleWorkoutViewAction({ chatId: input.chatId });
      await markUpdateCompleted(input.updateId, "menu_workout_stats");
      return;
    }

    if (subAction === "workout_setup_sheet") {
      await answerTelegramCallback(input.callbackId, "Setting up sheets...");
      const res = await setupWorkoutDashboardSheet();
      await sendTelegramMessage(input.chatId, `✅ ${res.message}`);
      await markUpdateCompleted(input.updateId, "menu_workout_setup");
      return;
    }

    const menuCommandMap: Record<string, string> = {
      finance_summary: "/finance_summary",
      finance_list: "/finance_list",
      budget: "/budget",
      sync: "/sync",
      recurring: "/recurring",
      owed: "/owed",
      export: "/export",
    };

    if (menuCommandMap[subAction]) {
      await answerTelegramCallback(input.callbackId);
      await dispatchCommand({
        chatId: input.chatId,
        userId: input.userId,
        updateId: input.updateId,
        text: menuCommandMap[subAction],
      });
      await markUpdateCompleted(input.updateId, `menu_${subAction}`);
      return;
    }

    await answerTelegramCallback(input.callbackId);
    await markUpdateCompleted(input.updateId, `menu_${subAction}`);
    return;
  }

  if (action === "finance_delete_yes" || action === "finance_delete_no") {
    const token = parts[1];
    if (action === "finance_delete_no") {
      await cancelPendingFinanceDeleteAction(token, input.userId);
      await answerTelegramCallback(input.callbackId, "Deletion cancelled.");
      await removeTelegramInlineKeyboard(input.chatId, input.messageId);
      await sendTelegramMessage(input.chatId, "Transaction was kept.");
      return;
    }
    const payload = await takePendingFinanceDeleteAction(token, input.userId);
    if (!payload) {
      await answerTelegramCallback(input.callbackId, "Request expired.");
      return;
    }
    const deleted = await softDeleteTransaction(payload.transactionId);
    await answerTelegramCallback(input.callbackId, "Deleted.");
    await removeTelegramInlineKeyboard(input.chatId, input.messageId);
    await sendTelegramMessage(
      input.chatId,
      deleted
        ? `🗑️ Deleted transaction: ${formatFinanceTransaction(deleted)}`
        : "Transaction already removed."
    );
    return;
  }

  if (action === "finance_select") {
    const selectionToken = parts[1];
    const selectedIndex = Number(parts[2]);
    if (!selectionToken || !Number.isInteger(selectedIndex) || selectedIndex < 0) {
      await answerTelegramCallback(input.callbackId, "This action is invalid.");
      return;
    }

    const selection = await takePendingFinanceSelection(selectionToken, input.userId);
    const transactionId = selection?.transactionIds[selectedIndex];
    if (!transactionId) {
      await answerTelegramCallback(input.callbackId, "This selection has expired.");
      return;
    }

    const matches = await searchActiveTransactions(transactionId);
    const transaction = matches.find((c) => c.transactionId === transactionId);
    if (!transaction) {
      await answerTelegramCallback(input.callbackId, "Transaction not found or already deleted.");
      return;
    }

    const confirmationToken = await savePendingFinanceDeleteAction({
      userId: input.userId,
      payload: { transactionId },
    });

    await answerTelegramCallback(input.callbackId, "Transaction selected.");
    await removeTelegramInlineKeyboard(input.chatId, input.messageId);
    await sendTelegramMessage(
      input.chatId,
      [
        "Delete this finance transaction?",
        "",
        formatFinanceTransaction(transaction),
        "",
        "This will mark the row as deleted in Google Sheets.",
      ].join("\n"),
      {
        inline_keyboard: [
          [
            { text: "🗑️ Yes, delete", callback_data: `finance_delete_yes:${confirmationToken}` },
            { text: "❌ No, keep it", callback_data: `finance_delete_no:${confirmationToken}` },
          ],
        ],
      }
    );
    await markUpdateCompleted(input.updateId, "finance_selection_confirmed");
    return;
  }

  if (action === "wallet_undo") {
    const transactionId = parts[1];
    if (transactionId) {
      const transaction = await softDeleteTransaction(transactionId);
      await answerTelegramCallback(input.callbackId, "Expense removed!");
      if (transaction) {
        await editTelegramMessage(
          input.chatId,
          input.messageId,
          `🗑️ *Apple Pay Expense Deleted*\n\n• ${transaction.description}: ${transaction.currency} ${transaction.amount}`
        );
      }
    }
    return;
  }

  if (action === RECONCILE_ACTION) {
    await handleReconcileCallback(
      {
        callbackId: input.callbackId,
        callbackData: input.callbackData,
        userId: input.userId,
        chatId: input.chatId,
        messageId: input.messageId,
        updateId: input.updateId,
      },
      createDefaultReconcileDeps()
    );
    return;
  }

  if (action === SWEEP_DISMISS_ACTION) {
    const messageId = parseSweepDismissId(input.callbackData);
    if (!messageId) {
      await answerTelegramCallback(input.callbackId);
      return;
    }
    await markExternalIdProcessed(
      `${EMAIL_ID_PREFIX}${messageId}`,
      "Dismissed by user: not a payment"
    );
    await answerTelegramCallback(input.callbackId, "Ignored. I won't ask about that one again.");
    return;
  }

  if (action === "wallet_cat") {
    const transactionId = parts[1];
    const categories = ["Dining", "Transport", "Groceries", "Shopping", "Entertainment", "General"];
    await answerTelegramCallback(input.callbackId);
    await editTelegramMessage(
      input.chatId,
      input.messageId,
      "💳 Select category:",
      {
        inline_keyboard: categories.map((c) => [
          { text: c, callback_data: `wallet_setcat:${transactionId}:${c}` },
        ]),
      }
    );
    return;
  }

  if (action === "wallet_setcat") {
    const transactionId = parts[1];
    const category = parts[2];
    if (transactionId && category) {
      await updateTransaction(transactionId, { category });
      await answerTelegramCallback(input.callbackId, `Category updated: ${category}!`);
      await editTelegramMessage(
        input.chatId,
        input.messageId,
        `✅ Updated category to *${category}*!`
      );
    }
    return;
  }

  if (action === "wallet_cancel") {
    await answerTelegramCallback(input.callbackId, "Cancelled.");
    await removeTelegramInlineKeyboard(input.chatId, input.messageId);
    return;
  }

  if (action === "workout") {
    const subAction = parts[1];

    if (subAction === "rest") {
      const seconds = parseInt(parts[2] || "120", 10);
      const session = await loadSession().catch(() => null);
      if (!session) {
        await answerTelegramCallback(input.callbackId, "No active workout session.");
        return;
      }
      await startRestTimer(input.chatId, seconds, session);
      const mins = Math.round(seconds / 60);
      await answerTelegramCallback(
        input.callbackId,
        `⏱ ${mins}m rest timer started! I'll message you when it's time.`
      );
      await sendTelegramMessage(
        input.chatId,
        `⏱ Resting ${mins} min. I'll ping you here when it's time for your next set.`
      );
      return;
    }

    const session = await loadSession().catch(() => null);
    if (!session) {
      await answerTelegramCallback(input.callbackId, "No active workout session.");
      await removeTelegramInlineKeyboard(input.chatId, input.messageId);
      return;
    }

    if (subAction === "skip_set") {
      await answerTelegramCallback(input.callbackId, "Skipping set...");
      await removeTelegramInlineKeyboard(input.chatId, input.messageId);
      await skipSet(input.chatId, session);
      return;
    }

    if (subAction === "skip_exercise") {
      await answerTelegramCallback(input.callbackId, "Skipping exercise...");
      await removeTelegramInlineKeyboard(input.chatId, input.messageId);
      await skipExercise(input.chatId, session);
      return;
    }

    if (subAction === "end") {
      await answerTelegramCallback(input.callbackId, "Ending workout...");
      await removeTelegramInlineKeyboard(input.chatId, input.messageId);
      await endSession(input.chatId, session);
      return;
    }
  }

  // Legacy action callbacks (auto-handled)
  if (
    action.startsWith("finance_add_yes") ||
    action.startsWith("finance_batch_yes")
  ) {
    await answerTelegramCallback(input.callbackId, "✅ Action was already processed automatically!");
    await removeTelegramInlineKeyboard(input.chatId, input.messageId);
    return;
  }

  await answerTelegramCallback(input.callbackId, "Unknown or expired action.");
}
