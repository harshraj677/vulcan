import { Types } from "mongoose";
import { TestLicense } from "../models/TestLicense.js";
import { User } from "../models/User.js";

/**
 * Returns the active, in-window TestLicense that grants this user access to the
 * given test, or null. Matches by userId OR the user's email (so a license
 * pre-issued before signup still works). Lazily links the license to userId on
 * first match. Checked LIVE at start — never pre-minted — so a revoked or
 * expired license blocks the next start immediately.
 */
export const activeLicenseFor = async (
  userId: Types.ObjectId | string,
  testId: Types.ObjectId | string
): Promise<any | null> => {
  const now = new Date();
  const user = await User.findById(userId).select("email").lean();
  const email = (user as any)?.email?.toLowerCase();

  const lic = await TestLicense.findOne({
    testId,
    status: "active",
    $or: [{ userId }, ...(email ? [{ email }] : [])],
    $and: [
      { $or: [{ validFrom: null }, { validFrom: { $lte: now } }] },
      { $or: [{ validUntil: null }, { validUntil: { $gte: now } }] },
    ],
  });
  if (!lic) return null;

  // Backfill the userId link so future lookups hit the indexed userId path.
  if (!lic.userId) {
    lic.userId = new Types.ObjectId(String(userId));
    await lic.save().catch(() => {});
  }
  return lic;
};
