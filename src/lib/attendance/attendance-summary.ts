import {
  DEFAULT_CALENDAR_SETTINGS,
  enumerateIsoDates,
  resolveCalendarDay,
  type CalendarOverrideRecord,
  type CalendarSettings,
} from "../calendar/company-calendar";

export { enumerateIsoDates };

export type ActiveWorkforceMember = {
  userId: string;
  fullName: string;
  employeeCode: string | null;
  workEmail: string | null;
  departmentId: string | null;
  departmentName: string | null;
  role: string;
  workType: string;
  category: string;
  designation: string | null;
  employmentStatus: string;
  accountStatus: string;
  joiningDate: string | null;
};

export type AttendanceDataQuality = {
  duplicateRowsRemoved: number;
  ineligibleCheckInsExcluded: number;
  checkedInExceedsExpected: boolean;
};

export type WorkforceSummary = {
  mode: "single_day" | "multi_day";
  activeWorkforceCount: number;
  expectedEmployeeDays: number;
  checkedInEmployeeDays: number;
  workingDaysInRange: number;
  calendarDaysInRange: number;
  // 8 Workforce KPI metrics
  expectedTotal: number;
  checkedInCount: number;
  onTimeArrivals: number;
  lateArrivals: number;
  currentlyOnBreak: number;
  overdueBreaks: number;
  checkedOutCount: number;
  missingCheckIns: number;
  notCheckedInCount: number;
  // Excused vs unexcused distinctions
  approvedLeaveCount: number;
  halfDayLeaveEquivalents: number;
  halfDayWfhEquivalents: number;
  approvedWfhCount: number;
  approvedExceptionsCount: number;
  uniquePeopleCount: number;
  exemptNonWorkingCount: number;
  unexcusedAbsencesCount: number;
  exemptCheckInsCount: number;
  lateReturnBreaksCount: number;
  attendancePct: number | null;
  dataQuality: AttendanceDataQuality;
  // Aggregated hours and numbers
  days: number;
  people: number;
  workedHours: number;
  uncoveredMinutes: number;
  unitsCompleted: number;
  avgAchievementPct: number | null;
  byStatus: Record<string, number>;
  problemDays: number;
};

export type AttendanceSummaryRowLike = {
  userId: string;
  workDate: string;
  checkInAt: string | null;
  checkOutAt: string | null;
  status: string;
  arrivalStatus: string;
  hasActiveBreak: boolean;
  hasOverdueBreak: boolean;
  breakOvertimeMinutes: number;
  metrics: {
    workedMinutes: number;
    uncoveredMinutes: number;
  };
  achievement: {
    unitsCompleted: number;
    dailyAchievementPct: number | null;
  };
};

const ROLE_PRECEDENCE = ["founder", "admin", "hr", "manager", "lead", "employee"] as const;

export function pickPrimaryRole(roles: readonly string[]): string {
  const nonSa = roles.filter((r) => r && r !== "super_admin");
  for (const r of ROLE_PRECEDENCE) {
    if (nonSa.includes(r)) return r;
  }
  return nonSa[0] ?? "employee";
}

/**
 * Authoritative rule for active workforce eligibility:
 * - Never Super Admin (protected identity)
 * - `employment_status === "active"` (excludes inactive, exited, resigned, terminated, completed, etc.)
 * - `account_status !== "deactivated"` (includes verified active plus invited/activated/profile_pending/under_verification active staff)
 */
export function isEligibleActiveWorkforceProfile(
  profile: {
    id: string;
    employment_status?: string | null;
    account_status?: string | null;
  },
  protectedIds: ReadonlySet<string>,
): boolean {
  if (!profile?.id) return false;
  if (protectedIds.has(profile.id)) return false;
  if (profile.employment_status !== "active") return false;
  if (profile.account_status === "deactivated") return false;
  return true;
}

export function formatAttendancePct(pct: number | null | undefined): string {
  if (pct == null || Number.isNaN(pct)) return "N/A";
  const rounded = Math.round(pct * 10) / 10;
  return Number.isInteger(rounded) ? `${rounded}%` : `${rounded.toFixed(1)}%`;
}

export function deduplicateAttendanceDayRows<
  T extends { user_id: string; work_date: string; check_in_at: string | null; check_out_at?: string | null },
>(rawRows: readonly T[]): { rows: T[]; duplicateCount: number } {
  const byKey = new Map<string, T>();
  let duplicateCount = 0;

  for (const row of rawRows) {
    const key = `${row.user_id}|${row.work_date}`;
    const existing = byKey.get(key);
    if (!existing) {
      byKey.set(key, row);
      continue;
    }
    duplicateCount += 1;
    const existingHasIn = Boolean(existing.check_in_at);
    const candidateHasIn = Boolean(row.check_in_at);
    if (!existingHasIn && candidateHasIn) {
      byKey.set(key, row);
      continue;
    }
    if (existingHasIn === candidateHasIn && !existing.check_out_at && row.check_out_at) {
      byKey.set(key, row);
    }
  }

  return { rows: Array.from(byKey.values()), duplicateCount };
}

function deduplicateSummaryRows<T extends AttendanceSummaryRowLike>(
  rawRows: readonly T[],
): { rows: T[]; duplicateCount: number } {
  const byKey = new Map<string, T>();
  let duplicateCount = 0;

  for (const row of rawRows) {
    const key = `${row.userId}|${row.workDate}`;
    const existing = byKey.get(key);
    if (!existing) {
      byKey.set(key, row);
      continue;
    }
    duplicateCount += 1;
    if (!existing.checkInAt && row.checkInAt) {
      byKey.set(key, row);
    } else if (Boolean(existing.checkInAt) === Boolean(row.checkInAt) && !existing.checkOutAt && row.checkOutAt) {
      byKey.set(key, row);
    }
  }

  return { rows: Array.from(byKey.values()), duplicateCount };
}

export function computeAttendanceSummary(params: {
  from: string;
  to: string;
  today: string;
  eligibleMembers: readonly ActiveWorkforceMember[];
  rows: readonly AttendanceSummaryRowLike[];
  approvedLeaveKeys?: ReadonlySet<string>;
  approvedHalfDayLeaveKeys?: ReadonlySet<string>;
  approvedHalfDayWfhKeys?: ReadonlySet<string>;
  approvedFullDayWfhKeys?: ReadonlySet<string>;
  eligibleMemberDateKeys?: ReadonlySet<string> | null;
  calendarSettings?: CalendarSettings;
  calendarOverrides?: readonly CalendarOverrideRecord[];
  duplicateRowsRemoved?: number;
  ineligibleCheckInsExcluded?: number;
}): WorkforceSummary {
  const {
    from,
    to,
    today,
    eligibleMembers,
    rows: inputRows,
    approvedLeaveKeys = new Set<string>(),
    approvedHalfDayLeaveKeys = new Set<string>(),
    approvedHalfDayWfhKeys = new Set<string>(),
    approvedFullDayWfhKeys = new Set<string>(),
    eligibleMemberDateKeys = null,
    calendarSettings = DEFAULT_CALENDAR_SETTINGS,
    calendarOverrides = [],
    duplicateRowsRemoved: preDedupCount = 0,
    ineligibleCheckInsExcluded: preIneligibleCount = 0,
  } = params;

  const isSingleDay = from === to;
  const mode: "single_day" | "multi_day" = isSingleDay ? "single_day" : "multi_day";

  const uniqueMembersMap = new Map<string, ActiveWorkforceMember>();
  for (const m of eligibleMembers) {
    if (!uniqueMembersMap.has(m.userId)) uniqueMembersMap.set(m.userId, m);
  }
  const uniqueMembers = Array.from(uniqueMembersMap.values());

  const { rows: dedupedRows, duplicateCount: postDedupCount } = deduplicateSummaryRows(inputRows);
  const duplicateRowsRemoved = preDedupCount + postDedupCount;

  const eligibleRows: AttendanceSummaryRowLike[] = [];
  let ineligibleCheckInsExcluded = preIneligibleCount;
  const eligibleRowByKey = new Map<string, AttendanceSummaryRowLike>();

  for (const r of dedupedRows) {
    if (r.workDate < from || r.workDate > to) continue;
    const key = `${r.userId}|${r.workDate}`;
    const inMemberSet = uniqueMembersMap.has(r.userId);
    const inDateScope = !eligibleMemberDateKeys || eligibleMemberDateKeys.has(key);
    if (!inMemberSet || !inDateScope) {
      if (r.checkInAt != null) ineligibleCheckInsExcluded += 1;
      continue;
    }
    eligibleRows.push(r);
    eligibleRowByKey.set(key, r);
  }

  const realActivityRows = eligibleRows.filter((r) => !(r as { isSyntheticUnrecorded?: boolean }).isSyntheticUnrecorded);
  const activePeopleWithRows = new Set(eligibleRows.filter((r) => r.checkInAt != null).map((r) => r.userId));
  const workedMinutes = realActivityRows.reduce((s, r) => s + r.metrics.workedMinutes, 0);
  const uncoveredMinutes = realActivityRows.reduce((s, r) => s + r.metrics.uncoveredMinutes, 0);
  const unitsCompleted = realActivityRows.reduce((s, r) => s + r.achievement.unitsCompleted, 0);
  const withPct = realActivityRows.filter((r) => r.achievement.dailyAchievementPct != null);
  const avgAchievementPct =
    withPct.length > 0
      ? Math.round(
          (withPct.reduce((s, r) => s + (r.achievement.dailyAchievementPct ?? 0), 0) / withPct.length) *
            10,
        ) / 10
      : null;

  const byStatus: Record<string, number> = {};
  for (const row of eligibleRows) {
    byStatus[row.status] = (byStatus[row.status] ?? 0) + 1;
  }

  const problemDays = eligibleRows.filter(
    (r) =>
      r.status === "review_required" ||
      r.status === "missed_check_out" ||
      r.status === "half_day" ||
      r.status === "present_hours_incomplete",
  ).length;

  const activeWorkforceCount = uniqueMembers.length;
  const checkedInRows = eligibleRows.filter((r) => r.checkInAt != null);
  const checkedInCount = checkedInRows.length;
  const onTimeArrivals = checkedInRows.filter((r) => r.arrivalStatus === "on_time").length;
  const lateArrivals = checkedInRows.filter((r) => r.arrivalStatus === "late").length;
  const exemptCheckInsCount = Math.max(0, checkedInCount - onTimeArrivals - lateArrivals);
  const checkedOutCount = eligibleRows.filter((r) => r.checkOutAt != null).length;

  const activeBreakUsers = new Set(eligibleRows.filter((r) => r.hasActiveBreak).map((r) => r.userId));
  const overdueBreakUsers = new Set(
    eligibleRows.filter((r) => r.hasActiveBreak && r.hasOverdueBreak).map((r) => r.userId),
  );
  const lateReturnBreakUsers = new Set(
    eligibleRows.filter((r) => !r.hasActiveBreak && r.breakOvertimeMinutes > 0).map((r) => r.userId),
  );

  const datesInRange = enumerateIsoDates(from, to);
  const evaluatedDates = datesInRange.filter((d) => d <= today);
  const workingDaysInRange = evaluatedDates.filter((d) => {
    const cal = resolveCalendarDay(d, calendarOverrides, undefined, calendarSettings.defaultWorkingWeekdays);
    return cal.effectiveKind === "working_day";
  }).length;

  if (isSingleDay) {
    const activeMembersForDay = eligibleMemberDateKeys
      ? uniqueMembers.filter((m) => eligibleMemberDateKeys.has(`${m.userId}|${from}`))
      : uniqueMembers;
    const activeCountForDay = activeMembersForDay.length;
    const expectedTotal = activeCountForDay;
    const checkedInUserIds = new Set(checkedInRows.map((r) => r.userId));

    let approvedLeaveCount = 0;
    let halfDayLeaveCount = 0;
    let halfDayWfhCount = 0;
    let approvedWfhCount = 0;
    let approvedExceptionsCount = 0;
    let exemptNonWorkingCount = 0;
    let unexcusedAbsencesCount = 0;
    let expectedEmployeeDays = 0;

    for (const member of activeMembersForDay) {
      const key = `${member.userId}|${from}`;
      const existingRow = eligibleRowByKey.get(key);
      const isFullLeave =
        approvedLeaveKeys.has(key) ||
        existingRow?.arrivalStatus === "on_leave" ||
        existingRow?.status === "on_leave";
      const isHalfLeave = !isFullLeave && approvedHalfDayLeaveKeys.has(key);
      const isFullWfh = approvedFullDayWfhKeys.has(key);
      const isHalfWfh = !isFullWfh && approvedHalfDayWfhKeys.has(key);
      const cal = resolveCalendarDay(
        from,
        calendarOverrides,
        { departmentId: member.departmentId, workType: member.workType },
        calendarSettings.defaultWorkingWeekdays,
      );
      const isCalOff =
        cal.effectiveKind === "holiday" ||
        cal.effectiveKind === "weekly_off" ||
        existingRow?.arrivalStatus === "holiday" ||
        existingRow?.arrivalStatus === "weekly_off";

      if (from <= today && !isFullLeave && !isCalOff) {
        expectedEmployeeDays += 1;
      }

      if (!isCalOff) {
        if (isHalfLeave) halfDayLeaveCount += 1;
        if (isHalfWfh) {
          halfDayWfhCount += 1;
          approvedWfhCount += 1;
        } else if (isFullWfh) {
          approvedWfhCount += 1;
        }
        if (isFullLeave || isHalfLeave || isFullWfh || isHalfWfh) {
          approvedExceptionsCount += 1;
        }
      }

      if (checkedInUserIds.has(member.userId)) continue;

      if (isFullLeave) {
        approvedLeaveCount += 1;
      } else if (isCalOff) {
        exemptNonWorkingCount += 1;
      } else if (from <= today) {
        unexcusedAbsencesCount += 1;
      }
    }

    const notCheckedInCount = Math.max(0, expectedTotal - checkedInCount);
    const attendancePct =
      expectedTotal > 0 ? Math.round((checkedInCount / expectedTotal) * 1000) / 10 : null;

    return {
      mode,
      activeWorkforceCount: activeCountForDay,
      expectedEmployeeDays,
      checkedInEmployeeDays: checkedInCount,
      workingDaysInRange,
      calendarDaysInRange: datesInRange.length,
      expectedTotal,
      checkedInCount,
      onTimeArrivals,
      lateArrivals,
      currentlyOnBreak: activeBreakUsers.size,
      overdueBreaks: overdueBreakUsers.size,
      checkedOutCount,
      missingCheckIns: notCheckedInCount,
      notCheckedInCount,
      approvedLeaveCount,
      halfDayLeaveEquivalents: halfDayLeaveCount * 0.5,
      halfDayWfhEquivalents: halfDayWfhCount * 0.5,
      approvedWfhCount,
      approvedExceptionsCount,
      uniquePeopleCount: activeCountForDay,
      exemptNonWorkingCount,
      unexcusedAbsencesCount,
      exemptCheckInsCount,
      lateReturnBreaksCount: lateReturnBreakUsers.size,
      attendancePct,
      dataQuality: {
        duplicateRowsRemoved,
        ineligibleCheckInsExcluded,
        checkedInExceedsExpected: checkedInCount > expectedTotal,
      },
      days: realActivityRows.length,
      people: activePeopleWithRows.size,
      workedHours: Math.round((workedMinutes / 60) * 10) / 10,
      uncoveredMinutes,
      unitsCompleted,
      avgAchievementPct,
      byStatus,
      problemDays,
    };
  }

  // Multi-day aggregation: distinct employee-days (working days only, excluding weekly offs, holidays, full-day approved leaves).
  // Half-day leave still expects attendance for the working half; half-day leave adds 0.5d leave equivalent.
  let expectedEmployeeDays = 0;
  let approvedLeaveCount = 0;
  let halfDayLeaveCount = 0;
  let halfDayWfhCount = 0;
  let approvedWfhCount = 0;
  let approvedExceptionsCount = 0;
  let exemptNonWorkingCount = 0;
  let unexcusedAbsencesCount = 0;
  const scopedPeopleSet = new Set<string>();

  for (const d of evaluatedDates) {
    for (const member of uniqueMembers) {
      const key = `${member.userId}|${d}`;
      if (eligibleMemberDateKeys && !eligibleMemberDateKeys.has(key)) continue;
      scopedPeopleSet.add(member.userId);
      const existingRow = eligibleRowByKey.get(key);
      const isFullLeave =
        approvedLeaveKeys.has(key) ||
        existingRow?.arrivalStatus === "on_leave" ||
        existingRow?.status === "on_leave";
      const isHalfLeave = !isFullLeave && approvedHalfDayLeaveKeys.has(key);
      const isFullWfh = approvedFullDayWfhKeys.has(key);
      const isHalfWfh = !isFullWfh && approvedHalfDayWfhKeys.has(key);
      const cal = resolveCalendarDay(
        d,
        calendarOverrides,
        { departmentId: member.departmentId, workType: member.workType },
        calendarSettings.defaultWorkingWeekdays,
      );
      const isCalOff =
        cal.effectiveKind === "holiday" ||
        cal.effectiveKind === "weekly_off" ||
        existingRow?.arrivalStatus === "holiday" ||
        existingRow?.arrivalStatus === "weekly_off";

      if (isCalOff) {
        exemptNonWorkingCount += 1;
        continue;
      }
      if (isFullLeave) {
        approvedLeaveCount += 1;
        approvedExceptionsCount += 1;
        continue;
      }
      if (isHalfLeave) halfDayLeaveCount += 1;
      if (isHalfWfh) {
        halfDayWfhCount += 1;
        approvedWfhCount += 1;
      } else if (isFullWfh) {
        approvedWfhCount += 1;
      }
      if (isHalfLeave || isFullWfh || isHalfWfh) {
        approvedExceptionsCount += 1;
      }

      expectedEmployeeDays += 1;
      if (!existingRow?.checkInAt) {
        unexcusedAbsencesCount += 1;
      }
    }
  }

  const notCheckedInCount = Math.max(0, expectedEmployeeDays - checkedInCount);
  const attendancePct =
    expectedEmployeeDays > 0
      ? Math.round((checkedInCount / expectedEmployeeDays) * 1000) / 10
      : null;

  return {
    mode,
    activeWorkforceCount,
    expectedEmployeeDays,
    checkedInEmployeeDays: checkedInCount,
    workingDaysInRange,
    calendarDaysInRange: datesInRange.length,
    expectedTotal: expectedEmployeeDays,
    checkedInCount,
    onTimeArrivals,
    lateArrivals,
    currentlyOnBreak: activeBreakUsers.size,
    overdueBreaks: overdueBreakUsers.size,
    checkedOutCount,
    missingCheckIns: notCheckedInCount,
    notCheckedInCount,
    approvedLeaveCount,
    halfDayLeaveEquivalents: halfDayLeaveCount * 0.5,
    halfDayWfhEquivalents: halfDayWfhCount * 0.5,
    approvedWfhCount,
    approvedExceptionsCount,
    uniquePeopleCount: eligibleMemberDateKeys ? scopedPeopleSet.size : activeWorkforceCount,
    exemptNonWorkingCount,
    unexcusedAbsencesCount,
    exemptCheckInsCount,
    lateReturnBreaksCount: lateReturnBreakUsers.size,
    attendancePct,
    dataQuality: {
      duplicateRowsRemoved,
      ineligibleCheckInsExcluded,
      checkedInExceedsExpected: checkedInCount > expectedEmployeeDays,
    },
    days: realActivityRows.length,
    people: activePeopleWithRows.size,
    workedHours: Math.round((workedMinutes / 60) * 10) / 10,
    uncoveredMinutes,
    unitsCompleted,
    avgAchievementPct,
    byStatus,
    problemDays,
  };
}
