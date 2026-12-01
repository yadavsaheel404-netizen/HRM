/**
 * The AI School HRM — Effective-Dated Dynamic Break Policy Engine (pure, isomorphic).
 *
 * Single authoritative source for:
 *  - resolving active organizational / scoped scheduled breaks for an employee on a work date
 *    (0, 1, or N breaks — NEVER falling back to hardcoded Lunch/Short Break when configured empty),
 *  - validating non-overlapping time windows & effective date ranges,
 *  - planning versioned, non-destructive edits/toggles/removals (truncating prior versions
 *    before effectiveFrom so historical attendance, break_logs, and payroll remain intact),
 *  - evaluating scheduled break eligibility & manual windows while keeping Personalized Break
 *    completely independent.
 */

import { getIstWallClock } from "./break-management";
import {
  addDaysIsoLocal,
  formatMinutes12,
  isValidIsoDate,
  isValidTimeHm,
  minutesToHm,
  parseTimeToMinutes,
  type ScheduledBreakWindow,
} from "../shift/shift-policy";

export type BreakPolicyScope = "organization" | "department" | "work_type" | "employee";
export const SCHEDULED_BREAK_CATEGORIES = ["lunch", "short_break", "other"] as const;
export type BreakPolicyCategory = (typeof SCHEDULED_BREAK_CATEGORIES)[number];
export type BreakPolicyStatus = "active" | "revoked";

export const BREAK_POLICY_CATEGORY_LABELS: Record<BreakPolicyCategory, string> = {
  lunch: "Lunch Break",
  short_break: "Short Break",
  other: "Other Break",
};

export type BreakPolicy = {
  id: string;
  seriesId: string;
  scope: BreakPolicyScope;
  departmentId: string | null;
  workType: string | null;
  userId: string | null;
  name: string;
  category: BreakPolicyCategory;
  startTime: string; // HH:MM (24h IST)
  endTime: string; // HH:MM (24h IST)
  durationMinutes: number;
  effectiveFrom: string; // YYYY-MM-DD (IST, inclusive)
  effectiveUntil: string | null; // YYYY-MM-DD (IST, inclusive) or null
  enabled: boolean;
  autoStart: boolean;
  manualReturnConfirmation: boolean;
  alertEnabled: boolean;
  alertRepeatSeconds: number;
  status: BreakPolicyStatus;
  version: number;
  supersedesId: string | null;
  reason: string | null;
  notes: string | null;
  createdBy: string | null;
  createdAt: string | null;
  updatedAt?: string | null;
  createdByName?: string | null;
};

export type ResolvedScheduledBreak = BreakPolicy & {
  startMinutes: number;
  endMinutes: number;
  windowLabel: string;
  returnLabel: string;
};

export const BASELINE_BREAK_SERIES_IDS = {
  lunch: "11111111-1111-4111-8111-111111111101",
  short_break: "11111111-1111-4111-8111-111111111102",
} as const;

/**
 * Fallback ONLY when the `break_policies` database table has not yet been deployed.
 * When `schemaReady === true`, 0 active enabled rows means ZERO scheduled breaks.
 */
export const BASELINE_BREAK_POLICIES: BreakPolicy[] = [
  {
    id: "baseline-lunch",
    seriesId: BASELINE_BREAK_SERIES_IDS.lunch,
    scope: "organization",
    departmentId: null,
    workType: null,
    userId: null,
    name: "Lunch Break",
    category: "lunch",
    startTime: "13:30",
    endTime: "14:30",
    durationMinutes: 60,
    effectiveFrom: "2000-01-01",
    effectiveUntil: null,
    enabled: true,
    autoStart: true,
    manualReturnConfirmation: true,
    alertEnabled: true,
    alertRepeatSeconds: 30,
    status: "active",
    version: 1,
    supersedesId: null,
    reason: "Baseline organization lunch schedule (pre-migration compatibility)",
    notes: null,
    createdBy: null,
    createdAt: null,
    updatedAt: null,
  },
  {
    id: "baseline-short-break",
    seriesId: BASELINE_BREAK_SERIES_IDS.short_break,
    scope: "organization",
    departmentId: null,
    workType: null,
    userId: null,
    name: "Short Break",
    category: "short_break",
    startTime: "16:45",
    endTime: "17:00",
    durationMinutes: 15,
    effectiveFrom: "2000-01-01",
    effectiveUntil: null,
    enabled: true,
    autoStart: true,
    manualReturnConfirmation: true,
    alertEnabled: true,
    alertRepeatSeconds: 30,
    status: "active",
    version: 2,
    supersedesId: null,
    reason: "Baseline organization short break schedule (pre-migration compatibility)",
    notes: null,
    createdBy: null,
    createdAt: null,
    updatedAt: null,
  },
];

const SCOPE_RANK: Record<BreakPolicyScope, number> = {
  organization: 1,
  department: 2,
  work_type: 3,
  employee: 4,
};

export function policyCoversWorkDate(
  p: Pick<BreakPolicy, "effectiveFrom" | "effectiveUntil">,
  workDate: string,
): boolean {
  return p.effectiveFrom <= workDate && (p.effectiveUntil == null || workDate <= p.effectiveUntil);
}

export function formatBreakWindowLabel(startTime: string, endTime: string): string {
  const sMin = parseTimeToMinutes(startTime);
  const eMin = parseTimeToMinutes(endTime);
  return `${formatMinutes12(sMin)} – ${formatMinutes12(eMin)} IST`;
}

export function formatBreakReturnLabel(endTime: string): string {
  const eMin = parseTimeToMinutes(endTime);
  return `${formatMinutes12(eMin)} IST`;
}

function matchesTarget(
  p: BreakPolicy,
  target?: { userId?: string | null; departmentId?: string | null; workType?: string | null },
): boolean {
  if (p.scope === "organization") return true;
  if (p.scope === "department") return Boolean(target?.departmentId && p.departmentId === target.departmentId);
  if (p.scope === "work_type") return Boolean(target?.workType && p.workType === target.workType);
  if (p.scope === "employee") return Boolean(target?.userId && p.userId === target.userId);
  return false;
}

/**
 * Resolves all active, enabled scheduled breaks for an employee on `workDate`.
 * Supports 0, 1, or N breaks. Never injects default breaks when none are active/enabled.
 */
export function resolveApplicableBreakPolicies(
  policies: readonly BreakPolicy[],
  workDate: string,
  target?: { userId?: string | null; departmentId?: string | null; workType?: string | null },
): ResolvedScheduledBreak[] {
  const matching = policies.filter(
    (p) => p.status === "active" && policyCoversWorkDate(p, workDate) && matchesTarget(p, target),
  );

  // Deduplicate by seriesId keeping the highest-precedence scope, then latest effectiveFrom/version.
  const bySeries = new Map<string, BreakPolicy>();
  for (const p of matching) {
    const existing = bySeries.get(p.seriesId);
    if (!existing) {
      bySeries.set(p.seriesId, p);
      continue;
    }
    const rNew = SCOPE_RANK[p.scope];
    const rOld = SCOPE_RANK[existing.scope];
    if (
      rNew > rOld ||
      (rNew === rOld &&
        (p.effectiveFrom > existing.effectiveFrom ||
          (p.effectiveFrom === existing.effectiveFrom && p.version > existing.version)))
    ) {
      bySeries.set(p.seriesId, p);
    }
  }

  const resolved: ResolvedScheduledBreak[] = [];
  for (const p of bySeries.values()) {
    if (!p.enabled) continue;
    const startMinutes = parseTimeToMinutes(p.startTime);
    const endMinutes = parseTimeToMinutes(p.endTime);
    resolved.push({
      ...p,
      startMinutes,
      endMinutes,
      windowLabel: formatBreakWindowLabel(p.startTime, p.endTime),
      returnLabel: formatBreakReturnLabel(p.endTime),
    });
  }

  resolved.sort((a, b) => a.startMinutes - b.startMinutes || a.name.localeCompare(b.name));
  return resolved;
}

export function toScheduledBreakWindows(breaks: readonly ResolvedScheduledBreak[]): ScheduledBreakWindow[] {
  return breaks.map((b) => ({
    kind: b.category,
    label: b.name,
    startMinutes: b.startMinutes,
    endMinutes: b.endMinutes,
  }));
}

export function rangesOverlapIso(
  aFrom: string,
  aUntil: string | null,
  bFrom: string,
  bUntil: string | null,
): boolean {
  const aEnd = aUntil ?? "9999-12-31";
  const bEnd = bUntil ?? "9999-12-31";
  return aFrom <= bEnd && bFrom <= aEnd;
}

export type BreakPolicyProposal = {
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
  enabled: boolean;
  autoStart: boolean;
  manualReturnConfirmation: boolean;
  alertEnabled: boolean;
  alertRepeatSeconds: number;
  reason?: string | null;
  notes?: string | null;
};

export type BreakPolicyValidationContext = {
  shiftStart?: string;
  shiftEnd?: string;
  today?: string;
};

export type BreakPolicyValidationResult = {
  ok: boolean;
  errors: string[];
  warnings: string[];
  durationMinutes: number;
};

export function sameBreakPolicyScopeTarget(
  a: Pick<BreakPolicy, "scope" | "departmentId" | "workType" | "userId">,
  b: Pick<BreakPolicy, "scope" | "departmentId" | "workType" | "userId">,
): boolean {
  return (
    a.scope === b.scope &&
    (a.departmentId ?? null) === (b.departmentId ?? null) &&
    (a.workType ?? null) === (b.workType ?? null) &&
    (a.userId ?? null) === (b.userId ?? null)
  );
}

export function validateBreakPolicyProposal(
  proposal: BreakPolicyProposal,
  existingPolicies: readonly BreakPolicy[],
  context?: BreakPolicyValidationContext,
): BreakPolicyValidationResult {
  const errors: string[] = [];
  const warnings: string[] = [];
  const scope: BreakPolicyScope = proposal.scope ?? "organization";
  const name = String(proposal.name ?? "").trim();

  if (!name) {
    errors.push("Break name is required.");
  }
  if (scope === "department" && !proposal.departmentId) {
    errors.push("Select a department for a department-scoped break.");
  }
  if (scope === "work_type" && !proposal.workType) {
    errors.push("Select a work type for a work-type-scoped break.");
  }
  if (scope === "employee" && !proposal.userId) {
    errors.push("Select an employee for an employee-scoped break.");
  }

  if (!isValidIsoDate(proposal.effectiveFrom)) {
    errors.push("Effective from date must be a valid YYYY-MM-DD date.");
  }
  if (proposal.effectiveUntil && !isValidIsoDate(proposal.effectiveUntil)) {
    errors.push("Effective until date must be a valid YYYY-MM-DD date.");
  }
  if (
    isValidIsoDate(proposal.effectiveFrom) &&
    proposal.effectiveUntil &&
    isValidIsoDate(proposal.effectiveUntil) &&
    proposal.effectiveUntil < proposal.effectiveFrom
  ) {
    errors.push("Effective until date cannot be before effective from date.");
  }

  let durationMinutes = 0;
  let startMin = 0;
  let endMin = 0;

  if (!isValidTimeHm(proposal.startTime)) {
    errors.push("Start time must be a valid HH:MM (24-hour IST) value.");
  }
  if (!isValidTimeHm(proposal.endTime)) {
    errors.push("End time must be a valid HH:MM (24-hour IST) value.");
  }
  if (isValidTimeHm(proposal.startTime) && isValidTimeHm(proposal.endTime)) {
    startMin = parseTimeToMinutes(proposal.startTime);
    endMin = parseTimeToMinutes(proposal.endTime);
    if (endMin <= startMin) {
      errors.push("End time must be strictly after start time.");
    } else {
      durationMinutes = endMin - startMin;
      if (durationMinutes > 480) {
        errors.push("A single scheduled break cannot exceed 8 hours (480 minutes).");
      }
    }
  }

  const repeat = Number(proposal.alertRepeatSeconds ?? 30);
  if (!Number.isFinite(repeat) || repeat < 5 || repeat > 600) {
    errors.push("Alert repeat interval must be between 5 and 600 seconds.");
  }

  if (
    errors.length === 0 &&
    context?.shiftStart &&
    context?.shiftEnd &&
    isValidTimeHm(context.shiftStart) &&
    isValidTimeHm(context.shiftEnd)
  ) {
    const sStart = parseTimeToMinutes(context.shiftStart);
    const sEnd = parseTimeToMinutes(context.shiftEnd);
    if (startMin < sStart || endMin > sEnd) {
      warnings.push(
        `Break window falls partially or wholly outside active organization shift hours (${formatMinutes12(sStart)} – ${formatMinutes12(sEnd)} IST).`,
      );
    }
  }

  const willBeEnabled = proposal.enabled !== false;
  if (errors.length === 0 && willBeEnabled) {
    const targetKey = {
      scope,
      departmentId: proposal.departmentId ?? null,
      workType: proposal.workType ?? null,
      userId: proposal.userId ?? null,
    };
    for (const existing of existingPolicies) {
      if (existing.status !== "active" || !existing.enabled) continue;
      if (proposal.seriesId && existing.seriesId === proposal.seriesId) continue;
      if (!sameBreakPolicyScopeTarget(existing, targetKey)) continue;
      if (
        !rangesOverlapIso(
          existing.effectiveFrom,
          existing.effectiveUntil,
          proposal.effectiveFrom,
          proposal.effectiveUntil ?? null,
        )
      ) {
        continue;
      }
      const eStart = parseTimeToMinutes(existing.startTime);
      const eEnd = parseTimeToMinutes(existing.endTime);
      if (eStart < endMin && startMin < eEnd) {
        errors.push(
          `Break schedule overlaps with active "${existing.name}" (${formatMinutes12(eStart)} – ${formatMinutes12(eEnd)} IST) on overlapping effective dates.`,
        );
      }
    }
  }

  if (context?.today && isValidIsoDate(proposal.effectiveFrom) && proposal.effectiveFrom <= context.today) {
    warnings.push(
      proposal.effectiveFrom === context.today
        ? "This change takes effect today and governs active or upcoming breaks going forward."
        : "Effective date is today or earlier; historical completed break logs remain preserved.",
    );
  }

  return { ok: errors.length === 0, errors, warnings, durationMinutes };
}

export type BreakPolicyInsertPayload = {
  seriesId: string;
  name: string;
  category: BreakPolicyCategory;
  startTime: string;
  endTime: string;
  durationMinutes: number;
  effectiveFrom: string;
  effectiveUntil: string | null;
  enabled: boolean;
  autoStart: boolean;
  manualReturnConfirmation: boolean;
  alertEnabled: boolean;
  alertRepeatSeconds: number;
  supersedesId: string | null;
  reason: string | null;
  notes: string | null;
};

export type BreakPolicyPlan = {
  scope: BreakPolicyScope;
  departmentId: string | null;
  workType: string | null;
  userId: string | null;
  expectedMaxVersion: number;
  truncations: Array<{ id: string; newUntil: string }>;
  revocations: string[];
  inserts: BreakPolicyInsertPayload[];
  effectiveFrom: string;
  touchesTodayOrPast: boolean;
};

function generateUuidV4Fallback(): string {
  if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") {
    return crypto.randomUUID();
  }
  return "xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx".replace(/[xy]/g, (c) => {
    const r = (Math.random() * 16) | 0;
    const v = c === "x" ? r : (r & 0x3) | 0x8;
    return v.toString(16);
  });
}

/**
 * Plans non-destructive versioned upsert (create, edit, or toggle) matching `apply_break_policy_change`.
 */
export function planBreakPolicyUpsert(
  existingPolicies: readonly BreakPolicy[],
  proposal: BreakPolicyProposal,
  today: string,
): BreakPolicyPlan {
  const scope: BreakPolicyScope = proposal.scope ?? "organization";
  const departmentId = scope === "department" ? (proposal.departmentId ?? null) : null;
  const workType = scope === "work_type" ? (proposal.workType ?? null) : null;
  const userId = scope === "employee" ? (proposal.userId ?? null) : null;
  const target = { scope, departmentId, workType, userId };

  const scopeRows = existingPolicies.filter((p) => sameBreakPolicyScopeTarget(p, target));
  const expectedMaxVersion = scopeRows.reduce((max, p) => Math.max(max, p.version), 0);

  const seriesId = proposal.seriesId?.trim() || generateUuidV4Fallback();
  const effFrom = proposal.effectiveFrom;
  const effUntil = proposal.effectiveUntil ?? null;

  const truncations: Array<{ id: string; newUntil: string }> = [];
  const revocations: string[] = [];
  const inserts: BreakPolicyInsertPayload[] = [];

  const overlappingSeries = scopeRows
    .filter(
      (p) =>
        p.status === "active" &&
        p.seriesId === seriesId &&
        rangesOverlapIso(p.effectiveFrom, p.effectiveUntil, effFrom, effUntil),
    )
    .sort((a, b) => a.effectiveFrom.localeCompare(b.effectiveFrom));

  const previous = overlappingSeries[0] ?? null;

  for (const p of overlappingSeries) {
    const hasHead = p.effectiveFrom < effFrom;
    const hasTail =
      effUntil != null && (p.effectiveUntil == null || p.effectiveUntil > effUntil);

    if (hasHead) {
      truncations.push({ id: p.id, newUntil: addDaysIsoLocal(effFrom, -1) });
    } else {
      revocations.push(p.id);
    }

    if (hasTail) {
      inserts.push({
        seriesId,
        name: p.name,
        category: p.category,
        startTime: p.startTime,
        endTime: p.endTime,
        durationMinutes: p.durationMinutes,
        effectiveFrom: addDaysIsoLocal(effUntil!, 1),
        effectiveUntil: p.effectiveUntil,
        enabled: p.enabled,
        autoStart: p.autoStart,
        manualReturnConfirmation: p.manualReturnConfirmation,
        alertEnabled: p.alertEnabled,
        alertRepeatSeconds: p.alertRepeatSeconds,
        supersedesId: p.id,
        reason: `Resumed schedule after temporary break change (v${p.version})`,
        notes: p.notes,
      });
    }
  }

  const startMin = parseTimeToMinutes(proposal.startTime);
  const endMin = parseTimeToMinutes(proposal.endTime);
  inserts.unshift({
    seriesId,
    name: proposal.name.trim(),
    category: proposal.category ?? "short_break",
    startTime: minutesToHm(startMin),
    endTime: minutesToHm(endMin),
    durationMinutes: endMin - startMin,
    effectiveFrom: effFrom,
    effectiveUntil: effUntil,
    enabled: proposal.enabled !== false,
    autoStart: proposal.autoStart !== false,
    manualReturnConfirmation: proposal.manualReturnConfirmation !== false,
    alertEnabled: proposal.alertEnabled !== false,
    alertRepeatSeconds: Math.round(Number(proposal.alertRepeatSeconds ?? 30)),
    supersedesId: previous?.id ?? null,
    reason: proposal.reason?.trim() || null,
    notes: proposal.notes?.trim() || null,
  });

  return {
    scope,
    departmentId,
    workType,
    userId,
    expectedMaxVersion,
    truncations,
    revocations,
    inserts,
    effectiveFrom: effFrom,
    touchesTodayOrPast: effFrom <= today,
  };
}

/**
 * Plans non-destructive removal/expiration of an existing break policy series effective `effectiveFrom`.
 * Historical dates prior to `effectiveFrom` keep their original break policy untouched.
 */
export function planBreakPolicyRemoval(
  existingPolicies: readonly BreakPolicy[],
  seriesId: string,
  effectiveFrom: string,
  today: string,
): BreakPolicyPlan {
  if (!isValidIsoDate(effectiveFrom)) {
    throw new Error("Effective from date must be YYYY-MM-DD.");
  }
  const activeForSeries = existingPolicies
    .filter((p) => p.status === "active" && p.seriesId === seriesId)
    .sort((a, b) => a.effectiveFrom.localeCompare(b.effectiveFrom));

  if (activeForSeries.length === 0) {
    throw new Error("Active break policy series not found.");
  }

  const sample = activeForSeries[0]!;
  const target = {
    scope: sample.scope,
    departmentId: sample.departmentId,
    workType: sample.workType,
    userId: sample.userId,
  };
  const scopeRows = existingPolicies.filter((p) => sameBreakPolicyScopeTarget(p, target));
  const expectedMaxVersion = scopeRows.reduce((max, p) => Math.max(max, p.version), 0);

  const truncations: Array<{ id: string; newUntil: string }> = [];
  const revocations: string[] = [];

  for (const p of activeForSeries) {
    if (!rangesOverlapIso(p.effectiveFrom, p.effectiveUntil, effectiveFrom, null)) continue;
    if (p.effectiveFrom < effectiveFrom) {
      truncations.push({ id: p.id, newUntil: addDaysIsoLocal(effectiveFrom, -1) });
    } else {
      revocations.push(p.id);
    }
  }

  return {
    scope: sample.scope,
    departmentId: sample.departmentId,
    workType: sample.workType,
    userId: sample.userId,
    expectedMaxVersion,
    truncations,
    revocations,
    inserts: [],
    effectiveFrom,
    touchesTodayOrPast: effectiveFrom <= today,
  };
}

/** Applies a plan to an in-memory policy list (used for previews and tests; mirrors the SQL RPC). */
export function applyBreakPolicyPlanInMemory(
  existing: readonly BreakPolicy[],
  plan: BreakPolicyPlan,
): BreakPolicy[] {
  const out = existing.map((p) => ({ ...p }));
  for (const t of plan.truncations) {
    const row = out.find((p) => p.id === t.id);
    if (row) row.effectiveUntil = t.newUntil;
  }
  for (const id of plan.revocations) {
    const row = out.find((p) => p.id === id);
    if (row) row.status = "revoked";
  }
  let version = plan.expectedMaxVersion;
  for (const ins of plan.inserts) {
    version += 1;
    out.push({
      id: `preview-${version}`,
      seriesId: ins.seriesId,
      scope: plan.scope,
      departmentId: plan.departmentId,
      workType: plan.workType,
      userId: plan.userId,
      name: ins.name,
      category: ins.category,
      startTime: ins.startTime,
      endTime: ins.endTime,
      durationMinutes: ins.durationMinutes,
      effectiveFrom: ins.effectiveFrom,
      effectiveUntil: ins.effectiveUntil,
      enabled: ins.enabled,
      autoStart: ins.autoStart,
      manualReturnConfirmation: ins.manualReturnConfirmation,
      alertEnabled: ins.alertEnabled,
      alertRepeatSeconds: ins.alertRepeatSeconds,
      status: "active",
      version,
      supersedesId: ins.supersedesId,
      reason: ins.reason,
      notes: ins.notes,
      createdBy: null,
      createdAt: null,
      updatedAt: null,
    });
  }
  return out;
}

export type DynamicScheduledBreakEligibility =
  | {
      eligible: true;
      startedAtIso: string;
      expectedEndIso: string;
      scheduledStartAtIso: string;
      scheduledEndAtIso: string;
      allowedMinutes: number;
    }
  | {
      eligible: false;
      code:
        | "not_checked_in"
        | "already_checked_out"
        | "non_working_day"
        | "disabled"
        | "manual_only"
        | "not_yet_due"
        | "after_window"
        | "late_checkin";
      reason: string;
    };

/**
 * Evaluates whether a resolved scheduled break policy should be auto-started right now
 * for a given employee's attendance day.
 */
export function evaluateDynamicScheduledBreakEligibility(
  policy: ResolvedScheduledBreak,
  params: {
    checkInAt: string | Date | null | undefined;
    checkOutAt: string | Date | null | undefined;
    dayStatus?: string | null;
    exceptionType?: string | null;
    currentTime?: Date;
    workDate?: string;
    requireAutoStart?: boolean;
  },
): DynamicScheduledBreakEligibility {
  if (!policy.enabled) {
    return { eligible: false, code: "disabled", reason: `${policy.name} is currently disabled.` };
  }
  if (params.requireAutoStart !== false && !policy.autoStart) {
    return {
      eligible: false,
      code: "manual_only",
      reason: `${policy.name} requires manual start by employee.`,
    };
  }
  if (!params.checkInAt) {
    return { eligible: false, code: "not_checked_in", reason: "Employee is not checked in for today." };
  }
  if (params.checkOutAt) {
    return { eligible: false, code: "already_checked_out", reason: "Employee has already checked out." };
  }
  if (
    params.exceptionType &&
    ["leave", "holiday", "weekly_off"].includes(params.exceptionType)
  ) {
    return {
      eligible: false,
      code: "non_working_day",
      reason: `No scheduled break on ${params.exceptionType} days.`,
    };
  }
  if (
    params.dayStatus &&
    ["on_leave", "holiday", "weekly_off"].includes(params.dayStatus)
  ) {
    return {
      eligible: false,
      code: "non_working_day",
      reason: `No scheduled break when status is ${params.dayStatus}.`,
    };
  }

  const now = params.currentTime ?? new Date();
  const currentIst = getIstWallClock(now);
  const workDate = params.workDate || currentIst.workDate;
  const checkInIst = getIstWallClock(new Date(params.checkInAt));

  const windowStartSeconds = policy.startMinutes * 60;
  const windowEndSeconds = policy.endMinutes * 60;

  if (currentIst.totalSecondsFromMidnight < windowStartSeconds) {
    return {
      eligible: false,
      code: "not_yet_due",
      reason: `${policy.name} opens at ${formatMinutes12(policy.startMinutes)} IST.`,
    };
  }
  if (currentIst.totalSecondsFromMidnight >= windowEndSeconds) {
    return {
      eligible: false,
      code: "after_window",
      reason: `${policy.name} window (${policy.windowLabel}) has closed.`,
    };
  }

  if (checkInIst.workDate === workDate && checkInIst.totalSecondsFromMidnight > windowStartSeconds) {
    return {
      eligible: false,
      code: "late_checkin",
      reason: `Employee checked in after scheduled ${policy.name} start time (${formatMinutes12(policy.startMinutes)} IST).`,
    };
  }

  const startHm = minutesToHm(policy.startMinutes);
  const endHm = minutesToHm(policy.endMinutes);
  const scheduledStartAtIso = new Date(`${workDate}T${startHm}:00+05:30`).toISOString();
  const scheduledEndAtIso = new Date(`${workDate}T${endHm}:00+05:30`).toISOString();

  return {
    eligible: true,
    startedAtIso: params.requireAutoStart === false ? now.toISOString() : scheduledStartAtIso,
    expectedEndIso: scheduledEndAtIso,
    scheduledStartAtIso,
    scheduledEndAtIso,
    allowedMinutes: policy.durationMinutes,
  };
}

export type DynamicWindowEvaluation =
  | { canStart: true; timeRemainingSeconds: number; expectedEndIso: string }
  | { canStart: false; reason: string; code: "before_window" | "after_window" | "disabled" };

export function evaluateDynamicScheduledBreakWindow(
  policy: ResolvedScheduledBreak,
  workDateOverride?: string,
  now: Date = new Date(),
): DynamicWindowEvaluation {
  if (!policy.enabled) {
    return { canStart: false, code: "disabled", reason: `${policy.name} is disabled.` };
  }
  const ist = getIstWallClock(now);
  const workDate = workDateOverride || ist.workDate;
  const currentTotalSeconds = ist.totalSecondsFromMidnight;
  const windowStartSeconds = policy.startMinutes * 60;
  const windowEndSeconds = policy.endMinutes * 60;

  if (currentTotalSeconds < windowStartSeconds) {
    return {
      canStart: false,
      code: "before_window",
      reason: `${policy.name} opens at ${formatMinutes12(policy.startMinutes)} IST.`,
    };
  }
  if (currentTotalSeconds >= windowEndSeconds) {
    return {
      canStart: false,
      code: "after_window",
      reason: `${policy.name} window has closed for today.`,
    };
  }

  const endHm = minutesToHm(policy.endMinutes);
  const expectedEndIso = new Date(`${workDate}T${endHm}:00+05:30`).toISOString();
  return {
    canStart: true,
    timeRemainingSeconds: Math.max(0, windowEndSeconds - currentTotalSeconds),
    expectedEndIso,
  };
}

export type MiddayBreakImpact = {
  requiresConfirmation: boolean;
  touchesTodayOrPast: boolean;
  checkedInTodayCount: number;
  activeBreakLogsCount: number;
  completedBreakLogsTodayCount: number;
  beforeBreaksToday: ResolvedScheduledBreak[];
  afterBreaksToday: ResolvedScheduledBreak[];
  warnings: string[];
};

export function computeMiddayBreakImpact(params: {
  existingPolicies: readonly BreakPolicy[];
  plan: BreakPolicyPlan;
  today: string;
  checkedInTodayCount: number;
  activeBreakLogs: Array<{ breakPolicySeriesId?: string | null; category?: string | null }>;
  completedBreakLogsTodayCount: number;
}): MiddayBreakImpact {
  const afterPolicies = applyBreakPolicyPlanInMemory(params.existingPolicies, params.plan);
  const beforeBreaksToday = resolveApplicableBreakPolicies(params.existingPolicies, params.today);
  const afterBreaksToday = resolveApplicableBreakPolicies(afterPolicies, params.today);
  const touchesTodayOrPast = params.plan.touchesTodayOrPast;
  const warnings: string[] = [];

  if (touchesTodayOrPast) {
    if (params.checkedInTodayCount > 0) {
      warnings.push(
        `${params.checkedInTodayCount} employee(s) are currently checked in today; this schedule applies immediately to upcoming breaks.`,
      );
    }
    if (params.activeBreakLogs.length > 0) {
      warnings.push(
        `${params.activeBreakLogs.length} break session(s) currently running will finish under their already-started rules.`,
      );
    }
    if (params.completedBreakLogsTodayCount > 0) {
      warnings.push(
        `${params.completedBreakLogsTodayCount} completed break log(s) today remain permanently preserved unchanged.`,
      );
    }
    if (afterBreaksToday.length === 0) {
      warnings.push(
        "Result today: 0 scheduled breaks active — employees will only see Personalized Break.",
      );
    }
  }

  return {
    requiresConfirmation: touchesTodayOrPast,
    touchesTodayOrPast,
    checkedInTodayCount: params.checkedInTodayCount,
    activeBreakLogsCount: params.activeBreakLogs.length,
    completedBreakLogsTodayCount: params.completedBreakLogsTodayCount,
    beforeBreaksToday,
    afterBreaksToday,
    warnings,
  };
}
