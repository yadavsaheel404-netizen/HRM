/**
 * Pure Domain Rules, HR Review Gates & Non-Destructive Attendance Reconciliation
 * for Approved Leave / WFH Withdrawal Requests.
 *
 * Design guarantees:
 *  - Employees CANNOT directly mark an approved request as withdrawn or alter attendance history.
 *  - Employee-initiated withdrawal ALWAYS enters `pending_hr_review` for HR / Admin / Super Admin decision.
 *  - No self-approval: even HR / Admin / Super Admin cannot approve their own withdrawal request.
 *  - Approval history (`request_approvals`, `decided_at`) is NEVER deleted or overwritten.
 *  - Recorded attendance timestamps (`check_in_at`, `check_out_at`, `work_mode_segments`) are NEVER deleted.
 *  - Founder remains strictly read-only.
 *  - Non-Super-Admin roles cannot view or review protected Super Admin accounts.
 *  - Finalized 27th–26th payroll/attendance cycles are locked unless a Super Admin explicitly confirms.
 */

import { enumerateIsoDates, getAttendanceCycleForDate } from "@/lib/calendar/company-calendar";
import { normalizeDurationType } from "./half-day";

export type WithdrawalReviewStatus = "none" | "pending_hr_review" | "approved" | "rejected";

export type WithdrawalEligibilityResult = {
  allowed: boolean;
  requiresFinalizedOverride: boolean;
  reason: string | null;
};

export type WithdrawalActionValidationResult =
  | {
      ok: true;
      trimmedReason: string;
      requiresFinalizedOverride: boolean;
      affectedDates: string[];
    }
  | {
      ok: false;
      message: string;
    };

export type AttendanceDaySnapshotForWithdrawal = {
  id: string;
  work_date: string;
  exception_type: string;
  check_in_at: string | null;
  check_out_at: string | null;
  work_mode: string | null;
};

export type AttendanceWithdrawalReconciliation = {
  dayId: string;
  workDate: string;
  action: "clear_leave_exception" | "recompute_required_minutes" | "preserve_existing";
  preservedCheckInAt: string | null;
  preservedCheckOutAt: string | null;
  nextExceptionType?: "none";
  nextExceptionNote?: string;
};

export const MIN_WITHDRAWAL_REASON_LENGTH = 6;

export function normalizeWithdrawalStatus(value: unknown): WithdrawalReviewStatus {
  if (
    value === "pending_hr_review" ||
    value === "approved" ||
    value === "rejected"
  ) {
    return value;
  }
  return "none";
}

function isHrWithdrawalReviewer(
  actorRoles: readonly string[],
  actorPermissions: readonly string[] = [],
): boolean {
  if (actorRoles.includes("founder")) return false;
  return (
    actorRoles.some((r) => r === "hr" || r === "admin" || r === "super_admin") ||
    actorPermissions.includes("requests:approve:hr")
  );
}

function hasAnyFinalizedCycle(
  startDate: string,
  endDate: string,
  finalizedCycleKeys: ReadonlySet<string>,
): boolean {
  if (finalizedCycleKeys.size === 0) return false;
  return enumerateIsoDates(startDate, endDate).some((d) =>
    finalizedCycleKeys.has(getAttendanceCycleForDate(d).key),
  );
}

/**
 * Checks whether an employee can submit an HR-reviewed withdrawal request for their
 * own already-approved Leave or WFH request (future, current-day, historical, or half-day).
 */
export function canActorRequestWithdrawal(args: {
  actorUserId: string;
  actorRoles: readonly string[];
  actorPermissions?: readonly string[];
  requestUserId: string;
  requestStatus: string;
  requestType: string;
  withdrawalStatus?: string | null;
  startDate: string;
  endDate: string;
  finalizedCycleKeys?: ReadonlySet<string>;
}): WithdrawalEligibilityResult {
  const {
    actorUserId,
    actorRoles,
    actorPermissions = [],
    requestUserId,
    requestStatus,
    requestType,
    withdrawalStatus = "none",
    startDate,
    endDate,
    finalizedCycleKeys = new Set<string>(),
  } = args;

  if (!actorUserId || actorUserId !== requestUserId) {
    return {
      allowed: false,
      requiresFinalizedOverride: false,
      reason: "Only the requester may submit an employee withdrawal request here.",
    };
  }

  if (actorRoles.includes("founder")) {
    return {
      allowed: false,
      requiresFinalizedOverride: false,
      reason: "Founder accounts have read-only oversight.",
    };
  }

  if (actorPermissions.length > 0 && !actorPermissions.includes("requests:submit:self")) {
    return {
      allowed: false,
      requiresFinalizedOverride: false,
      reason: "Your account does not have permission to request withdrawals.",
    };
  }

  if (requestStatus !== "approved") {
    return {
      allowed: false,
      requiresFinalizedOverride: false,
      reason: "Only approved requests require an HR withdrawal request (cancel pending requests directly).",
    };
  }

  if (requestType !== "leave" && requestType !== "wfh") {
    return {
      allowed: false,
      requiresFinalizedOverride: false,
      reason:
        "Approved attendance correction requests cannot be withdrawn. Contact HR for Manual Attendance correction.",
    };
  }

  const wStatus = normalizeWithdrawalStatus(withdrawalStatus);
  if (wStatus === "pending_hr_review") {
    return {
      allowed: false,
      requiresFinalizedOverride: false,
      reason: "A withdrawal request is already pending HR review.",
    };
  }

  if (hasAnyFinalizedCycle(startDate, endDate, finalizedCycleKeys)) {
    return {
      allowed: false,
      requiresFinalizedOverride: true,
      reason:
        "This request belongs to a finalized 27th–26th attendance cycle and cannot be withdrawn without Super Admin intervention.",
    };
  }

  return { allowed: true, requiresFinalizedOverride: false, reason: null };
}

export function evaluateRequestWithdrawalSubmission(args: {
  actorUserId: string;
  actorRoles: readonly string[];
  actorPermissions?: readonly string[];
  requestUserId: string;
  requestStatus: string;
  requestType: string;
  withdrawalStatus?: string | null;
  startDate: string;
  endDate: string;
  reason: string;
  finalizedCycleKeys?: ReadonlySet<string>;
}): WithdrawalActionValidationResult {
  const elig = canActorRequestWithdrawal(args);
  if (!elig.allowed) {
    return { ok: false, message: elig.reason ?? "Unable to request withdrawal." };
  }
  const trimmedReason = (args.reason ?? "").trim();
  if (trimmedReason.length < MIN_WITHDRAWAL_REASON_LENGTH) {
    return {
      ok: false,
      message: `Provide a withdrawal reason (at least ${MIN_WITHDRAWAL_REASON_LENGTH} characters).`,
    };
  }
  return {
    ok: true,
    trimmedReason,
    requiresFinalizedOverride: false,
    affectedDates: enumerateIsoDates(args.startDate, args.endDate),
  };
}

/**
 * Checks whether an authorized HR, Admin, or Super Admin reviewer (never the requester themselves!)
 * can approve or reject an employee's pending withdrawal request.
 */
export function canActorReviewWithdrawal(args: {
  actorUserId: string;
  actorRoles: readonly string[];
  actorPermissions?: readonly string[];
  requestUserId: string;
  requestStatus: string;
  requestType: string;
  withdrawalStatus?: string | null;
  startDate: string;
  endDate: string;
  targetIsProtectedSuperAdmin?: boolean;
  finalizedCycleKeys?: ReadonlySet<string>;
}): WithdrawalEligibilityResult {
  const {
    actorUserId,
    actorRoles,
    actorPermissions = [],
    requestUserId,
    requestStatus,
    requestType,
    withdrawalStatus = "none",
    startDate,
    endDate,
    targetIsProtectedSuperAdmin = false,
    finalizedCycleKeys = new Set<string>(),
  } = args;

  if (requestStatus !== "approved") {
    return {
      allowed: false,
      requiresFinalizedOverride: false,
      reason: "This request is no longer in approved state.",
    };
  }

  if (normalizeWithdrawalStatus(withdrawalStatus) !== "pending_hr_review") {
    return {
      allowed: false,
      requiresFinalizedOverride: false,
      reason: "No pending HR withdrawal review exists on this request.",
    };
  }

  if (requestType !== "leave" && requestType !== "wfh") {
    return {
      allowed: false,
      requiresFinalizedOverride: false,
      reason: "Only Leave and WFH withdrawal requests are supported.",
    };
  }

  if (actorRoles.includes("founder")) {
    return {
      allowed: false,
      requiresFinalizedOverride: false,
      reason: "Founder accounts have read-only oversight.",
    };
  }

  if (!actorUserId || actorUserId === requestUserId) {
    return {
      allowed: false,
      requiresFinalizedOverride: false,
      reason: "You cannot review or approve your own withdrawal request.",
    };
  }

  if (targetIsProtectedSuperAdmin && !actorRoles.includes("super_admin")) {
    return {
      allowed: false,
      requiresFinalizedOverride: false,
      reason: "You do not have permission to view or review this protected account.",
    };
  }

  if (!isHrWithdrawalReviewer(actorRoles, actorPermissions)) {
    return {
      allowed: false,
      requiresFinalizedOverride: false,
      reason: "Only authorized HR, Admin, or Super Admin reviewers may decide withdrawal requests.",
    };
  }

  const inFinalized = hasAnyFinalizedCycle(startDate, endDate, finalizedCycleKeys);
  if (inFinalized && !actorRoles.includes("super_admin")) {
    return {
      allowed: false,
      requiresFinalizedOverride: true,
      reason:
        "This withdrawal touches a finalized 27th–26th attendance cycle. Only a Super Admin may review an approved adjustment in a closed cycle.",
    };
  }

  return {
    allowed: true,
    requiresFinalizedOverride: inFinalized,
    reason: null,
  };
}

export function evaluateWithdrawalReviewDecision(args: {
  actorUserId: string;
  actorRoles: readonly string[];
  actorPermissions?: readonly string[];
  requestUserId: string;
  requestStatus: string;
  requestType: string;
  withdrawalStatus?: string | null;
  startDate: string;
  endDate: string;
  decision: "approved" | "rejected";
  note?: string | null;
  finalizedOverrideApproved?: boolean;
  targetIsProtectedSuperAdmin?: boolean;
  finalizedCycleKeys?: ReadonlySet<string>;
}): WithdrawalActionValidationResult {
  const elig = canActorReviewWithdrawal(args);
  if (!elig.allowed) {
    return { ok: false, message: elig.reason ?? "You are not authorized to review this withdrawal." };
  }

  const trimmedNote = (args.note ?? "").trim();
  if (args.decision === "rejected" && trimmedNote.length < MIN_WITHDRAWAL_REASON_LENGTH) {
    return {
      ok: false,
      message: `Provide a review note explaining the rejection (at least ${MIN_WITHDRAWAL_REASON_LENGTH} characters).`,
    };
  }

  if (args.decision === "approved" && elig.requiresFinalizedOverride && !args.finalizedOverrideApproved) {
    return {
      ok: false,
      message:
        "This withdrawal touches a finalized 27th–26th attendance cycle. Confirm the Super Admin finalized-cycle override before approving.",
    };
  }

  return {
    ok: true,
    trimmedReason: trimmedNote,
    requiresFinalizedOverride: elig.requiresFinalizedOverride,
    affectedDates: enumerateIsoDates(args.startDate, args.endDate),
  };
}

/**
 * Checks whether HR / Admin / Super Admin may directly withdraw ANOTHER employee's
 * approved Leave/WFH request (never their own — no self-approval shortcut).
 */
export function canActorDirectlyWithdraw(args: {
  actorUserId: string;
  actorRoles: readonly string[];
  actorPermissions?: readonly string[];
  requestUserId: string;
  requestStatus: string;
  requestType: string;
  startDate: string;
  endDate: string;
  targetIsProtectedSuperAdmin?: boolean;
  finalizedCycleKeys?: ReadonlySet<string>;
}): WithdrawalEligibilityResult {
  const {
    actorUserId,
    actorRoles,
    actorPermissions = [],
    requestUserId,
    requestStatus,
    requestType,
    startDate,
    endDate,
    targetIsProtectedSuperAdmin = false,
    finalizedCycleKeys = new Set<string>(),
  } = args;

  if (requestStatus !== "approved") {
    return {
      allowed: false,
      requiresFinalizedOverride: false,
      reason: "Only approved requests can be directly withdrawn.",
    };
  }

  if (requestType !== "leave" && requestType !== "wfh") {
    return {
      allowed: false,
      requiresFinalizedOverride: false,
      reason:
        "Approved attendance correction requests cannot be withdrawn. Use Manual Attendance if an adjustment is needed.",
    };
  }

  if (actorRoles.includes("founder")) {
    return {
      allowed: false,
      requiresFinalizedOverride: false,
      reason: "Founder accounts have read-only oversight.",
    };
  }

  if (!actorUserId || actorUserId === requestUserId) {
    return {
      allowed: false,
      requiresFinalizedOverride: false,
      reason: "Use Request Withdrawal so another HR reviewer can independently approve withdrawing your own request.",
    };
  }

  if (targetIsProtectedSuperAdmin && !actorRoles.includes("super_admin")) {
    return {
      allowed: false,
      requiresFinalizedOverride: false,
      reason: "You do not have permission to view or modify this protected account.",
    };
  }

  if (!isHrWithdrawalReviewer(actorRoles, actorPermissions)) {
    return {
      allowed: false,
      requiresFinalizedOverride: false,
      reason: "Only HR, Admin, or Super Admin can directly withdraw another employee's approved request.",
    };
  }

  const inFinalized = hasAnyFinalizedCycle(startDate, endDate, finalizedCycleKeys);
  if (inFinalized && !actorRoles.includes("super_admin")) {
    return {
      allowed: false,
      requiresFinalizedOverride: true,
      reason:
        "This request touches a finalized 27th–26th attendance cycle. Only a Super Admin with explicit confirmation may withdraw it.",
    };
  }

  return {
    allowed: true,
    requiresFinalizedOverride: inFinalized,
    reason: null,
  };
}

export function evaluateDirectAdminWithdrawal(args: {
  actorUserId: string;
  actorRoles: readonly string[];
  actorPermissions?: readonly string[];
  requestUserId: string;
  requestStatus: string;
  requestType: string;
  startDate: string;
  endDate: string;
  reason: string;
  finalizedOverrideApproved?: boolean;
  targetIsProtectedSuperAdmin?: boolean;
  finalizedCycleKeys?: ReadonlySet<string>;
}): WithdrawalActionValidationResult {
  const elig = canActorDirectlyWithdraw(args);
  if (!elig.allowed) {
    return { ok: false, message: elig.reason ?? "Not authorized for direct withdrawal." };
  }
  const trimmedReason = (args.reason ?? "").trim();
  if (trimmedReason.length < MIN_WITHDRAWAL_REASON_LENGTH) {
    return {
      ok: false,
      message: `Provide a withdrawal reason (at least ${MIN_WITHDRAWAL_REASON_LENGTH} characters).`,
    };
  }
  if (elig.requiresFinalizedOverride && !args.finalizedOverrideApproved) {
    return {
      ok: false,
      message:
        "This request touches a finalized 27th–26th attendance cycle. Confirm the Super Admin finalized-cycle override before withdrawing.",
    };
  }
  return {
    ok: true,
    trimmedReason,
    requiresFinalizedOverride: elig.requiresFinalizedOverride,
    affectedDates: enumerateIsoDates(args.startDate, args.endDate),
  };
}

/**
 * Produces a non-destructive attendance reconciliation plan when an HR-approved withdrawal
 * transitions a request to `status = 'withdrawn'`. Existing timestamps are NEVER deleted.
 */
export function planAttendanceReconciliationOnWithdrawal(args: {
  requestType: string;
  durationType: string | null | undefined;
  startDate: string;
  endDate: string;
  withdrawalReason: string;
  existingDays: readonly AttendanceDaySnapshotForWithdrawal[];
}): AttendanceWithdrawalReconciliation[] {
  const { requestType, durationType, startDate, endDate, withdrawalReason, existingDays } = args;
  const dur = normalizeDurationType(durationType);
  const noteText = `Approved leave withdrawn: ${withdrawalReason.trim()}`;

  return existingDays
    .filter((day) => day.work_date >= startDate && day.work_date <= endDate)
    .map((day) => {
      if (requestType === "leave" && dur === "full_day" && day.exception_type === "leave") {
        return {
          dayId: day.id,
          workDate: day.work_date,
          action: "clear_leave_exception" as const,
          preservedCheckInAt: day.check_in_at,
          preservedCheckOutAt: day.check_out_at,
          nextExceptionType: "none" as const,
          nextExceptionNote: noteText,
        };
      }

      if (requestType === "leave" && dur === "half_day" && day.work_date === startDate) {
        return {
          dayId: day.id,
          workDate: day.work_date,
          action: "recompute_required_minutes" as const,
          preservedCheckInAt: day.check_in_at,
          preservedCheckOutAt: day.check_out_at,
        };
      }

      return {
        dayId: day.id,
        workDate: day.work_date,
        action: "preserve_existing" as const,
        preservedCheckInAt: day.check_in_at,
        preservedCheckOutAt: day.check_out_at,
      };
    });
}
