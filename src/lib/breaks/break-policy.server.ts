/**
 * Server-side loading & resolution of effective-dated break policies.
 * Mirrors `shift-policy.server.ts`:
 *  - Before `break_policies` migration is applied (`schemaReady === false`), safely falls back
 *    to `BASELINE_BREAK_POLICIES` matching previous behavior.
 *  - Once `schemaReady === true`, 0 active enabled rows means ZERO scheduled breaks.
 */

import { minutesToHm, parseTimeToMinutes } from "../shift/shift-policy";
import {
  BASELINE_BREAK_POLICIES,
  resolveApplicableBreakPolicies,
  type BreakPolicy,
  type BreakPolicyCategory,
  type BreakPolicyScope,
  type ResolvedScheduledBreak,
} from "./break-policy";

type LooseSupabase = { from: (table: string) => any };

function hm(value: unknown, fallback: string): string {
  try {
    return minutesToHm(parseTimeToMinutes(String(value ?? fallback).slice(0, 8)));
  } catch {
    return fallback;
  }
}

function normalizeScope(value: unknown): BreakPolicyScope {
  if (value === "department" || value === "work_type" || value === "employee") return value;
  return "organization";
}

function normalizeCategory(value: unknown): BreakPolicyCategory {
  if (value === "lunch" || value === "short_break") return value;
  return "other";
}

export function mapBreakPolicyRow(r: Record<string, unknown>): BreakPolicy {
  const startTime = hm(r["start_time"], "13:30");
  const endTime = hm(r["end_time"], "14:30");
  const computedDuration = Math.max(1, parseTimeToMinutes(endTime) - parseTimeToMinutes(startTime));
  return {
    id: String(r["id"]),
    seriesId: String(r["series_id"] ?? r["id"]),
    scope: normalizeScope(r["scope"]),
    departmentId: (r["department_id"] as string | null) ?? null,
    workType: (r["work_type"] as string | null) ?? null,
    userId: (r["user_id"] as string | null) ?? null,
    name: String(r["name"] ?? "Scheduled Break"),
    category: normalizeCategory(r["category"]),
    startTime,
    endTime,
    durationMinutes: Number(r["duration_minutes"] ?? computedDuration),
    effectiveFrom: String(r["effective_from"]),
    effectiveUntil: (r["effective_until"] as string | null) ?? null,
    enabled: r["enabled"] !== false,
    autoStart: r["auto_start"] !== false,
    manualReturnConfirmation: r["manual_return_confirmation"] !== false,
    alertEnabled: r["alert_enabled"] !== false,
    alertRepeatSeconds: Number(r["alert_repeat_seconds"] ?? 30),
    status: r["status"] === "revoked" ? "revoked" : "active",
    version: Number(r["version"] ?? 1),
    supersedesId: (r["supersedes_id"] as string | null) ?? null,
    reason: (r["reason"] as string | null) ?? null,
    notes: (r["notes"] as string | null) ?? null,
    createdBy: (r["created_by"] as string | null) ?? null,
    createdAt: (r["created_at"] as string | null) ?? null,
    updatedAt: (r["updated_at"] as string | null) ?? null,
  };
}

export async function loadBreakPolicies(
  supabase: LooseSupabase,
): Promise<{ policies: BreakPolicy[]; schemaReady: boolean }> {
  const { isMissingSchemaResourceError } = await import("../schema-compat.server");
  const { data, error } = await supabase
    .from("break_policies")
    .select("*")
    .order("effective_from", { ascending: true })
    .order("start_time", { ascending: true })
    .order("version", { ascending: true })
    .limit(2000);

  if (error) {
    if (isMissingSchemaResourceError(error)) {
      return { policies: BASELINE_BREAK_POLICIES, schemaReady: false };
    }
    throw error;
  }

  return {
    policies: ((data ?? []) as Record<string, unknown>[]).map(mapBreakPolicyRow),
    schemaReady: true,
  };
}

export async function loadResolvedBreaksForEmployee(
  supabase: LooseSupabase,
  userId: string,
  workDate: string,
  policiesPreloaded?: BreakPolicy[],
): Promise<{ scheduledBreaks: ResolvedScheduledBreak[]; schemaReady: boolean }> {
  let policies = policiesPreloaded;
  let schemaReady = true;
  if (!policies) {
    const loaded = await loadBreakPolicies(supabase);
    policies = loaded.policies;
    schemaReady = loaded.schemaReady;
  }

  let departmentId: string | null = null;
  let workType: string | null = null;
  const needsProfileAttrs = policies.some(
    (p) => p.status === "active" && (p.scope === "department" || p.scope === "work_type"),
  );
  if (needsProfileAttrs) {
    const { data: prof } = await supabase
      .from("profiles")
      .select("department_id, work_type")
      .eq("id", userId)
      .maybeSingle();
    departmentId = (prof?.department_id as string | null) ?? null;
    workType = (prof?.work_type as string | null) ?? null;
  }

  return {
    scheduledBreaks: resolveApplicableBreakPolicies(policies, workDate, {
      userId,
      departmentId,
      workType,
    }),
    schemaReady,
  };
}

export const resolveBreaksForEmployee = loadResolvedBreaksForEmployee;
