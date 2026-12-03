import { describe, it, expect } from "vitest";
import {
  computeShiftHalfDayWindows,
  evaluateWfhWindowAtTime,
  isBreakInsideApprovedLeave,
  isSlotInsideApprovedLeave,
  resolveEffectiveDailySchedule,
} from "../requests/half-day";
import { validateRequestSubmissionConflict } from "../requests/request-conflicts";
import { evaluateMorningPunctuality } from "../attendance/attendance-monitoring";
import { buildDaySlotsForShift } from "../slots";
import {
  buildEmployeeCycleReport,
  type AttendanceCycle,
  type CalendarOverrideRecord,
} from "../calendar/company-calendar";

describe("Dynamic Shift Half-Day Calculation Engine", () => {
  it("computes First/Second Half dynamically from 09:30–18:30 shift with 13:30–14:30 Lunch", () => {
    const win = computeShiftHalfDayWindows("09:30", "18:30", [
      { name: "Lunch Break", category: "lunch", startTime: "13:30", endTime: "14:30" },
      { name: "Short Break", category: "short_break", startTime: "16:45", endTime: "17:00" },
    ]);

    expect(win.firstHalf.startTime).toBe("09:30");
    expect(win.firstHalf.endTime).toBe("13:30");
    expect(win.firstHalf.label).toBe("9:30 AM – 1:30 PM IST");
    expect(win.firstHalf.workingMinutes).toBe(240);

    expect(win.secondHalf.startTime).toBe("14:30");
    expect(win.secondHalf.endTime).toBe("18:30");
    expect(win.secondHalf.label).toBe("2:30 PM – 6:30 PM IST");
    expect(win.secondHalf.workingMinutes).toBe(225); // 240 - 15m Short Break
    expect(win.dividerBreak?.startTime).toBe("13:30");
  });

  it("adjusts boundaries automatically if shift changes to 08:00–17:00 or legacy 10:00–18:00 without lunch", () => {
    const legacyNoLunch = computeShiftHalfDayWindows("10:00", "18:00", []);
    expect(legacyNoLunch.firstHalf.label).toBe("10:00 AM – 2:00 PM IST");
    expect(legacyNoLunch.secondHalf.label).toBe("2:00 PM – 6:00 PM IST");

    const customShift = computeShiftHalfDayWindows("08:00", "17:00", [
      { name: "Lunch", category: "lunch", startTime: "12:00", endTime: "13:00" },
    ]);
    expect(customShift.firstHalf.label).toBe("8:00 AM – 12:00 PM IST");
    expect(customShift.secondHalf.label).toBe("1:00 PM – 5:00 PM IST");
  });
});

describe("Half-Day Leave & Half-Day WFH Attendance, Breaks, and Annotation Slots", () => {
  const breaks = [
    { name: "Lunch Break", category: "lunch", startTime: "13:30", endTime: "14:30" },
    { name: "Short Break", category: "short_break", startTime: "16:45", endTime: "17:00" },
  ];
  const shift = { shiftStart: "09:30", shiftEnd: "18:30" };

  it("evaluates First Half Leave punctuality against Second Half start (2:30 PM IST) and skips breaks inside leave", () => {
    const schedule = resolveEffectiveDailySchedule(shift, breaks, [
      { request_type: "leave", status: "approved", duration_type: "half_day", half_day_session: "first_half" },
    ]);

    expect(schedule.effectiveRequiredCheckIn).toBe("14:30");
    expect(schedule.effectiveRequiredMinutes).toBe(225);
    expect(schedule.leaveDayEquivalent).toBe(0.5);

    // 2:25 PM IST check-in -> On Time (against 2:30 PM Second Half start!)
    const onTime = evaluateMorningPunctuality(
      "2026-12-01T14:25:00+05:30",
      "2026-12-01",
      new Date("2026-12-01T16:00:00+05:30"),
      "none",
      schedule.effectiveRequiredCheckIn,
    );
    expect(onTime.arrivalStatus).toBe("on_time");
    expect(onTime.minutesLate).toBe(0);

    // 2:42 PM IST check-in -> Late by 12 minutes
    const late = evaluateMorningPunctuality(
      "2026-12-01T14:42:00+05:30",
      "2026-12-01",
      new Date("2026-12-01T16:00:00+05:30"),
      "none",
      schedule.effectiveRequiredCheckIn,
    );
    expect(late.arrivalStatus).toBe("late");
    expect(late.minutesLate).toBe(12);

    // Morning break inside First Half Leave skipped; afternoon break kept
    expect(isBreakInsideApprovedLeave(11 * 60, 11 * 60 + 15, schedule.leaveWindow)).toBe(true);
    expect(isBreakInsideApprovedLeave(16 * 60 + 45, 17 * 60, schedule.leaveWindow)).toBe(false);

    // Annotation hourly slots in First Half exempt; Second Half active
    const slots = buildDaySlotsForShift("09:30", "18:30");
    const firstSlot = slots[0]!; // 09:30–10:30
    const afternoonSlot = slots.find((s) => s.startMinutes === 14 * 60 + 30)!; // 14:30–15:30
    expect(isSlotInsideApprovedLeave(firstSlot.startMinutes, firstSlot.endMinutes, schedule.leaveWindow)).toBe(true);
    expect(isSlotInsideApprovedLeave(afternoonSlot.startMinutes, afternoonSlot.endMinutes, schedule.leaveWindow)).toBe(false);
  });

  it("evaluates Second Half Leave and skips breaks falling inside Second Half Leave", () => {
    const schedule = resolveEffectiveDailySchedule(shift, breaks, [
      { request_type: "leave", status: "approved", duration_type: "half_day", half_day_session: "second_half" },
    ]);

    expect(schedule.effectiveRequiredCheckIn).toBe("09:30");
    expect(schedule.effectiveShiftEnd).toBe("13:30");
    expect(schedule.effectiveRequiredMinutes).toBe(240);
    // 16:45–17:00 Short Break sits inside Second Half Leave -> skipped!
    expect(isBreakInsideApprovedLeave(16 * 60 + 45, 17 * 60, schedule.leaveWindow)).toBe(true);
  });

  it("restricts Half-Day WFH authorization strictly to the approved half window", () => {
    const firstHalfWfhSchedule = resolveEffectiveDailySchedule(shift, breaks, [
      { request_type: "wfh", status: "approved", duration_type: "half_day", half_day_session: "first_half" },
    ]);

    // 9:30 AM (inside First Half) -> allowed
    expect(
      evaluateWfhWindowAtTime({
        dailySchedule: firstHalfWfhSchedule,
        istMinutesOfDay: 9 * 60 + 30,
      }).allowed,
    ).toBe(true);

    // 3:00 PM (Second Half office hours) -> denied!
    expect(
      evaluateWfhWindowAtTime({
        dailySchedule: firstHalfWfhSchedule,
        istMinutesOfDay: 15 * 60,
      }).allowed,
    ).toBe(false);

    const secondHalfWfhSchedule = resolveEffectiveDailySchedule(shift, breaks, [
      { request_type: "wfh", status: "approved", duration_type: "half_day", half_day_session: "second_half" },
    ]);
    // 9:30 AM morning -> denied for WFH (must use WFO); 2:30 PM afternoon -> allowed
    expect(
      evaluateWfhWindowAtTime({
        dailySchedule: secondHalfWfhSchedule,
        istMinutesOfDay: 9 * 60 + 30,
      }).allowed,
    ).toBe(false);
    expect(
      evaluateWfhWindowAtTime({
        dailySchedule: secondHalfWfhSchedule,
        istMinutesOfDay: 14 * 60 + 30,
      }).allowed,
    ).toBe(true);
  });
});

describe("Request Conflict Validation (Leave & WFH Half/Full Combinations)", () => {
  const holidayOverrides: CalendarOverrideRecord[] = [
    {
      id: "ov-1",
      calendarDate: "2026-12-25",
      kind: "holiday",
      label: "Christmas",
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

  it("blocks Full-Day Leave + WFH, First Half Leave + First Half WFH, duplicates, holidays, and finalized cycles", () => {
    // Blocks Full-Day Leave overlapping existing Half-Day WFH
    expect(
      validateRequestSubmissionConflict({
        candidate: {
          requestType: "leave",
          durationType: "full_day",
          halfDaySession: null,
          startDate: "2026-12-01",
          endDate: "2026-12-01",
        },
        existingRequests: [
          {
            request_type: "wfh",
            status: "approved",
            duration_type: "half_day",
            half_day_session: "first_half",
            start_date: "2026-12-01",
            end_date: "2026-12-01",
          },
        ],
      }).ok,
    ).toBe(false);

    // Blocks First Half Leave + First Half WFH on same session
    expect(
      validateRequestSubmissionConflict({
        candidate: {
          requestType: "leave",
          durationType: "half_day",
          halfDaySession: "first_half",
          startDate: "2026-12-01",
          endDate: "2026-12-01",
        },
        existingRequests: [
          {
            request_type: "wfh",
            status: "pending",
            duration_type: "half_day",
            half_day_session: "first_half",
            start_date: "2026-12-01",
            end_date: "2026-12-01",
          },
        ],
      }).ok,
    ).toBe(false);

    // Blocks duplicate First Half Leave
    expect(
      validateRequestSubmissionConflict({
        candidate: {
          requestType: "leave",
          durationType: "half_day",
          halfDaySession: "first_half",
          startDate: "2026-12-01",
          endDate: "2026-12-01",
        },
        existingRequests: [
          {
            request_type: "leave",
            status: "approved",
            duration_type: "half_day",
            half_day_session: "first_half",
            start_date: "2026-12-01",
            end_date: "2026-12-01",
          },
        ],
      }).ok,
    ).toBe(false);

    // Blocks holiday
    expect(
      validateRequestSubmissionConflict({
        candidate: {
          requestType: "leave",
          durationType: "half_day",
          halfDaySession: "first_half",
          startDate: "2026-12-25",
          endDate: "2026-12-25",
        },
        existingRequests: [],
        calendarOverrides: holidayOverrides,
      }).ok,
    ).toBe(false);

    // Blocks finalized 27–26 attendance cycle
    expect(
      validateRequestSubmissionConflict({
        candidate: {
          requestType: "wfh",
          durationType: "half_day",
          halfDaySession: "second_half",
          startDate: "2026-11-10",
          endDate: "2026-11-10",
        },
        existingRequests: [],
        finalizedCycleKeys: new Set(["2026-11"]),
      }).ok,
    ).toBe(false);
  });

  it("explicitly ALLOWS First Half WFH + Second Half Leave on the same date", () => {
    const res = validateRequestSubmissionConflict({
      candidate: {
        requestType: "leave",
        durationType: "half_day",
        halfDaySession: "second_half",
        startDate: "2026-12-01",
        endDate: "2026-12-01",
      },
      existingRequests: [
        {
          request_type: "wfh",
          status: "approved",
          duration_type: "half_day",
          half_day_session: "first_half",
          start_date: "2026-12-01",
          end_date: "2026-12-01",
        },
      ],
    });
    expect(res.ok).toBe(true);
  });
});

describe("27th–26th Payroll Cycle Integration for Half-Day Leave & Half-Day WFH", () => {
  const cycle: AttendanceCycle = {
    key: "2026-12",
    label: "December 2026 Cycle",
    shortLabel: "27 Nov 2026 – 26 Dec 2026",
    startDate: "2026-11-27",
    endDate: "2026-12-26",
    year: 2026,
    month: 12,
    totalDays: 30,
  };

  it("credits 0.5 leave days for Half-Day Leave and keeps 0.5 WFH separate from leave with zero salary deductions", () => {
    const report = buildEmployeeCycleReport({
      cycle,
      todayIst: "2026-12-03",
      employee: {
        userId: "u1",
        employeeCode: "TAS001",
        fullName: "Alice",
        workEmail: "a@tas.ai",
        departmentId: "d1",
        departmentName: "Annotation",
        workType: "annotation",
        category: "full_time",
        designation: "Annotator",
        joiningDate: "2026-01-01",
      },
      overrides: [],
      attendanceDays: [
        // 2026-12-01: First Half Leave + checked in at 2:25 PM (On Time) for 4 hours
        {
          id: "day-1",
          work_date: "2026-12-01",
          work_mode: "wfo",
          check_in_at: "2026-12-01T14:25:00+05:30",
          check_out_at: "2026-12-01T18:30:00+05:30",
          required_minutes: 240,
          exception_type: "none",
        },
        // 2026-12-02: Second Half WFH (checked in at 9:30 AM)
        {
          id: "day-2",
          work_date: "2026-12-02",
          work_mode: "wfo",
          check_in_at: "2026-12-02T09:30:00+05:30",
          check_out_at: "2026-12-02T18:30:00+05:30",
          required_minutes: 480,
          exception_type: "none",
        },
      ],
      breaksByDayId: new Map(),
      approvedRequests: [
        {
          id: "req-1",
          request_type: "leave",
          start_date: "2026-12-01",
          end_date: "2026-12-01",
          status: "approved",
          duration_type: "half_day",
          half_day_session: "first_half",
        },
        {
          id: "req-2",
          request_type: "wfh",
          start_date: "2026-12-02",
          end_date: "2026-12-02",
          status: "approved",
          duration_type: "half_day",
          half_day_session: "second_half",
        },
      ],
      shiftPolicies: [
        {
          id: "sp-1",
          scope: "organization",
          userId: null,
          shiftStart: "09:30",
          shiftEnd: "18:30",
          effectiveFrom: "2026-11-30",
          effectiveUntil: null,
          status: "active",
          reason: null,
          version: 1,
          createdBy: null,
          createdAt: null,
        },
      ],
      breakPolicies: [
        {
          id: "bp-lunch",
          seriesId: "bp-lunch",
          scope: "organization",
          departmentId: null,
          workType: null,
          userId: null,
          name: "Lunch Break",
          category: "lunch",
          startTime: "13:30",
          endTime: "14:30",
          durationMinutes: 60,
          effectiveFrom: "2026-11-30",
          effectiveUntil: null,
          enabled: true,
          autoStart: true,
          manualReturnConfirmation: true,
          alertEnabled: true,
          alertRepeatSeconds: 60,
          status: "active",
          version: 1,
          supersedesId: null,
          reason: null,
          notes: null,
          createdBy: null,
          createdAt: null,
        },
      ],
      now: new Date("2026-12-03T10:00:00+05:30"),
    });

    expect(report.summary.approvedLeaveDays).toBe(0.5);
    expect(report.summary.halfDayLeaveCount).toBe(1);
    expect(report.summary.wfhDays).toBe(0.5);
    expect(report.summary.halfDayWfhCount).toBe(1);
    expect(report.summary.lateDays).toBe(0);
    // Ensure zero automatic salary deduction properties exist
    expect((report.summary as Record<string, unknown>)["salaryDeduction"]).toBeUndefined();
  });
});
