import type { QuestionType } from "../constants/enums.js";

/**
 * Validates the payload for a given question type.
 * Returns null if valid, or an error string describing what's wrong.
 */
export function validatePayload(
  type: QuestionType,
  payload: unknown
): string | null {
  if (!payload || typeof payload !== "object") {
    return "Payload is required and must be an object";
  }

  switch (type) {
    case "MCQ":
      return validateMCQ(payload);
    case "MSQ":
      return validateMSQ(payload);
    case "FILL_BLANK":
      return validateFillBlank(payload);
    case "TRUE_FALSE":
      return validateTrueFalse(payload);
    case "NUMERICAL":
      return validateNumerical(payload);
    case "MATCH":
      return validateMatch(payload);
    case "ORDER":
      return validateOrder(payload);
    case "CODING":
      return validateCoding(payload);
    case "ESSAY":
      return validateEssay(payload);
    case "SHORT_ANSWER":
      return validateShortAnswer(payload);
    case "CASE_STUDY":
      return validateCaseStudy(payload);
    case "AUDIO_RESPONSE":
      return validateAudioResponse(payload);
    case "VIDEO_RESPONSE":
      return validateVideoResponse(payload);
    case "HOTSPOT":
      return validateHotspot(payload);
    case "DIAGRAM":
      return validateDiagram(payload);
    case "MATH_EXPRESSION":
      return validateMathExpression(payload);
    case "TABLE":
      return validateTable(payload);
    case "INTEGER_TYPE":
      return validateIntegerType(payload);
    case "ASSERTION_REASON":
      return validateAssertionReason(payload);
    case "LABEL_DIAGRAM":
      return validateLabelDiagram(payload);
    case "CLOZE_TEST":
      return validateClozeTest(payload);
    case "CODE_TRACING":
      return validateCodeTracing(payload);
    case "PROOF":
      return validateProof(payload);
    default:
      return `Unknown question type: ${type}`;
  }
}

// --- CODE_TRACING: snippet + expected output, optional grading flags ---
function validateCodeTracing(payload: Record<string, any>): string | null {
  const { language, code, expectedOutput } = payload;
  if (typeof language !== "string" || !language.trim()) {
    return "CODE_TRACING 'language' must be a non-empty string";
  }
  if (typeof code !== "string" || !code.trim()) {
    return "CODE_TRACING 'code' must be a non-empty string";
  }
  if (typeof expectedOutput !== "string" || !expectedOutput.trim()) {
    return "CODE_TRACING 'expectedOutput' must be a non-empty string";
  }
  return null;
}

// --- PROOF: given + toProve + ordered list of steps ---
function validateProof(payload: Record<string, any>): string | null {
  const { toProve, steps } = payload;
  if (typeof toProve !== "string" || !toProve.trim()) {
    return "PROOF 'toProve' must be a non-empty string";
  }
  if (!Array.isArray(steps) || steps.length < 2) {
    return "PROOF must have at least 2 steps";
  }
  for (let i = 0; i < steps.length; i++) {
    const s = steps[i];
    if (!s || typeof s !== "object") return `Step ${i + 1} must be an object`;
    if (typeof s.statement !== "string" || !s.statement.trim()) {
      return `Step ${i + 1} 'statement' must be a non-empty string`;
    }
    if (typeof s.reason !== "string" || !s.reason.trim()) {
      return `Step ${i + 1} 'reason' must be a non-empty string`;
    }
  }
  return null;
}

// --- LABEL_DIAGRAM: image + pins; each pin has (x,y) %s and a label ---
function validateLabelDiagram(payload: Record<string, any>): string | null {
  const { imageUrl, pins } = payload;
  if (typeof imageUrl !== "string" || !imageUrl.trim()) {
    return "LABEL_DIAGRAM must have an 'imageUrl' (data URL or CDN URL)";
  }
  if (!Array.isArray(pins) || pins.length < 2) {
    return "LABEL_DIAGRAM must have at least 2 labelled pins";
  }
  for (let i = 0; i < pins.length; i++) {
    const p = pins[i];
    if (!p || typeof p !== "object") return `Pin ${i + 1} must be an object`;
    if (typeof p.id !== "string" || !p.id) return `Pin ${i + 1} missing 'id'`;
    if (typeof p.x !== "number" || p.x < 0 || p.x > 100) {
      return `Pin ${i + 1} 'x' must be a number between 0 and 100 (percentage)`;
    }
    if (typeof p.y !== "number" || p.y < 0 || p.y > 100) {
      return `Pin ${i + 1} 'y' must be a number between 0 and 100 (percentage)`;
    }
    if (typeof p.label !== "string" || !p.label.trim()) {
      return `Pin ${i + 1} 'label' must be a non-empty string`;
    }
  }
  return null;
}

// --- CLOZE_TEST: passage with {{N}} markers + per-blank answers ---
function validateClozeTest(payload: Record<string, any>): string | null {
  const { passage, blanks } = payload;
  if (typeof passage !== "string" || passage.trim().length < 10) {
    return "CLOZE_TEST 'passage' must be a string of at least 10 characters";
  }
  if (!Array.isArray(blanks) || blanks.length < 1) {
    return "CLOZE_TEST must have at least 1 blank";
  }
  // Collect referenced blank ids from the passage
  const referenced = new Set<number>();
  const re = /\{\{\s*(\d+)\s*\}\}/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(passage)) !== null) {
    const id = parseInt(m[1] || "", 10);
    if (!Number.isNaN(id)) referenced.add(id);
  }
  // Each blank in the array must reference a passage marker
  const definedIds = new Set<number>();
  for (let i = 0; i < blanks.length; i++) {
    const b = blanks[i];
    if (typeof b?.id !== "number" || !Number.isInteger(b.id) || b.id < 1) {
      return `Blank ${i + 1} 'id' must be a positive integer`;
    }
    if (definedIds.has(b.id)) {
      return `Blank id ${b.id} is defined more than once`;
    }
    definedIds.add(b.id);
    if (!Array.isArray(b.acceptedAnswers) || b.acceptedAnswers.length < 1) {
      return `Blank ${b.id} must have at least 1 accepted answer`;
    }
    if (b.acceptedAnswers.some((a: any) => typeof a !== "string" || !a.trim())) {
      return `Blank ${b.id} accepted answers must all be non-empty strings`;
    }
    if (b.options && !Array.isArray(b.options)) {
      return `Blank ${b.id} 'options' must be an array if provided`;
    }
  }
  // Symmetric check: every passage marker has a blank, every blank has a marker
  for (const id of referenced) {
    if (!definedIds.has(id)) return `Passage references {{${id}}} but no blank with id ${id} is defined`;
  }
  for (const id of definedIds) {
    if (!referenced.has(id)) return `Blank id ${id} is defined but {{${id}}} is missing from the passage`;
  }
  return null;
}

// --- INTEGER_TYPE: JEE-style single-integer answer (0..9999) ---
function validateIntegerType(payload: Record<string, any>): string | null {
  const { correctValue } = payload;
  if (typeof correctValue !== "number" || !Number.isFinite(correctValue)) {
    return "INTEGER_TYPE must have a numeric 'correctValue'";
  }
  if (!Number.isInteger(correctValue)) {
    return "INTEGER_TYPE 'correctValue' must be a whole number (no decimals)";
  }
  if (correctValue < 0 || correctValue > 9999) {
    return "INTEGER_TYPE 'correctValue' must be between 0 and 9999";
  }
  return null;
}

// --- ASSERTION_REASON: assertion + reason text + fixed-key option choice ---
function validateAssertionReason(payload: Record<string, any>): string | null {
  const { assertion, reason, correctOption, optionCount } = payload;
  if (typeof assertion !== "string" || !assertion.trim()) {
    return "ASSERTION_REASON 'assertion' must be a non-empty string";
  }
  if (typeof reason !== "string" || !reason.trim()) {
    return "ASSERTION_REASON 'reason' must be a non-empty string";
  }
  const allowedOptions = ["A", "B", "C", "D", "E"];
  if (typeof correctOption !== "string" || !allowedOptions.includes(correctOption)) {
    return "ASSERTION_REASON 'correctOption' must be one of A, B, C, D, E";
  }
  // optionCount defaults to 4 if absent; only 4 or 5 are valid.
  if (optionCount !== undefined && optionCount !== 4 && optionCount !== 5) {
    return "ASSERTION_REASON 'optionCount' must be 4 or 5";
  }
  if ((optionCount ?? 4) === 4 && correctOption === "E") {
    return "ASSERTION_REASON option 'E' is only valid when optionCount is 5";
  }
  return null;
}

// --- TABLE: data grid + per-mode response.
// answerType controls how the question is graded:
//   - cell_fill    : student fills empty cells; graded per-blank
//                    (header blanks use row = -1 sentinel)
//   - sub_questions: table acts as stimulus; one or more sub-questions
//                    follow (mini case-study anchored to a table)
//   - essay        : legacy — student writes a rubric-graded description
//   - short_answer : legacy — keyword check against student's prose
function validateTable(payload: Record<string, any>): string | null {
  const { headers, rows, answerType, blanks, subQuestions } = payload;
  if (!Array.isArray(headers) || headers.length < 1) {
    return "TABLE payload must have a 'headers' array with at least 1 column";
  }
  if (headers.some((h: any) => typeof h !== "string" || !h.trim())) {
    return "TABLE every header must be a non-empty string";
  }
  if (!Array.isArray(rows) || rows.length < 1) {
    return "TABLE payload must have a 'rows' array with at least 1 row";
  }
  for (let i = 0; i < rows.length; i++) {
    const row = rows[i];
    if (!Array.isArray(row)) {
      return `TABLE row ${i + 1} must be an array of cell strings`;
    }
    if (row.length !== headers.length) {
      return `TABLE row ${i + 1} has ${row.length} cells but the header has ${headers.length} columns`;
    }
  }
  const mode = answerType ?? "cell_fill";
  if (!["cell_fill", "sub_questions", "essay", "short_answer"].includes(mode)) {
    return "TABLE 'answerType' must be 'cell_fill', 'sub_questions', 'essay', or 'short_answer'";
  }
  if (mode === "cell_fill") {
    if (!Array.isArray(blanks) || blanks.length < 1) {
      return "TABLE cell_fill mode needs at least one blank cell";
    }
    for (let i = 0; i < blanks.length; i++) {
      const b = blanks[i];
      if (!b || typeof b !== "object") {
        return `TABLE blank ${i + 1} must be an object with row, col, acceptedAnswers`;
      }
      // row = -1 is the sentinel for header blanks; body blanks are 0..rows.length-1.
      if (!Number.isInteger(b.row) || b.row < -1 || b.row >= rows.length) {
        return `TABLE blank ${i + 1} has row ${b.row} but valid rows are -1 (header) or 0..${rows.length - 1}`;
      }
      if (!Number.isInteger(b.col) || b.col < 0 || b.col >= headers.length) {
        return `TABLE blank ${i + 1} has col ${b.col} but valid cols are 0..${headers.length - 1}`;
      }
      if (!Array.isArray(b.acceptedAnswers) || b.acceptedAnswers.length < 1
          || b.acceptedAnswers.some((a: any) => typeof a !== "string" || !a.trim())) {
        return `TABLE blank ${i + 1} needs at least one non-empty accepted answer`;
      }
    }
  }
  if (mode === "sub_questions") {
    if (!Array.isArray(subQuestions) || subQuestions.length < 1) {
      return "TABLE sub_questions mode needs at least one sub-question";
    }
    for (let i = 0; i < subQuestions.length; i++) {
      const sq = subQuestions[i];
      if (!sq || typeof sq !== "object") {
        return `TABLE sub-question ${i + 1} must be an object`;
      }
      if (typeof sq.type !== "string" || !sq.type.trim()) {
        return `TABLE sub-question ${i + 1} needs a type`;
      }
      if (typeof sq.content !== "string" || !sq.content.trim()) {
        return `TABLE sub-question ${i + 1} needs content`;
      }
    }
  }
  return null;
}

// --- MCQ: exactly one correct answer, min 2 options ---

function validateMCQ(payload: Record<string, any>): string | null {
  const { options } = payload;

  if (!Array.isArray(options)) {
    return "MCQ payload must have an 'options' array";
  }
  if (options.length < 2) {
    return "MCQ must have at least 2 options";
  }

  for (let i = 0; i < options.length; i++) {
    const opt = options[i];
    if (!opt || typeof opt.text !== "string" || opt.text.trim() === "") {
      return `MCQ option ${i + 1} must have a non-empty 'text' string`;
    }
    if (typeof opt.isCorrect !== "boolean") {
      return `MCQ option ${i + 1} must have a boolean 'isCorrect' field`;
    }
  }

  const correctCount = options.filter((o: any) => o.isCorrect).length;
  if (correctCount !== 1) {
    return `MCQ must have exactly 1 correct option, found ${correctCount}`;
  }

  return null;
}

// --- MSQ: at least one correct answer, min 2 options ---

function validateMSQ(payload: Record<string, any>): string | null {
  const { options, partialCredit } = payload;

  if (!Array.isArray(options)) {
    return "MSQ payload must have an 'options' array";
  }
  if (options.length < 2) {
    return "MSQ must have at least 2 options";
  }

  for (let i = 0; i < options.length; i++) {
    const opt = options[i];
    if (!opt || typeof opt.text !== "string" || opt.text.trim() === "") {
      return `MSQ option ${i + 1} must have a non-empty 'text' string`;
    }
    if (typeof opt.isCorrect !== "boolean") {
      return `MSQ option ${i + 1} must have a boolean 'isCorrect' field`;
    }
  }

  const correctCount = options.filter((o: any) => o.isCorrect).length;
  if (correctCount < 1) {
    return "MSQ must have at least 1 correct option";
  }

  if (typeof partialCredit !== "boolean") {
    return "MSQ payload must have a boolean 'partialCredit' field";
  }

  return null;
}

// --- FILL_BLANK: at least 1 blank, each with at least 1 accepted answer ---

function validateFillBlank(payload: Record<string, any>): string | null {
  const { blanks } = payload;

  if (!Array.isArray(blanks)) {
    return "FILL_BLANK payload must have a 'blanks' array";
  }
  if (blanks.length < 1) {
    return "FILL_BLANK must have at least 1 blank";
  }

  for (let i = 0; i < blanks.length; i++) {
    const blank = blanks[i];
    if (!blank || !Array.isArray(blank.acceptedAnswers)) {
      return `Blank ${i + 1} must have an 'acceptedAnswers' array`;
    }
    if (blank.acceptedAnswers.length < 1) {
      return `Blank ${i + 1} must have at least 1 accepted answer`;
    }
    for (let j = 0; j < blank.acceptedAnswers.length; j++) {
      if (
        typeof blank.acceptedAnswers[j] !== "string" ||
        blank.acceptedAnswers[j].trim() === ""
      ) {
        return `Blank ${i + 1}, accepted answer ${j + 1} must be a non-empty string`;
      }
    }
  }

  return null;
}

// --- TRUE_FALSE: boolean correctAnswer, optional explanation ---

function validateTrueFalse(payload: Record<string, any>): string | null {
  const { correctAnswer, explanation } = payload;

  if (typeof correctAnswer !== "boolean") {
    return "TRUE_FALSE payload must have a boolean 'correctAnswer' field";
  }

  if (explanation !== undefined && typeof explanation !== "string") {
    return "TRUE_FALSE 'explanation' must be a string if provided";
  }

  return null;
}

// --- NUMERICAL: correctValue (number), tolerance (number >= 0), optional unit ---

function validateNumerical(payload: Record<string, any>): string | null {
  const { correctValue, tolerance, unit } = payload;

  if (typeof correctValue !== "number" || isNaN(correctValue)) {
    return "NUMERICAL payload must have a numeric 'correctValue'";
  }

  if (typeof tolerance !== "number" || isNaN(tolerance) || tolerance < 0) {
    return "NUMERICAL payload must have a non-negative numeric 'tolerance'";
  }

  if (unit !== undefined && typeof unit !== "string") {
    return "NUMERICAL 'unit' must be a string if provided";
  }

  return null;
}

// --- MATCH: at least 2 pairs, each with left + right strings ---

function validateMatch(payload: Record<string, any>): string | null {
  const { pairs } = payload;

  if (!Array.isArray(pairs)) {
    return "MATCH payload must have a 'pairs' array";
  }
  if (pairs.length < 2) {
    return "MATCH must have at least 2 pairs";
  }

  for (let i = 0; i < pairs.length; i++) {
    const pair = pairs[i];
    if (!pair || typeof pair.left !== "string" || pair.left.trim() === "") {
      return `MATCH pair ${i + 1} must have a non-empty 'left' string`;
    }
    if (typeof pair.right !== "string" || pair.right.trim() === "") {
      return `MATCH pair ${i + 1} must have a non-empty 'right' string`;
    }
  }

  return null;
}

// --- ORDER: at least 2 items in correct order ---

function validateOrder(payload: Record<string, any>): string | null {
  const { correctOrder } = payload;

  if (!Array.isArray(correctOrder)) {
    return "ORDER payload must have a 'correctOrder' array";
  }
  if (correctOrder.length < 2) {
    return "ORDER must have at least 2 items";
  }

  for (let i = 0; i < correctOrder.length; i++) {
    if (
      typeof correctOrder[i] !== "string" ||
      correctOrder[i].trim() === ""
    ) {
      return `ORDER item ${i + 1} must be a non-empty string`;
    }
  }

  return null;
}

// --- CODING: language, starter code, test cases ---

function validateCoding(payload: Record<string, any>): string | null {
  const { language, testCases } = payload;

  if (!language || typeof language !== "string") {
    return "CODING payload must have a 'language' string (e.g. 'javascript', 'python')";
  }

  if (!Array.isArray(testCases) || testCases.length < 1) {
    return "CODING payload must have at least 1 test case";
  }

  for (let i = 0; i < testCases.length; i++) {
    const tc = testCases[i];
    if (typeof tc.input !== "string" || typeof tc.expectedOutput !== "string") {
      return `Test case ${i + 1} must have 'input' and 'expectedOutput' strings`;
    }
  }

  return null;
}

// --- ESSAY: rubric, word limit ---

function validateEssay(payload: Record<string, any>): string | null {
  const { maxWords, rubricCriteria } = payload;

  if (maxWords !== undefined && (typeof maxWords !== "number" || maxWords < 1)) {
    return "ESSAY 'maxWords' must be a positive number if provided";
  }

  if (rubricCriteria && !Array.isArray(rubricCriteria)) {
    return "ESSAY 'rubricCriteria' must be an array if provided";
  }

  return null;
}

// --- SHORT_ANSWER: keywords + semantic matching ---

function validateShortAnswer(payload: Record<string, any>): string | null {
  const { keywords, sampleAnswer } = payload;

  if (!Array.isArray(keywords) || keywords.length < 1) {
    return "SHORT_ANSWER must have at least 1 keyword";
  }

  for (let i = 0; i < keywords.length; i++) {
    if (typeof keywords[i] !== "string" || keywords[i].trim() === "") {
      return `SHORT_ANSWER keyword ${i + 1} must be a non-empty string`;
    }
  }

  if (sampleAnswer !== undefined && typeof sampleAnswer !== "string") {
    return "SHORT_ANSWER 'sampleAnswer' must be a string if provided";
  }

  return null;
}

// --- CASE_STUDY: passage + multiple typed sub-questions ---
// Each sub-question is a full question (type + content + payload + optional defaultMark/explanation).
// We validate each sub-question's payload using the same validatePayload recursively.

function validateCaseStudy(payload: Record<string, any>): string | null {
  const { passage, subQuestions } = payload;

  if (!passage || typeof passage !== "string" || passage.trim().length < 10) {
    return "CASE_STUDY must have a 'passage' string (min 10 chars)";
  }

  if (!Array.isArray(subQuestions) || subQuestions.length < 1) {
    return "CASE_STUDY must have at least 1 sub-question";
  }

  // Sub-questions can use these types (no nested CASE_STUDY allowed)
  const allowedSubTypes = [
    "MCQ", "MSQ", "FILL_BLANK", "TRUE_FALSE", "NUMERICAL",
    "MATCH", "ORDER", "SHORT_ANSWER", "ESSAY", "MATH_EXPRESSION",
  ];

  for (let i = 0; i < subQuestions.length; i++) {
    const sq = subQuestions[i];
    if (!sq.content || typeof sq.content !== "string") {
      return `Sub-question ${i + 1}: missing 'content' string`;
    }
    if (!sq.type || !allowedSubTypes.includes(sq.type)) {
      return `Sub-question ${i + 1}: invalid type "${sq.type}". Allowed: ${allowedSubTypes.join(", ")}`;
    }
    if (!sq.payload || typeof sq.payload !== "object") {
      return `Sub-question ${i + 1}: missing 'payload' object`;
    }
    // Marks: optional, but must be a non-negative number with at most one
    // decimal place if provided. Default is 1 mark per sub-question. Half-
    // mark increments (0.5) are common in CBSE/state boards.
    if (sq.marks !== undefined) {
      if (typeof sq.marks !== "number" || Number.isNaN(sq.marks) || sq.marks < 0) {
        return `Sub-question ${i + 1}: 'marks' must be a non-negative number`;
      }
      // Reject anything finer than 0.5 (so 1, 1.5, 2 are OK; 1.25 isn't).
      if (Math.round(sq.marks * 2) !== sq.marks * 2) {
        return `Sub-question ${i + 1}: 'marks' must be a multiple of 0.5`;
      }
    }
    // Bonus: optional. Bonus sub-questions earn extra credit but don't
    // count against the parent's marks cap (validated in C02).
    if (sq.bonus !== undefined && typeof sq.bonus !== "boolean") {
      return `Sub-question ${i + 1}: 'bonus' must be a boolean if provided`;
    }
    // Recursively validate the sub-question's payload using the same validators
    const err = validatePayload(sq.type, sq.payload);
    if (err) {
      return `Sub-question ${i + 1} (${sq.type}): ${err}`;
    }
  }

  return null;
}

// Validates that the case-study sub-question marks add up to the parent's
// total. Bonus sub-questions are excluded from the cap — they earn extra
// credit on top of the configured total. Returns null on OK, otherwise a
// human-friendly error string ready for the API response.
//
// Called from createQuestion/updateQuestion *after* validatePayload has
// confirmed the basic shape (so we can trust subQuestions is an array).
export function validateCaseStudyMarksCap(
  parentMarks: number | undefined,
  subQuestions: Array<{ marks?: number; bonus?: boolean }>,
): string | null {
  if (typeof parentMarks !== "number" || parentMarks <= 0) return null;
  let used = 0;
  for (const sq of subQuestions) {
    if (sq?.bonus) continue;
    used += typeof sq?.marks === "number" ? sq.marks : 1;
  }
  if (used > parentMarks + 1e-6) {
    return `Sub-question marks (${used}) exceed the parent question's marks (${parentMarks}). Mark some sub-questions as 'bonus' or reduce their marks.`;
  }
  return null;
}

// --- AUDIO_RESPONSE: prompt + duration limit ---

function validateAudioResponse(payload: Record<string, any>): string | null {
  const { maxDurationSeconds } = payload;

  if (maxDurationSeconds !== undefined && (typeof maxDurationSeconds !== "number" || maxDurationSeconds < 5)) {
    return "AUDIO_RESPONSE 'maxDurationSeconds' must be >= 5 if provided";
  }

  return null;
}

// --- VIDEO_RESPONSE: prompt + duration ---

function validateVideoResponse(payload: Record<string, any>): string | null {
  const { maxDurationSeconds } = payload;

  if (maxDurationSeconds !== undefined && (typeof maxDurationSeconds !== "number" || maxDurationSeconds < 5)) {
    return "VIDEO_RESPONSE 'maxDurationSeconds' must be >= 5 if provided";
  }

  return null;
}

// --- HOTSPOT: image URL + clickable regions ---

function validateHotspot(payload: Record<string, any>): string | null {
  const { imageUrl, regions } = payload;

  if (!imageUrl || typeof imageUrl !== "string") {
    return "HOTSPOT must have an 'imageUrl' string";
  }

  if (!Array.isArray(regions) || regions.length < 1) {
    return "HOTSPOT must have at least 1 clickable region";
  }

  for (let i = 0; i < regions.length; i++) {
    const r = regions[i];
    if (typeof r.x !== "number" || typeof r.y !== "number" ||
        typeof r.width !== "number" || typeof r.height !== "number") {
      return `Region ${i + 1} must have numeric x, y, width, height`;
    }
    if (typeof r.isCorrect !== "boolean") {
      return `Region ${i + 1} must have a boolean 'isCorrect'`;
    }
  }

  return null;
}

// --- DIAGRAM: drawing prompt + reference image ---

function validateDiagram(payload: Record<string, any>): string | null {
  const { referenceImageUrl, gradingCriteria } = payload;

  if (referenceImageUrl !== undefined && typeof referenceImageUrl !== "string") {
    return "DIAGRAM 'referenceImageUrl' must be a string if provided";
  }

  if (gradingCriteria !== undefined && typeof gradingCriteria !== "string") {
    return "DIAGRAM 'gradingCriteria' must be a string if provided";
  }

  return null;
}

// --- MATH_EXPRESSION: expected expression + equivalence checking ---

function validateMathExpression(payload: Record<string, any>): string | null {
  const { correctExpression } = payload;

  if (!correctExpression || typeof correctExpression !== "string") {
    return "MATH_EXPRESSION must have a 'correctExpression' string (LaTeX format)";
  }

  return null;
}
