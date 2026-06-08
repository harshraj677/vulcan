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
  createdBy: Types.ObjectId;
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
    createdBy: { type: Schema.Types.ObjectId, ref: "Admin", required: true },
  },
  { timestamps: true }
);

// Window-based queries on the student-side "available now" feed.
testAssignmentSchema.index({ podId: 1, isActive: 1, availableFrom: 1, availableUntil: 1 });
testAssignmentSchema.index({ targetUserIds: 1, isActive: 1, availableUntil: 1 });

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
