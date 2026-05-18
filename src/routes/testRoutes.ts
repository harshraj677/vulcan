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
} from "../controllers/testController.js";
import { protect } from "../middlewares/authMiddleware.js";
import { requireAdmin } from "../middlewares/adminMiddleware.js";

const router: Router = express.Router();

router.use(protect as RequestHandler);
router.use(requireAdmin() as RequestHandler);

// --- Folders ---
router.post("/folders", createTestFolder as RequestHandler);
router.get("/folders", listTestFolders as RequestHandler);
router.get("/folders/tree/:podId", getTestFolderTree as RequestHandler);
router.put("/folders/:id", updateTestFolder as RequestHandler);
router.delete("/folders/:id", deleteTestFolder as RequestHandler);

// --- Tests ---
router.post("/", createTest as RequestHandler);
router.get("/", listTests as RequestHandler);
router.get("/:id", getTestById as RequestHandler);
router.put("/:id", updateTest as RequestHandler);
router.delete("/:id", deleteTest as RequestHandler);
router.post("/:id/duplicate", duplicateTest as RequestHandler);

// --- Assignments ---
router.post("/assignments", createAssignment as RequestHandler);
router.get("/assignments", listAssignments as RequestHandler);
router.put("/assignments/:id", updateAssignment as RequestHandler);
router.delete("/assignments/:id", deleteAssignment as RequestHandler);

// --- Admin views: attempts ---
router.get("/attempts/list", listTestAttempts as RequestHandler);
router.get("/attempts/:id", getAttemptDetail as RequestHandler);
router.post("/responses/:responseId/grade", gradeResponse as RequestHandler);

// --- Pod-derived listing: source of truth for "tests assigned to a pod" ---
router.get("/pods/:podId/assigned", getPodAssignedTests as RequestHandler);

export default router;
