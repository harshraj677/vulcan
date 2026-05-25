// Integration tests for the dynamic-pool feature. The pool resolver
// samples questions from a folder at attempt-start time and freezes
// them into the testSnapshot. These tests pin down the three
// guarantees we promised:
//
//   1. Anti-cheat: two students get different samples from the same pool.
//   2. Resume determinism: same student + same attempt → same sample.
//   3. Quotas: when a difficulty quota is set, picks come from the
//      right buckets and undersized buckets fall back to "all of them".

import { describe, it, expect, beforeAll, afterAll, afterEach } from "vitest";
import mongoose, { Types } from "mongoose";
import { MongoMemoryReplSet } from "mongodb-memory-server";
import { resolveSectionPool, previewPoolSize } from "../services/poolResolver.service.js";
import { Question } from "../models/Question.js";
import { QuestionFolder } from "../models/QuestionFolder.js";
import { makeAdmin, makeQuestion } from "./helpers.js";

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

// Seed a folder + N questions with controllable difficulty mix.
async function seedFolderWithQuestions(opts: {
  adminId: Types.ObjectId;
  count: number;
  difficulties?: number[]; // round-robin assigned if shorter than count
}) {
  const folder = await QuestionFolder.create({
    name: `Folder ${Date.now()}-${Math.random()}`,
    bankId: "default-bank",
    tenantId: "default",
    parentFolderId: null,
    path: "/root",
    depth: 0,
    createdBy: opts.adminId,
  });
  const questions = [] as any[];
  for (let i = 0; i < opts.count; i++) {
    const difficulty = opts.difficulties ? opts.difficulties[i % opts.difficulties.length] : 2;
    const q = await makeQuestion({
      type: "MCQ",
      defaultMark: 1,
      createdBy: opts.adminId,
      payload: { options: [{ text: "a", isCorrect: true }, { text: "b", isCorrect: false }] },
    });
    // Force the folder + difficulty (makeQuestion uses default-bank,
    // no folder, difficulty 2).
    (q as any).folderId = folder._id;
    (q as any).difficulty = difficulty;
    await q.save();
    questions.push(q);
  }
  return { folder, questions };
}

describe("resolveSectionPool — anti-cheat across students", () => {
  it("two different seeds (i.e. two students) get different samples from the same pool", async () => {
    const adminId = await makeAdmin();
    const { folder } = await seedFolderWithQuestions({ adminId, count: 20 });

    const studentA = await resolveSectionPool({
      spec: { folderIds: [folder._id], count: 5 },
      podId: new mongoose.Types.ObjectId(),
      seed: "userA:test1:1:secX",
    });
    const studentB = await resolveSectionPool({
      spec: { folderIds: [folder._id], count: 5 },
      podId: new mongoose.Types.ObjectId(),
      seed: "userB:test1:1:secX",
    });

    expect(studentA).toHaveLength(5);
    expect(studentB).toHaveLength(5);

    // The intersection should NOT be the full 5 — with 20 candidates
    // and 5 picks, two independent samples collide on ≤2 items in
    // expectation. We're checking the sets aren't identical.
    const aIds = new Set(studentA.map((p) => String(p.questionId)));
    const bIds = new Set(studentB.map((p) => String(p.questionId)));
    const intersection = [...aIds].filter((id) => bIds.has(id));
    expect(intersection.length).toBeLessThan(5);
  });
});

describe("resolveSectionPool — resume determinism", () => {
  it("same seed → same sample, byte for byte", async () => {
    const adminId = await makeAdmin();
    const { folder } = await seedFolderWithQuestions({ adminId, count: 30 });

    const first = await resolveSectionPool({
      spec: { folderIds: [folder._id], count: 7 },
      podId: new mongoose.Types.ObjectId(),
      seed: "stable-seed-123",
    });
    const second = await resolveSectionPool({
      spec: { folderIds: [folder._id], count: 7 },
      podId: new mongoose.Types.ObjectId(),
      seed: "stable-seed-123",
    });

    expect(first.map((p) => String(p.questionId))).toEqual(
      second.map((p) => String(p.questionId))
    );
  });

  it("a different seed produces a different ordering even with same candidate pool", async () => {
    const adminId = await makeAdmin();
    const { folder } = await seedFolderWithQuestions({ adminId, count: 10 });

    const a = await resolveSectionPool({
      spec: { folderIds: [folder._id], count: 10 },
      podId: new mongoose.Types.ObjectId(),
      seed: "alpha",
    });
    const b = await resolveSectionPool({
      spec: { folderIds: [folder._id], count: 10 },
      podId: new mongoose.Types.ObjectId(),
      seed: "beta",
    });

    // Same set of 10 questions (count == pool size), but order differs.
    const aOrder = a.map((p) => String(p.questionId)).join(",");
    const bOrder = b.map((p) => String(p.questionId)).join(",");
    expect(aOrder).not.toBe(bOrder);
  });
});

describe("resolveSectionPool — difficulty quotas", () => {
  it("picks the right count per difficulty bucket", async () => {
    const adminId = await makeAdmin();
    // 6 easy, 6 medium, 6 hard
    const { folder } = await seedFolderWithQuestions({
      adminId, count: 18, difficulties: [1, 1, 1, 1, 1, 1, 2, 2, 2, 2, 2, 2, 3, 3, 3, 3, 3, 3],
    });

    const picks = await resolveSectionPool({
      spec: {
        folderIds: [folder._id],
        count: 6,
        quotas: { easy: 1, medium: 3, hard: 2 },
      },
      podId: new mongoose.Types.ObjectId(),
      seed: "quota-test",
    });

    expect(picks).toHaveLength(6);
    const counts = { easy: 0, medium: 0, hard: 0 };
    picks.forEach((p) => {
      if (p.difficulty === 1) counts.easy++;
      else if (p.difficulty === 2) counts.medium++;
      else if (p.difficulty === 3) counts.hard++;
    });
    expect(counts.easy).toBe(1);
    expect(counts.medium).toBe(3);
    expect(counts.hard).toBe(2);
  });

  it("under-supply in a bucket falls back to 'all of them' (no error)", async () => {
    const adminId = await makeAdmin();
    // 5 medium only — no easy, no hard.
    const { folder } = await seedFolderWithQuestions({
      adminId, count: 5, difficulties: [2, 2, 2, 2, 2],
    });

    const picks = await resolveSectionPool({
      spec: {
        folderIds: [folder._id],
        count: 10,
        quotas: { easy: 3, medium: 4, hard: 3 }, // 6 short
      },
      podId: new mongoose.Types.ObjectId(),
      seed: "under-supply",
    });

    // Easy bucket: empty → 0 picks. Medium: 5 candidates, want 4 → 4 picks. Hard: empty → 0.
    expect(picks).toHaveLength(4);
    expect(picks.every((p) => p.difficulty === 2)).toBe(true);
  });
});

describe("resolveSectionPool — filters + edge cases", () => {
  it("empty folderIds returns empty array — never errors", async () => {
    const picks = await resolveSectionPool({
      spec: { folderIds: [], count: 5 },
      podId: new mongoose.Types.ObjectId(),
      seed: "x",
    });
    expect(picks).toEqual([]);
  });

  it("count larger than pool returns the whole pool (no over-supply)", async () => {
    const adminId = await makeAdmin();
    const { folder } = await seedFolderWithQuestions({ adminId, count: 3 });

    const picks = await resolveSectionPool({
      spec: { folderIds: [folder._id], count: 100 },
      podId: new mongoose.Types.ObjectId(),
      seed: "huge-ask",
    });
    expect(picks).toHaveLength(3);
  });
});

describe("previewPoolSize — admin sizing", () => {
  it("returns total + difficulty breakdown + per-type counts", async () => {
    const adminId = await makeAdmin();
    const { folder } = await seedFolderWithQuestions({
      adminId, count: 9, difficulties: [1, 1, 2, 2, 2, 2, 3, 3, 3],
    });

    const sizing = await previewPoolSize({ folderIds: [folder._id] });
    expect(sizing.total).toBe(9);
    expect(sizing.byDifficulty).toEqual({ easy: 2, medium: 4, hard: 3, unknown: 0 });
    expect(sizing.byType.MCQ).toBe(9);
  });
});
