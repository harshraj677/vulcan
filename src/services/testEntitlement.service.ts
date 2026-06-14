import mongoose from "mongoose";
import { Test } from "../models/Test.js";
import { TestAssignment } from "../models/TestAssignment.js";
import { User } from "../models/User.js";
import type { IOrder } from "../models/Order.js";

// Far-future sentinel for "lifetime" access (validityDays === null). Kept
// finite so the existing `availableUntil >= now` window queries — which
// drive both the student feed and the attempt-start gate — keep working
// without special-casing nulls everywhere.
const LIFETIME_UNTIL = new Date("2999-12-31T23:59:59.000Z");

export interface GrantResult {
  granted: boolean;        // true if a NEW assignment was minted
  reason?: "not-public" | "already-entitled";
  assignmentId?: string;
}

/**
 * Give a user access to a public test by minting a buyer-scoped
 * TestAssignment (and recording it on User.purchasedTests). The minted
 * assignment targets only this user and has no pod, so the existing
 * student-side queries pick it up via their targetUserIds branch and the
 * whole take/grade pipeline runs unchanged.
 *
 * Idempotent: if the user already holds an active, non-expired entitlement
 * for this test, no second assignment is created. Re-buying AFTER expiry
 * mints a fresh window (the expired one no longer matches).
 */
export const grantPublicTest = async (
  testId: string | mongoose.Types.ObjectId,
  userId: string | mongoose.Types.ObjectId
): Promise<GrantResult> => {
  const test = await Test.findById(testId).lean();
  if (!test || test.visibility !== "public" || test.status !== "published") {
    return { granted: false, reason: "not-public" };
  }

  const now = new Date();

  // Already entitled and still valid → don't double-mint. Still ensure the
  // test is recorded on the user's library (cheap, idempotent).
  const existing = await TestAssignment.findOne({
    testId: test._id,
    targetUserIds: userId,
    source: "purchase",
    isActive: true,
    availableUntil: { $gte: now },
  }).lean();

  if (existing) {
    await User.updateOne({ _id: userId }, { $addToSet: { purchasedTests: test._id } });
    return { granted: false, reason: "already-entitled", assignmentId: String(existing._id) };
  }

  const availableUntil = test.validityDays
    ? new Date(now.getTime() + test.validityDays * 24 * 60 * 60 * 1000)
    : LIFETIME_UNTIL;

  const assignment = await TestAssignment.create({
    testId: test._id,
    podId: null,
    targetUserIds: [userId],
    availableFrom: now,
    availableUntil,
    maxAttemptsOverride: test.publicAttempts ?? 1,
    isActive: true,
    source: "purchase",
    notes: "Purchased from the public catalog",
  });

  await User.updateOne({ _id: userId }, { $addToSet: { purchasedTests: test._id } });

  return { granted: true, assignmentId: String(assignment._id) };
};

/**
 * Fulfil the Test line-items on a completed order. Called once from the
 * order-completion path; the per-test idempotency in grantPublicTest makes
 * a duplicate call (e.g. a retried Razorpay callback) a no-op.
 */
export const fulfillOrderTestItems = async (order: IOrder): Promise<void> => {
  const testItems = (order.items ?? []).filter((i) => i.model === "Test");
  for (const item of testItems) {
    try {
      await grantPublicTest(item.productId, order.user);
    } catch (err) {
      // Don't let one bad line-item abort the rest of fulfilment; the buyer
      // already paid. Log loudly for manual reconciliation.
      console.error(
        `❌ fulfillOrderTestItems: failed to grant test ${item.productId} for order ${String(order._id)}:`,
        err
      );
    }
  }
};
