export interface EgoEvalCase {
  message: string;
  /** Tools that must all be called (extra tools are allowed). */
  expectTools: string[];
  /** True when the correct behavior is to answer directly without any tool. */
  expectNone?: boolean;
  inputMode?: "text" | "voice";
  workoutActive?: boolean;
  description: string;
}

export const EGO_EVAL_CASES: EgoEvalCase[] = [
  { message: "spent $6.20 for lunch", expectTools: ["askFinanceAgent"], description: "Log an expense" },
  { message: "earned $100 from freelance work", expectTools: ["askFinanceAgent"], description: "Log income" },
  { message: "how much did I spend this month?", expectTools: ["askFinanceAgent"], description: "Spending summary" },
  { message: "how much did I spend on Grab this month?", expectTools: ["askFinanceAgent"], description: "Merchant query" },
  { message: "delete my coffee expense", expectTools: ["askFinanceAgent"], description: "Delete a transaction" },
  { message: "set my monthly budget to $600", expectTools: ["askFinanceAgent"], description: "Set budget" },
  { message: "cap dining at $150 a month", expectTools: ["askFinanceAgent"], description: "Category cap" },
  { message: "actually that lunch was $8 not $6", expectTools: ["askFinanceAgent"], description: "Edit a transaction" },
  { message: "split $60 bill with Alice and Bob", expectTools: ["split_bill"], description: "Split bill" },
  { message: "split dinner $90 with Sam, 10% tip", expectTools: ["split_bill"], description: "Split with tip" },
  { message: "who owes me money?", expectTools: ["iou_summary"], description: "IOU summary" },
  { message: "does Sam still owe me?", expectTools: ["iou_summary"], description: "IOU for one person" },
  { message: "Spotify $11.98 every month", expectTools: ["recurring_add"], description: "Add subscription" },
  { message: "show my subscriptions", expectTools: ["recurring_view"], description: "View subscriptions" },
  { message: "undo", expectTools: ["undo"], description: "Undo" },
  { message: "I'm going to the gym", expectTools: ["askWorkoutAgent"], description: "Start workout" },
  { message: "show my workout stats", expectTools: ["askWorkoutAgent"], description: "Workout stats" },
  {
    message: "incline smith 100 x 5, 100 x 4",
    expectTools: ["askWorkoutAgent"],
    description: "Log sets outside a session",
  },
  {
    message: "spent $14 on lunch and split the $60 dinner with Sam",
    expectTools: ["askFinanceAgent", "split_bill"],
    description: "Multi-step: expense plus split",
  },
  { message: "hey", expectTools: [], expectNone: true, description: "Greeting needs no tool" },
  {
    message: "twelve fifty for chicken rice",
    expectTools: ["askFinanceAgent"],
    inputMode: "voice",
    description: "Voice: spoken amount",
  },
  {
    message: "one hundred times five",
    expectTools: ["askWorkoutAgent"],
    inputMode: "voice",
    workoutActive: true,
    description: "Voice: spoken set during an active workout",
  },
  {
    message: "skip the next exercise",
    expectTools: ["askWorkoutAgent"],
    workoutActive: true,
    description: "Active workout: skip",
  },
  {
    message: "sync my recent Grab transactions",
    expectTools: ["sync_transactions"],
    description: "Sync transactions",
  },
  {
    message: "how much Claude credit do I have left?",
    expectTools: ["credits_view"],
    description: "Credits view",
  },
  {
    message: "give me my morning brief",
    expectTools: ["daily_briefing"],
    description: "Morning brief on demand",
  },
  {
    message: "recap my spending today",
    expectTools: ["daily_briefing"],
    description: "Evening recap on demand",
  },
  // Handed to Muse: EGO must not call a tool, only point the user to Muse.
  { message: "Add gym tomorrow to my calendar", expectTools: [], expectNone: true, description: "Muse: calendar" },
  { message: "when am I free tomorrow?", expectTools: [], expectNone: true, description: "Muse: free time" },
  { message: "Remind me to call John today", expectTools: [], expectNone: true, description: "Muse: reminder" },
  {
    message: "Draft an email to alex@example.com about the project update",
    expectTools: [],
    expectNone: true,
    description: "Muse: email",
  },
  { message: "remember that Alice's birthday is June 15", expectTools: [], expectNone: true, description: "Muse: notes" },
  {
    message: "remind me to call mom at five pm",
    expectTools: [],
    expectNone: true,
    inputMode: "voice",
    description: "Voice: Muse reminder",
  },
];
