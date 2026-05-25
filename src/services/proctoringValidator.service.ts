// Server-side proctoring sanity checks. The client tells us what it
// observed; we cross-check those claims against the test's
// proctoringConfig and the attempt's heartbeat history. None of this
// catches a determined cheater — only browser kiosk mode does — but
// it stops the lazy tampering case where a student deletes the
// JS listeners and submits with violations: [].
//
// Detection model: we never reject the submit. We grade it normally,
// but stamp the attempt with `suspiciousFlags` so the admin sees
// "this submission looks weird" on the attempt detail page and can
// decide whether to invalidate it.

import type { IProctoringConfig } from "../models/Test.js";
import type { IViolation } from "../models/TestAttempt.js";

// Map between violation kinds and the proctoringConfig flag that
// enables them. If a client reports a violation whose flag is off,
// either the client was tampered with or it's running a stale build.
const VIOLATION_KIND_TO_FLAG: Record<string, keyof IProctoringConfig | null> = {
  "fullscreen-exit": "fullscreen",
  "tab-blur": "monitorTabSwitch",
  "visibility-change": "monitorTabSwitch",
  "copy": "blockCopyPaste",
  "paste": "blockCopyPaste",
  "cut": "blockCopyPaste",
  "right-click": "blockRightClick",
  // forbidden-shortcut is monitored whenever copyPaste OR fullscreen
  // is on (heuristic — covers Ctrl+P, F12, etc.). Mark as "any" so
  // we don't false-positive on it.
  "forbidden-shortcut": null,
};

// Acceptable heartbeat interval. Clients ping every 30s; allowing 4x
// before flagging means we tolerate a 2-minute network blip without
// false alarms.
export const HEARTBEAT_INTERVAL_SECONDS = 30;
export const HEARTBEAT_GAP_THRESHOLD_SECONDS = HEARTBEAT_INTERVAL_SECONDS * 4;

export interface ProctoringAuditResult {
  flags: string[];
  // Violations after server-side filtering. We pass everything
  // through but record dropped ones in flags.
  acceptedViolations: IViolation[];
}

/**
 * Cross-check a submit's violations + heartbeat state against the
 * test's proctoringConfig. Returns the flags to set on the attempt
 * plus the (untouched) violations array — we don't drop client
 * data, we annotate the attempt.
 */
export function auditProctoring(opts: {
  config: IProctoringConfig | undefined | null;
  violations: IViolation[];
  attemptDurationSeconds: number;
  lastHeartbeatAt: Date | null;
  heartbeatGapsCount: number;
  submittedAt: Date;
  startedAt: Date;
  reason: "manual" | "auto" | "violation";
}): ProctoringAuditResult {
  const flags: string[] = [];
  const cfg = opts.config || ({} as IProctoringConfig);

  // 1. Any heartbeat at all?
  // Skip this check for very-short attempts (< 60s) where the student
  // legitimately may not have ticked over their first heartbeat.
  const durationSec = (opts.submittedAt.getTime() - opts.startedAt.getTime()) / 1000;
  if (durationSec > 60 && !opts.lastHeartbeatAt) {
    flags.push("no-heartbeat");
  }

  // 2. Heartbeat gaps recorded during the attempt
  if ((opts.heartbeatGapsCount || 0) > 0) {
    flags.push("heartbeat-gap");
  }

  // 3. Violation kinds vs config. If a client reports a violation
  // whose monitoring flag is OFF, that's a tamper smell.
  const mismatchedKinds = new Set<string>();
  for (const v of opts.violations || []) {
    const requiredFlag = VIOLATION_KIND_TO_FLAG[v.kind];
    if (requiredFlag === undefined) continue; // unknown kind — let it through, schema will catch garbage
    if (requiredFlag === null) continue;      // permissive kind
    if (!cfg[requiredFlag]) {
      mismatchedKinds.add(v.kind);
    }
  }
  if (mismatchedKinds.size > 0) {
    flags.push(`violation-kind-mismatch:${[...mismatchedKinds].join(",")}`);
  }

  // 4. Violation count vs maxViolations cap. The client is supposed
  // to auto-submit at maxViolations; if a manual submit comes in
  // with more violations than the cap, the client didn't enforce.
  if (
    cfg.maxViolations &&
    opts.reason === "manual" &&
    (opts.violations?.length || 0) >= cfg.maxViolations
  ) {
    flags.push("violation-count-overshoot");
  }

  // 5. Strict config (fullscreen + monitorTabSwitch) but zero
  // violations across a long attempt. Suspicious — most real
  // students bump fullscreen at least once over an hour.
  const isStrict = !!cfg.fullscreen && !!cfg.monitorTabSwitch;
  const longAttempt = durationSec > 30 * 60; // > 30 min
  if (isStrict && longAttempt && (opts.violations?.length || 0) === 0) {
    flags.push("zero-violations-strict");
  }

  return {
    flags,
    acceptedViolations: opts.violations || [],
  };
}

/**
 * Heartbeat handler logic — given the prior lastHeartbeatAt and the
 * current time, decide whether to record a gap.
 */
export function classifyHeartbeat(
  priorAt: Date | null,
  nowAt: Date
): { isGap: boolean; gapSeconds: number | null } {
  if (!priorAt) return { isGap: false, gapSeconds: null };
  const gap = (nowAt.getTime() - priorAt.getTime()) / 1000;
  return { isGap: gap > HEARTBEAT_GAP_THRESHOLD_SECONDS, gapSeconds: gap };
}
