import assert from "node:assert/strict";
import {
  describeTarget,
  findNextPending,
  getSetStatus,
  isEndWorkoutCommand,
  isSkipExerciseCommand,
  isSkipSetCommand,
  isWorkoutStartPhrase,
  parseGotoExercise,
  parseRedoCommand,
  parseSetInput,
  parseWorkoutDayCommand,
  parseWorkoutSession,
} from "../lib/workout/workout-session";
import { parseRestTimer } from "../lib/workout/rest-timer-store";
import {
  fireDueRestTimer,
  REST_TIMER_LOOKAHEAD_MS,
  REST_TIMER_RETRY_WINDOW_MS,
  type RestTimerDeps,
} from "../lib/workout/rest-timer";
import { columnToA1, formatSheetReps, getBlockInfo, programDayFromWeekDay } from "../lib/workout/ph3-program";
import { coachLine, exerciseKind, parseRepTarget } from "../lib/workout/coach";
import { applyEdits, hasSheetCells, removeSwap, upsertSwap, weekdayOf, type PlanEdit } from "../lib/workout/plan-edits";
import { formatRestDuration, parseRestCommand, parseRestDuration } from "../lib/workout/rest-command";

const plan = {
  day: 1,
  week: 1,
  blockTab: "Accumulation Block",
  dayTitle: "Day 1 Upper",
  isRestDay: false,
  exercises: [
    { exercise: "Bench", sets: [1, 2, 3].map((n) => ({ setNumber: n, weight: "", reps: "", weightCell: `A${n}`, repsCell: `B${n}` })) },
    { exercise: "Row", sets: [1, 2].map((n) => ({ setNumber: n, weight: "", reps: "", weightCell: `C${n}`, repsCell: `D${n}` })) },
  ],
};
const logged = (exercise: string, setNumber: number) => ({ exercise, setNumber, weightKg: 50, reps: 5, inSheet: true });

function run() {
  console.log("\n  🏋️ Guided PH3 Workout Session Tests\n");

  // Set parsing
  const accepted: Array<[string, number, number]> = [
    ["100 x 5", 100, 5],
    ["100x5", 100, 5],
    ["100 5", 100, 5],
    ["100kg 5", 100, 5],
    ["100 kg x 5 reps", 100, 5],
    ["102.5 for 6", 102.5, 6],
    ["45*8", 45, 8],
    ["bw x 10", 0, 10],
    ["Bodyweight 12", 0, 12],
    ["97,5 x 4", 97.5, 4],
    // Pounds are converted to kg (rounded to 0.25kg); the program and sheet are in kg.
    ["210lbs x 9", 95.25, 9],
    ["110lbs x 10", 50, 10],
    ["140 lbs x 10", 63.5, 10],
    ["225 lb 3", 102, 3],
    ["135 pounds x 5", 61.25, 5],
  ];
  for (const [input, w, r] of accepted) {
    assert.deepEqual(parseSetInput(input), { weightKg: w, reps: r }, `parse "${input}"`);
  }
  for (const input of ["", "hello", "100", "x 5", "100 x", "100 x 0", "100 x 500", "2000 x 5", "remind me at 5"]) {
    assert.equal(parseSetInput(input), null, `reject "${input}"`);
  }
  console.log("  ✅ set parsing");

  // End / start phrases
  for (const t of ["end workout", "End", "stop", "cancel workout", "/endworkout", "finish workout", "I'm done", "im done.", "quit"]) {
    assert.ok(isEndWorkoutCommand(t), `end: ${t}`);
  }
  for (const t of ["100 x 5", "stop the music", "what's my balance"]) {
    assert.ok(!isEndWorkoutCommand(t), `not end: ${t}`);
  }
  for (const t of ["workout", "/gym", "i wanna work out", "I want to workout", "let's lift", "gym time", "start my workout"]) {
    assert.ok(isWorkoutStartPhrase(t), `start: ${t}`);
  }
  // iPhone smart apostrophes, stretched words and a greeting must not defeat the shortcut.
  for (const t of ["let’s workout", "Let’s workout!", "let’s workouttttt", "workouttt", "ego lets workout", "hi ego let’s workout", "hey ego, workout", "hi ego let's workout"]) {
    assert.ok(isWorkoutStartPhrase(t), `start: ${t}`);
  }
  for (const t of ["add workout to calendar", "100 x 5", "how was my workout stats"]) {
    assert.ok(!isWorkoutStartPhrase(t), `not start: ${t}`);
  }
  assert.ok(isEndWorkoutCommand("I’m done"), "end with smart apostrophe");
  assert.deepEqual(parseWorkoutDayCommand("let’s workout week 3 day 2"), { kind: "set", day: 16, startImmediately: true });
  assert.deepEqual(parseWorkoutDayCommand("today is week 3 day 1"), { kind: "set", day: 15, startImmediately: false });
  assert.deepEqual(parseWorkoutDayCommand("no today is day 9"), { kind: "set", day: 9, startImmediately: false });
  assert.deepEqual(parseWorkoutDayCommand("hi ego today is day 19"), { kind: "set", day: 19, startImmediately: false });
  assert.equal(parseWorkoutDayCommand("today is a good day"), null, "chatter is not a day command");
  console.log("  ✅ start / end phrases");

  // Day commands & skip / switch syntax
  assert.deepEqual(parseWorkoutDayCommand("lets skip day 1 and start day 2"), {
    kind: "set",
    day: 2,
    startImmediately: true,
    fromDay: 1,
  });
  assert.deepEqual(parseWorkoutDayCommand("let's skip day 1 and start day 2"), {
    kind: "set",
    day: 2,
    startImmediately: true,
    fromDay: 1,
  });
  assert.deepEqual(parseWorkoutDayCommand("skip day 1 and start day 2"), {
    kind: "set",
    day: 2,
    startImmediately: true,
    fromDay: 1,
  });
  assert.deepEqual(parseWorkoutDayCommand("skip day 1, start day 2"), {
    kind: "set",
    day: 2,
    startImmediately: true,
    fromDay: 1,
  });
  assert.deepEqual(parseWorkoutDayCommand("skip day 1 and do day 2"), {
    kind: "set",
    day: 2,
    startImmediately: true,
    fromDay: 1,
  });
  assert.deepEqual(parseWorkoutDayCommand("skip day 1 & start day 2"), {
    kind: "set",
    day: 2,
    startImmediately: true,
    fromDay: 1,
  });
  assert.deepEqual(parseWorkoutDayCommand("skip today and start day 2"), {
    kind: "set",
    day: 2,
    startImmediately: true,
    fromDay: undefined,
  });
  assert.deepEqual(parseWorkoutDayCommand("start day 2"), {
    kind: "set",
    day: 2,
    startImmediately: true,
  });
  assert.deepEqual(parseWorkoutDayCommand("lets start day 2"), {
    kind: "set",
    day: 2,
    startImmediately: true,
  });
  assert.deepEqual(parseWorkoutDayCommand("do day 2"), {
    kind: "set",
    day: 2,
    startImmediately: true,
  });
  assert.deepEqual(parseWorkoutDayCommand("switch to day 2"), {
    kind: "set",
    day: 2,
    startImmediately: true,
  });
  assert.deepEqual(parseWorkoutDayCommand("skip to day 2"), {
    kind: "set",
    day: 2,
    startImmediately: true,
  });
  assert.deepEqual(parseWorkoutDayCommand("go to day 2"), {
    kind: "set",
    day: 2,
    startImmediately: true,
  });
  assert.deepEqual(parseWorkoutDayCommand("set workout day 12"), {
    kind: "set",
    day: 12,
    startImmediately: false,
  });
  assert.deepEqual(parseWorkoutDayCommand("/workoutday 40"), {
    kind: "set",
    day: 40,
    startImmediately: false,
  });
  for (const phrase of ["today is day 12", "it's day 12", "i'm on day 12", "we're on workout day 12"]) {
    assert.deepEqual(
      parseWorkoutDayCommand(phrase),
      { kind: "set", day: 12, startImmediately: false },
      phrase
    );
  }
  assert.deepEqual(parseWorkoutDayCommand("next workout day"), {
    kind: "next",
    startImmediately: false,
  });
  assert.deepEqual(parseWorkoutDayCommand("next day"), {
    kind: "next",
    startImmediately: false,
  });
  assert.deepEqual(parseWorkoutDayCommand("skip day 1"), {
    kind: "next",
    startImmediately: false,
    fromDay: 1,
  });
  assert.deepEqual(parseWorkoutDayCommand("skip this day"), {
    kind: "next",
    startImmediately: false,
    fromDay: undefined,
  });
  assert.deepEqual(parseWorkoutDayCommand("skip today"), {
    kind: "next",
    startImmediately: false,
    fromDay: undefined,
  });
  console.log("  ✅ day commands");

  // Skip exercise / set
  for (const t of ["skip exercise", "Skip Exercise.", "skip this exercise", "next exercise", "next exercise!"]) {
    assert.ok(isSkipExerciseCommand(t), `skip ex: ${t}`);
  }
  for (const t of ["skip set", "Skip Set", "skip this set", "next set"]) {
    assert.ok(isSkipSetCommand(t), `skip set: ${t}`);
  }
  assert.ok(!isSkipExerciseCommand("100 x 5"));
  assert.ok(!isSkipSetCommand("100 x 5"));
  for (const t of ["let’s skip this set", "hey ego skip set", "please skip", "skip", "skip it", "can we skip this set"]) {
    assert.ok(isSkipSetCommand(t), `polite skip set: ${t}`);
  }
  assert.ok(isSkipExerciseCommand("let’s skip this exercise"));
  assert.ok(!isSkipSetCommand("skip to bench press"));

  // Widened skip and next commands
  for (const t of ["next", "Next!", "next please", "next one", "on to next", "please next", "skip that"]) {
    assert.ok(isSkipSetCommand(t), `widened skip/next set: ${t}`);
  }
  assert.ok(!isSkipSetCommand("next exercise"), "next exercise is not a set skip");
  assert.ok(!isSkipSetCommand("next day"), "next day is not a set skip");
  assert.ok(!isSkipSetCommand("skip to next day"), "skip to next day is not a set skip");

  // Redo / correction commands
  assert.deepEqual(parseRedoCommand("redo that at 100"), { weightKg: 100 });
  assert.deepEqual(parseRedoCommand("redo that at 100 x 5"), { weightKg: 100, reps: 5 });
  assert.deepEqual(parseRedoCommand("redo that at 100kg x 5"), { weightKg: 100, reps: 5 });
  assert.deepEqual(parseRedoCommand("redo last set at 100"), { weightKg: 100 });
  assert.deepEqual(parseRedoCommand("redo my last set at 100"), { weightKg: 100 });
  assert.deepEqual(parseRedoCommand("redo at 100"), { weightKg: 100 });
  assert.deepEqual(parseRedoCommand("redo that with 100"), { weightKg: 100 });
  assert.deepEqual(parseRedoCommand("redo that with 100 x 5"), { weightKg: 100, reps: 5 });
  assert.deepEqual(parseRedoCommand("redo that at 210 lbs"), { weightKg: 95.25 });
  assert.deepEqual(parseRedoCommand("redo that at 210 lbs x 5"), { weightKg: 95.25, reps: 5 });
  assert.deepEqual(parseRedoCommand("redo that"), {});
  assert.deepEqual(parseRedoCommand("redo that set"), {});
  assert.deepEqual(parseRedoCommand("redo last set"), {});
  assert.deepEqual(parseRedoCommand("redo"), {});
  assert.deepEqual(parseRedoCommand("change that to 100"), { weightKg: 100 });
  assert.deepEqual(parseRedoCommand("fix last set to 100"), { weightKg: 100 });
  assert.equal(parseRedoCommand("redo that tomorrow"), null);
  assert.equal(parseRedoCommand("change to preacher curls"), null);
  assert.equal(parseRedoCommand("what is the weather"), null);
  assert.equal(parseRedoCommand("100 x 5"), null);
  console.log("  ✅ skip exercise / set commands & redo commands");

  // Jump to a named exercise (the "let’s skip to bench press first" bug)
  const day19 = [
    "Deadlift (AMRAP Final Set)",
    "Bench Press (AMRAP Final Set)",
    "Pec-Deck Fly/Cable Crossover (3RIR)",
    "Cable/Machine Lat Pull-Down (2RIR)",
    "Dumbbell/Machine Row (2RIR)",
    "Lateral Raise (2RIR)",
  ].map((exercise) => ({ exercise }));
  for (const t of [
    "let’s skip to bench press first",
    "skip to bench press",
    "go to bench",
    "do bench next",
    "Jump to the bench press!",
    "switch to deadlifts",
  ]) {
    const hit = parseGotoExercise(t, day19);
    assert.ok(hit && hit !== "ambiguous", `goto: ${t}`);
  }
  assert.deepEqual(parseGotoExercise("skip to bench press first", day19), { exIdx: 1 });
  assert.deepEqual(parseGotoExercise("go to deadlift", day19), { exIdx: 0 });
  assert.equal(
    parseGotoExercise("go to bench", [...day19, { exercise: "Incline Bench Press (2RIR)" }]),
    "ambiguous"
  );
  assert.equal(parseGotoExercise("go to squats", day19), null);
  for (const t of ["skip to day 3", "skip to next day", "next set", "135 x 4", "do 3 sets", "go to the gym"]) {
    assert.equal(parseGotoExercise(t, day19), null, `not a goto: ${t}`);
  }
  console.log("  ✅ jump to named exercise");

  // Review findings: questions aren't commands, absurd pound weights are rejected
  for (const t of ["gym?", "workout?", "start workout?", "is the gym open?"]) {
    assert.ok(!isWorkoutStartPhrase(t), `question is not a start: ${t}`);
  }
  assert.ok(!isEndWorkoutCommand("done?"));
  assert.equal(parseSetInput("2000 lb 5"), null);
  assert.deepEqual(parseSetInput("135 x 4."), { weightKg: 135, reps: 4 });
  assert.deepEqual(parseSetInput("135x4!"), { weightKg: 135, reps: 4 });
  assert.equal(parseWorkoutDayCommand("next day?")?.kind, "next");
  console.log("  ✅ question marks, pound cap, trailing punctuation");

  // Target formatting
  assert.equal(describeTarget({ setNumber: 1, weight: "  95.0 ".trim(), reps: "x9", weightCell: "C10", repsCell: "D10" }), "95kg × 9");
  assert.equal(describeTarget({ setNumber: 1, weight: "", reps: "x6-8", weightCell: "C15", repsCell: "D15" }), "6-8 reps");
  console.log("  ✅ target formatting");

  // Sheet mapping helpers
  assert.equal(columnToA1(0), "A");
  assert.equal(columnToA1(2), "C");
  assert.equal(columnToA1(15), "P");
  assert.equal(columnToA1(26), "AA");
  assert.equal(formatSheetReps(8), "x8");
  assert.equal(formatSheetReps(12), "x12");
  assert.deepEqual(getBlockInfo(8), { tab: "Accumulation Block", week: 2, colOffset: 13 });
  assert.equal(getBlockInfo(29).tab, "Intermediate Block");
  assert.equal(getBlockInfo(90).tab, "Taper (Final Week)");
  console.log("  ✅ sheet cell mapping");

  // Set status + cursor logic
  const fresh = { logged: [], skipped: undefined };
  assert.deepEqual(findNextPending(plan, fresh, 0, 0), { exIdx: 0, setIdx: 0 });
  assert.equal(getSetStatus({ logged: [logged("Bench", 1)] }, "Bench", 1), "logged");
  assert.equal(getSetStatus({ logged: [], skipped: [{ exercise: "Bench", setNumber: 2 }] }, "Bench", 2), "skipped");
  assert.equal(getSetStatus(fresh, "Bench", 3), "pending");

  // Advances past logged and skipped sets, across exercises
  assert.deepEqual(
    findNextPending(plan, { logged: [logged("Bench", 1)], skipped: [{ exercise: "Bench", setNumber: 2 }] }, 0, 0),
    { exIdx: 0, setIdx: 2 }
  );
  assert.deepEqual(
    findNextPending(
      plan,
      { logged: [logged("Bench", 1)], skipped: [{ exercise: "Bench", setNumber: 2 }, { exercise: "Bench", setNumber: 3 }] },
      0,
      1
    ),
    { exIdx: 1, setIdx: 0 }
  );
  // Wraps around to an earlier set that was left undone
  assert.deepEqual(
    findNextPending(plan, { logged: [logged("Bench", 2), logged("Bench", 3), logged("Row", 1), logged("Row", 2)] }, 1, 1),
    { exIdx: 0, setIdx: 0 }
  );
  // Nothing left
  const everything = {
    logged: [logged("Bench", 1), logged("Bench", 3), logged("Row", 1)],
    skipped: [{ exercise: "Bench", setNumber: 2 }, { exercise: "Row", setNumber: 2 }],
  };
  assert.equal(findNextPending(plan, everything, 0, 0), null);
  console.log("  ✅ per-set status and cursor");

  // Week/day and restart phrasing
  assert.equal(programDayFromWeekDay(1, 1), 1);
  assert.equal(programDayFromWeekDay(3, 2), 16);
  assert.equal(programDayFromWeekDay(13, 6), 90);
  assert.equal(programDayFromWeekDay(13, 7), null);
  assert.equal(programDayFromWeekDay(14, 1), null);
  assert.equal(programDayFromWeekDay(2, 8), null);
  // The message that wrongly started Day 3: reposition only, because it says "tomorrow".
  assert.deepEqual(parseWorkoutDayCommand("im going to work out tomorrow lets start over from week 1 day 1"), {
    kind: "set",
    day: 1,
    startImmediately: false,
  });
  assert.deepEqual(parseWorkoutDayCommand("lets start over from week 1 day 1"), { kind: "set", day: 1, startImmediately: true });
  assert.deepEqual(parseWorkoutDayCommand("restart the program"), { kind: "set", day: 1, startImmediately: true });
  assert.deepEqual(parseWorkoutDayCommand("start from the beginning tomorrow"), { kind: "set", day: 1, startImmediately: false });
  assert.deepEqual(parseWorkoutDayCommand("start week 3 day 2"), { kind: "set", day: 16, startImmediately: true });
  assert.deepEqual(parseWorkoutDayCommand("go to week 2, day 4"), { kind: "set", day: 11, startImmediately: true });
  assert.deepEqual(parseWorkoutDayCommand("week 2 day 4"), { kind: "set", day: 11, startImmediately: false });
  for (const t of ["start over", "redo that set", "reset the set", "week 14 day 1", "I did week 3 day 2 last time", "100 x 5"]) {
    assert.equal(parseWorkoutDayCommand(t), null, `not a day command: ${t}`);
  }
  console.log("  ✅ week/day and restart commands");

  // Coaching lines
  assert.deepEqual(parseRepTarget("x9"), { min: 9, max: 9, amrap: false });
  assert.deepEqual(parseRepTarget("x6-8"), { min: 6, max: 8, amrap: false });
  assert.deepEqual(parseRepTarget("AMRAP"), { min: 0, max: 0, amrap: true });
  assert.equal(parseRepTarget(""), null);
  assert.equal(parseRepTarget("Set 1"), null);
  assert.equal(exerciseKind("Squat (AMRAP Set 4)"), "main");
  assert.equal(exerciseKind("Bench Press (1s pause)"), "main");
  assert.equal(exerciseKind("Preacher Curl"), "isolation");
  assert.equal(exerciseKind("Leg Curl (3 RIR)"), "isolation");
  assert.equal(exerciseKind("Lat Pull-down"), "compound");
  const line = (exercise: string, targetReps: string, weightKg: number, reps: number, isLastSet = false) =>
    coachLine({ exercise, targetReps, weightKg, reps, isLastSet });
  assert.match(line("Squat", "x7", 107.5, 7), /^On target\. Rest 3-5 min\.$/);
  assert.match(line("Squat", "x7", 107.5, 9), /2 over target.*too light.*yellow box/);
  assert.match(line("Squat", "x7", 107.5, 8), /^On target/, "one over is still on target");
  assert.match(line("Squat", "x7", 107.5, 3), /4 short.*No grinding/);
  assert.match(line("Squat", "AMRAP", 132.5, 11), /estimated 1RM of 181\.1kg/);
  assert.match(line("Cable Curl (2RIR)", "x10-15", 20, 15), /Top of the range/);
  assert.match(line("Cable Curl (2RIR)", "x10-15", 20, 7), /3 short of the range.*drops about 5%/);
  assert.match(line("Lat Pull-down", "x8", 82, 8, false), /Rest about 2 min/);
  assert.equal(line("Lat Pull-down", "x8", 82, 8, true), "On target.", "no rest note after the last set");
  assert.equal(line("Squat", "", 100, 5, true), "", "nothing to say without a target");
  console.log("  ✅ coaching lines");

  assert.equal(parseRestDuration("4m"), 240);
  assert.equal(parseRestDuration("90s"), 90);
  assert.equal(parseRestDuration("1.5m"), 90);
  assert.equal(parseRestDuration("3"), 180, "bare small numbers are minutes");
  assert.equal(parseRestDuration("90"), 90, "bare large numbers are seconds");
  assert.equal(parseRestDuration("5s"), null, "below the minimum");
  assert.equal(parseRestDuration("20m"), null, "above the maximum");
  assert.equal(parseRestDuration("soon"), null);
  assert.equal(parseRestCommand("/workout"), null);
  assert.deepEqual(parseRestCommand("/rest"), { kind: "show" });
  assert.deepEqual(parseRestCommand("/rest OFF"), { kind: "off" });
  assert.deepEqual(parseRestCommand("/rest reset"), { kind: "reset" });
  assert.deepEqual(parseRestCommand("/rest main 4m"), { kind: "set", exercise: "main", seconds: 240 });
  assert.deepEqual(parseRestCommand("/rest accessories 60 s"), { kind: "set", exercise: "isolation", seconds: 60 });
  assert.equal(parseRestCommand("/rest main")?.kind, "usage_error");
  assert.equal(parseRestCommand("/rest biceps 2m")?.kind, "usage_error");
  assert.equal(parseRestCommand("/rest main 1s")?.kind, "usage_error");
  assert.equal(formatRestDuration(75), "75s");
  assert.equal(formatRestDuration(180), "3 min");
  assert.equal(formatRestDuration(150), "2.5 min");

  // Rest timer store parsing & lookahead window
  assert.equal(parseRestTimer(null), null);
  assert.equal(parseRestTimer("invalid json"), null);
  assert.equal(parseRestTimer(JSON.stringify({ dueAt: "not-a-number" })), null);
  const parsedTimer = parseRestTimer(
    JSON.stringify({ chatId: 12345, seconds: 90, dueAt: 1700000000000, day: 1, exIdx: 0, setIdx: 1 })
  );
  assert.ok(parsedTimer);
  assert.equal(parsedTimer.chatId, 12345);
  assert.equal(parsedTimer.seconds, 90);
  assert.equal(parsedTimer.dueAt, 1700000000000);
  assert.equal(REST_TIMER_LOOKAHEAD_MS, 5_000, "lookahead capped at 5s to avoid cron timeouts");

  // Workout session parsing
  assert.equal(parseWorkoutSession(null), null);
  assert.equal(parseWorkoutSession("bad"), null);
  assert.equal(parseWorkoutSession(JSON.stringify({ day: "none" })), null);
  const parsedSession = parseWorkoutSession(
    JSON.stringify({ day: 1, exIdx: 0, setIdx: 1, logged: [], startedAt: "2026-11-27" })
  );
  assert.ok(parsedSession);
  assert.equal(parsedSession.day, 1);
  console.log("  ✅ rest timer settings");

  // Plan edits
  const withNames = { ...plan, day: 4 };
  const swapped = applyEdits(withNames, [{ kind: "swap", from: "row", to: "Preacher Curl" }]);
  assert.deepEqual(swapped.exercises.map((e) => e.exercise), ["Bench", "Preacher Curl"], "swap renames, case-insensitive");
  assert.equal(swapped.exercises[1].sets[0].weightCell, "C1", "swap keeps the sheet cells");
  assert.deepEqual(applyEdits(swapped, [{ kind: "swap", from: "row", to: "Preacher Curl" }]).exercises.map((e) => e.exercise), ["Bench", "Preacher Curl"], "swaps are idempotent");
  assert.deepEqual(applyEdits(withNames, [{ kind: "swap", from: "Row", to: "Bench" }]).exercises.map((e) => e.exercise), ["Bench", "Row"], "swap onto an existing name is ignored");
  assert.equal(applyEdits(withNames, [{ kind: "swap", from: "Row", to: "X", weekday: 2 }]).exercises[1].exercise, "Row", "other weekday is untouched");
  assert.equal(applyEdits(withNames, [{ kind: "swap", from: "Row", to: "X", weekday: weekdayOf(4) }]).exercises[1].exercise, "X", "matching weekday applies");
  assert.deepEqual(applyEdits(withNames, [{ kind: "remove", exercise: "bench" }]).exercises.map((e) => e.exercise), ["Row"]);
  const added = applyEdits(withNames, [{ kind: "add", exercise: "Face Pull", sets: 3, reps: "12-15", position: 2 }]);
  assert.deepEqual(added.exercises.map((e) => e.exercise), ["Bench", "Face Pull", "Row"]);
  assert.equal(added.exercises[1].sets.length, 3);
  assert.ok(!hasSheetCells(added.exercises[1].sets[0]), "added sets have no sheet cells");
  assert.equal(applyEdits(added, [{ kind: "add", exercise: "face pull", sets: 3, reps: "12-15" }]).exercises.length, 3, "adds are idempotent");
  const grown = applyEdits(withNames, [{ kind: "targets", exercise: "Row", sets: 4, reps: "8-12", weight: "20" }]).exercises[1];
  assert.equal(grown.sets.length, 4);
  assert.equal(grown.sets[0].weightCell, "C1", "existing sets keep their cells");
  assert.ok(!hasSheetCells(grown.sets[3]), "extra sets have no cells");
  assert.deepEqual(grown.sets.map((x) => x.reps), ["8-12", "8-12", "8-12", "8-12"]);
  assert.equal(applyEdits(withNames, [{ kind: "targets", exercise: "Bench", sets: 1 }]).exercises[0].sets.length, 1, "fewer sets trims");
  const chained = upsertSwap(upsertSwap([], "Row", "Curl"), "Curl", "Hammer Curl");
  assert.deepEqual(chained.map((e) => e.kind === "swap" && [e.from, e.to]), [["Row", "Hammer Curl"]], "chained swaps keep the original");
  assert.deepEqual(upsertSwap(chained, "Hammer Curl", "row"), [], "swapping back drops the entry");
  assert.equal(removeSwap(chained, "hammer curl").original, "Row");
  assert.equal(removeSwap(chained, "Bench").original, null);
  const persisted: PlanEdit[] = JSON.parse(JSON.stringify(chained));
  assert.equal(applyEdits(withNames, persisted).exercises[1].exercise, "Hammer Curl", "edits survive a JSON round trip");
  console.log("  ✅ plan edits");

  console.log("\n  All workout session tests passed.\n");
}

async function runRestTimerDelivery() {
  const fake = (overdueMs: number, overrides: Partial<RestTimerDeps> = {}) => {
    const timer = { chatId: 1, seconds: 90, dueAt: Date.now() - overdueMs, day: 1, exIdx: 0, setIdx: 0 };
    const session = { day: 1, exIdx: 0, setIdx: 0, logged: [], startedAt: "2026-11-27" };
    const record = (rowNumber: number, key: string, value: unknown) => ({
      rowNumber, key, value: JSON.stringify(value), category: "preference" as const,
      memoryId: key, createdAt: "", updatedAt: "", tags: [],
    });
    const calls: string[] = [];
    const deps: RestTimerDeps = {
      listMemories: async () => [record(2, "ph3_rest_timer", timer), record(3, "ph3_workout_session", session)],
      deleteRow: async () => { calls.push("clear"); return true; },
      getPlan: async () => plan,
      send: async () => { calls.push("send"); },
      restore: async (t) => { assert.deepEqual(t, timer); calls.push("restore"); },
      ...overrides,
    };
    return { deps, calls };
  };
  const down = async () => { throw new Error("503"); };

  const ok = fake(1_000);
  assert.equal(await fireDueRestTimer(ok.deps), "sent");
  assert.deepEqual(ok.calls, ["clear", "send"]);

  const sendFails = fake(1_000, { send: down });
  await assert.rejects(fireDueRestTimer(sendFails.deps), /503/);
  assert.deepEqual(sendFails.calls, ["clear", "restore"], "a failed send puts the timer back");

  const planFails = fake(1_000, { getPlan: down });
  await assert.rejects(fireDueRestTimer(planFails.deps), /503/);
  assert.deepEqual(planFails.calls, ["clear", "restore"], "a failed plan load puts the timer back");

  const stale = fake(REST_TIMER_RETRY_WINDOW_MS + 1_000, { send: down });
  await assert.rejects(fireDueRestTimer(stale.deps), /503/);
  assert.deepEqual(stale.calls, ["clear"], "retries stop once the ping is too old");

  const notCleared = fake(1_000, { send: down, deleteRow: async () => { throw new Error("sheets"); } });
  await assert.rejects(fireDueRestTimer(notCleared.deps), /503/);
  assert.deepEqual(notCleared.calls, [], "a timer that was never cleared is not written twice");

  console.log("  ✅ rest timer delivery retries");
}

run();
await runRestTimerDelivery();
