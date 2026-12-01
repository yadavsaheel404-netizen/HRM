/**
 * The AI School HRM — Attendance & Break Monitoring Engine
 * Domain rules, punctuality classification (effective-dated reporting time),
 * break compliance evaluations, and timeline generation.
 */

import { getIstWallClock, LUNCH_WINDOW, SHORT_BREAK_WINDOW } from "../breaks/break-management";
import {
  BASELINE_SHIFT_START,
  computeLateArrival,
  formatMinutes12,
  parseTimeToMinutes,
} from "../shift/shift-policy";

export type ArrivalStatus =
  | "on_time"
  | "late"
  | "not_checked_in"
  | "missing_check_in"
  | "on_leave"
  | "holiday"
  | "weekly_off";

export type BreakComplianceStatus =
  | "not_started"
  | "on_lunch"
  | "on_short_break"
  | "on_personalized_break"
  | "completed_on_time"
  | "late_return"
  | "overdue"
  | "legacy";

export type BreakSummaryItem = {
  id: string;
  category: "lunch" | "short_break" | "personal" | string;
  policyName?: string | null | undefined;
  policySeriesId?: string | null | undefined;
  scheduledWindowLabel?: string | null | undefined;
  startedAt: string;
  endedAt: string | null;
  expectedEndAt: string | null;
  allowedMinutes: number;
  durationMinutes: number;
  overtimeMinutes: number;
  returnStatus: "on_time" | "late_return" | "active" | "overdue" | "legacy";
  approvedMinutes?: number | null | undefined;
  reason?: string | null | undefined;
  decisionStatus?: string | null | undefined;
  isLegacy?: boolean | undefined;
};

export type AttendanceTimelineEvent = {
  id: string;
  timeIso: string;
  displayTime: string;
  title: string;
  subtitle?: string | undefined;
  type: "check_in" | "check_out" | "lunch" | "short_break" | "personal_break";
  status: "on_time" | "late" | "active" | "overdue" | "normal";
  badgeText?: string | undefined;
  overtimeText?: string | undefined;
  note?: string | undefined;
};

/**
 * Evaluates morning check-in punctuality against the EFFECTIVE reporting time for the work
 * date (pass the resolved shift start, HH:MM IST). Defaults to the baseline 10:00 so callers
 * that have not resolved a policy keep the historical behaviour.
 *
 * Rounding: check-in is evaluated at IST minute resolution (seconds truncated), late
 * minutes = whole minutes after the shift-start minute, no implicit grace period.
 * The stored check-in timestamp is never modified.
 */
export function evaluateMorningPunctuality(
  checkInAt: string | null,
  workDate: string,
  now: Date = new Date(),
  exceptionType: string = "none",
  shiftStart: string = BASELINE_SHIFT_START,
): {
  arrivalStatus: ArrivalStatus;
  minutesLate: number;
  scheduledTimeIst: string;
  displayLabel: string;
} {
  const startMinutes = parseTimeToMinutes(shiftStart);
  const scheduledTimeIst = `${formatMinutes12(startMinutes)} IST`;

  if (exceptionType === "leave") {
    return { arrivalStatus: "on_leave", minutesLate: 0, scheduledTimeIst, displayLabel: "Approved Leave" };
  }
  if (exceptionType === "holiday") {
    return { arrivalStatus: "holiday", minutesLate: 0, scheduledTimeIst, displayLabel: "Holiday" };
  }
  if (exceptionType === "weekly_off") {
    return { arrivalStatus: "weekly_off", minutesLate: 0, scheduledTimeIst, displayLabel: "Weekly Off" };
  }

  const ist = getIstWallClock(now);
  const isPastDate = workDate < ist.workDate;
  const isToday = workDate === ist.workDate;

  if (!checkInAt) {
    if (isPastDate) {
      return { arrivalStatus: "missing_check_in", minutesLate: 0, scheduledTimeIst, displayLabel: "Missing Check-In" };
    }
    if (isToday) {
      if (ist.totalSecondsFromMidnight < startMinutes * 60) {
        return { arrivalStatus: "not_checked_in", minutesLate: 0, scheduledTimeIst, displayLabel: "Not Checked In" };
      }
      return { arrivalStatus: "missing_check_in", minutesLate: 0, scheduledTimeIst, displayLabel: "Missing Check-In" };
    }
    return { arrivalStatus: "not_checked_in", minutesLate: 0, scheduledTimeIst, displayLabel: "Upcoming" };
  }

  const late = computeLateArrival(checkInAt, workDate, shiftStart);
  if (!late.isLate) {
    return { arrivalStatus: "on_time", minutesLate: 0, scheduledTimeIst, displayLabel: "On Time" };
  }
  return {
    arrivalStatus: "late",
    minutesLate: late.lateMinutes,
    scheduledTimeIst,
    displayLabel: `Late (${late.lateMinutes}m)`,
  };
}

/**
 * Evaluates an employee's breaks for a specific work date.
 */
export function evaluateBreakCompliance(
  breaks: Array<{
    id: string;
    category: string;
    started_at: string;
    ended_at: string | null;
    expected_end_at?: string | null;
    allowed_minutes?: number | null;
    overtime_seconds?: number | null;
    return_status?: string | null;
    is_legacy?: boolean | null;
    break_policy_name?: string | null;
    break_policy_series_id?: string | null;
    scheduled_start_at?: string | null;
    scheduled_end_at?: string | null;
    note?: string | null;
    break_requests?: {
      requested_minutes: number;
      approved_minutes: number | null;
      reason: string;
      status: string;
    } | null;
  }>,
  workDate: string,
  now: Date = new Date(),
): {
  breakStatus: BreakComplianceStatus;
  lunchBreak: BreakSummaryItem | null;
  shortBreak: BreakSummaryItem | null;
  scheduledBreaksTaken: BreakSummaryItem[];
  personalizedBreaks: BreakSummaryItem[];
  totalBreakOvertimeMinutes: number;
  openBreak: BreakSummaryItem | null;
} {
  const nowMs = now.getTime();
  let totalBreakOvertimeMinutes = 0;
  let openBreak: BreakSummaryItem | null = null;

  let lunchBreak: BreakSummaryItem | null = null;
  let shortBreak: BreakSummaryItem | null = null;
  const scheduledBreaksTaken: BreakSummaryItem[] = [];
  const personalizedBreaks: BreakSummaryItem[] = [];

  for (const b of breaks) {
    const sMs = new Date(b.started_at).getTime();
    const isEnded = Boolean(b.ended_at);
    const endMs = isEnded ? new Date(b.ended_at!).getTime() : nowMs;

    let expectedEndMs: number;
    let allowedMinutes: number;

    if (b.category === "personal") {
      allowedMinutes = b.allowed_minutes || b.break_requests?.approved_minutes || 30;
      expectedEndMs = b.expected_end_at
        ? new Date(b.expected_end_at).getTime()
        : sMs + allowedMinutes * 60_000;
    } else if (b.category === "lunch") {
      allowedMinutes = b.allowed_minutes || LUNCH_WINDOW.durationMinutes;
      expectedEndMs = b.expected_end_at
        ? new Date(b.expected_end_at).getTime()
        : new Date(`${workDate}T14:30:00+05:30`).getTime();
    } else if (b.category === "short_break") {
      allowedMinutes = b.allowed_minutes || SHORT_BREAK_WINDOW.durationMinutes;
      expectedEndMs = b.expected_end_at
        ? new Date(b.expected_end_at).getTime()
        : new Date(`${workDate}T17:00:00+05:30`).getTime();
    } else {
      allowedMinutes = b.allowed_minutes || 15;
      expectedEndMs = b.expected_end_at
        ? new Date(b.expected_end_at).getTime()
        : sMs + allowedMinutes * 60_000;
    }

    const durationMinutes = Math.max(0, Math.trunc((endMs - sMs) / 60_000));
    let overtimeMinutes = 0;
    let returnStatus: BreakSummaryItem["returnStatus"] = "on_time";

    if (b.is_legacy) {
      returnStatus = "legacy";
    } else if (isEnded) {
      if (endMs > expectedEndMs) {
        returnStatus = "late_return";
        overtimeMinutes = Math.ceil((endMs - expectedEndMs) / 60_000);
      } else {
        returnStatus = "on_time";
      }
    } else {
      if (nowMs > expectedEndMs) {
        returnStatus = "overdue";
        overtimeMinutes = Math.ceil((nowMs - expectedEndMs) / 60_000);
      } else {
        returnStatus = "active";
      }
    }

    totalBreakOvertimeMinutes += overtimeMinutes;

    const item: BreakSummaryItem = {
      id: b.id,
      category: b.category,
      policyName: b.break_policy_name ?? null,
      policySeriesId: b.break_policy_series_id ?? null,
      startedAt: b.started_at,
      endedAt: b.ended_at,
      expectedEndAt: b.expected_end_at || new Date(expectedEndMs).toISOString(),
      allowedMinutes,
      durationMinutes,
      overtimeMinutes,
      returnStatus,
      approvedMinutes: b.break_requests?.approved_minutes,
      reason: b.break_requests?.reason ?? (b.category === "personal" ? b.note : null),
      decisionStatus: b.break_requests?.status,
      isLegacy: Boolean(b.is_legacy),
    };

    if (!isEnded && !openBreak) {
      openBreak = item;
    }

    if (b.category === "personal") {
      personalizedBreaks.push(item);
    } else {
      scheduledBreaksTaken.push(item);
      if (b.category === "lunch" && !lunchBreak) lunchBreak = item;
      else if (b.category === "short_break" && !shortBreak) shortBreak = item;
    }
  }

  let breakStatus: BreakComplianceStatus = "not_started";

  if (openBreak) {
    if (openBreak.returnStatus === "overdue") {
      breakStatus = "overdue";
    } else if (openBreak.category === "lunch") {
      breakStatus = "on_lunch";
    } else if (openBreak.category === "personal") {
      breakStatus = "on_personalized_break";
    } else {
      breakStatus = "on_short_break";
    }
  } else if (breaks.length > 0) {
    const hasLate = [...scheduledBreaksTaken, ...personalizedBreaks].some(
      (b) => b.returnStatus === "late_return",
    );
    breakStatus = hasLate ? "late_return" : "completed_on_time";
  }

  return {
    breakStatus,
    lunchBreak,
    shortBreak,
    scheduledBreaksTaken,
    personalizedBreaks,
    totalBreakOvertimeMinutes,
    openBreak,
  };
}

/**
 * Builds a chronological timeline of verified database events for an employee's workday.
 */
export function buildAttendanceTimeline(params: {
  workDate: string;
  checkInAt: string | null;
  checkOutAt: string | null;
  lateReason?: string | null;
  minutesLate: number;
  arrivalStatus: ArrivalStatus;
  breaks: BreakSummaryItem[];
  /** Effective reporting time label for the work date, e.g. "9:30 AM". */
  scheduledStartLabel?: string | undefined;
}): AttendanceTimelineEvent[] {
  const events: AttendanceTimelineEvent[] = [];

  const timeFmt = (iso: string) =>
    new Date(iso).toLocaleTimeString("en-IN", {
      timeZone: "Asia/Kolkata",
      hour: "2-digit",
      minute: "2-digit",
      hour12: true,
    });

  if (params.checkInAt) {
    events.push({
      id: "check_in",
      timeIso: params.checkInAt,
      displayTime: timeFmt(params.checkInAt),
      title: "Checked In",
      subtitle:
        params.arrivalStatus === "late"
          ? `Late by ${params.minutesLate} mins${params.lateReason ? ` · “${params.lateReason}”` : ""}`
          : `On Time (Official start ${params.scheduledStartLabel ?? "10:00 AM"} IST)`,
      type: "check_in",
      status: params.arrivalStatus === "late" ? "late" : "on_time",
      badgeText: params.arrivalStatus === "late" ? `Late (${params.minutesLate}m)` : "On Time",
      note: params.lateReason || undefined,
    });
  }

  for (const b of params.breaks) {
    const isLunch = b.category === "lunch";
    const isShort = b.category === "short_break";
    const isPersonal = b.category === "personal";
    const label =
      b.policyName?.trim() ||
      (isLunch
        ? "Lunch Break"
        : isShort
          ? "Short Break"
          : isPersonal
            ? "Personalized Break"
            : b.category.replace(/_/g, " "));
    const timelineType: AttendanceTimelineEvent["type"] = isLunch
      ? "lunch"
      : isPersonal
        ? "personal_break"
        : "short_break";

    events.push({
      id: `${b.id}-start`,
      timeIso: b.startedAt,
      displayTime: timeFmt(b.startedAt),
      title: `${label} Started`,
      subtitle: b.expectedEndAt
        ? `Scheduled Return: ${timeFmt(b.expectedEndAt)} IST`
        : undefined,
      type: timelineType,
      status: "normal",
      badgeText: `${b.allowedMinutes}m Allowed`,
    });

    if (b.endedAt) {
      const isLate = b.returnStatus === "late_return";
      events.push({
        id: `${b.id}-end`,
        timeIso: b.endedAt,
        displayTime: timeFmt(b.endedAt),
        title: `${label} Ended`,
        subtitle: isLate
          ? `Returned late by ${b.overtimeMinutes} mins (Duration: ${b.durationMinutes}m)`
          : `Returned on time (Duration: ${b.durationMinutes}m)`,
        type: timelineType,
        status: isLate ? "late" : "on_time",
        badgeText: isLate ? `Overrun +${b.overtimeMinutes}m` : "On Time",
        overtimeText: isLate ? `${b.overtimeMinutes}m overtime` : undefined,
      });
    } else {
      // Active break
      const isOverdue = b.returnStatus === "overdue";
      events.push({
        id: `${b.id}-active`,
        timeIso: new Date().toISOString(),
        displayTime: "Now",
        title: `${label} in Progress`,
        subtitle: isOverdue
          ? `Overdue by ${b.overtimeMinutes} mins! Expected return was ${b.expectedEndAt ? timeFmt(b.expectedEndAt) : "earlier"}`
          : `Expected return: ${b.expectedEndAt ? timeFmt(b.expectedEndAt) : "scheduled end"}`,
        type: timelineType,
        status: isOverdue ? "overdue" : "active",
        badgeText: isOverdue ? `Overdue (+${b.overtimeMinutes}m)` : "Active Break",
      });
    }
  }

  if (params.checkOutAt) {
    events.push({
      id: "check_out",
      timeIso: params.checkOutAt,
      displayTime: timeFmt(params.checkOutAt),
      title: "Checked Out",
      subtitle: "Shift completed for today",
      type: "check_out",
      status: "on_time",
      badgeText: "Completed",
    });
  }

  return events.sort((a, b) => new Date(a.timeIso).getTime() - new Date(b.timeIso).getTime());
}

/**
 * Human-readable duration formatter (e.g. 340 -> "5h 40m", 15 -> "15m", 0 -> "0m").
 */
export function formatMinutesHuman(minutes: number): string {
  if (!minutes || minutes <= 0) return "0m";
  const h = Math.floor(minutes / 60);
  const m = minutes % 60;
  if (h === 0) return `${m}m`;
  if (m === 0) return `${h}h`;
  return `${h}h ${String(m).padStart(2, "0")}m`;
}
