import mongoose, { Schema, Document, Types } from "mongoose";

export interface IQuestionBank extends Document {
  name: string;
  description?: string;
  tenantId: string;
  examTags: string[];
  subjectAreas: string[];
  isShared: boolean;
  color?: string;
  icon?: string;
  // Soft-delete / recycle-bin fields (see Question.ts for semantics).
  // purgeAfter is intentionally null by default for banks — they're
  // top-level enough that auto-purge stays opt-in.
  deletedAt?: Date | null;
  deletedBy?: Types.ObjectId | null;
  deletionReason?: string | null;
  deletionId?: string | null;
  purgeAfter?: Date | null;
  createdBy: Types.ObjectId;
  createdAt: Date;
  updatedAt: Date;
}

const questionBankSchema = new Schema<IQuestionBank>(
  {
    name: {
      type: String,
      required: [true, "Question bank name is required"],
      trim: true,
    },
    description: {
      type: String,
      trim: true,
      default: null,
    },
    tenantId: {
      type: String,
      required: [true, "Tenant ID is required"],
      index: true,
    },
    examTags: {
      type: [String],
      default: [],
    },
    subjectAreas: {
      type: [String],
      default: [],
    },
    isShared: {
      type: Boolean,
      default: false,
    },
    color: {
      type: String,
      default: null,
    },
    icon: {
      type: String,
      default: null,
    },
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

// --- Soft-delete: auto-exclude trashed banks from every find / count.
// Bypass with `.setOptions({ withDeleted: true })` for recycle bin views.
const excludeSoftDeleted = function (this: any, next: () => void) {
  const opts = this.getOptions ? this.getOptions() : {};
  if (opts && opts.withDeleted) return next();
  const q = this.getQuery();
  if (q.deletedAt === undefined) {
    this.setQuery({ ...q, deletedAt: null });
  }
  next();
};
questionBankSchema.pre(["find", "findOne", "findOneAndUpdate", "countDocuments", "updateMany", "updateOne"] as any, excludeSoftDeleted);

questionBankSchema.index({ tenantId: 1, name: 1 });

export const QuestionBank = mongoose.model<IQuestionBank>(
  "QuestionBank",
  questionBankSchema
);
