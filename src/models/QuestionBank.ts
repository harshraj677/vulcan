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
    createdBy: {
      type: Schema.Types.ObjectId,
      ref: "Admin",
      required: true,
    },
  },
  { timestamps: true }
);

questionBankSchema.index({ tenantId: 1, name: 1 });

export const QuestionBank = mongoose.model<IQuestionBank>(
  "QuestionBank",
  questionBankSchema
);
