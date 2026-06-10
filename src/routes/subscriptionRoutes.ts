import express, { Router } from "express";
import type { RequestHandler } from "express";
import { protect } from "../middlewares/authMiddleware.js";
import { requireAdmin } from "../middlewares/adminMiddleware.js";
import {
  createPlan,
  listPlansAdmin,
  updatePlan,
  deactivatePlan,
  listPublicPlans,
  getMySubscription,
  subscribe,
  cancelSubscription,
} from "../controllers/subscriptionController.js";

// Mounted at /api/subscriptions. The Razorpay webhook is NOT here — it
// needs the raw request body for signature verification, so it's mounted
// before express.json() in server.ts.
const router: Router = express.Router();

// Public storefront — active plans only.
router.get("/plans", listPublicPlans as RequestHandler);

// Admin plan management (super-admin enforced inside each controller).
router.post("/admin/plans", protect as RequestHandler, requireAdmin() as RequestHandler, createPlan as RequestHandler);
router.get("/admin/plans", protect as RequestHandler, requireAdmin() as RequestHandler, listPlansAdmin as RequestHandler);
router.patch("/admin/plans/:id", protect as RequestHandler, requireAdmin() as RequestHandler, updatePlan as RequestHandler);
router.delete("/admin/plans/:id", protect as RequestHandler, requireAdmin() as RequestHandler, deactivatePlan as RequestHandler);

// Student subscription lifecycle.
router.get("/me", protect as RequestHandler, getMySubscription as RequestHandler);
router.post("/subscribe", protect as RequestHandler, subscribe as RequestHandler);
router.post("/cancel", protect as RequestHandler, cancelSubscription as RequestHandler);

export default router;
