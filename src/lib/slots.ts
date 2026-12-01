/**
 * Annotation hourly slots (Asia/Kolkata IST).
 *
 * Slots are GENERATED from the effective shift policy (see `shift/shift-policy.ts`) — there is
 * no fixed 10:00 / 9:30 assumption. `DAY_SLOTS` remains as the *baseline* 10:00–18:00
 * schedule for callers/tests that have not resolved a shift, and for legacy lookups.
 *
 * Breaks are logged separately as break_logs (Lunch 13:30–14:30, Short Break 16:45–17:00).
 * Slots are never removed or shifted to dodge them; instead each slot reports how many of its
 * minutes are scheduled break time (`scheduledBreakMinutes`) and how many minutes require
 * output (`requiredMinutes`). A slot wholly inside a scheduled break is `isScheduledBreakOnly`
 * and needs no production output.
 *
 * Legacy entries logged during 09:00–10:00 remain viewable via `LEGACY_SLOT_09_10`
 * so historical records are never lost or corrupted.
 */
import {
  BASELINE_SHIFT_END,
  BASELINE_SHIFT_START,
  generateDaySlots,
  istMinuteOfInstant,
  scheduledBreakOverlap,
  slotKeyFor,
  type GeneratedSlot,
  type ScheduledBreakKind,
  type ScheduledBreakWindow,
} from "./shift/shift-policy";

export type DaySlot = {
  /** Stable key, e.g. "10-11", "0930-1030" (non-hour-aligned) or legacy "09-10". */
  key: string;
  startHour: number;
  endHour: number;
  label: string;
  isLegacy?: boolean;
  startMinutes: number;
  endMinutes: number;
  durationMinutes: number;
  /** Shorter than 60 minutes (partial final slot). */
  isPartial: boolean;
  scheduledBreakMinutes: number;
  requiredMinutes: number;
  isScheduledBreakOnly: boolean;
  breakKinds: ScheduledBreakKind[];
  breakLabels?: string[] | undefined;
};

export const START_HOUR = 10;
export const END_HOUR = 18;
export const IST_OFFSET_MS = (5 * 60 + 30) * 60_000; // +05:30 IST

function toDaySlot(g: GeneratedSlot): DaySlot {
  return {
    key: g.key,
    startHour: Math.floor(g.startMinutes / 60),
    endHour: Math.ceil(g.endMinutes / 60),
    label: g.label,
    startMinutes: g.startMinutes,
    endMinutes: g.endMinutes,
    durationMinutes: g.durationMinutes,
    isPartial: g.isPartial,
    scheduledBreakMinutes: g.scheduledBreakMinutes,
    requiredMinutes: g.requiredMinutes,
    isScheduledBreakOnly: g.isScheduledBreakOnly,
    breakKinds: g.breakKinds,
    breakLabels: g.breakLabels ?? [],
  };
}

/** Slots for an effective shift (HH:MM strings, IST) and optional dynamic scheduled breaks. */
export function buildDaySlotsForShift(
  shiftStart: string,
  shiftEnd: string,
  scheduledBreaks?: readonly ScheduledBreakWindow[],
): DaySlot[] {
  return generateDaySlots(shiftStart, shiftEnd, scheduledBreaks).map(toDaySlot);
}

/** Baseline 10:00–18:00 schedule (used only when no effective shift is supplied). */
export const DAY_SLOTS: DaySlot[] = buildDaySlotsForShift(BASELINE_SHIFT_START, BASELINE_SHIFT_END);

/** Preserved slot for historical 09:00–10:00 IST entries logged before the shift change. */
export const LEGACY_SLOT_09_10: DaySlot = (() => {
  const overlap = scheduledBreakOverlap(9 * 60, 10 * 60);
  return {
    key: slotKeyFor(9 * 60, 10 * 60),
    startHour: 9,
    endHour: 10,
    label: "9:00–10:00",
    isLegacy: true,
    startMinutes: 9 * 60,
    endMinutes: 10 * 60,
    durationMinutes: 60,
    isPartial: false,
    scheduledBreakMinutes: overlap.minutes,
    requiredMinutes: 60 - overlap.minutes,
    isScheduledBreakOnly: false,
    breakKinds: overlap.kinds,
  };
})();

/**
 * Returns the visible slots for a day.
 * If the day contains an entry logged for the historical 09:00–10:00 slot (and the current
 * schedule does not already include it), that slot is prepended so historical data stays
 * accessible. `slots` defaults to the baseline schedule.
 */
export function getVisibleDaySlots(
  entries?: { started_at: string; ended_at: string }[],
  slots: DaySlot[] = DAY_SLOTS,
): DaySlot[] {
  if (
    entries &&
    !slots.some((s) => s.key === LEGACY_SLOT_09_10.key) &&
    entries.some((e) => slotKeyOf(e.started_at, e.ended_at, slots) === LEGACY_SLOT_09_10.key)
  ) {
    return [LEGACY_SLOT_09_10, ...slots];
  }
  return slots;
}

/**
 * Deterministic UTC boundaries for an Asia/Kolkata (IST) wall-clock slot.
 *
 * For example on 2026-11-18:
 * - 10:00–11:00 IST produces 2026-11-18T04:30:00.000Z to 2026-11-18T05:30:00.000Z
 * - 17:00–18:00 IST produces 2026-11-18T11:30:00.000Z to 2026-11-18T12:30:00.000Z
 * - 09:30–10:30 IST produces 2026-11-18T04:00:00.000Z to 2026-11-18T05:00:00.000Z
 *
 * Evaluates identically regardless of the client or server host time zone.
 */
export function slotRange(workDate: string, slot: DaySlot): { start: Date; end: Date } {
  const midnight = new Date(`${workDate}T00:00:00+05:30`).getTime();
  return {
    start: new Date(midnight + slot.startMinutes * 60_000),
    end: new Date(midnight + slot.endMinutes * 60_000),
  };
}

/**
 * Matches an existing entry back to a slot by its exact IST start minute and duration.
 * `slots` defaults to the baseline schedule; pass the day's effective slots to match
 * non-hour-aligned shifts. Entries that fit no slot return null (they are preserved and
 * surfaced for review elsewhere — never re-timed).
 */
export function slotKeyOf(
  startedAt: string,
  endedAt: string,
  slots: readonly DaySlot[] = DAY_SLOTS,
): string | null {
  const startMs = new Date(startedAt).getTime();
  const endMs = new Date(endedAt).getTime();
  if (isNaN(startMs) || isNaN(endMs)) return null;

  const durationMin = (endMs - startMs) / 60_000;
  const start = istMinuteOfInstant(new Date(startMs));
  if (start.seconds !== 0) return null;

  const hit = slots.find((s) => s.startMinutes === start.minutes && s.durationMinutes === durationMin);
  if (hit) return hit.key;

  if (start.minutes === LEGACY_SLOT_09_10.startMinutes && durationMin === 60) return LEGACY_SLOT_09_10.key;
  return null;
}
