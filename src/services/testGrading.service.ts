// Pure grading + sanitization for the test engine.
//
// Wire format: every answer + question payload exchanged with the
// Quizing student app uses *string IDs*, never indices. The QB
// Question model stores options/blanks/pairs as positional arrays
// without stable IDs, so we synthesise IDs here at sanitize time
// (`opt_0`, `b_0`, `L0`, `R0`, …) and decode them again at grade time.
// Keeping that translation in this file means the rest of the server
// never has to think about the positional → string-id mapping.
//
// Quizing's exact wire shapes (authoritative):
//   MCQ answer:        { type:"MCQ", selectedOptionId: "opt_2" }
//   MSQ answer:        { type:"MSQ", selectedOptionIds: ["opt_0","opt_3"] }
//   TRUE_FALSE answer: { type:"TRUE_FALSE", answer: true }
//   NUMERICAL answer:  { type:"NUMERICAL", value: 42 }
//   FILL_BLANK answer: { type:"FILL_BLANK", blanks: [{id:"b_0", answer:"…"}] }
//   MATCH answer:      { type:"MATCH", pairs: [{leftId:"L0", rightId:"R2"}] }
//   ORDER answer:      { type:"ORDER", order: ["0","2","1","3"] }
//
// SHORT_ANSWER / ESSAY are not in Quizing's union yet; we accept
// `{ text: string }` from any future client and route the response
// through manual / AI grading.

import type { IQuestion } from "../models/Question.js";

export interface GradeResult {
  isCorrect: boolean;
  isPartial: boolean;
  partialRatio: number; // 0..1
  marksAwarded: number; // already factoring marks + negativeMarks
  needsManualReview: boolean;
}

export interface GradeOptions {
  marks: number;
  negativeMarks: number;
  allowPartialCredit: boolean;
}

function zeroResult(): GradeResult {
  return { isCorrect: false, isPartial: false, partialRatio: 0, marksAwarded: 0, needsManualReview: false };
}

function clamp01(n: number): number {
  if (!Number.isFinite(n)) return 0;
  if (n < 0) return 0;
  if (n > 1) return 1;
  return n;
}

function normString(s: unknown): string {
  return String(s ?? "").trim().toLowerCase();
}

// Translate "opt_3" → 3. Returns -1 if the id is malformed.
function decodeOptId(id: unknown, prefix: string): number {
  if (typeof id !== "string" || !id.startsWith(prefix)) return -1;
  const n = parseInt(id.slice(prefix.length), 10);
  return Number.isInteger(n) ? n : -1;
}

// Self-check: lock the seededShuffle contract in code so regressions
// in the PRNG fail loudly at boot rather than silently mis-ordering
// student questions. Call assertShuffleDeterminism() once on startup.
//
// Two invariants:
//   1. Same input + same seed → identical output across calls.
//   2. The seed actually affects output (different seeds → some change).
export function assertShuffleDeterminism(): void {
  const input = ["a", "b", "c", "d", "e", "f", "g", "h", "i", "j"];
  const a1 = seededShuffle(input, "seed-x");
  const a2 = seededShuffle(input, "seed-x");
  if (a1.join("") !== a2.join("")) {
    throw new Error(
      `[testGrading] seededShuffle is non-deterministic: ${a1.join(",")} vs ${a2.join(",")}`
    );
  }
  const b = seededShuffle(input, "seed-y");
  // Two random shuffles of 10 items colliding is statistically negligible;
  // if they DO match, the seed isn't actually being mixed into the state.
  if (a1.join("") === b.join("")) {
    throw new Error("[testGrading] seededShuffle ignores its seed input");
  }
  // Input must not be mutated — callers depend on this.
  if (input.join("") !== "abcdefghij") {
    throw new Error("[testGrading] seededShuffle mutates its input array");
  }
}

// Deterministic shuffle used to scramble MATCH right-items / ORDER
// items so the student doesn't see the answer order by accident.
// Same seed → same output; exported for tests.
export function seededShuffle<T>(arr: T[], seedStr: string): T[] {
  let h = 1779033703 ^ seedStr.length;
  for (let i = 0; i < seedStr.length; i++) {
    h = Math.imul(h ^ seedStr.charCodeAt(i), 3432918353);
    h = (h << 13) | (h >>> 19);
  }
  let s = h >>> 0;
  const rand = () => {
    s = (s + 0x6d2b79f5) >>> 0;
    let t = s;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  const out = [...arr];
  for (let i = out.length - 1; i > 0; i--) {
    const j = Math.floor(rand() * (i + 1));
    const tmp = out[i] as T;
    out[i] = out[j] as T;
    out[j] = tmp;
  }
  return out;
}

// ==================== GRADING ====================

export function gradeMCQ(q: IQuestion, answer: any, opts: GradeOptions): GradeResult {
  const idx = decodeOptId(answer?.selectedOptionId, "opt_");
  const options = (q.payload as any)?.options ?? [];
  if (idx < 0 || idx >= options.length) return zeroResult();
  const correct = !!options[idx]?.isCorrect;
  return {
    isCorrect: correct,
    isPartial: false,
    partialRatio: correct ? 1 : 0,
    marksAwarded: correct ? opts.marks : -opts.negativeMarks,
    needsManualReview: false,
  };
}

export function gradeMSQ(q: IQuestion, answer: any, opts: GradeOptions): GradeResult {
  const options = (q.payload as any)?.options ?? [];
  const rawSelected: string[] = Array.isArray(answer?.selectedOptionIds) ? answer.selectedOptionIds : [];
  const selectedSet = new Set<number>();
  for (const id of rawSelected) {
    const i = decodeOptId(id, "opt_");
    if (i >= 0 && i < options.length) selectedSet.add(i);
  }
  const correctSet = new Set<number>(
    options.map((o: any, i: number) => (o?.isCorrect ? i : -1)).filter((i: number) => i >= 0)
  );
  const totalCorrect = correctSet.size;
  if (totalCorrect === 0) return zeroResult();
  let rightHits = 0;
  let wrongHits = 0;
  for (const i of selectedSet) {
    if (correctSet.has(i)) rightHits++;
    else wrongHits++;
  }
  if (rightHits === totalCorrect && wrongHits === 0) {
    return { isCorrect: true, isPartial: false, partialRatio: 1, marksAwarded: opts.marks, needsManualReview: false };
  }
  if (wrongHits > 0) {
    return { isCorrect: false, isPartial: false, partialRatio: 0, marksAwarded: -opts.negativeMarks, needsManualReview: false };
  }
  if (opts.allowPartialCredit && rightHits > 0) {
    const ratio = rightHits / totalCorrect;
    return { isCorrect: false, isPartial: true, partialRatio: ratio, marksAwarded: opts.marks * ratio, needsManualReview: false };
  }
  return zeroResult();
}

export function gradeTrueFalse(q: IQuestion, answer: any, opts: GradeOptions): GradeResult {
  const correct = !!(q.payload as any)?.correctAnswer;
  // Quizing sends { answer: boolean }; tolerate legacy { value: boolean }.
  const submitted = typeof answer?.answer === "boolean" ? answer.answer : answer?.value;
  if (typeof submitted !== "boolean") return zeroResult();
  const isCorrect = submitted === correct;
  return {
    isCorrect,
    isPartial: false,
    partialRatio: isCorrect ? 1 : 0,
    marksAwarded: isCorrect ? opts.marks : -opts.negativeMarks,
    needsManualReview: false,
  };
}

export function gradeNumerical(q: IQuestion, answer: any, opts: GradeOptions): GradeResult {
  const payload = (q.payload as any) || {};
  const correctValue = Number(payload.correctValue);
  const tolerance = Number(payload.tolerance ?? 0);
  const v = Number(answer?.value);
  if (!Number.isFinite(v) || !Number.isFinite(correctValue)) return zeroResult();
  const isCorrect = Math.abs(v - correctValue) <= tolerance;
  return {
    isCorrect,
    isPartial: false,
    partialRatio: isCorrect ? 1 : 0,
    marksAwarded: isCorrect ? opts.marks : -opts.negativeMarks,
    needsManualReview: false,
  };
}

export function gradeFillBlank(q: IQuestion, answer: any, opts: GradeOptions): GradeResult {
  const blanks = (q.payload as any)?.blanks ?? [];
  if (blanks.length === 0) return zeroResult();
  // Quizing sends { blanks: [{id:"b_0", answer:"…"}] }.
  const submitted: Array<{ id: string; answer: string }> = Array.isArray(answer?.blanks) ? answer.blanks : [];
  let hits = 0;
  for (const entry of submitted) {
    const idx = decodeOptId(entry?.id, "b_");
    if (idx < 0 || idx >= blanks.length) continue;
    const accepted: string[] = blanks[idx]?.acceptedAnswers ?? [];
    const submittedStr = normString(entry?.answer);
    if (!submittedStr) continue;
    if (accepted.some((a: string) => normString(a) === submittedStr)) hits++;
  }
  if (hits === blanks.length) {
    return { isCorrect: true, isPartial: false, partialRatio: 1, marksAwarded: opts.marks, needsManualReview: false };
  }
  if (hits === 0) {
    return { isCorrect: false, isPartial: false, partialRatio: 0, marksAwarded: -opts.negativeMarks, needsManualReview: false };
  }
  if (opts.allowPartialCredit) {
    const ratio = hits / blanks.length;
    return { isCorrect: false, isPartial: true, partialRatio: ratio, marksAwarded: opts.marks * ratio, needsManualReview: false };
  }
  return zeroResult();
}

export function gradeMatch(q: IQuestion, answer: any, opts: GradeOptions): GradeResult {
  const pairs = (q.payload as any)?.pairs ?? [];
  if (pairs.length === 0) return zeroResult();
  const submitted: Array<{ leftId: string; rightId: string }> = Array.isArray(answer?.pairs) ? answer.pairs : [];
  // Correct match: leftId "Li" must map to rightId "Ri".
  let hits = 0;
  let wrong = 0;
  for (const s of submitted) {
    const li = decodeOptId(s?.leftId, "L");
    const ri = decodeOptId(s?.rightId, "R");
    if (li < 0 || li >= pairs.length || ri < 0 || ri >= pairs.length) continue;
    if (li === ri) hits++;
    else wrong++;
  }
  if (hits === pairs.length && wrong === 0) {
    return { isCorrect: true, isPartial: false, partialRatio: 1, marksAwarded: opts.marks, needsManualReview: false };
  }
  if (wrong > 0 && !opts.allowPartialCredit) {
    return { isCorrect: false, isPartial: false, partialRatio: 0, marksAwarded: -opts.negativeMarks, needsManualReview: false };
  }
  if (opts.allowPartialCredit && hits > 0) {
    const ratio = clamp01(hits / pairs.length);
    return { isCorrect: false, isPartial: true, partialRatio: ratio, marksAwarded: opts.marks * ratio, needsManualReview: false };
  }
  return { isCorrect: false, isPartial: false, partialRatio: 0, marksAwarded: -opts.negativeMarks, needsManualReview: false };
}

export function gradeOrder(q: IQuestion, answer: any, opts: GradeOptions): GradeResult {
  const correct: string[] = (q.payload as any)?.correctOrder ?? [];
  if (correct.length === 0) return zeroResult();
  // We synthesise item ids "0".."N-1" at sanitize time, matching the
  // positions in correctOrder. Correct submission is therefore the
  // string range "0","1",…,"N-1".
  const submitted: string[] = Array.isArray(answer?.order) ? answer.order : [];
  if (submitted.length !== correct.length) return zeroResult();
  const allMatch = submitted.every((v, i) => v === String(i));
  return {
    isCorrect: allMatch,
    isPartial: false,
    partialRatio: allMatch ? 1 : 0,
    marksAwarded: allMatch ? opts.marks : -opts.negativeMarks,
    needsManualReview: false,
  };
}

// SHORT_ANSWER / ESSAY: never auto-graded on submit. The attempt
// detail screen surfaces these as "pending manual" and admins grade
// them (or hand them off to the existing AI essay grader).
export function gradeFreeText(): GradeResult {
  return {
    isCorrect: false,
    isPartial: false,
    partialRatio: 0,
    marksAwarded: 0,
    needsManualReview: true,
  };
}

export function gradeAnswer(q: IQuestion, answer: any, opts: GradeOptions): GradeResult {
  if (answer === null || answer === undefined) return zeroResult();
  switch (q.type) {
    case "MCQ": return gradeMCQ(q, answer, opts);
    case "MSQ": return gradeMSQ(q, answer, opts);
    case "TRUE_FALSE": return gradeTrueFalse(q, answer, opts);
    case "NUMERICAL": return gradeNumerical(q, answer, opts);
    case "FILL_BLANK": return gradeFillBlank(q, answer, opts);
    case "MATCH": return gradeMatch(q, answer, opts);
    case "ORDER": return gradeOrder(q, answer, opts);
    case "SHORT_ANSWER":
    case "ESSAY":
      return gradeFreeText();
    case "CODING":
    case "CASE_STUDY":
    case "TABLE":
      // Manual review for v2 — these submissions are stored but graded
      // by a teacher (or a future LLM/test-runner) rather than the
      // engine. Marks awarded = 0 until manually scored.
      return { isCorrect: false, isPartial: false, partialRatio: 0, marksAwarded: 0, needsManualReview: true };
    default:
      // Type outside the v1 allowlist — fail closed (zero), mark for
      // review so the misconfiguration is visible rather than silent.
      return { isCorrect: false, isPartial: false, partialRatio: 0, marksAwarded: 0, needsManualReview: true };
  }
}

// ==================== SANITIZE ====================
//
// Emit Quizing's `SanitizedQuestionPayload` shape exactly. Any new
// question type added in v2 MUST get a case here or the correct
// answers leak into the response. The `sectionId` and `marks` fields
// match Quizing's `Question` type so the renderer can read them
// without juggling per-call merges.

export interface SanitizeContext {
  sectionId: string;
  // `exactOptionalPropertyTypes` is on in tsconfig, so callers that
  // pass `undefined` (e.g. an unset per-question marks override) need
  // the type to allow it explicitly rather than just be omitted.
  marks?: number | undefined;
  negativeMarks?: number | undefined;
  isBonus?: boolean | undefined;
  // Per-attempt deterministic seed used when shuffling MATCH right-
  // items / ORDER items, so resume returns the same scramble.
  shuffleSeed?: string | undefined;
}

export function sanitizeQuestionForStudent(q: any, ctx: SanitizeContext): any {
  if (!q) return q;
  const id = String(q._id);
  const base = {
    id,
    sectionId: ctx.sectionId,
    type: q.type,
    content: q.content,
    marks: ctx.marks,
    negativeMarks: ctx.negativeMarks,
    isBonus: ctx.isBonus,
  };
  const p = q.payload || {};
  let payload: any;
  switch (q.type) {
    case "MCQ":
    case "MSQ":
      payload = {
        type: q.type,
        options: (p.options || []).map((o: any, i: number) => ({
          id: `opt_${i}`,
          text: o.text,
        })),
      };
      break;
    case "TRUE_FALSE":
      payload = { type: "TRUE_FALSE" };
      break;
    case "NUMERICAL":
      payload = { type: "NUMERICAL", unit: p.unit };
      break;
    case "FILL_BLANK":
      payload = {
        type: "FILL_BLANK",
        blanks: (p.blanks || []).map((_: any, i: number) => ({ id: `b_${i}` })),
      };
      break;
    case "MATCH": {
      const pairs = p.pairs || [];
      const leftItems = pairs.map((pair: any, i: number) => ({ id: `L${i}`, text: pair.left }));
      // Shuffle right-side so the visible order doesn't betray the
      // mapping. Seeded for resume-stability.
      const rightItemsRaw = pairs.map((pair: any, i: number) => ({ id: `R${i}`, text: pair.right }));
      const rightItems = ctx.shuffleSeed
        ? seededShuffle(rightItemsRaw, `${ctx.shuffleSeed}:match:${id}`)
        : rightItemsRaw;
      payload = { type: "MATCH", leftItems, rightItems };
      break;
    }
    case "ORDER": {
      const correct = (p.correctOrder || []) as string[];
      // id = original position; shuffling the array hides the correct
      // sequence while id-as-position lets gradeOrder compare directly.
      const itemsRaw = correct.map((text, i) => ({ id: String(i), text }));
      const items = ctx.shuffleSeed
        ? seededShuffle(itemsRaw, `${ctx.shuffleSeed}:order:${id}`)
        : itemsRaw;
      payload = { type: "ORDER", items };
      break;
    }
    case "SHORT_ANSWER":
    case "ESSAY":
      payload = {
        type: q.type,
        // ESSAY uses maxWords; SHORT_ANSWER uses neither in the admin form,
        // but accept wordLimit as a synonym for backwards compatibility.
        maxWords: p.maxWords ?? p.wordLimit,
        minWords: p.minWords,
      };
      break;
    case "CODING":
      // Expose: language label, starter code, visible (non-hidden) test
      // cases, and a soft time limit. NEVER expose solutionCode or hidden
      // test cases — those are the answer key.
      payload = {
        type: "CODING",
        language: p.language || "javascript",
        starterCode: p.starterCode || "",
        timeLimitSeconds: p.timeLimitSeconds,
        sampleTestCases: (p.testCases || [])
          .filter((tc: any) => !tc.isHidden)
          .map((tc: any) => ({ input: tc.input, expectedOutput: tc.expectedOutput })),
      };
      break;
    case "CASE_STUDY": {
      // Recursively sanitize each sub-question so its correct answers
      // get stripped too. Use a fresh sectionId-style ctx per sub since
      // the student renderer treats sub-questions as standalone inputs.
      const subQuestions = (p.subQuestions || []).map((sq: any, i: number) => {
        const fauxSub = {
          _id: `${id}_sub_${i}`,
          type: sq.type,
          content: sq.content,
          payload: sq.payload || {},
        };
        const sanitized = sanitizeQuestionForStudent(fauxSub, {
          sectionId: ctx.sectionId,
          marks: sq.marks ?? undefined,
          negativeMarks: undefined,
          isBonus: !!sq.bonus,
          shuffleSeed: ctx.shuffleSeed ? `${ctx.shuffleSeed}:case:${i}` : undefined,
        });
        return {
          id: `${id}_sub_${i}`,
          type: sq.type,
          content: sq.content,
          marks: sq.marks ?? null,
          bonus: !!sq.bonus,
          payload: sanitized.payload,
        };
      });
      payload = {
        type: "CASE_STUDY",
        passage: p.passage || "",
        passageMedia: p.passageMedia || [],
        subQuestions,
      };
      break;
    }
    case "TABLE": {
      // For cell_fill mode, expose the table shell + blank positions but
      // NOT the accepted answers per blank. For sub_questions mode,
      // recursively sanitize. For essay/short_answer modes the table is
      // pure stimulus — no answer surface beyond a text area.
      const answerType = p.answerType || "cell_fill";
      payload = {
        type: "TABLE",
        headers: p.headers || [],
        rows: p.rows || [],
        caption: p.caption,
        source: p.source,
        answerType,
        // Strip acceptedAnswers; keep only row+col positions.
        blanks: (p.blanks || []).map((b: any, i: number) => ({
          id: `tb_${i}`,
          row: b.row,
          col: b.col,
          caseSensitive: !!b.caseSensitive,
        })),
        maxWords: p.maxWords,
        minWords: p.minWords,
      };
      break;
    }
    default:
      payload = { type: q.type };
  }
  return { ...base, payload };
}
