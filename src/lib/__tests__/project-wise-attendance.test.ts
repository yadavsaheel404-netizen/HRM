import { describe, it, expect } from "vitest";
import {
  computeAttendanceSummary,
  isEligibleActiveWorkforceProfile,
  type ActiveWorkforceMember,
  type AttendanceSummaryRowLike,
} from "../attendance/attendance-summary";
import {
  isProjectAllocationEffectiveOnDate,
  resolveProjectMembershipForRange,
  resolveUserProjectsOnDate,
  type ProjectAllocationLite,
} from "../attendance/project-attendance";
import { ATTENDANCE_MONITORING_COLUMNS } from "../attendance/attendance-export";
import { computeTargetAchievement } from "../daily.server";
import type { OversightRow } from "../oversight.server";

function makeMember(
  userId: string,
  opts: Partial<ActiveWorkforceMember> = {},
): ActiveWorkforceMember {
  return {
    userId,
    fullName: opts.fullName ?? `User ${userId}`,
    employeeCode: opts.employeeCode ?? `TAS-${userId}`,
    workEmail: opts.workEmail ?? `${userId}@theaischool.ai`,
    departmentId: opts.departmentId ?? "dept-ann",
    departmentName: opts.departmentName ?? "Annotation",
    role: opts.role ?? "employee",
    workType: opts.workType ?? "annotation",
    category: opts.category ?? "full_time",
    designation: opts.designation ?? "Annotator",
    employmentStatus: opts.employmentStatus ?? "active",
    accountStatus: opts.accountStatus ?? "active",
    joiningDate: opts.joiningDate ?? "2026-01-01",
  };
}

function makeRow(
  userId: string,
  workDate: string,
  opts: Partial<AttendanceSummaryRowLike> = {},
): AttendanceSummaryRowLike {
  return {
    userId,
    workDate,
    checkInAt: opts.checkInAt === undefined ? `${workDate}T04:00:00.000Z` : opts.checkInAt,
    checkOutAt: opts.checkOutAt === undefined ? null : opts.checkOutAt,
    status: opts.status ?? "present_eod_pending",
    arrivalStatus: opts.arrivalStatus ?? "on_time",
    hasActiveBreak: opts.hasActiveBreak ?? false,
    hasOverdueBreak: opts.hasOverdueBreak ?? false,
    breakOvertimeMinutes: opts.breakOvertimeMinutes ?? 0,
    metrics: opts.metrics ?? { workedMinutes: 240, uncoveredMinutes: 0 },
    achievement: opts.achievement ?? { unitsCompleted: 10, dailyAchievementPct: 100 },
  };
}

describe("Project-Wise Attendance Filtering & Multi-Project Semantics", () => {
  const allocations: ProjectAllocationLite[] = [
    // Project A: 2 annotation + 1 engineering member
    {
      userId: "u1",
      projectId: "proj-a",
      projectName: "Amazon Video",
      projectCode: "TAS-AMZ",
      projectStatus: "active",
      startDate: "2026-10-01",
      endDate: null,
      status: "active",
      endedAt: null,
      effectiveCompletionDate: null,
      completedAt: null,
      projectUpdatedAt: null,
    },
    {
      userId: "u2",
      projectId: "proj-a",
      projectName: "Amazon Video",
      projectCode: "TAS-AMZ",
      projectStatus: "active",
      startDate: "2026-10-01",
      endDate: null,
      status: "active",
      endedAt: null,
      effectiveCompletionDate: null,
      completedAt: null,
      projectUpdatedAt: null,
    },
    {
      userId: "u-eng",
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
    // Multi-project: u1 is also on Project B!
    {
      userId: "u1",
      projectId: "proj-b",
      projectName: "Abyss Audio",
      projectCode: "TAS-ABY",
      projectStatus: "active",
      startDate: "2026-11-15",
      endDate: null,
      status: "active",
      endedAt: null,
      effectiveCompletionDate: null,
      completedAt: null,
      projectUpdatedAt: null,
    },
    {
      userId: "u3",
      projectId: "proj-b",
      projectName: "Abyss Audio",
      projectCode: "TAS-ABY",
      projectStatus: "active",
      startDate: "2026-11-15",
      endDate: null,
      status: "active",
      endedAt: null,
      effectiveCompletionDate: null,
      completedAt: null,
      projectUpdatedAt: null,
    },
    // Completed project Wayfair completed on 2026-11-25 (with legacy 'active' allocation status)
    {
      userId: "u2",
      projectId: "proj-wayfair",
      projectName: "Wayfair",
      projectCode: "TAS-WF",
      projectStatus: "completed",
      startDate: "2026-10-01",
      endDate: null,
      status: "active",
      endedAt: null,
      effectiveCompletionDate: "2026-11-25",
      completedAt: "2026-11-25T13:00:00Z",
      projectUpdatedAt: "2026-11-25T13:00:00Z",
    },
    // Draft project must NEVER appear as effective
    {
      userId: "u4",
      projectId: "proj-draft",
      projectName: "Draft Project",
      projectCode: "TAS-DRF",
      projectStatus: "draft",
      startDate: "2026-10-01",
      endDate: null,
      status: "active",
      endedAt: null,
      effectiveCompletionDate: null,
      completedAt: null,
      projectUpdatedAt: null,
    },
  ];

  const allMembers = [
    makeMember("u1"),
    makeMember("u2"),
    makeMember("u3"),
    makeMember("u4", { departmentName: "Operations", workType: "operations" }),
    makeMember("u-eng", { departmentName: "Engineering", workType: "engineering", role: "lead" }),
  ];

  it("excludes Super Admin profiles cleanly from workforce and project scope", () => {
    const protectedIds = new Set(["sa-1"]);
    expect(isEligibleActiveWorkforceProfile({ id: "sa-1", employment_status: "active" }, protectedIds)).toBe(false);
    expect(isEligibleActiveWorkforceProfile({ id: "u1", employment_status: "active" }, protectedIds)).toBe(true);
    expect(isEligibleActiveWorkforceProfile({ id: "u1", employment_status: "inactive" }, protectedIds)).toBe(false);
  });

  it("isolates Project A, Project B, and cross-department members without allocation percentages", () => {
    const workDate = "2026-12-01"; // Tuesday working day
    const eligibleIds = new Set(allMembers.map((m) => m.userId));

    const memA = resolveProjectMembershipForRange(allocations, "proj-a", [workDate], eligibleIds);
    expect([...memA.memberIds].sort()).toEqual(["u-eng", "u1", "u2"]);

    const memB = resolveProjectMembershipForRange(allocations, "proj-b", [workDate], eligibleIds);
    expect([...memB.memberIds].sort()).toEqual(["u1", "u3"]);

    // Draft project produces 0 members
    const memDraft = resolveProjectMembershipForRange(allocations, "proj-draft", [workDate], eligibleIds);
    expect(memDraft.memberIds.size).toBe(0);

    // Project A KPI counters only include u1, u2, u-eng (u1 and u-eng checked in, u2 not checked in)
    const rows: AttendanceSummaryRowLike[] = [
      makeRow("u1", workDate, { arrivalStatus: "on_time" }),
      makeRow("u3", workDate, { arrivalStatus: "on_time" }),
      makeRow("u-eng", workDate, { arrivalStatus: "late" }),
      makeRow("u4", workDate, { arrivalStatus: "on_time" }),
    ];

    const summaryA = computeAttendanceSummary({
      from: workDate,
      to: workDate,
      today: workDate,
      eligibleMembers: allMembers.filter((m) => memA.memberIds.has(m.userId)),
      eligibleMemberDateKeys: memA.memberDateKeys,
      rows,
    });
    expect(summaryA.expectedTotal).toBe(3);
    expect(summaryA.checkedInCount).toBe(2);
    expect(summaryA.onTimeArrivals).toBe(1);
    expect(summaryA.lateArrivals).toBe(1);
    expect(summaryA.notCheckedInCount).toBe(1);

    // Multi-project employee u1 also appears accurately in Project B without u-eng or u4 leaking
    const summaryB = computeAttendanceSummary({
      from: workDate,
      to: workDate,
      today: workDate,
      eligibleMembers: allMembers.filter((m) => memB.memberIds.has(m.userId)),
      eligibleMemberDateKeys: memB.memberDateKeys,
      rows,
    });
    expect(summaryB.expectedTotal).toBe(2);
    expect(summaryB.checkedInCount).toBe(2);
  });

  it("enforces completed project cutoff after completion while preserving historical reporting", () => {
    const wayfairAlloc = allocations.find((a) => a.projectId === "proj-wayfair")!;
    // Active historical date prior to 2026-11-25 completion
    expect(isProjectAllocationEffectiveOnDate(wayfairAlloc, "2026-11-20")).toBe(true);
    // Date after completion cutoff -> 0 active expected even if legacy status says 'active'
    expect(isProjectAllocationEffectiveOnDate(wayfairAlloc, "2026-12-01")).toBe(false);

    const eligibleIds = new Set(allMembers.map((m) => m.userId));
    const histMem = resolveProjectMembershipForRange(allocations, "proj-wayfair", ["2026-11-20"], eligibleIds);
    expect(histMem.memberIds.has("u2")).toBe(true);

    const postMem = resolveProjectMembershipForRange(allocations, "proj-wayfair", ["2026-12-01"], eligibleIds);
    expect(postMem.memberIds.size).toBe(0);
  });

  it("tracks multi-day employee-days, unique people, and half-day equivalents", () => {
    // Tue 2026-12-01 and Wed 2026-12-02 (both working days)
    const dates = ["2026-12-01", "2026-12-02"];
    const memA = resolveProjectMembershipForRange(
      allocations,
      "proj-a",
      dates,
      new Set(["u1", "u2"]),
    );

    const summary = computeAttendanceSummary({
      from: "2026-12-01",
      to: "2026-12-02",
      today: "2026-12-02",
      eligibleMembers: [makeMember("u1"), makeMember("u2")],
      eligibleMemberDateKeys: memA.memberDateKeys,
      approvedLeaveKeys: new Set(["u2|2026-12-02"]), // 1 full-day leave
      approvedHalfDayLeaveKeys: new Set(["u1|2026-12-02"]), // 0.5d leave (still expected to check in)
      approvedHalfDayWfhKeys: new Set(["u1|2026-12-01"]), // 0.5d WFH (not leave)
      rows: [
        makeRow("u1", "2026-12-01"),
        makeRow("u1", "2026-12-02"),
        makeRow("u2", "2026-12-01"),
      ],
    });

    // u1 works both days (2 expected employee-days), u2 expected 1 day (Dec 2 is full-day leave) -> 3
    expect(summary.uniquePeopleCount).toBe(2);
    expect(summary.expectedEmployeeDays).toBe(3);
    expect(summary.checkedInEmployeeDays).toBe(3);
    expect(summary.approvedLeaveCount).toBe(1);
    expect(summary.halfDayLeaveEquivalents).toBe(0.5);
    expect(summary.halfDayWfhEquivalents).toBe(0.5);
    expect(summary.approvedWfhCount).toBe(1);
    expect(summary.approvedExceptionsCount).toBe(3);
  });

  it("maps project badges & export columns cleanly", () => {
    const badges = resolveUserProjectsOnDate(allocations, "2026-12-01");
    expect(badges.get("u1")?.map((p) => p.code)).toEqual(["TAS-AMZ", "TAS-ABY"]);
    const exportHeaders = ATTENDANCE_MONITORING_COLUMNS.map((c) => c.header);
    expect(exportHeaders).toContain("Project Name");
    expect(exportHeaders).toContain("Project Code");
    expect(exportHeaders).toContain("Leave Status");
    expect(exportHeaders).toContain("WFH Status");
    expect(exportHeaders).toContain("Break Compliance");

    const sampleRow = {
      dayId: "d1",
      userId: "u1",
      fullName: "Alice",
      employeeCode: "TAS001",
      workEmail: "a@tas.ai",
      departmentId: "d",
      departmentName: "Annotation",
      role: "employee",
      workType: "annotation",
      category: "full_time",
      designation: "Annotator",
      workDate: "2026-12-01",
      workMode: "wfh",
      checkInAt: "2026-12-01T04:00:00Z",
      checkOutAt: "2026-12-01T13:00:00Z",
      requiredMinutes: 240,
      status: "present_complete",
      arrivalStatus: "on_time",
      minutesLate: 0,
      scheduledCheckInIst: "2:30 PM IST",
      scheduledShiftEndIst: "6:30 PM IST",
      shiftSource: "organization",
      displayArrivalStatus: "On Time",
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
      timeline: [],
      metrics: {
        workedMinutes: 240,
        taskMinutes: 240,
        breakMinutes: 0,
        blockerMinutes: 0,
        coveredMinutes: 240,
        uncoveredMinutes: 0,
        unitsCompleted: 15,
        entryCount: 4,
        unsubmittedEntries: 0,
      },
      achievement: computeTargetAchievement({
        taskMinutes: 240,
        unitsCompleted: 15,
        unitsApproved: 15,
        unitsRejected: 0,
        targets: {
          hourlyTarget: null,
          dailyTarget: null,
          qualityTargetPct: null,
          maxRejectionRatePct: null,
        },
      }),
      projectCode: "TAS-AMZ",
      projectCodes: ["TAS-AMZ", "TAS-ABY"],
      projectNames: ["Amazon Video", "Abyss Audio"],
      selectedProjectName: "Amazon Video",
      selectedProjectCode: "TAS-AMZ",
      projectWorkMinutes: 180,
      leaveStatusLabel: "Half-Day Leave (First Half)",
      wfhStatusLabel: "Half-Day WFH (Second Half)",
      halfDayLeaveSession: "first_half",
      halfDayWfhSession: "second_half",
      workModeSegments: [],
      entrySource: "geofence_verified",
      entrySourceLabel: "Geofence Verified",
      isManualOverride: false,
      manualCorrectedAt: null,
      manualCorrectionReason: null,
      eodStatus: "submitted",
      eodReport: null,
      blockers: [],
      locationStatus: "not_required",
      locationDistanceM: null,
      locationAccuracyM: null,
      locationLatitude: null,
      locationLongitude: null,
      officeName: null,
    } satisfies OversightRow;

    const projCol = ATTENDANCE_MONITORING_COLUMNS.find((c) => c.key === "projectCode")!;
    expect(projCol.value(sampleRow)).toBe("TAS-AMZ");
  });
});
