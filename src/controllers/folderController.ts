import type { Request, Response } from "express";
import { QuestionBank } from "../models/QuestionBank.js";
import { QuestionFolder } from "../models/QuestionFolder.js";
import { Question } from "../models/Question.js";

// ==================== QUESTION BANKS ====================

export const createBank = async (req: Request, res: Response): Promise<void> => {
  try {
    const { name, description, tenantId } = req.body;
    const bank = await QuestionBank.create({
      name,
      description,
      tenantId: tenantId || "default",
      createdBy: req.account?._id,
    });
    res.status(201).json({ message: "Question bank created", bank });
  } catch (error: any) {
    res.status(500).json({ message: error.message || "Failed to create bank" });
  }
};

export const getBanks = async (req: Request, res: Response): Promise<void> => {
  try {
    const { tenantId } = req.query;
    const filter: any = {};
    if (tenantId) filter.tenantId = tenantId;

    const banks = await QuestionBank.find(filter)
      .sort({ createdAt: -1 })
      .populate("createdBy", "name email")
      .lean();

    res.status(200).json({ banks });
  } catch (error: any) {
    res.status(500).json({ message: error.message || "Failed to fetch banks" });
  }
};

export const deleteBank = async (req: Request, res: Response): Promise<void> => {
  try {
    const { id } = req.params;
    await QuestionBank.findByIdAndDelete(id);
    res.status(200).json({ message: "Bank deleted" });
  } catch (error: any) {
    res.status(500).json({ message: error.message || "Failed to delete bank" });
  }
};

// ==================== FOLDERS ====================

export const createFolder = async (req: Request, res: Response): Promise<void> => {
  try {
    const { name, description, bankId, tenantId, parentFolderId, tags, examTags, icon, color } = req.body;

    // Build path from parent
    let path = "";
    let depth = 0;

    if (parentFolderId) {
      const parent = await QuestionFolder.findById(parentFolderId);
      if (!parent) {
        res.status(404).json({ message: "Parent folder not found" });
        return;
      }
      path = `${parent.path}/${name.toLowerCase().replace(/\s+/g, "-")}`;
      depth = parent.depth + 1;
    } else {
      path = `/${name.toLowerCase().replace(/\s+/g, "-")}`;
    }

    const folder = await QuestionFolder.create({
      name,
      description,
      bankId,
      tenantId: tenantId || "default",
      parentFolderId: parentFolderId || null,
      path,
      depth,
      tags: tags || [],
      examTags: examTags || [],
      icon,
      color,
      sortOrder: 0,
      createdBy: req.account?._id,
    });

    res.status(201).json({ message: "Folder created", folder });
  } catch (error: any) {
    res.status(500).json({ message: error.message || "Failed to create folder" });
  }
};

// Get folders — children of a parent (or root folders if no parent)
export const getFolders = async (req: Request, res: Response): Promise<void> => {
  try {
    const { bankId, parentFolderId, examTag } = req.query;

    const filter: any = { isActive: true };
    if (bankId) filter.bankId = bankId;
    if (parentFolderId) {
      filter.parentFolderId = parentFolderId;
    } else if (parentFolderId === "null" || !parentFolderId) {
      filter.parentFolderId = null; // root folders only
    }
    if (examTag) filter.examTags = examTag;

    const folders = await QuestionFolder.find(filter)
      .sort({ sortOrder: 1, name: 1 })
      .populate("createdBy", "name email")
      .lean();

    res.status(200).json({ folders });
  } catch (error: any) {
    res.status(500).json({ message: error.message || "Failed to fetch folders" });
  }
};

// Get full folder tree for a bank
export const getFolderTree = async (req: Request, res: Response): Promise<void> => {
  try {
    const { bankId } = req.params;

    const allFolders = await QuestionFolder.find({ bankId, isActive: true })
      .sort({ depth: 1, sortOrder: 1, name: 1 })
      .lean();

    // Build tree structure
    const folderMap = new Map<string, any>();
    const tree: any[] = [];

    for (const folder of allFolders) {
      const node = { ...folder, children: [], questions: [] };
      folderMap.set(folder._id.toString(), node);
    }

    for (const folder of allFolders) {
      const node = folderMap.get(folder._id.toString());
      if (folder.parentFolderId) {
        const parent = folderMap.get(folder.parentFolderId.toString());
        if (parent) parent.children.push(node);
      } else {
        tree.push(node);
      }
    }

    res.status(200).json({ tree });
  } catch (error: any) {
    res.status(500).json({ message: error.message || "Failed to fetch folder tree" });
  }
};

// Get a folder with its questions
export const getFolderWithQuestions = async (req: Request, res: Response): Promise<void> => {
  try {
    const { id } = req.params;
    const { page = "1", limit = "50" } = req.query;

    const folder = await QuestionFolder.findById(id).lean();
    if (!folder) {
      res.status(404).json({ message: "Folder not found" });
      return;
    }

    // Get child folders
    const childFolders = await QuestionFolder.find({
      parentFolderId: id,
      isActive: true,
    }).sort({ sortOrder: 1, name: 1 }).lean();

    // Get questions in this folder
    const pageNum = Math.max(1, parseInt(page as string));
    const limitNum = Math.min(100, parseInt(limit as string));
    const skip = (pageNum - 1) * limitNum;

    const [questions, totalQuestions] = await Promise.all([
      Question.find({ folderId: id, isActive: true })
        .sort({ createdAt: -1 })
        .skip(skip)
        .limit(limitNum)
        .populate("createdBy", "name email")
        .lean(),
      Question.countDocuments({ folderId: id, isActive: true }),
    ]);

    res.status(200).json({
      folder,
      childFolders,
      questions,
      pagination: {
        page: pageNum,
        limit: limitNum,
        total: totalQuestions,
        totalPages: Math.ceil(totalQuestions / limitNum),
      },
    });
  } catch (error: any) {
    res.status(500).json({ message: error.message || "Failed to fetch folder" });
  }
};

// Get ALL questions in a folder + all its subfolders (for exam fetching)
export const getFolderAllQuestions = async (req: Request, res: Response): Promise<void> => {
  try {
    const { id } = req.params;
    const { shuffle } = req.query;

    const folder = await QuestionFolder.findById(id).lean();
    if (!folder) {
      res.status(404).json({ message: "Folder not found" });
      return;
    }

    // Find this folder + all descendant folders using path prefix
    const allFolders = await QuestionFolder.find({
      path: { $regex: `^${folder.path}` },
      isActive: true,
    }).select("_id").lean();

    const folderIds = allFolders.map((f) => f._id);

    // Get ALL questions from these folders
    let questions = await Question.find({
      folderId: { $in: folderIds },
      isActive: true,
    })
      .populate("createdBy", "name email")
      .lean();

    // Shuffle if requested (for exam delivery)
    if (shuffle === "true") {
      questions = questions.sort(() => Math.random() - 0.5);
    }

    res.status(200).json({
      folder,
      totalQuestions: questions.length,
      questions,
    });
  } catch (error: any) {
    res.status(500).json({ message: error.message || "Failed to fetch questions" });
  }
};

// Update folder
export const updateFolder = async (req: Request, res: Response): Promise<void> => {
  try {
    const { id } = req.params;
    const { name, description, tags, examTags, icon, color, sortOrder } = req.body;

    const folder = await QuestionFolder.findByIdAndUpdate(
      id,
      { name, description, tags, examTags, icon, color, sortOrder },
      { new: true }
    );

    if (!folder) {
      res.status(404).json({ message: "Folder not found" });
      return;
    }

    res.status(200).json({ message: "Folder updated", folder });
  } catch (error: any) {
    res.status(500).json({ message: error.message || "Failed to update folder" });
  }
};

// Move a folder to a new parent (for drag-drop)
export const moveFolder = async (req: Request, res: Response): Promise<void> => {
  try {
    const { folderId, newParentId } = req.body;
    if (!folderId) {
      res.status(400).json({ message: "folderId is required" });
      return;
    }

    const folder = await QuestionFolder.findById(folderId);
    if (!folder) {
      res.status(404).json({ message: "Folder not found" });
      return;
    }

    // Prevent circular references (can't move a folder into itself or its descendants)
    if (newParentId) {
      const newParent = await QuestionFolder.findById(newParentId);
      if (!newParent) {
        res.status(404).json({ message: "New parent not found" });
        return;
      }
      if (newParent.path.startsWith(folder.path)) {
        res.status(400).json({ message: "Cannot move folder into its own descendant" });
        return;
      }
    }

    // Compute new path + depth
    const oldPath = folder.path;
    let newPath: string;
    let newDepth: number;

    if (newParentId) {
      const parent = await QuestionFolder.findById(newParentId);
      newPath = `${parent!.path}/${folder.name.toLowerCase().replace(/\s+/g, "-")}`;
      newDepth = parent!.depth + 1;
    } else {
      newPath = `/${folder.name.toLowerCase().replace(/\s+/g, "-")}`;
      newDepth = 0;
    }

    // Update this folder
    folder.parentFolderId = (newParentId || null) as any;
    folder.path = newPath;
    folder.depth = newDepth;
    await folder.save();

    // Update all descendants' paths (replace old path prefix with new)
    if (oldPath !== newPath) {
      const depthDelta = newDepth - folder.depth;
      const descendants = await QuestionFolder.find({ path: { $regex: `^${oldPath}/` } });
      for (const d of descendants) {
        d.path = d.path.replace(oldPath, newPath);
        d.depth = d.depth + depthDelta;
        await d.save();
      }
    }

    res.status(200).json({ message: "Folder moved", folder });
  } catch (error: any) {
    res.status(500).json({ message: error.message || "Failed to move folder" });
  }
};

// Delete folder (soft delete)
export const deleteFolder = async (req: Request, res: Response): Promise<void> => {
  try {
    const { id } = req.params;

    const folder = await QuestionFolder.findById(id);
    if (!folder) {
      res.status(404).json({ message: "Folder not found" });
      return;
    }

    // Soft delete this folder and all descendants
    await QuestionFolder.updateMany(
      { path: { $regex: `^${folder.path}` } },
      { isActive: false }
    );

    res.status(200).json({ message: "Folder and subfolders deleted" });
  } catch (error: any) {
    res.status(500).json({ message: error.message || "Failed to delete folder" });
  }
};

// Move a question to a folder
export const moveQuestionToFolder = async (req: Request, res: Response): Promise<void> => {
  try {
    const { questionId, folderId } = req.body;

    const question = await Question.findByIdAndUpdate(
      questionId,
      { folderId: folderId || null },
      { new: true }
    );

    if (!question) {
      res.status(404).json({ message: "Question not found" });
      return;
    }

    // Update folder question count
    if (folderId) {
      const count = await Question.countDocuments({ folderId, isActive: true });
      await QuestionFolder.findByIdAndUpdate(folderId, { questionCount: count });
    }

    res.status(200).json({ message: "Question moved", question });
  } catch (error: any) {
    res.status(500).json({ message: error.message || "Failed to move question" });
  }
};
