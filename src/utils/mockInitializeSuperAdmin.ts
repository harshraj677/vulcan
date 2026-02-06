import type { Request, Response, NextFunction } from "express";

// Mock initialization for development without database
export const mockInitializeSuperAdmin = async () => {
  console.log("✅ Mock Super Admin initialization completed (DEV MODE).");
  console.log("⚠️ Running in development mode without database.");
  console.log("⚠️ Admin bypass enabled - access will be granted automatically.");
};

// Mock middleware for development that creates a fake admin user
export const mockAdminAuth = (req: Request, res: Response, next: NextFunction) => {
  if (process.env.DEV_MODE === "true") {
    // Create a mock admin object for development
    req.account = {
      _id: "dev-super-admin",
      name: "Development Super Admin",
      email: process.env.SUPER_ADMIN_EMAIL || "admin@vulcans.com",
      isSuperAdmin: true,
      rolePermissions: [],
      customPermissions: [],
      extraPermissions: [],
      allowedToCreateRoles: [],
      canGrantExtraPermissions: true,
      canCreateRoles: true,
      canCreateUser: true,
      canUpdateUser: true,
      canDeleteUser: true,
    };
    req.role = "super-admin";
    req.isSuperAdmin = true;
    console.log("✅ Development admin authenticated automatically");
    return next();
  }
  next();
};