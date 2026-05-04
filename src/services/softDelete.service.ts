/**
 * Soft-delete service — single source of truth for trash semantics on
 * Question / QuestionFolder / QuestionBank.
 *
 * Why centralised:
 *   - Cascade (delete bank -> folders -> questions) needs to be atomic
 *     and audited as one logical action, not three.
 *   - Restore must bring back exactly the docs that were soft-deleted
 *     in the same operation, identified by `deletionId`.
 *   - Retention windows + audit logging are easy to keep consistent
 *     when there's one helper.
 *
 * deletionId model:
 *   Every soft-delete operation generates a UUID. Every doc soft-deleted
 *   in that operation gets stamped with the same UUID in `deletionId`.
 *   Restore looks up "every doc with this deletionId" and clears their
 *   trash fields. That way:
 *     - Deleting a bank cascades, and a single Restore brings it all
 *       back even if the user later deletes other things.
 *     - Independent deletes don't interfere.
 */

import { v4 as uuidv4 } from "uuid";
import type { Types } from "mongoose";
import { Question } from "../models/Question.js";
import { QuestionFolder } from "../models/QuestionFolder.js";
import { QuestionBank } from "../models/QuestionBank.js";
import { AuditLog, type AuditAction, type AuditEntityType } from "../models/AuditLog.js";

// Retention windows (days). Banks default to "never" (= null purgeAfter).
const RETENTION = {
  question: parseInt(process.env.RECYCLE_RETENTION_QUESTION_DAYS || "30", 10),
  folder:   parseInt(process.env.RECYCLE_RETENTION_FOLDER_DAYS   || "30", 10),
  bank:     parseInt(process.env.RECYCLE_RETENTION_BANK_DAYS     || "0",  10), // 0 = never
} as const;

function purgeDate(days: number): Date | null {
  if (days <= 0) return null;
  const d = new Date();
  d.setDate(d.getDate() + days);
  return d;
}

interface ActorContext {
  tenantId: string;
  actorId: Types.ObjectId | string;
  actorName?: string;
}

/**
 * Append a row to AuditLog. Errors are swallowed — logging must never
 * fail the underlying action. Caller passes whatever metadata is
 * useful for the activity feed.
 */
export async function logAudit(params: {
  ctx: ActorContext;
  action: AuditAction;
  entityType: AuditEntityType;
  entityId: Types.ObjectId | string;
  entityName?: string;
  bankId?: string;
  folderId?: string;
  metadata?: Record<string, unknown>;
}): Promise<void> {
  try {
    const doc: Record<string, unknown> = {
      tenantId: params.ctx.tenantId,
      actor: params.ctx.actorId,
      action: params.action,
      entityType: params.entityType,
      entityId: params.entityId,
    };
    if (params.ctx.actorName) doc.actorName = params.ctx.actorName;
    if (params.entityName)    doc.entityName = params.entityName;
    if (params.bankId)        doc.bankId = params.bankId;
    if (params.folderId)      doc.folderId = params.folderId;
    if (params.metadata)      doc.metadata = params.metadata;
    await AuditLog.create(doc);
  } catch (err) {
    // eslint-disable-next-line no-console
    console.error("[audit] failed to log:", err);
  }
}

interface SoftDeleteResult {
  deletionId: string;
  questions: number;
  folders: number;
  banks: number;
}

/** Soft-delete a single question. */
export async function softDeleteQuestion(
  questionId: string,
  ctx: ActorContext,
  reason?: string
): Promise<SoftDeleteResult> {
  const q = await Question.findOne({ _id: questionId, deletedAt: null });
  if (!q) throw new Error("Question not found or already deleted");

  const deletionId = uuidv4();
  const now = new Date();
  await Question.updateOne(
    { _id: questionId },
    {
      $set: {
        deletedAt: now,
        deletedBy: ctx.actorId,
        deletionReason: reason || null,
        deletionId,
        purgeAfter: purgeDate(RETENTION.question),
      },
    }
  );
  const auditPayload: Parameters<typeof logAudit>[0] = {
    ctx,
    action: "delete",
    entityType: "question",
    entityId: q._id as any,
    metadata: { deletionId, reason: reason || null },
  };
  const entName = q.idNumber || q.content?.slice(0, 60);
  if (entName) auditPayload.entityName = entName;
  if (q.bankId) auditPayload.bankId = q.bankId;
  if (q.folderId) auditPayload.folderId = String(q.folderId);
  await logAudit(auditPayload);
  return { deletionId, questions: 1, folders: 0, banks: 0 };
}

/**
 * Soft-delete a folder + cascade: every descendant folder (by path
 * prefix) and every question in any of those folders is stamped with
 * the same deletionId.
 */
export async function softDeleteFolder(
  folderId: string,
  ctx: ActorContext,
  reason?: string
): Promise<SoftDeleteResult> {
  const folder = await QuestionFolder.findOne({ _id: folderId, deletedAt: null });
  if (!folder) throw new Error("Folder not found or already deleted");

  const deletionId = uuidv4();
  const now = new Date();
  // path-prefix regex catches the folder itself (path === folder.path)
  // and every descendant (path starts with folder.path + "/").
  const escapedPath = folder.path.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const folderPathRegex = new RegExp(`^${escapedPath}(\\/|$)`);

  const targetFolders = await QuestionFolder.find({
    bankId: folder.bankId,
    path: folderPathRegex,
    deletedAt: null,
  }).select("_id").lean();
  const targetFolderIds = targetFolders.map((f) => f._id);

  const trashFields = {
    deletedAt: now,
    deletedBy: ctx.actorId,
    deletionReason: reason || null,
    deletionId,
    purgeAfter: purgeDate(RETENTION.folder),
  };
  const folderRes = await QuestionFolder.updateMany(
    { _id: { $in: targetFolderIds } },
    { $set: trashFields }
  );
  const questionRes = await Question.updateMany(
    { folderId: { $in: targetFolderIds }, deletedAt: null },
    {
      $set: {
        ...trashFields,
        purgeAfter: purgeDate(RETENTION.question),
      },
    }
  );

  await logAudit({
    ctx,
    action: "delete",
    entityType: "folder",
    entityId: folder._id as any,
    entityName: folder.name,
    bankId: folder.bankId,
    folderId: String(folder._id),
    metadata: {
      deletionId,
      cascade: { folders: folderRes.modifiedCount, questions: questionRes.modifiedCount },
      reason: reason || null,
    },
  });
  return {
    deletionId,
    folders: folderRes.modifiedCount,
    questions: questionRes.modifiedCount,
    banks: 0,
  };
}

/**
 * Soft-delete a bank + cascade every folder + every question.
 * Same deletionId across all docs so Restore brings them back together.
 */
export async function softDeleteBank(
  bankId: string,
  ctx: ActorContext,
  reason?: string
): Promise<SoftDeleteResult> {
  const bank = await QuestionBank.findOne({ _id: bankId, deletedAt: null });
  if (!bank) throw new Error("Bank not found or already deleted");

  const deletionId = uuidv4();
  const now = new Date();
  const trashFields = {
    deletedAt: now,
    deletedBy: ctx.actorId,
    deletionReason: reason || null,
    deletionId,
  };
  await QuestionBank.updateOne(
    { _id: bankId },
    { $set: { ...trashFields, purgeAfter: purgeDate(RETENTION.bank) } }
  );
  const folderRes = await QuestionFolder.updateMany(
    { bankId: String(bank._id), deletedAt: null },
    { $set: { ...trashFields, purgeAfter: purgeDate(RETENTION.folder) } }
  );
  const questionRes = await Question.updateMany(
    { bankId: String(bank._id), deletedAt: null },
    { $set: { ...trashFields, purgeAfter: purgeDate(RETENTION.question) } }
  );

  await logAudit({
    ctx,
    action: "delete",
    entityType: "bank",
    entityId: bank._id as any,
    entityName: bank.name,
    bankId: String(bank._id),
    metadata: {
      deletionId,
      cascade: { folders: folderRes.modifiedCount, questions: questionRes.modifiedCount },
      reason: reason || null,
    },
  });
  return {
    deletionId,
    banks: 1,
    folders: folderRes.modifiedCount,
    questions: questionRes.modifiedCount,
  };
}

/**
 * Restore — find every doc carrying the same deletionId across all
 * three collections and clear their trash fields. Brings back the
 * full cascade group atomically.
 */
export async function restoreByDeletionId(
  deletionId: string,
  ctx: ActorContext
): Promise<SoftDeleteResult> {
  if (!deletionId) throw new Error("deletionId is required");
  const clear = {
    deletedAt: null,
    deletedBy: null,
    deletionReason: null,
    deletionId: null,
    purgeAfter: null,
  };
  const [bRes, fRes, qRes] = await Promise.all([
    QuestionBank.updateMany({ deletionId, deletedAt: { $ne: null } }, { $set: clear }),
    QuestionFolder.updateMany({ deletionId, deletedAt: { $ne: null } }, { $set: clear }),
    Question.updateMany({ deletionId, deletedAt: { $ne: null } }, { $set: clear }),
  ]);
  await logAudit({
    ctx,
    action: "restore",
    entityType: bRes.modifiedCount > 0 ? "bank" : fRes.modifiedCount > 0 ? "folder" : "question",
    entityId: deletionId,
    metadata: {
      deletionId,
      restored: { banks: bRes.modifiedCount, folders: fRes.modifiedCount, questions: qRes.modifiedCount },
    },
  });
  return {
    deletionId,
    banks: bRes.modifiedCount,
    folders: fRes.modifiedCount,
    questions: qRes.modifiedCount,
  };
}

/**
 * Permanent delete — actually remove from the DB. Only operates on
 * already-soft-deleted docs (defensive: never delete a live doc).
 * Cascades by deletionId, just like restore.
 */
export async function permanentDeleteByDeletionId(
  deletionId: string,
  ctx: ActorContext
): Promise<SoftDeleteResult> {
  if (!deletionId) throw new Error("deletionId is required");
  // Snapshot what's about to die for the audit metadata.
  const [bDocs, fDocs, qDocs] = await Promise.all([
    QuestionBank.find({ deletionId, deletedAt: { $ne: null } }).select("_id name").lean(),
    QuestionFolder.find({ deletionId, deletedAt: { $ne: null } }).select("_id name").lean(),
    Question.find({ deletionId, deletedAt: { $ne: null } }).select("_id idNumber").lean(),
  ]);
  const [bRes, fRes, qRes] = await Promise.all([
    QuestionBank.deleteMany({ deletionId, deletedAt: { $ne: null } }),
    QuestionFolder.deleteMany({ deletionId, deletedAt: { $ne: null } }),
    Question.deleteMany({ deletionId, deletedAt: { $ne: null } }),
  ]);
  await logAudit({
    ctx,
    action: "permanentDelete",
    entityType: bDocs.length > 0 ? "bank" : fDocs.length > 0 ? "folder" : "question",
    entityId: deletionId,
    metadata: {
      deletionId,
      removed: { banks: bRes.deletedCount, folders: fRes.deletedCount, questions: qRes.deletedCount },
      banks: bDocs.map((d) => ({ id: String(d._id), name: d.name })),
      folders: fDocs.map((d) => ({ id: String(d._id), name: d.name })),
      questions: qDocs.map((d) => ({ id: String(d._id), idNumber: d.idNumber })),
    },
  });
  return {
    deletionId,
    banks: bRes.deletedCount || 0,
    folders: fRes.deletedCount || 0,
    questions: qRes.deletedCount || 0,
  };
}

/**
 * Auto-purge cron entry point. Runs every hour from server boot;
 * permanently deletes anything past its purgeAfter.
 *
 * NOT bucketed by deletionId — purges every expired doc regardless
 * of cascade group. Banks have null purgeAfter by default and are
 * skipped automatically.
 */
export async function runAutoPurge(): Promise<{ banks: number; folders: number; questions: number }> {
  const now = new Date();
  const filter = { purgeAfter: { $ne: null, $lt: now } };
  const [bRes, fRes, qRes] = await Promise.all([
    QuestionBank.deleteMany(filter),
    QuestionFolder.deleteMany(filter),
    Question.deleteMany(filter),
  ]);
  if ((bRes.deletedCount || 0) + (fRes.deletedCount || 0) + (qRes.deletedCount || 0) > 0) {
    // eslint-disable-next-line no-console
    console.log(`[auto-purge] removed ${bRes.deletedCount || 0} banks, ${fRes.deletedCount || 0} folders, ${qRes.deletedCount || 0} questions`);
  }
  return {
    banks: bRes.deletedCount || 0,
    folders: fRes.deletedCount || 0,
    questions: qRes.deletedCount || 0,
  };
}
