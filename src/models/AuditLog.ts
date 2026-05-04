import mongoose, { Schema, Document, Types } from "mongoose";

/**
 * AuditLog — append-only record of admin actions on question-bank
 * resources. Powers the "Activity" view in the admin UI and gives ops
 * a paper trail for "who deleted what when".
 *
 * Design notes:
 * - Append-only. We never update or delete log rows from app code; old
 *   rows fall off via a TTL index on createdAt (180 days by default).
 * - entityName is captured as a snapshot at log time so we can show
 *   "Deleted question 'JEEPHYMECH01'" even after the underlying doc is
 *   purged.
 * - metadata is intentionally schemaless (Mixed) — different actions
 *   carry different context (e.g. delete includes deletionId + cascade
 *   counts, statusChange includes oldStatus/newStatus).
 * - Indexed on (entityType, entityId, createdAt) for entity-history
 *   queries, and (tenantId, createdAt) for the global activity feed.
 */
export type AuditAction =
  | "create"
  | "update"
  | "delete"          // soft delete (sent to recycle bin)
  | "restore"
  | "permanentDelete"
  | "approve"         // draft -> ready
  | "reject"          // draft -> deleted (a kind of soft delete, separately tagged)
  | "statusChange"
  | "purge"           // automatic purge by retention cron
  | "bulkDelete"
  | "bulkRestore"
  | "duplicate"
  | "import"
  | "aiGenerate"
  | "evaluate";

export type AuditEntityType =
  | "question"
  | "folder"
  | "bank"
  | "tag"
  | "aiJob";

export interface IAuditLog extends Document {
  tenantId: string;
  actor: Types.ObjectId;        // admin who performed the action
  actorName?: string;            // snapshot for display when actor is later deleted
  action: AuditAction;
  entityType: AuditEntityType;
  entityId: Types.ObjectId | string;
  entityName?: string;           // snapshot label (idNumber, folder name, …)
  bankId?: string;               // for filtering / scoping
  folderId?: string;
  metadata?: Record<string, unknown>;
  createdAt: Date;
}

const auditLogSchema = new Schema<IAuditLog>(
  {
    tenantId: { type: String, required: true, index: true },
    actor: { type: Schema.Types.ObjectId, ref: "Admin", required: true, index: true },
    actorName: { type: String },
    action: { type: String, required: true, index: true },
    entityType: { type: String, required: true, index: true },
    entityId: { type: Schema.Types.Mixed, required: true },
    entityName: { type: String },
    bankId: { type: String, index: true },
    folderId: { type: String, index: true },
    metadata: { type: Schema.Types.Mixed },
  },
  { timestamps: { createdAt: true, updatedAt: false } }
);

// Composite indexes for the two main query shapes.
auditLogSchema.index({ entityType: 1, entityId: 1, createdAt: -1 });
auditLogSchema.index({ tenantId: 1, createdAt: -1 });
auditLogSchema.index({ tenantId: 1, action: 1, createdAt: -1 });

// TTL: auto-drop log rows after 180 days. Configurable via env if needed.
// Mongo evaluates this lazily so it's fine to keep a long retention.
const ttlDays = parseInt(process.env.AUDIT_LOG_TTL_DAYS || "180", 10);
auditLogSchema.index(
  { createdAt: 1 },
  { expireAfterSeconds: ttlDays * 24 * 60 * 60 }
);

export const AuditLog = mongoose.model<IAuditLog>("AuditLog", auditLogSchema);
