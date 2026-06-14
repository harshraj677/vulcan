import type { Request, Response } from "express";
import mongoose from "mongoose";
import { Test } from "../models/Test.js";
import { grantPublicTest } from "../services/testEntitlement.service.js";

// Public storefront for purchasable quizzes. UNAUTHENTICATED — anyone on
// the website can browse. Only published + public tests are visible, and
// responses project store-safe fields only: never sections' questionIds,
// pool specs, or anything that could leak the test contents pre-purchase.

const PUBLIC_FILTER = { visibility: "public", status: "published" } as const;

// Fields safe to show on a catalog card / detail page. Notably NO
// `sections` (built into a count-only summary on detail), NO podId,
// NO createdBy.
const CARD_FIELDS =
  "title summary thumbnail price isFree validityDays publicAttempts subscriptionTier tags " +
  "durationSeconds totalQuestions totalMarks mode updatedAt";

/** GET /api/catalog — paginated public catalog with optional search + tag filter. */
export const listPublicCatalog = async (
  req: Request<{}, {}, {}, { page?: string; limit?: string; search?: string; tag?: string }>,
  res: Response
): Promise<void> => {
  try {
    const page = Math.max(1, parseInt(req.query.page ?? "1", 10) || 1);
    const limit = Math.min(48, Math.max(1, parseInt(req.query.limit ?? "12", 10) || 12));
    const { search, tag } = req.query;

    const filter: Record<string, unknown> = { ...PUBLIC_FILTER };
    if (tag) filter.tags = tag;
    if (search && search.trim()) {
      // Case-insensitive prefix/substring match on title + tags. Escaped
      // so a user typing regex metacharacters can't craft a bad pattern.
      const safe = search.trim().replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
      const rx = new RegExp(safe, "i");
      filter.$or = [{ title: rx }, { tags: rx }];
    }

    const [tests, total] = await Promise.all([
      Test.find(filter)
        .select(CARD_FIELDS)
        .sort({ updatedAt: -1 })
        .skip((page - 1) * limit)
        .limit(limit)
        .lean(),
      Test.countDocuments(filter),
    ]);

    res.status(200).json({
      tests,
      page,
      limit,
      total,
      totalPages: Math.ceil(total / limit),
    });
  } catch (error) {
    console.error("❌ listPublicCatalog:", error);
    res.status(500).json({ message: "Internal server error." });
  }
};

/** GET /api/catalog/:id — public detail for one catalog test. */
export const getPublicCatalogTest = async (
  req: Request<{ id: string }>,
  res: Response
): Promise<void> => {
  try {
    const { id } = req.params;
    if (!mongoose.isValidObjectId(id)) {
      res.status(404).json({ message: "Test not found." });
      return;
    }

    const test = await Test.findOne({ _id: id, ...PUBLIC_FILTER })
      .select(
        CARD_FIELDS +
          " description instructions resultVisibility proctoringConfig sections"
      )
      .lean();

    if (!test) {
      res.status(404).json({ message: "Test not found." });
      return;
    }

    // Collapse sections to a contents outline — counts and timing only,
    // never the underlying questionIds or pool folders.
    const sectionSummary = (test.sections ?? []).map((s: any) => ({
      title: s.title,
      description: s.description,
      durationSeconds: s.durationSeconds ?? null,
      questionCount:
        s.pool && (!s.questions || s.questions.length === 0)
          ? s.pool.count
          : s.questions.length,
    }));

    const { sections, ...rest } = test as any;
    res.status(200).json({ test: { ...rest, sections: sectionSummary } });
  } catch (error) {
    console.error("❌ getPublicCatalogTest:", error);
    res.status(500).json({ message: "Internal server error." });
  }
};

/**
 * POST /api/catalog/:id/claim — grab a FREE public test without checkout.
 * Authenticated. Paid tests must go through the cart/order flow instead.
 */
export const claimFreeTest = async (
  req: Request<{ id: string }>,
  res: Response
): Promise<void> => {
  try {
    const userId = (req as any).user?.id;
    if (!userId) {
      res.status(401).json({ message: "Unauthorised." });
      return;
    }
    const { id } = req.params;
    if (!mongoose.isValidObjectId(id)) {
      res.status(404).json({ message: "Test not found." });
      return;
    }

    const test = await Test.findOne({ _id: id, ...PUBLIC_FILTER }).lean();
    if (!test) {
      res.status(404).json({ message: "Test not found." });
      return;
    }
    if (!test.isFree) {
      res.status(400).json({ message: "This test is not free — please purchase it." });
      return;
    }

    const result = await grantPublicTest(String(test._id), userId);
    res.status(200).json({
      success: true,
      alreadyOwned: !result.granted,
      message: result.granted ? "Test added to your library." : "You already have this test.",
    });
  } catch (error) {
    console.error("❌ claimFreeTest:", error);
    res.status(500).json({ message: "Internal server error." });
  }
};
