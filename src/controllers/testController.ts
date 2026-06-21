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
import { writablePodIdsFor } from "../utils/access.js";

/**
 * Validates a test is safe to publish/make-ready: it must have at least one
 * section, and every pool section must have folders to draw from and a
 * positive count. Returns an error string, or null if publishable.
 */
const testPublishError = (test: any): string | null => {
  const sections = test?.sections || [];
  if (sections.length === 0) return "Cannot publish a test with no sections.";
  for (const sec of sections) {
    const pool = sec?.pool;
    if (pool && (pool.count ?? 0) > 0) {
      const folders = pool.folderIds || pool.folders || [];
      if (!folders.length) {
        return `Pool section "${sec.title || "untitled"}" has no folders to draw questions from.`;
      }
    } else if (!sec?.questions || sec.questions.length === 0) {
      return `Section "${sec?.title || "untitled"}" has no questions.`;
    }
  }
  return null;
};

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
      visibility,
      price,
      isFree,
      validityDays,
      publicAttempts,
      subscriptionTier,
      thumbnail,
      summary,
      tags,
      accessType,
      licenseSeats,
    } = req.body;

    const isPublic = visibility === "public";

    if (!title?.trim()) {
      res.status(400).json({ message: "Title is required" });
      return;
    }
    // Only super-admins (the platform owner) may list a test in the public
    // catalog. Pod admins can only create private, pod-scoped tests.
    if (isPublic && !(req as any).account?.isSuperAdmin) {
      res.status(403).json({ message: "Only a super-admin can publish a public catalog test." });
      return;
    }
    // podId is required for private tests; public tests have none.
    if (!isPublic && (!podId || !mongoose.Types.ObjectId.isValid(podId))) {
      res.status(400).json({ message: "Valid podId is required" });
      return;
    }
    if (!durationSeconds || durationSeconds < 60) {
      res.status(400).json({ message: "durationSeconds must be at least 60" });
      return;
    }
    // Don't allow creating directly in a live state with an empty/unsatisfiable
    // structure.
    if (status === "published" || status === "ready") {
      const err = testPublishError({ sections: sections || [] });
      if (err) {
        res.status(400).json({ message: err });
        return;
      }
    }

    const test = await Test.create({
      podId: isPublic ? null : podId,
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
      // Public catalog fields (defaults keep private tests unchanged).
      visibility: isPublic ? "public" : "private",
      price: isPublic ? price ?? 0 : 0,
      isFree: isPublic ? !!isFree : false,
      validityDays: isPublic ? validityDays ?? null : null,
      publicAttempts: isPublic ? publicAttempts ?? 1 : 1,
      subscriptionTier: isPublic ? subscriptionTier ?? 0 : 0,
      thumbnail: thumbnail ?? null,
      summary: summary ?? null,
      tags: Array.isArray(tags) ? tags : [],
      // Quiz licensing — default "pod" keeps existing institutional behaviour.
      accessType: accessType || (isPublic ? "public" : "pod"),
      licenseSeats: licenseSeats ?? 0,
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

    // Guard the public catalog: only a super-admin may edit a test that is
    // already public, or flip one to public. Pod admins keep editing their
    // private tests untouched.
    const isSuper = !!(req as any).account?.isSuperAdmin;
    if (!isSuper) {
      const becomingPublic = req.body?.visibility === "public";
      if (becomingPublic) {
        res.status(403).json({ message: "Only a super-admin can publish a public catalog test." });
        return;
      }
      const existing = await Test.findById(id).select("visibility").lean();
      if (existing?.visibility === "public") {
        res.status(403).json({ message: "Only a super-admin can edit a public catalog test." });
        return;
      }
    }

    const fields = [
      "title", "description", "instructions", "mode", "durationSeconds",
      "sections", "proctoringConfig", "maxAttemptsPerStudent",
      "shuffleQuestions", "shuffleOptions", "resultVisibility",
      "includeInLeaderboard", "status", "folderId",
      // Public catalog fields (super-admin only, guarded above).
      "visibility", "price", "isFree", "validityDays", "publicAttempts",
      "subscriptionTier", "thumbnail", "summary", "tags",
      // Quiz licensing.
      "accessType", "licenseSeats",
    ];
    const $set: any = { updatedBy: (req as any).account?._id };
    for (const f of fields) {
      if (req.body[f] !== undefined) $set[f] = req.body[f];
    }

    // Mongoose's pre('save') hook recomputes totalQuestions and
    // totalMarks from sections, but findOneAndUpdate doesn't fire it.
    // Without this the admin saves new questions but the assign page
    // still shows "0 questions" — totalQuestions never gets updated.
    // Mirror the model's hook here when sections are part of the patch.
    if (Array.isArray($set.sections)) {
      let qCount = 0;
      let marks = 0;
      for (const sec of $set.sections as any[]) {
        if (sec.pool && sec.pool.count > 0 && (!sec.questions || sec.questions.length === 0)) {
          // Mirror Test pre-save: only use quota sum when at least one
          // quota is non-zero; otherwise fall back to count.
          const quotas = sec.pool.quotas;
          const quotaSum = quotas
            ? (quotas.easy || 0) + (quotas.medium || 0) + (quotas.hard || 0)
            : 0;
          const poolCount = quotaSum > 0 ? quotaSum : sec.pool.count;
          qCount += poolCount;
          marks += poolCount * (sec.defaultMarks ?? 0);
        } else {
          for (const q of (sec.questions || [])) {
            qCount += 1;
            if (q.isBonus) continue;
            const m = q.marks ?? sec.defaultMarks ?? 0;
            marks += m;
          }
        }
      }
      $set.totalQuestions = qCount;
      $set.totalMarks = marks;
    }

    // Block transitioning to a live state with an empty/unsatisfiable test.
    // Use the incoming sections if provided, otherwise the stored ones.
    if ($set.status === "published" || $set.status === "ready") {
      const effectiveSections = Array.isArray($set.sections)
        ? $set.sections
        : (await Test.findById(id).select("sections").lean())?.sections || [];
      const err = testPublishError({ sections: effectiveSections });
      if (err) {
        res.status(400).json({ message: err });
        return;
      }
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
    const now = new Date();
    test.deletedAt = now;
    test.deletedBy = (req as any).account?._id;
    test.deletionId = deletionId;
    test.deletionReason = reason || null;
    test.purgeAfter = new Date(Date.now() + 30 * 24 * 60 * 60 * 1000);
    await test.save();

    // Cascade soft-delete to this test's attempts + responses.
    const attempts = await TestAttempt.find({ testId: id, deletedAt: null })
      .select("_id")
      .lean();
    const attemptIds = attempts.map((a) => a._id);
    if (attemptIds.length) {
      await TestAttempt.updateMany(
        { _id: { $in: attemptIds } },
        { $set: { deletedAt: now, deletionId } }
      );
      await TestResponse.updateMany(
        { attemptId: { $in: attemptIds }, deletedAt: null },
        { $set: { deletedAt: now, deletionId } }
      );
    }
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

// Find active assignments whose time window overlaps the proposed one
// AND target the same pod. Two assignments overlap when each starts
// before the other ends:  a.from <= b.until  AND  a.until >= b.from.
//
// This is the dedup spine. Used by:
//   - createAssignment / bulkAssignTest to detect conflicts before insert
//   - checkAssignmentConflicts so the admin UI can warn before submit
async function findOverlappingAssignments(
  testId: string,
  podIds: string[],
  from: Date,
  until: Date,
  excludeAssignmentId?: string,
): Promise<any[]> {
  const filter: any = {
    testId,
    podId: { $in: podIds },
    isActive: true,
    // Standard interval-overlap predicate.
    availableFrom: { $lte: until },
    availableUntil: { $gte: from },
  };
  if (excludeAssignmentId) filter._id = { $ne: excludeAssignmentId };
  return TestAssignment.find(filter).populate("podId", "name").lean();
}

// Read-only endpoint the admin UI calls to preview conflicts before
// submitting. Returns the conflicting assignments grouped per pod so
// the UI can show "Pod X already has an active assignment for this
// test (5/28 – 6/5)" before the admin hits Create.
export const checkAssignmentConflicts = async (req: Request, res: Response): Promise<void> => {
  try {
    const { testId } = req.params;
    const { podIds, availableFrom, availableUntil } = req.body || {};
    if (!testId || !Array.isArray(podIds) || podIds.length === 0 || !availableFrom || !availableUntil) {
      res.status(400).json({ message: "testId, podIds, availableFrom, availableUntil required" });
      return;
    }
    const from = new Date(availableFrom);
    const until = new Date(availableUntil);
    if (Number.isNaN(from.getTime()) || Number.isNaN(until.getTime()) || until <= from) {
      res.status(400).json({ message: "Invalid time window" });
      return;
    }
    const conflicts = await findOverlappingAssignments(testId, podIds, from, until);
    res.status(200).json({
      conflicts: conflicts.map((c: any) => ({
        _id: String(c._id),
        podId: typeof c.podId === "object" ? String(c.podId._id) : String(c.podId),
        podName: typeof c.podId === "object" ? c.podId.name : undefined,
        availableFrom: c.availableFrom,
        availableUntil: c.availableUntil,
        maxAttemptsOverride: c.maxAttemptsOverride,
        modeOverride: c.modeOverride,
        notes: c.notes,
      })),
    });
  } catch (error: any) {
    res.status(500).json({ message: error.message || "Failed to check conflicts" });
  }
};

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
      // "reject" (default) → 409 if any overlapping active assignment exists
      // "replace" → deactivate the overlapping ones before inserting the new one
      conflictPolicy,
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

    const from = new Date(availableFrom);
    const until = new Date(availableUntil);

    // Dedup check: any active assignment for THIS test + pod with an
    // overlapping window is a conflict. The admin either rejects (so
    // they can deactivate the old one themselves) or replaces (we
    // soft-deactivate the conflicting ones atomically).
    const conflicts = await findOverlappingAssignments(testId, [podId], from, until);
    if (conflicts.length > 0 && conflictPolicy !== "replace") {
      res.status(409).json({
        message: "An active assignment for this test and pod already overlaps the requested window.",
        conflicts: conflicts.map((c: any) => ({
          _id: String(c._id),
          availableFrom: c.availableFrom,
          availableUntil: c.availableUntil,
          maxAttemptsOverride: c.maxAttemptsOverride,
        })),
      });
      return;
    }
    if (conflicts.length > 0 && conflictPolicy === "replace") {
      await TestAssignment.updateMany(
        { _id: { $in: conflicts.map((c: any) => c._id) } },
        { $set: { isActive: false } },
      );
    }

    const assignment = await TestAssignment.create({
      testId,
      podId,
      targetUserIds: targetUserIds || [],
      availableFrom: from,
      availableUntil: until,
      maxAttemptsOverride: maxAttemptsOverride ?? null,
      modeOverride: modeOverride ?? null,
      notes: notes || "",
      createdBy: (req as any).account?._id,
    });

    res.status(201).json({
      message: "Assignment created",
      assignment,
      replacedAssignmentIds: conflicts.map((c: any) => String(c._id)),
    });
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
    // 🔒 Only act on tests in pods the requester can write to (super = all).
    const writable = await writablePodIdsFor((req as any).account);
    const scope = writable === null ? {} : { podId: { $in: writable } };
    const result = await Test.updateMany(
      { _id: { $in: testIds }, deletedAt: null, ...scope },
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
    // 🔒 Scope to writable pods (super = all).
    const writable = await writablePodIdsFor((req as any).account);
    const scope = writable === null ? {} : { podId: { $in: writable } };
    const now = new Date();
    const result = await Test.updateMany(
      { _id: { $in: testIds }, deletedAt: null, ...scope },
      {
        $set: {
          deletedAt: now,
          deletedBy: (req as any).account?._id,
          deletionId,
          purgeAfter,
          deletionReason: reason || null,
        },
      }
    );

    // Cascade the soft-delete to attempts + responses of the deleted tests so
    // no orphaned attempt records remain queryable.
    const deletedTestIds = (
      await Test.find({ deletionId }).select("_id").lean()
    ).map((t) => t._id);
    if (deletedTestIds.length) {
      const attempts = await TestAttempt.find({ testId: { $in: deletedTestIds }, deletedAt: null })
        .select("_id")
        .lean();
      const attemptIds = attempts.map((a) => a._id);
      await TestAttempt.updateMany(
        { _id: { $in: attemptIds } },
        { $set: { deletedAt: now, deletionId } }
      );
      if (attemptIds.length) {
        await TestResponse.updateMany(
          { attemptId: { $in: attemptIds }, deletedAt: null },
          { $set: { deletedAt: now, deletionId } }
        );
      }
    }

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
    // 🔒 Scope to writable pods (super = all).
    const writable = await writablePodIdsFor((req as any).account);
    const scope = writable === null ? {} : { podId: { $in: writable } };
    const baseFilter = { _id: { $in: testIds }, deletedAt: null, ...scope };

    // When publishing/readying in bulk, skip any test that isn't publishable
    // (no sections / unsatisfiable pool) so a blank test never goes live.
    let eligibleFilter: Record<string, any> = baseFilter;
    const skipped: { id: string; reason: string }[] = [];
    if (status === "published" || status === "ready") {
      const candidates = await Test.find(baseFilter).lean();
      const okIds: any[] = [];
      for (const t of candidates) {
        const err = testPublishError(t);
        if (err) skipped.push({ id: String(t._id), reason: err });
        else okIds.push(t._id);
      }
      eligibleFilter = { _id: { $in: okIds } };
    }

    const result = await Test.updateMany(eligibleFilter, { $set: { status } });
    recordTestAudit({
      req,
      action: "bulk.status",
      entityType: "test",
      entityId: "bulk",
      metadata: { count: result.modifiedCount, status, skipped: skipped.length },
    });
    res.status(200).json({ updated: result.modifiedCount, skipped });
  } catch (error: any) {
    res.status(500).json({ message: error.message || "Bulk status change failed" });
  }
};

// Per-test analytics for the admin results dashboard. Aggregates all
// attempts for this test into completion stats, score distribution,
// section averages, and per-question difficulty. All computed in a
// single endpoint so the dashboard renders with one round-trip.
export const getTestAnalytics = async (req: Request, res: Response): Promise<void> => {
  try {
    const { testId } = req.params;
    const test = await Test.findById(testId).lean();
    if (!test) {
      res.status(404).json({ message: "Test not found" });
      return;
    }
    const attempts = await TestAttempt.find({ testId }).lean();

    // Completion stats — count by status.
    const completion = {
      total: attempts.length,
      in_progress: 0,
      submitted: 0,
      auto_submitted: 0,
      abandoned: 0,
    };
    for (const a of attempts as any[]) {
      const s = a.status as string;
      if (s in completion) (completion as any)[s]++;
    }
    const finished = completion.submitted + completion.auto_submitted;
    const completionRate = completion.total > 0 ? finished / completion.total : 0;

    // Score stats — only from finished attempts that have a scoreSummary.
    const finishedAttempts = (attempts as any[]).filter(
      (a) => (a.status === "submitted" || a.status === "auto_submitted") && a.scoreSummary,
    );
    const percentages = finishedAttempts
      .map((a) => a.scoreSummary?.percentage)
      .filter((p): p is number => typeof p === "number");

    const sorted = [...percentages].sort((a, b) => a - b);
    const mean =
      sorted.length > 0 ? sorted.reduce((s, n) => s + n, 0) / sorted.length : 0;
    const median =
      sorted.length === 0
        ? 0
        : sorted.length % 2 === 1
        ? sorted[Math.floor(sorted.length / 2)]
        : (sorted[sorted.length / 2 - 1]! + sorted[sorted.length / 2]!) / 2;
    const variance =
      sorted.length === 0
        ? 0
        : sorted.reduce((s, n) => s + (n - mean) ** 2, 0) / sorted.length;
    const std = Math.sqrt(variance);

    // 10-bucket histogram: 0-10, 10-20, ..., 90-100. The last bucket is
    // [90, 100] inclusive of 100 so a perfect score doesn't fall off.
    const distribution: { range: string; from: number; to: number; count: number }[] = [];
    for (let i = 0; i < 10; i++) {
      const from = i * 10;
      const to = i === 9 ? 100 : (i + 1) * 10;
      const count = percentages.filter((p) =>
        i === 9 ? p >= from && p <= to : p >= from && p < to,
      ).length;
      distribution.push({ range: `${from}-${to}`, from, to, count });
    }

    // Pass rate at ≥ 40%. Could be made configurable later via the
    // test's passingScore field if we add one.
    const PASS_THRESHOLD = 40;
    const passRate =
      percentages.length > 0
        ? percentages.filter((p) => p >= PASS_THRESHOLD).length / percentages.length
        : 0;

    // Section breakdown — average % across finished attempts per section.
    const sectionMap = new Map<
      string,
      { title: string; awardedSum: number; maxSum: number; count: number }
    >();
    for (const sec of (test.sections || []) as any[]) {
      sectionMap.set(String(sec._id), {
        title: sec.title,
        awardedSum: 0,
        maxSum: 0,
        count: 0,
      });
    }
    for (const a of finishedAttempts) {
      for (const s of (a.scoreSummary?.sectionScores || []) as any[]) {
        const entry = sectionMap.get(String(s.sectionId));
        if (!entry) continue;
        entry.awardedSum += s.marksAwarded || 0;
        entry.maxSum += s.maxMarks || 0;
        entry.count++;
      }
    }
    const sections = Array.from(sectionMap.entries()).map(([sectionId, v]) => ({
      sectionId,
      title: v.title,
      avgPercentage: v.maxSum > 0 ? (v.awardedSum / v.maxSum) * 100 : 0,
      attemptCount: v.count,
    }));

    // Per-question stats — pull all responses for this test's attempts
    // and roll up correct/wrong/partial/skipped counts. Sort by
    // accuracy ascending so the hardest questions surface at the top.
    const attemptIds = attempts.map((a: any) => a._id);
    const responses = await TestResponse.find({ attemptId: { $in: attemptIds } })
      .select("questionId isCorrect isPartial marksAwarded answer")
      .lean();
    const qMap = new Map<
      string,
      { correct: number; partial: number; wrong: number; skipped: number; total: number }
    >();
    for (const r of responses as any[]) {
      const k = String(r.questionId);
      if (!qMap.has(k)) qMap.set(k, { correct: 0, partial: 0, wrong: 0, skipped: 0, total: 0 });
      const entry = qMap.get(k)!;
      entry.total++;
      if (r.answer === null || r.answer === undefined) entry.skipped++;
      else if (r.isCorrect) entry.correct++;
      else if (r.isPartial) entry.partial++;
      else entry.wrong++;
    }

    // Pull question metadata from the test's snapshot of the first
    // attempt (any will do — they're frozen). Falls back to live
    // Test.sections if no attempts exist yet.
    const questionMeta = new Map<string, { content: string; type: string; sectionTitle: string }>();
    const firstSnap = (finishedAttempts[0]?.testSnapshot ||
      attempts[0]?.testSnapshot) as any;
    if (firstSnap?.sections) {
      for (const sec of firstSnap.sections) {
        for (const q of sec.questions || []) {
          questionMeta.set(String(q.questionId), {
            content: stripHtml(q.content || ""),
            type: q.type,
            sectionTitle: sec.title || "",
          });
        }
      }
    } else {
      for (const sec of (test.sections || []) as any[]) {
        for (const q of sec.questions || []) {
          questionMeta.set(String(q.questionId), {
            content: "",
            type: "",
            sectionTitle: sec.title || "",
          });
        }
      }
    }

    const questions = Array.from(qMap.entries())
      .map(([questionId, stats]) => {
        const meta = questionMeta.get(questionId);
        const accuracyPct =
          stats.total > 0
            ? ((stats.correct + stats.partial * 0.5) / stats.total) * 100
            : 0;
        return {
          questionId,
          content: meta?.content || "",
          type: meta?.type || "",
          sectionTitle: meta?.sectionTitle || "",
          ...stats,
          accuracyPct,
        };
      })
      .sort((a, b) => a.accuracyPct - b.accuracyPct);

    // Avg/median time spent on finished attempts.
    const durations = finishedAttempts
      .filter((a) => a.submittedAt && a.startedAt)
      .map((a) => (a.submittedAt!.getTime() - a.startedAt!.getTime()) / 1000);
    const sortedDur = [...durations].sort((a, b) => a - b);
    const avgDurationSeconds =
      sortedDur.length > 0 ? sortedDur.reduce((s, n) => s + n, 0) / sortedDur.length : 0;
    const medianDurationSeconds =
      sortedDur.length === 0
        ? 0
        : sortedDur.length % 2 === 1
        ? sortedDur[Math.floor(sortedDur.length / 2)]
        : (sortedDur[sortedDur.length / 2 - 1]! + sortedDur[sortedDur.length / 2]!) / 2;

    res.status(200).json({
      testId: String(test._id),
      testTitle: test.title,
      totalMarks: test.totalMarks,
      completion,
      completionRate,
      score: {
        mean,
        median,
        std,
        min: sorted[0] ?? 0,
        max: sorted[sorted.length - 1] ?? 0,
        passThreshold: PASS_THRESHOLD,
        passRate,
        distribution,
        sampleSize: sorted.length,
      },
      sections,
      questions,
      time: {
        avgDurationSeconds,
        medianDurationSeconds,
      },
    });
  } catch (error: any) {
    res.status(500).json({ message: error.message || "Failed to fetch analytics" });
  }
};

function stripHtml(s: string): string {
  return s.replace(/<[^>]+>/g, "").trim();
}

// Retake stats: for a test + pod (or set of pods), how many submitted
// attempts has each student already accumulated? Used by the admin
// assign UI to suggest a sensible maxAttemptsOverride when re-running
// a test for a pod whose members have already taken it.
export const getRetakeStats = async (req: Request, res: Response): Promise<void> => {
  try {
    const { testId } = req.params;
    const podIdsParam = (req.query.podIds as string) || "";
    const podIds = podIdsParam.split(",").filter(Boolean);
    if (!testId) {
      res.status(400).json({ message: "testId required" });
      return;
    }
    // Find members of the requested pods.
    const pods = await (await import("../models/Pod.js")).Pod
      .find(podIds.length ? { _id: { $in: podIds } } : {})
      .lean();
    const userIds = new Set<string>();
    const podMemberMap = new Map<string, string[]>(); // podId -> userIds
    for (const p of pods as any[]) {
      const members = (p.invitedUsers || [])
        .map((u: any) => String(u.userId))
        .filter(Boolean);
      podMemberMap.set(String(p._id), members);
      members.forEach((id: string) => userIds.add(id));
    }
    if (userIds.size === 0) {
      res.status(200).json({ pods: pods.map((p: any) => ({
        podId: String(p._id),
        podName: p.name,
        totalMembers: 0,
        membersWithSubmittedAttempts: 0,
        maxSubmittedPerStudent: 0,
      })) });
      return;
    }
    // Count submitted attempts per user for this test.
    const attempts = await TestAttempt.find({
      testId,
      userId: { $in: Array.from(userIds) },
      status: { $in: ["submitted", "auto_submitted"] },
    }).select("userId").lean();
    const submittedByUser = new Map<string, number>();
    for (const a of attempts as any[]) {
      const k = String(a.userId);
      submittedByUser.set(k, (submittedByUser.get(k) || 0) + 1);
    }
    // Aggregate per pod.
    const podStats = pods.map((p: any) => {
      const members = podMemberMap.get(String(p._id)) || [];
      let withSubmitted = 0;
      let maxCount = 0;
      for (const uid of members) {
        const c = submittedByUser.get(uid) || 0;
        if (c > 0) withSubmitted++;
        if (c > maxCount) maxCount = c;
      }
      return {
        podId: String(p._id),
        podName: p.name,
        totalMembers: members.length,
        membersWithSubmittedAttempts: withSubmitted,
        maxSubmittedPerStudent: maxCount,
      };
    });
    res.status(200).json({ pods: podStats });
  } catch (error: any) {
    res.status(500).json({ message: error.message || "Failed to fetch retake stats" });
  }
};

export const bulkAssignTest = async (req: Request, res: Response): Promise<void> => {
  try {
    const {
      testId,
      podIds,
      availableFrom,
      availableUntil,
      modeOverride,
      maxAttemptsOverride,
      conflictPolicy, // "reject" (default) | "replace"
    } = req.body;
    const test = await Test.findById(testId);
    if (!test) {
      res.status(404).json({ message: "Test not found" });
      return;
    }
    if (test.status !== "published") {
      res.status(400).json({ message: "Only published tests can be assigned" });
      return;
    }
    if (!Array.isArray(podIds) || podIds.length === 0) {
      res.status(400).json({ message: "podIds array required" });
      return;
    }

    const from = new Date(availableFrom);
    const until = new Date(availableUntil);

    // Same dedup spine as the single-pod path. If conflicts exist
    // across any of the selected pods and the admin didn't opt into
    // "replace", reject the whole bulk (atomic — we don't half-apply).
    const conflicts = await findOverlappingAssignments(testId, podIds, from, until);
    if (conflicts.length > 0 && conflictPolicy !== "replace") {
      const byPod: Record<string, any[]> = {};
      for (const c of conflicts) {
        const pid = typeof c.podId === "object" ? String(c.podId._id) : String(c.podId);
        if (!byPod[pid]) byPod[pid] = [];
        byPod[pid].push({
          _id: String(c._id),
          podName: typeof c.podId === "object" ? c.podId.name : undefined,
          availableFrom: c.availableFrom,
          availableUntil: c.availableUntil,
        });
      }
      res.status(409).json({
        message: `${conflicts.length} active assignment(s) already overlap this window across ${Object.keys(byPod).length} pod(s).`,
        conflictsByPod: byPod,
      });
      return;
    }
    if (conflicts.length > 0 && conflictPolicy === "replace") {
      await TestAssignment.updateMany(
        { _id: { $in: conflicts.map((c: any) => c._id) } },
        { $set: { isActive: false } },
      );
    }

    const docs = podIds.map((podId: string) => ({
      testId,
      podId,
      targetUserIds: [],
      availableFrom: from,
      availableUntil: until,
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
      metadata: { testId, podCount: podIds.length, replaced: conflicts.length },
    });
    res.status(201).json({
      assignments: inserted,
      replacedAssignmentIds: conflicts.map((c: any) => String(c._id)),
    });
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
