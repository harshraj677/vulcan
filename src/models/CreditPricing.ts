import mongoose, { Schema, Document } from "mongoose";

export interface ICreditPricing extends Document {
  pricePerCredit: number; // e.g., 349
  currency: string;
  isActive: boolean;
  createdAt: Date;
  updatedAt: Date;
}

const CreditPricingSchema: Schema = new Schema(
  {
    pricePerCredit: { type: Number, required: true },
    currency: { type: String, default: "INR" },
    isActive: { type: Boolean, default: true },
  },
  { timestamps: true }
);

export default mongoose.model<ICreditPricing>(
  "CreditPricing",
  CreditPricingSchema,
  "creditpricings"
);
