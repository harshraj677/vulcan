import mongoose, { Schema, Document, Types } from "mongoose";
import {
  type AttemptStatus,
  type ViolationKind,
  type TestMode,
  ATTEMPT_STATUSES,
  VIOLATION_KINDS,
  TEST_MODES,
} from "../constants/testEnums.js";

// A single student's run at a test. The questionOrder snapshot is
// captured at start time so resume after browser-crash returns the
// same ordering (deterministic per attempt, not per request).

export interface IViolation {
  kind: ViolationKind;
  at: Date;
  detail?: string;
}

export interface ISectionScore {
  sectionId: string; // section subdocument _id (string)
  marksAwarded: number;
  maxMarks: number;
  correctCount: number;
  partialCount: number;
  wrongCount: number;
  skippedCount: number;
}

export interface IScoreSummary {
  totalAwarded: number;
  maxScore: number;
  percentage: number;
  sectionScores: ISectionScore[];
  // Counts roll up across sections — duplicated for cheap reads, kept
  // consistent inside submit's transaction.
  correctCount: number;
  partialCount: number;
  wrongCount: number;
  skippedCount: number;
}

export interface ITestAttempt extends Document {
  testId: Types.ObjectId;
  assignmentId: Types.ObjectId;
  userId: Types.ObjectId;
  podId: Types.ObjectId; // denormalised for pod-scoped analytics
  attemptNumber: number; // 1, 2, 3 ...
  mode: TestMode; // effective mode at start (test or assignment override)
  // Ordering snapshot — array of section/question ids in the order the
  // student sees them. Persisted so resume returns the same order.
  // Shape: [{ sectionId, questionIds: [Types.ObjectId] }, ...]
  questionOrder: Array<{ sectionId: string; questionIds: Types.ObjectId[] }>;
  startedAt: Date;
  expiresAt: Date; // startedAt + test.durationSeconds. Authoritative timer.
  submittedAt?: Date | null;
  status: AttemptStatus;
  violations: IViolation[];
  // Filled by submit handler — cheap to read alongside the attempt list
  // without joining the per-question responses.
  scoreSummary?: IScoreSummary;
  // Set when an admin overrides the score manually after grading.
  manualScoreOverride?: number | null;
  manualScoreNote?: string;
  createdAt: Date;
  updatedAt: Date;
}

const violationSchema = new Schema<IViolation>(
  {
    kind: { type: String, enum: VIOLATION_KINDS, required: true },
    at: { type: Date, default: Date.now },
    detail: { type: String },
  },
  { _id: false }
);

const sectionScoreSchema = new Schema<ISectionScore>(
  {
    sectionId: { type: String, required: true },
    marksAwarded: { type: Number, default: 0 },
    maxMarks: { type: Number, default: 0 },
    correctCount: { type: Number, default: 0 },
    partialCount: { type: Number, default: 0 },
    wrongCount: { type: Number, default: 0 },
    skippedCount: { type: Number, default: 0 },
  },
  { _id: false }
);

const scoreSummarySchema = new Schema<IScoreSummary>(
  {
    totalAwarded: { type: Number, default: 0 },
    maxScore: { type: Number, default: 0 },
    percentage: { type: Number, default: 0 },
    sectionScores: { type: [sectionScoreSchema], default: [] },
    correctCount: { type: Number, default: 0 },
    partialCount: { type: Number, default: 0 },
    wrongCount: { type: Number, default: 0 },
    skippedCount: { type: Number, default: 0 },
  },
  { _id: false }
);

const testAttemptSchema = new Schema<ITestAttempt>(
  {
    testId: { type: Schema.Types.ObjectId, ref: "Test", required: true, index: true },
    assignmentId: {
      type: Schema.Types.ObjectId,
      ref: "TestAssignment",
      required: true,
      index: true,
    },
    userId: { type: Schema.Types.ObjectId, ref: "User", required: true, index: true },
    podId: { type: Schema.Types.ObjectId, ref: "Pod", required: true, index: true },
    attemptNumber: { type: Number, required: true, min: 1 },
    mode: { type: String, enum: TEST_MODES, required: true },
    questionOrder: {
      type: [
        new Schema(
          {
            sectionId: { type: String, required: true },
            questionIds: [{ type: Schema.Types.ObjectId, ref: "Question" }],
          },
          { _id: false }
        ),
      ],
      default: [],
    },
    startedAt: { type: Date, required: true, default: Date.now },
    expiresAt: { type: Date, required: true, index: true },
    submittedAt: { type: Date, default: null },
    status: { type: String, enum: ATTEMPT_STATUSES, default: "in_progress", index: true },
    violations: { type: [violationSchema], default: [] },
    scoreSummary: { type: scoreSummarySchema, default: undefined },
    manualScoreOverride: { type: Number, default: null },
    manualScoreNote: { type: String, default: "" },
  },
  { timestamps: true }
);

// Enforce: only one IN_PROGRESS attempt per (user, test) at a time.
// We use a partial index so submitted/abandoned attempts aren't blocked.
testAttemptSchema.index(
  { userId: 1, testId: 1, status: 1 },
  {
    partialFilterExpression: { status: "in_progress" },
    name: "unique_in_progress_per_user_test",
  }
);
testAttemptSchema.index({ testId: 1, userId: 1, attemptNumber: 1 }, { unique: true });

export const TestAttempt = mongoose.model<ITestAttempt>("TestAttempt", testAttemptSchema);
