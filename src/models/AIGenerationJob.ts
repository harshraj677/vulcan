import mongoose, { Schema, Document, Types } from "mongoose";

export interface IAIGenerationJob extends Document {
  jobId: string;
  tenantId: string;
  bankId: string;
  // Destination folder for the generated questions. May be a freshly-
  // created sub-folder when the request asked for one. Null/undefined =
  // saved at the bank root (legacy behavior).
  folderId?: string | null;
  status: "queued" | "processing" | "completed" | "failed";
  pdfFileName: string;
  pdfText?: string;
  questionCount: number;
  questionTypes: string[];
  difficulty: number;
  bloomLevels?: string[];
  subject?: string;
  topic?: string;
  result?: {
    generated: number;
    savedAsDraft: number;
    errors: string[];
    questionIds: string[];
  };
  error?: string;
  createdBy: Types.ObjectId;
  createdAt: Date;
  updatedAt: Date;
}

const aiGenerationJobSchema = new Schema<IAIGenerationJob>(
  {
    jobId: { type: String, required: true, unique: true, index: true },
    tenantId: { type: String, required: true },
    bankId: { type: String, required: true },
    folderId: { type: String, default: null },
    bloomLevels: { type: [String], default: [] },
    status: {
      type: String,
      enum: ["queued", "processing", "completed", "failed"],
      default: "queued",
    },
    pdfFileName: { type: String, required: true },
    pdfText: { type: String },
    questionCount: { type: Number, required: true, min: 1, max: 50 },
    questionTypes: { type: [String], default: ["MCQ"] },
    difficulty: { type: Number, default: 3, min: 1, max: 5 },
    subject: { type: String },
    topic: { type: String },
    result: {
      generated: { type: Number },
      savedAsDraft: { type: Number },
      errors: [String],
      questionIds: [String],
    },
    error: { type: String },
    createdBy: { type: Schema.Types.ObjectId, ref: "Admin", required: true },
  },
  { timestamps: true }
);

export const AIGenerationJob = mongoose.model<IAIGenerationJob>(
  "AIGenerationJob",
  aiGenerationJobSchema
);
