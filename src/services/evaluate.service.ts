/**
 * Unified answer-evaluation service.
 *
 * One entry point — evaluateAnswer({ type, payload, studentAnswer }) — that
 * routes to a per-type evaluator and returns a uniform result. The routing
 * is exhaustive over every QuestionType so a new type can't silently get
 * deferred to "needsReview" by mistake.
 *
 * Three grading strategies cover the 23 types:
 *   1. EXACT       — deterministic equality / set comparison.
 *   2. FUZZY       — normalised string compare, region containment,
 *                    accepted-answer arrays.
 *   3. AI RUBRIC   — Gemini-graded against a per-question rubric (delegated
 *                    to gradeFreeResponse in geminiGrade.service.ts).
 *
 * Types that need infrastructure we don't have yet (CODING needs a code
 * sandbox, AUDIO/VIDEO need transcription, DIAGRAM needs vision) return
 * needsReview:true with a clear message instead of silently scoring 0.
 *
 * Result shape is documented at the top of EvaluationResult below.
 */

import type { QuestionType } from "../constants/enums.js";
import { gradeFreeResponse, type RubricCriterion } from "./geminiGrade.service.js";
import { judgeAnswer, renderCorrectAnswerText } from "./geminiJudge.service.js";

// ============================================================
// Public API
// ============================================================

/**
 * Uniform evaluation result.
 * - score / maxScore: absolute marks. score is in [0, maxScore].
 * - pct: 0..100 — convenience, score/maxScore * 100.
 * - isCorrect: passed or not. For partial-credit types this is true only
 *   when score === maxScore (full credit).
 * - perItem: optional breakdown for multi-part types (MSQ options,
 *   FILL_BLANK blanks, CASE_STUDY sub-questions, …).
 * - graderType: which strategy ran. Useful for UI ("Auto-graded" vs
 *   "AI-graded" vs "Manual review needed").
 * - needsReview / confidence: AI-graded fields. needsReview is also set
 *   true for types we can't auto-grade (CODING, AUDIO_RESPONSE, etc.)
 *   so the caller knows to surface a manual-review queue.
 */
export interface EvaluationResult {
  isCorrect: boolean;
  score: number;
  maxScore: number;
  pct: number;
  feedback: string;
  perItem?: Array<{
    label: string;
    correct: boolean;
    expected?: string;
    got?: string;
    points: number;
  }>;
  needsReview?: boolean;
  confidence?: number;
  graderType: "exact" | "fuzzy" | "ai" | "deferred";
}

interface EvaluateRequest {
  type: QuestionType;
  payload: any;
  studentAnswer: any;
  // Question-level config that flows through to the result
  defaultMark?: number;          // total points the question is worth (default 1)
  partialCredit?: boolean;       // override per-question; falls back to type default
  // "static" runs the deterministic / fuzzy / rubric evaluator chain.
  // "ai"     bypasses that and asks Gemini to judge student vs answer key
  //          directly — useful for synonyms, near-matches, partial credit
  //          on questions the deterministic path would mark wrong.
  // Defaults to "static" when omitted.
  gradingMode?: "static" | "ai";
  // For AI-graded types
  questionContent?: string;
  subject?: string;
  topic?: string;
}

export async function evaluateAnswer(req: EvaluateRequest): Promise<EvaluationResult> {
  const maxScore = typeof req.defaultMark === "number" && req.defaultMark > 0 ? req.defaultMark : 1;

  // If the teacher chose AI grading on this question, take the generic
  // judge path: render the answer key as text, hand it + the student's
  // answer to Gemini, and let it decide. Skips the type-specific
  // deterministic / fuzzy evaluators entirely.
  // CASE_STUDY recurses to its own evaluator regardless — sub-questions
  // each carry their own gradingMode if needed.
  if (req.gradingMode === "ai" && req.type !== "CASE_STUDY") {
    return await aiJudge(req, maxScore);
  }

  switch (req.type) {
    case "MCQ":              return evalMCQ(req, maxScore);
    case "MSQ":              return evalMSQ(req, maxScore);
    case "TRUE_FALSE":       return evalTrueFalse(req, maxScore);
    case "NUMERICAL":        return evalNumerical(req, maxScore);
    case "INTEGER_TYPE":     return evalIntegerType(req, maxScore);
    case "ORDER":            return evalOrder(req, maxScore);
    case "MATCH":            return evalMatch(req, maxScore);
    case "ASSERTION_REASON": return evalAssertionReason(req, maxScore);
    case "FILL_BLANK":       return evalFillBlank(req, maxScore);
    case "CLOZE_TEST":       return evalClozeTest(req, maxScore);
    case "LABEL_DIAGRAM":    return evalLabelDiagram(req, maxScore);
    case "CODE_TRACING":     return evalCodeTracing(req, maxScore);
    case "MATH_EXPRESSION":  return evalMathExpression(req, maxScore);
    case "HOTSPOT":          return evalHotspot(req, maxScore);
    case "SHORT_ANSWER":     return await evalShortAnswer(req, maxScore);
    case "ESSAY":            return await evalEssay(req, maxScore);
    case "TABLE":            return await evalTable(req, maxScore);
    case "PROOF":            return await evalProof(req, maxScore);
    case "CASE_STUDY":       return await evalCaseStudy(req, maxScore);
    case "CODING":           return deferred(maxScore, "Code grading requires a sandbox runtime — queued for manual review.");
    case "AUDIO_RESPONSE":   return deferred(maxScore, "Audio response needs transcription — queued for manual review.");
    case "VIDEO_RESPONSE":   return deferred(maxScore, "Video response needs transcription — queued for manual review.");
    case "DIAGRAM":          return deferred(maxScore, "Diagram comparison needs visual analysis — queued for manual review.");
    default: {
      // Exhaustiveness guard. If a new QuestionType is added without a
      // case here, TypeScript would complain on `_exhaustive`.
      const _exhaustive: never = req.type;
      void _exhaustive;
      return deferred(maxScore, `No evaluator registered for type ${String(req.type)}`);
    }
  }
}

// ============================================================
// Helpers
// ============================================================

function deferred(maxScore: number, feedback: string): EvaluationResult {
  return {
    isCorrect: false, score: 0, maxScore, pct: 0,
    feedback, needsReview: true, graderType: "deferred",
  };
}

function pass(maxScore: number, feedback = "Correct."): EvaluationResult {
  return {
    isCorrect: true, score: maxScore, maxScore, pct: 100,
    feedback, graderType: "exact",
  };
}

function fail(maxScore: number, feedback = "Incorrect."): EvaluationResult {
  return {
    isCorrect: false, score: 0, maxScore, pct: 0,
    feedback, graderType: "exact",
  };
}

function partial(score: number, maxScore: number, feedback: string, perItem?: EvaluationResult["perItem"], graderType: EvaluationResult["graderType"] = "exact"): EvaluationResult {
  const clamped = Math.max(0, Math.min(maxScore, score));
  const result: EvaluationResult = {
    isCorrect: clamped === maxScore,
    score: clamped,
    maxScore,
    pct: maxScore > 0 ? Math.round((clamped / maxScore) * 100) : 0,
    feedback,
    graderType,
  };
  if (perItem) result.perItem = perItem;
  return result;
}

/** Normalise a free-text answer for fuzzy comparison: lowercase, trim,
 *  collapse internal whitespace, strip surrounding punctuation. */
function normaliseText(s: string): string {
  return String(s ?? "")
    .toLowerCase()
    .trim()
    .replace(/\s+/g, " ")
    .replace(/^[\s.,;:!?'"()\[\]{}]+|[\s.,;:!?'"()\[\]{}]+$/g, "");
}

/** Set equality (order-insensitive). */
function setEqual<T>(a: T[], b: T[]): boolean {
  if (a.length !== b.length) return false;
  const sa = new Set(a);
  for (const x of b) if (!sa.has(x)) return false;
  return true;
}

// ============================================================
// EXACT-MATCH evaluators
// ============================================================

function evalMCQ(req: EvaluateRequest, maxScore: number): EvaluationResult {
  const options: Array<{ text: string; isCorrect?: boolean }> = req.payload?.options || [];
  const correctIdx = options.findIndex((o) => o.isCorrect);
  // Student answer can be { selectedIndex: number } or { selectedText: string }
  // or just a number/string.
  const ans = req.studentAnswer;
  let chosenIdx = -1;
  if (typeof ans === "number") chosenIdx = ans;
  else if (typeof ans === "string") chosenIdx = options.findIndex((o) => normaliseText(o.text) === normaliseText(ans));
  else if (typeof ans?.selectedIndex === "number") chosenIdx = ans.selectedIndex;
  else if (typeof ans?.selectedText === "string") chosenIdx = options.findIndex((o) => normaliseText(o.text) === normaliseText(ans.selectedText));

  if (chosenIdx === -1) return fail(maxScore, "No option selected.");
  if (chosenIdx === correctIdx) return pass(maxScore);
  return fail(maxScore, `Selected "${options[chosenIdx]?.text ?? "?"}". Correct answer is "${options[correctIdx]?.text ?? "?"}".`);
}

function evalMSQ(req: EvaluateRequest, maxScore: number): EvaluationResult {
  const options: Array<{ text: string; isCorrect?: boolean }> = req.payload?.options || [];
  const correctSet = new Set<number>();
  options.forEach((o, i) => { if (o.isCorrect) correctSet.add(i); });
  const partialAllowed = req.partialCredit ?? req.payload?.partialCredit ?? false;

  // Student answer: { selected: number[] } or number[]
  const ans = req.studentAnswer;
  const chosen: number[] = Array.isArray(ans) ? ans
    : Array.isArray(ans?.selected) ? ans.selected
    : [];

  const chosenSet = new Set(chosen);
  // Score: +1 per correct picked, -1 per wrong picked, clamped to [0, total correct].
  // Common Moodle-style MSQ partial scoring.
  let raw = 0;
  for (const i of chosenSet) {
    if (correctSet.has(i)) raw += 1;
    else raw -= 1;
  }
  raw = Math.max(0, raw);
  const totalCorrect = correctSet.size || 1;
  const fullMatch = setEqual([...chosenSet], [...correctSet]);
  const score = fullMatch
    ? maxScore
    : partialAllowed
      ? (raw / totalCorrect) * maxScore
      : 0;

  const perItem = options.map((o, i) => ({
    label: o.text,
    correct: chosenSet.has(i) === correctSet.has(i),
    expected: correctSet.has(i) ? "selected" : "not selected",
    got: chosenSet.has(i) ? "selected" : "not selected",
    points: chosenSet.has(i) === correctSet.has(i) ? 0 : -1,
  }));

  return partial(
    score,
    maxScore,
    fullMatch ? "All correct options selected." : `${chosenSet.size} of ${totalCorrect} correct selections.`,
    perItem
  );
}

function evalTrueFalse(req: EvaluateRequest, maxScore: number): EvaluationResult {
  const correct: boolean = !!req.payload?.correctAnswer;
  const ans = req.studentAnswer;
  let chosen: boolean | null = null;
  if (typeof ans === "boolean") chosen = ans;
  else if (typeof ans?.value === "boolean") chosen = ans.value;
  else if (typeof ans === "string") {
    if (/^true|t|yes|y|1$/i.test(ans)) chosen = true;
    else if (/^false|f|no|n|0$/i.test(ans)) chosen = false;
  }
  if (chosen === null) return fail(maxScore, "No answer provided.");
  return chosen === correct ? pass(maxScore) : fail(maxScore, `Correct answer was ${correct ? "True" : "False"}.`);
}

function evalNumerical(req: EvaluateRequest, maxScore: number): EvaluationResult {
  const correct = Number(req.payload?.correctValue);
  const tolerance = Number(req.payload?.tolerance ?? 0);
  const ans = req.studentAnswer;
  const value = typeof ans === "number" ? ans
    : typeof ans?.value === "number" ? ans.value
    : Number(typeof ans === "string" ? ans : ans?.value ?? "");
  if (Number.isNaN(value)) return fail(maxScore, "No numeric answer provided.");
  const within = Math.abs(value - correct) <= tolerance;
  return within
    ? pass(maxScore, tolerance > 0 ? `Within ±${tolerance}.` : "Exact match.")
    : fail(maxScore, `Expected ${correct}${tolerance > 0 ? ` ± ${tolerance}` : ""}, got ${value}.`);
}

function evalIntegerType(req: EvaluateRequest, maxScore: number): EvaluationResult {
  const correct = Math.trunc(Number(req.payload?.correctValue));
  const ans = req.studentAnswer;
  const value = typeof ans === "number" ? ans
    : Number(typeof ans === "string" ? ans : ans?.value ?? "");
  if (!Number.isFinite(value) || !Number.isInteger(value)) {
    return fail(maxScore, "Answer must be a whole number.");
  }
  return value === correct ? pass(maxScore) : fail(maxScore, `Correct answer was ${correct}.`);
}

function evalOrder(req: EvaluateRequest, maxScore: number): EvaluationResult {
  const correct: string[] = req.payload?.correctOrder || [];
  const ans = req.studentAnswer;
  const submitted: string[] = Array.isArray(ans) ? ans : Array.isArray(ans?.order) ? ans.order : [];
  const equal = submitted.length === correct.length
    && submitted.every((v, i) => normaliseText(v) === normaliseText(correct[i] ?? ""));
  if (equal) return pass(maxScore);
  // Partial credit: count items in correct position.
  const correctCount = submitted.reduce((acc, v, i) => acc + (normaliseText(v) === normaliseText(correct[i] ?? "") ? 1 : 0), 0);
  const score = correct.length > 0 ? (correctCount / correct.length) * maxScore : 0;
  return partial(
    score,
    maxScore,
    `${correctCount} of ${correct.length} items in the correct position.`,
  );
}

function evalMatch(req: EvaluateRequest, maxScore: number): EvaluationResult {
  const pairs: Array<{ left: string; right: string }> = req.payload?.pairs || [];
  const expectedMap = new Map(pairs.map((p) => [normaliseText(p.left), normaliseText(p.right)]));
  const ans = req.studentAnswer;
  const submitted: Array<{ left: string; right: string }> = Array.isArray(ans?.pairs) ? ans.pairs
    : Array.isArray(ans) ? ans
    : [];

  let correctCount = 0;
  const perItem: EvaluationResult["perItem"] = [];
  for (const p of pairs) {
    const studentRight = submitted.find((s) => normaliseText(s.left) === normaliseText(p.left))?.right ?? "";
    const ok = normaliseText(studentRight) === normaliseText(p.right);
    if (ok) correctCount++;
    perItem.push({
      label: p.left,
      correct: ok,
      expected: p.right,
      got: studentRight,
      points: ok ? 1 : 0,
    });
  }
  const score = pairs.length > 0 ? (correctCount / pairs.length) * maxScore : 0;
  return partial(score, maxScore, `${correctCount} of ${pairs.length} pairs matched.`, perItem);
}

function evalAssertionReason(req: EvaluateRequest, maxScore: number): EvaluationResult {
  const correct: string = String(req.payload?.correctOption || "").toUpperCase();
  const ans = req.studentAnswer;
  const chosen: string = String(typeof ans === "string" ? ans : ans?.option ?? "").toUpperCase();
  if (!chosen) return fail(maxScore, "No option selected.");
  return chosen === correct ? pass(maxScore) : fail(maxScore, `Correct answer was ${correct}.`);
}

// ============================================================
// FUZZY-MATCH evaluators
// ============================================================

function evalFillBlank(req: EvaluateRequest, maxScore: number): EvaluationResult {
  const blanks: Array<{ acceptedAnswers: string[] }> = req.payload?.blanks || [];
  const ans = req.studentAnswer;
  const submitted: string[] = Array.isArray(ans?.answers) ? ans.answers
    : Array.isArray(ans) ? ans
    : [];
  let correctCount = 0;
  const perItem: EvaluationResult["perItem"] = [];
  blanks.forEach((b, i) => {
    const got = String(submitted[i] ?? "");
    const accepted = (b.acceptedAnswers || []).map(normaliseText);
    const ok = accepted.includes(normaliseText(got));
    if (ok) correctCount++;
    perItem.push({
      label: `Blank ${i + 1}`,
      correct: ok,
      expected: b.acceptedAnswers?.[0] ?? "",
      got,
      points: ok ? 1 : 0,
    });
  });
  const score = blanks.length > 0 ? (correctCount / blanks.length) * maxScore : 0;
  return partial(
    score, maxScore,
    `${correctCount} of ${blanks.length} blanks correct.`,
    perItem,
    "fuzzy",
  );
}

function evalClozeTest(req: EvaluateRequest, maxScore: number): EvaluationResult {
  const blanks: Array<{ id: number; acceptedAnswers: string[]; options?: string[] }> = req.payload?.blanks || [];
  const ans = req.studentAnswer;
  // Student answer: { answers: { id, value }[] } or { id: value } map
  let pairs: Array<{ id: number; value: string }> = [];
  if (Array.isArray(ans?.answers)) pairs = ans.answers;
  else if (ans && typeof ans === "object") {
    pairs = Object.entries(ans).map(([k, v]) => ({ id: parseInt(k, 10), value: String(v) }));
  }
  const byId = new Map(pairs.map((p) => [p.id, p.value]));
  let correctCount = 0;
  const perItem: EvaluationResult["perItem"] = [];
  for (const b of blanks) {
    const got = String(byId.get(b.id) ?? "");
    const accepted = (b.acceptedAnswers || []).map(normaliseText);
    const ok = accepted.includes(normaliseText(got));
    if (ok) correctCount++;
    perItem.push({
      label: `Blank ${b.id}`,
      correct: ok,
      expected: b.acceptedAnswers?.[0] ?? "",
      got,
      points: ok ? 1 : 0,
    });
  }
  const score = blanks.length > 0 ? (correctCount / blanks.length) * maxScore : 0;
  return partial(score, maxScore, `${correctCount} of ${blanks.length} blanks correct.`, perItem, "fuzzy");
}

function evalLabelDiagram(req: EvaluateRequest, maxScore: number): EvaluationResult {
  const pins: Array<{ id: string; label: string }> = req.payload?.pins || [];
  const ans = req.studentAnswer;
  // Student answer: { assignments: { pinId: string, label: string }[] } or
  // a record { pinId: label }
  let pairs: Array<{ pinId: string; label: string }> = [];
  if (Array.isArray(ans?.assignments)) pairs = ans.assignments;
  else if (ans && typeof ans === "object") {
    pairs = Object.entries(ans).map(([pinId, label]) => ({ pinId, label: String(label) }));
  }
  const byId = new Map(pairs.map((p) => [p.pinId, p.label]));
  let correctCount = 0;
  const perItem: EvaluationResult["perItem"] = [];
  for (const pin of pins) {
    const got = String(byId.get(pin.id) ?? "");
    const ok = normaliseText(got) === normaliseText(pin.label);
    if (ok) correctCount++;
    perItem.push({
      label: `Pin ${pin.id}`,
      correct: ok,
      expected: pin.label,
      got,
      points: ok ? 1 : 0,
    });
  }
  const score = pins.length > 0 ? (correctCount / pins.length) * maxScore : 0;
  return partial(score, maxScore, `${correctCount} of ${pins.length} labels correct.`, perItem, "fuzzy");
}

function evalCodeTracing(req: EvaluateRequest, maxScore: number): EvaluationResult {
  const expected: string = String(req.payload?.expectedOutput ?? "");
  const trim: boolean = req.payload?.trimWhitespace ?? true;
  const caseSens: boolean = req.payload?.caseSensitive ?? true;
  const ans = req.studentAnswer;
  const got: string = String(typeof ans === "string" ? ans : ans?.output ?? "");
  const norm = (s: string) => {
    let v = s;
    if (trim) v = v.split("\n").map((l) => l.replace(/\s+$/g, "")).join("\n").replace(/\n+$/g, "");
    if (!caseSens) v = v.toLowerCase();
    return v;
  };
  const ok = norm(expected) === norm(got);
  return ok
    ? { isCorrect: true, score: maxScore, maxScore, pct: 100, feedback: "Output matches.", graderType: "fuzzy" }
    : { isCorrect: false, score: 0, maxScore, pct: 0,
        feedback: `Expected:\n${expected}\n\nGot:\n${got}`, graderType: "fuzzy" };
}

function evalMathExpression(req: EvaluateRequest, maxScore: number): EvaluationResult {
  // MVP: normalised string compare. A future pass should swap in a CAS
  // (sympy via a microservice, or mathjs serialise) for true symbolic
  // equivalence — sin(x) === sin(x+0), 2x === x*2, etc.
  const correct: string = String(req.payload?.correctExpression ?? "");
  const ans = req.studentAnswer;
  const got: string = String(typeof ans === "string" ? ans : ans?.expression ?? "");
  const norm = (s: string) => s.replace(/\s+/g, "").toLowerCase();
  const ok = norm(correct) === norm(got);
  return ok
    ? pass(maxScore, "Expression matches.")
    : { isCorrect: false, score: 0, maxScore, pct: 0,
        feedback: `Expected ${correct}, got ${got}. (Symbolic equivalence not yet supported — close-but-different forms may be marked manually.)`,
        needsReview: true, graderType: "fuzzy" };
}

function evalHotspot(req: EvaluateRequest, maxScore: number): EvaluationResult {
  // payload.regions: [{x, y, width, height, isCorrect}] in % or px units
  // student: { x, y } in same units
  const regions: Array<{ x: number; y: number; width: number; height: number; isCorrect?: boolean }> = req.payload?.regions || [];
  const ans = req.studentAnswer;
  const px = Number(typeof ans?.x === "number" ? ans.x : NaN);
  const py = Number(typeof ans?.y === "number" ? ans.y : NaN);
  if (!Number.isFinite(px) || !Number.isFinite(py)) return fail(maxScore, "No click position provided.");
  const inside = regions.filter((r) => px >= r.x && px <= r.x + r.width && py >= r.y && py <= r.y + r.height);
  const hitCorrect = inside.some((r) => r.isCorrect);
  return hitCorrect
    ? { isCorrect: true, score: maxScore, maxScore, pct: 100, feedback: "Correct region clicked.", graderType: "fuzzy" }
    : { isCorrect: false, score: 0, maxScore, pct: 0, feedback: "Click was outside the correct region.", graderType: "fuzzy" };
}

// ============================================================
// AI-graded evaluators
// ============================================================

async function evalShortAnswer(req: EvaluateRequest, maxScore: number): Promise<EvaluationResult> {
  const studentAnswer: string = String(typeof req.studentAnswer === "string" ? req.studentAnswer : req.studentAnswer?.answer ?? "");
  const rubric: RubricCriterion[] | undefined = req.payload?.rubricCriteria;

  // Path A: rubric defined -> Gemini
  if (Array.isArray(rubric) && rubric.length > 0) {
    return await aiGrade(req, studentAnswer, rubric, maxScore, "SHORT_ANSWER");
  }

  // Path B: keyword grading
  const keywords: string[] = (req.payload?.keywords || []).map(normaliseText).filter(Boolean);
  if (keywords.length === 0) {
    return deferred(maxScore, "No rubric or keywords defined — manual review required.");
  }
  const ansN = normaliseText(studentAnswer);
  const matched = keywords.filter((k) => ansN.includes(k));
  const score = (matched.length / keywords.length) * maxScore;
  return partial(
    score, maxScore,
    `${matched.length} of ${keywords.length} keywords found.`,
    keywords.map((k) => ({
      label: k,
      correct: matched.includes(k),
      points: matched.includes(k) ? 1 : 0,
    })),
    "fuzzy",
  );
}

async function evalEssay(req: EvaluateRequest, maxScore: number): Promise<EvaluationResult> {
  const studentAnswer: string = String(typeof req.studentAnswer === "string" ? req.studentAnswer : req.studentAnswer?.answer ?? "");
  const rubric: RubricCriterion[] = req.payload?.rubricCriteria || [];
  if (rubric.length === 0) {
    return deferred(maxScore, "Essay needs a rubric to be auto-graded.");
  }
  return await aiGrade(req, studentAnswer, rubric, maxScore, "ESSAY");
}

async function evalTable(req: EvaluateRequest, maxScore: number): Promise<EvaluationResult> {
  // Mode flag, defaults to cell_fill (the modern path). Legacy questions
  // saved before the rewrite carry "essay" or "short_answer" and continue
  // to grade via their original code paths below.
  const mode: string = req.payload?.answerType ?? "cell_fill";

  // ---- cell_fill: per-blank exact/fuzzy match against acceptedAnswers ----
  // Student answers arrive as { blankAnswers: { "r-c": "value", ... } } —
  // the StudentPreviewModal keys each blank by row-col. Header blanks use
  // row = -1 as the sentinel (matches the admin's schema refine).
  if (mode === "cell_fill") {
    const blanks: Array<{
      row: number; col: number;
      acceptedAnswers: string[];
      caseSensitive?: boolean;
    }> = Array.isArray(req.payload?.blanks) ? req.payload.blanks : [];
    if (blanks.length === 0) {
      return deferred(maxScore, "No blanks defined on this table — can't auto-grade.");
    }
    const headers: string[] = Array.isArray(req.payload?.headers) ? req.payload.headers : [];
    const ans = req.studentAnswer;
    const blankAnswers: Record<string, string> =
      ans && typeof ans === "object" && ans.blankAnswers && typeof ans.blankAnswers === "object"
        ? ans.blankAnswers
        : (typeof ans === "object" && ans !== null ? ans : {});

    let correct = 0;
    const perItem: EvaluationResult["perItem"] = [];
    for (const b of blanks) {
      const key = `${b.row}-${b.col}`;
      const studentRaw = String(blankAnswers[key] ?? "");
      const accepted = Array.isArray(b.acceptedAnswers) ? b.acceptedAnswers : [];
      // Per-blank case-sensitivity: when true, exact-trim compare; when
      // false (the common case), fall back to normaliseText so "26 %" and
      // "26%" both pass.
      const match = b.caseSensitive
        ? accepted.some((a) => String(a).trim() === studentRaw.trim())
        : accepted.some((a) => normaliseText(String(a)) === normaliseText(studentRaw));
      if (match) correct++;
      // Label header blanks distinctly so the report makes sense; body
      // blanks reference the column header for orientation.
      const colHeader = headers[b.col] || `Col ${b.col + 1}`;
      const label = b.row === -1 ? `Header "${colHeader}"` : `R${b.row + 1} / ${colHeader}`;
      perItem.push({
        label,
        correct: match,
        expected: accepted.join(" | "),
        got: studentRaw || "(blank)",
        points: match ? 1 : 0,
      });
    }
    const score = (correct / blanks.length) * maxScore;
    return partial(score, maxScore,
      `${correct} of ${blanks.length} blanks correct.`, perItem, "fuzzy");
  }

  // ---- sub_questions: table acts as stimulus; grade each sub-Q ----
  // Same dispatch pattern as evalCaseStudy. Student answers arrive as
  // { subAnswers: [...] } — one entry per sub-Q in declaration order.
  if (mode === "sub_questions") {
    const subQs: Array<{ type: string; payload: any; defaultMark?: number; content?: string; bonus?: boolean }> =
      Array.isArray(req.payload?.subQuestions) ? req.payload.subQuestions : [];
    if (subQs.length === 0) {
      return deferred(maxScore, "No sub-questions on this table — can't grade.");
    }
    const ans = req.studentAnswer;
    const subAnswers: any[] = Array.isArray(ans?.subAnswers) ? ans.subAnswers
      : Array.isArray(ans) ? ans : [];

    let totalAchieved = 0;
    let totalAvailable = 0;
    let bonusAchieved = 0;
    const perItem: EvaluationResult["perItem"] = [];
    let anyNeedsReview = false;
    for (let i = 0; i < subQs.length; i++) {
      const sub = subQs[i];
      if (!sub) continue;
      const subMax = typeof sub.defaultMark === "number" && sub.defaultMark > 0 ? sub.defaultMark : 1;
      const subReq: EvaluateRequest = {
        type: sub.type as QuestionType,
        payload: sub.payload,
        studentAnswer: subAnswers[i],
        defaultMark: subMax,
      };
      if (sub.content !== undefined) subReq.questionContent = sub.content;
      if (req.subject !== undefined) subReq.subject = req.subject;
      if (req.topic !== undefined) subReq.topic = req.topic;
      const result = await evaluateAnswer(subReq);
      if (sub.bonus) {
        bonusAchieved += result.score;
      } else {
        totalAchieved += result.score;
        totalAvailable += subMax;
      }
      if (result.needsReview) anyNeedsReview = true;
      perItem.push({
        label: `Q${i + 1} (${sub.type})${sub.bonus ? " [bonus]" : ""}`,
        correct: result.isCorrect,
        points: result.score,
        expected: String(subMax),
        got: String(result.score),
      });
    }
    // Bonus marks add on top — they can push the score above 100% of the
    // non-bonus pool but never above maxScore. partial() clamps for us.
    const baseScore = totalAvailable > 0 ? (totalAchieved / totalAvailable) * maxScore : 0;
    const finalScore = baseScore + bonusAchieved;
    const out = partial(finalScore, maxScore,
      `${perItem.filter((p) => p.correct).length} of ${perItem.length} sub-questions correct.`,
      perItem);
    if (anyNeedsReview) out.needsReview = true;
    return out;
  }

  // ---- legacy essay / short_answer modes ----
  const studentAnswer: string = String(typeof req.studentAnswer === "string" ? req.studentAnswer : req.studentAnswer?.answer ?? "");
  if (mode === "essay") {
    const rubric: RubricCriterion[] = req.payload?.rubricCriteria || [];
    if (rubric.length === 0) return deferred(maxScore, "Table-essay needs a rubric.");
    return await aiGrade(req, studentAnswer, rubric, maxScore, "TABLE");
  }
  // short_answer mode: keyword check
  const keywords: string[] = (req.payload?.keywords || []).map(normaliseText).filter(Boolean);
  if (keywords.length === 0) return deferred(maxScore, "No keywords for short-answer mode.");
  const ansN = normaliseText(studentAnswer);
  const matched = keywords.filter((k) => ansN.includes(k));
  return partial((matched.length / keywords.length) * maxScore, maxScore,
    `${matched.length} of ${keywords.length} keywords found.`, undefined, "fuzzy");
}

async function evalProof(req: EvaluateRequest, maxScore: number): Promise<EvaluationResult> {
  // payload.steps: [{statement, reason, isHidden}]; student fills hidden steps.
  const steps: Array<{ statement: string; reason: string; isHidden?: boolean }> = req.payload?.steps || [];
  const hidden = steps.map((s, i) => ({ ...s, idx: i })).filter((s) => s.isHidden);
  if (hidden.length === 0) return pass(maxScore, "No hidden steps — proof shown for reference.");

  const ans = req.studentAnswer;
  const submitted: Array<{ index: number; statement: string; reason: string }> = Array.isArray(ans?.filledSteps)
    ? ans.filledSteps
    : Array.isArray(ans) ? ans : [];
  const byIdx = new Map(submitted.map((s) => [s.index, s]));

  // Heuristic-fuzzy match per hidden step. Counts as correct when both
  // statement AND reason normalise-equal the answer key, OR the answer
  // contains all the key tokens.
  let correctCount = 0;
  const perItem: EvaluationResult["perItem"] = [];
  for (const h of hidden) {
    const got = byIdx.get(h.idx);
    const stmtOk = !!got && (normaliseText(got.statement) === normaliseText(h.statement)
      || allTokensPresent(h.statement, got.statement));
    const reasonOk = !!got && (normaliseText(got.reason) === normaliseText(h.reason)
      || allTokensPresent(h.reason, got.reason));
    const ok = stmtOk && reasonOk;
    if (ok) correctCount++;
    perItem.push({
      label: `Step ${h.idx + 1}`,
      correct: ok,
      expected: `${h.statement} | ${h.reason}`,
      got: got ? `${got.statement} | ${got.reason}` : "(blank)",
      points: ok ? 1 : 0,
    });
  }
  const partialCredit = req.partialCredit ?? req.payload?.partialCredit ?? true;
  const score = partialCredit
    ? (correctCount / hidden.length) * maxScore
    : (correctCount === hidden.length ? maxScore : 0);
  return partial(score, maxScore, `${correctCount} of ${hidden.length} hidden steps correct.`, perItem, "fuzzy");
}

function allTokensPresent(reference: string, candidate: string): boolean {
  const refTokens = normaliseText(reference).split(/\s+/).filter((t) => t.length > 2);
  const candN = normaliseText(candidate);
  if (refTokens.length === 0) return false;
  return refTokens.every((t) => candN.includes(t));
}

async function evalCaseStudy(req: EvaluateRequest, maxScore: number): Promise<EvaluationResult> {
  const subQs: Array<{
    type: string;
    payload: any;
    // `marks` is the canonical field on the admin form; `defaultMark` is
    // the legacy name kept for back-compat on rows persisted before the
    // marks-system rewrite. We read either.
    marks?: number;
    defaultMark?: number;
    content?: string;
    bonus?: boolean;
  }> = req.payload?.subQuestions || [];
  const ans = req.studentAnswer;
  const subAnswers: any[] = Array.isArray(ans?.subAnswers) ? ans.subAnswers
    : Array.isArray(ans) ? ans : [];

  // Each sub gets its own evaluator. We weight by the sub's marks
  // (canonical) or defaultMark (legacy), defaulting to 1. Bonus
  // sub-questions don't count against the available pool — they earn
  // extra credit on top, mirroring the admin's marks cap rules.
  let totalAchieved = 0;
  let totalAvailable = 0;
  let bonusAchieved = 0;
  const perItem: EvaluationResult["perItem"] = [];
  let anyNeedsReview = false;
  for (let i = 0; i < subQs.length; i++) {
    const sub = subQs[i];
    if (!sub) continue;
    const subMark = typeof sub.marks === "number" && sub.marks > 0
      ? sub.marks
      : (typeof sub.defaultMark === "number" && sub.defaultMark > 0 ? sub.defaultMark : 1);
    // Build the request, only attaching optional fields that are set —
    // exactOptionalPropertyTypes disallows passing `undefined` for optionals.
    const subReq: EvaluateRequest = {
      type: sub.type as QuestionType,
      payload: sub.payload,
      studentAnswer: subAnswers[i],
      defaultMark: subMark,
    };
    if (sub.content !== undefined) subReq.questionContent = sub.content;
    if (req.subject !== undefined) subReq.subject = req.subject;
    if (req.topic !== undefined) subReq.topic = req.topic;
    const result = await evaluateAnswer(subReq);
    if (sub.bonus) {
      bonusAchieved += result.score;
    } else {
      totalAchieved += result.score;
      totalAvailable += subMark;
    }
    if (result.needsReview) anyNeedsReview = true;
    perItem.push({
      label: `Q${i + 1} (${sub.type})${sub.bonus ? " [bonus]" : ""}`,
      correct: result.isCorrect,
      points: result.score,
      expected: String(subMark),
      got: String(result.score),
    });
  }
  // Scale the non-bonus pool into the parent's maxScore range, then add
  // any bonus marks on top. partial() clamps the final value to maxScore
  // so bonus can fill gaps from missed non-bonus questions but never pushes
  // beyond the question's stated cap.
  const baseScore = totalAvailable > 0 ? (totalAchieved / totalAvailable) * maxScore : 0;
  const finalScore = baseScore + bonusAchieved;
  return {
    ...partial(finalScore, maxScore,
      `${perItem.filter((p) => p.correct).length} of ${perItem.length} sub-questions fully correct.`, perItem),
    needsReview: anyNeedsReview,
    graderType: "ai", // case studies often have AI-graded subs
  };
}

async function aiGrade(
  req: EvaluateRequest,
  studentAnswer: string,
  rubric: RubricCriterion[],
  maxScore: number,
  questionType: string,
): Promise<EvaluationResult> {
  if (!studentAnswer.trim()) {
    return { ...fail(maxScore, "No answer provided."), graderType: "ai" };
  }
  // Build the grade request, only attaching optional fields that are
  // defined — exactOptionalPropertyTypes disallows undefined for
  // optional fields.
  const gradeReq: Parameters<typeof gradeFreeResponse>[0] = {
    questionContent: req.questionContent || "",
    questionType,
    studentAnswer,
    rubric,
  };
  if (req.payload?.sampleAnswer !== undefined) gradeReq.sampleAnswer = req.payload.sampleAnswer;
  if (req.subject !== undefined) gradeReq.subject = req.subject;
  if (req.topic !== undefined) gradeReq.topic = req.topic;
  if (req.payload?.minWords !== undefined) gradeReq.minWords = req.payload.minWords;
  if (req.payload?.maxWords !== undefined) gradeReq.maxWords = req.payload.maxWords;
  const result = await gradeFreeResponse(gradeReq);
  // Map the rubric grader's 0..100 into our maxScore.
  const score = (result.totalScore / 100) * maxScore;
  return {
    isCorrect: result.totalScore >= 90,
    score,
    maxScore,
    pct: result.totalScore,
    feedback: result.summary || "",
    perItem: result.perCriterion.map((c) => ({
      label: c.name,
      correct: c.score === c.maxScore,
      expected: String(c.maxScore),
      got: String(c.score),
      points: c.score,
    })),
    needsReview: result.needsReview,
    confidence: result.confidence,
    graderType: "ai",
  };
}

// Generic AI judge — used when a question's gradingMode is "ai".
// Works for any type: render the answer key, ask Gemini to compare.
async function aiJudge(req: EvaluateRequest, maxScore: number): Promise<EvaluationResult> {
  const studentAnswerStr = (() => {
    const a = req.studentAnswer;
    if (typeof a === "string") return a;
    if (typeof a === "number" || typeof a === "boolean") return String(a);
    if (a && typeof a === "object") {
      // Try common shapes the deterministic evaluators accept, then fall
      // back to JSON so the judge at least sees something.
      if (typeof a.answer === "string") return a.answer;
      if (typeof a.value === "string" || typeof a.value === "number") return String(a.value);
      if (typeof a.output === "string") return a.output;
      if (typeof a.expression === "string") return a.expression;
      if (typeof a.option === "string") return a.option;
      if (Array.isArray(a.answers)) return a.answers.join(", ");
      if (Array.isArray(a.order)) return a.order.join(" → ");
      if (Array.isArray(a.pairs)) return a.pairs.map((p: any) => `${p.left} → ${p.right}`).join("; ");
      return JSON.stringify(a);
    }
    return "";
  })();

  const correctAnswerText = renderCorrectAnswerText(req.type, req.payload);

  const verdict = await judgeAnswer({
    questionContent: req.questionContent || "",
    questionType: req.type,
    correctAnswerText,
    studentAnswer: studentAnswerStr,
    maxScore,
    ...(req.subject !== undefined ? { subject: req.subject } : {}),
    ...(req.topic !== undefined ? { topic: req.topic } : {}),
  });

  return {
    isCorrect: verdict.isCorrect,
    score: verdict.score,
    maxScore,
    pct: maxScore > 0 ? Math.round((verdict.score / maxScore) * 100) : 0,
    feedback: verdict.feedback,
    needsReview: verdict.needsReview,
    confidence: verdict.confidence,
    graderType: "ai",
  };
}
