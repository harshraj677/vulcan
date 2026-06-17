import { type Request, type Response } from "express";
// ❌ COMMENTED OUT: fs/promises no longer needed (files parsed from memory)
// import fs from "fs/promises";
import path from "path";
import jwt from "jsonwebtoken";
import ExcelJS from "exceljs";
import validator from "validator";
import { Readable } from "stream";
import mongoose from "mongoose";

import { Pod, type IPod } from "../models/Pod.js";
import { TestAttempt } from "../models/TestAttempt.js";
import { Test } from "../models/Test.js";
import { User } from "../models/User.js";
import { Admin } from "../models/Admin.js";
import { Role } from "../models/Role.js";
import {
  sendPasswordSetupEmail,
  sendEmail,
  sendPodUserInviteEmail,
  sendPrivatePodRegistrationEmail,
} from "../utils/email.js";
import { hasPodAccess, canWritePod, hasPodAccessDeep } from "../utils/access.js";
import { logPodActivity } from "../utils/podLogger.js";
import { reservePodLicenses } from "../utils/podLicenses.js";
import {
  recordLicenseAssignment,
  recordLicenseDeduction,
} from "../utils/transactionHelper.js";
import {
  type Profession,
  PROFESSIONS,
  type EducationStatus,
} from "../constants/enums.js";

/**
 * @desc Create a new Pod
 * @route POST /api/pods/create
 * @access Admin / SuperAdmin
 */
export const createPod = async (req: Request, res: Response): Promise<void> => {
  try {
    const creator = req.account;
    const {
      name,
      type,
      email,
      educationStatus,
      organizationName,
      instituteName,
      parentPodId,
    } = req.body;

    if (!name || !type) {
      res.status(400).json({ message: "Pod name and type are required." });
      return;
    }

    if (!["institution", "organization", "private"].includes(type)) {
      res.status(400).json({ message: "Invalid pod type." });
      return;
    }

    // Handle nested pod creation
    let parentPod = null;
    let nestingLevel = 0;
    let podPath = name;

    if (parentPodId) {
      // Validate parent pod exists
      parentPod = await Pod.findById(parentPodId);
      if (!parentPod) {
        res.status(404).json({ message: "Parent pod not found." });
        return;
      }

      // Only institution and organization pods can have children
      if (parentPod.type === "private") {
        res
          .status(400)
          .json({ message: "Private pods cannot have child pods." });
        return;
      }

      // Check if requester has access to parent pod
      if (!canWritePod(creator, parentPod)) {
        res.status(403).json({ message: "Access denied to parent pod." });
        return;
      }

      nestingLevel = (parentPod.nestingLevel || 0) + 1;
      podPath = `${parentPod.path || parentPod.name} > ${name}`;
    }

    // Names are unique per creator among non-deleted pods (matches the partial
    // unique index on the Pod model; the index is the race-safe backstop).
    const existingPod = await Pod.findOne({
      name,
      createdBy: creator._id,
      isDeleted: false,
    });
    if (existingPod) {
      res
        .status(409)
        .json({ message: "You already have a pod with this name." });
      return;
    }

    let emailToSend = null;
    let adminName = null;

    if (type !== "private") {
      if (!email) {
        res
          .status(400)
          .json({ message: "Email is required for this pod type." });
        return;
      }
      emailToSend = email;

      if (type === "institution" && !instituteName) {
        res.status(400).json({ message: "Institute name is required." });
        return;
      }

      if (type === "organization" && !organizationName) {
        res.status(400).json({ message: "Organization name is required." });
        return;
      }

      adminName = type === "institution" ? instituteName : organizationName;
    }

    const pod = await Pod.create({
      name,
      type,
      createdBy: creator._id,
      educationStatus: educationStatus || null,
      organizationName: organizationName || null,
      instituteName: instituteName || null,
      associatedEmail: emailToSend || null,
      parentPodId: parentPodId || null,
      nestingLevel,
      path: podPath,
      childPods: [],
    });

    // Update parent pod's childPods array
    if (parentPod) {
      parentPod.childPods = parentPod.childPods || [];
      parentPod.childPods.push(pod._id as mongoose.Types.ObjectId);
      await parentPod.save();

      await logPodActivity(
        parentPod._id as mongoose.Types.ObjectId,
        "add_child_pod",
        `Child pod "${pod.name}" created.`,
        creator._id as mongoose.Types.ObjectId
      );
    }

    // Create or link admin
    if (emailToSend) {
      const desiredRoleName =
        type === "institution" ? "institution-admin" : "organization-admin";

      let roleData = await Role.findOne({ name: desiredRoleName });
      if (!roleData) {
        roleData = await Role.create({
          name: desiredRoleName,
          defaultPermissions: [
            {
              feature: "Groups",
              actions: ["view", "edit", "delete", "create", "publish"],
            },
          ],
          createdBy: creator._id,
        });
      }

      let admin = await Admin.findOne({ email: emailToSend });
      if (!admin) {
        const setupToken = jwt.sign(
          { email: emailToSend },
          process.env.JWT_SECRET!,
          {
            expiresIn: "24h",
          }
        );

        admin = await Admin.create({
          name: adminName,
          email: emailToSend,
          role: roleData._id,
          isSuperAdmin: false,
          passwordResetToken: setupToken,
          passwordResetExpires: Date.now() + 24 * 60 * 60 * 1000,
        });

        await sendPasswordSetupEmail(adminName, emailToSend, setupToken);
      } else {
        await sendEmail(
          emailToSend,
          "New Pod Created",
          `Hello ${
            admin.name || "Admin"
          },\n\nA new pod named "${name}" has been created and assigned to your account.\n\nRegards,\nVulcans Team`
        );
      }

      pod.managedBy = admin._id as mongoose.Types.ObjectId;
      await pod.save();
    }

    await logPodActivity(
      pod._id as mongoose.Types.ObjectId,
      "create",
      `Pod "${pod.name}" created.${
        parentPod ? ` (Child of ${parentPod.name})` : ""
      }`,
      creator._id as mongoose.Types.ObjectId
    );

    res.status(201).json({ message: "Pod created successfully.", pod });
  } catch (error: any) {
    if (error?.code === 11000) {
      res
        .status(409)
        .json({ message: "You already have a pod with this name." });
      return;
    }
    console.error("❌ Error creating pod:", error);
    res.status(500).json({ message: "Internal server error." });
  }
};

/**
 * @desc Get all Pods
 * @route GET /api/pods/all
 * @access Admin / SuperAdmin
 * @description For regular admins, returns only pods they manage/created + all child pods recursively
 *              For super admins, returns all pods
 */
export const getAllPods = async (
  req: Request,
  res: Response
): Promise<void> => {
  try {
    const requester = req.account;
    const { type, tag, includeDeleted } = req.query;

    const query: any = {};
    if (
      type &&
      ["institution", "organization", "private"].includes(type as string)
    ) {
      query.type = type;
    }

    if (tag) query.tags = tag;
    if (includeDeleted !== "true") query.isDeleted = false;

    let pods: any[] = [];

    // If not super admin, only show pods they manage or created + child pods
    if (!requester.isSuperAdmin) {
      // Get root pods where this admin is the manager or creator
      const rootPodsQuery: any = {
        $or: [
          { managedBy: requester._id },
          { createdBy: requester._id },
        ],
        isDeleted: false,
        parentPodId: null, // Only root pods
      };

      if (type && ["institution", "organization", "private"].includes(type as string)) {
        rootPodsQuery.type = type;
      }

      const rootPods = await Pod.find(rootPodsQuery)
        .populate("createdBy", "name email")
        .populate("managedBy", "name email")
        .populate("parentPodId", "name")
        .sort({ createdAt: -1 });

      // Get all child pods of root pods (recursively)
      if (rootPods.length > 0) {
        const rootPodIds = rootPods.map((p) => p._id as mongoose.Types.ObjectId);
        
        // Recursively get all child pods
        const getChildPodsRecursive = async (parentIds: mongoose.Types.ObjectId[]): Promise<any[]> => {
          if (parentIds.length === 0) return [];
          
          const childQuery: any = {
            parentPodId: { $in: parentIds },
            isDeleted: false,
          };
          if (type && ["institution", "organization", "private"].includes(type as string)) {
            childQuery.type = type;
          }

          const childPods = await Pod.find(childQuery)
            .populate("createdBy", "name email")
            .populate("managedBy", "name email")
            .populate("parentPodId", "name type")
            .sort({ createdAt: -1 });

          const childPodIds = childPods.map((p) => p._id as mongoose.Types.ObjectId);

          // Recursively get children of children
          if (childPods.length > 0) {
            const nestedChildren = await getChildPodsRecursive(childPodIds);
            return [...childPods, ...nestedChildren];
          }

          return childPods;
        };

        const childPods = await getChildPodsRecursive(rootPodIds);
        pods = [...rootPods, ...childPods];
      }
    } else {
      // Super admin sees all pods
      pods = await Pod.find(query)
        .populate("createdBy", "name email")
        .populate("managedBy", "name email")
        .populate("parentPodId", "name")
        .sort({ createdAt: -1 });
    }

    res.status(200).json({ pods });
  } catch (error) {
    console.error("❌ Error fetching pods:", error);
    res.status(500).json({ message: "Internal server error." });
  }
};

/**
 * @desc Get Pod by ID
 */
export const getPodById = async (
  req: Request,
  res: Response
): Promise<void> => {
  try {
    const { podId } = req.params;
    const requester = req.account;

    const pod = await Pod.findById(podId)
      .populate("invitedUsers.userId", "name email verified")
      .populate("createdBy", "name email");

    if (!pod) {
      res.status(404).json({ message: "Pod not found." });
      return;
    }

    if (!(await hasPodAccessDeep(requester, pod))) {
      res.status(403).json({ message: "Access denied." });
      return;
    }

    res.status(200).json({ pod });
  } catch (error) {
    console.error("❌ Error fetching pod:", error);
    res.status(500).json({ message: "Internal server error." });
  }
};

/**
 * @desc Get Pod Hierarchy (parent and children)
 * @route GET /api/pods/:podId/hierarchy
 * @access Admin / SuperAdmin
 */
export const getPodHierarchy = async (
  req: Request,
  res: Response
): Promise<void> => {
  try {
    const { podId } = req.params;
    const requester = req.account;

    const pod = await Pod.findById(podId)
      .populate("parentPodId", "name type nestingLevel path")
      .populate("childPods", "name type nestingLevel path");

    if (!pod) {
      res.status(404).json({ message: "Pod not found." });
      return;
    }

    if (!(await hasPodAccessDeep(requester, pod))) {
      res.status(403).json({ message: "Access denied." });
      return;
    }

    res.status(200).json({
      pod: {
        _id: pod._id,
        name: pod.name,
        type: pod.type,
        nestingLevel: pod.nestingLevel,
        path: pod.path,
      },
      parent: pod.parentPodId || null,
      children: pod.childPods || [],
    });
  } catch (error) {
    console.error("❌ Error fetching pod hierarchy:", error);
    res.status(500).json({ message: "Internal server error." });
  }
};

/**
 * @desc Get all Pods with optional parent filter
 * @route GET /api/pods/all
 * @access Admin / SuperAdmin
 */
export const getPodsByParent = async (
  req: Request,
  res: Response
): Promise<void> => {
  try {
    const requester = req.account;
    const { parentPodId } = req.query;

    const query: any = {};
    if (parentPodId) {
      query.parentPodId = parentPodId;
    } else {
      // Get only root pods (no parent)
      query.parentPodId = null;
    }

    const pods = await Pod.find(query)
      .populate("createdBy", "name email")
      .sort({ createdAt: -1 });

    res.status(200).json({ pods });
  } catch (error) {
    console.error("❌ Error fetching pods by parent:", error);
    res.status(500).json({ message: "Internal server error." });
  }
};

/**
 * @desc Get all users in a specific Pod
 * @route GET /api/pods/:podId/users
 * @access Private (Super Admin or Pod Creator)
 */

export const getPodUsers = async (
  req: Request,
  res: Response
): Promise<void> => {
  try {
    const { podId } = req.params;
    const requester = req.account;
    const { page = 1, limit = 10, search = "" } = req.query;

    let pod = await Pod.findById(podId)
      .populate("createdBy", "email") // May resolve to null if admin doesn't exist
      .populate("invitedUsers.userId", "email verified");

    if (!pod) {
      res.status(404).json({ message: "Pod not found." });
      return;
    }

    // ✅ Auto-fix orphaned createdBy
    if (!pod.createdBy) {
      console.warn(
        `⚠️ Pod ${pod.name} has orphaned createdBy. Attempting auto-reassignment.`
      );

      const superAdmin = await Admin.findOne({ isSuperAdmin: true });
      if (superAdmin) {
        pod.createdBy = superAdmin._id as mongoose.Types.ObjectId;
        await pod.save();
        console.log(
          `✅ Pod ${pod.name} reassigned to Super Admin: ${superAdmin.email}`
        );
      } else {
        console.error("❌ No super admin found to reassign pod ownership.");
      }

      // Re-fetch with populated admin now
      pod = await Pod.findById(podId)
        .populate("createdBy", "email")
        .populate("invitedUsers.userId", "email verified");
    }

    if (!hasPodAccess(requester, pod!)) {
      res.status(403).json({
        message: "You do not have permission to view this pod's users.",
      });
      return;
    }

    const pageNum = parseInt(String(page)) || 1;
    const limitNum = parseInt(String(limit)) || 10;
    const skip = (pageNum - 1) * limitNum;

    const podUserIds = (pod?.invitedUsers || [])
      .map((invite) => invite.userId?._id || invite.userId)
      .filter((id) => !!id);

    const query: any = { _id: { $in: podUserIds } };
    const searchStr = String(search || "");
    if (searchStr.trim()) {
      query.$or = [
        { name: { $regex: searchStr, $options: "i" } },
        { email: { $regex: searchStr, $options: "i" } },
      ];
    }

    const [total, users] = await Promise.all([
      User.countDocuments(query),
      User.find(query)
        .sort({ createdAt: -1 })
        .skip(skip)
        .limit(limitNum)
        .select(
          "name email verified profileLocked profession schoolOrCollege organization qualification dob createdAt licenses uniqueId"
        ),
    ]);

    const usersWithStatus = users.map((user) => {
      const invite = pod!.invitedUsers.find(
        (i) => i.userId?.toString() === String(user._id).toString()
      );
      const status = user.verified ? "joined" : invite ? "pending" : "unknown";

      return {
        ...user.toObject(),
        status,
      };
    });

    res.status(200).json({
      podId: pod!._id,
      podName: pod!.name,
      totalUsers: total,
      currentPage: pageNum,
      totalPages: Math.ceil(total / limitNum),
      users: usersWithStatus,
    });
  } catch (error) {
    console.error("❌ Error fetching paginated pod users:", error);
    res.status(500).json({ message: "Internal server error." });
  }
};

/**
 * @desc Upload Excel of Pod Users (Parse from memory, NO storage)
 */
export const uploadPodUsersExcel = async (
  req: Request,
  res: Response
): Promise<void> => {
  try {
    const { podId } = req.params;
    const requester = req.account;

    console.log(req, req.params, req.file);

    if (!req.file?.buffer) {
      res.status(400).json({ message: "Excel file is required." });
      return;
    }

    const pod = await Pod.findById(podId);
    if (!pod) {
      res.status(404).json({ message: "Pod not found." });
      return;
    }

    if (!hasPodAccess(requester, pod)) {
      res.status(403).json({ message: "Unauthorized." });
      return;
    }

    // ✅ Parse directly from buffer (in memory, no file storage)
    const ext = path.extname(req.file.originalname).toLowerCase();
    const workbook = new ExcelJS.Workbook();
    const stream = Readable.from(req.file.buffer as any);
    const worksheet =
      ext === ".csv"
        ? await workbook.csv.read(stream)
        : (await workbook.xlsx.load(req.file.buffer as any)).worksheets[0];

    const extractCellValue = (cell: any): string =>
      typeof cell?.value === "object" && cell.value?.text
        ? cell.value.text.trim()
        : cell?.value?.toString().trim() || "";

    const rows: any[] = [];
    worksheet?.eachRow((row, rowNumber) => {
      if (rowNumber === 1) return;
      const name = extractCellValue(row.getCell("A"));
      const uniqueId = extractCellValue(row.getCell("B"));
      const email = extractCellValue(row.getCell("C")).toLowerCase();
      const licensesRaw = row.getCell("D").value;
      const licenses =
        typeof licensesRaw === "number"
          ? licensesRaw
          : typeof licensesRaw === "string"
          ? parseInt(licensesRaw, 10) || 0
          : 0;
      if (email) rows.push({ name, uniqueId, email, licenses });
    });

    const newUsers: any[] = [];
    const existingUsers: any[] = [];
    const invalidEmails: string[] = [];

    for (const row of rows) {
      const { email } = row;
      if (!validator.isEmail(email)) {
        invalidEmails.push(email);
        continue;
      }

      const exists = await User.findOne({ email });
      const baseUser = {
        email,
        name: pod.type !== "private" ? row.name : undefined,
        uniqueId: row.uniqueId || null,
        licenses: row.licenses || 0,
      };

      exists ? existingUsers.push(baseUser) : newUsers.push(baseUser);
    }

    // ❌ COMMENTED OUT: File storage removed
    // Previously: filePath: req.file.path
    // Now: File is only in memory, not stored anywhere

    res.status(200).json({
      message: "Excel processed successfully.",
      newUsers,
      existingUsers,
      invalidEmails,
      // ❌ filePath removed - file not stored
    });
  } catch (error) {
    console.error("❌ Error processing Excel:", error);
    res.status(500).json({ message: "Internal server error." });
  }
};

/**
 * @desc Preview Excel Data Before Adding Users (Parse from memory, NO storage)
 */
export const processPodExcelPreview = async (
  req: Request,
  res: Response
): Promise<void> => {
  try {
    const { podId } = req.params;
    const requester = req.account;

    if (!req.file?.buffer) {
      res.status(400).json({ message: "No file uploaded." });
      return;
    }

    const pod = await Pod.findById(podId);
    if (!pod) {
      res.status(404).json({ message: "Pod not found." });
      return;
    }

    if (!hasPodAccess(requester, pod)) {
      res.status(403).json({ message: "Unauthorized." });
      return;
    }

    // ✅ Parse directly from buffer (in memory, no file storage)
    const ext = path.extname(req.file.originalname).toLowerCase();
    const workbook = new ExcelJS.Workbook();
    const stream = Readable.from(req.file.buffer as any);
    const worksheet =
      ext === ".csv"
        ? await workbook.csv.read(stream)
        : (await workbook.xlsx.load(req.file.buffer as any)).worksheets[0];

    const extractCellValue = (cell: any): string =>
      typeof cell?.value === "object" && cell.value?.text
        ? cell.value.text.trim()
        : cell?.value?.toString().trim() || "";

    const rows: any[] = [];
    worksheet?.eachRow((row, rowNumber) => {
      if (rowNumber === 1) return;
      const name = extractCellValue(row.getCell("A"));
      const uniqueId = extractCellValue(row.getCell("B"));
      const email = extractCellValue(row.getCell("C")).toLowerCase();
      const licensesRaw = row.getCell("D").value;
      const licenses =
        typeof licensesRaw === "number"
          ? licensesRaw
          : typeof licensesRaw === "string"
          ? parseInt(licensesRaw, 10) || 0
          : 0;
      if (email) rows.push({ name, uniqueId, email, licenses });
    });

    const validEmails = rows
      .map((r) => r.email)
      .filter((e) => validator.isEmail(e));
    const existingUsers = await User.find({ email: { $in: validEmails } });
    const existingSet = new Set(existingUsers.map((u) => u.email));

    const newUsers = rows.filter((r) => !existingSet.has(r.email));
    const invalidEmails = rows
      .map((r) => r.email)
      .filter((e) => !validator.isEmail(e));

    res.status(200).json({
      summary: {
        total: rows.length,
        newUsers,
        existingUsers,
        invalidEmails,
      },
    });
  } catch (error) {
    console.error("❌ Error previewing Excel:", error);
    res.status(500).json({ message: "Internal server error." });
  }
};

/**
 * @desc Bulk Add Users to Pod
 * @route POST /api/pods/:podId/bulk-add
 * @access Admin / SuperAdmin
 */
export const bulkAddPodUsers = async (
  req: Request,
  res: Response
): Promise<void> => {
  try {
    const { podId } = req.params;
    const { newUsers = [], existingUsers = [] } = req.body;
    const admin = req.account;

    const pod = await Pod.findById(podId);
    if (!pod) {
      res.status(404).json({ message: "Pod not found." });
      return;
    }

    if (!canWritePod(admin, pod)) {
      res
        .status(403)
        .json({ message: "You do not have permission to modify this pod." });
      return;
    }

    // Reserve the total licenses this batch will consume BEFORE creating any
    // users, so an over-allocation rejects the whole batch atomically rather
    // than leaving partially-created users behind. Super admins may overflow.
    const totalNewLicenses = newUsers.reduce(
      (sum: number, u: any) => sum + (Number(u.licenses) || 0),
      0
    );
    const existingEmails = existingUsers
      .map((u: any) => u.email?.toLowerCase())
      .filter(Boolean);
    const existingDocs = existingEmails.length
      ? await User.find({ email: { $in: existingEmails } }).select("email licenses")
      : [];
    const prevByEmail = new Map<string, number>(
      existingDocs.map((d: any) => [d.email.toLowerCase(), d.licenses || 0])
    );
    const totalExistingIncrease = existingUsers.reduce((sum: number, u: any) => {
      const prev = prevByEmail.get(u.email?.toLowerCase()) || 0;
      return sum + Math.max(0, (Number(u.licenses) || 0) - prev);
    }, 0);
    const totalLicenseDelta = totalNewLicenses + totalExistingIncrease;

    if (totalLicenseDelta > 0) {
      const reservation = await reservePodLicenses(
        pod._id as mongoose.Types.ObjectId,
        totalLicenseDelta,
        !!admin.isSuperAdmin
      );
      if (!reservation.ok) {
        res.status(400).json({
          message: `Not enough licenses available in this pod. ${reservation.available} remaining, ${totalLicenseDelta} requested for this batch.`,
        });
        return;
      }
    }

    const isLocked = pod.type !== "private";

    // ✅ Phase 1: Create users and collect email tasks (NO email sending yet)
    const emailTasks: Array<() => Promise<void>> = [];

    const invitedUserRecords = await Promise.all(
      newUsers.map(async (user: any) => {
        const token = jwt.sign({ email: user.email }, process.env.JWT_SECRET!, {
          expiresIn: "7d",
        });

        const profession: Profession =
          pod.type === "institution" ? "Student" : "IT Profession";

        const newUser = new User({
          email: user.email,
          name: pod.type === "private" ? "Pending Registration" : user.name,
          qualification:
            pod.type !== "private" ? user.qualification : undefined,
          dob:
            pod.type !== "private" && user.dob ? new Date(user.dob) : undefined,
          uniqueId: user.uniqueId || null,
          licenses: user.licenses || 0,
          profession,
          schoolOrCollege:
            pod.type === "institution" ? pod.institutionName : undefined,
          organization:
            pod.type === "organization" ? pod.organizationName : undefined,
          educationStatus: pod.educationStatus || null,
          verificationToken: token,
          verified: false,
          profileLocked: isLocked,
          onboardingCompleted: false,
        });

        await newUser.save();

        // Record license assignment transaction for new user
        if (user.licenses && user.licenses > 0) {
          await recordLicenseAssignment(
            newUser._id as mongoose.Types.ObjectId,
            user.licenses,
            pod._id as mongoose.Types.ObjectId,
            admin._id as mongoose.Types.ObjectId,
            "Bulk Assignment",
            `Licenses assigned during bulk pod user creation for pod "${pod.name}"`
          );
        }

        // ✅ Queue email for later (fire-and-forget after pod.save)
        const emailFn = pod.type === "private"
          ? () => sendPrivatePodRegistrationEmail(user.email, token, pod.name)
          : () => sendPodUserInviteEmail(user.email, token, pod.name);
        emailTasks.push(emailFn);

        pod.invitedUsers.push({
          email: user.email,
          userId: newUser._id as mongoose.Types.ObjectId,
          status: "pending",
        });

        return newUser;
      })
    );

    const updatedUsers = await Promise.all(
      existingUsers.map(async (user: any) => {
        const existing = await User.findOne({ email: user.email });
        if (!existing) return null;

        const previousLicenses = existing.licenses || 0;

        if (pod.type !== "private") {
          const profession: Profession =
            pod.type === "institution" ? "Student" : "IT Profession";
          existing.profession = profession;
          existing.schoolOrCollege =
            pod.institutionName || existing.schoolOrCollege || null;
          existing.organization =
            pod.organizationName || existing.organization || null;
          if (pod.educationStatus) {
            existing.educationStatus = pod.educationStatus;
          }
          existing.profileLocked = true;
        }

        if (user.uniqueId) {
          existing.uniqueId = user.uniqueId;
        }

        if (user.licenses) {
          existing.licenses = user.licenses;
        }

        await existing.save();

        // Record license assignment transaction if licenses changed
        if (user.licenses && user.licenses > previousLicenses) {
          const licensesDifference = user.licenses - previousLicenses;
          await recordLicenseAssignment(
            existing._id as mongoose.Types.ObjectId,
            licensesDifference,
            pod._id as mongoose.Types.ObjectId,
            admin._id as mongoose.Types.ObjectId,
            "Bulk Assignment",
            `Licenses assigned during bulk pod user update for pod "${pod.name}"`
          );
        }

        const invite = pod.invitedUsers.find(
          (i) => i.email.toLowerCase() === user.email.toLowerCase()
        );
        if (!invite) {
          pod.invitedUsers.push({
            email: user.email,
            userId: existing._id as mongoose.Types.ObjectId,
            status: existing.verified ? "joined" : "pending",
          });
        } else {
          // Explicitly update relationship if it was missing during previous invite
          invite.userId = existing._id as mongoose.Types.ObjectId;
          invite.status = existing.verified ? "joined" : "pending";
        }


        // ✅ Queue email for later (fire-and-forget after pod.save)
        emailTasks.push(() => sendEmail(
          user.email,
          "You've been added to a new pod",
          `Hello,\n\nYou've been added to the pod "${pod.name}". Please log in to your account to continue.\n\nThank you.`
        ));

        return existing;
      })
    );


    // Pool count already reserved atomically via reservePodLicenses above —
    // do not mutate pod.assignedLicenses here (pod.save() persists only the
    // invitedUsers changes, which are not part of the reserved field).
    await pod.save();

    // ✅ Phase 2: Fire-and-forget email sending (non-blocking)
    // Emails are sent in background - failures won't block API response
    Promise.allSettled(emailTasks.map(fn => fn()))
      .then(results => {
        const failed = results.filter(r => r.status === 'rejected');
        if (failed.length > 0) {
          console.warn(`⚠️ ${failed.length}/${results.length} bulk emails failed to send`);
          failed.forEach((f, i) => {
            if (f.status === 'rejected') {
              console.error(`  Email ${i + 1} error:`, f.reason?.message || f.reason);
            }
          });
        } else {
          console.log(`✅ All ${results.length} bulk emails sent successfully`);
        }
      })
      .catch(err => console.error('❌ Unexpected error in bulk email sending:', err));

    const addedCount = invitedUserRecords.length;
    const updatedCount = updatedUsers.filter(Boolean).length;

    await logPodActivity(
      pod._id as mongoose.Types.ObjectId,
      "bulk-add-users",
      `Bulk added ${addedCount} new and ${updatedCount} existing users.`,
      admin._id as mongoose.Types.ObjectId
    );

    res.status(200).json({
      message: "Bulk user upload complete.",
      podId,
      addedUsers: addedCount,
      updatedUsers: updatedCount,
    });
  } catch (error) {
    console.error("❌ Error in bulkAddPodUsers:", error);
    res.status(500).json({
      message: "Internal server error during bulk user addition.",
    });
  }
};

export const addSingleUserToPod = async (
  req: Request,
  res: Response
): Promise<void> => {
  try {
    const { podId } = req.params;
    const { name, email, qualification, dob, uniqueId, licenses } = req.body;
    const requester = req.account;

    if (!email || !validator.isEmail(email)) {
      res.status(400).json({ message: "Valid email is required." });
      return;
    }

    const pod = await Pod.findById(podId);
    if (!pod) {
      res.status(404).json({ message: "Pod not found." });
      return;
    }

    if (!canWritePod(requester, pod)) {
      res
        .status(403)
        .json({ message: "You do not have permission to modify this pod." });
      return;
    }

    let user = await User.findOne({ email: email.toLowerCase() });
    const profileLocked = pod.type !== "private";
    const token = jwt.sign({ email }, process.env.JWT_SECRET!, {
      expiresIn: "7d",
    });
    const isNewUser = !user;

    // Reserve licenses atomically against the pod pool BEFORE creating/updating
    // the user, so a rejected pool can never leave an orphaned assignment.
    // Super admins may overflow the ceiling (explicit override).
    const requestedLicenses = Number(licenses) || 0;
    const previousLicenses = user?.licenses || 0;
    const licenseDelta = isNewUser
      ? requestedLicenses
      : Math.max(0, requestedLicenses - previousLicenses);

    if (licenseDelta > 0) {
      const reservation = await reservePodLicenses(
        pod._id as mongoose.Types.ObjectId,
        licenseDelta,
        !!requester.isSuperAdmin
      );
      if (!reservation.ok) {
        res.status(400).json({
          message: `Not enough licenses available in this pod. ${reservation.available} remaining, ${licenseDelta} requested.`,
        });
        return;
      }
    }

    const profession =
      pod.type === "institution"
        ? "Student"
        : pod.type === "organization"
        ? "IT Profession" // ✅ fixed enum value
        : undefined;

    const userDetails = {
      email: email.toLowerCase(),
      name: pod.type === "private" ? "Pending Registration" : name,
      qualification: pod.type !== "private" ? qualification : undefined,
      dob: pod.type !== "private" && dob ? new Date(dob) : undefined,
      uniqueId: uniqueId || null,
      licenses: licenses || 0,
      profession,
      schoolOrCollege:
        pod.type === "institution" ? pod.institutionName : undefined,
      organization:
        pod.type === "organization" ? pod.organizationName : undefined,
      educationStatus: pod.educationStatus || null,
      profileLocked,
    };

    if (isNewUser) {
      user = new User({
        ...userDetails,
        verificationToken: token,
        verified: false,
        onboardingCompleted: false,
      });

      await user.save();

      // Record license assignment transaction for new user
      if (licenses && licenses > 0) {
        await recordLicenseAssignment(
          user._id as mongoose.Types.ObjectId,
          licenses,
          pod._id as mongoose.Types.ObjectId,
          requester._id as mongoose.Types.ObjectId,
          "Pod Assignment",
          `Licenses assigned during pod user creation for pod "${pod.name}"`
        );
        // Pool count already incremented atomically via reservePodLicenses above.
      }

      // ✅ Fire-and-forget email sending (non-blocking) - failures won't crash the endpoint
      const emailFn = pod.type === "private"
        ? () => sendPrivatePodRegistrationEmail(email, token, pod.name)
        : () => sendPodUserInviteEmail(email, token, pod.name);
      emailFn().catch((err) => {
        console.error(`⚠️ Failed to send invite email to ${email}:`, err?.message || err);
      });

      pod.invitedUsers = pod.invitedUsers || [];
      pod.invitedUsers.push({
        email,
        userId: user._id as mongoose.Types.ObjectId,
        status: "pending",
      });
    } else {
      // previousLicenses computed above (before the reservation).
      if (profileLocked && user) {
        Object.assign(user, userDetails);
        await user.save();
      } else if (user && licenses) {
        // Update licenses even for private pods
        user.licenses = licenses;
        if (uniqueId) {
          user.uniqueId = uniqueId;
        }
        await user.save();
      }

      // Record license assignment transaction if licenses changed
      if (user && licenses && licenses > previousLicenses) {
        const licensesDifference = licenses - previousLicenses;
        await recordLicenseAssignment(
          user._id as mongoose.Types.ObjectId,
          licensesDifference,
          pod._id as mongoose.Types.ObjectId,
          requester._id as mongoose.Types.ObjectId,
          "Pod Assignment",
          `Licenses assigned during pod user update for pod "${pod.name}"`
        );
        // Pool count already incremented atomically via reservePodLicenses above.
      }

      const invite = pod.invitedUsers?.find((i) => i.email.toLowerCase() === email.toLowerCase());
      if (!invite && user) {
        pod.invitedUsers = pod.invitedUsers || [];
        pod.invitedUsers.push({
          email,
          userId: user._id as mongoose.Types.ObjectId,
          status: user.verified ? "joined" : "pending",
        });
      } else if (invite && user) {
        // Ensure userId and status are refreshed if the user is being re-added/assigned
        invite.userId = user._id as mongoose.Types.ObjectId;
        invite.status = user.verified ? "joined" : "pending";
      }


      // ✅ Fire-and-forget email sending (non-blocking) - failures won't crash the endpoint
      sendEmail(
        email,
        "You've been added to a new pod",
        `Hello,\n\nYou've been added to the pod "${pod.name}". Please log in to your account to continue.\n\nThank you.`
      ).catch((err) => {
        console.error(`⚠️ Failed to send notification email to ${email}:`, err?.message || err);
      });
    }

    await pod.save();

    await logPodActivity(
      pod._id as mongoose.Types.ObjectId,
      "add-user",
      `User ${email} added to pod.`,
      requester._id as mongoose.Types.ObjectId,
      true
    );

    res.status(200).json({
      message: `✅ User ${email} added to pod successfully.`,
      podId: pod._id,
      userId: user?._id,
    });
  } catch (error: any) {
    console.error("❌ Error adding single user to pod:", error?.message || error);
    console.error("❌ Full error stack:", error?.stack);
    
    // Provide more specific error messages for known issues
    if (error?.code === 11000) {
      res.status(400).json({ message: "A user with this email already exists." });
    } else if (error?.name === 'ValidationError') {
      const messages = Object.values(error.errors || {}).map((e: any) => e.message).join(', ');
      res.status(400).json({ message: `Validation error: ${messages}` });
    } else {
      res.status(500).json({ message: "Internal server error." });
    }
  }
};

/**
 * @desc Remove a user from a Pod
 * @route DELETE /api/pods/:podId/users/:userId
 * @access Private (Super Admin or Pod Creator)
 */
export const removePodUser = async (
  req: Request,
  res: Response
): Promise<void> => {
  try {
    const { podId, userId } = req.params;
    const licenseRefund = req.body?.licenseRefund; // Optional: number of licenses to refund
    const requester = req.account;

    console.log(
      `🗑️ ${requester.email} is trying to remove user ${userId} from pod ${podId}`
    );

    const pod = await Pod.findById(podId);
    if (!pod) {
      res.status(404).json({ message: "Pod not found." });
      return;
    }

    // ✅ Centralized access control
    if (!canWritePod(requester, pod)) {
      res
        .status(403)
        .json({ message: "You do not have permission to modify this pod." });
      return;
    }

    const user = await User.findById(userId);

    // ✅ Thorough removal from invitedUsers (by ID and Email to clear any orphans)
    pod.invitedUsers = (pod.invitedUsers || []).filter(
      (inv) => 
        inv.userId?.toString() !== userId && 
        (!user || inv.email.toLowerCase() !== user.email.toLowerCase())
    );


    await pod.save();

    // ✅ Unlock profile if applicable
    if (pod.type !== "private" && user) {
      user.profileLocked = false;
      await user.save();
    }

    // ✅ Record license deduction transaction if specified
    if (user && licenseRefund && licenseRefund > 0) {
      await recordLicenseDeduction(
        user._id as mongoose.Types.ObjectId,
        licenseRefund,
        requester._id as mongoose.Types.ObjectId,
        "Refund",
        `Licenses refunded due to removal from pod "${pod.name}"`
      );
    }

    // ✅ Activity Log
    await logPodActivity(
      pod._id as mongoose.Types.ObjectId,
      "remove-user",
      `User ${user?.email || userId} removed from pod "${pod.name}"${
        licenseRefund ? ` with license refund of ${licenseRefund}` : ""
      }`,
      requester._id as mongoose.Types.ObjectId,
      true
    );

    console.log(`✅ User ${userId} removed from pod ${pod.name}`);
    res.status(200).json({
      message: "User removed from pod successfully.",
      podId: pod._id,
      removedUserId: userId,
      licenseRefundRecorded: licenseRefund ? true : false,
    });
  } catch (error) {
    console.error("❌ Error removing user from pod:", error);
    res.status(500).json({ message: "Internal server error." });
  }
};

/**
 * @desc Permanently delete a user from the database
 * @route DELETE /api/pods/:podId/users/:userId/permanent
 * @access Private (Super Admin or Pod Creator)
 */
export const permanentlyDeleteUser = async (
  req: Request,
  res: Response
): Promise<void> => {
  try {
    const { podId, userId } = req.params;
    const requester = req.account;

    console.log(
      `🔥 ${requester.email} is trying to PERMANENTLY delete user ${userId} from pod ${podId}`
    );

    const pod = await Pod.findById(podId);
    if (!pod) {
      res.status(404).json({ message: "Pod not found." });
      return;
    }

    // ✅ Centralized access control
    if (!canWritePod(requester, pod)) {
      res
        .status(403)
        .json({ message: "You do not have permission to modify this pod." });
      return;
    }

    const user = await User.findById(userId);
    if (!user) {
      res.status(404).json({ message: "User not found." });
      return;
    }

    // 1. Thorough removal from invitedUsers
    pod.invitedUsers = (pod.invitedUsers || []).filter(
      (inv) => 
        inv.userId?.toString() !== userId && 
        (!user || inv.email.toLowerCase() !== user.email.toLowerCase())
    );


    // ✅ If user had licenses, refund them back to the pod's assigned count
    if (user.licenses && user.licenses > 0) {
      pod.assignedLicenses = Math.max(0, (pod.assignedLicenses || 0) - user.licenses);
      
      // Record transaction for trace before user deletion
      await recordLicenseDeduction(
        user._id as mongoose.Types.ObjectId,
        user.licenses,
        requester._id as mongoose.Types.ObjectId,
        "Refund",
        `Licenses returned to pod pool due to permanent deletion of user ${user.email}`
      );
    }

    await pod.save();

    const userEmail = user.email;

    // 2. Actually delete the user from the database
    await User.findByIdAndDelete(userId);

    // 3. Activity Log
    await logPodActivity(
      pod._id as mongoose.Types.ObjectId,
      "permanent-delete-user",
      `User ${userEmail} (${userId}) was PERMANENTLY deleted from the database.`,
      requester._id as mongoose.Types.ObjectId,
      true
    );

    console.log(`✅ User ${userId} permanently deleted.`);
    res.status(200).json({
      message: "User permanently deleted successfully from the database.",
    });
  } catch (error) {
    console.error("❌ Error permanently deleting user:", error);
    res.status(500).json({ message: "Internal server error." });
  }
};


/**
 * @desc Soft Delete a Pod
 * @route DELETE /api/pods/:podId
 * @access Private (Super Admin or Pod Creator)
 * @description Soft deletes the pod and recursively soft deletes all child pods
 */
export const softDeletePod = async (
  req: Request,
  res: Response
): Promise<void> => {
  try {
    const { podId } = req.params;
    const requester = req.account;

    console.log(
      `🗑️ ${requester.email} is attempting to soft delete pod: ${podId}`
    );

    const pod = await Pod.findById(podId);
    if (!pod) {
      res.status(404).json({ message: "Pod not found." });
      return;
    }

    // ✅ Centralized permission check
    if (!canWritePod(requester, pod)) {
      res
        .status(403)
        .json({ message: "You do not have permission to delete this pod." });
      return;
    }

    if (pod.isDeleted) {
      res.status(400).json({ message: "Pod is already marked as deleted." });
      return;
    }

    // Recursively find and soft delete all child pods
    const softDeleteChildPodsRecursive = async (
      parentId: mongoose.Types.ObjectId
    ): Promise<number> => {
      // Find all direct child pods that are not already deleted
      const childPods = await Pod.find({
        parentPodId: parentId,
        isDeleted: false,
      });

      let deletedCount = 0;

      // Soft delete each child pod
      for (const childPod of childPods) {
        childPod.isDeleted = true;
        childPod.deletedAt = new Date();
        await childPod.save();

        // Recursively delete children of this child
        const nestedCount = await softDeleteChildPodsRecursive(
          childPod._id as mongoose.Types.ObjectId
        );

        deletedCount += 1 + nestedCount; // Count this child + its children

        await logPodActivity(
          childPod._id as mongoose.Types.ObjectId,
          "soft-delete",
          `Child pod was soft-deleted along with parent pod "${pod.name}" by ${requester.email}`,
          requester._id as mongoose.Types.ObjectId
        );
      }

      return deletedCount;
    };

    // Soft delete the parent pod
    pod.isDeleted = true;
    pod.deletedAt = new Date();
    await pod.save();

    // Recursively soft delete all child pods
    const childPodsDeletedCount = await softDeleteChildPodsRecursive(
      pod._id as mongoose.Types.ObjectId
    );

    console.log(
      `✅ Pod '${pod.name}' soft deleted along with ${childPodsDeletedCount} child pod(s).`
    );

    await logPodActivity(
      pod._id as mongoose.Types.ObjectId,
      "soft-delete",
      `Pod was soft-deleted by ${requester.email}${childPodsDeletedCount > 0 ? ` along with ${childPodsDeletedCount} child pod(s)` : ""}`,
      requester._id as mongoose.Types.ObjectId
    );

    res.status(200).json({
      message: `Pod has been soft deleted${childPodsDeletedCount > 0 ? ` along with ${childPodsDeletedCount} child pod(s)` : ""}.`,
      deletedChildPodsCount: childPodsDeletedCount,
    });
  } catch (error) {
    console.error("❌ Error during soft delete:", error);
    res
      .status(500)
      .json({ message: "Internal server error during soft delete." });
  }
};

/**
 * @desc Get Pod Invite Status Summary
 * @route GET /api/pods/:podId/invite-status
 * @access Private (Super Admin or Pod Creator)
 */
export const getPodInviteStatus = async (
  req: Request,
  res: Response
): Promise<void> => {
  try {
    const { podId } = req.params;
    const requester = req.account;

    console.log(
      `🔍 ${requester.email} is checking invite status for Pod ID: ${podId}`
    );

    const pod = await Pod.findById(podId).populate(
      "invitedUsers.userId",
      "email name verified"
    );
    if (!pod) {
      res.status(404).json({ message: "Pod not found." });
      return;
    }

    // ✅ Centralized permission check
    if (!hasPodAccess(requester, pod)) {
      res.status(403).json({
        message: "You do not have access to this Pod's invite status.",
      });
      return;
    }

    // ✅ Prepare summary
    const summary: any = {
      podId: pod._id,
      podName: pod.name,
      total: pod.invitedUsers.length,
      completed: 0,
      pending: 0,
      users: [],
    };

    for (const invite of pod.invitedUsers) {
      const user = invite.userId as any;
      const isVerified = user?.verified || false;
      const status = isVerified ? "joined" : "pending";

      if (status === "joined") summary.completed++;
      else summary.pending++;

      summary.users.push({
        name: user?.name || null,
        email: invite.email,
        verified: isVerified,
        status,
      });
    }

    console.log(`✅ Invite status for pod '${pod.name}' prepared.`);
    res.status(200).json(summary);
  } catch (error) {
    console.error("❌ Error fetching pod invite status:", error);
    res.status(500).json({ message: "Internal server error." });
  }
};

/**
 * @desc Restore a Soft-Deleted Pod
 * @route PATCH /api/pods/:podId/restore
 * @access Private (Super Admin or Pod Creator)
 */
export const restorePod = async (
  req: Request,
  res: Response
): Promise<void> => {
  try {
    const { podId } = req.params;
    const requester = req.account;

    const pod = await Pod.findById(podId);
    if (!pod) {
      res.status(404).json({ message: "Pod not found." });
      return;
    }

    if (!pod.isDeleted) {
      res.status(400).json({ message: "Pod is not marked as deleted." });
      return;
    }

    // ✅ Centralized access check
    if (!canWritePod(requester, pod)) {
      res
        .status(403)
        .json({ message: "You do not have permission to restore this pod." });
      return;
    }

    // Check if this is a child pod and if its parent is still deleted
    if (pod.parentPodId) {
      const parentPod = await Pod.findById(pod.parentPodId);
      if (parentPod && parentPod.isDeleted) {
        res.status(400).json({
          message: `Cannot restore child pod. Parent pod "${parentPod.name}" is still in the bin. Please restore the parent pod first.`,
        });
        return;
      }
    }

    pod.isDeleted = false;
    pod.deletedAt = null;
    await pod.save();

    await logPodActivity(
      pod._id as mongoose.Types.ObjectId,
      "restore",
      `Pod restored by ${requester.email}`,
      requester._id as mongoose.Types.ObjectId,
      true
    );

    res.status(200).json({ message: "✅ Pod restored successfully." });
  } catch (error) {
    console.error("❌ Error restoring pod:", error);
    res.status(500).json({ message: "Internal server error." });
  }
};

/**
 * @desc Permanently Delete a Pod (Hard Delete)
 * @route DELETE /api/pods/:podId/permanent-delete
 * @access Private (Super Admin only)
 * @description Permanently removes the pod from the database. This action cannot be undone.
 */
export const permanentlyDeletePod = async (
  req: Request,
  res: Response
): Promise<void> => {
  try {
    const { podId } = req.params;
    const requester = req.account;

    console.log(
      `🗑️ ${requester.email} is attempting to permanently delete pod: ${podId}`
    );

    // Only super admins can permanently delete pods
    if (!requester.isSuperAdmin) {
      res.status(403).json({
        message: "Only super admins can permanently delete pods.",
      });
      return;
    }

    const pod = await Pod.findById(podId);
    if (!pod) {
      res.status(404).json({ message: "Pod not found." });
      return;
    }

    // Check if pod has child pods
    const childPods = await Pod.find({ parentPodId: podId, isDeleted: false });
    if (childPods.length > 0) {
      res.status(400).json({
        message: `Cannot permanently delete pod. It has ${childPods.length} active child pod(s). Please delete or move child pods first.`,
      });
      return;
    }

    // Log the deletion before actually deleting
    await logPodActivity(
      pod._id as mongoose.Types.ObjectId,
      "permanent-delete",
      `Pod permanently deleted by ${requester.email}. Pod name: ${pod.name}`,
      requester._id as mongoose.Types.ObjectId
    );

    // Permanently delete the pod
    await Pod.findByIdAndDelete(podId);

    console.log(`✅ Pod '${pod.name}' permanently deleted.`);

    res.status(200).json({
      message: "Pod has been permanently deleted.",
      deletedPodId: podId,
    });
  } catch (error) {
    console.error("❌ Error during permanent delete:", error);
    res.status(500).json({
      message: "Internal server error during permanent delete.",
    });
  }
};

/**
 * @desc Get Pod Analytics Summary
 * @route GET /api/pods/:podId/analytics
 * @access Private (Super Admin or Pod Creator)
 */
export const getPodAnalytics = async (
  req: Request,
  res: Response
): Promise<void> => {
  try {
    const { podId } = req.params;
    const requester = req.account;

    const pod = await Pod.findById(podId).populate(
      "invitedUsers.userId",
      "verified profileLocked profession"
    );

    if (!pod) {
      res.status(404).json({ message: "Pod not found." });
      return;
    }

    // ✅ Permission check using utility
    if (!hasPodAccess(requester, pod)) {
      res.status(403).json({
        message:
          "Access denied. You are not authorized to view this pod's analytics.",
      });
      return;
    }

    const userIds = (
      pod.invitedUsers.map((invite) => invite.userId) as any[]
    ).filter(Boolean);

    const totalUsers = userIds.length;
    const verifiedUsers = userIds.filter((user) => user.verified).length;
    const profileLockedCount = userIds.filter(
      (user) => user.profileLocked
    ).length;

    const institutionUsers = userIds.filter(
      (user) => user.profession === "Student"
    ).length;
    const organizationUsers = userIds.filter(
      (user) => user.profession === "IT Professional"
    ).length;
    const privateUsers = totalUsers - institutionUsers - organizationUsers;

    // ── Engagement metrics (real, computed from attempts) ──────────────
    // activeUsers   = distinct pod members who have submitted ≥1 attempt.
    // completionRate = of every (member × assigned test) pair, the % that
    //                  has a submitted/auto-submitted attempt. 0 when the
    //                  pod has no members or no assigned tests.
    const memberObjectIds = userIds.map((u: any) => u._id).filter(Boolean);
    const assignedTestIds = (pod.assignedTests || []) as any[];
    const SUBMITTED = ["submitted", "auto_submitted"];

    let activeUsers = 0;
    let completionRate = 0;
    if (memberObjectIds.length > 0) {
      const activeIds = await TestAttempt.distinct("userId", {
        userId: { $in: memberObjectIds },
        status: { $in: SUBMITTED },
      });
      activeUsers = activeIds.length;

      if (assignedTestIds.length > 0) {
        // Count distinct (user, test) pairs that have a submitted attempt.
        const completedPairs = await TestAttempt.aggregate([
          {
            $match: {
              userId: { $in: memberObjectIds },
              testId: { $in: assignedTestIds },
              status: { $in: SUBMITTED },
            },
          },
          { $group: { _id: { u: "$userId", t: "$testId" } } },
          { $count: "n" },
        ]);
        const completed = completedPairs[0]?.n ?? 0;
        const expected = memberObjectIds.length * assignedTestIds.length;
        completionRate = expected > 0 ? Math.round((completed / expected) * 100) : 0;
      }
    }

    // ── Chart series (computed via aggregation on the denormalised podId) ──
    // scoreTrend         = avg score % + attempt count per day
    // perTest            = avg score % + attempts + distinct takers per test
    // scoreDistribution  = histogram of score % into 5 buckets
    const podObjectId = pod._id;
    const [scoreTrendRaw, perTestRaw, distributionRaw] = await Promise.all([
      TestAttempt.aggregate([
        { $match: { podId: podObjectId, status: { $in: SUBMITTED } } },
        {
          $group: {
            _id: {
              $dateToString: { format: "%Y-%m-%d", date: "$submittedAt" },
            },
            avgScore: { $avg: "$percentage" },
            attempts: { $sum: 1 },
          },
        },
        { $sort: { _id: 1 } },
      ]),
      TestAttempt.aggregate([
        { $match: { podId: podObjectId, status: { $in: SUBMITTED } } },
        {
          $group: {
            _id: "$testId",
            avgScore: { $avg: "$percentage" },
            attempts: { $sum: 1 },
            takers: { $addToSet: "$userId" },
          },
        },
        { $sort: { attempts: -1 } },
        { $limit: 20 },
      ]),
      TestAttempt.aggregate([
        { $match: { podId: podObjectId, status: { $in: SUBMITTED } } },
        {
          $bucket: {
            groupBy: "$percentage",
            boundaries: [0, 20, 40, 60, 80, 101],
            default: "other",
            output: { count: { $sum: 1 } },
          },
        },
      ]),
    ]);

    // Resolve test titles for the per-test series.
    const perTestIds = perTestRaw.map((r: any) => r._id).filter(Boolean);
    const testTitleById = new Map<string, string>();
    if (perTestIds.length > 0) {
      const tests = await Test.find({ _id: { $in: perTestIds } }).select("title");
      tests.forEach((t: any) => testTitleById.set(String(t._id), t.title));
    }

    const scoreTrend = scoreTrendRaw.map((r: any) => ({
      date: r._id,
      avgScore: Math.round(r.avgScore || 0),
      attempts: r.attempts,
    }));
    const perTest = perTestRaw.map((r: any) => ({
      testId: r._id,
      title: testTitleById.get(String(r._id)) || "Untitled test",
      avgScore: Math.round(r.avgScore || 0),
      attempts: r.attempts,
      takers: Array.isArray(r.takers) ? r.takers.length : 0,
    }));
    const bucketLabels: Record<string, string> = {
      "0": "0–19%",
      "20": "20–39%",
      "40": "40–59%",
      "60": "60–79%",
      "80": "80–100%",
    };
    const scoreDistribution = distributionRaw
      .filter((r: any) => r._id !== "other")
      .map((r: any) => ({
        bucket: bucketLabels[String(r._id)] ?? String(r._id),
        count: r.count,
      }));

    res.status(200).json({
      podId: pod._id,
      podName: pod.name,
      totalUsers,
      verifiedUsers,
      activeUsers,
      completionRate,
      pendingUsers: totalUsers - verifiedUsers,
      profileLockedCount,
      institutionUsers,
      organizationUsers,
      privateUsers,
      // Chart series
      scoreTrend,
      perTest,
      scoreDistribution,
    });
  } catch (error) {
    console.error("❌ Error fetching pod analytics:", error);
    res.status(500).json({
      message: "Internal server error while fetching analytics.",
    });
  }
};

/**
 * @desc Assign or add licenses to a pod (Super Admin only)
 * @route POST /api/pods/:podId/assign-licenses
 * @access Private (Super Admin only)
 */
export const assignLicensesToPod = async (
  req: Request,
  res: Response
): Promise<void> => {
  try {
    const requester = req.account;
    const { podId } = req.params;
    const { licenses, operation } = req.body; // operation: "set" or "add"

    // Super Admin check
    if (!requester.isSuperAdmin) {
      res.status(403).json({
        message: "Access denied. Only Super Admin can assign licenses to pods.",
      });
      return;
    }

    // Validate licenses
    if (typeof licenses !== "number" || licenses < 0) {
      res.status(400).json({
        message: "Licenses must be a positive number.",
      });
      return;
    }

    // Validate operation
    if (operation && !["set", "add"].includes(operation)) {
      res.status(400).json({
        message: 'Operation must be either "set" or "add".',
      });
      return;
    }

    const pod = await Pod.findById(podId);
    if (!pod) {
      res.status(404).json({ message: "Pod not found." });
      return;
    }

    const previousTotal = pod.totalLicenses || 0;
    const previousAssigned = pod.assignedLicenses || 0;
    const previousAvailable = Math.max(0, previousTotal - previousAssigned);

    let newTotal: number;
    let operationType: string;

    if (operation === "add") {
      // Add more licenses to existing pool
      newTotal = previousTotal + licenses;
      operationType = "added";
    } else {
      // Set total licenses (default behavior)
      newTotal = licenses;
      operationType = "set";
    }

    // Ensure total licenses is not less than already assigned licenses
    if (newTotal < previousAssigned) {
      res.status(400).json({
        message: `Cannot set total licenses to ${newTotal}. ${previousAssigned} licenses are already assigned to users. Total must be at least ${previousAssigned}.`,
        currentAssigned: previousAssigned,
      });
      return;
    }

    pod.totalLicenses = newTotal;
    await pod.save();

    const newAvailable = Math.max(0, newTotal - previousAssigned);

    await logPodActivity(
      pod._id as mongoose.Types.ObjectId,
      "license-assignment",
      `Licenses ${operationType}: ${licenses} (Total: ${previousTotal} → ${newTotal}, Available: ${previousAvailable} → ${newAvailable})`,
      requester._id as mongoose.Types.ObjectId,
      true
    );

    res.status(200).json({
      message: `✅ Successfully ${operationType} ${licenses} licenses to pod "${pod.name}".`,
      pod: {
        _id: pod._id,
        name: pod.name,
        licenses: {
          total: newTotal,
          assigned: previousAssigned,
          available: newAvailable,
          previousTotal,
          previousAvailable,
          licenseChange: newTotal - previousTotal,
        },
      },
    });
  } catch (error) {
    console.error("❌ Error assigning licenses to pod:", error);
    res.status(500).json({ message: "Internal server error." });
  }
};

/**
 * @desc Get pod license information
 * @route GET /api/pods/:podId/licenses
 * @access Private (Admin/Super Admin)
 */
export const getPodLicenses = async (
  req: Request,
  res: Response
): Promise<void> => {
  try {
    const requester = req.account;
    const { podId } = req.params;

    const pod = await Pod.findById(podId);
    if (!pod) {
      res.status(404).json({ message: "Pod not found." });
      return;
    }

    // Permission check
    if (!hasPodAccess(requester, pod)) {
      res.status(403).json({
        message: "Access denied. You are not authorized to view this pod's licenses.",
      });
      return;
    }

    const total = pod.totalLicenses || 0;
    const assigned = pod.assignedLicenses || 0;
    const available = Math.max(0, total - assigned);
    const usagePercentage = total > 0 ? Math.round((assigned / total) * 100) : 0;

    res.status(200).json({
      message: "Pod license information retrieved successfully.",
      pod: {
        _id: pod._id,
        name: pod.name,
        type: pod.type,
      },
      licenses: {
        total,
        assigned,
        available,
        usagePercentage,
        canAssignMore: available > 0,
      },
    });
  } catch (error) {
    console.error("❌ Error fetching pod licenses:", error);
    res.status(500).json({ message: "Internal server error." });
  }
};

/**
 * @desc Set or update total licenses for a pod (Super Admin only)
 * @route PUT /api/pods/:podId/licenses/set
 * @access Super Admin only
 */
export const setPodLicenses = async (
  req: Request,
  res: Response
): Promise<void> => {
  try {
    const { podId } = req.params;
    const { totalLicenses } = req.body;
    const requester = req.account;

    // Only super admin can set pod licenses
    if (!requester.isSuperAdmin) {
      res.status(403).json({
        message: "Access denied. Only super admins can set pod licenses.",
      });
      return;
    }

    if (typeof totalLicenses !== "number" || totalLicenses < 0) {
      res.status(400).json({
        message: "Valid totalLicenses (non-negative number) is required.",
      });
      return;
    }

    const pod = await Pod.findById(podId);
    if (!pod) {
      res.status(404).json({ message: "Pod not found." });
      return;
    }

    const previousTotal = pod.totalLicenses || 0;
    const assigned = pod.assignedLicenses || 0;

    // Warn if setting total below already assigned (but allow it)
    if (totalLicenses < assigned) {
      console.warn(
        `⚠️  Setting total licenses (${totalLicenses}) below assigned licenses (${assigned}) for pod ${pod.name}`
      );
    }

    pod.totalLicenses = totalLicenses;
    await pod.save();

    await logPodActivity(
      pod._id as mongoose.Types.ObjectId,
      "set-licenses",
      `Total licenses set to ${totalLicenses} (was ${previousTotal})`,
      requester._id as mongoose.Types.ObjectId,
      true
    );

    const available = Math.max(0, totalLicenses - assigned);

    res.status(200).json({
      message: `✅ Pod licenses set successfully to ${totalLicenses}.`,
      pod: {
        _id: pod._id,
        name: pod.name,
        type: pod.type,
      },
      licenses: {
        total: totalLicenses,
        assigned,
        available,
        previousTotal,
      },
    });
  } catch (error) {
    console.error("❌ Error setting pod licenses:", error);
    res.status(500).json({ message: "Internal server error." });
  }
};

/**
 * @desc Add more licenses to an existing pod (Super Admin only)
 * @route POST /api/pods/:podId/licenses/add
 * @access Super Admin only
 */
export const addLicensesToPod = async (
  req: Request,
  res: Response
): Promise<void> => {
  try {
    const { podId } = req.params;
    const { amount } = req.body;
    const requester = req.account;

    // Only super admin can add pod licenses
    if (!requester.isSuperAdmin) {
      res.status(403).json({
        message: "Access denied. Only super admins can add pod licenses.",
      });
      return;
    }

    if (typeof amount !== "number" || amount <= 0) {
      res.status(400).json({
        message: "Valid amount (positive number) is required.",
      });
      return;
    }

    const pod = await Pod.findById(podId);
    if (!pod) {
      res.status(404).json({ message: "Pod not found." });
      return;
    }

    const previousTotal = pod.totalLicenses || 0;
    const newTotal = previousTotal + amount;
    const assigned = pod.assignedLicenses || 0;

    pod.totalLicenses = newTotal;
    await pod.save();

    await logPodActivity(
      pod._id as mongoose.Types.ObjectId,
      "add-licenses",
      `Added ${amount} licenses to pod. Total: ${previousTotal} → ${newTotal}`,
      requester._id as mongoose.Types.ObjectId,
      true
    );

    const available = Math.max(0, newTotal - assigned);

    res.status(200).json({
      message: `✅ Successfully added ${amount} licenses to pod.`,
      pod: {
        _id: pod._id,
        name: pod.name,
        type: pod.type,
      },
      licenses: {
        total: newTotal,
        assigned,
        available,
        added: amount,
        previousTotal,
      },
    });
  } catch (error) {
    console.error("❌ Error adding licenses to pod:", error);
    res.status(500).json({ message: "Internal server error." });
  }
};

/**
 * @desc Super Admin Mass Upload Users to Multiple Pods
 * @route POST /api/admin/mass-upload-users
 * @access Super Admin only
 */
export const superAdminMassUploadUsers = async (
  req: Request,
  res: Response
): Promise<void> => {
  try {
    const requester = req.account;

    // Only super admin can use this
    if (!requester.isSuperAdmin) {
      res.status(403).json({
        message: "Access denied. Only super admins can mass upload users.",
      });
      return;
    }

    if (!req.file?.buffer) {
      res.status(400).json({ message: "Excel file is required." });
      return;
    }

    // Parse Excel file
    const ext = path.extname(req.file.originalname).toLowerCase();
    const workbook = new ExcelJS.Workbook();
    const stream = Readable.from(req.file.buffer as any);
    const worksheet =
      ext === ".csv"
        ? await workbook.csv.read(stream)
        : (await workbook.xlsx.load(req.file.buffer as any)).worksheets[0];

    const extractCellValue = (cell: any): string =>
      typeof cell?.value === "object" && cell.value?.text
        ? cell.value.text.trim()
        : cell?.value?.toString().trim() || "";

    // Parse rows: Name, UniqueId, Email, Licenses, PodName
    const rows: any[] = [];
    worksheet?.eachRow((row, rowNumber) => {
      if (rowNumber === 1) return; // Skip header

      const name = extractCellValue(row.getCell("A"));
      const uniqueId = extractCellValue(row.getCell("B"));
      const email = extractCellValue(row.getCell("C")).toLowerCase();
      const licensesRaw = row.getCell("D").value;
      const licenses =
        typeof licensesRaw === "number"
          ? licensesRaw
          : typeof licensesRaw === "string"
          ? parseInt(licensesRaw, 10) || 0
          : 0;
      const podName = extractCellValue(row.getCell("E"));

      if (email && podName) {
        rows.push({ name, uniqueId, email, licenses, podName });
      }
    });

    if (rows.length === 0) {
      res.status(400).json({
        message: "No valid rows found in Excel file.",
      });
      return;
    }

    // Validate emails
    const invalidEmails: string[] = [];
    const validRows = rows.filter((row) => {
      if (!validator.isEmail(row.email)) {
        invalidEmails.push(row.email);
        return false;
      }
      return true;
    });

    // Get unique pod names
    const podNames = [...new Set(validRows.map((r) => r.podName))];

    // Find all pods by name
    const pods = await Pod.find({
      name: { $in: podNames },
      isDeleted: false,
    });

    const foundPodNames = new Set(pods.map((p) => p.name));
    const missingPodNames = podNames.filter((name) => !foundPodNames.has(name));

    if (missingPodNames.length > 0) {
      res.status(404).json({
        message: "Some pods not found.",
        missingPods: missingPodNames,
      });
      return;
    }

    // Group users by pod
    const usersByPod: Map<string, any[]> = new Map();
    for (const row of validRows) {
      const existing = usersByPod.get(row.podName) || [];
      existing.push(row);
      usersByPod.set(row.podName, existing);
    }

    // Process each pod
    const results: any[] = [];
    let totalUsersAdded = 0;
    let totalUsersUpdated = 0;
    let totalLicensesAssigned = 0;

    for (const pod of pods) {
      const usersForPod = usersByPod.get(pod.name) || [];
      if (usersForPod.length === 0) continue;

      const newUsersForPod: any[] = [];
      const existingUsersForPod: any[] = [];

      // Categorize as new or existing
      for (const userData of usersForPod) {
        const existingUser = await User.findOne({ email: userData.email });
        if (existingUser) {
          existingUsersForPod.push(userData);
        } else {
          newUsersForPod.push(userData);
        }
      }

      const isLocked = pod.type !== "private";
      const profession: Profession =
        pod.type === "institution" ? "Student" : "IT Profession";

      // Add new users
      const addedUsers = await Promise.all(
        newUsersForPod.map(async (userData) => {
          const token = jwt.sign(
            { email: userData.email },
            process.env.JWT_SECRET!,
            { expiresIn: "7d" }
          );

          const newUser = new User({
            email: userData.email,
            name: pod.type === "private" ? "Pending Registration" : userData.name,
            uniqueId: userData.uniqueId || null,
            licenses: userData.licenses || 0,
            profession,
            schoolOrCollege:
              pod.type === "institution" ? (pod.institutionName || undefined) : undefined,
            organization:
              pod.type === "organization" ? (pod.organizationName || undefined) : undefined,
            educationStatus: pod.educationStatus || null,
            verificationToken: token,
            verified: false,
            profileLocked: isLocked,
          });

          await newUser.save();

          // Record license assignment
          if (userData.licenses && userData.licenses > 0) {
            await recordLicenseAssignment(
              newUser._id as mongoose.Types.ObjectId,
              userData.licenses,
              pod._id as mongoose.Types.ObjectId,
              requester._id as mongoose.Types.ObjectId,
              "Bulk Assignment",
              `Mass upload by super admin to pod "${pod.name}"`
            );
            totalLicensesAssigned += userData.licenses;

            // Update pod's assigned licenses (super admin bypasses pool check)
            pod.assignedLicenses = (pod.assignedLicenses || 0) + userData.licenses;
          }

          // Add to pod
          pod.invitedUsers.push({
            email: userData.email,
            userId: newUser._id as mongoose.Types.ObjectId,
            status: "pending",
          });

          // Send email
          if (pod.type === "private") {
            await sendPrivatePodRegistrationEmail(
              userData.email,
              token,
              pod.name
            );
          } else {
            await sendPodUserInviteEmail(userData.email, token, pod.name);
          }

          return newUser;
        })
      );

      // Update existing users
      const updatedUsers = await Promise.all(
        existingUsersForPod.map(async (userData) => {
          const user = await User.findOne({ email: userData.email });
          if (!user) return null;

          const previousLicenses = user.licenses || 0;

          // Update user details if pod requires
          if (pod.type !== "private") {
            user.profession = profession;
            user.schoolOrCollege =
              pod.type === "institution"
                ? (pod.institutionName || null)
                : (user.schoolOrCollege || null);
            user.organization =
              pod.type === "organization"
                ? (pod.organizationName || null)
                :  (user.organization || null);
            if (pod.educationStatus) {
              user.educationStatus = pod.educationStatus;
            }
            user.profileLocked = true;
          }

          if (userData.uniqueId) {
            user.uniqueId = userData.uniqueId;
          }

          if (userData.licenses) {
            user.licenses = userData.licenses;
          }

          await user.save();

          // Record license assignment if increased
          if (userData.licenses && userData.licenses > previousLicenses) {
            const licensesDifference = userData.licenses - previousLicenses;
            await recordLicenseAssignment(
              user._id as mongoose.Types.ObjectId,
              licensesDifference,
              pod._id as mongoose.Types.ObjectId,
              requester._id as mongoose.Types.ObjectId,
              "Bulk Assignment",
              `Mass upload by super admin to pod "${pod.name}"`
            );
            totalLicensesAssigned += licensesDifference;

            // Update pod's assigned licenses
            pod.assignedLicenses = (pod.assignedLicenses || 0) + licensesDifference;
          }

          // Add to pod if not already
          const alreadyInPod = pod.invitedUsers.find(
            (i) => i.email === userData.email
          );
          if (!alreadyInPod) {
            pod.invitedUsers.push({
              email: userData.email,
              userId: user._id as mongoose.Types.ObjectId,
              status: user.verified ? "joined" : "pending",
            });
          }

          // Send notification
          await sendEmail(
            userData.email,
            "You've been added to a new pod",
            `Hello,\n\nYou've been added to the pod "${pod.name}". Please log in to your account to continue.\n\nThank you.`
          );

          return user;
        })
      );

      await pod.save();

      const addedCount = addedUsers.length;
      const updatedCount = updatedUsers.filter(Boolean).length;
      totalUsersAdded += addedCount;
      totalUsersUpdated += updatedCount;

      // Log activity
      await logPodActivity(
        pod._id as mongoose.Types.ObjectId,
        "mass-upload",
        `Super admin mass uploaded ${addedCount} new and ${updatedCount} existing users.`,
        requester._id as mongoose.Types.ObjectId,
        true
      );

      results.push({
        podId: pod._id,
        podName: pod.name,
        usersAdded: addedCount,
        usersUpdated: updatedCount,
        totalUsers: addedCount + updatedCount,
      });
    }

    res.status(200).json({
      message: "✅ Mass upload completed successfully!",
      summary: {
        totalPodsAffected: pods.length,
        totalUsersAdded,
        totalUsersUpdated,
        totalLicensesAssigned,
        invalidEmails: invalidEmails.length > 0 ? invalidEmails : undefined,
      },
      podResults: results,
    });
  } catch (error) {
    console.error("❌ Error in super admin mass upload:", error);
    res.status(500).json({
      message: "Internal server error during mass upload.",
      error: error instanceof Error ? error.message : "Unknown error",
    });
  }
};

/**
 * @desc Preview Super Admin Mass Upload
 * @route POST /api/admin/mass-upload-preview
 * @access Super Admin only
 */
export const superAdminMassUploadPreview = async (
  req: Request,
  res: Response
): Promise<void> => {
  try {
    const requester = req.account;

    if (!requester.isSuperAdmin) {
      res.status(403).json({
        message: "Access denied. Only super admins can access this.",
      });
      return;
    }

    if (!req.file?.buffer) {
      res.status(400).json({ message: "Excel file is required." });
      return;
    }

    // Parse Excel
    const ext = path.extname(req.file.originalname).toLowerCase();
    const workbook = new ExcelJS.Workbook();
    const stream = Readable.from(req.file.buffer as any);
    const worksheet =
      ext === ".csv"
        ? await workbook.csv.read(stream)
        : (await workbook.xlsx.load(req.file.buffer as any)).worksheets[0];

    const extractCellValue = (cell: any): string =>
      typeof cell?.value === "object" && cell.value?.text
        ? cell.value.text.trim()
        : cell?.value?.toString().trim() || "";

    const rows: any[] = [];
    worksheet?.eachRow((row, rowNumber) => {
      if (rowNumber === 1) return;

      const name = extractCellValue(row.getCell("A"));
      const uniqueId = extractCellValue(row.getCell("B"));
      const email = extractCellValue(row.getCell("C")).toLowerCase();
      const licensesRaw = row.getCell("D").value;
      const licenses =
        typeof licensesRaw === "number"
          ? licensesRaw
          : typeof licensesRaw === "string"
          ? parseInt(licensesRaw, 10) || 0
          : 0;
      const podName = extractCellValue(row.getCell("E"));

      if (email && podName) {
        rows.push({ name, uniqueId, email, licenses, podName });
      }
    });

    // Validate and group
    const invalidEmails: string[] = [];
    const validRows = rows.filter((row) => {
      if (!validator.isEmail(row.email)) {
        invalidEmails.push(row.email);
        return false;
      }
      return true;
    });

    const podNames = [...new Set(validRows.map((r) => r.podName))];
    const pods = await Pod.find({
      name: { $in: podNames },
      isDeleted: false,
    });

    const foundPodNames = new Set(pods.map((p) => p.name));
    const missingPodNames = podNames.filter((name) => !foundPodNames.has(name));

    // Group by pod
    const usersByPod: any = {};
    for (const row of validRows) {
      if (!usersByPod[row.podName]) {
        usersByPod[row.podName] = [];
      }
      usersByPod[row.podName].push({
        name: row.name,
        email: row.email,
        uniqueId: row.uniqueId,
        licenses: row.licenses,
      });
    }

    res.status(200).json({
      message: "Preview generated successfully.",
      summary: {
        totalRows: rows.length,
        validRows: validRows.length,
        invalidEmails,
        podsFound: pods.length,
        missingPods: missingPodNames,
      },
      usersByPod,
      pods: pods.map((p) => ({
        id: p._id,
        name: p.name,
        type: p.type,
        currentLicenses: {
          total: p.totalLicenses || 0,
          assigned: p.assignedLicenses || 0,
          available: Math.max(0, (p.totalLicenses || 0) - (p.assignedLicenses || 0)),
        },
      })),
    });
  } catch (error) {
    console.error("❌ Error in mass upload preview:", error);
    res.status(500).json({ message: "Internal server error." });
  }
};

// ============================================================
// Pod CRUD completion — edit, archive, clone, transfer-admin,
// resend-invites, export. (Previously stubbed in podRoutes.)
// ============================================================

/**
 * @desc   Edit a pod's core fields (name, type, contact, tags).
 * @route  PUT /api/pods/:podId
 * @access Groups:edit
 */
export const updatePod = async (req: Request, res: Response): Promise<void> => {
  try {
    const requester = req.account;
    const { podId } = req.params;
    const { name, type, email, instituteName, organizationName, educationStatus, tags } =
      req.body;

    const pod = await Pod.findById(podId);
    if (!pod) {
      res.status(404).json({ message: "Pod not found." });
      return;
    }
    if (!canWritePod(requester, pod)) {
      res.status(403).json({ message: "Access denied to this pod." });
      return;
    }

    // Rename → enforce per-creator uniqueness and recompute the breadcrumb path.
    if (name && name !== pod.name) {
      const dup = await Pod.findOne({
        name,
        createdBy: pod.createdBy,
        isDeleted: false,
        _id: { $ne: pod._id },
      });
      if (dup) {
        res
          .status(409)
          .json({ message: "You already have a pod with this name." });
        return;
      }
      pod.name = name;
      if (pod.parentPodId) {
        const parent = await Pod.findById(pod.parentPodId);
        pod.path = parent ? `${parent.path || parent.name} > ${name}` : name;
      } else {
        pod.path = name;
      }
    }

    // Type change → block illegal transitions (a pod with children can't
    // become a private pod, which by rule can't have children).
    if (type && type !== pod.type) {
      if (!["institution", "organization", "private"].includes(type)) {
        res.status(400).json({ message: "Invalid pod type." });
        return;
      }
      if (type === "private" && (pod.childPods?.length || 0) > 0) {
        res
          .status(400)
          .json({ message: "A pod with child pods cannot be made private." });
        return;
      }
      pod.type = type;
    }

    if (email !== undefined) pod.associatedEmail = email || null;
    if (instituteName !== undefined) pod.institutionName = instituteName || null;
    if (organizationName !== undefined) pod.organizationName = organizationName || null;
    if (educationStatus !== undefined) pod.educationStatus = educationStatus || null;
    if (Array.isArray(tags)) pod.tags = tags;

    await pod.save();
    await logPodActivity(
      pod._id as mongoose.Types.ObjectId,
      "update",
      `Pod "${pod.name}" details updated.`,
      requester._id as mongoose.Types.ObjectId
    );

    res.status(200).json({ message: "Pod updated successfully.", pod });
  } catch (error: any) {
    if (error?.code === 11000) {
      res
        .status(409)
        .json({ message: "You already have a pod with this name." });
      return;
    }
    console.error("❌ Error updating pod:", error);
    res.status(500).json({ message: "Internal server error." });
  }
};

/**
 * @desc   Archive / unarchive a pod (reversible, distinct from delete).
 * @route  PATCH /api/pods/:podId/archive
 * @access Groups:edit
 */
export const togglePodArchiveStatus = async (
  req: Request,
  res: Response
): Promise<void> => {
  try {
    const requester = req.account;
    const { podId } = req.params;
    const pod = await Pod.findById(podId);
    if (!pod) {
      res.status(404).json({ message: "Pod not found." });
      return;
    }
    if (!canWritePod(requester, pod)) {
      res.status(403).json({ message: "Access denied to this pod." });
      return;
    }

    pod.isArchived = !pod.isArchived;
    pod.archivedAt = pod.isArchived ? new Date() : null;
    await pod.save();

    await logPodActivity(
      pod._id as mongoose.Types.ObjectId,
      pod.isArchived ? "archive" : "unarchive",
      `Pod "${pod.name}" ${pod.isArchived ? "archived" : "unarchived"}.`,
      requester._id as mongoose.Types.ObjectId
    );

    res.status(200).json({
      message: pod.isArchived ? "Pod archived." : "Pod unarchived.",
      pod,
    });
  } catch (error) {
    console.error("❌ Error toggling pod archive:", error);
    res.status(500).json({ message: "Internal server error." });
  }
};

/**
 * @desc   Suspend / reactivate a pod (operational hold — e.g. non-payment or a
 *         departed customer). Distinct from archive (organisational) and delete.
 *         Reversible; preserves all data. Optional `reason` recorded on suspend.
 * @route  PATCH /api/pods/:podId/active
 * @access Groups:edit
 */
export const togglePodActiveStatus = async (
  req: Request,
  res: Response
): Promise<void> => {
  try {
    const requester = req.account;
    const { podId } = req.params;
    const { reason } = req.body ?? {};
    const pod = await Pod.findById(podId);
    if (!pod) {
      res.status(404).json({ message: "Pod not found." });
      return;
    }
    if (!canWritePod(requester, pod)) {
      res.status(403).json({ message: "Access denied to this pod." });
      return;
    }

    pod.isActive = !pod.isActive;
    pod.suspendedAt = pod.isActive ? null : new Date();
    pod.suspendReason = pod.isActive ? null : (typeof reason === "string" ? reason.trim().slice(0, 300) : null);
    await pod.save();

    await logPodActivity(
      pod._id as mongoose.Types.ObjectId,
      pod.isActive ? "activate" : "suspend",
      pod.isActive
        ? `Pod "${pod.name}" reactivated.`
        : `Pod "${pod.name}" suspended${pod.suspendReason ? ` — ${pod.suspendReason}` : ""}.`,
      requester._id as mongoose.Types.ObjectId
    );

    res.status(200).json({
      message: pod.isActive ? "Pod reactivated." : "Pod suspended.",
      pod,
    });
  } catch (error) {
    console.error("❌ Error toggling pod active status:", error);
    res.status(500).json({ message: "Internal server error." });
  }
};

/**
 * @desc   Clone a pod's STRUCTURE (type, contact, tags) — not its users
 *         or licenses. Useful for spinning up a sibling cohort.
 * @route  POST /api/pods/:podId/clone
 * @access Groups:create
 */
export const clonePod = async (req: Request, res: Response): Promise<void> => {
  try {
    const requester = req.account;
    const { podId } = req.params;
    const source = await Pod.findById(podId);
    if (!source) {
      res.status(404).json({ message: "Pod not found." });
      return;
    }
    if (!canWritePod(requester, source)) {
      res.status(403).json({ message: "Access denied to this pod." });
      return;
    }

    // Find a unique "X (Copy)", "X (Copy 2)", … name, scoped to the new owner
    // among non-deleted pods (matches the partial unique index).
    let cloneName = `${source.name} (Copy)`;
    let n = 1;
    while (
      await Pod.findOne({
        name: cloneName,
        createdBy: requester._id,
        isDeleted: false,
      })
    ) {
      n += 1;
      cloneName = `${source.name} (Copy ${n})`;
    }

    let parent = null;
    if (source.parentPodId) parent = await Pod.findById(source.parentPodId);
    const path = parent ? `${parent.path || parent.name} > ${cloneName}` : cloneName;

    const clone = await Pod.create({
      name: cloneName,
      type: source.type,
      createdBy: requester._id,
      educationStatus: source.educationStatus || null,
      organizationName: source.organizationName || null,
      institutionName: source.institutionName || null,
      associatedEmail: source.associatedEmail || null,
      parentPodId: source.parentPodId || null,
      nestingLevel: source.nestingLevel || 0,
      path,
      tags: source.tags || [],
      childPods: [],
      // intentionally NOT copied: invitedUsers, licenses, assignedTests
    });

    if (parent) {
      parent.childPods = parent.childPods || [];
      parent.childPods.push(clone._id as mongoose.Types.ObjectId);
      await parent.save();
    }

    await logPodActivity(
      clone._id as mongoose.Types.ObjectId,
      "clone",
      `Pod cloned from "${source.name}".`,
      requester._id as mongoose.Types.ObjectId
    );

    res.status(201).json({ message: "Pod cloned successfully.", pod: clone });
  } catch (error: any) {
    if (error?.code === 11000) {
      res
        .status(409)
        .json({ message: "A pod with this name already exists for you." });
      return;
    }
    console.error("❌ Error cloning pod:", error);
    res.status(500).json({ message: "Internal server error." });
  }
};

/**
 * Walk up from `candidateId` following parentPodId. Returns true if
 * `ancestorId` is encountered (i.e. candidate is the ancestor itself or sits
 * below it). Used to reject reparenting a pod under one of its own descendants,
 * which would create a cycle. Bounded depth guards against pre-existing cycles.
 */
const isPodAncestorOf = async (
  ancestorId: mongoose.Types.ObjectId | string,
  candidateId: mongoose.Types.ObjectId | string | null | undefined
): Promise<boolean> => {
  let current: any = candidateId;
  let depth = 0;
  const target = ancestorId.toString();
  while (current && depth < 50) {
    if (current.toString() === target) return true;
    const p: any = await Pod.findById(current).select("parentPodId");
    current = p?.parentPodId;
    depth++;
  }
  return false;
};

/**
 * Recompute path + nestingLevel for every descendant of `parent`, depth-first.
 * Call after `parent`'s own path/nestingLevel have been updated.
 */
const recomputePodSubtree = async (parent: IPod): Promise<void> => {
  const children = await Pod.find({ parentPodId: parent._id });
  for (const child of children) {
    child.nestingLevel = (parent.nestingLevel || 0) + 1;
    child.path = `${parent.path || parent.name} > ${child.name}`;
    await child.save();
    await recomputePodSubtree(child);
  }
};

/**
 * @desc   Move a pod under a new parent (or to the root). Validates the move
 *         (no self/cycle, parent can't be private), fixes both parents'
 *         childPods arrays, and recomputes path/nestingLevel for the pod and
 *         its entire subtree.
 * @route  PATCH /api/pods/:podId/move
 * @access Groups:edit
 */
export const movePod = async (req: Request, res: Response): Promise<void> => {
  try {
    const requester = req.account;
    const { podId } = req.params;
    const { newParentId } = req.body as { newParentId?: string | null };

    const pod = await Pod.findById(podId);
    if (!pod) {
      res.status(404).json({ message: "Pod not found." });
      return;
    }
    if (!canWritePod(requester, pod)) {
      res.status(403).json({ message: "You do not have permission to move this pod." });
      return;
    }

    const targetParentId = newParentId || null;

    // No-op: already at the requested location.
    if ((pod.parentPodId?.toString() || null) === targetParentId) {
      res.status(200).json({ message: "Pod already at that location.", pod });
      return;
    }

    let newParent: IPod | null = null;
    if (targetParentId) {
      if (targetParentId === String(pod._id)) {
        res.status(400).json({ message: "A pod cannot be its own parent." });
        return;
      }
      newParent = await Pod.findById(targetParentId);
      if (!newParent) {
        res.status(404).json({ message: "Target parent pod not found." });
        return;
      }
      if (!canWritePod(requester, newParent)) {
        res
          .status(403)
          .json({ message: "You do not have permission on the target parent pod." });
        return;
      }
      if (newParent.type === "private") {
        res
          .status(400)
          .json({ message: "Private pods cannot have child pods." });
        return;
      }
      // Reject moving a pod under one of its own descendants (cycle).
      if (
        await isPodAncestorOf(
          pod._id as mongoose.Types.ObjectId,
          newParent._id as mongoose.Types.ObjectId
        )
      ) {
        res
          .status(400)
          .json({ message: "Cannot move a pod under one of its own descendants." });
        return;
      }
    }

    const oldParentId = pod.parentPodId;

    // Detach from the old parent's childPods.
    if (oldParentId) {
      await Pod.findByIdAndUpdate(oldParentId, {
        $pull: { childPods: pod._id },
      });
    }

    // Attach to the new parent and recompute this pod's position.
    if (newParent) {
      await Pod.findByIdAndUpdate(newParent._id, {
        $addToSet: { childPods: pod._id },
      });
      pod.parentPodId = newParent._id as mongoose.Types.ObjectId;
      pod.nestingLevel = (newParent.nestingLevel || 0) + 1;
      pod.path = `${newParent.path || newParent.name} > ${pod.name}`;
    } else {
      pod.parentPodId = null;
      pod.nestingLevel = 0;
      pod.path = pod.name;
    }

    await pod.save();
    await recomputePodSubtree(pod);

    await logPodActivity(
      pod._id as mongoose.Types.ObjectId,
      "move",
      newParent
        ? `Pod "${pod.name}" moved under "${newParent.name}".`
        : `Pod "${pod.name}" moved to the root level.`,
      requester._id as mongoose.Types.ObjectId
    );

    res.status(200).json({ message: "Pod moved successfully.", pod });
  } catch (error) {
    console.error("❌ Error moving pod:", error);
    res.status(500).json({ message: "Internal server error." });
  }
};

/**
 * @desc   Transfer a pod's managing admin to another EXISTING admin (by email).
 *         By default a non-existent email is rejected (404) so a typo can't
 *         silently mint an orphan admin account. Pass `?invite=true` to
 *         explicitly opt into creating + inviting a brand-new admin.
 * @route  PUT /api/pods/:podId/transfer-admin
 * @access Groups:edit
 */
export const transferPodAdmin = async (
  req: Request,
  res: Response
): Promise<void> => {
  try {
    const requester = req.account;
    const { podId } = req.params;
    const { newAdminEmail } = req.body as { newAdminEmail?: string };
    const allowInvite =
      req.query.invite === "true" || req.body?.invite === true;

    if (!newAdminEmail) {
      res.status(400).json({ message: "newAdminEmail is required." });
      return;
    }

    const pod = await Pod.findById(podId);
    if (!pod) {
      res.status(404).json({ message: "Pod not found." });
      return;
    }
    if (!canWritePod(requester, pod)) {
      res.status(403).json({ message: "Access denied to this pod." });
      return;
    }

    let admin = await Admin.findOne({ email: newAdminEmail.toLowerCase() });
    if (!admin) {
      // Default: reject rather than create a ghost account on an email typo.
      if (!allowInvite) {
        res.status(404).json({
          message:
            "No admin found with that email. Invite them first, or retry with invite=true to create and invite a new admin.",
        });
        return;
      }
      const setupToken = jwt.sign(
        { email: newAdminEmail },
        process.env.JWT_SECRET!,
        { expiresIn: "24h" }
      );
      admin = await Admin.create({
        name: newAdminEmail.split("@")[0],
        email: newAdminEmail.toLowerCase(),
        isSuperAdmin: false,
        passwordResetToken: setupToken,
        passwordResetExpires: Date.now() + 24 * 60 * 60 * 1000,
      });
      await sendPasswordSetupEmail(admin.name, admin.email, setupToken);
    }

    pod.managedBy = admin._id as mongoose.Types.ObjectId;
    await pod.save();

    await logPodActivity(
      pod._id as mongoose.Types.ObjectId,
      "transfer_admin",
      `Pod admin transferred to ${admin.email}.`,
      requester._id as mongoose.Types.ObjectId
    );

    res.status(200).json({ message: "Pod admin transferred.", pod });
  } catch (error) {
    console.error("❌ Error transferring pod admin:", error);
    res.status(500).json({ message: "Internal server error." });
  }
};

/**
 * @desc   Resend the invite email to every still-pending user in a pod.
 * @route  POST /api/pods/:podId/resend-invites
 * @access Groups:edit
 */
export const resendPodInvites = async (
  req: Request,
  res: Response
): Promise<void> => {
  try {
    const requester = req.account;
    const { podId } = req.params;
    const pod = await Pod.findById(podId);
    if (!pod) {
      res.status(404).json({ message: "Pod not found." });
      return;
    }
    if (!canWritePod(requester, pod)) {
      res.status(403).json({ message: "Access denied to this pod." });
      return;
    }

    const pending = (pod.invitedUsers || []).filter(
      (u) => u.status === "pending"
    );

    let sent = 0;
    for (const u of pending) {
      try {
        const token = jwt.sign({ email: u.email }, process.env.JWT_SECRET!, {
          expiresIn: "24h",
        });
        await sendPodUserInviteEmail(u.email, token, pod.name);
        sent += 1;
      } catch (err: any) {
        console.error(`⚠️ Resend failed for ${u.email}:`, err?.message || err);
      }
    }

    await logPodActivity(
      pod._id as mongoose.Types.ObjectId,
      "resend_invites",
      `Resent ${sent} pending invite(s).`,
      requester._id as mongoose.Types.ObjectId
    );

    res
      .status(200)
      .json({ message: `Resent ${sent} of ${pending.length} pending invite(s).`, sent });
  } catch (error) {
    console.error("❌ Error resending invites:", error);
    res.status(500).json({ message: "Internal server error." });
  }
};

/**
 * @desc   Export a pod's users as an .xlsx download.
 * @route  GET /api/pods/:podId/export-users
 * @access Groups:view
 */
export const exportPodUsersToExcel = async (
  req: Request,
  res: Response
): Promise<void> => {
  try {
    const requester = req.account;
    const { podId } = req.params;
    const pod = await Pod.findById(podId);
    if (!pod) {
      res.status(404).json({ message: "Pod not found." });
      return;
    }
    if (!hasPodAccess(requester, pod)) {
      res.status(403).json({ message: "Access denied to this pod." });
      return;
    }

    const invited = pod.invitedUsers || [];
    // Hydrate joined users for name + license info.
    const userIds = invited.filter((i) => i.userId).map((i) => i.userId);
    const users = await User.find({ _id: { $in: userIds } })
      .select("name email licenses")
      .lean();
    const byId = new Map(users.map((u) => [String(u._id), u]));

    const workbook = new ExcelJS.Workbook();
    const sheet = workbook.addWorksheet("Pod Users");
    sheet.columns = [
      { header: "Name", key: "name", width: 28 },
      { header: "Email", key: "email", width: 32 },
      { header: "Status", key: "status", width: 14 },
      { header: "Licenses", key: "licenses", width: 12 },
      { header: "Invited At", key: "invitedAt", width: 22 },
    ];
    sheet.getRow(1).font = { bold: true };

    for (const i of invited) {
      const u = i.userId ? byId.get(String(i.userId)) : null;
      sheet.addRow({
        name: u?.name || "—",
        email: i.email,
        status: i.status || "pending",
        licenses: u?.licenses ?? 0,
        invitedAt: i.invitedAt ? new Date(i.invitedAt).toISOString() : "",
      });
    }

    const safeName = pod.name.replace(/[^a-z0-9]+/gi, "-").toLowerCase();
    res.setHeader(
      "Content-Type",
      "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"
    );
    res.setHeader(
      "Content-Disposition",
      `attachment; filename="${safeName}-users.xlsx"`
    );
    await workbook.xlsx.write(res);
    res.end();
  } catch (error) {
    console.error("❌ Error exporting pod users:", error);
    res.status(500).json({ message: "Internal server error." });
  }
};

// ============================================================
// Pod Team — multiple admins per pod, each with a pod-scoped role.
// (managedBy stays as the single primary owner for back-compat.)
// ============================================================

/**
 * @desc   List a pod's team (admins assigned to it) with name/email.
 * @route  GET /api/pods/:podId/admins
 * @access Groups:view
 */
export const getPodAdmins = async (
  req: Request,
  res: Response
): Promise<void> => {
  try {
    const requester = req.account;
    const { podId } = req.params;
    const pod = await Pod.findById(podId);
    if (!pod) {
      res.status(404).json({ message: "Pod not found." });
      return;
    }
    if (!hasPodAccess(requester, pod)) {
      res.status(403).json({ message: "Access denied to this pod." });
      return;
    }

    const team = pod.podAdmins || [];
    const adminIds = team.map((t) => t.adminId);
    // Include the primary owner (managedBy) and creator for context.
    if (pod.managedBy) adminIds.push(pod.managedBy);
    const admins = await Admin.find({ _id: { $in: adminIds } })
      .select("name email isSuperAdmin")
      .lean();
    const byId = new Map(admins.map((a) => [String(a._id), a]));

    const result = team.map((t) => {
      const a = byId.get(String(t.adminId));
      return {
        adminId: t.adminId,
        name: a?.name || "—",
        email: a?.email || "—",
        role: t.role,
        addedAt: t.addedAt,
        isPrimaryOwner:
          !!pod.managedBy && String(pod.managedBy) === String(t.adminId),
      };
    });

    // Surface the primary owner even if they're not in podAdmins[].
    const primary = pod.managedBy ? byId.get(String(pod.managedBy)) : null;
    res.status(200).json({
      podAdmins: result,
      primaryOwner: primary
        ? { adminId: pod.managedBy, name: primary.name, email: primary.email }
        : null,
    });
  } catch (error) {
    console.error("❌ Error listing pod admins:", error);
    res.status(500).json({ message: "Internal server error." });
  }
};

/**
 * @desc   Add an admin to a pod's team (by email; creates + invites if
 *         they don't exist yet). Idempotent on (pod, admin).
 * @route  POST /api/pods/:podId/admins
 * @access Groups:edit
 */
export const addPodAdmin = async (
  req: Request,
  res: Response
): Promise<void> => {
  try {
    const requester = req.account;
    const { podId } = req.params;
    const { adminId, email, role = "manager" } = req.body as {
      adminId?: string;
      email?: string;
      role?: "owner" | "manager" | "viewer";
    };

    if (!adminId && !email) {
      res.status(400).json({ message: "Select a registered admin to add." });
      return;
    }
    if (!["owner", "manager", "viewer"].includes(role)) {
      res.status(400).json({ message: "Invalid pod role." });
      return;
    }

    const pod = await Pod.findById(podId);
    if (!pod) {
      res.status(404).json({ message: "Pod not found." });
      return;
    }
    if (!canWritePod(requester, pod)) {
      res.status(403).json({ message: "Access denied to this pod." });
      return;
    }

    // Must be an admin ALREADY registered in the admin section — we only
    // assign existing admins to a pod, never create one here.
    const admin = adminId
      ? await Admin.findById(adminId)
      : await Admin.findOne({ email: email!.toLowerCase() });
    if (!admin) {
      res.status(404).json({
        message: "That admin is not registered in the admin section.",
      });
      return;
    }
    if (admin.isSuperAdmin) {
      res.status(400).json({
        message: "Super admins already have access to every pod.",
      });
      return;
    }

    pod.podAdmins = pod.podAdmins || [];
    const existing = pod.podAdmins.find(
      (pa) => String(pa.adminId) === String(admin!._id)
    );
    if (existing) {
      existing.role = role; // update role if already on the team
    } else {
      pod.podAdmins.push({
        adminId: admin._id as mongoose.Types.ObjectId,
        role,
        addedBy: requester._id as mongoose.Types.ObjectId,
        addedAt: new Date(),
      });
    }
    await pod.save();

    await logPodActivity(
      pod._id as mongoose.Types.ObjectId,
      "add_pod_admin",
      `${admin.email} added to pod team as ${role}.`,
      requester._id as mongoose.Types.ObjectId
    );

    res.status(200).json({ message: "Pod admin added.", adminId: admin._id });
  } catch (error) {
    console.error("❌ Error adding pod admin:", error);
    res.status(500).json({ message: "Internal server error." });
  }
};

/**
 * @desc   Change a pod admin's role.
 * @route  PATCH /api/pods/:podId/admins/:adminId
 * @access Groups:edit
 */
export const updatePodAdminRole = async (
  req: Request,
  res: Response
): Promise<void> => {
  try {
    const requester = req.account;
    const { podId, adminId } = req.params;
    const { role } = req.body as { role?: "owner" | "manager" | "viewer" };

    if (!role || !["owner", "manager", "viewer"].includes(role)) {
      res.status(400).json({ message: "Valid role is required." });
      return;
    }

    const pod = await Pod.findById(podId);
    if (!pod) {
      res.status(404).json({ message: "Pod not found." });
      return;
    }
    if (!canWritePod(requester, pod)) {
      res.status(403).json({ message: "Access denied to this pod." });
      return;
    }

    const entry = (pod.podAdmins || []).find(
      (pa) => String(pa.adminId) === String(adminId)
    );
    if (!entry) {
      res.status(404).json({ message: "Admin is not on this pod's team." });
      return;
    }
    entry.role = role;
    await pod.save();

    await logPodActivity(
      pod._id as mongoose.Types.ObjectId,
      "update_pod_admin",
      `Pod admin role changed to ${role}.`,
      requester._id as mongoose.Types.ObjectId
    );

    res.status(200).json({ message: "Pod admin role updated." });
  } catch (error) {
    console.error("❌ Error updating pod admin role:", error);
    res.status(500).json({ message: "Internal server error." });
  }
};

/**
 * @desc   Remove an admin from a pod's team (doesn't delete the admin).
 * @route  DELETE /api/pods/:podId/admins/:adminId
 * @access Groups:edit
 */
export const removePodAdmin = async (
  req: Request,
  res: Response
): Promise<void> => {
  try {
    const requester = req.account;
    const { podId, adminId } = req.params;
    const pod = await Pod.findById(podId);
    if (!pod) {
      res.status(404).json({ message: "Pod not found." });
      return;
    }
    if (!canWritePod(requester, pod)) {
      res.status(403).json({ message: "Access denied to this pod." });
      return;
    }

    const before = (pod.podAdmins || []).length;
    pod.podAdmins = (pod.podAdmins || []).filter(
      (pa) => String(pa.adminId) !== String(adminId)
    );
    if (pod.podAdmins.length === before) {
      res.status(404).json({ message: "Admin is not on this pod's team." });
      return;
    }
    await pod.save();

    await logPodActivity(
      pod._id as mongoose.Types.ObjectId,
      "remove_pod_admin",
      `An admin was removed from the pod team.`,
      requester._id as mongoose.Types.ObjectId
    );

    res.status(200).json({ message: "Pod admin removed." });
  } catch (error) {
    console.error("❌ Error removing pod admin:", error);
    res.status(500).json({ message: "Internal server error." });
  }
};

/**
 * @desc   A pod's activity timeline (newest first, hydrated with the
 *         acting admin's name). Reads the activityLogs[] already
 *         recorded on every pod mutation.
 * @route  GET /api/pods/:podId/activity?page=&limit=
 * @access Groups:view
 */
export const getPodActivity = async (
  req: Request,
  res: Response
): Promise<void> => {
  try {
    const requester = req.account;
    const { podId } = req.params;
    const page = Math.max(1, parseInt(String(req.query.page || "1"), 10));
    const limit = Math.min(100, Math.max(1, parseInt(String(req.query.limit || "30"), 10)));

    const pod = await Pod.findById(podId);
    if (!pod) {
      res.status(404).json({ message: "Pod not found." });
      return;
    }
    if (!hasPodAccess(requester, pod)) {
      res.status(403).json({ message: "Access denied to this pod." });
      return;
    }

    const logs = [...(pod.activityLogs || [])].sort(
      (a, b) =>
        new Date(b.timestamp || 0).getTime() -
        new Date(a.timestamp || 0).getTime()
    );
    const total = logs.length;
    const start = (page - 1) * limit;
    const pageLogs = logs.slice(start, start + limit);

    // Hydrate performer names.
    const performerIds = pageLogs
      .map((l) => l.performedBy)
      .filter(Boolean) as mongoose.Types.ObjectId[];
    const performers = await Admin.find({ _id: { $in: performerIds } })
      .select("name email")
      .lean();
    const byId = new Map(performers.map((p) => [String(p._id), p]));

    const items = pageLogs.map((l) => {
      const p = l.performedBy ? byId.get(String(l.performedBy)) : null;
      return {
        action: l.action,
        message: l.message || "",
        timestamp: l.timestamp,
        performedBy: p ? { name: p.name, email: p.email } : null,
      };
    });

    res.status(200).json({
      items,
      total,
      page,
      limit,
      totalPages: Math.ceil(total / limit) || 1,
    });
  } catch (error) {
    console.error("❌ Error fetching pod activity:", error);
    res.status(500).json({ message: "Internal server error." });
  }
};
