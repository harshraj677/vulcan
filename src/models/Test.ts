import mongoose, { Schema, Document, Types } from "mongoose";
import { randomBytes } from "crypto";
import {
  type TestMode,
  type TestStatus,
  type TestResultVisibility,
  type TestVisibility,
  TEST_MODES,
  TEST_STATUSES,
  TEST_RESULT_VISIBILITY,
  TEST_VISIBILITY,
} from "../constants/testEnums.js";

// A Test owns its sections inline. Sections aren't queried independently
// at scale — admin-edit and student-take both want the whole test —
// so paying the join cost of a separate collection isn't worth it.
// Question content stays in the Question collection; sections only
// hold references with per-test mark overrides.

export interface ITestQuestionRef {
  questionId: Types.ObjectId;
  // Per-question overrides (fall back to section defaults if null)
  marks?: number | null;
  negativeMarks?: number | null;
  isBonus?: boolean; // contributes to score but not to maxScore
  order: number;     // explicit ordering within the section
}

// Dynamic-pool spec for sections that draw questions from a folder /
// folder list at attempt-start time rather than baking a fixed list
// into the test. Per-attempt sampling means two students see different
// questions from the same pool; same student resuming sees the same
// set because the snapshot freezes the resolved IDs.
//
// `quotas` overrides `count` when set — counts come from the sum of
// easy + medium + hard. When `quotas` is unset, `count` drives a
// flat uniform sample across the filtered pool.
export interface ISectionPoolSpec {
  folderIds: Types.ObjectId[];       // pool draws from these folders (union)
  bankId?: string;                    // optional restriction
  count: number;                      // total to draw (or sum-of-quotas)
  types?: string[];                   // QuestionType filter
  difficulties?: number[];            // 1=easy 2=medium 3=hard
  subjects?: string[];
  topics?: string[];
  quotas?: { easy?: number; medium?: number; hard?: number };
}

export interface ITestSection {
  _id?: Types.ObjectId;
  title: string;
  description?: string;
  order: number;
  defaultMarks: number;
  defaultNegativeMarks: number;
  durationSeconds?: number | null; // optional per-section timer
  allowPartialCredit: boolean;     // affects MSQ/MATCH/FILL_BLANK grading
  // A section uses ONE of these two modes:
  //   - questions[]: explicit list (manual selection)
  //   - pool:        dynamic resolution at attempt start
  // When pool is set, `questions[]` is empty at create time and gets
  // populated per-attempt inside the testSnapshot.
  questions: ITestQuestionRef[];
  pool?: ISectionPoolSpec | null;
}

// Must round-trip with the Quizing app's ProctoringConfig type. Field
// names match the client side exactly; do not rename in isolation.
export interface IProctoringConfig {
  fullscreen: boolean;
  blockCopyPaste: boolean;
  blockRightClick: boolean;
  monitorTabSwitch: boolean;
  recordVideo: boolean;
  recordAudio: boolean;
  maxViolations: number; // 0 = no auto-submit on violations
}

export interface ITest extends Document {
  // null only when visibility === "public" (catalog tests have no pod).
  podId: Types.ObjectId | null;
  folderId: Types.ObjectId | null;
  title: string;
  description?: string;
  instructions: string[]; // bullet rules shown on pre-test screen
  status: TestStatus;
  mode: TestMode; // default layout; assignment can override
  durationSeconds: number; // total test duration
  sections: ITestSection[];
  proctoringConfig: IProctoringConfig;
  // ── Public catalog (visibility === "public" only) ──────────────────
  // A public test is sold on the website. Buying it mints a per-buyer
  // TestAssignment; these fields seed that assignment + the store card.
  visibility: TestVisibility;
  price: number;          // ₹, in major units. Ignored when isFree.
  isFree: boolean;        // free public test — skips checkout, mints directly
  validityDays: number | null;  // access window after purchase; null = lifetime
  publicAttempts: number; // attempt cap once owned; 0 = unlimited
  // Subscription access: 0 = not included in any plan. N ≥ 1 means a
  // subscriber whose plan level ≥ N can take this test without buying it.
  subscriptionTier: number;
  // ── Quiz licensing ────────────────────────────────────────────────
  // How students gain access to THIS test (exactly one mode):
  //  - "pod"          : institutional — via a pod TestAssignment (default)
  //  - "public"       : open — any signed-in user can take it (board/free)
  //  - "subscription" : tier-gated (see subscriptionTier)
  //  - "license"      : admin issues per-student seats (see TestLicense)
  accessType: "pod" | "public" | "subscription" | "license";
  // Short human-friendly shareable id, e.g. "QZ-7F3K9A". Auto-generated.
  testCode: string;
  // For accessType "license": total seats (0 = unlimited). Issued licenses
  // are counted against this cap.
  licenseSeats: number;
  // Store-card metadata (only meaningful for public tests).
  thumbnail?: string | null;
  summary?: string | null; // short marketing blurb, distinct from description
  tags: string[];
  // Attempt policy
  maxAttemptsPerStudent: number; // 0 = unlimited
  shuffleQuestions: boolean;
  shuffleOptions: boolean;
  // Results / leaderboard
  resultVisibility: TestResultVisibility;
  includeInLeaderboard: boolean;
  // Computed, kept on the document for cheap list-page rendering.
  // Recomputed on every section/question edit; never trust on write.
  totalQuestions: number;
  totalMarks: number;
  // Soft-delete
  deletedAt?: Date | null;
  deletedBy?: Types.ObjectId | null;
  deletionReason?: string | null;
  deletionId?: string | null;
  purgeAfter?: Date | null;
  createdBy: Types.ObjectId;
  updatedBy?: Types.ObjectId;
  createdAt: Date;
  updatedAt: Date;
}

const questionRefSchema = new Schema<ITestQuestionRef>(
  {
    questionId: { type: Schema.Types.ObjectId, ref: "Question", required: true },
    marks: { type: Number, default: null },
    negativeMarks: { type: Number, default: null },
    isBonus: { type: Boolean, default: false },
    order: { type: Number, required: true },
  },
  { _id: false }
);

const poolSpecSchema = new Schema<ISectionPoolSpec>(
  {
    folderIds: [{ type: Schema.Types.ObjectId, ref: "QuestionFolder" }],
    bankId: { type: String },
    count: { type: Number, required: true, min: 1, max: 200 },
    types: { type: [String], default: [] },
    difficulties: { type: [Number], default: [] },
    subjects: { type: [String], default: [] },
    topics: { type: [String], default: [] },
    quotas: {
      easy: { type: Number, default: 0, min: 0 },
      medium: { type: Number, default: 0, min: 0 },
      hard: { type: Number, default: 0, min: 0 },
    },
  },
  { _id: false }
);

const sectionSchema = new Schema<ITestSection>(
  {
    title: { type: String, required: true, trim: true },
    description: { type: String, default: "" },
    order: { type: Number, required: true },
    defaultMarks: { type: Number, default: 1, min: 0 },
    defaultNegativeMarks: { type: Number, default: 0, min: 0 },
    durationSeconds: { type: Number, default: null, min: 0 },
    allowPartialCredit: { type: Boolean, default: true },
    questions: { type: [questionRefSchema], default: [] },
    pool: { type: poolSpecSchema, default: null },
  },
  { _id: true }
);

const proctoringSchema = new Schema<IProctoringConfig>(
  {
    fullscreen: { type: Boolean, default: false },
    blockCopyPaste: { type: Boolean, default: false },
    blockRightClick: { type: Boolean, default: false },
    monitorTabSwitch: { type: Boolean, default: false },
    recordVideo: { type: Boolean, default: false },
    recordAudio: { type: Boolean, default: false },
    maxViolations: { type: Number, default: 0, min: 0 },
  },
  { _id: false }
);

const testSchema = new Schema<ITest>(
  {
    podId: {
      type: Schema.Types.ObjectId,
      ref: "Pod",
      // Required for private tests; public catalog tests have no pod.
      required: function (this: ITest) {
        return this.visibility !== "public";
      },
      default: null,
      index: true,
    },
    folderId: { type: Schema.Types.ObjectId, ref: "TestFolder", default: null, index: true },
    title: { type: String, required: [true, "Test title is required"], trim: true },
    description: { type: String, default: "" },
    instructions: { type: [String], default: [] },
    status: { type: String, enum: TEST_STATUSES, default: "draft", index: true },
    mode: { type: String, enum: TEST_MODES, default: "VULCANS" },
    visibility: {
      type: String,
      enum: TEST_VISIBILITY,
      default: "private",
      index: true,
    },
    price: { type: Number, default: 0, min: 0 },
    isFree: { type: Boolean, default: false },
    validityDays: { type: Number, default: null, min: 1 },
    publicAttempts: { type: Number, default: 1, min: 0 },
    subscriptionTier: { type: Number, default: 0, min: 0, index: true },
    accessType: {
      type: String,
      enum: ["pod", "public", "subscription", "license"],
      default: "pod",
      index: true,
    },
    testCode: { type: String, unique: true, sparse: true, index: true },
    licenseSeats: { type: Number, default: 0, min: 0 },
    thumbnail: { type: String, default: null },
    summary: { type: String, default: null },
    tags: { type: [String], default: [] },
    durationSeconds: { type: Number, required: true, min: 60 },
    sections: { type: [sectionSchema], default: [] },
    proctoringConfig: { type: proctoringSchema, default: () => ({}) },
    maxAttemptsPerStudent: { type: Number, default: 1, min: 0 },
    shuffleQuestions: { type: Boolean, default: false },
    shuffleOptions: { type: Boolean, default: false },
    resultVisibility: {
      type: String,
      enum: TEST_RESULT_VISIBILITY,
      default: "immediate",
    },
    includeInLeaderboard: { type: Boolean, default: true },
    totalQuestions: { type: Number, default: 0 },
    totalMarks: { type: Number, default: 0 },
    deletedAt: { type: Date, default: null, index: true },
    deletedBy: { type: Schema.Types.ObjectId, ref: "Admin", default: null },
    deletionReason: { type: String, default: null },
    deletionId: { type: String, default: null, index: true },
    purgeAfter: { type: Date, default: null, index: true },
    createdBy: { type: Schema.Types.ObjectId, ref: "Admin", required: true },
    updatedBy: { type: Schema.Types.ObjectId, ref: "Admin" },
  },
  { timestamps: true }
);

// Soft-delete guard.
const excludeSoftDeleted = function (this: any, next: () => void) {
  const opts = this.getOptions ? this.getOptions() : {};
  if (opts && opts.withDeleted) return next();
  const q = this.getQuery();
  if (q.deletedAt === undefined) {
    this.setQuery({ ...q, deletedAt: null });
  }
  next();
};
testSchema.pre(
  ["find", "findOne", "findOneAndUpdate", "countDocuments", "updateMany", "updateOne"] as any,
  excludeSoftDeleted
);

// Keep totalQuestions/totalMarks in sync with sections on every save.
// Computed on save (not on every read) because list pages want it cheap.
//
// Pool sections contribute by their declared `count` × `defaultMarks`
// since the actual question identities are only resolved at
// attempt-start. Without this admins would see "0 questions / 0 marks"
// on a pool-only test, which would be confusing.
testSchema.pre("save", function (next) {
  // Assign a friendly shareable code once, on first save.
  if (!this.testCode) {
    // Crockford-ish base32 (no ambiguous chars), 6 chars → ~1B space.
    const alphabet = "ABCDEFGHJKMNPQRSTUVWXYZ23456789";
    const bytes = randomBytes(6);
    let code = "";
    for (let i = 0; i < 6; i++) code += alphabet[bytes[i]! % alphabet.length];
    this.testCode = `QZ-${code}`;
  }

  let qCount = 0;
  let marks = 0;
  for (const sec of this.sections) {
    if (sec.pool && sec.pool.count > 0 && sec.questions.length === 0) {
      // Quotas (easy/medium/hard) are only meaningful when at least one
      // is non-zero. Mongoose's default `{0,0,0}` for `quotas` would
      // otherwise short-circuit the sum to zero even when `count` says
      // we want 10 questions — silently breaking pool-mode templates.
      const quotas = sec.pool.quotas;
      const quotaSum = quotas
        ? (quotas.easy || 0) + (quotas.medium || 0) + (quotas.hard || 0)
        : 0;
      const poolCount = quotaSum > 0 ? quotaSum : sec.pool.count;
      qCount += poolCount;
      marks += poolCount * (sec.defaultMarks ?? 0);
    } else {
      for (const q of sec.questions) {
        qCount += 1;
        if (q.isBonus) continue;
        const m = q.marks ?? sec.defaultMarks ?? 0;
        marks += m;
      }
    }
  }
  this.totalQuestions = qCount;
  this.totalMarks = marks;
  next();
});

testSchema.index({ podId: 1, folderId: 1, status: 1 });
testSchema.index({ podId: 1, title: 1 });
// Trash / active-list queries filter by deletedAt; this avoids a collection
// scan when listing a pod's recycle bin or its live tests at scale.
testSchema.index({ podId: 1, deletedAt: 1 });

// Browse page sorts every test list by updatedAt desc. The compound
// lets a single index cover both the pod-filter and the sort, so
// pagination doesn't pay an in-memory sort cost per request.
testSchema.index({ podId: 1, updatedAt: -1 }, { name: "browse_tests_recent" });

// Public catalog feed: only published public tests, newest first. Covers
// both the visibility+status filter and the updatedAt sort in one index.
testSchema.index(
  { visibility: 1, status: 1, updatedAt: -1 },
  { name: "public_catalog_recent" }
);

export const Test = mongoose.model<ITest>("Test", testSchema);
