/**
 * Server-only safe query helpers for extended half-day request columns and
 * attendance work-mode segments. Works seamlessly both BEFORE and AFTER
 * `20261202100000_half_day_leave_and_wfh_requests.sql` is deployed.
 */

import type { SupabaseClient } from "@supabase/supabase-js";
import type { Database } from "@/integrations/supabase/types";
import { isMissingSchemaResourceError } from "@/lib/schema-compat.server";
import {
  normalizeDurationType,
  normalizeHalfDaySession,
  type HalfDaySession,
  type RequestDurationType,
} from "./half-day";

import {
  normalizeWithdrawalStatus,
  type WithdrawalReviewStatus,
} from "./request-withdrawal";

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type LooseClient = SupabaseClient<any>;

export const BASE_REQUEST_SELECT =
  "id, user_id, request_type, start_date, end_date, reason, day_id, requested_check_in, requested_check_out, status, routing_reason, submitted_at, decided_at, created_at";

export const EXTENDED_REQUEST_SELECT =
  `${BASE_REQUEST_SELECT}, duration_type, half_day_session, session_start_time, session_end_time, effective_shift_start, effective_shift_end`;

export const WITHDRAWAL_REQUEST_SELECT =
  `${EXTENDED_REQUEST_SELECT}, withdrawal_status, withdrawal_requested_at, withdrawal_requested_by, withdrawal_reason, withdrawal_reviewed_at, withdrawal_reviewed_by, withdrawal_review_note, withdrawn_at, withdrawn_by, prior_status`;

export type SafeRequestRecord = {
  id: string;
  user_id: string;
  request_type: string;
  start_date: string;
  end_date: string;
  reason: string;
  day_id: string | null;
  requested_check_in: string | null;
  requested_check_out: string | null;
  status: string;
  routing_reason: string | null;
  submitted_at: string;
  decided_at: string | null;
  created_at: string;
  duration_type: RequestDurationType;
  half_day_session: HalfDaySession | null;
  session_start_time: string | null;
  session_end_time: string | null;
  effective_shift_start: string | null;
  effective_shift_end: string | null;
  withdrawal_status: WithdrawalReviewStatus;
  withdrawal_requested_at: string | null;
  withdrawal_requested_by: string | null;
  withdrawal_reason: string | null;
  withdrawal_reviewed_at: string | null;
  withdrawal_reviewed_by: string | null;
  withdrawal_review_note: string | null;
  withdrawn_at: string | null;
  withdrawn_by: string | null;
  prior_status: string | null;
};

export function hydrateRequestRecord(raw: Record<string, unknown>): SafeRequestRecord {
  return {
    id: String(raw["id"]),
    user_id: String(raw["user_id"]),
    request_type: String(raw["request_type"]),
    start_date: String(raw["start_date"]),
    end_date: String(raw["end_date"]),
    reason: String(raw["reason"] ?? ""),
    day_id: (raw["day_id"] as string | null) ?? null,
    requested_check_in: (raw["requested_check_in"] as string | null) ?? null,
    requested_check_out: (raw["requested_check_out"] as string | null) ?? null,
    status: String(raw["status"] ?? "pending"),
    routing_reason: (raw["routing_reason"] as string | null) ?? null,
    submitted_at: String(raw["submitted_at"] ?? raw["created_at"] ?? ""),
    decided_at: (raw["decided_at"] as string | null) ?? null,
    created_at: String(raw["created_at"] ?? ""),
    duration_type: normalizeDurationType(raw["duration_type"]),
    half_day_session: normalizeHalfDaySession(raw["half_day_session"]),
    session_start_time: (raw["session_start_time"] as string | null) ?? null,
    session_end_time: (raw["session_end_time"] as string | null) ?? null,
    effective_shift_start: (raw["effective_shift_start"] as string | null) ?? null,
    effective_shift_end: (raw["effective_shift_end"] as string | null) ?? null,
    withdrawal_status: normalizeWithdrawalStatus(raw["withdrawal_status"]),
    withdrawal_requested_at: (raw["withdrawal_requested_at"] as string | null) ?? null,
    withdrawal_requested_by: (raw["withdrawal_requested_by"] as string | null) ?? null,
    withdrawal_reason: (raw["withdrawal_reason"] as string | null) ?? null,
    withdrawal_reviewed_at: (raw["withdrawal_reviewed_at"] as string | null) ?? null,
    withdrawal_reviewed_by: (raw["withdrawal_reviewed_by"] as string | null) ?? null,
    withdrawal_review_note: (raw["withdrawal_review_note"] as string | null) ?? null,
    withdrawn_at: (raw["withdrawn_at"] as string | null) ?? null,
    withdrawn_by: (raw["withdrawn_by"] as string | null) ?? null,
    prior_status: (raw["prior_status"] as string | null) ?? null,
  };
}

export function parseRequestRowsResponse(
  data: unknown,
  selectTier: string,
): SafeRequestRecord[] {
  if (data == null) return [];
  if (!Array.isArray(data)) {
    throw new Error(
      `Unexpected non-array response while loading requests (${selectTier}).`,
    );
  }
  return data.map((row, index) => {
    if (!row || typeof row !== "object" || Array.isArray(row)) {
      throw new Error(
        `Unexpected request row shape at index ${index} (${selectTier}).`,
      );
    }
    return hydrateRequestRecord(row as Record<string, unknown>);
  });
}

export function parseSingleRequestResponse(
  data: unknown,
  selectTier: string,
): SafeRequestRecord | null {
  if (data == null) return null;
  if (typeof data !== "object" || Array.isArray(data)) {
    throw new Error(
      `Unexpected response shape while loading single request (${selectTier}).`,
    );
  }
  return hydrateRequestRecord(data as Record<string, unknown>);
}

/**
 * Selects multiple rows from `public.requests` using the fullest available column set
 * (withdrawal -> half-day extended -> base), gracefully degrading if a newer
 * migration hasn't run yet. Expects an array response (do NOT pass `.single()` / `.maybeSingle()`).
 */
export async function queryRequestsSafe(
  client: SupabaseClient<Database> | LooseClient,
  applyFilters: (query: any, selectCols: string) => any,
): Promise<{ rows: SafeRequestRecord[]; hasHalfDayColumns: boolean; hasWithdrawalColumns: boolean }> {
  const loose = client as unknown as LooseClient;
  const fullRes = await applyFilters(loose.from("requests"), WITHDRAWAL_REQUEST_SELECT);
  if (!fullRes.error) {
    return {
      rows: parseRequestRowsResponse(fullRes.data, "withdrawal"),
      hasHalfDayColumns: true,
      hasWithdrawalColumns: true,
    };
  }
  if (!isMissingSchemaResourceError(fullRes.error)) {
    throw fullRes.error;
  }

  const extRes = await applyFilters(loose.from("requests"), EXTENDED_REQUEST_SELECT);
  if (!extRes.error) {
    return {
      rows: parseRequestRowsResponse(extRes.data, "extended"),
      hasHalfDayColumns: true,
      hasWithdrawalColumns: false,
    };
  }
  if (!isMissingSchemaResourceError(extRes.error)) {
    throw extRes.error;
  }

  const baseRes = await applyFilters(loose.from("requests"), BASE_REQUEST_SELECT);
  if (baseRes.error) throw baseRes.error;
  return {
    rows: parseRequestRowsResponse(baseRes.data, "base"),
    hasHalfDayColumns: false,
    hasWithdrawalColumns: false,
  };
}

/**
 * Selects a single row from `public.requests` by ID using `.maybeSingle()`,
 * validating the single-object contract and degrading gracefully across schema tiers.
 */
export async function queryRequestByIdSafe(
  client: SupabaseClient<Database> | LooseClient,
  requestId: string,
): Promise<{ row: SafeRequestRecord | null; hasHalfDayColumns: boolean; hasWithdrawalColumns: boolean }> {
  const loose = client as unknown as LooseClient;

  const fullRes = await loose
    .from("requests")
    .select(WITHDRAWAL_REQUEST_SELECT)
    .eq("id", requestId)
    .maybeSingle();
  if (!fullRes.error) {
    return {
      row: parseSingleRequestResponse(fullRes.data, "withdrawal"),
      hasHalfDayColumns: true,
      hasWithdrawalColumns: true,
    };
  }
  if (!isMissingSchemaResourceError(fullRes.error)) {
    throw fullRes.error;
  }

  const extRes = await loose
    .from("requests")
    .select(EXTENDED_REQUEST_SELECT)
    .eq("id", requestId)
    .maybeSingle();
  if (!extRes.error) {
    return {
      row: parseSingleRequestResponse(extRes.data, "extended"),
      hasHalfDayColumns: true,
      hasWithdrawalColumns: false,
    };
  }
  if (!isMissingSchemaResourceError(extRes.error)) {
    throw extRes.error;
  }

  const baseRes = await loose
    .from("requests")
    .select(BASE_REQUEST_SELECT)
    .eq("id", requestId)
    .maybeSingle();
  if (baseRes.error) throw baseRes.error;
  return {
    row: parseSingleRequestResponse(baseRes.data, "base"),
    hasHalfDayColumns: false,
    hasWithdrawalColumns: false,
  };
}

/**
 * Loads an employee's approved leave + wfh requests covering `workDate`.
 */
export async function loadApprovedRequestsForUserDate(
  client: SupabaseClient<Database> | LooseClient,
  userId: string,
  workDate: string,
): Promise<{ rows: SafeRequestRecord[]; hasHalfDayColumns: boolean }> {
  return queryRequestsSafe(client, (table, cols) =>
    table
      .select(cols)
      .eq("user_id", userId)
      .eq("status", "approved")
      .in("request_type", ["leave", "wfh"])
      .lte("start_date", workDate)
      .gte("end_date", workDate),
  );
}
