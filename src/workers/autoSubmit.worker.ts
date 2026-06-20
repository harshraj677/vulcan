import { TestAttempt } from "../models/TestAttempt.js";
import { autoSubmitAttempt } from "../services/autoSubmit.service.js";

// Sweeps for attempts where the timer has expired but the student
// never clicked submit (closed the tab, lost network, etc). Flips them
// to `auto_submitted`, runs grading, and writes the score summary —
// otherwise an unsubmitted attempt sits in `in_progress` forever and
// the student's responses never get graded.
//
// Single-process timer keyed by setInterval. For multi-instance
// deployments, gate this behind a leader-election check or move to
// BullMQ. The sweep is idempotent because autoSubmitAttempt uses an
// atomic findOneAndUpdate transition, so concurrent runs race
// harmlessly.

const SWEEP_INTERVAL_MS = parseInt(process.env.AUTO_SUBMIT_INTERVAL_MS || "30000", 10);
// Small grace window so an attempt that hits expiresAt at exactly the
// moment a student is mid-flush doesn't race-lose its final save.
const GRACE_SECONDS = parseInt(process.env.AUTO_SUBMIT_GRACE_SECONDS || "10", 10);

let runningSweep = false;

export async function runOneSweep(): Promise<{ scanned: number; submitted: number }> {
  if (runningSweep) return { scanned: 0, submitted: 0 };
  runningSweep = true;
  try {
    const cutoff = new Date(Date.now() - GRACE_SECONDS * 1000);
    const expired = await TestAttempt.find({
      status: "in_progress",
      expiresAt: { $lte: cutoff },
      deletedAt: null, // don't resurrect attempts whose test was trashed
    })
      .select("_id testId")
      .limit(100) // cap per sweep so a backlog doesn't block the loop
      .lean();

    let submitted = 0;
    for (const a of expired) {
      try {
        const ok = await autoSubmitAttempt(String(a._id));
        if (ok) submitted++;
      } catch (err: any) {
        console.error("[autoSubmit] attempt %s failed:", a._id, err?.message || err);
      }
    }
    return { scanned: expired.length, submitted };
  } finally {
    runningSweep = false;
  }
}

export function startAutoSubmitWorker(): void {
  // Fire an immediate sweep so a server restart doesn't leave a
  // backlog hanging until the first interval fires.
  runOneSweep().catch((e) => console.error("[autoSubmit] initial sweep failed:", e?.message));
  const t = setInterval(() => {
    runOneSweep().catch((e) => console.error("[autoSubmit] sweep failed:", e?.message));
  }, SWEEP_INTERVAL_MS);
  t.unref();
  console.log(`⏰ Auto-submit worker armed (every ${SWEEP_INTERVAL_MS / 1000}s, ${GRACE_SECONDS}s grace)`);
}
