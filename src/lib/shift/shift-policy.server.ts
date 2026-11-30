/**
 * Server-side loading of effective-dated shift policies. The ONLY place policy rows are read,
 * so attendance monitoring, My Day, reports, exports and annotation logging all resolve the
 * same data through `resolveShiftPolicy`.
 */
import {
  BASELINE_POLICY,
  minutesToHm,
  parseTimeToMinutes,
  resolveShiftPolicy,
  toShiftSummary,
  type ShiftPolicy,
  type ShiftSummary,
} from "./shift-policy";

type LooseSupabase = { from: (table: string) => any };

function hm(value: unknown, fallback: string): string {
  try {
    return minutesToHm(parseTimeToMinutes(String(value ?? fallback).slice(0, 8)));
  } catch {
    return fallback;
  }
}

export function mapShiftPolicyRow(r: Record<string, unknown>): ShiftPolicy {
  return {
    id: String(r["id"]),
    scope: r["scope"] === "employee" ? "employee" : "organization",
    userId: (r["user_id"] as string | null) ?? null,
    shiftStart: hm(r["shift_start"], "10:00"),
    shiftEnd: hm(r["shift_end"], "18:00"),
    effectiveFrom: String(r["effective_from"]),
    effectiveUntil: (r["effective_until"] as string | null) ?? null,
    status: r["status"] === "revoked" ? "revoked" : "active",
    reason: (r["reason"] as string | null) ?? null,
    version: Number(r["version"] ?? 1),
    createdBy: (r["created_by"] as string | null) ?? null,
    createdAt: (r["created_at"] as string | null) ?? null,
    previousShiftStart: r["previous_shift_start"] ? hm(r["previous_shift_start"], "10:00") : null,
    previousShiftEnd: r["previous_shift_end"] ? hm(r["previous_shift_end"], "18:00") : null,
  };
}

/**
 * Loads every policy row. Before the migration is applied the table is missing; we then
 * fall back to the baseline 10:00–18:00 behaviour (identical to the previous hardcoded rule).
 */
export async function loadShiftPolicies(
  supabase: LooseSupabase,
): Promise<{ policies: ShiftPolicy[]; schemaReady: boolean }> {
  const { isMissingSchemaResourceError } = await import("../schema-compat.server");
  const { data, error } = await supabase
    .from("shift_policies")
    .select("*")
    .order("effective_from", { ascending: true })
    .order("version", { ascending: true })
    .limit(2000);
  if (error) {
    if (isMissingSchemaResourceError(error)) return { policies: [], schemaReady: false };
    throw error;
  }
  return { policies: ((data ?? []) as Record<string, unknown>[]).map(mapShiftPolicyRow), schemaReady: true };
}

/** Resolves + serialises the shift for a user/date. */
export function shiftSummaryFor(
  policies: readonly ShiftPolicy[],
  workDate: string,
  userId?: string | null,
): ShiftSummary {
  return toShiftSummary(resolveShiftPolicy(policies, workDate, userId));
}

export { BASELINE_POLICY };
