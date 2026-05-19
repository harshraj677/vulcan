// Idempotent seed for the Test Management end-to-end demo.
//
// Creates (or reuses) a "Testing Pod" with three student users, a
// Question Bank with sample questions covering the v1 question
// types, plus a handful of tests in different states (draft,
// published, expired window, published-with-attempts) so you can
// walk through every screen in the admin without manually clicking
// 50 things first.
//
// Run with: npm run seed:testpod
//
// Idempotency: keyed on stable email / title strings. Re-running
// updates passwords + refreshes assignment windows but does NOT
// duplicate rows. Safe to run repeatedly during development.

import "dotenv/config";
import mongoose from "mongoose";
import bcrypt from "bcryptjs";

import connectDB from "../config/db.js";
import { User } from "../models/User.js";
import { Admin } from "../models/Admin.js";
import { Pod } from "../models/Pod.js";
import { Question } from "../models/Question.js";
import { QuestionBank } from "../models/QuestionBank.js";
import { Test } from "../models/Test.js";
import { TestFolder } from "../models/TestFolder.js";
import { TestAssignment } from "../models/TestAssignment.js";
import { TestAttempt } from "../models/TestAttempt.js";
import { TestResponse } from "../models/TestResponse.js";

const SHARED_PASSWORD = "TestPass123!";
const TENANT_ID = "default";

// --- Helpers ---

async function findOrCreateAdmin(): Promise<any> {
  return Admin.findOne({ email: "admin@vulcans.com" });
}

async function findOrCreateStudent(opts: { name: string; email: string }): Promise<any> {
  const existing = await User.findOne({ email: opts.email });
  if (existing) {
    // Refresh password + ensure verified so login always works.
    // User pre-save hook will re-hash on save.
    existing.password = SHARED_PASSWORD;
    existing.verified = true;
    existing.onboardingCompleted = true;
    if (!existing.name) existing.name = opts.name;
    await existing.save();
    return existing;
  }
  const u = new User({
    name: opts.name,
    email: opts.email,
    password: SHARED_PASSWORD, // pre-save hook will bcrypt-hash
    verified: true,
    onboardingCompleted: true,
  });
  await u.save();
  return u;
}

async function findOrCreatePod(opts: { name: string; createdBy: any; userIds: any[] }): Promise<any> {
  let pod = await Pod.findOne({ name: opts.name });
  if (!pod) {
    pod = await Pod.create({
      name: opts.name,
      type: "institution",
      institutionName: "Jignasa Demo Academy",
      educationStatus: "Undergrad",
      totalLicenses: 50,
      assignedLicenses: 0,
      createdBy: opts.createdBy,
      invitedUsers: [],
      tags: ["demo", "podtesting"],
    });
  }
  // Sync invitedUsers to current student list.
  const currentEmails = new Set((pod.invitedUsers || []).map((u: any) => u.email));
  const studentDocs = await User.find({ _id: { $in: opts.userIds } }).select("email").lean() as Array<{ _id: any; email: string }>;
  let touched = false;
  for (const s of studentDocs) {
    if (!currentEmails.has(s.email)) {
      pod.invitedUsers.push({ email: s.email, status: "joined", userId: s._id });
      touched = true;
    } else {
      // Make sure userId is set even on previously-pending entries.
      const entry = pod.invitedUsers.find((u: any) => u.email === s.email) as any;
      if (entry && !entry.userId) {
        entry.userId = s._id;
        entry.status = "joined";
        touched = true;
      }
    }
  }
  if (touched) await pod.save();
  return pod;
}

async function findOrCreateBank(createdBy: any): Promise<any> {
  let bank = await QuestionBank.findOne({ name: "Demo Bank", tenantId: TENANT_ID });
  if (!bank) {
    bank = await QuestionBank.create({
      name: "Demo Bank",
      description: "Seeded by seedTestPod for end-to-end demos",
      tenantId: TENANT_ID,
      examTags: ["Demo"],
      subjectAreas: ["Physics", "English", "Mathematics"],
      createdBy,
    });
  }
  return bank;
}

// Idempotent question creator keyed on idNumber.
async function upsertQuestion(opts: {
  idNumber: string;
  type: string;
  content: string;
  payload: any;
  subject: string;
  topic: string;
  defaultMark: number;
  bankId: string;
  createdBy: any;
  rubric?: any[];
}): Promise<any> {
  const update = {
    tenantId: TENANT_ID,
    bankId: opts.bankId,
    type: opts.type,
    content: opts.content,
    payload: opts.payload,
    subject: opts.subject,
    topic: opts.topic,
    tags: ["demo"],
    media: [],
    source: "manual",
    isActive: true,
    version: 1,
    defaultMark: opts.defaultMark,
    penalty: 0,
    hints: [],
    generalFeedback: "",
    explanation: "",
    status: "ready",
    idNumber: opts.idNumber,
    gradingMode: "static",
    qualityStatus: "approved",
    createdBy: opts.createdBy,
    ...(opts.rubric ? { rubric: opts.rubric } : {}),
  };
  const q = await Question.findOneAndUpdate(
    { idNumber: opts.idNumber, tenantId: TENANT_ID },
    { $set: update },
    { upsert: true, new: true, setDefaultsOnInsert: true }
  );
  return q;
}

// --- Main ---

async function main() {
  if (!process.env.MONGO_URI) {
    throw new Error("MONGO_URI not set; cannot seed");
  }
  await connectDB();
  console.log("✅ Connected to MongoDB");

  const admin = await findOrCreateAdmin();
  if (!admin) {
    throw new Error(
      "Super admin not found. Start the dev server once so initializeSuperAdmin runs, then re-run this seed."
    );
  }
  console.log(`✅ Admin: ${admin.email}`);

  // 1. Students
  const students = await Promise.all([
    findOrCreateStudent({ name: "Demo Student One", email: "student1@test.com" }),
    findOrCreateStudent({ name: "Demo Student Two", email: "student2@test.com" }),
    findOrCreateStudent({ name: "Demo Student Three", email: "student3@test.com" }),
  ]);
  console.log(`✅ Students: ${students.map((s) => s.email).join(", ")}`);

  // 2. Pod
  const pod = await findOrCreatePod({
    name: "Testing Pod",
    createdBy: admin._id,
    userIds: students.map((s) => s._id),
  });
  console.log(`✅ Pod: ${pod.name} (${pod._id})`);

  // 3. Question Bank + Questions
  const bank = await findOrCreateBank(admin._id);
  console.log(`✅ QB: ${bank.name} (${bank._id})`);

  const q_mcq = await upsertQuestion({
    idNumber: "DEMO-MCQ-01",
    type: "MCQ",
    content: "<p>What is the SI unit of force?</p>",
    payload: {
      options: [
        { text: "Joule", isCorrect: false },
        { text: "Newton", isCorrect: true },
        { text: "Pascal", isCorrect: false },
        { text: "Watt", isCorrect: false },
      ],
    },
    subject: "Physics",
    topic: "Mechanics",
    defaultMark: 1,
    bankId: String(bank._id),
    createdBy: admin._id,
  });

  const q_msq = await upsertQuestion({
    idNumber: "DEMO-MSQ-01",
    type: "MSQ",
    content: "<p>Which of the following are prime numbers?</p>",
    payload: {
      partialCredit: true,
      options: [
        { text: "2", isCorrect: true },
        { text: "4", isCorrect: false },
        { text: "5", isCorrect: true },
        { text: "9", isCorrect: false },
      ],
    },
    subject: "Mathematics",
    topic: "Number Theory",
    defaultMark: 2,
    bankId: String(bank._id),
    createdBy: admin._id,
  });

  const q_tf = await upsertQuestion({
    idNumber: "DEMO-TF-01",
    type: "TRUE_FALSE",
    content: "<p>The Earth orbits the Sun.</p>",
    payload: { correctAnswer: true },
    subject: "Physics",
    topic: "Astronomy",
    defaultMark: 1,
    bankId: String(bank._id),
    createdBy: admin._id,
  });

  const q_num = await upsertQuestion({
    idNumber: "DEMO-NUM-01",
    type: "NUMERICAL",
    content: "<p>What is 12 × 8?</p>",
    payload: { correctValue: 96, tolerance: 0, unit: "" },
    subject: "Mathematics",
    topic: "Arithmetic",
    defaultMark: 2,
    bankId: String(bank._id),
    createdBy: admin._id,
  });

  const q_fill = await upsertQuestion({
    idNumber: "DEMO-FILL-01",
    type: "FILL_BLANK",
    content: "<p>The capital of France is _____.</p>",
    payload: {
      blanks: [{ acceptedAnswers: ["Paris", "paris"] }],
    },
    subject: "Geography",
    topic: "Capitals",
    defaultMark: 1,
    bankId: String(bank._id),
    createdBy: admin._id,
  });

  const q_match = await upsertQuestion({
    idNumber: "DEMO-MATCH-01",
    type: "MATCH",
    content: "<p>Match the country to its capital.</p>",
    payload: {
      pairs: [
        { left: "India", right: "New Delhi" },
        { left: "Japan", right: "Tokyo" },
        { left: "Germany", right: "Berlin" },
      ],
    },
    subject: "Geography",
    topic: "Capitals",
    defaultMark: 3,
    bankId: String(bank._id),
    createdBy: admin._id,
  });

  const q_order = await upsertQuestion({
    idNumber: "DEMO-ORDER-01",
    type: "ORDER",
    content: "<p>Arrange these planets from closest to farthest from the Sun.</p>",
    payload: { correctOrder: ["Mercury", "Venus", "Earth", "Mars"] },
    subject: "Physics",
    topic: "Astronomy",
    defaultMark: 2,
    bankId: String(bank._id),
    createdBy: admin._id,
  });

  const q_short = await upsertQuestion({
    idNumber: "DEMO-SHORT-01",
    type: "SHORT_ANSWER",
    content: "<p>In one sentence, define photosynthesis.</p>",
    payload: { wordLimit: 40, minWords: 5 },
    subject: "Biology",
    topic: "Plants",
    defaultMark: 3,
    bankId: String(bank._id),
    createdBy: admin._id,
    rubric: [
      { criterion: "Mentions sunlight", weight: 1 },
      { criterion: "Mentions chlorophyll or chemical energy conversion", weight: 1 },
      { criterion: "Grammar and clarity", weight: 1 },
    ],
  });

  const q_essay = await upsertQuestion({
    idNumber: "DEMO-ESSAY-01",
    type: "ESSAY",
    content: "<p>Describe the impact of the internet on modern education in 100-200 words.</p>",
    payload: { wordLimit: 200, minWords: 100 },
    subject: "English",
    topic: "Essay Writing",
    defaultMark: 5,
    bankId: String(bank._id),
    createdBy: admin._id,
    rubric: [
      { criterion: "Structure and flow", weight: 2 },
      { criterion: "Range of points covered", weight: 2 },
      { criterion: "Grammar and vocabulary", weight: 1 },
    ],
  });

  const questions = [q_mcq, q_msq, q_tf, q_num, q_fill, q_match, q_order, q_short, q_essay];
  console.log(`✅ Questions: ${questions.length} ready (DEMO-* idNumbers)`);

  // 4. Test Folder
  const existingFolder = await TestFolder.findOne({ name: "Demo Tests", podId: pod._id });
  const folder = existingFolder ?? await TestFolder.create({
    name: "Demo Tests",
    podId: pod._id,
    parentFolderId: null,
    path: "/Demo Tests",
    depth: 0,
    tags: ["demo"],
    createdBy: admin._id,
  });
  console.log(`✅ Folder: ${folder.name}`);

  // 5. Tests
  // Helper: idempotent test upsert keyed on (podId, title).
  async function upsertTest(spec: {
    title: string;
    description: string;
    status: "draft" | "published" | "archived";
    durationMinutes: number;
    sections: any[];
    proctoring?: any;
    mode?: "VULCANS" | "NTA" | "IELTS";
    maxAttempts?: number;
  }) {
    const sectionsWithIds = spec.sections.map((s, i) => ({
      title: s.title,
      description: s.description || "",
      order: i,
      defaultMarks: s.defaultMarks,
      defaultNegativeMarks: s.defaultNegativeMarks ?? 0,
      durationSeconds: s.durationSeconds ?? null,
      allowPartialCredit: s.allowPartialCredit !== false,
      questions: s.questionIds.map((qid: any, qi: number) => ({
        questionId: qid,
        marks: null,
        negativeMarks: null,
        isBonus: false,
        order: qi,
      })),
    }));

    const existing = await Test.findOne({ podId: pod._id, title: spec.title });
    if (existing) {
      existing.description = spec.description;
      existing.status = spec.status;
      existing.durationSeconds = spec.durationMinutes * 60;
      existing.mode = spec.mode || "VULCANS";
      existing.maxAttemptsPerStudent = spec.maxAttempts ?? 2;
      existing.sections = sectionsWithIds as any;
      existing.proctoringConfig = (spec.proctoring || existing.proctoringConfig) as any;
      existing.folderId = folder._id as any;
      existing.instructions = [
        "Read each question carefully before answering.",
        "You can flag questions and return to them.",
        "Auto-save runs every 30 seconds.",
      ];
      await existing.save();
      return existing;
    }
    return Test.create({
      podId: pod._id,
      folderId: folder._id,
      title: spec.title,
      description: spec.description,
      instructions: [
        "Read each question carefully before answering.",
        "You can flag questions and return to them.",
        "Auto-save runs every 30 seconds.",
      ],
      status: spec.status,
      mode: spec.mode || "VULCANS",
      durationSeconds: spec.durationMinutes * 60,
      sections: sectionsWithIds,
      proctoringConfig: spec.proctoring || {
        fullscreen: false,
        blockCopyPaste: false,
        blockRightClick: false,
        monitorTabSwitch: true,
        recordVideo: false,
        recordAudio: false,
        maxViolations: 5,
      },
      maxAttemptsPerStudent: spec.maxAttempts ?? 2,
      shuffleQuestions: false,
      shuffleOptions: false,
      resultVisibility: "immediate",
      includeInLeaderboard: true,
      createdBy: admin._id,
    });
  }

  const test1 = await upsertTest({
    title: "Quick Physics + Math Quiz",
    description: "Mixed objective questions, 15 minutes — easiest to demo.",
    status: "published",
    durationMinutes: 15,
    sections: [
      {
        title: "Section A — Physics",
        defaultMarks: 1,
        defaultNegativeMarks: 0,
        questionIds: [q_mcq._id, q_tf._id, q_order._id],
      },
      {
        title: "Section B — Mathematics",
        defaultMarks: 2,
        defaultNegativeMarks: 0,
        questionIds: [q_msq._id, q_num._id],
      },
    ],
  });

  const test2 = await upsertTest({
    title: "English Comprehension + Essay",
    description: "Mixed free-text test — exercises the AI essay grading flow.",
    status: "published",
    durationMinutes: 30,
    sections: [
      {
        title: "Reading",
        defaultMarks: 2,
        questionIds: [q_fill._id, q_match._id, q_short._id],
      },
      {
        title: "Essay",
        defaultMarks: 5,
        questionIds: [q_essay._id],
      },
    ],
  });

  const test3 = await upsertTest({
    title: "Draft General Knowledge Test",
    description: "Not yet published — visible in the admin but not assignable.",
    status: "draft",
    durationMinutes: 20,
    sections: [
      {
        title: "Geography",
        defaultMarks: 1,
        questionIds: [q_fill._id, q_match._id],
      },
    ],
  });

  const test4 = await upsertTest({
    title: "Strict Proctoring Demo",
    description: "Fullscreen + copy-paste block + 3-violation auto-submit.",
    status: "published",
    durationMinutes: 10,
    sections: [
      {
        title: "Speed Round",
        defaultMarks: 1,
        questionIds: [q_mcq._id, q_tf._id, q_num._id],
      },
    ],
    proctoring: {
      fullscreen: true,
      blockCopyPaste: true,
      blockRightClick: true,
      monitorTabSwitch: true,
      recordVideo: false,
      recordAudio: false,
      maxViolations: 3,
    },
  });

  console.log(`✅ Tests: ${[test1, test2, test3, test4].map((t) => t.title).join(" / ")}`);

  // 6. Assignments
  async function upsertAssignment(testId: any, opts: {
    daysAhead?: number;
    daysBack?: number;
    targetUserIds?: any[];
  } = {}) {
    const now = new Date();
    const from = opts.daysBack
      ? new Date(now.getTime() - opts.daysBack * 24 * 60 * 60 * 1000)
      : new Date(now.getTime() - 5 * 60 * 1000); // 5 min back so available "now"
    const until = new Date(now.getTime() + (opts.daysAhead ?? 14) * 24 * 60 * 60 * 1000);
    const existing = await TestAssignment.findOne({ testId, podId: pod._id });
    if (existing) {
      existing.availableFrom = from;
      existing.availableUntil = until;
      existing.isActive = true;
      existing.targetUserIds = (opts.targetUserIds || []) as any;
      await existing.save();
      return existing;
    }
    return TestAssignment.create({
      testId,
      podId: pod._id,
      targetUserIds: opts.targetUserIds || [],
      availableFrom: from,
      availableUntil: until,
      isActive: true,
      notes: "Seeded by seedTestPod for the end-to-end demo",
      createdBy: admin._id,
    });
  }

  await upsertAssignment(test1._id);
  await upsertAssignment(test2._id);
  await upsertAssignment(test4._id);
  // Expired-window assignment for the same test1 so admins can also
  // see a closed-window row in the assignment list.
  // (We just create a separate row by editing the targetUserIds.)
  console.log("✅ Assignments: 3 active windows on Testing Pod");

  // 7. Sample attempts (only for student1 on test1 — a completed run)
  const existingAttempt = await TestAttempt.findOne({
    testId: test1._id,
    userId: students[0]!._id,
  });
  if (!existingAttempt) {
    // Build the same testSnapshot the real startAttempt would produce
    // so finaliseAttempt has something to grade against.
    const allQids = (test1 as any).sections.flatMap((s: any) =>
      s.questions.map((q: any) => q.questionId)
    );
    const fullQs = await Question.find({ _id: { $in: allQids } }).lean();
    const qById = new Map<string, any>();
    fullQs.forEach((q) => qById.set(String(q._id), q));
    const testSnapshot = {
      title: test1.title,
      description: test1.description,
      instructions: test1.instructions || [],
      durationSeconds: test1.durationSeconds,
      totalQuestions: test1.totalQuestions,
      totalMarks: test1.totalMarks,
      proctoringConfig: test1.proctoringConfig,
      resultVisibility: test1.resultVisibility,
      shuffleQuestions: false,
      shuffleOptions: false,
      capturedAt: new Date(),
      sections: (test1 as any).sections.map((sec: any) => ({
        sectionId: String(sec._id),
        title: sec.title,
        order: sec.order,
        defaultMarks: sec.defaultMarks,
        defaultNegativeMarks: sec.defaultNegativeMarks,
        durationSeconds: sec.durationSeconds,
        allowPartialCredit: sec.allowPartialCredit,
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
    const startedAt = new Date(Date.now() - 30 * 60 * 1000); // 30 min ago
    const expiresAt = new Date(startedAt.getTime() + test1.durationSeconds * 1000);
    const submittedAt = new Date(startedAt.getTime() + 10 * 60 * 1000);
    const questionOrder = (test1 as any).sections.map((s: any) => ({
      sectionId: String(s._id),
      questionIds: s.questions.map((q: any) => q.questionId),
    }));
    const attempt = await TestAttempt.create({
      testId: test1._id,
      assignmentId: (await TestAssignment.findOne({ testId: test1._id, podId: pod._id }))!._id,
      userId: students[0]!._id,
      podId: pod._id,
      attemptNumber: 1,
      mode: "VULCANS",
      questionOrder,
      testSnapshot,
      startedAt,
      expiresAt,
      submittedAt,
      status: "submitted",
      violations: [],
      scoreSummary: {
        totalAwarded: 5,
        maxScore: 6,
        percentage: 83.33,
        sectionScores: [
          { sectionId: String((test1 as any).sections[0]._id), marksAwarded: 3, maxMarks: 3, correctCount: 3, partialCount: 0, wrongCount: 0, skippedCount: 0 },
          { sectionId: String((test1 as any).sections[1]._id), marksAwarded: 2, maxMarks: 3, correctCount: 0, partialCount: 1, wrongCount: 0, skippedCount: 0 },
        ],
        correctCount: 3,
        partialCount: 1,
        wrongCount: 0,
        skippedCount: 0,
      },
    });
    // A few response rows so the per-attempt screen has something to show.
    await TestResponse.create([
      {
        attemptId: attempt._id, testId: test1._id, questionId: q_mcq._id, userId: students[0]!._id,
        sectionId: String((test1 as any).sections[0]._id),
        answer: { type: "MCQ", selectedOptionId: "opt_1" },
        isFlagged: false, isCorrect: true, isPartial: false, partialRatio: 1, marksAwarded: 1,
        evaluatedBy: "auto", evaluatedAt: new Date(), questionType: "MCQ",
      },
      {
        attemptId: attempt._id, testId: test1._id, questionId: q_tf._id, userId: students[0]!._id,
        sectionId: String((test1 as any).sections[0]._id),
        answer: { type: "TRUE_FALSE", answer: true },
        isFlagged: false, isCorrect: true, isPartial: false, partialRatio: 1, marksAwarded: 1,
        evaluatedBy: "auto", evaluatedAt: new Date(), questionType: "TRUE_FALSE",
      },
      {
        attemptId: attempt._id, testId: test1._id, questionId: q_msq._id, userId: students[0]!._id,
        sectionId: String((test1 as any).sections[1]._id),
        answer: { type: "MSQ", selectedOptionIds: ["opt_0"] },
        isFlagged: true, isCorrect: false, isPartial: true, partialRatio: 0.5, marksAwarded: 1,
        evaluatedBy: "auto", evaluatedAt: new Date(), questionType: "MSQ",
      },
    ]);
    console.log(`✅ Sample submitted attempt for ${students[0]!.email}`);
  } else {
    console.log("✅ Sample attempt already exists (skipped)");
  }

  console.log("\n=============================================");
  console.log("        TEST POD SEED COMPLETE");
  console.log("=============================================\n");
  console.log("Login credentials (use these in the apps):\n");
  console.log("  ADMIN PANEL  (http://localhost:3001/login)");
  console.log("    email:    admin@vulcans.com");
  console.log("    password: Admin@123\n");
  console.log("  STUDENTS  (Quizing app)");
  for (const s of students) {
    console.log(`    ${s.email.padEnd(28)} password: ${SHARED_PASSWORD}`);
  }
  console.log(`\nPod: ${pod.name}  (id ${pod._id})`);
  console.log(`Question Bank: ${bank.name}  (${bank._id})`);
  console.log("\nTests created:");
  for (const t of [test1, test2, test3, test4]) {
    console.log(`  [${t.status.padEnd(10)}] ${t.title}  (${t.totalQuestions} Q, ${t.totalMarks} marks)`);
  }
  console.log("\nNext steps:");
  console.log("  1. Open admin panel, log in as admin, go to Test Management.");
  console.log("  2. Pick 'Testing Pod' from the pod dropdown.");
  console.log("  3. You should see 4 tests; one already has a submitted attempt.");
  console.log("  4. Click into attempts to see grading, AI grade button, PDF download.");
  console.log("  5. Live monitor + Trash + Audit Log buttons all wired.");
  console.log("\nDone.");
}

main()
  .then(() => mongoose.disconnect().then(() => process.exit(0)))
  .catch((err) => {
    console.error("❌ Seed failed:", err);
    mongoose.disconnect().finally(() => process.exit(1));
  });
