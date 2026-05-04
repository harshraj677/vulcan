import { Worker, type Job } from "bullmq";
import { redisConnection, redisAvailable } from "../lib/queues.js";
import { Question } from "../models/Question.js";
import { AIGenerationJob } from "../models/AIGenerationJob.js";
import { validatePayload } from "../services/question.service.js";
import { QUESTION_TYPES } from "../constants/enums.js";

interface AIGenerationData {
  jobId: string;
  tenantId: string;
  bankId: string;
  folderId?: string | null;
  pdfText: string;
  questionCount: number;
  questionTypes: string[];
  difficulty: number;
  bloomLevels?: string[];
  subject?: string;
  topic?: string;
  gradingMode?: "static" | "ai";
  createdBy: string;
}

async function callGeminiAPI(
  pdfText: string,
  questionCount: number,
  questionTypes: string[],
  difficulty: number,
  subject?: string,
  topic?: string,
  bloomLevels?: string[],
): Promise<any[]> {
  // bloomLevels currently advisory — added to keep the worker signature
  // in sync with the controller-side helper. The prompt below is the
  // legacy one; controller-side prompt has the richer breakdown.
  void bloomLevels;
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

  // Chunk if text is very long (> 8000 chars handled by substring above)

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
  const textContent =
    data?.candidates?.[0]?.content?.parts?.[0]?.text || "[]";

  // Parse the JSON response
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

async function processJob(job: Job<AIGenerationData>) {
  const {
    jobId,
    tenantId,
    bankId,
    folderId,
    pdfText,
    questionCount,
    questionTypes,
    difficulty,
    bloomLevels,
    subject,
    topic,
    gradingMode = "static",
    createdBy,
  } = job.data;

  // Mark as processing
  await AIGenerationJob.findOneAndUpdate(
    { jobId },
    { status: "processing" }
  );

  const result = {
    generated: 0,
    savedAsDraft: 0,
    errors: [] as string[],
    questionIds: [] as string[],
  };

  try {
    // Call Gemini
    const generatedQuestions = await callGeminiAPI(
      pdfText,
      questionCount,
      questionTypes,
      difficulty,
      subject,
      topic,
      bloomLevels,
    );

    result.generated = generatedQuestions.length;

    // Validate and save each question as draft (isActive: false)
    for (let i = 0; i < generatedQuestions.length; i++) {
      const q = generatedQuestions[i];

      // Validate type
      if (!q.type || !QUESTION_TYPES.includes(q.type)) {
        result.errors.push(`Q${i + 1}: Invalid type "${q.type}"`);
        continue;
      }

      // Validate payload
      const payloadError = validatePayload(q.type, q.payload);
      if (payloadError) {
        result.errors.push(`Q${i + 1}: ${payloadError}`);
        continue;
      }

      // Saved as DRAFT (status="draft", isActive=true) so admins can
      // see + approve. Students don't see drafts — that gate flips when
      // status moves to "ready" via the approval flow.
      const saved = await Question.create({
        tenantId,
        bankId,
        folderId: folderId || null,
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
        isActive: true,
        status: "draft",
        gradingMode,
        explanation: q.explanation || "",
        version: 1,
        createdBy,
      });

      result.savedAsDraft++;
      result.questionIds.push(String(saved._id));
    }

    // Update job as completed
    await AIGenerationJob.findOneAndUpdate(
      { jobId },
      { status: "completed", result }
    );
  } catch (err: any) {
    // Update job as failed
    await AIGenerationJob.findOneAndUpdate(
      { jobId },
      {
        status: "failed",
        error: err.message || "Unknown error",
        result,
      }
    );
    throw err; // BullMQ will retry based on config
  }
}

// Start the worker if Redis is available
export function startAIWorker() {
  if (!redisConnection || !redisAvailable) {
    console.warn("⚠️ AI Generation Worker not started — Redis unavailable");
    return null;
  }

  const worker = new Worker("generate-questions", processJob, {
    connection: redisConnection,
    concurrency: 2,
  });

  worker.on("completed", (job) => {
    console.log(`✅ AI generation job ${job.id} completed`);
  });

  worker.on("failed", (job, err) => {
    console.error(`❌ AI generation job ${job?.id} failed:`, err.message);
  });

  console.log("✅ AI Generation Worker started");
  return worker;
}
