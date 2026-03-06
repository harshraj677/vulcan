import express from "express";
import {
  createOrder,
  getOrderDetails,
  getAllOrders,
  validateCoupon,
  applyCoupon,
  initiateRazorpayPayment,
  razorpayCallback,
} from "../controllers/orderController.js";
import { protect } from "../middlewares/authMiddleware.js";

const router = express.Router();

router.use(protect); // Ensure user is authenticated for all order routes

router.post("/create", createOrder); // Matches apiClient.post("/orders/create")
router.get("/", getAllOrders); // Matches apiClient.get("/orders")
router.get("/:orderId", getOrderDetails); // Matches apiClient.get(`/orders/${orderId}`)
router.post("/validate-coupon", validateCoupon); // Validates coupon without needing an order
router.post("/apply-coupon", applyCoupon); // Matches apiClient.post("/orders/apply-coupon")
router.post("/initiate-razorpay", initiateRazorpayPayment); // Matches apiClient.post("/orders/initiate-razorpay")
router.post("/razorpay-callback", razorpayCallback); // Used for callback verification

export default router;
