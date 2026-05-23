// Test fixtures for the integration suite. Each factory returns a
// saved Mongoose doc so the test can compose them freely. The
// snapshot builder mirrors what the real `startAttempt` controller
// does — kept here (not imported) so the test doesn't accidentally
// silently pass because the controller and grader share a bug.

import mongoose, { Types } from "mongoose";
import { Test } from "../models/Test.js";
import { TestFolder } from "../models/TestFolder.js";
import { TestAssignment } from "../models/TestAssignment.js";
import { TestAttempt } from "../models/TestAttempt.js";
import { TestResponse } from "../models/TestResponse.js";
import { Question } from "../models/Question.js";
import { User } from "../models/User.js";
import { Pod } from "../models/Pod.js";

let counter = 0;
function uniq(): string {
  counter += 1;
  return `${Date.now()}-${counter}`;
}

export async function makeAdmin(): Promise<Types.ObjectId> {
  // We don't actually need an Admin doc for the submit pipeline —
  // every model that references one accepts a bare ObjectId. Just
  // mint one to use as createdBy.
  return new mongoose.Types.ObjectId();
}

export async function makeUser(opts: { email?: string; name?: string } = {}) {
  const u = new User({
    name: opts.name || `Tester ${uniq()}`,
    email: opts.email || `tester-${uniq()}@example.com`,
    password: "Password123!",
    verified: true,
    onboardingCompleted: true,
  });
  await u.save();
  return u;
}

export async function makePod(opts: { createdBy: Types.ObjectId; userIds?: Types.ObjectId[] } = { createdBy: new mongoose.Types.ObjectId() }) {
  const pod = new Pod({
    name: `Test Pod ${uniq()}`,
    type: "institution",
    createdBy: opts.createdBy,
    invitedUsers: (opts.userIds || []).map((u) => ({ email: `${u}@x.test`, status: "joined", userId: u })),
  });
  await pod.save();
  return pod;
}

export async function makeQuestion(opts: {
  type: string;
  payload: any;
  bankId?: string;
  defaultMark?: number;
  createdBy: Types.ObjectId;
}) {
  const q = new Question({
    tenantId: "default",
    bankId: opts.bankId || "default-bank",
    type: opts.type,
    content: `<p>Question ${uniq()}</p>`,
    payload: opts.payload,
    subject: "Test",
    topic: "Test",
    tags: [],
    media: [],
    source: "MANUAL",
    isActive: true,
    version: 1,
    defaultMark: opts.defaultMark ?? 1,
    penalty: 0,
    hints: [],
    generalFeedback: "",
    explanation: "",
    status: "ready",
    idNumber: `Q-${uniq()}`,
    gradingMode: "static",
    qualityStatus: "approved",
    createdBy: opts.createdBy,
    difficulty: 2,
  });
  await q.save();
  return q;
}

export interface SectionSpec {
  title?: string;
  defaultMarks?: number;
  defaultNegativeMarks?: number;
  allowPartialCredit?: boolean;
  questions: Array<{
    questionId: Types.ObjectId;
    marks?: number | null;
    negativeMarks?: number | null;
    isBonus?: boolean;
  }>;
}

export async function makeTest(opts: {
  podId: Types.ObjectId;
  sections: SectionSpec[];
  createdBy: Types.ObjectId;
  status?: "draft" | "published";
  durationMinutes?: number;
}) {
  const test = new Test({
    podId: opts.podId,
    title: `Test ${uniq()}`,
    description: "",
    instructions: [],
    durationSeconds: (opts.durationMinutes ?? 30) * 60,
    mode: "VULCANS",
    sections: opts.sections.map((s, i) => ({
      title: s.title || `Section ${i + 1}`,
      description: "",
      order: i,
      defaultMarks: s.defaultMarks ?? 1,
      defaultNegativeMarks: s.defaultNegativeMarks ?? 0,
      durationSeconds: null,
      allowPartialCredit: s.allowPartialCredit !== false,
      questions: s.questions.map((q, qi) => ({
        questionId: q.questionId,
        marks: q.marks ?? null,
        negativeMarks: q.negativeMarks ?? null,
        isBonus: !!q.isBonus,
        order: qi,
      })),
    })),
    proctoringConfig: {},
    maxAttemptsPerStudent: 1,
    shuffleQuestions: false,
    shuffleOptions: false,
    resultVisibility: "immediate",
    includeInLeaderboard: true,
    status: opts.status || "published",
    createdBy: opts.createdBy,
  });
  await test.save();
  return test;
}

export async function makeAssignment(opts: {
  testId: Types.ObjectId;
  podId: Types.ObjectId;
  createdBy: Types.ObjectId;
  targetUserIds?: Types.ObjectId[];
  availableFrom?: Date;
  availableUntil?: Date;
}) {
  const now = new Date();
  return TestAssignment.create({
    testId: opts.testId,
    podId: opts.podId,
    targetUserIds: opts.targetUserIds || [],
    availableFrom: opts.availableFrom || new Date(now.getTime() - 60 * 1000),
    availableUntil: opts.availableUntil || new Date(now.getTime() + 24 * 3600 * 1000),
    isActive: true,
    createdBy: opts.createdBy,
  });
}

// Build a TestAttempt with the same testSnapshot shape that
// startAttempt produces. Kept inline so the test isn't tangled with
// the controller — if startAttempt's snapshot logic regresses, this
// fixture stays correct and tests still surface the controller bug
// through a separate path (e.g. controller-level integration test).
export async function startAttemptDirect(opts: {
  test: any;
  user: any;
  assignment: any;
  expiresInSeconds?: number;
}) {
  const allQids = opts.test.sections.flatMap((s: any) => s.questions.map((q: any) => q.questionId));
  const liveQs = await Question.find({ _id: { $in: allQids } }).lean();
  const qById = new Map<string, any>();
  liveQs.forEach((q) => qById.set(String(q._id), q));

  const startedAt = new Date();
  const expiresAt = new Date(startedAt.getTime() + (opts.expiresInSeconds ?? opts.test.durationSeconds) * 1000);

  const questionOrder = opts.test.sections.map((sec: any) => ({
    sectionId: String(sec._id),
    questionIds: sec.questions.map((q: any) => q.questionId),
  }));

  const testSnapshot: any = {
    title: opts.test.title,
    description: opts.test.description,
    instructions: opts.test.instructions || [],
    durationSeconds: opts.test.durationSeconds,
    totalQuestions: opts.test.totalQuestions,
    totalMarks: opts.test.totalMarks,
    proctoringConfig: opts.test.proctoringConfig || {},
    resultVisibility: opts.test.resultVisibility,
    shuffleQuestions: false,
    shuffleOptions: false,
    capturedAt: new Date(),
    sections: opts.test.sections.map((sec: any) => ({
      sectionId: String(sec._id),
      title: sec.title,
      order: sec.order,
      defaultMarks: sec.defaultMarks ?? 0,
      defaultNegativeMarks: sec.defaultNegativeMarks ?? 0,
      durationSeconds: sec.durationSeconds ?? null,
      allowPartialCredit: sec.allowPartialCredit !== false,
      questions: sec.questions.map((qref: any, idx: number) => {
        const live = qById.get(String(qref.questionId));
        return {
          questionId: qref.questionId,
          marks: qref.marks ?? null,
          negativeMarks: qref.negativeMarks ?? null,
          isBonus: !!qref.isBonus,
          order: idx,
          type: live?.type,
          content: live?.content,
          payload: live?.payload,
          difficulty: live?.difficulty,
          subject: live?.subject,
          topic: live?.topic,
          defaultMark: live?.defaultMark,
        };
      }),
    })),
  };

  const attempt = await TestAttempt.create({
    testId: opts.test._id,
    assignmentId: opts.assignment._id,
    userId: opts.user._id,
    podId: opts.assignment.podId,
    attemptNumber: 1,
    mode: "VULCANS",
    questionOrder,
    testSnapshot,
    startedAt,
    expiresAt,
    status: "in_progress",
  });
  return attempt;
}

export async function saveResponse(opts: {
  attempt: any;
  questionId: Types.ObjectId;
  answer: any;
  sectionId: string;
  questionType: string;
}) {
  return TestResponse.findOneAndUpdate(
    { attemptId: opts.attempt._id, questionId: opts.questionId },
    {
      $set: {
        answer: opts.answer,
        isFlagged: false,
        savedAt: new Date(),
        testId: opts.attempt.testId,
        userId: opts.attempt.userId,
        sectionId: opts.sectionId,
        questionType: opts.questionType,
      },
    },
    { upsert: true, new: true, setDefaultsOnInsert: true }
  );
}
