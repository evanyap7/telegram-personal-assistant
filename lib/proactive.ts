import { getMonthlyBudgetStatus, type MonthlyBudgetStatus } from "./budget";
import { summarizeEmailSync, type EmailSyncSummary } from "./email-claims";
import {
  getExternalRecords,
  getFinanceSummary,
  listTransactionsFromSheet,
  resolveMonthSheetName,
  parseSingaporeTimestamp,
  type FinanceSummary,
  type CategorySpending,
} from "./finance";
import { sendTelegramMessage } from "./telegram";
import { getDayPlan, getUserPH3Progress } from "./workout/ph3-program";

// Briefings cover money and training only. Agenda, to-dos and inbox moved to Muse.

function getSingaporeMonthContext(): { daysRemainingInMonth: number; monthName: string } {
  const now = new Date();
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone: "Asia/Singapore",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).formatToParts(now);
  const year = Number(parts.find((p) => p.type === "year")?.value);
  const month = Number(parts.find((p) => p.type === "month")?.value);
  const day = Number(parts.find((p) => p.type === "day")?.value);

  const totalDaysInMonth = new Date(year, month, 0).getDate();
  const daysRemainingInMonth = Math.max(1, totalDaysInMonth - day + 1);
  const monthName = new Intl.DateTimeFormat("en-US", {
    timeZone: "Asia/Singapore",
    month: "long",
  }).format(now);

  return { daysRemainingInMonth, monthName };
}

const NO_BUDGET = {
  hasBudget: false,
  budget: 0,
  totalExpenses: 0,
  remaining: 0,
  currency: "SGD",
  monthName: "",
  percentUsed: 0,
  isOverBudget: false,
} as MonthlyBudgetStatus;

const EMPTY_TODAY = {
  period: "today",
  totalIncome: 0,
  totalExpense: 0,
  netSavings: 0,
  currency: "SGD",
  transactionCount: 0,
  categories: [],
} as FinanceSummary;

/** Today's PH3 session as the brief shows it; null when the plan could not be read. */
export interface TrainingPreview {
  week: number;
  day: number;
  title: string;
  isRestDay: boolean;
  exercises: Array<{ name: string; sets: number }>;
}

async function loadTrainingPreview(): Promise<TrainingPreview | null> {
  try {
    const progress = await getUserPH3Progress();
    const plan = await getDayPlan(progress.currentDay);
    return {
      week: plan.week,
      day: plan.day,
      title: plan.dayTitle.replace(/^Day\s+\d+\s*/i, "").trim(),
      isRestDay: plan.isRestDay || plan.exercises.length === 0,
      exercises: plan.exercises.map((ex) => ({ name: ex.exercise, sets: ex.sets.length })),
    };
  } catch (error) {
    console.error("brief.training_preview_failed", error);
    return null;
  }
}

function budgetLines(
  status: MonthlyBudgetStatus,
  daysRemainingInMonth: number,
  monthName: string
): string[] {
  if (!status.hasBudget) return [];
  const { budget, totalExpenses, remaining, percentUsed, isOverBudget, currency } = status;
  if (isOverBudget) {
    return [
      "💰 Monthly Budget:",
      `  • 🚨 Exceeded by ${Math.abs(remaining).toFixed(2)} ${currency} (${totalExpenses.toFixed(2)} spent of ${budget.toFixed(2)})`,
    ];
  }
  const dailyAllowance = Math.max(0, remaining / daysRemainingInMonth);
  return [
    "💰 Monthly Budget:",
    `  • Spent: $${totalExpenses.toFixed(2)} of $${budget.toFixed(2)} (${percentUsed.toFixed(1)}%)`,
    `  • Remaining: $${remaining.toFixed(2)} (~$${dailyAllowance.toFixed(2)}/day for ${daysRemainingInMonth} more day${
      daysRemainingInMonth === 1 ? "" : "s"
    } in ${monthName})`,
  ];
}

export interface MorningBriefData {
  training: TrainingPreview | null;
  budgetStatus: MonthlyBudgetStatus;
  daysRemainingInMonth: number;
  monthName: string;
}

export async function aggregateMorningBrief(): Promise<MorningBriefData> {
  const { daysRemainingInMonth, monthName } = getSingaporeMonthContext();
  const [training, budgetStatus] = await Promise.all([
    loadTrainingPreview(),
    getMonthlyBudgetStatus().catch(() => NO_BUDGET),
  ]);
  return { training, budgetStatus, daysRemainingInMonth, monthName };
}

export function formatMorningBrief(data: MorningBriefData): string {
  const lines: string[] = ["🌅 Good morning! Here's your training and money for today:\n"];

  const t = data.training;
  if (!t) {
    lines.push("🏋️ Training: couldn't read today's PH3 plan. Try /gym when you're ready.");
  } else if (t.isRestDay) {
    lines.push(
      `🏋️ Training: Week ${t.week}, Day ${t.day} is a rest day${t.title ? ` (${t.title})` : ""}. Recover well.`
    );
  } else {
    lines.push(`🏋️ Training: Week ${t.week}, Day ${t.day}${t.title ? ` — ${t.title}` : ""}`);
    for (const ex of t.exercises) {
      lines.push(`  • ${ex.name} — ${ex.sets} set${ex.sets === 1 ? "" : "s"}`);
    }
    lines.push("  Say /gym when you get there.");
  }

  const budget = budgetLines(data.budgetStatus, data.daysRemainingInMonth, data.monthName);
  if (budget.length > 0) {
    lines.push("", ...budget);
  }

  return lines.join("\n").trim();
}

export async function sendMorningBrief(chatId?: number): Promise<string> {
  const targetChatId = chatId ?? Number(process.env.TELEGRAM_ALLOWED_USER_ID);
  if (!targetChatId) {
    throw new Error("No recipient chatId provided or TELEGRAM_ALLOWED_USER_ID configured.");
  }

  const data = await aggregateMorningBrief();
  const text = formatMorningBrief(data);
  await sendTelegramMessage(targetChatId, text);
  return text;
}

export interface EveningRecapData {
  financeSummary: FinanceSummary;
  budgetStatus: MonthlyBudgetStatus;
  daysRemainingInMonth: number;
  monthName: string;
}

export async function aggregateEveningRecap(): Promise<EveningRecapData> {
  const { daysRemainingInMonth, monthName } = getSingaporeMonthContext();
  const [financeSummary, budgetStatus] = await Promise.all([
    getFinanceSummary("today").catch(() => EMPTY_TODAY),
    getMonthlyBudgetStatus().catch(() => NO_BUDGET),
  ]);
  return { financeSummary, budgetStatus, daysRemainingInMonth, monthName };
}

export function formatEveningRecap(data: EveningRecapData): string {
  const lines: string[] = ["🌙 Good evening! Here's your money recap:\n"];

  const { totalExpense, transactionCount, categories, currency } = data.financeSummary;
  lines.push("💸 Today's Spending:");
  if (transactionCount === 0 || totalExpense === 0) {
    lines.push("  • No expenses logged today. Zero-spend day! 🎉");
  } else {
    lines.push(
      `  • Spent: $${totalExpense.toFixed(2)} ${currency} across ${transactionCount} transaction${
        transactionCount === 1 ? "" : "s"
      }`
    );
    if (categories.length > 0) {
      const topCats = categories
        .slice(0, 3)
        .map((c) => `${c.category}: $${c.amount.toFixed(2)}`)
        .join(", ");
      lines.push(`  • Top: ${topCats}`);
    }
  }

  const budget = budgetLines(data.budgetStatus, data.daysRemainingInMonth, data.monthName);
  if (budget.length > 0) {
    lines.push("", ...budget);
  }

  return lines.join("\n").trim();
}

export async function sendEveningRecap(chatId?: number): Promise<string> {
  const targetChatId = chatId ?? Number(process.env.TELEGRAM_ALLOWED_USER_ID);
  if (!targetChatId) {
    throw new Error("No recipient chatId provided or TELEGRAM_ALLOWED_USER_ID configured.");
  }

  const data = await aggregateEveningRecap();
  const text = formatEveningRecap(data);
  await sendTelegramMessage(targetChatId, text);
  return text;
}

export interface WeeklyReportData {
  thisWeekExpenses: number;
  lastWeekExpenses: number;
  percentChange: number;
  currency: string;
  topCategories: CategorySpending[];
  transactionCount: number;
  /** null when the email records could not be read. */
  emailSync: EmailSyncSummary | null;
}

export async function aggregateWeeklyReport(): Promise<WeeklyReportData> {
  const now = new Date();
  const emailSyncPromise = getExternalRecords()
    .then((r) => summarizeEmailSync(r.values(), Date.now()))
    .catch((error) => {
      console.error("weekly.email_sync_failed", error);
      return null;
    });
  const currentMonthSheet = await resolveMonthSheetName(now);
  let transactions = await listTransactionsFromSheet(currentMonthSheet);

  // If in first 14 days of the month, load previous month as well
  const dayOfMonth = parseInt(
    new Intl.DateTimeFormat("en-SG", {
      timeZone: "Asia/Singapore",
      day: "numeric",
    }).format(now),
    10
  );

  if (dayOfMonth <= 14) {
    const prevMonthDate = new Date(now.getTime() - 15 * 24 * 60 * 60 * 1000);
    const prevMonthSheet = await resolveMonthSheetName(prevMonthDate);
    if (prevMonthSheet !== currentMonthSheet) {
      const prevTxns = await listTransactionsFromSheet(prevMonthSheet);
      transactions = [...transactions, ...prevTxns];
    }
  }

  const sgToday = new Intl.DateTimeFormat("en-CA", {
    timeZone: "Asia/Singapore",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).format(now);

  const todayMidnight = new Date(`${sgToday}T00:00:00+08:00`);
  const sevenDaysAgo = new Date(todayMidnight.getTime() - 7 * 24 * 60 * 60 * 1000);
  const fourteenDaysAgo = new Date(todayMidnight.getTime() - 14 * 24 * 60 * 60 * 1000);

  let thisWeekExpenses = 0;
  let lastWeekExpenses = 0;
  let thisWeekCount = 0;
  let currency = "SGD";
  const categoryMap: Record<string, number> = {};

  for (const txn of transactions) {
    if (txn.status !== "active" || txn.type.toLowerCase() !== "expense") continue;

    const txnDate = parseSingaporeTimestamp(txn.timestamp);
    if (!txnDate) continue;

    const amt = parseFloat(txn.amount) || 0;
    if (txn.currency) currency = txn.currency.toUpperCase();

    if (txnDate >= sevenDaysAgo) {
      thisWeekExpenses += amt;
      thisWeekCount++;
      const cat = txn.category.trim() || "Uncategorized";
      categoryMap[cat] = (categoryMap[cat] || 0) + amt;
    } else if (txnDate >= fourteenDaysAgo && txnDate < sevenDaysAgo) {
      lastWeekExpenses += amt;
    }
  }

  const percentChange =
    lastWeekExpenses > 0
      ? ((thisWeekExpenses - lastWeekExpenses) / lastWeekExpenses) * 100
      : 0;

  const topCategories: CategorySpending[] = Object.entries(categoryMap)
    .map(([category, amount]) => ({
      category,
      amount,
      percentage: thisWeekExpenses > 0 ? (amount / thisWeekExpenses) * 100 : 0,
    }))
    .sort((a, b) => b.amount - a.amount);

  return {
    thisWeekExpenses,
    lastWeekExpenses,
    percentChange,
    currency,
    topCategories,
    transactionCount: thisWeekCount,
    emailSync: await emailSyncPromise,
  };
}

export function formatEmailSyncLines(summary: EmailSyncSummary | null): string[] {
  if (!summary) return [];
  const { seen, logged, duplicates, flagged, unresolved } = summary;

  let counts = `📬 Payment emails: ${seen} seen, ${logged} logged`;
  if (duplicates > 0) {
    counts += `, ${duplicates} duplicate${duplicates === 1 ? "" : "s"} skipped`;
  }
  if (flagged > 0) {
    counts += `, ${flagged} flagged to you`;
  }

  const lines = [counts];
  if (unresolved > 0) {
    lines.push(
      `⚠️ ${unresolved} not logged yet. I retry these each night and message you about any I can't read.`
    );
  }
  return lines;
}

export function formatWeeklyReport(data: WeeklyReportData): string {
  const lines: string[] = ["📊 Weekly Spending Report:\n"];

  const changeSign = data.percentChange >= 0 ? "+" : "";
  const changeStr =
    data.lastWeekExpenses > 0
      ? ` (${changeSign}${data.percentChange.toFixed(1)}% vs last week)`
      : "";

  lines.push(`• This week: $${data.thisWeekExpenses.toFixed(2)} ${data.currency} (${data.transactionCount} transactions)`);
  if (data.lastWeekExpenses > 0) {
    lines.push(`• Last week: $${data.lastWeekExpenses.toFixed(2)} ${data.currency}${changeStr}`);
  }
  lines.push("");

  if (data.topCategories.length > 0) {
    lines.push("🏷️ Top Spending Categories:");
    data.topCategories.slice(0, 5).forEach((cat, idx) => {
      lines.push(
        `  ${idx + 1}. ${cat.category}: $${cat.amount.toFixed(2)} (${cat.percentage.toFixed(1)}%)`
      );
    });
  } else {
    lines.push("No expense categories recorded for this week.");
  }

  const emailSync = formatEmailSyncLines(data.emailSync);
  if (emailSync.length > 0) {
    lines.push("", ...emailSync);
  }

  return lines.join("\n").trim();
}

export async function sendWeeklyReport(chatId?: number): Promise<string> {
  const targetChatId = chatId ?? Number(process.env.TELEGRAM_ALLOWED_USER_ID);
  if (!targetChatId) {
    throw new Error("No recipient chatId provided or TELEGRAM_ALLOWED_USER_ID configured.");
  }

  const data = await aggregateWeeklyReport();
  const text = formatWeeklyReport(data);
  await sendTelegramMessage(targetChatId, text);
  return text;
}
