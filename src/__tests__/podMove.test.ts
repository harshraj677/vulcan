// movePod reparenting: the controller validates the move (no cycles, no
// private parents) and must keep path + nestingLevel consistent across the
// WHOLE moved subtree. The subtree-recompute helper is the risky part, so we
// drive movePod through a faked req/res against a real in-memory Mongo.

import { describe, it, expect, beforeAll, afterAll, afterEach } from "vitest";
import mongoose, { Types } from "mongoose";
import { MongoMemoryReplSet } from "mongodb-memory-server";
import { Pod } from "../models/Pod.js";
import { movePod } from "../controllers/podController.js";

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

// Minimal Express res double capturing status + json.
function mockRes() {
  const res: any = { statusCode: 0, body: null };
  res.status = (c: number) => {
    res.statusCode = c;
    return res;
  };
  res.json = (b: any) => {
    res.body = b;
    return res;
  };
  return res;
}

const superAdmin = { _id: new Types.ObjectId(), isSuperAdmin: true };

const call = async (podId: string, newParentId: string | null) => {
  const req: any = { account: superAdmin, params: { podId }, body: { newParentId } };
  const res = mockRes();
  await movePod(req, res);
  return res;
};

const makePod = (name: string, extra: any = {}) =>
  Pod.create({ name, type: "institution", createdBy: superAdmin._id, ...extra });

const childIds = (pod: any): string[] =>
  (pod?.childPods ?? []).map((id: any) => String(id));

describe("movePod", () => {
  it("moves a pod under a new parent and recomputes path + level", async () => {
    const a = await makePod("Alpha");
    const b = await makePod("Bravo");

    const res = await call(String(b._id), String(a._id));
    expect(res.statusCode).toBe(200);

    const movedB = await Pod.findById(b._id);
    expect(movedB?.parentPodId?.toString()).toBe(String(a._id));
    expect(movedB?.nestingLevel).toBe(1);
    expect(movedB?.path).toBe("Alpha > Bravo");

    const parentA = await Pod.findById(a._id);
    expect(childIds(parentA)).toContain(String(b._id));
  });

  it("recomputes the entire subtree when a branch is moved", async () => {
    // Root1 > Bravo > Charlie ; then move Bravo under Root2.
    const root1 = await makePod("Root1");
    const b = await makePod("Bravo", {
      parentPodId: root1._id,
      nestingLevel: 1,
      path: "Root1 > Bravo",
    });
    root1.childPods = [b._id as Types.ObjectId];
    await root1.save();
    const c = await makePod("Charlie", {
      parentPodId: b._id,
      nestingLevel: 2,
      path: "Root1 > Bravo > Charlie",
    });
    b.childPods = [c._id as Types.ObjectId];
    await b.save();
    const root2 = await makePod("Root2");

    const res = await call(String(b._id), String(root2._id));
    expect(res.statusCode).toBe(200);

    const newB = await Pod.findById(b._id);
    const newC = await Pod.findById(c._id);
    expect(newB?.path).toBe("Root2 > Bravo");
    expect(newB?.nestingLevel).toBe(1);
    // The grandchild must be recomputed too — the easy thing to get wrong.
    expect(newC?.path).toBe("Root2 > Bravo > Charlie");
    expect(newC?.nestingLevel).toBe(2);

    // old parent no longer lists Bravo
    const oldRoot = await Pod.findById(root1._id);
    expect(childIds(oldRoot)).not.toContain(String(b._id));
  });

  it("moves a pod to the root level", async () => {
    const a = await makePod("Alpha");
    const b = await makePod("Bravo", {
      parentPodId: a._id,
      nestingLevel: 1,
      path: "Alpha > Bravo",
    });
    a.childPods = [b._id as Types.ObjectId];
    await a.save();

    const res = await call(String(b._id), null);
    expect(res.statusCode).toBe(200);
    const newB = await Pod.findById(b._id);
    expect(newB?.parentPodId).toBeNull();
    expect(newB?.nestingLevel).toBe(0);
    expect(newB?.path).toBe("Bravo");
  });

  it("rejects a cycle (moving a pod under its own descendant)", async () => {
    const a = await makePod("Alpha");
    const b = await makePod("Bravo", {
      parentPodId: a._id,
      nestingLevel: 1,
      path: "Alpha > Bravo",
    });
    a.childPods = [b._id as Types.ObjectId];
    await a.save();

    // Try to move Alpha under Bravo (Bravo is Alpha's child) → cycle.
    const res = await call(String(a._id), String(b._id));
    expect(res.statusCode).toBe(400);
    expect(res.body.message).toMatch(/descendant/i);
  });

  it("rejects making a pod its own parent", async () => {
    const a = await makePod("Alpha");
    const res = await call(String(a._id), String(a._id));
    expect(res.statusCode).toBe(400);
  });

  it("rejects moving under a private pod", async () => {
    const a = await makePod("Alpha");
    const priv = await makePod("Private", { type: "private" });
    const res = await call(String(a._id), String(priv._id));
    expect(res.statusCode).toBe(400);
    expect(res.body.message).toMatch(/private/i);
  });
});
