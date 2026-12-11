/**
 * The AI School HRM — Pure Manual Attendance Override & Verification Domain Engine.
 *
 * Enforces:
 *  - strict role authorization (HR, Admin, Super Admin ONLY — never Founder/Manager/Lead/Employee)
 *  - separation of Verified Actual Arrival Time vs Administrative Correction Timestamp
 *  - On Time / Late calculation using the effective approved shift policy (never blindly On Time)
 *  - segregation-of-duties safeguard (no silent self-correction)
 *  - 27th–26th finalized payroll cycle protection
 *  - approved leave / check-out ordering validation
 */

import { evaluateMorningPunctuality, type ArrivalStatus } from "./attendance-monitoring";

export type AttendanceEntrySource =
  | "geofence_verified"
  | "wfh_authorized"
  | "manual_hr_override"
  | "manual_admin_override"
  | "manual_super_admin_override"
  | "approved_attendance_correction"
  | "import";

export const ENTRY_SOURCE_LABELS: Record<AttendanceEntrySource, string> = {
  geofence_verified: "Geofence Verified",
  wfh_authorized: "WFH Authorized",
  manual_hr_override: "Manual HR Override",
  manual_admin_override: "Manual Admin Override",
  manual_super_admin_override: "Manual Super Admin Override",
  approved_attendance_correction: "Approved Attendance Correction",
  import: "Imported Record",
};

export type ManualAttendanceActionType =
  | "manual_check_in"
  | "correct_check_in"
  | "manual_check_out"
  | "correct_check_out";

export type ManualAttendanceActionInput = ManualAttendanceActionType | "auto";

export const MANUAL_ACTION_LABELS: Record<ManualAttendanceActionType, string> = {
  manual_check_in: "Manual Check-In (New Record)",
  correct_check_in: "Correct Existing Check-In Time",
  manual_check_out: "Manual Check-Out",
  correct_check_out: "Correct Existing Check-Out Time",
};

export function isManualOverrideSource(source?: string | null): boolean {
  return (
    source === "manual_hr_override" ||
    source === "manual_admin_override" ||
    source === "manual_super_admin_override" ||
    source === "approved_attendance_correction"
  );
}

export function formatEntrySourceLabel(source?: string | null): string {
  if (!source) return "Geofence Verified";
  return (
    (ENTRY_SOURCE_LABELS as Record<string, string>)[source] ??
    source.replace(/_/g, " ")
  );
}

/**
 * Only authorized HR, Admin, and Super Admin roles may create or edit manual attendance records.
 * Founder remains read-only oversight; Manager, Lead, and Employee have zero manual override access.
 */
export function canManageManualAttendance(
  actorRoles: readonly string[],
  actorPermissions: readonly string[] = [],
): boolean {
  const hasPrivilegedRole = actorRoles.some(
    (r) => r === "super_admin" || r === "admin" || r === "hr",
  );
  if (!hasPrivilegedRole) return false;
  if (actorPermissions.length === 0) return true;
  return (
    actorPermissions.includes("attendance:update:all") ||
    actorRoles.includes("super_admin")
  );
}

export function resolveManualEntrySource(
  actorRoles: readonly string[],
): "manual_super_admin_override" | "manual_hr_override" | "manual_admin_override" {
  if (actorRoles.includes("super_admin")) return "manual_super_admin_override";
  if (actorRoles.includes("hr")) return "manual_hr_override";
  return "manual_admin_override";
}

export function buildIstTimestampFromDateAndTime(workDate: string, timeHm: string): string {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(workDate)) {
    throw new Error("Enter a valid work date (YYYY-MM-DD).");
  }
  const match = /^([01]\d|2[0-3]):([0-5]\d)(?::([0-5]\d))?$/.exec((timeHm ?? "").trim());
  if (!match) {
    throw new Error("Enter a valid 24-hour IST time (HH:MM).");
  }
  const hh = match[1];
  const mm = match[2];
  const ss = match[3] ?? "00";
  const iso = `${workDate}T${hh}:${mm}:${ss}+05:30`;
  const parsed = new Date(iso);
  if (Number.isNaN(parsed.getTime())) {
    throw new Error("The supplied date and time could not be converted to IST.");
  }
  return parsed.toISOString();
}

export type ManualAttendanceValidationResult =
  | {
      ok: true;
      resolvedActionType: ManualAttendanceActionType;
      verifiedTimestampIso: string;
      entrySource: "manual_super_admin_override" | "manual_hr_override" | "manual_admin_override";
      arrivalStatus: ArrivalStatus;
      minutesLate: number;
      displayArrivalLabel: string;
      auditReason: string;
      auditEvidence: string;
    }
  | {
      ok: false;
      requiresOverwriteConfirm?: boolean;
      message: string;
    };

/** Collapses duplicate employee entries in a bulk batch cleanly while preserving order. */
export function deduplicateBulkEntries<T extends { targetUserId: string }>(
  entries: readonly T[],
): T[] {
  const byUser = new Map<string, T>();
  for (const item of entries) {
    if (!item.targetUserId) continue;
    byUser.set(item.targetUserId, item);
  }
  return [...byUser.values()];
}

export function validateManualAttendanceInput(args: {
  actorUserId: string;
  actorRoles: readonly string[];
  actorPermissions?: readonly string[];
  targetUserId: string;
  targetIsProtectedSuperAdmin: boolean;
  targetEmploymentStatus: string;
  workDate: string;
  todayIst: string;
  actionType?: ManualAttendanceActionInput;
  actualTimeHm: string;
  workMode?: string;
  officeLocationId?: string | null;
  hasActiveOffices?: boolean;
  reason?: string | null;
  evidenceRemarks?: string | null;
  confirmedVerified?: boolean;
  confirmOverwrite?: boolean;
  existingCheckInAt: string | null;
  existingCheckOutAt: string | null;
  hasFullDayApprovedLeave: boolean;
  effectiveShiftStartHm: string;
  cycleIsFinalized: boolean;
  finalizedOverrideApproved?: boolean;
}): ManualAttendanceValidationResult {
  const {
    actorUserId,
    actorRoles,
    actorPermissions = [],
    targetUserId,
    targetIsProtectedSuperAdmin,
    targetEmploymentStatus,
    workDate,
    todayIst,
    actionType = "auto",
    actualTimeHm,
    workMode = "wfo",
    reason = "",
    evidenceRemarks = "",
    confirmOverwrite = false,
    existingCheckInAt,
    existingCheckOutAt,
    hasFullDayApprovedLeave,
    effectiveShiftStartHm,
    cycleIsFinalized,
    finalizedOverrideApproved = false,
  } = args;

  if (!canManageManualAttendance(actorRoles, actorPermissions)) {
    return {
      ok: false,
      message: "Forbidden: only authorized HR, Admin, or Super Admin users may mark attendance.",
    };
  }

  if (targetIsProtectedSuperAdmin && !actorRoles.includes("super_admin")) {
    return {
      ok: false,
      message: "Employee profile not found.",
    };
  }

  if (actorUserId === targetUserId) {
    return {
      ok: false,
      message:
        "Self-correction safeguard: HR, Admin, and Super Admin users cannot silently mark or change their own attendance. Submit a request on /requests.",
    };
  }

  if (targetEmploymentStatus !== "active") {
    return {
      ok: false,
      message: "Manual attendance is only available for active workforce members.",
    };
  }

  if (!/^\d{4}-\d{2}-\d{2}$/.test(workDate)) {
    return { ok: false, message: "Select a valid attendance date." };
  }

  if (workDate > todayIst) {
    return { ok: false, message: "Attendance cannot be marked for a future date." };
  }

  if (cycleIsFinalized && !(actorRoles.includes("super_admin") && finalizedOverrideApproved)) {
    return {
      ok: false,
      message:
        "This attendance date belongs to a finalized 27th–26th payroll cycle and is locked.",
    };
  }

  const trimmedReason = (reason ?? "").trim();
  if (cycleIsFinalized && trimmedReason.length < 6) {
    return {
      ok: false,
      message: "Provide a short note (at least 6 characters) for finalized payroll period adjustments.",
    };
  }

  if (hasFullDayApprovedLeave) {
    return {
      ok: false,
      message:
        "This employee has an approved Full-Day Leave on this date. Withdraw the leave before marking attendance.",
    };
  }

  const allowedModes = new Set(["wfo", "wfh", "hybrid", "client_location", "field_work"]);
  if (!allowedModes.has(workMode)) {
    return { ok: false, message: "Pick a valid work mode." };
  }

  let resolvedActionType: ManualAttendanceActionType;
  if (actionType === "auto") {
    if (existingCheckInAt && !confirmOverwrite) {
      return {
        ok: false,
        requiresOverwriteConfirm: true,
        message: "An arrival time is already recorded for this date. Confirm updating it.",
      };
    }
    resolvedActionType = existingCheckInAt ? "correct_check_in" : "manual_check_in";
  } else {
    resolvedActionType = actionType;
  }

  let verifiedTimestampIso: string;
  try {
    verifiedTimestampIso = buildIstTimestampFromDateAndTime(workDate, actualTimeHm);
  } catch (err) {
    return { ok: false, message: err instanceof Error ? err.message : "Invalid time." };
  }

  if (resolvedActionType === "manual_check_in") {
    if (existingCheckInAt) {
      return {
        ok: false,
        requiresOverwriteConfirm: true,
        message: "This employee already has a check-in recorded on this date.",
      };
    }
  } else if (resolvedActionType === "correct_check_in") {
    if (!existingCheckInAt) {
      return {
        ok: false,
        message: "No existing check-in was found on this date.",
      };
    }
    if (existingCheckOutAt && new Date(verifiedTimestampIso) >= new Date(existingCheckOutAt)) {
      return {
        ok: false,
        message: "Arrival time must be earlier than the recorded check-out time.",
      };
    }
  } else if (resolvedActionType === "manual_check_out") {
    if (!existingCheckInAt) {
      return {
        ok: false,
        message: "Record the employee's arrival time before adding a check-out time.",
      };
    }
    if (existingCheckOutAt) {
      return {
        ok: false,
        requiresOverwriteConfirm: true,
        message: "A check-out time is already recorded on this date.",
      };
    }
    if (new Date(verifiedTimestampIso) <= new Date(existingCheckInAt)) {
      return {
        ok: false,
        message: "Check-out time must be strictly after the recorded arrival time.",
      };
    }
  } else if (resolvedActionType === "correct_check_out") {
    if (!existingCheckInAt || !existingCheckOutAt) {
      return {
        ok: false,
        message: "Both check-in and check-out are required to update check-out time.",
      };
    }
    if (new Date(verifiedTimestampIso) <= new Date(existingCheckInAt)) {
      return {
        ok: false,
        message: "Check-out time must be strictly after the recorded arrival time.",
      };
    }
  }

  const checkInForPunctuality =
    resolvedActionType === "manual_check_in" || resolvedActionType === "correct_check_in"
      ? verifiedTimestampIso
      : existingCheckInAt;

  const punctuality = evaluateMorningPunctuality(
    checkInForPunctuality,
    workDate,
    new Date(),
    "none",
    effectiveShiftStartHm,
  );

  const isSuperAdmin = actorRoles.includes("super_admin");
  const defaultReason = isSuperAdmin
    ? resolvedActionType === "manual_check_in"
      ? "Attendance updated"
      : resolvedActionType === "correct_check_in"
        ? "Arrival time updated"
        : "Departure time updated"
    : resolvedActionType === "manual_check_in"
      ? "Attendance marked by administrator"
      : resolvedActionType === "correct_check_in"
        ? "Arrival time updated by administrator"
        : "Departure time updated by administrator";

  return {
    ok: true,
    resolvedActionType,
    verifiedTimestampIso,
    entrySource: resolveManualEntrySource(actorRoles),
    arrivalStatus: punctuality.arrivalStatus,
    minutesLate: punctuality.minutesLate,
    displayArrivalLabel: punctuality.displayLabel,
    auditReason: trimmedReason || defaultReason,
    auditEvidence: (evidenceRemarks ?? "").trim() || "Recorded via Mark Attendance",
  };
}
