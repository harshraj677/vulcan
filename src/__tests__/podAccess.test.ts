// Pod authorization tests. The whole point of the pod RBAC hardening is that
// a `viewer` team member can READ a pod but cannot MUTATE it, and that admins
// of a parent pod inherit access to descendants. These rules live in
// utils/access.ts; this file pins them down.
//
// getPodRole / canWritePod / hasPodAccess are pure (no DB) — tested with plain
// pod-shaped objects. hasPodAccessDeep walks the parent chain via Pod.findById,
// so it gets a real in-memory Mongo.

import { describe, it, expect, beforeAll, afterAll, afterEach } from "vitest";
import mongoose, { Types } from "mongoose";
import { MongoMemoryReplSet } from "mongodb-memory-server";
import {
  getPodRole,
  canWritePod,
  hasPodAccess,
  hasPodAccessDeep,
} from "../utils/access.js";
import { Pod } from "../models/Pod.js";

const admin = (id: Types.ObjectId, isSuperAdmin = false) => ({
  _id: id,
  isSuperAdmin,
});

// A plain pod-shaped object good enough for the pure resolvers.
const podLike = (opts: {
  createdBy: Types.ObjectId;
  managedBy?: Types.ObjectId;
  podAdmins?: Array<{ adminId: Types.ObjectId; role: string }>;
  parentPodId?: Types.ObjectId;
  _id?: Types.ObjectId;
}) => ({
  _id: opts._id ?? new Types.ObjectId(),
  createdBy: opts.createdBy,
  managedBy: opts.managedBy ?? null,
  podAdmins: opts.podAdmins ?? [],
  parentPodId: opts.parentPodId ?? null,
});

describe("getPodRole / canWritePod (pure)", () => {
  it("super admin → super, can write any pod", () => {
    const su = admin(new Types.ObjectId(), true);
    const pod = podLike({ createdBy: new Types.ObjectId() });
    expect(getPodRole(su, pod)).toBe("super");
    expect(canWritePod(su, pod)).toBe(true);
  });

  it("creator → owner, can write", () => {
    const id = new Types.ObjectId();
    const pod = podLike({ createdBy: id });
    expect(getPodRole(admin(id), pod)).toBe("owner");
    expect(canWritePod(admin(id), pod)).toBe(true);
  });

  it("legacy managedBy admin → owner, can write", () => {
    const id = new Types.ObjectId();
    const pod = podLike({ createdBy: new Types.ObjectId(), managedBy: id });
    expect(getPodRole(admin(id), pod)).toBe("owner");
    expect(canWritePod(admin(id), pod)).toBe(true);
  });

  it("team manager → manager, can write", () => {
    const id = new Types.ObjectId();
    const pod = podLike({
      createdBy: new Types.ObjectId(),
      podAdmins: [{ adminId: id, role: "manager" }],
    });
    expect(getPodRole(admin(id), pod)).toBe("manager");
    expect(canWritePod(admin(id), pod)).toBe(true);
  });

  it("team viewer → viewer, has READ access but CANNOT write", () => {
    const id = new Types.ObjectId();
    const pod = podLike({
      createdBy: new Types.ObjectId(),
      podAdmins: [{ adminId: id, role: "viewer" }],
    });
    expect(getPodRole(admin(id), pod)).toBe("viewer");
    expect(hasPodAccess(admin(id), pod)).toBe(true); // can read
    expect(canWritePod(admin(id), pod)).toBe(false); // cannot mutate
  });

  it("unrelated admin → null, no access", () => {
    const pod = podLike({ createdBy: new Types.ObjectId() });
    const stranger = admin(new Types.ObjectId());
    expect(getPodRole(stranger, pod)).toBeNull();
    expect(hasPodAccess(stranger, pod)).toBe(false);
    expect(canWritePod(stranger, pod)).toBe(false);
  });
});

describe("hasPodAccessDeep — nested-pod inheritance (DB)", () => {
  let replset: MongoMemoryReplSet | null = null;

  beforeAll(async () => {
    replset = await MongoMemoryReplSet.create({
      replSet: { count: 1, storageEngine: "wiredTiger" },
    });
    process.env.MONGO_URI = replset.getUri();
    mongoose.set("bufferTimeoutMS", 2000);
    await mongoose.connect(replset.getUri());
  }, 120_000);

  afterEach(async () => {
    if (mongoose.connection.readyState === 1) await Pod.deleteMany({});
  });

  afterAll(async () => {
    await mongoose.disconnect().catch(() => {});
    if (replset) await replset.stop();
  }, 30_000);

  it("parent-pod admin inherits access to a child pod", async () => {
    const parentAdmin = new Types.ObjectId();
    const childAdmin = new Types.ObjectId();

    const parent = await Pod.create({
      name: "Parent Pod",
      type: "institution",
      createdBy: parentAdmin,
    });
    const child = await Pod.create({
      name: "Child Pod",
      type: "institution",
      createdBy: childAdmin,
      parentPodId: parent._id,
      nestingLevel: 1,
    });

    // Direct check fails (parentAdmin is not on the child)...
    expect(hasPodAccess(admin(parentAdmin), child)).toBe(false);
    // ...but the deep check walks up to the parent and grants access.
    expect(await hasPodAccessDeep(admin(parentAdmin), child)).toBe(true);
  });

  it("an unrelated admin gets no inherited access", async () => {
    const parentAdmin = new Types.ObjectId();
    const stranger = new Types.ObjectId();

    const parent = await Pod.create({
      name: "Parent Pod",
      type: "institution",
      createdBy: parentAdmin,
    });
    const child = await Pod.create({
      name: "Child Pod",
      type: "institution",
      createdBy: new Types.ObjectId(),
      parentPodId: parent._id,
      nestingLevel: 1,
    });

    expect(await hasPodAccessDeep(admin(stranger), child)).toBe(false);
  });
});
