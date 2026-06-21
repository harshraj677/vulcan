import type { Request, Response } from "express";
import { Question } from "../models/Question.js";
import { QuestionFolder } from "../models/QuestionFolder.js";
import { QuestionVersion } from "../models/QuestionVersion.js";
import { Test } from "../models/Test.js";
import { TestAttempt } from "../models/TestAttempt.js";
import { TestResponse } from "../models/TestResponse.js";
import { validatePayload, validateCaseStudyMarksCap } from "../services/question.service.js";
import { dedupeQuestionBatch } from "../services/dedup.service.js";
import { generateQuestionIdNumber } from "../services/questionId.service.js";
import { generateExplanation } from "../services/geminiExplain.service.js";
import { gradeFreeResponse } from "../services/geminiGrade.service.js";
import { evaluateAnswer } from "../services/evaluate.service.js";
import { softDeleteQuestion } from "../services/softDelete.service.js";
import { parseMoodleXml } from "../services/moodleXml.service.js";
import { QUESTION_TYPES, DIFFICULTY_LEVELS, BLOOM_LEVELS } from "../constants/enums.js";

// ========== #Q03: POST /api/questions ==========

export const createQuestion = async (
  req: Request,
  res: Response
): Promise<void> => {
  try {
    const {
      tenantId,
      bankId,
      folderId,
      type,
      content,
      payload,
      difficulty,
      bloomLevel,
      subject,
      topic,
      subtopic,
      tags,
      source,
      // Moodle-inspired fields
      defaultMark,
      penalty,
      hints,
      generalFeedback,
      correctFeedback,
      incorrectFeedback,
      partiallyCorrectFeedback,
      explanation,
      status,
      idNumber,
      gradingMode,
      instructions,
    } = req.body;

    // Validate question type
    if (!type || !QUESTION_TYPES.includes(type)) {
      res.status(400).json({ message: `Invalid question type. Must be one of: ${QUESTION_TYPES.join(", ")}` });
      return;
    }

    // Validate difficulty
    if (!difficulty || !DIFFICULTY_LEVELS.includes(difficulty)) {
      res.status(400).json({ message: "Difficulty must be between 1 and 5" });
      return;
    }

    // Validate bloom level if provided
    if (bloomLevel && !BLOOM_LEVELS.includes(bloomLevel)) {
      res.status(400).json({ message: `Invalid Bloom level. Must be one of: ${BLOOM_LEVELS.join(", ")}` });
      return;
    }

    // Validate payload using the service
    const payloadError = validatePayload(type, payload);
    if (payloadError) {
      res.status(400).json({ message: `Payload validation failed: ${payloadError}` });
      return;
    }

    // Case study: sum of non-bonus sub-question marks must not exceed the
    // parent question's defaultMark. Caps enforced server-side so the rule
    // survives any client that bypasses the editor (bulk import, API calls).
    if (type === "CASE_STUDY") {
      const capError = validateCaseStudyMarksCap(
        typeof defaultMark === "number" ? defaultMark : 1,
        Array.isArray(payload?.subQuestions) ? payload.subQuestions : [],
      );
      if (capError) {
        res.status(400).json({ message: capError });
        return;
      }
    }

    // Validate Moodle-inspired fields
    if (penalty !== undefined && (penalty < 0 || penalty > 1)) {
      res.status(400).json({ message: "Penalty must be between 0 and 1" });
      return;
    }
    if (defaultMark !== undefined && defaultMark < 0) {
      res.status(400).json({ message: "Default mark must be >= 0" });
      return;
    }
    if (status && !["draft", "ready", "hidden"].includes(status)) {
      res.status(400).json({ message: "Status must be draft, ready, or hidden" });
      return;
    }
    if (hints && Array.isArray(hints)) {
      for (let i = 0; i < hints.length; i++) {
        const h = hints[i];
        if (!h.text || typeof h.text !== "string") {
          res.status(400).json({ message: `Hint ${i + 1} must have text` });
          return;
        }
        if (typeof h.penalty !== "number" || h.penalty < 0 || h.penalty > 1) {
          res.status(400).json({ message: `Hint ${i + 1} penalty must be 0-1` });
          return;
        }
        if (typeof h.shownAfterAttempt !== "number" || h.shownAfterAttempt < 1) {
          res.status(400).json({ message: `Hint ${i + 1} shownAfterAttempt must be >= 1` });
          return;
        }
      }
    }

    // Handle media from uploaded files
    const media: any[] = [];
    if (req.files && Array.isArray(req.files)) {
      for (const file of req.files) {
        const mediaType = file.mimetype.startsWith("image/")
          ? "image"
          : file.mimetype.startsWith("audio/")
          ? "audio"
          : "video";

        media.push({
          url: `/uploads/questions/${file.filename || file.originalname}`,
          type: mediaType,
          altText: "",
          sizeBytes: file.size,
        });
      }
    }

    // Auto-generate idNumber from folder hierarchy if user didn't supply one
    const finalIdNumber = idNumber && idNumber.trim()
      ? idNumber.trim()
      : await generateQuestionIdNumber(tenantId || "default", folderId);

    const question = await Question.create({
      tenantId,
      bankId,
      folderId: folderId || null,
      type,
      instructions: typeof instructions === "string" ? instructions : "",
      content,
      payload,
      difficulty,
      bloomLevel: bloomLevel || null,
      subject,
      topic,
      subtopic: subtopic || null,
      tags: tags || [],
      media,
      source: source || "MANUAL",
      isActive: true,
      version: 1,
      // Moodle-inspired fields
      defaultMark: defaultMark !== undefined ? defaultMark : 1,
      penalty: penalty !== undefined ? penalty : 0,
      hints: hints || [],
      generalFeedback: generalFeedback || "",
      correctFeedback: correctFeedback || "",
      incorrectFeedback: incorrectFeedback || "",
      partiallyCorrectFeedback: partiallyCorrectFeedback || "",
      explanation: explanation || "",
      status: status || "ready",
      gradingMode: gradingMode === "ai" ? "ai" : "static",
      idNumber: finalIdNumber,
      createdBy: req.account?._id,
    });

    res.status(201).json({
      message: "Question created successfully",
      question,
    });
  } catch (error: any) {
    console.error("❌ Error creating question:", error);
    res.status(500).json({ message: error.message || "Failed to create question" });
  }
};

// ========== #Q04: GET /api/questions (list with filters) ==========

export const getQuestions = async (
  req: Request,
  res: Response
): Promise<void> => {
  try {
    const {
      tenantId,
      bankId,
      subject,
      topic,
      difficulty,
      type,
      search,
      isActive,
      page = "1",
      limit = "20",
    } = req.query;

    const filter: Record<string, any> = {};

    if (tenantId) filter.tenantId = tenantId;
    if (bankId) filter.bankId = bankId;
    if (subject) filter.subject = subject;
    if (topic) filter.topic = topic;
    if (difficulty) filter.difficulty = Number(difficulty);
    if (type) filter.type = type;
    if (isActive !== undefined) filter.isActive = isActive === "true";

    if (search) {
      filter.$or = [
        { content: { $regex: search, $options: "i" } },
        { subject: { $regex: search, $options: "i" } },
        { topic: { $regex: search, $options: "i" } },
        { tags: { $in: [new RegExp(search as string, "i")] } },
      ];
    }

    const pageNum = Math.max(1, parseInt(page as string));
    const limitNum = Math.min(100, Math.max(1, parseInt(limit as string)));
    const skip = (pageNum - 1) * limitNum;

    const [questions, total] = await Promise.all([
      Question.find(filter)
        .sort({ createdAt: -1 })
        .skip(skip)
        .limit(limitNum)
        .populate("createdBy", "name email")
        .lean(),
      Question.countDocuments(filter),
    ]);

    res.status(200).json({
      questions,
      pagination: {
        page: pageNum,
        limit: limitNum,
        total,
        totalPages: Math.ceil(total / limitNum),
      },
    });
  } catch (error: any) {
    console.error("❌ Error fetching questions:", error);
    res.status(500).json({ message: error.message || "Failed to fetch questions" });
  }
};

// ========== #Q04: GET /api/questions/:id ==========

export const getQuestionById = async (
  req: Request,
  res: Response
): Promise<void> => {
  try {
    const { id } = req.params;

    const question = await Question.findById(id)
      .populate("createdBy", "name email")
      .populate("updatedBy", "name email");

    if (!question) {
      res.status(404).json({ message: "Question not found" });
      return;
    }

    res.status(200).json({ question });
  } catch (error: any) {
    console.error("❌ Error fetching question:", error);
    res.status(500).json({ message: error.message || "Failed to fetch question" });
  }
};

// ========== PUT /api/questions/:id (update + version history) ==========

export const updateQuestion = async (
  req: Request,
  res: Response
): Promise<void> => {
  try {
    const { id } = req.params;
    const updates = req.body;

    const question = await Question.findById(id);
    if (!question) {
      res.status(404).json({ message: "Question not found" });
      return;
    }

    // If type or payload changed, validate
    const newType = updates.type || question.type;
    const newPayload = updates.payload || question.payload;
    if (updates.type || updates.payload) {
      const payloadError = validatePayload(newType, newPayload);
      if (payloadError) {
        res.status(400).json({ message: `Payload validation failed: ${payloadError}` });
        return;
      }
    }
    // Re-check the case-study marks cap whenever the parent's marks or the
    // sub-question array could have moved. Use whichever's been updated,
    // falling back to the saved values.
    if (newType === "CASE_STUDY") {
      const newDefaultMark = typeof updates.defaultMark === "number"
        ? updates.defaultMark
        : (typeof question.defaultMark === "number" ? question.defaultMark : 1);
      const capError = validateCaseStudyMarksCap(
        newDefaultMark,
        Array.isArray(newPayload?.subQuestions) ? newPayload.subQuestions : [],
      );
      if (capError) {
        res.status(400).json({ message: capError });
        return;
      }
    }

    // Save current state as a version snapshot
    await QuestionVersion.create({
      questionId: question._id,
      version: question.version,
      type: question.type,
      content: question.content,
      payload: question.payload,
      difficulty: question.difficulty,
      bloomLevel: question.bloomLevel,
      subject: question.subject,
      topic: question.topic,
      subtopic: question.subtopic,
      tags: question.tags,
      media: question.media,
      editedBy: req.account?._id,
      editReason: updates.editReason || null,
    });

    // Apply updates
    const allowedFields = [
      "type", "instructions", "content", "payload", "difficulty", "bloomLevel",
      "subject", "topic", "subtopic", "tags", "isActive",
      "folderId", // allow moving questions between folders
      // Moodle-inspired
      "defaultMark", "penalty", "hints",
      "generalFeedback", "correctFeedback", "incorrectFeedback", "partiallyCorrectFeedback",
      "explanation",
      "status", "idNumber", "gradingMode",
    ];
    for (const field of allowedFields) {
      if (updates[field] !== undefined) {
        (question as any)[field] = updates[field];
      }
    }
    question.version += 1;
    question.updatedBy = req.account?._id;

    await question.save();

    res.status(200).json({
      message: "Question updated successfully",
      question,
    });
  } catch (error: any) {
    console.error("❌ Error updating question:", error);
    res.status(500).json({ message: error.message || "Failed to update question" });
  }
};

// ========== DELETE /api/questions/:id ==========

// Soft-delete a question — moves it to the recycle bin where it sits
// until restored or auto-purged (default 30 days). The legacy
// isActive=false path is gone; deletedAt is the source of truth now.
export const deleteQuestion = async (
  req: Request,
  res: Response
): Promise<void> => {
  try {
    const { id } = req.params;
    if (!id) {
      res.status(400).json({ message: "Question id is required" });
      return;
    }

    // 🔒 Referential integrity: don't silently orphan a question that a live
    // test or an in-progress attempt depends on. Pass force=true to override.
    const force = req.body?.force === true || req.query?.force === "true";
    if (!force) {
      const usedInTests = await Test.countDocuments({
        deletedAt: null,
        status: { $in: ["published", "ready"] },
        "sections.questions.questionId": id,
      });
      const inLiveAttempts = await TestResponse.countDocuments({
        questionId: id,
        deletedAt: null,
      }).then(async (cnt) =>
        cnt === 0
          ? 0
          : TestResponse.countDocuments({
              questionId: id,
              deletedAt: null,
              attemptId: {
                $in: (
                  await TestAttempt.find({ status: "in_progress", deletedAt: null })
                    .select("_id")
                    .lean()
                ).map((a) => a._id),
              },
            })
      );
      if (usedInTests > 0 || inLiveAttempts > 0) {
        res.status(409).json({
          message: `Cannot delete: this question is used in ${usedInTests} live test(s)${inLiveAttempts ? ` and ${inLiveAttempts} in-progress attempt(s)` : ""}. Remove it from those tests first, or pass force=true.`,
          usedInTests,
          inLiveAttempts,
        });
        return;
      }
    }

    const result = await softDeleteQuestion(id, {
      tenantId: (req.account as any)?.tenantId || "default",
      actorId: req.account?._id as any,
      actorName: (req.account as any)?.name,
    }, req.body?.reason);
    res.status(200).json({ message: "Question moved to recycle bin", ...result });
  } catch (error: any) {
    if (/not found|already deleted/i.test(error?.message || "")) {
      res.status(404).json({ message: error.message });
      return;
    }
    console.error("❌ Error deleting question:", error);
    res.status(500).json({ message: error.message || "Failed to delete question" });
  }
};

// ========== GET /api/questions/:id/versions ==========

export const getQuestionVersions = async (
  req: Request,
  res: Response
): Promise<void> => {
  try {
    const { id } = req.params;

    const versions = await QuestionVersion.find({ questionId: id })
      .sort({ version: -1 })
      .populate("editedBy", "name email")
      .lean();

    res.status(200).json({ versions });
  } catch (error: any) {
    console.error("❌ Error fetching versions:", error);
    res.status(500).json({ message: error.message || "Failed to fetch versions" });
  }
};

// ========== #Q12: POST /api/questions/bulk-import ==========
//
// Body shape:
//   {
//     tenantId:  string                 — multi-tenant key (default "default")
//     bankId:    string                 — destination bank
//     folderId?: string                 — destination folder (else bank root)
//     status?:   "draft" | "ready"      — default "draft"
//     dryRun?:   boolean                — only validate, don't insert
//     questions: Array<{
//       type:        string             — MCQ / TRUE_FALSE / FILL_BLANK / NUMERICAL / …
//       content:     string             — HTML stem
//       payload:     object             — type-specific
//       difficulty:  1..5
//       defaultMark?: number            — multiple of 0.5, default 1
//       subject:     string
//       topic:       string
//       subtopic?:   string
//       instructions?: string           — student-facing prompt above the stem
//       explanation?: string            — shown after attempt
//       tags?:       string[] | string  — array OR ; / , -separated string
//       bloomLevel?: string
//       source?:     string             — provenance label, default JSON_IMPORT
//     }>
//   }
//
// Frontend importers (Excel parser, Paste parser, AI fallback) all
// produce questions in this shape, so they share the same endpoint.
// The server normalises tags / defaultMark / instructions before
// passing rows to Mongo so any of the three sources behaves
// identically server-side.
export const bulkImportQuestions = async (
  req: Request,
  res: Response
): Promise<void> => {
  try {
    const { tenantId, bankId, folderId, questions: questionsData, dryRun, status } = req.body;

    if (!bankId) {
      res.status(400).json({ message: "bankId is required" });
      return;
    }

    if (!Array.isArray(questionsData) || questionsData.length === 0) {
      res.status(400).json({ message: "Questions array is required and must not be empty" });
      return;
    }
    const importStatus: "draft" | "ready" =
      status === "ready" ? "ready" : "draft";

    const results = {
      total: questionsData.length,
      valid: 0,
      invalid: 0,
      errors: [] as { index: number; error: string }[],
      created: [] as any[],
      duplicates: [] as { index: number; duplicateType: string; duplicateOf: string | null }[],
    };
    const INSERT_CHUNK_SIZE = 200;

    const validQuestions: any[] = [];

    for (let i = 0; i < questionsData.length; i++) {
      const q = questionsData[i];
      const type = typeof q?.type === "string" ? q.type.trim().toUpperCase() : q?.type;
      const content = typeof q?.content === "string" ? q.content.trim() : "";
      const subject = typeof q?.subject === "string" ? q.subject.trim() : "";
      const topic = typeof q?.topic === "string" ? q.topic.trim() : "";
      const difficulty = Number(q?.difficulty);

      // Basic field check — error messages mirror the wording the
      // frontend's row-level UI uses so a row that fails server-side
      // validation reads identically to the same row failing in the
      // client preview pane.
      if (!type || !QUESTION_TYPES.includes(type)) {
        results.invalid++;
        results.errors.push({ index: i, error: `Type "${q?.type ?? "(empty)"}" is not a recognised question type` });
        continue;
      }
      if (!content) {
        results.invalid++;
        results.errors.push({ index: i, error: "Question text is empty" });
        continue;
      }
      if (!DIFFICULTY_LEVELS.includes(difficulty as any)) {
        results.invalid++;
        results.errors.push({ index: i, error: `Difficulty ${q?.difficulty ?? "(empty)"} is outside 1–5` });
        continue;
      }
      if (!subject || !topic) {
        results.invalid++;
        results.errors.push({
          index: i,
          error: !subject && !topic
            ? "Subject and Topic are both empty"
            : !subject
              ? "Subject is empty"
              : "Topic is empty",
        });
        continue;
      }

      // Validate payload
      const payloadError = validatePayload(type as any, q.payload);
      if (payloadError) {
        results.invalid++;
        results.errors.push({ index: i, error: payloadError });
        continue;
      }

      results.valid++;
      validQuestions.push({
        _rowIndex: i,
        tenantId,
        bankId,
        folderId: folderId || null,
        type,
        // Per-row instructions field. Excel/Paste importers fill this
        // with the type-default ("Choose the correct option" etc.); a
        // teacher who wants a custom instruction can edit it after
        // import. Falls back to empty string for legacy clients.
        instructions: typeof q?.instructions === "string" ? q.instructions : "",
        content,
        payload: q.payload,
        difficulty,
        bloomLevel: q.bloomLevel || null,
        subject,
        topic,
        subtopic: typeof q?.subtopic === "string" && q.subtopic.trim() ? q.subtopic.trim() : null,
        // Tags can arrive as an array (already split by the importers)
        // or as a semicolon/comma string (from a CSV path). Normalise
        // here so Mongo always sees an array of trimmed non-empty
        // strings.
        tags: Array.isArray(q.tags)
          ? q.tags.map((t: any) => (typeof t === "string" ? t.trim() : "")).filter((t: string) => t.length > 0)
          : (typeof q.tags === "string"
              ? q.tags.split(/[;,]/).map((t: string) => t.trim()).filter(Boolean)
              : []),
        // Per-row marks — multiple of 0.5 (validated by the marks
        // schema check below). Default 1 to match the manual create
        // path's default.
        defaultMark: (() => {
          const m = Number(q?.defaultMark);
          if (!Number.isFinite(m) || m < 0) return 1;
          return Math.round(m * 2) / 2;
        })(),
        media: [],
        source: q.source || "JSON_IMPORT",
        isActive: true,
        status: importStatus,
        explanation: typeof q?.explanation === "string" ? q.explanation : "",
        version: 1,
        createdBy: req.account?._id,
      });
    }

    // Enrich valid questions with dedup fields (normalized, contentHash, canonical_question).
    // Two bulk DB queries cover the whole batch — no per-row round trips.
    if (validQuestions.length > 0) {
      const dedupResults = await dedupeQuestionBatch(validQuestions, tenantId);
      for (let i = 0; i < validQuestions.length; i++) {
        const { question: enriched, dedup } = dedupResults[i]!;
        validQuestions[i] = {
          ...validQuestions[i],
          normalized: enriched.normalized,
          contentHash: enriched.contentHash,
          canonical_question: enriched.canonical_question,
        };
        if (dedup.isDuplicate) {
          results.duplicates.push({
            index: validQuestions[i]._rowIndex,
            duplicateType: dedup.duplicateType!,
            duplicateOf: dedup.duplicateOf,
          });
          if (dedup.duplicateOf) {
            validQuestions[i].duplicateOf = dedup.duplicateOf;
          }
        }
      }
    }

    // If dry run, return validation results without writing to DB
    if (dryRun === true || dryRun === "true") {
      res.status(200).json({
        message: "Dry run complete — no questions were saved",
        ...results,
      });
      return;
    }

    // Insert valid questions in chunks for better performance while preserving partial success behavior.
    if (validQuestions.length > 0) {
      for (let start = 0; start < validQuestions.length; start += INSERT_CHUNK_SIZE) {
        const chunk = validQuestions.slice(start, start + INSERT_CHUNK_SIZE);
        const docs = chunk.map(({ _rowIndex, ...doc }) => doc);

        try {
          const created = await Question.insertMany(docs, { ordered: false });
          results.created.push(...created);
        } catch (err: any) {
          const insertedDocs = Array.isArray(err?.insertedDocs) ? err.insertedDocs : [];
          if (insertedDocs.length > 0) {
            results.created.push(...insertedDocs);
          }

          const failedInChunk = new Set<number>();

          if (Array.isArray(err?.writeErrors)) {
            for (const writeError of err.writeErrors) {
              const chunkIndex = Number(writeError?.index);
              if (!Number.isInteger(chunkIndex) || chunkIndex < 0 || chunkIndex >= chunk.length || failedInChunk.has(chunkIndex)) {
                continue;
              }

              failedInChunk.add(chunkIndex);
              results.invalid++;
              results.valid--;
              results.errors.push({
                index: chunk[chunkIndex]._rowIndex,
                error: writeError?.errmsg || writeError?.message || "Failed to save question",
              });
            }
          }

          if (err?.errors && typeof err.errors === "object") {
            for (const [key, value] of Object.entries(err.errors)) {
              const chunkIndex = Number(key);
              if (!Number.isInteger(chunkIndex) || chunkIndex < 0 || chunkIndex >= chunk.length || failedInChunk.has(chunkIndex)) {
                continue;
              }

              failedInChunk.add(chunkIndex);
              results.invalid++;
              results.valid--;
              results.errors.push({
                index: chunk[chunkIndex]._rowIndex,
                error: (value as any)?.message || "Failed to save question",
              });
            }
          }

          // If some failures were not index-addressable from the driver error, fill them generically.
          const expectedFailed = Math.max(0, chunk.length - insertedDocs.length);
          let missingFailures = Math.max(0, expectedFailed - failedInChunk.size);
          if (missingFailures > 0) {
            for (let i = 0; i < chunk.length && missingFailures > 0; i++) {
              if (failedInChunk.has(i)) continue;
              failedInChunk.add(i);
              missingFailures--;
              results.invalid++;
              results.valid--;
              results.errors.push({
                index: chunk[i]._rowIndex,
                error: err?.message || "Failed to save question",
              });
            }
          }
        }
      }
    }

    res.status(201).json({
      message: `Imported ${results.valid} questions (${results.invalid} invalid)`,
      ...results,
    });
  } catch (error: any) {
    console.error("❌ Error in bulk import:", error);
    res.status(500).json({ message: error.message || "Failed to bulk import questions" });
  }
};

// ========== POST /api/questions/generate-explanation ==========
// Takes a draft question (type + content + payload) and returns an AI-generated
// explanation for the correct answer. Useful before saving the question.
export const aiGenerateExplanation = async (
  req: Request,
  res: Response
): Promise<void> => {
  try {
    const { type, content, payload, subject, topic } = req.body;

    if (!type || !QUESTION_TYPES.includes(type)) {
      res.status(400).json({ message: "Valid question type is required" });
      return;
    }
    if (!content || typeof content !== "string" || content.trim().length < 3) {
      res.status(400).json({ message: "Question content is required" });
      return;
    }
    if (!payload || typeof payload !== "object") {
      res.status(400).json({ message: "Question payload is required" });
      return;
    }

    const payloadError = validatePayload(type, payload);
    if (payloadError) {
      res.status(400).json({ message: `Cannot generate explanation: ${payloadError}` });
      return;
    }

    const explanation = await generateExplanation({ type, content, payload, subject, topic });
    res.status(200).json({ explanation });
  } catch (error: any) {
    console.error("❌ AI explanation error:", error);
    res.status(500).json({ message: error.message || "Failed to generate explanation" });
  }
};

// ========== POST /api/questions/grade-essay ==========
// LLM-graded rubric scoring for free-response answers (ESSAY,
// SHORT_ANSWER, CASE_STUDY sub-questions, TABLE-essay-mode). Used both
// at runtime when a student submits, and from the editor's "test grade"
// panel where the admin pastes a sample answer to validate the rubric
// before publishing the question.
export const aiGradeEssay = async (
  req: Request,
  res: Response
): Promise<void> => {
  try {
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
    } = req.body;

    if (!questionContent || typeof questionContent !== "string") {
      res.status(400).json({ message: "questionContent is required" });
      return;
    }
    if (!questionType || typeof questionType !== "string") {
      res.status(400).json({ message: "questionType is required" });
      return;
    }
    if (!studentAnswer || typeof studentAnswer !== "string") {
      res.status(400).json({ message: "studentAnswer is required" });
      return;
    }
    if (!Array.isArray(rubric) || rubric.length === 0) {
      res.status(400).json({ message: "rubric must be a non-empty array of criteria" });
      return;
    }

    const result = await gradeFreeResponse({
      questionContent,
      questionType,
      studentAnswer,
      rubric,
      sampleAnswer,
      subject,
      topic,
      minWords,
      maxWords,
    });
    res.status(200).json(result);
  } catch (error: any) {
    console.error("❌ AI grading error:", error);
    res.status(500).json({ message: error.message || "Failed to grade response" });
  }
};

// ========== POST /api/questions/evaluate ==========
// Universal answer evaluation. Routes to the right per-type evaluator
// (deterministic for MCQ/MSQ/TF/etc., fuzzy for FILL_BLANK/CLOZE/etc.,
// AI-rubric for ESSAY/SHORT_ANSWER/TABLE/PROOF). Stateless — used both
// at student-submission time and from the editor's "Test answer" panel
// to validate a question end-to-end before publishing.
//
// Body: { type, payload, studentAnswer, defaultMark?, questionContent?,
//         subject?, topic? }
//
// Returns the EvaluationResult shape from evaluate.service.ts.
export const aiEvaluateAnswer = async (
  req: Request,
  res: Response
): Promise<void> => {
  try {
    const { type, payload, studentAnswer, defaultMark, partialCredit, gradingMode, questionContent, subject, topic } = req.body;
    if (!type || !QUESTION_TYPES.includes(type)) {
      res.status(400).json({ message: "Valid question type is required" });
      return;
    }
    if (!payload || typeof payload !== "object") {
      res.status(400).json({ message: "payload is required" });
      return;
    }
    if (studentAnswer === undefined || studentAnswer === null) {
      res.status(400).json({ message: "studentAnswer is required" });
      return;
    }
    const validatedGradingMode: "static" | "ai" =
      gradingMode === "ai" ? "ai" : "static";
    const result = await evaluateAnswer({
      type, payload, studentAnswer, defaultMark, partialCredit,
      gradingMode: validatedGradingMode,
      questionContent, subject, topic,
    });
    res.status(200).json(result);
  } catch (error: any) {
    console.error("❌ Evaluate error:", error);
    res.status(500).json({ message: error.message || "Failed to evaluate answer" });
  }
};

// ========== POST /api/questions/:id/duplicate ==========
// POST /api/questions/:id/duplicate
//
// Body (all optional):
//   targetFolderId?: string  — destination folder. Defaults to source folder.
//   inheritStatus?: boolean  — when true (default), copy keeps source's status
//                              ("ready" stays live, no re-approval). When false,
//                              copy lands as "draft" needing review.
//   nameSuffix?:    string   — appended to idNumber. Default "-COPY".
//                              If the source already ends with -COPY, we add "-2",
//                              "-3" etc to keep ids readable.
//
// Earlier behaviour forced status="draft" on every duplicate, which made copies
// invisible to students and required a re-approval round trip even though the
// source was already approved. New default inherits the source's status.
export const duplicateQuestion = async (
  req: Request,
  res: Response
): Promise<void> => {
  try {
    const { id } = req.params;
    const original = await Question.findById(id).lean();
    if (!original) {
      res.status(404).json({ message: "Question not found" });
      return;
    }

    const { targetFolderId, inheritStatus = true, nameSuffix } = req.body || {};

    // Validate target folder if provided
    let folderId: any = original.folderId || null;
    if (typeof targetFolderId === "string" && targetFolderId.trim()) {
      const folder = await QuestionFolder.findById(targetFolderId);
      if (!folder) {
        res.status(404).json({ message: "Target folder not found" });
        return;
      }
      // Same-bank guard — copying across banks is rare and risks orphaned
      // tenant scoping. Block until there's a deliberate cross-bank flow.
      if (String(folder.bankId) !== String(original.bankId)) {
        res.status(400).json({ message: "Target folder must be in the same bank as the source question" });
        return;
      }
      folderId = folder._id;
    }

    // ID-number suffix that doesn't compound infinitely on repeated copies.
    // "JEEPHYMECH01" -> "JEEPHYMECH01-COPY"
    // "JEEPHYMECH01-COPY" + duplicate -> "JEEPHYMECH01-COPY-2"
    // "JEEPHYMECH01-COPY-2" + duplicate -> "JEEPHYMECH01-COPY-3"
    const suffix = typeof nameSuffix === "string" && nameSuffix.trim() ? nameSuffix : "-COPY";
    let newIdNumber: string | null = null;
    if (original.idNumber) {
      const m = original.idNumber.match(/^(.*?-COPY)(?:-(\d+))?$/);
      if (m) {
        const base = m[1];
        const n = m[2] ? parseInt(m[2], 10) + 1 : 2;
        newIdNumber = `${base}-${n}`;
      } else {
        newIdNumber = `${original.idNumber}${suffix}`;
      }
    }

    const { _id, createdAt, updatedAt, __v, deletedAt, deletedBy, deletionReason, deletionId, purgeAfter, ...rest } = original as any;
    const duplicated = await Question.create({
      ...rest,
      folderId,
      idNumber: newIdNumber,
      version: 1,
      status: inheritStatus ? (original.status || "ready") : "draft",
      createdBy: req.account?._id,
      updatedBy: null,
    });

    res.status(201).json({ message: "Question duplicated", question: duplicated });
  } catch (error: any) {
    console.error("❌ Duplicate error:", error);
    res.status(500).json({ message: error.message || "Failed to duplicate" });
  }
};

// ========== POST /api/questions/bulk-delete ==========
export const bulkDelete = async (req: Request, res: Response): Promise<void> => {
  try {
    const { ids, permanent } = req.body;
    if (!Array.isArray(ids) || ids.length === 0) {
      res.status(400).json({ message: "ids array is required" });
      return;
    }

    if (permanent === true) {
      const result = await Question.deleteMany({ _id: { $in: ids } });
      res.status(200).json({ message: `Permanently deleted ${result.deletedCount}`, count: result.deletedCount });
    } else {
      const result = await Question.updateMany({ _id: { $in: ids } }, { isActive: false });
      res.status(200).json({ message: `Archived ${result.modifiedCount}`, count: result.modifiedCount });
    }
  } catch (error: any) {
    res.status(500).json({ message: error.message || "Bulk delete failed" });
  }
};

// ========== POST /api/questions/bulk-move ==========
// Move multiple questions to a different folder
export const bulkMove = async (req: Request, res: Response): Promise<void> => {
  try {
    const { ids, folderId } = req.body;
    if (!Array.isArray(ids) || ids.length === 0) {
      res.status(400).json({ message: "ids array is required" });
      return;
    }

    const result = await Question.updateMany(
      { _id: { $in: ids } },
      { folderId: folderId || null, updatedBy: req.account?._id }
    );
    res.status(200).json({ message: `Moved ${result.modifiedCount} questions`, count: result.modifiedCount });
  } catch (error: any) {
    res.status(500).json({ message: error.message || "Bulk move failed" });
  }
};

// ========== POST /api/questions/bulk-status ==========
// Change status of many questions (draft/ready/hidden)
export const bulkStatus = async (req: Request, res: Response): Promise<void> => {
  try {
    const { ids, status } = req.body;
    if (!Array.isArray(ids) || !["draft", "ready", "hidden"].includes(status)) {
      res.status(400).json({ message: "ids array + valid status required" });
      return;
    }
    const result = await Question.updateMany(
      { _id: { $in: ids } },
      { status, updatedBy: req.account?._id }
    );
    res.status(200).json({ message: `Updated ${result.modifiedCount}`, count: result.modifiedCount });
  } catch (error: any) {
    res.status(500).json({ message: error.message || "Bulk status update failed" });
  }
};

// ========== GET /api/questions/tags ==========
// List all unique tags used across questions (for tag cloud / autocomplete)
export const listTags = async (req: Request, res: Response): Promise<void> => {
  try {
    const { tenantId } = req.query;
    const filter: any = { isActive: true };
    if (tenantId) filter.tenantId = tenantId;

    // Cap the result so a tenant with thousands of unique tags can't return an
    // unbounded payload. The top tags by usage are what the UI needs anyway.
    const TAGS_CAP = Math.min(
      1000,
      Math.max(1, parseInt((req.query.limit as string) || "500", 10))
    );
    const tags = await Question.aggregate([
      { $match: filter },
      { $unwind: "$tags" },
      { $group: { _id: "$tags", count: { $sum: 1 } } },
      { $sort: { count: -1 } },
      { $limit: TAGS_CAP },
      { $project: { name: "$_id", count: 1, _id: 0 } },
    ]);

    res.status(200).json({ tags });
  } catch (error: any) {
    res.status(500).json({ message: error.message || "Failed to list tags" });
  }
};

// ========== POST /api/questions/tags/rename ==========
// Rename a tag everywhere (e.g. "maths" → "Mathematics")
export const renameTag = async (req: Request, res: Response): Promise<void> => {
  try {
    const { oldName, newName } = req.body;
    if (!oldName || !newName) {
      res.status(400).json({ message: "oldName and newName required" });
      return;
    }
    if (oldName === newName) {
      res.status(200).json({ message: "Old and new names are the same — no change" });
      return;
    }

    // Single aggregation-pipeline update: replace `oldName` with `newName` in each tags
    // array, then dedupe with $setUnion. Affects only docs that actually have oldName.
    // (Replaces the previous 4-query sequence which also had a bug touching ALL docs.)
    const result = await Question.updateMany(
      { tags: oldName },
      [
        {
          $set: {
            tags: {
              $setUnion: [
                {
                  $map: {
                    input: "$tags",
                    as: "t",
                    in: { $cond: [{ $eq: ["$$t", oldName] }, newName, "$$t"] },
                  },
                },
                [],
              ],
            },
          },
        },
      ]
    );

    res.status(200).json({
      message: `Renamed tag "${oldName}" to "${newName}"`,
      modified: result.modifiedCount,
    });
  } catch (error: any) {
    res.status(500).json({ message: error.message || "Rename failed" });
  }
};

// ========== GET /api/questions/export ==========
// Export questions as JSON (or Moodle GIFT format in future)
export const exportQuestions = async (req: Request, res: Response): Promise<void> => {
  try {
    const { folderId, bankId, format = "json", ids } = req.query;
    const filter: any = { isActive: true };
    if (ids) filter._id = { $in: (ids as string).split(",") };
    if (folderId) filter.folderId = folderId;
    if (bankId) filter.bankId = bankId;

    const questions = await Question.find(filter).lean();

    if (format === "json") {
      res.setHeader("Content-Type", "application/json");
      res.setHeader("Content-Disposition", `attachment; filename=questions-${Date.now()}.json`);
      res.status(200).send(JSON.stringify(questions, null, 2));
      return;
    }

    // Moodle GIFT format (simple subset — MCQ, TrueFalse, Short Answer, Numerical)
    if (format === "gift") {
      const lines: string[] = [];
      for (const q of questions) {
        const title = q.idNumber ? `::${q.idNumber}::` : "";
        const stem = (q.content || "").replace(/<[^>]*>/g, "").replace(/[\n\r]/g, " ").trim();
        if (q.type === "MCQ" || q.type === "MSQ") {
          const opts = (q.payload as any).options || [];
          const body = opts
            .map((o: any) => `${o.isCorrect ? "=" : "~"}${o.text}`)
            .join(" ");
          lines.push(`${title}${stem} {${body}}`);
        } else if (q.type === "TRUE_FALSE") {
          lines.push(`${title}${stem} {${(q.payload as any).correctAnswer ? "T" : "F"}}`);
        } else if (q.type === "NUMERICAL") {
          const p: any = q.payload;
          lines.push(`${title}${stem} {#${p.correctValue}:${p.tolerance || 0}}`);
        } else if (q.type === "SHORT_ANSWER") {
          const answers = ((q.payload as any).keywords || []).map((k: string) => `=${k}`).join(" ");
          lines.push(`${title}${stem} {${answers}}`);
        }
        lines.push("");
      }
      res.setHeader("Content-Type", "text/plain");
      res.setHeader("Content-Disposition", `attachment; filename=questions-${Date.now()}.gift`);
      res.status(200).send(lines.join("\n"));
      return;
    }

    res.status(400).json({ message: "Unsupported format. Use 'json' or 'gift'" });
  } catch (error: any) {
    res.status(500).json({ message: error.message || "Export failed" });
  }
};

// ========== POST /api/questions/import-moodle-xml ==========
// Import questions from a Moodle XML export file.
// Accepts either raw XML string in body (applicatoin/json) or a multipart file upload.
export const importMoodleXml = async (
  req: Request,
  res: Response
): Promise<void> => {
  try {
    const { tenantId, bankId, folderId, dryRun } = req.body;
    let xmlContent: string | undefined;

    // Accept the XML in 3 ways: uploaded file, raw body string, or JSON body.xmlContent
    if (req.file) {
      xmlContent = req.file.buffer.toString("utf8");
    } else if (typeof req.body === "string") {
      xmlContent = req.body;
    } else if (req.body.xmlContent) {
      xmlContent = req.body.xmlContent;
    }

    if (!xmlContent || xmlContent.trim().length === 0) {
      res.status(400).json({ message: "XML content required (upload 'xml' file or send xmlContent in body)" });
      return;
    }

    const { total, parsed, skipped } = parseMoodleXml(xmlContent);
    const results = {
      total,
      valid: 0,
      invalid: skipped.length,
      errors: skipped.map((s) => ({ index: s.index, error: s.reason })),
      created: [] as any[],
    };

    // Validate each parsed question through our payload validator
    const validQuestions: any[] = [];
    for (let i = 0; i < parsed.length; i++) {
      const q = parsed[i];
      const err = validatePayload(q.type, q.payload);
      if (err) {
        results.invalid++;
        results.errors.push({ index: i, error: err });
        continue;
      }
      results.valid++;
      validQuestions.push({
        ...q,
        tenantId: tenantId || "default",
        bankId: bankId || "default",
        folderId: folderId || null,
        isActive: true,
        version: 1,
        createdBy: req.account?._id,
      });
    }

    if (dryRun === true || dryRun === "true") {
      res.status(200).json({ message: "Dry run complete", ...results });
      return;
    }

    if (validQuestions.length > 0) {
      const created = await Question.insertMany(validQuestions, { ordered: false });
      results.created = created;
    }

    res.status(201).json({
      message: `Imported ${results.valid} questions from Moodle XML (${results.invalid} skipped/invalid)`,
      ...results,
    });
  } catch (error: any) {
    console.error("❌ Moodle XML import error:", error);
    res.status(500).json({ message: error.message || "Moodle XML import failed" });
  }
};
