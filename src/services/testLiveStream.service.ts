// In-memory pub/sub for the admin live attempt monitor. Each `testId`
// has a set of currently-streaming Response objects (SSE consumers).
// When an attempt event fires (start / save / submit / violation /
// flag), `emit()` writes a `data:` frame to every subscriber.
//
// This is single-process by design. A multi-instance deployment needs
// to upgrade to Redis pub/sub (just swap the subscribers Map with a
// Redis subscription); the public emit() / subscribe() API stays the
// same.

import type { Response } from "express";

type Subscriber = {
  testId: string;
  res: Response;
};

const byTest = new Map<string, Set<Response>>();

export function subscribeToTest(testId: string, res: Response): () => void {
  let set = byTest.get(testId);
  if (!set) {
    set = new Set();
    byTest.set(testId, set);
  }
  set.add(res);
  return () => {
    set!.delete(res);
    if (set!.size === 0) byTest.delete(testId);
  };
}

export type LiveEvent =
  | { type: "attempt.start"; attemptId: string; userId: string; userName?: string; at: string }
  | { type: "attempt.save"; attemptId: string; questionId: string; flagged?: boolean; at: string }
  | { type: "attempt.violation"; attemptId: string; kind: string; at: string }
  | { type: "attempt.flag-question"; attemptId: string; questionId: string; reason: string; at: string }
  | { type: "attempt.submit"; attemptId: string; status: string; score?: number; at: string };

export function emitTestEvent(testId: string, event: LiveEvent): void {
  const set = byTest.get(testId);
  if (!set || set.size === 0) return;
  const frame = `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`;
  for (const res of set) {
    try {
      res.write(frame);
    } catch (_) {
      // res might be half-closed; drop it on the next subscriber sweep.
      set.delete(res);
    }
  }
}

// Heartbeat keeps SSE alive through HTTP proxies that idle-kill silent
// connections. 15s is well below the typical 30–60s proxy timeout.
const HEARTBEAT_MS = 15_000;
setInterval(() => {
  const ping = `: keep-alive\n\n`;
  for (const set of byTest.values()) {
    for (const res of set) {
      try { res.write(ping); } catch { set.delete(res); }
    }
  }
}, HEARTBEAT_MS).unref();
