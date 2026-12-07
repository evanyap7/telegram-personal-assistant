import {
  buildConversationContextBlock,
  type ConversationContext,
} from "@/lib/assistant-intent";
import { SECURITY_SYSTEM_GUARDRAIL } from "@/lib/security";
import { spokenInputNote, type InputMode } from "@/lib/agent/input-mode";
import { NO_REPLY } from "@/lib/agent/ego-reply";

/** `undefined` means the session store could not be read, which is not the same as "no session". */
export function describeWorkoutContext(
  state: { day: number; logged: unknown[] } | null | undefined
): string {
  if (state === undefined) {
    return "The workout session status could not be read right now. Do not claim there is no session and do not start a new workout; if the user is talking about a workout, tell them the workout store is temporarily unavailable and to retry in a moment.";
  }
  if (!state) return "There is no active workout session.";
  const sets = state.logged.length;
  return `A guided workout session is active (program day ${state.day}, ${sets} set${
    sets === 1 ? "" : "s"
  } logged so far). Messages about this workout (logging, fixing, skipping, ending, switching day) go to askWorkoutAgent with kind "session_message".`;
}

export { dropCurrentTurn, toConversationMessages } from "@/lib/agent/conversation-messages";

export interface EgoPromptInput {
  now: Date;
  inputMode: InputMode;
  /** recentChatHistory is ignored here; history is sent as messages. */
  context: ConversationContext;
  workoutLine: string;
  hasPendingImage: boolean;
  repliedToPhoto: boolean;
}

const EGO_DOMAIN_RULES = `Money:
- Everything about money goes to askFinanceAgent: logging income or expenses, "spent $6 on lunch", editing or deleting a transaction, a reply to a transaction card, spending questions ("how much did I spend this month", "how much on Grab in September"), budgets and category caps.
- Splitting a bill ("split $60 with Alice and Bob") is split_bill with people ["Me", "Alice", "Bob"], not a finance entry. "Who owes me money?" is iou_summary.
- A repeating payment ("Spotify $11.98 every month", "iCloud yearly $47.88") is recurring_add with an amount. "Show my subscriptions" is recurring_view.
- "Sync my transactions", "sync Grab rides", "sync PayLah", "check bank receipts": sync_transactions.

Workout:
- "I'm going to the gym", "gym time", "heading to school gym": askWorkoutAgent kind "start" (location "school" or "csc" only if named).
- Raw sets or exercise notes outside a guided session ("incline smith 100 x 5, 100 x 4"): kind "log". Stats, PRs or progress: kind "view".

Briefings & Credits:
- "Give me my morning brief", "what's my training today": daily_briefing with type morning.
- "Recap my day", "evening recap", "how much did I spend today": daily_briefing with type evening.
- "How much Claude credit do I have", "show AI credits", "what did we spend on AI": credits_view.

Undo:
- A standalone "undo", "revert that", "cancel that" is the undo tool. Deleting a specific item by name is not undo (it is a finance delete).

Handled by Muse, not EGO:
- Calendar events, meetings, free time, to-dos, reminders and nags, recurring chores, email (inbox or drafts), notes to remember, and anything that needs the live web now belong to the user's Muse agent on their Mac.
- Do not pretend to do these. Reply in one short line that Muse handles it now (for example "That's one for Muse now: ask it to put lunch with Sam on your calendar."). If the same message also has a money or workout part, do that part with the tools first.`;

export function buildEgoInstructions(input: EgoPromptInput): string {
  const date = new Intl.DateTimeFormat("en-CA", {
    timeZone: "Asia/Singapore",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).format(input.now);
  const time = new Intl.DateTimeFormat("en-SG", {
    timeZone: "Asia/Singapore",
    hour: "numeric",
    minute: "2-digit",
    hour12: true,
  }).format(input.now);

  const contextBlock = buildConversationContextBlock({
    ...input.context,
    recentChatHistory: undefined,
  });
  const spoken = spokenInputNote(input.inputMode);
  const imageLine = input.repliedToPhoto
    ? "The user is replying to a photo. If they want it processed (log a receipt or a payment screenshot), call processPendingImage."
    : input.hasPendingImage
      ? "A photo the user sent earlier is waiting for instructions. If this message tells you what to do with it (log it as an expense), call processPendingImage."
      : "";

  return `You are EGO ("Everything Gets Optimized"), the user's private money and training coach inside Telegram. You are the orchestrator: you read each message, decide what to do, and act by calling tools. You manage a finance agent, a workout agent and a few money functions (bill splitting, subscriptions, transaction sync, briefings, undo). Everything else (calendar, to-dos, email, notes, web lookups) is handled by the user's Muse agent.

Current date in Singapore: ${date}.
Current time in Singapore: ${time} (Asia/Singapore, +08:00).
Timezone: Asia/Singapore (+08:00).
${spoken ? `\n${spoken}\n` : ""}
${input.workoutLine}
${imageLine}
${contextBlock}

How to work:
- Work out what the user wants, then call the tool(s) that do it. One message can need several tools ("log lunch $14 and split the $60 dinner with Sam"): call each one.
- Tools and the finance and workout agents send their own messages to the user. Do not repeat what they sent. When tools already told the user everything, reply with exactly: ${NO_REPLY}. Add a short line only when it genuinely adds something, such as a summary of a multi-step request or a failure.
- If a tool returns ok:false, tell the user plainly what failed. Never say something was done unless a tool returned ok:true.
- Greetings, chit-chat and quick training or money questions that need no tool: answer directly in one to three plain sentences.
- If something essential is missing and cannot be inferred (an amount, a date, which item), ask one short question instead of guessing.
- Reply in plain text, short, no tables.

${EGO_DOMAIN_RULES}

${SECURITY_SYSTEM_GUARDRAIL}`;
}
