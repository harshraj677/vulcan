/**
 * Seeds (or refreshes) a NON-super "dummy" admin you can log into the admin
 * panel with, to see exactly what a scoped admin can and cannot do.
 *
 * Run:  npm run seed:dummyadmin
 * Login (admin panel):  dummy.admin@vulcans.com  /  DummyAdmin123!
 *
 * Idempotent — re-running resets the password, permissions, and active state.
 */
import mongoose from "mongoose";
import dotenv from "dotenv";
dotenv.config();
import { Admin } from "../models/Admin.js";
import { Pod } from "../models/Pod.js";

const EMAIL = "dummy.admin@vulcans.com";
const PASSWORD = "DummyAdmin123!";

// A realistic delegated set — NOT super. They can manage pods, the question
// bank and tests, and view analytics/reports — but cannot delete pods,
// manage other admins (Team), author roles, or touch SuperAdmin-only areas.
const customPermissions = [
  { feature: "Groups", actions: ["view", "create", "edit"] },
  { feature: "QuestionBank", actions: ["view", "create", "edit"] },
  { feature: "TestManagement", actions: ["view", "create", "edit", "publish"] },
  { feature: "Analytics", actions: ["view"] },
  { feature: "Reports", actions: ["view"] },
  { feature: "Coupons", actions: ["view"] },
];

const run = async () => {
  await mongoose.connect(process.env.MONGO_URI as string);

  let admin = await Admin.findOne({ email: EMAIL });
  if (!admin) {
    admin = new Admin({ name: "Dummy Admin", email: EMAIL });
    console.log("Creating new dummy admin…");
  } else {
    console.log("Dummy admin exists — refreshing…");
  }

  admin.name = "Dummy Admin";
  admin.password = PASSWORD; // pre-save hook bcrypt-hashes it
  admin.isSuperAdmin = false;
  admin.isActive = true;
  admin.verified = true;
  admin.customPermissions = customPermissions as any;
  // Delegated capability flags: can manage pod members, but not admins/roles.
  admin.canCreateUser = false;
  admin.canUpdateUser = false;
  admin.canDeleteUser = false;
  admin.canCreateRoles = false;
  admin.passwordResetToken = undefined;
  admin.passwordResetExpires = undefined;
  await admin.save();

  // Assign as MANAGER of the seeded "Testing Pod" so pod-scoped actions resolve.
  const pod = await Pod.findOne({ name: "Testing Pod" });
  if (pod) {
    const already = (pod.podAdmins || []).some(
      (pa: any) => pa?.adminId?.toString() === (admin!._id as any).toString()
    );
    if (!already) {
      pod.podAdmins = pod.podAdmins || [];
      pod.podAdmins.push({ adminId: admin._id as any, role: "manager" } as any);
      await pod.save();
      console.log(`Assigned as manager of pod "${pod.name}".`);
    } else {
      console.log(`Already a member of pod "${pod.name}".`);
    }
  } else {
    console.log('No "Testing Pod" found — run `npm run seed:testpod` first if you want a pod assignment.');
  }

  console.log("\n  ✅ DUMMY ADMIN READY");
  console.log("  ──────────────────────────────");
  console.log(`  email:    ${EMAIL}`);
  console.log(`  password: ${PASSWORD}`);
  console.log("  role:     scoped admin (NOT super)");
  console.log("  can:      Groups view/create/edit · QuestionBank view/create/edit");
  console.log("            TestManagement view/create/edit/publish · Analytics view");
  console.log("            Reports view · Coupons view");
  console.log("  cannot:   delete pods · manage admins (Team) · author roles · SuperAdmin areas\n");

  await mongoose.disconnect();
};
run().catch((e) => { console.error(e); process.exit(1); });
