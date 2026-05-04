import type { Request, Response } from "express";
import { QuestionBank } from "../models/QuestionBank.js";
import { QuestionFolder } from "../models/QuestionFolder.js";
import { Question } from "../models/Question.js";
import { softDeleteBank, softDeleteFolder } from "../services/softDelete.service.js";

// Escape user-controlled string for safe use inside a regex literal.
function escapeRegex(str: string): string {
  return str.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

// ==================== QUESTION BANKS ====================

export const createBank = async (req: Request, res: Response): Promise<void> => {
  try {
    const { name, description, tenantId, examTags, subjectAreas } = req.body;
    if (!name?.trim()) {
      res.status(400).json({ message: "Bank name is required" });
      return;
    }
    const bank = await QuestionBank.create({
      name: name.trim(),
      description,
      tenantId: tenantId || "default",
      examTags: examTags || [],
      subjectAreas: subjectAreas || [],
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

    // Compute counts per bank in 2 aggregations (vs N+1 per-bank queries)
    const bankIds = banks.map((b) => b._id.toString());
    const [folderCounts, questionCounts] = await Promise.all([
      QuestionFolder.aggregate([
        { $match: { bankId: { $in: bankIds }, isActive: true } },
        { $group: { _id: "$bankId", count: { $sum: 1 } } },
      ]),
      Question.aggregate([
        { $match: { bankId: { $in: bankIds }, isActive: true } },
        { $group: { _id: "$bankId", count: { $sum: 1 } } },
      ]),
    ]);
    const folderCountMap = new Map(folderCounts.map((f: any) => [String(f._id), f.count]));
    const questionCountMap = new Map(questionCounts.map((q: any) => [String(q._id), q.count]));

    const enriched = banks.map((b) => ({
      ...b,
      folderCount: folderCountMap.get(b._id.toString()) || 0,
      questionCount: questionCountMap.get(b._id.toString()) || 0,
    }));

    res.status(200).json({ banks: enriched });
  } catch (error: any) {
    res.status(500).json({ message: error.message || "Failed to fetch banks" });
  }
};

// Update bank metadata (name, description, color, icon)
export const updateBank = async (req: Request, res: Response): Promise<void> => {
  try {
    const { id } = req.params;
    const { name, description, color, icon } = req.body;

    const bank = await QuestionBank.findById(id);
    if (!bank) {
      res.status(404).json({ message: "Bank not found" });
      return;
    }

    if (name !== undefined) bank.name = name;
    if (description !== undefined) bank.description = description;
    if (color !== undefined) bank.color = color;
    if (icon !== undefined) bank.icon = icon;

    await bank.save();
    res.status(200).json({ message: "Bank updated", bank });
  } catch (error: any) {
    res.status(500).json({ message: error.message || "Failed to update bank" });
  }
};

// Soft-delete a bank — cascades through all its folders + questions
// (same deletionId so Restore brings back everything together).
// Permanent removal happens via the recycle-bin endpoints or auto-purge.
export const deleteBank = async (req: Request, res: Response): Promise<void> => {
  try {
    const { id } = req.params;
    if (!id) {
      res.status(400).json({ message: "Bank id is required" });
      return;
    }
    const result = await softDeleteBank(id, {
      tenantId: (req.account as any)?.tenantId || "default",
      actorId: req.account?._id as any,
      actorName: (req.account as any)?.name,
    }, req.body?.reason);
    res.status(200).json({
      message: `Bank moved to recycle bin (${result.folders} folders, ${result.questions} questions)`,
      ...result,
    });
  } catch (error: any) {
    if (/not found|already deleted/i.test(error?.message || "")) {
      res.status(404).json({ message: error.message });
      return;
    }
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
      // Bug-fix: enforce that parent folder belongs to the same bank
      // (prevents creating a folder whose path doesn't match its bank)
      if (String(parent.bankId) !== String(bankId)) {
        res.status(400).json({
          message: "Parent folder belongs to a different bank",
        });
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

// Get full folder tree for a bank — includes per-folder direct + total descendant question counts
export const getFolderTree = async (req: Request, res: Response): Promise<void> => {
  try {
    const { bankId } = req.params;

    const allFolders = await QuestionFolder.find({ bankId, isActive: true })
      .sort({ depth: 1, sortOrder: 1, name: 1 })
      .lean();

    // Aggregate question counts per folderId in one query (much faster than per-folder)
    const folderIds = allFolders.map((f) => f._id);
    const counts = await Question.aggregate([
      { $match: { folderId: { $in: folderIds }, isActive: true } },
      { $group: { _id: "$folderId", count: { $sum: 1 } } },
    ]);
    const directCountMap = new Map<string, number>();
    for (const c of counts) {
      directCountMap.set(c._id.toString(), c.count);
    }

    // Build tree structure
    const folderMap = new Map<string, any>();
    const tree: any[] = [];

    for (const folder of allFolders) {
      const node = {
        ...folder,
        children: [] as any[],
        directQuestionCount: directCountMap.get(folder._id.toString()) || 0,
        totalQuestionCount: 0, // computed below recursively
      };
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

    // Walk tree bottom-up to compute totalQuestionCount (direct + all descendants)
    const computeTotals = (node: any): number => {
      let total = node.directQuestionCount;
      for (const child of node.children) {
        total += computeTotals(child);
      }
      node.totalQuestionCount = total;
      return total;
    };
    tree.forEach(computeTotals);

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
    // (escapeRegex prevents user-controlled folder names from breaking the query)
    const allFolders = await QuestionFolder.find({
      path: { $regex: `^${escapeRegex(folder.path)}` },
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
      // Fisher-Yates shuffle (uniform distribution).
      // sort() with a random comparator is biased and was a bug.
      for (let i = questions.length - 1; i > 0; i--) {
        const j = Math.floor(Math.random() * (i + 1));
        const tmp = questions[i]!;
        questions[i] = questions[j]!;
        questions[j] = tmp;
      }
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

    // Snapshot old values BEFORE any mutation so depth delta is correct
    const oldPath = folder.path;
    const oldDepth = folder.depth;

    // Resolve new parent (single fetch, reused below)
    let newParent: any = null;
    if (newParentId) {
      newParent = await QuestionFolder.findById(newParentId);
      if (!newParent) {
        res.status(404).json({ message: "New parent not found" });
        return;
      }
      // Bug-fix: was checking new parent path starts with folder path (wrong direction).
      // Correct check: forbid moving a folder into itself or any of its descendants.
      if (String(newParent._id) === String(folder._id)) {
        res.status(400).json({ message: "Cannot move folder into itself" });
        return;
      }
      if ((newParent.path as string).startsWith(`${oldPath}/`)) {
        res.status(400).json({ message: "Cannot move folder into one of its own descendants" });
        return;
      }
      // Also enforce: parent must be in the same bank
      if (String(newParent.bankId) !== String(folder.bankId)) {
        res.status(400).json({ message: "Cannot move folder across banks" });
        return;
      }
    }

    // Compute new path + depth
    const newDepth = newParent ? newParent.depth + 1 : 0;
    const slug = folder.name.toLowerCase().replace(/\s+/g, "-");
    const newPath = newParent ? `${newParent.path}/${slug}` : `/${slug}`;

    // Update this folder
    folder.parentFolderId = (newParentId || null) as any;
    folder.path = newPath;
    folder.depth = newDepth;
    await folder.save();

    // Update all descendants' paths + depths via a single bulk write (vs N+1 per-doc save)
    if (oldPath !== newPath) {
      const depthDelta = newDepth - oldDepth;
      const descendants = await QuestionFolder.find(
        { path: { $regex: `^${escapeRegex(oldPath)}/` } },
        { _id: 1, path: 1, depth: 1 }
      ).lean();

      if (descendants.length > 0) {
        const ops = descendants.map((d) => ({
          updateOne: {
            filter: { _id: d._id },
            update: {
              $set: {
                path: newPath + d.path.substring(oldPath.length),
                depth: d.depth + depthDelta,
              },
            },
          },
        }));
        await QuestionFolder.bulkWrite(ops);
      }
    }

    res.status(200).json({ message: "Folder moved", folder });
  } catch (error: any) {
    res.status(500).json({ message: error.message || "Failed to move folder" });
  }
};

// Soft-delete a folder — cascades to every descendant folder (path
// prefix match) and every question inside any of them. Same
// deletionId is stamped on every doc so Restore brings the whole
// subtree back together.
export const deleteFolder = async (req: Request, res: Response): Promise<void> => {
  try {
    const { id } = req.params;
    if (!id) {
      res.status(400).json({ message: "Folder id is required" });
      return;
    }
    const result = await softDeleteFolder(id, {
      tenantId: (req.account as any)?.tenantId || "default",
      actorId: req.account?._id as any,
      actorName: (req.account as any)?.name,
    }, req.body?.reason);
    res.status(200).json({
      message: `Folder moved to recycle bin (${result.folders} folder${result.folders === 1 ? "" : "s"}, ${result.questions} question${result.questions === 1 ? "" : "s"})`,
      ...result,
    });
  } catch (error: any) {
    if (/not found|already deleted/i.test(error?.message || "")) {
      res.status(404).json({ message: error.message });
      return;
    }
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
