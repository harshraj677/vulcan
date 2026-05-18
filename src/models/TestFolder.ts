import mongoose, { Schema, Document, Types } from "mongoose";

// Pod-scoped folder hierarchy for organising tests. Mirrors QuestionFolder
// but pivots on podId instead of bankId — tests live inside a pod, not
// inside a question bank, so there's no separate "TestBank" level.

export interface ITestFolder extends Document {
  name: string;
  description?: string;
  podId: Types.ObjectId;
  parentFolderId: Types.ObjectId | null;
  path: string;  // materialized path, e.g. "/midterms/physics"
  depth: number; // 0 = root folder under pod
  tags: string[];
  icon?: string | null;
  color?: string | null;
  sortOrder: number;
  testCount: number; // cached count of direct child tests
  isActive: boolean;
  deletedAt?: Date | null;
  deletedBy?: Types.ObjectId | null;
  deletionReason?: string | null;
  deletionId?: string | null;
  purgeAfter?: Date | null;
  createdBy: Types.ObjectId;
  createdAt: Date;
  updatedAt: Date;
}

const testFolderSchema = new Schema<ITestFolder>(
  {
    name: { type: String, required: [true, "Folder name is required"], trim: true },
    description: { type: String, trim: true, default: null },
    podId: { type: Schema.Types.ObjectId, ref: "Pod", required: true, index: true },
    parentFolderId: {
      type: Schema.Types.ObjectId,
      ref: "TestFolder",
      default: null,
      index: true,
    },
    path: { type: String, required: true },
    depth: { type: Number, default: 0, min: 0 },
    tags: { type: [String], default: [] },
    icon: { type: String, default: null },
    color: { type: String, default: null },
    sortOrder: { type: Number, default: 0 },
    testCount: { type: Number, default: 0 },
    isActive: { type: Boolean, default: true },
    deletedAt: { type: Date, default: null, index: true },
    deletedBy: { type: Schema.Types.ObjectId, ref: "Admin", default: null },
    deletionReason: { type: String, default: null },
    deletionId: { type: String, default: null, index: true },
    purgeAfter: { type: Date, default: null, index: true },
    createdBy: { type: Schema.Types.ObjectId, ref: "Admin", required: true },
  },
  { timestamps: true }
);

// Soft-delete auto-exclude (mirror of QuestionFolder pattern). Pass
// `.setOptions({ withDeleted: true })` for the recycle bin view.
const excludeSoftDeleted = function (this: any, next: () => void) {
  const opts = this.getOptions ? this.getOptions() : {};
  if (opts && opts.withDeleted) return next();
  const q = this.getQuery();
  if (q.deletedAt === undefined) {
    this.setQuery({ ...q, deletedAt: null });
  }
  next();
};
testFolderSchema.pre(
  ["find", "findOne", "findOneAndUpdate", "countDocuments", "updateMany", "updateOne"] as any,
  excludeSoftDeleted
);

testFolderSchema.index({ podId: 1, parentFolderId: 1 });
testFolderSchema.index({ podId: 1, path: 1 });

export const TestFolder = mongoose.model<ITestFolder>("TestFolder", testFolderSchema);
