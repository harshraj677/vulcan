// Concurrent-edit guard tests. The updateTest / updateAssignment
// handlers use `__v` as an optimistic-concurrency check — when the
// client passes `_version`, the update only commits if the live doc
// is still at that version. Otherwise the write returns 409 instead
// of silently clobbering the other admin's changes.
//
// We exercise the controllers directly via a mock req/res rather
// than spinning up Express so the test focuses on the guard's
// behaviour, not the routing layer.

import { describe, it, expect, beforeAll, afterAll, afterEach } from "vitest";
import mongoose from "mongoose";
import { MongoMemoryReplSet } from "mongodb-memory-server";
import { updateTest, updateAssignment } from "../controllers/testController.js";
import { Test } from "../models/Test.js";
import { TestAssignment } from "../models/TestAssignment.js";
import { makeAdmin, makePod, makeQuestion, makeTest, makeAssignment } from "./helpers.js";

let replset: MongoMemoryReplSet | null = null;

beforeAll(async () => {
  replset = await MongoMemoryReplSet.create({
    replSet: { count: 1, storageEngine: "wiredTiger" },
    instanceOpts: [{ launchTimeout: 120_000 }],
  });
  await mongoose.connect(replset.getUri());
  mongoose.set("bufferTimeoutMS", 2000);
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

// Minimal mock of an Express response so we can assert on what the
// controller would have sent over the wire.
function mockRes() {
  const state: { statusCode: number; body: any } = { statusCode: 200, body: undefined };
  const res: any = {
    status(code: number) {
      state.statusCode = code;
      return res;
    },
    json(body: any) {
      state.body = body;
      return res;
    },
  };
  return { res, state };
}

function mockReq(opts: { params?: any; body?: any; accountId?: mongoose.Types.ObjectId }): any {
  return {
    params: opts.params || {},
    body: opts.body || {},
    account: { _id: opts.accountId || new mongoose.Types.ObjectId() },
  };
}

describe("updateTest — concurrent-edit guard", () => {
  it("update with matching __v succeeds and bumps __v", async () => {
    const adminId = await makeAdmin();
    const pod = await makePod({ createdBy: adminId });
    const q = await makeQuestion({
      type: "MCQ", defaultMark: 1, createdBy: adminId,
      payload: { options: [{ text: "a", isCorrect: true }, { text: "b", isCorrect: false }] },
    });
    const test = await makeTest({
      podId: pod._id as mongoose.Types.ObjectId,
      createdBy: adminId,
      sections: [{ questions: [{ questionId: q._id as mongoose.Types.ObjectId, marks: 1 }] }],
    });
    const v0 = (test as any).__v;

    const { res, state } = mockRes();
    await updateTest(
      mockReq({ params: { id: test._id }, body: { title: "Edited", _version: v0 } }),
      res
    );

    expect(state.statusCode).toBe(200);
    expect(state.body.test.title).toBe("Edited");
    // Version should have incremented exactly once.
    const fresh = await Test.findById(test._id).lean();
    expect((fresh as any).__v).toBe(v0 + 1);
  });

  it("update with stale __v returns 409 and does NOT apply the change", async () => {
    const adminId = await makeAdmin();
    const pod = await makePod({ createdBy: adminId });
    const q = await makeQuestion({
      type: "MCQ", defaultMark: 1, createdBy: adminId,
      payload: { options: [{ text: "a", isCorrect: true }, { text: "b", isCorrect: false }] },
    });
    const test = await makeTest({
      podId: pod._id as mongoose.Types.ObjectId,
      createdBy: adminId,
      sections: [{ questions: [{ questionId: q._id as mongoose.Types.ObjectId, marks: 1 }] }],
    });
    const originalTitle = test.title;
    const v0 = (test as any).__v;

    // First admin saves successfully — bumps __v to v0+1.
    const r1 = mockRes();
    await updateTest(
      mockReq({ params: { id: test._id }, body: { title: "First Admin Edit", _version: v0 } }),
      r1.res
    );
    expect(r1.state.statusCode).toBe(200);

    // Second admin still holds the stale version. Their write should 409.
    const r2 = mockRes();
    await updateTest(
      mockReq({ params: { id: test._id }, body: { title: "Second Admin Edit (stale)", _version: v0 } }),
      r2.res
    );
    expect(r2.state.statusCode).toBe(409);
    expect(r2.state.body.conflict).toBe(true);
    expect(r2.state.body.currentVersion).toBe(v0 + 1);

    // Verify the stale write didn't apply.
    const persisted = await Test.findById(test._id).lean();
    expect((persisted as any).title).toBe("First Admin Edit");
    expect((persisted as any).title).not.toBe("Second Admin Edit (stale)");
    expect((persisted as any).title).not.toBe(originalTitle);
  });

  it("update without _version still works (back-compat for callers like the trash cron)", async () => {
    const adminId = await makeAdmin();
    const pod = await makePod({ createdBy: adminId });
    const q = await makeQuestion({
      type: "MCQ", defaultMark: 1, createdBy: adminId,
      payload: { options: [{ text: "a", isCorrect: true }, { text: "b", isCorrect: false }] },
    });
    const test = await makeTest({
      podId: pod._id as mongoose.Types.ObjectId,
      createdBy: adminId,
      sections: [{ questions: [{ questionId: q._id as mongoose.Types.ObjectId, marks: 1 }] }],
    });

    const { res, state } = mockRes();
    await updateTest(
      mockReq({ params: { id: test._id }, body: { title: "Cron edit, no version" } }),
      res
    );
    expect(state.statusCode).toBe(200);
    expect(state.body.test.title).toBe("Cron edit, no version");
  });

  it("update on a non-existent test returns 404 (not 409)", async () => {
    const fakeId = new mongoose.Types.ObjectId();
    const { res, state } = mockRes();
    await updateTest(
      mockReq({ params: { id: fakeId }, body: { title: "Nope", _version: 0 } }),
      res
    );
    expect(state.statusCode).toBe(404);
  });

  it("concurrent races — exactly one of two parallel updates wins", async () => {
    const adminId = await makeAdmin();
    const pod = await makePod({ createdBy: adminId });
    const q = await makeQuestion({
      type: "MCQ", defaultMark: 1, createdBy: adminId,
      payload: { options: [{ text: "a", isCorrect: true }, { text: "b", isCorrect: false }] },
    });
    const test = await makeTest({
      podId: pod._id as mongoose.Types.ObjectId,
      createdBy: adminId,
      sections: [{ questions: [{ questionId: q._id as mongoose.Types.ObjectId, marks: 1 }] }],
    });
    const v0 = (test as any).__v;

    // Fire two updates with the same starting version. Either order
    // of execution is fine; we just want exactly one to win.
    const r1 = mockRes(), r2 = mockRes();
    await Promise.all([
      updateTest(mockReq({ params: { id: test._id }, body: { title: "Edit A", _version: v0 } }), r1.res),
      updateTest(mockReq({ params: { id: test._id }, body: { title: "Edit B", _version: v0 } }), r2.res),
    ]);

    const statuses = [r1.state.statusCode, r2.state.statusCode].sort();
    expect(statuses).toEqual([200, 409]);

    const final = await Test.findById(test._id).lean();
    expect(["Edit A", "Edit B"]).toContain((final as any).title);
    expect((final as any).__v).toBe(v0 + 1);
  });
});

describe("updateAssignment — concurrent-edit guard", () => {
  it("stale _version 409s the second editor", async () => {
    const adminId = await makeAdmin();
    const pod = await makePod({ createdBy: adminId });
    const q = await makeQuestion({
      type: "MCQ", defaultMark: 1, createdBy: adminId,
      payload: { options: [{ text: "a", isCorrect: true }, { text: "b", isCorrect: false }] },
    });
    const test = await makeTest({
      podId: pod._id as mongoose.Types.ObjectId,
      createdBy: adminId,
      sections: [{ questions: [{ questionId: q._id as mongoose.Types.ObjectId, marks: 1 }] }],
    });
    const a = await makeAssignment({
      testId: test._id as mongoose.Types.ObjectId,
      podId: pod._id as mongoose.Types.ObjectId,
      createdBy: adminId,
    });
    const v0 = (a as any).__v;

    const r1 = mockRes();
    await updateAssignment(
      mockReq({ params: { id: a._id }, body: { notes: "first", _version: v0 } }),
      r1.res
    );
    expect(r1.state.statusCode).toBe(200);

    const r2 = mockRes();
    await updateAssignment(
      mockReq({ params: { id: a._id }, body: { notes: "stale second", _version: v0 } }),
      r2.res
    );
    expect(r2.state.statusCode).toBe(409);

    const final = await TestAssignment.findById(a._id).lean();
    expect((final as any).notes).toBe("first");
  });
});
