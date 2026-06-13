// Pod data-integrity tests: the license pool can never be over-assigned (even
// under concurrency), and a creator can't end up with two live pods of the same
// name. These guarantees live in utils/podLicenses.ts + the Pod partial unique
// index, so that's what we exercise here against a real in-memory Mongo.

import { describe, it, expect, beforeAll, afterAll, afterEach } from "vitest";
import mongoose, { Types } from "mongoose";
import { MongoMemoryReplSet } from "mongodb-memory-server";
import { Pod } from "../models/Pod.js";
import { reservePodLicenses } from "../utils/podLicenses.js";

let replset: MongoMemoryReplSet | null = null;

beforeAll(async () => {
  replset = await MongoMemoryReplSet.create({
    replSet: { count: 1, storageEngine: "wiredTiger" },
  });
  process.env.MONGO_URI = replset.getUri();
  mongoose.set("bufferTimeoutMS", 2000);
  await mongoose.connect(replset.getUri());
  // Ensure the partial unique index actually exists for these tests.
  await Pod.syncIndexes();
}, 120_000);

afterEach(async () => {
  if (mongoose.connection.readyState === 1) await Pod.deleteMany({});
});

afterAll(async () => {
  await mongoose.disconnect().catch(() => {});
  if (replset) await replset.stop();
}, 30_000);

const makePool = (total: number, assigned = 0) =>
  Pod.create({
    name: `Pool Pod ${Math.floor(total + assigned)}-${new Types.ObjectId()}`,
    type: "institution",
    createdBy: new Types.ObjectId(),
    totalLicenses: total,
    assignedLicenses: assigned,
  });

describe("reservePodLicenses — pool integrity", () => {
  it("succeeds when within the pool and increments assignedLicenses", async () => {
    const pod = await makePool(10, 2);
    const r = await reservePodLicenses(pod._id as Types.ObjectId, 5);
    expect(r.ok).toBe(true);
    const after = await Pod.findById(pod._id);
    expect(after?.assignedLicenses).toBe(7);
  });

  it("rejects an over-assignment and leaves the pool unchanged", async () => {
    const pod = await makePool(10, 8);
    const r = await reservePodLicenses(pod._id as Types.ObjectId, 5);
    expect(r.ok).toBe(false);
    expect(r.available).toBe(2);
    const after = await Pod.findById(pod._id);
    expect(after?.assignedLicenses).toBe(8); // untouched
  });

  it("allows overflow when explicitly permitted (super admin)", async () => {
    const pod = await makePool(10, 8);
    const r = await reservePodLicenses(pod._id as Types.ObjectId, 5, true);
    expect(r.ok).toBe(true);
    const after = await Pod.findById(pod._id);
    expect(after?.assignedLicenses).toBe(13);
  });

  it("is atomic under concurrency — two racing reservations can't both win", async () => {
    const pod = await makePool(10, 0);
    // Two concurrent requests for 6 each; only one can fit (6+6 > 10).
    const [a, b] = await Promise.all([
      reservePodLicenses(pod._id as Types.ObjectId, 6),
      reservePodLicenses(pod._id as Types.ObjectId, 6),
    ]);
    const winners = [a, b].filter((r) => r.ok).length;
    expect(winners).toBe(1);
    const after = await Pod.findById(pod._id);
    expect(after?.assignedLicenses).toBe(6); // never 12
  });

  it("treats a zero/negative amount as a no-op success", async () => {
    const pod = await makePool(10, 3);
    expect((await reservePodLicenses(pod._id as Types.ObjectId, 0)).ok).toBe(true);
    const after = await Pod.findById(pod._id);
    expect(after?.assignedLicenses).toBe(3);
  });
});

describe("Pod unique-name partial index", () => {
  it("rejects a second live pod with the same name for the same creator", async () => {
    const createdBy = new Types.ObjectId();
    await Pod.create({ name: "Batch A", type: "institution", createdBy });
    await expect(
      Pod.create({ name: "Batch A", type: "institution", createdBy })
    ).rejects.toMatchObject({ code: 11000 });
  });

  it("allows two different creators to use the same name", async () => {
    await Pod.create({
      name: "Batch A",
      type: "institution",
      createdBy: new Types.ObjectId(),
    });
    await expect(
      Pod.create({
        name: "Batch A",
        type: "institution",
        createdBy: new Types.ObjectId(),
      })
    ).resolves.toBeTruthy();
  });

  it("frees the name once the original is soft-deleted", async () => {
    const createdBy = new Types.ObjectId();
    const first = await Pod.create({
      name: "Batch A",
      type: "institution",
      createdBy,
    });
    first.isDeleted = true;
    await first.save();
    // Same creator can now reuse the name (the deleted one is out of the index).
    await expect(
      Pod.create({ name: "Batch A", type: "institution", createdBy })
    ).resolves.toBeTruthy();
  });
});
