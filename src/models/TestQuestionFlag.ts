import mongoose, { Schema, Document, Types } from "mongoose";

// Student-side report: "this question looks broken / ambiguous". The
// student raises this during an attempt; an admin reviews from the
// attempts screen and decides whether to make the question a bonus,
// re-grade, or no-op.

export interface ITestQuestionFlag extends Document {
  testId: Types.ObjectId;
  attemptId: Types.ObjectId;
  questionId: Types.ObjectId;
  userId: Types.ObjectId;
  reason: string;
  status: "open" | "reviewed" | "resolved" | "dismissed";
  resolutionNote?: string;
  resolvedBy?: Types.ObjectId | null;
  resolvedAt?: Date | null;
  createdAt: Date;
  updatedAt: Date;
}

const schema = new Schema<ITestQuestionFlag>(
  {
    testId: { type: Schema.Types.ObjectId, ref: "Test", required: true, index: true },
    attemptId: { type: Schema.Types.ObjectId, ref: "TestAttempt", required: true, index: true },
    questionId: { type: Schema.Types.ObjectId, ref: "Question", required: true, index: true },
    userId: { type: Schema.Types.ObjectId, ref: "User", required: true },
    reason: { type: String, required: true, maxlength: 500 },
    status: { type: String, enum: ["open", "reviewed", "resolved", "dismissed"], default: "open", index: true },
    resolutionNote: { type: String, default: "" },
    resolvedBy: { type: Schema.Types.ObjectId, ref: "Admin", default: null },
    resolvedAt: { type: Date, default: null },
  },
  { timestamps: true }
);

// One flag per (attempt, question) — a student can't spam-flag the
// same question; they can edit reason instead.
schema.index({ attemptId: 1, questionId: 1 }, { unique: true });

export const TestQuestionFlag = mongoose.model<ITestQuestionFlag>("TestQuestionFlag", schema);
