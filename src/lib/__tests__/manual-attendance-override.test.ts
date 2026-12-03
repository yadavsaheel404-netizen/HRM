import { describe, it, expect } from "vitest";
import {
  canManageManualAttendance,
  formatEntrySourceLabel,
  validateManualAttendanceInput,
} from "../attendance/manual-attendance";
import {
  computeAttendanceSummary,
  type ActiveWorkforceMember,
  type AttendanceSummaryRowLike,
} from "../attendance/attendance-summary";
import { isProjectAllocationEffectiveOnDate } from "../attendance/project-attendance";

const baseValidArgs = {
  actorUserId: "hr-1",
  actorRoles: ["hr"],
  actorPermissions: ["attendance:update:all", "attendance:read:all"],
  targetUserId: "emp-1",
  targetIsProtectedSuperAdmin: false,
  targetEmploymentStatus: "active",
  workDate: "2026-12-03",
  todayIst: "2026-12-03",
  actionType: "manual_check_in" as const,
  actualTimeHm: "09:20",
  workMode: "wfo",
  officeLocationId: "03c82365-1084-440a-8959-dc41a357fa04",
  hasActiveOffices: true,
  reason: "Office geolocation failed repeatedly due to ISP routing",
  evidenceRemarks: "Security gate log & floor lead confirmed arrival at 9:20 AM",
  confirmedVerified: true,
  existingCheckInAt: null,
  existingCheckOutAt: null,
  hasFullDayApprovedLeave: false,
  effectiveShiftStartHm: "09:30",
  cycleIsFinalized: false,
  finalizedOverrideApproved: false,
};

describe("Manual Attendance RBAC, Validation, Verified Arrival & Safeguards (Items 27–60)", () => {
  it("allows ONLY HR, Admin, and Super Admin; blocks Employee, Manager, Lead, and Founder", () => {
    expect(canManageManualAttendance(["hr"], ["attendance:update:all"])).toBe(true);
    expect(canManageManualAttendance(["admin"], ["attendance:update:all"])).toBe(true);
    expect(canManageManualAttendance(["super_admin"], ["attendance:update:all"])).toBe(true);

    expect(canManageManualAttendance(["founder"], ["attendance:read:all"])).toBe(false);
    expect(canManageManualAttendance(["manager"], ["attendance:read:team"])).toBe(false);
    expect(canManageManualAttendance(["lead"], ["attendance:read:team"])).toBe(false);
    expect(canManageManualAttendance(["employee"], ["attendance:log:self"])).toBe(false);

    const empAttempt = validateManualAttendanceInput({
      ...baseValidArgs,
      actorUserId: "emp-2",
      actorRoles: ["employee"],
      actorPermissions: ["attendance:log:self"],
    });
    expect(empAttempt.ok).toBe(false);
  });

  it("blocks HR/Admin from touching protected Super Admin and enforces self-correction safeguard", () => {
    const touchSa = validateManualAttendanceInput({
      ...baseValidArgs,
      targetIsProtectedSuperAdmin: true,
    });
    expect(touchSa.ok).toBe(false);

    // Super Admin can manage when target is non-protected, but still blocked from silent self-override
    const selfOverride = validateManualAttendanceInput({
      ...baseValidArgs,
      actorUserId: "hr-1",
      targetUserId: "hr-1",
    });
    expect(selfOverride.ok).toBe(false);
    if (!selfOverride.ok) {
      expect(selfOverride.message).toMatch(/Self-correction safeguard/i);
    }
  });

  it("calculates On Time vs Late strictly from Verified Actual Arrival against effective 9:30 AM shift", () => {
    // 9:20 AM arrival vs 9:30 AM shift -> On Time
    const onTime920 = validateManualAttendanceInput({
      ...baseValidArgs,
      actualTimeHm: "09:20",
    });
    expect(onTime920.ok).toBe(true);
    if (onTime920.ok) {
      expect(onTime920.arrivalStatus).toBe("on_time");
      expect(onTime920.minutesLate).toBe(0);
      expect(onTime920.entrySource).toBe("manual_hr_override");
      expect(formatEntrySourceLabel(onTime920.entrySource)).toBe("Manual HR Override");
      // Must NOT claim geofence verified!
      expect(formatEntrySourceLabel(onTime920.entrySource)).not.toContain("Geofence");
    }

    // Exact 9:30 AM -> On Time
    const onTime930 = validateManualAttendanceInput({
      ...baseValidArgs,
      actualTimeHm: "09:30",
    });
    expect(onTime930.ok).toBe(true);
    if (onTime930.ok) {
      expect(onTime930.arrivalStatus).toBe("on_time");
      expect(onTime930.minutesLate).toBe(0);
    }

    // 9:44 AM arrival vs 9:30 AM shift -> Late by 14 minutes (manual override never blindly marks On Time!)
    const late944 = validateManualAttendanceInput({
      ...baseValidArgs,
      actualTimeHm: "09:44",
    });
    expect(late944.ok).toBe(true);
    if (late944.ok) {
      expect(late944.arrivalStatus).toBe("late");
      expect(late944.minutesLate).toBe(14);
    }
  });

  it("enforces mandatory reason, evidence, duplicate check-in protection, check-out ordering, and finalized cycle locks", () => {
    expect(validateManualAttendanceInput({ ...baseValidArgs, reason: "short" }).ok).toBe(false);
    expect(validateManualAttendanceInput({ ...baseValidArgs, evidenceRemarks: "ok" }).ok).toBe(false);
    expect(validateManualAttendanceInput({ ...baseValidArgs, confirmedVerified: false }).ok).toBe(false);

    // Prevent duplicate manual check-in if check-in already exists
    expect(
      validateManualAttendanceInput({
        ...baseValidArgs,
        actionType: "manual_check_in",
        existingCheckInAt: "2026-12-03T04:17:00.000Z",
      }).ok,
    ).toBe(false);

    // Allow correct_check_in to fix late retry (9:47 AM -> 9:20 AM)
    const correctRes = validateManualAttendanceInput({
      ...baseValidArgs,
      actionType: "correct_check_in",
      actualTimeHm: "09:20",
      existingCheckInAt: "2026-12-03T04:17:00.000Z", // 9:47 AM IST
    });
    expect(correctRes.ok).toBe(true);
    if (correctRes.ok) expect(correctRes.arrivalStatus).toBe("on_time");

    // Reject manual check-out earlier than check-in (check-in 9:30 AM, check-out 9:00 AM)
    expect(
      validateManualAttendanceInput({
        ...baseValidArgs,
        actionType: "manual_check_out",
        actualTimeHm: "09:00",
        existingCheckInAt: "2026-12-03T04:00:00.000Z", // 9:30 AM IST
      }).ok,
    ).toBe(false);

    // Block HR inside finalized payroll cycle; allow Super Admin ONLY with explicit finalizedOverrideApproved
    expect(
      validateManualAttendanceInput({
        ...baseValidArgs,
        cycleIsFinalized: true,
      }).ok,
    ).toBe(false);
    expect(
      validateManualAttendanceInput({
        ...baseValidArgs,
        actorRoles: ["super_admin"],
        cycleIsFinalized: true,
        finalizedOverrideApproved: true,
      }).ok,
    ).toBe(true);
  });

  it("reconciles Expected / Checked In / Not Checked In / On Time / Late counters and multi-project views cleanly", () => {
    const members: ActiveWorkforceMember[] = Array.from({ length: 3 }, (_, i) => ({
      userId: `u${i + 1}`,
      fullName: `Emp ${i + 1}`,
      employeeCode: `TAS00${i + 1}`,
      workEmail: `u${i + 1}@tas.ai`,
      departmentId: "d1",
      departmentName: "Annotation",
      role: "employee",
      workType: "annotation",
      category: "full_time",
      designation: "Annotator",
      employmentStatus: "active",
      accountStatus: "active",
      joiningDate: "2026-01-01",
    }));

    const beforeRows: AttendanceSummaryRowLike[] = [
      {
        userId: "u1",
        workDate: "2026-12-03",
        checkInAt: "2026-12-03T03:55:00Z",
        checkOutAt: null,
        status: "present_eod_pending",
        arrivalStatus: "on_time",
        hasActiveBreak: false,
        hasOverdueBreak: false,
        breakOvertimeMinutes: 0,
        metrics: { workedMinutes: 60, uncoveredMinutes: 0 },
        achievement: { unitsCompleted: 0, dailyAchievementPct: null },
      },
      {
        userId: "u2",
        workDate: "2026-12-03",
        checkInAt: "2026-12-03T04:17:00Z",
        checkOutAt: null,
        status: "present_eod_pending",
        arrivalStatus: "late",
        hasActiveBreak: false,
        hasOverdueBreak: false,
        breakOvertimeMinutes: 0,
        metrics: { workedMinutes: 30, uncoveredMinutes: 0 },
        achievement: { unitsCompleted: 0, dailyAchievementPct: null },
      },
    ];

    const beforeSummary = computeAttendanceSummary({
      from: "2026-12-03",
      to: "2026-12-03",
      today: "2026-12-03",
      eligibleMembers: members,
      rows: beforeRows,
    });
    expect(beforeSummary.expectedTotal).toBe(3);
    expect(beforeSummary.checkedInCount).toBe(2);
    expect(beforeSummary.notCheckedInCount).toBe(1);
    expect(beforeSummary.onTimeArrivals).toBe(1);
    expect(beforeSummary.lateArrivals).toBe(1);

    // After manual check-in for u3 at 9:22 AM + correction for u2 to 9:20 AM:
    const afterRows: AttendanceSummaryRowLike[] = [
      beforeRows[0]!,
      { ...beforeRows[1]!, checkInAt: "2026-12-03T03:50:00Z", arrivalStatus: "on_time" },
      {
        userId: "u3",
        workDate: "2026-12-03",
        checkInAt: "2026-12-03T03:52:00Z",
        checkOutAt: null,
        status: "present_eod_pending",
        arrivalStatus: "on_time",
        hasActiveBreak: false,
        hasOverdueBreak: false,
        breakOvertimeMinutes: 0,
        metrics: { workedMinutes: 60, uncoveredMinutes: 0 },
        achievement: { unitsCompleted: 0, dailyAchievementPct: null },
      },
    ];

    const afterSummary = computeAttendanceSummary({
      from: "2026-12-03",
      to: "2026-12-03",
      today: "2026-12-03",
      eligibleMembers: members,
      rows: afterRows,
    });
    expect(afterSummary.expectedTotal).toBe(3);
    expect(afterSummary.checkedInCount).toBe(3);
    expect(afterSummary.notCheckedInCount).toBe(0);
    expect(afterSummary.onTimeArrivals).toBe(3);
    expect(afterSummary.lateArrivals).toBe(0);

    // Multi-project active allocation keeps u3 visible cleanly in each active project
    expect(
      isProjectAllocationEffectiveOnDate(
        {
          userId: "u3",
          projectId: "proj-a",
          projectName: "Amazon Video",
          projectCode: "TAS-AMZ",
          projectStatus: "active",
          startDate: "2026-11-01",
          endDate: null,
          status: "active",
          endedAt: null,
          effectiveCompletionDate: null,
          completedAt: null,
          projectUpdatedAt: null,
        },
        "2026-12-03",
      ),
    ).toBe(true);
  });
});
