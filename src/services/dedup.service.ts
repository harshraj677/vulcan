import { Question } from "../models/Question.js";
import { normalizeContent, buildCanonical, computeContentHash } from "../utils/questionNormalize.js";

export interface NormalizedQuestion {
  normalized: string;
  canonical_question: string | null;
  contentHash: string;
}

export function normalizeQuestion(content: string): NormalizedQuestion {
  const norm = normalizeContent(content);
  return {
    normalized: norm,
    canonical_question: buildCanonical(norm),
    contentHash: computeContentHash(content),
  };
}

export type DuplicateType = "exact" | "canonical" | "batch-exact" | "batch-canonical";

export interface DedupResult {
  isDuplicate: boolean;
  duplicateType: DuplicateType | null;
  // _id string of the existing question, null for within-batch duplicates
  duplicateOf: string | null;
}

export interface DedupedQuestion {
  question: Record<string, any> & NormalizedQuestion;
  dedup: DedupResult;
}

// Runs deduplication for a batch of incoming questions against the DB and
// against each other. Uses two bulk queries (one for hashes, one for
// canonicals) rather than N per-row queries.
export async function dedupeQuestionBatch(
  questions: Array<{ content: string; [key: string]: any }>,
  tenantId: string,
): Promise<DedupedQuestion[]> {
  const enriched = questions.map((q) => ({
    ...q,
    ...normalizeQuestion(q.content),
  }));

  const allHashes = [...new Set(enriched.map((q) => q.contentHash))];
  const allCanonicals = [
    ...new Set(
      enriched
        .map((q) => q.canonical_question)
        .filter((c): c is string => c !== null)
    ),
  ];

  // Bulk-fetch existing questions that share a hash or canonical
  const existingByHash = new Map<string, string>(); // hash → _id
  if (allHashes.length > 0) {
    const found = await Question.find(
      { tenantId, contentHash: { $in: allHashes }, deletedAt: null },
      { _id: 1, contentHash: 1 }
    ).lean();
    for (const doc of found) {
      if (doc.contentHash) existingByHash.set(doc.contentHash, String(doc._id));
    }
  }

  const existingByCanonical = new Map<string, string>(); // canonical → _id
  if (allCanonicals.length > 0) {
    const found = await Question.find(
      { tenantId, canonical_question: { $in: allCanonicals }, deletedAt: null },
      { _id: 1, canonical_question: 1 }
    ).lean();
    for (const doc of found) {
      if (doc.canonical_question)
        existingByCanonical.set(doc.canonical_question, String(doc._id));
    }
  }

  // Track first-seen within this batch
  const batchHashes = new Map<string, number>();     // hash → first index
  const batchCanonicals = new Map<string, number>(); // canonical → first index

  const results: DedupedQuestion[] = [];

  for (let i = 0; i < enriched.length; i++) {
    const q = enriched[i]!;
    let dedup: DedupResult = { isDuplicate: false, duplicateType: null, duplicateOf: null };

    const dbHash = existingByHash.get(q.contentHash);
    if (dbHash) {
      dedup = { isDuplicate: true, duplicateType: "exact", duplicateOf: dbHash };
    } else if (q.canonical_question && existingByCanonical.has(q.canonical_question)) {
      dedup = {
        isDuplicate: true,
        duplicateType: "canonical",
        duplicateOf: existingByCanonical.get(q.canonical_question)!,
      };
    } else if (batchHashes.has(q.contentHash)) {
      dedup = { isDuplicate: true, duplicateType: "batch-exact", duplicateOf: null };
    } else if (q.canonical_question && batchCanonicals.has(q.canonical_question)) {
      dedup = { isDuplicate: true, duplicateType: "batch-canonical", duplicateOf: null };
    }

    if (!batchHashes.has(q.contentHash)) batchHashes.set(q.contentHash, i);
    if (q.canonical_question && !batchCanonicals.has(q.canonical_question))
      batchCanonicals.set(q.canonical_question, i);

    results.push({ question: q as Record<string, any> & NormalizedQuestion, dedup });
  }

  return results;
}
