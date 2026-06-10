import mongoose, { Schema, Document, Types } from "mongoose";

// A subscription tier sold on the website. Platform-managed (super-admin
// only), like Coupons. Plans are HIERARCHICAL: a higher `level` unlocks
// every public test whose `subscriptionTier` is ≤ that level. Billing is
// auto-recurring through Razorpay Subscriptions, so each plan mirrors a
// Razorpay Plan (created on save; id stored in razorpayPlanId).

// Razorpay billing period. `interval` is the multiplier (e.g. period
// "monthly" + interval 3 = quarterly).
export type PlanPeriod = "daily" | "weekly" | "monthly" | "yearly";
export const PLAN_PERIODS: PlanPeriod[] = ["daily", "weekly", "monthly", "yearly"];

export interface ISubscriptionPlan extends Document {
  name: string;
  slug: string; // stable id used in UI/links
  description?: string | null;
  level: number; // 1,2,3… — higher unlocks more (covers tiers ≤ level)
  price: number; // ₹ per billing cycle
  period: PlanPeriod;
  interval: number; // count of `period` per cycle
  perks: string[]; // marketing bullet points
  isActive: boolean; // hidden from the storefront when false
  // Razorpay Plan id this maps to. Null until synced (created) in Razorpay.
  razorpayPlanId?: string | null;
  createdBy?: Types.ObjectId | null; // the super-admin who created it
  createdAt: Date;
  updatedAt: Date;
}

const subscriptionPlanSchema = new Schema<ISubscriptionPlan>(
  {
    name: { type: String, required: true, trim: true },
    slug: { type: String, required: true, unique: true, lowercase: true, trim: true },
    description: { type: String, default: null },
    level: { type: Number, required: true, min: 1, index: true },
    price: { type: Number, required: true, min: 0 },
    period: { type: String, enum: PLAN_PERIODS, default: "monthly" },
    interval: { type: Number, default: 1, min: 1 },
    perks: { type: [String], default: [] },
    isActive: { type: Boolean, default: true, index: true },
    razorpayPlanId: { type: String, default: null },
    createdBy: { type: Schema.Types.ObjectId, ref: "Admin", default: null },
  },
  { timestamps: true }
);

export const SubscriptionPlan = mongoose.model<ISubscriptionPlan>(
  "SubscriptionPlan",
  subscriptionPlanSchema
);
