import { describe, expect, it } from "vitest";
import {
  applyBreakPolicyPlanInMemory,
  computeMiddayBreakImpact,
  evaluateDynamicScheduledBreakEligibility,
  evaluateDynamicScheduledBreakWindow,
  planBreakPolicyRemoval,
  planBreakPolicyUpsert,
  resolveApplicableBreakPolicies,
  toScheduledBreakWindows,
  validateBreakPolicyProposal,
  type BreakPolicy,
} from "../breaks/break-policy";
import { generateDaySlots } from "../shift/shift-policy";

describe("Dynamic Break Management Engine", () => {
  const baselineLunch: BreakPolicy = {
    id: "pol-lunch-v1",
    seriesId: "ser-lunch",
    scope: "organization",
    departmentId: null,
    workType: null,
    userId: null,
    name: "Lunch Break",
    category: "lunch",
    startTime: "13:30",
    endTime: "14:30",
    durationMinutes: 60,
    effectiveFrom: "2026-01-01",
    effectiveUntil: null,
    enabled: true,
    autoStart: true,
    manualReturnConfirmation: true,
    alertEnabled: true,
    alertRepeatSeconds: 30,
    status: "active",
    version: 1,
    supersedesId: null,
    reason: "Baseline",
    notes: null,
    createdBy: null,
    createdAt: null,
    updatedAt: null,
  };

  it("supports 0 scheduled breaks with zero auto-starts and zero slot break deductions", () => {
    const resolved = resolveApplicableBreakPolicies([], "2026-12-01", { userId: "emp-1" });
    expect(resolved).toEqual([]);

    const slots = generateDaySlots("09:30", "18:00", toScheduledBreakWindows(resolved));
    expect(slots.every((s) => s.scheduledBreakMinutes === 0 && !s.isScheduledBreakOnly)).toBe(true);
  });

  it("supports 3 custom scheduled breaks sorted chronologically and deducts break minutes accurately in slots", () => {
    const morningTea: BreakPolicy = {
      ...baselineLunch,
      id: "pol-tea",
      seriesId: "ser-tea",
      name: "Morning Tea",
      category: "short_break",
      startTime: "11:00",
      endTime: "11:15",
      durationMinutes: 15,
      version: 2,
    };
    const eveningSync: BreakPolicy = {
      ...baselineLunch,
      id: "pol-sync",
      seriesId: "ser-sync",
      name: "Evening Wellness Break",
      category: "other",
      startTime: "16:30",
      endTime: "16:50",
      durationMinutes: 20,
      version: 3,
    };

    const resolved = resolveApplicableBreakPolicies(
      [eveningSync, baselineLunch, morningTea],
      "2026-12-01",
    );
    expect(resolved.map((b) => b.name)).toEqual([
      "Morning Tea",
      "Lunch Break",
      "Evening Wellness Break",
    ]);

    const slots = generateDaySlots("09:30", "18:00", toScheduledBreakWindows(resolved));
    const slot1330 = slots.find((s) => s.key === "1330-1430");
    expect(slot1330?.scheduledBreakMinutes).toBe(60);
    expect(slot1330?.isScheduledBreakOnly).toBe(true);
    const slot1630 = slots.find((s) => s.key === "1630-1730");
    expect(slot1630?.scheduledBreakMinutes).toBe(20);
    expect(slot1630?.requiredMinutes).toBe(40);
  });

  it("rejects overlapping active breaks and non-chronological windows", () => {
    const overlapCheck = validateBreakPolicyProposal(
      {
        scope: "organization",
        name: "Midday Coffee",
        category: "short_break",
        startTime: "14:00",
        endTime: "14:15",
        effectiveFrom: "2026-12-01",
        enabled: true,
        autoStart: true,
        manualReturnConfirmation: true,
        alertEnabled: true,
        alertRepeatSeconds: 30,
      },
      [baselineLunch],
      { shiftStart: "09:30", shiftEnd: "18:00", today: "2026-12-01" },
    );

    expect(overlapCheck.ok).toBe(false);
    expect(overlapCheck.errors[0]).toContain("overlaps");

    const invalidTime = validateBreakPolicyProposal(
      {
        scope: "organization",
        name: "Backwards",
        category: "short_break",
        startTime: "15:00",
        endTime: "14:30",
        effectiveFrom: "2026-12-01",
        enabled: true,
        autoStart: true,
        manualReturnConfirmation: true,
        alertEnabled: true,
        alertRepeatSeconds: 30,
      },
      [],
    );
    expect(invalidTime.ok).toBe(false);
  });

  it("preserves historical effective dates when editing or removing a scheduled break", () => {
    const plan = planBreakPolicyRemoval([baselineLunch], "ser-lunch", "2026-12-01", "2026-12-01");
    expect(plan.truncations).toEqual([{ id: "pol-lunch-v1", newUntil: "2026-11-30" }]);
    expect(plan.touchesTodayOrPast).toBe(true);

    const after = applyBreakPolicyPlanInMemory([baselineLunch], plan);
    expect(resolveApplicableBreakPolicies(after, "2026-11-30").length).toBe(1);
    expect(resolveApplicableBreakPolicies(after, "2026-12-01").length).toBe(0);

    const impact = computeMiddayBreakImpact({
      existingPolicies: [baselineLunch],
      plan,
      today: "2026-12-01",
      checkedInTodayCount: 18,
      activeBreakLogs: [{ breakPolicySeriesId: "ser-lunch", category: "lunch" }],
      completedBreakLogsTodayCount: 2,
    });
    expect(impact.requiresConfirmation).toBe(true);
    expect(impact.afterBreaksToday.length).toBe(0);
    expect(impact.warnings.length).toBeGreaterThan(0);

    const editPlan = planBreakPolicyUpsert(
      [baselineLunch],
      {
        seriesId: "ser-lunch",
        scope: "organization",
        name: "Extended Lunch",
        category: "lunch",
        startTime: "13:00",
        endTime: "14:00",
        effectiveFrom: "2026-12-02",
        enabled: true,
        autoStart: true,
        manualReturnConfirmation: true,
        alertEnabled: true,
        alertRepeatSeconds: 30,
      },
      "2026-12-01",
    );
    expect(editPlan.touchesTodayOrPast).toBe(false);
    const afterEdit = applyBreakPolicyPlanInMemory([baselineLunch], editPlan);
    expect(resolveApplicableBreakPolicies(afterEdit, "2026-12-01")[0]?.startTime).toBe("13:30");
    expect(resolveApplicableBreakPolicies(afterEdit, "2026-12-02")[0]?.name).toBe("Extended Lunch");
  });

  it("evaluates window & auto-start eligibility and suppresses auto-breaks on non-working days", () => {
    const resolved = resolveApplicableBreakPolicies([baselineLunch], "2026-12-01")[0]!;
    const checkInMorning = "2026-12-01T09:28:00+05:30";
    const duringWindow = new Date("2026-12-01T13:35:00+05:30");

    expect(evaluateDynamicScheduledBreakWindow(resolved, "2026-12-01", duringWindow).canStart).toBe(true);
    expect(
      evaluateDynamicScheduledBreakEligibility(resolved, {
        checkInAt: checkInMorning,
        checkOutAt: null,
        exceptionType: "none",
        currentTime: duringWindow,
        workDate: "2026-12-01",
      }).eligible,
    ).toBe(true);

    const onLeave = evaluateDynamicScheduledBreakEligibility(resolved, {
      checkInAt: checkInMorning,
      checkOutAt: null,
      exceptionType: "leave",
      currentTime: duringWindow,
      workDate: "2026-12-01",
    });
    expect(onLeave.eligible).toBe(false);
    if (!onLeave.eligible) expect(onLeave.code).toBe("non_working_day");

    const onHoliday = evaluateDynamicScheduledBreakEligibility(resolved, {
      checkInAt: checkInMorning,
      checkOutAt: null,
      exceptionType: "holiday",
      currentTime: duringWindow,
      workDate: "2026-12-01",
    });
    expect(onHoliday.eligible).toBe(false);
  });
});
