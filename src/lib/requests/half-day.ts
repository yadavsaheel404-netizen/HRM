/**
 * The AI School HRM — Authoritative Half-Day Shift Split & Request Conflict Engine (pure, isomorphic).
 *
 * Single source of truth used by:
 *  - /requests submission preview & server-side conflict enforcement
 *  - /my-day schedule banner, check-in WFH authorization, work-mode switching & annotation slots
 *  - Break auto-start reconciler (skipping breaks inside an approved half-day leave session)
 *  - /team Attendance & Break Monitoring (punctuality against Second Half start on First Half Leave)
 *  - /org 27th-26th attendance cycle summaries (0.5d leave equivalent; WFH separate from leave)
 */

import {
  formatMinutes12,
  minutesToHm,
  parseTimeToMinutes,
} from "@/lib/shift/shift-policy";

export type RequestDurationType = "full_day" | "half_day";
export type HalfDaySession = "first_half" | "second_half";

export type WorkModeSegment = {
  mode: "wfo" | "wfh" | "field";
  started_at: string;
  ended_at: string | null;
  session?: HalfDaySession | null;
  location_status?: string | null;
  office_location_id?: string | null;
  location_distance_m?: number | null;
};

export type HalfDayWindow = {
  startTime: string; // HH:MM
  endTime: string; // HH:MM
  startMinutes: number;
  endMinutes: number;
  workingMinutes: number;
  label: string; // e.g. "9:30 AM – 1:30 PM IST"
};

export type ShiftHalfDayWindows = {
  shiftStart: string;
  shiftEnd: string;
  shiftStartLabel: string;
  shiftEndLabel: string;
  firstHalf: HalfDayWindow;
  secondHalf: HalfDayWindow;
  dividerBreak: { name: string; startTime: string; endTime: string } | null;
  totalWorkingMinutes: number;
};

export type ScheduledBreakInput = {
  name?: string;
  category?: string;
  startTime: string;
  endTime: string;
};

export type RequestDurationRecordLike = {
  id?: string;
  request_type: string;
  start_date?: string;
  end_date?: string;
  status?: string;
  duration_type?: string | null;
  half_day_session?: string | null;
  session_start_time?: string | null;
  session_end_time?: string | null;
};

export type EffectiveDailySchedule = {
  windows: ShiftHalfDayWindows;
  hasFullDayLeave: boolean;
  hasFullDayWfh: boolean;
  halfDayLeaveSession: HalfDaySession | null;
  halfDayWfhSession: HalfDaySession | null;
  leaveWindow: HalfDayWindow | null;
  wfhWindow: HalfDayWindow | null;
  officeWindow: HalfDayWindow | null;
  effectiveRequiredCheckIn: string;
  effectiveRequiredCheckInLabel: string;
  effectiveShiftEnd: string;
  effectiveShiftEndLabel: string;
  effectiveRequiredMinutes: number;
  leaveDayEquivalent: number;
  wfhDayEquivalent: number;
  leaveStatusLabel: string | null;
  wfhStatusLabel: string | null;
  bannerSummary: string | null;
};

/** Pre-session check-in buffer (minutes) so staff can check in slightly ahead of their WFH half. */
export const HALF_DAY_WFH_CHECKIN_GRACE_MINUTES = 30;

export function normalizeDurationType(value: unknown): RequestDurationType {
  return value === "half_day" ? "half_day" : "full_day";
}

export function normalizeHalfDaySession(value: unknown): HalfDaySession | null {
  if (value === "first_half" || value === "second_half") return value;
  return null;
}

export function formatHalfDaySessionShort(session: HalfDaySession): string {
  return session === "first_half" ? "First Half" : "Second Half";
}

export function formatRequestDurationLabel(
  requestType: string,
  durationType?: string | null,
  halfDaySession?: string | null,
): string {
  const dur = normalizeDurationType(durationType);
  const session = normalizeHalfDaySession(halfDaySession);
  if (requestType === "leave") {
    if (dur === "half_day" && session) {
      return `Half-Day Leave (${formatHalfDaySessionShort(session)})`;
    }
    return "Full-Day Leave";
  }
  if (requestType === "wfh") {
    if (dur === "half_day" && session) {
      return `Half-Day WFH (${formatHalfDaySessionShort(session)})`;
    }
    return "Full-Day WFH";
  }
  return "Attendance correction";
}

function overlapMinutes(aStart: number, aEnd: number, bStart: number, bEnd: number): number {
  return Math.max(0, Math.min(aEnd, bEnd) - Math.max(aStart, bStart));
}

/**
 * Dynamically derives First Half and Second Half boundaries from an effective shift
 * policy and any scheduled breaks falling within that shift.
 *
 * Example 1: 09:30 – 18:30 with Lunch 13:30 – 14:30 ->
 *   First Half: 09:30 – 13:30 (240 working mins)
 *   Second Half: 14:30 – 18:30 (240 working mins minus Short Break)
 *
 * Example 2: 10:00 – 18:00 with no mid-shift divider break ->
 *   First Half: 10:00 – 14:00 (240 mins)
 *   Second Half: 14:00 – 18:00 (240 mins)
 */
export function computeShiftHalfDayWindows(
  shiftStart: string,
  shiftEnd: string,
  scheduledBreaks: readonly ScheduledBreakInput[] = [],
): ShiftHalfDayWindows {
  const startMin = parseTimeToMinutes(shiftStart);
  const endMin = parseTimeToMinutes(shiftEnd);
  if (endMin <= startMin) {
    throw new Error(`Invalid shift bounds: ${shiftStart} – ${shiftEnd}`);
  }

  const normalizedBreaks = scheduledBreaks
    .map((b) => {
      try {
        const bStart = parseTimeToMinutes(b.startTime);
        const bEnd = parseTimeToMinutes(b.endTime);
        if (bEnd <= bStart || bStart >= endMin || bEnd <= startMin) return null;
        return {
          name: b.name?.trim() || "Scheduled Break",
          category: b.category ?? "",
          startMinutes: Math.max(startMin, bStart),
          endMinutes: Math.min(endMin, bEnd),
        };
      } catch {
        return null;
      }
    })
    .filter((b): b is NonNullable<typeof b> => b !== null)
    .sort((a, b) => a.startMinutes - b.startMinutes);

  const shiftSpan = endMin - startMin;
  const midTarget = startMin + shiftSpan / 2;

  // Prefer a configured Lunch break or major (>= 30m) mid-shift break as natural half boundary.
  const candidateDividers = normalizedBreaks.filter((b) => {
    const dur = b.endMinutes - b.startMinutes;
    const isLunchOrLong = b.category === "lunch" || dur >= 30;
    const inMiddleBand = b.startMinutes >= startMin + shiftSpan * 0.25 && b.endMinutes <= endMin - shiftSpan * 0.25;
    return isLunchOrLong && inMiddleBand;
  });

  const divider =
    candidateDividers.sort(
      (a, b) =>
        Math.abs((a.startMinutes + a.endMinutes) / 2 - midTarget) -
        Math.abs((b.startMinutes + b.endMinutes) / 2 - midTarget),
    )[0] ?? null;

  const firstStart = startMin;
  const firstEnd = divider ? divider.startMinutes : Math.floor((startMin + endMin) / 2);
  const secondStart = divider ? divider.endMinutes : firstEnd;
  const secondEnd = endMin;

  const calcWorkingMinutes = (wStart: number, wEnd: number): number => {
    const raw = Math.max(0, wEnd - wStart);
    let breakOverlap = 0;
    for (const b of normalizedBreaks) {
      breakOverlap += overlapMinutes(wStart, wEnd, b.startMinutes, b.endMinutes);
    }
    return Math.max(0, raw - breakOverlap);
  };

  const firstWorking = calcWorkingMinutes(firstStart, firstEnd);
  const secondWorking = calcWorkingMinutes(secondStart, secondEnd);

  const firstHalf: HalfDayWindow = {
    startTime: minutesToHm(firstStart),
    endTime: minutesToHm(firstEnd),
    startMinutes: firstStart,
    endMinutes: firstEnd,
    workingMinutes: firstWorking,
    label: `${formatMinutes12(firstStart)} – ${formatMinutes12(firstEnd)} IST`,
  };

  const secondHalf: HalfDayWindow = {
    startTime: minutesToHm(secondStart),
    endTime: minutesToHm(secondEnd),
    startMinutes: secondStart,
    endMinutes: secondEnd,
    workingMinutes: secondWorking,
    label: `${formatMinutes12(secondStart)} – ${formatMinutes12(secondEnd)} IST`,
  };

  return {
    shiftStart: minutesToHm(startMin),
    shiftEnd: minutesToHm(endMin),
    shiftStartLabel: `${formatMinutes12(startMin)} IST`,
    shiftEndLabel: `${formatMinutes12(endMin)} IST`,
    firstHalf,
    secondHalf,
    dividerBreak: divider
      ? {
          name: divider.name,
          startTime: minutesToHm(divider.startMinutes),
          endTime: minutesToHm(divider.endMinutes),
        }
      : null,
    totalWorkingMinutes: firstWorking + secondWorking,
  };
}

/**
 * Resolves an employee's effective working expectations on a single date given their
 * effective shift policy, scheduled breaks, and all approved leave/WFH requests on that date.
 */
export function resolveEffectiveDailySchedule(
  shift: { shiftStart: string; shiftEnd: string },
  scheduledBreaks: readonly ScheduledBreakInput[] = [],
  approvedRequestsOnDate: readonly RequestDurationRecordLike[] = [],
): EffectiveDailySchedule {
  const windows = computeShiftHalfDayWindows(shift.shiftStart, shift.shiftEnd, scheduledBreaks);

  let hasFullDayLeave = false;
  let hasFullDayWfh = false;
  let halfDayLeaveSession: HalfDaySession | null = null;
  let halfDayWfhSession: HalfDaySession | null = null;

  for (const req of approvedRequestsOnDate) {
    if (req.status && req.status !== "approved") continue;
    const dur = normalizeDurationType(req.duration_type);
    const session = normalizeHalfDaySession(req.half_day_session);

    if (req.request_type === "leave") {
      if (dur === "full_day") {
        hasFullDayLeave = true;
      } else if (session) {
        halfDayLeaveSession = session;
      }
    } else if (req.request_type === "wfh") {
      if (dur === "full_day") {
        hasFullDayWfh = true;
      } else if (session) {
        halfDayWfhSession = session;
      }
    }
  }

  const leaveWindow = hasFullDayLeave
    ? null
    : halfDayLeaveSession === "first_half"
      ? windows.firstHalf
      : halfDayLeaveSession === "second_half"
        ? windows.secondHalf
        : null;

  const wfhWindow = hasFullDayWfh
    ? null
    : halfDayWfhSession === "first_half"
      ? windows.firstHalf
      : halfDayWfhSession === "second_half"
        ? windows.secondHalf
        : null;

  let officeWindow: HalfDayWindow | null = null;
  if (!hasFullDayLeave && !hasFullDayWfh && halfDayWfhSession) {
    const otherHalf: HalfDaySession =
      halfDayWfhSession === "first_half" ? "second_half" : "first_half";
    if (halfDayLeaveSession !== otherHalf) {
      officeWindow = otherHalf === "first_half" ? windows.firstHalf : windows.secondHalf;
    }
  }

  // Punctuality baseline shifts to Second Half start ONLY when First Half Leave is approved (and not full-day leave).
  const effectiveRequiredCheckIn =
    !hasFullDayLeave && halfDayLeaveSession === "first_half"
      ? windows.secondHalf.startTime
      : windows.shiftStart;

  const effectiveShiftEnd =
    !hasFullDayLeave && halfDayLeaveSession === "second_half"
      ? windows.firstHalf.endTime
      : windows.shiftEnd;

  const effectiveRequiredMinutes = hasFullDayLeave
    ? 0
    : halfDayLeaveSession === "first_half"
      ? windows.secondHalf.workingMinutes
      : halfDayLeaveSession === "second_half"
        ? windows.firstHalf.workingMinutes
        : windows.totalWorkingMinutes;

  const leaveDayEquivalent = hasFullDayLeave ? 1 : halfDayLeaveSession ? 0.5 : 0;
  const wfhDayEquivalent = hasFullDayLeave ? 0 : hasFullDayWfh ? 1 : halfDayWfhSession ? 0.5 : 0;

  const leaveStatusLabel = hasFullDayLeave
    ? "Approved Leave"
    : halfDayLeaveSession
      ? `Half-Day Leave (${formatHalfDaySessionShort(halfDayLeaveSession)})`
      : null;

  const wfhStatusLabel = hasFullDayWfh
    ? "Approved WFH"
    : halfDayWfhSession
      ? `Half-Day WFH (${formatHalfDaySessionShort(halfDayWfhSession)})`
      : null;

  const summaryParts: string[] = [];
  if (hasFullDayLeave) {
    summaryParts.push("Full-Day Leave approved.");
  } else if (halfDayLeaveSession === "first_half") {
    summaryParts.push(
      `First Half Leave approved (${windows.firstHalf.label}) · Expected check-in at ${formatMinutes12(windows.secondHalf.startMinutes)} IST (${windows.secondHalf.label}).`,
    );
  } else if (halfDayLeaveSession === "second_half") {
    summaryParts.push(
      `Second Half Leave approved (${windows.secondHalf.label}) · Working First Half (${windows.firstHalf.label}).`,
    );
  }

  if (hasFullDayWfh) {
    summaryParts.push("Full-Day WFH approved.");
  } else if (halfDayWfhSession && wfhWindow) {
    if (officeWindow) {
      summaryParts.push(
        `Half-Day WFH (${formatHalfDaySessionShort(halfDayWfhSession)}: ${wfhWindow.label}) · Office (WFO) required during ${officeWindow.label}.`,
      );
    } else {
      summaryParts.push(
        `Half-Day WFH approved for ${formatHalfDaySessionShort(halfDayWfhSession)} (${wfhWindow.label}).`,
      );
    }
  }

  return {
    windows,
    hasFullDayLeave,
    hasFullDayWfh,
    halfDayLeaveSession,
    halfDayWfhSession,
    leaveWindow,
    wfhWindow,
    officeWindow,
    effectiveRequiredCheckIn,
    effectiveRequiredCheckInLabel: `${formatMinutes12(parseTimeToMinutes(effectiveRequiredCheckIn))} IST`,
    effectiveShiftEnd,
    effectiveShiftEndLabel: `${formatMinutes12(parseTimeToMinutes(effectiveShiftEnd))} IST`,
    effectiveRequiredMinutes,
    leaveDayEquivalent,
    wfhDayEquivalent,
    leaveStatusLabel,
    wfhStatusLabel,
    bannerSummary: summaryParts.length > 0 ? summaryParts.join(" ") : null,
  };
}

/**
 * Evaluates whether WFH work mode is currently permitted at `istMinutesOfDay`
 * under the employee's resolved daily schedule (or general remote eligibility).
 */
export function evaluateWfhWindowAtTime(args: {
  dailySchedule: EffectiveDailySchedule;
  istMinutesOfDay: number;
  hasPermanentRemoteEligibility?: boolean;
}): { allowed: boolean; mode: "full_day" | "half_day" | "permanent" | "denied"; reason: string } {
  const { dailySchedule, istMinutesOfDay, hasPermanentRemoteEligibility = false } = args;

  if (dailySchedule.hasFullDayWfh) {
    return { allowed: true, mode: "full_day", reason: "Full-Day WFH request approved." };
  }

  if (dailySchedule.wfhWindow && dailySchedule.halfDayWfhSession) {
    const win = dailySchedule.wfhWindow;
    const minStart = Math.max(0, win.startMinutes - HALF_DAY_WFH_CHECKIN_GRACE_MINUTES);
    if (istMinutesOfDay >= minStart && istMinutesOfDay <= win.endMinutes) {
      return {
        allowed: true,
        mode: "half_day",
        reason: `Within approved ${formatHalfDaySessionShort(dailySchedule.halfDayWfhSession)} WFH window (${win.label}).`,
      };
    }

    if (hasPermanentRemoteEligibility) {
      return { allowed: true, mode: "permanent", reason: "Remote-capable assignment." };
    }

    return {
      allowed: false,
      mode: "denied",
      reason: `Your approved Half-Day WFH is only for ${formatHalfDaySessionShort(dailySchedule.halfDayWfhSession)} (${win.label}). Check in as Work from office (WFO) during office hours, or switch to WFH during your approved remote half.`,
    };
  }

  if (hasPermanentRemoteEligibility) {
    return { allowed: true, mode: "permanent", reason: "Remote-capable assignment." };
  }

  return {
    allowed: false,
    mode: "denied",
    reason:
      "Work from home requires an approved WFH request for today or a remote/hybrid project assignment.",
  };
}

/** True when a scheduled break sits predominantly inside an approved half-day leave session. */
export function isBreakInsideApprovedLeave(
  breakStartMinutes: number,
  breakEndMinutes: number,
  leaveWindow: HalfDayWindow | null,
): boolean {
  if (!leaveWindow) return false;
  const dur = Math.max(1, breakEndMinutes - breakStartMinutes);
  const overlap = overlapMinutes(
    breakStartMinutes,
    breakEndMinutes,
    leaveWindow.startMinutes,
    leaveWindow.endMinutes,
  );
  return overlap / dur >= 0.5;
}

/** True when an annotation hourly slot sits predominantly inside an approved half-day leave session. */
export function isSlotInsideApprovedLeave(
  slotStartMinutes: number,
  slotEndMinutes: number,
  leaveWindow: HalfDayWindow | null,
): boolean {
  if (!leaveWindow) return false;
  const dur = Math.max(1, slotEndMinutes - slotStartMinutes);
  const overlap = overlapMinutes(
    slotStartMinutes,
    slotEndMinutes,
    leaveWindow.startMinutes,
    leaveWindow.endMinutes,
  );
  return overlap / dur >= 0.5;
}

