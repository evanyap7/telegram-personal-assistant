import type { AssistantIntent } from "../assistant-intent";
import type { FinanceTransaction } from "../finance";
import {
  getTransactionById,
  searchActiveTransactions,
  updateTransaction,
} from "../finance";
import {
  handleFinanceAddAction,
  handleFinanceSummaryAction,
  handleFinanceDeleteSearchAction,
  handleFinanceQueryAction,
} from "./finance-handler";
import {
  handleSplitBillAction,
  handleIOUSummaryAction,
  handleIOUSettleCallback,
} from "./split-handler";
import {
  handleRecurringAddAction,
  handleRecurringViewAction,
  handleRecurringToggleCallback,
} from "./recurring-handler";
import { handleBudgetSetAction } from "./budget-handler";
import {
  handleWorkoutStartAction,
  handleWorkoutLogAction,
  handleWorkoutViewAction,
} from "../workout/workout-handler";
import { handleStrictSetShortcut, startPH3Workout } from "../workout/workout-session";
import { executeUndo, executeLatestUndo } from "../undo";
import { syncPayLahTransactions } from "../paylah-sync";
import { aiLedger } from "../ai/router";
import { sendMorningBrief, sendEveningRecap } from "../proactive";
import {
  answerTelegramCallback,
  removeTelegramInlineKeyboard,
  sendTelegramMessage,
} from "../telegram";

export interface IntentContext {
  chatId: number;
  userId: number;
  updateId: number;
  text: string;
  messageDateObj: Date;
  targetTransaction?: FinanceTransaction | null;
}

export interface CallbackContext {
  callbackId: string;
  callbackData: string;
  action: string;
  token?: string;
  parts: string[];
  userId: number;
  chatId: number;
  messageId: number;
  updateId: number;
  startedAt: number;
}

export type IntentHandlerFn<T = AssistantIntent> = (
  ctx: IntentContext,
  intent: T
) => Promise<{ completionStatus: string } | void>;

export type CallbackHandlerFn = (ctx: CallbackContext) => Promise<boolean>;

export class HandlerRegistry {
  private intentHandlers = new Map<string, IntentHandlerFn<AssistantIntent>>();
  private callbackHandlers = new Map<string, CallbackHandlerFn>();

  registerIntent<K extends AssistantIntent["action"]>(
    action: K,
    handler: IntentHandlerFn<Extract<AssistantIntent, { action: K }>>
  ): this {
    this.intentHandlers.set(
      action,
      handler as unknown as IntentHandlerFn<AssistantIntent>
    );
    return this;
  }

  registerCallback(prefix: string, handler: CallbackHandlerFn): this {
    this.callbackHandlers.set(prefix, handler);
    return this;
  }

  registeredActions(): string[] {
    return [...this.intentHandlers.keys()];
  }

  async dispatchIntent(
    ctx: IntentContext,
    intent: AssistantIntent
  ): Promise<{ handled: boolean; completionStatus?: string }> {
    const handler = this.intentHandlers.get(intent.action);
    if (!handler) {
      return { handled: false };
    }

    const result = await handler(ctx, intent);
    return {
      handled: true,
      completionStatus: result?.completionStatus,
    };
  }

  async dispatchCallback(ctx: CallbackContext): Promise<boolean> {
    const handler = this.callbackHandlers.get(ctx.action);
    if (handler) {
      return await handler(ctx);
    }

    for (const [prefix, h] of this.callbackHandlers.entries()) {
      if (ctx.action.startsWith(prefix) || ctx.callbackData.startsWith(prefix)) {
        return await h(ctx);
      }
    }

    return false;
  }
}

export const defaultRegistry = new HandlerRegistry();

// Initialize default domain handlers
defaultRegistry
  .registerIntent("finance_add", async (ctx, intent) => {
    await handleFinanceAddAction({
      chatId: ctx.chatId,
      userId: ctx.userId,
      intent,
      messageDateObj: ctx.messageDateObj,
    });
    return { completionStatus: "finance_add_natural_language" };
  })
  .registerIntent("finance_summary", async (ctx, intent) => {
    await handleFinanceSummaryAction({
      chatId: ctx.chatId,
      period: intent.period,
    });
    return { completionStatus: "finance_summary" };
  })
  .registerIntent("finance_query", async (ctx, intent) => {
    await handleFinanceQueryAction({
      chatId: ctx.chatId,
      intent,
    });
    return { completionStatus: "finance_query" };
  })
  .registerIntent("finance_delete_search", async (ctx, intent) => {
    const resolvedTxnId =
      intent.transactionId ||
      (ctx.text.toLowerCase().includes("this") || ctx.text.toLowerCase().includes("that")
        ? ctx.targetTransaction?.transactionId
        : undefined);

    const status = await handleFinanceDeleteSearchAction({
      chatId: ctx.chatId,
      userId: ctx.userId,
      resolvedTxnId,
      query: intent.query || ctx.text,
    });

    const completionStatus =
      status === "confirmed"
        ? "finance_delete_direct_confirmation_sent"
        : status === "empty"
        ? "finance_delete_search_empty"
        : "finance_delete_search_found";

    return { completionStatus };
  })
  .registerIntent("split_bill", async (ctx, intent) => {
    await handleSplitBillAction({
      chatId: ctx.chatId,
      intent,
    });
    return { completionStatus: "split_bill" };
  })
  .registerIntent("iou_summary", async (ctx, intent) => {
    await handleIOUSummaryAction({
      chatId: ctx.chatId,
      person: intent.person,
    });
    return { completionStatus: "iou_summary" };
  })
  .registerIntent("recurring_add", async (ctx, intent) => {
    await handleRecurringAddAction({
      chatId: ctx.chatId,
      intent: {
        type: intent.type,
        title: intent.title,
        frequency: intent.frequency,
        amount: intent.amount,
        currency: intent.currency,
        category: intent.category,
        dayOfMonth: intent.dayOfMonth,
        dayOfWeek: intent.dayOfWeek,
      },
    });
    return { completionStatus: "recurring_add" };
  })
  .registerIntent("recurring_view", async (ctx) => {
    await handleRecurringViewAction({ chatId: ctx.chatId });
    return { completionStatus: "recurring_view" };
  })
  .registerIntent("finance_modify", async (ctx, intent) => {
    const resolvedTxnId =
      intent.transactionId ||
      (ctx.text.toLowerCase().includes("this") || ctx.text.toLowerCase().includes("that")
        ? ctx.targetTransaction?.transactionId
        : undefined);

    let transaction: FinanceTransaction | null = null;
    if (resolvedTxnId) {
      transaction = await getTransactionById(resolvedTxnId);
    }
    if (!transaction && intent.query) {
      const matches = await searchActiveTransactions(intent.query);
      if (matches.length > 0) {
        transaction = matches[0];
      }
    }
    if (!transaction) {
      transaction = ctx.targetTransaction || null;
    }

    if (!transaction) {
      await sendTelegramMessage(
        ctx.chatId,
        "I couldn't find the transaction you want to modify. Please specify the description or reply to the transaction message."
      );
      return { completionStatus: "finance_modify_not_found" };
    }

    if (
      intent.updates.description &&
      transaction.description &&
      (transaction.description.includes("(DBS PayLah)") ||
        transaction.description.includes("(Apple Pay)")) &&
      !intent.updates.description.includes("(DBS PayLah)") &&
      !intent.updates.description.includes("(Apple Pay)")
    ) {
      const currentDesc = transaction.description;
      const item = intent.updates.description.trim();
      if (currentDesc.includes(" @ ")) {
        const parts = currentDesc.split(" @ ");
        intent.updates.description = `${item} @ ${parts.slice(1).join(" @ ")}`;
      } else {
        intent.updates.description = `${item} @ ${currentDesc}`;
      }
    }

    const updated = await updateTransaction(transaction.transactionId, intent.updates);
    if (!updated) {
      await sendTelegramMessage(
        ctx.chatId,
        `Failed to update transaction ${transaction.transactionId}. It may have already been deleted.`
      );
      return { completionStatus: "finance_modify_failed" };
    }

    await sendTelegramMessage(
      ctx.chatId,
      [
        "✅ Transaction updated!",
        "",
        `Type: ${updated.type}`,
        `Amount: ${Number(updated.amount).toFixed(2)} ${updated.currency}`,
        `Category: ${updated.category}`,
        `Description: ${updated.description}`,
        `Date & Time: ${updated.timestamp} (SGT)`,
      ].join("\n")
    );
    return { completionStatus: "finance_modify_success" };
  })
  .registerIntent("budget_set", async (ctx, intent) => {
    await handleBudgetSetAction({
      chatId: ctx.chatId,
      intent: { amount: intent.amount, category: intent.category },
    });
    return { completionStatus: "budget_set" };
  })
  .registerIntent("workout_start", async (ctx) => {
    await startPH3Workout({ chatId: ctx.chatId });
    return { completionStatus: "workout_start" };
  })
  .registerIntent("workout_log", async (ctx, intent) => {
    // A guided session owns plain sets; never let the legacy gym log swallow one.
    if (await handleStrictSetShortcut({ chatId: ctx.chatId, text: intent.text })) {
      return { completionStatus: "workout_set_shortcut" };
    }
    await handleWorkoutLogAction({
      chatId: ctx.chatId,
      userId: ctx.userId,
      text: intent.text,
      location: intent.location,
    });
    return { completionStatus: "workout_log" };
  })
  .registerIntent("workout_view", async (ctx) => {
    await handleWorkoutViewAction({
      chatId: ctx.chatId,
    });
    return { completionStatus: "workout_view" };
  })
  .registerIntent("undo", async (ctx) => {
    const res = await executeLatestUndo(ctx.userId);
    await sendTelegramMessage(ctx.chatId, res.message);
    return { completionStatus: "undo_conversational" };
  })
  .registerIntent("sync_transactions", async (ctx) => {
    await sendTelegramMessage(ctx.chatId, "🔄 Syncing transactions from Gmail...");
    try {
      const res = await syncPayLahTransactions();
      await sendTelegramMessage(ctx.chatId, `✅ Synced ${res.logged} new transaction(s).`);
      return { completionStatus: "sync_transactions_success" };
    } catch (error) {
      console.error("sync_transactions failed:", error);
      await sendTelegramMessage(ctx.chatId, "⚠️ Failed to sync transactions from Gmail.");
      return { completionStatus: "sync_transactions_failed" };
    }
  })
  .registerIntent("credits_view", async (ctx) => {
    const summary = await aiLedger.describe();
    await sendTelegramMessage(ctx.chatId, summary, undefined, null);
    return { completionStatus: "credits_view" };
  })
  .registerIntent("daily_briefing", async (ctx, intent) => {
    try {
      if (intent.type === "evening") {
        await sendEveningRecap(ctx.chatId);
      } else {
        await sendMorningBrief(ctx.chatId);
      }
      return { completionStatus: "daily_briefing" };
    } catch (error) {
      console.error("daily_briefing failed:", error);
      await sendTelegramMessage(ctx.chatId, "⚠️ Could not generate briefing at this time.");
      return { completionStatus: "daily_briefing_failed" };
    }
  })
  .registerCallback("gym_loc", async (ctx) => {
    const location = (ctx.parts[1] || "school") as "school" | "csc";
    await answerTelegramCallback(ctx.callbackId, `Setting up ${location} workout...`);
    await removeTelegramInlineKeyboard(ctx.chatId, ctx.messageId);
    await handleWorkoutStartAction({
      chatId: ctx.chatId,
      userId: ctx.userId,
      location,
    });
    return true;
  })
  .registerCallback("recurring_toggle", (ctx) =>
    handleRecurringToggleCallback({
      callbackId: ctx.callbackId,
      callbackData: ctx.callbackData,
      chatId: ctx.chatId,
      messageId: ctx.messageId,
    })
  )
  .registerCallback("iou_settle", async (ctx) => {
    return await handleIOUSettleCallback({
      callbackId: ctx.callbackId,
      callbackData: ctx.callbackData,
      chatId: ctx.chatId,
    });
  })
  .registerCallback("undo", async (ctx) => {
    const parts = ctx.callbackData.split(":");
    const token = parts[1];
    if (!token) {
      await answerTelegramCallback(ctx.callbackId, "Invalid undo request.");
      return true;
    }
    const result = await executeUndo(token, ctx.userId);
    await answerTelegramCallback(
      ctx.callbackId,
      result.success ? "Action undone!" : "Could not undo."
    );
    if (result.success) {
      await removeTelegramInlineKeyboard(ctx.chatId, ctx.messageId);
    }
    await sendTelegramMessage(ctx.chatId, result.message);
    return true;
  });


