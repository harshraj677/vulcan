import mongoose, { Schema, Document, Types } from "mongoose";
import {
  type QuestionType,
  type BloomLevel,
  type DifficultyLevel,
  QUESTION_TYPES,
  BLOOM_LEVELS,
  DIFFICULTY_LEVELS,
} from "../constants/enums.js";
import type { QuestionPayload, IMediaAttachment, IQuestionHint } from "./Question.js";

export interface IQuestionVersion extends Document {
  questionId: Types.ObjectId;
  version: number;
  type: QuestionType;
  content: string;
  payload: QuestionPayload;
  difficulty: DifficultyLevel;
  bloomLevel?: BloomLevel;
  subject: string;
  topic: string;
  subtopic?: string;
  tags: string[];
  media: IMediaAttachment[];
  // Moodle-inspired snapshot fields
  defaultMark?: number;
  penalty?: number;
  hints?: IQuestionHint[];
  generalFeedback?: string;
  status?: "draft" | "ready" | "hidden";
  idNumber?: string;
  editedBy: Types.ObjectId;
  editReason?: string;
  createdAt: Date;
}

const questionVersionSchema = new Schema<IQuestionVersion>(
  {
    questionId: {
      type: Schema.Types.ObjectId,
      ref: "Question",
      required: [true, "Question ID is required"],
      index: true,
    },
    version: {
      type: Number,
      required: [true, "Version number is required"],
      min: 1,
    },
    type: {
      type: String,
      enum: QUESTION_TYPES,
      required: true,
    },
    content: {
      type: String,
      required: true,
    },
    payload: {
      type: Schema.Types.Mixed,
      required: true,
    },
    difficulty: {
      type: Number,
      enum: DIFFICULTY_LEVELS,
      required: true,
    },
    bloomLevel: {
      type: String,
      enum: BLOOM_LEVELS,
      default: null,
    },
    subject: { type: String, required: true },
    topic: { type: String, required: true },
    subtopic: { type: String, default: null },
    tags: { type: [String], default: [] },
    media: {
      type: [
        {
          url: { type: String, required: true },
          type: { type: String, enum: ["image", "audio", "video"], required: true },
          altText: { type: String, default: "" },
          sizeBytes: { type: Number },
        },
      ],
      default: [],
    },
    // Moodle-inspired snapshot
    defaultMark: { type: Number, default: 1 },
    penalty: { type: Number, default: 0 },
    hints: {
      type: [
        {
          text: { type: String, required: true },
          penalty: { type: Number, required: true },
          shownAfterAttempt: { type: Number, required: true },
          clearWrongAnswers: { type: Boolean, default: false },
        },
      ],
      default: [],
    },
    generalFeedback: { type: String, default: "" },
    status: { type: String, enum: ["draft", "ready", "hidden"], default: "ready" },
    idNumber: { type: String, default: null },
    editedBy: {
      type: Schema.Types.ObjectId,
      ref: "Admin",
      required: [true, "Edited by is required"],
    },
    editReason: {
      type: String,
      default: null,
    },
  },
  { timestamps: { createdAt: true, updatedAt: false } }
);

// Find all versions for a question, ordered by version number
questionVersionSchema.index({ questionId: 1, version: -1 });

export const QuestionVersion = mongoose.model<IQuestionVersion>(
  "QuestionVersion",
  questionVersionSchema
);
