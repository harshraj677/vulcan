import type { Request, Response } from "express";
import { v4 as uuidv4 } from "uuid";
import { PDFParse } from "pdf-parse";
import { getAIQueue } from "../lib/queues.js";
import { AIGenerationJob } from "../models/AIGenerationJob.js";
import { Question } from "../models/Question.js";
import { validatePayload } from "../services/question.service.js";
import { QUESTION_TYPES } from "../constants/enums.js";

let inlineJobsInFlight = 0;
const INLINE_FALLBACK_MAX_CONCURRENT = Math.max(
  1,
  Number(process.env.AI_INLINE_FALLBACK_MAX_CONCURRENT || "1")
);

function isInlineFallbackEnabled(): boolean {
  const override = process.env.AI_INLINE_FALLBACK_ENABLED;
  if (override === "true") return true;
  if (override === "false") return false;

  // Safe default: enabled in non-production for developer ergonomics,
  // disabled in production to avoid overloading API workers.
  return process.env.NODE_ENV !== "production";
}

async function callGeminiAPI(
  pdfText: string,
  questionCount: number,
  questionTypes: string[],
  difficulty: number,
  subject?: string,
  topic?: string
): Promise<any[]> {
  const apiKey = process.env.GEMINI_API_KEY;
  if (!apiKey) {
    throw new Error("GEMINI_API_KEY not configured");
  }

  const prompt = `You are an expert question generator. Generate exactly ${questionCount} questions from the following text.

Requirements:
- Question types to generate: ${questionTypes.join(", ")}
- Difficulty level: ${difficulty}/5
${subject ? `- Subject: ${subject}` : ""}
${topic ? `- Topic: ${topic}` : ""}

For each question, return a JSON object with these fields:
- type: one of ${QUESTION_TYPES.join(", ")}
- content: the question text (plain text or simple HTML)
- difficulty: ${difficulty}
- subject: appropriate subject
- topic: appropriate topic
- tags: array of relevant tags
- payload: depends on type:
  - MCQ: { "options": [{"text": "...", "isCorrect": true/false}, ...] } (exactly 1 correct, min 4 options)
  - MSQ: { "options": [{"text": "...", "isCorrect": true/false}, ...], "partialCredit": true } (multiple correct)
  - FILL_BLANK: { "blanks": [{"acceptedAnswers": ["answer1", "answer2"]}] }
  - TRUE_FALSE: { "correctAnswer": true/false, "explanation": "..." }
  - NUMERICAL: { "correctValue": number, "tolerance": number, "unit": "..." }
  - MATCH: { "pairs": [{"left": "...", "right": "..."}, ...] }
  - ORDER: { "correctOrder": ["first", "second", "third"] }

Return ONLY a valid JSON array of question objects. No markdown, no explanation.

TEXT TO GENERATE FROM:
${pdfText.substring(0, 8000)}`;

  const response = await fetch(
    `https://generativelanguage.googleapis.com/v1beta/models/gemini-2.0-flash:generateContent?key=${apiKey}`,
    {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        contents: [{ parts: [{ text: prompt }] }],
        generationConfig: {
          temperature: 0.7,
          maxOutputTokens: 8192,
          responseMimeType: "application/json",
        },
      }),
    }
  );

  if (!response.ok) {
    const errorText = await response.text();
    throw new Error(`Gemini API error (${response.status}): ${errorText}`);
  }

  const data = await response.json();
  const textContent = data?.candidates?.[0]?.content?.parts?.[0]?.text || "[]";

  let questions: any[];
  try {
    questions = JSON.parse(textContent);
    if (!Array.isArray(questions)) {
      questions = [questions];
    }
  } catch {
    throw new Error("Gemini returned invalid JSON");
  }

  return questions;
}

async function runInlineGeneration(params: {
  jobId: string;
  tenantId: string;
  bankId: string;
  pdfText: string;
  questionCount: number;
  questionTypes: string[];
  difficulty: number;
  subject?: string;
  topic?: string;
  createdBy?: any;
}) {
  const {
    jobId,
    tenantId,
    bankId,
    pdfText,
    questionCount,
    questionTypes,
    difficulty,
    subject,
    topic,
    createdBy,
  } = params;

  const result = {
    generated: 0,
    savedAsDraft: 0,
    errors: [] as string[],
    questionIds: [] as string[],
  };

  try {
    await AIGenerationJob.findOneAndUpdate({ jobId }, { status: "processing" });

    const generatedQuestions = await callGeminiAPI(
      pdfText,
      questionCount,
      questionTypes,
      difficulty,
      subject,
      topic
    );

    result.generated = generatedQuestions.length;

    for (let i = 0; i < generatedQuestions.length; i++) {
      const q = generatedQuestions[i];

      if (!q.type || !QUESTION_TYPES.includes(q.type)) {
        result.errors.push(`Q${i + 1}: Invalid type \"${q.type}\"`);
        continue;
      }

      const payloadError = validatePayload(q.type, q.payload);
      if (payloadError) {
        result.errors.push(`Q${i + 1}: ${payloadError}`);
        continue;
      }

      const saved = await Question.create({
        tenantId,
        bankId,
        type: q.type,
        content: q.content || "Generated question",
        payload: q.payload,
        difficulty: q.difficulty || difficulty,
        bloomLevel: q.bloomLevel || null,
        subject: q.subject || subject || "General",
        topic: q.topic || topic || "General",
        subtopic: q.subtopic || null,
        tags: q.tags || [],
        media: [],
        source: "AI_GENERATED",
        isActive: false,
        version: 1,
        createdBy,
      });

      result.savedAsDraft++;
      result.questionIds.push(String(saved._id));
    }

    await AIGenerationJob.findOneAndUpdate(
      { jobId },
      { status: "completed", result }
    );
  } catch (error: any) {
    await AIGenerationJob.findOneAndUpdate(
      { jobId },
      {
        status: "failed",
        error: error?.message || "Unknown error",
        result,
      }
    );
  }
}

// POST /api/questions/ai-generate — upload PDF, enqueue job
export const aiGenerate = async (
  req: Request,
  res: Response
): Promise<void> => {
  try {
    const queue = getAIQueue();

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
      const parser = new PDFParse({ data: file.buffer });
      pdfData = await parser.getText();
      await parser.destroy();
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

    if (queue) {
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
    } else {
      if (!isInlineFallbackEnabled()) {
        res.status(503).json({
          message: "AI generation queue is unavailable. Enable Redis or set AI_INLINE_FALLBACK_ENABLED=true for controlled fallback.",
        });
        return;
      }

      if (inlineJobsInFlight >= INLINE_FALLBACK_MAX_CONCURRENT) {
        res.status(503).json({
          message: "AI generation fallback is currently at capacity. Please retry shortly.",
        });
        return;
      }

      inlineJobsInFlight++;
      void runInlineGeneration({
        jobId,
        tenantId,
        bankId,
        pdfText: pdfData.text,
        questionCount: count,
        questionTypes: Array.isArray(questionTypes) ? questionTypes : [questionTypes],
        difficulty: parseInt(difficulty),
        subject,
        topic,
        createdBy: req.account?._id,
      }).finally(() => {
        inlineJobsInFlight = Math.max(0, inlineJobsInFlight - 1);
      });
    }

    res.status(202).json({
      message: "AI generation job queued",
      jobId,
      status: "queued",
      mode: queue ? "queue" : "inline-fallback",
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
