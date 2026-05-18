import type { Request, Response } from "express";
import mongoose from "mongoose";
import { Test } from "../models/Test.js";
import { TestAssignment } from "../models/TestAssignment.js";
import { TestAttempt } from "../models/TestAttempt.js";
import { TestResponse } from "../models/TestResponse.js";
import { Question } from "../models/Question.js";
import {
  gradeAnswer,
  sanitizeQuestionForStudent,
  seededShuffle,
} from "../services/testGrading.service.js";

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
    //  - targetUserIds is empty (whole pod) AND the user belongs to that pod, OR
    //  - targetUserIds contains the user id explicitly.
    const userPods = ((req as any).user?.pods || []) as mongoose.Types.ObjectId[];
    const assignments = await TestAssignment.find({
      isActive: true,
      availableUntil: { $gte: now },
      $or: [
        { targetUserIds: userId },
        ...(userPods.length ? [{ podId: { $in: userPods }, targetUserIds: { $size: 0 } }] : []),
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
        myAttempts,
      };
    }).filter(Boolean);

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
    // Best-effort: surface the assignment-specific attemptsAllowed if
    // there's an active assignment for this user. Avoids the dashboard
    // showing the test default when the assignment overrode it.
    const userId = getUserId(req);
    let assignment: any = null;
    if (userId) {
      const now = new Date();
      assignment = await TestAssignment.findOne({
        testId,
        isActive: true,
        availableFrom: { $lte: now },
        availableUntil: { $gte: now },
        $or: [{ targetUserIds: userId }, { targetUserIds: { $size: 0 } }],
      }).lean();
    }
    res.status(200).json({ test: toClientTestInfo(test, assignment) });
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
    if (!assignment || !assignment.isActive) {
      res.status(404).json({ message: "No active assignment for this test" });
      return;
    }
    if (assignment.availableFrom > now || assignment.availableUntil < now) {
      res.status(403).json({ message: "Test not available right now" });
      return;
    }

    // Resume existing in-progress attempt if there is one.
    const inProgress = await TestAttempt.findOne({
      userId, testId, status: "in_progress",
    });
    if (inProgress) {
      res.status(200).json({ attemptId: String(inProgress._id), resumed: true });
      return;
    }

    // Enforce attempt cap.
    const cap = assignment.maxAttemptsOverride ?? test.maxAttemptsPerStudent ?? 1;
    const priorCount = await TestAttempt.countDocuments({
      userId, testId, status: { $ne: "in_progress" },
    });
    if (cap > 0 && priorCount >= cap) {
      res.status(403).json({ message: "Max attempts reached" });
      return;
    }

    // Build deterministic question order. Seed = `${userId}:${testId}:${attemptNumber}`.
    const attemptNumber = priorCount + 1;
    const seed = `${userId.toString()}:${testId}:${attemptNumber}`;
    const order = test.sections.map((sec: any) => {
      const qIds = sec.questions
        .slice()
        .sort((a: any, b: any) => a.order - b.order)
        .map((q: any) => q.questionId);
      return {
        sectionId: String(sec._id),
        questionIds: test.shuffleQuestions ? seededShuffle(qIds, seed + sec._id) : qIds,
      };
    });

    const mode = assignment.modeOverride || test.mode;
    const startedAt = new Date();
    const expiresAt = new Date(startedAt.getTime() + test.durationSeconds * 1000);

    const attempt = await TestAttempt.create({
      testId,
      assignmentId: assignment._id,
      userId,
      podId: assignment.podId,
      attemptNumber,
      mode,
      questionOrder: order,
      startedAt,
      expiresAt,
      status: "in_progress",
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

    // Build a flat, ordered list of sanitized questions. Quizing
    // expects { attempt, questions, serverTime } where questions is
    // the flat list in display order — `sectionId` lives inside each
    // question, not on a section wrapper. See lib/types/test.ts in
    // the Quizing repo.
    const allIds = attempt.questionOrder.flatMap((s) => s.questionIds);
    const rawQuestions = await Question.find({ _id: { $in: allIds } }).lean();
    const byId = new Map<string, any>();
    rawQuestions.forEach((q) => byId.set(String(q._id), q));

    // Look up per-section marks defaults + per-question overrides so
    // sanitize can embed the student-visible marks.
    const test = await Test.findById(attempt.testId).lean();
    const refByQid = new Map<string, { marks?: number; negativeMarks?: number; isBonus?: boolean; sectionDefaultMarks: number; sectionDefaultNeg: number }>();
    for (const sec of (test as any)?.sections || []) {
      for (const qref of sec.questions || []) {
        refByQid.set(String(qref.questionId), {
          marks: qref.marks ?? undefined,
          negativeMarks: qref.negativeMarks ?? undefined,
          isBonus: !!qref.isBonus,
          sectionDefaultMarks: sec.defaultMarks ?? 0,
          sectionDefaultNeg: sec.defaultNegativeMarks ?? 0,
        });
      }
    }

    const shuffleSeed = shuffleSeedFor(attempt._id as any);
    const questions: any[] = [];
    for (const sec of attempt.questionOrder) {
      for (const qid of sec.questionIds) {
        const q = byId.get(String(qid));
        if (!q) continue;
        const ref = refByQid.get(String(qid));
        questions.push(
          sanitizeQuestionForStudent(q, {
            sectionId: sec.sectionId,
            marks: ref?.marks ?? ref?.sectionDefaultMarks,
            negativeMarks: ref?.negativeMarks ?? ref?.sectionDefaultNeg,
            isBonus: ref?.isBonus,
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

    const r = await TestResponse.findOneAndUpdate(
      { attemptId, questionId },
      {
        $set: {
          answer,
          isFlagged: !!flaggedField,
          savedAt: new Date(),
          testId: attempt.testId,
          userId: attempt.userId,
          sectionId,
          questionType: (q as any).type,
        },
      },
      { upsert: true, new: true, setDefaultsOnInsert: true }
    );

    res.status(200).json({ message: "Saved", saved: true, response: r });
  } catch (error: any) {
    res.status(500).json({ message: error.message || "Failed to save answer" });
  }
};

// Submit the whole attempt. Grades every response, computes score
// summary, locks the attempt.
export const submitAttempt = async (req: Request, res: Response): Promise<void> => {
  try {
    const userId = getUserId(req);
    const { attemptId } = req.params;
    const { autoSubmit, violations } = req.body || {};
    const attempt = await TestAttempt.findById(attemptId);
    if (!attempt) {
      res.status(404).json({ message: "Attempt not found" });
      return;
    }
    if (!userId || String(attempt.userId) !== String(userId)) {
      res.status(403).json({ message: "Not your attempt" });
      return;
    }
    if (attempt.status !== "in_progress") {
      res.status(409).json({ message: "Attempt already submitted" });
      return;
    }

    const test = await Test.findById(attempt.testId).lean();
    if (!test) {
      res.status(404).json({ message: "Test not found" });
      return;
    }

    // Load all responses + questions
    const responses = await TestResponse.find({ attemptId });
    const responseByQ = new Map<string, any>();
    responses.forEach((r) => responseByQ.set(String(r.questionId), r));

    const questionIds = (test.sections || []).flatMap((s: any) => s.questions.map((q: any) => q.questionId));
    const questions = await Question.find({ _id: { $in: questionIds } });
    const qById = new Map<string, any>();
    questions.forEach((q) => qById.set(String(q._id), q));

    const sectionScores: any[] = [];
    let totalAwarded = 0, maxScore = 0;
    let correct = 0, partial = 0, wrong = 0, skipped = 0;
    let hasPending = false;

    for (const sec of test.sections || []) {
      let secMax = 0, secAwarded = 0;
      let sc = 0, sp = 0, sw = 0, sk = 0;
      for (const qref of sec.questions || []) {
        const q = qById.get(String(qref.questionId));
        if (!q) continue;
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
            await r.save();
          }
          continue;
        }
        const verdict = gradeAnswer(q, userAnswer, {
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
            await r.save();
          }
          // Counted as "skipped" for summary until graded; doesn't add to awarded
          continue;
        }
        if (r) {
          r.marksAwarded = verdict.marksAwarded;
          r.isCorrect = verdict.isCorrect;
          r.isPartial = verdict.isPartial;
          r.partialRatio = verdict.partialRatio;
          r.evaluatedBy = "auto";
          r.evaluatedAt = new Date();
          await r.save();
        }
        secAwarded += verdict.marksAwarded;
        if (verdict.isCorrect) { sc++; correct++; }
        else if (verdict.isPartial) { sp++; partial++; }
        else { sw++; wrong++; }
      }
      sectionScores.push({
        sectionId: String((sec as any)._id),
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

    const clamped = Math.max(0, totalAwarded);
    attempt.scoreSummary = {
      totalAwarded: clamped,
      maxScore,
      percentage: maxScore > 0 ? (clamped / maxScore) * 100 : 0,
      sectionScores,
      correctCount: correct,
      partialCount: partial,
      wrongCount: wrong,
      skippedCount: skipped,
    };
    attempt.submittedAt = new Date();
    attempt.status = autoSubmit ? "auto_submitted" : "submitted";
    if (Array.isArray(violations)) {
      attempt.violations.push(...violations);
    }
    await attempt.save();

    // Quizing's submitAttempt resolves to `{ score, resultsId }`. We
    // use the attemptId as resultsId (same handle for fetching).
    res.status(200).json({
      score: clamped,
      resultsId: String(attempt._id),
      hasPendingGrading: hasPending,
    });
  } catch (error: any) {
    res.status(500).json({ message: error.message || "Failed to submit attempt" });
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
    const test = await Test.findById(attempt.testId).lean();
    if (!test) {
      res.status(404).json({ message: "Test not found" });
      return;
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
