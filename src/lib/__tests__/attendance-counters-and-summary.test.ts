import { describe, expect, it } from "vitest";
import {
  computeAttendanceSummary,
  deduplicateAttendanceDayRows,
  formatAttendancePct,
  isEligibleActiveWorkforceProfile,
  pickPrimaryRole,
  type ActiveWorkforceMember,
  type AttendanceSummaryRowLike,
} from "../attendance/attendance-summary";
import { evaluateMorningPunctuality, evaluateBreakCompliance } from "../attendance/attendance-monitoring";
import { ATTENDANCE_MONITORING_COLUMNS } from "../attendance/attendance-export";
import { EMPTY_METRICS, computeTargetAchievement } from "../daily.server";
import { DEFAULT_CALENDAR_SETTINGS, type CalendarOverrideRecord } from "../calendar/company-calendar";
import type { OversightRow } from "../oversight.server";

function makeMember(overrides: Partial<ActiveWorkforceMember> & { userId: string }): ActiveWorkforceMember {
  return {
    fullName: overrides.userId,
    employeeCode: "TAS-001",
    workEmail: `${overrides.userId}@theaischool.co.in`,
    departmentId: "dept-ops",
    departmentName: "Operations",
    role: "employee",
    workType: "operations",
    category: "full_time",
    designation: "Associate",
    employmentStatus: "active",
    accountStatus: "active",
    joiningDate: "2026-01-01",
    ...overrides,
  };
}

function makeRow(overrides: Partial<AttendanceSummaryRowLike> & { userId: string; workDate: string }): AttendanceSummaryRowLike {
  return {
    checkInAt: null,
    checkOutAt: null,
    status: "absent",
    arrivalStatus: "missing_check_in",
    hasActiveBreak: false,
    hasOverdueBreak: false,
    breakOvertimeMinutes: 0,
    metrics: { workedMinutes: 0, uncoveredMinutes: 0 },
    achievement: { unitsCompleted: 0, dailyAchievementPct: null },
    ...overrides,
  };
}

describe("Attendance & Break Monitoring — Expected, Checked-In, Not Checked In & Compliance Counters", () => {
  it("enforces authoritative eligibility: includes all active non-SA roles & categories and excludes SA & inactive profiles", () => {
    const protectedIds = new Set(["sa-1"]);

    expect(isEligibleActiveWorkforceProfile({ id: "sa-1", employment_status: "active", account_status: "active" }, protectedIds)).toBe(false);
    expect(isEligibleActiveWorkforceProfile({ id: "founder-1", employment_status: "active", account_status: "active" }, protectedIds)).toBe(true);
    expect(isEligibleActiveWorkforceProfile({ id: "hr-1", employment_status: "active", account_status: "profile_pending" }, protectedIds)).toBe(true);
    expect(isEligibleActiveWorkforceProfile({ id: "admin-1", employment_status: "active", account_status: "activated" }, protectedIds)).toBe(true);
    expect(isEligibleActiveWorkforceProfile({ id: "mgr-1", employment_status: "active", account_status: "invited" }, protectedIds)).toBe(true);
    expect(isEligibleActiveWorkforceProfile({ id: "lead-1", employment_status: "active", account_status: "active" }, protectedIds)).toBe(true);
    expect(isEligibleActiveWorkforceProfile({ id: "emp-1", employment_status: "active", account_status: "active" }, protectedIds)).toBe(true);
    expect(isEligibleActiveWorkforceProfile({ id: "inactive-1", employment_status: "inactive", account_status: "active" }, protectedIds)).toBe(false);
    expect(isEligibleActiveWorkforceProfile({ id: "exited-1", employment_status: "exited", account_status: "deactivated" }, protectedIds)).toBe(false);
    expect(isEligibleActiveWorkforceProfile({ id: "deact-1", employment_status: "active", account_status: "deactivated" }, protectedIds)).toBe(false);

    expect(pickPrimaryRole(["employee", "lead"])).toBe("lead");
    expect(pickPrimaryRole(["super_admin", "admin"])).toBe("admin");
    expect(pickPrimaryRole(["founder", "admin"])).toBe("founder");
  });

  it("calculates single-day Expected independently from Checked In across all active roles, categories & unallocated staff", () => {
    const workDate = "2026-12-02"; // Wednesday
    const members: ActiveWorkforceMember[] = [
      makeMember({ userId: "founder-1", role: "founder", category: "full_time", departmentName: "Leadership" }),
      makeMember({ userId: "hr-1", role: "hr", category: "full_time", workType: "hr", departmentName: "HR" }),
      makeMember({ userId: "admin-1", role: "admin", category: "full_time", departmentName: "Operations" }),
      makeMember({ userId: "mgr-1", role: "manager", category: "full_time", workType: "engineering", departmentName: "Engineering" }),
      makeMember({ userId: "lead-1", role: "lead", category: "intern", workType: "annotation", departmentName: "Annotation" }),
      makeMember({ userId: "emp-1", role: "employee", category: "intern", workType: "annotation", departmentName: "Annotation" }),
      makeMember({ userId: "emp-2", role: "employee", category: "freelancer", workType: "operations", departmentName: "Operations" }),
      makeMember({ userId: "emp-3", role: "employee", category: "trainer", workType: "training", departmentName: "Training", accountStatus: "profile_pending" }),
    ];

    const p1 = evaluateMorningPunctuality(`${workDate}T09:27:00+05:30`, workDate, new Date(`${workDate}T11:00:00+05:30`), "none", "09:30");
    const p2 = evaluateMorningPunctuality(`${workDate}T09:44:00+05:30`, workDate, new Date(`${workDate}T11:00:00+05:30`), "none", "09:30");

    const rows: AttendanceSummaryRowLike[] = [
      // Checked in on time & still working
      makeRow({ userId: "emp-1", workDate, checkInAt: `${workDate}T09:27:00+05:30`, status: "present_eod_pending", arrivalStatus: p1.arrivalStatus }),
      // Checked in late AND already checked out -> MUST stay in Checked In AND count in Checked Out
      makeRow({ userId: "emp-2", workDate, checkInAt: `${workDate}T09:44:00+05:30`, checkOutAt: `${workDate}T18:10:00+05:30`, status: "present_complete", arrivalStatus: p2.arrivalStatus }),
      // Approved leave row without checkInAt -> MUST NOT count as Checked In
      makeRow({ userId: "lead-1", workDate, checkInAt: null, status: "on_leave", arrivalStatus: "on_leave" }),
      // Protected Super Admin row or inactive user accidentally present -> excluded from Eligible Expected & Checked In
      makeRow({ userId: "sa-hidden", workDate, checkInAt: `${workDate}T09:00:00+05:30`, status: "present_eod_pending", arrivalStatus: "on_time" }),
    ];

    const summary = computeAttendanceSummary({
      from: workDate,
      to: workDate,
      today: workDate,
      eligibleMembers: members,
      rows,
      approvedLeaveKeys: new Set([`lead-1|${workDate}`]),
    });

    expect(summary.mode).toBe("single_day");
    expect(summary.expectedTotal).toBe(8);
    expect(summary.checkedInCount).toBe(2);
    expect(summary.onTimeArrivals).toBe(1);
    expect(summary.lateArrivals).toBe(1);
    expect(summary.onTimeArrivals + summary.lateArrivals).toBe(summary.checkedInCount);
    expect(summary.checkedOutCount).toBe(1);
    expect(summary.notCheckedInCount).toBe(6);
    expect(summary.approvedLeaveCount).toBe(1);
    expect(summary.unexcusedAbsencesCount).toBe(5);
    expect(summary.attendancePct).toBe(25);
    expect(formatAttendancePct(summary.attendancePct)).toBe("25%");
    expect(summary.dataQuality.ineligibleCheckInsExcluded).toBe(1);
    expect(summary.dataQuality.checkedInExceedsExpected).toBe(false);
  });

  it("deduplicates multiple attendance rows per user per date cleanly", () => {
    const workDate = "2026-12-02";
    const members = [makeMember({ userId: "emp-1" }), makeMember({ userId: "emp-2" })];

    const dedup = deduplicateAttendanceDayRows([
      { user_id: "emp-1", work_date: workDate, check_in_at: null, check_out_at: null },
      { user_id: "emp-1", work_date: workDate, check_in_at: `${workDate}T09:15:00+05:30`, check_out_at: null },
      { user_id: "emp-1", work_date: workDate, check_in_at: `${workDate}T09:15:00+05:30`, check_out_at: `${workDate}T18:00:00+05:30` },
    ]);
    expect(dedup.rows).toHaveLength(1);
    expect(dedup.duplicateCount).toBe(2);
    expect(dedup.rows[0]?.check_out_at).toBe(`${workDate}T18:00:00+05:30`);

    const summary = computeAttendanceSummary({
      from: workDate,
      to: workDate,
      today: workDate,
      eligibleMembers: members,
      rows: [
        makeRow({ userId: "emp-1", workDate, checkInAt: `${workDate}T09:15:00+05:30`, arrivalStatus: "on_time" }),
        makeRow({ userId: "emp-1", workDate, checkInAt: `${workDate}T09:15:00+05:30`, arrivalStatus: "on_time" }),
      ],
    });
    expect(summary.checkedInCount).toBe(1);
    expect(summary.expectedTotal).toBe(2);
    expect(summary.dataQuality.duplicateRowsRemoved).toBe(1);
  });

  it("formats percentages consistently and handles zero expected safely without dividing by zero", () => {
    const workDate = "2026-12-02";
    const members40 = Array.from({ length: 40 }, (_, i) => makeMember({ userId: `u-${i}` }));

    const s25 = computeAttendanceSummary({
      from: workDate,
      to: workDate,
      today: workDate,
      eligibleMembers: members40,
      rows: members40.slice(0, 25).map((m) =>
        makeRow({ userId: m.userId, workDate, checkInAt: `${workDate}T09:10:00+05:30`, arrivalStatus: "on_time" }),
      ),
    });
    expect(s25.attendancePct).toBe(62.5);
    expect(formatAttendancePct(s25.attendancePct)).toBe("62.5%");

    const s0 = computeAttendanceSummary({
      from: workDate,
      to: workDate,
      today: workDate,
      eligibleMembers: members40,
      rows: [],
    });
    expect(s0.attendancePct).toBe(0);
    expect(formatAttendancePct(s0.attendancePct)).toBe("0%");

    const sEmpty = computeAttendanceSummary({
      from: workDate,
      to: workDate,
      today: workDate,
      eligibleMembers: [],
      rows: [],
    });
    expect(sEmpty.attendancePct).toBeNull();
    expect(formatAttendancePct(sEmpty.attendancePct)).toBe("N/A");
  });

  it("handles weekly offs, holidays, approved leaves, and special working days properly in multi-day ranges", () => {
    // 2026-11-26 (Thu) to 2026-12-02 (Wed): 7 calendar days = Thu, Fri, Sat(off), Sun(off), Mon(working), Tue(holiday), Wed(working)
    const members = [makeMember({ userId: "emp-1" }), makeMember({ userId: "emp-2" })];
    const overrides: CalendarOverrideRecord[] = [
      {
        id: "ov-holiday",
        calendarDate: "2026-12-01",
        kind: "holiday",
        label: "Org Holiday",
        reason: null,
        notes: null,
        scopeType: "organization",
        departmentId: null,
        projectId: null,
        workType: null,
        effectivePolicy: "standard_10_00_ist",
        source: "manual",
        updatedBy: null,
        updatedByName: null,
        updatedAt: null,
        createdAt: null,
      },
    ];

    // Thu Nov 26, Fri Nov 27, Mon Nov 30, Wed Dec 2 = 4 org working days * 2 employees = 8 working emp-days
    // Approved leave for emp-2 on Mon Nov 30 -> 7 expected employee-days!
    const summary = computeAttendanceSummary({
      from: "2026-11-26",
      to: "2026-12-02",
      today: "2026-12-02",
      eligibleMembers: members,
      approvedLeaveKeys: new Set(["emp-2|2026-11-30"]),
      calendarSettings: DEFAULT_CALENDAR_SETTINGS,
      calendarOverrides: overrides,
      rows: [
        makeRow({ userId: "emp-1", workDate: "2026-11-26", checkInAt: "2026-11-26T09:10:00+05:30", arrivalStatus: "on_time" }),
        makeRow({ userId: "emp-1", workDate: "2026-11-27", checkInAt: "2026-11-27T09:10:00+05:30", arrivalStatus: "on_time" }),
        makeRow({ userId: "emp-1", workDate: "2026-11-30", checkInAt: "2026-11-30T09:20:00+05:30", arrivalStatus: "on_time" }),
        makeRow({ userId: "emp-2", workDate: "2026-12-02", checkInAt: "2026-12-02T09:40:00+05:30", arrivalStatus: "late" }),
      ],
    });

    expect(summary.mode).toBe("multi_day");
    expect(summary.activeWorkforceCount).toBe(2);
    expect(summary.calendarDaysInRange).toBe(7);
    expect(summary.workingDaysInRange).toBe(4);
    expect(summary.exemptNonWorkingCount).toBe(6); // (Sat, Sun, Tue) * 2
    expect(summary.approvedLeaveCount).toBe(1);
    expect(summary.expectedEmployeeDays).toBe(7);
    expect(summary.checkedInEmployeeDays).toBe(4);
    expect(summary.attendancePct).toBe(57.1);
    expect(summary.unexcusedAbsencesCount).toBe(3);
  });

  it("distinguishes active overdue breaks from completed late-return breaks and matches CSV exports", () => {
    const workDate = "2026-12-02";
    const openOverdueEval = evaluateBreakCompliance(
      [
        {
          id: "brk-open",
          category: "short_break",
          started_at: `${workDate}T16:45:00+05:30`,
          ended_at: null,
          expected_end_at: `${workDate}T17:00:00+05:30`,
          allowed_minutes: 15,
        },
      ],
      workDate,
      new Date(`${workDate}T17:10:00+05:30`),
    );
    expect(openOverdueEval.openBreak?.returnStatus).toBe("overdue");

    const completedLateEval = evaluateBreakCompliance(
      [
        {
          id: "brk-done",
          category: "lunch",
          started_at: `${workDate}T13:30:00+05:30`,
          ended_at: `${workDate}T14:40:00+05:30`,
          expected_end_at: `${workDate}T14:30:00+05:30`,
          allowed_minutes: 60,
        },
      ],
      workDate,
      new Date(`${workDate}T17:10:00+05:30`),
    );
    expect(completedLateEval.openBreak).toBeNull();
    expect(completedLateEval.totalBreakOvertimeMinutes).toBe(10);

    const summary = computeAttendanceSummary({
      from: workDate,
      to: workDate,
      today: workDate,
      eligibleMembers: [makeMember({ userId: "u1" }), makeMember({ userId: "u2" })],
      rows: [
        makeRow({ userId: "u1", workDate, checkInAt: `${workDate}T09:10:00+05:30`, arrivalStatus: "on_time", hasActiveBreak: true, hasOverdueBreak: true, breakOvertimeMinutes: 10 }),
        makeRow({ userId: "u2", workDate, checkInAt: `${workDate}T09:10:00+05:30`, arrivalStatus: "on_time", hasActiveBreak: false, hasOverdueBreak: false, breakOvertimeMinutes: 10 }),
      ],
    });
    expect(summary.currentlyOnBreak).toBe(1);
    expect(summary.overdueBreaks).toBe(1);
    expect(summary.lateReturnBreaksCount).toBe(1);

    const sampleExportRow: OversightRow = {
      dayId: "unrecorded:u3:2026-12-02",
      userId: "u3",
      fullName: "Not Checked In Staff",
      employeeCode: "TAS-099",
      workEmail: "u3@theaischool.co.in",
      departmentId: "d1",
      departmentName: "Engineering",
      role: "employee",
      workType: "engineering",
      category: "full_time",
      designation: "Engineer",
      workDate,
      workMode: "unrecorded",
      checkInAt: null,
      checkOutAt: null,
      requiredMinutes: 480,
      status: "absent",
      arrivalStatus: "missing_check_in",
      minutesLate: 0,
      scheduledCheckInIst: "9:30 AM IST",
      scheduledShiftEndIst: "6:30 PM IST",
      shiftSource: "organization",
      displayArrivalStatus: "Missing Check-In",
      breaks: [],
      breakStatus: "not_started",
      breakStatusSummary: "None",
      totalBreakMinutes: 0,
      breakOvertimeMinutes: 0,
      hasActiveBreak: false,
      hasOverdueBreak: false,
      lunchBreak: null,
      shortBreak: null,
      scheduledBreaksTaken: [],
      configuredScheduledBreaks: [],
      personalizedBreaks: [],
      isSyntheticUnrecorded: true,
      timeline: [],
      metrics: EMPTY_METRICS,
      achievement: computeTargetAchievement({
        taskMinutes: 0,
        unitsCompleted: 0,
        unitsApproved: null,
        unitsRejected: null,
        targets: {
          hourlyTarget: null,
          dailyTarget: null,
          qualityTargetPct: null,
          maxRejectionRatePct: null,
        },
      }),
      projectCode: null,
      projectCodes: [],
      projectNames: [],
      selectedProjectName: null,
      selectedProjectCode: null,
      projectWorkMinutes: null,
      leaveStatusLabel: null,
      wfhStatusLabel: null,
      halfDayLeaveSession: null,
      halfDayWfhSession: null,
      workModeSegments: [],
      entrySource: "geofence_verified",
      entrySourceLabel: "Not Recorded",
      isManualOverride: false,
      manualCorrectedAt: null,
      manualCorrectionReason: null,
      eodStatus: null,
      eodReport: null,
      blockers: [],
      locationStatus: "not_required",
      locationDistanceM: null,
      locationAccuracyM: null,
      locationLatitude: null,
      locationLongitude: null,
      officeName: null,
    };
    const attendedCol = ATTENDANCE_MONITORING_COLUMNS.find((c) => c.key === "attendedHours")!;
    const checkInCol = ATTENDANCE_MONITORING_COLUMNS.find((c) => c.key === "actualCheckIn")!;
    const arrivalCol = ATTENDANCE_MONITORING_COLUMNS.find((c) => c.key === "arrivalStatus")!;
    expect(checkInCol.value(sampleExportRow)).toBe("—");
    expect(attendedCol.value(sampleExportRow)).toBe("0m");
    expect(arrivalCol.value(sampleExportRow)).toBe("Missing Check-In");
  });
});
