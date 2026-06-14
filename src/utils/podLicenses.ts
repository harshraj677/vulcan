import type { Types } from "mongoose";
import { Pod, type IPod } from "../models/Pod.js";

export interface ReserveResult {
  ok: boolean;
  /** Updated pod doc when the reservation succeeded, else null. */
  pod: IPod | null;
  /** Licenses still available at the time of a failed reservation. */
  available: number;
}

/**
 * Atomically reserve `amount` licenses against a pod's pool.
 *
 * Uses a single conditional `findOneAndUpdate` with a `$expr` ceiling guard so
 * two concurrent assignments can never push `assignedLicenses` past
 * `totalLicenses` — the read-modify-write the controllers used previously had a
 * lost-update race. Callers MUST NOT also mutate `pod.assignedLicenses` in
 * memory (a later `pod.save()` would clobber this atomic increment).
 *
 * @param allowOverflow when true (e.g. super admin) the ceiling is not enforced.
 */
export const reservePodLicenses = async (
  podId: Types.ObjectId | string,
  amount: number,
  allowOverflow = false
): Promise<ReserveResult> => {
  // Nothing to reserve — treat as a no-op success.
  if (!amount || amount <= 0) return { ok: true, pod: null, available: 0 };

  const filter: Record<string, any> = { _id: podId };
  if (!allowOverflow) {
    filter.$expr = {
      $lte: [{ $add: ["$assignedLicenses", amount] }, "$totalLicenses"],
    };
  }

  const pod = await Pod.findOneAndUpdate(
    filter,
    { $inc: { assignedLicenses: amount } },
    { new: true }
  );

  if (pod) return { ok: true, pod, available: 0 };

  // Reservation failed (pool exceeded). Re-read to report what was available.
  const current = await Pod.findById(podId).select(
    "totalLicenses assignedLicenses"
  );
  const available = current
    ? Math.max(0, (current.totalLicenses || 0) - (current.assignedLicenses || 0))
    : 0;
  return { ok: false, pod: null, available };
};
