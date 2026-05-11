import type { Request, Response } from "express";
import { v4 as uuidv4 } from "uuid";
import { PDFParse } from "pdf-parse";
import { getAIQueue } from "../lib/queues.js";
import { AIGenerationJob } from "../models/AIGenerationJob.js";
import { Question } from "../models/Question.js";
import { QuestionFolder } from "../models/QuestionFolder.js";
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

// Friendly error type so the route handler can map specific failure modes
// to user-readable messages without string-sniffing.
class GeminiError extends Error {
  code: "RATE_LIMITED" | "QUOTA_EXCEEDED" | "INVALID_KEY" | "BAD_RESPONSE" | "NETWORK" | "UNKNOWN";
  retryAfterSec?: number;
  constructor(code: GeminiError["code"], message: string, retryAfterSec?: number) {
    super(message);
    this.code = code;
    if (retryAfterSec !== undefined) this.retryAfterSec = retryAfterSec;
  }
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

// A "group" is N questions of one type at one difficulty with optional
// Bloom levels — the unit the new UI works in. Setting count=1 in a
// group gives per-question control without the prompt growing
// dramatically. The legacy flat path (single difficulty + types[])
// converts into a single equivalent group internally.
export interface GenerateGroup {
  count: number;
  type: string;
  difficulty: number;
  bloomLevels?: string[];
  // Per-group marking. defaultMark = absolute points for correct;
  // negativeMark = absolute points deducted for wrong (JEE-style).
  // Converted to a 0-1 penalty fraction (negativeMark/defaultMark)
  // when each question is saved to satisfy the Mongoose schema.
  defaultMark?: number;
  negativeMark?: number;
}

async function callGeminiAPI(
  pdfText: string,
  groups: GenerateGroup[],
  subject?: string,
  topic?: string
): Promise<any[]> {
  const apiKey = process.env.GEMINI_API_KEY;
  if (!apiKey) {
    throw new GeminiError("INVALID_KEY", "GEMINI_API_KEY not configured on the server.");
  }

  const totalCount = groups.reduce((s, g) => s + g.count, 0);

  // Per-group breakdown — model gets explicit "5× MCQ at difficulty 3
  // (Bloom: Apply, Analyze)" lines instead of guessing how to split a
  // flat count across types and difficulties.
  const breakdown = groups
    .map((g, i) => {
      const blooms = (g.bloomLevels || []).filter(Boolean);
      const bloomNote = blooms.length > 0 ? ` · Bloom: ${blooms.join(", ")}` : "";
      return `  ${i + 1}. ${g.count}× ${g.type} at difficulty ${g.difficulty}/5${bloomNote}`;
    })
    .join("\n");

  const prompt = `You are an expert question-paper writer. Generate exactly ${totalCount} questions from the source material below, following the spec strictly.

Spec
- Total questions: ${totalCount}
- Per-group breakdown (treat each group's count as a hard requirement):
${breakdown}
- Difficulty scale: 1 very easy, 5 very hard. Stay within each group's stated difficulty.
- Bloom's taxonomy: when a group lists Bloom levels, distribute that group's questions evenly across them.
${subject ? `- Subject: ${subject}` : ""}
${topic ? `- Topic: ${topic}` : ""}
- Each question must be original (not a verbatim line from the source) and pedagogically sound.

Output schema — return a JSON ARRAY where each object has:
- type: ${QUESTION_TYPES.join(" | ")}
- content: the question text (plain text or simple HTML; do NOT include the answer)
- difficulty: integer 1–5
- bloomLevel (optional): one of REMEMBER, UNDERSTAND, APPLY, ANALYZE, EVALUATE, CREATE
- subject, topic, subtopic (optional): strings
- tags: array of 1–3 relevant short tags
- explanation: 1–3 sentence explanation of why the correct answer is correct
- payload: shape depends on type:
  - MCQ: { "options": [{"text": "...", "isCorrect": true|false}, ...] } — exactly 1 isCorrect, min 4 options
  - MSQ: { "options": [{"text": "...", "isCorrect": true|false}, ...], "partialCredit": true } — multiple correct
  - FILL_BLANK: { "blanks": [{"acceptedAnswers": ["a", "b"]}, ...] }
  - TRUE_FALSE: { "correctAnswer": true|false, "explanation": "..." }
  - NUMERICAL: { "correctValue": number, "tolerance": number, "unit": "..." }
  - INTEGER_TYPE: { "correctValue": integer 0–9999, "unit": "..." }
  - MATCH: { "pairs": [{"left": "...", "right": "..."}, ...] }
  - ORDER: { "correctOrder": ["first", "second", "third"] }
  - SHORT_ANSWER: { "keywords": ["..."], "sampleAnswer": "..." }
  - ESSAY: { "minWords": 100, "maxWords": 500, "sampleAnswer": "..." }
  - ASSERTION_REASON: { "assertion": "...", "reason": "...", "optionCount": 4, "correctOption": "A"|"B"|"C"|"D" }
  - CODE_TRACING: { "language": "python", "code": "...", "expectedOutput": "..." }
  - TABLE: {
      "headers": ["Col 1", "Col 2", ...] (min 1 non-empty string),
      "rows": [["cell", "cell", ...], ...] (min 1 row; every row length === headers.length),
      "answerType": "cell_fill",
      "blanks": [{ "row": 0, "col": 1, "acceptedAnswers": ["…", "…"] }, ...]
        — row is 0..rows.length-1 (or -1 for a header blank); col is 0..headers.length-1; min 1 blank
    }
  - CODING: { "language": "python", "starterCode": "...", "solutionCode": "...", "timeLimitSeconds": 5,
              "testCases": [{ "input": "...", "expectedOutput": "...", "isHidden": false }, ...] (min 1) }
  - PROOF: { "given": "...", "toProve": "...", "partialCredit": true,
             "steps": [{ "statement": "...", "reason": "...", "isHidden": false }, ...] (min 2; at least 1 isHidden=true) }
  - AUDIO_RESPONSE: { "maxDurationSeconds": 120, "gradingInstructions": "..." }
  - CASE_STUDY: {
      "passage": "..." (min 10 chars — the shared stem),
      "subQuestions": [{ "type": "MCQ"|"MSQ"|"TRUE_FALSE"|"FILL_BLANK"|"NUMERICAL"|"SHORT_ANSWER"|"ESSAY"|"ORDER"|"ASSERTION_REASON"|"CODE_TRACING",
                          "content": "...",
                          "payload": { /* shape from this list above for the picked type */ },
                          "marks": 1 }, ...] (min 1)
    }

Return ONLY a JSON array. No markdown fences, no preamble.

SOURCE MATERIAL:
${pdfText.substring(0, 8000)}`;

  // Free-tier Gemini limits are tight (15 RPM on 2.0-flash). 429s during
  // bursty admin use are common and almost always clear within a minute.
  // Retry up to 3 times (initial + 2 retries) with 5s and 15s backoff.
  // 503 (server temporarily overloaded) gets the same treatment.
  const MAX_ATTEMPTS = 3;
  const backoff = [0, 5000, 15000]; // ms before each attempt
  let lastError: GeminiError | null = null;

  for (let attempt = 0; attempt < MAX_ATTEMPTS; attempt++) {
    if (backoff[attempt]! > 0) await sleep(backoff[attempt]!);

    let response: globalThis.Response;
    try {
      response = await fetch(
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
    } catch (err: any) {
      // Network / DNS / fetch crash — retry once or twice
      lastError = new GeminiError("NETWORK", `Network error reaching Gemini: ${err?.message || "unknown"}`);
      continue;
    }

    if (response.ok) {
      const data = await response.json();
      const textContent = data?.candidates?.[0]?.content?.parts?.[0]?.text || "[]";
      try {
        const parsed = JSON.parse(textContent);
        return Array.isArray(parsed) ? parsed : [parsed];
      } catch {
        throw new GeminiError("BAD_RESPONSE", "Gemini returned a response that wasn't valid JSON. Try a smaller question count or simpler source text.");
      }
    }

    // Translate non-OK status into a typed GeminiError. 429 / 503 are
    // retryable; other status codes break out immediately.
    const errorText = await response.text().catch(() => "");
    if (response.status === 429) {
      // Gemini sometimes includes a "retryDelay" hint in the JSON body.
      let retryAfter = 30;
      try {
        const body = JSON.parse(errorText);
        const details = body?.error?.details || [];
        for (const d of details) {
          if (d?.["@type"]?.includes("RetryInfo") && typeof d?.retryDelay === "string") {
            const m = d.retryDelay.match(/(\d+)/);
            if (m) retryAfter = parseInt(m[1], 10);
          }
        }
      } catch { /* fall back to default 30s */ }
      lastError = new GeminiError(
        "RATE_LIMITED",
        `Gemini rate limit hit (free tier: 15 requests/min on gemini-2.0-flash). Waiting and retrying — if this keeps happening, try fewer questions per batch or upgrade the API key. (suggested retry in ${retryAfter}s)`,
        retryAfter,
      );
      continue;
    }
    if (response.status === 503) {
      lastError = new GeminiError("RATE_LIMITED", "Gemini is temporarily overloaded — retrying in a few seconds.");
      continue;
    }
    if (response.status === 400 && /api key|apikey|invalid key|api_key/i.test(errorText)) {
      throw new GeminiError("INVALID_KEY", "Gemini API key is missing or invalid. Check GEMINI_API_KEY on the server.");
    }
    if (response.status === 403) {
      throw new GeminiError("INVALID_KEY", "Gemini API key was rejected (403). Confirm the key has access to the Generative Language API.");
    }
    throw new GeminiError("UNKNOWN", `Gemini API error (${response.status}): ${errorText.slice(0, 200) || "no body"}`);
  }

  throw lastError ?? new GeminiError("UNKNOWN", "Gemini call failed after retries.");
}

async function runInlineGeneration(params: {
  jobId: string;
  tenantId: string;
  bankId: string;
  folderId?: string | null;
  pdfText: string;
  groups: GenerateGroup[];
  subject?: string;
  topic?: string;
  gradingMode?: "static" | "ai";
  createdBy?: any;
}) {
  const {
    jobId,
    tenantId,
    bankId,
    folderId,
    pdfText,
    groups,
    subject,
    topic,
    gradingMode = "static",
    createdBy,
  } = params;

  const result = {
    generated: 0,
    savedAsDraft: 0,
    errors: [] as string[],
    questionIds: [] as string[],
  };

  // Default difficulty for any saved question that didn't carry one back
  // from Gemini. We use the first group's difficulty as a sensible
  // fallback; if there are no groups (shouldn't happen) we use 3.
  const defaultDifficulty = groups[0]?.difficulty ?? 3;

  // Build a parallel array that maps each generated question's index to
  // the group it came from. Gemini doesn't echo back which group produced
  // a row, but its prompt asks for them in group order — so the i-th
  // question belongs to whichever group is still "spending" its count.
  // If Gemini returns more or fewer than requested, we clamp to the last
  // group rather than crash.
  const groupForIndex = (i: number): GenerateGroup => {
    let cursor = 0;
    for (const g of groups) {
      const cnt = Math.max(0, g.count || 0);
      if (i < cursor + cnt) return g;
      cursor += cnt;
    }
    return groups[groups.length - 1] || groups[0]!;
  };

  try {
    await AIGenerationJob.findOneAndUpdate({ jobId }, { status: "processing" });

    const generatedQuestions = await callGeminiAPI(
      pdfText,
      groups,
      subject,
      topic,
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

      // Per-group marking → schema fields. `penalty` is stored as a 0-1
      // fraction (Moodle convention); we convert from the absolute
      // negativeMark the teacher entered.
      const g = groupForIndex(i);
      const defaultMark = typeof g.defaultMark === "number" && g.defaultMark >= 0 ? g.defaultMark : 1;
      const negativeMark = typeof g.negativeMark === "number" && g.negativeMark >= 0 ? g.negativeMark : 0;
      const penalty = defaultMark > 0
        ? Math.max(0, Math.min(1, negativeMark / defaultMark))
        : 0;

      // Saved as DRAFT (status="draft") rather than soft-deleted
      // (isActive=false). Drafts stay visible to admins for approval —
      // students don't see them until status flips to "ready".
      const saved = await Question.create({
        tenantId,
        bankId,
        folderId: folderId || null,
        type: q.type,
        content: q.content || "Generated question",
        payload: q.payload,
        difficulty: q.difficulty || defaultDifficulty,
        bloomLevel: q.bloomLevel || null,
        subject: q.subject || subject || "General",
        topic: q.topic || topic || "General",
        subtopic: q.subtopic || null,
        tags: q.tags || [],
        media: [],
        defaultMark,
        penalty,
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

    await AIGenerationJob.findOneAndUpdate(
      { jobId },
      { status: "completed", result }
    );
  } catch (error: any) {
    // Persist the friendly typed error if available, plus its code so the
    // frontend can render a contextual hint (e.g. show a "wait and retry"
    // banner on rate limits instead of a generic red box).
    const isGemini = error instanceof GeminiError;
    await AIGenerationJob.findOneAndUpdate(
      { jobId },
      {
        status: "failed",
        error: isGemini
          ? error.message
          : (error?.message || "Unknown error"),
        result,
      }
    );
  }
}

// POST /api/questions/ai-generate
//
// Accepts a multipart form with EITHER an uploaded PDF (`pdf` field) OR a
// pasted text blob (`textContent` field) OR neither (in which case the
// generator works from `topic` alone — useful for "give me 10 MCQs about
// the French Revolution").
//
// Other body fields:
//   tenantId, bankId, folderId? — destination
//   parentFolderId? + createSubFolder=true — auto-create an "AI Drafts –
//     <date>" sub-folder under parentFolderId and use that as folderId
//   questionCount, questionTypes[], difficulty, bloomLevels[], subject,
//     topic — generation knobs
//
// Generated questions are saved with status="draft" so admins can review
// + approve before students see them.
export const aiGenerate = async (
  req: Request,
  res: Response
): Promise<void> => {
  try {
    const queue = getAIQueue();

    const {
      tenantId = "default",
      bankId = "default",
      questionCount = 10,
      questionTypes = ["MCQ"],
      difficulty = 3,
      bloomLevels = [],
      subject,
      topic,
      textContent,
      parentFolderId,
      createSubFolder,
    } = req.body;
    let { folderId } = req.body;

    // gradingMode: "static" (auto-grader against the AI-generated key) or
    // "ai" (Gemini judges each student answer at evaluation time). Persisted
    // on every saved draft so teachers can override per-question later.
    const gradingMode: "static" | "ai" =
      req.body?.gradingMode === "ai" ? "ai" : "static";

    // Resolve source text — file (PDF), pasted text, or topic-only fallback.
    let sourceText = "";
    let sourceLabel = "ai-generated";
    const file = req.file;
    if (file) {
      if (file.mimetype !== "application/pdf") {
        res.status(400).json({ message: "Only PDF files are accepted" });
        return;
      }
      try {
        const parser = new PDFParse({ data: file.buffer });
        const parsed = await parser.getText();
        await parser.destroy();
        sourceText = parsed.text || "";
        sourceLabel = file.originalname;
      } catch {
        res.status(400).json({ message: "Failed to parse PDF — file may be corrupted or scanned" });
        return;
      }
      if (!sourceText.trim() || sourceText.trim().length < 50) {
        res.status(400).json({
          message: "PDF has insufficient readable text. Scanned PDFs are not supported yet.",
        });
        return;
      }
    } else if (typeof textContent === "string" && textContent.trim().length >= 50) {
      sourceText = textContent;
      sourceLabel = "pasted-text";
    } else if (topic && typeof topic === "string" && topic.trim()) {
      // Topic-only mode — feed the topic into the prompt as the "source".
      // Quality is lower than with real source material but useful for
      // quick drills.
      sourceText = `Generate questions about the topic: ${topic}${subject ? ` (subject: ${subject})` : ""}.`;
      sourceLabel = `topic:${topic.slice(0, 60)}`;
    } else {
      res.status(400).json({
        message: "Provide a PDF (`pdf` field), pasted text (`textContent`, 50+ chars), or at least a `topic`.",
      });
      return;
    }

    // Auto-create a sub-folder for the drafts when asked. Naming format
    // sorts naturally and is unambiguous if the same parent gets multiple
    // generations on the same day.
    if (createSubFolder === "true" || createSubFolder === true) {
      if (!parentFolderId) {
        res.status(400).json({ message: "createSubFolder requires parentFolderId" });
        return;
      }
      const parent = await QuestionFolder.findById(parentFolderId);
      if (!parent) {
        res.status(404).json({ message: "Parent folder not found" });
        return;
      }
      const stamp = new Date().toISOString().replace(/[:.]/g, "-").slice(0, 16);
      const slug = `ai-drafts-${stamp.toLowerCase()}`;
      const subFolder = await QuestionFolder.create({
        name: `AI Drafts ${stamp.replace("T", " ").slice(0, 16)}`,
        description: `Auto-generated questions awaiting review (source: ${sourceLabel}).`,
        bankId: parent.bankId,
        tenantId: parent.tenantId,
        parentFolderId: parent._id,
        path: `${parent.path}/${slug}`,
        depth: parent.depth + 1,
        examTags: parent.examTags || [],
        sortOrder: 0,
        color: "#7c3aed", // violet — distinct from regular folders
        icon: "sparkles",
        createdBy: req.account?._id,
      });
      folderId = String(subFolder._id);
    }

    // === Resolve generation groups ===
    // Two body shapes are accepted:
    //   1. New: groups: [{ count, type, difficulty, bloomLevels[] }]
    //      — preferred. Each group drives one row of the prompt
    //      breakdown, supporting per-group difficulty + Bloom mix.
    //   2. Legacy flat: { questionCount, questionTypes[], difficulty,
    //      bloomLevels[] } — collapsed into a single equivalent group
    //      so old clients keep working.
    const blooms = Array.isArray(bloomLevels) ? bloomLevels : (bloomLevels ? [bloomLevels] : []);
    // Multipart serialises nested objects as JSON strings — parse if needed.
    let rawGroups: any[] = [];
    if (Array.isArray(req.body?.groups)) {
      rawGroups = req.body.groups;
    } else if (typeof req.body?.groups === "string" && req.body.groups.trim()) {
      try {
        const parsed = JSON.parse(req.body.groups);
        if (Array.isArray(parsed)) rawGroups = parsed;
      } catch { /* fall through to legacy path */ }
    }
    let groups: GenerateGroup[] = [];
    if (rawGroups.length > 0) {
      groups = rawGroups
        .map((g: any) => ({
          count: Math.max(1, Math.min(50, parseInt(g.count) || 1)),
          type: typeof g.type === "string" && (QUESTION_TYPES as readonly string[]).includes(g.type) ? g.type : "MCQ",
          difficulty: Math.max(1, Math.min(5, parseInt(g.difficulty) || 3)),
          bloomLevels: Array.isArray(g.bloomLevels) ? g.bloomLevels.filter(Boolean) : [],
        }));
      // Hard cap: total ≤ 50. Trim from the end if we go over.
      let total = 0;
      groups = groups.flatMap((g) => {
        const remaining = Math.max(0, 50 - total);
        if (remaining === 0) return [];
        const c = Math.min(g.count, remaining);
        total += c;
        return [{ ...g, count: c }];
      }).filter((g) => g.count > 0);
    } else {
      // Legacy path: split count evenly across types into a single group.
      // The prompt breakdown will collapse to one line; same behaviour as before.
      const count = Math.min(50, Math.max(1, parseInt(questionCount)));
      const types = (Array.isArray(questionTypes) ? questionTypes : [questionTypes])
        .filter((t: any): t is string => typeof t === "string" && (QUESTION_TYPES as readonly string[]).includes(t));
      const validTypes: string[] = types.length > 0 ? types : ["MCQ"];
      // Build one group per type with even distribution (last absorbs remainder).
      const per = Math.max(1, Math.floor(count / validTypes.length));
      const remainder = count - per * validTypes.length;
      groups = validTypes.map((t: string, i: number) => ({
        count: per + (i === validTypes.length - 1 ? remainder : 0),
        type: t,
        difficulty: parseInt(difficulty) || 3,
        bloomLevels: blooms,
      }));
    }
    if (groups.length === 0) {
      res.status(400).json({ message: "At least one generation group with count >= 1 is required." });
      return;
    }
    const totalCount = groups.reduce((s, g) => s + g.count, 0);

    const jobId = uuidv4();
    await AIGenerationJob.create({
      jobId,
      tenantId,
      bankId,
      folderId: folderId || null,
      status: "queued",
      pdfFileName: sourceLabel,
      pdfText: sourceText.substring(0, 50000),
      questionCount: totalCount,
      questionTypes: Array.from(new Set(groups.map((g) => g.type))),
      difficulty: groups[0]?.difficulty ?? 3,
      bloomLevels: Array.from(new Set(groups.flatMap((g) => g.bloomLevels || []))),
      subject,
      topic,
      createdBy: req.account?._id,
    });

    const runArgs = {
      jobId,
      tenantId,
      bankId,
      folderId: folderId || null,
      pdfText: sourceText,
      groups,
      subject,
      topic,
      gradingMode,
    };

    if (queue) {
      await queue.add("generate-questions", {
        ...runArgs,
        // Worker still consumes the legacy shape — keep these for backward
        // compat with the BullMQ worker until that's migrated to groups.
        questionCount: totalCount,
        questionTypes: Array.from(new Set(groups.map((g) => g.type))),
        difficulty: groups[0]?.difficulty ?? 3,
        bloomLevels: Array.from(new Set(groups.flatMap((g) => g.bloomLevels || []))),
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
        ...runArgs,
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
      folderId: folderId || null,    // frontend uses this to navigate to the drafts folder on completion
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
      folderId: job.folderId || null,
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
