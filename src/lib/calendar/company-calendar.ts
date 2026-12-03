// Pure organizational calendar, weekly-off policy, and 27–26 attendance/payroll
// cycle domain engine. Safe to import in React components, server functions,
// automation jobs, and unit tests. All business dates are strict IST YYYY-MM-DD
// strings evaluated with timezone-invariant UTC calendar math.

import { evaluateBreakCompliance, evaluateMorningPunctuality } from "../attendance/attendance-monitoring";
import { resolveApplicableBreakPolicies, type BreakPolicy } from "../breaks/break-policy";
import { resolveShiftPolicy, type ShiftPolicy } from "../shift/shift-policy";
import { ATTENDANCE_STATUS_LABELS, type DayMetrics } from "../daily.server";
import { computeDayMetricsInMemory, deriveDayStatusInMemory } from "../oversight.server";
import {
  formatRequestDurationLabel,
  resolveEffectiveDailySchedule,
} from "../requests/half-day";

export type CalendarDayKind = "working_day" | "weekly_off" | "holiday";
export type CalendarScopeType = "organization" | "department" | "work_type" | "project";
export type CalendarEffectivePolicy =
  | "standard_10_00_ist"
  | "flexible"
  | "half_day_policy"
  | "custom_shift";

export const DEFAULT_WORKING_WEEKDAYS = [1, 2, 3, 4, 5] as const;

export const DAY_NAMES = [
  "Sunday",
  "Monday",
  "Tuesday",
  "Wednesday",
  "Thursday",
  "Friday",
  "Saturday",
] as const;

export const SHORT_DAY_NAMES = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"] as const;

export const MONTH_NAMES = [
  "January",
  "February",
  "March",
  "April",
  "May",
  "June",
  "July",
  "August",
  "September",
  "October",
  "November",
  "December",
] as const;

export const SHORT_MONTH_NAMES = [
  "Jan",
  "Feb",
  "Mar",
  "Apr",
  "May",
  "Jun",
  "Jul",
  "Aug",
  "Sep",
  "Oct",
  "Nov",
  "Dec",
] as const;

export const CALENDAR_KIND_LABELS: Record<CalendarDayKind, string> = {
  working_day: "Working Day",
  weekly_off: "Weekly Off",
  holiday: "Company Holiday",
};

export const CALENDAR_POLICY_LABELS: Record<CalendarEffectivePolicy, string> = {
  standard_10_00_ist: "Standard Shift",
  flexible: "Flexible Schedule",
  half_day_policy: "Half-Day Schedule",
  custom_shift: "Custom Project / Team Shift",
};

export type CalendarSettings = {
  defaultWorkingWeekdays: number[];
  cycleStartDay: 27;
  cycleEndDay: 26;
  defaultShiftStartIst: string;
  timezone: "Asia/Kolkata";
};

export const DEFAULT_CALENDAR_SETTINGS: CalendarSettings = {
  defaultWorkingWeekdays: [1, 2, 3, 4, 5],
  cycleStartDay: 27,
  cycleEndDay: 26,
  defaultShiftStartIst: "10:00",
  timezone: "Asia/Kolkata",
};

export type CalendarOverrideRecord = {
  id: string;
  calendarDate: string;
  kind: CalendarDayKind;
  label: string | null;
  reason: string | null;
  notes: string | null;
  scopeType: CalendarScopeType;
  departmentId: string | null;
  projectId: string | null;
  workType: string | null;
  effectivePolicy: string;
  source: string;
  updatedBy: string | null;
  updatedByName: string | null;
  updatedAt: string | null;
  createdAt: string | null;
};

export type CalendarScopeFilter = {
  departmentId?: string | null | undefined;
  workType?: string | null | undefined;
  projectId?: string | null | undefined;
};

export type AttendanceCycle = {
  key: string;
  label: string;
  shortLabel: string;
  startDate: string;
  endDate: string;
  year: number;
  month: number;
  totalDays: number;
};

export type ResolvedCalendarDay = {
  date: string;
  dayOfWeek: number;
  dayName: string;
  shortDayName: string;
  defaultKind: "working_day" | "weekly_off";
  effectiveKind: CalendarDayKind;
  isOverridden: boolean;
  isSpecialWorkingDay: boolean;
  overrideId: string | null;
  label: string | null;
  reason: string | null;
  notes: string | null;
  scopeType: CalendarScopeType;
  departmentId: string | null;
  workType: string | null;
  effectivePolicy: string;
  updatedBy: string | null;
  updatedByName: string | null;
  updatedAt: string | null;
  cycleKey: string;
};

export type CalendarMonthCell = ResolvedCalendarDay & {
  isCurrentMonth: boolean;
  isToday: boolean;
};

export type CalendarCycleStats = {
  cycle: AttendanceCycle;
  totalCalendarDays: number;
  standardWorkingDays: number;
  weeklyOffs: number;
  declaredHolidays: number;
  specialWorkingDays: number;
  totalScheduledWorkingDays: number;
};

export type EmployeeCycleInputProfile = {
  userId: string;
  employeeCode: string | null;
  fullName: string;
  workEmail: string | null;
  departmentId: string | null;
  departmentName: string | null;
  workType: string;
  category: string;
  designation: string | null;
  joiningDate?: string | null | undefined;
  lastWorkingDate?: string | null | undefined;
};

export type EmployeeCycleAttendanceRow = {
  id: string;
  work_date: string;
  work_mode: string;
  check_in_at: string | null;
  check_out_at: string | null;
  required_minutes: number;
  exception_type: string;
  exception_note?: string | null | undefined;
};

export type EmployeeCycleBreakRow = {
  id: string;
  day_id: string;
  category: string;
  started_at: string;
  ended_at: string | null;
  expected_end_at: string | null;
  allowed_minutes: number | null;
  is_legacy: boolean | null;
};

export type EmployeeCycleApprovedRequest = {
  id: string;
  request_type: "leave" | "wfh" | "attendance_correction" | string;
  start_date: string;
  end_date: string;
  status: string;
  duration_type?: string | null;
  half_day_session?: string | null;
};

export type EmployeeCycleDrilldownDay = {
  date: string;
  dayName: string;
  dayType: CalendarDayKind;
  isSpecialWorkingDay: boolean;
  dayLabel: string | null;
  scheduledShift: string;
  checkInAt: string | null;
  checkOutAt: string | null;
  attendanceStatus: string;
  attendanceStatusLabel: string;
  workMode: string | null;
  lateMinutes: number;
  workedMinutes: number;
  workedHours: number;
  breakCompliance: string;
  approvedException: string | null;
  isHistoricalCheckInPreserved: boolean;
};

export type EmployeeCycleSummary = {
  userId: string;
  employeeCode: string | null;
  fullName: string;
  workEmail: string | null;
  departmentId: string | null;
  departmentName: string | null;
  workType: string;
  category: string;
  designation: string | null;
  cycleStart: string;
  cycleEnd: string;
  scheduledWorkingDays: number;
  presentDays: number;
  absentDays: number;
  lateDays: number;
  halfDays: number;
  approvedLeaveDays: number;
  halfDayLeaveCount: number;
  wfhDays: number;
  halfDayWfhCount: number;
  attendanceCorrections: number;
  missedCheckOuts: number;
  breakComplianceIssues: number;
  weeklyOffs: number;
  holidays: number;
  specialWorkingDays: number;
  totalWorkedMinutes: number;
  totalWorkedHours: number;
};

export function parseIsoDateParts(iso: string): { year: number; month: number; day: number } {
  const match = String(iso ?? "").trim().match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (!match) throw new Error(`Invalid ISO date "${iso}" — expected YYYY-MM-DD.`);
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const probe = new Date(Date.UTC(year, month - 1, day));
  if (
    probe.getUTCFullYear() !== year ||
    probe.getUTCMonth() + 1 !== month ||
    probe.getUTCDate() !== day
  ) {
    throw new Error(`Invalid calendar date "${iso}".`);
  }
  return { year, month, day };
}

export function formatIsoDateParts(year: number, month: number, day: number): string {
  const probe = new Date(Date.UTC(year, month - 1, day));
  const y = probe.getUTCFullYear();
  const m = String(probe.getUTCMonth() + 1).padStart(2, "0");
  const d = String(probe.getUTCDate()).padStart(2, "0");
  return `${y}-${m}-${d}`;
}

export function daysInMonth(year: number, month: number): number {
  return new Date(Date.UTC(year, month, 0)).getUTCDate();
}

export function getDayOfWeekUtc(iso: string): number {
  const { year, month, day } = parseIsoDateParts(iso);
  return new Date(Date.UTC(year, month - 1, day)).getUTCDay();
}

export function addDaysIso(iso: string, deltaDays: number): string {
  const { year, month, day } = parseIsoDateParts(iso);
  return formatIsoDateParts(year, month, day + deltaDays);
}

export function enumerateIsoDates(startIso: string, endIso: string): string[] {
  const start = parseIsoDateParts(startIso);
  const end = parseIsoDateParts(endIso);
  const startMs = Date.UTC(start.year, start.month - 1, start.day);
  const endMs = Date.UTC(end.year, end.month - 1, end.day);
  if (endMs < startMs) return [];

  const result: string[] = [];
  for (let ms = startMs; ms <= endMs; ms += 86_400_000) {
    const d = new Date(ms);
    result.push(formatIsoDateParts(d.getUTCFullYear(), d.getUTCMonth() + 1, d.getUTCDate()));
  }
  return result;
}

function formatShortDateRangePart(iso: string): string {
  const { year, month, day } = parseIsoDateParts(iso);
  return `${day} ${SHORT_MONTH_NAMES[month - 1]} ${year}`;
}

/**
 * Returns the 27–26 attendance/payroll cycle identified by its closing month key (`YYYY-MM`).
 * Example: `2026-11` => `2026-10-27` through `2026-11-26` (inclusive).
 * Handles Dec/Jan year boundaries and leap-year Feb lengths cleanly.
 */
export function getAttendanceCycleByKey(cycleKey: string): AttendanceCycle {
  const match = String(cycleKey ?? "").trim().match(/^(\d{4})-(\d{2})$/);
  if (!match) throw new Error(`Invalid cycle key "${cycleKey}" — expected YYYY-MM.`);
  const year = Number(match[1]);
  const month = Number(match[2]);
  if (month < 1 || month > 12) throw new Error(`Invalid cycle month in "${cycleKey}".`);

  const startYear = month === 1 ? year - 1 : year;
  const startMonth = month === 1 ? 12 : month - 1;
  const startDate = formatIsoDateParts(startYear, startMonth, 27);
  const endDate = formatIsoDateParts(year, month, 26);

  const startMs = Date.UTC(startYear, startMonth - 1, 27);
  const endMs = Date.UTC(year, month - 1, 26);
  const totalDays = Math.round((endMs - startMs) / 86_400_000) + 1;

  return {
    key: `${year}-${String(month).padStart(2, "0")}`,
    label: `${MONTH_NAMES[month - 1]} ${year} Cycle`,
    shortLabel: `${formatShortDateRangePart(startDate)} – ${formatShortDateRangePart(endDate)}`,
    startDate,
    endDate,
    year,
    month,
    totalDays,
  };
}

/**
 * Resolves the 27–26 attendance cycle containing any IST calendar date (`YYYY-MM-DD`).
 * - Dates on 1st–26th belong to the cycle ending on the 26th of that same month.
 * - Dates on 27th–end belong to the cycle ending on the 26th of the following month.
 * The work_date itself is NEVER shifted.
 */
export function getAttendanceCycleForDate(isoDate: string): AttendanceCycle {
  const { year, month, day } = parseIsoDateParts(isoDate);
  if (day <= 26) {
    return getAttendanceCycleByKey(`${year}-${String(month).padStart(2, "0")}`);
  }
  const nextYear = month === 12 ? year + 1 : year;
  const nextMonth = month === 12 ? 1 : month + 1;
  return getAttendanceCycleByKey(`${nextYear}-${String(nextMonth).padStart(2, "0")}`);
}

export function shiftAttendanceCycleKey(cycleKey: string, deltaMonths: number): string {
  const { year, month } = getAttendanceCycleByKey(cycleKey);
  const probe = new Date(Date.UTC(year, month - 1 + deltaMonths, 1));
  return `${probe.getUTCFullYear()}-${String(probe.getUTCMonth() + 1).padStart(2, "0")}`;
}

export function listAttendanceCycles(
  anchorIso: string,
  pastCount = 12,
  futureCount = 3,
): AttendanceCycle[] {
  const current = getAttendanceCycleForDate(anchorIso);
  const cycles: AttendanceCycle[] = [];
  for (let offset = futureCount; offset >= -pastCount; offset -= 1) {
    cycles.push(getAttendanceCycleByKey(shiftAttendanceCycleKey(current.key, offset)));
  }
  return cycles;
}

/** Default weekly schedule: Monday–Friday Working Day, Saturday–Sunday Weekly Off. */
export function getDefaultDayKind(
  isoDate: string,
  workingWeekdays: readonly number[] = DEFAULT_WORKING_WEEKDAYS,
): "working_day" | "weekly_off" {
  const dow = getDayOfWeekUtc(isoDate);
  return workingWeekdays.includes(dow) ? "working_day" : "weekly_off";
}

function overrideSpecificityScore(
  override: CalendarOverrideRecord,
  scope: CalendarScopeFilter | undefined,
): number {
  const dept = scope?.departmentId ?? null;
  const wt = scope?.workType ?? null;
  const proj = scope?.projectId ?? null;

  if (override.scopeType === "department") {
    return dept && override.departmentId === dept ? 4 : -1;
  }
  if (override.scopeType === "work_type") {
    return wt && override.workType === wt ? 3 : -1;
  }
  if (override.scopeType === "project") {
    return proj && override.projectId === proj ? 2 : -1;
  }
  // Organization-wide baseline override
  if (!override.projectId && !override.departmentId && !override.workType) {
    return 1;
  }
  return -1;
}

/**
 * Resolves any IST date against the organization's default weekly schedule
 * (Mon–Fri working, Sat/Sun weekly off) plus dated overrides.
 */
export function resolveCalendarDay(
  isoDate: string,
  overrides: readonly CalendarOverrideRecord[],
  scopeFilter?: CalendarScopeFilter,
  workingWeekdays: readonly number[] = DEFAULT_WORKING_WEEKDAYS,
): ResolvedCalendarDay {
  const dow = getDayOfWeekUtc(isoDate);
  const dayName = DAY_NAMES[dow] ?? "Monday";
  const shortDayName = SHORT_DAY_NAMES[dow] ?? "Mon";
  const defaultKind = getDefaultDayKind(isoDate, workingWeekdays);
  const cycleKey = getAttendanceCycleForDate(isoDate).key;

  let best: CalendarOverrideRecord | null = null;
  let bestScore = -1;

  for (const ov of overrides) {
    if (ov.calendarDate !== isoDate) continue;
    const score = overrideSpecificityScore(ov, scopeFilter);
    if (score < 0) continue;
    if (score > bestScore) {
      bestScore = score;
      best = ov;
    } else if (score === bestScore && best) {
      const aTs = best.updatedAt ?? best.createdAt ?? "";
      const bTs = ov.updatedAt ?? ov.createdAt ?? "";
      if (bTs > aTs) best = ov;
    }
  }

  const effectiveKind: CalendarDayKind = best ? best.kind : defaultKind;
  const isOverridden = best !== null;
  const isSpecialWorkingDay = defaultKind === "weekly_off" && effectiveKind === "working_day";

  return {
    date: isoDate,
    dayOfWeek: dow,
    dayName,
    shortDayName,
    defaultKind,
    effectiveKind,
    isOverridden,
    isSpecialWorkingDay,
    overrideId: best?.id ?? null,
    label: best?.label ?? (effectiveKind === "weekly_off" ? "Weekly Off" : null),
    reason: best?.reason ?? null,
    notes: best?.notes ?? null,
    scopeType: best?.scopeType ?? "organization",
    departmentId: best?.departmentId ?? null,
    workType: best?.workType ?? null,
    effectivePolicy: best?.effectivePolicy ?? "standard_10_00_ist",
    updatedBy: best?.updatedBy ?? null,
    updatedByName: best?.updatedByName ?? null,
    updatedAt: best?.updatedAt ?? best?.createdAt ?? null,
    cycleKey,
  };
}

/**
 * Generates a full Mon–Sun calendar month grid (35 or 42 cells) dynamically
 * without requiring manual creation of Mon–Fri working days.
 */
export function buildCalendarMonthGrid(
  year: number,
  month: number,
  overrides: readonly CalendarOverrideRecord[],
  todayIst: string,
  scopeFilter?: CalendarScopeFilter,
  workingWeekdays: readonly number[] = DEFAULT_WORKING_WEEKDAYS,
): CalendarMonthCell[] {
  const firstIso = formatIsoDateParts(year, month, 1);
  const firstDow = getDayOfWeekUtc(firstIso); // 0=Sun..6=Sat
  const leadingOffset = (firstDow + 6) % 7; // Mon=0..Sun=6
  const totalInMonth = daysInMonth(year, month);
  const totalCells = leadingOffset + totalInMonth > 35 ? 42 : 35;

  const startIso = addDaysIso(firstIso, -leadingOffset);
  const cells: CalendarMonthCell[] = [];
  for (let i = 0; i < totalCells; i += 1) {
    const iso = addDaysIso(startIso, i);
    const { year: cy, month: cm } = parseIsoDateParts(iso);
    const resolved = resolveCalendarDay(iso, overrides, scopeFilter, workingWeekdays);
    cells.push({
      ...resolved,
      isCurrentMonth: cy === year && cm === month,
      isToday: iso === todayIst,
    });
  }
  return cells;
}

export function summariseCalendarCycle(
  cycle: AttendanceCycle,
  overrides: readonly CalendarOverrideRecord[],
  scopeFilter?: CalendarScopeFilter,
  workingWeekdays: readonly number[] = DEFAULT_WORKING_WEEKDAYS,
): CalendarCycleStats {
  const dates = enumerateIsoDates(cycle.startDate, cycle.endDate);
  let standardWorkingDays = 0;
  let weeklyOffs = 0;
  let declaredHolidays = 0;
  let specialWorkingDays = 0;

  for (const d of dates) {
    const resolved = resolveCalendarDay(d, overrides, scopeFilter, workingWeekdays);
    if (resolved.effectiveKind === "holiday") {
      declaredHolidays += 1;
    } else if (resolved.effectiveKind === "weekly_off") {
      weeklyOffs += 1;
    } else if (resolved.isSpecialWorkingDay) {
      specialWorkingDays += 1;
    } else {
      standardWorkingDays += 1;
    }
  }

  return {
    cycle,
    totalCalendarDays: dates.length,
    standardWorkingDays,
    weeklyOffs,
    declaredHolidays,
    specialWorkingDays,
    totalScheduledWorkingDays: standardWorkingDays + specialWorkingDays,
  };
}

const CYCLE_DAY_STATUS_LABELS: Record<string, string> = {
  ...ATTENDANCE_STATUS_LABELS,
  holiday_worked: "Holiday (Worked)",
  weekly_off_worked: "Weekly Off (Worked)",
  not_checked_in: "Not Checked In",
  upcoming: "Upcoming",
};

/**
 * Builds the canonical attendance-cycle summary and date-wise drilldown for a single
 * employee across a 27–26 reporting period using real IST `work_date` records.
 */
export function buildEmployeeCycleReport(args: {
  cycle: AttendanceCycle;
  todayIst: string;
  employee: EmployeeCycleInputProfile;
  overrides: readonly CalendarOverrideRecord[];
  attendanceDays: readonly EmployeeCycleAttendanceRow[];
  breaksByDayId: ReadonlyMap<string, EmployeeCycleBreakRow[]>;
  approvedRequests: readonly EmployeeCycleApprovedRequest[];
  eodStatusByDayId?: ReadonlyMap<string, string> | undefined;
  workingWeekdays?: readonly number[] | undefined;
  /** Effective-dated shift policies; omitted = baseline 10:00–18:00. */
  shiftPolicies?: readonly ShiftPolicy[] | undefined;
  /** Effective-dated scheduled break policies so half-day boundaries match My Day & /team. */
  breakPolicies?: readonly BreakPolicy[] | undefined;
  now?: Date | undefined;
}): { summary: EmployeeCycleSummary; days: EmployeeCycleDrilldownDay[] } {
  const {
    cycle,
    todayIst,
    employee,
    overrides,
    attendanceDays,
    breaksByDayId,
    approvedRequests,
    eodStatusByDayId,
    workingWeekdays = DEFAULT_WORKING_WEEKDAYS,
    shiftPolicies = [],
    breakPolicies = [],
    now = new Date(),
  } = args;

  const attendanceByDate = new Map<string, EmployeeCycleAttendanceRow>();
  for (const att of attendanceDays) {
    if (!attendanceByDate.has(att.work_date)) {
      attendanceByDate.set(att.work_date, att);
    }
  }

  const dates = enumerateIsoDates(cycle.startDate, cycle.endDate);
  const days: EmployeeCycleDrilldownDay[] = [];

  let scheduledWorkingDays = 0;
  let presentDays = 0;
  let absentDays = 0;
  let lateDays = 0;
  let halfDays = 0;
  let approvedLeaveDays = 0;
  let halfDayLeaveCount = 0;
  let wfhDays = 0;
  let halfDayWfhCount = 0;
  let attendanceCorrections = 0;
  let missedCheckOuts = 0;
  let breakComplianceIssues = 0;
  let weeklyOffs = 0;
  let holidays = 0;
  let specialWorkingDays = 0;
  let totalWorkedMinutes = 0;

  const emptyMetrics: DayMetrics = {
    workedMinutes: 0,
    taskMinutes: 0,
    breakMinutes: 0,
    blockerMinutes: 0,
    coveredMinutes: 0,
    uncoveredMinutes: 0,
    unitsCompleted: 0,
    entryCount: 0,
    unsubmittedEntries: 0,
  };

  // Count approved attendance correction requests inside this cycle once per request.
  for (const req of approvedRequests) {
    if (req.status === "approved" && req.request_type === "attendance_correction") {
      if (req.end_date >= cycle.startDate && req.start_date <= cycle.endDate) {
        attendanceCorrections += 1;
      }
    }
  }

  for (const d of dates) {
    const resolved = resolveCalendarDay(
      d,
      overrides,
      { departmentId: employee.departmentId, workType: employee.workType },
      workingWeekdays,
    );
    const att = attendanceByDate.get(d);
    const dayBreaks = att ? (breaksByDayId.get(att.id) ?? []) : [];

    const matchingReqs = approvedRequests.filter(
      (r) => r.status === "approved" && r.start_date <= d && r.end_date >= d,
    );
    const hasLeaveReq = matchingReqs.some((r) => r.request_type === "leave");
    const hasWfhReq = matchingReqs.some((r) => r.request_type === "wfh");
    const hasCorrectionReq = matchingReqs.some((r) => r.request_type === "attendance_correction");

    const withinTenure =
      (!employee.joiningDate || d >= employee.joiningDate) &&
      (!employee.lastWorkingDate || d <= employee.lastWorkingDate);

    // Explicit per-day exception or org calendar day type
    let effectiveDayType: CalendarDayKind = resolved.effectiveKind;
    if (att?.exception_type === "holiday") effectiveDayType = "holiday";
    else if (att?.exception_type === "weekly_off") effectiveDayType = "weekly_off";

    const shift = resolveShiftPolicy(shiftPolicies, d, employee.userId);
    const resolvedBreaks = resolveApplicableBreakPolicies(breakPolicies, d, {
      userId: employee.userId,
      departmentId: employee.departmentId,
      workType: employee.workType,
    });
    const schedule = resolveEffectiveDailySchedule(
      shift,
      resolvedBreaks.map((b) => ({
        name: b.name,
        category: b.category,
        startTime: b.startTime,
        endTime: b.endTime,
      })),
      matchingReqs,
    );
    const baseLabel =
      CALENDAR_POLICY_LABELS[resolved.effectivePolicy as CalendarEffectivePolicy] ??
      CALENDAR_POLICY_LABELS.standard_10_00_ist;
    const policyLabel =
      resolved.effectivePolicy === "standard_10_00_ist" ? `${baseLabel} (${shift.rangeLabel})` : baseLabel;

    const approvedExceptionParts: string[] = [];
    if (schedule.hasFullDayLeave || att?.exception_type === "leave") {
      approvedExceptionParts.push("Approved Leave");
    } else if (schedule.halfDayLeaveSession) {
      approvedExceptionParts.push(
        formatRequestDurationLabel("leave", "half_day", schedule.halfDayLeaveSession),
      );
    } else if (hasLeaveReq) {
      approvedExceptionParts.push("Approved Leave");
    }

    if (schedule.hasFullDayWfh || att?.work_mode === "wfh") {
      approvedExceptionParts.push(
        schedule.halfDayWfhSession
          ? formatRequestDurationLabel("wfh", "half_day", schedule.halfDayWfhSession)
          : "WFH",
      );
    } else if (schedule.halfDayWfhSession) {
      approvedExceptionParts.push(
        formatRequestDurationLabel("wfh", "half_day", schedule.halfDayWfhSession),
      );
    } else if (hasWfhReq) {
      approvedExceptionParts.push("WFH");
    }

    if (hasCorrectionReq) approvedExceptionParts.push("Attendance Correction");
    const approvedException = approvedExceptionParts.length > 0 ? approvedExceptionParts.join(", ") : null;

    if (att?.check_in_at) {
      const metrics = computeDayMetricsInMemory(
        { check_in_at: att.check_in_at, check_out_at: att.check_out_at, work_date: d },
        [],
        dayBreaks.map((b) => ({ started_at: b.started_at, ended_at: b.ended_at })),
        [],
        now.getTime(),
        todayIst,
      );
      totalWorkedMinutes += metrics.workedMinutes;

      const breakEval = evaluateBreakCompliance(dayBreaks, d, now);
      if (breakEval.breakStatus === "late_return" || breakEval.breakStatus === "overdue") {
        breakComplianceIssues += 1;
      }

      const breakLabel =
        breakEval.breakStatus === "not_started"
          ? "No Breaks"
          : breakEval.breakStatus === "completed_on_time"
            ? "On Time"
            : breakEval.breakStatus.replace(/_/g, " ");

      if (effectiveDayType === "holiday") {
        holidays += 1;
        days.push({
          date: d,
          dayName: resolved.shortDayName,
          dayType: "holiday",
          isSpecialWorkingDay: false,
          dayLabel: resolved.label ?? "Company Holiday",
          scheduledShift: "Holiday (Check-In Preserved)",
          checkInAt: att.check_in_at,
          checkOutAt: att.check_out_at,
          attendanceStatus: "holiday_worked",
          attendanceStatusLabel: CYCLE_DAY_STATUS_LABELS["holiday_worked"]!,
          workMode: att.work_mode,
          lateMinutes: 0,
          workedMinutes: metrics.workedMinutes,
          workedHours: Math.round((metrics.workedMinutes / 60) * 100) / 100,
          breakCompliance: breakLabel,
          approvedException,
          isHistoricalCheckInPreserved: true,
        });
        continue;
      }

      if (effectiveDayType === "weekly_off") {
        weeklyOffs += 1;
        days.push({
          date: d,
          dayName: resolved.shortDayName,
          dayType: "weekly_off",
          isSpecialWorkingDay: false,
          dayLabel: resolved.label ?? "Weekly Off",
          scheduledShift: "Weekly Off (Check-In Preserved)",
          checkInAt: att.check_in_at,
          checkOutAt: att.check_out_at,
          attendanceStatus: "weekly_off_worked",
          attendanceStatusLabel: CYCLE_DAY_STATUS_LABELS["weekly_off_worked"]!,
          workMode: att.work_mode,
          lateMinutes: 0,
          workedMinutes: metrics.workedMinutes,
          workedHours: Math.round((metrics.workedMinutes / 60) * 100) / 100,
          breakCompliance: breakLabel,
          approvedException,
          isHistoricalCheckInPreserved: true,
        });
        continue;
      }

      // Scheduled Working Day (including Special Working Sat/Sun)
      if (withinTenure) {
        scheduledWorkingDays += 1;
        if (resolved.isSpecialWorkingDay) specialWorkingDays += 1;
      }

      const punctuality = evaluateMorningPunctuality(
        att.check_in_at,
        d,
        now,
        "none",
        schedule.effectiveRequiredCheckIn,
      );
      if (punctuality.arrivalStatus === "late") lateDays += 1;

      const effectiveReqMinutes = schedule.halfDayLeaveSession
        ? schedule.effectiveRequiredMinutes
        : (att.required_minutes ?? 480);

      const eodStatus = eodStatusByDayId?.get(att.id) ?? "submitted";
      const derived = deriveDayStatusInMemory(
        {
          work_date: d,
          check_in_at: att.check_in_at,
          check_out_at: att.check_out_at,
          required_minutes: effectiveReqMinutes,
          exception_type: "none",
        },
        metrics.workedMinutes > 0 ? metrics : emptyMetrics,
        eodStatus,
        todayIst,
        false,
      );

      presentDays += 1;
      if (schedule.halfDayLeaveSession) {
        approvedLeaveDays += 0.5;
        halfDayLeaveCount += 1;
      } else if (derived === "half_day") {
        halfDays += 1;
      }
      if (derived === "missed_check_out") missedCheckOuts += 1;

      if (schedule.halfDayWfhSession) {
        wfhDays += 0.5;
        halfDayWfhCount += 1;
      } else if (att.work_mode === "wfh" || schedule.hasFullDayWfh || hasWfhReq) {
        wfhDays += 1;
      }

      days.push({
        date: d,
        dayName: resolved.shortDayName,
        dayType: "working_day",
        isSpecialWorkingDay: resolved.isSpecialWorkingDay,
        dayLabel: resolved.isSpecialWorkingDay ? (resolved.label ?? "Special Working Day") : resolved.label,
        scheduledShift: policyLabel,
        checkInAt: att.check_in_at,
        checkOutAt: att.check_out_at,
        attendanceStatus: derived,
        attendanceStatusLabel: CYCLE_DAY_STATUS_LABELS[derived] ?? derived,
        workMode: att.work_mode,
        lateMinutes: punctuality.minutesLate,
        workedMinutes: metrics.workedMinutes,
        workedHours: Math.round((metrics.workedMinutes / 60) * 100) / 100,
        breakCompliance: breakLabel,
        approvedException,
        isHistoricalCheckInPreserved: false,
      });
      continue;
    }

    // No check-in recorded on date `d`
    if (effectiveDayType === "holiday") {
      holidays += 1;
      days.push({
        date: d,
        dayName: resolved.shortDayName,
        dayType: "holiday",
        isSpecialWorkingDay: false,
        dayLabel: resolved.label ?? "Company Holiday",
        scheduledShift: "Holiday",
        checkInAt: null,
        checkOutAt: null,
        attendanceStatus: "holiday",
        attendanceStatusLabel: "Holiday",
        workMode: null,
        lateMinutes: 0,
        workedMinutes: 0,
        workedHours: 0,
        breakCompliance: "—",
        approvedException,
        isHistoricalCheckInPreserved: false,
      });
      continue;
    }

    if (effectiveDayType === "weekly_off") {
      weeklyOffs += 1;
      days.push({
        date: d,
        dayName: resolved.shortDayName,
        dayType: "weekly_off",
        isSpecialWorkingDay: false,
        dayLabel: resolved.label ?? "Weekly Off",
        scheduledShift: "Weekly Off",
        checkInAt: null,
        checkOutAt: null,
        attendanceStatus: "weekly_off",
        attendanceStatusLabel: "Weekly Off",
        workMode: null,
        lateMinutes: 0,
        workedMinutes: 0,
        workedHours: 0,
        breakCompliance: "—",
        approvedException,
        isHistoricalCheckInPreserved: false,
      });
      continue;
    }

    // Working day without check-in
    if (withinTenure) {
      scheduledWorkingDays += 1;
      if (resolved.isSpecialWorkingDay) specialWorkingDays += 1;
    }

    if (schedule.hasFullDayLeave || (!schedule.halfDayLeaveSession && (hasLeaveReq || att?.exception_type === "leave"))) {
      approvedLeaveDays += 1;
      days.push({
        date: d,
        dayName: resolved.shortDayName,
        dayType: "working_day",
        isSpecialWorkingDay: resolved.isSpecialWorkingDay,
        dayLabel: resolved.isSpecialWorkingDay ? (resolved.label ?? "Special Working Day") : resolved.label,
        scheduledShift: policyLabel,
        checkInAt: null,
        checkOutAt: null,
        attendanceStatus: "on_leave",
        attendanceStatusLabel: "Approved Leave",
        workMode: null,
        lateMinutes: 0,
        workedMinutes: 0,
        workedHours: 0,
        breakCompliance: "—",
        approvedException: approvedException ?? "Approved Leave",
        isHistoricalCheckInPreserved: false,
      });
      continue;
    }

    if (schedule.halfDayLeaveSession && withinTenure) {
      approvedLeaveDays += 0.5;
      halfDayLeaveCount += 1;
    }
    if (schedule.halfDayWfhSession && withinTenure) {
      wfhDays += 0.5;
      halfDayWfhCount += 1;
    } else if (schedule.hasFullDayWfh && withinTenure) {
      wfhDays += 1;
    }

    if (!withinTenure) {
      days.push({
        date: d,
        dayName: resolved.shortDayName,
        dayType: "working_day",
        isSpecialWorkingDay: resolved.isSpecialWorkingDay,
        dayLabel: resolved.label,
        scheduledShift: "Not Active on Date",
        checkInAt: null,
        checkOutAt: null,
        attendanceStatus: "upcoming",
        attendanceStatusLabel: "Outside Tenure",
        workMode: null,
        lateMinutes: 0,
        workedMinutes: 0,
        workedHours: 0,
        breakCompliance: "—",
        approvedException: null,
        isHistoricalCheckInPreserved: false,
      });
      continue;
    }

    if (d < todayIst) {
      absentDays += 1;
      days.push({
        date: d,
        dayName: resolved.shortDayName,
        dayType: "working_day",
        isSpecialWorkingDay: resolved.isSpecialWorkingDay,
        dayLabel: resolved.isSpecialWorkingDay ? (resolved.label ?? "Special Working Day") : resolved.label,
        scheduledShift: policyLabel,
        checkInAt: null,
        checkOutAt: null,
        attendanceStatus: "absent",
        attendanceStatusLabel: "Absent",
        workMode: null,
        lateMinutes: 0,
        workedMinutes: 0,
        workedHours: 0,
        breakCompliance: "—",
        approvedException,
        isHistoricalCheckInPreserved: false,
      });
    } else if (d === todayIst) {
      days.push({
        date: d,
        dayName: resolved.shortDayName,
        dayType: "working_day",
        isSpecialWorkingDay: resolved.isSpecialWorkingDay,
        dayLabel: resolved.isSpecialWorkingDay ? (resolved.label ?? "Special Working Day") : resolved.label,
        scheduledShift: policyLabel,
        checkInAt: null,
        checkOutAt: null,
        attendanceStatus: "not_checked_in",
        attendanceStatusLabel: "Not Checked In",
        workMode: null,
        lateMinutes: 0,
        workedMinutes: 0,
        workedHours: 0,
        breakCompliance: "—",
        approvedException,
        isHistoricalCheckInPreserved: false,
      });
    } else {
      days.push({
        date: d,
        dayName: resolved.shortDayName,
        dayType: "working_day",
        isSpecialWorkingDay: resolved.isSpecialWorkingDay,
        dayLabel: resolved.isSpecialWorkingDay ? (resolved.label ?? "Special Working Day") : resolved.label,
        scheduledShift: policyLabel,
        checkInAt: null,
        checkOutAt: null,
        attendanceStatus: "upcoming",
        attendanceStatusLabel: "Upcoming",
        workMode: null,
        lateMinutes: 0,
        workedMinutes: 0,
        workedHours: 0,
        breakCompliance: "—",
        approvedException,
        isHistoricalCheckInPreserved: false,
      });
    }
  }

  return {
    summary: {
      userId: employee.userId,
      employeeCode: employee.employeeCode,
      fullName: employee.fullName,
      workEmail: employee.workEmail,
      departmentId: employee.departmentId,
      departmentName: employee.departmentName,
      workType: employee.workType,
      category: employee.category,
      designation: employee.designation,
      cycleStart: cycle.startDate,
      cycleEnd: cycle.endDate,
      scheduledWorkingDays,
      presentDays,
      absentDays,
      lateDays,
      halfDays,
      approvedLeaveDays,
      halfDayLeaveCount,
      wfhDays,
      halfDayWfhCount,
      attendanceCorrections,
      missedCheckOuts,
      breakComplianceIssues,
      weeklyOffs,
      holidays,
      specialWorkingDays,
      totalWorkedMinutes,
      totalWorkedHours: Math.round((totalWorkedMinutes / 60) * 100) / 100,
    },
    days,
  };
}

export type CycleExportRow = Record<string, string | number | null>;

/** Payroll-ready summary export rows matching exact Section 13 schema. */
export function toCycleSummaryExportRows(
  summaries: readonly EmployeeCycleSummary[],
): CycleExportRow[] {
  return summaries.map((s) => ({
    "Employee ID": s.employeeCode ?? "",
    "Employee Name": s.fullName,
    Department: s.departmentName ?? "",
    "Work Type": s.workType,
    "Cycle Start": s.cycleStart,
    "Cycle End": s.cycleEnd,
    "Scheduled Working Days": s.scheduledWorkingDays,
    "Present Days": s.presentDays,
    "Absent Days": s.absentDays,
    "Late Days": s.lateDays,
    "Approved Leave Days": s.approvedLeaveDays,
    "Weekly Offs": s.weeklyOffs,
    Holidays: s.holidays,
    "Half Days": s.halfDays,
    "Total Worked Hours": s.totalWorkedHours,
    "Break Exceptions": s.breakComplianceIssues,
    "Attendance Corrections": s.attendanceCorrections,
  }));
}

function formatIstTimeOnly(iso: string | null): string {
  if (!iso) return "";
  return new Date(iso).toLocaleTimeString("en-IN", {
    timeZone: "Asia/Kolkata",
    hour: "2-digit",
    minute: "2-digit",
    hour12: true,
  });
}

export function toEmployeeDrilldownExportRows(
  employee: EmployeeCycleSummary,
  days: readonly EmployeeCycleDrilldownDay[],
): CycleExportRow[] {
  return days.map((day) => ({
    "Employee ID": employee.employeeCode ?? "",
    "Employee Name": employee.fullName,
    Department: employee.departmentName ?? "",
    "Work Type": employee.workType,
    Date: day.date,
    Day: day.dayName,
    "Day Type": day.isSpecialWorkingDay
      ? "Special Working Day"
      : CALENDAR_KIND_LABELS[day.dayType],
    "Holiday / Note": day.dayLabel ?? "",
    "Scheduled Shift": day.scheduledShift,
    "Check-In (IST)": formatIstTimeOnly(day.checkInAt),
    "Check-Out (IST)": formatIstTimeOnly(day.checkOutAt),
    "Attendance Status": day.attendanceStatusLabel,
    "Late Minutes": day.lateMinutes,
    "Worked Hours": day.workedHours,
    "Break Compliance": day.breakCompliance,
    "Approved Leave / Exception": day.approvedException ?? "",
  }));
}
