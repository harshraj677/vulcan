import mongoose, { Schema, Document, Types } from "mongoose";

export interface IQuestionFolder extends Document {
  name: string;
  description?: string;
  bankId: Types.ObjectId;
  tenantId: Types.ObjectId;
  parentFolderId: Types.ObjectId | null;
  path: string; // materialized path e.g. "/root/physics/mechanics"
  depth: number; // nesting level (0 = root folder)
  tags: string[]; // e.g. ["JEE", "2025", "Physics"]
  examTags: string[]; // specific exam tags e.g. ["JEE Mains", "NEET"]
  icon?: string; // optional icon/emoji for the folder
  color?: string; // optional color for UI
  sortOrder: number;
  questionCount: number; // cached count of direct questions
  isActive: boolean;
  createdBy: Types.ObjectId;
  createdAt: Date;
  updatedAt: Date;
}

const questionFolderSchema = new Schema<IQuestionFolder>(
  {
    name: {
      type: String,
      required: [true, "Folder name is required"],
      trim: true,
    },
    description: {
      type: String,
      trim: true,
      default: null,
    },
    bankId: {
      type: Schema.Types.ObjectId,
      ref: "QuestionBank",
      required: [true, "Bank ID is required"],
      index: true,
    },
    tenantId: {
      type: String,
      required: [true, "Tenant ID is required"],
      index: true,
    },
    parentFolderId: {
      type: Schema.Types.ObjectId,
      ref: "QuestionFolder",
      default: null,
      index: true,
    },
    path: {
      type: String,
      required: true,
      index: true,
    },
    depth: {
      type: Number,
      default: 0,
      min: 0,
    },
    tags: {
      type: [String],
      default: [],
    },
    examTags: {
      type: [String],
      default: [],
    },
    icon: { type: String, default: null },
    color: { type: String, default: null },
    sortOrder: { type: Number, default: 0 },
    questionCount: { type: Number, default: 0 },
    isActive: { type: Boolean, default: true },
    createdBy: {
      type: Schema.Types.ObjectId,
      ref: "Admin",
      required: true,
    },
  },
  { timestamps: true }
);

// Indexes for fast querying
questionFolderSchema.index({ bankId: 1, parentFolderId: 1 }); // children of folder
questionFolderSchema.index({ tenantId: 1, examTags: 1 }); // folders by exam
questionFolderSchema.index({ path: 1 }); // path-based queries (all descendants)
questionFolderSchema.index({ bankId: 1, path: 1 });

export const QuestionFolder = mongoose.model<IQuestionFolder>(
  "QuestionFolder",
  questionFolderSchema
);
