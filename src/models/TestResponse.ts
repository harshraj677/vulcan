import mongoose, { Schema, Document, Types } from "mongoose";
import { type EvaluatedBy, EVALUATED_BY } from "../constants/testEnums.js";

// One row per (attempt, question). Updated on every auto-save. Graded
// once on submit (or later for ESSAY/SHORT_ANSWER which may queue for
// AI / manual review).
//
// The `answer` shape varies by question type — kept as Mixed so the
// grading engine can validate per-type rather than the schema forcing
// one shape. Compatible shapes:
//   MCQ:        { selectedOptionIndex: number }
//   MSQ:        { selectedOptionIndexes: number[] }
//   TRUE_FALSE: { value: boolean }
//   NUMERICAL:  { value: number }
//   FILL_BLANK: { answers: string[] }   // one per blank
//   MATCH:      { pairs: Array<{ leftId: string, rightId: string }> }
//   ORDER:      { order: string[] }     // ids in chosen sequence
//   SHORT_ANSWER: { text: string }
//   ESSAY:      { text: string, wordCount?: number }

export interface ITestResponse extends Document {
  attemptId: Types.ObjectId;
  testId: Types.ObjectId;
  questionId: Types.ObjectId;
  userId: Types.ObjectId; // denormalised for "all responses by user" queries
  sectionId: string;
  answer: any; // see comment above for valid shapes per type
  isFlagged: boolean;
  // Grading outputs (filled on submit or later)
  isCorrect: boolean | null;
  isPartial: boolean | null;
  partialRatio: number | null; // 0..1
  marksAwarded: number | null;
  evaluatedBy: EvaluatedBy;
  evaluatedAt: Date | null;
  // Free-text grader notes (for essay / short-answer manual grading).
  graderNote?: string;
  graderId?: Types.ObjectId | null;
  // Cached so analytics jobs don't need to fetch the Question doc.
  questionType: string;
  savedAt: Date;
  deletedAt?: Date | null;
  deletionId?: string | null;
  createdAt: Date;
  updatedAt: Date;
}

const testResponseSchema = new Schema<ITestResponse>(
  {
    attemptId: { type: Schema.Types.ObjectId, ref: "TestAttempt", required: true, index: true },
    testId: { type: Schema.Types.ObjectId, ref: "Test", required: true, index: true },
    questionId: { type: Schema.Types.ObjectId, ref: "Question", required: true, index: true },
    userId: { type: Schema.Types.ObjectId, ref: "User", required: true, index: true },
    sectionId: { type: String, required: true },
    answer: { type: Schema.Types.Mixed, default: null },
    isFlagged: { type: Boolean, default: false },
    isCorrect: { type: Boolean, default: null },
    isPartial: { type: Boolean, default: null },
    partialRatio: { type: Number, default: null },
    marksAwarded: { type: Number, default: null },
    evaluatedBy: { type: String, enum: EVALUATED_BY, default: "pending" },
    evaluatedAt: { type: Date, default: null },
    graderNote: { type: String, default: "" },
    graderId: { type: Schema.Types.ObjectId, ref: "Admin", default: null },
    questionType: { type: String, required: true },
    savedAt: { type: Date, default: Date.now },
    deletedAt: { type: Date, default: null, index: true },
    deletionId: { type: String, default: null },
  },
  { timestamps: true }
);

testResponseSchema.index({ attemptId: 1, questionId: 1 }, { unique: true });
testResponseSchema.index({ testId: 1, userId: 1 });

export const TestResponse = mongoose.model<ITestResponse>("TestResponse", testResponseSchema);
