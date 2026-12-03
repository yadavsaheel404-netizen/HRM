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
      verifiedTimestampIso: string;
      entrySource: "manual_super_admin_override" | "manual_hr_override" | "manual_admin_override";
      arrivalStatus: ArrivalStatus;
      minutesLate: number;
      displayArrivalLabel: string;
    }
  | {
      ok: false;
      message: string;
    };

export function validateManualAttendanceInput(args: {
  actorUserId: string;
  actorRoles: readonly string[];
  actorPermissions?: readonly string[];
  targetUserId: string;
  targetIsProtectedSuperAdmin: boolean;
  targetEmploymentStatus: string;
  workDate: string;
  todayIst: string;
  actionType: ManualAttendanceActionType;
  actualTimeHm: string;
  workMode: string;
  officeLocationId: string | null;
  hasActiveOffices: boolean;
  reason: string;
  evidenceRemarks: string;
  confirmedVerified: boolean;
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
    actionType,
    actualTimeHm,
    workMode,
    officeLocationId,
    hasActiveOffices,
    reason,
    evidenceRemarks,
    confirmedVerified,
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
      message: "Forbidden: only authorized HR, Admin, or Super Admin users may record manual attendance.",
    };
  }

  if (targetIsProtectedSuperAdmin && !actorRoles.includes("super_admin")) {
    return {
      ok: false,
      message: "You do not have permission to view or modify this protected account.",
    };
  }

  if (actorUserId === targetUserId) {
    return {
      ok: false,
      message:
        "Self-correction safeguard: HR, Admin, and Super Admin users cannot silently override their own attendance. Submit an Attendance Correction request on /requests for independent approval.",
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
    return { ok: false, message: "Manual attendance cannot be recorded for a future date." };
  }

  if (!confirmedVerified) {
    return {
      ok: false,
      message: "Confirm that the employee's arrival/departure time has been independently verified before saving.",
    };
  }

  if ((reason ?? "").trim().length < 8) {
    return {
      ok: false,
      message: "Provide a clear correction reason (at least 8 characters).",
    };
  }

  if ((evidenceRemarks ?? "").trim().length < 8) {
    return {
      ok: false,
      message: "Provide verification evidence or remarks (at least 8 characters, e.g. security log / Slack timestamp / lead confirmation).",
    };
  }

  if (cycleIsFinalized && !(actorRoles.includes("super_admin") && finalizedOverrideApproved)) {
    return {
      ok: false,
      message:
        "This work date belongs to a finalized 27th–26th attendance cycle. Ordinary overrides are blocked; a Super Admin with explicit finalized-cycle confirmation is required.",
    };
  }

  if (hasFullDayApprovedLeave) {
    return {
      ok: false,
      message:
        "The employee has an approved Full-Day Leave on this date. Cancel or adjust the leave before recording attendance.",
    };
  }

  const allowedModes = new Set(["wfo", "wfh", "hybrid", "client_location", "field_work"]);
  if (!allowedModes.has(workMode)) {
    return { ok: false, message: "Pick a valid work mode." };
  }

  if (
    (actionType === "manual_check_in" || actionType === "correct_check_in") &&
    workMode === "wfo" &&
    hasActiveOffices &&
    !officeLocationId
  ) {
    return { ok: false, message: "Select the verified office location for Work From Office." };
  }

  let verifiedTimestampIso: string;
  try {
    verifiedTimestampIso = buildIstTimestampFromDateAndTime(workDate, actualTimeHm);
  } catch (err) {
    return { ok: false, message: err instanceof Error ? err.message : "Invalid time." };
  }

  if (actionType === "manual_check_in") {
    if (existingCheckInAt) {
      return {
        ok: false,
        message:
          "This employee already has a check-in recorded on this date. Switch to 'Correct Existing Check-In Time' instead of creating a duplicate.",
      };
    }
  } else if (actionType === "correct_check_in") {
    if (!existingCheckInAt) {
      return {
        ok: false,
        message: "No existing check-in was found on this date. Use 'Manual Check-In' instead.",
      };
    }
    if (existingCheckOutAt && new Date(verifiedTimestampIso) >= new Date(existingCheckOutAt)) {
      return {
        ok: false,
        message: "Verified arrival time must be earlier than the recorded check-out time.",
      };
    }
  } else if (actionType === "manual_check_out") {
    if (!existingCheckInAt) {
      return {
        ok: false,
        message: "Record or verify the employee's check-in before adding a manual check-out.",
      };
    }
    if (existingCheckOutAt) {
      return {
        ok: false,
        message: "Check-out is already recorded. Use 'Correct Existing Check-Out Time' instead.",
      };
    }
    if (new Date(verifiedTimestampIso) <= new Date(existingCheckInAt)) {
      return {
        ok: false,
        message: "Verified check-out time must be strictly after the recorded check-in time.",
      };
    }
  } else if (actionType === "correct_check_out") {
    if (!existingCheckInAt || !existingCheckOutAt) {
      return {
        ok: false,
        message: "An existing check-in and check-out are required to correct check-out time.",
      };
    }
    if (new Date(verifiedTimestampIso) <= new Date(existingCheckInAt)) {
      return {
        ok: false,
        message: "Verified check-out time must be strictly after the recorded check-in time.",
      };
    }
  }

  const checkInForPunctuality =
    actionType === "manual_check_in" || actionType === "correct_check_in"
      ? verifiedTimestampIso
      : existingCheckInAt;

  const punctuality = evaluateMorningPunctuality(
    checkInForPunctuality,
    workDate,
    new Date(),
    "none",
    effectiveShiftStartHm,
  );

  return {
    ok: true,
    verifiedTimestampIso,
    entrySource: resolveManualEntrySource(actorRoles),
    arrivalStatus: punctuality.arrivalStatus,
    minutesLate: punctuality.minutesLate,
    displayArrivalLabel: punctuality.displayLabel,
  };
}
