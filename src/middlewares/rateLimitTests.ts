import rateLimit, { ipKeyGenerator } from "express-rate-limit";

// Per-endpoint rate limits for the test engine. Tuned to typical
// real-world usage rather than worst-case spam:
//
// - save: students autosave on every answer change + every 30s. Cap at
//         2 requests / second / user gives plenty of headroom but
//         blocks a runaway loop or scripted abuse.
// - submit: idempotent on the server, but limit duplicate clicks /
//           retries so we don't waste grading cycles.
// - start: starting an attempt is rare per user; tight cap deters
//          attempt-cap probing.
//
// Key is the authed user id when present so multiple students behind
// one NAT/college network don't share a bucket. Falls back to IP for
// unauthenticated requests (which shouldn't hit these routes anyway —
// `protect` runs first — but the fallback prevents an undefined-key
// crash if the chain ever changes).

const userKey = (req: any): string => {
  const userId = req.user?._id || req.account?._id;
  if (userId) return String(userId);
  // Use ipKeyGenerator for IPv6 safety
  return ipKeyGenerator(req);
};

export const saveAnswerLimiter = rateLimit({
  windowMs: 10_000, // 10s
  limit: 20,        // → 2 req/sec sustained per user
  keyGenerator: userKey,
  standardHeaders: true,
  legacyHeaders: false,
  message: { message: "Saving too fast — slow down" },
});

export const submitAttemptLimiter = rateLimit({
  windowMs: 60_000, // 60s
  limit: 5,
  keyGenerator: userKey,
  standardHeaders: true,
  legacyHeaders: false,
  message: { message: "Too many submit attempts — try again in a minute" },
});

export const startAttemptLimiter = rateLimit({
  windowMs: 60_000,
  limit: 10,
  keyGenerator: userKey,
  standardHeaders: true,
  legacyHeaders: false,
  message: { message: "Too many start requests — try again later" },
});

// GLOBAL admission control for the start path. The per-user limiter does
// nothing against a thundering herd (300 distinct students starting at 9:00).
// This single shared bucket caps total starts/sec across everyone so a burst
// degrades to "please retry" instead of exhausting the DB connection pool.
// Tune via START_GLOBAL_LIMIT (per 10s window). 0 disables it.
const GLOBAL_START_LIMIT = parseInt(process.env.START_GLOBAL_LIMIT || "120", 10);
export const globalStartLimiter = rateLimit({
  windowMs: 10_000,
  limit: GLOBAL_START_LIMIT > 0 ? GLOBAL_START_LIMIT : Number.MAX_SAFE_INTEGER,
  keyGenerator: () => "global-start", // one shared bucket for everyone
  standardHeaders: true,
  legacyHeaders: false,
  message: { message: "The test is starting for many students at once — please retry in a few seconds." },
});

// Admin endpoints get a generous default; mostly there to catch a
// looping script in development.
export const adminWriteLimiter = rateLimit({
  windowMs: 60_000,
  limit: 120,
  keyGenerator: userKey,
  standardHeaders: true,
  legacyHeaders: false,
});
