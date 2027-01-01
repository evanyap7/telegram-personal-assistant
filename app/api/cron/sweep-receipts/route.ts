import { NextRequest, NextResponse } from "next/server";
import { createDefaultSweepDeps, runReceiptSweep } from "@/lib/receipt-sweep";
import { reportError } from "@/lib/report-error";
import { isAuthorizedCronRequest } from "@/lib/security";

export const dynamic = "force-dynamic";
export const maxDuration = 120;

export async function GET(req: NextRequest) {
  if (!isAuthorizedCronRequest(req)) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }

  try {
    const result = await runReceiptSweep(createDefaultSweepDeps());

    if (result.unresolved > 0 || result.timedOut) {
      const suffix = result.timedOut ? " (stopped at the time limit)" : "";
      // reportError never throws, so a failed report cannot fail the sweep.
      await reportError(
        "cron.sweep_receipts",
        new Error(
          `${result.unresolved} payment email(s) were left unprocessed by tonight's sweep${suffix}`
        )
      );
    }

    return NextResponse.json({ ok: true, ...result });
  } catch (error: unknown) {
    console.error("Receipt sweep cron failed:", error);
    await reportError("cron.sweep_receipts", error);
    return NextResponse.json(
      { ok: false, error: error instanceof Error ? error.message : String(error) },
      { status: 500 }
    );
  }
}
