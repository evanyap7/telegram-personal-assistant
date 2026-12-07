import { tool, type ToolSet } from "ai";
import { z } from "zod";
import { intentSchemaByAction, type AssistantIntent } from "@/lib/assistant-intent";

export type WorkoutDelegateKind = "session_message" | "start" | "log" | "view";

export interface EgoToolDeps {
  /** Runs a validated intent through the handler registry. */
  dispatchIntent(
    intent: AssistantIntent
  ): Promise<{ handled: boolean; completionStatus?: string }>;
  /** True when the finance agent handled the request and replied to the user. */
  askFinance(request: string): Promise<boolean>;
  /** True when the workout flow handled the request and replied to the user. */
  askWorkout(input: {
    kind: WorkoutDelegateKind;
    request: string;
    location?: "school" | "csc";
  }): Promise<boolean>;
  /** True when a waiting or replied-to photo was processed. */
  processPendingImage(instruction: string): Promise<boolean>;
  /** Called whenever a tool caused the user to be messaged. */
  markNotified(): void;
  /** Called with a tool's name each time it runs (completion status, routing eval). */
  onToolCall?(name: string): void;
}

/**
 * Registered intents that are deliberately NOT direct tools: money and workout
 * requests go through the delegate agents, and `unknown` is a classifier output.
 * A test fails if a registered intent is neither a tool nor listed here.
 */
export const EXCLUDED_INTENT_ACTIONS: ReadonlySet<string> = new Set([
  "finance_add",
  "finance_summary",
  "finance_query",
  "finance_delete_search",
  "finance_modify",
  "budget_set",
  "workout_start",
  "workout_log",
  "workout_view",
  "unknown",
]);

export const TOOL_DESCRIPTIONS: Record<string, string> = {
  split_bill:
    "Split a bill among people, optionally with tip and tax percentages, and record who owes whom.",
  iou_summary: "Show who owes the user money and who the user owes, optionally for one person.",
  recurring_add:
    "Create a recurring subscription (with amount) that is logged as an expense daily, weekly, monthly or yearly.",
  recurring_view: "Show the user's recurring subscriptions.",
  undo: "Undo the user's most recent undoable action (a logged expense, edit, delete and similar).",
  sync_transactions:
    "Scan Gmail for payment confirmations from DBS PayLah!, PayNow and Grab, and sync them to Google Sheets.",
  credits_view:
    "Show remaining Anthropic Claude and Perplexity balances, credit warnings, and fallback status.",
  daily_briefing:
    "Show the morning brief (today's PH3 session and budget pacing) or the evening money recap on demand.",
};

function inputSchemaFor(action: string): z.ZodType {
  const schema = intentSchemaByAction[action];
  if (!(schema instanceof z.ZodObject)) {
    throw new Error(`No tool input schema available for intent "${action}".`);
  }
  return (schema as z.ZodObject<Record<string, z.ZodType>>).omit({ action: true });
}

function describeIssues(error: z.ZodError): string {
  return error.issues
    .map((issue) => `${issue.path.join(".") || "input"}: ${issue.message}`)
    .join("; ");
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** Handler statuses that mean the user was already told it failed or found nothing. */
const FAILED_STATUS = /(_failed|_not_found|_empty)$/;

/** A delegate agent runs several steps, so a throw may come after it already changed something. */
function delegateErrorMessage(error: unknown): string {
  return `${errorMessage(error)} (the request may have partly completed; check before retrying)`;
}

export function buildEgoTools(deps: EgoToolDeps): ToolSet {
  const tools: ToolSet = {};

  for (const action of Object.keys(intentSchemaByAction)) {
    if (EXCLUDED_INTENT_ACTIONS.has(action)) continue;
    const description = TOOL_DESCRIPTIONS[action];
    if (!description) {
      throw new Error(`Intent "${action}" has no EGO tool description. Add one or exclude it.`);
    }

    tools[action] = tool({
      description,
      inputSchema: inputSchemaFor(action),
      execute: async (input) => {
        deps.onToolCall?.(action);
        const parsed = intentSchemaByAction[action].safeParse({
          action,
          ...(input as Record<string, unknown>),
        });
        if (!parsed.success) {
          return { ok: false, error: `Invalid arguments: ${describeIssues(parsed.error)}` };
        }
        try {
          const result = await deps.dispatchIntent(parsed.data as AssistantIntent);
          if (!result.handled) {
            return { ok: false, error: `No handler is registered for ${action}.` };
          }
          deps.markNotified();
          const status = result.completionStatus ?? "done";
          if (FAILED_STATUS.test(status)) {
            return {
              ok: false,
              userNotified: true,
              status,
              error:
                "The handler already told the user this did not work or found nothing. Do not claim success.",
            };
          }
          return { ok: true, userNotified: true, status };
        } catch (error) {
          return { ok: false, error: errorMessage(error) };
        }
      },
    });
  }

  tools.askFinanceAgent = tool({
    description:
      "Hand a money request to the finance agent: log income or an expense, edit or delete a transaction, spending summaries and questions ('how much on Grab'), budgets and category caps. It replies to the user itself. Also use it when the user swipe-replies to a transaction card.",
    inputSchema: z.object({
      request: z
        .string()
        .min(1)
        .describe("The user's finance request, restated so it makes sense on its own"),
    }),
    execute: async ({ request }) => {
      deps.onToolCall?.("askFinanceAgent");
      try {
        const handled = await deps.askFinance(request);
        if (!handled) {
          return { ok: false, error: "The finance agent said this is not a finance request." };
        }
        deps.markNotified();
        return { ok: true, userNotified: true };
      } catch (error) {
        return { ok: false, error: delegateErrorMessage(error) };
      }
    },
  });

  tools.askWorkoutAgent = tool({
    description:
      'Hand a workout request to the workout flow. kind "session_message": anything about the ACTIVE guided workout (log, fix, skip, reorder, end, switch day). kind "start": the user is heading to the gym / wants to start a workout. kind "log": raw sets or exercise notes outside a guided session. kind "view": workout stats and progress. It replies to the user itself.',
    inputSchema: z.object({
      kind: z.enum(["session_message", "start", "log", "view"]),
      request: z.string().min(1).describe("The user's words, restated if needed"),
      location: z.enum(["school", "csc"]).optional().describe("Gym location if the user named one"),
    }),
    execute: async ({ kind, request, location }) => {
      deps.onToolCall?.("askWorkoutAgent");
      try {
        const handled = await deps.askWorkout({ kind, request, location });
        if (!handled) {
          return { ok: false, error: "The workout flow did not handle this request." };
        }
        deps.markNotified();
        return { ok: true, userNotified: true };
      } catch (error) {
        return { ok: false, error: delegateErrorMessage(error) };
      }
    },
  });

  tools.processPendingImage = tool({
    description:
      "Process the photo(s) the user sent earlier (or is replying to) according to their instruction, e.g. log a receipt or a payment screenshot. Use only when the context says a photo is waiting or being replied to.",
    inputSchema: z.object({
      instruction: z.string().min(1).describe("What the user wants done with the image"),
    }),
    execute: async ({ instruction }) => {
      deps.onToolCall?.("processPendingImage");
      try {
        const handled = await deps.processPendingImage(instruction);
        if (!handled) return { ok: false, error: "There is no photo waiting to be processed." };
        deps.markNotified();
        return { ok: true, userNotified: true };
      } catch (error) {
        return { ok: false, error: errorMessage(error) };
      }
    },
  });

  return tools;
}
