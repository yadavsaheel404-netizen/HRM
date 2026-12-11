import { describe, expect, it } from "vitest";
import {
  BASELINE_POLICY,
  applyPlanInMemory,
  computeAttendanceImpact,
  computeLateArrival,
  computeSlotImpact,
  generateDaySlots,
  hasNoActiveOverlap,
  intervalsOverlap,
  planShiftPolicyChange,
  reconcileEntriesWithSlots,
  resolveShiftPolicy,
  type ShiftPolicy,
} from "../shift/shift-policy";
import { evaluateMorningPunctuality, buildAttendanceTimeline } from "../attendance/attendance-monitoring";
import { buildDaySlotsForShift, DAY_SLOTS, slotKeyOf, slotRange } from "../slots";
import {
  canManageCompanyCalendar,
  canManageEmployeeShiftPolicies,
  canManageShiftPolicyScope,
} from "../permissions";
import { ATTENDANCE_MONITORING_COLUMNS } from "../attendance/attendance-export";
import { buildEmployeeCycleReport, getAttendanceCycleForDate } from "../calendar/company-calendar";
import fs from "node:fs";
import path from "node:path";

const base = (over: Partial<ShiftPolicy>): ShiftPolicy => ({
  id: "p1",
  scope: "organization",
  userId: null,
  shiftStart: "10:00",
  shiftEnd: "18:00",
  effectiveFrom: "2000-01-01",
  effectiveUntil: null,
  status: "active",
  reason: "baseline",
  version: 1,
  createdBy: null,
  createdAt: "2026-01-01T00:00:00Z",
  ...over,
});

const D = "2026-11-30";
const at = (hm: string, date = D) => `${date}T${hm}:00+05:30`;
const nine30 = base({ id: "p2", shiftStart: "09:30", effectiveFrom: D, version: 2, createdAt: "2026-11-30T05:00:00Z" });
const baseline = base({ effectiveUntil: "2026-11-29" });
const policies = [baseline, nine30];

describe("shift policy resolution (date-effective)", () => {
  it("defaults to the baseline 10:00 when no policy rows exist", () => {
    const r = resolveShiftPolicy([], D);
    expect(r.shiftStart).toBe("10:00");
    expect(r.source).toBe("baseline");
    expect(BASELINE_POLICY.shiftEnd).toBe("18:00");
  });
  it("selects the policy by IST work date with correct boundaries", () => {
    expect(resolveShiftPolicy(policies, "2026-11-29").shiftStart).toBe("10:00");
    expect(resolveShiftPolicy(policies, "2026-11-30").shiftStart).toBe("09:30");
    expect(resolveShiftPolicy(policies, "2026-12-05").shiftStart).toBe("09:30");
    expect(resolveShiftPolicy(policies, "2026-11-30").rangeLabel).toBe("9:30 AM – 6:00 PM IST");
  });
  it("employee exceptions take precedence; revoked policies are ignored", () => {
    const night = base({ id: "e1", scope: "employee", userId: "u-night", shiftStart: "20:00", shiftEnd: "23:59", effectiveFrom: D, version: 1 });
    const revoked = base({ id: "r1", shiftStart: "08:00", effectiveFrom: D, status: "revoked", version: 9 });
    const all = [...policies, night, revoked];
    expect(resolveShiftPolicy(all, D, "u-night").shiftStart).toBe("20:00");
    expect(resolveShiftPolicy(all, D, "u-night").source).toBe("employee");
    expect(resolveShiftPolicy(all, D, "u-other").shiftStart).toBe("09:30");
  });
});

describe("late arrival classification against 9:30", () => {
  const cases: Array<[string, string, number]> = [
    ["09:27", "on_time", 0],
    ["09:28", "on_time", 0],
    ["09:29", "on_time", 0],
    ["09:30", "on_time", 0],
    ["09:31", "late", 1],
    ["09:43", "late", 13],
    ["09:44", "late", 14],
    ["09:45", "late", 15],
    ["09:58", "late", 28],
    ["10:24", "late", 54],
  ];
  for (const [t, status, mins] of cases) {
    it(`${t} → ${status}${mins ? ` by ${mins}m` : ""}`, () => {
      const r = evaluateMorningPunctuality(at(t), D, new Date(`${D}T12:00:00+05:30`), "none", "09:30");
      expect(r.arrivalStatus).toBe(status);
      expect(r.minutesLate).toBe(mins);
      expect(r.scheduledTimeIst).toBe("9:30 AM IST");
    });
  }
  it("truncates seconds (no implicit grace, display-minute resolution)", () => {
    expect(computeLateArrival(`${D}T09:30:59+05:30`, D, "09:30").lateMinutes).toBe(0);
    expect(computeLateArrival(`${D}T09:31:00+05:30`, D, "09:30").lateMinutes).toBe(1);
  });
  it("keeps the 10:00 baseline when no shift is supplied (backwards compatible)", () => {
    expect(evaluateMorningPunctuality(at("09:44"), D).arrivalStatus).toBe("on_time");
  });
  it("never marks leave / holiday / weekly-off days late", () => {
    for (const ex of ["leave", "holiday", "weekly_off"]) {
      const r = evaluateMorningPunctuality(at("11:00"), D, new Date(), ex, "09:30");
      expect(r.minutesLate).toBe(0);
      expect(r.arrivalStatus).not.toBe("late");
    }
  });
  it("timeline reflects the effective reporting label", () => {
    const events = buildAttendanceTimeline({
      workDate: D, checkInAt: at("09:20"), checkOutAt: null, minutesLate: 0, arrivalStatus: "on_time", breaks: [],
      scheduledStartLabel: "9:30 AM",
    });
    expect(events[0]?.subtitle).toContain("9:30 AM");
  });
  it("employee on a different shift is judged against their own schedule", () => {
    const night = base({ id: "e1", scope: "employee", userId: "u-night", shiftStart: "20:00", shiftEnd: "23:59", effectiveFrom: D });
    const shift = resolveShiftPolicy([...policies, night], D, "u-night");
    const r = evaluateMorningPunctuality(at("20:05"), D, new Date(`${D}T23:00:00+05:30`), "none", shift.shiftStart);
    expect(r.minutesLate).toBe(5);
    const early = evaluateMorningPunctuality(at("19:55"), D, new Date(`${D}T23:00:00+05:30`), "none", shift.shiftStart);
    expect(early.arrivalStatus).toBe("on_time");
  });
});

describe("historical policy selection and attendance report parity", () => {
  it("same check-in is on time historically and late after the change", () => {
    const hist = resolveShiftPolicy(policies, "2026-11-27");
    const cur = resolveShiftPolicy(policies, "2026-11-30");
    expect(evaluateMorningPunctuality(at("09:44", "2026-11-27"), "2026-11-27", new Date(), "none", hist.shiftStart).arrivalStatus).toBe("on_time");
    expect(evaluateMorningPunctuality(at("09:44"), D, new Date(), "none", cur.shiftStart).minutesLate).toBe(14);
  });
  it("27–26 cycle report uses the effective policy per date and the same lateness result", () => {
    const cycle = getAttendanceCycleForDate("2026-11-30");
    const mk = (date: string, hm: string) => ({
      id: `d-${date}`, work_date: date, check_in_at: at(hm, date), check_out_at: at("18:00", date),
      work_mode: "wfo", required_minutes: 480, exception_type: "none",
    });
    const report = buildEmployeeCycleReport({
      cycle,
      todayIst: "2026-12-10",
      employee: { userId: "u1", employeeCode: "TAS1", fullName: "A", workEmail: null, departmentId: null, departmentName: null, workType: "annotation", category: "full_time", designation: null },
      overrides: [],
      attendanceDays: [mk("2026-11-27", "09:44"), mk("2026-11-30", "09:44")] as never,
      breaksByDayId: new Map(),
      approvedRequests: [],
      shiftPolicies: policies,
      now: new Date("2026-12-10T12:00:00+05:30"),
    });
    const hist = report.days.find((x) => x.date === "2026-11-27")!;
    const cur = report.days.find((x) => x.date === "2026-11-30")!;
    expect(hist.lateMinutes).toBe(0);
    expect(cur.lateMinutes).toBe(14);
    expect(cur.checkInAt).toBe(at("09:44")); // timestamp untouched
    expect(cur.scheduledShift).toContain("9:30 AM – 6:00 PM IST");
  });
});

describe("annotation hourly slot generation", () => {
  it("9:30–18:00 starts at 9:30 with a partial final slot and a lunch-only slot", () => {
    const s = generateDaySlots("09:30", "18:00");
    expect(s.map((x) => x.label)).toEqual([
      "9:30–10:30", "10:30–11:30", "11:30–12:30", "12:30–1:30", "1:30–2:30", "2:30–3:30", "3:30–4:30", "4:30–5:30", "5:30–6:00",
    ]);
    expect(s[8]!.isPartial).toBe(true);
    expect(s[8]!.durationMinutes).toBe(30);
    const lunch = s.find((x) => x.label === "1:30–2:30")!;
    expect(lunch.isScheduledBreakOnly).toBe(true);
    expect(lunch.requiredMinutes).toBe(0);
    const shortBreakSlot = s.find((x) => x.label === "4:30–5:30")!;
    expect(shortBreakSlot.scheduledBreakMinutes).toBe(15);
    expect(shortBreakSlot.requiredMinutes).toBe(45);
    expect(shortBreakSlot.isScheduledBreakOnly).toBe(false);
  });
  it("10:00–18:00 yields the original eight on-the-hour slots and no break-only slot", () => {
    const s = generateDaySlots("10:00", "18:00");
    expect(s).toHaveLength(8);
    expect(s[0]!.key).toBe("10-11");
    expect(s.some((x) => x.isScheduledBreakOnly)).toBe(false);
    expect(DAY_SLOTS.map((x) => x.key)).toEqual(s.map((x) => x.key));
  });
  it("handles non-hour-aligned starts (9:15) with distinct keys", () => {
    const s = generateDaySlots("09:15", "18:00");
    expect(s[0]!.label).toBe("9:15–10:15");
    expect(s[0]!.key).toBe("0915-1015");
    expect(s[s.length - 1]!.label).toBe("5:15–6:00");
    expect(s[s.length - 1]!.isPartial).toBe(true);
  });
  it("slot ranges are deterministic IST → UTC", () => {
    const slots = buildDaySlotsForShift("09:30", "18:00");
    const { start, end } = slotRange(D, slots[0]!);
    expect(start.toISOString()).toBe("2026-11-30T04:00:00.000Z");
    expect(end.toISOString()).toBe("2026-11-30T05:00:00.000Z");
  });
  it("rejects invalid shifts", () => {
    expect(() => generateDaySlots("18:00", "09:30")).toThrow();
  });
});

describe("existing annotation entries are preserved when the schedule changes", () => {
  const oldSlots = buildDaySlotsForShift("10:00", "18:00");
  const newSlots = buildDaySlotsForShift("09:30", "18:00");
  const e = (s: string, en: string, id: string) => ({ id, started_at: at(s), ended_at: at(en) });
  const entries = [e("10:00", "11:00", "a"), e("11:00", "12:00", "b")];

  it("flags entries that no longer align but never re-times them", () => {
    const r = reconcileEntriesWithSlots(newSlots, entries);
    expect(r.matched.size).toBe(0);
    expect(r.needsReview.map((x) => x.id)).toEqual(["a", "b"]);
    expect(entries[0]!.started_at).toBe(at("10:00")); // untouched
    const impact = computeSlotImpact(entries, oldSlots, newSlots);
    expect(impact.needsReview).toBe(2);
    expect(impact.stillAligned).toBe(0);
  });
  it("entries aligned under both schedules need no review", () => {
    const aligned = [e("10:30", "11:30", "x")];
    const impact = computeSlotImpact(aligned, buildDaySlotsForShift("10:30", "18:00"), newSlots);
    expect(impact.stillAligned).toBe(1);
    expect(impact.needsReview).toBe(0);
  });
  it("slotKeyOf maps entries onto the effective slots and detects overlap duplicates", () => {
    expect(slotKeyOf(at("09:30"), at("10:30"), newSlots)).toBe("0930-1030");
    expect(slotKeyOf(at("10:00"), at("11:00"), newSlots)).toBeNull();
    expect(intervalsOverlap(at("09:30"), at("10:30"), at("10:00"), at("11:00"))).toBe(true);
    expect(intervalsOverlap(at("09:30"), at("10:30"), at("10:30"), at("11:30"))).toBe(false);
  });
});

describe("policy change planning, versioning and non-overlap", () => {
  const proposal = (over = {}) => ({
    scope: "organization" as const, userId: null, shiftStart: "09:30", shiftEnd: "18:00",
    effectiveFrom: D, effectiveUntil: null, reason: "Reporting time moved to 9:30", ...over,
  });
  const open = [base({})];

  it("truncates the open-ended baseline at the day before and inserts a new version", () => {
    const res = planShiftPolicyChange(open, proposal());
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.plan.truncations).toEqual([{ id: "p1", newUntil: "2026-11-29" }]);
    expect(res.plan.revocations).toEqual([]);
    expect(res.plan.inserts).toHaveLength(1);
    expect(res.plan.inserts[0]!.previousShiftStart).toBe("10:00");
    const after = applyPlanInMemory(open, res.plan);
    expect(hasNoActiveOverlap(after)).toBe(true);
    expect(resolveShiftPolicy(after, "2026-11-29").shiftStart).toBe("10:00");
    expect(resolveShiftPolicy(after, D).shiftStart).toBe("09:30");
  });
  it("supports a second change on 5 Dec preserving 30 Nov – 4 Dec", () => {
    const first = planShiftPolicyChange(open, proposal());
    if (!first.ok) throw new Error("plan");
    const afterFirst = applyPlanInMemory(open, first.plan);
    const second = planShiftPolicyChange(afterFirst, proposal({ shiftStart: "09:00", effectiveFrom: "2026-12-05" }));
    if (!second.ok) throw new Error("plan2");
    const afterSecond = applyPlanInMemory(afterFirst, second.plan);
    expect(hasNoActiveOverlap(afterSecond)).toBe(true);
    expect(resolveShiftPolicy(afterSecond, "2026-12-04").shiftStart).toBe("09:30");
    expect(resolveShiftPolicy(afterSecond, "2026-12-05").shiftStart).toBe("09:00");
  });
  it("a bounded change keeps the schedule after it (tail clone) with no overlap", () => {
    const res = planShiftPolicyChange(open, proposal({ effectiveFrom: "2026-12-01", effectiveUntil: "2026-12-03" }));
    if (!res.ok) throw new Error("plan");
    const after = applyPlanInMemory(open, res.plan);
    expect(hasNoActiveOverlap(after)).toBe(true);
    expect(resolveShiftPolicy(after, "2026-12-02").shiftStart).toBe("09:30");
    expect(resolveShiftPolicy(after, "2026-12-04").shiftStart).toBe("10:00");
    expect(resolveShiftPolicy(after, "2026-11-30").shiftStart).toBe("10:00");
  });
  it("same-start replacement revokes (keeps) the old row for history", () => {
    const first = planShiftPolicyChange(open, proposal());
    if (!first.ok) throw new Error("plan");
    const afterFirst = applyPlanInMemory(open, first.plan);
    const again = planShiftPolicyChange(afterFirst, proposal({ shiftStart: "09:15" }));
    if (!again.ok) throw new Error("plan");
    expect(again.plan.revocations.length).toBe(1);
    const after = applyPlanInMemory(afterFirst, again.plan);
    expect(after.filter((p) => p.status === "revoked")).toHaveLength(1);
    expect(hasNoActiveOverlap(after)).toBe(true);
  });
  it("validates inputs and rejects no-ops", () => {
    expect(planShiftPolicyChange(open, proposal({ shiftStart: "19:00" })).ok).toBe(false);
    expect(planShiftPolicyChange(open, proposal({ reason: "" })).ok).toBe(false);
    expect(planShiftPolicyChange(open, proposal({ shiftStart: "10:00" })).ok).toBe(false);
    expect(planShiftPolicyChange(open, proposal({ effectiveUntil: "2026-11-01" })).ok).toBe(false);
  });
  it("concurrent edit detection: plan carries the version it was based on", () => {
    const res = planShiftPolicyChange(open, proposal());
    if (!res.ok) throw new Error("plan");
    expect(res.plan.expectedMaxVersion).toBe(1);
  });
});

describe("same-day retroactive impact preview", () => {
  const rows = [
    { userId: "u1", name: "A", workDate: D, checkInAt: at("09:27") },
    { userId: "u2", name: "B", workDate: D, checkInAt: at("09:43") },
    { userId: "u3", name: "C", workDate: D, checkInAt: at("09:58") },
    { userId: "u4", name: "D", workDate: D, checkInAt: at("10:24") },
    { userId: "u5", name: "E", workDate: D, checkInAt: at("11:00"), exceptionType: "leave" },
    { userId: "u6", name: "F", workDate: D, checkInAt: at("09:44"), hasApprovedCorrection: true },
  ];
  const before = [base({})];
  const planned = planShiftPolicyChange(before, {
    scope: "organization", userId: null, shiftStart: "09:30", shiftEnd: "18:00", effectiveFrom: D, effectiveUntil: null, reason: "9:30 reporting",
  });
  it("counts On Time → Late and Late → minutes changed without touching timestamps", () => {
    if (!planned.ok) throw new Error("plan");
    const after = applyPlanInMemory(before, planned.plan);
    const snapshot = JSON.stringify(rows);
    const impact = computeAttendanceImpact(rows, before, after);
    expect(JSON.stringify(rows)).toBe(snapshot);
    expect(impact.onTimeToLate).toBe(3); // 09:43, 09:44, 09:58
    expect(impact.lateMinutesChanged).toBe(1); // 10:24 was late 24 → 54
    expect(impact.lateToOnTime).toBe(0);
    expect(impact.unchanged).toBe(1); // 09:27 on time both
    expect(impact.skippedExceptions).toBe(1);
    expect(impact.withApprovedCorrection).toBe(1);
    const c = impact.changes.find((x) => x.userId === "u4")!;
    expect(c.before.lateMinutes).toBe(24);
    expect(c.after.lateMinutes).toBe(54);
    expect(impact.changes.find((x) => x.userId === "u2")!.after.lateMinutes).toBe(13);
  });
  it("moving the time later reports Late → On Time", () => {
    const later = planShiftPolicyChange(before, {
      scope: "organization", userId: null, shiftStart: "10:30", shiftEnd: "18:00", effectiveFrom: D, effectiveUntil: null, reason: "later start",
    });
    if (!later.ok) throw new Error("plan");
    const impact = computeAttendanceImpact([{ userId: "u9", workDate: D, checkInAt: at("10:24") }], before, applyPlanInMemory(before, later.plan));
    expect(impact.lateToOnTime).toBe(1);
  });
});

describe("authorization and export reconciliation", () => {
  it("only HR / Admin / Super Admin (with org permission) can manage; Founder, Manager, Lead, Employee cannot", () => {
    expect(canManageCompanyCalendar(["super_admin"], [])).toBe(true);
    expect(canManageCompanyCalendar(["hr"], ["org:manage:all"])).toBe(true);
    expect(canManageCompanyCalendar(["admin"], ["org:manage:all"])).toBe(true);
    for (const role of ["founder", "manager", "lead", "employee"]) {
      expect(canManageCompanyCalendar([role], ["attendance:read:all"])).toBe(false);
    }
  });
  it("restricts employee-specific shift creation/editing/deletion to Super Admin only while preserving org-wide shift permissions for HR & Admin", () => {
    expect(canManageEmployeeShiftPolicies(["super_admin"])).toBe(true);
    for (const role of ["hr", "admin", "founder", "manager", "lead", "employee"]) {
      expect(canManageEmployeeShiftPolicies([role])).toBe(false);
    }

    // Organization-wide shift schedules remain editable by HR, Admin, and Super Admin
    expect(canManageShiftPolicyScope("organization", ["super_admin"], [])).toBe(true);
    expect(canManageShiftPolicyScope("organization", ["hr"], ["org:manage:all"])).toBe(true);
    expect(canManageShiftPolicyScope("organization", ["hr"], ["attendance:update:all"])).toBe(true);
    expect(canManageShiftPolicyScope("organization", ["admin"], ["org:manage:all"])).toBe(true);
    expect(canManageShiftPolicyScope("organization", ["admin"], ["import:manage:all"])).toBe(true);
    for (const role of ["founder", "manager", "lead", "employee"]) {
      expect(canManageShiftPolicyScope("organization", [role], ["org:manage:all", "attendance:read:all"])).toBe(false);
    }

    // Employee-specific shift overrides are blocked for HR and Admin even when holding org/attendance permissions
    expect(canManageShiftPolicyScope("employee", ["super_admin"], [])).toBe(true);
    expect(canManageShiftPolicyScope("employee", ["hr"], ["org:manage:all", "attendance:update:all"])).toBe(false);
    expect(canManageShiftPolicyScope("employee", ["admin"], ["org:manage:all", "import:manage:all", "attendance:update:all"])).toBe(false);
    for (const role of ["founder", "manager", "lead", "employee"]) {
      expect(canManageShiftPolicyScope("employee", [role], ["org:manage:all"])).toBe(false);
    }
  });
  it("CSV columns come from the same derived row fields as the table", () => {
    const row = {
      workDate: D, checkInAt: at("09:43"), checkOutAt: null, arrivalStatus: "late", minutesLate: 13,
      scheduledCheckInIst: "9:30 AM IST", scheduledShiftEndIst: "6:00 PM IST", displayArrivalStatus: "Late (13m)",
      metrics: { workedMinutes: 0 }, requiredMinutes: 480, status: "present", employeeCode: null, fullName: "A",
      workEmail: null, departmentName: null, role: "employee", workType: "annotation",
    } as never;
    const get = (key: string) => ATTENDANCE_MONITORING_COLUMNS.find((c) => c.key === key)!.value(row);
    expect(get("scheduledCheckIn")).toBe("9:30 AM IST");
    expect(get("scheduledShiftEnd")).toBe("6:00 PM IST");
    expect(get("arrivalStatus")).toBe("Late (13m)");
    expect(get("minutesLate")).toBe(13);
  });
});

describe("no hardcoded reporting time remains in derivation code", () => {
  const read = (p: string) => fs.readFileSync(path.resolve(__dirname, "../..", p), "utf8");
  it("attendance monitoring / oversight / export / slots do not embed a 10:00 deadline", () => {
    for (const f of ["lib/attendance/attendance-export.ts", "lib/oversight.server.ts", "lib/slots.ts"]) {
      expect(read(f)).not.toMatch(/T10:00:00\+05:30|"10:00 AM IST"/);
    }
    const mon = read("lib/attendance/attendance-monitoring.ts");
    expect(mon).not.toMatch(/T10:00:00\+05:30/);
    expect(mon).not.toMatch(/<\s*36000/);
  });
  it("migration is non-destructive and RLS-protected", () => {
    const sql = read("../supabase/migrations/20261130100000_effective_dated_shift_policies.sql");
    expect(sql).toMatch(/ENABLE ROW LEVEL SECURITY/);
    expect(sql).toMatch(/REVOKE INSERT, UPDATE, DELETE, TRUNCATE ON public\.shift_policies FROM authenticated/);
    expect(sql).toMatch(/pg_advisory_xact_lock/);
    expect(sql).not.toMatch(/UPDATE public\.(attendance_days|task_entries|break_logs)/i);
    expect(sql).not.toMatch(/DELETE FROM public\.(attendance_days|task_entries|break_logs)/i);
    expect(sql).not.toMatch(/DROP TABLE|DISABLE ROW LEVEL SECURITY/i);
  });
  it("server functions, UI, and SQL migration enforce Super Admin-only employee shift mutations without breaking org shift management", () => {
    const serverSrc = read("lib/shift-policy.functions.ts");
    expect(serverSrc).toMatch(/canManageShiftPolicyScope/);
    expect(serverSrc).toMatch(/canManageEmployeeShiftPolicies/);
    expect(serverSrc).toMatch(/requireShiftPolicyManager\(\s*[\s\S]*data\.scope \?\? "organization"/);
    expect(serverSrc).toMatch(/source\.scope === "employee"[\s\S]*requireShiftPolicyManager\(supabase,\s*context\.userId,\s*"employee"\)/);

    const uiSrc = read("components/org/working-hours-panel.tsx");
    expect(uiSrc).toMatch(/canManageEmployeeShifts/);
    expect(uiSrc).toMatch(/p\.scope === "employee" && canManageEmployeeShifts/);
    expect(uiSrc).toMatch(/source\?\.scope === "employee" && !canManageEmployeeShifts/);

    const restrictSql = read("../supabase/migrations/20261211100000_restrict_employee_shift_policies_to_super_admin.sql");
    expect(restrictSql).toMatch(/IF p_scope = 'employee' OR p_user_id IS NOT NULL THEN[\s\S]*IF NOT v_is_super_admin THEN/);
    expect(restrictSql).toMatch(/public\.has_role\(v_actor, 'hr'\)/);
    expect(restrictSql).toMatch(/public\.has_role\(v_actor, 'admin'\)/);
    expect(restrictSql).toMatch(/v_row_scope = 'employee' AND NOT v_is_super_admin/);
    expect(restrictSql).toMatch(/scope = p_scope[\s\S]*user_id IS NOT DISTINCT FROM p_user_id/);
    expect(restrictSql).toMatch(/REVOKE INSERT, UPDATE, DELETE, TRUNCATE ON public\.shift_policies FROM authenticated/);
    expect(restrictSql).not.toMatch(/DELETE FROM public\.(shift_policies|attendance_days|task_entries|break_logs)/i);
    expect(restrictSql).not.toMatch(/DROP TABLE|DISABLE ROW LEVEL SECURITY/i);
  });
});
