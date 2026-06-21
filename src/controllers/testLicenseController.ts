import type { Request, Response } from "express";
import mongoose from "mongoose";
import validator from "validator";
import { Test } from "../models/Test.js";
import { TestLicense } from "../models/TestLicense.js";
import { TestAttempt } from "../models/TestAttempt.js";
import { Pod } from "../models/Pod.js";
import { User } from "../models/User.js";
import { canWritePod } from "../utils/access.js";

// Can this admin manage licenses for this test? Super always; for a pod test
// the requester must be able to write the pod; for a public/global test, the
// creator or a super admin.
async function canManageTest(requester: any, test: any): Promise<boolean> {
  if (!requester) return false;
  if (requester.isSuperAdmin) return true;
  if (test.podId) {
    const pod = await Pod.findById(test.podId);
    return !!pod && canWritePod(requester, pod);
  }
  return String(test.createdBy) === String(requester._id);
}

/**
 * @route POST /api/tests/:testId/licenses
 * Bulk-issue per-test licenses to a list of student emails. Respects the
 * test's licenseSeats cap (0 = unlimited). Re-issuing to an existing email
 * reactivates/updates that license without consuming a new seat.
 */
export const issueTestLicenses = async (req: Request, res: Response): Promise<void> => {
  try {
    const requester = req.account as any;
    const { testId } = req.params;
    const { emails, maxAttempts, validUntil } = req.body as {
      emails: string[];
      maxAttempts?: number | null;
      validUntil?: string | null;
    };

    if (!Array.isArray(emails) || emails.length === 0) {
      res.status(400).json({ message: "Provide at least one student email." });
      return;
    }
    const test = await Test.findById(testId);
    if (!test) {
      res.status(404).json({ message: "Test not found." });
      return;
    }
    if (!(await canManageTest(requester, test))) {
      res.status(403).json({ message: "You can't manage licenses for this test." });
      return;
    }

    // Normalise + validate emails.
    const clean = Array.from(
      new Set(
        emails
          .map((e) => String(e || "").trim().toLowerCase())
          .filter((e) => validator.isEmail(e))
      )
    );
    const invalid = emails.filter((e) => !validator.isEmail(String(e || "").trim()));
    if (clean.length === 0) {
      res.status(400).json({ message: "No valid emails provided.", invalid });
      return;
    }

    // Seat-cap accounting (0 = unlimited). Re-issuing to an already-licensed
    // email doesn't consume a new seat.
    const existing = await TestLicense.find({ testId, email: { $in: clean } })
      .select("email status")
      .lean();
    const existingEmails = new Set(existing.map((l) => l.email));
    const cap = test.licenseSeats || 0;
    let allowedNew = Infinity;
    if (cap > 0) {
      const activeCount = await TestLicense.countDocuments({ testId, status: "active" });
      allowedNew = Math.max(0, cap - activeCount);
    }

    const skipped: string[] = [];
    const toProcess: string[] = [];
    for (const email of clean) {
      if (existingEmails.has(email)) {
        toProcess.push(email); // updating an existing seat — always allowed
      } else if (allowedNew > 0) {
        toProcess.push(email);
        allowedNew -= 1;
      } else {
        skipped.push(email); // seat cap reached
      }
    }

    // Link to a User where one already exists (so access resolves by userId).
    const users = await User.find({ email: { $in: toProcess } }).select("_id email").lean();
    const userByEmail = new Map(users.map((u) => [String((u as any).email).toLowerCase(), u._id]));

    const validUntilDate = validUntil ? new Date(validUntil) : null;
    const ops = toProcess.map((email) => ({
      updateOne: {
        filter: { testId, email },
        update: {
          $set: {
            testCode: test.testCode,
            status: "active",
            maxAttempts: maxAttempts ?? null,
            validUntil: validUntilDate,
            source: "manual",
            issuedBy: requester._id,
            ...(userByEmail.get(email) ? { userId: userByEmail.get(email) } : {}),
          },
        },
        upsert: true,
      },
    }));
    if (ops.length) await TestLicense.bulkWrite(ops);

    res.status(200).json({
      issued: toProcess.length,
      skipped,
      invalid,
      seatCap: cap,
      message:
        skipped.length > 0
          ? `Issued ${toProcess.length} license(s). ${skipped.length} skipped — seat cap (${cap}) reached.`
          : `Issued ${toProcess.length} license(s).`,
    });
  } catch (error: any) {
    console.error("❌ Error issuing licenses:", error);
    res.status(500).json({ message: error.message || "Failed to issue licenses." });
  }
};

/**
 * @route GET /api/tests/:testId/licenses
 * List a test's licenses + seat usage. Annotates each with attempts used.
 */
export const listTestLicenses = async (req: Request, res: Response): Promise<void> => {
  try {
    const requester = req.account as any;
    const { testId } = req.params;
    const test = await Test.findById(testId).select("testCode accessType licenseSeats podId createdBy");
    if (!test) {
      res.status(404).json({ message: "Test not found." });
      return;
    }
    if (!(await canManageTest(requester, test))) {
      res.status(403).json({ message: "You can't view licenses for this test." });
      return;
    }

    const licenses = await TestLicense.find({ testId }).sort({ createdAt: -1 }).lean();
    const activeCount = licenses.filter((l) => l.status === "active").length;

    // Attempts used per licensed user (best-effort, for the usage column).
    const userIds = licenses.map((l) => l.userId).filter(Boolean);
    const attempts = userIds.length
      ? await TestAttempt.aggregate([
          { $match: { testId: new mongoose.Types.ObjectId(testId), userId: { $in: userIds } } },
          { $group: { _id: "$userId", count: { $sum: 1 } } },
        ])
      : [];
    const usedByUser = new Map(attempts.map((a: any) => [String(a._id), a.count]));

    res.status(200).json({
      testCode: test.testCode,
      accessType: test.accessType,
      seatCap: test.licenseSeats || 0,
      activeCount,
      seatsRemaining: test.licenseSeats ? Math.max(0, test.licenseSeats - activeCount) : null,
      licenses: licenses.map((l) => ({
        id: String(l._id),
        email: l.email,
        status: l.status,
        maxAttempts: l.maxAttempts,
        validUntil: l.validUntil,
        attemptsUsed: l.userId ? usedByUser.get(String(l.userId)) || 0 : 0,
        createdAt: l.createdAt,
      })),
    });
  } catch (error: any) {
    console.error("❌ Error listing licenses:", error);
    res.status(500).json({ message: error.message || "Failed to list licenses." });
  }
};

/**
 * @route DELETE /api/tests/:testId/licenses/:licenseId
 * Revoke a license (frees a seat). Soft — keeps the row for audit.
 */
export const revokeTestLicense = async (req: Request, res: Response): Promise<void> => {
  try {
    const requester = req.account as any;
    const { testId, licenseId } = req.params;
    const test = await Test.findById(testId).select("podId createdBy");
    if (!test) {
      res.status(404).json({ message: "Test not found." });
      return;
    }
    if (!(await canManageTest(requester, test))) {
      res.status(403).json({ message: "You can't manage licenses for this test." });
      return;
    }
    const lic = await TestLicense.findOneAndUpdate(
      { _id: licenseId, testId },
      { $set: { status: "revoked" } },
      { new: true }
    );
    if (!lic) {
      res.status(404).json({ message: "License not found." });
      return;
    }
    res.status(200).json({ message: "License revoked.", id: String(lic._id) });
  } catch (error: any) {
    console.error("❌ Error revoking license:", error);
    res.status(500).json({ message: error.message || "Failed to revoke license." });
  }
};
