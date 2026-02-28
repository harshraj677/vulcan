import express from "express";
import {
  initiatePayment,
  verifyPayment,
  getCreditPricing,
  getUserTransactions,
} from "../controllers/paymentController.js";
import { protect } from "../middlewares/authMiddleware.js";

const router = express.Router();

router.get("/pricing", getCreditPricing);
router.post("/initiate", protect, initiatePayment);
router.post("/verify", protect, verifyPayment);
router.get("/history", protect, getUserTransactions);

export default router;
