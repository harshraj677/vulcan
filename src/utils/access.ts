import { Types } from "mongoose";
import type { IAdmin } from "../models/Admin.js";
import { Pod, type IPod } from "../models/Pod.js";

/**
 * A requester's effective role on a single pod.
 * - `super`   — platform super admin (full control everywhere)
 * - `owner`   — pod creator or legacy `managedBy` admin
 * - `manager` — team member with write rights
 * - `viewer`  — team member with read-only rights
 */
export type PodRole = "super" | "owner" | "manager" | "viewer";

const WRITE_ROLES: ReadonlySet<PodRole> = new Set<PodRole>([
  "super",
  "owner",
  "manager",
]);

const toId = (value: any): string | null => {
  if (!value) return null;
  if (typeof value === "object" && value._id) return value._id.toString();
  return String(value);
};

/**
 * Resolves the requester's effective role on a pod, or null if they have no
 * direct relationship to it. This is the single source of truth for pod
 * authorization — `hasPodAccess` and `canWritePod` are derived from it so the
 * rules can never drift apart.
 *
 * Note: this is a *direct* check (creator / managedBy / podAdmins). Inherited
 * access through a parent pod is resolved by the async `hasPodAccessDeep`.
 */
export const getPodRole = (
  requester: IAdmin | any,
  pod: IPod | any
): PodRole | null => {
  if (!requester || !requester._id || !pod || !pod.createdBy) return null;

  if (requester.isSuperAdmin) return "super";

  const requesterId = requester._id.toString();

  // Creator or legacy managing admin → owner.
  if (toId(pod.createdBy) === requesterId) return "owner";
  if (pod.managedBy && toId(pod.managedBy) === requesterId) return "owner";

  // Team member → their assigned role.
  if (Array.isArray(pod.podAdmins)) {
    const member = pod.podAdmins.find(
      (pa: any) => pa?.adminId && pa.adminId.toString() === requesterId
    );
    if (member) return (member.role as PodRole) || "manager";
  }

  return null;
};

/**
 * Read gate: true if the requester has *any* direct role on the pod.
 * Signature preserved (sync boolean) for existing call sites.
 */
export const hasPodAccess = (
  requester: IAdmin | any,
  pod: IPod | any
): boolean => getPodRole(requester, pod) !== null;

/**
 * Write gate: true only for roles allowed to mutate the pod (super / owner /
 * manager). Viewers and non-members are rejected. Use this at the top of every
 * mutating controller handler.
 */
export const canWritePod = (
  requester: IAdmin | any,
  pod: IPod | any
): boolean => {
  const role = getPodRole(requester, pod);
  return role !== null && WRITE_ROLES.has(role);
};

/**
 * The single "home" pod for an admin, for the admin dashboard. Resolves from
 * any relationship — legacy managedBy, the new podAdmins[] team membership, or
 * createdBy — not just managedBy (which missed admins assigned via
 * podAssignments). Returns the most-recently-updated match, or null.
 */
export const resolveAdminPodId = async (adminId: any): Promise<string | null> => {
  if (!adminId) return null;
  const pod = await Pod.findOne({
    isDeleted: false,
    $or: [
      { managedBy: adminId },
      { podAdmins: { $elemMatch: { adminId } } },
      { createdBy: adminId },
    ],
  })
    .select("_id")
    .sort({ updatedAt: -1 })
    .lean();
  return pod ? String(pod._id) : null;
};

/**
 * The set of pod ids a requester may WRITE to (owner/manager/creator/legacy
 * managedBy), for scoping bulk operations. Returns `null` for a super admin
 * (meaning "no restriction — all pods"). Use as:
 *   const writable = await writablePodIdsFor(req.account);
 *   const scope = writable === null ? {} : { podId: { $in: writable } };
 */
export const writablePodIdsFor = async (
  requester: IAdmin | any
): Promise<string[] | null> => {
  if (!requester || !requester._id) return [];
  if (requester.isSuperAdmin) return null;
  const id = requester._id;
  const pods = await Pod.find({
    isDeleted: false,
    $or: [
      { createdBy: id },
      { managedBy: id },
      {
        podAdmins: {
          $elemMatch: { adminId: id, role: { $in: ["owner", "manager"] } },
        },
      },
    ],
  })
    .select("_id")
    .lean();
  return pods.map((p) => String(p._id));
};

/**
 * True if a pod is operationally suspended (isActive === false). A null/absent
 * podId means the access isn't pod-scoped (public/subscription test) and is
 * therefore never pod-suspended. Walks up the parent chain: suspending a parent
 * pod cascades to its descendants, so a child of a suspended pod is also held.
 *
 * This is the single source of truth for student-side suspension enforcement —
 * call it on every student access path (list, start, resume, save, submit) so
 * suspension can't be bypassed by hitting a deeper endpoint directly.
 */
export const isPodSuspended = async (podId: any): Promise<boolean> => {
  if (!podId) return false;

  const seen = new Set<string>();
  let currentId: any = podId;
  let depth = 0;

  while (currentId && depth < 20) {
    const pid = currentId.toString();
    if (seen.has(pid)) break;
    seen.add(pid);

    const pod = await Pod.findById(pid)
      .select("isActive parentPodId")
      .lean();
    if (!pod) break;
    if ((pod as any).isActive === false) return true;

    currentId = (pod as any).parentPodId;
    depth++;
  }

  return false;
};

/**
 * Read gate with nested-pod inheritance: an admin of a parent pod inherits read
 * access to its descendants. Walks up the `parentPodId` chain (bounded, with a
 * visited set to defend against cycles). Use on single-pod read paths where
 * inheritance matters (e.g. viewing a child pod / its hierarchy).
 *
 * Replaces the previous broken inline check
 * (`requester._id === pod.parentPodId`), which compared an admin id to a pod id
 * and was therefore always false.
 */
export const hasPodAccessDeep = async (
  requester: IAdmin | any,
  pod: IPod | any
): Promise<boolean> => {
  if (hasPodAccess(requester, pod)) return true;

  const seen = new Set<string>([toId(pod._id) ?? ""]);
  let parentId: any = pod.parentPodId;
  let depth = 0;

  while (parentId && depth < 20) {
    const pid = parentId.toString();
    if (seen.has(pid)) break;
    seen.add(pid);

    const parent = await Pod.findById(pid).select(
      "createdBy managedBy podAdmins parentPodId"
    );
    if (!parent) break;
    if (hasPodAccess(requester, parent)) return true;

    parentId = (parent as any).parentPodId;
    depth++;
  }

  return false;
};
