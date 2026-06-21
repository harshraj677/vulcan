import express, { Router } from "express";
import type { RequestHandler } from "express";
import multer from "multer";

import {
  createQuestion,
  getQuestions,
  getQuestionById,
  updateQuestion,
  deleteQuestion,
  duplicateQuestion,
  getQuestionVersions,
  bulkImportQuestions,
  aiGenerateExplanation,
  aiGradeEssay,
  aiEvaluateAnswer,
  bulkDelete,
  bulkMove,
  bulkStatus,
  listTags,
  renameTag,
  exportQuestions,
  importMoodleXml,
} from "../controllers/questionController.js";

import {
  aiGenerate,
  getJobStatus,
  listJobs,
} from "../controllers/aiGenerateController.js";

import { aiExtract } from "../controllers/aiExtractController.js";

import { protect } from "../middlewares/authMiddleware.js";
import { requireAdmin } from "../middlewares/adminMiddleware.js";
import { adminWriteLimiter } from "../middlewares/rateLimitTests.js";

const router: Router = express.Router();

// Multer for question media uploads (up to 5 files, max 10MB each)
const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 10 * 1024 * 1024 },
  fileFilter: (_req, file, cb) => {
    const allowed = [
      "image/png", "image/jpeg", "image/gif", "image/webp",
      "audio/mpeg", "audio/wav",
      "video/mp4", "video/webm",
    ];
    if (allowed.includes(file.mimetype)) cb(null, true);
    else cb(new Error("Only image, audio, and video files are allowed"));
  },
}).array("media", 5);

// All routes require auth + admin
router.use(protect as RequestHandler);
router.use(requireAdmin() as RequestHandler);

// Bulk import (before :id routes)
router.post("/bulk-import", adminWriteLimiter, bulkImportQuestions as RequestHandler);

// Moodle XML import — accepts either file upload or raw XML in body
const xmlUpload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 20 * 1024 * 1024 }, // 20MB Moodle XML allowed
}).single("xml");
router.post("/import-moodle-xml", adminWriteLimiter, xmlUpload as any, importMoodleXml as RequestHandler);

// AI: generate explanation for a draft question (no persistence)
router.post("/generate-explanation", adminWriteLimiter, aiGenerateExplanation as RequestHandler);

// AI: rubric-based grading of free-response answers (essay/short-answer/etc).
// Stateless — used both at submission time and from the editor's
// "Test grade" panel to validate a rubric before publishing.
router.post("/grade-essay", adminWriteLimiter, aiGradeEssay as RequestHandler);

// Universal answer evaluation. Handles every question type — exact
// match, fuzzy match, AI rubric, recursive case-study. Stateless;
// used by student-submit flows and the editor's Test Answer panel.
router.post("/evaluate", adminWriteLimiter, aiEvaluateAnswer as RequestHandler);

// Bulk operations (Moodle-inspired question bank actions)
router.post("/bulk-delete", adminWriteLimiter, bulkDelete as RequestHandler);
router.post("/bulk-move", adminWriteLimiter, bulkMove as RequestHandler);
router.post("/bulk-status", adminWriteLimiter, bulkStatus as RequestHandler);

// Tags management
router.get("/tags", listTags as RequestHandler);
router.post("/tags/rename", renameTag as RequestHandler);

// Export (before :id routes so it doesn't get caught)
router.get("/export", exportQuestions as RequestHandler);

// AI Generation (before :id routes)
const pdfUpload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 10 * 1024 * 1024 },
  fileFilter: (_req, file, cb) => {
    if (file.mimetype === "application/pdf") cb(null, true);
    else cb(new Error("Only PDF files are accepted"));
  },
}).single("pdf");

router.post("/ai-generate", adminWriteLimiter, pdfUpload as any, aiGenerate as RequestHandler);
router.get("/ai-generate", listJobs as RequestHandler);
router.get("/ai-generate/:jobId", getJobStatus as RequestHandler);

// AI Extract — read a PDF / image and return the questions it CONTAINS
// verbatim (different from ai-generate which creates new ones from a topic).
// Used by the Bulk Import → PDF tab. Gemini multimodal handles text PDFs,
// scanned PDFs, and images in one call.
const extractUpload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 15 * 1024 * 1024 }, // 15MB — leaves headroom for base64 inflation under Gemini's 20MB inline cap
  fileFilter: (_req, file, cb) => {
    const ok = [
      "application/pdf",
      "image/png",
      "image/jpeg",
      "image/jpg",
      "image/webp",
    ];
    if (ok.includes(file.mimetype)) cb(null, true);
    else cb(new Error("Only PDF or image files (PNG, JPG, WEBP) are accepted"));
  },
}).single("file");
router.post("/ai-extract", adminWriteLimiter, extractUpload as any, aiExtract as RequestHandler);

// CRUD (generic :id routes last)
router.post("/", upload as any, createQuestion as RequestHandler);
router.get("/", getQuestions as RequestHandler);
router.get("/:id", getQuestionById as RequestHandler);
router.put("/:id", updateQuestion as RequestHandler);
router.delete("/:id", deleteQuestion as RequestHandler);

// Duplicate a single question
router.post("/:id/duplicate", duplicateQuestion as RequestHandler);

// Version history
router.get("/:id/versions", getQuestionVersions as RequestHandler);

// Duplicate
router.post("/:id/duplicate", duplicateQuestion as RequestHandler);

export default router;
