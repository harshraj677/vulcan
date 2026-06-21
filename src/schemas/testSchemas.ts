import { z } from "zod";
import {
  TEST_MODES,
  TEST_STATUSES,
  TEST_RESULT_VISIBILITY,
  TEST_VISIBILITY,
  VIOLATION_KINDS,
} from "../constants/testEnums.js";

// Reusable: 24-char Mongo ObjectId hex.
const objectId = z.string().regex(/^[a-fA-F0-9]{24}$/, "Invalid id");

export const proctoringSchema = z.object({
  fullscreen: z.boolean().default(false),
  blockCopyPaste: z.boolean().default(false),
  blockRightClick: z.boolean().default(false),
  monitorTabSwitch: z.boolean().default(false),
  recordVideo: z.boolean().default(false),
  recordAudio: z.boolean().default(false),
  maxViolations: z.number().int().min(0).max(100).default(0),
});

const questionRefSchema = z.object({
  questionId: objectId,
  marks: z.number().min(0).nullable().optional(),
  negativeMarks: z.number().min(0).nullable().optional(),
  isBonus: z.boolean().default(false),
  order: z.number().int().min(0),
});

// Dynamic pool spec — used when a section is configured to pick N
// random questions from one or more folders at attempt start instead
// of using a fixed question list. Must round-trip with ISectionPoolSpec
// on the Mongoose model; without this case in the zod schema the
// passthrough silently strips `pool` and the section saves with no
// questions, leaving the admin with a "0 questions" test.
const poolSpecSchema = z.object({
  folderIds: z.array(objectId).default([]),
  bankId: z.string().optional(),
  count: z.number().int().min(0).max(500),
  types: z.array(z.string()).optional(),
  difficulties: z.array(z.number().int().min(1).max(5)).optional(),
  subjects: z.array(z.string()).optional(),
  topics: z.array(z.string()).optional(),
  quotas: z
    .object({
      easy: z.number().int().min(0).optional(),
      medium: z.number().int().min(0).optional(),
      hard: z.number().int().min(0).optional(),
    })
    .optional(),
});

export const sectionSchema = z
  .object({
    title: z.string().trim().min(1).max(200),
    description: z.string().max(2000).default(""),
    order: z.number().int().min(0),
    defaultMarks: z.number().min(0).max(1000).default(1),
    defaultNegativeMarks: z.number().min(0).max(1000).default(0),
    durationSeconds: z.number().int().min(0).nullable().optional(),
    allowPartialCredit: z.boolean().default(true),
    questions: z.array(questionRefSchema).default([]),
    pool: poolSpecSchema.nullable().optional(),
  })
  // A pool section is unrunnable without folders to draw from. Catching
  // this at validation time avoids the "saved successfully but students
  // see 0 questions" silent failure we hit before.
  .refine(
    (s) => {
      // Only enforce when the section is actually in pool mode (no
      // explicit questions AND pool is set with count > 0). Draft tests
      // can still be saved with empty placeholder pool sections so
      // teachers can iterate; the check only blocks the "ready" state.
      if (!s.pool || (s.pool.count ?? 0) === 0) return true;
      if (s.questions && s.questions.length > 0) return true;
      return Array.isArray(s.pool.folderIds) && s.pool.folderIds.length > 0;
    },
    {
      path: ["pool", "folderIds"],
      message:
        "Pool section needs at least one folder to draw from — otherwise students see a blank test.",
    },
  );

// Base object (no refinements) so updateTestSchema can call .partial() on
// it — ZodEffects (the result of .refine) has no .partial().
const testBaseSchema = z
  .object({
    // Optional: required only for private tests (enforced in the refine
    // below). Public catalog tests have no pod.
    podId: objectId.nullable().optional(),
    folderId: objectId.nullable().optional(),
    title: z.string().trim().min(3).max(200),
    description: z.string().max(2000).default(""),
    instructions: z.array(z.string().max(500)).default([]),
    status: z.enum(TEST_STATUSES).default("draft"),
    mode: z.enum(TEST_MODES).default("VULCANS"),
    durationSeconds: z.number().int().min(60).max(60 * 60 * 12), // ≤ 12h
    sections: z.array(sectionSchema).min(1),
    proctoringConfig: proctoringSchema.optional(),
    maxAttemptsPerStudent: z.number().int().min(0).max(100).default(1),
    shuffleQuestions: z.boolean().default(false),
    shuffleOptions: z.boolean().default(false),
    resultVisibility: z.enum(TEST_RESULT_VISIBILITY).default("immediate"),
    includeInLeaderboard: z.boolean().default(true),
    // ── Public catalog (only meaningful when visibility === "public") ──
    visibility: z.enum(TEST_VISIBILITY).default("private"),
    price: z.number().min(0).max(1_000_000).default(0),
    isFree: z.boolean().default(false),
    validityDays: z.number().int().min(1).max(3650).nullable().default(null),
    publicAttempts: z.number().int().min(0).max(100).default(1),
    subscriptionTier: z.number().int().min(0).max(100).default(0),
    thumbnail: z.string().url().max(2000).nullable().optional(),
    summary: z.string().max(500).nullable().optional(),
    tags: z.array(z.string().max(40)).max(20).default([]),
    // ── Quiz licensing ──
    accessType: z.enum(["pod", "public", "subscription", "license"]).optional(),
    licenseSeats: z.number().int().min(0).max(1_000_000).optional(),
  });

export const createTestSchema = testBaseSchema
  .refine((d) => d.visibility === "public" || !!d.podId, {
    message: "podId is required for private tests",
    path: ["podId"],
  })
  .refine((d) => d.visibility !== "public" || d.isFree || d.price > 0, {
    message: "A paid public test needs a price greater than 0",
    path: ["price"],
  });

export const updateTestSchema = testBaseSchema.partial().extend({
  // status transitions are validated server-side; here we just allow
  // the field to appear in a partial update.
  status: z.enum(TEST_STATUSES).optional(),
});

// Composite payload for POST /tests/with-assignment. The assignment
// part is a stripped-down assignmentSchema — no testId (it's filled
// from the just-created test) and no podId requirement here (the
// server uses the test's pod by default).
export const createWithAssignmentSchema = z.object({
  test: createTestSchema,
  assignment: z
    .object({
      podId: objectId,
      targetUserIds: z.array(objectId).default([]),
      availableFrom: z.coerce.date(),
      availableUntil: z.coerce.date(),
      maxAttemptsOverride: z.number().int().min(0).max(100).nullable().optional(),
      modeOverride: z.enum(TEST_MODES).nullable().optional(),
      notes: z.string().max(500).default(""),
    })
    .refine((d) => d.availableUntil > d.availableFrom, {
      path: ["availableUntil"],
      message: "availableUntil must be after availableFrom",
    })
    .optional(),
});

export const assignmentSchema = z.object({
  testId: objectId,
  podId: objectId,
  targetUserIds: z.array(objectId).default([]),
  availableFrom: z.coerce.date(),
  availableUntil: z.coerce.date(),
  maxAttemptsOverride: z.number().int().min(0).max(100).nullable().optional(),
  modeOverride: z.enum(TEST_MODES).nullable().optional(),
  notes: z.string().max(500).default(""),
}).refine((d) => d.availableUntil > d.availableFrom, {
  path: ["availableUntil"],
  message: "availableUntil must be after availableFrom",
});

export const updateAssignmentSchema = z.object({
  targetUserIds: z.array(objectId).optional(),
  availableFrom: z.coerce.date().optional(),
  availableUntil: z.coerce.date().optional(),
  maxAttemptsOverride: z.number().int().min(0).max(100).nullable().optional(),
  modeOverride: z.enum(TEST_MODES).nullable().optional(),
  notes: z.string().max(500).optional(),
  isActive: z.boolean().optional(),
});

export const folderSchema = z.object({
  name: z.string().trim().min(1).max(120),
  podId: objectId,
  parentFolderId: objectId.nullable().optional(),
  description: z.string().max(1000).optional(),
  tags: z.array(z.string().max(50)).default([]),
  icon: z.string().max(60).optional(),
  color: z.string().max(20).optional(),
});

// ==================== STUDENT-SIDE PAYLOADS ====================

// Answer shapes per question type. Used by saveAnswer validator —
// we discriminate on `type` and let zod enforce the right body shape
// so the grading service never has to defensive-cast its inputs.
const mcqAnswer = z.object({ type: z.literal("MCQ"), selectedOptionId: z.string().regex(/^opt_\d+$/) });
const msqAnswer = z.object({ type: z.literal("MSQ"), selectedOptionIds: z.array(z.string().regex(/^opt_\d+$/)).max(50) });
const tfAnswer = z.object({ type: z.literal("TRUE_FALSE"), answer: z.boolean().optional(), value: z.boolean().optional() }).refine(
  (d) => typeof d.answer === "boolean" || typeof d.value === "boolean",
  { message: "answer (or legacy value) is required" }
);
const numAnswer = z.object({ type: z.literal("NUMERICAL"), value: z.number().finite() });
const fillAnswer = z.object({
  type: z.literal("FILL_BLANK"),
  blanks: z.array(z.object({ id: z.string().regex(/^b_\d+$/), answer: z.string().max(500) })).max(50),
});
const matchAnswer = z.object({
  type: z.literal("MATCH"),
  pairs: z.array(z.object({ leftId: z.string().regex(/^L\d+$/), rightId: z.string().regex(/^R\d+$/) })).max(50),
});
const orderAnswer = z.object({
  type: z.literal("ORDER"),
  order: z.array(z.string().regex(/^\d+$/)).max(50),
});
const shortAnswer = z.object({ type: z.literal("SHORT_ANSWER"), text: z.string().max(5000) });
const essayAnswer = z.object({
  type: z.literal("ESSAY"),
  text: z.string().max(50_000),
  wordCount: z.number().int().nonnegative().optional(),
});

export const answerSchema = z.discriminatedUnion("type", [
  mcqAnswer, msqAnswer, tfAnswer as any, numAnswer, fillAnswer, matchAnswer, orderAnswer, shortAnswer, essayAnswer,
]);

export const saveAnswerSchema = z.object({
  questionId: objectId,
  // Answer may be null (skipped/cleared) — explicitly allowed.
  answer: z.union([answerSchema, z.null()]),
  flagged: z.boolean().optional(),
  isFlagged: z.boolean().optional(),
  sectionId: z.string().max(120).optional(),
});

export const submitAttemptSchema = z.object({
  autoSubmit: z.boolean().optional(),
  violations: z.array(z.object({
    kind: z.enum(VIOLATION_KINDS),
    at: z.union([z.string(), z.coerce.date()]).optional(),
    detail: z.string().max(500).optional(),
  })).max(500).optional(),
});

export const startAttemptSchema = z.object({
  assignmentId: objectId.optional(),
  inviteId: objectId.optional(),
});

// ==================== ADMIN GRADING ====================

export const gradeResponseSchema = z.object({
  marksAwarded: z.number(),
  graderNote: z.string().max(2000).optional(),
  isCorrect: z.boolean().optional(),
  isPartial: z.boolean().optional(),
  partialRatio: z.number().min(0).max(1).optional(),
});

// ==================== BULK OPS ====================

export const bulkMoveSchema = z.object({
  testIds: z.array(objectId).min(1).max(500),
  folderId: objectId.nullable(),
});

export const bulkDeleteSchema = z.object({
  testIds: z.array(objectId).min(1).max(500),
  reason: z.string().max(500).optional(),
});

export const bulkStatusSchema = z.object({
  testIds: z.array(objectId).min(1).max(500),
  status: z.enum(TEST_STATUSES),
});

export const bulkAssignSchema = z.object({
  testId: objectId,
  podIds: z.array(objectId).min(1).max(100),
  availableFrom: z.coerce.date(),
  availableUntil: z.coerce.date(),
  modeOverride: z.enum(TEST_MODES).nullable().optional(),
  maxAttemptsOverride: z.number().int().min(0).max(100).nullable().optional(),
}).refine((d) => d.availableUntil > d.availableFrom, {
  path: ["availableUntil"],
  message: "availableUntil must be after availableFrom",
});

// ==================== IN-ATTEMPT QUESTION FLAGGING ====================

export const flagQuestionSchema = z.object({
  questionId: objectId,
  reason: z.string().max(500),
});
