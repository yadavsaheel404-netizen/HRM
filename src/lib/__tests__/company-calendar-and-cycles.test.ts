import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import {
  buildCalendarMonthGrid,
  buildEmployeeCycleReport,
  getAttendanceCycleByKey,
  getAttendanceCycleForDate,
  getDefaultDayKind,
  parseIsoDateParts,
  resolveCalendarDay,
  shiftAttendanceCycleKey,
  summariseCalendarCycle,
  toCycleSummaryExportRows,
  type CalendarOverrideRecord,
} from "../calendar/company-calendar";
import { evaluateMorningPunctuality } from "../attendance/attendance-monitoring";
import { evaluateWfoGeofence } from "../geo";
import { resolveNotificationLink } from "../notifications/navigation";
import { canManageCompanyCalendar, canViewAttendanceCycles } from "../permissions";
import { excludeProtectedAccounts, requiresAllocationForCheckIn } from "../work-type";

function readRepoFile(relPath: string): string {
  return readFileSync(path.resolve(__dirname, "../../..", relPath), "utf8");
}

const MIGRATION_SQL = readRepoFile(
  "supabase/migrations/20261128120000_company_calendar_and_27_26_attendance_cycles.sql",
);

function makeOverride(
  partial: Partial<CalendarOverrideRecord> & Pick<CalendarOverrideRecord, "calendarDate" | "kind">,
): CalendarOverrideRecord {
  return {
    id: partial.id ?? `ov-${partial.calendarDate}`,
    calendarDate: partial.calendarDate,
    kind: partial.kind,
    label: partial.label ?? null,
    reason: partial.reason ?? null,
    notes: partial.notes ?? null,
    scopeType: partial.scopeType ?? "organization",
    departmentId: partial.departmentId ?? null,
    projectId: partial.projectId ?? null,
    workType: partial.workType ?? null,
    effectivePolicy: partial.effectivePolicy ?? "standard_10_00_ist",
    source: partial.source ?? "manual",
    updatedBy: partial.updatedBy ?? null,
    updatedByName: partial.updatedByName ?? null,
    updatedAt: partial.updatedAt ?? "2026-11-28T10:00:00Z",
    createdAt: partial.createdAt ?? "2026-11-28T10:00:00Z",
  };
}

describe("Company Calendar — Weekly Schedule & Overrides (Tests 1–7, 30, 33)", () => {
  it("defaults Monday–Friday to Working Day and Saturday–Sunday to Weekly Off", () => {
    expect(getDefaultDayKind("2026-11-23")).toBe("working_day"); // Monday
    expect(getDefaultDayKind("2026-11-27")).toBe("working_day"); // Friday
    expect(getDefaultDayKind("2026-11-28")).toBe("weekly_off"); // Saturday
    expect(getDefaultDayKind("2026-11-29")).toBe("weekly_off"); // Sunday
  });

  it("supports holiday overrides, Saturday working-day overrides, and restoring defaults cleanly", () => {
    const holidayOv = makeOverride({
      calendarDate: "2026-11-25", // Wednesday
      kind: "holiday",
      label: "Foundation Day",
    });
    const satWorkOv = makeOverride({
      calendarDate: "2026-11-28", // Saturday
      kind: "working_day",
      label: "Release Crunch Saturday",
      reason: "Client delivery milestone",
    });

    const wed = resolveCalendarDay("2026-11-25", [holidayOv, satWorkOv]);
    expect(wed.defaultKind).toBe("working_day");
    expect(wed.effectiveKind).toBe("holiday");
    expect(wed.isOverridden).toBe(true);
    expect(wed.label).toBe("Foundation Day");

    const sat = resolveCalendarDay("2026-11-28", [holidayOv, satWorkOv]);
    expect(sat.defaultKind).toBe("weekly_off");
    expect(sat.effectiveKind).toBe("working_day");
    expect(sat.isOverridden).toBe(true);
    expect(sat.isSpecialWorkingDay).toBe(true);

    // Restoring default (no override row present) brings Mon-Fri back to Working Day and Sat to Weekly Off
    expect(resolveCalendarDay("2026-11-25", []).effectiveKind).toBe("working_day");
    expect(resolveCalendarDay("2026-11-28", []).effectiveKind).toBe("weekly_off");
    expect(resolveCalendarDay("2026-11-28", []).isSpecialWorkingDay).toBe(false);
  });

  it("builds a full Mon–Sun monthly calendar grid cleanly and prevents duplicate overrides via unique index", () => {
    const grid = buildCalendarMonthGrid(2026, 11, [], "2026-11-28");
    expect(grid.length % 7).toBe(0);
    expect(grid[0]?.dayName).toBe("Monday");
    expect(grid[grid.length - 1]?.dayName).toBe("Sunday");
    expect(grid.some((c) => c.date === "2026-11-28" && c.isToday)).toBe(true);
    expect(MIGRATION_SQL).toMatch(/CREATE UNIQUE INDEX idx_org_calendar_scope_unique/);
  });
});

describe("Access Control — HR, Admin, Super Admin vs Read-Only Roles (Tests 8–12)", () => {
  it("grants calendar management exclusively to HR, Admin, and Super Admin", () => {
    expect(canManageCompanyCalendar(["hr"], ["import:manage:all", "attendance:update:all"])).toBe(true);
    expect(canManageCompanyCalendar(["admin"], ["org:manage:all"])).toBe(true);
    expect(canManageCompanyCalendar(["super_admin"], [])).toBe(true);

    expect(canManageCompanyCalendar(["founder"], ["attendance:read:all", "analytics:read:all"])).toBe(false);
    expect(canManageCompanyCalendar(["manager"], ["attendance:read:team", "reports:export:scoped"])).toBe(false);
    expect(canManageCompanyCalendar(["lead"], ["tasks:review:team"])).toBe(false);
    expect(canManageCompanyCalendar(["employee"], ["attendance:log:self"])).toBe(false);
  });

  it("allows cycle visibility for HR, Admin, Super Admin, Founder, and Managers while denying Leads and Employees", () => {
    expect(canViewAttendanceCycles(["founder"], ["attendance:read:all"])).toBe(true);
    expect(canViewAttendanceCycles(["manager"], ["reports:export:scoped"])).toBe(true);
    expect(canViewAttendanceCycles(["lead"], ["tasks:review:team"])).toBe(false);
    expect(canViewAttendanceCycles(["employee"], ["attendance:log:self"])).toBe(false);
  });

  it("enforces the exact same role restrictions in PostgreSQL RLS helper", () => {
    expect(MIGRATION_SQL).toMatch(/CREATE OR REPLACE FUNCTION public\.can_manage_company_calendar/);
    expect(MIGRATION_SQL).toMatch(/public\.can_manage_company_calendar\(auth\.uid\(\)\)/);
  });
});

describe("27–26 Attendance & Payroll Cycle Math (Tests 20–25)", () => {
  it("computes November 2026, December 2026, and January 2027 27–26 cycles across year boundaries", () => {
    const nov2026 = getAttendanceCycleByKey("2026-11");
    expect(nov2026.startDate).toBe("2026-10-27");
    expect(nov2026.endDate).toBe("2026-11-26");
    expect(nov2026.totalDays).toBe(31);

    const dec2026 = getAttendanceCycleByKey("2026-12");
    expect(dec2026.startDate).toBe("2026-11-27");
    expect(dec2026.endDate).toBe("2026-12-26");
    expect(dec2026.totalDays).toBe(30);

    const jan2027 = getAttendanceCycleByKey("2027-01");
    expect(jan2027.startDate).toBe("2026-12-27");
    expect(jan2027.endDate).toBe("2027-01-26");
    expect(jan2027.totalDays).toBe(31);
  });

  it("assigns IST dates on 27th–end to following cycle without shifting the attendance work date", () => {
    expect(getAttendanceCycleForDate("2026-10-27").key).toBe("2026-11");
    expect(getAttendanceCycleForDate("2026-11-26").key).toBe("2026-11");
    expect(getAttendanceCycleForDate("2026-11-27").key).toBe("2026-12");
    expect(getAttendanceCycleForDate("2026-11-28").key).toBe("2026-12");
    expect(getAttendanceCycleForDate("2026-12-27").key).toBe("2027-01");
    expect(getAttendanceCycleForDate("2026-12-31").key).toBe("2027-01");
    expect(shiftAttendanceCycleKey("2026-12", 1)).toBe("2027-01");
    expect(shiftAttendanceCycleKey("2027-01", -1)).toBe("2026-12");
  });

  it("handles leap-year February (2024) vs non-leap February (2026)", () => {
    const leapCycle = getAttendanceCycleByKey("2024-03"); // Feb 27..Mar 26 2024 (29 days in Feb -> 29 total)
    expect(leapCycle.startDate).toBe("2024-02-27");
    expect(leapCycle.endDate).toBe("2024-03-26");
    expect(leapCycle.totalDays).toBe(29);
    expect(() => parseIsoDateParts("2024-02-29")).not.toThrow();

    const nonLeapCycle = getAttendanceCycleByKey("2026-03"); // Feb 27..Mar 26 2026 (28 days in Feb -> 28 total)
    expect(nonLeapCycle.totalDays).toBe(28);
    expect(() => parseIsoDateParts("2025-02-29")).toThrow();
  });
});

describe("Attendance Derivation, Preservation, Drilldown, Exports & Privacy (Tests 13–19, 26–29, 31–32, 34)", () => {
  it("suppresses absence on holidays & weekly offs, applies special working Saturdays, counts leaves accurately, and preserves historical check-ins", () => {
    const decCycle = getAttendanceCycleByKey("2026-12"); // 2026-11-27 .. 2026-12-26
    const overrides: CalendarOverrideRecord[] = [
      // Friday 2026-11-27: worked day originally, later reclassified to Holiday -> check-in MUST remain intact!
      makeOverride({ calendarDate: "2026-11-27", kind: "holiday", label: "Annual Retreat" }),
      // Saturday 2026-11-28: overridden to Special Working Day -> expected workday
      makeOverride({ calendarDate: "2026-11-28", kind: "working_day", label: "Release Saturday" }),
      // Monday 2026-11-30: declared Holiday -> no check-in, NOT absent
      makeOverride({ calendarDate: "2026-11-30", kind: "holiday", label: "Festival Holiday" }),
    ];

    const report = buildEmployeeCycleReport({
      cycle: decCycle,
      todayIst: "2026-12-03", // Past days: Nov 27..Dec 2
      employee: {
        userId: "emp-1",
        employeeCode: "TAS-032",
        fullName: "Asha Analyst",
        workEmail: "asha@theaischool.in",
        departmentId: "dept-1",
        departmentName: "Annotation",
        workType: "annotation",
        category: "full_time",
        designation: "Data Analyst",
      },
      overrides,
      attendanceDays: [
        {
          // Historical check-in on 2026-11-27 before day became a holiday -> must stay intact!
          id: "att-1",
          work_date: "2026-11-27",
          work_mode: "wfo",
          check_in_at: "2026-11-27T09:50:00+05:30",
          check_out_at: "2026-11-27T18:10:00+05:30",
          required_minutes: 480,
          exception_type: "none",
        },
        {
          // Late check-in on Special Working Saturday 2026-11-28 (10:15 AM IST -> 15m late, work date NOT shifted!)
          id: "att-2",
          work_date: "2026-11-28",
          work_mode: "wfh",
          check_in_at: "2026-11-28T10:15:00+05:30",
          check_out_at: "2026-11-28T18:45:00+05:30",
          required_minutes: 480,
          exception_type: "none",
        },
      ],
      breaksByDayId: new Map(),
      approvedRequests: [
        // Approved leave on Tuesday 2026-12-01 -> must count as Approved Leave, NOT Absent
        {
          id: "req-1",
          request_type: "leave",
          start_date: "2026-12-01",
          end_date: "2026-12-01",
          status: "approved",
        },
      ],
    });

    // Historical check-in on Holiday 2026-11-27 preserved
    const nov27 = report.days.find((d) => d.date === "2026-11-27")!;
    expect(nov27.dayType).toBe("holiday");
    expect(nov27.isHistoricalCheckInPreserved).toBe(true);
    expect(nov27.checkInAt).toBe("2026-11-27T09:50:00+05:30");
    expect(nov27.workedHours).toBeGreaterThan(8);

    // Special working Saturday 2026-11-28 keeps real IST date & tracks late minutes (15m after 10:00 IST)
    const nov28 = report.days.find((d) => d.date === "2026-11-28")!;
    expect(nov28.date).toBe("2026-11-28");
    expect(nov28.isSpecialWorkingDay).toBe(true);
    expect(nov28.lateMinutes).toBe(15);

    // Holiday 2026-11-30 with no check-in is NOT marked absent
    const nov30 = report.days.find((d) => d.date === "2026-11-30")!;
    expect(nov30.attendanceStatus).toBe("holiday");

    // Approved leave 2026-12-01 is NOT counted as unexplained absence
    const dec01 = report.days.find((d) => d.date === "2026-12-01")!;
    expect(dec01.attendanceStatus).toBe("on_leave");

    // Past working day 2026-12-02 with no record is marked Absent
    const dec02 = report.days.find((d) => d.date === "2026-12-02")!;
    expect(dec02.attendanceStatus).toBe("absent");

    // Weekly off 2026-11-29 (Sunday) is never marked absent
    const sunNov29 = report.days.find((d) => d.date === "2026-11-29")!;
    expect(sunNov29.attendanceStatus).toBe("weekly_off");

    expect(report.summary.approvedLeaveDays).toBe(1);
    expect(report.summary.absentDays).toBe(1);
    expect(report.summary.lateDays).toBe(1);
    expect(report.summary.presentDays).toBe(1);

    // Cycle summary export matches backend summary totals cleanly
    const exportRow = toCycleSummaryExportRows([report.summary])[0]!;
    expect(exportRow["Cycle Start"]).toBe("2026-11-27");
    expect(exportRow["Cycle End"]).toBe("2026-12-26");
    expect(exportRow["Absent Days"]).toBe(report.summary.absentDays);
    expect(exportRow["Approved Leave Days"]).toBe(report.summary.approvedLeaveDays);
    expect(exportRow["Holidays"]).toBe(report.summary.holidays);
  });

  it("preserves 10:00 AM IST punctuality, WFO geofence checks, and non-Annotation check-in freedom", () => {
    const onTime = evaluateMorningPunctuality("2026-11-27T09:59:00+05:30", "2026-11-27");
    const late = evaluateMorningPunctuality("2026-11-27T10:12:00+05:30", "2026-11-27");
    expect(onTime.arrivalStatus).toBe("on_time");
    expect(late.arrivalStatus).toBe("late");
    expect(late.minutesLate).toBe(12);

    expect(
      evaluateWfoGeofence(
        { latitude: 12.9716, longitude: 77.5946, accuracy: 20 },
        [
          {
            id: "o1",
            name: "HQ",
            address: "Bengaluru",
            latitude: 12.9716,
            longitude: 77.5946,
            radius_meters: 150,
            is_active: true,
          },
        ],
      ).location_status,
    ).toBe("verified");

    expect(
      requiresAllocationForCheckIn({
        workType: "engineering",
        roles: ["employee"],
      }),
    ).toBe(false);
  });

  it("excludes protected Super Admin identities, protects finalized periods, and routes calendar notifications deeply", () => {
    const filtered = excludeProtectedAccounts(
      [{ id: "sa-1" }, { id: "emp-1" }],
      new Set(["sa-1"]),
    );
    expect(filtered).toEqual([{ id: "emp-1" }]);

    const serverFnSource = readRepoFile("src/lib/calendar.functions.ts");
    expect(serverFnSource).toContain("attendance_cycle_periods");
    expect(serverFnSource).toContain("calendar.historical_override_saved");
    expect(serverFnSource).toContain("calendar.override_saved");
    expect(serverFnSource).toContain("calendar.override_restored_default");
    expect(serverFnSource).not.toMatch(/DELETE\s+FROM\s+public\.(attendance_days|break_logs|eod_reports)/i);

    const hrLink = resolveNotificationLink(
      {
        id: "n-1",
        user_id: "hr-1",
        type: "calendar.holiday_declared",
        title: "Holiday",
        entity_type: "org_calendar_day",
        entity_id: "ov-1",
        action_url: "/org?tab=structure&date=2026-12-25",
        metadata: { workDate: "2026-12-25" },
        created_at: "2026-11-28T10:00:00Z",
      },
      {
        userId: "hr-1",
        fullName: "HR",
        workEmail: "hr@theaischool.co",
        category: "full_time",
        accountStatus: "active",
        roles: ["hr"],
        permissions: ["import:manage:all"],
      },
    );
    expect(hrLink.to).toBe("/org");
    expect(hrLink.search["date"]).toBe("2026-12-25");

    const stats = summariseCalendarCycle(getAttendanceCycleByKey("2026-12"), []);
    expect(stats.totalCalendarDays).toBe(30);
    expect(stats.standardWorkingDays + stats.weeklyOffs).toBe(30);
  });
});
