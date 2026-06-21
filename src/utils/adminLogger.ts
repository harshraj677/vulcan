import { Types } from "mongoose";
import { Admin } from "../models/Admin.js";

/**
 * Appends an audit entry to an admin account's activity log (who did what to
 * this account, and when). Never throws — auditing must not break the action
 * it records. The embedded log is capped to the most recent entries.
 *
 * @param adminId     - the account the event happened TO (the target)
 * @param action      - short verb, e.g. "create" | "activate" | "deactivate" | "permissions_update" | "demote_super"
 * @param message     - human-readable description
 * @param performedBy - the admin who performed it (null for system events)
 */
export const logAdminActivity = async (
  adminId: Types.ObjectId | string,
  action: string,
  message: string,
  performedBy?: Types.ObjectId | string | null
): Promise<void> => {
  try {
    const MAX_ADMIN_LOGS = 200;
    await Admin.findByIdAndUpdate(adminId, {
      $push: {
        activityLogs: {
          $each: [
            {
              action,
              message,
              performedBy: performedBy ?? null,
              timestamp: new Date(),
            },
          ],
          $slice: -MAX_ADMIN_LOGS,
        },
      },
    });
  } catch (err: any) {
    console.error("❌ Failed to log admin activity:", err?.message || err);
  }
};
