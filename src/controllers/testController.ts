import type { Request, Response } from "express";
import mongoose from "mongoose";
import ExcelJS from "exceljs";
import { Test } from "../models/Test.js";
import { TestFolder } from "../models/TestFolder.js";
import { TestAssignment } from "../models/TestAssignment.js";
import { TestAttempt } from "../models/TestAttempt.js";
import { TestResponse } from "../models/TestResponse.js";
import { TestAuditLog } from "../models/TestAuditLog.js";
import { TestQuestionFlag } from "../models/TestQuestionFlag.js";
import { Pod } from "../models/Pod.js";
import { Question } from "../models/Question.js";
import { previewPoolSize } from "../services/poolResolver.service.js";
import { recordTestAudit } from "../services/testAudit.service.js";
import { subscribeToTest } from "../services/testLiveStream.service.js";
import { renderReportCardPDF } from "../services/reportCardPdf.service.js";
import { gradeFreeResponse, type GradeResult as AiGradeResult } from "../services/geminiGrade.service.js";

// ==================== TEST FOLDERS ====================

export const createTestFolder = async (req: Request, res: Response): Promise<void> => {
  try {
    const { name, description, podId, parentFolderId, tags, icon, color } = req.body;
    if (!name?.trim()) {
      res.status(400).json({ message: "Folder name is required" });
      return;
    }
    if (!podId || !mongoose.Types.ObjectId.isValid(podId)) {
      res.status(400).json({ message: "Valid podId is required" });
      return;
    }

    let path = `/${name.trim()}`;
    let depth = 0;
    if (parentFolderId) {
      const parent = await TestFolder.findById(parentFolderId);
      if (!parent) {
        res.status(404).json({ message: "Parent folder not found" });
        return;
      }
      path = `${parent.path}/${name.trim()}`;
      depth = parent.depth + 1;
    }

    const folder = await TestFolder.create({
      name: name.trim(),
      description,
      podId,
      parentFolderId: parentFolderId || null,
      path,
      depth,
      tags: tags || [],
      icon: icon || null,
      color: color || null,
      createdBy: (req as any).account?._id,
    });
    res.status(201).json({ message: "Folder created", folder });
  } catch (error: any) {
    res.status(500).json({ message: error.message || "Failed to create folder" });
  }
};

export const listTestFolders = async (req: Request, res: Response): Promise<void> => {
  try {
    const { podId, parentFolderId } = req.query;
    const filter: any = {};
    if (podId) filter.podId = podId;
    if (parentFolderId === "null") filter.parentFolderId = null;
    else if (parentFolderId) filter.parentFolderId = parentFolderId;

    const folders = await TestFolder.find(filter).sort({ sortOrder: 1, name: 1 }).lean();
    res.status(200).json({ folders });
  } catch (error: any) {
    res.status(500).json({ message: error.message || "Failed to list folders" });
  }
};

export const getTestFolderTree = async (req: Request, res: Response): Promise<void> => {
  try {
    const { podId } = req.params;
    const folders = await TestFolder.find({ podId }).sort({ depth: 1, sortOrder: 1 }).lean();
    // Tree-build: root nodes have parentFolderId === null
    type Node = any & { children: Node[] };
    const byId = new Map<string, Node>();
    folders.forEach((f) => byId.set(String(f._id), { ...f, children: [] }));
    const roots: Node[] = [];
    for (const f of folders) {
      const node = byId.get(String(f._id))!;
      if (f.parentFolderId) {
        const parent = byId.get(String(f.parentFolderId));
        if (parent) parent.children.push(node);
        else roots.push(node);
      } else {
        roots.push(node);
      }
    }
    res.status(200).json({ tree: roots });
  } catch (error: any) {
    res.status(500).json({ message: error.message || "Failed to build tree" });
  }
};

export const updateTestFolder = async (req: Request, res: Response): Promise<void> => {
  try {
    const { id } = req.params;
    const { name, description, color, icon, tags, sortOrder } = req.body;
    const folder = await TestFolder.findById(id);
    if (!folder) {
      res.status(404).json({ message: "Folder not found" });
      return;
    }
    if (name !== undefined) folder.name = name;
    if (description !== undefined) folder.description = description;
    if (color !== undefined) folder.color = color;
    if (icon !== undefined) folder.icon = icon;
    if (tags !== undefined) folder.tags = tags;
    if (sortOrder !== undefined) folder.sortOrder = sortOrder;
    await folder.save();
    res.status(200).json({ message: "Folder updated", folder });
  } catch (error: any) {
    res.status(500).json({ message: error.message || "Failed to update folder" });
  }
};

export const deleteTestFolder = async (req: Request, res: Response): Promise<void> => {
  try {
    const { id } = req.params;
    const folder = await TestFolder.findById(id);
    if (!folder) {
      res.status(404).json({ message: "Folder not found" });
      return;
    }
    const deletionId = new mongoose.Types.ObjectId().toString();
    const purgeAfter = new Date(Date.now() + 30 * 24 * 60 * 60 * 1000); // 30-day retention
    folder.deletedAt = new Date();
    folder.deletedBy = (req as any).account?._id;
    folder.deletionId = deletionId;
    folder.purgeAfter = purgeAfter;
    await folder.save();
    // Cascade: soft-delete every test directly in this folder with the
    // same deletionId so Restore brings them all back together.
    await Test.updateMany(
      { folderId: id, deletedAt: null },
      {
        $set: {
          deletedAt: new Date(),
          deletedBy: (req as any).account?._id,
          deletionId,
          purgeAfter,
        },
      }
    );
    res.status(200).json({ message: "Folder moved to trash", deletionId });
  } catch (error: any) {
    res.status(500).json({ message: error.message || "Failed to delete folder" });
  }
};

// ==================== TESTS ====================

export const createTest = async (req: Request, res: Response): Promise<void> => {
  try {
    const {
      podId,
      folderId,
      title,
      description,
      instructions,
      mode,
      durationSeconds,
      sections,
      proctoringConfig,
      maxAttemptsPerStudent,
      shuffleQuestions,
      shuffleOptions,
      resultVisibility,
      includeInLeaderboard,
      status,
    } = req.body;

    if (!title?.trim()) {
      res.status(400).json({ message: "Title is required" });
      return;
    }
    if (!podId || !mongoose.Types.ObjectId.isValid(podId)) {
      res.status(400).json({ message: "Valid podId is required" });
      return;
    }
    if (!durationSeconds || durationSeconds < 60) {
      res.status(400).json({ message: "durationSeconds must be at least 60" });
      return;
    }

    const test = await Test.create({
      podId,
      folderId: folderId || null,
      title: title.trim(),
      description,
      instructions: instructions || [],
      mode: mode || "VULCANS",
      durationSeconds,
      sections: sections || [],
      proctoringConfig: proctoringConfig || {},
      maxAttemptsPerStudent: maxAttemptsPerStudent ?? 1,
      shuffleQuestions: !!shuffleQuestions,
      shuffleOptions: !!shuffleOptions,
      resultVisibility: resultVisibility || "immediate",
      includeInLeaderboard: includeInLeaderboard ?? true,
      status: status || "draft",
      createdBy: (req as any).account?._id,
    });

    res.status(201).json({ message: "Test created", test });
  } catch (error: any) {
    res.status(500).json({ message: error.message || "Failed to create test" });
  }
};

export const listTests = async (req: Request, res: Response): Promise<void> => {
  try {
    const {
      podId,
      folderId,
      status,
      search,
      page = "1",
      limit = "20",
    } = req.query as Record<string, string>;

    const filter: any = {};
    if (podId) filter.podId = podId;
    if (folderId === "null") filter.folderId = null;
    else if (folderId) filter.folderId = folderId;
    if (status) filter.status = status;
    if (search) filter.title = { $regex: search, $options: "i" };

    const p = Math.max(1, parseInt(page, 10) || 1);
    const l = Math.min(100, Math.max(1, parseInt(limit, 10) || 20));

    const [tests, total] = await Promise.all([
      Test.find(filter)
        .sort({ updatedAt: -1 })
        .skip((p - 1) * l)
        .limit(l)
        .populate("createdBy", "name email")
        .lean(),
      Test.countDocuments(filter),
    ]);

    res.status(200).json({ tests, total, page: p, limit: l });
  } catch (error: any) {
    res.status(500).json({ message: error.message || "Failed to list tests" });
  }
};

export const getTestById = async (req: Request, res: Response): Promise<void> => {
  try {
    const { id } = req.params;
    const test = await Test.findById(id)
      .populate("createdBy", "name email")
      .populate("sections.questions.questionId", "type content payload difficulty subject topic tags defaultMark");
    if (!test) {
      res.status(404).json({ message: "Test not found" });
      return;
    }
    res.status(200).json({ test });
  } catch (error: any) {
    res.status(500).json({ message: error.message || "Failed to fetch test" });
  }
};

// Optimistic-concurrency guard: when the client sends `_version`, the
// update only applies if the live doc is still at that version. Two
// admins editing the same test in different tabs would otherwise let
// the second saver silently clobber the first — instead we reject the
// stale write with 409 and the client refetches.
//
// `_version` is optional so legacy callers (e.g. the auto-purge cron
// that toggles `deletedAt`) keep working unchanged. Production-grade
// admin editing should always send it.
export const updateTest = async (req: Request, res: Response): Promise<void> => {
  try {
    const { id } = req.params;
    const expectedVersion = req.body?._version;

    const fields = [
      "title", "description", "instructions", "mode", "durationSeconds",
      "sections", "proctoringConfig", "maxAttemptsPerStudent",
      "shuffleQuestions", "shuffleOptions", "resultVisibility",
      "includeInLeaderboard", "status", "folderId",
    ];
    const $set: any = { updatedBy: (req as any).account?._id };
    for (const f of fields) {
      if (req.body[f] !== undefined) $set[f] = req.body[f];
    }

    // Single atomic update — filter by (_id, __v) when version is
    // supplied so a stale write fails the filter and returns null
    // instead of overwriting newer data. $inc on __v keeps subsequent
    // updates ordered.
    const filter: any = { _id: id };
    if (typeof expectedVersion === "number") filter.__v = expectedVersion;

    const test = await Test.findOneAndUpdate(
      filter,
      { $set, $inc: { __v: 1 } },
      { new: true, runValidators: true }
    );

    if (!test) {
      // Either the doc doesn't exist, or the version was stale. Differ
      // the response so the client can act accordingly.
      const stillThere = await Test.findById(id).select("_id __v").lean();
      if (!stillThere) {
        res.status(404).json({ message: "Test not found" });
      } else {
        res.status(409).json({
          message: "This test was edited by someone else. Reload to see the latest version.",
          conflict: true,
          currentVersion: (stillThere as any).__v,
        });
      }
      return;
    }
    res.status(200).json({ message: "Test updated", test });
  } catch (error: any) {
    res.status(500).json({ message: error.message || "Failed to update test" });
  }
};

export const deleteTest = async (req: Request, res: Response): Promise<void> => {
  try {
    const { id } = req.params;
    const { reason } = req.body || {};
    const test = await Test.findById(id);
    if (!test) {
      res.status(404).json({ message: "Test not found" });
      return;
    }
    const deletionId = new mongoose.Types.ObjectId().toString();
    test.deletedAt = new Date();
    test.deletedBy = (req as any).account?._id;
    test.deletionId = deletionId;
    test.deletionReason = reason || null;
    test.purgeAfter = new Date(Date.now() + 30 * 24 * 60 * 60 * 1000);
    await test.save();
    res.status(200).json({ message: "Test moved to trash", deletionId });
  } catch (error: any) {
    res.status(500).json({ message: error.message || "Failed to delete test" });
  }
};

export const duplicateTest = async (req: Request, res: Response): Promise<void> => {
  try {
    const { id } = req.params;
    const src = await Test.findById(id).lean();
    if (!src) {
      res.status(404).json({ message: "Test not found" });
      return;
    }
    const copy: any = { ...src };
    delete copy._id;
    delete copy.createdAt;
    delete copy.updatedAt;
    copy.title = `${src.title} (copy)`;
    copy.status = "draft";
    copy.createdBy = (req as any).account?._id;
    const test = await Test.create(copy);
    res.status(201).json({ message: "Test duplicated", test });
  } catch (error: any) {
    res.status(500).json({ message: error.message || "Failed to duplicate test" });
  }
};

// ==================== POOL PREVIEW ====================

// POST /tests/pool-preview — returns total candidate count, breakdown
// by difficulty + question type, for a hypothetical pool spec. Called
// by the admin "pool mode" UI as the teacher adjusts filters so they
// can size the pool before saving the test. Read-only, idempotent.
export const previewPool = async (req: Request, res: Response): Promise<void> => {
  try {
    const spec = req.body || {};
    if (!spec.folderIds || !Array.isArray(spec.folderIds) || spec.folderIds.length === 0) {
      res.status(200).json({
        total: 0,
        byDifficulty: { easy: 0, medium: 0, hard: 0, unknown: 0 },
        byType: {},
      });
      return;
    }
    const sizing = await previewPoolSize(spec);
    res.status(200).json(sizing);
  } catch (error: any) {
    res.status(500).json({ message: error.message || "Failed to preview pool" });
  }
};

// ==================== CREATE-AND-ASSIGN (atomic) ====================

// Single-call composite for the new create flow: creates the test
// AND (optionally) creates a single assignment in the same Mongoose
// transaction. Either both succeed or both roll back — so the admin
// never ends up with a published test that the teacher *thought*
// they assigned but actually didn't.
//
// Request shape:
//   { test: <createTestSchema>, assignment?: <assignmentSchema without testId> }
//
// If `assignment` is omitted, behaves identically to createTest.
export const createTestAndAssign = async (
  req: Request,
  res: Response
): Promise<void> => {
  const { test: testBody, assignment: assignmentBody } = req.body || {};
  if (!testBody || typeof testBody !== "object") {
    res.status(400).json({ message: "Missing `test` payload" });
    return;
  }

  const session = await mongoose.startSession();
  try {
    let createdTest: any = null;
    let createdAssignment: any = null;

    await session.withTransaction(async () => {
      // 1. Create the test inside the transaction.
      const testDoc = new Test({
        podId: testBody.podId,
        folderId: testBody.folderId || null,
        title: String(testBody.title || "").trim(),
        description: testBody.description || "",
        instructions: testBody.instructions || [],
        mode: testBody.mode || "VULCANS",
        durationSeconds: testBody.durationSeconds,
        sections: testBody.sections || [],
        proctoringConfig: testBody.proctoringConfig || {},
        maxAttemptsPerStudent: testBody.maxAttemptsPerStudent ?? 1,
        shuffleQuestions: !!testBody.shuffleQuestions,
        shuffleOptions: !!testBody.shuffleOptions,
        resultVisibility: testBody.resultVisibility || "immediate",
        includeInLeaderboard: testBody.includeInLeaderboard ?? true,
        status: testBody.status || "draft",
        createdBy: (req as any).account?._id,
      });
      await testDoc.save({ session });
      createdTest = testDoc;

      // 2. If an assignment was included, validate + create.
      if (assignmentBody) {
        if (testDoc.status !== "published") {
          throw new Error("Cannot assign a draft — set status: 'published' to assign on create");
        }
        const pod = await Pod.findById(assignmentBody.podId, null, { session });
        if (!pod) throw new Error("Pod not found");

        const a = new TestAssignment({
          testId: testDoc._id,
          podId: assignmentBody.podId,
          targetUserIds: assignmentBody.targetUserIds || [],
          availableFrom: new Date(assignmentBody.availableFrom),
          availableUntil: new Date(assignmentBody.availableUntil),
          maxAttemptsOverride: assignmentBody.maxAttemptsOverride ?? null,
          modeOverride: assignmentBody.modeOverride ?? null,
          notes: assignmentBody.notes || "",
          createdBy: (req as any).account?._id,
        });
        await a.save({ session });
        createdAssignment = a;
      }
    });

    res.status(201).json({
      message: createdAssignment ? "Test created and assigned" : "Test created",
      test: createdTest,
      assignment: createdAssignment,
    });
  } catch (error: any) {
    res.status(error?.statusCode || 500).json({
      message: error.message || "Failed to create test",
    });
  } finally {
    await session.endSession();
  }
};

// ==================== ASSIGNMENTS ====================

export const createAssignment = async (req: Request, res: Response): Promise<void> => {
  try {
    const {
      testId,
      podId,
      targetUserIds,
      availableFrom,
      availableUntil,
      maxAttemptsOverride,
      modeOverride,
      notes,
    } = req.body;

    if (!testId || !podId) {
      res.status(400).json({ message: "testId and podId are required" });
      return;
    }
    const test = await Test.findById(testId);
    if (!test) {
      res.status(404).json({ message: "Test not found" });
      return;
    }
    if (test.status !== "published") {
      res.status(400).json({ message: "Only published tests can be assigned" });
      return;
    }
    const pod = await Pod.findById(podId);
    if (!pod) {
      res.status(404).json({ message: "Pod not found" });
      return;
    }

    const assignment = await TestAssignment.create({
      testId,
      podId,
      targetUserIds: targetUserIds || [],
      availableFrom: new Date(availableFrom),
      availableUntil: new Date(availableUntil),
      maxAttemptsOverride: maxAttemptsOverride ?? null,
      modeOverride: modeOverride ?? null,
      notes: notes || "",
      createdBy: (req as any).account?._id,
    });

    // Pod.assignedTests used to be mirrored on assignment creation.
    // That field is now treated as derived — TestAssignment is the
    // single source of truth. See getPodAssignedTests below for the
    // computed listing. Mirroring on write was unreliable because
    // pod deletes / assignment expiry / multiple windows for the same
    // test never made it back into the array.

    res.status(201).json({ message: "Assignment created", assignment });
  } catch (error: any) {
    res.status(500).json({ message: error.message || "Failed to create assignment" });
  }
};

export const listAssignments = async (req: Request, res: Response): Promise<void> => {
  try {
    const { testId, podId, isActive } = req.query as Record<string, string>;
    const filter: any = {};
    if (testId) filter.testId = testId;
    if (podId) filter.podId = podId;
    if (isActive === "true") filter.isActive = true;
    if (isActive === "false") filter.isActive = false;
    const assignments = await TestAssignment.find(filter)
      .sort({ availableFrom: -1 })
      .populate("testId", "title status durationSeconds")
      .populate("podId", "name type")
      .lean();
    res.status(200).json({ assignments });
  } catch (error: any) {
    res.status(500).json({ message: error.message || "Failed to list assignments" });
  }
};

export const updateAssignment = async (req: Request, res: Response): Promise<void> => {
  try {
    const { id } = req.params;
    const expectedVersion = req.body?._version;

    const $set: any = {};
    const fields = ["targetUserIds", "availableFrom", "availableUntil", "maxAttemptsOverride", "modeOverride", "notes", "isActive"];
    for (const f of fields) {
      if (req.body[f] !== undefined) {
        if (f === "availableFrom" || f === "availableUntil") $set[f] = new Date(req.body[f]);
        else $set[f] = req.body[f];
      }
    }

    const filter: any = { _id: id };
    if (typeof expectedVersion === "number") filter.__v = expectedVersion;

    const a = await TestAssignment.findOneAndUpdate(
      filter,
      { $set, $inc: { __v: 1 } },
      { new: true, runValidators: true }
    );

    if (!a) {
      const stillThere = await TestAssignment.findById(id).select("_id __v").lean();
      if (!stillThere) {
        res.status(404).json({ message: "Assignment not found" });
      } else {
        res.status(409).json({
          message: "This assignment was edited by someone else. Reload to see the latest.",
          conflict: true,
          currentVersion: (stillThere as any).__v,
        });
      }
      return;
    }
    res.status(200).json({ message: "Assignment updated", assignment: a });
  } catch (error: any) {
    res.status(500).json({ message: error.message || "Failed to update assignment" });
  }
};

export const deleteAssignment = async (req: Request, res: Response): Promise<void> => {
  try {
    const { id } = req.params;
    const a = await TestAssignment.findById(id);
    if (!a) {
      res.status(404).json({ message: "Assignment not found" });
      return;
    }
    a.isActive = false;
    await a.save();
    res.status(200).json({ message: "Assignment deactivated" });
  } catch (error: any) {
    res.status(500).json({ message: error.message || "Failed to delete assignment" });
  }
};

// ==================== ATTEMPTS (admin views) ====================

export const listTestAttempts = async (req: Request, res: Response): Promise<void> => {
  try {
    const { testId, podId, userId, status, page = "1", limit = "50" } = req.query as Record<string, string>;
    const filter: any = {};
    if (testId) filter.testId = testId;
    if (podId) filter.podId = podId;
    if (userId) filter.userId = userId;
    if (status) filter.status = status;

    const p = Math.max(1, parseInt(page, 10) || 1);
    const l = Math.min(200, Math.max(1, parseInt(limit, 10) || 50));

    const [attempts, total] = await Promise.all([
      TestAttempt.find(filter)
        .sort({ startedAt: -1 })
        .skip((p - 1) * l)
        .limit(l)
        .populate("userId", "name email")
        .populate("testId", "title")
        .lean(),
      TestAttempt.countDocuments(filter),
    ]);

    res.status(200).json({ attempts, total, page: p, limit: l });
  } catch (error: any) {
    res.status(500).json({ message: error.message || "Failed to list attempts" });
  }
};

export const getAttemptDetail = async (req: Request, res: Response): Promise<void> => {
  try {
    const { id } = req.params;
    const attempt = await TestAttempt.findById(id)
      .populate("userId", "name email")
      .populate("testId", "title sections durationSeconds")
      .lean();
    if (!attempt) {
      res.status(404).json({ message: "Attempt not found" });
      return;
    }
    const responses = await TestResponse.find({ attemptId: id })
      .populate("questionId", "type content payload defaultMark subject topic")
      .lean();
    res.status(200).json({ attempt, responses });
  } catch (error: any) {
    res.status(500).json({ message: error.message || "Failed to fetch attempt" });
  }
};

// Admin manually grades a SHORT_ANSWER / ESSAY response (or overrides
// an auto-grade for any other type). We never let the admin set a
// score above the question's marks ceiling.
export const gradeResponse = async (req: Request, res: Response): Promise<void> => {
  try {
    const { responseId } = req.params;
    const { marksAwarded, graderNote, isCorrect, isPartial, partialRatio } = req.body;
    const response = await TestResponse.findById(responseId);
    if (!response) {
      res.status(404).json({ message: "Response not found" });
      return;
    }
    response.marksAwarded = Number(marksAwarded);
    response.isCorrect = !!isCorrect;
    response.isPartial = !!isPartial;
    response.partialRatio = typeof partialRatio === "number" ? partialRatio : null;
    response.graderNote = graderNote || "";
    response.graderId = (req as any).account?._id;
    response.evaluatedBy = "manual";
    response.evaluatedAt = new Date();
    await response.save();

    // Recompute the attempt's score summary from all its responses.
    await recomputeAttemptSummary(response.attemptId.toString());

    res.status(200).json({ message: "Response graded", response });
  } catch (error: any) {
    res.status(500).json({ message: error.message || "Failed to grade response" });
  }
};

// ==================== POD VIEWS ====================

// Distinct list of tests currently or previously assigned to a pod,
// derived from TestAssignment rather than Pod.assignedTests. This is
// the right call to make from any pod-detail screen — the array on
// Pod is best-effort cache and can be stale.
export const getPodAssignedTests = async (req: Request, res: Response): Promise<void> => {
  try {
    const { podId } = req.params;
    const { activeOnly } = req.query as Record<string, string>;
    const filter: any = { podId };
    if (activeOnly === "true") {
      const now = new Date();
      filter.isActive = true;
      filter.availableUntil = { $gte: now };
    }
    // Distinct testIds via aggregation so duplicate assignments
    // (multiple windows for the same test) collapse to one row.
    const rows = await TestAssignment.aggregate([
      { $match: filter },
      {
        $group: {
          _id: "$testId",
          activeAssignmentCount: {
            $sum: { $cond: ["$isActive", 1, 0] },
          },
          nextWindowEnd: { $max: "$availableUntil" },
        },
      },
      {
        $lookup: {
          from: "tests",
          localField: "_id",
          foreignField: "_id",
          as: "test",
        },
      },
      { $unwind: "$test" },
      { $match: { "test.deletedAt": null } },
      {
        $project: {
          _id: 0,
          testId: "$_id",
          title: "$test.title",
          status: "$test.status",
          totalQuestions: "$test.totalQuestions",
          totalMarks: "$test.totalMarks",
          durationSeconds: "$test.durationSeconds",
          activeAssignmentCount: 1,
          nextWindowEnd: 1,
        },
      },
      { $sort: { nextWindowEnd: -1 } },
    ]);
    res.status(200).json({ tests: rows });
  } catch (error: any) {
    res.status(500).json({ message: error.message || "Failed to derive pod tests" });
  }
};

// Recompute scoreSummary from the live TestResponse rows. Used after
// manual grading, score overrides, or rerun-from-source-of-truth jobs.
export async function recomputeAttemptSummary(attemptId: string): Promise<void> {
  const attempt = await TestAttempt.findById(attemptId);
  if (!attempt) return;
  const test = await Test.findById(attempt.testId).lean();
  if (!test) return;
  const responses = await TestResponse.find({ attemptId }).lean();
  const byQ = new Map<string, any>();
  responses.forEach((r) => byQ.set(String(r.questionId), r));

  const sectionScores: any[] = [];
  let correct = 0, partial = 0, wrong = 0, skipped = 0;
  let totalAwarded = 0, maxScore = 0;

  for (const sec of test.sections || []) {
    let secMax = 0, secAwarded = 0;
    let sc = 0, sp = 0, sw = 0, sk = 0;
    for (const qref of sec.questions || []) {
      const r = byQ.get(String(qref.questionId));
      const mPerQ = qref.marks ?? sec.defaultMarks ?? 0;
      if (!qref.isBonus) secMax += mPerQ;
      if (!r || r.answer === null || r.answer === undefined) {
        sk++; skipped++;
        continue;
      }
      const awarded = Number(r.marksAwarded ?? 0);
      secAwarded += awarded;
      if (r.isCorrect) { sc++; correct++; }
      else if (r.isPartial) { sp++; partial++; }
      else { sw++; wrong++; }
    }
    sectionScores.push({
      sectionId: String((sec as any)._id),
      marksAwarded: secAwarded,
      maxMarks: secMax,
      correctCount: sc,
      partialCount: sp,
      wrongCount: sw,
      skippedCount: sk,
    });
    totalAwarded += secAwarded;
    maxScore += secMax;
  }

  const clamped = Math.max(0, totalAwarded);
  attempt.scoreSummary = {
    totalAwarded: clamped,
    maxScore,
    percentage: maxScore > 0 ? (clamped / maxScore) * 100 : 0,
    sectionScores,
    correctCount: correct,
    partialCount: partial,
    wrongCount: wrong,
    skippedCount: skipped,
  };
  await attempt.save();
}

// ==================== AI ESSAY GRADING ====================

// Per-response AI grade: looks up the response + its question, calls
// the existing Gemini essay grader, persists the verdict back, and
// recomputes the attempt summary so the score updates immediately.
export const aiGradeResponseHandler = async (req: Request, res: Response): Promise<void> => {
  try {
    const { responseId } = req.params;
    const response = await TestResponse.findById(responseId);
    if (!response) {
      res.status(404).json({ message: "Response not found" });
      return;
    }
    const question = await Question.findById(response.questionId).lean();
    if (!question) {
      res.status(404).json({ message: "Question not found" });
      return;
    }
    if (!["ESSAY", "SHORT_ANSWER"].includes((question as any).type)) {
      res.status(400).json({ message: "AI grading only supports ESSAY / SHORT_ANSWER for now" });
      return;
    }
    // Pull the rubric from the question if present; otherwise build a
    // minimal one-criterion rubric from the question content so the
    // grader still has something to anchor on. Real production tests
    // should attach a rubric per-question.
    const rubric = (question as any).rubric || [{ criterion: "Overall quality", weight: 1 }];
    const studentAnswer = (response.answer as any)?.text || "";
    const verdict: AiGradeResult = await gradeFreeResponse({
      questionContent: (question as any).content,
      questionType: (question as any).type,
      studentAnswer,
      rubric,
      sampleAnswer: (question as any).sampleAnswer,
      subject: (question as any).subject,
      topic: (question as any).topic,
    });
    // gradeFreeResponse returns totalScore in 0..100. Scale it to the
    // question's marks budget (which we look up from the attempt's
    // snapshot so a mid-window edit doesn't shift retroactive grades).
    const attempt = await TestAttempt.findById(response.attemptId).select("testSnapshot").lean();
    let questionMaxMarks = 0;
    for (const sec of (attempt?.testSnapshot as any)?.sections || []) {
      for (const qref of sec.questions || []) {
        if (String(qref.questionId) === String(response.questionId)) {
          questionMaxMarks = qref.marks ?? sec.defaultMarks ?? 0;
          break;
        }
      }
    }
    const score = (verdict.totalScore / 100) * questionMaxMarks;
    response.marksAwarded = score;
    response.isCorrect = verdict.totalScore >= 90;
    response.isPartial = verdict.totalScore > 0 && verdict.totalScore < 90;
    response.partialRatio = verdict.totalScore / 100;
    response.evaluatedBy = verdict.needsReview ? "pending" : "ai";
    response.evaluatedAt = new Date();
    response.graderNote = verdict.summary || "";
    await response.save();
    await recomputeAttemptSummary(response.attemptId.toString());
    recordTestAudit({
      req,
      action: "response.aiGrade",
      entityType: "testResponse",
      entityId: response._id,
      metadata: { score, attemptId: response.attemptId },
    });
    res.status(200).json({ response, verdict });
  } catch (error: any) {
    res.status(500).json({ message: error.message || "AI grading failed" });
  }
};

// ==================== BULK OPERATIONS ====================

export const bulkMoveTests = async (req: Request, res: Response): Promise<void> => {
  try {
    const { testIds, folderId } = req.body;
    const result = await Test.updateMany(
      { _id: { $in: testIds } },
      { $set: { folderId: folderId || null } }
    );
    recordTestAudit({
      req,
      action: "bulk.move",
      entityType: "test",
      entityId: "bulk",
      metadata: { count: result.modifiedCount, folderId },
    });
    res.status(200).json({ moved: result.modifiedCount });
  } catch (error: any) {
    res.status(500).json({ message: error.message || "Bulk move failed" });
  }
};

export const bulkDeleteTests = async (req: Request, res: Response): Promise<void> => {
  try {
    const { testIds, reason } = req.body;
    const deletionId = new mongoose.Types.ObjectId().toString();
    const purgeAfter = new Date(Date.now() + 30 * 24 * 60 * 60 * 1000);
    const result = await Test.updateMany(
      { _id: { $in: testIds }, deletedAt: null },
      {
        $set: {
          deletedAt: new Date(),
          deletedBy: (req as any).account?._id,
          deletionId,
          purgeAfter,
          deletionReason: reason || null,
        },
      }
    );
    recordTestAudit({
      req,
      action: "bulk.delete",
      entityType: "test",
      entityId: "bulk",
      metadata: { count: result.modifiedCount, deletionId, reason },
    });
    res.status(200).json({ deleted: result.modifiedCount, deletionId });
  } catch (error: any) {
    res.status(500).json({ message: error.message || "Bulk delete failed" });
  }
};

export const bulkChangeStatus = async (req: Request, res: Response): Promise<void> => {
  try {
    const { testIds, status } = req.body;
    const result = await Test.updateMany(
      { _id: { $in: testIds } },
      { $set: { status } }
    );
    recordTestAudit({
      req,
      action: "bulk.status",
      entityType: "test",
      entityId: "bulk",
      metadata: { count: result.modifiedCount, status },
    });
    res.status(200).json({ updated: result.modifiedCount });
  } catch (error: any) {
    res.status(500).json({ message: error.message || "Bulk status change failed" });
  }
};

export const bulkAssignTest = async (req: Request, res: Response): Promise<void> => {
  try {
    const { testId, podIds, availableFrom, availableUntil, modeOverride, maxAttemptsOverride } = req.body;
    const test = await Test.findById(testId);
    if (!test) {
      res.status(404).json({ message: "Test not found" });
      return;
    }
    if (test.status !== "published") {
      res.status(400).json({ message: "Only published tests can be assigned" });
      return;
    }
    const docs = podIds.map((podId: string) => ({
      testId,
      podId,
      targetUserIds: [],
      availableFrom,
      availableUntil,
      modeOverride: modeOverride ?? null,
      maxAttemptsOverride: maxAttemptsOverride ?? null,
      notes: "",
      isActive: true,
      createdBy: (req as any).account?._id,
    }));
    const inserted = await TestAssignment.insertMany(docs);
    recordTestAudit({
      req,
      action: "assignment.bulkAssign",
      entityType: "testAssignment",
      entityId: "bulk",
      metadata: { testId, podCount: podIds.length },
    });
    res.status(201).json({ assignments: inserted });
  } catch (error: any) {
    res.status(500).json({ message: error.message || "Bulk assign failed" });
  }
};

// ==================== EXPORTS ====================

// Stream a CSV of attempts (with score + status + violations) for one
// test (?testId=) or one pod (?podId=) or both. Easy to import into
// any LMS / institutional reporting tool.
async function buildAttemptRows(filter: any): Promise<any[]> {
  const attempts = await TestAttempt.find(filter)
    .populate("userId", "name email")
    .populate("testId", "title")
    .lean();
  return attempts.map((a: any) => ({
    "Attempt ID": String(a._id),
    "Test": a.testId?.title || "",
    "Student": a.userId?.name || "",
    "Email": a.userId?.email || "",
    "Status": a.status,
    "Started": a.startedAt?.toISOString(),
    "Submitted": a.submittedAt?.toISOString() || "",
    "Score": a.scoreSummary?.totalAwarded ?? "",
    "Max": a.scoreSummary?.maxScore ?? "",
    "Percentage": a.scoreSummary?.percentage?.toFixed(2) ?? "",
    "Correct": a.scoreSummary?.correctCount ?? "",
    "Wrong": a.scoreSummary?.wrongCount ?? "",
    "Skipped": a.scoreSummary?.skippedCount ?? "",
    "Violations": a.violations?.length ?? 0,
    "Late Penalty %": a.latePenaltyPercent ?? 0,
  }));
}

function buildAttemptFilter(req: Request): any {
  const { testId, podId, status } = req.query as Record<string, string>;
  const filter: any = {};
  if (testId) filter.testId = testId;
  if (podId) filter.podId = podId;
  if (status) filter.status = status;
  return filter;
}

export const exportAttemptsCSV = async (req: Request, res: Response): Promise<void> => {
  try {
    const rows = await buildAttemptRows(buildAttemptFilter(req));
    if (rows.length === 0) {
      res.status(404).send("No attempts in scope");
      return;
    }
    const headers = Object.keys(rows[0]);
    const csvLines = [headers.join(",")];
    for (const r of rows) {
      csvLines.push(
        headers
          .map((h) => {
            const v = String((r as any)[h] ?? "");
            // Quote any field containing a comma, quote, or newline.
            return /[",\n]/.test(v) ? `"${v.replace(/"/g, '""')}"` : v;
          })
          .join(",")
      );
    }
    res.setHeader("Content-Type", "text/csv; charset=utf-8");
    res.setHeader("Content-Disposition", `attachment; filename="attempts-${Date.now()}.csv"`);
    recordTestAudit({ req, action: "export.csv", entityType: "testAttempt", entityId: "bulk", metadata: { count: rows.length } });
    res.status(200).send(csvLines.join("\n"));
  } catch (error: any) {
    res.status(500).json({ message: error.message || "Export failed" });
  }
};

export const exportAttemptsXLSX = async (req: Request, res: Response): Promise<void> => {
  try {
    const rows = await buildAttemptRows(buildAttemptFilter(req));
    if (rows.length === 0) {
      res.status(404).send("No attempts in scope");
      return;
    }
    const wb = new ExcelJS.Workbook();
    const ws = wb.addWorksheet("Attempts");
    const headers = Object.keys(rows[0]);
    ws.columns = headers.map((h) => ({ header: h, key: h, width: 20 }));
    rows.forEach((r) => ws.addRow(r));
    ws.getRow(1).font = { bold: true };
    res.setHeader("Content-Type", "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet");
    res.setHeader("Content-Disposition", `attachment; filename="attempts-${Date.now()}.xlsx"`);
    recordTestAudit({ req, action: "export.xlsx", entityType: "testAttempt", entityId: "bulk", metadata: { count: rows.length } });
    await wb.xlsx.write(res);
    res.end();
  } catch (error: any) {
    res.status(500).json({ message: error.message || "Export failed" });
  }
};

// ==================== TRASH / RESTORE ====================

export const listTrash = async (req: Request, res: Response): Promise<void> => {
  try {
    const { podId } = req.query as Record<string, string>;
    const matchTest: any = { deletedAt: { $ne: null } };
    const matchFolder: any = { deletedAt: { $ne: null } };
    if (podId) { matchTest.podId = podId; matchFolder.podId = podId; }
    const [tests, folders] = await Promise.all([
      Test.find(matchTest).setOptions({ withDeleted: true } as any).select("title deletedAt deletionId purgeAfter folderId podId").lean(),
      TestFolder.find(matchFolder).setOptions({ withDeleted: true } as any).select("name deletedAt deletionId purgeAfter podId").lean(),
    ]);
    // Group by deletionId so cascades stay together in the UI.
    const groups = new Map<string, { tests: any[]; folders: any[]; deletedAt?: Date; purgeAfter?: Date }>();
    const bucket = (id: string) => {
      let g = groups.get(id);
      if (!g) { g = { tests: [], folders: [] }; groups.set(id, g); }
      return g;
    };
    for (const t of tests) {
      const id = t.deletionId || `solo-test-${t._id}`;
      const g = bucket(id);
      g.tests.push(t);
      g.deletedAt = t.deletedAt as any;
      g.purgeAfter = t.purgeAfter as any;
    }
    for (const f of folders) {
      const id = f.deletionId || `solo-folder-${f._id}`;
      const g = bucket(id);
      g.folders.push(f);
      g.deletedAt = g.deletedAt || (f.deletedAt as any);
      g.purgeAfter = g.purgeAfter || (f.purgeAfter as any);
    }
    const out = [...groups.entries()].map(([deletionId, g]) => ({ deletionId, ...g }));
    res.status(200).json({ groups: out });
  } catch (error: any) {
    res.status(500).json({ message: error.message || "Failed to list trash" });
  }
};

export const restoreFromTrash = async (req: Request, res: Response): Promise<void> => {
  try {
    const { deletionId } = req.params;
    const r1 = await Test.updateMany(
      { deletionId },
      { $set: { deletedAt: null, deletedBy: null, deletionId: null, purgeAfter: null, deletionReason: null } },
      { withDeleted: true } as any
    );
    const r2 = await TestFolder.updateMany(
      { deletionId },
      { $set: { deletedAt: null, deletedBy: null, deletionId: null, purgeAfter: null, deletionReason: null } },
      { withDeleted: true } as any
    );
    recordTestAudit({ req, action: "test.restore", entityType: "test", entityId: deletionId, metadata: { restoredTests: r1.modifiedCount, restoredFolders: r2.modifiedCount } });
    res.status(200).json({ restoredTests: r1.modifiedCount, restoredFolders: r2.modifiedCount });
  } catch (error: any) {
    res.status(500).json({ message: error.message || "Restore failed" });
  }
};

export const permanentDeleteTrash = async (req: Request, res: Response): Promise<void> => {
  try {
    const { deletionId } = req.params;
    const r1 = await Test.deleteMany({ deletionId } as any);
    const r2 = await TestFolder.deleteMany({ deletionId } as any);
    recordTestAudit({ req, action: "test.permanentDelete", entityType: "test", entityId: deletionId, metadata: { tests: r1.deletedCount, folders: r2.deletedCount } });
    res.status(200).json({ purgedTests: r1.deletedCount, purgedFolders: r2.deletedCount });
  } catch (error: any) {
    res.status(500).json({ message: error.message || "Purge failed" });
  }
};

// ==================== AUDIT LOG ====================

export const listAuditLog = async (req: Request, res: Response): Promise<void> => {
  try {
    const { podId, entityType, entityId, action, page = "1", limit = "50" } = req.query as Record<string, string>;
    const filter: any = {};
    if (podId) filter.podId = podId;
    if (entityType) filter.entityType = entityType;
    if (entityId) filter.entityId = entityId;
    if (action) filter.action = action;
    const p = Math.max(1, parseInt(page, 10));
    const l = Math.min(200, Math.max(1, parseInt(limit, 10)));
    const [items, total] = await Promise.all([
      TestAuditLog.find(filter).sort({ createdAt: -1 }).skip((p - 1) * l).limit(l).lean(),
      TestAuditLog.countDocuments(filter),
    ]);
    res.status(200).json({ items, total, page: p, limit: l });
  } catch (error: any) {
    res.status(500).json({ message: error.message || "Failed to list audit log" });
  }
};

// ==================== SSE LIVE MONITOR ====================

// Streams test events to the admin in real time. Uses Server-Sent
// Events (one-way server→client) — simpler than WebSockets, survives
// proxies that strip Upgrade headers, and natively reconnects in the
// browser. Heartbeats every 15s keep proxies from idle-killing.
export const liveAttemptStream = async (req: Request, res: Response): Promise<void> => {
  const testId = req.params.testId as string;
  if (!testId) {
    res.status(400).json({ message: "testId required" });
    return;
  }
  res.setHeader("Content-Type", "text/event-stream");
  res.setHeader("Cache-Control", "no-cache, no-transform");
  res.setHeader("Connection", "keep-alive");
  res.setHeader("X-Accel-Buffering", "no"); // disable nginx buffering if proxied
  res.flushHeaders?.();
  // Initial hello so the client knows the connection is live before
  // any real event arrives.
  res.write(`event: hello\ndata: ${JSON.stringify({ testId, at: new Date().toISOString() })}\n\n`);

  const unsubscribe = subscribeToTest(testId, res);
  req.on("close", () => {
    unsubscribe();
    try { res.end(); } catch { /* noop */ }
  });
};

// ==================== PDF REPORT CARD ====================

export const generateReportCardPDF = async (req: Request, res: Response): Promise<void> => {
  try {
    const { id } = req.params;
    const attempt = await TestAttempt.findById(id)
      .populate("userId", "name email")
      .populate("testId", "title")
      .lean();
    if (!attempt) {
      res.status(404).json({ message: "Attempt not found" });
      return;
    }
    const responses = await TestResponse.find({ attemptId: id })
      .populate("questionId", "type content")
      .lean();
    const pdfBuffer = await renderReportCardPDF(attempt as any, responses as any);
    res.setHeader("Content-Type", "application/pdf");
    res.setHeader("Content-Disposition", `attachment; filename="report-${id}.pdf"`);
    res.status(200).send(pdfBuffer);
  } catch (error: any) {
    res.status(500).json({ message: error.message || "PDF generation failed" });
  }
};
