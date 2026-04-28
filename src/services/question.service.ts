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
    default:
      return `Unknown question type: ${type}`;
  }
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

// --- TABLE: data grid + essay/short-answer response. Used for IELTS/
// TOEFL Writing Task 1 style prompts where the student describes a table ---
function validateTable(payload: Record<string, any>): string | null {
  const { headers, rows, answerType } = payload;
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
  if (answerType && answerType !== "essay" && answerType !== "short_answer") {
    return "TABLE 'answerType' must be 'essay' or 'short_answer'";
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
    // Recursively validate the sub-question's payload using the same validators
    const err = validatePayload(sq.type, sq.payload);
    if (err) {
      return `Sub-question ${i + 1} (${sq.type}): ${err}`;
    }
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
