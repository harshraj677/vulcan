// Tests for the server-side proctoring audit. None of these test
// the actual proctoring enforcement (the client does that) — they
// pin down the *audit* we run at submit time to catch clients that
// were tampered with or never reported heartbeats.

import { describe, it, expect, beforeAll, afterAll, afterEach } from "vitest";
import mongoose from "mongoose";
import { MongoMemoryReplSet } from "mongodb-memory-server";
import { finaliseAttempt } from "../services/autoSubmit.service.js";
import { auditProctoring, classifyHeartbeat, HEARTBEAT_GAP_THRESHOLD_SECONDS } from "../services/proctoringValidator.service.js";
import { TestAttempt } from "../models/TestAttempt.js";
import {
  makeAdmin, makeUser, makePod, makeQuestion, makeTest, makeAssignment, startAttemptDirect, saveResponse,
} from "./helpers.js";

let replset: MongoMemoryReplSet | null = null;

beforeAll(async () => {
  replset = await MongoMemoryReplSet.create({
    replSet: { count: 1, storageEngine: "wiredTiger" },
    instanceOpts: [{ launchTimeout: 120_000 }],
  });
  await mongoose.connect(replset.getUri());
  mongoose.set("bufferTimeoutMS", 2000);
}, 180_000);

afterEach(async () => {
  if (mongoose.connection.readyState !== 1) return;
  const collections = await mongoose.connection.db?.collections();
  if (!collections) return;
  for (const c of collections) await c.deleteMany({});
});

afterAll(async () => {
  await mongoose.disconnect().catch(() => {});
  if (replset) await replset.stop();
}, 60_000);

describe("auditProctoring — pure unit checks", () => {
  const baseOpts = {
    attemptDurationSeconds: 3600,
    lastHeartbeatAt: new Date(),
    heartbeatGapsCount: 0,
    submittedAt: new Date(Date.now() + 60 * 1000),
    startedAt: new Date(),
    reason: "manual" as const,
  };

  it("no flags raised on a clean strict-config attempt with reasonable violations", () => {
    const result = auditProctoring({
      ...baseOpts,
      config: { fullscreen: true, monitorTabSwitch: true, blockCopyPaste: true, blockRightClick: true, recordVideo: false, recordAudio: false, maxViolations: 5 } as any,
      violations: [{ kind: "tab-blur", at: new Date() } as any],
      submittedAt: new Date(Date.now() + 35 * 60 * 1000), // 35 min — past the 30-min strict-zero-violations threshold
    });
    expect(result.flags).toEqual([]);
  });

  it("flags client reporting fullscreen-exit when fullscreen is off in config", () => {
    const result = auditProctoring({
      ...baseOpts,
      config: { fullscreen: false, monitorTabSwitch: true, blockCopyPaste: false, blockRightClick: false, recordVideo: false, recordAudio: false, maxViolations: 0 } as any,
      violations: [{ kind: "fullscreen-exit", at: new Date() } as any],
    });
    expect(result.flags.some((f) => f.startsWith("violation-kind-mismatch"))).toBe(true);
    expect(result.flags[0]).toContain("fullscreen-exit");
  });

  it("flags client reporting copy when blockCopyPaste is off", () => {
    const result = auditProctoring({
      ...baseOpts,
      config: { fullscreen: false, monitorTabSwitch: false, blockCopyPaste: false, blockRightClick: false, recordVideo: false, recordAudio: false, maxViolations: 0 } as any,
      violations: [
        { kind: "copy", at: new Date() } as any,
        { kind: "paste", at: new Date() } as any,
      ],
    });
    expect(result.flags.some((f) => f.startsWith("violation-kind-mismatch"))).toBe(true);
  });

  it("flags missing heartbeat on an attempt that ran for >60s", () => {
    const result = auditProctoring({
      ...baseOpts,
      config: { fullscreen: true, monitorTabSwitch: true, maxViolations: 0 } as any,
      violations: [],
      lastHeartbeatAt: null,
      submittedAt: new Date(Date.now() + 5 * 60 * 1000), // 5 min
    });
    expect(result.flags).toContain("no-heartbeat");
  });

  it("does NOT flag missing heartbeat on a sub-60s attempt (legit fast-submitter)", () => {
    const result = auditProctoring({
      ...baseOpts,
      config: { fullscreen: false, maxViolations: 0 } as any,
      violations: [],
      lastHeartbeatAt: null,
      startedAt: new Date(),
      submittedAt: new Date(Date.now() + 20 * 1000), // 20s
    });
    expect(result.flags).not.toContain("no-heartbeat");
  });

  it("flags heartbeatGapsCount > 0", () => {
    const result = auditProctoring({
      ...baseOpts,
      config: { fullscreen: true, monitorTabSwitch: true, maxViolations: 0 } as any,
      violations: [],
      heartbeatGapsCount: 3,
    });
    expect(result.flags).toContain("heartbeat-gap");
  });

  it("flags manual submit that should have auto-submitted (violations >= maxViolations)", () => {
    const result = auditProctoring({
      ...baseOpts,
      config: { fullscreen: true, monitorTabSwitch: true, blockCopyPaste: true, blockRightClick: true, maxViolations: 3 } as any,
      violations: [
        { kind: "tab-blur", at: new Date() } as any,
        { kind: "tab-blur", at: new Date() } as any,
        { kind: "tab-blur", at: new Date() } as any,
      ],
      reason: "manual",
    });
    expect(result.flags).toContain("violation-count-overshoot");
  });

  it("flags strict config + long attempt + zero violations as anomalous", () => {
    const result = auditProctoring({
      ...baseOpts,
      config: { fullscreen: true, monitorTabSwitch: true, blockCopyPaste: true, blockRightClick: true, maxViolations: 5 } as any,
      violations: [],
      startedAt: new Date(),
      submittedAt: new Date(Date.now() + 45 * 60 * 1000), // 45 min
    });
    expect(result.flags).toContain("zero-violations-strict");
  });
});

describe("classifyHeartbeat — gap detection", () => {
  it("first heartbeat (no prior) is never a gap", () => {
    const r = classifyHeartbeat(null, new Date());
    expect(r.isGap).toBe(false);
  });

  it("recent heartbeat is not a gap", () => {
    const r = classifyHeartbeat(
      new Date(Date.now() - 20 * 1000), // 20s ago
      new Date()
    );
    expect(r.isGap).toBe(false);
  });

  it("ancient heartbeat IS a gap", () => {
    const r = classifyHeartbeat(
      new Date(Date.now() - (HEARTBEAT_GAP_THRESHOLD_SECONDS + 60) * 1000),
      new Date()
    );
    expect(r.isGap).toBe(true);
  });
});

describe("finaliseAttempt — audit integration", () => {
  it("stamps suspiciousFlags on the attempt when audit raises any", async () => {
    const adminId = await makeAdmin();
    const user = await makeUser();
    const pod = await makePod({ createdBy: adminId, userIds: [user._id as mongoose.Types.ObjectId] });
    const q = await makeQuestion({
      type: "MCQ", defaultMark: 1, createdBy: adminId,
      payload: { options: [{ text: "a", isCorrect: true }, { text: "b", isCorrect: false }] },
    });
    const test = await makeTest({
      podId: pod._id as mongoose.Types.ObjectId,
      createdBy: adminId,
      sections: [{ questions: [{ questionId: q._id as mongoose.Types.ObjectId, marks: 1 }] }],
    });
    // Force strict proctoring config on the test
    (test as any).proctoringConfig = {
      fullscreen: true,
      monitorTabSwitch: true,
      blockCopyPaste: true,
      blockRightClick: true,
      recordVideo: false,
      recordAudio: false,
      maxViolations: 5,
    };
    await test.save();

    const assignment = await makeAssignment({ testId: test._id as mongoose.Types.ObjectId, podId: pod._id as mongoose.Types.ObjectId, createdBy: adminId });
    const attempt = await startAttemptDirect({ test, user, assignment });

    // Forge the attempt to look long + heartbeatless so the audit
    // raises no-heartbeat.
    attempt.startedAt = new Date(Date.now() - 45 * 60 * 1000);
    attempt.lastHeartbeatAt = null;
    await attempt.save();

    await saveResponse({
      attempt,
      questionId: q._id as mongoose.Types.ObjectId,
      answer: { type: "MCQ", selectedOptionId: "opt_0" },
      sectionId: String((test.sections[0] as any)._id),
      questionType: "MCQ",
    });

    await finaliseAttempt({ attemptId: String(attempt._id), reason: "manual" });

    const persisted = await TestAttempt.findById(attempt._id);
    expect(persisted?.suspiciousFlags || []).toContain("no-heartbeat");
    expect(persisted?.suspiciousFlags || []).toContain("zero-violations-strict");
  });

  it("leaves suspiciousFlags empty on a clean attempt with proper heartbeats", async () => {
    const adminId = await makeAdmin();
    const user = await makeUser();
    const pod = await makePod({ createdBy: adminId, userIds: [user._id as mongoose.Types.ObjectId] });
    const q = await makeQuestion({
      type: "MCQ", defaultMark: 1, createdBy: adminId,
      payload: { options: [{ text: "a", isCorrect: true }, { text: "b", isCorrect: false }] },
    });
    const test = await makeTest({
      podId: pod._id as mongoose.Types.ObjectId,
      createdBy: adminId,
      sections: [{ questions: [{ questionId: q._id as mongoose.Types.ObjectId, marks: 1 }] }],
    });
    const assignment = await makeAssignment({ testId: test._id as mongoose.Types.ObjectId, podId: pod._id as mongoose.Types.ObjectId, createdBy: adminId });
    const attempt = await startAttemptDirect({ test, user, assignment });
    attempt.lastHeartbeatAt = new Date();
    attempt.heartbeatGapsCount = 0;
    await attempt.save();

    await saveResponse({
      attempt,
      questionId: q._id as mongoose.Types.ObjectId,
      answer: { type: "MCQ", selectedOptionId: "opt_0" },
      sectionId: String((test.sections[0] as any)._id),
      questionType: "MCQ",
    });

    await finaliseAttempt({ attemptId: String(attempt._id), reason: "manual" });

    const persisted = await TestAttempt.findById(attempt._id);
    expect(persisted?.suspiciousFlags || []).toEqual([]);
  });
});
