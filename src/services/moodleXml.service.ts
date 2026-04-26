import { XMLParser } from "fast-xml-parser";

/**
 * Converts a Moodle XML question bank file into our Jignasa question schema.
 *
 * Moodle XML format spec: https://docs.moodle.org/en/Moodle_XML_format
 * Supported Moodle types → Jignasa types:
 *   multichoice → MCQ or MSQ (based on "single" attribute)
 *   truefalse → TRUE_FALSE
 *   shortanswer → SHORT_ANSWER
 *   numerical → NUMERICAL
 *   matching → MATCH
 *   essay → ESSAY
 *   description → skipped (not a real question)
 */

type MoodleQuestion = any;

interface ParsedResult {
  total: number;
  parsed: any[];
  skipped: { index: number; reason: string }[];
}

const parser = new XMLParser({
  ignoreAttributes: false,
  attributeNamePrefix: "@_",
  textNodeName: "#text",
  parseAttributeValue: true,
  trimValues: true,
});

/**
 * Extract plain text from a Moodle <text> or CDATA node.
 */
function getText(node: any): string {
  if (!node) return "";
  if (typeof node === "string") return node;
  if (typeof node === "number") return String(node);
  if (node.text !== undefined) return getText(node.text);
  if (node["#text"] !== undefined) return String(node["#text"]);
  if (Array.isArray(node)) return node.map(getText).join("\n");
  return "";
}

/**
 * Map a single Moodle question to Jignasa schema.
 * Returns null if the type is unsupported or skipped.
 */
function mapQuestion(q: MoodleQuestion): any | null {
  const type = q["@_type"];
  if (!type || type === "category" || type === "description") return null;

  const name = getText(q.name);
  const content = getText(q.questiontext);
  const idnumber = getText(q.idnumber);
  const defaultGrade = parseFloat(q.defaultgrade || "1");
  const penalty = parseFloat(q.penalty || "0");

  // Map Moodle answers array (normalized — Moodle may return a single object or array)
  const answersRaw = q.answer;
  const answers = Array.isArray(answersRaw) ? answersRaw : answersRaw ? [answersRaw] : [];

  switch (type) {
    case "multichoice": {
      const single = q.single === "true" || q.single === true;
      const options = answers.map((a: any) => ({
        text: getText(a),
        isCorrect: parseFloat(a["@_fraction"] || "0") > 0,
      }));
      const correctCount = options.filter((o) => o.isCorrect).length;
      // If single=true OR exactly 1 correct → MCQ, else MSQ
      const jignasaType = single && correctCount === 1 ? "MCQ" : correctCount > 1 ? "MSQ" : "MCQ";
      const payload = jignasaType === "MSQ"
        ? { options, partialCredit: true }
        : { options };
      return {
        type: jignasaType,
        content,
        difficulty: 3,
        subject: "Imported",
        topic: name || "Moodle Import",
        payload,
        defaultMark: defaultGrade,
        penalty: Math.min(1, Math.max(0, penalty)),
        idNumber: idnumber || undefined,
        source: "JSON_IMPORT",
      };
    }

    case "truefalse": {
      // Moodle truefalse: the correct answer has fraction=1
      const trueAnswer = answers.find((a: any) => getText(a).toLowerCase() === "true");
      const correctAnswer = trueAnswer ? parseFloat(trueAnswer["@_fraction"] || "0") > 0 : true;
      return {
        type: "TRUE_FALSE",
        content,
        difficulty: 2,
        subject: "Imported",
        topic: name || "Moodle Import",
        payload: { correctAnswer, explanation: "" },
        defaultMark: defaultGrade,
        idNumber: idnumber || undefined,
        source: "JSON_IMPORT",
      };
    }

    case "shortanswer": {
      const keywords = answers
        .filter((a: any) => parseFloat(a["@_fraction"] || "0") > 0)
        .map((a: any) => getText(a));
      return {
        type: "SHORT_ANSWER",
        content,
        difficulty: 3,
        subject: "Imported",
        topic: name || "Moodle Import",
        payload: { keywords, sampleAnswer: keywords[0] || "" },
        defaultMark: defaultGrade,
        idNumber: idnumber || undefined,
        source: "JSON_IMPORT",
      };
    }

    case "numerical": {
      // Moodle numerical answer: <answer fraction="100"><text>42</text><tolerance>0.01</tolerance></answer>
      const first = answers[0];
      if (!first) return null;
      const correctValue = parseFloat(getText(first));
      const tolerance = parseFloat(getText(first.tolerance) || "0");
      return {
        type: "NUMERICAL",
        content,
        difficulty: 3,
        subject: "Imported",
        topic: name || "Moodle Import",
        payload: { correctValue, tolerance, unit: "" },
        defaultMark: defaultGrade,
        idNumber: idnumber || undefined,
        source: "JSON_IMPORT",
      };
    }

    case "matching": {
      // Moodle matching: <subquestion><text>question</text><answer><text>match</text></answer></subquestion>
      const subsRaw = q.subquestion;
      const subs = Array.isArray(subsRaw) ? subsRaw : subsRaw ? [subsRaw] : [];
      const pairs = subs
        .map((s: any) => ({ left: getText(s), right: getText(s.answer) }))
        .filter((p: any) => p.left && p.right);
      if (pairs.length < 2) return null;
      return {
        type: "MATCH",
        content,
        difficulty: 3,
        subject: "Imported",
        topic: name || "Moodle Import",
        payload: { pairs },
        defaultMark: defaultGrade,
        idNumber: idnumber || undefined,
        source: "JSON_IMPORT",
      };
    }

    case "essay": {
      return {
        type: "ESSAY",
        content,
        difficulty: 4,
        subject: "Imported",
        topic: name || "Moodle Import",
        payload: { maxWords: 500, minWords: 50, sampleAnswer: "", rubricCriteria: [] },
        defaultMark: defaultGrade,
        idNumber: idnumber || undefined,
        source: "JSON_IMPORT",
      };
    }

    default:
      return null;
  }
}

/**
 * Parse a Moodle XML file into an array of Jignasa questions.
 */
export function parseMoodleXml(xmlContent: string): ParsedResult {
  const obj = parser.parse(xmlContent);
  const questions = obj.quiz?.question;
  const rawQuestions: MoodleQuestion[] = Array.isArray(questions) ? questions : questions ? [questions] : [];

  const parsed: any[] = [];
  const skipped: { index: number; reason: string }[] = [];

  for (let i = 0; i < rawQuestions.length; i++) {
    try {
      const mapped = mapQuestion(rawQuestions[i]);
      if (mapped) {
        parsed.push(mapped);
      } else {
        skipped.push({
          index: i,
          reason: `Unsupported Moodle type: "${rawQuestions[i]?.["@_type"] || "unknown"}"`,
        });
      }
    } catch (err: any) {
      skipped.push({ index: i, reason: err.message || "Parse error" });
    }
  }

  return {
    total: rawQuestions.length,
    parsed,
    skipped,
  };
}
