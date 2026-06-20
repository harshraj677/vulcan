import bcrypt from "bcryptjs";
import dotenv from "dotenv";
import { Admin } from "../models/Admin.js";
import { Role } from "../models/Role.js"; // ✅ Ensure you're using the named export
import { logAdminActivity } from "./adminLogger.js";

dotenv.config();

export const initializeSuperAdmin = async (): Promise<void> => {
  try {
    const superAdminEmail = process.env.SUPER_ADMIN_EMAIL;
    const superAdminPassword = process.env.SUPER_ADMIN_PASSWORD;

    if (!superAdminEmail || !superAdminPassword) {
      throw new Error(
        "Missing SUPER_ADMIN_EMAIL or SUPER_ADMIN_PASSWORD in environment variables."
      );
    }

    const normalizedEmail = superAdminEmail.toLowerCase().trim();

    // 🔒 Single super-admin policy: demote any account flagged isSuperAdmin
    // that is NOT the designated platform owner. There can only ever be one
    // super admin (the env-configured Vulcan account).
    const strayAdmins = await Admin.find({
      isSuperAdmin: true,
      email: { $ne: normalizedEmail },
    }).select("_id email");
    if (strayAdmins.length > 0) {
      await Admin.updateMany(
        { _id: { $in: strayAdmins.map((a) => a._id) } },
        { $set: { isSuperAdmin: false } }
      );
      // Audit each demotion on the affected account (system-initiated).
      for (const a of strayAdmins) {
        await logAdminActivity(
          a._id as any,
          "demote_super",
          "Super-admin flag removed by single-super-admin policy at startup.",
          null
        );
      }
      console.warn(
        `⚠️ Demoted ${strayAdmins.length} stray super admin(s) — only ${normalizedEmail} may be super admin.`
      );
    }

    // ✅ Check if the designated super admin already exists
    const existingSuperAdmin = await Admin.findOne({ email: normalizedEmail });
    if (existingSuperAdmin) {
      // Self-heal: ensure the designated account is actually flagged super.
      if (!existingSuperAdmin.isSuperAdmin) {
        existingSuperAdmin.isSuperAdmin = true;
        await existingSuperAdmin.save();
        console.log("🔧 Re-flagged designated account as super admin:", normalizedEmail);
      }
      console.log("✅ Super Admin already exists:", existingSuperAdmin.email);
      return;
    }

    // ✅ Find or create the 'super-admin' role
    let superAdminRole = await Role.findOne({ name: "super-admin" });

    if (!superAdminRole) {
      console.log(
        "⚠️ Role 'super-admin' not found — creating one automatically..."
      );

      const SUPER_ADMIN_ID = "67fe38636b44e2a71b1a96e7";

      superAdminRole = await Role.create({
        name: "super-admin",
        defaultPermissions: [
          {
            feature: "all",
            actions: ["view", "create", "edit", "delete", "publish"],
          },
        ],
        createdBy: SUPER_ADMIN_ID, // or handle dynamically if you have a system account
      });
      console.log("✅ 'super-admin' role created.");
    }

    // ✅ Create Super Admin
    const superAdmin = await Admin.create({
      name: "Super Admin",
      email: superAdminEmail,
      password: superAdminPassword,
      isSuperAdmin: true,
      role: superAdminRole._id,
      canCreateUser: true,
      canUpdateUser: true,
      canDeleteUser: true,
      canCreateRoles: true,
      permissions: [
        {
          feature: "all",
          actions: ["view", "create", "edit", "delete", "publish"],
        },
      ],
    });

    console.log(`✅ Super Admin created successfully: ${superAdmin.email}`);
  } catch (error: any) {
    console.error("❌ Error initializing Super Admin:", error.message || error);
  }
};
