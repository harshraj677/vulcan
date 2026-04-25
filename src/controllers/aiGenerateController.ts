import type { Request, Response } from "express";
import { v4 as uuidv4 } from "uuid";
import { createRequire } from "module";
const require = createRequire(import.meta.url);
const pdfParse = require("pdf-parse");
import { getAIQueue } from "../lib/queues.js";
import { AIGenerationJob } from "../models/AIGenerationJob.js";

// POST /api/questions/ai-generate — upload PDF, enqueue job
export const aiGenerate = async (
  req: Request,
  res: Response
): Promise<void> => {
  try {
    const queue = getAIQueue();
    if (!queue) {
      res.status(503).json({
        message: "AI generation is unavailable — Redis is not connected. Install and start Redis to enable this feature.",
      });
      return;
    }

    const file = req.file;
    if (!file) {
      res.status(400).json({ message: "PDF file is required" });
      return;
    }

    // Validate it's actually a PDF
    if (file.mimetype !== "application/pdf") {
      res.status(400).json({ message: "Only PDF files are accepted" });
      return;
    }

    // Parse PDF text
    let pdfData;
    try {
      pdfData = await pdfParse(file.buffer);
    } catch {
      res.status(400).json({ message: "Failed to parse PDF — file may be corrupted or scanned" });
      return;
    }

    if (!pdfData.text || pdfData.text.trim().length < 50) {
      res.status(400).json({
        message: "PDF has insufficient readable text. Scanned PDFs are not supported yet.",
      });
      return;
    }

    const {
      tenantId = "default",
      bankId = "default",
      questionCount = 10,
      questionTypes = ["MCQ"],
      difficulty = 3,
      subject,
      topic,
    } = req.body;

    const count = Math.min(50, Math.max(1, parseInt(questionCount)));

    // Create job record
    const jobId = uuidv4();
    await AIGenerationJob.create({
      jobId,
      tenantId,
      bankId,
      status: "queued",
      pdfFileName: file.originalname,
      pdfText: pdfData.text.substring(0, 50000), // cap storage
      questionCount: count,
      questionTypes: Array.isArray(questionTypes) ? questionTypes : [questionTypes],
      difficulty: parseInt(difficulty),
      subject,
      topic,
      createdBy: req.account?._id,
    });

    // Enqueue BullMQ job
    await queue.add("generate-questions", {
      jobId,
      tenantId,
      bankId,
      pdfText: pdfData.text,
      questionCount: count,
      questionTypes: Array.isArray(questionTypes) ? questionTypes : [questionTypes],
      difficulty: parseInt(difficulty),
      subject,
      topic,
      createdBy: req.account?._id?.toString(),
    });

    res.status(202).json({
      message: "AI generation job queued",
      jobId,
      status: "queued",
    });
  } catch (error: any) {
    console.error("❌ Error in AI generate:", error);
    res.status(500).json({ message: error.message || "Failed to start AI generation" });
  }
};

// GET /api/questions/ai-generate/:jobId — poll job status
export const getJobStatus = async (
  req: Request,
  res: Response
): Promise<void> => {
  try {
    const { jobId } = req.params;

    const job = await AIGenerationJob.findOne({ jobId });
    if (!job) {
      res.status(404).json({ message: "Job not found" });
      return;
    }

    res.status(200).json({
      jobId: job.jobId,
      status: job.status,
      pdfFileName: job.pdfFileName,
      questionCount: job.questionCount,
      questionTypes: job.questionTypes,
      result: job.result,
      error: job.error,
      createdAt: job.createdAt,
      updatedAt: job.updatedAt,
    });
  } catch (error: any) {
    console.error("❌ Error fetching job status:", error);
    res.status(500).json({ message: error.message || "Failed to fetch job status" });
  }
};

// GET /api/questions/ai-generate — list all jobs for current user
export const listJobs = async (
  req: Request,
  res: Response
): Promise<void> => {
  try {
    const jobs = await AIGenerationJob.find({ createdBy: req.account?._id })
      .sort({ createdAt: -1 })
      .limit(20)
      .lean();

    res.status(200).json({ jobs });
  } catch (error: any) {
    console.error("❌ Error listing jobs:", error);
    res.status(500).json({ message: error.message || "Failed to list jobs" });
  }
};
