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
  // Production features
  aiGradeResponseHandler,
  bulkMoveTests,
  bulkDeleteTests,
  bulkChangeStatus,
  bulkAssignTest,
  exportAttemptsCSV,
  exportAttemptsXLSX,
  listTrash,
  restoreFromTrash,
  permanentDeleteTrash,
  listAuditLog,
  liveAttemptStream,
  generateReportCardPDF,
} from "../controllers/testController.js";
import { protect } from "../middlewares/authMiddleware.js";
import { requireAdmin } from "../middlewares/adminMiddleware.js";
import { validate } from "../middlewares/validate.js";
import { adminWriteLimiter } from "../middlewares/rateLimitTests.js";
import {
  createTestSchema,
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

// --- Folders ---
router.post("/folders", validate(folderSchema), createTestFolder as RequestHandler);
router.get("/folders", listTestFolders as RequestHandler);
router.get("/folders/tree/:podId", getTestFolderTree as RequestHandler);
router.put("/folders/:id", updateTestFolder as RequestHandler);
router.delete("/folders/:id", deleteTestFolder as RequestHandler);

// --- Tests ---
router.post("/", validate(createTestSchema), createTest as RequestHandler);
router.get("/", listTests as RequestHandler);
router.get("/:id", getTestById as RequestHandler);
router.put("/:id", validate(updateTestSchema), updateTest as RequestHandler);
router.delete("/:id", deleteTest as RequestHandler);
router.post("/:id/duplicate", duplicateTest as RequestHandler);

// --- Bulk ops ---
router.post("/bulk-move", validate(bulkMoveSchema), bulkMoveTests as RequestHandler);
router.post("/bulk-delete", validate(bulkDeleteSchema), bulkDeleteTests as RequestHandler);
router.post("/bulk-status", validate(bulkStatusSchema), bulkChangeStatus as RequestHandler);
router.post("/bulk-assign", validate(bulkAssignSchema), bulkAssignTest as RequestHandler);

// --- Assignments ---
router.post("/assignments", validate(assignmentSchema), createAssignment as RequestHandler);
router.get("/assignments", listAssignments as RequestHandler);
router.put("/assignments/:id", validate(updateAssignmentSchema), updateAssignment as RequestHandler);
router.delete("/assignments/:id", deleteAssignment as RequestHandler);

// --- Admin views: attempts + grading ---
router.get("/attempts/list", listTestAttempts as RequestHandler);
router.get("/attempts/:id", getAttemptDetail as RequestHandler);
router.get("/attempts/:id/report-card.pdf", generateReportCardPDF as RequestHandler);
router.post("/responses/:responseId/grade", validate(gradeResponseSchema), gradeResponse as RequestHandler);
router.post("/responses/:responseId/ai-grade", aiGradeResponseHandler as RequestHandler);

// --- Exports ---
router.get("/exports/attempts.csv", exportAttemptsCSV as RequestHandler);
router.get("/exports/attempts.xlsx", exportAttemptsXLSX as RequestHandler);

// --- Live monitor (SSE) ---
router.get("/monitor/:testId", liveAttemptStream as RequestHandler);

// --- Trash + audit ---
router.get("/trash/list", listTrash as RequestHandler);
router.post("/trash/:deletionId/restore", restoreFromTrash as RequestHandler);
router.delete("/trash/:deletionId", permanentDeleteTrash as RequestHandler);
router.get("/audit-log", listAuditLog as RequestHandler);

// --- Pod-derived listing ---
router.get("/pods/:podId/assigned", getPodAssignedTests as RequestHandler);

export default router;
