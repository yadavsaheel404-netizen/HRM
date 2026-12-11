import { createServerFn } from "@tanstack/react-start";
import { requireSupabaseAuth } from "@/integrations/supabase/auth-middleware";
import { loadActor, requirePermission } from "./actor.server";
import { loadDay, notify } from "./daily-queries.server";
import { writeAudit } from "./audit.server";
import { todayIso } from "./timezone";
import {
  calculateExpectedReturn,
  calculateBreakCompletion,
} from "./breaks/break-management";
import {
  evaluateDynamicScheduledBreakEligibility,
  evaluateDynamicScheduledBreakWindow,
} from "./breaks/break-policy";
import { toScheduledBreakWindows } from "./breaks/break-policy";
import { loadResolvedBreaksForEmployee } from "./breaks/break-policy.server";
import {
  isBreakInsideApprovedLeave,
  resolveEffectiveDailySchedule,
} from "./requests/half-day";
import { loadApprovedRequestsForUserDate } from "./requests/requests-schema.server";
import { loadShiftPolicies } from "./shift/shift-policy.server";
import { resolveShiftPolicy } from "./shift/shift-policy";
import { supabaseAdmin } from "@/integrations/supabase/client.server";

const admin = supabaseAdmin as any;

export type BreakRequestRow = {
  id: string;
  userId: string;
  fullName?: string;
  workEmail?: string;
  workDate: string;
  requestedMinutes: number;
  reason: string;
  status: "pending" | "approved" | "rejected" | "consumed" | "cancelled";
  approvedMinutes: number | null;
  decidedBy: string | null;
  decidedAt: string | null;
  decisionNote: string | null;
  consumedBreakId: string | null;
  createdAt: string;
};

/**
 * Submit a request for a personalized break requiring HR approval.
 */
export const requestPersonalizedBreak = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .validator((input: { hours: number; minutes: number; reason: string }) => {
    const hours = Math.max(0, Math.floor(Number(input?.hours || 0)));
    const minutes = Math.max(0, Math.min(59, Math.floor(Number(input?.minutes || 0))));
    const totalMinutes = hours * 60 + minutes;
    const reason = String(input?.reason || "").trim();

    if (totalMinutes <= 0) {
      throw new Error("Requested break duration must be greater than zero.");
    }
    if (totalMinutes > 240) {
      throw new Error("Personalized breaks cannot exceed 4 hours (240 minutes) per request.");
    }
    if (!reason) {
      throw new Error("A reason is required for personalized break requests.");
    }
    return { totalMinutes, reason };
  })
  .handler(async ({ data, context }) => {
    const { userId } = context;
    const workDate = todayIso();

    // Check if there is already a pending request for today
    const { data: existingPending } = await admin
      .from("break_requests")
      .select("id")
      .eq("user_id", userId)
      .eq("work_date", workDate)
      .eq("status", "pending")
      .maybeSingle();

    if (existingPending) {
      throw new Error("You already have a pending personalized break request for today. Await HR decision.");
    }

    const { data: reqRow, error } = await admin
      .from("break_requests")
      .insert({
        user_id: userId,
        work_date: workDate,
        requested_minutes: data.totalMinutes,
        reason: data.reason,
        status: "pending",
      })
      .select("*")
      .single();

    if (error || !reqRow) {
      throw new Error(error?.message || "Failed to submit personalized break request.");
    }

    // Notify HR users (unless requester is a protected Super Admin identity)
    const { loadProtectedAccountIds } = await import("./work-type.server");
    const protectedIds = await loadProtectedAccountIds(admin);
    if (!protectedIds.has(userId)) {
      const { data: hrRoles } = await admin
        .from("user_roles")
        .select("user_id")
        .in("role", ["hr", "admin"]);

      const hrUserIds: string[] = Array.from(
        new Set<string>(
          (hrRoles || [])
            .map((r: any) => String(r.user_id))
            .filter((id: string) => Boolean(id) && !protectedIds.has(id) && id !== userId),
        ),
      );
      for (const hrId of hrUserIds) {
        await notify(supabaseAdmin, {
          userId: hrId,
          actorId: userId,
          type: "break_request",
          title: "Personalized Break Request",
          body: `An employee has requested a personalized break (${data.totalMinutes} mins). HR approval required.`,
          entityType: "break_request",
          entityId: reqRow.id,
          section: "breaks",
          actionLabel: "Review Break",
          actionUrl: `/requests?section=breaks&breakRequestId=${reqRow.id}`,
          metadata: { workDate, employeeId: userId },
        });
      }
    }

    return { request: reqRow };
  });

/**
 * Cancel a pending personalized break request.
 */
export const cancelPersonalizedBreak = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .validator((input: { requestId: string }) => {
    if (!input?.requestId) throw new Error("Request ID is required.");
    return input;
  })
  .handler(async ({ data, context }) => {
    const { userId } = context;
    const { data: updated, error } = await admin
      .from("break_requests")
      .update({ status: "cancelled", updated_at: new Date().toISOString() })
      .eq("id", data.requestId)
      .eq("user_id", userId)
      .eq("status", "pending")
      .select("*")
      .single();

    if (error || !updated) {
      throw new Error("Unable to cancel request. It may have already been decided.");
    }
    return { ok: true };
  });

/**
 * HR decides (approve or reject) a personalized break request.
 * Strictly prevents self-approval.
 */
export const decidePersonalizedBreak = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .validator(
    (input: {
      requestId: string;
      decision: "approved" | "rejected";
      approvedMinutes?: number | null;
      note?: string | null;
    }) => {
      if (!input?.requestId) throw new Error("Request ID is required.");
      if (input.decision !== "approved" && input.decision !== "rejected") {
        throw new Error("Decision must be either 'approved' or 'rejected'.");
      }
      return input;
    },
  )
  .handler(async ({ data, context }) => {
    const { supabase, userId } = context;
    const actor = await loadActor(supabase, userId);

    if (!actor.roles.some((r) => ["hr", "admin", "super_admin"].includes(r))) {
      throw new Error("Forbidden: Only HR, Admin or Super Admin may decide personalized break requests.");
    }

    // Load request
    const { data: reqRow } = await admin
      .from("break_requests")
      .select("*")
      .eq("id", data.requestId)
      .single();

    if (!reqRow) throw new Error("Break request not found.");
    const { loadProtectedAccountIds } = await import("./work-type.server");
    const protectedIds = await loadProtectedAccountIds(supabase);
    if (protectedIds.has(reqRow.user_id) && !actor.roles.includes("super_admin")) {
      throw new Error("Break request not found.");
    }
    if (reqRow.status !== "pending") {
      throw new Error(`This request has already been decided (${reqRow.status}).`);
    }

    // STRICT SELF-APPROVAL PREVENTION
    if (reqRow.user_id === userId) {
      throw new Error("HR Self-Approval Prohibited: You cannot approve or reject your own personalized break request. Another HR or Administrator must decide.");
    }

    const nowIso = new Date().toISOString();
    const approvedMins =
      data.decision === "approved"
        ? Math.max(1, Math.min(240, Number(data.approvedMinutes || reqRow.requested_minutes)))
        : null;

    const { data: updated, error } = await admin
      .from("break_requests")
      .update({
        status: data.decision,
        approved_minutes: approvedMins,
        decided_by: userId,
        decided_at: nowIso,
        decision_note: data.note?.trim() || null,
        updated_at: nowIso,
      })
      .eq("id", data.requestId)
      .eq("status", "pending")
      .select("*")
      .single();

    if (error || !updated) {
      throw new Error(error?.message || "Failed to record decision.");
    }

    const actorIsProtected = actor.roles.includes("super_admin") || protectedIds.has(userId);
    const recipientIsProtected = protectedIds.has(reqRow.user_id);

    // Notify the employee
    await notify(supabaseAdmin, {
      userId: reqRow.user_id,
      actorId: actorIsProtected && !recipientIsProtected ? null : userId,
      type: "break_decision",
      title: `Personalized Break ${data.decision === "approved" ? "Approved" : "Rejected"}`,
      body:
        data.decision === "approved"
          ? `Your personalized break request has been approved for ${approvedMins} minutes. You can start it from My Day.`
          : actorIsProtected && !recipientIsProtected
            ? `Your personalized break request was rejected.${data.note ? ` Note: ${data.note}` : ""}`
            : `Your personalized break request was rejected by HR.${data.note ? ` Note: ${data.note}` : ""}`,
      entityType: "break_request",
      entityId: reqRow.id,
      section: "breaks",
      actionLabel: "Open Break",
      actionUrl: `/my-day?section=breaks&breakRequestId=${reqRow.id}`,
      metadata: { workDate: reqRow.work_date, decision: data.decision },
    });

    return { request: updated };
  });

/**
 * List personalized break requests.
 * Employees see only their own; HR/Admin see all for the requested date.
 */
export const listPersonalizedBreakRequests = createServerFn({ method: "GET" })
  .middleware([requireSupabaseAuth])
  .validator((input?: { workDate?: string }) => {
    return { workDate: input?.workDate || todayIso() };
  })
  .handler(async ({ data, context }) => {
    const { supabase, userId } = context;
    const actor = await loadActor(supabase, userId);
    const isHrOrAdmin = actor.roles.some((r) => ["hr", "admin", "super_admin"].includes(r));

    let query = admin
      .from("break_requests")
      .select("*, profiles:user_id(full_name, work_email)")
      .eq("work_date", data.workDate)
      .order("created_at", { ascending: false });

    if (!isHrOrAdmin) {
      query = query.eq("user_id", userId);
    }

    const [{ data: rows, error }, protectedIds] = await Promise.all([
      query,
      (await import("./work-type.server")).loadProtectedAccountIds(supabase),
    ]);
    if (error) throw error;

    const viewerIsSuperAdmin = actor.roles.includes("super_admin");
    const { redactActorIdForViewer } = await import("./privacy/super-admin-anonymity");
    const requests: BreakRequestRow[] = (rows || [])
      .filter((r: any) => !protectedIds.has(r.user_id) || r.user_id === userId)
      .map((r: any) => ({
        id: r.id,
        userId: r.user_id,
        fullName: r.profiles?.full_name || "Unknown",
        workEmail: r.profiles?.work_email || "",
        workDate: r.work_date,
        requestedMinutes: r.requested_minutes,
        reason: r.reason,
        status: r.status,
        approvedMinutes: r.approved_minutes,
        decidedBy: redactActorIdForViewer(r.decided_by, protectedIds, viewerIsSuperAdmin),
        decidedAt: r.decided_at,
        decisionNote: r.decision_note,
        consumedBreakId: r.consumed_break_id,
        createdAt: r.created_at,
      }));

    return { requests };
  });

/**
 * Start an official break (Configured Scheduled Break or Approved Personalized Break).
 * Enforces server-authoritative windows, single-break-per-policy-series-per-day, and concurrency locks.
 */
export const startBreakStrict = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .validator(
    (input: { category: string; requestId?: string | null; policyId?: string | null }) => {
      if (!["lunch", "short_break", "personal", "other", "meeting", "training"].includes(input?.category)) {
        throw new Error("Invalid break type.");
      }
      return input;
    },
  )
  .handler(async ({ data, context }) => {
    const { supabase, userId } = context;
    const now = new Date();
    const workDate = todayIso();

    // 1. Verify Check-in status
    const day = await loadDay(supabase, userId, workDate);
    if (!day?.check_in_at) {
      throw new Error("You must check in before taking a break.");
    }
    if (day.check_out_at) {
      throw new Error("Cannot start a break after checking out for the day.");
    }

    // 2. Concurrency check: no active open break
    const { data: openBreak } = await admin
      .from("break_logs")
      .select("id, category, started_at")
      .eq("day_id", day.id)
      .is("ended_at", null)
      .maybeSingle();

    if (openBreak) {
      throw new Error("You already have an active break running. End your current break before starting another.");
    }

    let startedAt: Date = now;
    let expectedEndAt: Date;
    let allowedMinutes: number;
    let breakRequestId: string | null = null;
    let breakNote: string | null = null;
    let resolvedCategory: string = data.category;
    let snapshotFields: Record<string, unknown> = {};

    if (data.category === "personal") {
      // 3A. Personalized Break: independent of scheduled breaks; requires approved, unconsumed request
      if (!data.requestId) {
        throw new Error("A valid approved personalized break request is required.");
      }

      const { data: reqRow } = await admin
        .from("break_requests")
        .select("*")
        .eq("id", data.requestId)
        .eq("user_id", userId)
        .single();

      if (!reqRow) {
        throw new Error("Personalized break request not found.");
      }
      if (reqRow.status === "pending") {
        throw new Error("This personalized break request is awaiting HR approval.");
      }
      if (reqRow.status === "rejected") {
        throw new Error("This personalized break request was rejected by HR.");
      }
      if (reqRow.status === "consumed" || reqRow.consumed_break_id) {
        throw new Error("This personalized break request has already been used.");
      }
      if (reqRow.status !== "approved") {
        throw new Error("This personalized break request is not approved.");
      }
      if (reqRow.work_date !== workDate) {
        throw new Error("This personalized break was approved for another date.");
      }

      allowedMinutes = reqRow.approved_minutes || reqRow.requested_minutes;
      expectedEndAt = calculateExpectedReturn("personal", workDate, now, allowedMinutes);
      breakRequestId = reqRow.id;
      breakNote = reqRow.reason;
      startedAt = now;
    } else {
      // 3B. Scheduled Break: resolve dynamically from break_policies
      const [{ scheduledBreaks, schemaReady }, { policies: shiftPolicies }, approvedReqsRes] =
        await Promise.all([
          loadResolvedBreaksForEmployee(admin, userId, workDate),
          loadShiftPolicies(admin),
          loadApprovedRequestsForUserDate(admin, userId, workDate),
        ]);
      const policy =
        (data.policyId
          ? scheduledBreaks.find((p) => p.id === data.policyId || p.seriesId === data.policyId)
          : undefined) ??
        scheduledBreaks.find((p) => p.category === data.category);

      if (!policy) {
        throw new Error("This scheduled break is not configured or active for today.");
      }

      const shift = resolveShiftPolicy(shiftPolicies, workDate, userId);
      const dailySchedule = resolveEffectiveDailySchedule(
        shift,
        toScheduledBreakWindows(scheduledBreaks).map((b) => ({
          name: b.label,
          category: b.kind,
          startTime: `${String(Math.floor(b.startMinutes / 60)).padStart(2, "0")}:${String(b.startMinutes % 60).padStart(2, "0")}`,
          endTime: `${String(Math.floor(b.endMinutes / 60)).padStart(2, "0")}:${String(b.endMinutes % 60).padStart(2, "0")}`,
        })),
        approvedReqsRes.rows,
      );
      if (isBreakInsideApprovedLeave(policy.startMinutes, policy.endMinutes, dailySchedule.leaveWindow)) {
        throw new Error(
          `${policy.name} falls inside your approved half-day leave session and is not scheduled for today.`,
        );
      }

      const { data: existingToday } = await admin
        .from("break_logs")
        .select("*")
        .eq("day_id", day.id);

      const alreadyTaken = (existingToday || []).some((b: any) =>
        schemaReady
          ? b.break_policy_series_id === policy.seriesId ||
            (!b.break_policy_series_id && b.category === policy.category && b.is_legacy !== true)
          : b.category === policy.category && b.is_legacy !== true,
      );

      if (alreadyTaken) {
        throw new Error(`You have already completed ${policy.name} for today.`);
      }

      const windowEval = evaluateDynamicScheduledBreakWindow(policy, workDate, now);
      if (!windowEval.canStart) {
        throw new Error(windowEval.reason);
      }

      const scheduledStart = new Date(`${workDate}T${policy.startTime}:00+05:30`);
      startedAt = policy.autoStart ? scheduledStart : now;
      expectedEndAt = new Date(windowEval.expectedEndIso);
      allowedMinutes = policy.durationMinutes;
      resolvedCategory = policy.category;
      breakNote = policy.name;
      if (schemaReady) {
        snapshotFields = {
          break_policy_id: policy.id,
          break_policy_series_id: policy.seriesId,
          break_policy_name: policy.name,
          break_policy_version: policy.version,
          scheduled_start_at: scheduledStart.toISOString(),
          scheduled_end_at: windowEval.expectedEndIso,
          auto_started: false,
        };
      }
    }

    // 4. Insert into break_logs
    const { data: newBreak, error: insertError } = await admin
      .from("break_logs")
      .insert({
        day_id: day.id,
        user_id: userId,
        category: resolvedCategory,
        started_at: startedAt.toISOString(),
        expected_end_at: expectedEndAt.toISOString(),
        allowed_minutes: allowedMinutes,
        return_status: "on_time",
        overtime_seconds: 0,
        break_request_id: breakRequestId,
        note: breakNote,
        is_legacy: false,
        ...snapshotFields,
      })
      .select("*")
      .single();

    if (insertError || !newBreak) {
      if (insertError?.code === "23505") {
        // Unique violation
        throw new Error("Another break is already active or this break has already been started.");
      }
      throw new Error(insertError?.message || "Failed to start break.");
    }

    // 5. If personalized, mark request as consumed atomically
    if (breakRequestId) {
      await admin
        .from("break_requests")
        .update({
          status: "consumed",
          consumed_break_id: newBreak.id,
          updated_at: now.toISOString(),
        })
        .eq("id", breakRequestId);
    }

    await writeAudit(supabaseAdmin, {
      actorId: userId,
      action: "break.started",
      entityType: "break_logs",
      entityId: newBreak.id,
      detail: {
        category: data.category,
        started_at: newBreak.started_at,
        expected_end_at: newBreak.expected_end_at,
        allowed_minutes: allowedMinutes,
      },
    });

    return { break: newBreak };
  });

/**
 * End an active break manually.
 * Server-authoritative: records exact completion time, computes overtime,
 * and sets return status (on_time vs late_return).
 * Idempotent: repeated calls do not overwrite the first ended_at timestamp.
 */
export const endBreakStrict = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .validator((input: { id: string }) => {
    if (!input?.id) throw new Error("Break ID is required.");
    return input;
  })
  .handler(async ({ data, context }) => {
    const { userId } = context;
    const now = new Date();

    // 1. Fetch break
    const { data: breakRow } = await admin
      .from("break_logs")
      .select("*")
      .eq("id", data.id)
      .eq("user_id", userId)
      .single();

    if (!breakRow) {
      throw new Error("Break record not found.");
    }

    // Idempotent: if already ended, return existing record
    if (breakRow.ended_at) {
      return { break: breakRow };
    }

    // 2. Compute duration, overtime, and return status
    const expectedEnd = breakRow.expected_end_at
      ? breakRow.expected_end_at
      : new Date(new Date(breakRow.started_at).getTime() + (breakRow.allowed_minutes || 15) * 60_000).toISOString();

    const completion = calculateBreakCompletion(breakRow.started_at, now, expectedEnd);

    // 3. Atomically update only if still open
    const { data: updatedBreak, error } = await admin
      .from("break_logs")
      .update({
        ended_at: now.toISOString(),
        overtime_seconds: completion.overtimeSeconds,
        return_status: completion.returnStatus,
      })
      .eq("id", data.id)
      .eq("user_id", userId)
      .is("ended_at", null)
      .select("*")
      .single();

    if (error || !updatedBreak) {
      // If another concurrent request ended it, return the current state
      const { data: current } = await admin
        .from("break_logs")
        .select("*")
        .eq("id", data.id)
        .single();
      return { break: current || breakRow };
    }

    await writeAudit(supabaseAdmin, {
      actorId: userId,
      action: "break.ended",
      entityType: "break_logs",
      entityId: updatedBreak.id,
      detail: {
        category: updatedBreak.category,
        started_at: updatedBreak.started_at,
        ended_at: updatedBreak.ended_at,
        actual_duration_seconds: completion.actualDurationSeconds,
        overtime_seconds: completion.overtimeSeconds,
        return_status: completion.returnStatus,
      },
    });

    return { break: updatedBreak };
  });

export type ActiveBreakState = {
  id: string;
  category: "lunch" | "short_break" | "personal" | "meeting" | "training" | "other" | string;
  started_at: string;
  expected_end_at?: string | null;
  allowed_minutes?: number | null;
  return_status?: string | null;
  overtime_seconds?: number | null;
  break_request_id?: string | null;
  note?: string | null;
  work_date?: string;
  break_policy_id?: string | null;
  break_policy_series_id?: string | null;
  break_policy_name?: string | null;
  break_policy_version?: number | null;
  scheduled_start_at?: string | null;
  scheduled_end_at?: string | null;
  auto_started?: boolean | null;
  alert_enabled?: boolean | null;
  alert_repeat_seconds?: number | null;
  manual_return_confirmation?: boolean | null;
} | null;

/**
 * Server-authoritative dynamic scheduled break reconciler.
 * Automatically initiates any currently due, auto-start-enabled scheduled break from
 * `break_policies` for checked-in employees on working days.
 * When 0 scheduled breaks are configured, no scheduled breaks ever auto-start.
 * If an open break is already running (including Personalized Break), returns it immediately.
 */
export async function reconcileScheduledBreaksInternal(
  userId: string,
  now: Date = new Date(),
): Promise<{ activeBreak: ActiveBreakState }> {
  const workDate = todayIso();

  // 1. Priority 1: Return any existing open break immediately
  const { data: openBreak } = await admin
    .from("break_logs")
    .select("*")
    .eq("user_id", userId)
    .is("ended_at", null)
    .maybeSingle();

  if (openBreak) {
    let alertEnabled: boolean | null = null;
    let alertRepeatSeconds: number | null = null;
    let manualReturnConfirmation: boolean | null = null;
    if (openBreak.break_policy_series_id) {
      const { scheduledBreaks } = await loadResolvedBreaksForEmployee(admin, userId, workDate);
      const match = scheduledBreaks.find((p) => p.seriesId === openBreak.break_policy_series_id);
      if (match) {
        alertEnabled = match.alertEnabled;
        alertRepeatSeconds = match.alertRepeatSeconds;
        manualReturnConfirmation = match.manualReturnConfirmation;
      }
    }
    return {
      activeBreak: {
        ...openBreak,
        work_date: workDate,
        alert_enabled: alertEnabled,
        alert_repeat_seconds: alertRepeatSeconds,
        manual_return_confirmation: manualReturnConfirmation,
      },
    };
  }

  // 2. Fetch today's attendance day
  const { data: day } = await admin
    .from("attendance_days")
    .select("*")
    .eq("user_id", userId)
    .eq("work_date", workDate)
    .maybeSingle();

  // Not checked in, already checked out, or non-working day -> no scheduled breaks
  if (
    !day ||
    !day.check_in_at ||
    day.check_out_at ||
    ["leave", "holiday", "weekly_off"].includes(String(day.exception_type || "")) ||
    ["on_leave", "holiday", "weekly_off"].includes(String(day.status || ""))
  ) {
    return { activeBreak: null };
  }

  // Respect manual check-in corrections: do not retroactively force breaks scheduled before
  // a manual override was recorded, so employees aren't ambushed by a retrospective full-screen overlay.
  const manualCorrectedAtMs = day.manual_corrected_at
    ? Date.parse(String(day.manual_corrected_at))
    : NaN;

  // 3. Load dynamic configured breaks, shift policy, and approved leave for this employee & workDate
  const [{ scheduledBreaks, schemaReady }, { policies: shiftPolicies }, approvedReqsRes] =
    await Promise.all([
      loadResolvedBreaksForEmployee(admin, userId, workDate),
      loadShiftPolicies(admin),
      loadApprovedRequestsForUserDate(admin, userId, workDate),
    ]);
  if (scheduledBreaks.length === 0) {
    return { activeBreak: null };
  }

  const shift = resolveShiftPolicy(shiftPolicies, workDate, userId);
  const dailySchedule = resolveEffectiveDailySchedule(
    shift,
    toScheduledBreakWindows(scheduledBreaks).map((b) => ({
      name: b.label,
      category: b.kind,
      startTime: `${String(Math.floor(b.startMinutes / 60)).padStart(2, "0")}:${String(b.startMinutes % 60).padStart(2, "0")}`,
      endTime: `${String(Math.floor(b.endMinutes / 60)).padStart(2, "0")}:${String(b.endMinutes % 60).padStart(2, "0")}`,
    })),
    approvedReqsRes.rows,
  );
  if (dailySchedule.hasFullDayLeave) {
    return { activeBreak: null };
  }

  // 4. Load today's existing break logs
  const { data: existingBreaks } = await admin
    .from("break_logs")
    .select("*")
    .eq("day_id", day.id);

  // Evaluate in reverse chronological order so later active windows take priority
  const candidates = [...scheduledBreaks].sort((a, b) => b.startMinutes - a.startMinutes);

  for (const policy of candidates) {
    if (isBreakInsideApprovedLeave(policy.startMinutes, policy.endMinutes, dailySchedule.leaveWindow)) {
      continue;
    }
    const alreadyTaken = (existingBreaks || []).some((b: any) =>
      schemaReady
        ? b.break_policy_series_id === policy.seriesId ||
          (!b.break_policy_series_id && b.category === policy.category && b.is_legacy !== true)
        : b.category === policy.category && b.is_legacy !== true,
    );
    if (alreadyTaken) continue;

    const eligibility = evaluateDynamicScheduledBreakEligibility(policy, {
      checkInAt: day.check_in_at,
      checkOutAt: day.check_out_at,
      dayStatus: day.status,
      exceptionType: day.exception_type,
      currentTime: now,
      workDate,
    });
    if (!eligibility.eligible) continue;
    if (
      Number.isFinite(manualCorrectedAtMs) &&
      Date.parse(eligibility.scheduledStartAtIso) < manualCorrectedAtMs
    ) {
      continue;
    }

    const snapshotCols = schemaReady
      ? {
          break_policy_id: policy.id,
          break_policy_series_id: policy.seriesId,
          break_policy_name: policy.name,
          break_policy_version: policy.version,
          scheduled_start_at: eligibility.scheduledStartAtIso,
          scheduled_end_at: eligibility.scheduledEndAtIso,
          auto_started: true,
        }
      : {};

    const { data: created, error: createErr } = await admin
      .from("break_logs")
      .insert({
        day_id: day.id,
        user_id: userId,
        category: policy.category,
        started_at: eligibility.startedAtIso,
        expected_end_at: eligibility.expectedEndIso,
        allowed_minutes: eligibility.allowedMinutes,
        return_status: "on_time",
        overtime_seconds: 0,
        is_legacy: false,
        note: `Auto-started ${policy.name}`,
        ...snapshotCols,
      })
      .select("*")
      .single();

    if (createErr?.code === "23505") {
      const { data: existingOpen } = await admin
        .from("break_logs")
        .select("*")
        .eq("user_id", userId)
        .is("ended_at", null)
        .maybeSingle();
      if (existingOpen) {
        return {
          activeBreak: {
            ...existingOpen,
            work_date: workDate,
            alert_enabled: policy.alertEnabled,
            alert_repeat_seconds: policy.alertRepeatSeconds,
            manual_return_confirmation: policy.manualReturnConfirmation,
          },
        };
      }
      continue;
    }

    if (!createErr && created) {
      await writeAudit(supabaseAdmin, {
        actorId: userId,
        action: "break.auto_started",
        entityType: "break_logs",
        entityId: created.id,
        detail: {
          category: policy.category,
          policyId: policy.id,
          policySeriesId: policy.seriesId,
          policyName: policy.name,
          policyVersion: policy.version,
          started_at: created.started_at,
          expected_end_at: created.expected_end_at,
          allowed_minutes: created.allowed_minutes,
          schedule: policy.windowLabel,
        },
      });
      return {
        activeBreak: {
          ...created,
          work_date: workDate,
          alert_enabled: policy.alertEnabled,
          alert_repeat_seconds: policy.alertRepeatSeconds,
          manual_return_confirmation: policy.manualReturnConfirmation,
        },
      };
    }
  }

  return { activeBreak: null };
}

/**
 * Returns current active break, automatically reconciling any due scheduled breaks.
 */
export const getActiveBreak = createServerFn({ method: "GET" })
  .middleware([requireSupabaseAuth])
  .handler(async ({ context }) => {
    const { userId } = context;
    return await reconcileScheduledBreaksInternal(userId);
  });

/**
 * Endpoint to explicitly trigger scheduled break reconciliation.
 */
export const reconcileScheduledBreaks = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .handler(async ({ context }) => {
    const { userId } = context;
    return await reconcileScheduledBreaksInternal(userId);
  });
