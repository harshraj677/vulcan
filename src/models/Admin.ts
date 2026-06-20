import mongoose, { Document, Types, Schema, Model } from "mongoose";
import bcrypt from "bcryptjs";
import { SignJWT } from "jose";
import type { IRole, Role } from "./Role.js";

interface Permission {
  feature: string;
  actions: ("view" | "create" | "edit" | "delete" | "publish")[];
  isPermanent?: boolean;
  expiresAt?: Date | null;
}

export interface IAdmin extends Document {
  name: string;
  email: string;
  password?: string | undefined;
  googleId?: string | undefined;
  profilePhoto?: string | undefined;
  role?: Types.ObjectId | IRole | undefined;
  allowedToCreateRoles: string[];
  isSuperAdmin: boolean;
  rolePermissions?: Permission[] | undefined;
  customPermissions?: Permission[] | undefined;
  extraPermissions?: Permission[] | undefined;
  canCreateRoles?: boolean | undefined;
  canGrantExtraPermissions?: boolean | undefined;
  canCreateUser?: boolean | undefined;
  canUpdateUser?: boolean | undefined;
  canDeleteUser?: boolean | undefined;
  passwordResetToken?: string | undefined;
  passwordResetExpires?: Date | undefined;
  verified: boolean;
  // Account enable/disable. A deactivated admin keeps all their data but
  // cannot log in or perform any action. Reversible. Defaults to active.
  isActive: boolean;
  deactivatedAt?: Date | null;
  deactivatedReason?: string | null;
  // Audit trail of lifecycle/permission events on this account (who did what).
  activityLogs?: {
    action: string;
    message?: string;
    performedBy?: Types.ObjectId | null;
    timestamp?: Date;
  }[];

  generateAccessToken(): Promise<string>;
  generatePasswordResetToken(): Promise<string>;

  matchPassword(enteredPassword: string): Promise<boolean>;
  getSignedJwtToken(): string;
  getResetPasswordToken(): string;
}

const adminSchema = new mongoose.Schema<IAdmin>(
  {
    name: {
      type: String,
      required: [true, "Admin name is required."],
      trim: true,
    },
    email: {
      type: String,
      required: [true, "Admin email is required."],
      unique: true,
      lowercase: true,
      trim: true,
      match: [/^\S+@\S+\.\S+$/, "Please provide a valid email address."],
      index: true,
    },
    password: {
      type: String,
      minlength: [8, "Password must be at least 8 characters long."],
      required: function (this: IAdmin) {
        return !this.passwordResetToken && !this.googleId;
      },
    },
    googleId: { type: String, default: null },
    profilePhoto: { type: String, default: null },

    // Optional. Admins are now driven by per-account permission toggles
    // (customPermissions) rather than a mandatory named Role. A Role can
    // still be attached as a preset source, but it isn't required —
    // pure-toggle admins have no Role doc.
    role: {
      type: Schema.Types.ObjectId,
      ref: "Role",
      default: null,
    },

    isSuperAdmin: { type: Boolean, default: false },

    // Permissions
    rolePermissions: [
      {
        feature: { type: String, required: true },
        actions: [
          {
            type: String,
            enum: ["view", "create", "edit", "delete", "publish"],
          },
        ],
      },
    ],

    customPermissions: [
      {
        feature: { type: String, required: true },
        actions: [
          {
            type: String,
            enum: ["view", "create", "edit", "delete", "publish"],
          },
        ],
      },
    ],

    extraPermissions: [
      {
        feature: { type: String, required: true },
        actions: [
          {
            type: String,
            enum: ["view", "create", "edit", "delete", "publish"],
          },
        ],
        isPermanent: { type: Boolean, default: false },
        expiresAt: { type: Date, default: null },
      },
    ],

    // Role & user management flags
    canCreateRoles: { type: Boolean, default: false },
    canGrantExtraPermissions: { type: Boolean, default: false },
    canCreateUser: { type: Boolean, default: false },
    canUpdateUser: { type: Boolean, default: false },
    canDeleteUser: { type: Boolean, default: false },

    // Reset & verification
    passwordResetToken: { type: String, default: null },
    passwordResetExpires: { type: Date, default: null },

    verified: { type: Boolean, default: false },

    // Account enable/disable (reversible). Deactivated admins can't log in.
    isActive: { type: Boolean, default: true, index: true },
    deactivatedAt: { type: Date, default: null },
    deactivatedReason: { type: String, default: null },

    // Audit trail (who created/activated/deactivated/re-permissioned this admin).
    activityLogs: [
      {
        action: { type: String, required: true },
        message: { type: String },
        performedBy: { type: Schema.Types.ObjectId, ref: "Admin", default: null },
        timestamp: { type: Date, default: Date.now },
      },
    ],
  },
  { timestamps: true }
);

// 🔒 Hash password before saving
adminSchema.pre("save", async function (next) {
  if (!this.isModified("password") || !this.password) return next();

  try {
    const salt = await bcrypt.genSalt(12);
    this.password = await bcrypt.hash(this.password, salt);
    next();
  } catch (err) {
    console.error("❌ Error hashing password:", err);
    next(err as Error);
  }
});

// 🧠 Compare password method
adminSchema.methods.matchPassword = async function (enteredPassword: string) {
  return bcrypt.compare(enteredPassword, this.password);
};

// 🪙 Generate JWT access token (using JOSE)
adminSchema.methods.generateAccessToken = async function () {
  const secret = new TextEncoder().encode(process.env.JWT_SECRET);
  return await new SignJWT({
    id: this._id.toString(),
    email: this.email,
    isSuperAdmin: this.isSuperAdmin,
  })
    .setProtectedHeader({ alg: "HS256" })
    .setExpirationTime(process.env.JWT_EXPIRE || "1h")
    .sign(secret);
};

// 🔑 Generate password reset token
adminSchema.methods.generatePasswordResetToken = async function () {
  const secret = new TextEncoder().encode(process.env.JWT_SECRET);
  const token = await new SignJWT({ id: this._id.toString() })
    .setProtectedHeader({ alg: "HS256" })
    .setExpirationTime("15m")
    .sign(secret);

  this.passwordResetToken = token;
  this.passwordResetExpires = Date.now() + 15 * 60 * 1000; // 15 mins
  return token;
};

export const Admin: Model<IAdmin> = mongoose.model<IAdmin>(
  "Admin",
  adminSchema
);
