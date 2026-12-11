// Server-only oversight helpers. Every dashboard number and every export row
// is produced HERE, from the same Phase 3 primitives (attendance_day_metrics,
// derive_attendance_status, computeTargetAchievement) — so an export can never
// disagree with what a dashboard shows.
import { supabaseAdmin } from "@/integrations/supabase/client.server";
import type { SupabaseClient } from "@supabase/supabase-js";
import type { Database } from "@/integrations/supabase/types";
import {
  computeTargetAchievement,
  EMPTY_METRICS,
  type DayMetrics,
  type TargetAchievement,
} from "./daily.server";
import { loadProfileNames, nameOf } from "./profile-names.server";
import { todayIso } from "./timezone";
import { excludeProtectedAccounts } from "./work-type";
import { loadProfileWorkTypes, loadProtectedAccountIds } from "./work-type.server";
import { loadShiftPolicies } from "./shift/shift-policy.server";
import { resolveShiftPolicy } from "./shift/shift-policy";
import {
  redactActorIdForViewer,
  redactActorNameForViewer,
  redactEntrySourceForViewer,
  scrubSuperAdminText,
} from "./privacy/super-admin-anonymity";
import { loadBreakPolicies } from "./breaks/break-policy.server";
import {
  resolveApplicableBreakPolicies,
  type ResolvedScheduledBreak,
} from "./breaks/break-policy";
import {
  DEFAULT_CALENDAR_SETTINGS,
  enumerateIsoDates,
  resolveCalendarDay,
  type CalendarDayKind,
  type CalendarOverrideRecord,
  type CalendarScopeType,
  type CalendarSettings,
} from "./calendar/company-calendar";
import { isMissingSchemaResourceError } from "./schema-compat.server";
import {
  computeAttendanceSummary,
  deduplicateAttendanceDayRows,
  isEligibleActiveWorkforceProfile,
  pickPrimaryRole,
  type ActiveWorkforceMember,
  type WorkforceSummary,
} from "./attendance/attendance-summary";
import {
  evaluateMorningPunctuality,
  evaluateBreakCompliance,
  buildAttendanceTimeline,
  type ArrivalStatus,
  type BreakComplianceStatus,
  type BreakSummaryItem,
  type AttendanceTimelineEvent,
} from "./attendance/attendance-monitoring";
import {
  resolveUserProjectsOnDate,
  resolveProjectMembershipForRange,
  type OversightProjectOption,
  type ProjectAllocationLite,
} from "./attendance/project-attendance";
import {
  resolveEffectiveDailySchedule,
  type HalfDaySession,
  type WorkModeSegment,
} from "./requests/half-day";
import {
  formatEntrySourceLabel,
  isManualOverrideSource,
} from "./attendance/manual-attendance";
import { queryRequestsSafe, type SafeRequestRecord } from "./requests/requests-schema.server";

export type { ActiveWorkforceMember, OversightProjectOption, WorkforceSummary };

type Client = SupabaseClient<Database>;
// eslint-disable-next-line @typescript-eslint/no-explicit-any
const loose = (supabase: Client) => supabase as unknown as SupabaseClient<any>;

export type OversightEodReport = {
  id: string;
  highlights: string | null;
  challenges: string | null;
  tomorrowPlan: string | null;
  supportNeeded: string | null;
  status: string;
  submittedAt: string | null;
  reviewedAt: string | null;
  reviewedBy: string | null;
  reviewerName: string | null;
  reviewNote: string | null;
};

export type OversightBlocker = {
  id: string;
  category: string;
  severity: string;
  description: string;
  status: string;
  resolutionNote: string | null;
  startedAt: string;
  resolvedAt: string | null;
  createdAt: string;
};

export type OversightRow = {
  dayId: string;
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
  workDate: string;
  workMode: string;
  checkInAt: string | null;
  checkOutAt: string | null;
  requiredMinutes: number;
  status: string;
  // Morning punctuality
  arrivalStatus: ArrivalStatus;
  minutesLate: number;
  scheduledCheckInIst: string;
  /** Effective shift end for the work date, e.g. "6:00 PM IST". */
  scheduledShiftEndIst: string;
  /** Where the effective schedule came from. */
  shiftSource: "employee" | "organization" | "baseline";
  displayArrivalStatus: string;
  // Breaks
  breaks: BreakSummaryItem[];
  breakStatus: BreakComplianceStatus;
  breakStatusSummary: string;
  totalBreakMinutes: number;
  breakOvertimeMinutes: number;
  hasActiveBreak: boolean;
  hasOverdueBreak: boolean;
  lunchBreak: BreakSummaryItem | null;
  shortBreak: BreakSummaryItem | null;
  scheduledBreaksTaken: BreakSummaryItem[];
  configuredScheduledBreaks: ResolvedScheduledBreak[];
  personalizedBreaks: BreakSummaryItem[];
  isSyntheticUnrecorded?: boolean | undefined;
  // Timeline
  timeline: AttendanceTimelineEvent[];
  // Metrics & Targets
  metrics: DayMetrics;
  achievement: TargetAchievement;
  projectCode: string | null;
  projectCodes: string[];
  projectNames: string[];
  selectedProjectName: string | null;
  selectedProjectCode: string | null;
  projectWorkMinutes: number | null;
  leaveStatusLabel: string | null;
  wfhStatusLabel: string | null;
  halfDayLeaveSession: HalfDaySession | null;
  halfDayWfhSession: HalfDaySession | null;
  workModeSegments: WorkModeSegment[];
  entrySource: string;
  entrySourceLabel: string;
  isManualOverride: boolean;
  manualCorrectedAt: string | null;
  manualCorrectionReason: string | null;
  eodStatus: string | null;
  eodReport: OversightEodReport | null;
  blockers: OversightBlocker[];
  locationStatus: string;
  locationDistanceM: number | null;
  locationAccuracyM: number | null;
  locationLatitude: number | null;
  locationLongitude: number | null;
  officeName: string | null;
};

export type OversightFilter = {
  from: string;
  to: string;
  userId?: string | null;
  projectId?: string | null;
};

// Roll-up summary types live in `./attendance/attendance-summary` so client & server share one definition.

type Interval = { st: number; en: number };

export function computeDayMetricsInMemory(
  day: { check_in_at: string | null; check_out_at: string | null; work_date: string },
  entries: {
    started_at: string;
    ended_at: string;
    units_completed: number;
    status: string;
  }[],
  breaks: { started_at: string; ended_at: string | null }[],
  blockers: { started_at: string; resolved_at: string | null }[],
  nowMs: number,
  today: string,
): DayMetrics {
  if (!day.check_in_at) return EMPTY_METRICS;

  const s = new Date(day.check_in_at).getTime();
  let e: number;

  if (day.check_out_at) {
    e = new Date(day.check_out_at).getTime();
  } else if (day.work_date < today) {
    // Unclosed past shift!
    // Bounded by verified activity or work date end in IST. Never accumulates multi-day time.
    let maxActivityMs = s;
    for (const t of entries) {
      if (t.ended_at) {
        const val = new Date(t.ended_at).getTime();
        if (!isNaN(val)) maxActivityMs = Math.max(maxActivityMs, val);
      }
    }
    for (const b of breaks) {
      if (b.ended_at) {
        const val = new Date(b.ended_at).getTime();
        if (!isNaN(val)) maxActivityMs = Math.max(maxActivityMs, val);
      }
    }
    for (const k of blockers) {
      if (k.resolved_at) {
        const val = new Date(k.resolved_at).getTime();
        if (!isNaN(val)) maxActivityMs = Math.max(maxActivityMs, val);
      }
    }
    const endOfDayIstMs = new Date(`${day.work_date}T23:59:59.999+05:30`).getTime();
    e = Math.min(Math.max(s, maxActivityMs), isNaN(endOfDayIstMs) ? s : endOfDayIstMs);
  } else {
    // Ongoing shift today
    e = Math.max(s, nowMs);
  }

  const clamp = (rawStart: string, rawEnd: string | null): Interval | null => {
    const st = Math.max(new Date(rawStart).getTime(), s);
    const en = Math.min(rawEnd ? new Date(rawEnd).getTime() : e, e);
    return en > st ? { st, en } : null;
  };

  const taskIntervals: Interval[] = [];
  let unitsCompleted = 0;
  let unsubmittedEntries = 0;
  for (const t of entries) {
    unitsCompleted += Number(t.units_completed ?? 0);
    if (t.status === "draft") unsubmittedEntries += 1;
    const iv = clamp(t.started_at, t.ended_at);
    if (iv) taskIntervals.push(iv);
  }

  const breakIntervals: Interval[] = [];
  for (const b of breaks) {
    const iv = clamp(b.started_at, b.ended_at);
    if (iv) breakIntervals.push(iv);
  }

  const blockerIntervals: Interval[] = [];
  for (const k of blockers) {
    const iv = clamp(k.started_at, k.resolved_at);
    if (iv) blockerIntervals.push(iv);
  }

  const sumMinutes = (list: Interval[]) =>
    Math.trunc(list.reduce((acc, iv) => acc + (iv.en - iv.st) / 60_000, 0));

  const all = [...taskIntervals, ...breakIntervals, ...blockerIntervals].sort(
    (a, b) => a.st - b.st,
  );
  const merged: Interval[] = [];
  for (const iv of all) {
    const last = merged[merged.length - 1];
    if (!last || iv.st > last.en) {
      merged.push({ st: iv.st, en: iv.en });
    } else if (iv.en > last.en) {
      last.en = iv.en;
    }
  }

  const workedMinutes = Math.trunc((e - s) / 60_000);
  const coveredMinutes = sumMinutes(merged);

  return {
    workedMinutes,
    taskMinutes: sumMinutes(taskIntervals),
    breakMinutes: sumMinutes(breakIntervals),
    blockerMinutes: sumMinutes(blockerIntervals),
    coveredMinutes,
    uncoveredMinutes: Math.max(workedMinutes - coveredMinutes, 0),
    unitsCompleted,
    entryCount: entries.length,
    unsubmittedEntries,
  };
}

export function deriveDayStatusInMemory(
  day: {
    work_date: string;
    check_in_at: string | null;
    check_out_at: string | null;
    required_minutes: number;
    exception_type: string;
  },
  metrics: DayMetrics,
  eodStatus: string | null,
  today: string,
  hourlyLoggingExpected = true,
): string {
  if (day.exception_type === "holiday") return "holiday";
  if (day.exception_type === "weekly_off") return "weekly_off";
  if (day.exception_type === "leave") return "on_leave";

  if (!day.check_in_at) {
    if (metrics.entryCount > 0 || eodStatus != null) return "review_required";
    return "absent";
  }

  if (!day.check_out_at) {
    if (day.work_date < today) return "missed_check_out";
    return "present_eod_pending";
  }

  const required = Math.max(day.required_minutes ?? 480, 1);
  const worked = metrics.workedMinutes;

  if (worked < required * 0.5) return "half_day";
  if (worked > 0 && hourlyLoggingExpected && metrics.uncoveredMinutes > worked * 0.25)
    return "review_required";
  if (metrics.unsubmittedEntries > 0) return "review_required";
  if (!eodStatus || eodStatus === "draft") return "present_eod_pending";
  if (worked + 15 < required) return "present_hours_incomplete";

  return "present_complete";
}

/**
 * Loads attendance days visible to the caller (RLS decides the scope) and
 * decorates each one with the derived status, metrics, morning punctuality,
 * break evaluations, and timeline using batched queries.
 */
export async function loadOversightRows(
  supabase: Client,
  filter: OversightFilter,
  options?: { viewerIsSuperAdmin?: boolean },
): Promise<OversightRow[]> {
  const viewerIsSuperAdmin = options?.viewerIsSuperAdmin === true;
  const baseAttSelect =
    "id, user_id, work_date, work_mode, check_in_at, check_out_at, required_minutes, exception_type, exception_note, location_status, location_distance_m, location_accuracy_m, location_latitude, location_longitude, office_locations(name)";
  const extAttSelect = `${baseAttSelect}, work_mode_segments, entry_source, manual_corrected_at, manual_corrected_by, manual_correction_reason, manual_correction_count`;

  const runAttQuery = async (cols: string) => {
    let q = loose(supabase)
      .from("attendance_days")
      .select(cols)
      .gte("work_date", filter.from)
      .lte("work_date", filter.to)
      .order("work_date", { ascending: false })
      .limit(5000);
    if (filter.userId) q = q.eq("user_id", filter.userId);
    return await q;
  };

  let attRes = await runAttQuery(extAttSelect);
  if (attRes.error && isMissingSchemaResourceError(attRes.error)) {
    attRes = await runAttQuery(baseAttSelect);
  }
  if (attRes.error) throw attRes.error;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const rawDays = (attRes.data ?? []) as any[];
  if (!rawDays || rawDays.length === 0) return [];

  // Protected system-owner accounts never appear in oversight, dashboards,
  // reports or exports (RLS also hides them once the privacy migration is live).
  const [protectedIds, workTypes] = await Promise.all([
    loadProtectedAccountIds(supabase),
    loadProfileWorkTypes(supabase, [...new Set(rawDays.map((d) => d.user_id))]),
  ]);
  const nonProtectedDays = excludeProtectedAccounts(rawDays, protectedIds);
  if (nonProtectedDays.length === 0) return [];
  const { rows: days } = deduplicateAttendanceDayRows(nonProtectedDays);

  const dayIds = days.map((d) => d.id);
  const userIds = [...new Set(days.map((d) => d.user_id))];

  // Batch queries for all related tables
  const [
    names,
    profilesRes,
    rolesRes,
    entriesRes,
    breaksRes,
    breakRequestsRes,
    blockersRes,
    eodsRes,
    allocationsRes,
  ] = await Promise.all([
    loadProfileNames(supabase, userIds),
    loose(supabase)
      .from("profiles")
      .select("id, full_name, employee_code, work_email, department_id, work_type, category, designation, departments(id, name)")
      .in("id", userIds),
    supabase
      .from("user_roles")
      .select("user_id, role")
      .in("user_id", userIds),
    supabase
      .from("task_entries")
      .select(
        "day_id, project_id, allocation_id, started_at, ended_at, units_completed, units_approved, units_rejected, status, projects(code, hourly_task_target, daily_task_target, quality_target_pct, max_rejection_rate_pct), project_allocations(hours_per_day, daily_task_target, quality_target_pct, max_rejection_rate_pct)",
      )
      .in("day_id", dayIds),
    // Select break_logs with dynamic break policy snapshot columns
    supabase
      .from("break_logs")
      .select("id, day_id, user_id, category, started_at, ended_at, expected_end_at, allowed_minutes, overtime_seconds, return_status, break_request_id, is_legacy, note, break_policy_name, break_policy_series_id, scheduled_start_at, scheduled_end_at" as never)
      .in("day_id", dayIds),
    // Select break_requests
    supabase
      .from("break_requests" as never)
      .select("id, user_id, work_date, requested_minutes, approved_minutes, reason, status, decided_at, decided_by" as never)
      .in("user_id", userIds),
    // Select blockers with resolution
    supabase
      .from("blockers")
      .select("id, day_id, user_id, category, severity, description, status, resolution_note, started_at, resolved_at, created_at")
      .in("day_id", dayIds),
    // Select eod_reports
    supabase
      .from("eod_reports")
      .select(
        "id, day_id, user_id, work_date, highlights, challenges, tomorrow_plan, support_needed, status, submitted_at, reviewed_by, reviewed_at, review_note",
      )
      .in("day_id", dayIds),
    supabase
      .from("project_allocations")
      .select(
        "user_id, project_id, start_date, end_date, hours_per_day, daily_task_target, quality_target_pct, max_rejection_rate_pct, projects(code, status, hourly_task_target, daily_task_target, quality_target_pct, max_rejection_rate_pct)",
      )
      .in("user_id", userIds)
      .neq("status", "ended"),
  ]);

  // Build profile lookup map
  const profileMap = new Map<
    string,
    {
      employeeCode: string | null;
      workEmail: string | null;
      departmentId: string | null;
      departmentName: string | null;
      workType: string;
      category: string;
      designation: string | null;
    }
  >();
  for (const p of (profilesRes.data as unknown as Array<{
    id: string;
    employee_code?: string | null;
    work_email?: string | null;
    department_id?: string | null;
    work_type?: string | null;
    category?: string | null;
    designation?: string | null;
    departments?: { id?: string; name?: string } | null;
  }>) ?? []) {
    const dept = p.departments as { id?: string; name?: string } | null;
    profileMap.set(p.id, {
      employeeCode: p.employee_code ?? null,
      workEmail: p.work_email ?? null,
      departmentId: p.department_id ?? null,
      departmentName: dept?.name ?? null,
      workType: p.work_type ?? "operations",
      category: p.category ?? "full_time",
      designation: p.designation ?? null,
    });
  }

  // Build roles lookup map using consistent primary role precedence (excluding super_admin)
  const rolesByUser = new Map<string, string[]>();
  for (const r of rolesRes.data ?? []) {
    const arr = rolesByUser.get(r.user_id) ?? [];
    arr.push(r.role);
    rolesByUser.set(r.user_id, arr);
  }
  const roleMap = new Map<string, string>();
  for (const [uid, list] of rolesByUser) {
    roleMap.set(uid, pickPrimaryRole(list));
  }

  // Build break requests map
  const breakRequestsMap = new Map<
    string,
    {
      requested_minutes: number;
      approved_minutes: number | null;
      reason: string;
      status: string;
    }
  >();
  for (const br of (breakRequestsRes.data as unknown as Array<{
    id: string;
    requested_minutes: number;
    approved_minutes: number | null;
    reason: string;
    status: string;
  }>) ?? []) {
    breakRequestsMap.set(br.id, {
      requested_minutes: br.requested_minutes,
      approved_minutes: br.approved_minutes,
      reason: br.reason,
      status: br.status,
    });
  }

  const entriesByDay = new Map<string, NonNullable<typeof entriesRes.data>>();
  for (const e of entriesRes.data ?? []) {
    const list = entriesByDay.get(e.day_id) ?? [];
    list.push(e);
    entriesByDay.set(e.day_id, list);
  }

  type RawBreakRow = {
    id: string;
    day_id: string;
    user_id: string;
    category: string;
    started_at: string;
    ended_at: string | null;
    expected_end_at?: string | null;
    allowed_minutes?: number | null;
    overtime_seconds?: number | null;
    return_status?: string | null;
    break_request_id?: string | null;
    is_legacy?: boolean | null;
    note?: string | null;
    break_policy_name?: string | null;
    break_policy_series_id?: string | null;
    scheduled_start_at?: string | null;
    scheduled_end_at?: string | null;
  };

  const breaksByDay = new Map<string, RawBreakRow[]>();
  for (const b of (breaksRes.data as unknown as RawBreakRow[]) ?? []) {
    const list = breaksByDay.get(b.day_id) ?? [];
    list.push(b);
    breaksByDay.set(b.day_id, list);
  }

  const blockersByDay = new Map<string, NonNullable<typeof blockersRes.data>>();
  for (const k of blockersRes.data ?? []) {
    const list = blockersByDay.get(k.day_id) ?? [];
    list.push(k);
    blockersByDay.set(k.day_id, list);
  }

  type RawEodRow = NonNullable<typeof eodsRes.data>[number];
  const eodByDay = new Map<string, RawEodRow>();
  for (const eod of eodsRes.data ?? []) {
    eodByDay.set(eod.day_id, eod);
  }

  const allocationsByUser = new Map<string, NonNullable<typeof allocationsRes.data>>();
  for (const a of allocationsRes.data ?? []) {
    const list = allocationsByUser.get(a.user_id) ?? [];
    list.push(a);
    allocationsByUser.set(a.user_id, list);
  }

  const nowMs = Date.now();
  const today = todayIso(new Date(nowMs));
  const rows: OversightRow[] = [];
  // Effective-dated shift & break policies: authoritative lookup shared across consumers.
  const [{ policies: shiftPolicies }, { policies: breakPolicies }] = await Promise.all([
    loadShiftPolicies(loose(supabase)),
    loadBreakPolicies(loose(supabase)),
  ]);

  for (const day of days) {
    const dayEntries = entriesByDay.get(day.id) ?? [];
    const scoped = dayEntries.filter(
      (e) => !filter.projectId || e.project_id === filter.projectId,
    );
    const projectWorkMinutes = filter.projectId
      ? Math.trunc(
          scoped.reduce((sum, e) => {
            if (!e.started_at || !e.ended_at) return sum;
            const d = new Date(e.ended_at).getTime() - new Date(e.started_at).getTime();
            return sum + (d > 0 ? d / 60_000 : 0);
          }, 0),
        )
      : null;

    const dayBreaks = breaksByDay.get(day.id) ?? [];
    const dayBlockers = blockersByDay.get(day.id) ?? [];
    const dayEod = eodByDay.get(day.id) ?? null;
    const eodStatus = dayEod?.status ?? null;

    const profile = profileMap.get(day.user_id);
    const role = roleMap.get(day.user_id) ?? "employee";

    // 1. Memory metrics with past-unclosed-shift bound fix (eliminating 132.83-hour anomaly)
    const metrics = computeDayMetricsInMemory(
      day,
      dayEntries,
      dayBreaks,
      dayBlockers,
      nowMs,
      today,
    );

    // 2. Attendance Status derivation
    const status = deriveDayStatusInMemory(
      day,
      metrics,
      eodStatus,
      today,
      workTypes.schemaReady ? workTypes.map.get(day.user_id) === "annotation" : true,
    );

    // 3. Morning punctuality against the EFFECTIVE reporting time for this work date/employee
    const shift = resolveShiftPolicy(shiftPolicies, day.work_date, day.user_id);
    const punctuality = evaluateMorningPunctuality(
      day.check_in_at,
      day.work_date,
      new Date(nowMs),
      day.exception_type,
      shift.shiftStart,
    );

    // 4. Break compliance evaluation (dynamic across 0..N configured scheduled breaks)
    const configuredScheduledBreaks = resolveApplicableBreakPolicies(breakPolicies, day.work_date, {
      userId: day.user_id,
      departmentId: profile?.departmentId ?? null,
      workType: profile?.workType ?? null,
    });
    const breaksWithRequests = dayBreaks.map((b) => ({
      ...b,
      break_requests: b.break_request_id ? breakRequestsMap.get(b.break_request_id) ?? null : null,
    }));
    const breakEval = evaluateBreakCompliance(breaksWithRequests, day.work_date, new Date(nowMs));

    const allBreakSummaryItems: BreakSummaryItem[] = [
      ...breakEval.scheduledBreaksTaken,
      ...breakEval.personalizedBreaks,
    ];

    const totalBreakMinutes = allBreakSummaryItems.reduce(
      (sum, item) => sum + item.durationMinutes,
      0,
    );
    const hasActiveBreak = Boolean(breakEval.openBreak);
    // Active overdue breaks only (completed late returns are tracked separately in breakOvertimeMinutes)
    const hasOverdueBreak = breakEval.openBreak?.returnStatus === "overdue";

    let breakStatusSummary = "None";
    if (breakEval.breakStatus === "overdue") breakStatusSummary = "Overdue Break";
    else if (breakEval.openBreak) {
      if (breakEval.openBreak.policyName) breakStatusSummary = `On ${breakEval.openBreak.policyName}`;
      else if (breakEval.breakStatus === "on_lunch") breakStatusSummary = "On Lunch";
      else if (breakEval.breakStatus === "on_short_break") breakStatusSummary = "On Short Break";
      else if (breakEval.breakStatus === "on_personalized_break") breakStatusSummary = "On Personalized Break";
      else breakStatusSummary = "On Break";
    }
    else if (breakEval.breakStatus === "late_return") breakStatusSummary = "Late Return";
    else if (breakEval.breakStatus === "completed_on_time") breakStatusSummary = "Completed";
    else if (breakEval.breakStatus === "legacy") breakStatusSummary = "Legacy";

    // 5. Build chronological verified attendance timeline
    const timeline = buildAttendanceTimeline({
      workDate: day.work_date,
      checkInAt: day.check_in_at,
      checkOutAt: day.check_out_at,
      minutesLate: punctuality.minutesLate,
      arrivalStatus: punctuality.arrivalStatus,
      breaks: allBreakSummaryItems,
      scheduledStartLabel: shift.startLabel,
    });

    // 6. Resolve target parameters
    let projectTarget: {
      project_code?: string | null;
      hourly_task_target?: number | null;
      daily_task_target?: number | null;
      quality_target_pct?: number | null;
      max_rejection_rate_pct?: number | null;
    } | null = null;

    if (scoped.length > 0) {
      const counts = new Map<string, { count: number; sample: (typeof scoped)[number] }>();
      for (const e of scoped) {
        const cur = counts.get(e.project_id);
        if (cur) cur.count += 1;
        else counts.set(e.project_id, { count: 1, sample: e });
      }
      const dominant = [...counts.values()].sort((a, b) => b.count - a.count)[0]?.sample;
      if (dominant) {
        const p = dominant.projects as {
          code?: string | null;
          hourly_task_target?: number | null;
          daily_task_target?: number | null;
          quality_target_pct?: number | null;
          max_rejection_rate_pct?: number | null;
        } | null;
        const a = dominant.project_allocations as {
          hours_per_day?: number | null;
          daily_task_target?: number | null;
          quality_target_pct?: number | null;
          max_rejection_rate_pct?: number | null;
        } | null;
        const allocHourly =
          a?.daily_task_target != null && a?.hours_per_day && Number(a.hours_per_day) > 0
            ? Number(a.daily_task_target) / Number(a.hours_per_day)
            : null;
        projectTarget = {
          project_code: p?.code ?? null,
          hourly_task_target: allocHourly ?? p?.hourly_task_target ?? null,
          daily_task_target: a?.daily_task_target ?? p?.daily_task_target ?? null,
          quality_target_pct: a?.quality_target_pct ?? p?.quality_target_pct ?? null,
          max_rejection_rate_pct: a?.max_rejection_rate_pct ?? p?.max_rejection_rate_pct ?? null,
        };
      }
    } else {
      const userAllocs = (allocationsByUser.get(day.user_id) ?? []).filter(
        (a) => {
          const p = a.projects as { status?: string | null } | null;
          return (
            (!p?.status || p.status === "active") &&
            a.start_date <= day.work_date &&
            (!a.end_date || a.end_date >= day.work_date) &&
            (!filter.projectId || a.project_id === filter.projectId)
          );
        },
      );
      const firstAlloc = userAllocs[0];
      if (firstAlloc) {
        const p = firstAlloc.projects as {
          code?: string | null;
          hourly_task_target?: number | null;
          daily_task_target?: number | null;
          quality_target_pct?: number | null;
          max_rejection_rate_pct?: number | null;
        } | null;
        projectTarget = {
          project_code: p?.code ?? null,
          hourly_task_target: p?.hourly_task_target ?? null,
          daily_task_target: firstAlloc.daily_task_target ?? p?.daily_task_target ?? null,
          quality_target_pct: firstAlloc.quality_target_pct ?? p?.quality_target_pct ?? null,
          max_rejection_rate_pct:
            firstAlloc.max_rejection_rate_pct ?? p?.max_rejection_rate_pct ?? null,
        };
      }
    }

    const unitsApproved = scoped.reduce((sum, e) => sum + Number(e.units_approved ?? 0), 0);
    const unitsRejected = scoped.reduce((sum, e) => sum + Number(e.units_rejected ?? 0), 0);
    const unitsCompleted = filter.projectId
      ? scoped.reduce((sum, e) => sum + Number(e.units_completed ?? 0), 0)
      : metrics.unitsCompleted;

    // 7. Structured EOD report
    const safeReviewedBy = dayEod
      ? redactActorIdForViewer(dayEod.reviewed_by, protectedIds, viewerIsSuperAdmin)
      : null;
    const eodReport: OversightEodReport | null = dayEod
      ? {
        id: dayEod.id,
        highlights: dayEod.highlights,
        challenges: dayEod.challenges,
        tomorrowPlan: dayEod.tomorrow_plan,
        supportNeeded: dayEod.support_needed,
        status: dayEod.status,
        submittedAt: dayEod.submitted_at,
        reviewedAt: dayEod.reviewed_at,
        reviewedBy: safeReviewedBy,
        reviewerName: redactActorNameForViewer(
          dayEod.reviewed_by,
          safeReviewedBy ? nameOf(names, safeReviewedBy) : null,
          protectedIds,
          viewerIsSuperAdmin,
          null,
        ),
        reviewNote: dayEod.review_note,
      }
      : null;

    // 8. Structured blockers
    const formattedBlockers: OversightBlocker[] = dayBlockers.map((b) => ({
      id: b.id,
      category: b.category,
      severity: b.severity,
      description: b.description,
      status: b.status,
      resolutionNote: b.resolution_note,
      startedAt: b.started_at,
      resolvedAt: b.resolved_at,
      createdAt: b.created_at,
    }));

    rows.push({
      dayId: day.id,
      userId: day.user_id,
      fullName: nameOf(names, day.user_id),
      employeeCode: profile?.employeeCode ?? null,
      workEmail: profile?.workEmail ?? null,
      departmentId: profile?.departmentId ?? null,
      departmentName: profile?.departmentName ?? null,
      role,
      workType: profile?.workType ?? "operations",
      category: profile?.category ?? "full_time",
      designation: profile?.designation ?? null,
      workDate: day.work_date,
      workMode: day.work_mode,
      checkInAt: day.check_in_at,
      checkOutAt: day.check_out_at,
      requiredMinutes: day.required_minutes,
      status,
      // Punctuality
      arrivalStatus: punctuality.arrivalStatus,
      minutesLate: punctuality.minutesLate,
      scheduledCheckInIst: punctuality.scheduledTimeIst,
      scheduledShiftEndIst: `${shift.endLabel} IST`,
      shiftSource: shift.source,
      displayArrivalStatus: punctuality.displayLabel,
      // Breaks
      breaks: allBreakSummaryItems,
      breakStatus: breakEval.breakStatus,
      breakStatusSummary,
      totalBreakMinutes,
      breakOvertimeMinutes: breakEval.totalBreakOvertimeMinutes,
      hasActiveBreak,
      hasOverdueBreak,
      lunchBreak: breakEval.lunchBreak,
      shortBreak: breakEval.shortBreak,
      scheduledBreaksTaken: breakEval.scheduledBreaksTaken,
      configuredScheduledBreaks,
      personalizedBreaks: breakEval.personalizedBreaks,
      isSyntheticUnrecorded: false,
      // Timeline
      timeline,
      // Metrics & Targets
      metrics,
      achievement: computeTargetAchievement({
        taskMinutes: metrics.taskMinutes,
        unitsCompleted,
        unitsApproved: unitsApproved || null,
        unitsRejected: unitsRejected || null,
        targets: {
          hourlyTarget: projectTarget?.hourly_task_target ?? null,
          dailyTarget: projectTarget?.daily_task_target ?? null,
          qualityTargetPct: projectTarget?.quality_target_pct ?? null,
          maxRejectionRatePct: projectTarget?.max_rejection_rate_pct ?? null,
        },
      }),
      projectCode: projectTarget?.project_code ?? null,
      projectCodes: projectTarget?.project_code ? [projectTarget.project_code] : [],
      projectNames: [],
      selectedProjectName: null,
      selectedProjectCode: null,
      projectWorkMinutes,
      leaveStatusLabel: day.exception_type === "leave" ? "Approved Leave" : null,
      wfhStatusLabel: day.work_mode === "wfh" ? "Approved WFH" : null,
      halfDayLeaveSession: null,
      halfDayWfhSession: null,
      workModeSegments: Array.isArray(day.work_mode_segments)
        ? (day.work_mode_segments as WorkModeSegment[])
        : [],
      ...((): { entrySource: string; entrySourceLabel: string } => {
        const rawSource =
          day.entry_source ??
          (day.work_mode === "wfo" && day.location_status === "verified"
            ? "geofence_verified"
            : day.work_mode === "wfh"
              ? "wfh_authorized"
              : "geofence_verified");
        return redactEntrySourceForViewer(rawSource, viewerIsSuperAdmin, formatEntrySourceLabel);
      })(),
      isManualOverride: isManualOverrideSource(day.entry_source),
      manualCorrectedAt: day.manual_corrected_at ?? null,
      manualCorrectionReason: !viewerIsSuperAdmin
        ? scrubSuperAdminText(day.manual_correction_reason ?? null)
        : (day.manual_correction_reason ?? null),
      eodStatus,
      eodReport,
      blockers: formattedBlockers,
      locationStatus: day.location_status ?? "not_required",
      locationDistanceM: day.location_distance_m == null ? null : Number(day.location_distance_m),
      locationAccuracyM: day.location_accuracy_m == null ? null : Number(day.location_accuracy_m),
      locationLatitude: day.location_latitude == null ? null : Number(day.location_latitude),
      locationLongitude: day.location_longitude == null ? null : Number(day.location_longitude),
      officeName: (day.office_locations as { name?: string } | null)?.name ?? null,
    });
  }

  return rows;
}

/**
 * Authoritative shared loader for active workforce attendance & monitoring.
 * Combines eligible active workforce profiles (excluding Super Admin & inactive/relieved),
 * attendance_days, approved leaves, company calendar overrides/weekly offs, and shift/break policies.
 */
async function loadActiveWorkforceForMonitoring(
  protectedIds: ReadonlySet<string>,
  scopedUserIds?: ReadonlySet<string> | null,
  onlyUserId?: string | null,
): Promise<ActiveWorkforceMember[]> {
  const admin = supabaseAdmin as unknown as SupabaseClient<any>;
  const [profilesRes, rolesRes] = await Promise.all([
    admin
      .from("profiles")
      .select(
        "id, full_name, employee_code, work_email, department_id, work_type, category, designation, employment_status, account_status, joining_date, departments(id, name)",
      )
      .eq("employment_status", "active")
      .order("full_name", { ascending: true }),
    admin.from("user_roles").select("user_id, role"),
  ]);

  if (profilesRes.error) throw profilesRes.error;
  if (rolesRes.error) throw rolesRes.error;

  const rolesByUser = new Map<string, string[]>();
  for (const r of (rolesRes.data ?? []) as Array<{ user_id: string; role: string }>) {
    const arr = rolesByUser.get(r.user_id) ?? [];
    arr.push(r.role);
    rolesByUser.set(r.user_id, arr);
  }

  const members: ActiveWorkforceMember[] = [];
  for (const p of (profilesRes.data ?? []) as Array<{
    id: string;
    full_name: string | null;
    employee_code: string | null;
    work_email: string | null;
    department_id: string | null;
    work_type: string | null;
    category: string | null;
    designation: string | null;
    employment_status: string | null;
    account_status: string | null;
    joining_date: string | null;
    departments?: { id?: string; name?: string } | null;
  }>) {
    if (!isEligibleActiveWorkforceProfile(p, protectedIds)) continue;
    if (onlyUserId && p.id !== onlyUserId) continue;
    if (scopedUserIds && !scopedUserIds.has(p.id)) continue;
    const dept = p.departments as { id?: string; name?: string } | null;
    members.push({
      userId: p.id,
      fullName: p.full_name?.trim() || "Unknown",
      employeeCode: p.employee_code ?? null,
      workEmail: p.work_email ?? null,
      departmentId: p.department_id ?? null,
      departmentName: dept?.name ?? null,
      role: pickPrimaryRole(rolesByUser.get(p.id) ?? []),
      workType: p.work_type ?? "operations",
      category: p.category ?? "full_time",
      designation: p.designation ?? null,
      employmentStatus: p.employment_status ?? "active",
      accountStatus: p.account_status ?? "active",
      joiningDate: p.joining_date ?? null,
    });
  }

  return members;
}

async function loadCalendarContextForOversight(
  fromIso: string,
  toIso: string,
  protectedIds: ReadonlySet<string>,
  viewerIsSuperAdmin: boolean,
): Promise<{ settings: CalendarSettings; overrides: CalendarOverrideRecord[] }> {
  const admin = supabaseAdmin as unknown as SupabaseClient<any>;
  const [settingsRes, extOverridesRes] = await Promise.all([
    admin.from("org_calendar_settings").select("*").eq("id", "default").maybeSingle(),
    admin
      .from("org_calendar_days")
      .select(
        "id, calendar_date, kind, label, reason, notes, scope_type, department_id, project_id, work_type, effective_policy, source, created_by, updated_by, updated_at, created_at",
      )
      .gte("calendar_date", fromIso)
      .lte("calendar_date", toIso)
      .order("calendar_date", { ascending: true })
      .limit(500),
  ]);

  let settings: CalendarSettings = DEFAULT_CALENDAR_SETTINGS;
  if (settingsRes.error) {
    if (!isMissingSchemaResourceError(settingsRes.error)) throw settingsRes.error;
  } else if (settingsRes.data) {
    const d = settingsRes.data as Record<string, unknown>;
    const weekdays = Array.isArray(d["default_working_weekdays"])
      ? (d["default_working_weekdays"] as number[]).map(Number)
      : [...DEFAULT_CALENDAR_SETTINGS.defaultWorkingWeekdays];
    settings = {
      defaultWorkingWeekdays: weekdays.length > 0 ? weekdays : [1, 2, 3, 4, 5],
      cycleStartDay: 27,
      cycleEndDay: 26,
      defaultShiftStartIst: String(d["default_shift_start_ist"] ?? "10:00"),
      timezone: "Asia/Kolkata",
    };
  }

  let rawOverrides: Array<Record<string, unknown>> = [];
  if (extOverridesRes.error) {
    if (!isMissingSchemaResourceError(extOverridesRes.error)) throw extOverridesRes.error;
    const baseRes = await admin
      .from("org_calendar_days")
      .select("id, calendar_date, kind, label, project_id, source, created_at")
      .gte("calendar_date", fromIso)
      .lte("calendar_date", toIso)
      .order("calendar_date", { ascending: true })
      .limit(500);
    if (!baseRes.error) {
      rawOverrides = (baseRes.data ?? []) as Array<Record<string, unknown>>;
    }
  } else {
    rawOverrides = (extOverridesRes.data ?? []) as Array<Record<string, unknown>>;
  }

  const overrides: CalendarOverrideRecord[] = rawOverrides.map((r) => ({
    id: String(r["id"]),
    calendarDate: String(r["calendar_date"]),
    kind: (r["kind"] as CalendarDayKind) ?? "working_day",
    label: (r["label"] as string | null) ?? null,
    reason: (r["reason"] as string | null) ?? null,
    notes: (r["notes"] as string | null) ?? null,
    scopeType: (r["scope_type"] as CalendarScopeType) ?? "organization",
    departmentId: (r["department_id"] as string | null) ?? null,
    projectId: (r["project_id"] as string | null) ?? null,
    workType: (r["work_type"] as string | null) ?? null,
    effectivePolicy: String(r["effective_policy"] ?? "standard_10_00_ist"),
    source: String(r["source"] ?? "manual"),
    updatedBy: redactActorIdForViewer((r["updated_by"] as string | null) ?? null, protectedIds, viewerIsSuperAdmin),
    updatedByName: null,
    updatedAt: (r["updated_at"] as string | null) ?? null,
    createdAt: (r["created_at"] as string | null) ?? null,
  }));

  return { settings, overrides };
}

async function loadProjectAttendanceContext(
  allEligibleIds: ReadonlySet<string>,
  referenceDate: string,
): Promise<{
  projects: OversightProjectOption[];
  allocations: ProjectAllocationLite[];
}> {
  const admin = supabaseAdmin as unknown as SupabaseClient<any>;

  const projExtendedRes = await admin
    .from("projects")
    .select("id, name, code, status, client_name, effective_completion_date, completed_at, deleted_at, updated_at")
    .order("name", { ascending: true });

  let rawProjects: Array<Record<string, unknown>> = [];
  if (!projExtendedRes.error) {
    rawProjects = (projExtendedRes.data ?? []) as Array<Record<string, unknown>>;
  } else if (isMissingSchemaResourceError(projExtendedRes.error)) {
    const baseProjRes = await admin
      .from("projects")
      .select("id, name, code, status, client_name, created_at")
      .order("name", { ascending: true });
    if (baseProjRes.error) throw baseProjRes.error;
    rawProjects = (baseProjRes.data ?? []) as Array<Record<string, unknown>>;
  } else {
    throw projExtendedRes.error;
  }

  const projectMap = new Map<
    string,
    {
      id: string;
      name: string;
      code: string | null;
      status: string;
      clientName: string | null;
      effectiveCompletionDate: string | null;
      completedAt: string | null;
      updatedAt: string | null;
    }
  >();

  for (const p of rawProjects) {
    if (p["deleted_at"]) continue;
    const status = String(p["status"] ?? "active");
    if (status === "draft") continue;
    const id = String(p["id"]);
    projectMap.set(id, {
      id,
      name: String(p["name"] ?? "Unnamed Project"),
      code: (p["code"] as string | null) ?? null,
      status,
      clientName: (p["client_name"] as string | null) ?? null,
      effectiveCompletionDate: (p["effective_completion_date"] as string | null) ?? null,
      completedAt: (p["completed_at"] as string | null) ?? null,
      updatedAt: (p["updated_at"] as string | null) ?? null,
    });
  }

  const allocRes = await admin
    .from("project_allocations")
    .select("user_id, project_id, start_date, end_date, status, ended_at");
  if (allocRes.error && !isMissingSchemaResourceError(allocRes.error)) {
    throw allocRes.error;
  }

  const allocations: ProjectAllocationLite[] = [];
  const activeCountByProject = new Map<string, Set<string>>();

  for (const raw of (allocRes.data ?? []) as Array<Record<string, unknown>>) {
    const userId = String(raw["user_id"] ?? "");
    const projectId = String(raw["project_id"] ?? "");
    const proj = projectMap.get(projectId);
    if (!proj || !userId || !allEligibleIds.has(userId)) continue;

    const alloc: ProjectAllocationLite = {
      userId,
      projectId,
      projectName: proj.name,
      projectCode: proj.code,
      projectStatus: proj.status,
      startDate: String(raw["start_date"] ?? "2000-01-01"),
      endDate: (raw["end_date"] as string | null) ?? null,
      status: String(raw["status"] ?? "active"),
      endedAt: (raw["ended_at"] as string | null) ?? null,
      effectiveCompletionDate: proj.effectiveCompletionDate,
      completedAt: proj.completedAt,
      projectUpdatedAt: proj.updatedAt,
    };
    allocations.push(alloc);

    if (
      proj.status === "active" &&
      raw["status"] !== "ended" &&
      (!alloc.endDate || alloc.endDate >= referenceDate) &&
      alloc.startDate <= referenceDate
    ) {
      const set = activeCountByProject.get(projectId) ?? new Set<string>();
      set.add(userId);
      activeCountByProject.set(projectId, set);
    }
  }

  const statusOrder: Record<string, number> = {
    active: 0,
    on_hold: 1,
    completed: 2,
    archived: 3,
  };

  const projects: OversightProjectOption[] = Array.from(projectMap.values())
    .sort((a, b) => {
      const sa = statusOrder[a.status] ?? 9;
      const sb = statusOrder[b.status] ?? 9;
      if (sa !== sb) return sa - sb;
      return a.name.localeCompare(b.name);
    })
    .map((p) => ({
      id: p.id,
      name: p.name,
      code: p.code,
      status: p.status,
      clientName: p.clientName,
      effectiveCompletionDate: p.effectiveCompletionDate,
      activeMemberCount: activeCountByProject.get(p.id)?.size ?? 0,
    }));

  return { projects, allocations };
}

async function loadApprovedRequestsForRange(
  fromIso: string,
  toIso: string,
  eligibleUserIds: ReadonlySet<string>,
): Promise<{
  approvedLeaveKeys: Set<string>;
  approvedHalfDayLeaveKeys: Set<string>;
  approvedHalfDayWfhKeys: Set<string>;
  approvedFullDayWfhKeys: Set<string>;
  requestsByUserDate: Map<string, SafeRequestRecord[]>;
}> {
  const approvedLeaveKeys = new Set<string>();
  const approvedHalfDayLeaveKeys = new Set<string>();
  const approvedHalfDayWfhKeys = new Set<string>();
  const approvedFullDayWfhKeys = new Set<string>();
  const requestsByUserDate = new Map<string, SafeRequestRecord[]>();

  if (eligibleUserIds.size === 0) {
    return {
      approvedLeaveKeys,
      approvedHalfDayLeaveKeys,
      approvedHalfDayWfhKeys,
      approvedFullDayWfhKeys,
      requestsByUserDate,
    };
  }

  const admin = supabaseAdmin as unknown as SupabaseClient<any>;
  const { rows } = await queryRequestsSafe(admin, (table, cols) =>
    table
      .select(cols)
      .in("request_type", ["leave", "wfh"])
      .eq("status", "approved")
      .lte("start_date", toIso)
      .gte("end_date", fromIso),
  );

  for (const r of rows) {
    if (!eligibleUserIds.has(r.user_id)) continue;
    const clippedFrom = r.start_date > fromIso ? r.start_date : fromIso;
    const clippedTo = r.end_date < toIso ? r.end_date : toIso;
    for (const d of enumerateIsoDates(clippedFrom, clippedTo)) {
      const key = `${r.user_id}|${d}`;
      const list = requestsByUserDate.get(key) ?? [];
      list.push(r);
      requestsByUserDate.set(key, list);

      if (r.request_type === "leave") {
        if (r.duration_type === "half_day" && r.half_day_session) {
          approvedHalfDayLeaveKeys.add(key);
        } else {
          approvedLeaveKeys.add(key);
        }
      } else if (r.request_type === "wfh") {
        if (r.duration_type === "half_day" && r.half_day_session) {
          approvedHalfDayWfhKeys.add(key);
        } else {
          approvedFullDayWfhKeys.add(key);
        }
      }
    }
  }

  return {
    approvedLeaveKeys,
    approvedHalfDayLeaveKeys,
    approvedHalfDayWfhKeys,
    approvedFullDayWfhKeys,
    requestsByUserDate,
  };
}

export type OversightMonitoringPayload = {
  rows: OversightRow[];
  summary: WorkforceSummary;
  eligibleMembers: ActiveWorkforceMember[];
  availableProjects: OversightProjectOption[];
  selectedProject: OversightProjectOption | null;
  projectMemberDateKeys: string[] | null;
  approvedLeaveKeys: string[];
  approvedHalfDayLeaveKeys: string[];
  approvedHalfDayWfhKeys: string[];
  approvedFullDayWfhKeys: string[];
  calendarSettings: CalendarSettings;
  calendarOverrides: CalendarOverrideRecord[];
};

export async function loadOversightMonitoring(
  supabase: Client,
  filter: OversightFilter,
  options?: {
    scopedUserIds?: ReadonlySet<string> | null;
    includeUnrecordedSingleDay?: boolean;
    viewerIsSuperAdmin?: boolean;
  },
): Promise<OversightMonitoringPayload> {
  const now = new Date();
  const today = todayIso(now);
  const viewerIsSuperAdmin = options?.viewerIsSuperAdmin === true;
  const protectedIds = await loadProtectedAccountIds(supabase);

  const [
    rawRows,
    allEligibleMembers,
    calendarCtx,
    { policies: shiftPolicies },
    { policies: breakPolicies },
  ] = await Promise.all([
    loadOversightRows(supabase, filter, { viewerIsSuperAdmin }),
    loadActiveWorkforceForMonitoring(
      protectedIds,
      options?.scopedUserIds ?? null,
      filter.userId ?? null,
    ),
    loadCalendarContextForOversight(filter.from, filter.to, protectedIds, viewerIsSuperAdmin),
    loadShiftPolicies(loose(supabase)),
    loadBreakPolicies(loose(supabase)),
  ]);

  const allEligibleIds = new Set(allEligibleMembers.map((m) => m.userId));
  const datesInRange = enumerateIsoDates(filter.from, filter.to);

  const [projectCtx, reqCtx] = await Promise.all([
    loadProjectAttendanceContext(allEligibleIds, filter.to),
    loadApprovedRequestsForRange(filter.from, filter.to, allEligibleIds),
  ]);

  // Scope availableProjects cleanly: if supervisor-scoped, include projects touching any scoped user.
  const availableProjects = options?.scopedUserIds
    ? projectCtx.projects.filter((p) =>
        projectCtx.allocations.some(
          (a) => a.projectId === p.id && options.scopedUserIds!.has(a.userId),
        ),
      )
    : projectCtx.projects;

  const selectedProject = filter.projectId
    ? (projectCtx.projects.find((p) => p.id === filter.projectId) ?? null)
    : null;

  let eligibleMembers = allEligibleMembers;
  let projectMemberDateKeys: Set<string> | null = null;

  if (filter.projectId) {
    const resolvedMembership = resolveProjectMembershipForRange(
      projectCtx.allocations,
      filter.projectId,
      datesInRange,
      allEligibleIds,
    );
    projectMemberDateKeys = resolvedMembership.memberDateKeys;
    eligibleMembers = allEligibleMembers.filter((m) => resolvedMembership.memberIds.has(m.userId));
  }

  const eligibleMap = new Map(eligibleMembers.map((m) => [m.userId, m]));
  const userProjectsTodayMap = resolveUserProjectsOnDate(projectCtx.allocations, filter.to);

  let ineligibleCheckInsExcluded = 0;
  const rows: OversightRow[] = [];
  const presentKeys = new Set<string>();

  for (const row of rawRows) {
    const key = `${row.userId}|${row.workDate}`;
    if (!eligibleMap.has(row.userId) || (projectMemberDateKeys && !projectMemberDateKeys.has(key))) {
      if (row.checkInAt != null) ineligibleCheckInsExcluded += 1;
      continue;
    }

    presentKeys.add(key);

    const shift = resolveShiftPolicy(shiftPolicies, row.workDate, row.userId);
    const dayApprovedReqs = reqCtx.requestsByUserDate.get(key) ?? [];
    const effectiveSchedule = resolveEffectiveDailySchedule(
      shift,
      row.configuredScheduledBreaks.map((b) => ({
        name: b.name,
        category: b.category,
        startTime: b.startTime,
        endTime: b.endTime,
      })),
      dayApprovedReqs,
    );

    const memberProjects = resolveUserProjectsOnDate(projectCtx.allocations, row.workDate).get(row.userId) ?? [];
    const projectCodes = memberProjects.map((p) => p.code || p.name);
    const projectNames = memberProjects.map((p) => p.name);

    const wfhStatusLabel =
      effectiveSchedule.wfhStatusLabel ??
      (row.workMode === "wfh"
        ? "Approved WFH"
        : row.workModeSegments.some((s) => s.mode === "wfh")
          ? "Mixed WFH / WFO"
          : null);

    // Re-evaluate punctuality against effectiveRequiredCheckIn (e.g. Second Half start for First Half Leave)
    const effectiveException = effectiveSchedule.hasFullDayLeave
      ? "leave"
      : row.arrivalStatus === "holiday"
        ? "holiday"
        : row.arrivalStatus === "weekly_off"
          ? "weekly_off"
          : "none";

    const punctuality = evaluateMorningPunctuality(
      row.checkInAt,
      row.workDate,
      now,
      effectiveException,
      effectiveSchedule.effectiveRequiredCheckIn,
    );

    const adjustedRequiredMinutes = effectiveSchedule.halfDayLeaveSession
      ? effectiveSchedule.effectiveRequiredMinutes
      : row.requiredMinutes;

    const updatedStatus =
      row.checkInAt == null && effectiveSchedule.hasFullDayLeave
        ? "on_leave"
        : row.status;

    rows.push({
      ...row,
      requiredMinutes: adjustedRequiredMinutes,
      status: updatedStatus,
      arrivalStatus: punctuality.arrivalStatus,
      minutesLate: punctuality.minutesLate,
      scheduledCheckInIst: punctuality.scheduledTimeIst,
      scheduledShiftEndIst: effectiveSchedule.effectiveShiftEndLabel,
      displayArrivalStatus: punctuality.displayLabel,
      projectCodes: projectCodes.length > 0 ? projectCodes : row.projectCodes,
      projectNames,
      selectedProjectName: selectedProject?.name ?? null,
      selectedProjectCode: selectedProject?.code ?? null,
      leaveStatusLabel: effectiveSchedule.leaveStatusLabel,
      wfhStatusLabel,
      halfDayLeaveSession: effectiveSchedule.halfDayLeaveSession,
      halfDayWfhSession: effectiveSchedule.halfDayWfhSession,
    });
  }

  const isSingleDay = filter.from === filter.to;
  if (isSingleDay && options?.includeUnrecordedSingleDay !== false) {
    const workDate = filter.from;
    for (const member of eligibleMembers) {
      const key = `${member.userId}|${workDate}`;
      if (projectMemberDateKeys && !projectMemberDateKeys.has(key)) continue;
      if (presentKeys.has(key)) continue;

      const cal = resolveCalendarDay(
        workDate,
        calendarCtx.overrides,
        { departmentId: member.departmentId, workType: member.workType },
        calendarCtx.settings.defaultWorkingWeekdays,
      );
      const dayApprovedReqs = reqCtx.requestsByUserDate.get(key) ?? [];
      const configuredScheduledBreaks = resolveApplicableBreakPolicies(breakPolicies, workDate, {
        userId: member.userId,
        departmentId: member.departmentId,
        workType: member.workType,
      });
      const shift = resolveShiftPolicy(shiftPolicies, workDate, member.userId);
      const effectiveSchedule = resolveEffectiveDailySchedule(
        shift,
        configuredScheduledBreaks.map((b) => ({
          name: b.name,
          category: b.category,
          startTime: b.startTime,
          endTime: b.endTime,
        })),
        dayApprovedReqs,
      );

      const exceptionType = effectiveSchedule.hasFullDayLeave
        ? "leave"
        : cal.effectiveKind === "holiday"
          ? "holiday"
          : cal.effectiveKind === "weekly_off"
            ? "weekly_off"
            : "none";

      const punctuality = evaluateMorningPunctuality(
        null,
        workDate,
        now,
        exceptionType,
        effectiveSchedule.effectiveRequiredCheckIn,
      );

      const memberProjects = userProjectsTodayMap.get(member.userId) ?? [];

      rows.push({
        dayId: `unrecorded:${member.userId}:${workDate}`,
        userId: member.userId,
        fullName: member.fullName,
        employeeCode: member.employeeCode,
        workEmail: member.workEmail,
        departmentId: member.departmentId,
        departmentName: member.departmentName,
        role: member.role,
        workType: member.workType,
        category: member.category,
        designation: member.designation,
        workDate,
        workMode: "unrecorded",
        checkInAt: null,
        checkOutAt: null,
        requiredMinutes:
          exceptionType === "none" ? effectiveSchedule.effectiveRequiredMinutes : 0,
        status:
          exceptionType === "leave"
            ? "on_leave"
            : exceptionType === "holiday"
              ? "holiday"
              : exceptionType === "weekly_off"
                ? "weekly_off"
                : "absent",
        arrivalStatus: punctuality.arrivalStatus,
        minutesLate: 0,
        scheduledCheckInIst: punctuality.scheduledTimeIst,
        scheduledShiftEndIst: effectiveSchedule.effectiveShiftEndLabel,
        shiftSource: shift.source,
        displayArrivalStatus: punctuality.displayLabel,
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
        configuredScheduledBreaks,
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
        projectCode: selectedProject?.code ?? memberProjects[0]?.code ?? null,
        projectCodes: memberProjects.map((p) => p.code || p.name),
        projectNames: memberProjects.map((p) => p.name),
        selectedProjectName: selectedProject?.name ?? null,
        selectedProjectCode: selectedProject?.code ?? null,
        projectWorkMinutes: filter.projectId ? 0 : null,
        leaveStatusLabel: effectiveSchedule.leaveStatusLabel,
        wfhStatusLabel: effectiveSchedule.wfhStatusLabel,
        halfDayLeaveSession: effectiveSchedule.halfDayLeaveSession,
        halfDayWfhSession: effectiveSchedule.halfDayWfhSession,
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
      });
    }
  }

  const summary = computeAttendanceSummary({
    from: filter.from,
    to: filter.to,
    today,
    eligibleMembers,
    rows,
    approvedLeaveKeys: reqCtx.approvedLeaveKeys,
    approvedHalfDayLeaveKeys: reqCtx.approvedHalfDayLeaveKeys,
    approvedHalfDayWfhKeys: reqCtx.approvedHalfDayWfhKeys,
    approvedFullDayWfhKeys: reqCtx.approvedFullDayWfhKeys,
    eligibleMemberDateKeys: projectMemberDateKeys,
    calendarSettings: calendarCtx.settings,
    calendarOverrides: calendarCtx.overrides,
    ineligibleCheckInsExcluded,
  });

  return {
    rows,
    summary,
    eligibleMembers,
    availableProjects,
    selectedProject,
    projectMemberDateKeys: projectMemberDateKeys ? Array.from(projectMemberDateKeys) : null,
    approvedLeaveKeys: Array.from(reqCtx.approvedLeaveKeys),
    approvedHalfDayLeaveKeys: Array.from(reqCtx.approvedHalfDayLeaveKeys),
    approvedHalfDayWfhKeys: Array.from(reqCtx.approvedHalfDayWfhKeys),
    approvedFullDayWfhKeys: Array.from(reqCtx.approvedFullDayWfhKeys),
    calendarSettings: calendarCtx.settings,
    calendarOverrides: calendarCtx.overrides,
  };
}

/** Roll-up used by the lead / admin / founder summary cards and standalone row summaries. */
export function summariseRows(rows: OversightRow[]): WorkforceSummary {
  const dates = rows.map((r) => r.workDate).sort();
  const today = todayIso(new Date());
  const from = dates[0] ?? today;
  const to = dates[dates.length - 1] ?? today;
  const membersMap = new Map<string, ActiveWorkforceMember>();

  for (const r of rows) {
    if (membersMap.has(r.userId)) continue;
    membersMap.set(r.userId, {
      userId: r.userId,
      fullName: r.fullName,
      employeeCode: r.employeeCode,
      workEmail: r.workEmail,
      departmentId: r.departmentId,
      departmentName: r.departmentName,
      role: r.role,
      workType: r.workType,
      category: r.category,
      designation: r.designation,
      employmentStatus: "active",
      accountStatus: "active",
      joiningDate: null,
    });
  }

  return computeAttendanceSummary({
    from,
    to,
    today,
    eligibleMembers: Array.from(membersMap.values()),
    rows,
  });
}
