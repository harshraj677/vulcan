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

// Admin endpoints get a generous default; mostly there to catch a
// looping script in development.
export const adminWriteLimiter = rateLimit({
  windowMs: 60_000,
  limit: 120,
  keyGenerator: userKey,
  standardHeaders: true,
  legacyHeaders: false,
});
