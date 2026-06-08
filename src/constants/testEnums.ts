// Test Management enums. Kept in a separate file from the question-bank
// enums to avoid coupling the test engine to QB internals; if a value
// needs to drift independently between QB questions and test sections,
// it can do so here without breaking the other module.

export const TEST_MODES = ["VULCANS", "NTA", "IELTS"] as const;
export type TestMode = (typeof TEST_MODES)[number];

export const TEST_STATUSES = ["draft", "published", "archived"] as const;
export type TestStatus = (typeof TEST_STATUSES)[number];

// Who can reach a test.
//   private — pod/institution-scoped; access via TestAssignment to pod
//             members (the original, default behaviour). Requires podId.
//   public  — listed in the public catalog and purchasable on the
//             website. No pod. A successful purchase mints a per-buyer
//             TestAssignment, so the take/grade pipeline is unchanged.
export const TEST_VISIBILITY = ["private", "public"] as const;
export type TestVisibility = (typeof TEST_VISIBILITY)[number];

export const TEST_RESULT_VISIBILITY = [
  "immediate",   // student sees score the moment they submit
  "after_close", // student sees score only after availableUntil passes
  "manual",      // teacher must explicitly release results per attempt
  "hidden",      // never auto-show; only via teacher export
] as const;
export type TestResultVisibility = (typeof TEST_RESULT_VISIBILITY)[number];

export const ATTEMPT_STATUSES = [
  "in_progress",
  "submitted",
  "auto_submitted", // timer expired
  "abandoned",      // proctoring kicked them out / user closed and didn't resume
] as const;
export type AttemptStatus = (typeof ATTEMPT_STATUSES)[number];

// Must match the Quizing app's ViolationKind enum exactly. Adding a
// kind here without updating the client (or vice versa) breaks the
// violations feed.
export const VIOLATION_KINDS = [
  "fullscreen-exit",
  "tab-blur",
  "visibility-change",
  "copy",
  "paste",
  "cut",
  "right-click",
  "forbidden-shortcut",
] as const;
export type ViolationKind = (typeof VIOLATION_KINDS)[number];

export const EVALUATED_BY = ["auto", "ai", "manual", "pending"] as const;
export type EvaluatedBy = (typeof EVALUATED_BY)[number];

// v1 question types accepted inside tests. Subset of QUESTION_TYPES —
// coding/case-study/media types are deferred to v2.
export const TEST_ALLOWED_QUESTION_TYPES = [
  "MCQ",
  "MSQ",
  "TRUE_FALSE",
  "NUMERICAL",
  "FILL_BLANK",
  "MATCH",
  "ORDER",
  "SHORT_ANSWER",
  "ESSAY",
] as const;
export type TestAllowedQuestionType = (typeof TEST_ALLOWED_QUESTION_TYPES)[number];
