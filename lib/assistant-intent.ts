import { z } from "zod";

export const intentSchema = z.union([
  z.object({
    action: z.literal("finance_add"),
    type: z.enum(["income", "expense"]),
    amount: z.number().positive(),
    currency: z.string().regex(/^[A-Z]{3}$/),
    category: z.string().min(1).max(50),
    description: z.string().min(1).max(200),
    explicitDate: z.string().date().optional(),
  }),
  z.object({
    action: z.literal("finance_summary"),
    period: z.enum(["today", "week", "month", "all"]).default("month"),
  }),
  z.object({
    action: z.literal("finance_query"),
    merchant: z.string().optional(),
    category: z.string().optional(),
    month: z.string().optional(),
    type: z.enum(["income", "expense"]).optional(),
  }),
  z.object({
    action: z.literal("split_bill"),
    total: z.number().positive().optional(),
    subtotal: z.number().positive().optional(),
    people: z.array(z.string()).default([]),
    tipPercent: z.number().optional(),
    taxPercent: z.number().optional(),
    description: z.string().optional(),
    payer: z.string().optional(),
  }),
  z.object({
    action: z.literal("iou_summary"),
    person: z.string().optional(),
  }),
  z.object({
    action: z.literal("recurring_add"),
    // Recurring chores and reminders live in Muse; EGO only tracks paid subscriptions.
    type: z.literal("subscription").default("subscription"),
    title: z.string().min(1).max(200),
    frequency: z.enum(["daily", "weekly", "monthly", "yearly"]),
    amount: z.number().positive().optional(),
    currency: z.string().regex(/^[A-Z]{3}$/).optional(),
    category: z.string().min(1).max(50).optional(),
    dayOfMonth: z.number().int().min(1).max(31).optional(),
    dayOfWeek: z.number().int().min(0).max(6).optional(),
  }),
  z.object({
    action: z.literal("recurring_view"),
  }),
  z.object({
    action: z.literal("budget_set"),
    amount: z.number().positive(),
    category: z.string().min(1).max(50).optional(),
  }),
  z.object({
    action: z.literal("finance_delete_search"),
    query: z.string().max(200).optional(),
    transactionId: z.string().optional(),
  }),
  z.object({
    action: z.literal("finance_modify"),
    transactionId: z.string().optional(),
    query: z.string().optional(),
    updates: z.object({
      type: z.enum(["income", "expense"]).optional(),
      amount: z.number().positive().optional(),
      currency: z.string().regex(/^[A-Z]{3}$/).optional(),
      category: z.string().min(1).max(50).optional(),
      description: z.string().min(1).max(200).optional(),
      explicitDate: z.string().date().optional(),
    }),
  }),
  z.object({
    action: z.literal("workout_start"),
    location: z.enum(["school", "csc"]).optional(),
  }),
  z.object({
    action: z.literal("workout_log"),
    text: z.string().min(1),
    location: z.enum(["school", "csc"]).optional(),
  }),
  z.object({
    action: z.literal("workout_view"),
  }),
  z.object({
    action: z.literal("undo"),
  }),
  z.object({
    action: z.literal("sync_transactions"),
  }),
  z.object({
    action: z.literal("credits_view"),
  }),
  z.object({
    action: z.literal("daily_briefing"),
    type: z.enum(["morning", "evening"]).default("morning"),
  }),
  z.object({
    action: z.literal("unknown"),
    message: z.string().min(1).max(300),
  }),
]);

export type AssistantIntent = z.infer<typeof intentSchema>;

type SchemaWithAction = { shape: { action: { value: string } } };

function actionOf(option: unknown): string {
  const o = option as Partial<SchemaWithAction> & { options?: SchemaWithAction[] };
  const object = o.shape ? (o as SchemaWithAction) : (o.options as SchemaWithAction[])[0];
  return object.shape.action.value;
}

/** Action name to its zod schema, derived from the union so it can never drift from it. */
export const intentSchemaByAction: Record<string, z.ZodType> = Object.fromEntries(
  intentSchema.options.map((option) => [actionOf(option), option as z.ZodType])
);

export type ConversationContext = {
  messageTime?: Date | string | number;
  repliedMessageText?: string;
  recentChatHistory?: Array<{
    role: "user" | "assistant";
    text: string;
  }>;
  recentTransaction?: {
    transactionId: string;
    type: string;
    amount: string;
    currency: string;
    category: string;
    description: string;
    timestamp: string;
  };
};

export function buildConversationContextBlock(context?: ConversationContext): string {
  if (!context) return "";
  const items: string[] = [];
  if (context.recentChatHistory && context.recentChatHistory.length > 0) {
    const historyLines = context.recentChatHistory
      .map((h) => `${h.role === "user" ? "User" : "Assistant"}: ${h.text}`)
      .join("\n");
    items.push(`Recent conversation turns:\n${historyLines}`);
  }
  if (context.repliedMessageText) {
    items.push(`Replied-to message:\n"""\n${context.repliedMessageText}\n"""`);
  }
  if (context.recentTransaction) {
    const t = context.recentTransaction;
    items.push(
      `Most recently created/modified finance transaction:\n- Transaction ID: ${t.transactionId}\n- Type: ${t.type}\n- Amount: ${t.amount} ${t.currency}\n- Category: ${t.category}\n- Description: "${t.description}"\n- Timestamp: ${t.timestamp}`
    );
  }
  if (items.length === 0) return "";
  return `\n\n--- Conversation Context ---\n${items.join("\n\n")}\n-----------------------------`;
}
