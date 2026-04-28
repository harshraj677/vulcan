/**
 * Education Status enum values
 */
export const EDUCATION_STATUSES = [
  "10th or below",
  "11th-12th or diploma",
  "Undergrad",
  "Grad",
  "Post Grad",
] as const;

export type EducationStatus = (typeof EDUCATION_STATUSES)[number];

/**
 * Profession enum values
 */
export const PROFESSIONS = [
  "Student",
  "IT Profession",
  "Job Seeker",
  "Aspirant Studying Abroad",
] as const;

export type Profession = (typeof PROFESSIONS)[number];

/**
 * Transaction Type enum values
 */
export const TRANSACTION_TYPES = ["assigned", "deducted"] as const;

export type TransactionType = (typeof TRANSACTION_TYPES)[number];

/**
 * Transaction Reason enum values
 */
export const TRANSACTION_REASONS = [
  "Pod Assignment",
  "Interview Attendance",
  "Admin Adjustment",
  "Refund",
  "Bulk Assignment",
  "Purchase",
] as const;

export type TransactionReason = (typeof TRANSACTION_REASONS)[number];

/**
 * Question Type enum values
 */
export const QUESTION_TYPES = [
  // Core 7 types (Phase 2 — Week 3-4)
  "MCQ",
  "MSQ",
  "FILL_BLANK",
  "TRUE_FALSE",
  "NUMERICAL",
  "MATCH",
  "ORDER",
  // Advanced types (Phase 3 — Week 6-10)
  "CODING",
  "ESSAY",
  "SHORT_ANSWER",
  "CASE_STUDY",
  // Rich media types (Phase 4 — Week 11-13)
  "AUDIO_RESPONSE",
  "VIDEO_RESPONSE",
  "HOTSPOT",
  "DIAGRAM",
  "MATH_EXPRESSION",
  // Structured-data prompts (IELTS / TOEFL Writing Task 1 style):
  // a data table the student must describe in prose.
  "TABLE",
  // JEE Main/Advanced integer-type — exact non-negative integer 0..9999.
  "INTEGER_TYPE",
  // CBSE / NEET / JEE assertion-reason — two statements + fixed key.
  "ASSERTION_REASON",
  // Drag-labels-onto-image (anatomy, plant, geography, circuit).
  "LABEL_DIAGRAM",
  // Cloze test — passage with {{1}}, {{2}} markers; per-blank answers
  // and optional dropdown choices.
  "CLOZE_TEST",
  // Read code, predict the output. CS / GATE / ISC staple.
  "CODE_TRACING",
  // Two-column geometry / math proof. Statement + Reason per step,
  // some hidden, some scaffolding.
  "PROOF",
] as const;

export type QuestionType = (typeof QUESTION_TYPES)[number];

/**
 * Bloom's Taxonomy levels
 */
export const BLOOM_LEVELS = [
  "REMEMBER",
  "UNDERSTAND",
  "APPLY",
  "ANALYZE",
  "EVALUATE",
  "CREATE",
] as const;

export type BloomLevel = (typeof BLOOM_LEVELS)[number];

/**
 * Question difficulty levels (1-5)
 */
export const DIFFICULTY_LEVELS = [1, 2, 3, 4, 5] as const;

export type DifficultyLevel = (typeof DIFFICULTY_LEVELS)[number];

/**
 * Question source
 */
export const QUESTION_SOURCES = [
  "MANUAL",
  "CSV_IMPORT",
  "JSON_IMPORT",
  "AI_GENERATED",
] as const;

export type QuestionSource = (typeof QUESTION_SOURCES)[number];
