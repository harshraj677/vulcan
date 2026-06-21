import mongoose, { Schema, Document, Types } from "mongoose";
import { type TestMode, TEST_MODES } from "../constants/testEnums.js";

// An assignment binds a Test to an audience (a pod, or a specific list
// of users inside a pod) with an availability window and attempt cap.
// Keeping this as its own collection (rather than embedding on Test)
// lets the same test be reused across pods / windows without forking
// the test content, and lets the student-side "my assigned tests"
// query stay cheap (single index on userId + availableFrom).

export interface ITestAssignment extends Document {
  testId: Types.ObjectId;
  // null for public-purchase assignments (the bought test has no pod).
  // Those always carry a single buyer in targetUserIds, so the
  // student-side queries match them via the targetUserIds branch.
  podId: Types.ObjectId | null;
  // If targetUserIds is empty, the assignment applies to every user in
  // the pod. Otherwise it's restricted to the listed users.
  targetUserIds: Types.ObjectId[];
  availableFrom: Date;
  availableUntil: Date;
  // Optional per-assignment override. Falls back to Test.maxAttemptsPerStudent.
  maxAttemptsOverride?: number | null;
  // Optional per-assignment mode override. Falls back to Test.mode.
  modeOverride?: TestMode | null;
  // Free-text note shown to students on the test card (e.g. "Re-attempt
  // window opened — please retake by Friday").
  notes?: string;
  isActive: boolean;
  // How this entitlement came to be. "admin" = a teacher assigned it to a
  // pod (createdBy is the admin). "purchase" = the buyer bought a public
  // test; it has no pod and no admin author. Lets the student app split
  // "My Library" (purchased) from pod-assigned tests.
  source: "admin" | "purchase";
  // The admin who created the assignment. Absent for purchase entitlements.
  createdBy?: Types.ObjectId | null;
  createdAt: Date;
  updatedAt: Date;
}

const testAssignmentSchema = new Schema<ITestAssignment>(
  {
    testId: { type: Schema.Types.ObjectId, ref: "Test", required: true, index: true },
    // Nullable: public-purchase assignments have no pod (see interface note).
    podId: { type: Schema.Types.ObjectId, ref: "Pod", default: null, index: true },
    targetUserIds: [{ type: Schema.Types.ObjectId, ref: "User" }],
    availableFrom: { type: Date, required: true },
    availableUntil: { type: Date, required: true },
    maxAttemptsOverride: { type: Number, default: null, min: 0 },
    modeOverride: { type: String, enum: TEST_MODES, default: null },
    notes: { type: String, default: "" },
    isActive: { type: Boolean, default: true, index: true },
    source: {
      type: String,
      enum: ["admin", "purchase"],
      default: "admin",
      index: true,
    },
    createdBy: {
      type: Schema.Types.ObjectId,
      ref: "Admin",
      // Required for admin assignments; purchase entitlements have no admin.
      required: function (this: ITestAssignment) {
        return this.source !== "purchase";
      },
      default: null,
    },
  },
  { timestamps: true }
);

// Window-based queries on the student-side "available now" feed.
testAssignmentSchema.index({ podId: 1, isActive: 1, availableFrom: 1, availableUntil: 1 });
testAssignmentSchema.index({ targetUserIds: 1, isActive: 1, availableUntil: 1 });
// Hot path: startAttempt / getTestInfoForStudent resolve the live assignment
// for a test by (testId, isActive, window). Without this the lookup leans on
// the testId-only index and post-filters in memory under exam-start load.
testAssignmentSchema.index({ testId: 1, isActive: 1, availableUntil: 1, availableFrom: 1 });

// Admin "assignments for this test" list — sorted by availableFrom desc
// (the natural "most recent window first" order on the assign page).
// Without the trailing -1, Mongo can use the index for the filter
// but has to do a separate in-memory sort.
testAssignmentSchema.index(
  { testId: 1, availableFrom: -1 },
  { name: "assignments_by_test_recent" }
);

testAssignmentSchema.pre("validate", function (next) {
  if (this.availableUntil && this.availableFrom && this.availableUntil <= this.availableFrom) {
    return next(new Error("availableUntil must be after availableFrom"));
  }
  next();
});

export const TestAssignment = mongoose.model<ITestAssignment>(
  "TestAssignment",
  testAssignmentSchema
);
