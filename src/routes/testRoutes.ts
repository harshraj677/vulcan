import express, { Router } from "express";
import type { RequestHandler } from "express";
import {
  // Folders
  createTestFolder,
  listTestFolders,
  getTestFolderTree,
  updateTestFolder,
  deleteTestFolder,
  // Tests
  createTest,
  createTestAndAssign,
  listTests,
  getTestById,
  updateTest,
  deleteTest,
  duplicateTest,
  // Assignments
  createAssignment,
  listAssignments,
  updateAssignment,
  deleteAssignment,
  // Attempts (admin view) + grading
  listTestAttempts,
  getAttemptDetail,
  gradeResponse,
  // Pod views (derived from TestAssignment)
  getPodAssignedTests,
  previewPool,
  // Production features
  aiGradeResponseHandler,
  bulkMoveTests,
  bulkDeleteTests,
  bulkChangeStatus,
  bulkAssignTest,
  getRetakeStats,
  getTestAnalytics,
  checkAssignmentConflicts,
  exportAttemptsCSV,
  exportAttemptsXLSX,
  listTrash,
  restoreFromTrash,
  permanentDeleteTrash,
  listAuditLog,
  liveAttemptStream,
  generateReportCardPDF,
} from "../controllers/testController.js";
import {
  issueTestLicenses,
  listTestLicenses,
  revokeTestLicense,
} from "../controllers/testLicenseController.js";
import { protect } from "../middlewares/authMiddleware.js";
import { requireAdmin } from "../middlewares/adminMiddleware.js";
import { validate } from "../middlewares/validate.js";
import { adminWriteLimiter } from "../middlewares/rateLimitTests.js";
import {
  createTestSchema,
  createWithAssignmentSchema,
  updateTestSchema,
  assignmentSchema,
  updateAssignmentSchema,
  folderSchema,
  gradeResponseSchema,
  bulkMoveSchema,
  bulkDeleteSchema,
  bulkStatusSchema,
  bulkAssignSchema,
} from "../schemas/testSchemas.js";

const router: Router = express.Router();

router.use(protect as RequestHandler);
router.use(requireAdmin() as RequestHandler);
router.use(adminWriteLimiter);

// Route registration order matters here. Express matches in declared
// order, so any GET on a single-segment literal path (`/assignments`,
// `/audit-log`, ...) must be registered BEFORE `GET /:id` — otherwise
// `:id` swallows them and the controller tries to cast the literal
// to an ObjectId, blowing up with a 500.

// --- Folders ---
router.post("/folders", validate(folderSchema), createTestFolder as RequestHandler);
router.get("/folders", listTestFolders as RequestHandler);
router.get("/folders/tree/:podId", getTestFolderTree as RequestHandler);
router.put("/folders/:id", updateTestFolder as RequestHandler);
router.delete("/folders/:id", deleteTestFolder as RequestHandler);

// --- Tests (collection-level; LITERAL paths must come before /:id) ---
router.post("/", validate(createTestSchema), createTest as RequestHandler);
// Atomic create + optional assign. Both writes happen in one
// Mongoose transaction; an assignment failure rolls the test back.
router.post("/with-assignment", validate(createWithAssignmentSchema), createTestAndAssign as RequestHandler);
router.get("/", listTests as RequestHandler);

// --- Pool preview (admin sizing for dynamic-pool sections) ---
router.post("/pool-preview", previewPool as RequestHandler);

// --- Bulk ops (POST so they don't collide with GET /:id, but listed
//      here so file is grouped sensibly) ---
router.post("/bulk-move", validate(bulkMoveSchema), bulkMoveTests as RequestHandler);
router.post("/bulk-delete", validate(bulkDeleteSchema), bulkDeleteTests as RequestHandler);
router.post("/bulk-status", validate(bulkStatusSchema), bulkChangeStatus as RequestHandler);
router.post("/bulk-assign", validate(bulkAssignSchema), bulkAssignTest as RequestHandler);

// Retake stats for a test across one or more pods. Used by the admin
// assign UI to surface "N students have already submitted" so the
// teacher knows whether to bump maxAttemptsOverride.
router.get("/:testId/retake-stats", getRetakeStats as RequestHandler);

// Aggregate analytics for the admin results dashboard.
router.get("/:testId/analytics", getTestAnalytics as RequestHandler);

// --- Per-test licensing (issue seats to students for this test) ---
router.get("/:testId/licenses", listTestLicenses as RequestHandler);
router.post("/:testId/licenses", issueTestLicenses as RequestHandler);
router.delete("/:testId/licenses/:licenseId", revokeTestLicense as RequestHandler);

// Read-only conflict preview. Admin UI calls this when the pod set or
// time window changes so it can warn before submit.
router.post("/:testId/check-conflicts", checkAssignmentConflicts as RequestHandler);

// --- Assignments (must be BEFORE /:id) ---
router.post("/assignments", validate(assignmentSchema), createAssignment as RequestHandler);
router.get("/assignments", listAssignments as RequestHandler);
router.put("/assignments/:id", validate(updateAssignmentSchema), updateAssignment as RequestHandler);
router.delete("/assignments/:id", deleteAssignment as RequestHandler);

// --- Admin views: attempts + grading (prefix /attempts so safe vs /:id) ---
router.get("/attempts/list", listTestAttempts as RequestHandler);
router.get("/attempts/:id", getAttemptDetail as RequestHandler);
router.get("/attempts/:id/report-card.pdf", generateReportCardPDF as RequestHandler);
router.post("/responses/:responseId/grade", validate(gradeResponseSchema), gradeResponse as RequestHandler);
router.post("/responses/:responseId/ai-grade", aiGradeResponseHandler as RequestHandler);

// --- Exports / Monitor / Trash / Audit (multi-segment paths) ---
router.get("/exports/attempts.csv", exportAttemptsCSV as RequestHandler);
router.get("/exports/attempts.xlsx", exportAttemptsXLSX as RequestHandler);
router.get("/monitor/:testId", liveAttemptStream as RequestHandler);
router.get("/trash/list", listTrash as RequestHandler);
router.post("/trash/:deletionId/restore", restoreFromTrash as RequestHandler);
router.delete("/trash/:deletionId", permanentDeleteTrash as RequestHandler);
// audit-log is a single segment — must come before /:id to avoid the
// /:id catch-all matching "audit-log" and casting it to ObjectId.
router.get("/audit-log", listAuditLog as RequestHandler);
router.get("/pods/:podId/assigned", getPodAssignedTests as RequestHandler);

// --- Tests by id (REGISTERED LAST so it doesn't shadow the literals
//      above). Any new single-segment GET added later must be put
//      above this block. ---
router.get("/:id", getTestById as RequestHandler);
router.put("/:id", validate(updateTestSchema), updateTest as RequestHandler);
router.delete("/:id", deleteTest as RequestHandler);
router.post("/:id/duplicate", duplicateTest as RequestHandler);

export default router;
