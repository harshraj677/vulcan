import { type Request, type Response } from "express";
import mongoose from "mongoose";
import { Interview, type IInterview } from "../models/Interview.js";
import { User, type IUser } from "../models/User.js";
import { Transaction, type ITransaction } from "../models/Transaction.js";
import { Pod, type IPod } from "../models/Pod.js";
import { enforceAudioStorageLimit } from "../utils/storageManager.js";

interface StartInterviewBody {
  jobRole?: string;
  resumeText?: string;
  resumeFileName?: string;
  resumeEvaluation?: Record<string, unknown>;
}

interface CompleteInterviewBody {
  interviewId: string;
  report?: {
    strengths?: string[];
    improvements?: string[];
    tips?: string[];
    overallFeedback?: string;
    metrics?: Record<string, unknown>;
  };
  questionsData?: Array<{
    question: string;
    questionNumber: number;
    transcript: string;
    metrics?: Record<string, unknown>;
    audioURL?: string;
  }>;
  metadata?: Record<string, unknown>;
}

interface UpdateInterviewFeedbackBody {
  report?: {
    strengths?: string[];
    improvements?: string[];
    tips?: string[];
    overallFeedback?: string;
    metrics?: Record<string, unknown>;
  };
}

/**
 * @desc Start a new interview session
 * @route POST /api/interviews/start
 * @access Private (Authenticated Users)
 */
export const startInterview = async (
  req: Request<{}, {}, StartInterviewBody>,
  res: Response
): Promise<void> => {
  try {
    const requester = req.account;

    // ✅ Check if requester is a standard user
    if (req.role !== "user") {
      res.status(403).json({
        message: "Admins cannot start interviews. Please log in as a candidate/student."
      });
      return;
    }

    const userId = requester._id || requester.id;
    const { jobRole, resumeText, resumeFileName, resumeEvaluation } = req.body;

    // Validate user exists (should be redundant if protect middleware works, but good safety)
    const user = await User.findById(userId);
    if (!user) {
      res.status(404).json({ message: "User not found." });
      return;
    }

    // ✅ Check if user already has an in-progress interview (resume support)
    const existingInProgress = await Interview.findOne({
      userId: new mongoose.Types.ObjectId(userId),
      status: { $in: ["started", "in_progress"] },
    }).sort({ createdAt: -1 });

    if (existingInProgress) {
      // Return existing in-progress interview — no new license deduction
      res.status(200).json({
        message: "You have an interview in progress. Resuming existing session.",
        interview: {
          _id: existingInProgress._id,
          userId: existingInProgress.userId,
          jobRole: existingInProgress.jobRole,
          startedAt: existingInProgress.startedAt,
          status: existingInProgress.status,
          currentQuestionIndex: existingInProgress.currentQuestionIndex || 0,
          questions: existingInProgress.questions || [],
          questionsData: existingInProgress.questionsData || [],
          resume: existingInProgress.resume,
        },
        resumed: true,
        userBalance: {
          before: user.licenses || 0,
          after: user.licenses || 0,
          deducted: 0,
        },
      });
      return;
    }

    // Check if user has sufficient licenses
    const currentBalance = user.licenses || 0;
    if (currentBalance < 1) {
      res.status(400).json({
        message: "Insufficient licenses to start an interview.",
        currentBalance,
        requiredLicenses: 1,
      });
      return;
    }

    // Create new interview session
    const interview = new Interview({
      userId: new mongoose.Types.ObjectId(userId),
      jobRole: jobRole || null,
      startedAt: new Date(),
      status: "started",
      resume: resumeText
        ? {
          text: resumeText,
          fileName: resumeFileName || "resume.pdf",
          evaluation: resumeEvaluation || {},
        }
        : null,
      metadata: {
        userAgent: req.get("user-agent"),
        ipAddress: req.ip,
      },
    });

    await interview.save();

    // ✅ Deduct license immediately when interview starts (after resume upload)
    const balanceBefore = currentBalance;
    const balanceAfter = balanceBefore - 1;

    // Create license deduction transaction
    const transaction = new Transaction({
      type: "deducted",
      userId: new mongoose.Types.ObjectId(userId),
      amount: 1,
      reason: "Interview Attendance",
      interviewId: new mongoose.Types.ObjectId(interview._id as mongoose.Types.ObjectId),
      description: `Interview started for ${jobRole || "general"} position`,
      performedBy: null, // User initiated, not admin
      balanceBefore,
      balanceAfter,
      status: "completed",
      metadata: {
        jobRole: jobRole || "general",
        interviewStartTime: interview.startedAt,
      },
    });

    // Update user's license balance
    user.licenses = balanceAfter;

    // Save all changes (interview, transaction, user)
    await Promise.all([transaction.save(), user.save()]);



    res.status(201).json({
      message: "Interview session started successfully and license deducted.",
      interview: {
        _id: interview._id,
        userId: interview.userId,
        jobRole: interview.jobRole,
        startedAt: interview.startedAt,
        status: interview.status,
      },
      transaction: {
        _id: transaction._id,
        type: transaction.type,
        amount: transaction.amount,
        reason: transaction.reason,
        balanceBefore,
        balanceAfter,
      },
      userBalance: {
        before: balanceBefore,
        after: balanceAfter,
        deducted: 1,
      },
    });
  } catch (error) {
    const errorMessage =
      error instanceof Error ? error.message : "Internal server error";
    res.status(500).json({
      message: "Error starting interview session.",
      error: errorMessage,
    });
  }
};

/**
 * @desc Complete an interview session (license already deducted at start)
 * @route POST /api/interviews/complete
 * @access Private (Authenticated Users)
 */
export const completeInterview = async (
  req: Request<{}, {}, CompleteInterviewBody>,
  res: Response
): Promise<void> => {
  try {
    const requester = req.account;
    const userId = requester._id || requester.id;
    const {
      interviewId,
      report,
      questionsData,
      metadata: customMetadata,
    } = req.body;

    // Validate interviewId
    if (!interviewId || !mongoose.Types.ObjectId.isValid(interviewId)) {
      res.status(400).json({ message: "Valid interviewId is required." });
      return;
    }

    // Fetch interview
    const interview = await Interview.findById(interviewId);
    if (!interview) {
      res.status(404).json({ message: "Interview session not found." });
      return;
    }

    // Verify interview belongs to the user
    if (interview.userId.toString() !== userId.toString()) {
      res.status(403).json({
        message: "You do not have permission to complete this interview.",
      });
      return;
    }

    // Allow completion if status is started or in_progress
    // Also allow updating if already completed (to ensure data consistency)
    if (interview.status === "abandoned") {
      res.status(400).json({
        message: `Cannot complete interview with status: ${interview.status}`,
      });
      return;
    }

    // ✅ License was already deducted when interview started (after resume upload)
    // No need to deduct again here

    // Update interview with completion data
    // Always set status to completed and update completedAt if not already set
    interview.status = "completed";
    if (!interview.completedAt) {
      interview.completedAt = new Date();
    }

    // Update report if provided
    if (report) {
      interview.report = report;
    }

    // Update questionsData if provided
    if (questionsData) {
      interview.questionsData = questionsData;
    }

    // Update metadata
    interview.metadata = {
      ...interview.metadata,
      ...customMetadata,
      completedAt: interview.completedAt,
    };

    // Save interview
    await interview.save();

    console.log(`✅ Interview ${interviewId} completed successfully. Status: ${interview.status}, CompletedAt: ${interview.completedAt}, Has report: ${!!interview.report}`);

    res.status(200).json({
      message: "Interview completed successfully.",
      interview: {
        _id: interview._id,
        status: interview.status,
        completedAt: interview.completedAt,
      },
    });
  } catch (error) {
    const errorMessage =
      error instanceof Error ? error.message : "Internal server error";
    res.status(500).json({
      message: "Error completing interview session.",
      error: errorMessage,
    });
  }
};

/**
 * @desc Get interview details
 * @route GET /api/interviews/:interviewId
 * @access Private (User or Admin)
 */
export const getInterviewDetails = async (
  req: Request<{ interviewId: string }>,
  res: Response
): Promise<void> => {
  try {
    const requester = req.account;
    const { interviewId } = req.params;

    // Validate interviewId format
    if (!mongoose.Types.ObjectId.isValid(interviewId)) {
      res.status(400).json({ message: "Invalid interviewId format." });
      return;
    }

    const interview = await Interview.findById(interviewId)
      .populate("userId", "name email profilePhoto")
      .lean();
    if (!interview) {
      res.status(404).json({ message: "Interview not found." });
      return;
    }

    // Access control: 
    // - Users can only view their own interviews
    // - Super Admins can view any interview
    // - Regular Admins can only view interviews from users in their managed pods
    const interviewUserId = (interview.userId as any)?._id || interview.userId;
    const requesterId = (requester._id || requester.id)?.toString();

    // If user is viewing their own interview, allow
    if (interviewUserId && interviewUserId.toString() === requesterId) {
      // User viewing their own interview - allow
    }
    // If super admin, allow
    else if (requester.isSuperAdmin) {
      // Super admin can view any interview - allow
    }
    // If regular admin, check if user is in their managed pods
    else if (requester.role === "admin") {
      // Check if the interview user is in any pod managed by this admin
      const managedPods = await Pod.find({
        $or: [
          { managedBy: requester._id },
          { createdBy: requester._id },
        ],
        isDeleted: false,
      });

      // Get all user IDs from managed pods
      const allUserIds: mongoose.Types.ObjectId[] = [];
      for (const pod of managedPods) {
        const podUserIds = pod.invitedUsers
          .filter((invitedUser) => invitedUser.userId)
          .map((invitedUser) => {
            const userId = invitedUser.userId;
            if (!userId) return null;
            return userId instanceof mongoose.Types.ObjectId
              ? userId
              : new mongoose.Types.ObjectId(userId as string);
          })
          .filter((id): id is mongoose.Types.ObjectId => id !== null);
        allUserIds.push(...podUserIds);
      }

      // Check if interview user is in admin's managed pods
      const interviewUserIdObj = interviewUserId instanceof mongoose.Types.ObjectId
        ? interviewUserId
        : new mongoose.Types.ObjectId(interviewUserId as string);

      const hasAccess = allUserIds.some(
        (uid) => uid.toString() === interviewUserIdObj.toString()
      );

      if (!hasAccess) {
        res.status(403).json({
          message: "You do not have permission to view this interview. You can only view interviews from users in your managed pods.",
        });
        return;
      }
    }
    // Regular users cannot view other users' interviews
    else {
      res.status(403).json({
        message: "You do not have permission to view this interview.",
      });
      return;
    }

    res.status(200).json({
      message: "Interview details retrieved successfully.",
      interview,
    });
  } catch (error) {
    const errorMessage =
      error instanceof Error ? error.message : "Internal server error";
    res.status(500).json({
      message: "Error retrieving interview details.",
      error: errorMessage,
    });
  }
};

/**
 * @desc Get all interviews for a user
 * @route GET /api/interviews/user/:userId
 * @access Private (User or Admin)
 */
export const getUserInterviews = async (
  req: Request<{ userId: string }>,
  res: Response
): Promise<void> => {
  try {
    const requester = req.account;
    const { userId } = req.params;
    const page = parseInt(req.query.page as string) || 1;
    const limit = Math.min(parseInt(req.query.limit as string) || 20, 100);
    const skip = (page - 1) * limit;

    // Validate userId format
    if (!mongoose.Types.ObjectId.isValid(userId)) {
      res.status(400).json({ message: "Invalid userId format." });
      return;
    }

    // Access control: Users can only see their own, admins can see any
    if (
      userId !== (requester._id || requester.id).toString() &&
      requester.role !== "admin" &&
      !requester.isSuperAdmin
    ) {
      res.status(403).json({
        message: "You do not have permission to view these interviews.",
      });
      return;
    }

    const interviews = await Interview.find({
      userId: new mongoose.Types.ObjectId(userId),
    })
      .sort({ createdAt: -1 })
      .skip(skip)
      .limit(limit)
      .lean();

    const total = await Interview.countDocuments({
      userId: new mongoose.Types.ObjectId(userId),
    });

    res.status(200).json({
      message: "Interviews retrieved successfully.",
      interviews,
      pagination: {
        total,
        page,
        limit,
        pages: Math.ceil(total / limit),
      },
    });
  } catch (error) {
    const errorMessage =
      error instanceof Error ? error.message : "Internal server error";
    res.status(500).json({
      message: "Error retrieving user interviews.",
      error: errorMessage,
    });
  }
};

/**
 * @desc Abandon an interview session (without deducting license)
 * @route POST /api/interviews/:interviewId/abandon
 * @access Private (User)
 */
export const abandonInterview = async (
  req: Request<{ interviewId: string }>,
  res: Response
): Promise<void> => {
  try {
    const requester = req.account;
    const { interviewId } = req.params;
    const { reason } = req.body as { reason?: string };

    // Validate interviewId format
    if (!mongoose.Types.ObjectId.isValid(interviewId)) {
      res.status(400).json({ message: "Invalid interviewId format." });
      return;
    }

    const interview = await Interview.findById(interviewId);
    if (!interview) {
      res.status(404).json({ message: "Interview not found." });
      return;
    }

    // Verify interview belongs to the user
    if (
      interview.userId.toString() !== (requester._id || requester.id).toString()
    ) {
      res.status(403).json({
        message: "You do not have permission to abandon this interview.",
      });
      return;
    }

    // Only allow abandoning if not already completed
    if (interview.status === "completed") {
      res.status(400).json({
        message: "Cannot abandon a completed interview.",
      });
      return;
    }

    interview.status = "abandoned";
    interview.metadata = {
      ...interview.metadata,
      abandonedAt: new Date(),
      abandonReason: reason || "User initiated abandonment",
    };

    // Immediately free up storage space by stripping heavy audio arrays from the abandoned interview
    // since the user will never resume it.
    if (interview.questionsData && interview.questionsData.length > 0) {
      interview.questionsData = interview.questionsData.map((q: any) => ({
        ...q,
        audioBase64: undefined,
        audioURL: undefined,
      }));
    }

    await interview.save();

    res.status(200).json({
      message: "Interview abandoned successfully. No license was deducted.",
      interview: {
        _id: interview._id,
        status: interview.status,
      },
    });
  } catch (error) {
    const errorMessage =
      error instanceof Error ? error.message : "Internal server error";
    res.status(500).json({
      message: "Error abandoning interview session.",
      error: errorMessage,
    });
  }
};

/**
 * @desc Update interview with feedback/report
 * @route PUT /api/interviews/:interviewId/feedback
 * @access Private (Authenticated Users)
 */
export const updateInterviewFeedback = async (
  req: Request<{ interviewId: string }, {}, UpdateInterviewFeedbackBody>,
  res: Response
): Promise<void> => {
  try {
    const requester = req.account;
    const userId = requester._id || requester.id;
    const { interviewId } = req.params;
    const { report } = req.body;

    // Validate interviewId
    if (!interviewId || !mongoose.Types.ObjectId.isValid(interviewId)) {
      res.status(400).json({ message: "Valid interviewId is required." });
      return;
    }

    // Fetch interview
    const interview = await Interview.findById(interviewId);
    if (!interview) {
      res.status(404).json({ message: "Interview session not found." });
      return;
    }

    // Verify interview belongs to the user
    if (interview.userId.toString() !== userId.toString()) {
      res.status(403).json({
        message: "You do not have permission to update this interview.",
      });
      return;
    }

    // Update the report field
    // Always update report if provided (even if empty object)
    const previousStatus = interview.status;
    if (report !== undefined && report !== null) {
      interview.report = report;

      // ✅ Always mark interview as completed when report is saved
      // This ensures the interview status is updated even if completeInterview wasn't called
      if (interview.status !== "completed") {
        interview.status = "completed";
        if (!interview.completedAt) {
          interview.completedAt = new Date();
        }
        console.log(`✅ Interview ${interviewId} marked as completed via feedback update. Previous status: ${previousStatus}, New status: ${interview.status}`);
      } else {
        console.log(`ℹ️ Interview ${interviewId} already completed, updating report only`);
      }
    }
    // If report is undefined/null, don't update (keep existing report)

    await interview.save();

    console.log(`✅ Interview ${interviewId} saved. Final status: ${interview.status}, Has report: ${!!interview.report}, CompletedAt: ${interview.completedAt}`);

    res.status(200).json({
      message: "Interview feedback updated successfully.",
      interview: {
        _id: interview._id,
        status: interview.status,
        completedAt: interview.completedAt,
        report: interview.report,
      },
    });
  } catch (error) {
    const errorMessage =
      error instanceof Error ? error.message : "Internal server error";
    res.status(500).json({
      message: "Error updating interview feedback.",
      error: errorMessage,
    });
  }
};

/**
 * @desc Get user's in-progress interview (for resume support)
 * @route GET /api/interviews/in-progress
 * @access Private (Authenticated Users)
 */
export const getInProgressInterview = async (
  req: Request,
  res: Response
): Promise<void> => {
  try {
    const requester = req.account;

    if (req.role !== "user") {
      res.status(403).json({
        message: "Only standard users can check for in-progress interviews.",
      });
      return;
    }

    const userId = requester._id || requester.id;

    // Find the most recent in-progress interview (started or in_progress)
    const inProgressInterview = await Interview.findOne({
      userId: new mongoose.Types.ObjectId(userId),
      status: { $in: ["started", "in_progress"] },
    }).sort({ createdAt: -1 });

    if (!inProgressInterview) {
      res.status(200).json({
        message: "No in-progress interview found.",
        interview: null,
      });
      return;
    }

    res.status(200).json({
      message: "In-progress interview found.",
      interview: {
        _id: inProgressInterview._id,
        userId: inProgressInterview.userId,
        jobRole: inProgressInterview.jobRole,
        startedAt: inProgressInterview.startedAt,
        status: inProgressInterview.status,
        currentQuestionIndex: inProgressInterview.currentQuestionIndex || 0,
        questions: inProgressInterview.questions || [],
        questionsData: inProgressInterview.questionsData || [],
        resume: inProgressInterview.resume,
        metadata: inProgressInterview.metadata,
      },
    });
  } catch (error) {
    const errorMessage =
      error instanceof Error ? error.message : "Internal server error";
    res.status(500).json({
      message: "Error checking for in-progress interview.",
      error: errorMessage,
    });
  }
};

/**
 * @desc Save interview progress (for resume support — called after each question)
 * @route POST /api/interviews/:interviewId/save-progress
 * @access Private (Authenticated Users)
 */
export const saveInterviewProgress = async (
  req: Request<{ interviewId: string }>,
  res: Response
): Promise<void> => {
  try {
    const requester = req.account;
    const userId = requester._id || requester.id;
    const { interviewId } = req.params;
    const { questionsData, currentQuestionIndex, questions, metadata } = req.body as {
      questionsData?: Array<{
        question: string;
        questionNumber: number;
        transcript: string;
        metrics?: Record<string, unknown>;
        audioURL?: string;
      }>;
      currentQuestionIndex?: number;
      questions?: string[];
      metadata?: Record<string, any>;
    };

    // Validate interviewId
    if (!interviewId || !mongoose.Types.ObjectId.isValid(interviewId)) {
      res.status(400).json({ message: "Valid interviewId is required." });
      return;
    }

    // Fetch interview
    const interview = await Interview.findById(interviewId);
    if (!interview) {
      res.status(404).json({ message: "Interview session not found." });
      return;
    }

    // Verify interview belongs to the user
    if (interview.userId.toString() !== userId.toString()) {
      res.status(403).json({
        message: "You do not have permission to update this interview.",
      });
      return;
    }

    // Only allow saving progress for started or in_progress interviews
    if (interview.status !== "started" && interview.status !== "in_progress") {
      res.status(400).json({
        message: `Cannot save progress for interview with status: ${interview.status}`,
      });
      return;
    }

    // Update progress fields
    if (questionsData !== undefined) {
      interview.questionsData = questionsData;
    }

    if (metadata !== undefined) {
      interview.metadata = { ...interview.metadata, ...metadata };
    }

    if (currentQuestionIndex !== undefined) {
      interview.currentQuestionIndex = currentQuestionIndex;
    }

    if (questions !== undefined && questions.length > 0) {
      interview.questions = questions;
    }

    // Mark as in_progress (user has started answering)
    if (interview.status === "started") {
      interview.status = "in_progress";
    }

    interview.metadata = {
      ...interview.metadata,
      lastProgressSavedAt: new Date(),
    };

    await interview.save();

    res.status(200).json({
      message: "Interview progress saved successfully.",
      interview: {
        _id: interview._id,
        status: interview.status,
        currentQuestionIndex: interview.currentQuestionIndex,
        questionsCount: interview.questions?.length || 0,
        answeredCount: interview.questionsData?.length || 0,
      },
    });

    // Run cleanup asynchronously without blocking the response
    if (questionsData !== undefined) {
      setTimeout(() => {
        enforceAudioStorageLimit().catch(err => console.error("Error running storage limit enforcement:", err));
      }, 0);
    }
  } catch (error) {
    const errorMessage =
      error instanceof Error ? error.message : "Internal server error";
    res.status(500).json({
      message: "Error saving interview progress.",
      error: errorMessage,
    });
  }
};

/**
 * @desc Get all interview reports by pod (Admin only)
 * @route GET /api/interviews/pod/:podId/reports
 * @access Private (Admin/SuperAdmin only)
 */
export const getPodInterviewReports = async (
  req: Request<{ podId: string }>,
  res: Response
): Promise<void> => {
  try {
    const requester = req.account;
    const { podId } = req.params;
    const page = parseInt(req.query.page as string) || 1;
    const limit = Math.min(parseInt(req.query.limit as string) || 50, 100);
    const skip = (page - 1) * limit;
    const status = req.query.status as string | undefined;

    // Authorization: Only admin or super admin
    if (req.role !== "admin" && req.role !== "super-admin" && !requester.isSuperAdmin) {
      res.status(403).json({
        message: "Access denied. Admin or Super Admin privileges required.",
      });
      return;
    }

    // Validate podId
    if (!mongoose.Types.ObjectId.isValid(podId)) {
      res.status(400).json({ message: "Invalid podId format." });
      return;
    }

    // Fetch pod
    const pod = await Pod.findById(podId);
    if (!pod) {
      res.status(404).json({ message: "Pod not found." });
      return;
    }

    // ✅ For regular admins (not super admin), verify they have access to this pod
    if (!requester.isSuperAdmin) {
      const requesterId = (requester._id || requester.id)?.toString();
      const podCreatorId = pod.createdBy?.toString();
      const podManagerId = pod.managedBy?.toString();

      // Check if admin is the creator, manager, or has access through parent pod
      const hasAccess =
        podCreatorId === requesterId ||
        podManagerId === requesterId ||
        (pod.parentPodId && pod.parentPodId.toString() === requesterId);

      if (!hasAccess) {
        res.status(403).json({
          message: "Access denied. You do not have permission to view reports for this pod.",
        });
        return;
      }
    }

    // Get all user IDs from the pod's invitedUsers who have joined
    const userIds = pod.invitedUsers
      .filter((invitedUser) => invitedUser.userId)
      .map((invitedUser) => {
        // Handle both ObjectId and string formats
        const userId = invitedUser.userId;
        if (!userId) return null;
        return userId instanceof mongoose.Types.ObjectId
          ? userId
          : new mongoose.Types.ObjectId(userId as string);
      })
      .filter((id): id is mongoose.Types.ObjectId => id !== null);

    if (userIds.length === 0) {
      res.status(200).json({
        message: "No users found in this pod.",
        pod: {
          _id: pod._id,
          name: pod.name,
          type: pod.type,
        },
        interviews: [],
        pagination: {
          total: 0,
          page,
          limit,
          pages: 0,
        },
      });
      return;
    }

    // Build query
    const query: any = {
      userId: { $in: userIds },
    };

    if (status) {
      query.status = status;
    }

    // Fetch interviews with user details
    const interviews = await Interview.find(query)
      .populate("userId", "name email profilePhoto educationStatus profession")
      .sort({ createdAt: -1 })
      .skip(skip)
      .limit(limit)
      .lean();

    const total = await Interview.countDocuments(query);

    res.status(200).json({
      message: "Pod interview reports retrieved successfully.",
      pod: {
        _id: pod._id,
        name: pod.name,
        type: pod.type,
        institutionName: pod.institutionName,
        organizationName: pod.organizationName,
      },
      interviews,
      statistics: {
        totalInterviews: total,
        totalUsers: userIds.length,
      },
      pagination: {
        total,
        page,
        limit,
        pages: Math.ceil(total / limit),
      },
    });
  } catch (error) {
    const errorMessage =
      error instanceof Error ? error.message : "Internal server error";
    res.status(500).json({
      message: "Error retrieving pod interview reports.",
      error: errorMessage,
    });
  }
};

/**
 * @desc Get all interview reports across all pods (Admin only)
 * @route GET /api/interviews/admin/all-reports
 * @access Private (Admin/SuperAdmin only)
 */
export const getAllInterviewReports = async (
  req: Request,
  res: Response
): Promise<void> => {
  try {
    const requester = req.account;
    const page = parseInt(req.query.page as string) || 1;
    const limit = Math.min(parseInt(req.query.limit as string) || 50, 100);
    const skip = (page - 1) * limit;
    const status = req.query.status as string | undefined;
    const podId = req.query.podId as string | undefined;

    // Authorization: Only admin or super admin
    if (req.role !== "admin" && req.role !== "super-admin" && !requester.isSuperAdmin) {
      res.status(403).json({
        message: "Access denied. Admin or Super Admin privileges required.",
      });
      return;
    }

    // Build query
    const query: any = {};

    if (status) {
      query.status = status;
    }

    // ✅ For regular admins (not super admin), filter by their managed pods
    let userIds: mongoose.Types.ObjectId[] | undefined;
    if (!requester.isSuperAdmin) {
      // Get all pods managed or created by this admin
      const managedPods = await Pod.find({
        $or: [
          { managedBy: requester._id },
          { createdBy: requester._id },
        ],
        isDeleted: false,
      });

      // Get all user IDs from managed pods
      const allUserIds: mongoose.Types.ObjectId[] = [];
      for (const pod of managedPods) {
        const podUserIds = pod.invitedUsers
          .filter((invitedUser) => invitedUser.userId) // ✅ Show all users in pod, not just "joined"
          .map((invitedUser) => {
            const userId = invitedUser.userId;
            if (!userId) return null;
            return userId instanceof mongoose.Types.ObjectId
              ? userId
              : new mongoose.Types.ObjectId(userId as string);
          })
          .filter((id): id is mongoose.Types.ObjectId => id !== null);
        allUserIds.push(...podUserIds);
      }

      if (allUserIds.length === 0) {
        // Admin has no users in their pods
        res.status(200).json({
          message: "No interview reports found for your managed pods.",
          interviews: [],
          pagination: {
            total: 0,
            page,
            limit,
            pages: 0,
          },
          statistics: {
            totalInterviews: 0,
            completedInterviews: 0,
            inProgressInterviews: 0,
            abandonedInterviews: 0,
          },
        });
        return;
      }

      userIds = allUserIds;
    }

    // If podId is provided, filter by pod users (overrides admin's managed pods filter)
    if (podId) {
      if (!mongoose.Types.ObjectId.isValid(podId)) {
        res.status(400).json({ message: "Invalid podId format." });
        return;
      }
      const pod = await Pod.findById(podId);
      if (!pod) {
        res.status(404).json({ message: "Pod not found." });
        return;
      }
      // Get user IDs from the pod
      userIds = pod.invitedUsers
        .filter((invitedUser) => invitedUser.userId)
        .map((invitedUser) => invitedUser.userId) as mongoose.Types.ObjectId[];
    }

    // Apply user filter if we have userIds
    // For super admins, userIds will be undefined, so no filter is applied (they see all interviews)
    // For regular admins, userIds will contain their pod users' IDs
    if (userIds !== undefined) {
      if (userIds.length > 0) {
        query.userId = { $in: userIds };
      } else {
        // No users found, return empty result
        res.status(200).json({
          message: "No interview reports found.",
          interviews: [],
          pagination: {
            total: 0,
            page,
            limit,
            pages: 0,
          },
          statistics: {
            totalInterviews: 0,
            completedInterviews: 0,
            inProgressInterviews: 0,
            abandonedInterviews: 0,
          },
        });
        return;
      }
    }
    // If userIds is undefined (super admin case), query remains empty and fetches all interviews

    // ✅ Add Search Logic (after userIds filter is determined)
    const search = req.query.search as string | undefined;
    if (search && search.trim() !== "") {
      const searchStr = search.trim();

      // Case-insensitive word-start match for interview title (jobRole)
      const escapedSearchStr = searchStr.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
      const wordStartRegex = { $regex: `\\b${escapedSearchStr}`, $options: "i" };

      // Standard search for user details
      const userSearchRegex = { $regex: searchStr, $options: "i" };

      // Build search query for users
      const userSearchQuery: any = {
        $or: [
          { name: userSearchRegex },
          { email: userSearchRegex },
          { profession: userSearchRegex },
        ],
      };

      // If we already have a userId filter (from managed pods or podId), intersect it
      if (query.userId && query.userId.$in) {
        userSearchQuery._id = { $in: query.userId.$in };
      }

      // Find users matching search term
      const matchingUsers = await User.find(userSearchQuery).select("_id");
      const matchingUserIds = matchingUsers.map((user) => user._id);

      // Search matches either:
      // 1. A matching user
      // 2. The interview jobRole (word-start match)
      const searchFilter: any = {
        $or: [
          { jobRole: wordStartRegex }
        ]
      };

      if (matchingUserIds.length > 0) {
        searchFilter.$or.push({ userId: { $in: matchingUserIds } });
      }

      // Apply searchFilter to query (respecting existing filters like podId/status)
      if (Object.keys(query).length > 0) {
        const existingFilters = { ...query };
        for (const key in query) delete query[key];
        query.$and = [existingFilters, searchFilter];
      } else {
        Object.assign(query, searchFilter);
      }
    }

    // Fetch interviews with user details
    const interviews = await Interview.find(query)
      .populate("userId", "name email profilePhoto educationStatus profession")
      .sort({ createdAt: -1 })
      .skip(skip)
      .limit(limit)
      .lean();

    const total = await Interview.countDocuments(query);

    // Get statistics
    const completedCount = await Interview.countDocuments({
      ...query,
      status: "completed",
    });
    const inProgressCount = await Interview.countDocuments({
      ...query,
      status: { $in: ["started", "in_progress"] },
    });
    const abandonedCount = await Interview.countDocuments({
      ...query,
      status: "abandoned",
    });

    res.status(200).json({
      message: "All interview reports retrieved successfully.",
      interviews,
      statistics: {
        total,
        completed: completedCount,
        inProgress: inProgressCount,
        abandoned: abandonedCount,
      },
      pagination: {
        total,
        page,
        limit,
        pages: Math.ceil(total / limit),
      },
    });
  } catch (error) {
    const errorMessage =
      error instanceof Error ? error.message : "Internal server error";
    res.status(500).json({
      message: "Error retrieving all interview reports.",
      error: errorMessage,
    });
  }
};

/**
 * @desc Delete an interview (Admin/SuperAdmin only)
 * @route DELETE /api/interviews/:interviewId
 * @access Private (Admin/SuperAdmin only)
 */
export const deleteInterview = async (
  req: Request<{ interviewId: string }>,
  res: Response
): Promise<void> => {
  try {
    const requester = req.account;
    const { interviewId } = req.params;

    // Authorization: Only admin or super admin
    if (req.role !== "admin" && req.role !== "super-admin" && !requester.isSuperAdmin) {
      res.status(403).json({
        message: "Access denied. Admin or Super Admin privileges required.",
      });
      return;
    }

    // Validate interviewId
    if (!mongoose.Types.ObjectId.isValid(interviewId)) {
      res.status(400).json({ message: "Invalid interviewId format." });
      return;
    }

    // Fetch interview
    const interview = await Interview.findById(interviewId);
    if (!interview) {
      res.status(404).json({ message: "Interview not found." });
      return;
    }

    // For regular admins, verify they have access to the user's pod
    if (!requester.isSuperAdmin) {
      const user = await User.findById(interview.userId);
      if (!user) {
        res.status(404).json({ message: "User not found for this interview." });
        return;
      }

      // Check if admin manages any pod that contains this user
      const managedPods = await Pod.find({
        $or: [
          { managedBy: requester._id },
          { createdBy: requester._id },
        ],
        isDeleted: false,
      });

      const userInManagedPod = managedPods.some((pod) =>
        pod.invitedUsers.some(
          (invitedUser) =>
            invitedUser.userId?.toString() === interview.userId.toString()
        )
      );

      if (!userInManagedPod) {
        res.status(403).json({
          message: "You do not have permission to delete this interview.",
        });
        return;
      }
    }

    // Delete the interview
    await interview.deleteOne();

    res.status(200).json({
      message: "Interview deleted successfully.",
    });
  } catch (error) {
    const errorMessage =
      error instanceof Error ? error.message : "Internal server error";
    res.status(500).json({
      message: "Error deleting interview.",
      error: errorMessage,
    });
  }
};

/**
 * @desc Get pod-wise interview statistics (Admin only)
 * @route GET /api/interviews/admin/pod-statistics
 * @access Private (Admin/SuperAdmin only)
 */
export const getPodInterviewStatistics = async (
  req: Request,
  res: Response
): Promise<void> => {
  try {
    const requester = req.account;

    // Authorization: Only admin or super admin
    if (req.role !== "admin" && req.role !== "super-admin" && !requester.isSuperAdmin) {
      res.status(403).json({
        message: "Access denied. Admin or Super Admin privileges required.",
      });
      return;
    }

    // Fetch all pods
    const pods = await Pod.find({ isDeleted: false }).lean();

    // Build statistics for each pod
    const podStatistics = await Promise.all(
      pods.map(async (pod) => {
        const userIds = pod.invitedUsers
          .filter((invitedUser) => invitedUser.userId)
          .map((invitedUser) => invitedUser.userId);

        if (userIds.length === 0) {
          return {
            pod: {
              _id: pod._id,
              name: pod.name,
              type: pod.type,
              institutionName: pod.institutionName,
              organizationName: pod.organizationName,
            },
            statistics: {
              totalUsers: 0,
              totalInterviews: 0,
              completed: 0,
              inProgress: 0,
              abandoned: 0,
            },
          };
        }

        const totalInterviews = await Interview.countDocuments({
          userId: { $in: userIds },
        });
        const completed = await Interview.countDocuments({
          userId: { $in: userIds },
          status: "completed",
        });
        const inProgress = await Interview.countDocuments({
          userId: { $in: userIds },
          status: { $in: ["started", "in_progress"] },
        });
        const abandoned = await Interview.countDocuments({
          userId: { $in: userIds },
          status: "abandoned",
        });

        return {
          pod: {
            _id: pod._id,
            name: pod.name,
            type: pod.type,
            institutionName: pod.institutionName,
            organizationName: pod.organizationName,
          },
          statistics: {
            totalUsers: userIds.length,
            totalInterviews,
            completed,
            inProgress,
            abandoned,
          },
        };
      })
    );

    // Sort by total interviews descending
    podStatistics.sort((a, b) => b.statistics.totalInterviews - a.statistics.totalInterviews);

    res.status(200).json({
      message: "Pod-wise interview statistics retrieved successfully.",
      podStatistics,
      totalPods: pods.length,
    });
  } catch (error) {
    const errorMessage =
      error instanceof Error ? error.message : "Internal server error";
    res.status(500).json({
      message: "Error retrieving pod interview statistics.",
      error: errorMessage,
    });
  }
};

/**
 * @desc Get comprehensive analytics for admin dashboard
 * @route GET /api/interviews/admin/comprehensive-analytics
 * @access Private (Admin/SuperAdmin only)
 */
export const getComprehensiveAnalytics = async (
  req: Request,
  res: Response
): Promise<void> => {
  try {
    const requester = req.account;

    if (req.role !== "admin" && req.role !== "super-admin" && !requester.isSuperAdmin) {
      res.status(403).json({ message: "Access denied. Admin or Super Admin privileges required." });
      return;
    }

    const podIdParam = req.query.podId as string | undefined;
    let pods: any[] = [];
    let allUserIds: mongoose.Types.ObjectId[] = [];
    let totalLicensesIssued = 0;
    let totalLicensesAssigned = 0;

    if (requester.isSuperAdmin) {
      if (podIdParam && mongoose.Types.ObjectId.isValid(podIdParam)) {
        const pod = await Pod.findById(podIdParam).lean();
        if (!pod) { res.status(404).json({ message: "Pod not found." }); return; }
        pods = [pod];
      } else {
        pods = await Pod.find({ isDeleted: false }).lean();
      }
    } else {
      pods = await Pod.find({
        $or: [{ managedBy: requester._id }, { createdBy: requester._id }],
        isDeleted: false,
      }).lean();
    }

    for (const pod of pods) {
      totalLicensesIssued += pod.totalLicenses || 0;
      totalLicensesAssigned += pod.assignedLicenses || 0;
      const podUserIds = pod.invitedUsers
        .filter((u: any) => u.userId)
        .map((u: any) => {
          const uid = u.userId;
          return uid instanceof mongoose.Types.ObjectId ? uid : new mongoose.Types.ObjectId(uid as string);
        })
        .filter((id: any): id is mongoose.Types.ObjectId => id !== null);
      allUserIds.push(...podUserIds);
    }

    const uniqueUserIds = [...new Set(allUserIds.map(id => id.toString()))].map(id => new mongoose.Types.ObjectId(id));
    const totalUsers = uniqueUserIds.length;

    const users = await User.find({ _id: { $in: uniqueUserIds } }).select("licenses").lean();
    const totalRemainingLicenses = users.reduce((sum, user) => sum + ((user as any).licenses || 0), 0);
    const totalLicensesUtilized = totalLicensesAssigned - totalRemainingLicenses;

    const interviewsCompletedCount = await Interview.countDocuments({ userId: { $in: uniqueUserIds }, status: "completed" });
    const totalInterviewsCount = await Interview.countDocuments({ userId: { $in: uniqueUserIds } });
    const inProgressCount = await Interview.countDocuments({ userId: { $in: uniqueUserIds }, status: { $in: ["started", "in_progress"] } });
    const abandonedCount = await Interview.countDocuments({ userId: { $in: uniqueUserIds }, status: "abandoned" });

    const completedInterviews = await Interview.find({
      userId: { $in: uniqueUserIds }, status: "completed", "report.metrics": { $exists: true, $ne: null },
    }).select("report.metrics userId").lean();

    let totalConfidence = 0, totalKnowledge = 0, totalSkillRelevance = 0, totalFluency = 0, metricsCount = 0;
    for (const interview of completedInterviews) {
      const m = (interview as any).report?.metrics;
      if (m) { metricsCount++; totalConfidence += m.avgConfidence || 0; totalKnowledge += m.avgKnowledge || 0; totalSkillRelevance += m.avgSkillRelevance || 0; totalFluency += m.avgFluency || 0; }
    }

    const round1 = (v: number) => Math.round(v * 10) / 10;
    const avgConfidence = metricsCount > 0 ? round1(totalConfidence / metricsCount) : 0;
    const avgKnowledge = metricsCount > 0 ? round1(totalKnowledge / metricsCount) : 0;
    const avgSkillRelevance = metricsCount > 0 ? round1(totalSkillRelevance / metricsCount) : 0;
    const avgFluency = metricsCount > 0 ? round1(totalFluency / metricsCount) : 0;
    const aggregateTotalScore = metricsCount > 0 ? round1((avgConfidence + avgKnowledge + avgSkillRelevance + avgFluency) / 4) : 0;

    const podBreakdown = await Promise.all(
      pods.map(async (pod) => {
        const podUserIds = pod.invitedUsers.filter((u: any) => u.userId).map((u: any) => {
          const uid = u.userId; return uid instanceof mongoose.Types.ObjectId ? uid : new mongoose.Types.ObjectId(uid as string);
        }).filter((id: any): id is mongoose.Types.ObjectId => id !== null);

        const podUsersData = await User.find({ _id: { $in: podUserIds } }).select("licenses").lean();
        const podRemainingLicenses = podUsersData.reduce((sum, user) => sum + ((user as any).licenses || 0), 0);
        const podAssigned = pod.assignedLicenses || 0;
        const podCompleted = await Interview.countDocuments({ userId: { $in: podUserIds }, status: "completed" });
        const podTotal = await Interview.countDocuments({ userId: { $in: podUserIds } });

        const podCompletedInterviews = await Interview.find({
          userId: { $in: podUserIds }, status: "completed", "report.metrics": { $exists: true, $ne: null },
        }).select("report.metrics").lean();

        let pC = 0, pK = 0, pS = 0, pF = 0, pM = 0;
        for (const iv of podCompletedInterviews) {
          const m = (iv as any).report?.metrics;
          if (m) { pM++; pC += m.avgConfidence || 0; pK += m.avgKnowledge || 0; pS += m.avgSkillRelevance || 0; pF += m.avgFluency || 0; }
        }

        return {
          pod: { _id: pod._id, name: pod.name, type: pod.type, email: pod.associatedEmail || null },
          totalUsers: podUserIds.length, totalLicensesIssued: pod.totalLicenses || 0,
          licensesAssigned: podAssigned, licensesUtilized: Math.max(0, podAssigned - podRemainingLicenses),
          licensesRemaining: podRemainingLicenses, totalInterviews: podTotal, interviewsCompleted: podCompleted,
          scores: {
            avgConfidence: pM > 0 ? round1(pC / pM) : 0, avgKnowledge: pM > 0 ? round1(pK / pM) : 0,
            avgSkillRelevance: pM > 0 ? round1(pS / pM) : 0,
            avgFluency: pM > 0 ? round1(pF / pM) : 0,
            aggregateTotal: pM > 0 ? round1((pC + pK + pS + pF) / (pM * 4)) : 0,
            interviewsWithMetrics: pM,
          },
        };
      })
    );

    res.status(200).json({
      message: "Comprehensive analytics retrieved successfully.",
      analytics: {
        totalUsers, totalPods: pods.length, totalLicensesIssued, totalLicensesAssigned,
        totalLicensesUtilized: Math.max(0, totalLicensesUtilized), totalLicensesRemaining: totalRemainingLicenses,
        totalInterviews: totalInterviewsCount, interviewsCompleted: interviewsCompletedCount,
        interviewsInProgress: inProgressCount, interviewsAbandoned: abandonedCount,
        scores: { aggregateTotal: aggregateTotalScore, avgConfidence, avgKnowledge, avgSkillRelevance, avgFluency, interviewsWithMetrics: metricsCount },
      },
      podBreakdown,
    });
  } catch (error) {
    const errorMessage = error instanceof Error ? error.message : "Internal server error";
    res.status(500).json({ message: "Error retrieving comprehensive analytics.", error: errorMessage });
  }
};

