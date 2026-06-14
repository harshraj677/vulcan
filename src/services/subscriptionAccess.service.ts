import mongoose from "mongoose";
import { Subscription, isSubscriptionActive, type ISubscription } from "../models/Subscription.js";

// The live subscription side of the access gate. A subscription grants
// access to any public test whose `subscriptionTier` is between 1 and the
// subscriber's plan level. Checked at access time (never pre-minted) so a
// lapse/downgrade takes effect immediately.

/**
 * The user's highest CURRENTLY-ACTIVE plan level, or 0 if none. Used by
 * the listing path to decide which catalog tests to surface as "included
 * in your plan".
 */
export const highestActiveLevel = async (
  userId: string | mongoose.Types.ObjectId
): Promise<number> => {
  const now = new Date();
  const subs = await Subscription.find({
    userId,
    status: { $in: ["active", "authenticated"] },
  })
    .select("level status currentEnd")
    .lean();

  let max = 0;
  for (const s of subs) {
    if (isSubscriptionActive(s as any, now) && s.level > max) max = s.level;
  }
  return max;
};

/**
 * If the user has an active subscription whose level covers `tier`, return
 * that subscription (highest level wins). Otherwise null. `tier` of 0 or
 * less is never covered — the test isn't part of any plan.
 */
export const activeSubscriptionForTier = async (
  userId: string | mongoose.Types.ObjectId,
  tier: number
): Promise<ISubscription | null> => {
  if (!tier || tier < 1) return null;
  const now = new Date();
  const subs = await Subscription.find({
    userId,
    status: { $in: ["active", "authenticated"] },
  }).lean();

  const covering = subs
    .filter((s) => isSubscriptionActive(s as any, now) && s.level >= tier)
    .sort((a, b) => b.level - a.level);

  return (covering[0] as any) ?? null;
};
