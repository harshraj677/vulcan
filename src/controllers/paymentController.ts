import { type Request, type Response } from "express";
import crypto from "crypto";
import Razorpay from "razorpay";
import Payment from "../models/Payment.js";
import CreditPricing from "../models/CreditPricing.js";
import { User } from "../models/User.js";
import { protect } from "../middlewares/authMiddleware.js";
import { TRANSACTION_REASONS } from "../constants/enums.js";
import { Transaction } from "../models/Transaction.js";
import { sendPaymentConfirmationEmail } from "../utils/email.js";

// Lazy Razorpay initialization — only created when first needed
let _razorpay: Razorpay | null = null;
const getRazorpay = (): Razorpay => {
  if (!_razorpay) {
    const key_id = process.env.RAZORPAY_KEY_ID;
    const key_secret = process.env.RAZORPAY_KEY_SECRET;
    if (!key_id || !key_secret) {
      throw new Error("Razorpay keys are not configured. Please set RAZORPAY_KEY_ID and RAZORPAY_KEY_SECRET.");
    }
    _razorpay = new Razorpay({ key_id, key_secret });
  }
  return _razorpay;
};

export const getCreditPricing = async (req: Request, res: Response) => {
  try {
    let pricing = await CreditPricing.findOne({ isActive: true });
    
    // Fallback if not set in DB
    if (!pricing) {
      pricing = new CreditPricing({
        pricePerCredit: 349,
        currency: "INR",
        isActive: true
      });
      await pricing.save();
    }

    res.status(200).json({
      success: true,
      data: pricing,
    });
  } catch (error) {
    console.error("Error fetching credit pricing:", error);
    res.status(500).json({ success: false, message: "Server error" });
  }
};

export const initiatePayment = async (req: Request, res: Response) => {
  try {
    const { credits } = req.body;
    const userId = (req as any).user?.id;

    if (!credits || credits <= 0) {
      return res.status(400).json({ success: false, message: "Invalid credits amount" });
    }

    // Get active pricing
    let pricing = await CreditPricing.findOne({ isActive: true });
    const pricePerCredit = pricing ? pricing.pricePerCredit : 349;
    
    // Calculate final amount in smallest currency unit (paise)
    const finalAmount = credits * pricePerCredit;
    const amountInPaise = finalAmount * 100;

      const options = {
        amount: amountInPaise,
        currency: pricing?.currency || "INR",
        receipt: `rcpt_${userId.slice(-10)}_${Date.now()}`,
      };

    const order = await getRazorpay().orders.create(options);

    // Create pending payment record
    const payment = new Payment({
      user: userId,
      razorpayOrderId: order.id,
      amount: finalAmount,
      currency: options.currency,
      status: "created",
      creditsPurchased: credits,
    });

    await payment.save();

    console.log("SENDING TO FRONTEND:", {
      orderId: order.id,
      amount: order.amount,
      currency: order.currency,
      key: process.env.RAZORPAY_KEY_ID,
    });

    res.status(200).json({
      success: true,
      data: {
        orderId: order.id,
        amount: order.amount,
        currency: order.currency,
        key: process.env.RAZORPAY_KEY_ID,
      },
    });
  } catch (error) {
    console.error("Error initiating payment:", error);
    res.status(500).json({ success: false, message: "Error initiating payment" });
  }
};

export const verifyPayment = async (req: Request, res: Response) => {
  try {
    const { razorpay_order_id, razorpay_payment_id, razorpay_signature } = req.body;
    const userId = (req as any).user?.id;

    const payment = await Payment.findOne({ razorpayOrderId: razorpay_order_id });

    if (!payment) {
      return res.status(404).json({ success: false, message: "Payment record not found" });
    }

    // Verify signature
    const text = `${razorpay_order_id}|${razorpay_payment_id}`;
    const generated_signature = crypto
      .createHmac("sha256", process.env.RAZORPAY_KEY_SECRET || "")
      .update(text)
      .digest("hex");

    if (generated_signature !== razorpay_signature) {
      payment.status = "failed";
      await payment.save();
      return res.status(400).json({ success: false, message: "Payment verification failed" });
    }

    // Payment successful
    payment.status = "successful";
    payment.razorpayPaymentId = razorpay_payment_id;
    payment.razorpaySignature = razorpay_signature;
    await payment.save();

    // Update user credits
    const user = await User.findById(userId);
    if (!user) {
      return res.status(404).json({ success: false, message: "User not found" });
    }

    const currentLicenses = user.licenses || 0;
    user.licenses = currentLicenses + payment.creditsPurchased;
    await user.save();

    // Create Transaction history
    const transaction = new Transaction({
      user: userId,
      amount: payment.amount,
      type: "CREDIT",
      reason: "Purchase",
      referenceId: payment._id,
      balanceAfter: user.licenses,
    });
    await transaction.save();

    // Send confirmation email
    try {
      if (user.email) {
        await sendPaymentConfirmationEmail(
          user.email,
          user.name || "User",
          payment.amount,
          payment.creditsPurchased,
          (transaction as any)._id.toString()
        );
      }
    } catch (emailError) {
      console.error("Failed to send payment confirmation email:", emailError);
      // We don't want to fail the checkout if just the email errors out
    }

    res.status(200).json({
      success: true,
      message: "Payment verified successfully",
      data: {
        newBalance: user.licenses,
        creditsAdded: payment.creditsPurchased
      }
    });
  } catch (error) {
    console.error("Error verifying payment:", error);
    res.status(500).json({ success: false, message: "Server error during verification" });
  }
};

// @desc    Get logged in user's transaction history
// @route   GET /api/payments/history
// @access  Private
export const getUserTransactions = async (req: Request, res: Response) => {
  try {
    const userId = (req as any).user?.id;
    
    // Validate pagination params
    const page = parseInt(req.query.page as string) || 1;
    const limit = parseInt(req.query.limit as string) || 10;
    const skip = (page - 1) * limit;

    const transactions = await Transaction.find({ user: userId })
      .sort({ createdAt: -1 })
      .skip(skip)
      .limit(limit);

    const total = await Transaction.countDocuments({ user: userId });

    res.status(200).json({
      success: true,
      data: transactions,
      pagination: {
        total,
        page,
        pages: Math.ceil(total / limit),
      },
    });
  } catch (error) {
    console.error("Error fetching transactions:", error);
    res.status(500).json({ success: false, message: "Server error fetching transactions" });
  }
};
