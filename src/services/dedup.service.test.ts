import { describe, it, expect, beforeAll, afterAll, afterEach } from "vitest";
import mongoose from "mongoose";
import { MongoMemoryServer } from "mongodb-memory-server";
import { normalizeContent, buildCanonical, computeContentHash } from "../utils/questionNormalize.js";
import { normalizeQuestion, dedupeQuestionBatch } from "./dedup.service.js";
import { Question } from "../models/Question.js";

// ─── Pure-function unit tests ────────────────────────────────────────────────

describe("normalizeContent", () => {
  it("strips HTML tags", () => {
    expect(normalizeContent("<p>Hello <b>world</b></p>")).toBe("hello world");
  });

  it("decodes common HTML entities", () => {
    expect(normalizeContent("A &amp; B &lt;3&gt; &quot;ok&quot; &#39;yes&#39;")).toBe(
      "a & b <3> \"ok\" 'yes'"
    );
  });

  it("collapses whitespace and lowercases", () => {
    expect(normalizeContent("  What   IS   a   Stack?  ")).toBe("what is a stack?");
  });

  it("handles already-plain text", () => {
    expect(normalizeContent("hello")).toBe("hello");
  });
});

describe("buildCanonical", () => {
  it("returns define template for 'What is X'", () => {
    expect(buildCanonical("what is a stack?")).toBe("define {a stack}");
  });

  it("returns define template for 'Define X'", () => {
    expect(buildCanonical("define recursion")).toBe("define {recursion}");
  });

  it("returns howto template", () => {
    expect(buildCanonical("how to reverse a linked list")).toBe(
      "howto {reverse a linked list}"
    );
  });

  it("returns difference template", () => {
    expect(buildCanonical("difference between tcp and udp")).toBe(
      "difference {tcp} vs {udp}"
    );
  });

  it("returns choose template for 'which of the following'", () => {
    expect(buildCanonical("which of the following is a prime number")).toBe(
      "choose {is a prime number}"
    );
  });

  it("returns null for unrecognised stems", () => {
    expect(buildCanonical("explain the entire history of computing")).toBeNull();
  });
});

describe("computeContentHash", () => {
  it("produces the same hash for HTML and plain-text equivalent", () => {
    const fromHtml = computeContentHash("<p>What is a Stack?</p>");
    const fromPlain = computeContentHash("what is a stack?");
    expect(fromHtml).toBe(fromPlain);
  });

  it("produces different hashes for different content", () => {
    expect(computeContentHash("question a")).not.toBe(computeContentHash("question b"));
  });
});

describe("normalizeQuestion", () => {
  it("returns all three fields", () => {
    const result = normalizeQuestion("<p>What is a Queue?</p>");
    expect(result.normalized).toBe("what is a queue?");
    expect(result.canonical_question).toBe("define {a queue}");
    expect(result.contentHash).toHaveLength(32); // MD5 hex
  });
});

// ─── Integration tests (dedupeQuestionBatch against in-memory Mongo) ─────────

const TENANT = "test-tenant";
const BANK = "test-bank";

const mcqPayload = {
  options: [
    { text: "A", isCorrect: true },
    { text: "B", isCorrect: false },
  ],
};

function makeQ(content: string) {
  return {
    content,
    tenantId: TENANT,
    bankId: BANK,
    type: "MCQ",
    payload: mcqPayload,
    difficulty: 1,
    subject: "CS",
    topic: "DSA",
    createdBy: new mongoose.Types.ObjectId(),
  };
}

describe("dedupeQuestionBatch (integration)", () => {
  let mongod: MongoMemoryServer;

  beforeAll(async () => {
    mongod = await MongoMemoryServer.create();
    await mongoose.connect(mongod.getUri());
  });

  afterAll(async () => {
    await mongoose.disconnect();
    await mongod.stop();
  });

  afterEach(async () => {
    await Question.deleteMany({});
  });

  it("returns no duplicates for a fresh batch with no DB data", async () => {
    const batch = [makeQ("What is a Stack?"), makeQ("What is a Queue?")];
    const results = await dedupeQuestionBatch(batch, TENANT);
    expect(results.every((r) => !r.dedup.isDuplicate)).toBe(true);
  });

  it("detects exact duplicate against an existing DB question", async () => {
    // Insert a question that has the same content
    const existing = new Question({
      ...makeQ("<p>What is a Stack?</p>"),
      status: "ready",
    });
    await existing.save();

    // Same content (different HTML wrapping — should normalise to same hash)
    const results = await dedupeQuestionBatch(
      [makeQ("<p>What is a Stack?</p>")],
      TENANT
    );
    expect(results[0]!.dedup.isDuplicate).toBe(true);
    expect(results[0]!.dedup.duplicateType).toBe("exact");
    expect(results[0]!.dedup.duplicateOf).toBe(String(existing._id));
  });

  it("detects canonical duplicate against an existing DB question", async () => {
    // Insert a question whose canonical form matches
    const existing = new Question({
      ...makeQ("What is a Stack?"),
      status: "ready",
    });
    await existing.save();

    // Different wording but same canonical "define {a stack}"
    const results = await dedupeQuestionBatch(
      [makeQ("Define a Stack")],
      TENANT
    );
    expect(results[0]!.dedup.isDuplicate).toBe(true);
    expect(results[0]!.dedup.duplicateType).toBe("canonical");
    expect(results[0]!.dedup.duplicateOf).toBe(String(existing._id));
  });

  it("detects exact duplicate within the same batch", async () => {
    const q = makeQ("What is a Stack?");
    const results = await dedupeQuestionBatch([q, { ...q }], TENANT);
    expect(results[0]!.dedup.isDuplicate).toBe(false);
    expect(results[1]!.dedup.isDuplicate).toBe(true);
    expect(results[1]!.dedup.duplicateType).toBe("batch-exact");
  });

  it("detects canonical duplicate within the same batch", async () => {
    const results = await dedupeQuestionBatch(
      [makeQ("What is a Stack?"), makeQ("Define a Stack")],
      TENANT
    );
    expect(results[0]!.dedup.isDuplicate).toBe(false);
    expect(results[1]!.dedup.isDuplicate).toBe(true);
    expect(results[1]!.dedup.duplicateType).toBe("batch-canonical");
  });

  it("does not cross tenants — same content in a different tenant is not a duplicate", async () => {
    const existing = new Question({
      ...makeQ("What is a Stack?"),
      tenantId: "other-tenant",
      status: "ready",
    });
    await existing.save();

    const results = await dedupeQuestionBatch(
      [makeQ("What is a Stack?")],
      TENANT // different tenant
    );
    expect(results[0]!.dedup.isDuplicate).toBe(false);
  });

  it("enriches each result with normalized, contentHash, canonical_question", async () => {
    const results = await dedupeQuestionBatch(
      [makeQ("What is a Stack?")],
      TENANT
    );
    const q = results[0]!.question;
    expect(q.normalized).toBe("what is a stack?");
    expect(q.canonical_question).toBe("define {a stack}");
    expect(q.contentHash).toHaveLength(32);
  });
});
