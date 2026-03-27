import mongoose, { Schema, Document } from "mongoose";

export interface IPodCreditRetention extends Document {
  email: string;
  credits: number;
  podId?: mongoose.Types.ObjectId;
  removedAt: Date;
}

const podCreditRetentionSchema = new Schema<IPodCreditRetention>(
  {
    email: { type: String, required: true, lowercase: true, trim: true },
    credits: { type: Number, required: true, default: 0 },
    podId: { type: Schema.Types.ObjectId, ref: "Pod" },
    removedAt: { type: Date, default: Date.now },
  },
  { timestamps: true }
);

// Index for fast lookup by email
podCreditRetentionSchema.index({ email: 1 });

export const PodCreditRetention = mongoose.model<IPodCreditRetention>(
  "PodCreditRetention",
  podCreditRetentionSchema
);
