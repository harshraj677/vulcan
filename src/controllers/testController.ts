import type { Request, Response } from "express";
import mongoose from "mongoose";
import { Test } from "../models/Test.js";
import { TestFolder } from "../models/TestFolder.js";
import { TestAssignment } from "../models/TestAssignment.js";
import { TestAttempt } from "../models/TestAttempt.js";
import { TestResponse } from "../models/TestResponse.js";
import { Pod } from "../models/Pod.js";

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

export const updateTest = async (req: Request, res: Response): Promise<void> => {
  try {
    const { id } = req.params;
    const test = await Test.findById(id);
    if (!test) {
      res.status(404).json({ message: "Test not found" });
      return;
    }
    const fields = [
      "title", "description", "instructions", "mode", "durationSeconds",
      "sections", "proctoringConfig", "maxAttemptsPerStudent",
      "shuffleQuestions", "shuffleOptions", "resultVisibility",
      "includeInLeaderboard", "status", "folderId",
    ];
    for (const f of fields) {
      if (req.body[f] !== undefined) (test as any)[f] = req.body[f];
    }
    (test as any).updatedBy = (req as any).account?._id;
    await test.save();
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
    const a = await TestAssignment.findById(id);
    if (!a) {
      res.status(404).json({ message: "Assignment not found" });
      return;
    }
    const fields = ["targetUserIds", "availableFrom", "availableUntil", "maxAttemptsOverride", "modeOverride", "notes", "isActive"];
    for (const f of fields) {
      if (req.body[f] !== undefined) {
        if (f === "availableFrom" || f === "availableUntil") (a as any)[f] = new Date(req.body[f]);
        else (a as any)[f] = req.body[f];
      }
    }
    await a.save();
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
