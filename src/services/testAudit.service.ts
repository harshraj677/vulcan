import { TestAuditLog, type TestAuditAction, type TestAuditEntityType } from "../models/TestAuditLog.js";
import type { Request } from "express";

// Single entry point for "an admin did X to entity Y". Never await
// this from the request path — fire-and-forget so a logging failure
// can't take down the mutation it's tracking. Errors get logged for
// ops review.
export function recordTestAudit(opts: {
  req: Request;
  action: TestAuditAction;
  entityType: TestAuditEntityType;
  entityId: any;
  entityName?: string;
  podId?: any;
  metadata?: Record<string, unknown>;
}): void {
  const acc: any = (opts.req as any).account;
  TestAuditLog.create({
    podId: opts.podId || null,
    actor: acc?._id,
    actorName: acc?.name || acc?.email,
    actorRole: (opts.req as any).role,
    action: opts.action,
    entityType: opts.entityType,
    entityId: opts.entityId,
    entityName: opts.entityName,
    metadata: opts.metadata,
  }).catch((err) => {
    console.error("[testAudit] failed to record entry:", err?.message || err);
  });
}
