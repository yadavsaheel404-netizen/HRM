import { createServerFn } from "@tanstack/react-start";
import { requireSupabaseAuth } from "@/integrations/supabase/auth-middleware";
import {
  canManageCompanyCalendar,
  canManageEmployeeShiftPolicies,
  canManageShiftPolicyScope,
} from "./permissions";
import {
  redactActorIdForViewer,
  redactActorNameForViewer,
} from "./privacy/super-admin-anonymity";
import { todayIso } from "./timezone";
import {
  applyPlanInMemory,
  computeAttendanceImpact,
  computeSlotImpact,
  generateDaySlots,
  hasNoActiveOverlap,
  isValidIsoDate,
  planShiftPolicyChange,
  resolveShiftPolicy,
  toShiftSummary,
  type ImpactAttendanceRow,
  type ShiftPolicy,
  type ShiftPolicyProposal,
} from "./shift/shift-policy";
import { getAttendanceCycleForDate } from "./calendar/company-calendar";

type LooseSupabase = { from: (table: string) => any; rpc: (fn: string, args: unknown) => any };

export type ShiftPolicyChangeInput = {
  shiftStart: string;
  shiftEnd: string;
  effectiveFrom: string;
  effectiveUntil?: string | null;
  reason: string;
  scope?: "organization" | "employee";
  userId?: string | null;
  /** Explicit acknowledgement required when the change touches today or earlier dates. */
  confirmRetroactive?: boolean;
};

function normalizeInput(input: ShiftPolicyChangeInput): ShiftPolicyChangeInput {
  if (!input) throw new Error("Shift policy details are required.");
  return {
    shiftStart: String(input.shiftStart ?? "").trim(),
    shiftEnd: String(input.shiftEnd ?? "").trim(),
    effectiveFrom: String(input.effectiveFrom ?? "").trim(),
    effectiveUntil: input.effectiveUntil ? String(input.effectiveUntil).trim() : null,
    reason: String(input.reason ?? "").trim(),
    scope: input.scope === "employee" ? "employee" : "organization",
    userId: input.scope === "employee" ? (input.userId ?? null) : null,
    confirmRetroactive: input.confirmRetroactive === true,
  };
}

function toProposal(i: ShiftPolicyChangeInput): ShiftPolicyProposal {
  return {
    scope: i.scope ?? "organization",
    userId: i.userId ?? null,
    shiftStart: i.shiftStart,
    shiftEnd: i.shiftEnd,
    effectiveFrom: i.effectiveFrom,
    effectiveUntil: i.effectiveUntil ?? null,
    reason: i.reason,
  };
}

async function requireShiftPolicyManager(
  supabase: LooseSupabase,
  userId: string,
  scope: "organization" | "employee" = "organization",
) {
  const { loadActor } = await import("./actor.server");
  const actor = await loadActor(supabase as never, userId);
  if (!canManageShiftPolicyScope(scope, actor.roles, actor.permissions)) {
    if (scope === "employee") {
      throw new Error(
        "Forbidden: only Super Admin may create, update, or delete employee-specific shift schedules.",
      );
    }
    throw new Error(
      "Forbidden: only authorized HR, Admin, or Super Admin users may change organization working hours.",
    );
  }
  return actor;
}

/** Finalized 27–26 cycles touched by [from, min(until, today)] — these must never be reclassified. */
async function finalizedCyclesTouched(
  supabase: LooseSupabase,
  from: string,
  until: string | null,
  today: string,
): Promise<string[]> {
  const lastAffected = until && until < today ? until : today;
  if (from > lastAffected) return [];
  const keys = new Set<string>();
  let cursor = from;
  while (cursor <= lastAffected) {
    const cycle = getAttendanceCycleForDate(cursor);
    keys.add(cycle.key);
    const d = new Date(`${cycle.endDate}T00:00:00Z`);
    d.setUTCDate(d.getUTCDate() + 1);
    cursor = d.toISOString().slice(0, 10);
  }
  const { isMissingSchemaResourceError } = await import("./schema-compat.server");
  const { data, error } = await supabase
    .from("attendance_cycle_periods")
    .select("cycle_key, cycle_label, status")
    .in("cycle_key", [...keys]);
  if (error) {
    if (isMissingSchemaResourceError(error)) return [];
    throw error;
  }
  return ((data ?? []) as Array<{ cycle_key: string; cycle_label: string; status: string }>)
    .filter((c) => c.status === "finalized")
    .map((c) => c.cycle_label ?? c.cycle_key);
}

async function buildPreview(supabase: LooseSupabase, input: ShiftPolicyChangeInput) {
  const { loadShiftPolicies } = await import("./shift/shift-policy.server");
  const { loadProfileNames, nameOf } = await import("./profile-names.server");
  const { loadProtectedAccountIds } = await import("./work-type.server");

  if ((input.scope ?? "organization") === "organization" && input.userId) {
    throw new Error("Organization policies cannot name an employee.");
  }

  const today = todayIso();
  const { policies, schemaReady } = await loadShiftPolicies(supabase);
  const proposal = toProposal(input);
  const planned = planShiftPolicyChange(policies, proposal);
  if (!planned.ok) return { ok: false as const, errors: planned.errors, schemaReady };

  const after = applyPlanInMemory(policies, planned.plan);
  if (!hasNoActiveOverlap(after)) {
    return { ok: false as const, errors: ["Plan would create overlapping policies."], schemaReady };
  }

  const isRetroactive = proposal.effectiveFrom <= today;
  const windowEnd = proposal.effectiveUntil && proposal.effectiveUntil < today ? proposal.effectiveUntil : today;

  let impact = computeAttendanceImpact([], policies, after);
  let slotImpact = { entriesEvaluated: 0, stillAligned: 0, needsReview: 0 };
  let attendanceRows: ImpactAttendanceRow[] = [];

  if (isRetroactive && proposal.effectiveFrom <= windowEnd) {
    let q = supabase
      .from("attendance_days")
      .select("id, user_id, work_date, check_in_at, exception_type")
      .gte("work_date", proposal.effectiveFrom)
      .lte("work_date", windowEnd)
      .not("check_in_at", "is", null)
      .limit(5000);
    if (proposal.scope === "employee" && proposal.userId) q = q.eq("user_id", proposal.userId);
    const { data: days, error } = await q;
    if (error) throw error;

    const protectedIds = await loadProtectedAccountIds(supabase as never);
    const rows = ((days ?? []) as Array<Record<string, any>>).filter((d) => !protectedIds.has(String(d["user_id"])));
    const names = await loadProfileNames(supabase as never, [...new Set(rows.map((r) => String(r["user_id"])))]);

    const dayIds = rows.map((r) => String(r["id"]));
    const corrected = new Set<string>();
    if (dayIds.length > 0) {
      const { data: corr } = await supabase
        .from("requests")
        .select("day_id")
        .eq("request_type", "attendance_correction")
        .eq("status", "approved")
        .in("day_id", dayIds.slice(0, 1000));
      for (const c of (corr ?? []) as Array<{ day_id: string | null }>) if (c.day_id) corrected.add(c.day_id);
    }

    attendanceRows = rows.map((r) => ({
      userId: String(r["user_id"]),
      name: nameOf(names, String(r["user_id"])),
      workDate: String(r["work_date"]),
      checkInAt: (r["check_in_at"] as string | null) ?? null,
      exceptionType: (r["exception_type"] as string | null) ?? null,
      hasApprovedCorrection: corrected.has(String(r["id"])),
    }));
    impact = computeAttendanceImpact(attendanceRows, policies, after);

    if (dayIds.length > 0) {
      const { data: entries } = await supabase
        .from("task_entries")
        .select("id, day_id, started_at, ended_at")
        .in("day_id", dayIds.slice(0, 1000))
        .limit(5000);
      const dateByDay = new Map(rows.map((r) => [String(r["id"]), r as Record<string, any>]));
      const grouped = new Map<string, Array<{ started_at: string; ended_at: string }>>();
      for (const e of (entries ?? []) as Array<Record<string, any>>) {
        const d = dateByDay.get(String(e["day_id"]));
        if (!d) continue;
        const key = `${d["user_id"]}|${d["work_date"]}`;
        const list = grouped.get(key) ?? [];
        list.push({ started_at: String(e["started_at"]), ended_at: String(e["ended_at"]) });
        grouped.set(key, list);
      }
      for (const [key, list] of grouped) {
        const [uid, date] = key.split("|") as [string, string];
        const b = resolveShiftPolicy(policies, date, uid);
        const a = resolveShiftPolicy(after, date, uid);
        const res = computeSlotImpact(list, generateDaySlots(b.shiftStart, b.shiftEnd), generateDaySlots(a.shiftStart, a.shiftEnd));
        slotImpact = {
          entriesEvaluated: slotImpact.entriesEvaluated + res.entriesEvaluated,
          stillAligned: slotImpact.stillAligned + res.stillAligned,
          needsReview: slotImpact.needsReview + res.needsReview,
        };
      }
    }
  }

  const finalizedCycles = await finalizedCyclesTouched(
    supabase,
    proposal.effectiveFrom,
    proposal.effectiveUntil,
    today,
  );

  const previousFirst = resolveShiftPolicy(policies, proposal.effectiveFrom, proposal.userId);
  const newFirst = resolveShiftPolicy(after, proposal.effectiveFrom, proposal.userId);

  return {
    ok: true as const,
    schemaReady,
    today,
    isRetroactive,
    requiresConfirmation: isRetroactive,
    previous: toShiftSummary(previousFirst),
    next: toShiftSummary(newFirst),
    plan: planned.plan,
    warnings: planned.warnings,
    impact: { ...impact, changes: impact.changes.slice(0, 200) },
    slotImpact,
    finalizedCycles,
    blockedByFinalizedCycle: finalizedCycles.length > 0,
  };
}

/** Workspace data: current schedule + (managers only) full version history. */
export const getShiftPolicyWorkspace = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .handler(async ({ context }) => {
    const { supabase, userId } = context;
    const { loadActor } = await import("./actor.server");
    const { loadShiftPolicies } = await import("./shift/shift-policy.server");
    const { loadProfileNames, nameOf } = await import("./profile-names.server");
    const { loadProtectedAccountIds } = await import("./work-type.server");

    const actor = await loadActor(supabase, userId);
    const canManage = canManageCompanyCalendar(actor.roles, actor.permissions);
    const canManageEmployeeShifts = canManageEmployeeShiftPolicies(actor.roles);
    const isSuperAdmin = actor.roles.includes("super_admin");
    const today = todayIso();
    const { policies, schemaReady } = await loadShiftPolicies(supabase as unknown as LooseSupabase);

    const resolved = resolveShiftPolicy(policies, today, userId);
    const orgResolved = resolveShiftPolicy(policies, today, null);

    const orgActive = policies.filter(
      (p) => p.scope === "organization" && p.status === "active" && (p.effectiveUntil == null || p.effectiveUntil >= today),
    );

    let history: Array<ShiftPolicy & { createdByName: string | null; employeeName: string | null }> = [];
    if (canManage) {
      const protectedIds = await loadProtectedAccountIds(supabase as never);
      const profileIds = new Set<string>();
      for (const p of policies) {
        if (p.createdBy) profileIds.add(p.createdBy);
        if (p.scope === "employee" && p.userId) profileIds.add(p.userId);
      }
      const names = await loadProfileNames(supabase, [...profileIds]);
      history = [...policies]
        .filter((p) => isSuperAdmin || !(p.scope === "employee" && p.userId && protectedIds.has(p.userId)))
        .sort((a, b) => b.effectiveFrom.localeCompare(a.effectiveFrom) || b.version - a.version)
        .map((p) => {
          const visibleCreatedBy = redactActorIdForViewer(p.createdBy, protectedIds, isSuperAdmin);
          const visibleUserId =
            p.scope === "employee"
              ? redactActorIdForViewer(p.userId, protectedIds, isSuperAdmin)
              : p.userId;
          return {
            ...p,
            createdBy: visibleCreatedBy,
            userId: visibleUserId,
            createdByName: visibleCreatedBy
              ? redactActorNameForViewer(
                  visibleCreatedBy,
                  nameOf(names, visibleCreatedBy),
                  protectedIds,
                  isSuperAdmin,
                  null,
                )
              : null,
            employeeName:
              p.scope === "employee" && visibleUserId
                ? redactActorNameForViewer(
                    visibleUserId,
                    nameOf(names, visibleUserId),
                    protectedIds,
                    isSuperAdmin,
                    null,
                  )
                : null,
          };
        });
    }

    return {
      today,
      schemaReady,
      canManage,
      canManageEmployeeShifts,
      isFounderReadOnly: actor.roles.includes("founder") && !canManage,
      current: toShiftSummary(orgResolved),
      mine: toShiftSummary(resolved),
      upcoming: orgActive
        .filter((p) => p.effectiveFrom > today)
        .map((p) => ({ id: p.id, shiftStart: p.shiftStart, shiftEnd: p.shiftEnd, effectiveFrom: p.effectiveFrom, effectiveUntil: p.effectiveUntil })),
      history,
    };
  });

/** Dry-run: returns the plan and impact preview. Writes nothing. */
export const previewShiftPolicyChange = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .validator((input: ShiftPolicyChangeInput) => normalizeInput(input))
  .handler(async ({ data, context }) => {
    await requireShiftPolicyManager(
      context.supabase as unknown as LooseSupabase,
      context.userId,
      data.scope ?? "organization",
    );
    return buildPreview(context.supabase as unknown as LooseSupabase, data);
  });

async function applyChange(
  supabase: LooseSupabase,
  userId: string,
  data: ShiftPolicyChangeInput,
  auditAction: string,
  extraDetail: Record<string, unknown> = {},
) {
  const { writeAudit } = await import("./audit.server");
  if ((data.scope ?? "organization") === "organization" && data.userId) {
    throw new Error("Organization policies cannot name an employee.");
  }
  const preview = await buildPreview(supabase, data);
  if (!preview.ok) throw new Error(preview.errors.join(" "));
  if (!preview.schemaReady) {
    throw new Error("Shift policy storage is not available yet. Apply the shift-policy database migration first.");
  }
  if (preview.blockedByFinalizedCycle) {
    throw new Error(
      `This change reaches finalized attendance cycle(s): ${preview.finalizedCycles.join(", ")}. Finalized payroll periods are never reclassified. Choose an effective date after the finalized period, or reopen the cycle first.`,
    );
  }
  if (preview.requiresConfirmation && !data.confirmRetroactive) {
    throw new Error(
      "This change applies to today or earlier dates and re-derives arrival classifications. Review the impact preview and confirm explicitly.",
    );
  }

  const plan = preview.plan;
  const { data: result, error } = await supabase.rpc("apply_shift_policy_change", {
    p_scope: data.scope ?? "organization",
    p_user_id: data.userId ?? null,
    p_expected_max_version: plan.expectedMaxVersion,
    p_truncations: plan.truncations,
    p_revocations: plan.revocations,
    p_inserts: plan.inserts,
  });
  if (error) {
    const msg = String((error as { message?: string }).message ?? error);
    if (msg.includes("shift_policy_concurrent_modification")) {
      throw new Error("Another HR user changed the working hours just now. Reload and review before saving again.");
    }
    if (msg.includes("shift_policy_overlap")) {
      throw new Error("The new timing overlaps an existing policy. Reload and try again.");
    }
    if (msg.includes("employee-specific") || msg.includes("only Super Admin")) {
      throw new Error("Forbidden: only Super Admin may create, update, or delete employee-specific shift schedules.");
    }
    if (msg.includes("forbidden")) {
      throw new Error("Forbidden: only HR, Admin, or Super Admin may change working hours.");
    }
    throw error;
  }

  await writeAudit(supabase as never, {
    actorId: userId,
    action: auditAction,
    entityType: "shift_policy",
    entityId: (result as { newIds?: string[] } | null)?.newIds?.[0] ?? null,
    detail: {
      scope: data.scope ?? "organization",
      employee_id: data.userId ?? null,
      old_start: preview.previous.shiftStart,
      old_end: preview.previous.shiftEnd,
      new_start: data.shiftStart,
      new_end: data.shiftEnd,
      effective_from: data.effectiveFrom,
      effective_until: data.effectiveUntil ?? null,
      reason: data.reason,
      retroactive: preview.isRetroactive,
      confirmed_retroactive: data.confirmRetroactive === true,
      impact: {
        employees: preview.impact.affectedEmployees,
        on_time_to_late: preview.impact.onTimeToLate,
        late_to_on_time: preview.impact.lateToOnTime,
        annotation_entries_needing_review: preview.slotImpact.needsReview,
      },
      truncated_policy_ids: plan.truncations.map((t) => t.id),
      revoked_policy_ids: plan.revocations,
      ...extraDetail,
    },
  });

  return { ok: true as const, newIds: (result as { newIds?: string[] } | null)?.newIds ?? [], impact: preview.impact };
}

/** Creates a new effective-dated version. Server recomputes the plan; the client plan is never trusted. */
export const saveShiftPolicy = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .validator((input: ShiftPolicyChangeInput) => normalizeInput(input))
  .handler(async ({ data, context }) => {
    const supabase = context.supabase as unknown as LooseSupabase;
    await requireShiftPolicyManager(supabase, context.userId, data.scope ?? "organization");
    return applyChange(supabase, context.userId, data, "shift_policy.changed");
  });

/** Re-applies an earlier policy's timings as a NEW version from `effectiveFrom` onwards. Past dates untouched. */
export const restorePreviousShiftPolicy = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .validator(
    (input: { policyId: string; effectiveFrom: string; reason: string; confirmRetroactive?: boolean }) => {
      if (!input?.policyId) throw new Error("Choose the policy version to restore.");
      if (!isValidIsoDate(input.effectiveFrom ?? "")) throw new Error("A valid effective date is required.");
      return {
        policyId: input.policyId,
        effectiveFrom: input.effectiveFrom,
        reason: String(input.reason ?? "").trim(),
        confirmRetroactive: input.confirmRetroactive === true,
      };
    },
  )
  .handler(async ({ data, context }) => {
    const supabase = context.supabase as unknown as LooseSupabase;
    await requireShiftPolicyManager(supabase, context.userId, "organization");
    const { loadShiftPolicies } = await import("./shift/shift-policy.server");
    const { policies } = await loadShiftPolicies(supabase);
    const source = policies.find((p) => p.id === data.policyId);
    if (!source) throw new Error("That policy version no longer exists.");
    if (source.scope === "employee") {
      await requireShiftPolicyManager(supabase, context.userId, "employee");
    }
    return applyChange(
      supabase,
      context.userId,
      {
        shiftStart: source.shiftStart,
        shiftEnd: source.shiftEnd,
        effectiveFrom: data.effectiveFrom,
        effectiveUntil: null,
        reason: data.reason,
        scope: source.scope,
        userId: source.userId,
        confirmRetroactive: data.confirmRetroactive,
      },
      "shift_policy.restored",
      { restored_from_policy_id: source.id, restored_from_version: source.version },
    );
  });
