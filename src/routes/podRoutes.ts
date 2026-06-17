import express, { Router, type RequestHandler } from "express";
import { body } from "express-validator";

import {
  createPod,
  getAllPods,
  getPodById,
  getPodHierarchy,
  getPodsByParent,
  getPodUsers,
  uploadPodUsersExcel,
  processPodExcelPreview,
  bulkAddPodUsers,
  getPodInviteStatus,
  resendPodInvites,
  removePodUser,
  addSingleUserToPod,
  transferPodAdmin,
  softDeletePod,
  restorePod,
  updatePod,
  exportPodUsersToExcel,
  togglePodArchiveStatus,
  togglePodActiveStatus,
  clonePod,
  movePod,
  getPodAdmins,
  addPodAdmin,
  updatePodAdminRole,
  removePodAdmin,
  getPodActivity,
  getPodAnalytics,
  permanentlyDeletePod,
  permanentlyDeleteUser,
  setPodLicenses,
  addLicensesToPod,
} from "../controllers/podController.js";

import { protect } from "../middlewares/authMiddleware.js";
import {
  requireAdmin,
  requirePermission,
} from "../middlewares/adminMiddleware.js";
import { uploadExcelFile } from "../middlewares/uploadMiddleware.js"; // ✅ local version
import validateRequest from "../middlewares/validateRequest.js";

const router: Router = express.Router();

// ✅ Global Auth Protection
router.use(protect as RequestHandler);
router.use(requireAdmin() as RequestHandler);

// ✅ Pod Creation
router.post(
  "/create",
  requirePermission("Groups", "create") as RequestHandler,
  createPod as RequestHandler
);

// ✅ View Pods
router.get(
  "/all",
  requirePermission("Groups", "view") as RequestHandler,
  getAllPods as RequestHandler
);
router.get(
  "/:podId",
  requirePermission("Groups", "view") as RequestHandler,
  getPodById as RequestHandler
);

// ✅ Edit Pod (name, type, contact, tags)
router.put(
  "/:podId",
  requirePermission("Groups", "edit") as RequestHandler,
  updatePod as RequestHandler
);

// ✅ Nested Pod Hierarchy
router.get(
  "/:podId/hierarchy",
  requirePermission("Groups", "view") as RequestHandler,
  getPodHierarchy as RequestHandler
);

// ✅ Get Pods by Parent (filter by parentPodId)
router.get(
  "/filter/by-parent/:parentPodId",
  requirePermission("Groups", "view") as RequestHandler,
  getPodsByParent as RequestHandler
);

router.get(
  "/:podId/users",
  requirePermission("Groups", "view") as RequestHandler,
  getPodUsers as RequestHandler
);

// ✅ Upload Excel & Preview (Local)
router.post(
  "/upload-users-excel/:podId",
  requirePermission("Groups", "edit") as RequestHandler,
  uploadExcelFile as RequestHandler, // ✅ Uses local multer upload
  uploadPodUsersExcel as RequestHandler
);

router.post(
  "/preview-users/:podId",
  requirePermission("Groups", "edit") as RequestHandler,
  uploadExcelFile as RequestHandler,
  processPodExcelPreview as RequestHandler
);

// ✅ Bulk Add Users
router.post(
  "/:podId/bulk-add",
  requirePermission("Groups", "edit") as RequestHandler,
  bulkAddPodUsers as RequestHandler
);

// ✅ Add Single User
router.post(
  "/:podId/add-user",
  requirePermission("Groups", "edit") as RequestHandler,
  [
    body("email").isEmail().withMessage("Valid email is required."),
    body("name").notEmpty().withMessage("Name is required."),
  ],
  validateRequest as RequestHandler,
  addSingleUserToPod as RequestHandler
);

// ✅ Remove User
router.delete(
  "/:podId/users/:userId",
  requirePermission("Groups", "edit") as RequestHandler,
  removePodUser as RequestHandler
);

router.delete(
  "/:podId/users/:userId/permanent",
  requirePermission("Groups", "delete") as RequestHandler,
  permanentlyDeleteUser as RequestHandler
);


// // ✅ Invite Status & Resend
router.get(
  "/:podId/invite-status",
  requirePermission("Groups", "view") as RequestHandler,
  getPodInviteStatus as RequestHandler
);

// ✅ Resend pending invites
router.post(
  "/:podId/resend-invites",
  requirePermission("Groups", "edit") as RequestHandler,
  resendPodInvites as RequestHandler
);

// ✅ Transfer Admin
router.put(
  "/:podId/transfer-admin",
  requirePermission("Groups", "edit") as RequestHandler,
  transferPodAdmin as RequestHandler
);

// ✅ Soft Delete / Restore / Permanent Delete
router.delete(
  "/:podId/soft-delete",
  requirePermission("Groups", "edit") as RequestHandler,
  softDeletePod as RequestHandler
);
router.patch(
  "/:podId/restore",
  requirePermission("Groups", "edit") as RequestHandler,
  restorePod as RequestHandler
);
router.delete(
  "/:podId/permanent-delete",
  requirePermission("Groups", "delete") as RequestHandler,
  permanentlyDeletePod as RequestHandler
);

// ✅ Export Users (.xlsx download)
router.get(
  "/:podId/export-users",
  requirePermission("Groups", "view") as RequestHandler,
  exportPodUsersToExcel as RequestHandler
);

// ✅ Activity feed
router.get(
  "/:podId/activity",
  requirePermission("Groups", "view") as RequestHandler,
  getPodActivity as RequestHandler
);

// ✅ Analytics
router.get(
  "/:podId/analytics",
  requirePermission("Groups", "view") as RequestHandler,
  getPodAnalytics as RequestHandler
);

// ✅ Archive / Unarchive
router.patch(
  "/:podId/archive",
  requirePermission("Groups", "edit") as RequestHandler,
  togglePodArchiveStatus as RequestHandler
);

// ✅ Suspend / Reactivate (operational hold — non-payment / departed customer)
router.patch(
  "/:podId/active",
  requirePermission("Groups", "edit") as RequestHandler,
  togglePodActiveStatus as RequestHandler
);

// ✅ Clone Pod
router.post(
  "/:podId/clone",
  requirePermission("Groups", "create") as RequestHandler,
  clonePod as RequestHandler
);

// ✅ Move Pod (reparent within the hierarchy)
router.patch(
  "/:podId/move",
  requirePermission("Groups", "edit") as RequestHandler,
  movePod as RequestHandler
);

// ✅ Pod Team (admins assigned to a pod)
router.get(
  "/:podId/admins",
  requirePermission("Groups", "view") as RequestHandler,
  getPodAdmins as RequestHandler
);
router.post(
  "/:podId/admins",
  requirePermission("Groups", "edit") as RequestHandler,
  addPodAdmin as RequestHandler
);
router.patch(
  "/:podId/admins/:adminId",
  requirePermission("Groups", "edit") as RequestHandler,
  updatePodAdminRole as RequestHandler
);
router.delete(
  "/:podId/admins/:adminId",
  requirePermission("Groups", "edit") as RequestHandler,
  removePodAdmin as RequestHandler
);

// ✅ License Management (Super Admin only)
router.put(
  "/:podId/licenses/set",
  [
    body("totalLicenses")
      .isInt({ min: 0 })
      .withMessage("Total licenses must be a non-negative integer."),
  ],
  validateRequest as RequestHandler,
  setPodLicenses as RequestHandler
);

router.post(
  "/:podId/licenses/add",
  [
    body("amount")
      .isInt({ min: 1 })
      .withMessage("Amount must be a positive integer."),
  ],
  validateRequest as RequestHandler,
  addLicensesToPod as RequestHandler
);

export default router;
