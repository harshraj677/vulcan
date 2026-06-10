import mongoose, { Schema, Document, Types } from "mongoose";

// A user's subscription to a plan. State is driven by Razorpay webhook
// events (subscription.activated / charged / halted / cancelled /
// completed). `level` is denormalised from the plan so the access gate
// can decide "does this sub cover test tier N?" without a join.
//
// Access rule (see isSubscriptionActive): the sub grants access while
// status is "active" (or "authenticated", i.e. first charge pending) AND
// currentEnd is in the future. A halted/cancelled/expired/completed sub
// grants nothing once its currentEnd passes.

// Mirrors Razorpay subscription states, plus a local "expired" we set
// when currentEnd lapses without a renewal webhook.
export type SubscriptionStatus =
  | "created"        // subscription made, not yet authenticated/paid
  | "authenticated"  // mandate authorised, first charge imminent
  | "active"         // currently paid + within period
  | "pending"        // a charge failed; Razorpay is retrying
  | "halted"         // retries exhausted — treat as inactive
  | "cancelled"      // cancelled; access until currentEnd
  | "completed"      // finished its total_count of cycles
  | "expired";       // local: currentEnd lapsed with no renewal

export const SUBSCRIPTION_STATUSES: SubscriptionStatus[] = [
  "created", "authenticated", "active", "pending",
  "halted", "cancelled", "completed", "expired",
];

export interface ISubscription extends Document {
  userId: Types.ObjectId;
  planId: Types.ObjectId;
  level: number; // denormalised SubscriptionPlan.level
  razorpaySubscriptionId: string;
  razorpayCustomerId?: string | null;
  status: SubscriptionStatus;
  currentStart?: Date | null; // start of the current billing period
  currentEnd?: Date | null;   // end of the current paid period (access cutoff)
  shortUrl?: string | null;   // Razorpay hosted checkout link, if used
  cancelAtPeriodEnd?: boolean;
  createdAt: Date;
  updatedAt: Date;
}

const subscriptionSchema = new Schema<ISubscription>(
  {
    userId: { type: Schema.Types.ObjectId, ref: "User", required: true, index: true },
    planId: { type: Schema.Types.ObjectId, ref: "SubscriptionPlan", required: true },
    level: { type: Number, required: true, min: 1 },
    razorpaySubscriptionId: { type: String, required: true, unique: true },
    razorpayCustomerId: { type: String, default: null },
    status: {
      type: String,
      enum: SUBSCRIPTION_STATUSES,
      default: "created",
      index: true,
    },
    currentStart: { type: Date, default: null },
    currentEnd: { type: Date, default: null, index: true },
    shortUrl: { type: String, default: null },
    cancelAtPeriodEnd: { type: Boolean, default: false },
  },
  { timestamps: true }
);

// The access gate's hot query: "does this user have any live sub, and at
// what level?" Covered by (userId, status) + a currentEnd check.
subscriptionSchema.index({ userId: 1, status: 1, currentEnd: 1 });

// True when this subscription currently grants access. Kept as a pure
// helper (not a method) so callers can apply it to lean() docs too.
export function isSubscriptionActive(
  sub: Pick<ISubscription, "status" | "currentEnd"> | null | undefined,
  now: Date = new Date()
): boolean {
  if (!sub) return false;
  const live = sub.status === "active" || sub.status === "authenticated";
  if (!live) return false;
  // No currentEnd yet (just authenticated) → treat as live; otherwise it
  // must still be in the future.
  return !sub.currentEnd || sub.currentEnd.getTime() > now.getTime();
}

export const Subscription = mongoose.model<ISubscription>(
  "Subscription",
  subscriptionSchema
);
