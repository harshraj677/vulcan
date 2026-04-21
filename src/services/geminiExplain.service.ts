/**
 * Gemini-backed helpers for explaining/enriching questions.
 */

const GEMINI_URL = "https://generativelanguage.googleapis.com/v1beta/models/gemini-2.0-flash:generateContent";

async function callGemini(prompt: string): Promise<string> {
  const apiKey = process.env.GEMINI_API_KEY;
  if (!apiKey) throw new Error("GEMINI_API_KEY not configured");

  const response = await fetch(`${GEMINI_URL}?key=${apiKey}`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      contents: [{ parts: [{ text: prompt }] }],
      generationConfig: { temperature: 0.4, maxOutputTokens: 512 },
    }),
  });

  if (!response.ok) {
    const err = await response.text();
    throw new Error(`Gemini API error (${response.status}): ${err.slice(0, 200)}`);
  }

  const data = await response.json();
  const text: string = data?.candidates?.[0]?.content?.parts?.[0]?.text || "";
  return text.trim();
}

/**
 * Generate a detailed explanation for a question's correct answer.
 */
export async function generateExplanation(params: {
  type: string;
  content: string;
  payload: any;
  subject?: string;
  topic?: string;
}): Promise<string> {
  const { type, content, payload, subject, topic } = params;

  // Extract correct answer(s) based on type
  let correctAnswerText = "";
  switch (type) {
    case "MCQ":
    case "MSQ": {
      const correct = (payload?.options || [])
        .filter((o: any) => o.isCorrect)
        .map((o: any) => o.text);
      correctAnswerText = correct.length ? correct.join(", ") : "(not specified)";
      break;
    }
    case "TRUE_FALSE":
      correctAnswerText = payload?.correctAnswer ? "True" : "False";
      break;
    case "FILL_BLANK":
      correctAnswerText = (payload?.blanks || [])
        .map((b: any) => (b.acceptedAnswers || []).join(" / "))
        .join(" | ");
      break;
    case "NUMERICAL":
      correctAnswerText = `${payload?.correctValue ?? ""} ${payload?.unit || ""}`.trim();
      break;
    case "MATCH":
      correctAnswerText = (payload?.pairs || [])
        .map((p: any) => `${p.left} → ${p.right}`)
        .join("; ");
      break;
    case "ORDER":
      correctAnswerText = (payload?.correctOrder || []).join(" → ");
      break;
    default:
      correctAnswerText = JSON.stringify(payload).slice(0, 300);
  }

  // Strip HTML tags from content for cleaner prompt
  const cleanContent = content.replace(/<[^>]*>/g, " ").replace(/\s+/g, " ").trim();

  const prompt = `You are an expert ${subject || "subject matter"} teacher. Write a clear, step-by-step explanation of why the correct answer is correct for the following question.

${subject ? `Subject: ${subject}\n` : ""}${topic ? `Topic: ${topic}\n` : ""}Question Type: ${type}

Question:
${cleanContent}

Correct Answer(s): ${correctAnswerText}

Requirements:
- 2–5 sentences, clear and student-friendly
- Explain the reasoning or formula used
- Do not repeat the question verbatim
- Return plain text only (no markdown, no headings)`;

  return await callGemini(prompt);
}
