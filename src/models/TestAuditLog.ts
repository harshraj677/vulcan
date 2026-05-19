import mongoose, { Schema, Document, Types } from "mongoose";

// Append-only audit log for the Test Management module. Kept separate
// from the QB AuditLog because the scope key differs (pod vs tenant)
// and the entity/action enums would otherwise sprawl.
//
// Same TTL/index strategy as the QB log: query by (entityType,
// entityId) for an entity's history, by (podId, createdAt) for the
// pod-wide activity feed.

export type TestAuditAction =
  | "test.create"
  | "test.update"
  | "test.delete"
  | "test.duplicate"
  | "test.publish"
  | "test.archive"
  | "test.restore"
  | "test.permanentDelete"
  | "folder.create"
  | "folder.update"
  | "folder.delete"
  | "folder.restore"
  | "assignment.create"
  | "assignment.update"
  | "assignment.deactivate"
  | "assignment.bulkAssign"
  | "attempt.start"
  | "attempt.submit"
  | "attempt.autoSubmit"
  | "attempt.regrade"
  | "response.grade"
  | "response.aiGrade"
  | "response.flag"
  | "bulk.move"
  | "bulk.delete"
  | "bulk.status"
  | "export.csv"
  | "export.xlsx";

export type TestAuditEntityType =
  | "test"
  | "testFolder"
  | "testAssignment"
  | "testAttempt"
  | "testResponse";

export interface ITestAuditLog extends Document {
  podId?: Types.ObjectId | null;
  actor: Types.ObjectId;
  actorName?: string;
  actorRole?: string;
  action: TestAuditAction;
  entityType: TestAuditEntityType;
  entityId: Types.ObjectId | string;
  entityName?: string;
  metadata?: Record<string, unknown>;
  createdAt: Date;
}

const schema = new Schema<ITestAuditLog>(
  {
    podId: { type: Schema.Types.ObjectId, ref: "Pod", default: null, index: true },
    actor: { type: Schema.Types.ObjectId, required: true, index: true },
    actorName: { type: String },
    actorRole: { type: String },
    action: { type: String, required: true, index: true },
    entityType: { type: String, required: true },
    entityId: { type: Schema.Types.Mixed, required: true },
    entityName: { type: String },
    metadata: { type: Schema.Types.Mixed },
  },
  { timestamps: { createdAt: true, updatedAt: false } }
);

schema.index({ entityType: 1, entityId: 1, createdAt: -1 });
schema.index({ podId: 1, createdAt: -1 });
schema.index({ podId: 1, action: 1, createdAt: -1 });

const ttlDays = parseInt(process.env.TEST_AUDIT_TTL_DAYS || "365", 10);
schema.index({ createdAt: 1 }, { expireAfterSeconds: ttlDays * 24 * 60 * 60 });

export const TestAuditLog = mongoose.model<ITestAuditLog>("TestAuditLog", schema);
