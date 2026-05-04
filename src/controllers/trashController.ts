import type { Request, Response } from "express";
import { Question } from "../models/Question.js";
import { QuestionFolder } from "../models/QuestionFolder.js";
import { QuestionBank } from "../models/QuestionBank.js";
import { AuditLog } from "../models/AuditLog.js";
import {
  restoreByDeletionId,
  permanentDeleteByDeletionId,
} from "../services/softDelete.service.js";

/**
 * GET /api/trash
 * Returns every soft-deleted bank / folder / question for the tenant,
 * grouped by deletionId so the UI can show one row per cascade with a
 * total count. Optional ?bankId= filter to scope to a single bank.
 *
 * Each row carries:
 *   - deletionId, deletedAt, deletedBy (with snapshot name), reason
 *   - purgeAfter — when auto-purge will permanently remove it
 *   - the entity-type breakdown so the UI can render
 *     "Bank 'Class 10' + 4 folders + 28 questions"
 */
export const listTrash = async (req: Request, res: Response): Promise<void> => {
  try {
    const tenantId = (req.account as any)?.tenantId || "default";
    const bankId = (req.query.bankId as string) || undefined;

    const filter: any = { tenantId, deletedAt: { $ne: null } };
    if (bankId) filter.bankId = bankId;

    // withDeleted bypasses the auto-exclude pre-find hooks on each model.
    const [banks, folders, questions] = await Promise.all([
      QuestionBank.find(filter)
        .setOptions({ withDeleted: true })
        .populate("deletedBy", "name email")
        .sort({ deletedAt: -1 })
        .lean(),
      QuestionFolder.find(filter)
        .setOptions({ withDeleted: true })
        .populate("deletedBy", "name email")
        .sort({ deletedAt: -1 })
        .lean(),
      Question.find(filter)
        .setOptions({ withDeleted: true })
        .populate("deletedBy", "name email")
        .sort({ deletedAt: -1 })
        .lean(),
    ]);

    // Group by deletionId so the UI shows one cascade per row.
    type Group = {
      deletionId: string;
      deletedAt: Date | null;
      deletedBy: any;
      reason: string | null;
      purgeAfter: Date | null;
      // Headline doc — first-found bank > folder > question wins.
      headline: { type: "bank" | "folder" | "question"; id: string; name: string };
      counts: { banks: number; folders: number; questions: number };
      items: Array<{ type: "bank" | "folder" | "question"; id: string; name: string }>;
    };
    const groups = new Map<string, Group>();
    const upsertGroup = (
      did: string,
      meta: { deletedAt?: Date | null; deletedBy?: any; deletionReason?: string | null; purgeAfter?: Date | null },
      item: Group["items"][number]
    ) => {
      let g = groups.get(did);
      if (!g) {
        g = {
          deletionId: did,
          deletedAt: meta.deletedAt || null,
          deletedBy: meta.deletedBy || null,
          reason: meta.deletionReason || null,
          purgeAfter: meta.purgeAfter || null,
          headline: item,
          counts: { banks: 0, folders: 0, questions: 0 },
          items: [],
        };
        groups.set(did, g);
      }
      // Banks > folders > questions for headline priority.
      if (item.type === "bank") g.headline = item;
      else if (item.type === "folder" && g.headline.type !== "bank") g.headline = item;
      g.items.push(item);
      g.counts[`${item.type}s` as keyof Group["counts"]] += 1;
    };

    // Helper: only include a field if it's actually defined (avoids
    // exactOptionalPropertyTypes complaints when passing the doc's
    // optional fields).
    const meta = (d: { deletedAt?: Date | null; deletedBy?: any; deletionReason?: string | null; purgeAfter?: Date | null }) => {
      const m: { deletedAt?: Date | null; deletedBy?: any; deletionReason?: string | null; purgeAfter?: Date | null } = {};
      if (d.deletedAt !== undefined) m.deletedAt = d.deletedAt;
      if (d.deletedBy !== undefined) m.deletedBy = d.deletedBy;
      if (d.deletionReason !== undefined) m.deletionReason = d.deletionReason;
      if (d.purgeAfter !== undefined) m.purgeAfter = d.purgeAfter;
      return m;
    };

    for (const b of banks) {
      if (!b.deletionId) continue;
      upsertGroup(String(b.deletionId), meta(b), { type: "bank", id: String(b._id), name: b.name });
    }
    for (const f of folders) {
      if (!f.deletionId) continue;
      upsertGroup(String(f.deletionId), meta(f), { type: "folder", id: String(f._id), name: f.name });
    }
    for (const q of questions) {
      if (!q.deletionId) continue;
      upsertGroup(
        String(q.deletionId),
        meta(q),
        { type: "question", id: String(q._id), name: q.idNumber || (q.content ? q.content.replace(/<[^>]*>/g, "").slice(0, 60) : "(question)") }
      );
    }

    // Newest first
    const sorted = Array.from(groups.values()).sort((a, b) => {
      const at = a.deletedAt ? new Date(a.deletedAt).getTime() : 0;
      const bt = b.deletedAt ? new Date(b.deletedAt).getTime() : 0;
      return bt - at;
    });

    res.status(200).json({
      groups: sorted,
      totals: {
        banks: banks.length,
        folders: folders.length,
        questions: questions.length,
      },
    });
  } catch (error: any) {
    console.error("❌ list trash error:", error);
    res.status(500).json({ message: error.message || "Failed to list trash" });
  }
};

/**
 * POST /api/trash/:deletionId/restore
 * Brings every doc with that deletionId back from trash. Atomic across
 * banks/folders/questions.
 */
export const restoreFromTrash = async (req: Request, res: Response): Promise<void> => {
  try {
    const { deletionId } = req.params;
    if (!deletionId) {
      res.status(400).json({ message: "deletionId is required" });
      return;
    }
    const result = await restoreByDeletionId(deletionId, {
      tenantId: (req.account as any)?.tenantId || "default",
      actorId: req.account?._id as any,
      actorName: (req.account as any)?.name,
    });
    res.status(200).json({
      message: `Restored ${result.banks} bank${result.banks === 1 ? "" : "s"}, ${result.folders} folder${result.folders === 1 ? "" : "s"}, ${result.questions} question${result.questions === 1 ? "" : "s"}.`,
      ...result,
    });
  } catch (error: any) {
    res.status(500).json({ message: error.message || "Failed to restore" });
  }
};

/**
 * DELETE /api/trash/:deletionId
 * Permanently delete every doc with that deletionId. No undo.
 */
export const permanentDeleteTrash = async (req: Request, res: Response): Promise<void> => {
  try {
    const { deletionId } = req.params;
    if (!deletionId) {
      res.status(400).json({ message: "deletionId is required" });
      return;
    }
    const result = await permanentDeleteByDeletionId(deletionId, {
      tenantId: (req.account as any)?.tenantId || "default",
      actorId: req.account?._id as any,
      actorName: (req.account as any)?.name,
    });
    res.status(200).json({
      message: `Permanently deleted ${result.banks} bank${result.banks === 1 ? "" : "s"}, ${result.folders} folder${result.folders === 1 ? "" : "s"}, ${result.questions} question${result.questions === 1 ? "" : "s"}.`,
      ...result,
    });
  } catch (error: any) {
    res.status(500).json({ message: error.message || "Failed to permanently delete" });
  }
};

/**
 * GET /api/audit-log
 * Paginated activity feed. Query params:
 *   ?bankId=        scope to one bank
 *   ?entityType=    'question' | 'folder' | 'bank' | etc.
 *   ?action=        'delete' | 'restore' | etc.
 *   ?actor=         filter to a specific admin id
 *   ?limit=, ?page= pagination (defaults: 50, 1)
 */
export const listAuditLog = async (req: Request, res: Response): Promise<void> => {
  try {
    const tenantId = (req.account as any)?.tenantId || "default";
    const filter: any = { tenantId };
    if (req.query.bankId) filter.bankId = req.query.bankId;
    if (req.query.entityType) filter.entityType = req.query.entityType;
    if (req.query.action) filter.action = req.query.action;
    if (req.query.actor) filter.actor = req.query.actor;

    const limit = Math.min(200, Math.max(1, parseInt(String(req.query.limit || "50"), 10)));
    const page = Math.max(1, parseInt(String(req.query.page || "1"), 10));
    const skip = (page - 1) * limit;

    const [entries, total] = await Promise.all([
      AuditLog.find(filter)
        .populate("actor", "name email")
        .sort({ createdAt: -1 })
        .skip(skip)
        .limit(limit)
        .lean(),
      AuditLog.countDocuments(filter),
    ]);

    res.status(200).json({
      entries,
      pagination: {
        page,
        limit,
        total,
        totalPages: Math.ceil(total / limit),
      },
    });
  } catch (error: any) {
    console.error("❌ list audit log error:", error);
    res.status(500).json({ message: error.message || "Failed to list audit log" });
  }
};
