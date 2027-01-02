/**
 * Master test runner: every offline suite for EGO's finance and coaching features.
 * Calendar, to-dos, email, notes and web search moved to Muse and have no suites here.
 *
 * Usage:
 *   npm test
 */

import { execSync } from "child_process";

interface SuiteResult {
  name: string;
  command: string;
  passed: boolean;
  output: string;
  durationMs: number;
}

const SUITES = [
  { name: "Bill Splitting & IOU Ledger", command: "npm run test:split" },
  { name: "Portfolio Draft Approval (webhook, buttons, merge)", command: "npm run test:portfolio-draft" },
  { name: "Currency Conversion & CSV Export", command: "npm run test:currency-export" },
  { name: "Cron Endpoint Request Authorization", command: "npm run test:cron-auth" },
  { name: "Reliability (stale updates, error reports, Telegram limits)", command: "npm run test:reliability" },
  { name: "Payment Email Claims & Weekly Sync Line", command: "npm run test:email-claims" },
  { name: "Nightly Payment Email Sweep", command: "npm run test:receipt-sweep" },
  { name: "Statement Matching Engine", command: "npm run test:statement-match" },
  { name: "Statement Reconcile Flow", command: "npm run test:statement-reconcile" },
  { name: "Workout Progressive Overload Engine", command: "npm run test:workout" },
  { name: "Guided PH3 Workout Session", command: "npm run test:workout-session" },
  { name: "EGO Orchestrator (tools, replies, voice)", command: "npm run test:ego" },
  { name: "AI Router (credits, fallback, tiers)", command: "npm run test:ai-router" },
  { name: "Property-Based Tests (bill split, secrets, security, dates)", command: "npm run test:properties" },
];

function runMasterTest() {
  console.log("\n=======================================================");
  console.log("  🚀 Master Verification & E2E Test Suite Runner");
  console.log("=======================================================\n");

  const results: SuiteResult[] = [];
  let allPassed = true;

  for (const suite of SUITES) {
    process.stdout.write(`▶ Running ${suite.name}... `);
    const start = Date.now();
    try {
      const output = execSync(suite.command, { encoding: "utf8", stdio: "pipe" });
      const durationMs = Date.now() - start;
      console.log(`✅ PASSED (${durationMs}ms)`);
      results.push({
        name: suite.name,
        command: suite.command,
        passed: true,
        output,
        durationMs,
      });
    } catch (err: unknown) {
      const durationMs = Date.now() - start;
      console.log(`❌ FAILED (${durationMs}ms)`);
      allPassed = false;
      results.push({
        name: suite.name,
        command: suite.command,
        passed: false,
        output:
          (err as { stdout?: string }).stdout ||
          (err instanceof Error ? err.message : String(err)),
        durationMs,
      });
    }
  }

  console.log("\n=======================================================");
  console.log("  📊 Master Test Summary Report");
  console.log("=======================================================");

  for (const r of results) {
    const status = r.passed ? "✅ PASS" : "❌ FAIL";
    console.log(`  ${status} | ${r.name.padEnd(45)} | ${r.durationMs}ms`);
  }

  console.log("=======================================================\n");

  if (!allPassed) {
    console.error("💥 One or more test suites failed. Review logs above.\n");
    process.exit(1);
  } else {
    console.log(`🎉 All ${SUITES.length} test suites passed.\n`);
  }
}

runMasterTest();
