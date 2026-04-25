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
} from "../controllers/questionController.js";

import {
  aiGenerate,
  getJobStatus,
  listJobs,
} from "../controllers/aiGenerateController.js";

import { protect } from "../middlewares/authMiddleware.js";
import { requireAdmin } from "../middlewares/adminMiddleware.js";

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
router.post("/bulk-import", bulkImportQuestions as RequestHandler);

// AI: generate explanation for a draft question (no persistence)
router.post("/generate-explanation", aiGenerateExplanation as RequestHandler);

// AI Generation (before :id routes)
const pdfUpload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 10 * 1024 * 1024 },
  fileFilter: (_req, file, cb) => {
    if (file.mimetype === "application/pdf") cb(null, true);
    else cb(new Error("Only PDF files are accepted"));
  },
}).single("pdf");

router.post("/ai-generate", pdfUpload as any, aiGenerate as RequestHandler);
router.get("/ai-generate", listJobs as RequestHandler);
router.get("/ai-generate/:jobId", getJobStatus as RequestHandler);

// CRUD (generic :id routes last)
router.post("/", upload as any, createQuestion as RequestHandler);
router.get("/", getQuestions as RequestHandler);
router.get("/:id", getQuestionById as RequestHandler);
router.put("/:id", updateQuestion as RequestHandler);
router.delete("/:id", deleteQuestion as RequestHandler);

// Version history
router.get("/:id/versions", getQuestionVersions as RequestHandler);

// Duplicate
router.post("/:id/duplicate", duplicateQuestion as RequestHandler);

export default router;
