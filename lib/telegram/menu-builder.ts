import type { InlineKeyboardMarkup } from "../telegram";

export const BOT_COMMANDS: Array<{ command: string; description: string }> = [
  { command: "menu", description: "Open control panel" },
  { command: "gym", description: "Start today's workout" },
  { command: "rest", description: "Workout rest timer settings" },
  { command: "finance", description: "Spending summary & quick commands" },
  { command: "budget", description: "Monthly budget & category caps" },
  { command: "finance_summary", description: "Monthly spending breakdown" },
  { command: "finance_list", description: "Recent active transactions" },
  { command: "recurring", description: "Subscriptions" },
  { command: "split", description: "Split bill (e.g. /split 80 Alex Ben)" },
  { command: "owed", description: "IOU balances" },
  { command: "sync", description: "Sync recent DBS & Grab transactions" },
  { command: "export", description: "Export monthly transactions CSV" },
  { command: "credits", description: "AI credit balances & Claude fallback" },
  { command: "help", description: "Show the EGO guide" },
];

export type SubmenuCategory = "finance" | "workout";

export function getCompactDashboardMarkup(): InlineKeyboardMarkup {
  return {
    inline_keyboard: [
      [
        { text: "💰 Money", callback_data: "menu:finance" },
        { text: "🏋️ Training", callback_data: "menu:workout" },
      ],
    ],
  };
}

export function getCompactDashboardText(): string {
  return [
    "🤖 *EGO Control Panel*",
    "_Everything Gets Optimized_",
    "",
    "Tap a hub below, type `/` for quick commands, or just talk to me:",
    "",
    "• 💰 *Money*: spending, budgets, subscriptions, bill splits & sync",
    "• 🏋️ *Training*: today's PH3 session, rest timer & strength stats",
    "• 🧠 *Credits*: /credits shows AI balances and the Claude fallback",
  ].join("\n");
}

export function getSubmenuMarkup(category: SubmenuCategory): {
  text: string;
  markup: InlineKeyboardMarkup;
} {
  switch (category) {
    case "finance":
      return {
        text: "💰 *Money Hub*\n\nCheck balances, budgets, or sync transactions:",
        markup: {
          inline_keyboard: [
            [
              { text: "Monthly Summary", callback_data: "menu:finance_summary" },
              { text: "Recent Expenses", callback_data: "menu:finance_list" },
            ],
            [
              { text: "Budget Progress", callback_data: "menu:budget" },
              { text: "Sync DBS & Grab", callback_data: "menu:sync" },
            ],
            [
              { text: "🔁 Subscriptions", callback_data: "menu:recurring" },
              { text: "🤝 IOUs", callback_data: "menu:owed" },
            ],
            [{ text: "📊 Export CSV", callback_data: "menu:export" }],
            [{ text: "« Back to Dashboard", callback_data: "menu:home" }],
          ],
        },
      };

    case "workout":
      return {
        text: "🏋️ *Training Hub*\n\nStart today's guided PH3 workout or view strength progress:",
        markup: {
          inline_keyboard: [
            [{ text: "🏋️ Start Today's Workout", callback_data: "menu:workout_start" }],
            [
              { text: "📊 Strength Stats", callback_data: "menu:workout_stats" },
              { text: "⚙️ Setup Dashboard Sheet", callback_data: "menu:workout_setup_sheet" },
            ],
            [{ text: "« Back to Dashboard", callback_data: "menu:home" }],
          ],
        },
      };
  }
}
