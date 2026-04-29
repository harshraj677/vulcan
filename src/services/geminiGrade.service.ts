/**
 * Gemini-backed rubric grading for free-response answers.
 *
 * The platform's existing free-response types (ESSAY, SHORT_ANSWER,
 * CASE_STUDY sub-questions, TABLE in essay mode) historically graded
 * against keywords or a single sample answer — fragile on real exam
 * scripts. This service scores a student answer against an explicit
 * rubric: each criterion gets a 0..max score with a one-line
 * justification, plus an overall confidence so low-confidence cases
 * can be flagged for manual review.
 *
 * Returns structured JSON. The prompt is tightly constrained so we
 * can JSON-parse the response; on parse failure we fall back to a
 * graceful "needs manual review" outcome rather than throwing.
 */

const GEMINI_URL =
  "https://generativelanguage.googleapis.com/v1beta/models/gemini-2.0-flash:generateContent";

export interface RubricCriterion {
  name: string;
  weight: number;        // relative weight; sums to anything (we normalise)
  description?: string;  // optional anchor for the grader
  maxScore?: number;     // per-criterion ceiling. Defaults to 4 (typical 0–4 rubric).
}

export interface GradedCriterion {
  name: string;
  score: number;
  maxScore: number;
  weight: number;
  justification: string;
}

export interface GradeResult {
  // 0..100 weighted total
  totalScore: number;
  // 0..1 — Gemini's self-rated confidence in the grade. <0.6 should
  // route to manual review.
  confidence: number;
  perCriterion: GradedCriterion[];
  // Short overall feedback string for the student
  summary: string;
  // True if we couldn't parse Gemini's JSON or it explicitly flagged
  // the answer as ambiguous; UI should surface a "needs manual review"
  // banner.
  needsReview: boolean;
}

interface GradeRequest {
  questionContent: string;        // the prompt text (HTML stripped)
  questionType: string;           // ESSAY / SHORT_ANSWER / etc.
  studentAnswer: string;
  rubric: RubricCriterion[];
  sampleAnswer?: string;          // model answer for grader reference
  subject?: string;
  topic?: string;
  minWords?: number;
  maxWords?: number;
}

async function callGemini(prompt: string, opts: { maxTokens?: number } = {}): Promise<string> {
  const apiKey = process.env.GEMINI_API_KEY;
  if (!apiKey) throw new Error("GEMINI_API_KEY not configured");

  const response = await fetch(`${GEMINI_URL}?key=${apiKey}`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      contents: [{ parts: [{ text: prompt }] }],
      // Lower temp for grading — we want consistent scores, not creative ones.
      generationConfig: {
        temperature: 0.2,
        maxOutputTokens: opts.maxTokens ?? 1024,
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

export async function gradeFreeResponse(req: GradeRequest): Promise<GradeResult> {
  const {
    questionContent,
    questionType,
    studentAnswer,
    rubric,
    sampleAnswer,
    subject,
    topic,
    minWords,
    maxWords,
  } = req;

  const cleanContent = questionContent.replace(/<[^>]*>/g, " ").replace(/\s+/g, " ").trim();
  const cleanAnswer = studentAnswer.replace(/<[^>]*>/g, " ").replace(/\s+/g, " ").trim();
  const wordCount = cleanAnswer.split(/\s+/).filter(Boolean).length;

  // Default each criterion to a 0..4 scale if not specified
  const normalisedRubric = rubric.map((c) => ({
    ...c,
    maxScore: c.maxScore ?? 4,
    weight: typeof c.weight === "number" && c.weight > 0 ? c.weight : 1,
  }));
  const totalWeight = normalisedRubric.reduce((s, c) => s + c.weight, 0) || 1;

  const rubricText = normalisedRubric
    .map(
      (c, i) =>
        `${i + 1}. "${c.name}" (max ${c.maxScore}, weight ${c.weight}/${totalWeight})${
          c.description ? `: ${c.description}` : ""
        }`
    )
    .join("\n");

  const prompt = `You are a strict but fair teacher grading a ${questionType.toLowerCase().replace(/_/g, " ")} response${
    subject ? ` in ${subject}` : ""
  }${topic ? ` (${topic})` : ""}.

Question:
${cleanContent}

${sampleAnswer ? `Reference answer (do NOT penalise the student for using different but correct phrasing):\n${sampleAnswer}\n\n` : ""}Rubric (score each criterion separately on the scale shown):
${rubricText}

Student's answer (${wordCount} words${
    minWords || maxWords
      ? `, expected ${minWords ?? "?"}–${maxWords ?? "?"} words`
      : ""
  }):
${cleanAnswer}

Return STRICT JSON in this exact shape, no commentary:
{
  "perCriterion": [
    { "name": "<criterion name>", "score": <0..maxScore>, "maxScore": <maxScore>, "justification": "<one sentence why this score>" }
  ],
  "summary": "<1–2 sentences of overall feedback to the student>",
  "confidence": <0..1, your self-rated confidence in this grade>,
  "needsReview": <true if the answer is off-topic, plagiarised-looking, or so ambiguous a teacher should review>
}`;

  let raw = "";
  try {
    raw = await callGemini(prompt, { maxTokens: 1024 });
  } catch (err: any) {
    return {
      totalScore: 0,
      confidence: 0,
      perCriterion: normalisedRubric.map((c) => ({
        name: c.name,
        score: 0,
        maxScore: c.maxScore ?? 4,
        weight: c.weight,
        justification: "Grader unavailable — manual review required.",
      })),
      summary: `Automatic grading failed: ${err?.message || "unknown error"}. Please review manually.`,
      needsReview: true,
    };
  }

  // Try to parse structured JSON. Gemini occasionally wraps in code fences
  // even with responseMimeType set, so strip those defensively.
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
      totalScore: 0,
      confidence: 0,
      perCriterion: normalisedRubric.map((c) => ({
        name: c.name,
        score: 0,
        maxScore: c.maxScore ?? 4,
        weight: c.weight,
        justification: "Could not parse grader response — manual review required.",
      })),
      summary: "The grader returned an unexpected format. Please review manually.",
      needsReview: true,
    };
  }

  // Reconcile parsed scores with the original rubric — keep the order/weights
  // the user defined; pull score+justification from whichever entry the
  // grader returned for that name (case-insensitive).
  const byName = new Map<string, any>();
  for (const c of parsed?.perCriterion || []) {
    if (c?.name) byName.set(String(c.name).toLowerCase().trim(), c);
  }

  let weightedTotal = 0;
  let weightedMax = 0;
  const perCriterion: GradedCriterion[] = normalisedRubric.map((c) => {
    const got = byName.get(c.name.toLowerCase().trim());
    const max = c.maxScore ?? 4;
    const rawScore = typeof got?.score === "number" ? got.score : 0;
    const score = Math.max(0, Math.min(max, rawScore));
    weightedTotal += (score / max) * c.weight;
    weightedMax += c.weight;
    return {
      name: c.name,
      score,
      maxScore: max,
      weight: c.weight,
      justification: typeof got?.justification === "string" ? got.justification : "No justification returned.",
    };
  });

  const totalScore = weightedMax > 0 ? Math.round((weightedTotal / weightedMax) * 100) : 0;
  const confidence = typeof parsed?.confidence === "number"
    ? Math.max(0, Math.min(1, parsed.confidence))
    : 0.5;
  const needsReview = !!parsed?.needsReview || confidence < 0.6;

  return {
    totalScore,
    confidence,
    perCriterion,
    summary: typeof parsed?.summary === "string" ? parsed.summary : "",
    needsReview,
  };
}
