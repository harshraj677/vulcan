// Integration tests for the subscription side of the access gate. The
// startAttempt controller branch is glue; the ACCESS DECISION lives in
// these helpers + isSubscriptionActive, so that's what we pin down here
// against a real in-memory Mongo.

import { describe, it, expect, beforeAll, afterAll, afterEach } from "vitest";
import mongoose from "mongoose";
import { MongoMemoryReplSet } from "mongodb-memory-server";
import { Subscription, isSubscriptionActive } from "../models/Subscription.js";
import {
  activeSubscriptionForTier,
  highestActiveLevel,
} from "../services/subscriptionAccess.service.js";
import { makeUser } from "./helpers.js";

let replset: MongoMemoryReplSet | null = null;

beforeAll(async () => {
  replset = await MongoMemoryReplSet.create({
    replSet: { count: 1, storageEngine: "wiredTiger" },
    instanceOpts: [{ launchTimeout: 120_000 }],
  });
  process.env.MONGO_URI = replset.getUri();
  mongoose.set("bufferTimeoutMS", 2000);
  await mongoose.connect(replset.getUri());
}, 180_000);

afterEach(async () => {
  if (mongoose.connection.readyState !== 1) return;
  const cols = await mongoose.connection.db?.collections();
  for (const c of cols || []) await c.deleteMany({});
});

afterAll(async () => {
  await mongoose.disconnect().catch(() => {});
  if (replset) await replset.stop();
}, 60_000);

let subSeq = 0;
async function makeSub(opts: {
  userId: mongoose.Types.ObjectId;
  level: number;
  status?: string;
  currentEnd?: Date | null;
}) {
  subSeq += 1;
  return Subscription.create({
    userId: opts.userId,
    planId: new mongoose.Types.ObjectId(),
    level: opts.level,
    razorpaySubscriptionId: `sub_test_${subSeq}`,
    status: (opts.status ?? "active") as any,
    currentEnd: opts.currentEnd === undefined ? new Date(Date.now() + 30 * 86_400_000) : opts.currentEnd,
  });
}

describe("isSubscriptionActive", () => {
  const future = new Date(Date.now() + 86_400_000);
  const past = new Date(Date.now() - 86_400_000);

  it("active + future end is live", () => {
    expect(isSubscriptionActive({ status: "active", currentEnd: future })).toBe(true);
  });
  it("active + past end is NOT live", () => {
    expect(isSubscriptionActive({ status: "active", currentEnd: past })).toBe(false);
  });
  it("authenticated with no end yet is live", () => {
    expect(isSubscriptionActive({ status: "authenticated", currentEnd: null })).toBe(true);
  });
  it("halted / cancelled / expired are never live", () => {
    expect(isSubscriptionActive({ status: "halted", currentEnd: future })).toBe(false);
    expect(isSubscriptionActive({ status: "cancelled", currentEnd: future })).toBe(false);
    expect(isSubscriptionActive({ status: "expired", currentEnd: future })).toBe(false);
  });
});

describe("activeSubscriptionForTier", () => {
  it("covers a test whose tier ≤ the active plan level", async () => {
    const user = await makeUser();
    await makeSub({ userId: user._id as mongoose.Types.ObjectId, level: 2 });

    expect(await activeSubscriptionForTier(user._id as any, 1)).not.toBeNull();
    expect(await activeSubscriptionForTier(user._id as any, 2)).not.toBeNull();
  });

  it("does NOT cover a tier above the plan level", async () => {
    const user = await makeUser();
    await makeSub({ userId: user._id as mongoose.Types.ObjectId, level: 1 });
    expect(await activeSubscriptionForTier(user._id as any, 2)).toBeNull();
  });

  it("tier 0 (not in any plan) is never covered", async () => {
    const user = await makeUser();
    await makeSub({ userId: user._id as mongoose.Types.ObjectId, level: 3 });
    expect(await activeSubscriptionForTier(user._id as any, 0)).toBeNull();
  });

  it("an expired or halted subscription does not cover anything", async () => {
    const user = await makeUser();
    await makeSub({ userId: user._id as mongoose.Types.ObjectId, level: 3, currentEnd: new Date(Date.now() - 1000) });
    await makeSub({ userId: user._id as mongoose.Types.ObjectId, level: 3, status: "halted" });
    expect(await activeSubscriptionForTier(user._id as any, 1)).toBeNull();
  });

  it("with multiple active subs, the highest level wins", async () => {
    const user = await makeUser();
    await makeSub({ userId: user._id as mongoose.Types.ObjectId, level: 1 });
    await makeSub({ userId: user._id as mongoose.Types.ObjectId, level: 3 });
    const cov = await activeSubscriptionForTier(user._id as any, 3);
    expect(cov?.level).toBe(3);
  });
});

describe("highestActiveLevel", () => {
  it("returns the max level among active subs", async () => {
    const user = await makeUser();
    await makeSub({ userId: user._id as mongoose.Types.ObjectId, level: 1 });
    await makeSub({ userId: user._id as mongoose.Types.ObjectId, level: 2 });
    expect(await highestActiveLevel(user._id as any)).toBe(2);
  });

  it("ignores expired/halted subs and returns 0 when none active", async () => {
    const user = await makeUser();
    await makeSub({ userId: user._id as mongoose.Types.ObjectId, level: 5, status: "halted" });
    await makeSub({ userId: user._id as mongoose.Types.ObjectId, level: 4, currentEnd: new Date(Date.now() - 1000) });
    expect(await highestActiveLevel(user._id as any)).toBe(0);
  });
});
