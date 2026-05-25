// Resolves a section's dynamic question pool spec into a concrete list
// of question IDs. Called once per attempt at startAttempt time —
// the resulting list is frozen into the attempt's testSnapshot so
// resume always returns the same set.
//
// Determinism is by per-attempt seed: same (userId, testId, attemptNumber,
// sectionId) tuple always produces the same sample. Two students get
// different samples because their userId differs.

import mongoose, { Types } from "mongoose";
import { Question } from "../models/Question.js";
import { seededShuffle } from "./testGrading.service.js";

// v1 grading engine only handles these. Pool resolution silently
// drops any other types so an admin doesn't accidentally include
// CODING questions in a pool whose section can't grade them.
const V1_ALLOWED_TYPES = [
  "MCQ", "MSQ", "TRUE_FALSE", "NUMERICAL", "FILL_BLANK",
  "MATCH", "ORDER", "SHORT_ANSWER", "ESSAY",
];

export interface ResolvedPoolPick {
  questionId: Types.ObjectId;
  type: string;
  difficulty: number | undefined;
  // Difficulty bucket the question was sampled into when quotas are
  // active. Useful for snapshotting and for the admin "what got picked
  // and why" view.
  pickedFor?: "easy" | "medium" | "hard" | "flat";
}

export interface ResolvePoolOpts {
  spec: any;          // ISectionPoolSpec (de-mongoosified)
  podId: Types.ObjectId | string;
  seed: string;
}

/**
 * Pick questions for one section's pool.
 *
 * Algorithm:
 *   1. Build a Mongo query from spec.folderIds + filters.
 *   2. Fetch candidate IDs (with type + difficulty for stratification).
 *   3. If quotas are set: bucket by difficulty, seeded-shuffle each
 *      bucket independently, take quota[bucket] from the front.
 *   4. Else: seeded-shuffle the whole pool, take `count` from the front.
 *   5. Fallback: if a bucket has fewer candidates than quota, take all.
 *      Same for the flat path. We never error on under-supply — the
 *      attempt still starts; admins see a smaller-than-expected test.
 */
export async function resolveSectionPool(opts: ResolvePoolOpts): Promise<ResolvedPoolPick[]> {
  const { spec, seed } = opts;
  if (!spec || !Array.isArray(spec.folderIds) || spec.folderIds.length === 0) {
    return [];
  }

  // 1. Candidate query — folder union + filters.
  const query: any = {
    folderId: { $in: spec.folderIds.map((f: any) => new mongoose.Types.ObjectId(String(f))) },
    isActive: true,
    status: { $in: ["ready", "approved"] }, // skip drafts in pool
  };
  // Type filter — intersect with v1 allowed list either way.
  if (spec.types && spec.types.length) {
    query.type = { $in: spec.types.filter((t: string) => V1_ALLOWED_TYPES.includes(t)) };
  } else {
    query.type = { $in: V1_ALLOWED_TYPES };
  }
  if (spec.subjects?.length) query.subject = { $in: spec.subjects };
  if (spec.topics?.length) query.topic = { $in: spec.topics };
  if (spec.bankId) query.bankId = spec.bankId;
  if (spec.difficulties?.length && !spec.quotas) {
    // Only apply difficulty filter at query time when quotas aren't
    // driving the bucket split — otherwise the quota path needs ALL
    // difficulties to bucket properly.
    query.difficulty = { $in: spec.difficulties };
  }

  // 2. Fetch candidates. We pull only the fields we need for sampling
  // to keep the query small even with thousands of questions in the
  // pool. `lean()` returns FlattenMaps<unknown> which can't be unified
  // with ObjectId without a cast, so we narrow the type explicitly.
  const candidates = (await Question.find(query)
    .select("_id type difficulty")
    .lean()) as unknown as Array<{ _id: Types.ObjectId; type: string; difficulty?: number }>;

  // 3. Quota-stratified path.
  if (spec.quotas && (spec.quotas.easy || spec.quotas.medium || spec.quotas.hard)) {
    return pickByQuotas(candidates, spec.quotas, seed);
  }

  // 4. Flat random path — shuffle all candidates, take `count`.
  const shuffled = seededShuffle(candidates.map((c) => c._id.toString()), seed);
  const target = Math.min(spec.count, shuffled.length);
  const idIndex = new Map(candidates.map((c) => [c._id.toString(), c]));
  return shuffled.slice(0, target).map((idStr) => {
    const c = idIndex.get(idStr)!;
    return {
      questionId: c._id,
      type: c.type,
      difficulty: c.difficulty,
      pickedFor: "flat",
    };
  });
}

function pickByQuotas(
  candidates: Array<{ _id: any; type: string; difficulty?: number }>,
  quotas: { easy?: number; medium?: number; hard?: number },
  seed: string
): ResolvedPoolPick[] {
  // Standard mapping: 1 = easy, 2 = medium, 3 = hard.
  const buckets: Record<"easy" | "medium" | "hard", typeof candidates> = {
    easy: [],
    medium: [],
    hard: [],
  };
  for (const c of candidates) {
    if (c.difficulty === 1) buckets.easy.push(c);
    else if (c.difficulty === 2) buckets.medium.push(c);
    else if (c.difficulty === 3) buckets.hard.push(c);
  }

  const picks: ResolvedPoolPick[] = [];
  for (const tier of ["easy", "medium", "hard"] as const) {
    const want = quotas[tier] ?? 0;
    if (want <= 0) continue;
    const bucket = buckets[tier];
    // Seed per-tier so adding/removing a tier doesn't shift the other
    // tiers' samples — important for reproducibility while admins
    // tune quotas.
    const shuffled = seededShuffle(
      bucket.map((c) => c._id.toString()),
      `${seed}:${tier}`
    );
    const take = Math.min(want, shuffled.length);
    const tierIndex = new Map(bucket.map((c) => [c._id.toString(), c]));
    for (const idStr of shuffled.slice(0, take)) {
      const c = tierIndex.get(idStr)!;
      picks.push({
        questionId: c._id,
        type: c.type,
        difficulty: c.difficulty,
        pickedFor: tier,
      });
    }
  }
  return picks;
}

/**
 * Sizing/preview for the admin UI — count of candidates matching the
 * pool spec without doing the sample. Used by the create page so the
 * teacher can see "247 questions match these filters" before saving.
 */
export async function previewPoolSize(spec: any): Promise<{
  total: number;
  byDifficulty: { easy: number; medium: number; hard: number; unknown: number };
  byType: Record<string, number>;
}> {
  if (!spec || !Array.isArray(spec.folderIds) || spec.folderIds.length === 0) {
    return { total: 0, byDifficulty: { easy: 0, medium: 0, hard: 0, unknown: 0 }, byType: {} };
  }
  const query: any = {
    folderId: { $in: spec.folderIds.map((f: any) => new mongoose.Types.ObjectId(String(f))) },
    isActive: true,
    status: { $in: ["ready", "approved"] },
  };
  if (spec.types?.length) {
    query.type = { $in: spec.types.filter((t: string) => V1_ALLOWED_TYPES.includes(t)) };
  } else {
    query.type = { $in: V1_ALLOWED_TYPES };
  }
  if (spec.subjects?.length) query.subject = { $in: spec.subjects };
  if (spec.topics?.length) query.topic = { $in: spec.topics };
  if (spec.bankId) query.bankId = spec.bankId;
  if (spec.difficulties?.length && !spec.quotas) {
    query.difficulty = { $in: spec.difficulties };
  }

  const docs = await Question.find(query).select("type difficulty").lean();
  const byType: Record<string, number> = {};
  const byDifficulty = { easy: 0, medium: 0, hard: 0, unknown: 0 };
  for (const d of docs) {
    byType[d.type] = (byType[d.type] || 0) + 1;
    if (d.difficulty === 1) byDifficulty.easy++;
    else if (d.difficulty === 2) byDifficulty.medium++;
    else if (d.difficulty === 3) byDifficulty.hard++;
    else byDifficulty.unknown++;
  }
  return { total: docs.length, byDifficulty, byType };
}
