import mongoose, { Schema, Document, Types } from "mongoose";
import { normalizeContent, buildCanonical, computeContentHash } from "../utils/questionNormalize.js";
import {
  type QuestionType,
  type BloomLevel,
  type DifficultyLevel,
  type QuestionSource,
  QUESTION_TYPES,
  BLOOM_LEVELS,
  DIFFICULTY_LEVELS,
  QUESTION_SOURCES,
} from "../constants/enums.js";

// --- Payload sub-interfaces per question type ---

export interface IMCQPayload {
  options: { text: string; isCorrect: boolean }[];
}

export interface IMSQPayload {
  options: { text: string; isCorrect: boolean }[];
  partialCredit: boolean;
}

export interface IFillBlankPayload {
  blanks: { acceptedAnswers: string[] }[];
}

export interface ITrueFalsePayload {
  correctAnswer: boolean;
  explanation?: string;
}

export interface INumericalPayload {
  correctValue: number;
  tolerance: number;
  unit?: string;
}

export interface IMatchPayload {
  pairs: { left: string; right: string }[];
}

export interface IOrderPayload {
  correctOrder: string[];
}

export type QuestionPayload =
  | IMCQPayload
  | IMSQPayload
  | IFillBlankPayload
  | ITrueFalsePayload
  | INumericalPayload
  | IMatchPayload
  | IOrderPayload;

// --- Media attachment ---

export interface IMediaAttachment {
  url: string;
  type: "image" | "audio" | "video";
  altText?: string;
  sizeBytes?: number;
}

// --- Progressive Hint (inspired by Moodle's question_hints) ---

export interface IQuestionHint {
  text: string; // HTML-supported hint text
  penalty: number; // 0-1 fraction deducted when this hint is shown (e.g. 0.25 = 25%)
  shownAfterAttempt: number; // 1 = after 1st wrong, 2 = after 2nd wrong, etc.
  clearWrongAnswers?: boolean; // if true, student keeps wrong answers marked; if false, resets
}

// --- Main Question interface ---

export interface IQuestion extends Document {
  tenantId: string;
  bankId: string;
  folderId?: Types.ObjectId;
  type: QuestionType;
  // Short student-facing instruction shown above the stem (e.g. "Choose
  // the correct option", "Show your work"). Optional; admin UI defaults
  // it per type at create-time.
  instructions?: string;
  content: string; // HTML from TipTap editor
  payload: QuestionPayload;
  difficulty: DifficultyLevel;
  bloomLevel?: BloomLevel;
  subject: string;
  topic: string;
  subtopic?: string;
  tags: string[];
  media: IMediaAttachment[];
  source: QuestionSource;
  isActive: boolean;
  version: number;
  // --- Moodle-inspired grading fields ---
  defaultMark: number; // Moodle: defaultmark — max points this question is worth
  penalty: number; // Moodle: penalty — 0-1 fraction deducted per wrong attempt (for adaptive mode)
  hints: IQuestionHint[]; // Moodle: question_hints — progressive hints with penalties
  generalFeedback: string; // Moodle: general feedback shown to all after attempt regardless of correctness
  correctFeedback?: string; // shown when answer is fully correct
  incorrectFeedback?: string; // shown when answer is fully wrong
  partiallyCorrectFeedback?: string; // shown when answer is partially correct
  explanation: string; // detailed explanation of why the correct answer is correct (shown after answering)
  // --- Moodle-inspired workflow fields ---
  status: "draft" | "ready" | "hidden"; // Moodle: question_versions.status
  idNumber?: string; // Moodle: idnumber — external reference ID for cross-system linking
  // --- Grading mode: how the student's submission is judged ---
  // "static" = use answer key with the deterministic / fuzzy evaluator (default).
  // "ai"     = pass question + answer key + student answer to Gemini and
  //            let it judge with reasoning. Catches synonyms/near-matches.
  gradingMode: "static" | "ai";
  // --- Quality fields ---
  qualityScore?: number;
  qualityStatus: "pending" | "approved" | "rejected" | "needs_review";
  duplicateOf?: Types.ObjectId;
  contentHash?: string;
  canonical_question?: string | null;
  normalized?: string | null;
  rubricId?: Types.ObjectId;
  createdBy: Types.ObjectId;
  updatedBy?: Types.ObjectId;
  // --- Soft-delete / recycle-bin fields ---
  // deletedAt null = active; non-null = soft-deleted (in recycle bin).
  // deletionId groups every doc soft-deleted in one cascade so restore
  // can bring them back together. purgeAfter is when the auto-purge cron
  // will permanently remove this doc (deletedAt + retention window).
  deletedAt?: Date | null;
  deletedBy?: Types.ObjectId | null;
  deletionReason?: string | null;
  deletionId?: string | null;   // UUID stamping the cascade group
  purgeAfter?: Date | null;
  createdAt: Date;
  updatedAt: Date;
}

const mediaAttachmentSchema = new Schema(
  {
    url: { type: String, required: true },
    type: { type: String, enum: ["image", "audio", "video"], required: true },
    altText: { type: String, default: "" },
    sizeBytes: { type: Number },
  },
  { _id: false }
);

// Progressive hint sub-schema (Moodle-inspired)
const hintSchema = new Schema(
  {
    text: { type: String, required: true },
    penalty: { type: Number, required: true, min: 0, max: 1 },
    shownAfterAttempt: { type: Number, required: true, min: 1 },
    clearWrongAnswers: { type: Boolean, default: false },
  },
  { _id: false }
);

const questionSchema = new Schema<IQuestion>(
  {
    // tenantId and bankId stay as String to match QuestionBank/
    // QuestionFolder which use String tenantId, and to match the
    // application-level "default" sentinel value used for the single-
    // tenant deployment. Switching these to ObjectId broke creates with
    // "Cast to ObjectId failed for value 'default'". If multi-tenant
    // ObjectId references are needed later, all four models + every
    // controller that constructs filters need to migrate together.
    tenantId: {
      type: String,
      required: [true, "Tenant ID is required"],
      index: true,
    },
    bankId: {
      type: String,
      required: [true, "Question Bank ID is required"],
      index: true,
    },
    folderId: {
      type: Schema.Types.ObjectId,
      ref: "QuestionFolder",
      default: null,
      index: true,
    },
    type: {
      type: String,
      enum: {
        values: QUESTION_TYPES,
        message: "Invalid question type: {VALUE}",
      },
      required: [true, "Question type is required"],
    },
    instructions: {
      type: String,
      default: "",
      trim: true,
    },
    content: {
      type: String,
      required: [true, "Question content is required"],
      trim: true,
    },
    payload: {
      type: Schema.Types.Mixed,
      required: [true, "Question payload is required"],
    },
    difficulty: {
      type: Number,
      enum: {
        values: DIFFICULTY_LEVELS,
        message: "Difficulty must be between 1 and 5, got {VALUE}",
      },
      required: [true, "Difficulty level is required"],
    },
    bloomLevel: {
      type: String,
      enum: {
        values: BLOOM_LEVELS,
        message: "Invalid Bloom level: {VALUE}",
      },
      default: null,
    },
    subject: {
      type: String,
      required: [true, "Subject is required"],
      trim: true,
    },
    topic: {
      type: String,
      required: [true, "Topic is required"],
      trim: true,
    },
    subtopic: {
      type: String,
      trim: true,
      default: null,
    },
    tags: {
      type: [String],
      default: [],
    },
    media: {
      type: [mediaAttachmentSchema],
      default: [],
      validate: [
        {
          validator: (val: IMediaAttachment[]) => val.length <= 5,
          message: "Maximum 5 media attachments allowed",
        },
      ],
    },
    source: {
      type: String,
      enum: {
        values: QUESTION_SOURCES,
        message: "Invalid question source: {VALUE}",
      },
      default: "MANUAL",
    },
    isActive: {
      type: Boolean,
      default: true,
    },
    version: {
      type: Number,
      default: 1,
      min: 1,
    },
    // --- Moodle-inspired grading ---
    defaultMark: {
      type: Number,
      default: 1,
      min: 0,
    },
    penalty: {
      type: Number,
      default: 0,
      min: 0,
      max: 1,
    },
    hints: {
      type: [hintSchema],
      default: [],
    },
    generalFeedback: {
      type: String,
      default: "",
    },
    correctFeedback: {
      type: String,
      default: "",
    },
    incorrectFeedback: {
      type: String,
      default: "",
    },
    partiallyCorrectFeedback: {
      type: String,
      default: "",
    },
    explanation: {
      type: String,
      default: "",
    },
    // --- Workflow ---
    status: {
      type: String,
      enum: ["draft", "ready", "hidden"],
      default: "ready",
      index: true,
    },
    idNumber: {
      type: String,
      default: null,
      trim: true,
    },
    gradingMode: {
      type: String,
      enum: ["static", "ai"],
      default: "static",
    },
    createdBy: {
      type: Schema.Types.ObjectId,
      ref: "Admin",
      required: [true, "Created by is required"],
    },
    // Soft-delete / recycle-bin fields
    deletedAt: { type: Date, default: null, index: true },
    deletedBy: { type: Schema.Types.ObjectId, ref: "Admin", default: null },
    deletionReason: { type: String, default: null },
    deletionId: { type: String, default: null, index: true },
    purgeAfter: { type: Date, default: null, index: true },
    qualityScore: {
      type: Number,
      min: 0,
      max: 100,
      default: null,
    },
    qualityStatus: {
      type: String,
      enum: ["pending", "approved", "rejected", "needs_review"],
      default: "pending",
    },
    duplicateOf: {
      type: Schema.Types.ObjectId,
      ref: "Question",
      default: null,
    },
    contentHash: {
      type: String,
      default: null,
    },
    canonical_question: {
      type: String,
      default: null,
    },
    normalized: {
      type: String,
      default: null,
    },
    rubricId: {
      type: Schema.Types.ObjectId,
      ref: "QuestionRubric",
      default: null,
    },
    updatedBy: {
      type: Schema.Types.ObjectId,
      ref: "Admin",
      default: null,
    },
  },
  { timestamps: true }
);

// --- Soft-delete: auto-exclude soft-deleted docs from every find / count / update ---
// Anyone who actually wants to see deleted docs (recycle bin queries)
// must pass `.setOptions({ withDeleted: true })` explicitly. This keeps
// the rest of the controller code from accidentally returning trash.
const excludeSoftDeleted = function (this: any, next: () => void) {
  const opts = this.getOptions ? this.getOptions() : {};
  if (opts && opts.withDeleted) return next();
  const q = this.getQuery();
  // Only inject if the caller hasn't already set a deletedAt filter.
  if (q.deletedAt === undefined) {
    this.setQuery({ ...q, deletedAt: null });
  }
  next();
};
questionSchema.pre(["find", "findOne", "findOneAndUpdate", "countDocuments", "updateMany", "updateOne"] as any, excludeSoftDeleted);

// --- Pre-save: generate dedup fields whenever content changes ---
questionSchema.pre("save", function (next) {
  const doc = this as any;
  if (doc.isModified("content")) {
    const norm = normalizeContent(doc.content);
    doc.normalized = norm;
    doc.contentHash = computeContentHash(doc.content);
    doc.canonical_question = buildCanonical(norm);
  }
  next();
});

// --- Compound indexes ---
questionSchema.index({ tenantId: 1, bankId: 1, isActive: 1 });
questionSchema.index({ tenantId: 1, subject: 1, topic: 1, difficulty: 1 });
questionSchema.index({ tenantId: 1, type: 1 });
questionSchema.index({ tenantId: 1, tags: 1 });
questionSchema.index({ folderId: 1, isActive: 1 });
questionSchema.index({ bankId: 1, folderId: 1 });
questionSchema.index({ tenantId: 1, idNumber: 1 }, { sparse: true });
questionSchema.index({ tenantId: 1, status: 1 });
questionSchema.index({ tenantId: 1, contentHash: 1 });
questionSchema.index({ tenantId: 1, canonical_question: 1 }, { sparse: true });
// Soft-delete (trash + active) filtering by bank/folder without a scan.
questionSchema.index({ bankId: 1, deletedAt: 1 });
questionSchema.index({ folderId: 1, deletedAt: 1 });

export const Question = mongoose.model<IQuestion>("Question", questionSchema);
