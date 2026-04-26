import express, { Router } from "express";
import type { RequestHandler } from "express";

import {
  createBank,
  getBanks,
  updateBank,
  deleteBank,
  createFolder,
  getFolders,
  getFolderTree,
  getFolderWithQuestions,
  getFolderAllQuestions,
  updateFolder,
  moveFolder,
  deleteFolder,
  moveQuestionToFolder,
} from "../controllers/folderController.js";

import { protect } from "../middlewares/authMiddleware.js";
import { requireAdmin } from "../middlewares/adminMiddleware.js";

const router: Router = express.Router();

router.use(protect as RequestHandler);
router.use(requireAdmin() as RequestHandler);

// Question Banks
router.post("/banks", createBank as RequestHandler);
router.get("/banks", getBanks as RequestHandler);
router.put("/banks/:id", updateBank as RequestHandler);
router.delete("/banks/:id", deleteBank as RequestHandler);

// Folders
router.post("/", createFolder as RequestHandler);
router.get("/", getFolders as RequestHandler);
router.get("/tree/:bankId", getFolderTree as RequestHandler);
router.get("/:id", getFolderWithQuestions as RequestHandler);
router.get("/:id/all-questions", getFolderAllQuestions as RequestHandler);
router.put("/:id", updateFolder as RequestHandler);
router.delete("/:id", deleteFolder as RequestHandler);

// Move question to folder
router.post("/move-question", moveQuestionToFolder as RequestHandler);

// Move folder to a new parent (drag-drop)
router.post("/move-folder", moveFolder as RequestHandler);

export default router;
