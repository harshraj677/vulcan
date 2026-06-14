// Integration tests for the public-test entitlement service — the heart
// of the "a purchase mints an assignment" design. Runs against a real
// in-memory Mongo so the idempotency + window logic is exercised exactly
// as production would. Service-level (not HTTP), matching submitFlow.

import { describe, it, expect, beforeAll, afterAll, afterEach } from "vitest";
import mongoose from "mongoose";
import { MongoMemoryReplSet } from "mongodb-memory-server";
import { Test } from "../models/Test.js";
import { TestAssignment } from "../models/TestAssignment.js";
import { User } from "../models/User.js";
import {
  grantPublicTest,
  fulfillOrderTestItems,
} from "../services/testEntitlement.service.js";
import { makeAdmin, makeUser } from "./helpers.js";

let replset: MongoMemoryReplSet | null = null;

beforeAll(async () => {
  replset = await MongoMemoryReplSet.create({
    replSet: { count: 1, storageEngine: "wiredTiger" },
    instanceOpts: [{ launchTimeout: 120_000 }],
  });
  const uri = replset.getUri();
  process.env.MONGO_URI = uri;
  mongoose.set("bufferTimeoutMS", 2000);
  await mongoose.connect(uri);
}, 180_000);

afterEach(async () => {
  if (mongoose.connection.readyState !== 1) return;
  const collections = await mongoose.connection.db?.collections();
  if (!collections) return;
  for (const c of collections) await c.deleteMany({});
});

afterAll(async () => {
  await mongoose.disconnect().catch(() => {});
  if (replset) await replset.stop();
}, 60_000);

let seq = 0;
async function makePublicTest(opts: {
  adminId: mongoose.Types.ObjectId;
  price?: number;
  isFree?: boolean;
  validityDays?: number | null;
  publicAttempts?: number;
  status?: "draft" | "published";
  visibility?: "public" | "private";
  podId?: mongoose.Types.ObjectId | null;
}) {
  seq += 1;
  return Test.create({
    title: `Public Test ${seq}`,
    durationSeconds: 1800,
    visibility: opts.visibility ?? "public",
    podId: opts.podId ?? null,
    price: opts.price ?? 199,
    isFree: opts.isFree ?? false,
    validityDays: opts.validityDays === undefined ? null : opts.validityDays,
    publicAttempts: opts.publicAttempts ?? 1,
    status: opts.status ?? "published",
    sections: [],
    createdBy: opts.adminId,
  });
}

describe("grantPublicTest — minting entitlements", () => {
  it("mints a buyer-scoped, pod-less purchase assignment and records the library", async () => {
    const adminId = await makeAdmin();
    const user = await makeUser();
    const test = await makePublicTest({ adminId, publicAttempts: 3 });

    const result = await grantPublicTest(String(test._id), user._id as mongoose.Types.ObjectId);
    expect(result.granted).toBe(true);

    const assignments = await TestAssignment.find({ testId: test._id });
    expect(assignments).toHaveLength(1);
    const a = assignments[0]!;
    expect(a.source).toBe("purchase");
    expect(a.podId).toBeNull();
    expect(a.targetUserIds.map(String)).toEqual([String(user._id)]);
    expect(a.maxAttemptsOverride).toBe(3);
    expect(a.isActive).toBe(true);

    const fresh = await User.findById(user._id).lean();
    expect((fresh?.purchasedTests || []).map(String)).toContain(String(test._id));
  });

  it("validityDays sets a finite window; null means lifetime", async () => {
    const adminId = await makeAdmin();
    const u1 = await makeUser();
    const u2 = await makeUser();

    const timed = await makePublicTest({ adminId, validityDays: 30 });
    await grantPublicTest(String(timed._id), u1._id as mongoose.Types.ObjectId);
    const aTimed = await TestAssignment.findOne({ testId: timed._id });
    const days = (aTimed!.availableUntil.getTime() - aTimed!.availableFrom.getTime()) / 86_400_000;
    expect(Math.round(days)).toBe(30);

    const lifetime = await makePublicTest({ adminId, validityDays: null });
    await grantPublicTest(String(lifetime._id), u2._id as mongoose.Types.ObjectId);
    const aLife = await TestAssignment.findOne({ testId: lifetime._id });
    // Far-future sentinel (year > 2900).
    expect(aLife!.availableUntil.getFullYear()).toBeGreaterThan(2900);
  });

  it("is idempotent — a second grant while still valid does not double-mint", async () => {
    const adminId = await makeAdmin();
    const user = await makeUser();
    const test = await makePublicTest({ adminId });

    const first = await grantPublicTest(String(test._id), user._id as mongoose.Types.ObjectId);
    const second = await grantPublicTest(String(test._id), user._id as mongoose.Types.ObjectId);

    expect(first.granted).toBe(true);
    expect(second.granted).toBe(false);
    expect(second.reason).toBe("already-entitled");
    expect(await TestAssignment.countDocuments({ testId: test._id })).toBe(1);
  });

  it("re-buying AFTER expiry mints a fresh window", async () => {
    const adminId = await makeAdmin();
    const user = await makeUser();
    const test = await makePublicTest({ adminId });

    await grantPublicTest(String(test._id), user._id as mongoose.Types.ObjectId);
    // Force the first entitlement to have expired.
    await TestAssignment.updateOne(
      { testId: test._id },
      { $set: { availableUntil: new Date(Date.now() - 1000) } }
    );

    const again = await grantPublicTest(String(test._id), user._id as mongoose.Types.ObjectId);
    expect(again.granted).toBe(true);
    expect(await TestAssignment.countDocuments({ testId: test._id })).toBe(2);
  });

  it("refuses a non-public or unpublished test", async () => {
    const adminId = await makeAdmin();
    const user = await makeUser();

    const priv = await makePublicTest({ adminId, visibility: "private", podId: new mongoose.Types.ObjectId() });
    const draft = await makePublicTest({ adminId, status: "draft" });

    const r1 = await grantPublicTest(String(priv._id), user._id as mongoose.Types.ObjectId);
    const r2 = await grantPublicTest(String(draft._id), user._id as mongoose.Types.ObjectId);

    expect(r1.granted).toBe(false);
    expect(r1.reason).toBe("not-public");
    expect(r2.granted).toBe(false);
    expect(r2.reason).toBe("not-public");
    expect(await TestAssignment.countDocuments({})).toBe(0);
    const fresh = await User.findById(user._id).lean();
    expect(fresh?.purchasedTests || []).toHaveLength(0);
  });
});

describe("fulfillOrderTestItems — order fan-out", () => {
  it("grants only the Test line-items, ignoring other products", async () => {
    const adminId = await makeAdmin();
    const user = await makeUser();
    const t1 = await makePublicTest({ adminId });
    const t2 = await makePublicTest({ adminId });

    const order: any = {
      _id: new mongoose.Types.ObjectId(),
      user: user._id,
      items: [
        { productId: String(t1._id), model: "Test", quantity: 1, price: 199, title: "t1" },
        { productId: String(t2._id), model: "Test", quantity: 1, price: 199, title: "t2" },
        { productId: "license", model: "License", quantity: 5, price: 349, title: "credits" },
      ],
    };

    await fulfillOrderTestItems(order);

    expect(await TestAssignment.countDocuments({ source: "purchase" })).toBe(2);
    const fresh = await User.findById(user._id).lean();
    const owned = (fresh?.purchasedTests || []).map(String);
    expect(owned).toContain(String(t1._id));
    expect(owned).toContain(String(t2._id));
  });

  it("a duplicate fulfilment (retried callback) does not double-grant", async () => {
    const adminId = await makeAdmin();
    const user = await makeUser();
    const t1 = await makePublicTest({ adminId });
    const order: any = {
      _id: new mongoose.Types.ObjectId(),
      user: user._id,
      items: [{ productId: String(t1._id), model: "Test", quantity: 1, price: 199, title: "t1" }],
    };

    await fulfillOrderTestItems(order);
    await fulfillOrderTestItems(order);

    expect(await TestAssignment.countDocuments({ testId: t1._id })).toBe(1);
  });
});
