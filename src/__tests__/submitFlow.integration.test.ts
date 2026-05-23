// Integration tests for the full submit pipeline. Each test sets up
// a real test + attempt in the in-memory MongoDB instance, runs
// `finaliseAttempt`, then asserts on persisted state — no mocking
// of the DB or the grading engine. This is the safety net for
// refactoring submit / grading / snapshot logic.

import { describe, it, expect, beforeAll, afterAll, afterEach } from "vitest";
import mongoose from "mongoose";
import { MongoMemoryReplSet } from "mongodb-memory-server";
import { finaliseAttempt } from "../services/autoSubmit.service.js";
import { TestAttempt } from "../models/TestAttempt.js";
import { TestResponse } from "../models/TestResponse.js";
import { Test } from "../models/Test.js";
import {
  makeAdmin,
  makeUser,
  makePod,
  makeQuestion,
  makeTest,
  makeAssignment,
  startAttemptDirect,
  saveResponse,
} from "./helpers.js";

// Setup is inlined in the test file so the hooks register against this
// file's test context regardless of how vitest's setupFiles resolves
// in different versions. The in-memory replica set is needed because
// finaliseAttempt uses session.withTransaction.
let replset: MongoMemoryReplSet | null = null;

beforeAll(async () => {
  // Bump the per-instance launch timeout — mongod startup on Windows
  // (especially first-run with binary download or WiredTiger journal
  // init) can comfortably exceed the 10s default. We give it 2 minutes
  // and let the outer hookTimeout catch genuine hangs.
  replset = await MongoMemoryReplSet.create({
    replSet: { count: 1, storageEngine: "wiredTiger" },
    instanceOpts: [{ launchTimeout: 120_000 }],
  });
  const uri = replset.getUri();
  process.env.MONGO_URI = uri;
  mongoose.set("debug", false);
  // Low buffer timeout so a missing connection fails fast in tests
  // instead of waiting Mongoose's default 10s.
  mongoose.set("bufferTimeoutMS", 2000);
  await mongoose.connect(uri);
}, 180_000);

afterEach(async () => {
  if (mongoose.connection.readyState !== 1) return;
  const collections = await mongoose.connection.db?.collections();
  if (!collections) return;
  for (const c of collections) {
    await c.deleteMany({});
  }
});

afterAll(async () => {
  await mongoose.disconnect().catch(() => {});
  if (replset) await replset.stop();
}, 60_000);

// Shared scaffolding for each scenario. Returns the dramatis personae
// every test wants (a user, an admin, a pod) so the test body only
// has to spell out what's varying.
async function freshWorld() {
  const adminId = await makeAdmin();
  const user = await makeUser();
  const pod = await makePod({ createdBy: adminId, userIds: [user._id as mongoose.Types.ObjectId] });
  return { adminId, user, pod };
}

describe("submit pipeline — happy path", () => {
  it("MCQ correct answer yields full marks", async () => {
    const { adminId, user, pod } = await freshWorld();
    const mcq = await makeQuestion({
      type: "MCQ",
      payload: {
        options: [
          { text: "wrong", isCorrect: false },
          { text: "right", isCorrect: true },
          { text: "also wrong", isCorrect: false },
        ],
      },
      defaultMark: 4,
      createdBy: adminId,
    });
    const test = await makeTest({
      podId: pod._id as mongoose.Types.ObjectId,
      createdBy: adminId,
      sections: [{ defaultMarks: 4, questions: [{ questionId: mcq._id as mongoose.Types.ObjectId, marks: 4 }] }],
    });
    const assignment = await makeAssignment({ testId: test._id as mongoose.Types.ObjectId, podId: pod._id as mongoose.Types.ObjectId, createdBy: adminId });
    const attempt = await startAttemptDirect({ test, user, assignment });

    await saveResponse({
      attempt,
      questionId: mcq._id as mongoose.Types.ObjectId,
      answer: { type: "MCQ", selectedOptionId: "opt_1" }, // index 1 is correct
      sectionId: String((test.sections[0] as any)._id),
      questionType: "MCQ",
    });

    const outcome = await finaliseAttempt({ attemptId: String(attempt._id), reason: "manual" });
    expect(outcome).toBeTruthy();
    expect(outcome?.score).toBe(4);
    expect(outcome?.maxScore).toBe(4);
    expect(outcome?.alreadySubmitted).toBe(false);
    expect(outcome?.hasPendingGrading).toBe(false);

    const persisted = await TestAttempt.findById(attempt._id);
    expect(persisted?.status).toBe("submitted");
    expect(persisted?.scoreSummary?.correctCount).toBe(1);
  });

  it("MCQ wrong answer applies negative marking", async () => {
    const { adminId, user, pod } = await freshWorld();
    const mcq = await makeQuestion({
      type: "MCQ",
      payload: { options: [{ text: "right", isCorrect: true }, { text: "wrong", isCorrect: false }] },
      defaultMark: 4,
      createdBy: adminId,
    });
    const test = await makeTest({
      podId: pod._id as mongoose.Types.ObjectId,
      createdBy: adminId,
      sections: [{
        defaultMarks: 4,
        defaultNegativeMarks: 1,
        questions: [{ questionId: mcq._id as mongoose.Types.ObjectId, marks: 4, negativeMarks: 1 }],
      }],
    });
    const assignment = await makeAssignment({ testId: test._id as mongoose.Types.ObjectId, podId: pod._id as mongoose.Types.ObjectId, createdBy: adminId });
    const attempt = await startAttemptDirect({ test, user, assignment });

    await saveResponse({
      attempt,
      questionId: mcq._id as mongoose.Types.ObjectId,
      answer: { type: "MCQ", selectedOptionId: "opt_1" }, // wrong
      sectionId: String((test.sections[0] as any)._id),
      questionType: "MCQ",
    });

    const outcome = await finaliseAttempt({ attemptId: String(attempt._id), reason: "manual" });
    expect(outcome?.score).toBe(0); // clamped at 0 (raw is -1)
    expect(outcome?.maxScore).toBe(4);

    const persisted = await TestAttempt.findById(attempt._id);
    expect(persisted?.scoreSummary?.wrongCount).toBe(1);
  });

  it("skipped questions are 0 marks, never negative", async () => {
    const { adminId, user, pod } = await freshWorld();
    const q = await makeQuestion({
      type: "MCQ",
      payload: { options: [{ text: "a", isCorrect: true }, { text: "b", isCorrect: false }] },
      defaultMark: 4,
      createdBy: adminId,
    });
    const test = await makeTest({
      podId: pod._id as mongoose.Types.ObjectId,
      createdBy: adminId,
      sections: [{
        defaultMarks: 4,
        defaultNegativeMarks: 1,
        questions: [{ questionId: q._id as mongoose.Types.ObjectId, marks: 4, negativeMarks: 1 }],
      }],
    });
    const assignment = await makeAssignment({ testId: test._id as mongoose.Types.ObjectId, podId: pod._id as mongoose.Types.ObjectId, createdBy: adminId });
    const attempt = await startAttemptDirect({ test, user, assignment });
    // No response saved → skipped.

    const outcome = await finaliseAttempt({ attemptId: String(attempt._id), reason: "manual" });
    expect(outcome?.score).toBe(0);

    const persisted = await TestAttempt.findById(attempt._id);
    expect(persisted?.scoreSummary?.skippedCount).toBe(1);
    expect(persisted?.scoreSummary?.wrongCount).toBe(0);
  });
});

describe("submit pipeline — partial credit + bonus", () => {
  it("MSQ partial credit awards fractional marks when section allows", async () => {
    const { adminId, user, pod } = await freshWorld();
    const msq = await makeQuestion({
      type: "MSQ",
      payload: {
        partialCredit: true,
        options: [
          { text: "A", isCorrect: true },
          { text: "B", isCorrect: true },
          { text: "C", isCorrect: false },
          { text: "D", isCorrect: false },
        ],
      },
      defaultMark: 4,
      createdBy: adminId,
    });
    const test = await makeTest({
      podId: pod._id as mongoose.Types.ObjectId,
      createdBy: adminId,
      sections: [{
        defaultMarks: 4,
        allowPartialCredit: true,
        questions: [{ questionId: msq._id as mongoose.Types.ObjectId, marks: 4 }],
      }],
    });
    const assignment = await makeAssignment({ testId: test._id as mongoose.Types.ObjectId, podId: pod._id as mongoose.Types.ObjectId, createdBy: adminId });
    const attempt = await startAttemptDirect({ test, user, assignment });

    // Pick A only (1 of 2 correct, none wrong) → expect half marks (2).
    await saveResponse({
      attempt,
      questionId: msq._id as mongoose.Types.ObjectId,
      answer: { type: "MSQ", selectedOptionIds: ["opt_0"] },
      sectionId: String((test.sections[0] as any)._id),
      questionType: "MSQ",
    });

    const outcome = await finaliseAttempt({ attemptId: String(attempt._id), reason: "manual" });
    expect(outcome?.score).toBe(2);

    const persisted = await TestAttempt.findById(attempt._id);
    expect(persisted?.scoreSummary?.partialCount).toBe(1);
  });

  it("bonus questions add to total but not to maxScore", async () => {
    const { adminId, user, pod } = await freshWorld();
    const reg = await makeQuestion({
      type: "MCQ", defaultMark: 5, createdBy: adminId,
      payload: { options: [{ text: "a", isCorrect: true }, { text: "b", isCorrect: false }] },
    });
    const bonus = await makeQuestion({
      type: "MCQ", defaultMark: 2, createdBy: adminId,
      payload: { options: [{ text: "a", isCorrect: true }, { text: "b", isCorrect: false }] },
    });
    const test = await makeTest({
      podId: pod._id as mongoose.Types.ObjectId,
      createdBy: adminId,
      sections: [{
        defaultMarks: 5,
        questions: [
          { questionId: reg._id as mongoose.Types.ObjectId, marks: 5 },
          { questionId: bonus._id as mongoose.Types.ObjectId, marks: 2, isBonus: true },
        ],
      }],
    });
    const assignment = await makeAssignment({ testId: test._id as mongoose.Types.ObjectId, podId: pod._id as mongoose.Types.ObjectId, createdBy: adminId });
    const attempt = await startAttemptDirect({ test, user, assignment });

    // Get both right.
    await saveResponse({ attempt, questionId: reg._id as mongoose.Types.ObjectId, answer: { type: "MCQ", selectedOptionId: "opt_0" }, sectionId: String((test.sections[0] as any)._id), questionType: "MCQ" });
    await saveResponse({ attempt, questionId: bonus._id as mongoose.Types.ObjectId, answer: { type: "MCQ", selectedOptionId: "opt_0" }, sectionId: String((test.sections[0] as any)._id), questionType: "MCQ" });

    const outcome = await finaliseAttempt({ attemptId: String(attempt._id), reason: "manual" });
    // 5 (regular) + 2 (bonus) = 7 total, max is 5 (bonus not counted in max)
    expect(outcome?.score).toBe(7);
    expect(outcome?.maxScore).toBe(5);
    // Percentage > 100% is allowed when bonuses outscore the max
    expect(outcome?.percentage).toBeGreaterThan(100);
  });
});

describe("submit pipeline — idempotency + race", () => {
  it("submit twice — second call returns alreadySubmitted, no double-grading", async () => {
    const { adminId, user, pod } = await freshWorld();
    const q = await makeQuestion({
      type: "MCQ", defaultMark: 1, createdBy: adminId,
      payload: { options: [{ text: "a", isCorrect: true }, { text: "b", isCorrect: false }] },
    });
    const test = await makeTest({
      podId: pod._id as mongoose.Types.ObjectId,
      createdBy: adminId,
      sections: [{ questions: [{ questionId: q._id as mongoose.Types.ObjectId, marks: 1 }] }],
    });
    const assignment = await makeAssignment({ testId: test._id as mongoose.Types.ObjectId, podId: pod._id as mongoose.Types.ObjectId, createdBy: adminId });
    const attempt = await startAttemptDirect({ test, user, assignment });
    await saveResponse({ attempt, questionId: q._id as mongoose.Types.ObjectId, answer: { type: "MCQ", selectedOptionId: "opt_0" }, sectionId: String((test.sections[0] as any)._id), questionType: "MCQ" });

    const first = await finaliseAttempt({ attemptId: String(attempt._id), reason: "manual" });
    expect(first?.alreadySubmitted).toBe(false);
    expect(first?.score).toBe(1);

    const second = await finaliseAttempt({ attemptId: String(attempt._id), reason: "manual" });
    expect(second?.alreadySubmitted).toBe(true);
    expect(second?.score).toBe(1); // unchanged

    // Only one transition happened — submittedAt didn't move.
    const persisted = await TestAttempt.findById(attempt._id);
    expect(persisted?.status).toBe("submitted");
  });

  it("concurrent submit race resolves to exactly one transition", async () => {
    const { adminId, user, pod } = await freshWorld();
    const q = await makeQuestion({
      type: "MCQ", defaultMark: 1, createdBy: adminId,
      payload: { options: [{ text: "a", isCorrect: true }, { text: "b", isCorrect: false }] },
    });
    const test = await makeTest({
      podId: pod._id as mongoose.Types.ObjectId,
      createdBy: adminId,
      sections: [{ questions: [{ questionId: q._id as mongoose.Types.ObjectId, marks: 1 }] }],
    });
    const assignment = await makeAssignment({ testId: test._id as mongoose.Types.ObjectId, podId: pod._id as mongoose.Types.ObjectId, createdBy: adminId });
    const attempt = await startAttemptDirect({ test, user, assignment });
    await saveResponse({ attempt, questionId: q._id as mongoose.Types.ObjectId, answer: { type: "MCQ", selectedOptionId: "opt_0" }, sectionId: String((test.sections[0] as any)._id), questionType: "MCQ" });

    // Fire submits in parallel — both call finaliseAttempt at the same time.
    const [a, b] = await Promise.all([
      finaliseAttempt({ attemptId: String(attempt._id), reason: "manual" }),
      finaliseAttempt({ attemptId: String(attempt._id), reason: "manual" }),
    ]);

    // Exactly one should be the "winner" (alreadySubmitted: false), the
    // other should observe the existing state.
    const winners = [a, b].filter((x) => x && !x.alreadySubmitted);
    const losers = [a, b].filter((x) => x && x.alreadySubmitted);
    expect(winners.length).toBe(1);
    expect(losers.length).toBe(1);
    // Both should report the same final score.
    expect(a?.score).toBe(b?.score);
  });
});

describe("submit pipeline — free-text routes to pending", () => {
  it("ESSAY answers are flagged for manual grading, hasPendingGrading: true", async () => {
    const { adminId, user, pod } = await freshWorld();
    const essay = await makeQuestion({
      type: "ESSAY",
      payload: { wordLimit: 200, minWords: 50 },
      defaultMark: 10,
      createdBy: adminId,
    });
    const test = await makeTest({
      podId: pod._id as mongoose.Types.ObjectId,
      createdBy: adminId,
      sections: [{ defaultMarks: 10, questions: [{ questionId: essay._id as mongoose.Types.ObjectId, marks: 10 }] }],
    });
    const assignment = await makeAssignment({ testId: test._id as mongoose.Types.ObjectId, podId: pod._id as mongoose.Types.ObjectId, createdBy: adminId });
    const attempt = await startAttemptDirect({ test, user, assignment });

    await saveResponse({
      attempt,
      questionId: essay._id as mongoose.Types.ObjectId,
      answer: { type: "ESSAY", text: "An essay response that should go to manual review." },
      sectionId: String((test.sections[0] as any)._id),
      questionType: "ESSAY",
    });

    const outcome = await finaliseAttempt({ attemptId: String(attempt._id), reason: "manual" });
    expect(outcome?.hasPendingGrading).toBe(true);
    expect(outcome?.score).toBe(0); // pending doesn't contribute

    // Response should be flagged "pending" by the grader.
    const r = await TestResponse.findOne({ attemptId: attempt._id, questionId: essay._id });
    expect(r?.evaluatedBy).toBe("pending");
    expect(r?.marksAwarded).toBeNull();
  });
});

describe("submit pipeline — snapshot is authoritative", () => {
  it("editing the live Test mid-attempt does not change the grading", async () => {
    const { adminId, user, pod } = await freshWorld();
    const q = await makeQuestion({
      type: "MCQ", defaultMark: 1, createdBy: adminId,
      payload: { options: [{ text: "a", isCorrect: true }, { text: "b", isCorrect: false }] },
    });
    const test = await makeTest({
      podId: pod._id as mongoose.Types.ObjectId,
      createdBy: adminId,
      sections: [{ defaultMarks: 1, questions: [{ questionId: q._id as mongoose.Types.ObjectId, marks: 1 }] }],
    });
    const assignment = await makeAssignment({ testId: test._id as mongoose.Types.ObjectId, podId: pod._id as mongoose.Types.ObjectId, createdBy: adminId });
    const attempt = await startAttemptDirect({ test, user, assignment });
    await saveResponse({
      attempt,
      questionId: q._id as mongoose.Types.ObjectId,
      answer: { type: "MCQ", selectedOptionId: "opt_0" }, // correct in snapshot
      sectionId: String((test.sections[0] as any)._id),
      questionType: "MCQ",
    });

    // Now the teacher edits the test so the marks change — the
    // student's attempt should still be graded against the snapshot.
    test.sections[0]!.defaultMarks = 999;
    (test.sections[0]!.questions[0]! as any).marks = 999;
    await test.save();

    const outcome = await finaliseAttempt({ attemptId: String(attempt._id), reason: "manual" });
    // Snapshot had marks=1, so score should be 1, NOT 999.
    expect(outcome?.score).toBe(1);
    expect(outcome?.maxScore).toBe(1);
  });

  it("deleting the live Question after attempt start does not break grading", async () => {
    const { adminId, user, pod } = await freshWorld();
    const q = await makeQuestion({
      type: "TRUE_FALSE", defaultMark: 3, createdBy: adminId,
      payload: { correctAnswer: true },
    });
    const test = await makeTest({
      podId: pod._id as mongoose.Types.ObjectId,
      createdBy: adminId,
      sections: [{ defaultMarks: 3, questions: [{ questionId: q._id as mongoose.Types.ObjectId, marks: 3 }] }],
    });
    const assignment = await makeAssignment({ testId: test._id as mongoose.Types.ObjectId, podId: pod._id as mongoose.Types.ObjectId, createdBy: adminId });
    const attempt = await startAttemptDirect({ test, user, assignment });
    await saveResponse({
      attempt,
      questionId: q._id as mongoose.Types.ObjectId,
      answer: { type: "TRUE_FALSE", answer: true },
      sectionId: String((test.sections[0] as any)._id),
      questionType: "TRUE_FALSE",
    });

    // Hard-delete the question while the attempt is in flight.
    await q.deleteOne();

    const outcome = await finaliseAttempt({ attemptId: String(attempt._id), reason: "manual" });
    // Snapshot has the full payload; grader works fine without the live Question.
    expect(outcome?.score).toBe(3);
  });
});

describe("submit pipeline — late-submission penalty", () => {
  it("submitting after window-close clips score by 25%", async () => {
    const { adminId, user, pod } = await freshWorld();
    const q = await makeQuestion({
      type: "MCQ", defaultMark: 8, createdBy: adminId,
      payload: { options: [{ text: "a", isCorrect: true }, { text: "b", isCorrect: false }] },
    });
    const test = await makeTest({
      podId: pod._id as mongoose.Types.ObjectId,
      createdBy: adminId,
      durationMinutes: 60,
      sections: [{ defaultMarks: 8, questions: [{ questionId: q._id as mongoose.Types.ObjectId, marks: 8 }] }],
    });
    // Window closed yesterday — submission "now" is late.
    const yesterday = new Date(Date.now() - 24 * 3600 * 1000);
    const dayBefore = new Date(Date.now() - 48 * 3600 * 1000);
    const assignment = await makeAssignment({
      testId: test._id as mongoose.Types.ObjectId,
      podId: pod._id as mongoose.Types.ObjectId,
      createdBy: adminId,
      availableFrom: dayBefore,
      availableUntil: yesterday,
    });
    const attempt = await startAttemptDirect({ test, user, assignment });
    await saveResponse({
      attempt,
      questionId: q._id as mongoose.Types.ObjectId,
      answer: { type: "MCQ", selectedOptionId: "opt_0" }, // correct
      sectionId: String((test.sections[0] as any)._id),
      questionType: "MCQ",
    });

    const outcome = await finaliseAttempt({ attemptId: String(attempt._id), reason: "manual" });
    // 25% penalty → 8 * 0.75 = 6
    expect(outcome?.score).toBe(6);

    const persisted = await TestAttempt.findById(attempt._id);
    expect(persisted?.latePenaltyPercent).toBe(25);
  });
});

describe("submit pipeline — auto-submit reason", () => {
  it("reason: 'auto' transitions to status 'auto_submitted'", async () => {
    const { adminId, user, pod } = await freshWorld();
    const q = await makeQuestion({
      type: "MCQ", defaultMark: 1, createdBy: adminId,
      payload: { options: [{ text: "a", isCorrect: true }, { text: "b", isCorrect: false }] },
    });
    const test = await makeTest({
      podId: pod._id as mongoose.Types.ObjectId,
      createdBy: adminId,
      sections: [{ questions: [{ questionId: q._id as mongoose.Types.ObjectId, marks: 1 }] }],
    });
    const assignment = await makeAssignment({ testId: test._id as mongoose.Types.ObjectId, podId: pod._id as mongoose.Types.ObjectId, createdBy: adminId });
    const attempt = await startAttemptDirect({ test, user, assignment });
    await saveResponse({ attempt, questionId: q._id as mongoose.Types.ObjectId, answer: { type: "MCQ", selectedOptionId: "opt_0" }, sectionId: String((test.sections[0] as any)._id), questionType: "MCQ" });

    const outcome = await finaliseAttempt({ attemptId: String(attempt._id), reason: "auto" });
    expect(outcome?.status).toBe("auto_submitted");
    const persisted = await TestAttempt.findById(attempt._id);
    expect(persisted?.status).toBe("auto_submitted");
  });

  it("reason: 'violation' appends provided violations and auto-submits", async () => {
    const { adminId, user, pod } = await freshWorld();
    const q = await makeQuestion({
      type: "MCQ", defaultMark: 1, createdBy: adminId,
      payload: { options: [{ text: "a", isCorrect: true }, { text: "b", isCorrect: false }] },
    });
    const test = await makeTest({
      podId: pod._id as mongoose.Types.ObjectId,
      createdBy: adminId,
      sections: [{ questions: [{ questionId: q._id as mongoose.Types.ObjectId, marks: 1 }] }],
    });
    const assignment = await makeAssignment({ testId: test._id as mongoose.Types.ObjectId, podId: pod._id as mongoose.Types.ObjectId, createdBy: adminId });
    const attempt = await startAttemptDirect({ test, user, assignment });

    await finaliseAttempt({
      attemptId: String(attempt._id),
      reason: "violation",
      violationsToAppend: [
        { kind: "fullscreen-exit", at: new Date() },
        { kind: "tab-blur", at: new Date() },
      ],
    });

    const persisted = await TestAttempt.findById(attempt._id);
    expect(persisted?.status).toBe("auto_submitted");
    expect(persisted?.violations.length).toBe(2);
    expect(persisted?.violations.map((v) => v.kind)).toContain("fullscreen-exit");
  });
});

describe("submit pipeline — FILL_BLANK case-insensitive", () => {
  it("accepts case + whitespace variations on blanks", async () => {
    const { adminId, user, pod } = await freshWorld();
    const q = await makeQuestion({
      type: "FILL_BLANK",
      payload: { blanks: [{ acceptedAnswers: ["Paris"] }, { acceptedAnswers: ["France"] }] },
      defaultMark: 2,
      createdBy: adminId,
    });
    const test = await makeTest({
      podId: pod._id as mongoose.Types.ObjectId,
      createdBy: adminId,
      sections: [{ defaultMarks: 2, questions: [{ questionId: q._id as mongoose.Types.ObjectId, marks: 2 }] }],
    });
    const assignment = await makeAssignment({ testId: test._id as mongoose.Types.ObjectId, podId: pod._id as mongoose.Types.ObjectId, createdBy: adminId });
    const attempt = await startAttemptDirect({ test, user, assignment });

    // Student types "  paris " and "FRANCE" — should still be marked correct.
    await saveResponse({
      attempt,
      questionId: q._id as mongoose.Types.ObjectId,
      answer: {
        type: "FILL_BLANK",
        blanks: [
          { id: "b_0", answer: "  paris " },
          { id: "b_1", answer: "FRANCE" },
        ],
      },
      sectionId: String((test.sections[0] as any)._id),
      questionType: "FILL_BLANK",
    });

    const outcome = await finaliseAttempt({ attemptId: String(attempt._id), reason: "manual" });
    expect(outcome?.score).toBe(2);
  });
});
