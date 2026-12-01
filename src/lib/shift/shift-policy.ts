/**
 * The AI School HRM — Effective-dated Shift Policy Engine (pure, isomorphic).
 *
 * Single authoritative source for:
 *  - which reporting / shift-end time applies to a given employee on a given IST work date,
 *  - late-arrival classification (minutes, rounding rule),
 *  - annotation hourly slot generation (including non-hour-aligned starts, partial final
 *    slot and interaction with the fixed scheduled breaks),
 *  - policy change planning (non-overlap, versioning, no rewriting of earlier dates),
 *  - same-day impact previews.
 *
 * Nothing here reads the clock, the database, or the browser. All inputs are explicit so
 * the UI, server functions, reports and exports produce identical results.
 *
 * ROUNDING RULE (documented, applied everywhere):
 *   Check-in instants are evaluated at IST minute resolution (seconds truncated), exactly
 *   as displayed in the UI. Late minutes = whole minutes between the shift-start minute and
 *   the check-in minute. A check-in at or before the start minute is On Time. There is NO
 *   implicit grace period. The stored check-in timestamp is never altered.
 */

export const BASELINE_SHIFT_START = "10:00";
export const BASELINE_SHIFT_END = "18:00";
export const BASELINE_EFFECTIVE_FROM = "2000-01-01";

/** Fixed baseline scheduled breaks (IST minutes from midnight). Used when no dynamic break schedule is passed. */
export type ScheduledBreakWindow = {
  kind: string;
  label: string;
  startMinutes: number;
  endMinutes: number;
};

export const SCHEDULED_BREAKS: readonly ScheduledBreakWindow[] = [
  { kind: "lunch", label: "Lunch", startMinutes: 13 * 60 + 30, endMinutes: 14 * 60 + 30 },
  { kind: "short_break", label: "Short Break", startMinutes: 16 * 60 + 45, endMinutes: 17 * 60 },
] as const;

export type ShiftPolicyScope = "organization" | "employee";
export type ShiftPolicyStatus = "active" | "revoked";

export type ShiftPolicy = {
  id: string;
  scope: ShiftPolicyScope;
  userId: string | null;
  shiftStart: string; // HH:MM (24h, IST)
  shiftEnd: string; // HH:MM
  effectiveFrom: string; // YYYY-MM-DD (IST work date, inclusive)
  effectiveUntil: string | null; // inclusive, null = open ended
  status: ShiftPolicyStatus;
  reason: string | null;
  version: number;
  createdBy: string | null;
  createdByName?: string | null;
  createdAt: string | null;
  previousShiftStart?: string | null;
  previousShiftEnd?: string | null;
};

export const BASELINE_POLICY: ShiftPolicy = {
  id: "baseline",
  scope: "organization",
  userId: null,
  shiftStart: BASELINE_SHIFT_START,
  shiftEnd: BASELINE_SHIFT_END,
  effectiveFrom: BASELINE_EFFECTIVE_FROM,
  effectiveUntil: null,
  status: "active",
  reason: "Baseline organization schedule",
  version: 0,
  createdBy: null,
  createdAt: null,
};

/* ------------------------------------------------------------------ */
/* Time helpers                                                        */
/* ------------------------------------------------------------------ */

const TIME_RE = /^([01]?\d|2[0-3]):([0-5]\d)(?::[0-5]\d)?$/;
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

export function isValidTimeHm(value: string): boolean {
  return typeof value === "string" && TIME_RE.test(value.trim());
}

export function isValidIsoDate(value: string): boolean {
  if (typeof value !== "string" || !DATE_RE.test(value)) return false;
  const d = new Date(`${value}T00:00:00Z`);
  return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === value;
}

/** "09:30" | "9:30" | "09:30:00" → minutes from midnight. Throws on invalid input. */
export function parseTimeToMinutes(value: string): number {
  const m = TIME_RE.exec(String(value ?? "").trim());
  if (!m) throw new Error(`Invalid time "${value}". Use HH:MM (24-hour).`);
  return Number(m[1]) * 60 + Number(m[2]);
}

export function minutesToHm(minutes: number): string {
  const h = Math.floor(minutes / 60);
  const m = minutes % 60;
  return `${String(h).padStart(2, "0")}:${String(m).padStart(2, "0")}`;
}

/** 570 → "9:30 AM" ; 1080 → "6:00 PM" */
export function formatMinutes12(minutes: number): string {
  const h24 = Math.floor(minutes / 60) % 24;
  const m = minutes % 60;
  const suffix = h24 >= 12 ? "PM" : "AM";
  const h12 = h24 % 12 === 0 ? 12 : h24 % 12;
  return `${h12}:${String(m).padStart(2, "0")} ${suffix}`;
}

export function formatTimeHm12(value: string): string {
  return formatMinutes12(parseTimeToMinutes(value));
}

export function addDaysIsoLocal(iso: string, delta: number): string {
  const d = new Date(`${iso}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + delta);
  return d.toISOString().slice(0, 10);
}

const IST_OFFSET_MS = (5 * 60 + 30) * 60_000;

/** IST minute-of-day (seconds truncated) and IST date for an instant. */
export function istMinuteOfInstant(instant: string | Date): { workDate: string; minutes: number; seconds: number } {
  const ms = (instant instanceof Date ? instant : new Date(instant)).getTime();
  if (Number.isNaN(ms)) throw new Error("Invalid timestamp.");
  const ist = new Date(ms + IST_OFFSET_MS);
  return {
    workDate: ist.toISOString().slice(0, 10),
    minutes: ist.getUTCHours() * 60 + ist.getUTCMinutes(),
    seconds: ist.getUTCSeconds(),
  };
}

/* ------------------------------------------------------------------ */
/* Resolution                                                          */
/* ------------------------------------------------------------------ */

export function policyCoversDate(p: Pick<ShiftPolicy, "effectiveFrom" | "effectiveUntil">, workDate: string): boolean {
  return p.effectiveFrom <= workDate && (p.effectiveUntil == null || workDate <= p.effectiveUntil);
}

export type ResolvedShift = {
  policy: ShiftPolicy;
  source: "employee" | "organization" | "baseline";
  shiftStart: string;
  shiftEnd: string;
  startMinutes: number;
  endMinutes: number;
  startLabel: string; // "9:30 AM"
  endLabel: string; // "6:00 PM"
  rangeLabel: string; // "9:30 AM – 6:00 PM IST"
};

/**
 * Deterministic precedence for a (user, IST work date):
 *   1. active employee-scope policy for that user covering the date,
 *   2. active organization-scope policy covering the date,
 *   3. baseline (10:00–18:00).
 * Within a scope, ties (should be impossible: DB prevents overlap) break on the highest
 * version, then the latest created_at, then id — so every consumer picks the same row.
 */
export function resolveShiftPolicy(
  policies: readonly ShiftPolicy[],
  workDate: string,
  userId?: string | null,
): ResolvedShift {
  const active = policies.filter((p) => p.status === "active" && policyCoversDate(p, workDate));
  const pick = (list: ShiftPolicy[]): ShiftPolicy | null =>
    list.sort(
      (a, b) =>
        b.version - a.version ||
        String(b.createdAt ?? "").localeCompare(String(a.createdAt ?? "")) ||
        a.id.localeCompare(b.id),
    )[0] ?? null;

  const employee = userId
    ? pick(active.filter((p) => p.scope === "employee" && p.userId === userId))
    : null;
  const org = pick(active.filter((p) => p.scope === "organization"));
  const chosen = employee ?? org ?? BASELINE_POLICY;
  const source = employee ? "employee" : org ? "organization" : "baseline";
  return describeResolved(chosen, source);
}

export function describeResolved(
  policy: ShiftPolicy,
  source: ResolvedShift["source"],
): ResolvedShift {
  const startMinutes = parseTimeToMinutes(policy.shiftStart);
  const endMinutes = parseTimeToMinutes(policy.shiftEnd);
  const startLabel = formatMinutes12(startMinutes);
  const endLabel = formatMinutes12(endMinutes);
  return {
    policy,
    source,
    shiftStart: minutesToHm(startMinutes),
    shiftEnd: minutesToHm(endMinutes),
    startMinutes,
    endMinutes,
    startLabel,
    endLabel,
    rangeLabel: `${startLabel} – ${endLabel} IST`,
  };
}

/** Plain-data (serialisable) view used by loaders / the client. */
export type ShiftSummary = {
  source: ResolvedShift["source"];
  policyId: string;
  shiftStart: string;
  shiftEnd: string;
  startLabel: string;
  endLabel: string;
  rangeLabel: string;
  version: number;
  effectiveFrom: string;
  effectiveUntil: string | null;
};

export function toShiftSummary(r: ResolvedShift): ShiftSummary {
  return {
    source: r.source,
    policyId: r.policy.id,
    shiftStart: r.shiftStart,
    shiftEnd: r.shiftEnd,
    startLabel: r.startLabel,
    endLabel: r.endLabel,
    rangeLabel: r.rangeLabel,
    version: r.policy.version,
    effectiveFrom: r.policy.effectiveFrom,
    effectiveUntil: r.policy.effectiveUntil,
  };
}

/* ------------------------------------------------------------------ */
/* Late arrival                                                        */
/* ------------------------------------------------------------------ */

export type LateArrival = {
  isLate: boolean;
  lateMinutes: number;
  checkInMinutes: number;
};

/**
 * Pure lateness derivation against an explicit shift start (HH:MM, IST).
 * Check-in dates other than the work date (e.g. a night shift crossing midnight) are
 * measured from the work date's start-of-day so the arithmetic stays monotonic.
 */
export function computeLateArrival(checkInAt: string, workDate: string, shiftStart: string): LateArrival {
  const startMinutes = parseTimeToMinutes(shiftStart);
  const ci = istMinuteOfInstant(checkInAt);
  const dayOffset = Math.round(
    (Date.parse(`${ci.workDate}T00:00:00Z`) - Date.parse(`${workDate}T00:00:00Z`)) / 86_400_000,
  );
  const absoluteMinutes = dayOffset * 1440 + ci.minutes; // seconds truncated => minute resolution
  const lateMinutes = Math.max(0, absoluteMinutes - startMinutes);
  return { isLate: lateMinutes > 0, lateMinutes, checkInMinutes: absoluteMinutes };
}

/* ------------------------------------------------------------------ */
/* Annotation hourly slots                                             */
/* ------------------------------------------------------------------ */

export type ScheduledBreakKind = string;

export type GeneratedSlot = {
  /** Stable key. "HH-HH" when both edges are on the hour, else "HHMM-HHMM". */
  key: string;
  startMinutes: number;
  endMinutes: number;
  durationMinutes: number;
  label: string;
  /** True when shorter than 60 minutes (partial final slot). */
  isPartial: boolean;
  /** Minutes of this slot covered by an automatically scheduled break. */
  scheduledBreakMinutes: number;
  /** Minutes in which production output is expected (duration − scheduled breaks). */
  requiredMinutes: number;
  /** True when the whole slot is scheduled break time — no output is required. */
  isScheduledBreakOnly: boolean;
  breakKinds: ScheduledBreakKind[];
  breakLabels?: string[] | undefined;
};

const label12Compact = (minutes: number) => {
  const h24 = Math.floor(minutes / 60);
  const m = minutes % 60;
  const h = h24 % 12 === 0 ? 12 : h24 % 12;
  return `${h}:${String(m).padStart(2, "0")}`;
};

export function slotKeyFor(startMinutes: number, endMinutes: number): string {
  const p2 = (n: number) => String(n).padStart(2, "0");
  if (startMinutes % 60 === 0 && endMinutes % 60 === 0) {
    return `${p2(startMinutes / 60)}-${p2(endMinutes / 60)}`;
  }
  const hm = (mm: number) => `${p2(Math.floor(mm / 60))}${p2(mm % 60)}`;
  return `${hm(startMinutes)}-${hm(endMinutes)}`;
}

/** Union length of [start,end) ∩ scheduled breaks, counting overlapping intervals once. */
export function scheduledBreakOverlap(
  startMinutes: number,
  endMinutes: number,
  breaks: readonly ScheduledBreakWindow[] = SCHEDULED_BREAKS,
): { minutes: number; kinds: ScheduledBreakKind[]; labels: string[] } {
  const intervals: Array<{ s: number; e: number }> = [];
  const kinds: ScheduledBreakKind[] = [];
  const labels: string[] = [];
  for (const b of breaks) {
    const s = Math.max(startMinutes, b.startMinutes);
    const e = Math.min(endMinutes, b.endMinutes);
    if (e > s) {
      intervals.push({ s, e });
      kinds.push(b.kind);
      labels.push(b.label);
    }
  }
  if (intervals.length === 0) return { minutes: 0, kinds, labels };
  intervals.sort((a, b) => a.s - b.s || a.e - b.e);
  let minutes = 0;
  let curS = intervals[0]!.s;
  let curE = intervals[0]!.e;
  for (const iv of intervals.slice(1)) {
    if (iv.s <= curE) {
      curE = Math.max(curE, iv.e);
    } else {
      minutes += curE - curS;
      curS = iv.s;
      curE = iv.e;
    }
  }
  minutes += curE - curS;
  return { minutes, kinds, labels };
}

/**
 * Generates annotation hourly slots from an effective shift: consecutive 60-minute slots
 * beginning exactly at the shift start; the remainder (if any) becomes a partial final slot.
 * Slot boundaries therefore NEVER assume a fixed 10:00 / 9:30 start.
 *
 * Break interaction: slots are never silently removed or shifted to dodge scheduled breaks.
 * Each slot reports how many of its minutes are covered by the configured scheduled breaks
 * for that day (`scheduledBreaks`, defaulting to the baseline schedule when omitted).
 * Pass `[]` when zero scheduled breaks are configured so every minute is treated as work time.
 */
export function generateDaySlots(
  shiftStart: string,
  shiftEnd: string,
  scheduledBreaks: readonly ScheduledBreakWindow[] = SCHEDULED_BREAKS,
): GeneratedSlot[] {
  const start = parseTimeToMinutes(shiftStart);
  const end = parseTimeToMinutes(shiftEnd);
  if (end <= start) throw new Error("Shift end must be after shift start.");

  const slots: GeneratedSlot[] = [];
  for (let s = start; s < end; s += 60) {
    const e = Math.min(s + 60, end);
    const duration = e - s;
    const overlap = scheduledBreakOverlap(s, e, scheduledBreaks);
    slots.push({
      key: slotKeyFor(s, e),
      startMinutes: s,
      endMinutes: e,
      durationMinutes: duration,
      label: `${label12Compact(s)}–${label12Compact(e)}`,
      isPartial: duration < 60,
      scheduledBreakMinutes: overlap.minutes,
      requiredMinutes: Math.max(0, duration - overlap.minutes),
      isScheduledBreakOnly: duration > 0 && overlap.minutes >= duration,
      breakKinds: overlap.kinds,
      breakLabels: overlap.labels,
    });
  }
  return slots;
}

export type SlotEntryLike = { id?: string; started_at: string; ended_at: string };

export type SlotReconciliation<T extends SlotEntryLike> = {
  /** slot key → entry that exactly matches that slot's current boundaries. */
  matched: Map<string, T>;
  /**
   * Entries whose actual work interval does not align with any current slot
   * (typically logged under a previous schedule). They are PRESERVED untouched and surfaced
   * for authorised review — never re-timed or merged.
   */
  needsReview: T[];
};

/** Exact-boundary mapping of existing entries onto the current schedule. */
export function reconcileEntriesWithSlots<T extends SlotEntryLike>(
  slots: readonly GeneratedSlot[],
  entries: readonly T[],
): SlotReconciliation<T> {
  const matched = new Map<string, T>();
  const needsReview: T[] = [];
  for (const entry of entries) {
    const s = new Date(entry.started_at).getTime();
    const e = new Date(entry.ended_at).getTime();
    if (Number.isNaN(s) || Number.isNaN(e)) {
      needsReview.push(entry);
      continue;
    }
    const startIst = istMinuteOfInstant(entry.started_at);
    const durationMin = (e - s) / 60_000;
    const slot =
      startIst.seconds === 0
        ? slots.find((x) => x.startMinutes === startIst.minutes && x.durationMinutes === durationMin)
        : undefined;
    if (slot && !matched.has(slot.key)) matched.set(slot.key, entry);
    else needsReview.push(entry);
  }
  return { matched, needsReview };
}

/** True when two half-open intervals overlap (used to block duplicate / double-booked slots). */
export function intervalsOverlap(aStart: string, aEnd: string, bStart: string, bEnd: string): boolean {
  const as = new Date(aStart).getTime();
  const ae = new Date(aEnd).getTime();
  const bs = new Date(bStart).getTime();
  const be = new Date(bEnd).getTime();
  return as < be && bs < ae;
}

/* ------------------------------------------------------------------ */
/* Change planning (versioning / non-overlap)                          */
/* ------------------------------------------------------------------ */

export type ShiftPolicyProposal = {
  scope: ShiftPolicyScope;
  userId: string | null;
  shiftStart: string;
  shiftEnd: string;
  effectiveFrom: string;
  effectiveUntil: string | null;
  reason: string;
};

export type PlannedInsert = {
  scope: ShiftPolicyScope;
  userId: string | null;
  shiftStart: string;
  shiftEnd: string;
  effectiveFrom: string;
  effectiveUntil: string | null;
  reason: string;
  kind: "new" | "tail";
  supersedesId: string | null;
  previousShiftStart: string | null;
  previousShiftEnd: string | null;
};

export type ShiftPolicyPlan = {
  truncations: Array<{ id: string; newUntil: string }>;
  revocations: string[];
  inserts: PlannedInsert[];
  /** Highest version currently in the scope; the RPC rejects the plan if it moved (concurrent edit). */
  expectedMaxVersion: number;
  /** Policy that previously governed the proposal's first day (for audit old→new). */
  previous: ShiftPolicy | null;
};

export type PlanResult =
  | { ok: true; plan: ShiftPolicyPlan; warnings: string[] }
  | { ok: false; errors: string[] };

export function validateProposal(p: ShiftPolicyProposal): string[] {
  const errors: string[] = [];
  if (!isValidTimeHm(p.shiftStart)) errors.push("Reporting time must be a valid HH:MM time.");
  if (!isValidTimeHm(p.shiftEnd)) errors.push("Shift end must be a valid HH:MM time.");
  if (errors.length === 0 && parseTimeToMinutes(p.shiftEnd) <= parseTimeToMinutes(p.shiftStart)) {
    errors.push("Shift end must be after the reporting time.");
  }
  if (!isValidIsoDate(p.effectiveFrom)) errors.push("Effective-from must be a valid date.");
  if (p.effectiveUntil != null) {
    if (!isValidIsoDate(p.effectiveUntil)) errors.push("Effective-until must be a valid date.");
    else if (p.effectiveUntil < p.effectiveFrom) errors.push("Effective-until cannot be before effective-from.");
  }
  if (p.scope === "employee" && !p.userId) errors.push("An employee-specific policy needs an employee.");
  if (p.scope === "organization" && p.userId) errors.push("Organization policies cannot name an employee.");
  if (!p.reason || p.reason.trim().length < 3) errors.push("A reason for the change is required.");
  return errors;
}

const rangesOverlap = (
  a: { from: string; until: string | null },
  b: { from: string; until: string | null },
) => a.from <= (b.until ?? "9999-12-31") && b.from <= (a.until ?? "9999-12-31");

/**
 * Plans a change without touching history before `effectiveFrom`:
 *  - the earlier segment of an overlapped policy is truncated to `effectiveFrom − 1`,
 *  - a policy wholly inside the new range is revoked (kept for audit),
 *  - the part of an overlapped policy that extends beyond a bounded proposal survives as a
 *    tail clone,
 *  - the new version is inserted last.
 * The database re-validates non-overlap in a trigger and under an advisory lock.
 */
export function planShiftPolicyChange(
  existing: readonly ShiftPolicy[],
  proposal: ShiftPolicyProposal,
): PlanResult {
  const errors = validateProposal(proposal);
  if (errors.length > 0) return { ok: false, errors };

  const sameScope = existing.filter(
    (p) =>
      p.scope === proposal.scope &&
      (p.userId ?? null) === (proposal.userId ?? null),
  );
  const expectedMaxVersion = sameScope.reduce((m, p) => Math.max(m, p.version), 0);
  const active = sameScope.filter((p) => p.status === "active");
  const newRange = { from: proposal.effectiveFrom, until: proposal.effectiveUntil };
  const overlapping = active.filter((p) => rangesOverlap({ from: p.effectiveFrom, until: p.effectiveUntil }, newRange));

  // No-op detection: identical to the single policy it would replace.
  if (
    overlapping.length === 1 &&
    overlapping[0]!.shiftStart.slice(0, 5) === minutesToHm(parseTimeToMinutes(proposal.shiftStart)) &&
    overlapping[0]!.shiftEnd.slice(0, 5) === minutesToHm(parseTimeToMinutes(proposal.shiftEnd)) &&
    overlapping[0]!.effectiveFrom <= proposal.effectiveFrom &&
    (overlapping[0]!.effectiveUntil ?? "9999-12-31") >= (proposal.effectiveUntil ?? "9999-12-31")
  ) {
    return { ok: false, errors: ["These timings already apply for the selected period. Nothing to change."] };
  }

  const truncations: ShiftPolicyPlan["truncations"] = [];
  const revocations: string[] = [];
  const inserts: PlannedInsert[] = [];
  const warnings: string[] = [];
  const previous =
    overlapping.slice().sort((a, b) => a.effectiveFrom.localeCompare(b.effectiveFrom))[0] ?? null;

  for (const p of overlapping) {
    const hasHead = p.effectiveFrom < proposal.effectiveFrom;
    const hasTail =
      proposal.effectiveUntil != null &&
      (p.effectiveUntil == null || p.effectiveUntil > proposal.effectiveUntil);
    if (hasHead) truncations.push({ id: p.id, newUntil: addDaysIsoLocal(proposal.effectiveFrom, -1) });
    else revocations.push(p.id);
    if (hasTail) {
      inserts.push({
        scope: p.scope,
        userId: p.userId,
        shiftStart: p.shiftStart,
        shiftEnd: p.shiftEnd,
        effectiveFrom: addDaysIsoLocal(proposal.effectiveUntil!, 1),
        effectiveUntil: p.effectiveUntil,
        reason: `Resumed schedule after temporary change (v${p.version})`,
        kind: "tail",
        supersedesId: p.id,
        previousShiftStart: null,
        previousShiftEnd: null,
      });
    }
  }

  inserts.unshift({
    scope: proposal.scope,
    userId: proposal.userId,
    shiftStart: minutesToHm(parseTimeToMinutes(proposal.shiftStart)),
    shiftEnd: minutesToHm(parseTimeToMinutes(proposal.shiftEnd)),
    effectiveFrom: proposal.effectiveFrom,
    effectiveUntil: proposal.effectiveUntil,
    reason: proposal.reason.trim(),
    kind: "new",
    supersedesId: previous?.id ?? null,
    previousShiftStart: previous?.shiftStart ?? (proposal.scope === "organization" ? BASELINE_SHIFT_START : null),
    previousShiftEnd: previous?.shiftEnd ?? (proposal.scope === "organization" ? BASELINE_SHIFT_END : null),
  });

  if (overlapping.length === 0 && proposal.scope === "organization") {
    warnings.push("No active policy covered this period; the baseline 10:00 AM schedule applied until now.");
  }

  return { ok: true, plan: { truncations, revocations, inserts, expectedMaxVersion, previous }, warnings };
}

/** Applies a plan to an in-memory policy list (used by previews and tests; mirrors the RPC). */
export function applyPlanInMemory(existing: readonly ShiftPolicy[], plan: ShiftPolicyPlan): ShiftPolicy[] {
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
      scope: ins.scope,
      userId: ins.userId,
      shiftStart: ins.shiftStart,
      shiftEnd: ins.shiftEnd,
      effectiveFrom: ins.effectiveFrom,
      effectiveUntil: ins.effectiveUntil,
      status: "active",
      reason: ins.reason,
      version,
      createdBy: null,
      createdAt: null,
      previousShiftStart: ins.previousShiftStart,
      previousShiftEnd: ins.previousShiftEnd,
    });
  }
  return out;
}

/** True when no two active policies of the same scope overlap (invariant checked in tests). */
export function hasNoActiveOverlap(policies: readonly ShiftPolicy[]): boolean {
  const active = policies.filter((p) => p.status === "active");
  for (let i = 0; i < active.length; i++) {
    for (let j = i + 1; j < active.length; j++) {
      const a = active[i]!;
      const b = active[j]!;
      if (a.scope !== b.scope || (a.userId ?? null) !== (b.userId ?? null)) continue;
      if (rangesOverlap({ from: a.effectiveFrom, until: a.effectiveUntil }, { from: b.effectiveFrom, until: b.effectiveUntil })) {
        return false;
      }
    }
  }
  return true;
}

/* ------------------------------------------------------------------ */
/* Impact preview                                                      */
/* ------------------------------------------------------------------ */

export type ImpactAttendanceRow = {
  userId: string;
  name?: string | null;
  workDate: string;
  checkInAt: string | null;
  /** leave / holiday / weekly_off rows are never reclassified as late. */
  exceptionType?: string | null;
  /** Approved attendance correction exists for this day (informational). */
  hasApprovedCorrection?: boolean;
};

export type ImpactChange = {
  userId: string;
  name: string | null;
  workDate: string;
  checkInAt: string;
  before: { status: "on_time" | "late"; lateMinutes: number; shiftStart: string };
  after: { status: "on_time" | "late"; lateMinutes: number; shiftStart: string };
  hasApprovedCorrection: boolean;
};

export type ImpactPreview = {
  rowsEvaluated: number;
  affectedEmployees: number;
  onTimeToLate: number;
  lateToOnTime: number;
  lateMinutesChanged: number;
  unchanged: number;
  skippedExceptions: number;
  withApprovedCorrection: number;
  changes: ImpactChange[];
};

const NON_WORKING_EXCEPTIONS = new Set(["leave", "holiday", "weekly_off"]);

/**
 * Compares derived arrival classification under two policy sets. Pure: the stored
 * check-in instants are only read, never modified, and exception days are skipped.
 */
export function computeAttendanceImpact(
  rows: readonly ImpactAttendanceRow[],
  before: readonly ShiftPolicy[],
  after: readonly ShiftPolicy[],
): ImpactPreview {
  const changes: ImpactChange[] = [];
  let unchanged = 0;
  let skipped = 0;
  let onTimeToLate = 0;
  let lateToOnTime = 0;
  let lateMinutesChanged = 0;
  let withApprovedCorrection = 0;
  let evaluated = 0;

  for (const row of rows) {
    if (!row.checkInAt) continue;
    if (row.exceptionType && NON_WORKING_EXCEPTIONS.has(row.exceptionType)) {
      skipped += 1;
      continue;
    }
    evaluated += 1;
    const b = resolveShiftPolicy(before, row.workDate, row.userId);
    const a = resolveShiftPolicy(after, row.workDate, row.userId);
    const lb = computeLateArrival(row.checkInAt, row.workDate, b.shiftStart);
    const la = computeLateArrival(row.checkInAt, row.workDate, a.shiftStart);
    if (lb.lateMinutes === la.lateMinutes) {
      unchanged += 1;
      continue;
    }
    if (!lb.isLate && la.isLate) onTimeToLate += 1;
    else if (lb.isLate && !la.isLate) lateToOnTime += 1;
    else lateMinutesChanged += 1;
    if (row.hasApprovedCorrection) withApprovedCorrection += 1;
    changes.push({
      userId: row.userId,
      name: row.name ?? null,
      workDate: row.workDate,
      checkInAt: row.checkInAt,
      before: { status: lb.isLate ? "late" : "on_time", lateMinutes: lb.lateMinutes, shiftStart: b.shiftStart },
      after: { status: la.isLate ? "late" : "on_time", lateMinutes: la.lateMinutes, shiftStart: a.shiftStart },
      hasApprovedCorrection: Boolean(row.hasApprovedCorrection),
    });
  }

  return {
    rowsEvaluated: evaluated,
    affectedEmployees: new Set(changes.map((c) => c.userId)).size,
    onTimeToLate,
    lateToOnTime,
    lateMinutesChanged,
    unchanged,
    skippedExceptions: skipped,
    withApprovedCorrection,
    changes,
  };
}

export type SlotImpact = {
  entriesEvaluated: number;
  /** Entries that exactly match a slot under both schedules — no effect. */
  stillAligned: number;
  /** Entries that align under the old schedule but not the new one → marked for review. */
  needsReview: number;
};

/** How already-created hourly entries relate to the new slot boundaries. Never mutates them. */
export function computeSlotImpact(
  entries: readonly SlotEntryLike[],
  oldSlots: readonly GeneratedSlot[],
  newSlots: readonly GeneratedSlot[],
): SlotImpact {
  const oldR = reconcileEntriesWithSlots(oldSlots, entries);
  const newR = reconcileEntriesWithSlots(newSlots, entries);
  const stillAligned = newR.matched.size;
  const newlyMisaligned = new Set(newR.needsReview);
  const needsReview = [...oldR.matched.values()].filter((e) => newlyMisaligned.has(e)).length;
  return { entriesEvaluated: entries.length, stillAligned, needsReview };
}
