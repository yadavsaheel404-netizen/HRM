import { describe, it, expect } from "vitest";
import {
  canManageManualAttendance,
  deduplicateBulkEntries,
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
  actionType: "auto" as const,
  actualTimeHm: "09:20",
  workMode: "wfo",
  existingCheckInAt: null,
  existingCheckOutAt: null,
  hasFullDayApprovedLeave: false,
  effectiveShiftStartHm: "09:30",
  cycleIsFinalized: false,
  finalizedOverrideApproved: false,
};

describe("Simplified Manual Attendance, Bulk Safety, RBAC & Punctuality (Items 1–33)", () => {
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

  it("supports minimal 3-field flow without manual reason/office/checkbox while auto-generating audit metadata", () => {
    const minimalOk = validateManualAttendanceInput({
      ...baseValidArgs,
      actualTimeHm: "09:23",
    });
    expect(minimalOk.ok).toBe(true);
    if (minimalOk.ok) {
      expect(minimalOk.resolvedActionType).toBe("manual_check_in");
      expect(minimalOk.arrivalStatus).toBe("on_time");
      expect(minimalOk.minutesLate).toBe(0);
      expect(minimalOk.entrySource).toBe("manual_hr_override");
      expect(minimalOk.auditReason).toBeTruthy();
      expect(minimalOk.auditEvidence).toBeTruthy();
      expect(formatEntrySourceLabel(minimalOk.entrySource)).not.toContain("Geofence");
    }
  });

  it("calculates On Time vs Late strictly from entered actual arrival time (9:20, 9:30 -> On Time; 9:42 -> Late by 12m)", () => {
    const onTime920 = validateManualAttendanceInput({
      ...baseValidArgs,
      actualTimeHm: "09:20",
    });
    expect(onTime920.ok).toBe(true);
    if (onTime920.ok) {
      expect(onTime920.arrivalStatus).toBe("on_time");
      expect(onTime920.minutesLate).toBe(0);
    }

    const onTime930 = validateManualAttendanceInput({
      ...baseValidArgs,
      actualTimeHm: "09:30",
    });
    expect(onTime930.ok).toBe(true);
    if (onTime930.ok) {
      expect(onTime930.arrivalStatus).toBe("on_time");
      expect(onTime930.minutesLate).toBe(0);
    }

    const late942 = validateManualAttendanceInput({
      ...baseValidArgs,
      actualTimeHm: "09:42",
    });
    expect(late942.ok).toBe(true);
    if (late942.ok) {
      expect(late942.arrivalStatus).toBe("late");
      expect(late942.minutesLate).toBe(12);
    }
  });

  it("prevents accidental overwrite unless confirmOverwrite=true, enforces check-out ordering, and locks finalized payroll cycles", () => {
    // Existing check-in detected in auto mode -> requires explicit overwrite confirmation
    const unconfirmedOverwrite = validateManualAttendanceInput({
      ...baseValidArgs,
      actionType: "auto",
      actualTimeHm: "09:20",
      existingCheckInAt: "2026-12-03T04:17:00.000Z", // 9:47 AM IST
      confirmOverwrite: false,
    });
    expect(unconfirmedOverwrite.ok).toBe(false);
    if (!unconfirmedOverwrite.ok) {
      expect(unconfirmedOverwrite.requiresOverwriteConfirm).toBe(true);
    }

    // Confirmed overwrite resolves cleanly to correct_check_in and updates punctuality
    const confirmedOverwrite = validateManualAttendanceInput({
      ...baseValidArgs,
      actionType: "auto",
      actualTimeHm: "09:20",
      existingCheckInAt: "2026-12-03T04:17:00.000Z",
      confirmOverwrite: true,
    });
    expect(confirmedOverwrite.ok).toBe(true);
    if (confirmedOverwrite.ok) {
      expect(confirmedOverwrite.resolvedActionType).toBe("correct_check_in");
      expect(confirmedOverwrite.arrivalStatus).toBe("on_time");
    }

    // Reject manual check-out earlier than check-in
    expect(
      validateManualAttendanceInput({
        ...baseValidArgs,
        actionType: "manual_check_out",
        actualTimeHm: "09:00",
        existingCheckInAt: "2026-12-03T04:00:00.000Z",
      }).ok,
    ).toBe(false);

    // Block HR inside finalized payroll cycle; Super Admin needs both confirmation + short note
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
        reason: "",
      }).ok,
    ).toBe(false);

    expect(
      validateManualAttendanceInput({
        ...baseValidArgs,
        actorRoles: ["super_admin"],
        cycleIsFinalized: true,
        finalizedOverrideApproved: true,
        reason: "Verified retroactive payroll adjustment",
      }).ok,
    ).toBe(true);
  });

  it("deduplicates bulk entries and preserves distinct per-employee arrival times (9:23, 9:25, 9:27)", () => {
    const deduped = deduplicateBulkEntries([
      { targetUserId: "emp-a", actualTimeHm: "09:23" },
      { targetUserId: "emp-b", actualTimeHm: "09:20" },
      { targetUserId: "emp-b", actualTimeHm: "09:25" },
      { targetUserId: "emp-c", actualTimeHm: "09:27" },
    ]);
    expect(deduped).toHaveLength(3);
    expect(deduped.find((e) => e.targetUserId === "emp-a")?.actualTimeHm).toBe("09:23");
    expect(deduped.find((e) => e.targetUserId === "emp-b")?.actualTimeHm).toBe("09:25");
    expect(deduped.find((e) => e.targetUserId === "emp-c")?.actualTimeHm).toBe("09:27");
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
