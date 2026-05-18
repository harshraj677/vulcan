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
} from "../controllers/testAttemptController.js";
import { protect } from "../middlewares/authMiddleware.js";

// Student-facing routes. `protect` accepts both admin and user tokens;
// inside each controller we resolve the user from req.user / req.account.
// We don't gate on `requireVerifiedUser` here because the Quizing app
// may onboard users straight into a test without the legacy interview-
// verification flow — that policy belongs to the assignment, not the route.

const router: Router = express.Router();
router.use(protect as RequestHandler);

router.get("/assigned", listAssignedTests as RequestHandler);
router.get("/:testId/info", getTestInfoForStudent as RequestHandler);
router.post("/:testId/start", startAttempt as RequestHandler);

router.get("/attempt/:attemptId/questions", getAttemptQuestions as RequestHandler);
router.post("/attempt/:attemptId/save", saveAnswer as RequestHandler);
router.post("/attempt/:attemptId/submit", submitAttempt as RequestHandler);
router.get("/attempt/:attemptId/results", getAttemptResults as RequestHandler);

export default router;
