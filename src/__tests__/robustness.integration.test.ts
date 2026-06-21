// Locks in the Tier 1/2/3 robustness fixes: publish validation, bulk-op
// pod-scoping, question-delete referential integrity, soft-delete cascade,
// and the access helpers (writablePodIdsFor / isPodSuspended).

import { describe, it, expect, beforeAll, afterAll, afterEach } from "vitest";
import mongoose from "mongoose";
import { MongoMemoryReplSet } from "mongodb-memory-server";

import { Test } from "../models/Test.js";
import { TestAttempt } from "../models/TestAttempt.js";
import { TestResponse } from "../models/TestResponse.js";
import { Pod } from "../models/Pod.js";
import {
  createTest,
  updateTest,
  deleteTest,
  bulkDeleteTests,
} from "../controllers/testController.js";
import { deleteQuestion } from "../controllers/questionController.js";
import {
  startAttempt,
  getAttemptQuestions,
  getAttemptResults,
} from "../controllers/testAttemptController.js";
import {
  issueTestLicenses,
  listTestLicenses,
  revokeTestLicense,
} from "../controllers/testLicenseController.js";
import { writablePodIdsFor, isPodSuspended } from "../utils/access.js";
import {
  makeAdmin,
  makePod,
  makeQuestion,
  makeTest,
  makeUser,
  makeAssignment,
  startAttemptDirect,
} from "./helpers.js";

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

function mockRes() {
  const state: { statusCode: number; body: any } = { statusCode: 200, body: undefined };
  const res: any = {
    status(code: number) { state.statusCode = code; return res; },
    json(body: any) { state.body = body; return res; },
  };
  return { res, state };
}
function mockReq(opts: { params?: any; body?: any; query?: any; account?: any }): any {
  return {
    params: opts.params || {},
    body: opts.body || {},
    query: opts.query || {},
    account: opts.account || { _id: new mongoose.Types.ObjectId() },
  };
}

describe("publish validation", () => {
  it("rejects creating a published test with no sections", async () => {
    const adminId = await makeAdmin();
    const pod = await makePod({ createdBy: adminId });
    const { res, state } = mockRes();
    await createTest(
      mockReq({
        body: {
          podId: String(pod._id),
          title: "Empty test",
          durationSeconds: 600,
          sections: [],
          status: "published",
        },
        account: { _id: adminId },
      }),
      res
    );
    expect(state.statusCode).toBe(400);
    expect(state.body.message).toMatch(/no sections/i);
  });

  it("rejects updating a test to published when it has no sections", async () => {
    const adminId = await makeAdmin();
    const pod = await makePod({ createdBy: adminId });
    const test = await makeTest({ podId: pod._id as any, createdBy: adminId, sections: [] });
    const { res, state } = mockRes();
    await updateTest(
      mockReq({ params: { id: String(test._id) }, body: { status: "published" }, account: { _id: adminId } }),
      res
    );
    expect(state.statusCode).toBe(400);
  });

  it("allows publishing a test that has a populated section", async () => {
    const adminId = await makeAdmin();
    const pod = await makePod({ createdBy: adminId });
    const q = await makeQuestion({
      type: "MCQ", defaultMark: 1, createdBy: adminId,
      payload: { options: [{ text: "a", isCorrect: true }, { text: "b", isCorrect: false }] },
    });
    const test = await makeTest({
      podId: pod._id as any, createdBy: adminId,
      sections: [{ questions: [{ questionId: q._id as any, marks: 1 }] }],
    });
    const { res, state } = mockRes();
    await updateTest(
      mockReq({ params: { id: String(test._id) }, body: { status: "published" }, account: { _id: adminId } }),
      res
    );
    expect(state.statusCode).toBe(200);
  });
});

describe("bulk ops pod-scoping", () => {
  it("a non-super only bulk-deletes tests in pods they can write", async () => {
    const mine = await makeAdmin();
    const other = await makeAdmin();
    const myPod = await makePod({ createdBy: mine });
    const otherPod = await makePod({ createdBy: other });
    const myTest = await makeTest({ podId: myPod._id as any, createdBy: mine, sections: [] });
    const otherTest = await makeTest({ podId: otherPod._id as any, createdBy: other, sections: [] });

    const { res, state } = mockRes();
    await bulkDeleteTests(
      mockReq({
        body: { testIds: [String(myTest._id), String(otherTest._id)] },
        account: { _id: mine, isSuperAdmin: false },
      }),
      res
    );
    expect(state.statusCode).toBe(200);
    expect(state.body.deleted).toBe(1); // only my pod's test

    // withDeleted bypasses the soft-delete pre-find guard so we can inspect both.
    const mineAfter = await Test.findById(myTest._id).setOptions({ withDeleted: true } as any).lean();
    const otherAfter = await Test.findById(otherTest._id).setOptions({ withDeleted: true } as any).lean();
    expect(mineAfter?.deletedAt).toBeTruthy();
    expect(otherAfter?.deletedAt).toBeFalsy(); // untouched
  });
});

describe("question delete referential integrity", () => {
  it("refuses to delete a question used in a published test", async () => {
    const adminId = await makeAdmin();
    const pod = await makePod({ createdBy: adminId });
    const q = await makeQuestion({
      type: "MCQ", defaultMark: 1, createdBy: adminId,
      payload: { options: [{ text: "a", isCorrect: true }, { text: "b", isCorrect: false }] },
    });
    await makeTest({
      podId: pod._id as any, createdBy: adminId, status: "published",
      sections: [{ questions: [{ questionId: q._id as any, marks: 1 }] }],
    });
    const { res, state } = mockRes();
    await deleteQuestion(
      mockReq({ params: { id: String(q._id) }, account: { _id: adminId } }),
      res
    );
    expect(state.statusCode).toBe(409);
    expect(state.body.usedInTests).toBeGreaterThan(0);
  });

  it("allows force-delete with force=true", async () => {
    const adminId = await makeAdmin();
    const pod = await makePod({ createdBy: adminId });
    const q = await makeQuestion({
      type: "MCQ", defaultMark: 1, createdBy: adminId,
      payload: { options: [{ text: "a", isCorrect: true }, { text: "b", isCorrect: false }] },
    });
    await makeTest({
      podId: pod._id as any, createdBy: adminId, status: "published",
      sections: [{ questions: [{ questionId: q._id as any, marks: 1 }] }],
    });
    const { res, state } = mockRes();
    await deleteQuestion(
      mockReq({ params: { id: String(q._id) }, body: { force: true }, account: { _id: adminId, tenantId: "default" } }),
      res
    );
    expect(state.statusCode).toBe(200);
  });
});

describe("soft-delete cascade", () => {
  it("deleting a test cascades to its attempts and responses", async () => {
    const adminId = await makeAdmin();
    const pod = await makePod({ createdBy: adminId });
    const test = await makeTest({ podId: pod._id as any, createdBy: adminId, sections: [] });
    const userId = new mongoose.Types.ObjectId();
    const attempt = await TestAttempt.create({
      testId: test._id, userId, podId: pod._id, accessVia: "assignment",
      attemptNumber: 1, mode: "VULCANS", status: "submitted",
      startedAt: new Date(), expiresAt: new Date(Date.now() + 3600_000),
    } as any);
    await TestResponse.create({
      attemptId: attempt._id, testId: test._id, questionId: new mongoose.Types.ObjectId(),
      userId, sectionId: "s1", questionType: "MCQ",
    } as any);

    const { res, state } = mockRes();
    await deleteTest(
      mockReq({ params: { id: String(test._id) }, account: { _id: adminId } }),
      res
    );
    expect(state.statusCode).toBe(200);

    const a = await TestAttempt.findById(attempt._id).lean();
    const r = await TestResponse.findOne({ attemptId: attempt._id }).lean();
    expect(a?.deletedAt).toBeTruthy();
    expect(r?.deletedAt).toBeTruthy();
    expect(a?.deletionId).toBe(state.body.deletionId);
  });
});

describe("access helpers", () => {
  it("writablePodIdsFor returns null for super admin, scoped list otherwise", async () => {
    const me = await makeAdmin();
    const someoneElse = await makeAdmin();
    const mine = await makePod({ createdBy: me });
    await makePod({ createdBy: someoneElse });

    const superResult = await writablePodIdsFor({ _id: me, isSuperAdmin: true });
    expect(superResult).toBeNull();

    const scoped = await writablePodIdsFor({ _id: me, isSuperAdmin: false });
    expect(scoped).toEqual([String(mine._id)]);
  });

  it("isPodSuspended is false for active, true for suspended, and cascades to children", async () => {
    const adminId = await makeAdmin();
    const parent = await makePod({ createdBy: adminId });
    expect(await isPodSuspended(parent._id)).toBe(false);
    expect(await isPodSuspended(null)).toBe(false);

    const child = new Pod({
      name: `Child ${Date.now()}`, type: "institution",
      createdBy: adminId, parentPodId: parent._id, invitedUsers: [],
    });
    await child.save();

    (parent as any).isActive = false;
    await parent.save();
    expect(await isPodSuspended(parent._id)).toBe(true);
    expect(await isPodSuspended(child._id)).toBe(true); // inherits from suspended parent
  });
});

// Shared fixture: a published 1-question test + assignment + a member user.
async function scenario() {
  const adminId = await makeAdmin();
  const user = await makeUser();
  const pod = await makePod({ createdBy: adminId, userIds: [user._id as any] });
  const q = await makeQuestion({
    type: "MCQ", defaultMark: 1, createdBy: adminId,
    payload: { options: [{ text: "a", isCorrect: true }, { text: "b", isCorrect: false }] },
  });
  const test = await makeTest({
    podId: pod._id as any, createdBy: adminId, status: "published",
    sections: [{ questions: [{ questionId: q._id as any, marks: 1 }] }],
  });
  const assignment = await makeAssignment({
    testId: test._id as any, podId: pod._id as any, createdBy: adminId,
  });
  return { adminId, user, pod, q, test, assignment };
}

describe("suspension grace (in-flight attempts)", () => {
  it("blocks a NEW start but lets an already-in-progress attempt resume", async () => {
    const { user, pod, test, assignment } = await scenario();
    const attempt = await startAttemptDirect({ test, user, assignment });

    // Suspend the pod after the attempt is already running.
    (pod as any).isActive = false;
    await pod.save();

    // New start → blocked.
    const start = mockRes();
    await startAttempt(
      mockReq({ params: { testId: String(test._id) }, account: { _id: user._id } }),
      start.res
    );
    expect(start.state.statusCode).toBe(403);

    // Resume of the in-flight attempt → allowed (grace).
    const resume = mockRes();
    await getAttemptQuestions(
      mockReq({ params: { attemptId: String(attempt._id) }, account: { _id: user._id } }),
      resume.res
    );
    expect(resume.state.statusCode).toBe(200);
    expect(resume.state.body.questions.length).toBe(1);
  });
});

describe("lazy auto-finalise safety net", () => {
  it("finalises an expired in-progress attempt on the next questions fetch", async () => {
    const { user, test, assignment } = await scenario();
    // Already expired (negative remaining time) — simulates a down worker.
    const attempt = await startAttemptDirect({ test, user, assignment, expiresInSeconds: -10 });
    expect(attempt.status).toBe("in_progress");

    const r = mockRes();
    await getAttemptQuestions(
      mockReq({ params: { attemptId: String(attempt._id) }, account: { _id: user._id } }),
      r.res
    );
    expect(r.state.statusCode).toBe(200);

    const after = await TestAttempt.findById(attempt._id).lean();
    expect(after?.status).not.toBe("in_progress"); // auto-finalised
  });
});

describe("results survive test deletion", () => {
  it("renders results from the snapshot after the test is deleted", async () => {
    const { adminId, user, test, assignment } = await scenario();
    const attempt = await startAttemptDirect({ test, user, assignment });
    attempt.status = "submitted";
    (attempt as any).submittedAt = new Date();
    await attempt.save();

    // Delete the test.
    const del = mockRes();
    await deleteTest(
      mockReq({ params: { id: String(test._id) }, account: { _id: adminId } }),
      del.res
    );
    expect(del.state.statusCode).toBe(200);

    // Results still render (title from snapshot), not a 404.
    const r = mockRes();
    await getAttemptResults(
      mockReq({ params: { attemptId: String(attempt._id) }, account: { _id: user._id } }),
      r.res
    );
    expect(r.state.statusCode).toBe(200);
    expect(r.state.body.results.testTitle).toBe(test.title);
  });
});

describe("quiz licensing", () => {
  async function makeAccessTest(accessType: string, extra: any = {}) {
    const adminId = await makeAdmin();
    const pod = await makePod({ createdBy: adminId });
    const q = await makeQuestion({
      type: "MCQ", defaultMark: 1, createdBy: adminId,
      payload: { options: [{ text: "a", isCorrect: true }, { text: "b", isCorrect: false }] },
    });
    const test = await makeTest({
      podId: pod._id as any, createdBy: adminId, status: "published",
      sections: [{ questions: [{ questionId: q._id as any, marks: 1 }] }],
    });
    (test as any).accessType = accessType;
    Object.assign(test, extra);
    await test.save();
    return { adminId, test };
  }
  const superReq = (adminId: any, params: any, body: any = {}) =>
    mockReq({ params, body, account: { _id: adminId, isSuperAdmin: true } });

  it("public test: any signed-in user (not in the pod) can start", async () => {
    const { test } = await makeAccessTest("public");
    const user = await makeUser();
    const s = mockRes();
    await startAttempt(
      mockReq({ params: { testId: String(test._id) }, account: { _id: user._id } }),
      s.res
    );
    expect(s.state.statusCode).toBe(201);
  });

  it("license: an issued student can start; revoking blocks them; an un-issued user can't", async () => {
    const { adminId, test } = await makeAccessTest("license");
    const user = await makeUser();
    const other = await makeUser();

    const iss = mockRes();
    await issueTestLicenses(superReq(adminId, { testId: String(test._id) }, { emails: [user.email] }), iss.res);
    expect(iss.state.body.issued).toBe(1);

    // Un-issued user is denied.
    const sOther = mockRes();
    await startAttempt(mockReq({ params: { testId: String(test._id) }, account: { _id: other._id } }), sOther.res);
    expect(sOther.state.statusCode).toBe(404);

    // Issued user can start.
    const s1 = mockRes();
    await startAttempt(mockReq({ params: { testId: String(test._id) }, account: { _id: user._id } }), s1.res);
    expect(s1.state.statusCode).toBe(201);

    // Revoke → issued user is blocked on the next start.
    const list = mockRes();
    await listTestLicenses(superReq(adminId, { testId: String(test._id) }), list.res);
    const licId = list.state.body.licenses[0].id;
    const rev = mockRes();
    await revokeTestLicense(superReq(adminId, { testId: String(test._id), licenseId: licId }), rev.res);
    expect(rev.state.statusCode).toBe(200);
    const s2 = mockRes();
    await startAttempt(mockReq({ params: { testId: String(test._id) }, account: { _id: user._id } }), s2.res);
    expect(s2.state.statusCode).toBe(404);
  });

  it("seat cap: licenseSeats=1 issues one and skips the rest", async () => {
    const { adminId, test } = await makeAccessTest("license", { licenseSeats: 1 });
    const a = await makeUser();
    const b = await makeUser();
    const iss = mockRes();
    await issueTestLicenses(superReq(adminId, { testId: String(test._id) }, { emails: [a.email, b.email] }), iss.res);
    expect(iss.state.body.issued).toBe(1);
    expect(iss.state.body.skipped.length).toBe(1);
  });
});
