import { Router } from "express";
import type { RequestHandler } from "express";
import { listTrash, restoreFromTrash, permanentDeleteTrash, listAuditLog } from "../controllers/trashController.js";
import { protect } from "../middlewares/authMiddleware.js";

const router = Router();
router.use(protect);

// Recycle bin — list, restore, permanent delete
router.get("/", listTrash as RequestHandler);
router.post("/:deletionId/restore", restoreFromTrash as RequestHandler);
router.delete("/:deletionId", permanentDeleteTrash as RequestHandler);

// Audit log lives here too because it's the same conceptual surface
// (history of admin actions including deletions).
router.get("/audit-log", listAuditLog as RequestHandler);

export default router;
