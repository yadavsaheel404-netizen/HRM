/**
 * Server functions for managing Effective-Dated Dynamic Scheduled Break Policies.
 * Accessible for writes ONLY to authorized HR, Admin, and Super Admin users
 * (`canManageCompanyCalendar`). Founder, Manager, Lead, and Employee cannot mutate.
 */

import { createServerFn } from "@tanstack/react-start";
import { requireSupabaseAuth } from "@/integrations/supabase/auth-middleware";
import { canManageCompanyCalendar } from "./permissions";
import {
  redactActorIdForViewer,
  redactActorNameForViewer,
} from "./privacy/super-admin-anonymity";
import { todayIso } from "./timezone";
import {
  computeMiddayBreakImpact,
  planBreakPolicyRemoval,
  planBreakPolicyUpsert,
  resolveApplicableBreakPolicies,
  validateBreakPolicyProposal,
  type BreakPolicyCategory,
  type BreakPolicyProposal,
  type BreakPolicyScope,
} from "./breaks/break-policy";

type LooseSupabase = { from: (table: string) => any; rpc: (fn: string, args: unknown) => any };

async function requireBreakPolicyManager(supabase: LooseSupabase, userId: string) {
  const { loadActor } = await import("./actor.server");
  const actor = await loadActor(supabase as never, userId);
  if (!canManageCompanyCalendar(actor.roles, actor.permissions)) {
    throw new Error(
      "Forbidden: only authorized HR, Admin, or Super Admin users may configure scheduled breaks.",
    );
  }
  return actor;
}

export type BreakPolicySaveInput = {
  seriesId?: string | null;
  scope?: BreakPolicyScope;
  departmentId?: string | null;
  workType?: string | null;
  userId?: string | null;
  name: string;
  category: BreakPolicyCategory;
  startTime: string;
  endTime: string;
  effectiveFrom: string;
  effectiveUntil?: string | null;
  enabled?: boolean;
  autoStart?: boolean;
  manualReturnConfirmation?: boolean;
  alertEnabled?: boolean;
  alertRepeatSeconds?: number;
  reason?: string | null;
  notes?: string | null;
  confirmSameDay?: boolean;
};

function normalizeProposal(input: BreakPolicySaveInput): BreakPolicyProposal {
  const scope: BreakPolicyScope =
    input?.scope === "department" || input?.scope === "work_type" || input?.scope === "employee"
      ? input.scope
      : "organization";
  return {
    seriesId: input?.seriesId ? String(input.seriesId).trim() : null,
    scope,
    departmentId: scope === "department" ? (input.departmentId ?? null) : null,
    workType: scope === "work_type" ? (input.workType ?? null) : null,
    userId: scope === "employee" ? (input.userId ?? null) : null,
    name: String(input?.name ?? "").trim(),
    category: (input?.category ?? "short_break") as BreakPolicyCategory,
    startTime: String(input?.startTime ?? "").trim(),
    endTime: String(input?.endTime ?? "").trim(),
    effectiveFrom: String(input?.effectiveFrom ?? "").trim(),
    effectiveUntil: input?.effectiveUntil ? String(input.effectiveUntil).trim() : null,
    enabled: input?.enabled !== false,
    autoStart: input?.autoStart !== false,
    manualReturnConfirmation: input?.manualReturnConfirmation !== false,
    alertEnabled: input?.alertEnabled !== false,
    alertRepeatSeconds: Number(input?.alertRepeatSeconds ?? 30),
    reason: input?.reason ? String(input.reason).trim() : null,
    notes: input?.notes ? String(input.notes).trim() : null,
  };
}

async function loadTodayBreakStats(today: string) {
  const { supabaseAdmin } = await import("@/integrations/supabase/client.server");
  const admin = supabaseAdmin as any;
  const [{ data: days }, { data: openLogs }, { data: completedLogs }] = await Promise.all([
    admin
      .from("attendance_days")
      .select("id")
      .eq("work_date", today)
      .not("check_in_at", "is", null)
      .is("check_out_at", null),
    admin
      .from("break_logs")
      .select("id, category, break_policy_series_id")
      .is("ended_at", null),
    admin
      .from("break_logs")
      .select("id, day_id, attendance_days!inner(work_date)")
      .eq("attendance_days.work_date", today)
      .not("ended_at", "is", null),
  ]);

  return {
    checkedInTodayCount: (days ?? []).length,
    activeBreakLogs: ((openLogs ?? []) as any[]).map((b) => ({
      breakPolicySeriesId: b.break_policy_series_id ?? null,
      category: b.category ?? null,
    })),
    completedBreakLogsTodayCount: (completedLogs ?? []).length,
  };
}

export const getBreakPolicyWorkspace = createServerFn({ method: "GET" })
  .middleware([requireSupabaseAuth])
  .handler(async ({ context }) => {
    const { supabase, userId } = context;
    const { loadActor } = await import("./actor.server");
    const { loadBreakPolicies } = await import("./breaks/break-policy.server");
    const { loadShiftPolicies, shiftSummaryFor } = await import("./shift/shift-policy.server");
    const { loadProfileNames, nameOf } = await import("./profile-names.server");
    const { loadProtectedAccountIds } = await import("./work-type.server");

    const actor = await loadActor(supabase, userId);
    const canManage = canManageCompanyCalendar(actor.roles, actor.permissions);
    const isSuperAdmin = actor.roles.includes("super_admin");
    const today = todayIso();

    const [{ policies, schemaReady }, { policies: shiftPolicies }, protectedIds] =
      await Promise.all([
        loadBreakPolicies(supabase as never),
        loadShiftPolicies(supabase as never),
        loadProtectedAccountIds(supabase),
      ]);

    const creatorIds = Array.from(
      new Set(policies.map((p) => p.createdBy).filter(Boolean) as string[]),
    );
    const names = creatorIds.length > 0 ? await loadProfileNames(supabase, creatorIds) : new Map();

    const decorated = policies
      .filter((p) => isSuperAdmin || !(p.scope === "employee" && p.userId && protectedIds.has(p.userId)))
      .map((p) => {
        const visibleCreatedBy = redactActorIdForViewer(p.createdBy, protectedIds, isSuperAdmin);
        const visibleCreatedByName = visibleCreatedBy
          ? redactActorNameForViewer(
              visibleCreatedBy,
              nameOf(names, visibleCreatedBy),
              protectedIds,
              isSuperAdmin,
              null,
            )
          : p.createdBy
            ? null
            : "System";
        return {
          ...p,
          createdBy: visibleCreatedBy,
          userId: redactActorIdForViewer(p.userId, protectedIds, isSuperAdmin),
          createdByName: visibleCreatedByName,
        };
      });

    const activeOrgBreaksToday = resolveApplicableBreakPolicies(decorated, today);

    const activePolicies = decorated
      .filter((p) => p.status === "active" && (p.effectiveUntil == null || p.effectiveUntil >= today))
      .sort((a, b) => a.startTime.localeCompare(b.startTime) || a.effectiveFrom.localeCompare(b.effectiveFrom));

    const history = [...decorated].sort((a, b) => b.version - a.version);
    const activeShift = shiftSummaryFor(shiftPolicies, today, null);

    return {
      schemaReady,
      canManage,
      today,
      activeShift,
      activeBreaksToday: activeOrgBreaksToday,
      activePolicies,
      history,
    };
  });

export const previewBreakPolicyChange = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .validator(
    (input: {
      mode: "upsert" | "delete" | "toggle";
      proposal?: BreakPolicySaveInput;
      seriesId?: string;
      enabled?: boolean;
      effectiveFrom?: string;
    }) => input,
  )
  .handler(async ({ data, context }) => {
    const { supabase, userId } = context;
    await requireBreakPolicyManager(supabase as never, userId);

    const { loadBreakPolicies } = await import("./breaks/break-policy.server");
    const { loadShiftPolicies, shiftSummaryFor } = await import("./shift/shift-policy.server");
    const today = todayIso();
    const [{ policies, schemaReady }, { policies: shiftPolicies }, stats] = await Promise.all([
      loadBreakPolicies(supabase as never),
      loadShiftPolicies(supabase as never),
      loadTodayBreakStats(today),
    ]);

    const activeShift = shiftSummaryFor(shiftPolicies, today, null);

    if (data.mode === "delete") {
      if (!data.seriesId) throw new Error("Break policy series ID is required.");
      const eff = data.effectiveFrom || today;
      const plan = planBreakPolicyRemoval(policies, data.seriesId, eff, today);
      const impact = computeMiddayBreakImpact({
        existingPolicies: policies,
        plan,
        today,
        ...stats,
      });
      return { schemaReady, ok: true, errors: [] as string[], warnings: impact.warnings, impact };
    }

    if (data.mode === "toggle") {
      if (!data.seriesId) throw new Error("Break policy series ID is required.");
      const latest = policies
        .filter((p) => p.status === "active" && p.seriesId === data.seriesId)
        .sort((a, b) => b.version - a.version)[0];
      if (!latest) throw new Error("Break policy not found.");
      const proposal: BreakPolicyProposal = {
        seriesId: latest.seriesId,
        scope: latest.scope,
        departmentId: latest.departmentId,
        workType: latest.workType,
        userId: latest.userId,
        name: latest.name,
        category: latest.category,
        startTime: latest.startTime,
        endTime: latest.endTime,
        effectiveFrom: data.effectiveFrom || today,
        effectiveUntil: latest.effectiveUntil,
        enabled: Boolean(data.enabled),
        autoStart: latest.autoStart,
        manualReturnConfirmation: latest.manualReturnConfirmation,
        alertEnabled: latest.alertEnabled,
        alertRepeatSeconds: latest.alertRepeatSeconds,
        reason: data.enabled ? "Enabled scheduled break" : "Disabled scheduled break",
        notes: latest.notes,
      };
      const validation = validateBreakPolicyProposal(proposal, policies, {
        shiftStart: activeShift.shiftStart,
        shiftEnd: activeShift.shiftEnd,
        today,
      });
      if (!validation.ok) {
        return { schemaReady, ok: false, errors: validation.errors, warnings: validation.warnings, impact: null };
      }
      const plan = planBreakPolicyUpsert(policies, proposal, today);
      const impact = computeMiddayBreakImpact({
        existingPolicies: policies,
        plan,
        today,
        ...stats,
      });
      return {
        schemaReady,
        ok: true,
        errors: [] as string[],
        warnings: [...validation.warnings, ...impact.warnings],
        impact,
      };
    }

    if (!data.proposal) throw new Error("Break policy details are required.");
    const proposal = normalizeProposal(data.proposal);
    const validation = validateBreakPolicyProposal(proposal, policies, {
      shiftStart: activeShift.shiftStart,
      shiftEnd: activeShift.shiftEnd,
      today,
    });
    if (!validation.ok) {
      return { schemaReady, ok: false, errors: validation.errors, warnings: validation.warnings, impact: null };
    }

    const plan = planBreakPolicyUpsert(policies, proposal, today);
    const impact = computeMiddayBreakImpact({
      existingPolicies: policies,
      plan,
      today,
      ...stats,
    });
    return {
      schemaReady,
      ok: true,
      errors: [] as string[],
      warnings: [...validation.warnings, ...impact.warnings],
      impact,
    };
  });

export const saveBreakPolicy = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .validator((input: BreakPolicySaveInput) => input)
  .handler(async ({ data, context }) => {
    const { supabase, userId } = context;
    await requireBreakPolicyManager(supabase as never, userId);

    const { loadBreakPolicies } = await import("./breaks/break-policy.server");
    const { loadShiftPolicies, shiftSummaryFor } = await import("./shift/shift-policy.server");
    const { writeAudit } = await import("./audit.server");

    const today = todayIso();
    const [{ policies, schemaReady }, { policies: shiftPolicies }] = await Promise.all([
      loadBreakPolicies(supabase as never),
      loadShiftPolicies(supabase as never),
    ]);

    if (!schemaReady) {
      throw new Error(
        "Dynamic break policies require database migration 20261201130000_effective_dated_break_policies.sql to be applied.",
      );
    }

    const proposal = normalizeProposal(data);
    const activeShift = shiftSummaryFor(shiftPolicies, today, null);
    const validation = validateBreakPolicyProposal(proposal, policies, {
      shiftStart: activeShift.shiftStart,
      shiftEnd: activeShift.shiftEnd,
      today,
    });
    if (!validation.ok) {
      throw new Error(validation.errors[0]);
    }

    const plan = planBreakPolicyUpsert(policies, proposal, today);
    if (plan.touchesTodayOrPast && !data.confirmSameDay) {
      throw new Error(
        "This change takes effect today or earlier. Review the impact preview and confirm before applying.",
      );
    }

    const { data: rpcRes, error } = await (supabase as any).rpc("apply_break_policy_change", {
      p_scope: plan.scope,
      p_department_id: plan.departmentId,
      p_work_type: plan.workType,
      p_user_id: plan.userId,
      p_expected_max_version: plan.expectedMaxVersion,
      p_truncations: plan.truncations,
      p_revocations: plan.revocations,
      p_inserts: plan.inserts,
    });

    if (error) throw new Error(error.message || "Failed to save scheduled break policy.");

    await writeAudit(supabase, {
      actorId: userId,
      action: proposal.seriesId ? "break_policy.updated" : "break_policy.created",
      entityType: "break_policies",
      entityId: (rpcRes?.newIds?.[0] as string) ?? proposal.seriesId ?? null,
      detail: {
        name: proposal.name,
        category: proposal.category,
        startTime: proposal.startTime,
        endTime: proposal.endTime,
        effectiveFrom: proposal.effectiveFrom,
        effectiveUntil: proposal.effectiveUntil ?? null,
        enabled: proposal.enabled,
        autoStart: proposal.autoStart,
        reason: proposal.reason ?? null,
      },
    });

    return { ok: true as const, result: rpcRes };
  });

export const toggleBreakPolicyEnabled = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .validator(
    (input: {
      seriesId: string;
      enabled: boolean;
      effectiveFrom?: string;
      reason?: string;
      confirmSameDay?: boolean;
    }) => {
      if (!input?.seriesId) throw new Error("Break policy series ID is required.");
      return input;
    },
  )
  .handler(async ({ data, context }) => {
    const { supabase, userId } = context;
    await requireBreakPolicyManager(supabase as never, userId);

    const { loadBreakPolicies } = await import("./breaks/break-policy.server");
    const { writeAudit } = await import("./audit.server");
    const today = todayIso();

    const { policies, schemaReady } = await loadBreakPolicies(supabase as never);
    if (!schemaReady) {
      throw new Error(
        "Dynamic break policies require database migration 20261201130000_effective_dated_break_policies.sql to be applied.",
      );
    }

    const latest = policies
      .filter((p) => p.status === "active" && p.seriesId === data.seriesId)
      .sort((a, b) => b.version - a.version)[0];
    if (!latest) throw new Error("Scheduled break policy not found.");

    const effectiveFrom = data.effectiveFrom || today;
    const proposal: BreakPolicyProposal = {
      seriesId: latest.seriesId,
      scope: latest.scope,
      departmentId: latest.departmentId,
      workType: latest.workType,
      userId: latest.userId,
      name: latest.name,
      category: latest.category,
      startTime: latest.startTime,
      endTime: latest.endTime,
      effectiveFrom,
      effectiveUntil: latest.effectiveUntil,
      enabled: Boolean(data.enabled),
      autoStart: latest.autoStart,
      manualReturnConfirmation: latest.manualReturnConfirmation,
      alertEnabled: latest.alertEnabled,
      alertRepeatSeconds: latest.alertRepeatSeconds,
      reason: data.reason?.trim() || (data.enabled ? "Enabled scheduled break" : "Disabled scheduled break"),
      notes: latest.notes,
    };

    const validation = validateBreakPolicyProposal(proposal, policies, { today });
    if (!validation.ok) throw new Error(validation.errors[0]);

    const plan = planBreakPolicyUpsert(policies, proposal, today);
    if (plan.touchesTodayOrPast && !data.confirmSameDay) {
      throw new Error("Confirm same-day break schedule change before applying.");
    }

    const { data: rpcRes, error } = await (supabase as any).rpc("apply_break_policy_change", {
      p_scope: plan.scope,
      p_department_id: plan.departmentId,
      p_work_type: plan.workType,
      p_user_id: plan.userId,
      p_expected_max_version: plan.expectedMaxVersion,
      p_truncations: plan.truncations,
      p_revocations: plan.revocations,
      p_inserts: plan.inserts,
    });
    if (error) throw new Error(error.message || "Failed to update break policy status.");

    await writeAudit(supabase, {
      actorId: userId,
      action: data.enabled ? "break_policy.enabled" : "break_policy.disabled",
      entityType: "break_policies",
      entityId: latest.id,
      detail: {
        seriesId: latest.seriesId,
        name: latest.name,
        enabled: Boolean(data.enabled),
        effectiveFrom,
      },
    });

    return { ok: true as const, result: rpcRes };
  });

export const deleteBreakPolicy = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .validator(
    (input: {
      seriesId: string;
      effectiveFrom?: string;
      reason?: string;
      confirmSameDay?: boolean;
    }) => {
      if (!input?.seriesId) throw new Error("Break policy series ID is required.");
      return input;
    },
  )
  .handler(async ({ data, context }) => {
    const { supabase, userId } = context;
    await requireBreakPolicyManager(supabase as never, userId);

    const { loadBreakPolicies } = await import("./breaks/break-policy.server");
    const { writeAudit } = await import("./audit.server");
    const today = todayIso();

    const { policies, schemaReady } = await loadBreakPolicies(supabase as never);
    if (!schemaReady) {
      throw new Error(
        "Dynamic break policies require database migration 20261201130000_effective_dated_break_policies.sql to be applied.",
      );
    }

    const latest = policies
      .filter((p) => p.status === "active" && p.seriesId === data.seriesId)
      .sort((a, b) => b.version - a.version)[0];
    if (!latest) throw new Error("Scheduled break policy not found.");

    const effectiveFrom = data.effectiveFrom || today;
    const plan = planBreakPolicyRemoval(policies, data.seriesId, effectiveFrom, today);
    if (plan.touchesTodayOrPast && !data.confirmSameDay) {
      throw new Error("Confirm same-day scheduled break removal before applying.");
    }

    const { data: rpcRes, error } = await (supabase as any).rpc("apply_break_policy_change", {
      p_scope: plan.scope,
      p_department_id: plan.departmentId,
      p_work_type: plan.workType,
      p_user_id: plan.userId,
      p_expected_max_version: plan.expectedMaxVersion,
      p_truncations: plan.truncations,
      p_revocations: plan.revocations,
      p_inserts: plan.inserts,
    });
    if (error) throw new Error(error.message || "Failed to delete scheduled break policy.");

    await writeAudit(supabase, {
      actorId: userId,
      action: "break_policy.removed",
      entityType: "break_policies",
      entityId: latest.id,
      detail: {
        seriesId: latest.seriesId,
        name: latest.name,
        effectiveFrom,
        reason: data.reason?.trim() || null,
      },
    });

    return { ok: true as const, result: rpcRes };
  });
