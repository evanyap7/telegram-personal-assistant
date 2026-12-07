import {
  BOT_COMMANDS,
  getCompactDashboardMarkup,
  getCompactDashboardText,
} from "./menu-builder";
import {
  sendTelegramChatAction,
  sendTelegramDocument,
  sendTelegramMessage,
  setTelegramBotCommands,
} from "../telegram";
import { formatBudgetSummary } from "../budget";
import { tryHandleBudgetSetCommand } from "../handlers/budget-handler";
import { getFinanceSummary, listRecentTransactions } from "../finance";
import {
  formatFinanceSummary,
  formatFinanceTransaction,
} from "../handlers/finance-handler";
import {
  handleOwedCommand,
  handleSplitCommand,
} from "../handlers/split-handler";
import {
  handleRecurringCommand,
} from "../handlers/recurring-handler";
import { generateMonthlyCsvExport } from "../export";
import { syncPayLahTransactions } from "../paylah-sync";
import { handleWorkoutViewAction } from "../workout/workout-handler";
import { startPH3Workout } from "../workout/workout-session";
import { setupWorkoutDashboardSheet } from "../workout/workout-dashboard";
import { executeLatestUndo } from "../undo";
import { handleCreditsCommand, parseCreditsCommand } from "../ai/commands";
import { handleRestCommand, parseRestCommand } from "../workout/rest-command";

export interface CommandContext {
  chatId: number;
  userId: number;
  updateId: number;
  text: string;
}

export async function dispatchCommand(
  ctx: CommandContext
): Promise<{ handled: boolean; completionStatus?: string }> {
  const { chatId, userId, text } = ctx;
  const lowerText = text.toLowerCase().trim();

  // Menu / Dashboard
  if (
    text === "/start" ||
    text === "/help" ||
    text === "/menu" ||
    lowerText === "menu" ||
    lowerText === "functions" ||
    lowerText === "dashboard" ||
    lowerText === "buttons"
  ) {
    await sendTelegramMessage(chatId, getCompactDashboardText(), getCompactDashboardMarkup());
    return { handled: true, completionStatus: "menu_dashboard" };
  }

  // AI credit balances and Claude fallback
  if (parseCreditsCommand(text)) {
    await handleCreditsCommand({ chatId, text });
    return { handled: true, completionStatus: "credits" };
  }

  // Workout rest timer settings
  if (parseRestCommand(text)) {
    await handleRestCommand({ chatId, text });
    return { handled: true, completionStatus: "rest_settings" };
  }

  // Set Commands
  if (text === "/setcommands") {
    await setTelegramBotCommands(BOT_COMMANDS);
    await sendTelegramMessage(
      chatId,
      "✅ Telegram bot command menu updated! Tap Menu or type `/` to see quick commands.",
      getCompactDashboardMarkup()
    );
    return { handled: true, completionStatus: "set_commands" };
  }

  // Gym / Workout commands
  if (
    text === "/gym" ||
    text === "/workout" ||
    lowerText === "gym" ||
    lowerText === "workout"
  ) {
    await startPH3Workout({ chatId });
    return { handled: true, completionStatus: "gym_command" };
  }

  if (text === "/gym stats" || text === "/workout stats" || text === "/workout_stats") {
    await handleWorkoutViewAction({ chatId });
    return { handled: true, completionStatus: "gym_stats_command" };
  }

  if (text === "/gym setup" || text === "/workout setup") {
    const res = await setupWorkoutDashboardSheet();
    await sendTelegramMessage(chatId, `✅ ${res.message}`);
    return { handled: true, completionStatus: "gym_setup_command" };
  }

  // Finance help & summary
  if (text === "/finance") {
    await sendTelegramMessage(
      chatId,
      [
        "💰 *Finance Assistant*",
        "",
        "Speak or text naturally:",
        "• spent $6.20 for lunch",
        "• earned $100 freelance",
        "• how much did I spend this month?",
        "",
        "Or use commands:",
        "• `/finance summary` — Monthly spending breakdown",
        "• `/budget` — Budget status and progress",
        "• `/sync` — Sync recent DBS & Grab emails",
      ].join("\n")
    );
    return { handled: true, completionStatus: "finance_help" };
  }

  if (
    text === "/finance summary" ||
    text.startsWith("/finance summary ") ||
    text === "/finance_summary" ||
    text.startsWith("/finance_summary ") ||
    text === "/financesummary"
  ) {
    const subArg = text
      .replace("/finance_summary", "")
      .replace("/financesummary", "")
      .replace("/finance summary", "")
      .trim()
      .toLowerCase();

    let period: "today" | "week" | "month" | "all" = "today";
    if (subArg === "month") period = "month";
    else if (subArg === "week") period = "week";
    else if (subArg === "all") period = "all";
    else if (subArg === "today") period = "today";

    const summary = await getFinanceSummary(period);
    await sendTelegramMessage(chatId, formatFinanceSummary(summary));
    return { handled: true, completionStatus: "finance_summary_command" };
  }

  // Finance recent transactions list
  if (
    text === "/finance_list" ||
    text === "/finance list" ||
    lowerText === "finance list" ||
    lowerText === "recent expenses"
  ) {
    const transactions = await listRecentTransactions();
    if (transactions.length === 0) {
      await sendTelegramMessage(chatId, "No active finance transactions found.");
      return { handled: true, completionStatus: "finance_list_empty" };
    }

    await sendTelegramMessage(
      chatId,
      [
        "💳 *Recent Active Transactions*:",
        "",
        ...transactions
          .slice(-10)
          .reverse()
          .map((transaction) => formatFinanceTransaction(transaction)),
      ].join("\n\n")
    );
    return { handled: true, completionStatus: "finance_list_command" };
  }

  // Budget
  if (
    text === "/budget" ||
    text.startsWith("/budget ") ||
    lowerText === "budget" ||
    lowerText === "my budget" ||
    text === "/finance budget"
  ) {
    if (await tryHandleBudgetSetCommand({ chatId, text })) {
      return { handled: true, completionStatus: "budget_set_command" };
    }
    const monthArg = text.replace("/finance budget", "").replace("/budget", "").trim();
    const summaryText = await formatBudgetSummary(monthArg);
    await sendTelegramMessage(chatId, summaryText);
    return { handled: true, completionStatus: "budget_command" };
  }

  // Split & Owed
  if (text === "/split" || text.startsWith("/split ")) {
    await handleSplitCommand({ chatId, text });
    return { handled: true, completionStatus: "split_command" };
  }

  if (text === "/owed" || text.startsWith("/owed ") || lowerText === "owed" || lowerText === "ious") {
    await handleOwedCommand({ chatId, text });
    return { handled: true, completionStatus: "owed_command" };
  }

  // Recurring
  if (text === "/recurring" || text.startsWith("/recurring ") || text === "/subscriptions") {
    await handleRecurringCommand({
      chatId,
      text: text === "/subscriptions" ? "/recurring" : text,
    });
    return { handled: true, completionStatus: "recurring_command" };
  }

  // Export monthly transactions as CSV
  if (
    text === "/export" ||
    text.startsWith("/export ") ||
    lowerText === "export" ||
    lowerText === "export csv"
  ) {
    const monthArg = text.replace("/export", "").trim() || undefined;
    await sendTelegramChatAction(chatId, "upload_document");
    try {
      const result = await generateMonthlyCsvExport(monthArg);
      if (result.rowCount === 0) {
        await sendTelegramMessage(
          chatId,
          `ℹ️ No transactions found for ${result.monthName} to export.`
        );
      } else {
        const caption = [
          `📊 *Transaction Export (${result.monthName})*`,
          `💰 Total Income: $${result.totalIncome.toFixed(2)} SGD`,
          `💸 Total Expenses: $${result.totalExpense.toFixed(2)} SGD`,
          `📈 Net Balance: ${
            result.netSavings >= 0 ? "+" : ""
          }$${result.netSavings.toFixed(2)} SGD`,
          `📝 Records: ${result.rowCount}`,
        ].join("\n");
        await sendTelegramDocument(
          chatId,
          result.csvContent,
          result.filename,
          caption
        );
      }
    } catch (err) {
      console.error("Export failed:", err);
      await sendTelegramMessage(
        chatId,
        "⚠️ Could not export transactions. Check that Google Sheets is configured."
      );
    }
    return { handled: true, completionStatus: "export_command" };
  }

  // Sync DBS & Grab
  if (text === "/sync" || lowerText === "sync transactions") {
    await sendTelegramMessage(chatId, "🔄 Syncing transactions from Gmail...");
    try {
      const res = await syncPayLahTransactions();
      await sendTelegramMessage(chatId, `✅ Synced ${res.logged} new transaction(s).`);
      return { handled: true, completionStatus: "sync_command" };
    } catch (err) {
      await sendTelegramMessage(chatId, `⚠️ Sync failed: ${err instanceof Error ? err.message : String(err)}`);
      return { handled: true, completionStatus: "sync_error" };
    }
  }

  // Undo command
  if (text === "/undo" || lowerText === "undo" || lowerText === "cancel that") {
    const res = await executeLatestUndo(userId);
    await sendTelegramMessage(chatId, res.message);
    return { handled: true, completionStatus: "undo_command" };
  }

  return { handled: false };
}
