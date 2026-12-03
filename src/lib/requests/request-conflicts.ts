import {
  DEFAULT_CALENDAR_SETTINGS,
  enumerateIsoDates,
  getAttendanceCycleForDate,
  resolveCalendarDay,
  type CalendarOverrideRecord,
  type CalendarSettings,
} from "@/lib/calendar/company-calendar";
import {
  formatHalfDaySessionShort,
  formatRequestDurationLabel,
  normalizeDurationType,
  normalizeHalfDaySession,
  type HalfDaySession,
  type RequestDurationRecordLike,
  type RequestDurationType,
} from "./half-day";

export type RequestConflictCandidate = {
  requestType: string;
  durationType: RequestDurationType;
  halfDaySession: HalfDaySession | null;
  startDate: string;
  endDate: string;
};

/**
 * Validates new leave / WFH request against:
 *  - single-day constraint for half-day requests
 *  - holidays & weekly offs (single-day / all-off range)
 *  - finalized 27th–26th attendance cycles
 *  - incompatible pending / approved overlapping requests (while permitting First Half WFH + Second Half Leave)
 */
export function validateRequestSubmissionConflict(args: {
  candidate: RequestConflictCandidate;
  existingRequests: readonly RequestDurationRecordLike[];
  calendarSettings?: CalendarSettings;
  calendarOverrides?: readonly CalendarOverrideRecord[];
  employeeDepartmentId?: string | null;
  employeeWorkType?: string | null;
  finalizedCycleKeys?: ReadonlySet<string>;
}): { ok: true } | { ok: false; message: string } {
  const {
    candidate,
    existingRequests,
    calendarSettings = DEFAULT_CALENDAR_SETTINGS,
    calendarOverrides = [],
    employeeDepartmentId = null,
    employeeWorkType = null,
    finalizedCycleKeys = new Set<string>(),
  } = args;

  const { requestType, durationType, halfDaySession, startDate, endDate } = candidate;

  if (durationType === "half_day") {
    if (requestType !== "leave" && requestType !== "wfh") {
      return { ok: false, message: "Half-Day requests are only supported for Leave and Work From Home." };
    }
    if (startDate !== endDate) {
      return { ok: false, message: "Half-Day Leave or Half-Day WFH must target a single work date." };
    }
    if (!halfDaySession) {
      return { ok: false, message: "Select First Half or Second Half for a Half-Day request." };
    }
  } else if (halfDaySession !== null) {
    return { ok: false, message: "Full-Day requests cannot specify a half-day session." };
  }

  if (requestType !== "leave" && requestType !== "wfh") {
    return { ok: true };
  }

  const dates = enumerateIsoDates(startDate, endDate);
  if (dates.length === 0) {
    return { ok: false, message: "Pick a valid date range." };
  }

  // 1. Finalized cycle check
  for (const d of dates) {
    const cycleKey = getAttendanceCycleForDate(d).key;
    if (finalizedCycleKeys.has(cycleKey)) {
      return {
        ok: false,
        message: `Attendance cycle ${cycleKey} (containing ${d}) is already finalized and locked.`,
      };
    }
  }

  // 2. Non-working / holiday calendar checks
  let workingDayCount = 0;
  for (const d of dates) {
    const resolved = resolveCalendarDay(
      d,
      calendarOverrides,
      { departmentId: employeeDepartmentId, workType: employeeWorkType },
      calendarSettings.defaultWorkingWeekdays,
    );
    if (resolved.effectiveKind === "working_day") {
      workingDayCount += 1;
    } else if (dates.length === 1) {
      const kindLabel = resolved.effectiveKind === "holiday" ? "holiday" : "weekly off";
      return {
        ok: false,
        message: `${d} is a scheduled ${kindLabel}${resolved.label ? ` (${resolved.label})` : ""}. Half-day or full-day ${requestType.toUpperCase()} requests cannot be submitted on non-working days.`,
      };
    }
  }
  if (workingDayCount === 0) {
    return {
      ok: false,
      message: "Every date in the selected range is a company holiday or weekly off.",
    };
  }

  // 3. Overlapping active request checks
  const relevantExisting = existingRequests.filter(
    (r) =>
      (r.status === "pending" || r.status === "approved") &&
      (r.request_type === "leave" || r.request_type === "wfh") &&
      r.start_date &&
      r.end_date,
  );

  for (const d of dates) {
    for (const ex of relevantExisting) {
      if (!ex.start_date || !ex.end_date) continue;
      if (d < ex.start_date || d > ex.end_date) continue;

      const exDur = normalizeDurationType(ex.duration_type);
      const exSess = normalizeHalfDaySession(ex.half_day_session);
      const exLabel = formatRequestDurationLabel(ex.request_type, exDur, exSess);
      const exState = ex.status === "approved" ? "approved" : "pending";

      // Case A: Candidate is Full Day -> conflicts with ANY existing Leave or WFH on date d
      if (durationType === "full_day") {
        return {
          ok: false,
          message: `You already have a ${exState} ${exLabel} request on ${d}. Withdraw or adjust it before submitting a full-day request.`,
        };
      }

      // Case B: Candidate is Half Day, Existing is Full Day -> always conflicts
      if (exDur === "full_day") {
        return {
          ok: false,
          message: `You already have a ${exState} ${exLabel} covering ${d}, so a half-day request cannot be added.`,
        };
      }

      // Case C: Both Candidate and Existing are Half Day on date d
      if (exSess && halfDaySession && exSess === halfDaySession) {
        return {
          ok: false,
          message: `You already have a ${exState} ${exLabel} for ${formatHalfDaySessionShort(halfDaySession)} on ${d}. You cannot overlap two requests on the same half.`,
        };
      }

      // Same type for both halves -> should be Full Day instead of 2 half-days
      if (ex.request_type === requestType && exSess !== halfDaySession) {
        return {
          ok: false,
          message: `You already have a ${exState} ${exLabel} on ${d}. Withdraw it and submit a Full-Day ${requestType === "leave" ? "Leave" : "WFH"} instead.`,
        };
      }

      // Opposite type in opposite halves (e.g. First Half WFH + Second Half Leave) -> EXPLICITLY ALLOWED!
    }
  }

  return { ok: true };
}
