import type { Request, Response } from "express";
import mongoose from "mongoose";
import { Test } from "../models/Test.js";
import { TestAssignment } from "../models/TestAssignment.js";
import { TestAttempt } from "../models/TestAttempt.js";
import { TestResponse } from "../models/TestResponse.js";
import { Question } from "../models/Question.js";
import { Pod } from "../models/Pod.js";
import {
  gradeAnswer,
  sanitizeQuestionForStudent,
  seededShuffle,
} from "../services/testGrading.service.js";
import { resolveSectionPool } from "../services/poolResolver.service.js";
import { TestQuestionFlag } from "../models/TestQuestionFlag.js";
import { emitTestEvent } from "../services/testLiveStream.service.js";
import { finaliseAttempt } from "../services/autoSubmit.service.js";
import { classifyHeartbeat } from "../services/proctoringValidator.service.js";
import { activeSubscriptionForTier, highestActiveLevel } from "../services/subscriptionAccess.service.js";
import { activeLicenseFor } from "../services/testLicenseAccess.service.js";
import { TestLicense } from "../models/TestLicense.js";
import { User } from "../models/User.js";
import { isPodSuspended } from "../utils/access.js";

// Shared 403 body for a suspended pod — students keep their data but lose
// access until the pod is reactivated.
const POD_SUSPENDED_MESSAGE =
  "Access to this test is paused because your institution's pod has been suspended. Please contact your administrator.";

// All routes here are student-facing. `req.user._id` is the authenticated
// student. Admin grading lives in testController.ts.

function getUserId(req: Request): mongoose.Types.ObjectId | null {
  const u = (req as any).user || (req as any).account;
  if (!u?._id) return null;
  return new mongoose.Types.ObjectId(u._id);
}

// Per-attempt shuffle seed. Used both for question-order scrambling
// and for MATCH/ORDER item scrambling inside sanitize. Stable across
// resumes because attemptId itself is stable.
function shuffleSeedFor(attemptId: mongoose.Types.ObjectId | string): string {
  return `attempt:${String(attemptId)}`;
}

// The DB stores attempt status as lowercase enum values; Quizing's
// client types are SCREAMING_SNAKE. Translate at the response boundary
// only — keep the DB enum as-is so historical data stays valid.
const STATUS_TO_CLIENT: Record<string, string> = {
  in_progress: "IN_PROGRESS",
  submitted: "SUBMITTED",
  auto_submitted: "AUTO_SUBMITTED",
  abandoned: "EXPIRED",
};
function clientStatus(s: string | undefined): string {
  return (s && STATUS_TO_CLIENT[s]) || "IN_PROGRESS";
}

// Sections in client format. Drives both the TestInfo page and the
// AssignedTest cards on the dashboard.
function toClientSections(test: any) {
  return (test.sections || []).map((s: any, i: number) => ({
    id: String(s._id),
    title: s.title,
    order: typeof s.order === "number" ? s.order : i,
    defaultMarks: s.defaultMarks ?? 0,
    defaultNegativeMarks: s.defaultNegativeMarks ?? 0,
    durationSeconds: s.durationSeconds ?? undefined,
    questionCount: (s.questions || []).length,
  }));
}

function toClientTestInfo(test: any, assignment?: any) {
  return {
    id: String(test._id),
    title: test.title,
    description: test.description || undefined,
    durationSeconds: test.durationSeconds,
    totalMarks: test.totalMarks,
    totalQuestions: test.totalQuestions,
    sections: toClientSections(test),
    rules: test.instructions || [],
    attemptsAllowed: assignment?.maxAttemptsOverride ?? test.maxAttemptsPerStudent ?? 1,
    mode: assignment?.modeOverride || test.mode,
    proctoringConfig: test.proctoringConfig || {},
  };
}

// ==================== STUDENT — DISCOVERY ====================

// Returns every test currently assigned to this user, with their
// attempt count so the client can show "available / completed / locked".
export const listAssignedTests = async (req: Request, res: Response): Promise<void> => {
  try {
    const userId = getUserId(req);
    if (!userId) {
      res.status(401).json({ message: "Unauthorised" });
      return;
    }
    const now = new Date();
    // An assignment matches the user if either:
    //  - targetUserIds contains the user id explicitly, OR
    //  - targetUserIds is empty (whole pod) AND the user belongs to that pod.
    //
    // Pod membership lives on the Pod side via invitedUsers[].userId
    // (User model has no `pods` array), so derive it here rather than
    // trusting a non-existent field on req.user.
    // Suspended pods (isActive === false) are excluded so a non-paying /
    // departed customer's members immediately lose access to pod-assigned
    // tests. Older pods predate the field, so treat missing as active.
    const memberPods = await Pod.find({
      "invitedUsers.userId": userId,
      isDeleted: false,
      isActive: { $ne: false },
    }).select("_id").lean();
    const userPodIds = memberPods.map((p) => p._id);
    const assignments = await TestAssignment.find({
      isActive: true,
      availableUntil: { $gte: now },
      $or: [
        { targetUserIds: userId },
        ...(userPodIds.length ? [{ podId: { $in: userPodIds }, targetUserIds: { $size: 0 } }] : []),
      ],
    })
      .populate("testId", "title description durationSeconds totalQuestions totalMarks status mode proctoringConfig maxAttemptsPerStudent resultVisibility")
      .lean();

    // Annotate each with attempts taken by this user
    const testIds = assignments.map((a: any) => a.testId?._id).filter(Boolean);
    const attempts = await TestAttempt.find({
      userId,
      testId: { $in: testIds },
    }).select("testId status attemptNumber submittedAt").lean();
    const attemptMap = new Map<string, any[]>();
    attempts.forEach((a) => {
      const k = String(a.testId);
      if (!attemptMap.has(k)) attemptMap.set(k, []);
      attemptMap.get(k)!.push(a);
    });

    // Quizing's AssignedTest = TestInfo + { inviteId, availableFrom,
    // availableUntil, myAttempts: [{attemptId,status,score?}] }. We
    // flatten the test fields up to the top of each card and use the
    // assignment id as the inviteId (semantic equivalent here —
    // assignment = invitation in our model).
    const tests = assignments.map((a: any) => {
      const t = a.testId;
      if (!t) return null;
      const myAttempts = (attemptMap.get(String(t._id)) || []).map((x: any) => ({
        attemptId: String(x._id),
        status: clientStatus(x.status),
        score: x.scoreSummary?.totalAwarded,
      }));
      return {
        ...toClientTestInfo(t, a),
        inviteId: String(a._id),
        availableFrom: a.availableFrom,
        availableUntil: a.availableUntil,
        notes: a.notes,
        accessVia: "assignment",
        myAttempts,
      };
    }).filter(Boolean);

    // Append public tests covered by the user's active subscription, so a
    // subscriber sees their whole accessible library — not just assigned
    // or purchased tests. These have no window (always-on while subscribed)
    // and unlimited attempts; we give them a wide-open window so the
    // client's existing bucketing treats them as available with no change.
    const level = await highestActiveLevel(userId);
    if (level >= 1) {
      const alreadyListed = new Set(tests.map((t: any) => t.id));
      const covered = await Test.find({
        visibility: "public",
        status: "published",
        subscriptionTier: { $gte: 1, $lte: level },
      })
        .select("title description durationSeconds totalQuestions totalMarks mode proctoringConfig maxAttemptsPerStudent resultVisibility sections instructions")
        .lean();
      const newOnes = covered.filter((t: any) => !alreadyListed.has(String(t._id)));

      const subTestIds = newOnes.map((t: any) => t._id);
      const subAttempts = subTestIds.length
        ? await TestAttempt.find({ userId, testId: { $in: subTestIds } })
            .select("testId status scoreSummary").lean()
        : [];
      const subAttemptMap = new Map<string, any[]>();
      subAttempts.forEach((a) => {
        const k = String(a.testId);
        if (!subAttemptMap.has(k)) subAttemptMap.set(k, []);
        subAttemptMap.get(k)!.push(a);
      });

      const FAR_FUTURE = new Date("2999-12-31T23:59:59.000Z");
      for (const t of newOnes) {
        const myAttempts = (subAttemptMap.get(String(t._id)) || []).map((x: any) => ({
          attemptId: String(x._id),
          status: clientStatus(x.status),
          score: x.scoreSummary?.totalAwarded,
        }));
        tests.push({
          ...toClientTestInfo(t, { maxAttemptsOverride: 0 }),
          inviteId: `sub:${String(t._id)}`,
          availableFrom: new Date(0),
          availableUntil: FAR_FUTURE,
          notes: "Included in your subscription",
          accessVia: "subscription",
          myAttempts,
        } as any);
      }
    }

    // Append tests this user holds an active per-test license for (admin-issued
    // seats), so licensed tests show up in "My Tests" alongside assigned ones.
    const me = await User.findById(userId).select("email").lean();
    const myEmail = (me as any)?.email?.toLowerCase();
    const myLicenses = await TestLicense.find({
      status: "active",
      $or: [{ userId }, ...(myEmail ? [{ email: myEmail }] : [])],
      $and: [
        { $or: [{ validFrom: null }, { validFrom: { $lte: now } }] },
        { $or: [{ validUntil: null }, { validUntil: { $gte: now } }] },
      ],
    }).select("testId").lean();
    if (myLicenses.length) {
      const listed = new Set(tests.map((t: any) => t.id));
      const licTestIds = myLicenses.map((l) => l.testId);
      const licTests = await Test.find({
        _id: { $in: licTestIds },
        status: "published",
        deletedAt: null,
      })
        .select("title description durationSeconds totalQuestions totalMarks mode proctoringConfig maxAttemptsPerStudent resultVisibility sections instructions publicAttempts")
        .lean();
      const licAttempts = await TestAttempt.find({ userId, testId: { $in: licTestIds } })
        .select("testId status scoreSummary").lean();
      const licAttemptMap = new Map<string, any[]>();
      licAttempts.forEach((a) => {
        const k = String(a.testId);
        if (!licAttemptMap.has(k)) licAttemptMap.set(k, []);
        licAttemptMap.get(k)!.push(a);
      });
      const FAR = new Date("2999-12-31T23:59:59.000Z");
      for (const t of licTests) {
        if (listed.has(String(t._id))) continue;
        const myAttempts = (licAttemptMap.get(String(t._id)) || []).map((x: any) => ({
          attemptId: String(x._id),
          status: clientStatus(x.status),
          score: x.scoreSummary?.totalAwarded,
        }));
        tests.push({
          ...toClientTestInfo(t, { maxAttemptsOverride: (t as any).publicAttempts ?? 0 }),
          inviteId: `lic:${String(t._id)}`,
          availableFrom: new Date(0),
          availableUntil: FAR,
          notes: "Licensed to you",
          accessVia: "license",
          myAttempts,
        } as any);
      }
    }

    res.status(200).json({ tests });
  } catch (error: any) {
    res.status(500).json({ message: error.message || "Failed to list assigned tests" });
  }
};

// Test info page (pre-test screen). Does NOT include answers.
// Returns Quizing's TestInfo shape under a `test` envelope.
export const getTestInfoForStudent = async (req: Request, res: Response): Promise<void> => {
  try {
    const { testId } = req.params;
    const test = await Test.findById(testId).lean();
    if (!test || test.status !== "published") {
      res.status(404).json({ message: "Test not found" });
      return;
    }
    // When multiple assignments target this user we take the MOST
    // PERMISSIVE cap + the latest window, so the pre-test page mirrors
    // exactly what startAttempt will enforce. Without this, the student
    // could see "Attempt 1 of 1" and still be allowed in (or vice
    // versa) because the displayed cap came from a different assignment
    // than the one the server actually picks at start time.
    const userId = getUserId(req);
    let effectiveAssignment: any = null;
    if (userId) {
      const now = new Date();
      const activeForUser = await TestAssignment.find({
        testId,
        isActive: true,
        availableFrom: { $lte: now },
        availableUntil: { $gte: now },
        $or: [{ targetUserIds: userId }, { targetUserIds: { $size: 0 } }],
      }).lean();
      if (activeForUser.length > 0) {
        const testDefault = test.maxAttemptsPerStudent ?? 1;
        const caps = activeForUser.map((a: any) =>
          a.maxAttemptsOverride === null || a.maxAttemptsOverride === undefined
            ? testDefault
            : a.maxAttemptsOverride,
        );
        const effectiveCap = caps.some((c) => c === 0) ? 0 : Math.max(...caps);
        // Synthesize an "effective" assignment so toClientTestInfo picks
        // up the merged cap + the newest window. Keep modeOverride from
        // the assignment whose cap won, when possible.
        const winning = activeForUser.find((a: any) => {
          const c = a.maxAttemptsOverride ?? testDefault;
          return effectiveCap === 0 ? c === 0 : c === effectiveCap;
        }) || activeForUser[0];
        // Mirror startAttempt: a suspended pod means this assignment grants no
        // access, so don't surface it as available on the pre-test page.
        if (!(await isPodSuspended(winning?.podId))) {
          effectiveAssignment = { ...winning, maxAttemptsOverride: effectiveCap };
        }
      }
      // No assignment — surface the other entitlement paths so the pre-test
      // page mirrors what startAttempt will allow.
      if (!effectiveAssignment) {
        if (test.accessType === "public" || (test.visibility === "public" && test.isFree)) {
          effectiveAssignment = { maxAttemptsOverride: test.publicAttempts ?? 0 };
        } else if (await activeLicenseFor(userId, String(testId))) {
          effectiveAssignment = { maxAttemptsOverride: test.publicAttempts ?? 0 };
        } else if (
          (test.accessType === "subscription" || test.visibility === "public") &&
          (test.subscriptionTier ?? 0) >= 1 &&
          (await activeSubscriptionForTier(userId, test.subscriptionTier))
        ) {
          effectiveAssignment = { maxAttemptsOverride: 0 };
        }
      }
    }
    res.status(200).json({ test: toClientTestInfo(test, effectiveAssignment) });
  } catch (error: any) {
    res.status(500).json({ message: error.message || "Failed to fetch test info" });
  }
};

// ==================== STUDENT — ATTEMPT LIFECYCLE ====================

export const startAttempt = async (req: Request, res: Response): Promise<void> => {
  try {
    const userId = getUserId(req);
    if (!userId) {
      res.status(401).json({ message: "Unauthorised" });
      return;
    }
    const { testId } = req.params;
    // Quizing's startTest call sends no body. Accept an explicit
    // assignmentId / inviteId when present (admin/preview flows), but
    // otherwise resolve the active assignment for this user now.
    const explicitAssignmentId = req.body?.assignmentId || req.body?.inviteId;

    const test = await Test.findById(testId);
    if (!test || test.status !== "published") {
      res.status(404).json({ message: "Test not found" });
      return;
    }
    const now = new Date();
    let assignment: any = explicitAssignmentId
      ? await TestAssignment.findById(explicitAssignmentId)
      : await TestAssignment.findOne({
          testId,
          isActive: true,
          availableFrom: { $lte: now },
          availableUntil: { $gte: now },
          $or: [{ targetUserIds: userId }, { targetUserIds: { $size: 0 } }],
        }).sort({ availableFrom: -1 });

    // Access resolution — checked LIVE so a revoked seat / lapsed plan / closed
    // pod blocks the next start immediately. Four ways in:
    //  1. pod TestAssignment (institutional)
    //  2. an active per-test license (admin-issued seat)
    //  3. an active subscription covering the test's tier
    //  4. the test is public (open to all signed-in users)
    let accessVia: "assignment" | "subscription" | "license" | "public" = "assignment";
    let subscription: any = null;
    let license: any = null;

    if (assignment && assignment.isActive) {
      if (assignment.availableFrom > now || assignment.availableUntil < now) {
        res.status(403).json({ message: "Test not available right now" });
        return;
      }
      // Suspended pod → hold access (can't be bypassed by going straight to start).
      if (await isPodSuspended(assignment.podId)) {
        res.status(403).json({ message: POD_SUSPENDED_MESSAGE });
        return;
      }
    } else {
      assignment = null;
      if (test.accessType === "public" || (test.visibility === "public" && test.isFree)) {
        accessVia = "public";
      } else if ((license = await activeLicenseFor(userId, String(testId)))) {
        accessVia = "license";
      } else if (
        (test.accessType === "subscription" || test.visibility === "public") &&
        (test.subscriptionTier ?? 0) >= 1 &&
        (subscription = await activeSubscriptionForTier(userId, test.subscriptionTier))
      ) {
        accessVia = "subscription";
      } else {
        res.status(404).json({ message: "You don't have access to this test." });
        return;
      }
    }

    // Resume existing in-progress attempt if there is one.
    const inProgress = await TestAttempt.findOne({
      userId, testId, status: "in_progress",
    });
    if (inProgress) {
      res.status(200).json({ attemptId: String(inProgress._id), resumed: true });
      return;
    }

    // priorCount only counts attempts the student actually finished
    // (submitted / auto_submitted / abandoned). In-progress and orphaned
    // attempts don't burn the quota. Always needed for attemptNumber.
    const priorCount = await TestAttempt.countDocuments({
      userId, testId, status: { $in: ["submitted", "auto_submitted", "abandoned"] },
    });

    // Enforce attempt cap — ASSIGNMENT path only. Subscription access is
    // unlimited while the plan is active (a locked product decision), so
    // the cap check is skipped entirely for subscription starts.
    //
    // A single test can have multiple active assignments (admin re-runs,
    // overlapping windows). Each may carry a different maxAttemptsOverride.
    // The effective cap for this student is the MOST PERMISSIVE across
    // all currently-active assignments — so an admin who raises the
    // override on a fresh assignment grants the retake regardless of
    // which other assignments still exist. 0 means unlimited; if ANY
    // assignment is unlimited, the cap is unlimited.
    if (accessVia === "assignment") {
      const activeForUser = await TestAssignment.find({
        testId,
        isActive: true,
        availableFrom: { $lte: now },
        availableUntil: { $gte: now },
        $or: [{ targetUserIds: userId }, { targetUserIds: { $size: 0 } }],
      }).lean();
      const testDefault = test.maxAttemptsPerStudent ?? 1;
      const caps = activeForUser.map((a: any) =>
        a.maxAttemptsOverride === null || a.maxAttemptsOverride === undefined
          ? testDefault
          : a.maxAttemptsOverride,
      );
      // 0 = unlimited wins; otherwise take max.
      const cap = caps.some((c) => c === 0) ? 0 : (caps.length ? Math.max(...caps) : testDefault);
      if (cap > 0 && priorCount >= cap) {
        res.status(403).json({ message: `Max attempts reached (${priorCount}/${cap}). Ask your teacher to re-assign with a higher attempt cap.` });
        return;
      }
    } else if (accessVia === "license" || accessVia === "public") {
      // License: per-license maxAttempts override, else the test's public cap,
      // else the test default. Public: the test's publicAttempts cap. 0 = unlimited.
      const cap =
        accessVia === "license"
          ? (license?.maxAttempts ?? test.publicAttempts ?? test.maxAttemptsPerStudent ?? 1)
          : (test.publicAttempts ?? test.maxAttemptsPerStudent ?? 1);
      if (cap > 0 && priorCount >= cap) {
        res.status(403).json({ message: `Max attempts reached (${priorCount}/${cap}).` });
        return;
      }
    }
    // subscription access stays unlimited while the plan is active.

    // Build deterministic question order. Seed = `${userId}:${testId}:${attemptNumber}`.
    const attemptNumber = priorCount + 1;
    const seed = `${userId.toString()}:${testId}:${attemptNumber}`;

    // Resolve any pool-mode sections into concrete question IDs.
    // Pool sections have `pool` set + empty `questions`; manual
    // sections have `questions` populated and `pool` unset. The
    // resolver runs once per attempt and its output is what gets
    // snapshotted, so a student resuming sees exactly the same
    // questions even if the source folder gains/loses questions.
    const sectionPicks = new Map<string, Array<{
      questionId: any; marks: number | null; negativeMarks: number | null; isBonus: boolean;
    }>>();
    for (const sec of test.sections as any[]) {
      const sectionId = String(sec._id);
      if (sec.pool && (!sec.questions || sec.questions.length === 0)) {
        const sectionSeed = `${seed}:section:${sectionId}`;
        const picks = await resolveSectionPool({
          spec: sec.pool,
          podId: assignment?.podId ?? null,
          seed: sectionSeed,
        });
        // Pool picks share section-level marks defaults — we don't have
        // per-question overrides in a pool because the question identity
        // isn't known at admin time.
        sectionPicks.set(sectionId, picks.map((p) => ({
          questionId: p.questionId,
          marks: null,
          negativeMarks: null,
          isBonus: false,
        })));
      } else {
        sectionPicks.set(sectionId, sec.questions.slice().sort((a: any, b: any) => a.order - b.order));
      }
    }

    const order = test.sections.map((sec: any) => {
      const sectionId = String(sec._id);
      const picks = sectionPicks.get(sectionId) || [];
      const qIds = picks.map((q: any) => q.questionId);
      return {
        sectionId,
        questionIds: test.shuffleQuestions ? seededShuffle(qIds, seed + sectionId) : qIds,
      };
    });

    // Build the immutable test snapshot. Once this is written, all
    // grading + question rendering for this attempt reads from here —
    // never from the live Test doc. Mid-window edits to the test are
    // invisible to in-progress attempts.
    const allQids = order.flatMap((o) => o.questionIds);
    const liveQuestions = await Question.find({ _id: { $in: allQids } }).lean();
    const qById = new Map<string, any>();
    liveQuestions.forEach((q) => qById.set(String(q._id), q));

    const testSnapshot: any = {
      title: test.title,
      description: test.description,
      instructions: test.instructions || [],
      durationSeconds: test.durationSeconds,
      totalQuestions: test.totalQuestions,
      totalMarks: test.totalMarks,
      proctoringConfig: test.proctoringConfig || {},
      resultVisibility: test.resultVisibility,
      shuffleQuestions: test.shuffleQuestions,
      shuffleOptions: test.shuffleOptions,
      capturedAt: new Date(),
      sections: test.sections.map((sec: any) => {
        const sectionId = String(sec._id);
        // The questions inside the snapshot follow the *attempt's*
        // (possibly shuffled) order, not the section's static order.
        // For pool sections, look refs up from the resolved picks
        // map; for manual sections, the section already has them.
        const picksForSection = sectionPicks.get(sectionId) || [];
        const ordered = (order.find((o) => o.sectionId === sectionId)?.questionIds || []).map(
          (qid: any, idx: number) => {
            const live = qById.get(String(qid));
            const ref =
              picksForSection.find((qr: any) => String(qr.questionId) === String(qid)) ||
              sec.questions.find((qr: any) => String(qr.questionId) === String(qid));
            return {
              questionId: qid,
              marks: ref?.marks ?? null,
              negativeMarks: ref?.negativeMarks ?? null,
              isBonus: !!ref?.isBonus,
              order: idx,
              type: live?.type,
              content: live?.content,
              instructions: live?.instructions,
              payload: live?.payload, // includes correct answers — never sent to client
              difficulty: live?.difficulty,
              subject: live?.subject,
              topic: live?.topic,
              tags: live?.tags,
              defaultMark: live?.defaultMark,
            };
          }
        );
        return {
          sectionId,
          title: sec.title,
          order: sec.order,
          defaultMarks: sec.defaultMarks ?? 0,
          defaultNegativeMarks: sec.defaultNegativeMarks ?? 0,
          durationSeconds: sec.durationSeconds ?? null,
          allowPartialCredit: sec.allowPartialCredit !== false,
          questions: ordered,
        };
      }),
    };

    const mode = assignment?.modeOverride || test.mode;
    const startedAt = new Date();
    const expiresAt = new Date(startedAt.getTime() + test.durationSeconds * 1000);

    const attempt = await TestAttempt.create({
      testId,
      accessVia,
      assignmentId: assignment?._id ?? null,
      subscriptionId: subscription?._id ?? null,
      userId,
      podId: assignment?.podId ?? null,
      attemptNumber,
      mode,
      questionOrder: order,
      testSnapshot,
      startedAt,
      expiresAt,
      status: "in_progress",
    });

    // Live-monitor signal so admins see the attempt start in real time.
    const u: any = (req as any).user || (req as any).account;
    emitTestEvent(String(testId), {
      type: "attempt.start",
      attemptId: String(attempt._id),
      userId: String(userId),
      userName: u?.name,
      at: new Date().toISOString(),
    });

    res.status(201).json({ attemptId: String(attempt._id) });
  } catch (error: any) {
    res.status(500).json({ message: error.message || "Failed to start attempt" });
  }
};

// Send sanitized questions + any saved answers for resume.
export const getAttemptQuestions = async (req: Request, res: Response): Promise<void> => {
  try {
    const userId = getUserId(req);
    const { attemptId } = req.params;
    const attempt = await TestAttempt.findById(attemptId);
    if (!attempt) {
      res.status(404).json({ message: "Attempt not found" });
      return;
    }
    if (!userId || String(attempt.userId) !== String(userId)) {
      res.status(403).json({ message: "Not your attempt" });
      return;
    }
    // NOTE: no pod-suspension block here. Suspension stops NEW access
    // (listAssignedTests + startAttempt), but a student who legitimately
    // started before the pod was suspended is given grace to finish their
    // in-progress attempt rather than losing in-flight work.

    // Safety net: if the timer has expired but the attempt is still
    // in_progress (e.g. the auto-submit worker is down or behind), finalise
    // it lazily here so it can never be orphaned in_progress forever.
    if (
      attempt.status === "in_progress" &&
      new Date() > new Date(attempt.expiresAt)
    ) {
      await finaliseAttempt({ attemptId: String(attempt._id), reason: "auto" }).catch(
        (e) => console.error("[lazy-finalise] questions path:", e?.message || e)
      );
      const refreshed = await TestAttempt.findById(attemptId);
      if (refreshed) Object.assign(attempt, refreshed.toObject());
    }

    // Read from the immutable snapshot, not the live Test doc. This is
    // the resume-stability and anti-cheat guarantee: a teacher editing
    // the test mid-window can't change what an in-progress attempt is
    // looking at.
    const snapshot = attempt.testSnapshot;
    if (!snapshot) {
      res.status(500).json({ message: "Attempt has no testSnapshot — please restart" });
      return;
    }
    const shuffleSeed = shuffleSeedFor(attempt._id as any);
    const questions: any[] = [];
    for (const sec of snapshot.sections || []) {
      for (const qref of sec.questions || []) {
        // Reconstruct the IQuestion shape sanitizeQuestionForStudent
        // expects from the snapshot. Same fields that gradeAnswer reads
        // on the submit path — keeps the two sides symmetric.
        const fauxQ = {
          _id: qref.questionId,
          type: qref.type,
          content: qref.content,
          instructions: qref.instructions,
          payload: qref.payload,
          difficulty: qref.difficulty,
          subject: qref.subject,
          topic: qref.topic,
          tags: qref.tags,
          defaultMark: qref.defaultMark,
          media: [],
        };
        questions.push(
          sanitizeQuestionForStudent(fauxQ, {
            sectionId: sec.sectionId,
            marks: qref.marks ?? sec.defaultMarks,
            negativeMarks: qref.negativeMarks ?? sec.defaultNegativeMarks,
            isBonus: qref.isBonus,
            shuffleSeed,
          })
        );
      }
    }

    // Build Quizing's ResponseRecord list. `attempted` = answer body
    // is non-null; `visited` is best-effort and just mirrors attempted
    // until we get visit-tracking from the client.
    const saved = await TestResponse.find({ attemptId }).lean();
    const responses = saved.map((r) => ({
      id: String(r._id),
      questionId: String(r.questionId),
      attemptId: String(attemptId),
      answer: r.answer ?? null,
      flagged: !!r.isFlagged,
      attempted: r.answer !== null && r.answer !== undefined,
      visited: r.answer !== null && r.answer !== undefined,
      marksAwarded: r.marksAwarded ?? undefined,
      isCorrect: r.isCorrect ?? undefined,
      isPartial: r.isPartial ?? undefined,
      partialRatio: r.partialRatio ?? undefined,
    }));

    const clientAttempt = {
      id: String(attempt._id),
      testId: String(attempt.testId),
      userId: String(attempt.userId),
      attemptNumber: attempt.attemptNumber,
      status: clientStatus(attempt.status),
      startedAt: attempt.startedAt.toISOString(),
      expiresAt: attempt.expiresAt.toISOString(),
      submittedAt: attempt.submittedAt ? attempt.submittedAt.toISOString() : undefined,
      responses,
    };

    res.status(200).json({
      attempt: clientAttempt,
      questions,
      serverTime: new Date().toISOString(),
    });
  } catch (error: any) {
    res.status(500).json({ message: error.message || "Failed to fetch questions" });
  }
};

// Auto-save one answer. Idempotent — upsert on (attempt, question).
// Quizing sends `{ questionId, answer, flagged }`; we also accept
// `isFlagged` and explicit `sectionId` for forward-compatibility.
// When sectionId isn't supplied, we look it up from the attempt's
// questionOrder snapshot.
export const saveAnswer = async (req: Request, res: Response): Promise<void> => {
  try {
    const userId = getUserId(req);
    const { attemptId } = req.params;
    const { questionId, answer } = req.body;
    const flaggedField = req.body?.flagged ?? req.body?.isFlagged;

    if (!questionId) {
      res.status(400).json({ message: "questionId required" });
      return;
    }
    const attempt = await TestAttempt.findById(attemptId);
    if (!attempt) {
      res.status(404).json({ message: "Attempt not found" });
      return;
    }
    if (!userId || String(attempt.userId) !== String(userId)) {
      res.status(403).json({ message: "Not your attempt" });
      return;
    }
    // No pod-suspension block: an already-in-progress attempt gets grace to
    // finish (suspension stops new starts + the assigned list, not in-flight
    // work). See getAttemptQuestions for the rationale.
    if (attempt.status !== "in_progress") {
      res.status(409).json({ message: "Attempt already submitted" });
      return;
    }
    if (new Date() > attempt.expiresAt) {
      res.status(409).json({ message: "Attempt time expired" });
      return;
    }

    const q = await Question.findById(questionId).lean();
    if (!q) {
      res.status(404).json({ message: "Question not found" });
      return;
    }

    // Resolve sectionId. Prefer client value (cheap to trust on save);
    // fall back to the attempt's questionOrder snapshot so a missing
    // sectionId never blocks autosave.
    let sectionId: string = req.body?.sectionId || "";
    if (!sectionId) {
      for (const sec of attempt.questionOrder) {
        if (sec.questionIds.some((qid) => String(qid) === String(questionId))) {
          sectionId = sec.sectionId;
          break;
        }
      }
    }

    const update = {
      $set: {
        answer,
        isFlagged: !!flaggedField,
        savedAt: new Date(),
        testId: attempt.testId,
        userId: attempt.userId,
        sectionId,
        questionType: (q as any).type,
      },
    };
    // Two rapid first-saves of the same question can both miss the doc and
    // race to insert against the unique (attemptId, questionId) index. The
    // loser gets E11000 — retry once, which now finds the row and updates it.
    let r;
    try {
      r = await TestResponse.findOneAndUpdate({ attemptId, questionId }, update, {
        upsert: true,
        new: true,
        setDefaultsOnInsert: true,
      });
    } catch (e: any) {
      if (e?.code === 11000) {
        r = await TestResponse.findOneAndUpdate({ attemptId, questionId }, update, {
          upsert: true,
          new: true,
          setDefaultsOnInsert: true,
        });
      } else {
        throw e;
      }
    }

    // Live-monitor signal — admins watching this test see autosaves
    // in real time. Fire-and-forget; never block the save path on it.
    emitTestEvent(String(attempt.testId), {
      type: "attempt.save",
      attemptId: String(attemptId),
      questionId: String(questionId),
      flagged: !!flaggedField,
      at: new Date().toISOString(),
    });

    res.status(200).json({ message: "Saved", saved: true, response: r });
  } catch (error: any) {
    res.status(500).json({ message: error.message || "Failed to save answer" });
  }
};

// Submit the whole attempt. Delegates to `finaliseAttempt` which
// performs an atomic status transition + grading + summary write
// inside a single transaction. The handler itself just authorises
// the caller, picks the reason tag, and forwards Quizing-shape JSON.
export const submitAttempt = async (req: Request, res: Response): Promise<void> => {
  try {
    const userId = getUserId(req);
    const { attemptId } = req.params;
    const { autoSubmit, violations } = req.body || {};
    const attempt = await TestAttempt.findById(attemptId).select("userId");
    if (!attempt) {
      res.status(404).json({ message: "Attempt not found" });
      return;
    }
    if (!userId || String(attempt.userId) !== String(userId)) {
      res.status(403).json({ message: "Not your attempt" });
      return;
    }

    const outcome = await finaliseAttempt({
      attemptId: String(attemptId),
      reason: autoSubmit ? "auto" : "manual",
      violationsToAppend: Array.isArray(violations) ? violations : [],
    });

    if (!outcome) {
      res.status(404).json({ message: "Attempt not found" });
      return;
    }

    // Quizing's submitAttempt resolves to `{ score, resultsId }`. We
    // use the attemptId as resultsId (same handle for fetching).
    res.status(200).json({
      score: outcome.score,
      resultsId: outcome.attemptId,
      hasPendingGrading: outcome.hasPendingGrading,
      alreadySubmitted: outcome.alreadySubmitted,
    });
  } catch (error: any) {
    res.status(500).json({ message: error.message || "Failed to submit attempt" });
  }
};

// Student-side "this question looks broken" report. One flag per
// (attempt, question); subsequent calls update the reason.
export const flagQuestionDuringAttempt = async (
  req: Request,
  res: Response
): Promise<void> => {
  try {
    const userId = getUserId(req);
    if (!userId) {
      res.status(401).json({ message: "Unauthorised" });
      return;
    }
    const { attemptId } = req.params;
    const { questionId, reason } = req.body;
    const attempt = await TestAttempt.findById(attemptId).select("userId testId status");
    if (!attempt) {
      res.status(404).json({ message: "Attempt not found" });
      return;
    }
    if (String(attempt.userId) !== String(userId)) {
      res.status(403).json({ message: "Not your attempt" });
      return;
    }
    if (attempt.status !== "in_progress") {
      res.status(409).json({ message: "Attempt already submitted" });
      return;
    }
    const flag = await TestQuestionFlag.findOneAndUpdate(
      { attemptId, questionId },
      {
        $set: { reason, status: "open" },
        $setOnInsert: {
          testId: attempt.testId,
          userId,
        },
      },
      { upsert: true, new: true, setDefaultsOnInsert: true }
    );
    emitTestEvent(String(attempt.testId), {
      type: "attempt.flag-question",
      attemptId: String(attemptId),
      questionId,
      reason,
      at: new Date().toISOString(),
    });
    res.status(200).json({ flag });
  } catch (error: any) {
    res.status(500).json({ message: error.message || "Failed to flag question" });
  }
};

// Client heartbeat — proves the test-taking page is still alive +
// running its proctoring listeners. Atomic findOneAndUpdate so a
// concurrent submit transaction doesn't race-corrupt the heartbeat
// fields. We always record `lastHeartbeatAt`; we additionally bump
// `heartbeatGapsCount` when the gap since the last ping exceeds the
// threshold (signals a network blip OR a proctoring-disabled tab
// that came back to send a single heartbeat to look clean).
export const heartbeatAttempt = async (req: Request, res: Response): Promise<void> => {
  try {
    const userId = getUserId(req);
    if (!userId) {
      res.status(401).json({ message: "Unauthorised" });
      return;
    }
    const { attemptId } = req.params;
    const attempt = await TestAttempt.findById(attemptId).select("userId status lastHeartbeatAt heartbeatGapsCount");
    if (!attempt) {
      res.status(404).json({ message: "Attempt not found" });
      return;
    }
    if (String(attempt.userId) !== String(userId)) {
      res.status(403).json({ message: "Not your attempt" });
      return;
    }
    if (attempt.status !== "in_progress") {
      // Heartbeats only make sense while the attempt is running.
      // We answer 200 (not 409) so a client that crashed after submit
      // doesn't spam errors on the next page load.
      res.status(200).json({ ok: true, status: attempt.status });
      return;
    }
    const now = new Date();
    const { isGap } = classifyHeartbeat(attempt.lastHeartbeatAt ?? null, now);
    const update: any = { $set: { lastHeartbeatAt: now } };
    if (isGap) update.$inc = { heartbeatGapsCount: 1 };
    await TestAttempt.findByIdAndUpdate(attemptId, update);
    res.status(200).json({ ok: true });
  } catch (error: any) {
    res.status(500).json({ message: error.message || "Failed to record heartbeat" });
  }
};

// Result fetch. Respects Test.resultVisibility.
export const getAttemptResults = async (req: Request, res: Response): Promise<void> => {
  try {
    const userId = getUserId(req);
    const { attemptId } = req.params;
    const attempt = await TestAttempt.findById(attemptId);
    if (!attempt) {
      res.status(404).json({ message: "Attempt not found" });
      return;
    }
    if (!userId || String(attempt.userId) !== String(userId)) {
      res.status(403).json({ message: "Not your attempt" });
      return;
    }
    // Prefer the live test, but fall back to the attempt's immutable snapshot
    // if the test was deleted after submission — the student's results must
    // still render (the data lives in the attempt). Snapshot sections use
    // `sectionId`; remap to `_id` so the rest of this handler is unchanged.
    let test: any = await Test.findById(attempt.testId).lean();
    if (!test) {
      const snap = (attempt as any).testSnapshot;
      if (!snap) {
        res.status(404).json({ message: "Test not found" });
        return;
      }
      test = {
        title: snap.title,
        resultVisibility: snap.resultVisibility,
        sections: (snap.sections || []).map((s: any) => ({ _id: s.sectionId, title: s.title })),
      };
    }
    const visibility = test.resultVisibility || "immediate";
    const now = new Date();
    const assignment = await TestAssignment.findById(attempt.assignmentId).lean();
    const closeDate = assignment?.availableUntil;
    if (visibility === "hidden") {
      res.status(403).json({ message: "Results are hidden by the teacher" });
      return;
    }
    if (visibility === "after_close" && closeDate && now < closeDate) {
      res.status(403).json({ message: "Results visible after the test window closes" });
      return;
    }
    if (visibility === "manual") {
      // Only show if manually released — implemented by setting a flag on the attempt
      // (out of scope for v1; treat as hidden until that flag exists).
      res.status(403).json({ message: "Results pending teacher release" });
      return;
    }

    const responses = await TestResponse.find({ attemptId })
      .populate("questionId", "type content explanation defaultMark subject topic")
      .lean();

    // Build Quizing's TestResults shape. sectionBreakdown joins the
    // per-section score snapshot with the test's section titles.
    const summary = attempt.scoreSummary || ({} as any);
    const titleBySection = new Map<string, string>();
    for (const s of (test as any).sections || []) {
      titleBySection.set(String(s._id), s.title);
    }
    const sectionBreakdown = (summary.sectionScores || []).map((s: any) => ({
      sectionId: s.sectionId,
      title: titleBySection.get(s.sectionId) || "",
      score: s.marksAwarded,
      maxScore: s.maxMarks,
    }));
    const durationSeconds =
      attempt.submittedAt && attempt.startedAt
        ? Math.round((attempt.submittedAt.getTime() - attempt.startedAt.getTime()) / 1000)
        : 0;
    const clientResponses = responses.map((r: any) => ({
      id: String(r._id),
      questionId: String(r.questionId?._id || r.questionId),
      attemptId: String(attemptId),
      answer: r.answer ?? null,
      flagged: !!r.isFlagged,
      attempted: r.answer !== null && r.answer !== undefined,
      visited: r.answer !== null && r.answer !== undefined,
      marksAwarded: r.marksAwarded ?? undefined,
      isCorrect: r.isCorrect ?? undefined,
      isPartial: r.isPartial ?? undefined,
      partialRatio: r.partialRatio ?? undefined,
    }));

    res.status(200).json({
      results: {
        attemptId: String(attempt._id),
        testId: String(attempt.testId),
        testTitle: (test as any).title,
        status: clientStatus(attempt.status),
        totalScore: summary.totalAwarded ?? 0,
        maxScore: summary.maxScore ?? 0,
        percentage: summary.percentage ?? 0,
        correct: summary.correctCount ?? 0,
        partial: summary.partialCount ?? 0,
        wrong: summary.wrongCount ?? 0,
        notAttempted: summary.skippedCount ?? 0,
        durationSeconds,
        sectionBreakdown,
        responses: clientResponses,
      },
    });
  } catch (error: any) {
    res.status(500).json({ message: error.message || "Failed to fetch results" });
  }
};
