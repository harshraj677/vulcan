import { Question } from "../models/Question.js";
import { QuestionFolder } from "../models/QuestionFolder.js";

/**
 * Abbreviate a name to a short uppercase code.
 * Rules:
 * - Single-word: first `maxLen` alphanumeric chars (e.g. "Physics" → "PHYS" or "PHY")
 * - Multi-word: first 2 chars of first word + last word (e.g. "Motion in 1D" → "MO1D")
 * - Always uppercase, strip non-alphanumeric characters
 */
function abbreviate(name: string, maxLen: number = 4): string {
  if (!name) return "";
  const cleaned = name.trim().toUpperCase();
  const words = cleaned.split(/\s+/).filter(Boolean);

  let code: string;
  if (words.length === 1) {
    code = words[0] || "";
  } else if (words.length > 1) {
    // Multi-word: "Motion in 1D" -> "MO" + "1D" = "MO1D"
    code = (words[0] || "").slice(0, 2) + (words[words.length - 1] || "");
  } else {
    code = "";
  }
  return code.replace(/[^A-Z0-9]/g, "").slice(0, maxLen);
}

/**
 * Walk up the folder tree to collect the folder's ancestor names + exam tags.
 * Returns { examTag, hierarchy } where hierarchy is ["Physics", "Mechanics", "Motion in 1D"].
 */
async function getFolderLineage(folderId: string | null | undefined): Promise<{
  examTag: string;
  hierarchy: string[];
}> {
  if (!folderId) return { examTag: "", hierarchy: [] };

  const hierarchy: string[] = [];
  let examTag = "";
  let currentId: string | null = folderId;

  // Walk up through parents (max 10 levels as safety cap)
  for (let i = 0; i < 10 && currentId; i++) {
    const folder: any = await QuestionFolder.findById(currentId).lean();
    if (!folder) break;
    hierarchy.unshift(folder.name);
    if (!examTag && folder.examTags && folder.examTags.length > 0) {
      examTag = folder.examTags[0];
    }
    currentId = folder.parentFolderId?.toString() || null;
  }

  return { examTag, hierarchy };
}

/**
 * Generate a unique ID number for a question based on:
 * - Exam tag (e.g. JEE)
 * - Folder hierarchy (e.g. Physics > Mechanics > Motion in 1D)
 * - Sequential counter within that scope (01, 02, ...)
 *
 * Example output: "JEEPHYMECHMO1D01"
 */
export async function generateQuestionIdNumber(
  tenantId: string,
  folderId?: string | null
): Promise<string> {
  const { examTag, hierarchy } = await getFolderLineage(folderId);

  // Build prefix pieces
  const parts: string[] = [];
  if (examTag) parts.push(abbreviate(examTag, 3));
  // Subject = first folder (depth 0): 3 chars
  // Topic = second folder: 4 chars
  // Subtopic+ = remaining folders: 4 chars each
  if (hierarchy[0]) parts.push(abbreviate(hierarchy[0], 3));
  if (hierarchy[1]) parts.push(abbreviate(hierarchy[1], 4));
  for (let i = 2; i < hierarchy.length; i++) {
    const folderName = hierarchy[i];
    if (folderName) {
      parts.push(abbreviate(folderName, 4));
    }
  }

  const prefix = parts.join("");

  if (!prefix) {
    // No folder context — use a generic "Q" prefix with a tenant-wide counter
    const count = await Question.countDocuments({ tenantId });
    return `Q${String(count + 1).padStart(4, "0")}`;
  }

  // Count existing questions with this exact prefix to get next sequence number
  const count = await Question.countDocuments({
    tenantId,
    idNumber: { $regex: `^${prefix}` },
  });

  return `${prefix}${String(count + 1).padStart(2, "0")}`;
}
