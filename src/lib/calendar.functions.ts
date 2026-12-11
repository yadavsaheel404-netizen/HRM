import { createServerFn } from "@tanstack/react-start";
import { requireSupabaseAuth } from "@/integrations/supabase/auth-middleware";
import {
  buildCalendarMonthGrid,
  buildEmployeeCycleReport,
  DEFAULT_CALENDAR_SETTINGS,
  getAttendanceCycleByKey,
  getAttendanceCycleForDate,
  parseIsoDateParts,
  resolveCalendarDay,
  summariseCalendarCycle,
  toCycleSummaryExportRows,
  toEmployeeDrilldownExportRows,
  type CalendarDayKind,
  type CalendarOverrideRecord,
  type CalendarScopeType,
  type CalendarSettings,
  type EmployeeCycleApprovedRequest,
  type EmployeeCycleAttendanceRow,
  type EmployeeCycleBreakRow,
  type EmployeeCycleDrilldownDay,
  type EmployeeCycleSummary,
} from "./calendar/company-calendar";
import {
  canExportReports,
  canManageCompanyCalendar,
  canViewAttendanceCycles,
} from "./permissions";
import {
  redactActorIdForViewer,
  redactActorNameForViewer,
} from "./privacy/super-admin-anonymity";
import { loadProtectedIdentitySnapshot } from "./privacy/super-admin-anonymity.server";
import { todayIso } from "./timezone";
import { excludeProtectedAccounts } from "./work-type";

type LooseSupabase = {
  from: (table: string) => any;
};

export type CyclePeriodRecord = {
  cycleKey: string;
  cycleLabel: string;
  startDate: string;
  endDate: string;
  status: "open" | "finalized";
  finalizedBy: string | null;
  finalizedByName: string | null;
  finalizedAt: string | null;
  notes: string | null;
};

const EXTENDED_CALENDAR_SELECT =
  "id, calendar_date, kind, label, reason, notes, scope_type, department_id, project_id, work_type, effective_policy, source, created_by, updated_by, updated_at, created_at";
const BASE_CALENDAR_SELECT =
  "id, calendar_date, kind, label, project_id, source, created_at";

export async function loadCalendarSettingsSafe(
  supabase: LooseSupabase,
): Promise<{ settings: CalendarSettings; schemaReady: boolean }> {
  const { isMissingSchemaResourceError } = await import("./schema-compat.server");
  const { data, error } = await supabase
    .from("org_calendar_settings")
    .select("*")
    .eq("id", "default")
    .maybeSingle();

  if (error) {
    if (isMissingSchemaResourceError(error)) {
      return { settings: DEFAULT_CALENDAR_SETTINGS, schemaReady: false };
    }
    throw error;
  }

  if (!data) return { settings: DEFAULT_CALENDAR_SETTINGS, schemaReady: true };
  const weekdays = Array.isArray(data["default_working_weekdays"])
    ? (data["default_working_weekdays"] as number[]).map(Number)
    : [...DEFAULT_CALENDAR_SETTINGS.defaultWorkingWeekdays];

  return {
    settings: {
      defaultWorkingWeekdays: weekdays.length > 0 ? weekdays : [1, 2, 3, 4, 5],
      cycleStartDay: 27,
      cycleEndDay: 26,
      defaultShiftStartIst: String(data["default_shift_start_ist"] ?? "10:00"),
      timezone: "Asia/Kolkata",
    },
    schemaReady: true,
  };
}

export async function loadCalendarOverridesSafe(
  supabase: LooseSupabase,
  fromIso: string,
  toIso: string,
  viewerIsSuperAdmin = false,
): Promise<{ overrides: CalendarOverrideRecord[]; extendedSchema: boolean }> {
  const { isMissingSchemaResourceError } = await import("./schema-compat.server");
  const { loadProfileNames, nameOf } = await import("./profile-names.server");
  const snapshot = await loadProtectedIdentitySnapshot();

  let extendedSchema = true;
  let rows: Record<string, unknown>[] = [];

  const extRes = await supabase
    .from("org_calendar_days")
    .select(EXTENDED_CALENDAR_SELECT)
    .gte("calendar_date", fromIso)
    .lte("calendar_date", toIso)
    .order("calendar_date", { ascending: true })
    .limit(500);

  if (extRes.error) {
    if (!isMissingSchemaResourceError(extRes.error)) throw extRes.error;
    extendedSchema = false;
    const baseRes = await supabase
      .from("org_calendar_days")
      .select(BASE_CALENDAR_SELECT)
      .gte("calendar_date", fromIso)
      .lte("calendar_date", toIso)
      .order("calendar_date", { ascending: true })
      .limit(500);
    if (baseRes.error) throw baseRes.error;
    rows = (baseRes.data ?? []) as Record<string, unknown>[];
  } else {
    rows = (extRes.data ?? []) as Record<string, unknown>[];
  }

  const editorIds = rows
    .flatMap((r) => [r["updated_by"] as string | null, r["created_by"] as string | null])
    .filter((id): id is string => Boolean(id));
  const names = await loadProfileNames(supabase as never, editorIds);

  const overrides: CalendarOverrideRecord[] = rows.map((r) => {
    const rawKind = String(r["kind"] ?? "holiday");
    const kind: CalendarDayKind =
      rawKind === "working_day" || rawKind === "weekly_off" ? rawKind : "holiday";
    const rawScope = String(r["scope_type"] ?? (r["project_id"] ? "project" : "organization"));
    const scopeType: CalendarScopeType =
      rawScope === "department" || rawScope === "work_type" || rawScope === "project"
        ? rawScope
        : "organization";
    const rawUpdatedBy =
      (r["updated_by"] as string | null) ?? (r["created_by"] as string | null) ?? null;
    const updatedBy = redactActorIdForViewer(rawUpdatedBy, snapshot.ids, viewerIsSuperAdmin);

    return {
      id: String(r["id"]),
      calendarDate: String(r["calendar_date"]),
      kind,
      label: (r["label"] as string | null) ?? null,
      reason: (r["reason"] as string | null) ?? null,
      notes: (r["notes"] as string | null) ?? null,
      scopeType,
      departmentId: (r["department_id"] as string | null) ?? null,
      projectId: (r["project_id"] as string | null) ?? null,
      workType: (r["work_type"] as string | null) ?? null,
      effectivePolicy: String(r["effective_policy"] ?? "standard_10_00_ist"),
      source: String(r["source"] ?? "manual"),
      updatedBy,
      updatedByName: updatedBy
        ? redactActorNameForViewer(
            updatedBy,
            nameOf(names, updatedBy),
            snapshot.ids,
            viewerIsSuperAdmin,
            null,
          )
        : null,
      updatedAt: (r["updated_at"] as string | null) ?? (r["created_at"] as string | null) ?? null,
      createdAt: (r["created_at"] as string | null) ?? null,
    };
  });

  return { overrides, extendedSchema };
}

async function loadCyclePeriodSafe(
  supabase: LooseSupabase,
  cycleKey: string,
  viewerIsSuperAdmin = false,
): Promise<{ period: CyclePeriodRecord | null; schemaReady: boolean }> {
  const { isMissingSchemaResourceError } = await import("./schema-compat.server");
  const { loadProfileNames, nameOf } = await import("./profile-names.server");
  const snapshot = await loadProtectedIdentitySnapshot();

  const res = await supabase
    .from("attendance_cycle_periods")
    .select("cycle_key, cycle_label, start_date, end_date, status, finalized_by, finalized_at, notes")
    .eq("cycle_key", cycleKey)
    .maybeSingle();

  if (res.error) {
    if (isMissingSchemaResourceError(res.error)) {
      return { period: null, schemaReady: false };
    }
    throw res.error;
  }
  if (!res.data) return { period: null, schemaReady: true };

  const rawFinBy = res.data["finalized_by"] as string | null;
  const finBy = redactActorIdForViewer(rawFinBy, snapshot.ids, viewerIsSuperAdmin);
  const names = await loadProfileNames(supabase as never, finBy ? [finBy] : []);

  return {
    period: {
      cycleKey: String(res.data["cycle_key"]),
      cycleLabel: String(res.data["cycle_label"]),
      startDate: String(res.data["start_date"]),
      endDate: String(res.data["end_date"]),
      status: res.data["status"] === "finalized" ? "finalized" : "open",
      finalizedBy: finBy,
      finalizedByName: finBy
        ? redactActorNameForViewer(
            finBy,
            nameOf(names, finBy),
            snapshot.ids,
            viewerIsSuperAdmin,
            null,
          )
        : null,
      finalizedAt: (res.data["finalized_at"] as string | null) ?? null,
      notes: (res.data["notes"] as string | null) ?? null,
    },
    schemaReady: true,
  };
}

/** Loads monthly calendar grid data, overrides, settings, and active period metadata. */
export const getCompanyCalendarWorkspace = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .validator(
    (input: {
      year: number;
      month: number;
      departmentId?: string | null;
      workType?: string | null;
    }) => {
      const year = Number(input?.year);
      const month = Number(input?.month);
      if (!Number.isInteger(year) || year < 2020 || year > 2100) {
        throw new Error("A valid year is required.");
      }
      if (!Number.isInteger(month) || month < 1 || month > 12) {
        throw new Error("A valid month (1-12) is required.");
      }
      return {
        year,
        month,
        departmentId: input?.departmentId?.trim() || null,
        workType: input?.workType?.trim() || null,
      };
    },
  )
  .handler(async ({ data, context }) => {
    const { supabase, userId } = context;
    const { loadActor } = await import("./actor.server");
    const actor = await loadActor(supabase, userId);

    const todayIst = todayIso();
    const firstOfMonth = `${data.year}-${String(data.month).padStart(2, "0")}-01`;
    const prevCycle = getAttendanceCycleForDate(firstOfMonth);
    const endOfMonth = `${data.year}-${String(data.month).padStart(2, "0")}-28`;
    const nextCycle = getAttendanceCycleForDate(endOfMonth);
    // Cover overlapping leading/trailing grid days + full 27-26 cycles around month
    const fromWindow = prevCycle.startDate < `${data.year}-01-01` ? prevCycle.startDate : `${data.year}-${String(Math.max(1, data.month - 1)).padStart(2, "0")}-01`;
    const fetchFrom = fromWindow < prevCycle.startDate ? fromWindow : prevCycle.startDate;
    const fetchTo = nextCycle.endDate;

    const [{ settings, schemaReady }, { overrides, extendedSchema }, { period: cyclePeriod }] =
      await Promise.all([
        loadCalendarSettingsSafe(supabase as unknown as LooseSupabase),
        loadCalendarOverridesSafe(
          supabase as unknown as LooseSupabase,
          fetchFrom,
          fetchTo,
          actor.roles.includes("super_admin"),
        ),
        loadCyclePeriodSafe(
          supabase as unknown as LooseSupabase,
          prevCycle.key,
          actor.roles.includes("super_admin"),
        ),
      ]);

    const grid = buildCalendarMonthGrid(
      data.year,
      data.month,
      overrides,
      todayIst,
      {
        departmentId: data.departmentId,
        workType: data.workType,
      },
      settings.defaultWorkingWeekdays,
    );

    const cycleStats = summariseCalendarCycle(
      prevCycle,
      overrides,
      { departmentId: data.departmentId, workType: data.workType },
      settings.defaultWorkingWeekdays,
    );

    return {
      todayIst,
      year: data.year,
      month: data.month,
      settings,
      overrides,
      grid,
      cycleStats,
      cyclePeriod,
      migrationPending: !schemaReady || !extendedSchema,
      permissions: {
        canManage: canManageCompanyCalendar(actor.roles, actor.permissions),
        canViewCycles: canViewAttendanceCycles(actor.roles, actor.permissions),
        canExport: canExportReports(actor.roles, actor.permissions),
      },
    };
  });

/** Creates or updates a single dated override without touching historical attendance records. */
export const saveCalendarDayOverride = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .validator(
    (input: {
      calendarDate: string;
      kind: CalendarDayKind;
      label?: string | null;
      reason?: string | null;
      notes?: string | null;
      scopeType?: "organization" | "department" | "work_type";
      departmentId?: string | null;
      workType?: string | null;
      effectivePolicy?: string | null;
      notifyEmployees?: boolean;
      allowFinalizedOverride?: boolean;
      historicalAdjustmentReason?: string | null;
    }) => {
      parseIsoDateParts(input?.calendarDate ?? "");
      if (
        input.kind !== "working_day" &&
        input.kind !== "weekly_off" &&
        input.kind !== "holiday"
      ) {
        throw new Error("Classification must be Working Day, Weekly Off, or Company Holiday.");
      }
      const label = input.label?.trim() || "";
      if (input.kind === "holiday" && !label) {
        throw new Error("A holiday name is required when declaring a Company Holiday.");
      }
      const scopeType = input.scopeType ?? "organization";
      if (scopeType === "department" && !input.departmentId) {
        throw new Error("Select a department for department-scoped overrides.");
      }
      if (scopeType === "work_type" && !input.workType) {
        throw new Error("Select a work type for work-type-scoped overrides.");
      }
      return {
        calendarDate: input.calendarDate,
        kind: input.kind,
        label:
          label ||
          (input.kind === "holiday"
            ? "Company Holiday"
            : input.kind === "weekly_off"
              ? "Weekly Off"
              : "Special Working Day"),
        reason: input.reason?.trim() || null,
        notes: input.notes?.trim() || null,
        scopeType,
        departmentId: scopeType === "department" ? input.departmentId ?? null : null,
        workType: scopeType === "work_type" ? input.workType ?? null : null,
        effectivePolicy: input.effectivePolicy?.trim() || "standard_10_00_ist",
        notifyEmployees: input.notifyEmployees !== false,
        allowFinalizedOverride: input.allowFinalizedOverride === true,
        historicalAdjustmentReason: input.historicalAdjustmentReason?.trim() || null,
      };
    },
  )
  .handler(async ({ data, context }) => {
    const { supabase, userId } = context;
    const { loadActor } = await import("./actor.server");
    const { writeAudit } = await import("./audit.server");
    const { isMissingSchemaResourceError } = await import("./schema-compat.server");

    const actor = await loadActor(supabase, userId);
    if (!canManageCompanyCalendar(actor.roles, actor.permissions)) {
      throw new Error(
        "Forbidden: only authorized HR, Admin, or Super Admin users may edit the company calendar.",
      );
    }

    const todayIst = todayIso();
    const cycle = getAttendanceCycleForDate(data.calendarDate);
    const { period } = await loadCyclePeriodSafe(supabase as unknown as LooseSupabase, cycle.key);
    if (period?.status === "finalized") {
      if (!data.allowFinalizedOverride || !data.historicalAdjustmentReason) {
        throw new Error(
          `${cycle.label} (${cycle.shortLabel}) is finalized. Confirm historical adjustment authorization and enter an adjustment reason before saving.`,
        );
      }
    }

    const loose = supabase as unknown as LooseSupabase;
    let beforeRow: Record<string, unknown> | null = null;
    let existingId: string | null = null;

    // Look up existing scoped override so repeated saves update cleanly (zero duplicates).
    let findQuery = loose
      .from("org_calendar_days")
      .select("*")
      .eq("calendar_date", data.calendarDate)
      .is("project_id", null);

    if (data.scopeType === "department" && data.departmentId) {
      findQuery = findQuery.eq("scope_type", "department").eq("department_id", data.departmentId);
    } else if (data.scopeType === "work_type" && data.workType) {
      findQuery = findQuery.eq("scope_type", "work_type").eq("work_type", data.workType);
    } else {
      findQuery = findQuery.is("department_id", null);
    }

    const findRes = await findQuery.maybeSingle();
    if (findRes.error && !isMissingSchemaResourceError(findRes.error)) {
      throw findRes.error;
    }
    if (!findRes.error && findRes.data) {
      beforeRow = findRes.data as Record<string, unknown>;
      existingId = String(findRes.data["id"]);
    }

    const fullPayload = {
      calendar_date: data.calendarDate,
      kind: data.kind,
      label: data.label,
      reason: data.reason,
      notes: data.notes,
      scope_type: data.scopeType,
      department_id: data.departmentId,
      project_id: null,
      work_type: data.workType,
      effective_policy: data.effectivePolicy,
      source: "manual",
      updated_by: userId,
      updated_at: new Date().toISOString(),
    };

    const { supabaseAdmin } = await import("@/integrations/supabase/client.server");
    const adminLoose = supabaseAdmin as unknown as LooseSupabase;

    let savedRow: Record<string, unknown> | null = null;
    const writeRes = existingId
      ? await adminLoose
          .from("org_calendar_days")
          .update(fullPayload)
          .eq("id", existingId)
          .select("*")
          .single()
      : await adminLoose
          .from("org_calendar_days")
          .insert({ ...fullPayload, created_by: userId })
          .select("*")
          .single();

    if (writeRes.error) {
      if (isMissingSchemaResourceError(writeRes.error)) {
        if (data.kind === "working_day") {
          throw new Error(
            "Saving Special Working Day overrides requires applying pending migration 20261128120000_company_calendar_and_27_26_attendance_cycles.sql.",
          );
        }
        const legacyPayload = {
          calendar_date: data.calendarDate,
          kind: data.kind,
          label: data.label,
          project_id: null,
          source: "manual",
        };
        const legacyRes = existingId
          ? await supabase
              .from("org_calendar_days")
              .update(legacyPayload as never)
              .eq("id", existingId)
              .select("*")
              .single()
          : await supabase
              .from("org_calendar_days")
              .insert(legacyPayload as never)
              .select("*")
              .single();
        if (legacyRes.error) throw legacyRes.error;
        savedRow = legacyRes.data as Record<string, unknown>;
      } else {
        throw writeRes.error;
      }
    } else {
      savedRow = writeRes.data as Record<string, unknown>;
    }

    const isHistorical = data.calendarDate < todayIst;
    await writeAudit(supabase, {
      actorId: userId,
      action: period?.status === "finalized" ? "calendar.historical_override_saved" : "calendar.override_saved",
      entityType: "org_calendar_day",
      entityId: String(savedRow?.["id"] ?? data.calendarDate),
      detail: {
        calendar_date: data.calendarDate,
        cycle_key: cycle.key,
        before: beforeRow
          ? {
              kind: beforeRow["kind"] ?? null,
              label: beforeRow["label"] ?? null,
              scope_type: beforeRow["scope_type"] ?? "organization",
            }
          : null,
        after: {
          kind: data.kind,
          label: data.label,
          scope_type: data.scopeType,
          effective_policy: data.effectivePolicy,
          reason: data.reason,
        },
        historical_adjustment_reason: data.historicalAdjustmentReason,
        period_status: period?.status ?? "open",
      },
    });

    // Notify employees ONLY for upcoming holiday or special working day (never historical, no bulk emails!)
    let notifiedCount = 0;
    const isSpecialWorking =
      data.kind === "working_day" &&
      resolveCalendarDay(data.calendarDate, []).defaultKind === "weekly_off";

    if (!isHistorical && data.notifyEmployees && (data.kind === "holiday" || isSpecialWorking)) {
      const { notify } = await import("./daily-queries.server");
      const { loadProtectedAccountIds } = await import("./work-type.server");

      const protectedIds = await loadProtectedAccountIds(supabase);
      let empQuery = (supabaseAdmin as unknown as LooseSupabase)
        .from("profiles")
        .select("id, department_id, work_type")
        .eq("employment_status", "active");
      if (data.scopeType === "department" && data.departmentId) {
        empQuery = empQuery.eq("department_id", data.departmentId);
      }
      if (data.scopeType === "work_type" && data.workType) {
        empQuery = empQuery.eq("work_type", data.workType);
      }
      const { data: recipientsRaw } = await empQuery.limit(1000);
      const recipients = (recipientsRaw ?? []) as {
        id: string;
        department_id: string | null;
        work_type: string | null;
      }[];
      const visibleRecipients = excludeProtectedAccounts(recipients, protectedIds).filter(
        (r) => r.id !== userId,
      );

      const notifType =
        data.kind === "holiday" ? "calendar.holiday_declared" : "calendar.special_working_day";
      const title =
        data.kind === "holiday"
          ? `Company Holiday Declared: ${data.label} (${data.calendarDate})`
          : `Special Working Day Scheduled: ${data.calendarDate}`;
      const body =
        data.kind === "holiday"
          ? `${data.label} on ${data.calendarDate} has been marked as a Company Holiday on the organisation calendar.`
          : `${data.calendarDate} has been scheduled as a Special Working Day${data.reason ? ` (${data.reason})` : ""}.`;

      const notifActorId = protectedIds.has(userId) ? null : userId;
      for (const recipient of visibleRecipients) {
        const sent = await notify(supabaseAdmin, {
          userId: recipient.id,
          actorId: notifActorId,
          type: notifType,
          title,
          body,
          entityType: "org_calendar_day",
          entityId: String(savedRow?.["id"] ?? data.calendarDate),
          section: "structure",
          actionLabel: "Open Calendar",
          actionUrl: `/org?tab=structure&date=${data.calendarDate}`,
          metadata: { workDate: data.calendarDate, kind: data.kind },
        });
        if (sent) notifiedCount += 1;
      }
    }

    return {
      ok: true,
      id: String(savedRow?.["id"] ?? ""),
      notifiedCount,
      historicalImpact: isHistorical || period?.status === "finalized",
    };
  });

/** Restores a specific date override back to the default weekly schedule without deleting attendance. */
export const restoreCalendarDateDefault = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .validator(
    (input: {
      overrideId: string;
      calendarDate: string;
      allowFinalizedOverride?: boolean;
      historicalAdjustmentReason?: string | null;
    }) => {
      if (!input?.overrideId) throw new Error("Calendar override id is required.");
      parseIsoDateParts(input?.calendarDate ?? "");
      return {
        overrideId: input.overrideId,
        calendarDate: input.calendarDate,
        allowFinalizedOverride: input.allowFinalizedOverride === true,
        historicalAdjustmentReason: input.historicalAdjustmentReason?.trim() || null,
      };
    },
  )
  .handler(async ({ data, context }) => {
    const { supabase, userId } = context;
    const { loadActor } = await import("./actor.server");
    const { writeAudit } = await import("./audit.server");

    const actor = await loadActor(supabase, userId);
    if (!canManageCompanyCalendar(actor.roles, actor.permissions)) {
      throw new Error(
        "Forbidden: only authorized HR, Admin, or Super Admin users may restore calendar defaults.",
      );
    }

    const cycle = getAttendanceCycleForDate(data.calendarDate);
    const { period } = await loadCyclePeriodSafe(supabase as unknown as LooseSupabase, cycle.key);
    if (period?.status === "finalized") {
      if (!data.allowFinalizedOverride || !data.historicalAdjustmentReason) {
        throw new Error(
          `${cycle.label} is finalized. Confirm historical adjustment authorization and enter an adjustment reason to restore this date.`,
        );
      }
    }

    const { data: beforeRow } = await supabase
      .from("org_calendar_days")
      .select("id, calendar_date, kind, label")
      .eq("id", data.overrideId)
      .maybeSingle();

    const { error } = await supabase.from("org_calendar_days").delete().eq("id", data.overrideId);
    if (error) throw error;

    await writeAudit(supabase, {
      actorId: userId,
      action: "calendar.override_restored_default",
      entityType: "org_calendar_day",
      entityId: data.overrideId,
      detail: {
        calendar_date: data.calendarDate,
        before: beforeRow,
        historical_adjustment_reason: data.historicalAdjustmentReason,
      },
    });

    return { ok: true };
  });

/** Finalizes or reopens a 27–26 attendance/payroll cycle period (HR, Admin, Super Admin only). */
export const setAttendanceCycleStatus = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .validator(
    (input: { cycleKey: string; status: "open" | "finalized"; notes?: string | null }) => {
      const cycle = getAttendanceCycleByKey(input?.cycleKey ?? "");
      if (input.status !== "open" && input.status !== "finalized") {
        throw new Error("Cycle status must be open or finalized.");
      }
      if (input.status === "open" && !input.notes?.trim()) {
        throw new Error("A reason is required when reopening a finalized cycle.");
      }
      return {
        cycle,
        status: input.status,
        notes: input.notes?.trim() || null,
      };
    },
  )
  .handler(async ({ data, context }) => {
    const { supabase, userId } = context;
    const { loadActor } = await import("./actor.server");
    const { writeAudit } = await import("./audit.server");
    const { isMissingSchemaResourceError } = await import("./schema-compat.server");

    const actor = await loadActor(supabase, userId);
    if (!canManageCompanyCalendar(actor.roles, actor.permissions)) {
      throw new Error("Forbidden: only HR, Admin, or Super Admin can lock or reopen cycles.");
    }

    const { supabaseAdmin } = await import("@/integrations/supabase/client.server");
    const adminLoose = supabaseAdmin as unknown as LooseSupabase;

    const payload = {
      cycle_key: data.cycle.key,
      cycle_label: data.cycle.label,
      start_date: data.cycle.startDate,
      end_date: data.cycle.endDate,
      status: data.status,
      finalized_by: data.status === "finalized" ? userId : null,
      finalized_at: data.status === "finalized" ? new Date().toISOString() : null,
      notes: data.notes,
      updated_at: new Date().toISOString(),
    };

    const { error } = await adminLoose
      .from("attendance_cycle_periods")
      .upsert(payload, { onConflict: "cycle_key" });

    if (error) {
      if (isMissingSchemaResourceError(error)) {
        throw new Error(
          "Cycle finalization requires applying migration 20261128120000_company_calendar_and_27_26_attendance_cycles.sql.",
        );
      }
      throw error;
    }

    await writeAudit(supabase, {
      actorId: userId,
      action: data.status === "finalized" ? "calendar.cycle_finalized" : "calendar.cycle_reopened",
      entityType: "attendance_cycle_period",
      entityId: data.cycle.key,
      detail: {
        cycle_label: data.cycle.label,
        start_date: data.cycle.startDate,
        end_date: data.cycle.endDate,
        notes: data.notes,
      },
    });

    return { ok: true, status: data.status };
  });

type CycleFilterArgs = {
  cycleKey: string;
  search?: string | null | undefined;
  departmentId?: string | null | undefined;
  workType?: string | null | undefined;
  category?: string | null | undefined;
  targetUserId?: string | null | undefined;
};

async function computeCycleDatasetForActor(
  supabase: Parameters<typeof import("./actor.server").loadActor>[0],
  userId: string,
  args: CycleFilterArgs,
) {
  const { loadActor } = await import("./actor.server");
  const { resolveSupervisorScope } = await import("./schema-compat.server");
  const { loadProtectedAccountIds } = await import("./work-type.server");
  const { supabaseAdmin } = await import("@/integrations/supabase/client.server");

  const actor = await loadActor(supabase, userId);
  if (!canViewAttendanceCycles(actor.roles, actor.permissions)) {
    throw new Error(
      "Forbidden: 27–26 attendance cycle summaries are restricted to HR, Admin, Super Admin, Founder, and scoped Managers.",
    );
  }

  const cycle = getAttendanceCycleByKey(args.cycleKey);
  const todayIst = todayIso();
  const hasOrgWideRead =
    actor.roles.includes("super_admin") ||
    actor.roles.includes("founder") ||
    actor.roles.includes("hr") ||
    actor.roles.includes("admin") ||
    actor.permissions.includes("attendance:read:all");

  const scope = hasOrgWideRead ? null : await resolveSupervisorScope(supabase, userId, actor.roles);

  const [
    { settings },
    { overrides },
    { period: cyclePeriod },
    protectedIds,
    deptsRes,
    profilesRes,
    attRes,
    reqRes,
  ] = await Promise.all([
    loadCalendarSettingsSafe(supabase as unknown as LooseSupabase),
    loadCalendarOverridesSafe(
      supabase as unknown as LooseSupabase,
      cycle.startDate,
      cycle.endDate,
      actor.roles.includes("super_admin"),
    ),
    loadCyclePeriodSafe(
      supabase as unknown as LooseSupabase,
      cycle.key,
      actor.roles.includes("super_admin"),
    ),
    loadProtectedAccountIds(supabase),
    supabaseAdmin.from("departments").select("id, name").order("name"),
    (supabaseAdmin as unknown as LooseSupabase)
      .from("profiles")
      .select(
        "id, full_name, employee_code, work_email, department_id, work_type, category, designation, joining_date, employment_status",
      )
      .order("full_name"),
    supabaseAdmin
      .from("attendance_days")
      .select("id, user_id, work_date, work_mode, check_in_at, check_out_at, required_minutes, exception_type")
      .gte("work_date", cycle.startDate)
      .lte("work_date", cycle.endDate)
      .limit(5000),
    import("./requests/requests-schema.server").then(({ queryRequestsSafe }) =>
      queryRequestsSafe(supabaseAdmin, (table, cols) =>
        table
          .select(cols)
          .eq("status", "approved")
          .lte("start_date", cycle.endDate)
          .gte("end_date", cycle.startDate)
          .limit(2000),
      ),
    ),
  ]);

  if (profilesRes.error) throw profilesRes.error;
  if (attRes.error) throw attRes.error;

  type ProfileCycleRow = {
    id: string;
    full_name: string;
    employee_code: string | null;
    work_email: string | null;
    department_id: string | null;
    work_type: string | null;
    category: string;
    designation: string | null;
    joining_date: string | null;
    employment_status: string | null;
  };

  const deptNameById = new Map((deptsRes.data ?? []).map((d) => [d.id, d.name]));

  // Never include protected Super Admin identities in ordinary cycle summaries or exports.
  const rawProfiles = excludeProtectedAccounts(
    (profilesRes.data ?? []) as ProfileCycleRow[],
    protectedIds,
  );
  const attByUser = new Map<string, EmployeeCycleAttendanceRow[]>();
  const dayIds: string[] = [];

  for (const row of attRes.data ?? []) {
    if (protectedIds.has(row.user_id)) continue;
    if (scope && !scope.scopedUserIds.has(row.user_id)) continue;
    dayIds.push(row.id);
    const list = attByUser.get(row.user_id) ?? [];
    list.push({
      id: row.id,
      work_date: row.work_date,
      work_mode: row.work_mode,
      check_in_at: row.check_in_at,
      check_out_at: row.check_out_at,
      required_minutes: row.required_minutes ?? 480,
      exception_type: row.exception_type ?? "none",
    });
    attByUser.set(row.user_id, list);
  }

  const reqByUser = new Map<string, EmployeeCycleApprovedRequest[]>();
  for (const r of reqRes.rows ?? []) {
    const list = reqByUser.get(r.user_id) ?? [];
    list.push({
      id: r.id,
      request_type: r.request_type,
      start_date: r.start_date,
      end_date: r.end_date,
      status: r.status,
      duration_type: r.duration_type,
      half_day_session: r.half_day_session,
    });
    reqByUser.set(r.user_id, list);
  }

  const [breaksRes, eodsRes] = await Promise.all([
    dayIds.length > 0
      ? supabaseAdmin
          .from("break_logs")
          .select("id, day_id, category, started_at, ended_at, expected_end_at, allowed_minutes, is_legacy")
          .in("day_id", dayIds.slice(0, 4000))
      : Promise.resolve({ data: [] as EmployeeCycleBreakRow[], error: null }),
    dayIds.length > 0
      ? supabaseAdmin
          .from("eod_reports")
          .select("day_id, status")
          .in("day_id", dayIds.slice(0, 4000))
      : Promise.resolve({ data: [] as { day_id: string; status: string }[], error: null }),
  ]);

  const breaksByDayId = new Map<string, EmployeeCycleBreakRow[]>();
  for (const b of (breaksRes.data ?? []) as EmployeeCycleBreakRow[]) {
    const list = breaksByDayId.get(b.day_id) ?? [];
    list.push(b);
    breaksByDayId.set(b.day_id, list);
  }
  const eodStatusByDayId = new Map<string, string>(
    (eodsRes.data ?? []).map((e) => [e.day_id, e.status]),
  );

  const searchLower = args.search?.trim().toLowerCase() || "";
  const now = new Date();
  const [{ loadShiftPolicies }, { loadBreakPolicies }] = await Promise.all([
    import("./shift/shift-policy.server"),
    import("./breaks/break-policy.server"),
  ]);
  const [{ policies: shiftPolicies }, { policies: breakPolicies }] = await Promise.all([
    loadShiftPolicies(supabase as unknown as LooseSupabase),
    loadBreakPolicies(supabase as unknown as LooseSupabase),
  ]);

  const reports: { summary: EmployeeCycleSummary; days: EmployeeCycleDrilldownDay[] }[] = [];

  for (const p of rawProfiles) {
    if (args.targetUserId && p.id !== args.targetUserId) continue;
    if (scope && !scope.scopedUserIds.has(p.id)) continue;

    const hasAttendanceInCycle = attByUser.has(p.id);
    if (p.employment_status !== "active" && !hasAttendanceInCycle && !args.targetUserId) {
      continue;
    }
    if (args.departmentId && p.department_id !== args.departmentId) continue;
    if (args.workType && (p.work_type ?? "general") !== args.workType) continue;
    if (args.category && p.category !== args.category) continue;

    if (searchLower) {
      const hay = `${p.full_name} ${p.employee_code ?? ""} ${p.work_email ?? ""}`.toLowerCase();
      if (!hay.includes(searchLower)) continue;
    }

    const empReport = buildEmployeeCycleReport({
      cycle,
      todayIst,
      employee: {
        userId: p.id,
        employeeCode: p.employee_code,
        fullName: p.full_name,
        workEmail: p.work_email,
        departmentId: p.department_id,
        departmentName: p.department_id ? (deptNameById.get(p.department_id) ?? null) : null,
        workType: p.work_type ?? "general",
        category: p.category,
        designation: p.designation,
        joiningDate: p.joining_date,
      },
      overrides,
      attendanceDays: attByUser.get(p.id) ?? [],
      breaksByDayId,
      approvedRequests: reqByUser.get(p.id) ?? [],
      eodStatusByDayId,
      workingWeekdays: settings.defaultWorkingWeekdays,
      shiftPolicies,
      breakPolicies,
      now,
    });

    reports.push(empReport);
  }

  const calendarStats = summariseCalendarCycle(
    cycle,
    overrides,
    { departmentId: args.departmentId, workType: args.workType },
    settings.defaultWorkingWeekdays,
  );

  return {
    actor,
    cycle,
    cyclePeriod,
    calendarStats,
    reports,
    departments: deptsRes.data ?? [],
  };
}

/** Returns organization/department/work-type attendance summary for any 27–26 cycle. */
export const getAttendanceCycleSummary = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .validator(
    (input: {
      cycleKey: string;
      search?: string | null;
      departmentId?: string | null;
      workType?: string | null;
      category?: string | null;
    }) => {
      getAttendanceCycleByKey(input?.cycleKey ?? "");
      return {
        cycleKey: input.cycleKey,
        search: input.search ?? null,
        departmentId: input.departmentId || null,
        workType: input.workType || null,
        category: input.category || null,
      };
    },
  )
  .handler(async ({ data, context }) => {
    const dataset = await computeCycleDatasetForActor(context.supabase, context.userId, data);
    const summaries = dataset.reports.map((r) => r.summary);

    const totals = summaries.reduce(
      (acc, s) => ({
        employees: acc.employees + 1,
        presentDays: acc.presentDays + s.presentDays,
        absentDays: acc.absentDays + s.absentDays,
        lateDays: acc.lateDays + s.lateDays,
        halfDays: acc.halfDays + s.halfDays,
        approvedLeaveDays: acc.approvedLeaveDays + s.approvedLeaveDays,
        wfhDays: acc.wfhDays + s.wfhDays,
        attendanceCorrections: acc.attendanceCorrections + s.attendanceCorrections,
        missedCheckOuts: acc.missedCheckOuts + s.missedCheckOuts,
        breakComplianceIssues: acc.breakComplianceIssues + s.breakComplianceIssues,
        totalWorkedMinutes: acc.totalWorkedMinutes + s.totalWorkedMinutes,
      }),
      {
        employees: 0,
        presentDays: 0,
        absentDays: 0,
        lateDays: 0,
        halfDays: 0,
        approvedLeaveDays: 0,
        wfhDays: 0,
        attendanceCorrections: 0,
        missedCheckOuts: 0,
        breakComplianceIssues: 0,
        totalWorkedMinutes: 0,
      },
    );

    return {
      cycle: dataset.cycle,
      cyclePeriod: dataset.cyclePeriod,
      calendarStats: dataset.calendarStats,
      totals: {
        ...totals,
        totalWorkedHours: Math.round((totals.totalWorkedMinutes / 60) * 100) / 100,
      },
      employees: summaries,
      departments: dataset.departments,
    };
  });

/** Returns full date-wise 27–26 drilldown for a single authorized employee. */
export const getEmployeeCycleDrilldown = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .validator((input: { cycleKey: string; userId: string }) => {
    getAttendanceCycleByKey(input?.cycleKey ?? "");
    if (!input?.userId) throw new Error("Employee ID is required.");
    return { cycleKey: input.cycleKey, userId: input.userId };
  })
  .handler(async ({ data, context }) => {
    const dataset = await computeCycleDatasetForActor(context.supabase, context.userId, {
      cycleKey: data.cycleKey,
      targetUserId: data.userId,
    });
    const match = dataset.reports[0];
    if (!match) {
      throw new Error("Employee cycle record not found or not accessible in your scope.");
    }
    return {
      cycle: dataset.cycle,
      cyclePeriod: dataset.cyclePeriod,
      summary: match.summary,
      days: match.days,
    };
  });

/** Produces CSV/XLSX-ready rows from the exact same 27–26 backend calculation engine. */
export const exportAttendanceCycleData = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .validator(
    (input: {
      cycleKey: string;
      mode: "summary" | "employee_drilldown";
      departmentId?: string | null;
      workType?: string | null;
      category?: string | null;
      search?: string | null;
      targetUserId?: string | null;
    }) => {
      getAttendanceCycleByKey(input?.cycleKey ?? "");
      if (input.mode !== "summary" && input.mode !== "employee_drilldown") {
        throw new Error("Export mode must be summary or employee_drilldown.");
      }
      if (input.mode === "employee_drilldown" && !input.targetUserId) {
        throw new Error("Select an employee for drilldown export.");
      }
      return input;
    },
  )
  .handler(async ({ data, context }) => {
    const { writeAudit } = await import("./audit.server");
    const dataset = await computeCycleDatasetForActor(context.supabase, context.userId, {
      cycleKey: data.cycleKey,
      departmentId: data.departmentId ?? null,
      workType: data.workType ?? null,
      category: data.category ?? null,
      search: data.search ?? null,
      targetUserId: data.targetUserId ?? null,
    });

    if (!canExportReports(dataset.actor.roles, dataset.actor.permissions)) {
      throw new Error("Forbidden: exports are limited to Super Admin, Founder, HR, Admin, and scoped Managers.");
    }

    const rows =
      data.mode === "summary"
        ? toCycleSummaryExportRows(dataset.reports.map((r) => r.summary))
        : dataset.reports[0]
          ? toEmployeeDrilldownExportRows(dataset.reports[0].summary, dataset.reports[0].days)
          : [];

    await writeAudit(context.supabase, {
      actorId: context.userId,
      action: "attendance.cycle_exported",
      entityType: "attendance_cycle_period",
      entityId: dataset.cycle.key,
      detail: {
        mode: data.mode,
        rows: rows.length,
        department_id: data.departmentId ?? null,
        work_type: data.workType ?? null,
        category: data.category ?? null,
      },
    });

    return {
      cycle: dataset.cycle,
      rows,
    };
  });

/** Lightweight personal workspace summary for `/my-day`: today's calendar status & next holidays. */
export const getMyUpcomingCalendarHighlights = createServerFn({ method: "GET" })
  .middleware([requireSupabaseAuth])
  .handler(async ({ context }) => {
    const { supabase, userId } = context;
    const todayIst = todayIso();
    const currentCycle = getAttendanceCycleForDate(todayIst);
    const { data: profileRaw } = await (supabase as unknown as LooseSupabase)
      .from("profiles")
      .select("department_id, work_type")
      .eq("id", userId)
      .maybeSingle();
    const profile = profileRaw as {
      department_id: string | null;
      work_type: string | null;
    } | null;

    const snapshot = await loadProtectedIdentitySnapshot();
    const viewerIsSuperAdmin = snapshot.ids.has(userId);
    const [{ settings }, { overrides }] = await Promise.all([
      loadCalendarSettingsSafe(supabase as unknown as LooseSupabase),
      loadCalendarOverridesSafe(
        supabase as unknown as LooseSupabase,
        todayIst,
        currentCycle.endDate > todayIst ? currentCycle.endDate : todayIst,
        viewerIsSuperAdmin,
      ),
    ]);

    const scope = {
      departmentId: profile?.department_id ?? null,
      workType: profile?.work_type ?? null,
    };

    const todayResolved = resolveCalendarDay(
      todayIst,
      overrides,
      scope,
      settings.defaultWorkingWeekdays,
    );

    const upcomingOverrides = overrides
      .filter(
        (ov) =>
          ov.calendarDate >= todayIst &&
          (ov.kind === "holiday" ||
            resolveCalendarDay(ov.calendarDate, [ov], scope, settings.defaultWorkingWeekdays)
              .isSpecialWorkingDay),
      )
      .slice(0, 4);

    return {
      todayIst,
      currentCycle,
      today: todayResolved,
      upcomingHighlights: upcomingOverrides.map((ov) => ({
        date: ov.calendarDate,
        kind: ov.kind,
        label: ov.label ?? (ov.kind === "holiday" ? "Company Holiday" : "Special Working Day"),
      })),
    };
  });
