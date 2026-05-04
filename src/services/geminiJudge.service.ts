/**
 * Gemini-backed generic answer judge.
 *
 * Used when a question's gradingMode is "ai" — bypasses the per-type
 * deterministic evaluator and asks Gemini to compare the student's
 * answer against the teacher's answer key directly. Useful for:
 *   - Short-answer questions where synonyms / near-matches matter
 *     (e.g. "Paris" vs "Paris, France", "H2O" vs "water")
 *   - MCQ-as-text-input where students might type the option label
 *   - Numerical answers where the teacher wants partial credit for
 *     "right method, off by a bit"
 *
 * Differs from gradeFreeResponse (which uses a per-criterion rubric):
 * here we just ask "is this answer correct?" with a single 0..maxScore
 * verdict + short reasoning. Cheaper prompt, single LLM call.
 */

const GEMINI_URL =
  "https://generativelanguage.googleapis.com/v1beta/models/gemini-2.0-flash:generateContent";

export interface JudgeRequest {
  questionContent: string;        // the prompt (HTML stripped)
  questionType: string;
  // Pre-rendered "correct answer" string from the question's payload
  // (e.g. "Paris" for MCQ, "9.81 ± 0.05 m/s²" for NUMERICAL,
  // "Both true, R explains A" for ASSERTION_REASON).
  correctAnswerText: string;
  studentAnswer: string;
  maxScore: number;
  subject?: string;
  topic?: string;
  // Extra grading guidance from the teacher (e.g. "accept synonyms",
  // "must include 'photosynthesis'"). Optional.
  guidance?: string;
}

export interface JudgeResult {
  isCorrect: boolean;
  score: number;           // 0..maxScore
  feedback: string;        // 1-2 sentence justification
  confidence: number;      // 0..1
  needsReview: boolean;    // low confidence or grader explicitly flagged
}

async function callGemini(prompt: string): Promise<string> {
  const apiKey = process.env.GEMINI_API_KEY;
  if (!apiKey) throw new Error("GEMINI_API_KEY not configured");
  const response = await fetch(`${GEMINI_URL}?key=${apiKey}`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      contents: [{ parts: [{ text: prompt }] }],
      generationConfig: {
        temperature: 0.2,        // consistency over creativity for grading
        maxOutputTokens: 512,
        responseMimeType: "application/json",
      },
    }),
  });
  if (!response.ok) {
    const err = await response.text();
    throw new Error(`Gemini API error (${response.status}): ${err.slice(0, 200)}`);
  }
  const data = await response.json();
  return (data?.candidates?.[0]?.content?.parts?.[0]?.text || "").trim();
}

export async function judgeAnswer(req: JudgeRequest): Promise<JudgeResult> {
  const cleanQuestion = req.questionContent.replace(/<[^>]*>/g, " ").replace(/\s+/g, " ").trim();
  const cleanAnswer = req.studentAnswer.replace(/<[^>]*>/g, " ").replace(/\s+/g, " ").trim();
  if (!cleanAnswer) {
    return {
      isCorrect: false, score: 0,
      feedback: "No answer provided.",
      confidence: 1, needsReview: false,
    };
  }

  const prompt = `You are a fair, strict teacher grading a student's answer.

Question type: ${req.questionType.replace(/_/g, " ")}
${req.subject ? `Subject: ${req.subject}\n` : ""}${req.topic ? `Topic: ${req.topic}\n` : ""}
Question:
${cleanQuestion}

Correct answer (the answer key from the teacher):
${req.correctAnswerText}

Student's answer:
${cleanAnswer}

${req.guidance ? `Extra grading guidance: ${req.guidance}\n\n` : ""}Decide whether the student's answer is correct. Be tolerant of:
- Synonyms and equivalent phrasings (e.g. "water" ≈ "H₂O", "Paris" ≈ "Paris, France")
- Reasonable paraphrasing if the meaning is preserved
- Trivial typos that don't change the answer

Be strict on:
- Conceptual mistakes (wrong unit, wrong sign, wrong direction)
- Missing required elements that the question explicitly asked for
- Off-topic or empty-but-not-empty answers

Return STRICT JSON in exactly this shape, no commentary:
{
  "isCorrect": <true|false>,
  "score": <number 0..${req.maxScore}>,
  "feedback": "<1–2 sentences explaining your verdict>",
  "confidence": <0..1, your self-rated confidence>,
  "needsReview": <true if the answer is ambiguous or you're not sure>
}`;

  let raw = "";
  try {
    raw = await callGemini(prompt);
  } catch (err: any) {
    return {
      isCorrect: false, score: 0,
      feedback: `Auto-grading failed: ${err?.message || "unknown error"}. Manual review required.`,
      confidence: 0, needsReview: true,
    };
  }

  const cleanRaw = raw
    .replace(/^```json\s*/i, "")
    .replace(/^```\s*/i, "")
    .replace(/```\s*$/i, "")
    .trim();

  let parsed: any;
  try {
    parsed = JSON.parse(cleanRaw);
  } catch {
    return {
      isCorrect: false, score: 0,
      feedback: "Grader returned an unexpected format — manual review required.",
      confidence: 0, needsReview: true,
    };
  }

  const score = Math.max(0, Math.min(req.maxScore, Number(parsed?.score) || 0));
  const confidence = typeof parsed?.confidence === "number"
    ? Math.max(0, Math.min(1, parsed.confidence))
    : 0.5;
  const needsReview = !!parsed?.needsReview || confidence < 0.6;

  return {
    isCorrect: !!parsed?.isCorrect,
    score,
    feedback: typeof parsed?.feedback === "string" ? parsed.feedback : "",
    confidence,
    needsReview,
  };
}

/**
 * Render the question's correct answer as a single string the prompt
 * can show to Gemini. Mirrors the logic in geminiExplain.service.ts —
 * pulled out here so the judge knows what "the answer key" is for any
 * question type without coupling to that file.
 */
export function renderCorrectAnswerText(type: string, payload: any): string {
  if (!payload) return "";
  switch (type) {
    case "MCQ":
    case "MSQ": {
      const correct = (payload.options || [])
        .filter((o: any) => o.isCorrect)
        .map((o: any) => o.text);
      return correct.length ? correct.join(", ") : "(none specified)";
    }
    case "TRUE_FALSE":
      return payload.correctAnswer ? "True" : "False";
    case "FILL_BLANK":
      return (payload.blanks || [])
        .map((b: any, i: number) => `Blank ${i + 1}: ${(b.acceptedAnswers || []).join(" / ")}`)
        .join("; ");
    case "CLOZE_TEST":
      return (payload.blanks || [])
        .map((b: any) => `${b.id}: ${(b.acceptedAnswers || []).join(" / ")}`)
        .join("; ");
    case "NUMERICAL":
      return `${payload.correctValue ?? ""}${payload.tolerance ? ` ± ${payload.tolerance}` : ""}${payload.unit ? ` ${payload.unit}` : ""}`.trim();
    case "INTEGER_TYPE":
      return `${payload.correctValue ?? ""}${payload.unit ? ` ${payload.unit}` : ""}`.trim();
    case "MATCH":
      return (payload.pairs || [])
        .map((p: any) => `${p.left} → ${p.right}`)
        .join("; ");
    case "ORDER":
      return (payload.correctOrder || []).join(" → ");
    case "ASSERTION_REASON": {
      const map: Record<string, string> = {
        A: "Both A and R are true, R explains A",
        B: "Both A and R are true, R doesn't explain A",
        C: "A true, R false",
        D: "A false, R true",
        E: "Both false",
      };
      return `${payload.correctOption}: ${map[payload.correctOption] || ""}`;
    }
    case "MATH_EXPRESSION":
      return payload.correctExpression || "";
    case "CODE_TRACING":
      return payload.expectedOutput || "";
    case "SHORT_ANSWER":
    case "ESSAY":
      return payload.sampleAnswer || "(model answer not provided)";
    case "TABLE":
      return payload.sampleAnswer || "(no sample answer)";
    case "LABEL_DIAGRAM":
      return (payload.pins || []).map((p: any) => `${p.id}: ${p.label}`).join("; ");
    default:
      return JSON.stringify(payload).slice(0, 300);
  }
}
