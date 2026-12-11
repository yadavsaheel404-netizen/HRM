import { createServerFn } from "@tanstack/react-start";
import type { SupabaseClient } from "@supabase/supabase-js";
import type { Database } from "@/integrations/supabase/types";
import { requireSupabaseAuth } from "@/integrations/supabase/auth-middleware";
import { loadActor, requirePermission } from "./actor.server";
import { writeAudit } from "./audit.server";
import { notify } from "./daily-queries.server";
import { isRequestType, type RequestTypeValue } from "./enums";
import {
  evaluateStageAuthorization,
  isDualStageApproverForRequest,
  isLegacyOutOfOrderApproval,
  NO_REPORTING_LEAD_MESSAGE,
  resolveRequestStatus,
  routeRequest,
  type ApprovalDecisionValue,
  type RequestApprovalSummary,
} from "./request-routing";
import { loadProfileNames, nameOf } from "./profile-names.server";
import {
  evalCanReviewOrEscalateSafe,
  isMissingSchemaResourceError,
  resolveSupervisorScope,
} from "./schema-compat.server";
import { ROLE_LABELS, resolvePrimaryRole, type AppRole } from "./permissions";
import { excludeProtectedAccounts } from "./work-type";
import { todayIso } from "./timezone";
import {
  computeShiftHalfDayWindows,
  formatRequestDurationLabel,
  normalizeDurationType,
  normalizeHalfDaySession,
  resolveEffectiveDailySchedule,
  type HalfDaySession,
  type RequestDurationType,
} from "./requests/half-day";
import { validateRequestSubmissionConflict } from "./requests/request-conflicts";
import {
  BASE_REQUEST_SELECT,
  EXTENDED_REQUEST_SELECT,
  WITHDRAWAL_REQUEST_SELECT,
  hydrateRequestRecord,
  queryRequestByIdSafe,
  queryRequestsSafe,
  type SafeRequestRecord,
} from "./requests/requests-schema.server";
import {
  canActorDirectlyWithdraw,
  canActorRequestWithdrawal,
  canActorReviewWithdrawal,
  evaluateDirectAdminWithdrawal,
  evaluateRequestWithdrawalSubmission,
  evaluateWithdrawalReviewDecision,
  planAttendanceReconciliationOnWithdrawal,
} from "./requests/request-withdrawal";
import { enumerateIsoDates, getAttendanceCycleForDate } from "./calendar/company-calendar";

async function loadPrimaryRoleLabels(
  userIds: readonly (string | null | undefined)[],
  viewerIsSuperAdmin = false,
): Promise<Map<string, string>> {
  const clean = [...new Set(userIds.filter((id): id is string => Boolean(id)))];
  const map = new Map<string, string>();
  if (clean.length === 0) return map;
  const { supabaseAdmin } = await import("@/integrations/supabase/client.server");
  const { data } = await supabaseAdmin
    .from("user_roles")
    .select("user_id, role")
    .in("user_id", clean);
  const grouped = new Map<string, AppRole[]>();
  for (const row of data ?? []) {
    const list = grouped.get(row.user_id) ?? [];
    list.push(row.role as AppRole);
    grouped.set(row.user_id, list);
  }
  for (const [uid, roles] of grouped.entries()) {
    if (!viewerIsSuperAdmin && roles.includes("super_admin")) {
      continue;
    }
    const primary = resolvePrimaryRole(roles);
    map.set(uid, ROLE_LABELS[primary] ?? primary);
  }
  return map;
}

/**
 * The reporting lead who must approve this person's requests, resolved with the
 * same precedence the daily cycle uses: the active acknowledged allocation's
 * lead, then that project's lead, then the org reporting lead on the profile.
 */
async function resolveRequestLead(
  supabase: SupabaseClient<Database>,
  userId: string,
  profileLeadId: string | null,
): Promise<string | null> {
  const { data: allocations } = await supabase
    .from("project_allocations")
    .select("reporting_lead_id, projects(project_lead_id, status)")
    .eq("user_id", userId)
    .eq("status", "active")
    .not("acknowledged_at", "is", null);

  const activeAllocs = (allocations ?? []).filter((a) => {
    const p = a.projects as { status?: string | null; deleted_at?: string | null } | null;
    return p?.status === "active" && !p?.deleted_at;
  });

  for (const allocation of activeAllocs) {
    if (allocation.reporting_lead_id) return allocation.reporting_lead_id;
  }
  for (const allocation of activeAllocs) {
    const projectLead = (allocation.projects as { project_lead_id?: string | null } | null)
      ?.project_lead_id;
    if (projectLead) return projectLead;
  }
  return profileLeadId;
}


const APPROVAL_SELECT =
  "id, request_id, tier, approver_id, decision, decided_by, decided_at, note, created_at";

export type SubmitRequestInput = {
  requestType: string;
  startDate: string;
  endDate: string;
  reason: string;
  durationType?: RequestDurationType | string | null;
  halfDaySession?: HalfDaySession | string | null;
  requestedCheckIn?: string | null;
  requestedCheckOut?: string | null;
};

/**
 * Resolves the employee's effective shift & break-derived First/Second Half windows
 * for a given IST date using the authoritative shift + break policy resolvers.
 */
async function resolveShiftWindowsForEmployeeDate(
  supabase: SupabaseClient<Database>,
  userId: string,
  targetDate: string,
) {
  const [{ loadShiftPolicies }, { loadResolvedBreaksForEmployee }, { resolveShiftPolicy }, { toScheduledBreakWindows }] =
    await Promise.all([
      import("./shift/shift-policy.server"),
      import("./breaks/break-policy.server"),
      import("./shift/shift-policy"),
      import("./breaks/break-policy"),
    ]);

  const [{ policies }, { scheduledBreaks }] = await Promise.all([
    loadShiftPolicies(supabase as never),
    loadResolvedBreaksForEmployee(supabase as never, userId, targetDate),
  ]);
  const shift = resolveShiftPolicy(policies, targetDate, userId);
  const windows = computeShiftHalfDayWindows(
    shift.shiftStart,
    shift.shiftEnd,
    toScheduledBreakWindows(scheduledBreaks).map((b) => ({
      name: b.label,
      category: b.kind,
      startTime: `${String(Math.floor(b.startMinutes / 60)).padStart(2, "0")}:${String(b.startMinutes % 60).padStart(2, "0")}`,
      endTime: `${String(Math.floor(b.endMinutes / 60)).padStart(2, "0")}:${String(b.endMinutes % 60).padStart(2, "0")}`,
    })),
  );
  return { shift, windows, scheduledBreaks };
}

/**
 * Tells the UI, before anything is typed, whether this person's requests can be
 * routed at all, plus the dynamic First/Second Half shift windows for the selected date.
 */
export const previewRequestRouting = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .validator((input: { startDate?: string } | undefined) => input ?? {})
  .handler(async ({ data, context }) => {
    const { supabase, userId } = context;
    const targetDate =
      data?.startDate && /^\d{4}-\d{2}-\d{2}$/.test(data.startDate)
        ? data.startDate
        : todayIso();

    const [{ data: profile }, { data: roleRows }, shiftCtx] = await Promise.all([
      supabase.from("profiles").select("reporting_lead_id").eq("id", userId).maybeSingle(),
      supabase.from("user_roles").select("role").eq("user_id", userId),
      resolveShiftWindowsForEmployeeDate(supabase, userId, targetDate),
    ]);
    const { loadProtectedAccountIds } = await import("./work-type.server");
    const [leadId, protectedIds] = await Promise.all([
      resolveRequestLead(supabase, userId, profile?.reporting_lead_id ?? null),
      loadProtectedAccountIds(supabase),
    ]);
    const viewerIsSuperAdmin = (roleRows ?? []).some((r) => r.role === "super_admin");
    const route = routeRequest({
      submitterRoles: (roleRows ?? []).map((r) => r.role as AppRole),
      reportingLeadId: leadId,
    });
    const leadVisible = leadId && (viewerIsSuperAdmin || !protectedIds.has(leadId));
    const [names, roleLabels] = leadVisible
      ? await Promise.all([
          loadProfileNames(supabase, [leadId]),
          loadPrimaryRoleLabels([leadId], viewerIsSuperAdmin),
        ])
      : [null, new Map<string, string>()];
    return {
      blocked: route.blocked,
      blockedReason: route.blockedReason ?? null,
      reason: route.reason,
      tiers: route.tiers,
      leadName: leadVisible && names ? (names.get(leadId!)?.fullName ?? null) : null,
      leadRoleLabel: leadVisible ? (roleLabels.get(leadId!) ?? null) : null,
      targetDate,
      halfDayWindows: shiftCtx.windows,
    };
  });

export const submitRequest = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .validator((input: SubmitRequestInput) => {
    if (!isRequestType(input?.requestType)) throw new Error("Pick a valid request type.");
    if (!input?.startDate) throw new Error("Pick the date for this request.");
    const dur = normalizeDurationType(input?.durationType);
    const endDate = dur === "half_day" ? input.startDate : input?.endDate;
    if (!endDate) throw new Error("Pick the dates for this request.");
    if (endDate < input.startDate) throw new Error("The end date is before the start date.");
    if (dur === "half_day" && input.requestType !== "leave" && input.requestType !== "wfh") {
      throw new Error("Half-Day selection is only available for Leave and Work From Home.");
    }
    if (dur === "half_day" && !normalizeHalfDaySession(input?.halfDaySession)) {
      throw new Error("Choose First Half or Second Half for a Half-Day request.");
    }
    if (!input?.reason?.trim()) throw new Error("Add a reason for this request.");
    return { ...input, endDate };
  })
  .handler(async ({ data, context }) => {
    const { supabase, userId } = context;
    await requirePermission(supabase, userId, "requests:submit:self");

    const durationType = normalizeDurationType(data.durationType);
    const halfDaySession =
      durationType === "half_day" ? normalizeHalfDaySession(data.halfDaySession) : null;
    const effectiveEndDate = durationType === "half_day" ? data.startDate : data.endDate;

    const { supabaseAdmin } = await import("@/integrations/supabase/client.server");
    const [
      { enumerateIsoDates, getAttendanceCycleForDate },
      { loadCalendarSettingsSafe, loadCalendarOverridesSafe },
    ] = await Promise.all([
      import("./calendar/company-calendar"),
      import("./calendar.functions"),
    ]);

    const [
      { data: profile },
      { data: roleRows },
      { workType },
      shiftCtx,
      { settings: calendarSettings },
      { overrides: calendarOverrides },
      existingReqsRes,
    ] = await Promise.all([
      supabase
        .from("profiles")
        .select("full_name, reporting_lead_id, department_id")
        .eq("id", userId)
        .maybeSingle(),
      supabase.from("user_roles").select("role").eq("user_id", userId),
      import("./work-type.server").then((m) => m.loadProfileWorkTypeAssignment(supabase, userId)),
      resolveShiftWindowsForEmployeeDate(supabase, userId, data.startDate),
      loadCalendarSettingsSafe(supabase as never),
      loadCalendarOverridesSafe(supabase as never, data.startDate, effectiveEndDate),
      queryRequestsSafe(supabase, (table, cols) =>
        table
          .select(cols)
          .eq("user_id", userId)
          .in("status", ["pending", "approved"])
          .lte("start_date", effectiveEndDate)
          .gte("end_date", data.startDate),
      ),
    ]);

    const cycleKeys = [
      ...new Set(
        enumerateIsoDates(data.startDate, effectiveEndDate).map(
          (d) => getAttendanceCycleForDate(d).key,
        ),
      ),
    ];
    const finalizedCycleKeys = new Set<string>();
    if (cycleKeys.length > 0) {
      const { data: cyclePeriods, error: cycleErr } = await (supabaseAdmin as any)
        .from("attendance_cycle_periods")
        .select("cycle_key, status")
        .in("cycle_key", cycleKeys);
      if (!cycleErr && cyclePeriods) {
        for (const p of cyclePeriods as Array<{ cycle_key: string; status: string }>) {
          if (p.status === "finalized") finalizedCycleKeys.add(p.cycle_key);
        }
      }
    }

    const conflictCheck = validateRequestSubmissionConflict({
      candidate: {
        requestType: data.requestType,
        durationType,
        halfDaySession,
        startDate: data.startDate,
        endDate: effectiveEndDate,
      },
      existingRequests: existingReqsRes.rows,
      calendarSettings,
      calendarOverrides,
      employeeDepartmentId: profile?.department_id ?? null,
      employeeWorkType: workType ?? null,
      finalizedCycleKeys,
    });
    if (!conflictCheck.ok) {
      throw new Error(conflictCheck.message);
    }

    const route = routeRequest({
      submitterRoles: ((roleRows ?? []) as Array<{ role: string }>).map(
        (r) => r.role as AppRole,
      ),
      reportingLeadId: await resolveRequestLead(supabase, userId, profile?.reporting_lead_id ?? null),
    });

    if (route.blocked) {
      throw new Error(route.blockedReason ?? NO_REPORTING_LEAD_MESSAGE);
    }

    const selectedHalfWindow =
      halfDaySession === "first_half"
        ? shiftCtx.windows.firstHalf
        : halfDaySession === "second_half"
          ? shiftCtx.windows.secondHalf
          : null;

    const baseInsert = {
      user_id: userId,
      request_type: data.requestType as RequestTypeValue,
      start_date: data.startDate,
      end_date: effectiveEndDate,
      reason: data.reason.trim(),
      requested_check_in: data.requestedCheckIn || null,
      requested_check_out: data.requestedCheckOut || null,
      routing_reason: route.reason,
    };

    const extendedInsert = {
      ...baseInsert,
      duration_type: durationType,
      half_day_session: halfDaySession,
      session_start_time: selectedHalfWindow ? `${selectedHalfWindow.startTime}:00` : null,
      session_end_time: selectedHalfWindow ? `${selectedHalfWindow.endTime}:00` : null,
      effective_shift_start: `${shiftCtx.windows.shiftStart}:00`,
      effective_shift_end: `${shiftCtx.windows.shiftEnd}:00`,
    };

    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const loose = supabase as unknown as SupabaseClient<any>;
    let request: SafeRequestRecord;
    const extInsertRes = await loose
      .from("requests")
      .insert(extendedInsert)
      .select(EXTENDED_REQUEST_SELECT)
      .single();

    if (!extInsertRes.error && extInsertRes.data) {
      request = hydrateRequestRecord(extInsertRes.data as Record<string, unknown>);
    } else if (isMissingSchemaResourceError(extInsertRes.error)) {
      if (durationType === "half_day") {
        throw new Error(
          "Half-Day requests require the database schema update (20261202100000_half_day_leave_and_wfh_requests.sql) to be applied.",
        );
      }
      const baseRes = await loose
        .from("requests")
        .insert(baseInsert)
        .select(BASE_REQUEST_SELECT)
        .single();
      if (baseRes.error) throw baseRes.error;
      request = hydrateRequestRecord(baseRes.data as Record<string, unknown>);
    } else {
      throw extInsertRes.error;
    }

    const { error: approvalError } = await supabase.from("request_approvals").insert(
      route.tiers.map((tier) => ({
        request_id: request.id,
        tier,
        approver_id: tier === "lead" ? route.leadApproverId : null,
      })),
    );
    if (approvalError) throw approvalError;

    // Notify ONLY the Stage 1 reporting approver first when two-stage routing applies
    // (including HR when assigned as reporting person). Stage 2 HR approvers are
    // notified once Stage 1 approves, avoiding premature out-of-order approvals.
    let notified = 0;
    const durLabel = formatRequestDurationLabel(data.requestType, durationType, halfDaySession);
    const windowSuffix = selectedHalfWindow ? ` (${selectedHalfWindow.label})` : "";
    const dateRangeSummary =
      data.startDate === effectiveEndDate ? data.startDate : `${data.startDate} → ${effectiveEndDate}`;

    const { loadProtectedAccountIds } = await import("./work-type.server");
    const submitterProtectedIds = await loadProtectedAccountIds(supabase);
    const submitterIsProtected = submitterProtectedIds.has(userId);

    if (route.tiers.includes("lead") && route.leadApproverId) {
      if (
        route.leadApproverId !== userId &&
        (!submitterIsProtected || submitterProtectedIds.has(route.leadApproverId))
      ) {
        const ok = await notify(supabase, {
          userId: route.leadApproverId,
          actorId: userId,
          type: "request.submitted",
          title: `${profile?.full_name ?? "A team member"} submitted a ${durLabel} request (Reporting Approval)`,
          body: `${dateRangeSummary}${windowSuffix}: ${data.reason.trim()}`,
          entityType: "request",
          entityId: request.id,
          section: "approvals",
          actionLabel: "Review as Reporting Person",
          actionUrl: `/requests?section=approvals&requestId=${request.id}&queue=reporting_mine`,
          metadata: {
            requestType: data.requestType,
            durationType,
            halfDaySession,
            employeeId: userId,
            stage: "reporting_person",
          },
        });
        if (ok) notified += 1;
      }
    } else if (route.tiers.includes("hr")) {
      const { data: hrRows } = await supabaseAdmin
        .from("user_roles")
        .select("user_id")
        .in("role", ["hr", "admin", "super_admin"]);
      const recipients = new Set((hrRows ?? []).map((r) => r.user_id));
      recipients.delete(userId);
      for (const recipient of recipients) {
        if (submitterIsProtected && !submitterProtectedIds.has(recipient)) continue;
        const ok = await notify(supabase, {
          userId: recipient,
          actorId: userId,
          type: "request.hr_stage_ready",
          title: `${profile?.full_name ?? "A team member"} submitted a ${durLabel} request (HR Approval)`,
          body: `${dateRangeSummary}${windowSuffix}: ${data.reason.trim()}`,
          entityType: "request",
          entityId: request.id,
          section: "approvals",
          actionLabel: "Review as HR",
          actionUrl: `/requests?section=approvals&requestId=${request.id}&queue=hr_final`,
          metadata: {
            requestType: data.requestType,
            durationType,
            halfDaySession,
            employeeId: userId,
            stage: "hr_final",
          },
        });
        if (ok) notified += 1;
      }
    }

    await writeAudit(supabase, {
      actorId: userId,
      action: "request.submitted",
      entityType: "request",
      entityId: request.id,
      detail: {
        tiers: route.tiers,
        routing: route.reason,
        durationType,
        halfDaySession,
        sessionWindow: selectedHalfWindow?.label ?? null,
        notified,
      },
    });

    return { request, tiers: route.tiers, routingReason: route.reason, notified };
  });

async function loadRequestBundle(
  supabase: SupabaseClient<Database>,
  requestIds: string[],
  viewerIsSuperAdmin = false,
  protectedIdsArg?: ReadonlySet<string>,
) {
  if (requestIds.length === 0) return {};
  const { loadProtectedAccountIds } = await import("./work-type.server");
  const [{ data }, protectedIds] = await Promise.all([
    supabase.from("request_approvals").select(APPROVAL_SELECT).in("request_id", requestIds),
    protectedIdsArg ? Promise.resolve(protectedIdsArg) : loadProtectedAccountIds(supabase),
  ]);
  const { redactActorIdForViewer, redactActorNameForViewer } = await import(
    "./privacy/super-admin-anonymity"
  );

  // Names come from profile_names() for non-protected approvers.
  const personIds = (data ?? [])
    .flatMap((row) => [row.approver_id, row.decided_by])
    .filter(
      (id): id is string =>
        typeof id === "string" && Boolean(id) && (viewerIsSuperAdmin || !protectedIds.has(id)),
    );
  const [names, roleLabels] = await Promise.all([
    loadProfileNames(supabase, personIds),
    loadPrimaryRoleLabels(personIds, viewerIsSuperAdmin),
  ]);

  const grouped: Record<
    string,
    (NonNullable<typeof data>[number] & {
      approver: { full_name: string; role_label: string | null } | null;
      decider: { full_name: string; role_label: string | null } | null;
    })[]
  > = {};
  for (const row of data ?? []) {
    const safeApproverId = redactActorIdForViewer(row.approver_id, protectedIds, viewerIsSuperAdmin);
    const safeDeciderId = redactActorIdForViewer(row.decided_by, protectedIds, viewerIsSuperAdmin);
    const approverName = redactActorNameForViewer(
      row.approver_id,
      safeApproverId ? nameOf(names, safeApproverId) : null,
      protectedIds,
      viewerIsSuperAdmin,
      null,
    );
    const deciderName = redactActorNameForViewer(
      row.decided_by,
      safeDeciderId ? nameOf(names, safeDeciderId) : null,
      protectedIds,
      viewerIsSuperAdmin,
      null,
    );

    (grouped[row.request_id] ??= []).push({
      ...row,
      approver_id: safeApproverId,
      decided_by: safeDeciderId,
      approver: approverName
        ? {
            full_name: approverName,
            role_label: safeApproverId ? (roleLabels.get(safeApproverId) ?? null) : null,
          }
        : null,
      decider: deciderName
        ? {
            full_name: deciderName,
            role_label: safeDeciderId ? (roleLabels.get(safeDeciderId) ?? null) : null,
          }
        : null,
    });
  }
  return grouped;
}


function formatShortIstTime(iso: string | null): string {
  if (!iso) return "";
  try {
    return `${new Date(iso).toLocaleTimeString("en-IN", {
      timeZone: "Asia/Kolkata",
      hour: "2-digit",
      minute: "2-digit",
      hour12: true,
    })} IST`;
  } catch {
    return "";
  }
}

function summarizeCoveredAttendance(
  coveredDays: ReadonlyArray<{
    work_date: string;
    work_mode: string | null;
    check_in_at: string | null;
    check_out_at: string | null;
    exception_type: string;
  }>,
): string | null {
  if (coveredDays.length === 0) return null;
  const parts = coveredDays.map((d) => {
    if (d.check_in_at) {
      const modeLabel = d.work_mode ? d.work_mode.toUpperCase() : "Recorded";
      const inStr = formatShortIstTime(d.check_in_at);
      const outStr = d.check_out_at ? ` – Out ${formatShortIstTime(d.check_out_at)}` : "";
      return `${d.work_date}: Checked in (${modeLabel} · ${inStr}${outStr})`;
    }
    if (d.exception_type === "leave") {
      return `${d.work_date}: Approved leave marker (no check-in)`;
    }
    return `${d.work_date}: No check-in recorded`;
  });
  return parts.join(" · ");
}

async function enrichRequestsWithWithdrawalState(args: {
  supabase: SupabaseClient<Database>;
  requests: readonly SafeRequestRecord[];
  actorUserId: string;
  actorRoles: readonly string[];
  actorPermissions: readonly string[];
  protectedIds: ReadonlySet<string>;
}) {
  const { supabase, requests, actorUserId, actorRoles, actorPermissions, protectedIds } = args;
  const viewerIsSuperAdmin = actorRoles.includes("super_admin");

  const actorNameIds = [
    ...new Set(
      requests
        .flatMap((r) => [r.withdrawn_by, r.withdrawal_reviewed_by])
        .filter((id): id is string => Boolean(id)),
    ),
  ];
  const approvedRequests = requests.filter(
    (r) => r.status === "approved" && (r.request_type === "leave" || r.request_type === "wfh"),
  );
  const approvedCycleKeys = [
    ...new Set(
      approvedRequests.flatMap((r) =>
        enumerateIsoDates(r.start_date, r.end_date).map((d) => getAttendanceCycleForDate(d).key),
      ),
    ),
  ];
  const approvedUserIds = [...new Set(approvedRequests.map((r) => r.user_id))];
  const approvedDates = [
    ...new Set(approvedRequests.flatMap((r) => enumerateIsoDates(r.start_date, r.end_date))),
  ];

  const { supabaseAdmin } = await import("@/integrations/supabase/client.server");
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const admin = supabaseAdmin as unknown as SupabaseClient<any>;

  const [actorNames, cycleRes, attRes] = await Promise.all([
    actorNameIds.length > 0 ? loadProfileNames(supabase, actorNameIds) : Promise.resolve(null),
    approvedCycleKeys.length > 0
      ? admin
          .from("attendance_cycle_periods")
          .select("cycle_key, status")
          .in("cycle_key", approvedCycleKeys)
      : Promise.resolve({ data: [], error: null }),
    approvedUserIds.length > 0 && approvedDates.length > 0
      ? admin
          .from("attendance_days")
          .select("user_id, work_date, work_mode, check_in_at, check_out_at, exception_type")
          .in("user_id", approvedUserIds)
          .in("work_date", approvedDates)
      : Promise.resolve({ data: [], error: null }),
  ]);

  const finalizedCycleKeys = new Set<string>();
  if (!cycleRes.error && cycleRes.data) {
    for (const p of cycleRes.data as Array<{ cycle_key: string; status: string }>) {
      if (p.status === "finalized") finalizedCycleKeys.add(p.cycle_key);
    }
  }
  const attRows = (!attRes.error && attRes.data ? attRes.data : []) as Array<{
    user_id: string;
    work_date: string;
    work_mode: string | null;
    check_in_at: string | null;
    check_out_at: string | null;
    exception_type: string;
  }>;

  const resolveActorName = (uid: string | null) =>
    uid && (viewerIsSuperAdmin || !protectedIds.has(uid))
      ? actorNames
        ? nameOf(actorNames, uid)
        : null
      : null;

  return new Map(
    requests.map((r) => {
      const targetProtected = protectedIds.has(r.user_id);
      const reqElig = canActorRequestWithdrawal({
        actorUserId,
        actorRoles,
        actorPermissions,
        requestUserId: r.user_id,
        requestStatus: r.status,
        requestType: r.request_type,
        withdrawalStatus: r.withdrawal_status,
        startDate: r.start_date,
        endDate: r.end_date,
        finalizedCycleKeys,
      });
      const reviewElig = canActorReviewWithdrawal({
        actorUserId,
        actorRoles,
        actorPermissions,
        requestUserId: r.user_id,
        requestStatus: r.status,
        requestType: r.request_type,
        withdrawalStatus: r.withdrawal_status,
        startDate: r.start_date,
        endDate: r.end_date,
        targetIsProtectedSuperAdmin: targetProtected,
        finalizedCycleKeys,
      });
      const directElig = canActorDirectlyWithdraw({
        actorUserId,
        actorRoles,
        actorPermissions,
        requestUserId: r.user_id,
        requestStatus: r.status,
        requestType: r.request_type,
        startDate: r.start_date,
        endDate: r.end_date,
        targetIsProtectedSuperAdmin: targetProtected,
        finalizedCycleKeys,
      });

      const covered = attRows.filter(
        (d) => d.user_id === r.user_id && d.work_date >= r.start_date && d.work_date <= r.end_date,
      );

      return [
        r.id,
        {
          withdrawnByName: resolveActorName(r.withdrawn_by),
          withdrawalReviewedByName: resolveActorName(r.withdrawal_reviewed_by),
          canRequestWithdrawal: reqElig.allowed,
          requestWithdrawalDenyReason: reqElig.reason,
          canReviewWithdrawal: reviewElig.allowed,
          reviewWithdrawalDenyReason: reviewElig.reason,
          canDirectWithdraw: directElig.allowed,
          directWithdrawDenyReason: directElig.reason,
          requiresFinalizedOverride:
            reviewElig.requiresFinalizedOverride || directElig.requiresFinalizedOverride,
          attendanceImpactSummary: summarizeCoveredAttendance(covered),
        },
      ] as const;
    }),
  );
}

export const listMyRequests = createServerFn({ method: "GET" })
  .middleware([requireSupabaseAuth])
  .handler(async ({ context }) => {
    const { supabase, userId } = context;
    const { loadProtectedAccountIds } = await import("./work-type.server");
    const [actor, protectedIds, reqRes] = await Promise.all([
      loadActor(supabase, userId),
      loadProtectedAccountIds(supabase),
      queryRequestsSafe(supabase, (table, cols) =>
        table.select(cols).eq("user_id", userId).order("submitted_at", { ascending: false }),
      ),
    ]);
    const requests = reqRes.rows;
    const viewerIsSuperAdmin = actor.roles.includes("super_admin");
    const [approvals, withdrawalMeta] = await Promise.all([
      loadRequestBundle(supabase, requests.map((r) => r.id), viewerIsSuperAdmin),
      enrichRequestsWithWithdrawalState({
        supabase,
        requests,
        actorUserId: userId,
        actorRoles: actor.roles,
        actorPermissions: actor.permissions,
        protectedIds,
      }),
    ]);
    const { redactActorIdForViewer } = await import("./privacy/super-admin-anonymity");
    return requests.map((r) => ({
      ...r,
      withdrawn_by: redactActorIdForViewer(r.withdrawn_by, protectedIds, viewerIsSuperAdmin),
      withdrawal_requested_by: redactActorIdForViewer(
        r.withdrawal_requested_by,
        protectedIds,
        viewerIsSuperAdmin,
      ),
      withdrawal_reviewed_by: redactActorIdForViewer(
        r.withdrawal_reviewed_by,
        protectedIds,
        viewerIsSuperAdmin,
      ),
      approvals: approvals[r.id] ?? [],
      ...(withdrawalMeta.get(r.id) ?? {
        withdrawnByName: null,
        withdrawalReviewedByName: null,
        canRequestWithdrawal: false,
        requestWithdrawalDenyReason: null,
        canReviewWithdrawal: false,
        reviewWithdrawalDenyReason: null,
        canDirectWithdraw: false,
        directWithdrawDenyReason: null,
        requiresFinalizedOverride: false,
        attendanceImpactSummary: null,
      }),
    }));
  });

/** Everything the caller can act on or oversee, with explicit stage authorization. */
export const listRequestQueue = createServerFn({ method: "GET" })
  .middleware([requireSupabaseAuth])
  .handler(async ({ context }) => {
    const { supabase, userId } = context;
    const { loadProtectedAccountIds } = await import("./work-type.server");

    const actor = await loadActor(supabase, userId);
    const canLead = actor.permissions.includes("requests:approve:lead");
    const canHr = actor.permissions.includes("requests:approve:hr");
    const myRoles = actor.roles;
    const isAdminEscalator = myRoles.includes("super_admin") || myRoles.includes("admin");
    const canEscalateLead = isAdminEscalator || myRoles.includes("manager");

    const [
      readScope,
      leadSupervisorScope,
      protectedIds,
      { data: myAssignedRows },
      rawReqResult,
    ] = await Promise.all([
      actor.permissions.includes("requests:read:all")
        ? Promise.resolve(null)
        : resolveSupervisorScope(supabase, userId, actor.roles),
      canLead && !isAdminEscalator
        ? resolveSupervisorScope(supabase, userId, actor.roles)
        : Promise.resolve(null),
      loadProtectedAccountIds(supabase),
      supabase.from("request_approvals").select("request_id").eq("approver_id", userId),
      queryRequestsSafe(supabase, (table, cols) =>
        table
          .select(cols)
          .neq("user_id", userId)
          .order("submitted_at", { ascending: false })
          .limit(250),
      ),
    ]);
    const rawRequests = rawReqResult.rows;

    const assignedRequestIds = new Set((myAssignedRows ?? []).map((r) => r.request_id));
    const visibleRaw = excludeProtectedAccounts(rawRequests, protectedIds);
    const requests = readScope
      ? visibleRaw.filter(
          (r) => readScope.scopedUserIds.has(r.user_id) || assignedRequestIds.has(r.id),
        )
      : visibleRaw;

    const [approvals, names, withdrawalMeta] = await Promise.all([
      loadRequestBundle(supabase, requests.map((r) => r.id), myRoles.includes("super_admin")),
      loadProfileNames(supabase, requests.map((r) => r.user_id)),
      enrichRequestsWithWithdrawalState({
        supabase,
        requests,
        actorUserId: userId,
        actorRoles: actor.roles,
        actorPermissions: actor.permissions,
        protectedIds,
      }),
    ]);

    const viewerIsSuperAdmin = myRoles.includes("super_admin");
    const { redactActorIdForViewer } = await import("./privacy/super-admin-anonymity");

    return {
      canLead,
      canHr,
      canEscalateLead,
      requests: requests.map((r) => {
        const reqApprovals = approvals[r.id] ?? [];
        const stageSummaries: RequestApprovalSummary[] = reqApprovals.map((a) => ({
          tier: a.tier as "lead" | "hr",
          approverId: a.approver_id,
          decision: a.decision as ApprovalDecisionValue,
          decidedBy: a.decided_by,
        }));
        const canEscalateForRow =
          isAdminEscalator || Boolean(leadSupervisorScope?.scopedUserIds.has(r.user_id));

        const reportingAuth = evaluateStageAuthorization({
          actorUserId: userId,
          actorRoles: actor.roles,
          actorPermissions: actor.permissions,
          requestUserId: r.user_id,
          requestStatus: r.status,
          approvals: stageSummaries,
          tier: "lead",
          canEscalateSupervisor: canEscalateForRow,
        });
        const hrAuth = evaluateStageAuthorization({
          actorUserId: userId,
          actorRoles: actor.roles,
          actorPermissions: actor.permissions,
          requestUserId: r.user_id,
          requestStatus: r.status,
          approvals: stageSummaries,
          tier: "hr",
          canEscalateSupervisor: false,
        });
        const isDualStageOwner = isDualStageApproverForRequest({
          actorUserId: userId,
          actorRoles: actor.roles,
          actorPermissions: actor.permissions,
          requestUserId: r.user_id,
          approvals: stageSummaries,
        });
        const isLegacyOutOfOrder = isLegacyOutOfOrderApproval(stageSummaries);

        return {
          ...r,
          withdrawn_by: redactActorIdForViewer(r.withdrawn_by, protectedIds, viewerIsSuperAdmin),
          withdrawal_requested_by: redactActorIdForViewer(
            r.withdrawal_requested_by,
            protectedIds,
            viewerIsSuperAdmin,
          ),
          withdrawal_reviewed_by: redactActorIdForViewer(
            r.withdrawal_reviewed_by,
            protectedIds,
            viewerIsSuperAdmin,
          ),
          profiles: {
            full_name: nameOf(names, r.user_id),
            designation: names.get(r.user_id)?.designation ?? null,
          },
          approvals: reqApprovals,
          reportingAuth,
          hrAuth,
          isDualStageOwner,
          isLegacyOutOfOrder,
          ...(withdrawalMeta.get(r.id) ?? {
            withdrawnByName: null,
            withdrawalReviewedByName: null,
            canRequestWithdrawal: false,
            requestWithdrawalDenyReason: null,
            canReviewWithdrawal: false,
            reviewWithdrawalDenyReason: null,
            canDirectWithdraw: false,
            directWithdrawDenyReason: null,
            requiresFinalizedOverride: false,
            attendanceImpactSummary: null,
          }),
        };
      }),
    };
  });

async function applyApprovedRequest(request: SafeRequestRecord) {
  const { supabaseAdmin } = await import("@/integrations/supabase/client.server");
  const dur = normalizeDurationType(request.duration_type);
  const dates: string[] = [];
  const cur = new Date(`${request.start_date}T00:00:00Z`);
  const end = new Date(`${request.end_date}T00:00:00Z`);
  while (cur <= end && dates.length <= 60) {
    dates.push(cur.toISOString().slice(0, 10));
    cur.setUTCDate(cur.getUTCDate() + 1);
  }

  if (request.request_type === "leave") {
    if (dur === "half_day") {
      // Half-Day Leave keeps the employee expected for the other half of the day.
      // Never mark the entire day as exception_type='leave' and never inject synthetic attendance.
      const shiftCtx = await resolveShiftWindowsForEmployeeDate(
        supabaseAdmin,
        request.user_id,
        request.start_date,
      );
      const { rows: approvedOnDate } = await queryRequestsSafe(supabaseAdmin, (table, cols) =>
        table
          .select(cols)
          .eq("user_id", request.user_id)
          .eq("status", "approved")
          .in("request_type", ["leave", "wfh"])
          .lte("start_date", request.start_date)
          .gte("end_date", request.start_date),
      );
      const schedule = resolveEffectiveDailySchedule(
        shiftCtx.shift,
        [],
        approvedOnDate,
      );
      await supabaseAdmin
        .from("attendance_days")
        .update({
          required_minutes: schedule.effectiveRequiredMinutes,
        })
        .eq("user_id", request.user_id)
        .eq("work_date", request.start_date);
      return;
    }

    for (const workDate of dates) {
      await supabaseAdmin.from("attendance_days").upsert(
        {
          user_id: request.user_id,
          work_date: workDate,
          exception_type: "leave",
          exception_note: request.reason,
        },
        { onConflict: "user_id,work_date" },
      );
    }
  } else if (request.request_type === "wfh") {
    if (dur === "half_day") {
      // Half-Day WFH grants remote authorization ONLY for the approved half window.
      // Never blindly convert the full attendance day row to permanent WFH.
      return;
    }
    for (const workDate of dates) {
      await supabaseAdmin
        .from("attendance_days")
        .update({ work_mode: "wfh", location_status: "not_required" })
        .eq("user_id", request.user_id)
        .eq("work_date", workDate);
    }
  } else if (request.request_type === "attendance_correction") {
    for (const workDate of dates) {
      const patch: Record<string, unknown> = {
        user_id: request.user_id,
        work_date: workDate,
        exception_type: "none",
        exception_note: `Regularized: ${request.reason}`,
      };
      if (request.requested_check_in) patch["check_in_at"] = request.requested_check_in;
      if (request.requested_check_out) patch["check_out_at"] = request.requested_check_out;
      await supabaseAdmin
        .from("attendance_days")
        .upsert(patch as never, { onConflict: "user_id,work_date" });
    }
    await supabaseAdmin
      .from("automation_flags")
      .update({ resolved_at: new Date().toISOString() })
      .eq("user_id", request.user_id)
      .gte("work_date", request.start_date)
      .lte("work_date", request.end_date)
      .is("resolved_at", null);
  }
}

export const decideRequest = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .validator(
    (input: { requestId: string; tier: "lead" | "hr"; decision: "approved" | "rejected"; note?: string | null }) => {
      if (!input?.requestId) throw new Error("A request is required.");
      if (input?.tier !== "lead" && input?.tier !== "hr") throw new Error("Unknown approval tier.");
      if (input?.decision !== "approved" && input?.decision !== "rejected")
        throw new Error("A decision is required.");
      return input;
    },
  )
  .handler(async ({ data, context }) => {
    const { supabase, userId } = context;
    const actor = await loadActor(supabase, userId);

    const [{ data: reqRow, error: reqLoadError }, { data: existingAll, error: loadError }] =
      await Promise.all([
        supabase.from("requests").select("id, user_id, status").eq("id", data.requestId).maybeSingle(),
        supabase
          .from("request_approvals")
          .select(APPROVAL_SELECT)
          .eq("request_id", data.requestId),
      ]);
    if (reqLoadError) throw reqLoadError;
    if (loadError) throw loadError;
    if (!reqRow) throw new Error("Request not found or not visible to you.");

    const stageRows = existingAll ?? [];
    const existing = stageRows.find((a) => a.tier === data.tier);
    const canEscalateSupervisor =
      data.tier === "lead" && existing && existing.approver_id !== userId
        ? await evalCanReviewOrEscalateSafe(supabase, reqRow.user_id, userId)
        : false;

    const stageAuth = evaluateStageAuthorization({
      actorUserId: userId,
      actorRoles: actor.roles,
      actorPermissions: actor.permissions,
      requestUserId: reqRow.user_id,
      requestStatus: reqRow.status,
      approvals: stageRows.map((a) => ({
        tier: a.tier as "lead" | "hr",
        approverId: a.approver_id,
        decision: a.decision as ApprovalDecisionValue,
        decidedBy: a.decided_by,
      })),
      tier: data.tier,
      canEscalateSupervisor,
    });

    if (!stageAuth.canAct || !existing) {
      throw new Error(stageAuth.reason ?? "You are not authorized to act on this stage.");
    }

    const now = new Date().toISOString();
    const { data: updatedRows, error: updateError } = await supabase
      .from("request_approvals")
      .update({
        decision: data.decision,
        decided_by: userId,
        decided_at: now,
        note: data.note?.trim() || null,
        approver_id: existing.approver_id ?? userId,
      })
      .eq("id", existing.id)
      .eq("decision", "pending")
      .select("id");
    if (updateError) throw updateError;
    if (!updatedRows || updatedRows.length === 0) {
      if (
        data.tier === "lead" &&
        stageAuth.isAssignedDirect &&
        !actor.permissions.includes("requests:approve:lead")
      ) {
        throw new Error(
          "Stage 1 reporting-person update was blocked by database RLS because migration 20261128140000_allow_assigned_hr_reporting_approver_rls.sql is pending deployment.",
        );
      }
      throw new Error("That decision has already been recorded and cannot be changed.");
    }

    const { data: all, error: allError } = await supabase
      .from("request_approvals")
      .select("tier, decision")
      .eq("request_id", data.requestId);
    if (allError) throw allError;

    const overall = resolveRequestStatus(
      (all ?? []).map((a) => ({ decision: a.decision as "pending" | "approved" | "rejected" })),
    );

    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const loose = supabase as unknown as SupabaseClient<any>;
    let request: SafeRequestRecord;
    const extUpdateRes = await loose
      .from("requests")
      .update({ status: overall, decided_at: overall === "pending" ? null : now })
      .eq("id", data.requestId)
      .select(EXTENDED_REQUEST_SELECT)
      .single();
    if (!extUpdateRes.error && extUpdateRes.data) {
      request = hydrateRequestRecord(extUpdateRes.data as Record<string, unknown>);
    } else if (isMissingSchemaResourceError(extUpdateRes.error)) {
      const baseUpdateRes = await loose
        .from("requests")
        .update({ status: overall, decided_at: overall === "pending" ? null : now })
        .eq("id", data.requestId)
        .select(BASE_REQUEST_SELECT)
        .single();
      if (baseUpdateRes.error) throw baseUpdateRes.error;
      request = hydrateRequestRecord(baseUpdateRes.data as Record<string, unknown>);
    } else {
      throw extUpdateRes.error;
    }

    if (overall === "approved") {
      await applyApprovedRequest(request);
    }

    const stageLabel = data.tier === "lead" ? "Reporting Person" : "HR";
    const durLabel = formatRequestDurationLabel(
      request.request_type,
      request.duration_type,
      request.half_day_session,
    );
    await supabase.from("review_events").insert({
      entity_type: "request",
      entity_id: data.requestId,
      subject_user_id: request.user_id,
      action: data.decision === "approved" ? "approved" : "revision_requested",
      note: data.note?.trim() || `${stageLabel} ${data.decision} (${durLabel})`,
      reviewer_id: userId,
    });

    const { data: me } = await supabase
      .from("profiles")
      .select("full_name")
      .eq("id", userId)
      .maybeSingle();

    const dualStageSameUser = isDualStageApproverForRequest({
      actorUserId: userId,
      actorRoles: actor.roles,
      actorPermissions: actor.permissions,
      requestUserId: reqRow.user_id,
      approvals: stageRows.map((a) => ({
        tier: a.tier as "lead" | "hr",
        approverId: a.approver_id,
        decision: a.decision as ApprovalDecisionValue,
      })),
    });

    const { loadProtectedAccountIds } = await import("./work-type.server");
    const protectedIds = await loadProtectedAccountIds(supabase);
    const actorIsProtected = protectedIds.has(userId);
    const recipientIsProtected = protectedIds.has(request.user_id);

    const notified = await notify(supabase, {
      userId: request.user_id,
      actorId: actorIsProtected && !recipientIsProtected ? null : userId,
      type: `request.${data.tier}.${data.decision}`,
      title:
        overall === "pending"
          ? actorIsProtected && !recipientIsProtected
            ? `Your ${durLabel} request was ${data.decision} (${stageLabel} stage)`
            : `${me?.full_name ?? "An approver"} ${data.decision} your ${durLabel} request (${stageLabel} stage)`
          : `Your ${durLabel} request was ${overall}`,
      body: data.note?.trim() || null,
      entityType: "request",
      entityId: request.id,
      section: "mine",
      actionLabel: "View Request",
      actionUrl: `/requests?section=mine&requestId=${request.id}`,
      metadata: {
        requestType: request.request_type,
        durationType: request.duration_type,
        halfDaySession: request.half_day_session,
        status: overall,
        stage: data.tier === "lead" ? "reporting_person" : "hr_final",
      },
    });

    // Notify Stage 2 HR approvers once Stage 1 Reporting Person approves.
    const hrStageStillPending = (all ?? []).some(
      (a) => a.tier === "hr" && a.decision === "pending",
    );
    if (
      data.tier === "lead" &&
      data.decision === "approved" &&
      hrStageStillPending &&
      !recipientIsProtected
    ) {
      const { supabaseAdmin } = await import("@/integrations/supabase/client.server");
      const [{ data: hrRows }, { data: requesterProfile }] = await Promise.all([
        supabaseAdmin
          .from("user_roles")
          .select("user_id")
          .in("role", ["hr", "admin", "super_admin"]),
        supabaseAdmin.from("profiles").select("full_name").eq("id", request.user_id).maybeSingle(),
      ]);
      const hrRecipients = new Set((hrRows ?? []).map((r) => r.user_id));
      hrRecipients.delete(request.user_id);

      const empName = requesterProfile?.full_name ?? "An employee";
      const dateStr =
        request.start_date === request.end_date
          ? request.start_date
          : `${request.start_date} → ${request.end_date}`;
      for (const hrRecipient of hrRecipients) {
        await notify(supabase, {
          userId: hrRecipient,
          actorId: actorIsProtected && !protectedIds.has(hrRecipient) ? null : userId,
          type: "request.hr_stage_ready",
          title:
            hrRecipient === userId
              ? `Reporting approval recorded — ${empName}'s ${durLabel} awaits your Final HR Approval`
              : `${empName}'s ${durLabel} approved by Reporting Person — ready for Final HR Approval`,
          body: dateStr,
          entityType: "request",
          entityId: request.id,
          section: "approvals",
          actionLabel: "Approve as HR",
          actionUrl: `/requests?section=approvals&requestId=${request.id}&queue=hr_final`,
          metadata: {
            requestType: request.request_type,
            durationType: request.duration_type,
            halfDaySession: request.half_day_session,
            employeeId: request.user_id,
            stage: "hr_final",
          },
        });
      }
    }

    await writeAudit(supabase, {
      actorId: userId,
      action: `request.${data.tier}.${data.decision}`,
      entityType: "request",
      entityId: request.id,
      detail: {
        stage: data.tier === "lead" ? "reporting_person" : "hr_final",
        assigned_approver_id: existing.approver_id,
        acting_approver_id: userId,
        decision: data.decision,
        decided_at: now,
        dual_stage_same_user: dualStageSameUser,
        durationType: request.duration_type,
        halfDaySession: request.half_day_session,
        overall,
        note: data.note ?? null,
        notified,
      },
    });

    return { request, approvals: all ?? [], overall, notified };
  });

export const cancelRequest = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .validator((input: { requestId: string }) => {
    if (!input?.requestId) throw new Error("A request is required.");
    return input;
  })
  .handler(async ({ data, context }) => {
    const { supabase, userId } = context;
    await requirePermission(supabase, userId, "requests:submit:self");
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const loose = supabase as unknown as SupabaseClient<any>;
    let row: SafeRequestRecord | null = null;
    const extRes = await loose
      .from("requests")
      .update({ status: "cancelled", decided_at: new Date().toISOString() })
      .eq("id", data.requestId)
      .eq("user_id", userId)
      .eq("status", "pending")
      .select(EXTENDED_REQUEST_SELECT)
      .maybeSingle();
    if (!extRes.error) {
      row = extRes.data ? hydrateRequestRecord(extRes.data as Record<string, unknown>) : null;
    } else if (isMissingSchemaResourceError(extRes.error)) {
      const baseRes = await loose
        .from("requests")
        .update({ status: "cancelled", decided_at: new Date().toISOString() })
        .eq("id", data.requestId)
        .eq("user_id", userId)
        .eq("status", "pending")
        .select(BASE_REQUEST_SELECT)
        .maybeSingle();
      if (baseRes.error) throw baseRes.error;
      row = baseRes.data ? hydrateRequestRecord(baseRes.data as Record<string, unknown>) : null;
    } else {
      throw extRes.error;
    }
    if (!row) throw new Error("Only your own pending request can be cancelled.");
    await writeAudit(supabase, {
      actorId: userId,
      action: "request.cancelled",
      entityType: "request",
      entityId: row.id,
    });
    return { request: row };
  });

async function loadWithdrawalContext(requestId: string) {
  const { supabaseAdmin } = await import("@/integrations/supabase/client.server");
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const admin = supabaseAdmin as unknown as SupabaseClient<any>;

  const reqRes = await queryRequestByIdSafe(admin, requestId);
  if (!reqRes.hasWithdrawalColumns) {
    throw new Error(
      "Approved-request withdrawal requires database migration 20261204100000_approved_request_withdrawal.sql to be deployed.",
    );
  }
  const reqRow = reqRes.row;
  if (!reqRow) {
    throw new Error("Request not found.");
  }

  const dates = enumerateIsoDates(reqRow.start_date, reqRow.end_date);
  const cycleKeys = [...new Set(dates.map((d) => getAttendanceCycleForDate(d).key))];
  const [attRes, cycleRes] = await Promise.all([
    dates.length > 0
      ? admin
          .from("attendance_days")
          .select("id, work_date, exception_type, check_in_at, check_out_at, work_mode")
          .eq("user_id", reqRow.user_id)
          .in("work_date", dates)
      : Promise.resolve({ data: [], error: null }),
    cycleKeys.length > 0
      ? admin
          .from("attendance_cycle_periods")
          .select("cycle_key, status")
          .in("cycle_key", cycleKeys)
      : Promise.resolve({ data: [], error: null }),
  ]);

  if (attRes.error) throw attRes.error;
  const coveredDays = (Array.isArray(attRes.data) ? attRes.data : []) as Array<{
    id: string;
    work_date: string;
    exception_type: string;
    check_in_at: string | null;
    check_out_at: string | null;
    work_mode: string | null;
  }>;

  const finalizedCycleKeys = new Set<string>();
  if (cycleRes.error && !isMissingSchemaResourceError(cycleRes.error)) {
    throw cycleRes.error;
  }
  if (!cycleRes.error && Array.isArray(cycleRes.data)) {
    for (const p of cycleRes.data as Array<{ cycle_key: string; status: string }>) {
      if (p.status === "finalized") finalizedCycleKeys.add(p.cycle_key);
    }
  }

  return { admin, supabaseAdmin, reqRow, coveredDays, finalizedCycleKeys };
}

async function applyWithdrawalAttendanceReconciliation(args: {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  admin: SupabaseClient<any>;
  supabaseAdmin: SupabaseClient<Database>;
  reqRow: SafeRequestRecord;
  coveredDays: Array<{
    id: string;
    work_date: string;
    exception_type: string;
    check_in_at: string | null;
    check_out_at: string | null;
    work_mode: string | null;
  }>;
  withdrawalReason: string;
}) {
  const { admin, supabaseAdmin, reqRow, coveredDays, withdrawalReason } = args;
  const reconciliation = planAttendanceReconciliationOnWithdrawal({
    requestType: reqRow.request_type,
    durationType: reqRow.duration_type,
    startDate: reqRow.start_date,
    endDate: reqRow.end_date,
    withdrawalReason,
    existingDays: coveredDays,
  });

  for (const step of reconciliation) {
    if (step.action === "clear_leave_exception") {
      await admin
        .from("attendance_days")
        .update({
          exception_type: step.nextExceptionType ?? "none",
          exception_note: step.nextExceptionNote ?? `Approved leave withdrawn: ${withdrawalReason}`,
        })
        .eq("id", step.dayId)
        .eq("exception_type", "leave");
    } else if (step.action === "recompute_required_minutes") {
      const [shiftCtx, { rows: remainingApproved }] = await Promise.all([
        resolveShiftWindowsForEmployeeDate(supabaseAdmin, reqRow.user_id, step.workDate),
        queryRequestsSafe(admin, (table, cols) =>
          table
            .select(cols)
            .eq("user_id", reqRow.user_id)
            .eq("status", "approved")
            .in("request_type", ["leave", "wfh"])
            .lte("start_date", step.workDate)
            .gte("end_date", step.workDate),
        ),
      ]);
      const schedule = resolveEffectiveDailySchedule(shiftCtx.shift, [], remainingApproved);
      await admin
        .from("attendance_days")
        .update({ required_minutes: schedule.effectiveRequiredMinutes })
        .eq("id", step.dayId);
    }
  }

  return reconciliation;
}

function throwIfMissingWithdrawalMigration(error: unknown): never {
  const errObj = error as { code?: string };
  if (isMissingSchemaResourceError(error) || errObj?.code === "22P02") {
    throw new Error(
      "Approved-request withdrawal requires database migration 20261204100000_approved_request_withdrawal.sql to be deployed.",
    );
  }
  throw error;
}

/**
 * Employee initiates withdrawal of their own approved Leave / WFH request.
 * Never directly alters status or attendance history — routes to HR Withdrawal Review.
 */
export const requestApprovedWithdrawal = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .validator((input: { requestId: string; reason: string }) => {
    if (!input?.requestId) throw new Error("A request is required.");
    if (!(input?.reason ?? "").trim()) throw new Error("Provide a reason for requesting withdrawal.");
    return input;
  })
  .handler(async ({ data, context }) => {
    const { supabase, userId } = context;
    const [{ loadProtectedAccountIds }, actor, ctx] = await Promise.all([
      import("./work-type.server"),
      loadActor(supabase, userId),
      loadWithdrawalContext(data.requestId),
    ]);
    const protectedIds = await loadProtectedAccountIds(supabase);

    // Idempotent check: if this employee already has a pending HR withdrawal review on this approved request,
    // return cleanly without creating duplicate notifications or throwing a confusing error.
    if (
      ctx.reqRow.user_id === userId &&
      ctx.reqRow.status === "approved" &&
      ctx.reqRow.withdrawal_status === "pending_hr_review"
    ) {
      return { request: ctx.reqRow, notified: 0, alreadyRequested: true };
    }

    const validation = evaluateRequestWithdrawalSubmission({
      actorUserId: userId,
      actorRoles: actor.roles,
      actorPermissions: actor.permissions,
      requestUserId: ctx.reqRow.user_id,
      requestStatus: ctx.reqRow.status,
      requestType: ctx.reqRow.request_type,
      withdrawalStatus: ctx.reqRow.withdrawal_status,
      startDate: ctx.reqRow.start_date,
      endDate: ctx.reqRow.end_date,
      reason: data.reason,
      finalizedCycleKeys: ctx.finalizedCycleKeys,
    });
    if (!validation.ok) throw new Error(validation.message);

    const nowIso = new Date().toISOString();
    const updateRes = await ctx.admin
      .from("requests")
      .update({
        withdrawal_status: "pending_hr_review",
        withdrawal_requested_at: nowIso,
        withdrawal_requested_by: userId,
        withdrawal_reason: validation.trimmedReason,
        withdrawal_reviewed_at: null,
        withdrawal_reviewed_by: null,
        withdrawal_review_note: null,
      })
      .eq("id", ctx.reqRow.id)
      .eq("user_id", userId)
      .eq("status", "approved")
      .in("withdrawal_status", ["none", "rejected"])
      .select(WITHDRAWAL_REQUEST_SELECT)
      .maybeSingle();

    if (updateRes.error) throwIfMissingWithdrawalMigration(updateRes.error);
    if (!updateRes.data) {
      const latestRes = await queryRequestByIdSafe(ctx.admin, ctx.reqRow.id);
      if (
        latestRes.row &&
        latestRes.row.user_id === userId &&
        latestRes.row.status === "approved" &&
        latestRes.row.withdrawal_status === "pending_hr_review"
      ) {
        return { request: latestRes.row, notified: 0, alreadyRequested: true };
      }
      throw new Error("The request status changed and cannot be withdrawn.");
    }

    const updated = hydrateRequestRecord(updateRes.data as Record<string, unknown>);
    await writeAudit(supabase, {
      actorId: userId,
      action: "request.withdrawal_requested",
      entityType: "request",
      entityId: updated.id,
      detail: {
        withdrawal_reason: validation.trimmedReason,
        affected_dates: validation.affectedDates,
      },
    });

    const durLabel = formatRequestDurationLabel(
      updated.request_type,
      updated.duration_type,
      updated.half_day_session,
    );
    const dateRangeSummary =
      updated.start_date === updated.end_date
        ? updated.start_date
        : `${updated.start_date} → ${updated.end_date}`;

    const [{ data: reqApprovals }, { data: hrRows }, { data: requesterProfile }] = await Promise.all([
      ctx.admin.from("request_approvals").select("tier, approver_id").eq("request_id", updated.id),
      ctx.admin.from("user_roles").select("user_id").in("role", ["hr", "admin", "super_admin"]),
      ctx.admin.from("profiles").select("full_name").eq("id", updated.user_id).maybeSingle(),
    ]);
    const recipients = new Set<string>();
    for (const r of hrRows ?? []) {
      if (r.user_id !== userId) recipients.add(r.user_id);
    }
    for (const a of reqApprovals ?? []) {
      if (a.approver_id && a.approver_id !== userId) recipients.add(a.approver_id);
    }
    const requesterIsProtected = protectedIds.has(updated.user_id) || protectedIds.has(userId);
    const empName = requesterProfile?.full_name ?? "An employee";

    let notified = 0;
    for (const recipient of recipients) {
      if (requesterIsProtected && !protectedIds.has(recipient)) continue;
      const ok = await notify(supabase, {
        userId: recipient,
        actorId: userId,
        type: "request.withdrawal_requested",
        title: `${empName} requested withdrawal of an approved ${durLabel} request`,
        body: `${dateRangeSummary}: ${validation.trimmedReason}`,
        entityType: "request",
        entityId: updated.id,
        section: "approvals",
        actionLabel: "Review Withdrawal",
        actionUrl: `/requests?section=approvals&requestId=${updated.id}&queue=withdrawal_reviews`,
        metadata: {
          requestType: updated.request_type,
          durationType: updated.duration_type,
          halfDaySession: updated.half_day_session,
          employeeId: updated.user_id,
        },
      });
      if (ok) notified += 1;
    }

    return { request: updated, notified, alreadyRequested: false };
  });

/** HR / Admin / Super Admin reviews an employee's pending withdrawal request (no self-approval). */
export const reviewWithdrawalRequest = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .validator(
    (input: {
      requestId: string;
      decision: "approved" | "rejected";
      note?: string | null;
      finalizedOverrideApproved?: boolean;
    }) => {
      if (!input?.requestId) throw new Error("A request is required.");
      if (input?.decision !== "approved" && input?.decision !== "rejected") {
        throw new Error("A withdrawal review decision is required.");
      }
      return input;
    },
  )
  .handler(async ({ data, context }) => {
    const { supabase, userId } = context;
    const [{ loadProtectedAccountIds }, actor, ctx] = await Promise.all([
      import("./work-type.server"),
      loadActor(supabase, userId),
      loadWithdrawalContext(data.requestId),
    ]);
    const protectedIds = await loadProtectedAccountIds(supabase);

    const validation = evaluateWithdrawalReviewDecision({
      actorUserId: userId,
      actorRoles: actor.roles,
      actorPermissions: actor.permissions,
      requestUserId: ctx.reqRow.user_id,
      requestStatus: ctx.reqRow.status,
      requestType: ctx.reqRow.request_type,
      withdrawalStatus: ctx.reqRow.withdrawal_status,
      startDate: ctx.reqRow.start_date,
      endDate: ctx.reqRow.end_date,
      decision: data.decision,
      note: data.note ?? null,
      finalizedOverrideApproved: Boolean(data.finalizedOverrideApproved),
      targetIsProtectedSuperAdmin: protectedIds.has(ctx.reqRow.user_id),
      finalizedCycleKeys: ctx.finalizedCycleKeys,
    });
    if (!validation.ok) throw new Error(validation.message);

    const nowIso = new Date().toISOString();
    const patch =
      data.decision === "approved"
        ? {
            status: "withdrawn",
            prior_status: "approved",
            withdrawal_status: "approved",
            withdrawn_at: nowIso,
            withdrawn_by: userId,
            withdrawal_reviewed_at: nowIso,
            withdrawal_reviewed_by: userId,
            withdrawal_review_note: validation.trimmedReason || null,
          }
        : {
            withdrawal_status: "rejected",
            withdrawal_reviewed_at: nowIso,
            withdrawal_reviewed_by: userId,
            withdrawal_review_note: validation.trimmedReason,
          };

    const updateRes = await ctx.admin
      .from("requests")
      .update(patch)
      .eq("id", ctx.reqRow.id)
      .eq("status", "approved")
      .eq("withdrawal_status", "pending_hr_review")
      .select(WITHDRAWAL_REQUEST_SELECT)
      .maybeSingle();

    if (updateRes.error) throwIfMissingWithdrawalMigration(updateRes.error);
    if (!updateRes.data) {
      throw new Error("This withdrawal request has already been reviewed or the request status changed.");
    }

    const updated = hydrateRequestRecord(updateRes.data as Record<string, unknown>);
    const reconciliation =
      data.decision === "approved"
        ? await applyWithdrawalAttendanceReconciliation({
            admin: ctx.admin,
            supabaseAdmin: ctx.supabaseAdmin,
            reqRow: ctx.reqRow,
            coveredDays: ctx.coveredDays,
            withdrawalReason: ctx.reqRow.withdrawal_reason || validation.trimmedReason || "Approved by HR",
          })
        : [];

    await writeAudit(supabase, {
      actorId: userId,
      action:
        data.decision === "approved"
          ? "request.withdrawal_approved"
          : "request.withdrawal_rejected",
      entityType: "request",
      entityId: updated.id,
      detail: {
        previous_status: "approved",
        decision: data.decision,
        withdrawal_reason: updated.withdrawal_reason,
        review_note: validation.trimmedReason || null,
        affected_dates: validation.affectedDates,
        attendance_reconciliation: reconciliation,
        cycle_was_finalized: validation.requiresFinalizedOverride,
      },
    });

    const reviewerIsProtected = actor.roles.includes("super_admin") || protectedIds.has(userId);
    const actorLabel = actor.roles.includes("hr") ? "HR" : "Admin";
    const durLabel = formatRequestDurationLabel(
      updated.request_type,
      updated.duration_type,
      updated.half_day_session,
    );
    const dateRangeSummary =
      updated.start_date === updated.end_date
        ? updated.start_date
        : `${updated.start_date} → ${updated.end_date}`;

    const notified = await notify(supabase, {
      userId: updated.user_id,
      actorId: reviewerIsProtected && !protectedIds.has(updated.user_id) ? null : userId,
      type: `request.withdrawal_${data.decision}`,
      title:
        reviewerIsProtected && !protectedIds.has(updated.user_id)
          ? `Your ${durLabel} withdrawal request (${dateRangeSummary}) was ${data.decision}`
          : data.decision === "approved"
            ? `Your ${durLabel} withdrawal request (${dateRangeSummary}) was approved by ${actorLabel}`
            : `Your ${durLabel} withdrawal request (${dateRangeSummary}) was rejected by ${actorLabel}`,
      body: validation.trimmedReason || updated.withdrawal_reason || null,
      entityType: "request",
      entityId: updated.id,
      section: "mine",
      actionLabel: "View Request",
      actionUrl: `/requests?section=mine&requestId=${updated.id}`,
      metadata: {
        requestType: updated.request_type,
        durationType: updated.duration_type,
        halfDaySession: updated.half_day_session,
        withdrawalDecision: data.decision,
      },
    });

    return { request: updated, reconciliation, notified };
  });

/** HR / Admin / Super Admin directly withdraws ANOTHER employee's approved Leave / WFH request. */
export const withdrawApprovedRequest = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .validator(
    (input: { requestId: string; reason: string; finalizedOverrideApproved?: boolean }) => {
      if (!input?.requestId) throw new Error("A request is required.");
      if (!(input?.reason ?? "").trim()) throw new Error("Provide a reason for withdrawing this request.");
      return input;
    },
  )
  .handler(async ({ data, context }) => {
    const { supabase, userId } = context;
    const [{ loadProtectedAccountIds }, actor, ctx] = await Promise.all([
      import("./work-type.server"),
      loadActor(supabase, userId),
      loadWithdrawalContext(data.requestId),
    ]);
    const protectedIds = await loadProtectedAccountIds(supabase);

    const validation = evaluateDirectAdminWithdrawal({
      actorUserId: userId,
      actorRoles: actor.roles,
      actorPermissions: actor.permissions,
      requestUserId: ctx.reqRow.user_id,
      requestStatus: ctx.reqRow.status,
      requestType: ctx.reqRow.request_type,
      startDate: ctx.reqRow.start_date,
      endDate: ctx.reqRow.end_date,
      reason: data.reason,
      finalizedOverrideApproved: Boolean(data.finalizedOverrideApproved),
      targetIsProtectedSuperAdmin: protectedIds.has(ctx.reqRow.user_id),
      finalizedCycleKeys: ctx.finalizedCycleKeys,
    });
    if (!validation.ok) throw new Error(validation.message);

    const nowIso = new Date().toISOString();
    const updateRes = await ctx.admin
      .from("requests")
      .update({
        status: "withdrawn",
        prior_status: "approved",
        withdrawal_status: "approved",
        withdrawal_reason: validation.trimmedReason,
        withdrawn_at: nowIso,
        withdrawn_by: userId,
        withdrawal_reviewed_at: nowIso,
        withdrawal_reviewed_by: userId,
        withdrawal_review_note: validation.trimmedReason,
      })
      .eq("id", ctx.reqRow.id)
      .eq("status", "approved")
      .select(WITHDRAWAL_REQUEST_SELECT)
      .maybeSingle();

    if (updateRes.error) throwIfMissingWithdrawalMigration(updateRes.error);
    if (!updateRes.data) {
      throw new Error("This approved request could not be withdrawn because its status changed.");
    }

    const updated = hydrateRequestRecord(updateRes.data as Record<string, unknown>);
    const reconciliation = await applyWithdrawalAttendanceReconciliation({
      admin: ctx.admin,
      supabaseAdmin: ctx.supabaseAdmin,
      reqRow: ctx.reqRow,
      coveredDays: ctx.coveredDays,
      withdrawalReason: validation.trimmedReason,
    });

    await writeAudit(supabase, {
      actorId: userId,
      action: "request.approved_withdrawn",
      entityType: "request",
      entityId: updated.id,
      detail: {
        previous_status: "approved",
        withdrawal_reason: validation.trimmedReason,
        withdrawn_by: userId,
        affected_dates: validation.affectedDates,
        attendance_reconciliation: reconciliation,
        cycle_was_finalized: validation.requiresFinalizedOverride,
      },
    });

    const actorIsProtected = actor.roles.includes("super_admin") || protectedIds.has(userId);
    const actorLabel = actor.roles.includes("hr") ? "HR" : "Admin";
    const durLabel = formatRequestDurationLabel(
      updated.request_type,
      updated.duration_type,
      updated.half_day_session,
    );
    const dateRangeSummary =
      updated.start_date === updated.end_date
        ? updated.start_date
        : `${updated.start_date} → ${updated.end_date}`;

    const notified = await notify(supabase, {
      userId: updated.user_id,
      actorId: actorIsProtected && !protectedIds.has(updated.user_id) ? null : userId,
      type: "request.approved_withdrawn",
      title:
        actorIsProtected && !protectedIds.has(updated.user_id)
          ? `Your approved ${durLabel} request (${dateRangeSummary}) was withdrawn`
          : `Your approved ${durLabel} request (${dateRangeSummary}) was withdrawn by ${actorLabel}`,
      body: validation.trimmedReason,
      entityType: "request",
      entityId: updated.id,
      section: "mine",
      actionLabel: "View Request",
      actionUrl: `/requests?section=mine&requestId=${updated.id}`,
      metadata: {
        requestType: updated.request_type,
        durationType: updated.duration_type,
        halfDaySession: updated.half_day_session,
      },
    });

    return { request: updated, reconciliation, notified };
  });
