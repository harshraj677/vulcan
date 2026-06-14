import { type Request, type Response } from "express";
import crypto from "crypto";
import Razorpay from "razorpay";
import { Order } from "../models/Order.js";
import { Cart } from "../models/Cart.js";
import { Coupon } from "../models/Coupon.js";
import { checkCouponValidityAndCalculateDiscount } from "../utils/couponHelper.js";
import { fulfillOrderTestItems } from "../services/testEntitlement.service.js";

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

export const createOrder = async (req: Request, res: Response) => {
  try {
    const userId = (req as any).user?.id;
    const cart = await Cart.findOne({ user: userId });

    if (!cart || cart.items.length === 0) {
      return res.status(400).json({ success: false, message: "Cart is empty" });
    }

    const subtotal = cart.totalPrice;

    const order = new Order({
      user: userId,
      items: cart.items,
      subtotal,
      tax: 0,
      discount: 0,
      totalPrice: subtotal,
    });

    await order.save();

    res.status(201).json({ success: true, message: "Order created successfully", orderId: order._id, order });
  } catch (error) {
    console.error("Error creating order:", error);
    res.status(500).json({ success: false, message: "Failed to create order" });
  }
};

export const getOrderDetails = async (req: Request, res: Response) => {
  try {
    const { orderId } = req.params;
    const order = await Order.findById(orderId).populate("user", "name email phone");

    if (!order) {
      return res.status(404).json({ success: false, message: "Order not found" });
    }

    res.status(200).json({ success: true, order });
  } catch (error) {
    console.error("Error fetching order details:", error);
    res.status(500).json({ success: false, message: "Failed to fetch order details" });
  }
};

export const getAllOrders = async (req: Request, res: Response) => {
  try {
    const userId = (req as any).user?.id;
    const orders = await Order.find({ user: userId }).sort({ createdAt: -1 });

    res.status(200).json({ success: true, orders });
  } catch (error) {
    console.error("Error fetching all orders:", error);
    res.status(500).json({ success: false, message: "Failed to fetch orders" });
  }
};

export const validateCoupon = async (req: Request, res: Response) => {
  try {
    const { couponCode, subtotal, items: reqItems } = req.body;
    const userId = (req as any).user?.id;

    if (!couponCode) {
      return res.status(400).json({ success: false, message: "Coupon code is required" });
    }

    const coupon = await Coupon.findOne({ code: couponCode.toUpperCase(), isActive: true });
    if (!coupon) {
      return res.status(400).json({ success: false, message: "Invalid or inactive coupon code" });
    }

    const cartSubtotal = Number(subtotal) || 0;
    
    // Fetch cart to validate applicable products (for normal courses)
    const cart = await Cart.findOne({ user: userId });
    
    // Use items from request if provided (e.g. for licenses), otherwise use cart items
    const itemsToValidate = reqItems && reqItems.length > 0 ? reqItems : (cart ? cart.items : []);

    try {
      const discountAmount = checkCouponValidityAndCalculateDiscount(coupon, userId, itemsToValidate as any, cartSubtotal);

      res.status(200).json({
        success: true,
        message: "Coupon is valid!",
        couponCode: coupon.code,
        discountType: coupon.discountType,
        discountValue: coupon.discountValue,
        discountAmount: discountAmount,
        totalAfterDiscount: Math.round(cartSubtotal - discountAmount),
      });
    } catch (validationError: any) {
      return res.status(400).json({ success: false, message: validationError.message });
    }
  } catch (error) {
    console.error("Error validating coupon:", error);
    res.status(500).json({ success: false, message: "Failed to validate coupon" });
  }
};

export const applyCoupon = async (req: Request, res: Response) => {
  try {
    const { orderId, couponCode } = req.body;
    const userId = (req as any).user?.id;

    if (!orderId || !couponCode) {
      return res.status(400).json({ success: false, message: "Missing order ID or coupon code" });
    }

    const order = await Order.findOne({ _id: orderId, user: userId });
    if (!order) {
      return res.status(404).json({ success: false, message: "Order not found" });
    }

    if (order.status !== "pending") {
      return res.status(400).json({ success: false, message: "Cannot modify a processed order" });
    }

    const coupon = await Coupon.findOne({ code: couponCode.toUpperCase(), isActive: true });
    if (!coupon) {
      return res.status(400).json({ success: false, message: "Invalid or inactive coupon code" });
    }

    try {
      const discountAmount = checkCouponValidityAndCalculateDiscount(coupon, userId, order.items as any, order.subtotal);

      order.discount = discountAmount;
      order.totalPrice = order.subtotal - discountAmount + order.tax;
      order.couponApplied = coupon.code;

      await order.save();

      res.status(200).json({ 
        success: true, 
        message: "Coupon applied successfully", 
        orderId: order._id,
        subtotal: order.subtotal,
        discount: order.discount,
        tax: order.tax,
        totalPrice: order.totalPrice,
        couponApplied: order.couponApplied,
        items: order.items,
        user: order.user
      });
    } catch (validationError: any) {
      return res.status(400).json({ success: false, message: validationError.message });
    }
  } catch (error) {
    console.error("Error applying coupon:", error);
    res.status(500).json({ success: false, message: "Failed to apply coupon" });
  }
};

export const initiateRazorpayPayment = async (req: Request, res: Response) => {
  try {
    const { orderId } = req.body;
    const userId = (req as any).user?.id;

    const order = await Order.findOne({ _id: orderId, user: userId });
    
    if (!order) {
      return res.status(404).json({ success: false, message: "Order not found" });
    }

    if (order.status !== "pending") {
      return res.status(400).json({ success: false, message: "Order already processed or failed" });
    }

    const amountInPaise = Math.round(order.totalPrice * 100); // converting to smallest currency unit
    
    if (amountInPaise === 0) {
        // Free order! (Due to 100% coupon)
        return res.status(200).json({
           success: true,
           data: {
               order: {
                   id: "FREE_ORDER_" + order._id,
                   amount: 0,
                   currency: "INR"
               }
           }
        })
    }

    const options = {
      amount: amountInPaise,
      currency: "INR",
      receipt: `rcpt_${userId.slice(-10)}_${Date.now()}`,
    };

    const razorpayOrder = await getRazorpay().orders.create(options);

    order.razorpayOrderId = razorpayOrder.id;
    await order.save();

    res.status(200).json({
      success: true,
      data: {
        order: {
            id: razorpayOrder.id,
            amount: razorpayOrder.amount,
            currency: razorpayOrder.currency
        }
      },
    });
  } catch (error) {
    console.error("Error initiating razorpay payment:", error);
    res.status(500).json({ success: false, message: "Error initiating payment" });
  }
};

export const razorpayCallback = async (req: Request, res: Response) => {
  try {
    const { razorpay_order_id, razorpay_payment_id, razorpay_signature } = req.body;

    const text = `${razorpay_order_id}|${razorpay_payment_id}`;
    const generated_signature = crypto
      .createHmac("sha256", process.env.RAZORPAY_KEY_SECRET || "")
      .update(text)
      .digest("hex");

    const order = await Order.findOne({ razorpayOrderId: razorpay_order_id });

    if (!order) {
      return res.status(404).json({ success: false, message: "Order not found" });
    }

    if (generated_signature !== razorpay_signature) {
      order.status = "failed";
      await order.save();
      return res.status(400).json({ success: false, message: "Payment verification failed" });
    }

    // Guard fulfilment against a retried callback: only run it the first
    // time this order transitions into "completed".
    const alreadyCompleted = order.status === "completed";

    order.status = "completed";
    order.razorpayPaymentId = razorpay_payment_id;
    order.razorpaySignature = razorpay_signature;
    await order.save();

    // Grant any public tests in this order (mints buyer-scoped
    // assignments). Idempotent per-test, but the order guard avoids the
    // work entirely on a duplicate callback.
    if (!alreadyCompleted) {
      await fulfillOrderTestItems(order);
    }

    // Increment coupon usage counters if a coupon was applied
    if (order.couponApplied) {
      const coupon = await Coupon.findOne({ code: order.couponApplied });
      if (coupon) {
        coupon.usageCount = (coupon.usageCount || 0) + 1;
        const userId = order.user.toString();
        const existingUser = coupon.usedBy.find((u: any) => u.user.toString() === userId);
        if (existingUser) {
          existingUser.count += 1;
        } else {
          coupon.usedBy.push({ user: order.user as any, count: 1 });
        }
        await coupon.save();
      }
    }

    // Clear cart after successful payment
    await Cart.findOneAndDelete({ user: order.user });

    res.status(200).json({ success: true, message: "Payment verified successfully" });
  } catch (error) {
    console.error("Error processing razorpay callback:", error);
    res.status(500).json({ success: false, message: "Server error during verification" });
  }
};
