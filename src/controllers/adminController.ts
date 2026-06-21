import { type Request, type Response } from "express";
import bcrypt from "bcryptjs";
import jwt, { type JwtPayload } from "jsonwebtoken";
import mongoose from "mongoose";
import { Admin, type IAdmin } from "../models/Admin.js";
import { Role, type IRole } from "../models/Role.js";
import { type IBlacklist, Blacklist } from "../models/Blacklist.js";
import { Pod } from "../models/Pod.js";
import { canWritePod, resolveAdminPodId } from "../utils/access.js";
import { logPodActivity } from "../utils/podLogger.js";
import { logAdminActivity } from "../utils/adminLogger.js";
import { User } from "../models/User.js";
import { Interview } from "../models/Interview.js";
import { Coupon } from "../models/Coupon.js";
import { sendPasswordSetupEmail } from "../utils/email.js";

// 🧩 Types for request body
interface LoginRequestBody {
  email: string;
  password: string;
}

interface CreateRoleRequestBody {
  name: string;
  defaultPermissions: {
    feature: string;
    actions: ("view" | "create" | "edit" | "delete" | "publish")[];
  }[];
}

interface CreateAdminUserBody {
  name: string;
  email: string;
  role?: string;
  customPermissions?: {
    feature: string;
    actions: ("view" | "create" | "edit" | "delete" | "publish")[];
  }[];
  canCreateUser?: boolean;
  canUpdateUser?: boolean;
  canDeleteUser?: boolean;
  canCreateRoles?: boolean;
  isSuperAdmin?: boolean;
  // Pods this admin should manage, with their pod-scoped role. The admin is
  // added to each pod's team on creation — their permissions then apply only
  // to these pods.
  podAssignments?: { podId: string; role: "owner" | "manager" | "viewer" }[];
}

interface SetupPasswordBody {
  token: string;
  password: string;
}

interface SetupTokenPayload extends JwtPayload {
  email: string;
}

interface RefreshTokenPayload extends JwtPayload {
  id: string;
  exp: number;
}

// ✅ Admin Login
export const loginAdmin = async (
  req: Request<{}, {}, LoginRequestBody>,
  res: Response
): Promise<void> => {
  const { email, password } = req.body;

  try {
    // ⚠️ DEV MODE BYPASS
    if (process.env.DEV_MODE === "true") {
      console.log("⚠️ DEV MODE: Mocking login for", email);

      const isSuperAdmin = email === process.env.SUPER_ADMIN_EMAIL;

      const mockAdmin = {
        id: isSuperAdmin ? "dev-super-admin" : "dev-admin",
        name: isSuperAdmin ? "Development Super Admin" : "Development Admin",
        email: email,
        isSuperAdmin: isSuperAdmin,
        role: isSuperAdmin ? "super-admin" : "admin",
      };

      const accessToken = "dev-token-" + Date.now();
      const refreshToken = "dev-refresh-" + Date.now();

      res.cookie("accessToken", accessToken, { httpOnly: true, path: "/" });
      res.cookie("refreshToken", refreshToken, { httpOnly: true, path: "/" });

      res.status(200).json({
        message: "Login successful (Dev Mode)",
        admin: mockAdmin,
        token: accessToken // Send token in body for frontend convenience
      });
      return;
    }

    console.log("🔍 Checking email:", email);

    const admin = await Admin.findOne({ email }).populate<{
      role: { name: string };
    }>("role");

    if (!admin) {
      console.log("❌ Admin not found for email:", email);
      res.status(404).json({ message: "Admin not found" });
      return;
    }

    // 🚫 Deactivated accounts cannot log in (super admin is never deactivatable).
    if (admin.isActive === false) {
      console.warn("❌ Deactivated admin attempted login:", email);
      res.status(403).json({
        message:
          "This admin account has been deactivated. Please contact the platform administrator.",
      });
      return;
    }

    // Resolve this admin's home pod from ANY relationship (managedBy, the
    // podAdmins[] team, or createdBy) — not just managedBy, so admins assigned
    // via pod-assignment land on their pod instead of "No Pod Assigned".
    const homePodId = await resolveAdminPodId(admin._id);

    if (!password) {
      console.warn("⚠️ No password provided in request body");
      res.status(400).json({ message: "Password is required." });
      return;
    }

    if (!admin.password) {
      console.error("❌ Admin found but password is missing in DB:", email);
      res.status(500).json({
        message: "Password not set for this admin. Please contact support.",
      });
      return;
    }

    console.log("🔍 Fetched admin._id:", admin._id);
    console.log("🔑 Stored hashed password:", admin.password);

    console.log("Password from client:", JSON.stringify(password));
    console.log(
      "Password in .env:",
      JSON.stringify(process.env.SUPER_ADMIN_PASSWORD)
    );

    const isPasswordValid = await bcrypt.compare(password, admin.password);
    console.log("🔍 Password comparison result:", isPasswordValid);
    console.log(
      "Manual check:",
      await bcrypt.compare("Admin@123", admin.password)
    );

    if (!isPasswordValid) {
      console.log("❌ Invalid password for email:", email);
      res.status(401).json({ message: "Invalid credentials" });
      return;
    }

    const isProduction = process.env.NODE_ENV === "production";
    const cookieOptions = {
      httpOnly: true,
      secure: isProduction,
      sameSite: isProduction ? ("none" as const) : ("lax" as const),
      path: "/",
    };

    // 🛡️ JWT Tokens
    const accessToken = jwt.sign(
      {
        id: admin._id,
        isSuperAdmin: admin.isSuperAdmin,
        roleName: (admin.role as any)?.name || null,
      },
      process.env.JWT_SECRET as string,
      { expiresIn: "24h" }
    );

    const refreshToken = jwt.sign(
      { id: admin._id },
      process.env.JWT_REFRESH_SECRET as string,
      { expiresIn: "7d" }
    );

    // Optionally persist refresh token (if your model supports it)
    (admin as any).refreshToken = refreshToken;
    await admin.save();

    res.cookie("adminAccessToken", accessToken, {
      ...cookieOptions,
      maxAge: 60 * 60 * 1000,
    });
    res.cookie("adminRefreshToken", refreshToken, {
      ...cookieOptions,
      maxAge: 7 * 24 * 60 * 60 * 1000,
    });

    console.log("✅ Login successful!");

    res.status(200).json({
      message: "Login successful",
      token: accessToken, // Explicitly include the token for localStorage
      admin: {
        id: admin._id,
        name: admin.name,
        email: admin.email,
        isSuperAdmin: admin.isSuperAdmin,
        role: (admin.role as any)?.name || null,
        podId: homePodId,
      },
    });
  } catch (error) {
    console.error("❌ Error logging in admin:", error);
    res.status(500).json({ message: "Internal server error." });
  }
};

export const createRole = async (
  req: Request<{}, {}, CreateRoleRequestBody>,
  res: Response
): Promise<void> => {
  try {
    const { name, defaultPermissions } = req.body;
    const creator = req.account as IAdmin | undefined;

    if (!creator) {
      res
        .status(401)
        .json({ message: "Unauthorized: Admin not found in request." });
      return;
    }

    console.log(`🔍 Checking if ${creator.email} can create role: ${name}`);

    const hasPermission = creator.isSuperAdmin || creator.canCreateRoles;
    if (!hasPermission) {
      console.warn(
        `❌ ${creator.email} attempted to create role without permission`
      );
      res
        .status(403)
        .json({ message: "You do not have permission to create new roles." });
      return;
    }

    if (!name || typeof name !== "string" || name.trim().length < 3) {
      res
        .status(400)
        .json({ message: "Role name must be at least 3 characters long." });
      return;
    }

    const validActions = [
      "view",
      "create",
      "edit",
      "delete",
      "publish",
    ] as const;

    // 🧠 Validate defaultPermissions
    const isValidPermissions =
      Array.isArray(defaultPermissions) &&
      defaultPermissions.length > 0 &&
      defaultPermissions.every(
        (p) =>
          p.feature &&
          typeof p.feature === "string" &&
          Array.isArray(p.actions) &&
          p.actions.every((action) => validActions.includes(action))
      );

    if (!isValidPermissions) {
      res.status(400).json({
        message:
          "Invalid permissions format. Ensure correct feature and allowed actions.",
      });
      return;
    }

    const roleName = name.trim().toLowerCase();

    // 🔍 Check for duplicate role name
    const existingRole = await Role.findOne({ name: roleName });
    if (existingRole) {
      res
        .status(400)
        .json({ message: "A role with this name already exists." });
      return;
    }

    // 🧠 Permission scope validation (non-superadmin)
    if (!creator.isSuperAdmin) {
      const creatorPermissions = [
        ...(creator.rolePermissions || []),
        ...(creator.customPermissions || []),
      ];

      // The "all" feature is the wildcard (matches createAdminUser's grant
      // check). The old test for a non-existent `accessLevel === "full"` field
      // meant a legitimate "all" holder was never recognized.
      const hasFullAccess = creatorPermissions.some((p) => p.feature === "all");

      const failedChecks: { feature: string; reason: string }[] = [];

      const canAssign = defaultPermissions.every((requested) => {
        if (hasFullAccess) return true;

        const matching = creatorPermissions.find(
          (cp) => cp.feature === requested.feature
        );
        if (!matching) {
          failedChecks.push({
            feature: requested.feature,
            reason: "Feature not present in your permissions",
          });
          return false;
        }

        const unauthorizedActions = requested.actions.filter(
          (a) => !matching.actions.includes(a)
        );

        if (unauthorizedActions.length > 0) {
          failedChecks.push({
            feature: requested.feature,
            reason: `Unauthorized actions: ${unauthorizedActions.join(", ")}`,
          });
          return false;
        }

        return true;
      });

      if (!canAssign) {
        console.warn(
          `❌ ${creator.email} tried to assign invalid permissions:`,
          failedChecks
        );
        res.status(403).json({
          message: "Permission assignment failed.",
          reason: "One or more permissions exceed your current scope.",
          failedPermissions: failedChecks,
        });
        return;
      }
    }

    // ✅ Create new role
    const newRole: IRole = await Role.create({
      name: roleName,
      defaultPermissions,
      createdBy: creator._id,
    });

    console.log(
      `✅ Role '${roleName}' created successfully by ${creator.email}`
    );

    res.status(201).json({
      message: "Role created successfully.",
      role: newRole,
    });
  } catch (error) {
    console.error("❌ Error creating role:", error);
    res.status(500).json({ message: "Internal server error." });
  }
};

export const createAdminUser = async (
  req: Request<{}, {}, CreateAdminUserBody>,
  res: Response
): Promise<void> => {
  try {
    const {
      name,
      email,
      role,
      customPermissions,
      canCreateUser,
      canUpdateUser,
      canDeleteUser,
      canCreateRoles,
      isSuperAdmin,
      podAssignments,
    } = req.body;

    const creator = req.account as IAdmin | undefined;

    if (!creator) {
      res
        .status(401)
        .json({ message: "Unauthorized: No admin found in request." });
      return;
    }

    console.log(
      `🔍 Checking if ${creator.email} can create user with role: ${role}`
    );
    console.log(`🔍 Super Admin Status: ${creator.isSuperAdmin}`);
    console.log(
      `🔍 Requested Custom Permissions:`,
      JSON.stringify(customPermissions, null, 2)
    );

    // 🚫 Single super-admin policy: there is exactly one super admin — the
    // platform owner (Vulcan, set via SUPER_ADMIN_EMAIL). No additional super
    // admins can ever be created, regardless of who is asking. Everyone else
    // gets scoped permissions instead.
    if (isSuperAdmin) {
      res.status(403).json({
        message:
          "Only one super admin exists (the platform owner). Additional super admins cannot be created — grant scoped permissions instead.",
      });
      return;
    }

    // 🚫 Permission to create admin accounts (canCreateUser, not canCreateRoles
    // — creating an admin is a user-management action, not role authoring).
    if (!creator.isSuperAdmin && !creator.canCreateUser) {
      res
        .status(403)
        .json({ message: "You do not have permission to create admin accounts." });
      return;
    }

    // ✅ Determine role permissions
    let rolePermissions: IAdmin["rolePermissions"] = [];

    if (isSuperAdmin) {
      rolePermissions = [
        {
          feature: "all",
          actions: ["view", "create", "edit", "delete", "publish"],
          isPermanent: true,
        },
      ];
    } else if (role) {
      // Optional named-role preset. Pure-toggle admins pass no role and
      // get their permissions entirely from customPermissions below.
      const roleData = await Role.findById(role);
      if (!roleData) {
        res.status(400).json({ message: "The selected role does not exist." });
        return;
      }
      // 🔒 A creator may only hand out a role whose permissions they
      // themselves hold. Without this, a non-super could assign a
      // high-power role (e.g. one carrying feature "all") created by
      // someone else and mint an admin that outranks them.
      if (!creator.isSuperAdmin) {
        const creatorEffective = [
          ...(creator.rolePermissions || []),
          ...(creator.customPermissions || []),
        ];
        const creatorHasAll = creatorEffective.some((cp) => cp.feature === "all");
        const roleWithinScope =
          creatorHasAll ||
          (roleData.defaultPermissions || []).every((p) => {
            const owned = creatorEffective.find((cp) => cp.feature === p.feature);
            return owned && p.actions.every((a) => owned.actions.includes(a));
          });
        if (!roleWithinScope) {
          res.status(403).json({
            message: "Cannot assign a role with permissions higher than your own.",
          });
          return;
        }
      }
      rolePermissions = roleData.defaultPermissions;
    }

    // ✅ Validate custom permissions (optional).
    // A creator may only grant permissions they themselves hold. Their
    // effective set = rolePermissions + customPermissions; the wildcard
    // feature "all" (super admins, or anyone granted it) covers
    // everything. Previously this checked a non-existent `accessLevel`
    // field, so even super admins were wrongly rejected.
    let validatedCustomPermissions: IAdmin["customPermissions"] = [];

    if (
      customPermissions &&
      Array.isArray(customPermissions) &&
      customPermissions.length > 0
    ) {
      const creatorEffective = [
        ...(creator.rolePermissions || []),
        ...(creator.customPermissions || []),
      ];
      const creatorHasAll = creator.isSuperAdmin
        ? true
        : creatorEffective.some((cp) => cp.feature === "all");

      const isValid =
        creatorHasAll ||
        customPermissions.every((p) => {
          const owned = creatorEffective.find((cp) => cp.feature === p.feature);
          if (!owned) return false;
          return p.actions.every((action) => owned.actions.includes(action));
        });

      if (!isValid) {
        res.status(403).json({
          message: "Cannot assign custom permissions higher than your own.",
        });
        return;
      }

      validatedCustomPermissions = customPermissions;
    }

    // ✅ User management permission inheritance
    if (!creator.isSuperAdmin && !isSuperAdmin) {
      const isValidUserManagement =
        (!canCreateUser || creator.canCreateUser) &&
        (!canUpdateUser || creator.canUpdateUser) &&
        (!canDeleteUser || creator.canDeleteUser);

      if (!isValidUserManagement) {
        res.status(403).json({
          message: "Cannot assign user management rights higher than your own.",
        });
        return;
      }
    }

    // 🔍 Check for existing admin
    const existingAdmin = await Admin.findOne({ email });
    if (existingAdmin) {
      res
        .status(400)
        .json({ message: "An admin with this email already exists." });
      return;
    }

    // ✅ Validate pod assignments BEFORE creating the admin, so a bad
    // assignment never leaves an orphaned account behind. The creator may
    // only assign pods they themselves can write to (super admin: any pod).
    const VALID_POD_ROLES = ["owner", "manager", "viewer"] as const;
    let resolvedAssignments: { pod: any; role: (typeof VALID_POD_ROLES)[number] }[] = [];
    if (Array.isArray(podAssignments) && podAssignments.length > 0) {
      for (const a of podAssignments) {
        if (!a?.podId || !mongoose.Types.ObjectId.isValid(a.podId)) {
          res.status(400).json({ message: "Invalid pod id in assignments." });
          return;
        }
        const role = VALID_POD_ROLES.includes(a.role as any) ? a.role : "manager";
        const pod = await Pod.findById(a.podId);
        if (!pod || pod.isDeleted) {
          res.status(404).json({ message: `Pod ${a.podId} not found.` });
          return;
        }
        if (!canWritePod(creator, pod)) {
          res.status(403).json({
            message: `You cannot assign admins to pod "${pod.name}".`,
          });
          return;
        }
        resolvedAssignments.push({ pod, role: role as (typeof VALID_POD_ROLES)[number] });
      }
    }

    // 🪙 Setup token for password creation link
    const setupToken = jwt.sign({ email }, process.env.JWT_SECRET as string, {
      expiresIn: "24h",
    });

    // ✅ Create new admin
    const newAdmin = new Admin({
      name,
      email,
      role: isSuperAdmin ? undefined : role,
      isSuperAdmin: !!isSuperAdmin,
      rolePermissions,
      customPermissions: validatedCustomPermissions,
      canCreateUser: isSuperAdmin ? true : canCreateUser,
      canUpdateUser: isSuperAdmin ? true : canUpdateUser,
      canDeleteUser: isSuperAdmin ? true : canDeleteUser,
      canCreateRoles: isSuperAdmin ? true : canCreateRoles,
      canGrantExtraPermissions: isSuperAdmin ? true : false,
      password: undefined,
      passwordResetToken: setupToken,
      passwordResetExpires: new Date(Date.now() + 24 * 60 * 60 * 1000),
    });

    await newAdmin.save();

    await logAdminActivity(
      newAdmin._id as mongoose.Types.ObjectId,
      "create",
      `Account created by ${creator.email}.`,
      creator._id as mongoose.Types.ObjectId
    );

    // ✅ Add the new admin to each assigned pod's team. Already validated
    // above; skip any pod where they're somehow already a member.
    for (const { pod, role } of resolvedAssignments) {
      const newAdminId = newAdmin._id as mongoose.Types.ObjectId;
      const already = (pod.podAdmins || []).some(
        (pa: any) => pa?.adminId && pa.adminId.toString() === newAdminId.toString()
      );
      if (already) continue;
      pod.podAdmins = pod.podAdmins || [];
      pod.podAdmins.push({
        adminId: newAdmin._id as mongoose.Types.ObjectId,
        role,
        addedBy: creator._id as mongoose.Types.ObjectId,
      } as any);
      await pod.save();
      await logPodActivity(
        pod._id as mongoose.Types.ObjectId,
        "admin_added",
        `${newAdmin.name} added to pod team as ${role}.`,
        creator._id as mongoose.Types.ObjectId
      );
    }

    // ✅ Send password setup email
    sendPasswordSetupEmail(name, email, setupToken);

    console.log(`✅ Admin '${email}' created successfully by ${creator.email}`);

    res.status(201).json({
      message: "Admin created. Password setup link will be sent to email.",
      admin: {
        id: newAdmin._id,
        name: newAdmin.name,
        email: newAdmin.email,
        isSuperAdmin: newAdmin.isSuperAdmin,
        role: newAdmin.role,
        assignedPods: resolvedAssignments.map((a) => ({
          podId: a.pod._id,
          name: a.pod.name,
          role: a.role,
        })),
      },
    });
  } catch (error) {
    console.error("❌ Error creating admin:", error);
    res.status(500).json({ message: "Internal server error." });
  }
};

// Edit an existing admin's permission toggles + management flags. The
// companion to createAdminUser — same "can't grant above your own"
// rule. Used by the Admins page "Edit permissions" dialog. Does NOT
// touch name/email/password; permissions only.
export const updateAdminPermissions = async (
  req: Request<{ adminId: string }, {}, CreateAdminUserBody>,
  res: Response
): Promise<void> => {
  try {
    const { adminId } = req.params;
    const {
      customPermissions,
      canCreateUser,
      canUpdateUser,
      canDeleteUser,
      canCreateRoles,
    } = req.body;

    const creator = req.account as IAdmin | undefined;
    if (!creator) {
      res.status(401).json({ message: "Unauthorized." });
      return;
    }

    const target = await Admin.findById(adminId);
    if (!target) {
      res.status(404).json({ message: "Admin not found." });
      return;
    }

    // Don't let a non-super edit a super admin, and don't let anyone
    // strip the last super admin's powers here.
    if (target.isSuperAdmin && !creator.isSuperAdmin) {
      res
        .status(403)
        .json({ message: "You cannot edit a super admin's permissions." });
      return;
    }

    // Validate requested permissions against the creator's own.
    if (Array.isArray(customPermissions) && customPermissions.length > 0) {
      const creatorEffective = [
        ...(creator.rolePermissions || []),
        ...(creator.customPermissions || []),
      ];
      const creatorHasAll = creator.isSuperAdmin
        ? true
        : creatorEffective.some((cp) => cp.feature === "all");

      const isValid =
        creatorHasAll ||
        customPermissions.every((p) => {
          const owned = creatorEffective.find((cp) => cp.feature === p.feature);
          return owned && p.actions.every((a) => owned.actions.includes(a));
        });

      if (!isValid) {
        res.status(403).json({
          message: "Cannot assign permissions higher than your own.",
        });
        return;
      }
    }

    // Apply. Empty array clears all custom permissions ("delete all the
    // permissions they have").
    if (customPermissions !== undefined) {
      target.customPermissions = customPermissions;
    }
    if (canCreateUser !== undefined) target.canCreateUser = canCreateUser;
    if (canUpdateUser !== undefined) target.canUpdateUser = canUpdateUser;
    if (canDeleteUser !== undefined) target.canDeleteUser = canDeleteUser;
    if (canCreateRoles !== undefined) target.canCreateRoles = canCreateRoles;

    await target.save();

    await logAdminActivity(
      target._id as mongoose.Types.ObjectId,
      "permissions_update",
      `Permissions updated by ${creator.email}.`,
      creator._id as mongoose.Types.ObjectId
    );

    res.status(200).json({
      message: "Permissions updated.",
      admin: {
        id: target._id,
        name: target.name,
        email: target.email,
        isSuperAdmin: target.isSuperAdmin,
        customPermissions: target.customPermissions,
        canCreateUser: target.canCreateUser,
        canUpdateUser: target.canUpdateUser,
        canDeleteUser: target.canDeleteUser,
        canCreateRoles: target.canCreateRoles,
      },
    });
  } catch (error) {
    console.error("❌ Error updating admin permissions:", error);
    res.status(500).json({ message: "Internal server error." });
  }
};

export const getAllAdmins = async (
  req: Request<{}, {}, {}, { role?: string }>, // Explicit query typing
  res: Response
): Promise<void> => {
  try {
    const requester = req.account as IAdmin | undefined;

    if (!requester) {
      res
        .status(401)
        .json({ message: "Unauthorized: No account found in request." });
      return;
    }

    console.log(`🔍 Fetching all admins for ${requester.email}`);

    // Fix corrupted role fields stored as plain strings (e.g. "super-admin") instead of ObjectIds
    await Admin.updateMany(
      { role: { $type: "string" } },
      { $unset: { role: 1 } }
    );

    const query: Record<string, any> = {};

    // ✅ Optional role filter from query param
    if (req.query.role) {
      query.role = req.query.role;
    }

    const admins = await Admin.find(query)
      .select("-password -passwordResetToken -passwordResetExpires")
      .populate("role", "name")
      .sort({ createdAt: -1 })
      .lean();

    console.log(`✅ Returning ${admins.length} admins`);

    res.status(200).json(admins);
  } catch (error) {
    console.error("❌ Error fetching all admins:", error);
    res.status(500).json({ message: "Internal server error." });
  }
};

/**
 * @desc Delete an admin (Super Admin only)
 * @route DELETE /api/admin/:adminId
 * @access Private (Super Admin only)
 */
export const deleteAdmin = async (
  req: Request,
  res: Response
): Promise<void> => {
  try {
    const requester = req.account as IAdmin | undefined;
    const { adminId } = req.params as { adminId: string };

    if (!requester) {
      res.status(401).json({ message: "Unauthorized: No account found in request." });
      return;
    }

    // ✅ Only super admins can delete admins
    if (!requester.isSuperAdmin) {
      console.warn(`❌ ${requester.email} attempted to delete admin without super admin permission`);
      res.status(403).json({
        message: "Access denied. Only Super Admins can delete admin accounts.",
      });
      return;
    }

    // ✅ Validate adminId
    if (!mongoose.Types.ObjectId.isValid(adminId)) {
      res.status(400).json({ message: "Invalid admin ID format." });
      return;
    }

    // ✅ Find the admin to delete
    const adminToDelete = await Admin.findById(adminId);
    if (!adminToDelete) {
      res.status(404).json({ message: "Admin not found." });
      return;
    }

    // ✅ Prevent deleting yourself
    if (requester._id && requester._id.toString() === adminId) {
      res.status(400).json({
        message: "You cannot delete your own admin account. Please contact another super admin.",
      });
      return;
    }

    // ✅ Prevent deleting another super admin
    if (adminToDelete.isSuperAdmin) {
      res.status(400).json({
        message: "Cannot delete a Super Admin account. Only Super Admins can manage Super Admin accounts.",
      });
      return;
    }

    // ✅ Check if admin manages any pods
    const managedPods = await Pod.countDocuments({ managedBy: adminId });
    if (managedPods > 0) {
      res.status(400).json({
        message: `Cannot delete this admin. They are currently managing ${managedPods} pod(s). Please reassign or delete those pods first.`,
        managedPodsCount: managedPods,
      });
      return;
    }

    // ✅ Remove the admin from every pod team first, so no pod is left with a
    // dangling podAdmins[] entry pointing at a deleted account.
    const teamCleanup = await Pod.updateMany(
      { "podAdmins.adminId": adminId },
      { $pull: { podAdmins: { adminId } } }
    );

    // ✅ Delete the admin
    await adminToDelete.deleteOne();

    console.log(
      `✅ Admin '${adminToDelete.email}' (ID: ${adminId}) deleted by ${requester.email}; removed from ${teamCleanup.modifiedCount} pod team(s)`
    );

    res.status(200).json({
      message: `Admin '${adminToDelete.name}' has been successfully deleted.`,
      removedFromPods: teamCleanup.modifiedCount,
      deletedAdmin: {
        id: adminToDelete._id,
        name: adminToDelete.name,
        email: adminToDelete.email,
        role: adminToDelete.role,
      },
    });
  } catch (error) {
    console.error("❌ Error deleting admin:", error);
    res.status(500).json({ message: "Internal server error." });
  }
};

/**
 * @desc   Activate / deactivate an admin account (reversible). A deactivated
 *         admin keeps all data but cannot log in or act. The single super
 *         admin can never be deactivated, and you can't deactivate yourself.
 * @route  PATCH /api/admin/:adminId/active
 * @access Private (super admin, or admin with Team:edit)
 */
export const toggleAdminActiveStatus = async (
  req: Request<{ adminId: string }, {}, { reason?: string }>,
  res: Response
): Promise<void> => {
  try {
    const requester = req.account as IAdmin | undefined;
    const { adminId } = req.params;
    const { reason } = req.body ?? {};

    if (!requester) {
      res.status(401).json({ message: "Unauthorized." });
      return;
    }

    // 🔒 Only the super admin may activate/deactivate admin accounts — this
    // is an authority-level action, not a delegated one. Prevents a peer
    // admin with Team:edit from disabling colleagues.
    if (!requester.isSuperAdmin) {
      res.status(403).json({
        message: "Only the super admin can activate or deactivate admin accounts.",
      });
      return;
    }

    if (!mongoose.Types.ObjectId.isValid(adminId)) {
      res.status(400).json({ message: "Invalid admin ID format." });
      return;
    }

    const target = await Admin.findById(adminId);
    if (!target) {
      res.status(404).json({ message: "Admin not found." });
      return;
    }

    // 🚫 The super admin can never be deactivated.
    if (target.isSuperAdmin) {
      res.status(400).json({
        message: "The super admin account cannot be deactivated.",
      });
      return;
    }

    // 🚫 Can't deactivate yourself.
    if (requester._id && requester._id.toString() === adminId) {
      res.status(400).json({
        message: "You cannot deactivate your own account.",
      });
      return;
    }

    target.isActive = !(target.isActive ?? true);
    target.deactivatedAt = target.isActive ? null : new Date();
    target.deactivatedReason = target.isActive
      ? null
      : typeof reason === "string"
      ? reason.trim().slice(0, 300)
      : null;
    await target.save();

    await logAdminActivity(
      target._id as mongoose.Types.ObjectId,
      target.isActive ? "activate" : "deactivate",
      target.isActive
        ? `Account reactivated by ${requester.email}.`
        : `Account deactivated by ${requester.email}${target.deactivatedReason ? ` — ${target.deactivatedReason}` : ""}.`,
      requester._id as mongoose.Types.ObjectId
    );

    console.log(
      `✅ Admin '${target.email}' ${target.isActive ? "activated" : "deactivated"} by ${requester.email}`
    );

    // When deactivating, warn if this admin solely manages pods (managedBy):
    // those pods would have no day-to-day manager (only the super admin) until
    // ownership is transferred. Surface them so the super admin can reassign.
    let orphanedPods: { id: string; name: string }[] = [];
    if (!target.isActive) {
      const managed = await Pod.find({ managedBy: target._id, isDeleted: false })
        .select("_id name")
        .lean();
      orphanedPods = managed.map((p) => ({ id: String(p._id), name: p.name }));
    }

    res.status(200).json({
      message: target.isActive ? "Admin activated." : "Admin deactivated.",
      ...(orphanedPods.length
        ? {
            warning: `This admin manages ${orphanedPods.length} pod(s) that now have no active manager. Transfer ownership to keep them maintainable.`,
            managedPods: orphanedPods,
          }
        : {}),
      admin: {
        id: target._id,
        name: target.name,
        email: target.email,
        isActive: target.isActive,
        deactivatedAt: target.deactivatedAt,
        deactivatedReason: target.deactivatedReason,
      },
    });
  } catch (error) {
    console.error("❌ Error toggling admin active status:", error);
    res.status(500).json({ message: "Internal server error." });
  }
};

export const setupPassword = async (
  req: Request<{}, {}, SetupPasswordBody>,
  res: Response
): Promise<void> => {
  try {
    const { token, password } = req.body;

    console.log("🟡 Token received:", token);
    console.log("🟡 Raw password received:", password);

    if (!token || !password || password.trim().length < 8) {
      res.status(400).json({
        message: "Valid token and password (min 8 characters) are required.",
      });
      return;
    }

    // ✅ Verify & decode token
    let decoded: SetupTokenPayload;
    try {
      decoded = jwt.verify(
        token,
        process.env.JWT_SECRET as string
      ) as SetupTokenPayload;
    } catch {
      res.status(400).json({ message: "Invalid or expired token." });
      return;
    }

    // ✅ Find admin by decoded email
    const admin = await Admin.findOne({ email: decoded.email });

    if (
      !admin ||
      admin.passwordResetToken !== token ||
      !admin.passwordResetExpires ||
      Date.now() > new Date(admin.passwordResetExpires).getTime()
    ) {
      res.status(400).json({ message: "Invalid or expired setup token." });
      return;
    }

    // ✅ Set new password (auto-hashed by pre-save hook)
    admin.password = password;
    admin.passwordResetToken = undefined;
    admin.passwordResetExpires = undefined;

    await admin.save();

    console.log(`✅ Password successfully set for admin: ${admin.email}`);

    res.status(200).json({
      message: "Password successfully set. You can now log in.",
    });
  } catch (error) {
    console.error("❌ Error setting up password:", error);
    res.status(500).json({ message: "Internal server error." });
  }
};

export const refreshTokenAdmin = async (
  req: Request,
  res: Response
): Promise<void> => {
  try {
    // 🧠 Retrieve refresh token from cookie, body, or headers
    const oldRefreshToken: string | undefined =
      req.cookies?.adminRefreshToken ||
      req.body?.refreshToken ||
      (req.headers["x-refresh-token"] as string | undefined);

    if (!oldRefreshToken) {
      console.warn("⚠️ Refresh token missing.");
      res.status(401).json({ message: "Refresh token missing." });
      return;
    }

    // ✅ Verify old refresh token
    let decoded: RefreshTokenPayload;
    try {
      decoded = jwt.verify(
        oldRefreshToken,
        process.env.JWT_REFRESH_SECRET as string
      ) as RefreshTokenPayload;
    } catch (error: any) {
      console.error("❌ Invalid refresh token:", error.message);
      res.status(401).json({ message: "Invalid or expired refresh token." });
      return;
    }

    // ✅ Lookup admin
    const admin = await Admin.findById(decoded.id);
    if (!admin) {
      res.status(404).json({ message: "Admin not found." });
      return;
    }

    // 🚫 Deactivated admins can't refresh into a fresh session.
    if (admin.isActive === false) {
      res.status(403).json({ message: "This admin account has been deactivated." });
      return;
    }

    // ✅ Blacklist old token (optional security layer)
    if (decoded.exp) {
      await Blacklist.create({
        token: oldRefreshToken,
        expiresAt: new Date(decoded.exp * 1000),
      });
    }

    // ✅ Generate new tokens
    const newAccessToken = jwt.sign(
      {
        id: admin._id,
        isSuperAdmin: admin.isSuperAdmin,
        role: admin.role,
      },
      process.env.JWT_SECRET as string,
      { expiresIn: "24h" }
    );

    const newRefreshToken = jwt.sign(
      { id: admin._id },
      process.env.JWT_REFRESH_SECRET as string,
      { expiresIn: "7d" }
    );

    (admin as any).refreshToken = newRefreshToken; // If not in IAdmin model
    await admin.save();

    // ✅ Set cookies (matching login settings)
    const isProduction = process.env.NODE_ENV === "production";
    const cookieOptions = {
      httpOnly: true,
      secure: isProduction,
      sameSite: (isProduction ? "none" : "lax") as "none" | "lax",
      domain: isProduction ? ".vulcanprep.com" : undefined,
      path: "/",
    };

    res.cookie("adminAccessToken", newAccessToken, {
      ...cookieOptions,
      maxAge: 60 * 60 * 1000, // 1 hour
    });

    res.cookie("adminRefreshToken", newRefreshToken, {
      ...cookieOptions,
      maxAge: 7 * 24 * 60 * 60 * 1000, // 7 days
    });

    console.log("✅ New tokens issued after refresh.");

    res.status(200).json({
      message: "Token refreshed successfully.",
      token: newAccessToken,
      accessToken: newAccessToken,
    });
  } catch (error) {
    console.error("❌ Error during token refresh:", error);
    res.status(500).json({ message: "Internal server error." });
  }
};

export const logoutAdmin = async (
  req: Request,
  res: Response
): Promise<void> => {
  try {
    const { adminRefreshToken: refreshToken } = req.cookies as { adminRefreshToken?: string };

    // If no cookie, still respond with success (idempotent logout)
    if (!refreshToken) {
      res.status(200).json({ message: "Logged out successfully." });
      return;
    }

    // ✅ Remove refresh token from DB if present
    const admin = await Admin.findOne({ refreshToken });
    if (admin) {
      (admin as any).refreshToken = null; // If not defined in schema
      await admin.save();
    }

    const isProduction = process.env.NODE_ENV === "production";

    const cookieOptions = {
      httpOnly: true,
      secure: isProduction,
      sameSite: isProduction ? ("none" as const) : ("lax" as const),
      path: "/", // ✅ Important for clearing cookies correctly
    };

    // ✅ Clear both tokens using same options as login
    res.clearCookie("adminAccessToken", cookieOptions);
    res.clearCookie("adminRefreshToken", cookieOptions);

    console.log("✅ Admin logged out successfully.");

    res.status(200).json({ message: "Logged out successfully." });
  } catch (error) {
    console.error("❌ Error logging out admin:", error);
    res.status(500).json({ message: "Internal server error." });
  }
};

export const getCurrentAdmin = async (
  req: Request,
  res: Response
): Promise<void> => {
  try {
    const admin = req.account as IAdmin | undefined; // Populated by protect middleware

    if (!admin) {
      res.status(401).json({ message: "Not authenticated." });
      return;
    }

    // Resolve home pod from any relationship (managedBy / podAdmins / createdBy).
    const homePodId = await resolveAdminPodId(admin._id);

    res.status(200).json({
      id: admin._id,
      name: admin.name,
      email: admin.email,
      role: admin.role,
      isSuperAdmin: admin.isSuperAdmin,
      podId: homePodId, // Include podId here
      rolePermissions: admin.rolePermissions,
      customPermissions: admin.customPermissions,
      extraPermissions: admin.extraPermissions,
      canCreateRoles: admin.canCreateRoles,
      canCreateUser: admin.canCreateUser,
      canUpdateUser: admin.canUpdateUser,
      canDeleteUser: admin.canDeleteUser,
      canGrantExtraPermissions: admin.canGrantExtraPermissions,
    });
  } catch (error) {
    console.error("❌ Error fetching current admin:", error);
    res.status(500).json({ message: "Internal server error." });
  }
};

/**
 * @desc Get all users (Super Admin only)
 * @route GET /api/admin/users
 * @access Private (Super Admin only)
 */
export const getAllUsers = async (
  req: Request,
  res: Response
): Promise<void> => {
  try {
    const requester = req.account as IAdmin | undefined;

    if (!requester) {
      res.status(401).json({ message: "Unauthorized: No account found in request." });
      return;
    }

    // ✅ Only super admins can view all users
    if (!requester.isSuperAdmin) {
      console.warn(`❌ ${requester.email} attempted to view all users without super admin permission`);
      res.status(403).json({
        message: "Access denied. Only Super Admins can view all users.",
      });
      return;
    }

    const { page = 1, limit = 50, search, verified } = req.query;
    const pageNum = parseInt(page as string, 10);
    const limitNum = parseInt(limit as string, 10);
    const skip = (pageNum - 1) * limitNum;

    // Build query
    const query: any = {};

    if (search) {
      query.$or = [
        { name: { $regex: search as string, $options: "i" } },
        { email: { $regex: search as string, $options: "i" } },
        { profession: { $regex: search as string, $options: "i" } },
        { uniqueId: { $regex: search as string, $options: "i" } },
      ];
    }

    if (verified !== undefined) {
      query.verified = verified === "true";
    }

    // Get total count
    const total = await User.countDocuments(query);

    // Get users
    const users = await User.find(query)
      .select("-password -resetPasswordToken -resetPasswordExpire -verificationToken -googleRefreshToken")
      .sort({ createdAt: -1 })
      .skip(skip)
      .limit(limitNum)
      .lean();

    res.status(200).json({
      users,
      pagination: {
        page: pageNum,
        limit: limitNum,
        total,
        pages: Math.ceil(total / limitNum),
      },
    });
  } catch (error) {
    console.error("❌ Error fetching all users:", error);
    res.status(500).json({ message: "Internal server error." });
  }
};

/**
 * @desc Delete a user (Super Admin only)
 * @route DELETE /api/admin/users/:userId
 * @access Private (Super Admin only)
 */
export const deleteUser = async (
  req: Request,
  res: Response
): Promise<void> => {
  try {
    const requester = req.account as IAdmin | undefined;
    const { userId } = req.params as { userId: string };

    if (!requester) {
      res.status(401).json({ message: "Unauthorized: No account found in request." });
      return;
    }

    // ✅ Only super admins can delete users
    if (!requester.isSuperAdmin) {
      console.warn(`❌ ${requester.email} attempted to delete user without super admin permission`);
      res.status(403).json({
        message: "Access denied. Only Super Admins can delete users.",
      });
      return;
    }

    // ✅ Validate userId
    if (!mongoose.Types.ObjectId.isValid(userId)) {
      res.status(400).json({ message: "Invalid user ID format." });
      return;
    }

    // ✅ Find the user to delete
    const userToDelete = await User.findById(userId);
    if (!userToDelete) {
      res.status(404).json({ message: "User not found." });
      return;
    }

    // ✅ Check if user has any interviews or important data
    // Note: We'll allow deletion even if interviews exist, but log it
    // Super admin can override this if needed
    const interviewCount = await Interview.countDocuments({ userId: new mongoose.Types.ObjectId(userId) });
    if (interviewCount > 0) {
      console.warn(`⚠️ User ${userToDelete.email} has ${interviewCount} interview(s) - proceeding with deletion anyway (super admin override)`);
    }

    // ✅ Delete the user
    await userToDelete.deleteOne();

    console.log(`✅ User '${userToDelete.email}' (ID: ${userId}) deleted successfully by ${requester.email}`);

    res.status(200).json({
      message: `User '${userToDelete.name}' has been successfully deleted.`,
      deletedUser: {
        id: userToDelete._id,
        name: userToDelete.name,
        email: userToDelete.email,
      },
    });
  } catch (error) {
    console.error("❌ Error deleting user:", error);
    res.status(500).json({ message: "Internal server error." });
  }
};

// @desc    Create a Coupon Code
// @route   POST /api/admin/coupons
// @access  Private (Admin Only)
export const createCoupon = async (req: Request, res: Response): Promise<void> => {
  try {
    const {
      code,
      discountType,
      discountValue,
      minOrderValue,
      applicableProducts,
      usageLimit,
      usageLimitPerUser,
      maxProductsPerOrder,
    } = req.body;
    const adminId = (req as any).account?._id;

    if (!code || !discountType || discountValue === undefined) {
      res.status(400).json({ success: false, message: "Please provide all required fields." });
      return;
    }

    const existingCoupon = await Coupon.findOne({ code: code.toUpperCase() });
    if (existingCoupon) {
      res.status(400).json({ success: false, message: "Coupon code already exists." });
      return;
    }

    const coupon = new Coupon({
      code: code.toUpperCase(),
      discountType,
      discountValue,
      minOrderValue: minOrderValue || 0,
      applicableProducts: applicableProducts || [],
      usageLimit: usageLimit !== undefined ? usageLimit : null,
      usageLimitPerUser: usageLimitPerUser || 1,
      maxProductsPerOrder: maxProductsPerOrder !== undefined ? maxProductsPerOrder : null,
      createdBy: adminId || null,
    });

    await coupon.save();

    res.status(201).json({ success: true, message: "Coupon created successfully", coupon });
  } catch (error) {
    console.error("Error creating coupon:", error);
    res.status(500).json({ success: false, message: "Server error" });
  }
};

// @desc    Get All Coupons
// @route   GET /api/admin/coupons
// @access  Private (Admin Only)
export const getAllCoupons = async (req: Request, res: Response): Promise<void> => {
  try {
    const coupons = await Coupon.find().populate('createdBy', 'name email').sort({ createdAt: -1 });
    res.status(200).json({ success: true, coupons });
  } catch (error) {
    console.error("Error fetching coupons:", error);
    res.status(500).json({ success: false, message: "Server error" });
  }
};

// @desc    Toggle Coupon Active Status
// @route   PATCH /api/admin/coupons/:couponId
// @access  Private (Admin Only)
export const toggleCouponStatus = async (req: Request, res: Response): Promise<void> => {
  try {
    const { couponId } = req.params;

    const coupon = await Coupon.findById(couponId);
    if (!coupon) {
      res.status(404).json({ success: false, message: "Coupon not found" });
      return;
    }

    coupon.isActive = !coupon.isActive;
    await coupon.save();

    res.status(200).json({ success: true, message: "Coupon status updated", coupon });
  } catch (error) {
    console.error("Error updating coupon status:", error);
    res.status(500).json({ success: false, message: "Server error" });
  }
};

// @desc    Delete a Coupon
// @route   DELETE /api/admin/coupons/:couponId
// @access  Private (Admin Only)
export const deleteCoupon = async (req: Request, res: Response): Promise<void> => {
  try {
    const { couponId } = req.params;

    const coupon = await Coupon.findByIdAndDelete(couponId);
    if (!coupon) {
      res.status(404).json({ success: false, message: "Coupon not found" });
      return;
    }

    res.status(200).json({ success: true, message: "Coupon deleted successfully" });
  } catch (error) {
    console.error("Error deleting coupon:", error);
    res.status(500).json({ success: false, message: "Server error" });
  }
};
