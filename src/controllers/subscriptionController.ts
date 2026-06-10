import type { Request, Response } from "express";
import crypto from "crypto";
import { SubscriptionPlan } from "../models/SubscriptionPlan.js";
import {
  Subscription,
  type SubscriptionStatus,
} from "../models/Subscription.js";
import { getRazorpay, razorpayConfigured } from "../utils/razorpayClient.js";

// Recurring subscriptions via Razorpay Subscriptions. Plan CRUD is
// super-admin only (mirrors Coupons). Subscribing/cancelling is student-
// facing. Subscription STATE is owned by the webhook — the subscribe
// endpoint only creates a "created" row; activation/renewal/lapse all
// arrive as webhook events.
//
// NOTE: this needs RAZORPAY_KEY_ID / RAZORPAY_KEY_SECRET (create plans +
// subscriptions) and RAZORPAY_WEBHOOK_SECRET (verify the webhook). Until
// those are set the endpoints return 503 rather than failing obscurely.

// Razorpay subscriptions need a finite cycle count; 120 monthly cycles
// (~10y) approximates "until the user cancels".
const TOTAL_COUNT = 120;

// ==================== ADMIN — PLAN CRUD (super-admin) ====================

function isSuper(req: Request): boolean {
  return !!(req as any).account?.isSuperAdmin;
}

// Create (and, if Razorpay is configured, register) a Razorpay Plan.
async function createRazorpayPlan(plan: {
  name: string;
  description?: string | null | undefined;
  price: number;
  period: string;
  interval: number;
}): Promise<string | null> {
  if (!razorpayConfigured()) return null;
  const rp: any = await (getRazorpay() as any).plans.create({
    period: plan.period,
    interval: plan.interval || 1,
    item: {
      name: plan.name,
      amount: Math.round(plan.price * 100), // paise
      currency: "INR",
      description: plan.description || undefined,
    },
  });
  return rp?.id ?? null;
}

export const createPlan = async (req: Request, res: Response): Promise<void> => {
  try {
    if (!isSuper(req)) {
      res.status(403).json({ message: "Only a super-admin can manage plans." });
      return;
    }
    const { name, slug, description, level, price, period, interval, perks } = req.body;
    if (!name || !slug || !level || price == null) {
      res.status(400).json({ message: "name, slug, level and price are required." });
      return;
    }
    if (await SubscriptionPlan.findOne({ slug: String(slug).toLowerCase() })) {
      res.status(409).json({ message: "A plan with that slug already exists." });
      return;
    }

    let razorpayPlanId: string | null = null;
    try {
      razorpayPlanId = await createRazorpayPlan({ name, description, price, period: period || "monthly", interval: interval || 1 });
    } catch (e) {
      // Store the plan anyway; it'll be synced lazily on first subscribe.
      console.error("⚠️ Razorpay plan create failed (storing unsynced):", e);
    }

    const plan = await SubscriptionPlan.create({
      name,
      slug: String(slug).toLowerCase(),
      description: description || null,
      level,
      price,
      period: period || "monthly",
      interval: interval || 1,
      perks: Array.isArray(perks) ? perks : [],
      razorpayPlanId,
      createdBy: (req as any).account?._id,
    });
    res.status(201).json({ plan });
  } catch (error: any) {
    res.status(500).json({ message: error.message || "Failed to create plan." });
  }
};

export const listPlansAdmin = async (_req: Request, res: Response): Promise<void> => {
  try {
    const plans = await SubscriptionPlan.find({}).sort({ level: 1 }).lean();
    res.status(200).json({ plans });
  } catch (error: any) {
    res.status(500).json({ message: error.message || "Failed to list plans." });
  }
};

export const updatePlan = async (req: Request, res: Response): Promise<void> => {
  try {
    if (!isSuper(req)) {
      res.status(403).json({ message: "Only a super-admin can manage plans." });
      return;
    }
    const plan = await SubscriptionPlan.findById(req.params.id);
    if (!plan) {
      res.status(404).json({ message: "Plan not found." });
      return;
    }
    const { name, description, perks, isActive, price, period, interval, level } = req.body;
    // Razorpay Plans are immutable — a price/period change means a NEW
    // Razorpay plan. Existing subscribers keep their old plan until they
    // resubscribe; new subscribers get the new one.
    const billingChanged =
      (price != null && price !== plan.price) ||
      (period && period !== plan.period) ||
      (interval != null && interval !== plan.interval);

    if (name !== undefined) plan.name = name;
    if (description !== undefined) plan.description = description;
    if (Array.isArray(perks)) plan.perks = perks;
    if (isActive !== undefined) plan.isActive = isActive;
    if (level != null) plan.level = level;
    if (price != null) plan.price = price;
    if (period) plan.period = period;
    if (interval != null) plan.interval = interval;

    if (billingChanged) {
      try {
        plan.razorpayPlanId = await createRazorpayPlan({
          name: plan.name, description: plan.description, price: plan.price,
          period: plan.period, interval: plan.interval,
        });
      } catch (e) {
        console.error("⚠️ Razorpay plan re-create failed:", e);
      }
    }
    await plan.save();
    res.status(200).json({ plan });
  } catch (error: any) {
    res.status(500).json({ message: error.message || "Failed to update plan." });
  }
};

// Soft-disable — hides the plan from the storefront. We never hard-delete
// a plan that subscriptions may reference.
export const deactivatePlan = async (req: Request, res: Response): Promise<void> => {
  try {
    if (!isSuper(req)) {
      res.status(403).json({ message: "Only a super-admin can manage plans." });
      return;
    }
    const plan = await SubscriptionPlan.findByIdAndUpdate(
      req.params.id, { $set: { isActive: false } }, { new: true }
    );
    if (!plan) {
      res.status(404).json({ message: "Plan not found." });
      return;
    }
    res.status(200).json({ plan });
  } catch (error: any) {
    res.status(500).json({ message: error.message || "Failed to deactivate plan." });
  }
};

// ==================== PUBLIC + STUDENT ====================

// Storefront list — active plans only, cheapest tier first.
export const listPublicPlans = async (_req: Request, res: Response): Promise<void> => {
  try {
    const plans = await SubscriptionPlan.find({ isActive: true })
      .select("name slug description level price period interval perks")
      .sort({ level: 1 })
      .lean();
    res.status(200).json({ plans });
  } catch (error: any) {
    res.status(500).json({ message: error.message || "Failed to list plans." });
  }
};

function getStudentId(req: Request): string | null {
  return (req as any).user?.id || (req as any).user?._id || null;
}

// The user's most recent subscription (any status), with its plan.
export const getMySubscription = async (req: Request, res: Response): Promise<void> => {
  try {
    const userId = getStudentId(req);
    if (!userId) {
      res.status(401).json({ message: "Unauthorised." });
      return;
    }
    const sub = await Subscription.findOne({ userId })
      .sort({ createdAt: -1 })
      .populate("planId", "name slug level price period")
      .lean();
    res.status(200).json({ subscription: sub });
  } catch (error: any) {
    res.status(500).json({ message: error.message || "Failed to fetch subscription." });
  }
};

// Create a Razorpay subscription for the chosen plan and a local row to
// track it. Returns the Razorpay subscription id + key so the client can
// open checkout. Activation comes later via webhook.
export const subscribe = async (req: Request, res: Response): Promise<void> => {
  try {
    const userId = getStudentId(req);
    if (!userId) {
      res.status(401).json({ message: "Unauthorised." });
      return;
    }
    if (!razorpayConfigured()) {
      res.status(503).json({ message: "Subscriptions are not configured yet." });
      return;
    }
    const plan = await SubscriptionPlan.findById(req.body?.planId);
    if (!plan || !plan.isActive) {
      res.status(404).json({ message: "Plan not available." });
      return;
    }

    // Already have a live sub at this level or higher? Don't double-bill.
    const existing = await Subscription.findOne({
      userId,
      status: { $in: ["authenticated", "active", "pending"] },
    }).lean();
    if (existing && existing.level >= plan.level) {
      res.status(409).json({ message: "You already have an active subscription at this level or higher." });
      return;
    }

    // Ensure the plan exists in Razorpay (lazy sync if it wasn't created
    // at plan-create time).
    if (!plan.razorpayPlanId) {
      plan.razorpayPlanId = await createRazorpayPlan({
        name: plan.name, description: plan.description, price: plan.price,
        period: plan.period, interval: plan.interval,
      });
      await plan.save();
    }

    const rzpSub: any = await (getRazorpay() as any).subscriptions.create({
      plan_id: plan.razorpayPlanId,
      total_count: TOTAL_COUNT,
      quantity: 1,
      customer_notify: 1,
      notes: { userId: String(userId), planId: String(plan._id) },
    });

    await Subscription.create({
      userId,
      planId: plan._id,
      level: plan.level,
      razorpaySubscriptionId: rzpSub.id,
      status: "created",
      shortUrl: rzpSub.short_url ?? null,
    });

    res.status(201).json({
      subscriptionId: rzpSub.id,
      shortUrl: rzpSub.short_url ?? null,
      keyId: process.env.RAZORPAY_KEY_ID,
    });
  } catch (error: any) {
    console.error("❌ subscribe:", error);
    res.status(500).json({ message: error.message || "Failed to start subscription." });
  }
};

// Cancel AT CYCLE END — the locked policy: access continues until the
// paid period runs out, then Razorpay's final webhook flips it.
export const cancelSubscription = async (req: Request, res: Response): Promise<void> => {
  try {
    const userId = getStudentId(req);
    if (!userId) {
      res.status(401).json({ message: "Unauthorised." });
      return;
    }
    const sub = await Subscription.findOne({
      userId,
      status: { $in: ["authenticated", "active", "pending"] },
    }).sort({ createdAt: -1 });
    if (!sub) {
      res.status(404).json({ message: "No active subscription to cancel." });
      return;
    }
    if (razorpayConfigured()) {
      try {
        // `true` = cancel at cycle end (keep access until currentEnd).
        await (getRazorpay() as any).subscriptions.cancel(sub.razorpaySubscriptionId, true);
      } catch (e) {
        console.error("⚠️ Razorpay cancel failed:", e);
      }
    }
    sub.cancelAtPeriodEnd = true;
    await sub.save();
    res.status(200).json({ message: "Your subscription will end at the close of the current period.", subscription: sub });
  } catch (error: any) {
    res.status(500).json({ message: error.message || "Failed to cancel subscription." });
  }
};

// ==================== WEBHOOK (raw body, signature-verified) ============

// Razorpay event → local status. The lapse policy lives here: "cancelled"
// arrives only after cancel-at-cycle-end actually lapses, so access (via
// isSubscriptionActive) naturally continues until then; "halted" cuts off
// immediately.
const EVENT_STATUS: Record<string, SubscriptionStatus> = {
  "subscription.authenticated": "authenticated",
  "subscription.activated": "active",
  "subscription.charged": "active",
  "subscription.pending": "pending",
  "subscription.halted": "halted",
  "subscription.cancelled": "cancelled",
  "subscription.completed": "completed",
};

// Mounted with express.raw — req.body is a Buffer here, NOT parsed JSON.
export const razorpayWebhook = async (req: Request, res: Response): Promise<void> => {
  try {
    const secret = process.env.RAZORPAY_WEBHOOK_SECRET;
    if (!secret) {
      res.status(503).send("webhook not configured");
      return;
    }
    const signature = req.headers["x-razorpay-signature"] as string | undefined;
    const raw: Buffer = req.body as any; // express.raw gives a Buffer
    const expected = crypto.createHmac("sha256", secret).update(raw).digest("hex");
    if (!signature || expected !== signature) {
      res.status(400).send("invalid signature");
      return;
    }

    const event = JSON.parse(raw.toString("utf8"));
    const entity = event?.payload?.subscription?.entity;
    const status = EVENT_STATUS[event?.event];

    if (entity?.id && status) {
      const update: Record<string, unknown> = { status };
      if (entity.current_start) update.currentStart = new Date(entity.current_start * 1000);
      if (entity.current_end) update.currentEnd = new Date(entity.current_end * 1000);
      if (entity.customer_id) update.razorpayCustomerId = entity.customer_id;
      await Subscription.findOneAndUpdate(
        { razorpaySubscriptionId: entity.id },
        { $set: update }
      );
    }

    // Always 200 so Razorpay doesn't retry a handled (or irrelevant) event.
    res.status(200).json({ ok: true });
  } catch (error) {
    console.error("❌ razorpayWebhook:", error);
    // 500 → Razorpay will retry; safe because the handler is idempotent.
    res.status(500).send("error");
  }
};
