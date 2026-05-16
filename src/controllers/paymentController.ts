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
import { getOrCreateZohoContact, createAndEmailZohoInvoice } from "../utils/zohoInvoice.js";
import { Coupon } from "../models/Coupon.js";
import { checkCouponValidityAndCalculateDiscount } from "../utils/couponHelper.js";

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
    const { credits, couponCode } = req.body;
    const userId = (req as any).user?.id;

    if (!credits || credits <= 0) {
      return res.status(400).json({ success: false, message: "Invalid credits amount" });
    }

    // Get active pricing
    let pricing = await CreditPricing.findOne({ isActive: true });
    const pricePerCredit = pricing ? pricing.pricePerCredit : 349;
    
    // Calculate final amount in smallest currency unit (paise)
    let finalAmount = credits * pricePerCredit;

    if (couponCode) {
      const coupon = await Coupon.findOne({ code: couponCode.toUpperCase(), isActive: true });
      if (!coupon) {
        return res.status(400).json({ success: false, message: "Invalid or inactive coupon code" });
      }

      try {
        const items = [{
          productId: "license",
          price: pricePerCredit,
          quantity: credits
        }];

        const discountAmount = checkCouponValidityAndCalculateDiscount(
          coupon,
          userId,
          items as any,
          finalAmount
        );

        finalAmount -= Math.round(discountAmount);
      } catch (validationError: any) {
        return res.status(400).json({ success: false, message: validationError.message });
      }
    }

    const amountInPaise = Math.round(finalAmount * 100);

    if (amountInPaise === 0) {
      // Free order (Due to 100% coupon)
      const payment = new Payment({
        user: userId,
        razorpayOrderId: "FREE_ORDER_" + Date.now(),
        amount: 0,
        currency: pricing?.currency || "INR",
        status: "successful",
        creditsPurchased: credits,
        couponApplied: couponCode ? couponCode.toUpperCase() : null,
      });
      await payment.save();

      // Increment coupon usage for free order
      if (couponCode) {
        const coupon = await Coupon.findOne({ code: couponCode.toUpperCase() });
        if (coupon) {
          coupon.usageCount = (coupon.usageCount || 0) + 1;
          const existingUser = coupon.usedBy.find((u: any) => u.user.toString() === userId.toString());
          if (existingUser) {
            existingUser.count += 1;
          } else {
            coupon.usedBy.push({ user: userId, count: 1 });
          }
          await coupon.save();
        }
      }

      const user = await User.findById(userId);
      if (user) {
        user.licenses = (user.licenses || 0) + credits;
        await user.save();

        const transaction = new Transaction({
          user: userId,
          amount: 0,
          type: "CREDIT",
          reason: "Purchase",
          referenceId: payment._id,
          balanceAfter: user.licenses,
        });
        await transaction.save();

        try {
          if (user.email) {
            await sendPaymentConfirmationEmail(
              user.email,
              user.name || "User",
              0,
              credits,
              (transaction as any)._id.toString()
            );

            // Create and send invoice via Zoho
            try {
              const customerId = await getOrCreateZohoContact(user.name || "User", user.email);
              await createAndEmailZohoInvoice(
                customerId,
                user.email,
                0,
                credits,
                pricePerCredit,
                (transaction as any)._id.toString()
              );
            } catch (zohoError) {
              console.error("Zoho Invoice creation failed (Free Flow):", zohoError);
            }
          }
        } catch (emailError) {
          console.error("Failed to send payment confirmation email:", emailError);
        }
      }

      return res.status(200).json({
        success: true,
        data: {
          orderId: payment.razorpayOrderId,
          amount: 0,
          currency: "INR",
          key: process.env.RAZORPAY_KEY_ID,
        },
      });
    }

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
      couponApplied: couponCode ? couponCode.toUpperCase() : null,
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

    // ── Idempotency Guard ──────────────────────────────────────────────
    // If this payment was already verified successfully, return the
    // existing result instead of adding credits again.
    if (payment.status === "successful") {
      console.log(`[verifyPayment] Payment ${razorpay_order_id} already verified. Returning cached success.`);
      const user = await User.findById(userId);
      return res.status(200).json({
        success: true,
        message: "Payment already verified",
        data: {
          newBalance: user?.licenses || 0,
          creditsAdded: payment.creditsPurchased,
        },
      });
    }

    // If it was previously marked as failed, don't allow re-verification
    if (payment.status === "failed") {
      console.log(`[verifyPayment] Payment ${razorpay_order_id} was already marked as failed.`);
      return res.status(400).json({ success: false, message: "This payment was already marked as failed." });
    }

    // ── Signature Verification ─────────────────────────────────────────
    const text = `${razorpay_order_id}|${razorpay_payment_id}`;
    const generated_signature = crypto
      .createHmac("sha256", process.env.RAZORPAY_KEY_SECRET || "")
      .update(text)
      .digest("hex");

    if (generated_signature !== razorpay_signature) {
      console.error(`[verifyPayment] Signature mismatch for order ${razorpay_order_id}.`);
      console.error(`  Expected: ${generated_signature}`);
      console.error(`  Received: ${razorpay_signature}`);
      payment.status = "failed";
      await payment.save();
      return res.status(400).json({ success: false, message: "Payment verification failed" });
    }

    // ── Atomic status update ───────────────────────────────────────────
    // Use findOneAndUpdate with a status condition so that only one
    // concurrent request can transition the payment from "created" →
    // "successful". If another request already changed the status,
    // updatedPayment will be null.
    const updatedPayment = await Payment.findOneAndUpdate(
      { _id: payment._id, status: "created" },
      {
        $set: {
          status: "successful",
          razorpayPaymentId: razorpay_payment_id,
          razorpaySignature: razorpay_signature,
        },
      },
      { new: true }
    );

    if (!updatedPayment) {
      // Another request already processed this payment
      console.log(`[verifyPayment] Race condition caught for order ${razorpay_order_id}. Payment already processed.`);
      const user = await User.findById(userId);
      return res.status(200).json({
        success: true,
        message: "Payment already verified",
        data: {
          newBalance: user?.licenses || 0,
          creditsAdded: payment.creditsPurchased,
        },
      });
    }

    // ── Atomic credit increment ────────────────────────────────────────
    // Use $inc to atomically add credits, preventing read-modify-write
    // race conditions.
    const user = await User.findByIdAndUpdate(
      userId,
      { $inc: { licenses: updatedPayment.creditsPurchased } },
      { new: true }
    );

    if (!user) {
      return res.status(404).json({ success: false, message: "User not found" });
    }

    // Increment coupon usage on successful payment
    if (updatedPayment.couponApplied) {
      const coupon = await Coupon.findOne({ code: updatedPayment.couponApplied });
      if (coupon) {
        coupon.usageCount = (coupon.usageCount || 0) + 1;
        const existingUser = coupon.usedBy.find((u: any) => u.user.toString() === userId.toString());
        if (existingUser) {
          existingUser.count += 1;
        } else {
          coupon.usedBy.push({ user: userId, count: 1 });
        }
        await coupon.save();
      }
    }

    // Create Transaction history
    const transaction = new Transaction({
      user: userId,
      amount: updatedPayment.amount,
      type: "CREDIT",
      reason: "Purchase",
      referenceId: updatedPayment._id,
      balanceAfter: user.licenses,
    });
    await transaction.save();

    // Send confirmation email and Zoho Invoice
    try {
      if (user.email) {
        await sendPaymentConfirmationEmail(
          user.email,
          user.name || "User",
          updatedPayment.amount,
          updatedPayment.creditsPurchased,
          (transaction as any)._id.toString()
        );

        // Create and send invoice via Zoho
        try {
          // Get current pricing for invoice
          const pricingForInvoice = await CreditPricing.findOne({ isActive: true });
          const pricePerCreditForInvoice = pricingForInvoice ? pricingForInvoice.pricePerCredit : 349;

          const customerId = await getOrCreateZohoContact(user.name || "User", user.email);
          await createAndEmailZohoInvoice(
            customerId,
            user.email,
            updatedPayment.amount,
            updatedPayment.creditsPurchased,
            pricePerCreditForInvoice,
            (transaction as any)._id.toString()
          );
        } catch (zohoError) {
          console.error("Zoho Invoice creation failed:", zohoError);
        }
      }
    } catch (emailError) {
      console.error("Failed to send payment confirmation email:", emailError);
    }

    console.log(`[verifyPayment] Successfully verified payment ${razorpay_order_id}. Added ${updatedPayment.creditsPurchased} credits. New balance: ${user.licenses}`);

    res.status(200).json({
      success: true,
      message: "Payment verified successfully",
      data: {
        newBalance: user.licenses,
        creditsAdded: updatedPayment.creditsPurchased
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
