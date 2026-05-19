import { describe, it, expect } from "vitest";
import {
  gradeAnswer,
  sanitizeQuestionForStudent,
  seededShuffle,
  assertShuffleDeterminism,
  type GradeOptions,
} from "./testGrading.service.js";

// Type-shim — we only exercise the .type + .payload fields, so a
// minimal stand-in is enough; the grading service deliberately takes
// `IQuestion` but never touches Mongoose machinery.
const fakeQ = (type: string, payload: any): any => ({
  _id: "fake-id",
  type,
  content: "Sample content",
  payload,
});

const opts = (overrides: Partial<GradeOptions> = {}): GradeOptions => ({
  marks: 4,
  negativeMarks: 1,
  allowPartialCredit: true,
  ...overrides,
});

describe("gradeAnswer — MCQ", () => {
  const q = fakeQ("MCQ", {
    options: [
      { text: "A", isCorrect: false },
      { text: "B", isCorrect: true },
      { text: "C", isCorrect: false },
    ],
  });

  it("awards full marks for the correct option (opt_1)", () => {
    const r = gradeAnswer(q, { selectedOptionId: "opt_1" }, opts());
    expect(r).toMatchObject({ isCorrect: true, marksAwarded: 4, partialRatio: 1 });
  });

  it("applies negative marks for an incorrect option", () => {
    const r = gradeAnswer(q, { selectedOptionId: "opt_0" }, opts());
    expect(r.isCorrect).toBe(false);
    expect(r.marksAwarded).toBe(-1);
  });

  it("returns zero (no penalty) for a skipped MCQ", () => {
    const r = gradeAnswer(q, null, opts());
    expect(r).toMatchObject({ isCorrect: false, marksAwarded: 0 });
  });

  it("rejects a malformed selectedOptionId without crashing", () => {
    const r = gradeAnswer(q, { selectedOptionId: "bogus" }, opts());
    expect(r.marksAwarded).toBe(0);
  });
});

describe("gradeAnswer — MSQ", () => {
  const q = fakeQ("MSQ", {
    options: [
      { text: "A", isCorrect: true },
      { text: "B", isCorrect: false },
      { text: "C", isCorrect: true },
      { text: "D", isCorrect: false },
    ],
  });

  it("awards full marks when all and only correct options are selected", () => {
    const r = gradeAnswer(
      q,
      { selectedOptionIds: ["opt_0", "opt_2"] },
      opts()
    );
    expect(r).toMatchObject({ isCorrect: true, marksAwarded: 4 });
  });

  it("awards partial credit when only some correct options selected and no wrong", () => {
    const r = gradeAnswer(q, { selectedOptionIds: ["opt_0"] }, opts());
    expect(r.isPartial).toBe(true);
    expect(r.marksAwarded).toBeCloseTo(2, 5); // 4 * 1/2
  });

  it("hits full negative when any wrong option selected, regardless of correct overlap", () => {
    const r = gradeAnswer(
      q,
      { selectedOptionIds: ["opt_0", "opt_1"] },
      opts()
    );
    expect(r.isCorrect).toBe(false);
    expect(r.marksAwarded).toBe(-1);
  });

  it("disables partial credit when section forbids it", () => {
    const r = gradeAnswer(
      q,
      { selectedOptionIds: ["opt_0"] },
      opts({ allowPartialCredit: false })
    );
    expect(r.marksAwarded).toBe(0);
    expect(r.isPartial).toBe(false);
  });
});

describe("gradeAnswer — TRUE_FALSE", () => {
  const q = fakeQ("TRUE_FALSE", { correctAnswer: true });

  it("accepts Quizing's { answer: boolean } shape", () => {
    expect(gradeAnswer(q, { answer: true }, opts()).isCorrect).toBe(true);
    expect(gradeAnswer(q, { answer: false }, opts()).marksAwarded).toBe(-1);
  });

  it("tolerates the legacy { value: boolean } shape", () => {
    expect(gradeAnswer(q, { value: true }, opts()).isCorrect).toBe(true);
  });
});

describe("gradeAnswer — NUMERICAL", () => {
  const q = fakeQ("NUMERICAL", { correctValue: 3.14, tolerance: 0.01 });

  it("awards marks inside the tolerance window", () => {
    expect(gradeAnswer(q, { value: 3.145 }, opts()).isCorrect).toBe(true);
  });
  it("applies negative marks outside the tolerance window", () => {
    expect(gradeAnswer(q, { value: 3.2 }, opts()).marksAwarded).toBe(-1);
  });
  it("treats non-numeric input as wrong without crashing", () => {
    expect(gradeAnswer(q, { value: "pi" as any }, opts()).marksAwarded).toBe(0);
  });
});

describe("gradeAnswer — FILL_BLANK", () => {
  const q = fakeQ("FILL_BLANK", {
    blanks: [
      { acceptedAnswers: ["Newton", "Sir Newton"] },
      { acceptedAnswers: ["Einstein"] },
    ],
  });

  it("accepts case-insensitive matches across all blanks", () => {
    const r = gradeAnswer(
      q,
      {
        blanks: [
          { id: "b_0", answer: "newton" },
          { id: "b_1", answer: "EINSTEIN" },
        ],
      },
      opts()
    );
    expect(r.isCorrect).toBe(true);
  });

  it("partial credit when only some blanks correct", () => {
    const r = gradeAnswer(
      q,
      {
        blanks: [
          { id: "b_0", answer: "Newton" },
          { id: "b_1", answer: "wrong" },
        ],
      },
      opts()
    );
    expect(r.isPartial).toBe(true);
    expect(r.marksAwarded).toBeCloseTo(2, 5);
  });

  it("full negative when zero blanks correct", () => {
    const r = gradeAnswer(
      q,
      {
        blanks: [
          { id: "b_0", answer: "nope" },
          { id: "b_1", answer: "wrong" },
        ],
      },
      opts()
    );
    expect(r.marksAwarded).toBe(-1);
  });
});

describe("gradeAnswer — MATCH", () => {
  // 3 pairs: L0/R0, L1/R1, L2/R2
  const q = fakeQ("MATCH", {
    pairs: [
      { left: "Country", right: "India" },
      { left: "Capital", right: "Delhi" },
      { left: "Currency", right: "INR" },
    ],
  });

  it("all-correct pairs give full marks", () => {
    const r = gradeAnswer(
      q,
      {
        pairs: [
          { leftId: "L0", rightId: "R0" },
          { leftId: "L1", rightId: "R1" },
          { leftId: "L2", rightId: "R2" },
        ],
      },
      opts()
    );
    expect(r.isCorrect).toBe(true);
  });

  it("partial credit when section allows and at least one correct", () => {
    const r = gradeAnswer(
      q,
      {
        pairs: [
          { leftId: "L0", rightId: "R0" },
          { leftId: "L1", rightId: "R2" }, // wrong
          { leftId: "L2", rightId: "R1" }, // wrong
        ],
      },
      opts()
    );
    expect(r.isPartial).toBe(true);
    expect(r.marksAwarded).toBeCloseTo(4 / 3, 5);
  });
});

describe("gradeAnswer — ORDER", () => {
  const q = fakeQ("ORDER", { correctOrder: ["Alpha", "Bravo", "Charlie"] });

  it("ids '0','1','2' in original positions are correct", () => {
    const r = gradeAnswer(q, { order: ["0", "1", "2"] }, opts());
    expect(r.isCorrect).toBe(true);
  });

  it("wrong sequence triggers full negative", () => {
    const r = gradeAnswer(q, { order: ["1", "0", "2"] }, opts());
    expect(r.marksAwarded).toBe(-1);
  });

  it("length mismatch is treated as wrong without crash", () => {
    const r = gradeAnswer(q, { order: ["0", "1"] }, opts());
    expect(r.marksAwarded).toBe(0);
  });
});

describe("gradeAnswer — ESSAY / SHORT_ANSWER", () => {
  it("ESSAY routes to needsManualReview, awards zero on submit", () => {
    const q = fakeQ("ESSAY", {});
    const r = gradeAnswer(q, { text: "anything" }, opts());
    expect(r.needsManualReview).toBe(true);
    expect(r.marksAwarded).toBe(0);
  });
  it("SHORT_ANSWER also routes to manual review", () => {
    const q = fakeQ("SHORT_ANSWER", {});
    const r = gradeAnswer(q, { text: "x" }, opts());
    expect(r.needsManualReview).toBe(true);
  });
});

describe("gradeAnswer — unknown types fail closed", () => {
  it("unsupported type returns 0 + needsManualReview so admins notice", () => {
    const q = fakeQ("HOTSPOT", {}); // not in v1 allowlist
    const r = gradeAnswer(q, { foo: "bar" }, opts());
    expect(r.marksAwarded).toBe(0);
    expect(r.needsManualReview).toBe(true);
  });
});

// ==================== sanitizeQuestionForStudent ====================

describe("sanitizeQuestionForStudent — anti-cheat", () => {
  it("MCQ payload strips isCorrect from every option", () => {
    const q = fakeQ("MCQ", {
      options: [
        { text: "Right", isCorrect: true },
        { text: "Wrong", isCorrect: false },
      ],
    });
    const sanitized = sanitizeQuestionForStudent(q, { sectionId: "s1" });
    const optsOut = sanitized.payload.options as any[];
    expect(optsOut).toHaveLength(2);
    for (const o of optsOut) {
      expect(o).not.toHaveProperty("isCorrect");
      expect(o.id).toMatch(/^opt_\d+$/);
    }
  });

  it("MSQ payload strips isCorrect", () => {
    const q = fakeQ("MSQ", {
      options: [{ text: "A", isCorrect: true }, { text: "B", isCorrect: false }],
    });
    const s = sanitizeQuestionForStudent(q, { sectionId: "s1" });
    expect(JSON.stringify(s.payload)).not.toContain("isCorrect");
  });

  it("TRUE_FALSE payload omits correctAnswer", () => {
    const q = fakeQ("TRUE_FALSE", { correctAnswer: true });
    const s = sanitizeQuestionForStudent(q, { sectionId: "s1" });
    expect(s.payload).not.toHaveProperty("correctAnswer");
  });

  it("NUMERICAL payload omits correctValue and tolerance", () => {
    const q = fakeQ("NUMERICAL", { correctValue: 42, tolerance: 0.5, unit: "kg" });
    const s = sanitizeQuestionForStudent(q, { sectionId: "s1" });
    expect(s.payload).toMatchObject({ unit: "kg" });
    expect(s.payload).not.toHaveProperty("correctValue");
    expect(s.payload).not.toHaveProperty("tolerance");
  });

  it("FILL_BLANK payload omits acceptedAnswers", () => {
    const q = fakeQ("FILL_BLANK", { blanks: [{ acceptedAnswers: ["secret"] }] });
    const s = sanitizeQuestionForStudent(q, { sectionId: "s1" });
    expect(JSON.stringify(s.payload)).not.toContain("secret");
    expect(s.payload.blanks).toHaveLength(1);
  });

  it("MATCH payload omits the pair mapping (left/right zipped by index)", () => {
    const q = fakeQ("MATCH", {
      pairs: [
        { left: "X", right: "secretX" },
        { left: "Y", right: "secretY" },
      ],
    });
    const s = sanitizeQuestionForStudent(q, { sectionId: "s1" });
    // Both left + right labels appear (student needs to see them) but
    // we don't expose the pair mapping — right items should be in a
    // separate array, never as nested {left,right} objects.
    expect(s.payload.leftItems).toHaveLength(2);
    expect(s.payload.rightItems).toHaveLength(2);
    for (const item of s.payload.leftItems) {
      expect(item).not.toHaveProperty("right");
    }
  });

  it("ORDER payload shuffles items but ids identify positions", () => {
    const q = fakeQ("ORDER", { correctOrder: ["A", "B", "C", "D"] });
    const s = sanitizeQuestionForStudent(q, { sectionId: "s1", shuffleSeed: "X" });
    expect(s.payload.items).toHaveLength(4);
    // ids must remain "0".."3" so grading can compare; only text-order
    // changes.
    const ids = s.payload.items.map((i: any) => i.id).sort();
    expect(ids).toEqual(["0", "1", "2", "3"]);
  });

  it("includes context fields (sectionId, marks, isBonus) Quizing's Question type expects", () => {
    const q = fakeQ("MCQ", { options: [{ text: "x", isCorrect: false }] });
    const s = sanitizeQuestionForStudent(q, {
      sectionId: "sec1",
      marks: 5,
      negativeMarks: 1,
      isBonus: true,
    });
    expect(s).toMatchObject({ sectionId: "sec1", marks: 5, negativeMarks: 1, isBonus: true });
  });
});

// ==================== seededShuffle ====================

describe("seededShuffle", () => {
  const input = [1, 2, 3, 4, 5, 6, 7, 8, 9, 10];

  it("same seed produces identical output", () => {
    expect(seededShuffle(input, "abc")).toEqual(seededShuffle(input, "abc"));
  });

  it("different seeds produce different orderings", () => {
    expect(seededShuffle(input, "abc")).not.toEqual(seededShuffle(input, "xyz"));
  });

  it("does not mutate the input array", () => {
    const copy = [...input];
    seededShuffle(input, "abc");
    expect(input).toEqual(copy);
  });

  it("output is a permutation of the input (same elements)", () => {
    const out = [...seededShuffle(input, "abc")].sort((a, b) => a - b);
    expect(out).toEqual([...input].sort((a, b) => a - b));
  });

  it("assertShuffleDeterminism passes for the live implementation", () => {
    expect(() => assertShuffleDeterminism()).not.toThrow();
  });
});
