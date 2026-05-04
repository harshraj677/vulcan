import mongoose, { Schema, Document, Types } from "mongoose";

export interface IQuestionFolder extends Document {
  name: string;
  description?: string;
  bankId: string;
  tenantId: string;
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
  // Soft-delete / recycle-bin fields (see Question.ts for semantics).
  deletedAt?: Date | null;
  deletedBy?: Types.ObjectId | null;
  deletionReason?: string | null;
  deletionId?: string | null;
  purgeAfter?: Date | null;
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
      type: String,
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
    deletedAt: { type: Date, default: null, index: true },
    deletedBy: { type: Schema.Types.ObjectId, ref: "Admin", default: null },
    deletionReason: { type: String, default: null },
    deletionId: { type: String, default: null, index: true },
    purgeAfter: { type: Date, default: null, index: true },
    createdBy: {
      type: Schema.Types.ObjectId,
      ref: "Admin",
      required: true,
    },
  },
  { timestamps: true }
);

// --- Soft-delete: auto-exclude trashed folders from every find / count.
// Use `.setOptions({ withDeleted: true })` to bypass (recycle bin only).
const excludeSoftDeleted = function (this: any, next: () => void) {
  const opts = this.getOptions ? this.getOptions() : {};
  if (opts && opts.withDeleted) return next();
  const q = this.getQuery();
  if (q.deletedAt === undefined) {
    this.setQuery({ ...q, deletedAt: null });
  }
  next();
};
questionFolderSchema.pre(["find", "findOne", "findOneAndUpdate", "countDocuments", "updateMany", "updateOne"] as any, excludeSoftDeleted);

// Indexes for fast querying
questionFolderSchema.index({ bankId: 1, parentFolderId: 1 }); // children of folder
questionFolderSchema.index({ tenantId: 1, examTags: 1 }); // folders by exam
questionFolderSchema.index({ path: 1 }); // path-based queries (all descendants)
questionFolderSchema.index({ bankId: 1, path: 1 });

export const QuestionFolder = mongoose.model<IQuestionFolder>(
  "QuestionFolder",
  questionFolderSchema
);
