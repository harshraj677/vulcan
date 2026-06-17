import express, { Router } from "express";
import type { RequestHandler } from "express";

import {
  createAdminUser,
  updateAdminPermissions,
  getAllAdmins,
  createRole,
  loginAdmin,
  setupPassword,
  logoutAdmin,
  getCurrentAdmin,
  refreshTokenAdmin,
  deleteAdmin,
  toggleAdminActiveStatus,
  getAllUsers,
  deleteUser,
  createCoupon,
  getAllCoupons,
  toggleCouponStatus,
  deleteCoupon,
} from "../controllers/adminController.js";

import {
  superAdminMassUploadUsers,
  superAdminMassUploadPreview,
} from "../controllers/podController.js";

import {
  requireAdmin,
  requirePermission,
  requireCreateUserPermission,
} from "../middlewares/adminMiddleware.js";

import { protect } from "../middlewares/authMiddleware.js";
import { uploadExcelFile } from "../middlewares/uploadMiddleware.js";

const router: Router = express.Router();

// ✅ 1. Public Auth Routes (No Login Required)
router.post("/login", loginAdmin as RequestHandler);
router.post("/setup-password", setupPassword as RequestHandler);
router.post("/refresh-token", refreshTokenAdmin as RequestHandler);
router.post("/logout", logoutAdmin as RequestHandler);

// ✅ 2. Protected Routes (Login Required)
router.use(protect as RequestHandler);

// ✅ 3. Self Access Routes (Allow Self Modification)
router.get(
  "/me",
  requireAdmin(true) as RequestHandler,
  getCurrentAdmin as RequestHandler
);

// ✅ 4. Role Management
router.post(
  "/create-role",
  requirePermission("Roles", "create") as RequestHandler,
  createRole as RequestHandler
);

// ✅ 5. Admin User Management
router.post(
  "/create-user",
  requireCreateUserPermission as RequestHandler,
  createAdminUser as RequestHandler
);
router.get(
  "/",
  requirePermission("Team", "view") as RequestHandler,
  getAllAdmins as RequestHandler
);
router.patch(
  "/:adminId/permissions",
  requirePermission("Team", "edit") as RequestHandler,
  updateAdminPermissions as unknown as RequestHandler
);
router.delete(
  "/:adminId",
  requirePermission("SuperAdmin", "delete") as RequestHandler,
  deleteAdmin as RequestHandler
);

// ✅ Activate / deactivate an admin account (reversible)
router.patch(
  "/:adminId/active",
  requirePermission("Team", "edit") as RequestHandler,
  toggleAdminActiveStatus as unknown as RequestHandler
);

// ✅ 6. Get All Users (Super Admin Only)
router.get(
  "/users",
  requirePermission("SuperAdmin", "view") as RequestHandler,
  getAllUsers as RequestHandler
);

// ✅ 7. Delete User (Super Admin Only)
router.delete(
  "/users/:userId",
  requirePermission("SuperAdmin", "delete") as RequestHandler,
  deleteUser as RequestHandler
);

// ✅ 8. Super Admin Mass Upload (Super Admin Only)
router.post(
  "/mass-upload-preview",
  requireAdmin() as RequestHandler,
  uploadExcelFile as RequestHandler,
  superAdminMassUploadPreview as RequestHandler
);

router.post(
  "/mass-upload-users",
  requireAdmin() as RequestHandler,
  uploadExcelFile as RequestHandler,
  superAdminMassUploadUsers as RequestHandler
);

// ✅ 9. Coupon Management (Admin Only)
router.post(
  "/coupons",
  requireAdmin() as RequestHandler,
  createCoupon as RequestHandler
);
router.get(
  "/coupons",
  requireAdmin() as RequestHandler,
  getAllCoupons as RequestHandler
);
router.patch(
  "/coupons/:couponId",
  requireAdmin() as RequestHandler,
  toggleCouponStatus as RequestHandler
);
router.delete(
  "/coupons/:couponId",
  requireAdmin() as RequestHandler,
  deleteCoupon as RequestHandler
);

export default router;
