import mongoose, { Schema, Document, Types } from "mongoose";

/**
 * A per-test license: one seat on ONE test granted to ONE student. Global /
 * test-centric (not pod-scoped) — issued by email so it can be pre-granted
 * before the student signs up, then linked to their userId when they exist.
 *
 * This is distinct from:
 *  - pod TestAssignment (institutional, pod-scoped),
 *  - Subscription (tier covers many tests),
 *  - public-catalog purchase (buyer mints their own access).
 */
export interface ITestLicense extends Document {
  testId: Types.ObjectId;
  testCode: string; // denormalised for display/reference
  email: string; // lowercased — the issued recipient
  userId?: Types.ObjectId | null; // linked when a matching User exists
  status: "active" | "revoked";
  // Per-license overrides (null → fall back to the test's defaults).
  maxAttempts?: number | null;
  validFrom?: Date | null;
  validUntil?: Date | null;
  source: "manual" | "purchase";
  issuedBy?: Types.ObjectId | null;
  createdAt: Date;
  updatedAt: Date;
}

const testLicenseSchema = new Schema<ITestLicense>(
  {
    testId: { type: Schema.Types.ObjectId, ref: "Test", required: true, index: true },
    testCode: { type: String, default: null },
    email: { type: String, required: true, lowercase: true, trim: true, index: true },
    userId: { type: Schema.Types.ObjectId, ref: "User", default: null, index: true },
    status: { type: String, enum: ["active", "revoked"], default: "active", index: true },
    maxAttempts: { type: Number, default: null, min: 0 },
    validFrom: { type: Date, default: null },
    validUntil: { type: Date, default: null },
    source: { type: String, enum: ["manual", "purchase"], default: "manual" },
    issuedBy: { type: Schema.Types.ObjectId, ref: "Admin", default: null },
  },
  { timestamps: true }
);

// One license per (test, student). Re-issuing to the same email updates it.
testLicenseSchema.index({ testId: 1, email: 1 }, { unique: true });
// Hot path: "does this user hold a license for this test?"
testLicenseSchema.index({ testId: 1, userId: 1, status: 1 });

export const TestLicense = mongoose.model<ITestLicense>("TestLicense", testLicenseSchema);
