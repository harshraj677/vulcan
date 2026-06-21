import express, { Router } from "express";
import type { RequestHandler } from "express";
import {
  listAssignedTests,
  getTestInfoForStudent,
  startAttempt,
  getAttemptQuestions,
  saveAnswer,
  submitAttempt,
  getAttemptResults,
  flagQuestionDuringAttempt,
  heartbeatAttempt,
} from "../controllers/testAttemptController.js";
import { protect } from "../middlewares/authMiddleware.js";
import { validate } from "../middlewares/validate.js";
import {
  saveAnswerLimiter,
  submitAttemptLimiter,
  startAttemptLimiter,
  globalStartLimiter,
} from "../middlewares/rateLimitTests.js";
import {
  saveAnswerSchema,
  submitAttemptSchema,
  startAttemptSchema,
  flagQuestionSchema,
} from "../schemas/testSchemas.js";

const router: Router = express.Router();
router.use(protect as RequestHandler);

router.get("/assigned", listAssignedTests as RequestHandler);
router.get("/:testId/info", getTestInfoForStudent as RequestHandler);
router.post(
  "/:testId/start",
  globalStartLimiter, // admission control for the whole herd
  startAttemptLimiter, // then per-user anti-spam
  validate(startAttemptSchema),
  startAttempt as RequestHandler
);

router.get("/attempt/:attemptId/questions", getAttemptQuestions as RequestHandler);
router.post(
  "/attempt/:attemptId/save",
  saveAnswerLimiter,
  validate(saveAnswerSchema),
  saveAnswer as RequestHandler
);
router.post(
  "/attempt/:attemptId/submit",
  submitAttemptLimiter,
  validate(submitAttemptSchema),
  submitAttempt as RequestHandler
);
router.get("/attempt/:attemptId/results", getAttemptResults as RequestHandler);

// In-attempt: student reports a broken/ambiguous question. Server
// queues it for admin review; the response is not graded specially —
// the admin can decide to add it as a bonus retroactively.
router.post(
  "/attempt/:attemptId/flag-question",
  validate(flagQuestionSchema),
  flagQuestionDuringAttempt as RequestHandler
);

// Client heartbeat — proves the proctoring listeners are still
// running. Idempotent + no body required.
router.post("/attempt/:attemptId/heartbeat", heartbeatAttempt as RequestHandler);

export default router;
