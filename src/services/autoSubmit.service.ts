// Shared submission pipeline used by both the student-initiated
// submit endpoint and the auto-submit worker. The transition itself
// happens atomically (findOneAndUpdate scoped to status:in_progress),
// so two parallel calls race harmlessly: only one wins the transition,
// the other returns the same outcome on the next read.

import mongoose from "mongoose";
import { TestAttempt } from "../models/TestAttempt.js";
import { TestAssignment } from "../models/TestAssignment.js";
import { TestResponse } from "../models/TestResponse.js";
import { gradeAnswer } from "./testGrading.service.js";
import { emitTestEvent } from "./testLiveStream.service.js";
import { auditProctoring } from "./proctoringValidator.service.js";

export interface SubmitOutcome {
  attemptId: string;
  status: string;
  score: number;
  maxScore: number;
  percentage: number;
  hasPendingGrading: boolean;
  alreadySubmitted: boolean;
}

// Atomically transitions an attempt out of `in_progress`, grades each
// response against the attempt's frozen snapshot, computes a summary,
// and persists it. Idempotent: re-running on an already-submitted
// attempt returns the existing summary unchanged.
export async function finaliseAttempt(opts: {
  attemptId: string;
  reason: "manual" | "auto" | "violation";
  violationsToAppend?: Array<{ kind: any; at?: any; detail?: string }>;
}): Promise<SubmitOutcome | null> {
  const session = await mongoose.startSession();
  // Explicit annotation so the narrowing inside the withTransaction
  // callback doesn't collapse `outcome` to `never` after assignments.
  let outcome: SubmitOutcome | null = null as SubmitOutcome | null;
  try {
    await session.withTransaction(async () => {
      const targetStatus =
        opts.reason === "manual" ? "submitted" :
        opts.reason === "violation" ? "auto_submitted" :
        "auto_submitted";

      // 1. Atomic transition. If status was already non-in_progress
      //    (somebody else won), this returns null — we return the
      //    existing summary instead.
      const claimed = await TestAttempt.findOneAndUpdate(
        { _id: opts.attemptId, status: "in_progress" },
        {
          $set: {
            submittedAt: new Date(),
            status: targetStatus,
          },
          ...(opts.violationsToAppend?.length
            ? { $push: { violations: { $each: opts.violationsToAppend } } }
            : {}),
        },
        { new: true, session }
      );

      if (!claimed) {
        // Someone else (worker or duplicate submit) already finalised it.
        // Read the current state and return that — idempotent contract.
        const existing = await TestAttempt.findById(opts.attemptId, null, { session }).lean();
        if (!existing) return;
        const s = existing.scoreSummary;
        outcome = {
          attemptId: String(existing._id),
          status: existing.status,
          score: s?.totalAwarded ?? 0,
          maxScore: s?.maxScore ?? 0,
          percentage: s?.percentage ?? 0,
          hasPendingGrading: false,
          alreadySubmitted: true,
        };
        return;
      }

      // 2. Grading pass. Always against the frozen testSnapshot — never
      //    the live Test doc — so mid-window edits don't shift scoring.
      const snapshot = claimed.testSnapshot;
      if (!snapshot) {
        // A snapshot should always exist (set at start). If it's somehow
        // missing we must NOT throw — that rolls back the status transition
        // and the worker would retry this attempt forever. Finalise it with a
        // zero score and flag it so an admin can review/regrade by hand.
        claimed.scoreSummary = {
          totalAwarded: 0,
          maxScore: 0,
          percentage: 0,
          sectionScores: [],
          correctCount: 0,
          partialCount: 0,
          wrongCount: 0,
          skippedCount: 0,
        };
        claimed.suspiciousFlags = [
          ...(claimed.suspiciousFlags || []),
          "missing_snapshot_zero_graded",
        ];
        await claimed.save({ session });
        outcome = {
          attemptId: String(claimed._id),
          status: claimed.status,
          score: 0,
          maxScore: 0,
          percentage: 0,
          hasPendingGrading: false,
          alreadySubmitted: false,
        };
        console.error(
          `[finaliseAttempt] attempt ${claimed._id} had no testSnapshot — finalised with 0 and flagged for review`
        );
        return;
      }

      const responses = await TestResponse.find({ attemptId: claimed._id }, null, { session });
      const responseByQ = new Map<string, any>();
      responses.forEach((r) => responseByQ.set(String(r.questionId), r));

      const sectionScores: any[] = [];
      let totalAwarded = 0;
      let maxScore = 0;
      let correct = 0, partial = 0, wrong = 0, skipped = 0;
      let hasPending = false;

      for (const sec of snapshot.sections || []) {
        let secMax = 0, secAwarded = 0;
        let sc = 0, sp = 0, sw = 0, sk = 0;
        for (const qref of sec.questions || []) {
          const marks = qref.marks ?? sec.defaultMarks ?? 0;
          const neg = qref.negativeMarks ?? sec.defaultNegativeMarks ?? 0;
          if (!qref.isBonus) secMax += marks;
          const r = responseByQ.get(String(qref.questionId));
          const userAnswer = r?.answer ?? null;
          if (userAnswer === null || userAnswer === undefined) {
            sk++; skipped++;
            if (r) {
              r.marksAwarded = 0;
              r.isCorrect = false;
              r.isPartial = false;
              r.evaluatedBy = "auto";
              r.evaluatedAt = new Date();
              await r.save({ session });
            }
            continue;
          }
          // Reconstruct an IQuestion-like object from the snapshot so
          // the existing grader works unchanged.
          const fauxQ = {
            _id: qref.questionId,
            type: qref.type,
            content: qref.content,
            payload: qref.payload,
          } as any;
          const verdict = gradeAnswer(fauxQ, userAnswer, {
            marks,
            negativeMarks: neg,
            allowPartialCredit: sec.allowPartialCredit !== false,
          });
          if (verdict.needsManualReview) {
            hasPending = true;
            if (r) {
              r.marksAwarded = null;
              r.isCorrect = null;
              r.isPartial = null;
              r.evaluatedBy = "pending";
              r.evaluatedAt = null;
              await r.save({ session });
            }
            continue;
          }
          if (r) {
            r.marksAwarded = verdict.marksAwarded;
            r.isCorrect = verdict.isCorrect;
            r.isPartial = verdict.isPartial;
            r.partialRatio = verdict.partialRatio;
            r.evaluatedBy = "auto";
            r.evaluatedAt = new Date();
            await r.save({ session });
          }
          secAwarded += verdict.marksAwarded;
          if (verdict.isCorrect) { sc++; correct++; }
          else if (verdict.isPartial) { sp++; partial++; }
          else { sw++; wrong++; }
        }
        sectionScores.push({
          sectionId: sec.sectionId,
          marksAwarded: secAwarded,
          maxMarks: secMax,
          correctCount: sc,
          partialCount: sp,
          wrongCount: sw,
          skippedCount: sk,
        });
        totalAwarded += secAwarded;
        maxScore += secMax;
      }

      // 3. Late-submission penalty. Looked up from the assignment so
      //    we don't punish students whose timer expired naturally
      //    inside the window (auto-submitted at expiry is still
      //    on-time as long as expiresAt < availableUntil).
      let latePenaltyPercent = 0;
      const assignment = await TestAssignment.findById(claimed.assignmentId, null, { session }).lean();
      if (assignment && claimed.submittedAt && claimed.submittedAt > assignment.availableUntil) {
        // Default 25% off if the assignment doesn't carry a custom
        // penalty field — administrators can later edit the score by
        // hand on the per-attempt screen if a different policy is
        // needed for a given test.
        latePenaltyPercent = (assignment as any).latePenaltyPercent ?? 25;
        totalAwarded = totalAwarded * (1 - latePenaltyPercent / 100);
      }

      const clamped = Math.max(0, totalAwarded);
      const percentage = maxScore > 0 ? (clamped / maxScore) * 100 : 0;

      claimed.scoreSummary = {
        totalAwarded: clamped,
        maxScore,
        percentage,
        sectionScores,
        correctCount: correct,
        partialCount: partial,
        wrongCount: wrong,
        skippedCount: skipped,
      };
      claimed.latePenaltyPercent = latePenaltyPercent;

      // 4. Server-side proctoring audit. The client's violation
      // payload is annotated against the test's proctoringConfig.
      // We don't reject the submit on suspicion — we flag it for
      // admin review on the attempt detail page. Determined cheaters
      // need browser-kiosk to truly defeat; this catches lazy
      // tamper-then-submit-clean attempts.
      const auditResult = auditProctoring({
        config: snapshot.proctoringConfig,
        violations: claimed.violations || [],
        attemptDurationSeconds: claimed.testSnapshot?.durationSeconds ?? 0,
        lastHeartbeatAt: claimed.lastHeartbeatAt ?? null,
        heartbeatGapsCount: claimed.heartbeatGapsCount ?? 0,
        submittedAt: claimed.submittedAt!,
        startedAt: claimed.startedAt,
        reason: opts.reason,
      });
      if (auditResult.flags.length) {
        claimed.suspiciousFlags = auditResult.flags;
      }

      await claimed.save({ session });

      outcome = {
        attemptId: String(claimed._id),
        status: claimed.status,
        score: clamped,
        maxScore,
        percentage,
        hasPendingGrading: hasPending,
        alreadySubmitted: false,
      };
    });
  } finally {
    await session.endSession();
  }

  // Live-stream notification (fire-and-forget; outside the txn).
  if (outcome && !outcome.alreadySubmitted) {
    const attempt = await TestAttempt.findById(opts.attemptId).select("testId").lean();
    if (attempt) {
      emitTestEvent(String(attempt.testId), {
        type: "attempt.submit",
        attemptId: outcome.attemptId,
        status: outcome.status,
        score: outcome.score,
        at: new Date().toISOString(),
      });
    }
  }

  return outcome;
}

// Worker entry point. Returns true if the attempt was successfully
// transitioned (idempotent — false on already-submitted).
export async function autoSubmitAttempt(attemptId: string): Promise<boolean> {
  const outcome = await finaliseAttempt({ attemptId, reason: "auto" });
  return !!outcome && !outcome.alreadySubmitted;
}
