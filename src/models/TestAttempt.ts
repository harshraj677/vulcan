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

// Snapshot of test content captured at attempt start. Grading and the
// student questions endpoint read from this — never from the live Test
// doc — so mid-window edits to the source test don't change scoring
// for already-running attempts. Stored inline (one fat document per
// attempt) because: (a) it's read-mostly, (b) it always loads
// together with the attempt, (c) it avoids a costly join on the
// hot submit path.
export interface IAttemptQuestionSnapshot {
  questionId: Types.ObjectId;
  marks: number | null;
  negativeMarks: number | null;
  isBonus: boolean;
  order: number;
  // Full question content frozen at start time.
  type: string;
  content: string;
  instructions?: string;
  payload: any; // raw QB Question.payload (incl. correct answers — never sent to client)
  difficulty?: any;
  subject?: string;
  topic?: string;
  tags?: string[];
  defaultMark?: number;
}

export interface IAttemptSectionSnapshot {
  sectionId: string;
  title: string;
  order: number;
  defaultMarks: number;
  defaultNegativeMarks: number;
  durationSeconds?: number | null;
  allowPartialCredit: boolean;
  questions: IAttemptQuestionSnapshot[];
}

export interface IAttemptTestSnapshot {
  title: string;
  description?: string;
  instructions: string[];
  durationSeconds: number;
  totalQuestions: number;
  totalMarks: number;
  proctoringConfig: any;
  resultVisibility: string;
  shuffleQuestions: boolean;
  shuffleOptions: boolean;
  sections: IAttemptSectionSnapshot[];
  // The test version captured. If Test gets a version field later,
  // store it here for traceability.
  capturedAt: Date;
}

export interface ITestAttempt extends Document {
  testId: Types.ObjectId;
  // How the student was allowed in. "assignment" = pod/purchase
  // TestAssignment (assignmentId set). "subscription" = active plan
  // covers the test's tier (subscriptionId set, no assignment/pod).
  accessVia: "assignment" | "subscription" | "license" | "public";
  assignmentId?: Types.ObjectId | null;
  subscriptionId?: Types.ObjectId | null;
  userId: Types.ObjectId;
  podId?: Types.ObjectId | null; // denormalised for pod-scoped analytics; null for subscription/public
  // Soft-delete (cascaded when the parent test is trashed). deletionId groups
  // a cascade so it can be restored/purged together with the test.
  deletedAt?: Date | null;
  deletionId?: string | null;
  attemptNumber: number; // 1, 2, 3 ...
  mode: TestMode; // effective mode at start (test or assignment override)
  // Ordering snapshot — array of section/question ids in the order the
  // student sees them. Persisted so resume returns the same order.
  // Shape: [{ sectionId, questionIds: [Types.ObjectId] }, ...]
  questionOrder: Array<{ sectionId: string; questionIds: Types.ObjectId[] }>;
  // Frozen test content. Loaded on every grading + student-view path.
  testSnapshot?: IAttemptTestSnapshot;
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
  // Penalty applied if the attempt was submitted past the assignment
  // window (late submission). Affects scoreSummary.totalAwarded.
  latePenaltyPercent?: number;
  // Last time the client pinged. Heartbeats run every ~30s during an
  // active attempt; long gaps indicate the browser was offline or the
  // proctoring client was tampered with.
  lastHeartbeatAt?: Date | null;
  heartbeatGapsCount?: number; // # of >2× expected interval gaps recorded
  // Server-detected anomalies surfaced on the attempt detail page. Set
  // by the submit handler and the heartbeat handler, never by the
  // client directly.
  //   - "no-heartbeat"            never received a heartbeat during attempt
  //   - "heartbeat-gap"           a single >120s gap during active attempt
  //   - "violation-kind-mismatch" client reported violations the config doesn't enforce
  //   - "violation-count-overshoot" reported violations exceed maxViolations but reason wasn't "violation"
  //   - "zero-violations-strict"  strict proctoring config but zero violations reported
  suspiciousFlags?: string[];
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
    accessVia: {
      type: String,
      enum: ["assignment", "subscription", "license", "public"],
      default: "assignment",
      index: true,
    },
    // Optional: assignment-based attempts set assignmentId+podId;
    // subscription-based attempts set subscriptionId and leave both null.
    assignmentId: {
      type: Schema.Types.ObjectId,
      ref: "TestAssignment",
      default: null,
      index: true,
    },
    subscriptionId: { type: Schema.Types.ObjectId, ref: "Subscription", default: null },
    userId: { type: Schema.Types.ObjectId, ref: "User", required: true, index: true },
    podId: { type: Schema.Types.ObjectId, ref: "Pod", default: null, index: true },
    deletedAt: { type: Date, default: null, index: true },
    deletionId: { type: String, default: null },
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
    latePenaltyPercent: { type: Number, default: 0 },
    lastHeartbeatAt: { type: Date, default: null },
    heartbeatGapsCount: { type: Number, default: 0 },
    suspiciousFlags: { type: [String], default: [] },
    // Schemaless Mixed for the snapshot — its shape is fully described
    // by IAttemptTestSnapshot but Mongoose Mixed sidesteps the cost of
    // duplicating the entire Test schema graph here.
    testSnapshot: { type: Schema.Types.Mixed, default: undefined },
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

// --- Hot-query indexes (added in the index-audit pass) ---
//
// The autoSubmit worker runs every 30s and queries:
//   find({ status: "in_progress", expiresAt: { $lte: cutoff } })
// Without a compound index it falls back to a scan of one of the
// single-field indexes and then a fetch+filter for the other. The
// compound is the difference between O(n) and O(log n) for that sweep.
testAttemptSchema.index({ status: 1, expiresAt: 1 }, { name: "worker_expired_inprogress" });

// Admin "attempts for this test" list, optionally filtered by status,
// always sorted by startedAt desc. The trailing -1 lets Mongo use the
// index for the sort, not just the filter.
testAttemptSchema.index(
  { testId: 1, status: 1, startedAt: -1 },
  { name: "admin_attempts_by_test" }
);

// startAttempt's "how many prior submitted attempts does this user
// have?" cap check. The existing partial unique index covers only
// in_progress rows, so this fills the gap for the {$ne:"in_progress"}
// count.
testAttemptSchema.index(
  { testId: 1, userId: 1, status: 1 },
  { name: "attempts_per_user_test_status" }
);

export const TestAttempt = mongoose.model<ITestAttempt>("TestAttempt", testAttemptSchema);
