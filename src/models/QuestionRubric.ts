import mongoose, { Schema, Document, Types } from "mongoose";

/**
 * QuestionRubric — Auto rubric switching per domain (PRD Section 7).
 * Grammar rubric for English, accuracy rubric for Math, etc.
 * Linked to a question for AI-assisted grading.
 */

export interface IRubricCriterion {
  name: string; // e.g. "relevance", "accuracy", "grammar", "depth", "clarity"
  weight: number; // 0-100, all criteria should sum to 100
  description: string;
  maxScore: number;
}

export interface IQuestionRubric extends Document {
  questionId?: Types.ObjectId;
  name: string;
  domain: string; // e.g. "english", "math", "science", "coding", "professional_writing"
  criteria: IRubricCriterion[];
  isAutoSwitch: boolean; // if true, auto-selected based on question domain
  isDefault: boolean; // default rubric for this domain
  tenantId?: Types.ObjectId;
  createdBy: Types.ObjectId;
  createdAt: Date;
  updatedAt: Date;
}

const rubricCriterionSchema = new Schema(
  {
    name: { type: String, required: true },
    weight: { type: Number, required: true, min: 0, max: 100 },
    description: { type: String, required: true },
    maxScore: { type: Number, required: true, min: 1 },
  },
  { _id: false }
);

const questionRubricSchema = new Schema<IQuestionRubric>(
  {
    questionId: {
      type: Schema.Types.ObjectId,
      ref: "Question",
      default: null,
      index: true,
    },
    name: {
      type: String,
      required: [true, "Rubric name is required"],
      trim: true,
    },
    domain: {
      type: String,
      required: [true, "Domain is required"],
      trim: true,
      lowercase: true,
    },
    criteria: {
      type: [rubricCriterionSchema],
      required: true,
      validate: {
        validator: (val: IRubricCriterion[]) => val.length >= 1,
        message: "At least 1 rubric criterion is required",
      },
    },
    isAutoSwitch: {
      type: Boolean,
      default: true,
    },
    isDefault: {
      type: Boolean,
      default: false,
    },
    tenantId: {
      type: Schema.Types.ObjectId,
      default: null,
    },
    createdBy: {
      type: Schema.Types.ObjectId,
      ref: "Admin",
      required: true,
    },
  },
  { timestamps: true }
);

questionRubricSchema.index({ domain: 1, isDefault: 1 });
questionRubricSchema.index({ questionId: 1 });
questionRubricSchema.index({ tenantId: 1, domain: 1 });

export const QuestionRubric = mongoose.model<IQuestionRubric>(
  "QuestionRubric",
  questionRubricSchema
);
