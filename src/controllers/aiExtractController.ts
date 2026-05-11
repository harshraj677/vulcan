import type { Request, Response } from "express";
import { QUESTION_TYPES } from "../constants/enums.js";

// AI-extract — read an existing PDF / scanned image / Word-style document
// and return the questions it CONTAINS verbatim. Differs from aiGenerate
// (which creates NEW questions on a topic): here we preserve the source's
// wording, options, and answers.
//
// Implementation: Gemini multimodal (gemini-2.5-flash) is the right tool
// for this job — it handles text PDFs AND scanned PDFs AND raw images in
// one call. No separate OCR step. PDF/image goes in as inline_data, comes
// back as a JSON array of structured questions.

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

const EXTRACT_PROMPT = `You are extracting questions from a question paper / worksheet / textbook page.

Your job: return EVERY question that appears in the source, preserving the original wording exactly. Do NOT generate new questions. Do NOT paraphrase. Do NOT add commentary.

Output schema — return a JSON ARRAY where each object has:
- type: ${QUESTION_TYPES.join(" | ")}
- content: the question text exactly as it appears (plain text or simple HTML)
- difficulty: integer 1–5 (your best guess based on cognitive load — default 3 if unsure)
- subject (optional): if the page header / context makes it obvious
- topic (optional): if the page header / context makes it obvious
- tags: array of 1–3 short tags inferred from the content
- payload: shape depends on type:
  - MCQ: { "options": [{"text": "...", "isCorrect": true|false}, ...] } — exactly 1 isCorrect, min 4 options. If the source marks an answer (✓, *, "Ans: B"), set isCorrect accordingly. If no answer is marked, set all to false.
  - MSQ: { "options": [{"text": "...", "isCorrect": true|false}, ...], "partialCredit": true } — multiple correct
  - FILL_BLANK: { "blanks": [{"acceptedAnswers": ["..."]}] } — one entry per blank in the stem
  - TRUE_FALSE: { "correctAnswer": true|false }
  - NUMERICAL: { "correctValue": number, "tolerance": 0, "unit": "..." }
  - INTEGER_TYPE: { "correctValue": integer 0–9999, "unit": "..." }
  - MATCH: { "pairs": [{"left": "...", "right": "..."}] }
  - ORDER: { "correctOrder": [...] }
  - SHORT_ANSWER: { "keywords": ["..."], "sampleAnswer": "..." }
  - ESSAY: { "minWords": 100, "maxWords": 500, "sampleAnswer": "..." }

Rules:
- If a question's answer is not given in the source, still extract the question — leave answers blank or set isCorrect:false on every option.
- If you see something that ISN'T a question (an instruction, a section header, a passage), skip it. But preserve any preamble that gives context for an immediately-following question as the question's "instructions" field.
- If the document is a CASE_STUDY (passage + sub-questions), emit one CASE_STUDY entry with payload.passage and payload.subQuestions[].
- Return ONLY the JSON array. No markdown fences. No preamble. If the document has no questions, return [].`;

async function callGeminiExtract(
  source: { kind: "file"; buffer: Buffer; mimeType: string } | { kind: "text"; text: string },
): Promise<any[]> {
  const apiKey = process.env.GEMINI_API_KEY;
  if (!apiKey) throw new Error("GEMINI_API_KEY not configured on the server.");

  // Model is env-configurable so paid keys can switch to Pro without a
  // redeploy. Defaults to 2.5-flash — the cost/quality sweet spot for
  // verbatim extraction. Set GEMINI_EXTRACT_MODEL=gemini-2.5-pro for
  // dense / noisy pages where Flash loses faithfulness.
  const model = process.env.GEMINI_EXTRACT_MODEL || "gemini-2.5-flash";

  // Two input shapes — multimodal inline_data for files, plain text for
  // already-extracted .docx/lecture-note content.
  const parts: any[] =
    source.kind === "file"
      ? [
          { inline_data: { mime_type: source.mimeType, data: source.buffer.toString("base64") } },
          { text: EXTRACT_PROMPT },
        ]
      : [
          { text: EXTRACT_PROMPT + "\n\nSOURCE TEXT:\n" + source.text.slice(0, 60000) },
        ];

  const body = {
    contents: [{ parts }],
    generationConfig: {
      temperature: 0.1, // low temp — we want faithful extraction, not creativity
      maxOutputTokens: 8192,
      responseMimeType: "application/json",
    },
  };

  // Same retry shape as aiGenerate: free-tier 429s are common.
  const MAX_ATTEMPTS = 3;
  const backoff = [0, 5000, 15000];

  for (let attempt = 0; attempt < MAX_ATTEMPTS; attempt++) {
    if (backoff[attempt]! > 0) await sleep(backoff[attempt]!);

    const response = await fetch(
      `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent?key=${apiKey}`,
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
      },
    );

    if (response.ok) {
      const data = await response.json();
      const textContent = data?.candidates?.[0]?.content?.parts?.[0]?.text || "[]";
      try {
        const parsed = JSON.parse(textContent);
        return Array.isArray(parsed) ? parsed : [parsed];
      } catch {
        throw new Error("Gemini returned a response that wasn't valid JSON. Try a clearer / shorter document.");
      }
    }

    if (response.status === 429 || response.status === 503) continue;

    const errorText = await response.text().catch(() => "");
    if (response.status === 400 && /api key|apikey|invalid key|api_key/i.test(errorText)) {
      throw new Error("Gemini API key is missing or invalid. Check GEMINI_API_KEY on the server.");
    }
    if (response.status === 403) {
      throw new Error("Gemini API key rejected (403). Confirm the key has access to the Generative Language API.");
    }
    throw new Error(`Gemini API error (${response.status}): ${errorText.slice(0, 200) || "no body"}`);
  }

  throw new Error("Gemini extraction failed after retries — try again in a moment or use a smaller file.");
}

// POST /api/questions/ai-extract
// Accepts EITHER:
//   - Multipart `file` — a PDF, PNG, JPG, or WEBP (Gemini multimodal)
//   - Body `textContent` — raw text (e.g. extracted from a .docx by the
//     client's mammoth pass that didn't match the regex parser)
// Returns: { questions: any[], errors: string[] }
export const aiExtract = async (req: Request, res: Response): Promise<void> => {
  try {
    const file = (req as any).file as Express.Multer.File | undefined;
    const textContent: string | undefined = req.body?.textContent;

    let raw: any[];
    let sourceMeta: { name: string; mimeType: string; sizeBytes: number };

    if (file) {
      const allowed = new Set([
        "application/pdf",
        "image/png",
        "image/jpeg",
        "image/jpg",
        "image/webp",
      ]);
      if (!allowed.has(file.mimetype)) {
        res.status(400).json({ message: `Unsupported file type: ${file.mimetype}. Accepts PDF, PNG, JPG, WEBP.` });
        return;
      }
      raw = await callGeminiExtract({ kind: "file", buffer: file.buffer, mimeType: file.mimetype });
      sourceMeta = { name: file.originalname, mimeType: file.mimetype, sizeBytes: file.size };
    } else if (typeof textContent === "string" && textContent.trim().length >= 30) {
      raw = await callGeminiExtract({ kind: "text", text: textContent });
      sourceMeta = { name: "text-input", mimeType: "text/plain", sizeBytes: textContent.length };
    } else {
      res.status(400).json({ message: "Provide a `file` (PDF/image) or `textContent` (≥30 chars) in the body." });
      return;
    }

    // Light client-friendly normalisation: tag each question with a row
    // index so the preview UI can show "row 1, row 2…" the same way the
    // Excel flow does, and filter out anything missing the bare minimum.
    const questions: any[] = [];
    const errors: { row: number; message: string }[] = [];

    raw.forEach((q, i) => {
      const row = i + 1;
      if (!q || typeof q !== "object") {
        errors.push({ row, message: "Skipped (not an object)" });
        return;
      }
      if (!q.type || !QUESTION_TYPES.includes(q.type)) {
        errors.push({ row, message: `Unknown type "${q.type}"` });
        return;
      }
      if (!q.content || typeof q.content !== "string" || q.content.trim().length < 3) {
        errors.push({ row, message: "Empty or too-short question text" });
        return;
      }
      questions.push({
        _row: row,
        _source: sourceMeta.name,
        type: q.type,
        instructions: q.instructions || undefined,
        content: q.content,
        difficulty: q.difficulty || 3,
        subject: q.subject || undefined,
        topic: q.topic || undefined,
        tags: Array.isArray(q.tags) ? q.tags.slice(0, 5) : [],
        payload: q.payload || {},
        explanation: q.explanation || undefined,
      });
    });

    res.json({
      questions,
      errors,
      source: sourceMeta,
      model: "gemini-2.5-flash",
    });
  } catch (err: any) {
    res.status(500).json({ message: err?.message || "AI extract failed" });
  }
};
