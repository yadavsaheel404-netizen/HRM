import { createServerFn } from "@tanstack/react-start";
import type { SupabaseClient } from "@supabase/supabase-js";
import { requireSupabaseAuth } from "@/integrations/supabase/auth-middleware";
import { supabaseAdmin } from "@/integrations/supabase/client.server";
import { loadActor } from "../actor.server";
import { writeAudit } from "../audit.server";
import { getAttendanceCycleForDate } from "../calendar/company-calendar";
import { notify } from "../daily-queries.server";
import {
  classifyDeviceCategory,
  type GeofenceFailureCategory,
} from "../geo";
import { loadActiveOffices } from "../locations.server";
import { loadProtectedAccountIds } from "../work-type.server";
import { redactEntrySourceForViewer } from "../privacy/super-admin-anonymity";
import { isMissingSchemaResourceError } from "../schema-compat.server";
import { loadShiftPolicies } from "../shift/shift-policy.server";
import { formatMinutes12, parseTimeToMinutes, resolveShiftPolicy } from "../shift/shift-policy";
import { loadBreakPolicies, loadResolvedBreaksForEmployee } from "../breaks/break-policy.server";
import { resolveApplicableBreakPolicies, toScheduledBreakWindows } from "../breaks/break-policy";
import { resolveEffectiveDailySchedule } from "../requests/half-day";
import {
  loadApprovedRequestsForUserDate,
  queryRequestsSafe,
  type SafeRequestRecord,
} from "../requests/requests-schema.server";
import { todayIso } from "../timezone";
import { evaluateMorningPunctuality } from "./attendance-monitoring";
import {
  canManageManualAttendance,
  deduplicateBulkEntries,
  formatEntrySourceLabel,
  resolveManualEntrySource,
  validateManualAttendanceInput,
  type ManualAttendanceActionInput,
  type ManualAttendanceActionType,
} from "./manual-attendance";

// eslint-disable-next-line @typescript-eslint/no-explicit-any
const admin = supabaseAdmin as unknown as SupabaseClient<any>;

export async function recordGeofenceAttemptInternal(params: {
  userId: string;
  workDate: string;
  officeId?: string | null;
  configuredRadiusM?: number | null;
  calculatedDistanceM?: number | null;
  reportedAccuracyM?: number | null;
  readingAgeMs?: number | null;
  failureCategory: GeofenceFailureCategory;
  deviceCategory?: string | null;
  finalAttendanceId?: string | null;
}): Promise<void> {
  try {
    const { error } = await admin.from("geofence_checkin_attempts").insert({
      user_id: params.userId,
      work_date: params.workDate,
      office_location_id: params.officeId ?? null,
      configured_radius_m: params.configuredRadiusM ?? null,
      calculated_distance_m: params.calculatedDistanceM ?? null,
      reported_accuracy_m: params.reportedAccuracyM ?? null,
      reading_age_ms: params.readingAgeMs ?? null,
      failure_category: params.failureCategory,
      device_category: params.deviceCategory ?? null,
      retry_succeeded: params.failureCategory === "verified",
      final_attendance_id: params.finalAttendanceId ?? null,
    });
    if (error && !isMissingSchemaResourceError(error)) {
      console.error("[geofence-attempt] failed to log attempt", error);
    }

    // If this check-in succeeded, mark any earlier failed attempts on the same day as retry_succeeded=true
    if (params.failureCategory === "verified" && params.finalAttendanceId) {
      await admin
        .from("geofence_checkin_attempts")
        .update({
          retry_succeeded: true,
          final_attendance_id: params.finalAttendanceId,
        })
        .eq("user_id", params.userId)
        .eq("work_date", params.workDate)
        .eq("retry_succeeded", false);
    }
  } catch (err) {
    console.error("[geofence-attempt] unexpected error", err);
  }
}

export const logClientGeofenceFailure = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .validator(
    (input: {
      failureCategory: GeofenceFailureCategory;
      accuracyMeters?: number | null;
      readingAgeMs?: number | null;
      userAgent?: string | null;
      platform?: string | null;
    }) => input,
  )
  .handler(async ({ data, context }) => {
    await recordGeofenceAttemptInternal({
      userId: context.userId,
      workDate: todayIso(),
      failureCategory: data.failureCategory,
      reportedAccuracyM: data.accuracyMeters ?? null,
      readingAgeMs: data.readingAgeMs ?? null,
      deviceCategory: classifyDeviceCategory(data.userAgent, data.platform),
    });
    return { ok: true };
  });

async function resolveTargetScheduleAndCycle(userId: string, workDate: string) {
  const [
    { policies: shiftPolicies },
    { scheduledBreaks },
    approvedReqsRes,
    existingDayRes,
    offices,
    cycleRes,
  ] = await Promise.all([
    loadShiftPolicies(admin),
    loadResolvedBreaksForEmployee(admin, userId, workDate),
    loadApprovedRequestsForUserDate(admin, userId, workDate),
    admin
      .from("attendance_days")
      .select("*")
      .eq("user_id", userId)
      .eq("work_date", workDate)
      .maybeSingle(),
    loadActiveOffices(supabaseAdmin),
    admin
      .from("attendance_cycle_periods")
      .select("cycle_key, status")
      .eq("cycle_key", getAttendanceCycleForDate(workDate).key)
      .maybeSingle(),
  ]);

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

  const cycle = getAttendanceCycleForDate(workDate);
  const cycleIsFinalized =
    !cycleRes.error && cycleRes.data?.status === "finalized";

  return {
    shift,
    dailySchedule,
    existingDay: existingDayRes.data ?? null,
    offices,
    cycle,
    cycleIsFinalized,
  };
}

export const previewManualAttendance = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .validator(
    (input: {
      targetUserId: string;
      workDate: string;
      actionType?: ManualAttendanceActionType;
      actualTimeHm?: string | null;
    }) => {
      if (!input?.targetUserId) throw new Error("Select an employee.");
      if (!input?.workDate || !/^\d{4}-\d{2}-\d{2}$/.test(input.workDate)) {
        throw new Error("Pick a valid work date.");
      }
      return input;
    },
  )
  .handler(async ({ data, context }) => {
    const { supabase, userId } = context;
    const [actor, protectedIds] = await Promise.all([
      loadActor(supabase, userId),
      loadProtectedAccountIds(supabase),
    ]);

    if (!canManageManualAttendance(actor.roles, actor.permissions)) {
      throw new Error("Forbidden: only authorized HR, Admin, or Super Admin users may preview manual attendance.");
    }

    if (protectedIds.has(data.targetUserId) && !actor.roles.includes("super_admin")) {
      throw new Error("Employee profile not found.");
    }

    const { data: targetProfile, error: profErr } = await admin
      .from("profiles")
      .select("id, full_name, employee_code, employment_status, department_id, departments(name)")
      .eq("id", data.targetUserId)
      .maybeSingle();
    if (profErr) throw profErr;
    if (!targetProfile) throw new Error("Employee profile not found.");

    const ctx = await resolveTargetScheduleAndCycle(data.targetUserId, data.workDate);

    let previewArrivalStatus: string | null = null;
    let previewMinutesLate = 0;
    let previewDisplayLabel: string | null = null;
    if (data.actualTimeHm && /^([01]\d|2[0-3]):([0-5]\d)/.test(data.actualTimeHm)) {
      const checkInIso = `${data.workDate}T${data.actualTimeHm.slice(0, 5)}:00+05:30`;
      const punctuality = evaluateMorningPunctuality(
        checkInIso,
        data.workDate,
        new Date(),
        ctx.dailySchedule.hasFullDayLeave ? "leave" : "none",
        ctx.dailySchedule.effectiveRequiredCheckIn,
      );
      previewArrivalStatus = punctuality.arrivalStatus;
      previewMinutesLate = punctuality.minutesLate;
      previewDisplayLabel = punctuality.displayLabel;
    }

    const viewerIsSuperAdmin = actor.roles.includes("super_admin");
    const redactedPreviewSource = ctx.existingDay
      ? redactEntrySourceForViewer(
          ctx.existingDay.entry_source ?? "geofence_verified",
          viewerIsSuperAdmin,
          formatEntrySourceLabel,
        )
      : null;

    return {
      employee: {
        id: targetProfile.id,
        fullName: targetProfile.full_name,
        employeeCode: targetProfile.employee_code,
        employmentStatus: targetProfile.employment_status,
        departmentName: (targetProfile.departments as { name?: string } | null)?.name ?? null,
      },
      workDate: data.workDate,
      scheduledReportingTimeIst: `${formatMinutes12(parseTimeToMinutes(ctx.dailySchedule.effectiveRequiredCheckIn))} IST`,
      scheduledShiftRange: ctx.shift.rangeLabel,
      hasFullDayLeave: ctx.dailySchedule.hasFullDayLeave,
      halfDayLeaveSession: ctx.dailySchedule.halfDayLeaveSession,
      halfDayWfhSession: ctx.dailySchedule.halfDayWfhSession,
      effectiveRequiredMinutes: ctx.dailySchedule.effectiveRequiredMinutes,
      cycleKey: ctx.cycle.key,
      cycleLabel: ctx.cycle.label,
      cycleIsFinalized: ctx.cycleIsFinalized,
      existingDay: ctx.existingDay && redactedPreviewSource
        ? {
          id: ctx.existingDay.id,
          workMode: ctx.existingDay.work_mode,
          checkInAt: ctx.existingDay.check_in_at,
          checkOutAt: ctx.existingDay.check_out_at,
          locationStatus: ctx.existingDay.location_status,
          officeLocationId: ctx.existingDay.office_location_id,
          entrySource: redactedPreviewSource.entrySource,
          entrySourceLabel: redactedPreviewSource.entrySourceLabel,
          manualCorrectionCount: ctx.existingDay.manual_correction_count ?? 0,
        }
        : null,
      offices: ctx.offices.map((o) => ({
        id: o.id,
        name: o.name,
        radiusMeters: o.radius_meters,
      })),
      previewArrival: data.actualTimeHm
        ? {
          arrivalStatus: previewArrivalStatus,
          minutesLate: previewMinutesLate,
          displayLabel: previewDisplayLabel,
        }
        : null,
      isSelfTarget: data.targetUserId === userId,
    };
  });

export type RecordManualAttendanceInput = {
  targetUserId: string;
  workDate: string;
  actionType?: ManualAttendanceActionInput;
  actualTimeHm: string;
  workMode?: "wfo" | "wfh" | "hybrid" | "client_location" | "field_work";
  officeLocationId?: string | null;
  reason?: string | null;
  evidenceRemarks?: string | null;
  confirmedVerified?: boolean;
  confirmOverwrite?: boolean;
  finalizedOverrideApproved?: boolean;
};

type ExistingAttendanceDayRow = {
  id: string;
  user_id: string;
  work_date: string;
  work_mode: string;
  check_in_at: string | null;
  check_out_at: string | null;
  location_status: string | null;
  office_location_id: string | null;
  entry_source?: string | null;
  required_minutes?: number | null;
  manual_correction_count?: number | null;
};

type PersistSingleWriteArgs = {
  supabase: SupabaseClient<any>;
  actorUserId: string;
  actorRoles: readonly string[];
  actorPermissions: readonly string[];
  targetProfile: {
    id: string;
    full_name: string | null;
    employee_code: string | null;
    employment_status: string | null;
  };
  targetIsProtected: boolean;
  workDate: string;
  todayIst: string;
  actionType: ManualAttendanceActionInput;
  actualTimeHm: string;
  workMode: "wfo" | "wfh" | "hybrid" | "client_location" | "field_work";
  officeLocationId: string | null;
  reason: string | null;
  evidenceRemarks: string | null;
  confirmOverwrite: boolean;
  finalizedOverrideApproved: boolean;
  dailySchedule: ReturnType<typeof resolveEffectiveDailySchedule>;
  existingDay: ExistingAttendanceDayRow | null;
  offices: Array<{ id: string; name: string; radius_meters: number }>;
  cycle: { key: string; label: string };
  cycleIsFinalized: boolean;
  auditPrefix?: string;
};

async function persistSingleManualAttendanceRecord(args: PersistSingleWriteArgs) {
  const {
    supabase,
    actorUserId,
    actorRoles,
    actorPermissions,
    targetProfile,
    targetIsProtected,
    workDate,
    todayIst,
    actionType,
    actualTimeHm,
    workMode,
    officeLocationId,
    reason,
    evidenceRemarks,
    confirmOverwrite,
    finalizedOverrideApproved,
    dailySchedule,
    existingDay,
    offices,
    cycle,
    cycleIsFinalized,
    auditPrefix = "attendance",
  } = args;

  const resolvedOfficeId =
    workMode === "wfo"
      ? (officeLocationId ?? (existingDay?.office_location_id as string | null) ?? offices[0]?.id ?? null)
      : null;

  const validation = validateManualAttendanceInput({
    actorUserId,
    actorRoles,
    actorPermissions,
    targetUserId: targetProfile.id,
    targetIsProtectedSuperAdmin: targetIsProtected,
    targetEmploymentStatus: targetProfile.employment_status ?? "active",
    workDate,
    todayIst,
    actionType,
    actualTimeHm,
    workMode,
    officeLocationId: resolvedOfficeId,
    hasActiveOffices: offices.length > 0,
    reason,
    evidenceRemarks,
    confirmedVerified: true,
    confirmOverwrite,
    existingCheckInAt: (existingDay?.check_in_at as string | null) ?? null,
    existingCheckOutAt: (existingDay?.check_out_at as string | null) ?? null,
    hasFullDayApprovedLeave: dailySchedule.hasFullDayLeave,
    effectiveShiftStartHm: dailySchedule.effectiveRequiredCheckIn,
    cycleIsFinalized,
    finalizedOverrideApproved,
  });

  if (!validation.ok) {
    return { ok: false as const, message: validation.message };
  }

  const nowIso = new Date().toISOString();
  const entrySource = resolveManualEntrySource(actorRoles);
  const actorRole = actorRoles.includes("super_admin")
    ? "super_admin"
    : actorRoles.includes("hr")
      ? "hr"
      : "admin";
  const isCheckInAction =
    validation.resolvedActionType === "manual_check_in" ||
    validation.resolvedActionType === "correct_check_in";
  const existing = existingDay;

  const previousValues = existing
    ? {
      check_in_at: existing.check_in_at,
      check_out_at: existing.check_out_at,
      work_mode: existing.work_mode,
      location_status: existing.location_status,
      office_location_id: existing.office_location_id,
      entry_source: existing.entry_source ?? "geofence_verified",
      required_minutes: existing.required_minutes,
    }
    : null;

  const isSuperAdminActor = actorRole === "super_admin";
  // Keep public attendance_days free of Super Admin actor attribution; real actor
  // identity is recorded strictly in attendance_manual_corrections & audit_logs.
  const publicEntrySource = isSuperAdminActor ? "approved_attendance_correction" : entrySource;

  const basePatch: Record<string, unknown> = {
    user_id: targetProfile.id,
    work_date: workDate,
    work_mode: workMode,
    office_location_id: workMode === "wfo" ? resolvedOfficeId : null,
    // Explicitly never mark HR/Admin manual attendance as GPS geofence verified!
    location_status: "not_required",
    exception_note: isSuperAdminActor
      ? validation.auditReason
      : `[${formatEntrySourceLabel(entrySource)}] ${validation.auditReason}`,
  };

  if (isCheckInAction) {
    basePatch["check_in_at"] = validation.verifiedTimestampIso;
    basePatch["required_minutes"] =
      dailySchedule.effectiveRequiredMinutes > 0
        ? dailySchedule.effectiveRequiredMinutes
        : (existing?.required_minutes ?? 480);
  } else {
    basePatch["check_out_at"] = validation.verifiedTimestampIso;
  }

  const prevCount = Number(existing?.manual_correction_count ?? 0);
  const extendedPatch: Record<string, unknown> = {
    ...basePatch,
    entry_source: publicEntrySource,
    manual_corrected_by: isSuperAdminActor ? null : actorUserId,
    manual_corrected_at: nowIso,
    manual_correction_reason: validation.auditReason,
    manual_correction_evidence: isSuperAdminActor ? "Attendance updated" : validation.auditEvidence,
    manual_correction_count: prevCount + 1,
  };

  const writeAttendanceRow = async (payload: Record<string, unknown>) => {
    if (existing) {
      return admin.from("attendance_days").update(payload).eq("id", existing.id).select("*").single();
    }
    const ins = await admin.from("attendance_days").insert(payload).select("*").single();
    if (ins.error && (ins.error as { code?: string }).code === "23505" && confirmOverwrite) {
      return admin
        .from("attendance_days")
        .update(payload)
        .eq("user_id", targetProfile.id)
        .eq("work_date", workDate)
        .select("*")
        .single();
    }
    return ins;
  };

  let updatedDay: Record<string, unknown>;
  const extRes = await writeAttendanceRow(extendedPatch);
  if (!extRes.error && extRes.data) {
    updatedDay = extRes.data as Record<string, unknown>;
  } else if (isMissingSchemaResourceError(extRes.error)) {
    const baseRes = await writeAttendanceRow(basePatch);
    if (baseRes.error) throw baseRes.error;
    updatedDay = baseRes.data as Record<string, unknown>;
  } else {
    throw extRes.error;
  }

  const dayId = String(updatedDay["id"]);
  const newValues = {
    check_in_at: updatedDay["check_in_at"],
    check_out_at: updatedDay["check_out_at"],
    work_mode: updatedDay["work_mode"],
    location_status: updatedDay["location_status"],
    office_location_id: updatedDay["office_location_id"],
    entry_source: updatedDay["entry_source"] ?? entrySource,
    required_minutes: updatedDay["required_minutes"],
    calculated_arrival_status: validation.arrivalStatus,
    calculated_minutes_late: validation.minutesLate,
  };

  const { error: corrErr } = await admin.from("attendance_manual_corrections").insert({
    attendance_day_id: dayId,
    user_id: targetProfile.id,
    work_date: workDate,
    action_type: validation.resolvedActionType,
    entry_source: entrySource,
    actor_id: actorUserId,
    actor_role: actorRole,
    recorded_at: nowIso,
    reason: validation.auditReason,
    evidence_remarks: validation.auditEvidence,
    office_location_id: resolvedOfficeId,
    previous_values: previousValues ?? {},
    new_values: newValues,
    cycle_key: cycle.key,
    cycle_was_finalized: cycleIsFinalized,
  });
  if (corrErr && !isMissingSchemaResourceError(corrErr)) {
    console.error("[manual-attendance] failed to insert immutable log", corrErr);
  }

  await writeAudit(supabase, {
    actorId: actorUserId,
    action: `${auditPrefix}.${validation.resolvedActionType}`,
    entityType: "attendance_day",
    entityId: dayId,
    detail: {
      target_user_id: targetProfile.id,
      employee_code: targetProfile.employee_code,
      work_date: workDate,
      entry_source: entrySource,
      reason: validation.auditReason,
      evidence_remarks: validation.auditEvidence,
      verified_timestamp_iso: validation.verifiedTimestampIso,
      recorded_at_iso: nowIso,
      previous_values: previousValues,
      new_values: newValues,
      cycle_key: cycle.key,
      cycle_was_finalized: cycleIsFinalized,
    },
  });

  const formattedDate = new Date(`${workDate}T00:00:00+05:30`).toLocaleDateString("en-IN", {
    timeZone: "Asia/Kolkata",
    day: "numeric",
    month: "short",
    year: "numeric",
  });
  const formattedTime = new Date(validation.verifiedTimestampIso).toLocaleTimeString("en-IN", {
    timeZone: "Asia/Kolkata",
    hour: "2-digit",
    minute: "2-digit",
    hour12: true,
  });
  const shortRef = dayId.slice(0, 8).toUpperCase();
  const actorLabel = actorRole === "hr" ? "HR" : "Admin";

  await notify(supabase, {
    userId: targetProfile.id,
    actorId: isSuperAdminActor ? null : actorUserId,
    type: `attendance.${validation.resolvedActionType}`,
    title: isSuperAdminActor
      ? "Attendance Updated"
      : `Your attendance for ${formattedDate} was marked by ${actorLabel}`,
    body: isSuperAdminActor
      ? isCheckInAction
        ? `Your attendance for ${formattedDate} has been updated. Arrival: ${formattedTime} IST (${validation.displayArrivalLabel}).`
        : `Your attendance for ${formattedDate} has been updated. Departure: ${formattedTime} IST.`
      : isCheckInAction
        ? `Arrival: ${formattedTime} IST (${validation.displayArrivalLabel}) · Ref: MAN-${shortRef}`
        : `Departure: ${formattedTime} IST · Ref: MAN-${shortRef}`,
    entityType: "attendance_day",
    entityId: dayId,
    section: "attendance",
    actionLabel: "View My Day",
    actionUrl: `/my-day?date=${workDate}&section=attendance`,
    metadata: isSuperAdminActor
      ? {
          workDate,
          actionType: validation.resolvedActionType,
          arrivalStatus: validation.arrivalStatus,
          minutesLate: validation.minutesLate,
        }
      : {
          workDate,
          actionType: validation.resolvedActionType,
          arrivalStatus: validation.arrivalStatus,
          minutesLate: validation.minutesLate,
          entrySource,
        },
  });

  const actorVisibleSource = redactEntrySourceForViewer(
    updatedDay["entry_source"] as string | null | undefined,
    isSuperAdminActor,
    formatEntrySourceLabel,
  );

  return {
    ok: true as const,
    resolvedActionType: validation.resolvedActionType,
    day: {
      id: dayId,
      user_id: String(updatedDay["user_id"]),
      work_date: String(updatedDay["work_date"]),
      work_mode: String(updatedDay["work_mode"]),
      check_in_at: (updatedDay["check_in_at"] as string | null) ?? null,
      check_out_at: (updatedDay["check_out_at"] as string | null) ?? null,
      location_status: (updatedDay["location_status"] as string | null) ?? null,
      entry_source: actorVisibleSource.entrySource,
    },
    arrivalStatus: validation.arrivalStatus,
    minutesLate: validation.minutesLate,
    displayArrivalLabel: validation.displayArrivalLabel,
    entrySource: actorVisibleSource.entrySource,
    entrySourceLabel: actorVisibleSource.entrySourceLabel,
  };
}

export const recordManualAttendance = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .validator((input: RecordManualAttendanceInput) => input)
  .handler(async ({ data, context }) => {
    const { supabase, userId } = context;
    const [actor, protectedIds] = await Promise.all([
      loadActor(supabase, userId),
      loadProtectedAccountIds(supabase),
    ]);

    if (!canManageManualAttendance(actor.roles, actor.permissions)) {
      throw new Error("Forbidden: only authorized HR, Admin, or Super Admin users may mark attendance.");
    }

    const { data: targetProfile, error: profErr } = await admin
      .from("profiles")
      .select("id, full_name, employee_code, employment_status")
      .eq("id", data.targetUserId)
      .maybeSingle();
    if (profErr) throw profErr;
    if (!targetProfile) throw new Error("Employee profile not found.");

    const today = todayIso();
    const ctx = await resolveTargetScheduleAndCycle(data.targetUserId, data.workDate);
    const workMode =
      data.workMode ??
      ((ctx.existingDay?.work_mode as RecordManualAttendanceInput["workMode"] | undefined) || "wfo");

    const written = await persistSingleManualAttendanceRecord({
      supabase,
      actorUserId: userId,
      actorRoles: actor.roles,
      actorPermissions: actor.permissions,
      targetProfile,
      targetIsProtected: protectedIds.has(data.targetUserId),
      workDate: data.workDate,
      todayIst: today,
      actionType: data.actionType ?? "auto",
      actualTimeHm: data.actualTimeHm,
      workMode,
      officeLocationId: data.officeLocationId ?? null,
      reason: data.reason ?? null,
      evidenceRemarks: data.evidenceRemarks ?? null,
      confirmOverwrite: Boolean(data.confirmOverwrite),
      finalizedOverrideApproved: Boolean(data.finalizedOverrideApproved),
      dailySchedule: ctx.dailySchedule,
      existingDay: (ctx.existingDay as ExistingAttendanceDayRow | null) ?? null,
      offices: ctx.offices,
      cycle: ctx.cycle,
      cycleIsFinalized: ctx.cycleIsFinalized,
    });

    if (!written.ok) {
      throw new Error(written.message);
    }

    return {
      day: written.day,
      resolvedActionType: written.resolvedActionType,
      arrivalStatus: written.arrivalStatus,
      minutesLate: written.minutesLate,
      displayArrivalLabel: written.displayArrivalLabel,
      entrySource: written.entrySource,
      entrySourceLabel: written.entrySourceLabel,
    };
  });

/**
 * Batch preview for the Bulk Employees tab: returns each active employee's existing attendance
 * and resolved reporting schedule on `workDate` in a single round-trip.
 */
export const previewBulkManualAttendance = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .validator((input: { workDate: string }) => {
    if (!input?.workDate || !/^\d{4}-\d{2}-\d{2}$/.test(input.workDate)) {
      throw new Error("Pick a valid work date.");
    }
    return input;
  })
  .handler(async ({ data, context }) => {
    const { supabase, userId } = context;
    const [actor, protectedIds] = await Promise.all([
      loadActor(supabase, userId),
      loadProtectedAccountIds(supabase),
    ]);

    if (!canManageManualAttendance(actor.roles, actor.permissions)) {
      throw new Error("Forbidden: only authorized HR, Admin, or Super Admin users may preview attendance.");
    }

    const cycle = getAttendanceCycleForDate(data.workDate);
    const [
      { policies: shiftPolicies },
      { policies: breakPolicies },
      profilesRes,
      attRes,
      approvedReqsRes,
      cycleRes,
    ] = await Promise.all([
      loadShiftPolicies(admin),
      loadBreakPolicies(admin),
      admin
        .from("profiles")
        .select("id, department_id, work_type, employment_status")
        .eq("employment_status", "active"),
      admin
        .from("attendance_days")
        .select("user_id, work_mode, check_in_at, check_out_at, exception_type")
        .eq("work_date", data.workDate),
      queryRequestsSafe(admin, (table, cols) =>
        table
          .select(cols)
          .eq("status", "approved")
          .in("request_type", ["leave", "wfh"])
          .lte("start_date", data.workDate)
          .gte("end_date", data.workDate),
      ),
      admin
        .from("attendance_cycle_periods")
        .select("cycle_key, status")
        .eq("cycle_key", cycle.key)
        .maybeSingle(),
    ]);

    const cycleIsFinalized = !cycleRes.error && cycleRes.data?.status === "finalized";
    const attByUser = new Map<
      string,
      { work_mode: string; check_in_at: string | null; check_out_at: string | null; exception_type: string }
    >();
    for (const row of (attRes.data ?? []) as Array<{
      user_id: string;
      work_mode: string;
      check_in_at: string | null;
      check_out_at: string | null;
      exception_type: string;
    }>) {
      attByUser.set(row.user_id, row);
    }

    const reqsByUser = new Map<string, SafeRequestRecord[]>();
    for (const r of approvedReqsRes.rows) {
      (reqsByUser.get(r.user_id) ?? reqsByUser.set(r.user_id, []).get(r.user_id)!).push(r);
    }

    const defaultShift = resolveShiftPolicy(shiftPolicies, data.workDate);
    const viewerIsSuperAdmin = actor.roles.includes("super_admin");
    const byUserId: Record<
      string,
      {
        existingCheckInAt: string | null;
        existingCheckOutAt: string | null;
        existingWorkMode: string | null;
        hasFullDayLeave: boolean;
        halfDayLeaveSession: string | null;
        effectiveRequiredCheckIn: string;
        scheduledReportingTimeIst: string;
        isSelf: boolean;
      }
    > = {};

    for (const prof of (profilesRes.data ?? []) as Array<{
      id: string;
      department_id: string | null;
      work_type: string | null;
      employment_status: string;
    }>) {
      if (protectedIds.has(prof.id) && !viewerIsSuperAdmin) continue;
      const shift = resolveShiftPolicy(shiftPolicies, data.workDate, prof.id);
      const breaks = resolveApplicableBreakPolicies(breakPolicies, data.workDate, {
        userId: prof.id,
        departmentId: prof.department_id,
        workType: prof.work_type,
      });
      const schedule = resolveEffectiveDailySchedule(
        shift,
        toScheduledBreakWindows(breaks).map((b) => ({
          name: b.label,
          category: b.kind,
          startTime: `${String(Math.floor(b.startMinutes / 60)).padStart(2, "0")}:${String(b.startMinutes % 60).padStart(2, "0")}`,
          endTime: `${String(Math.floor(b.endMinutes / 60)).padStart(2, "0")}:${String(b.endMinutes % 60).padStart(2, "0")}`,
        })),
        reqsByUser.get(prof.id) ?? [],
      );
      const day = attByUser.get(prof.id);
      byUserId[prof.id] = {
        existingCheckInAt: day?.check_in_at ?? null,
        existingCheckOutAt: day?.check_out_at ?? null,
        existingWorkMode: day?.work_mode ?? null,
        hasFullDayLeave: schedule.hasFullDayLeave || day?.exception_type === "leave",
        halfDayLeaveSession: schedule.halfDayLeaveSession,
        effectiveRequiredCheckIn: schedule.effectiveRequiredCheckIn,
        scheduledReportingTimeIst: schedule.effectiveRequiredCheckInLabel,
        isSelf: prof.id === userId,
      };
    }

    return {
      workDate: data.workDate,
      cycleKey: cycle.key,
      cycleLabel: cycle.label,
      cycleIsFinalized,
      defaultShiftStartHm: defaultShift.shiftStart,
      defaultReportingLabel: `${formatMinutes12(parseTimeToMinutes(defaultShift.shiftStart))} IST`,
      byUserId,
    };
  });

export type BulkManualAttendanceEntryInput = {
  targetUserId: string;
  actualTimeHm: string;
  workMode?: "wfo" | "wfh" | "hybrid" | "client_location" | "field_work";
  overwriteExisting?: boolean;
  note?: string | null;
};

export type RecordBulkManualAttendanceInput = {
  workDate: string;
  entries: BulkManualAttendanceEntryInput[];
  defaultWorkMode?: "wfo" | "wfh" | "hybrid" | "client_location" | "field_work";
  note?: string | null;
  finalizedOverrideApproved?: boolean;
};

/**
 * Safely processes bulk attendance marking individually per employee inside isolated handlers.
 * Prevents accidental overwrites unless `overwriteExisting` is explicitly set per row,
 * supports partial success with row-level results, and records full audit history per employee.
 */
export const recordBulkManualAttendance = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .validator((input: RecordBulkManualAttendanceInput) => {
    if (!input?.workDate || !/^\d{4}-\d{2}-\d{2}$/.test(input.workDate)) {
      throw new Error("Pick a valid attendance date.");
    }
    if (!Array.isArray(input.entries) || input.entries.length === 0) {
      throw new Error("Select at least one employee.");
    }
    if (input.entries.length > 200) {
      throw new Error("Bulk attendance supports up to 200 employees per batch.");
    }
    return input;
  })
  .handler(async ({ data, context }) => {
    const { supabase, userId } = context;
    const [actor, protectedIds] = await Promise.all([
      loadActor(supabase, userId),
      loadProtectedAccountIds(supabase),
    ]);

    if (!canManageManualAttendance(actor.roles, actor.permissions)) {
      throw new Error("Forbidden: only authorized HR, Admin, or Super Admin users may mark bulk attendance.");
    }

    const deduped = deduplicateBulkEntries(data.entries);
    const targetIds = deduped.map((e) => e.targetUserId);
    const today = todayIso();
    const cycle = getAttendanceCycleForDate(data.workDate);

    const [
      profilesRes,
      attRes,
      approvedReqsRes,
      { policies: shiftPolicies },
      { policies: breakPolicies },
      offices,
      cycleRes,
    ] = await Promise.all([
      admin
        .from("profiles")
        .select("id, full_name, employee_code, employment_status, department_id, work_type")
        .in("id", targetIds),
      admin
        .from("attendance_days")
        .select("*")
        .eq("work_date", data.workDate)
        .in("user_id", targetIds),
      queryRequestsSafe(admin, (table, cols) =>
        table
          .select(cols)
          .in("user_id", targetIds)
          .eq("status", "approved")
          .in("request_type", ["leave", "wfh"])
          .lte("start_date", data.workDate)
          .gte("end_date", data.workDate),
      ),
      loadShiftPolicies(admin),
      loadBreakPolicies(admin),
      loadActiveOffices(supabaseAdmin),
      admin
        .from("attendance_cycle_periods")
        .select("cycle_key, status")
        .eq("cycle_key", cycle.key)
        .maybeSingle(),
    ]);

    const cycleIsFinalized = !cycleRes.error && cycleRes.data?.status === "finalized";
    const profileMap = new Map<
      string,
      {
        id: string;
        full_name: string | null;
        employee_code: string | null;
        employment_status: string | null;
        department_id: string | null;
        work_type: string | null;
      }
    >();
    for (const p of (profilesRes.data ?? []) as Array<{
      id: string;
      full_name: string | null;
      employee_code: string | null;
      employment_status: string | null;
      department_id: string | null;
      work_type: string | null;
    }>) {
      profileMap.set(p.id, p);
    }

    const attMap = new Map<string, ExistingAttendanceDayRow>();
    for (const row of (attRes.data ?? []) as ExistingAttendanceDayRow[]) {
      attMap.set(row.user_id, row);
    }

    const reqsMap = new Map<string, SafeRequestRecord[]>();
    for (const r of approvedReqsRes.rows) {
      (reqsMap.get(r.user_id) ?? reqsMap.set(r.user_id, []).get(r.user_id)!).push(r);
    }

    const results: Array<{
      userId: string;
      fullName: string;
      employeeCode: string | null;
      status: "succeeded" | "skipped" | "failed";
      arrivalStatus?: string;
      displayArrivalLabel?: string;
      checkInAt?: string | null;
      message: string;
    }> = [];

    for (const entry of deduped) {
      const prof = profileMap.get(entry.targetUserId);
      const isHiddenProtected =
        protectedIds.has(entry.targetUserId) && !actor.roles.includes("super_admin");
      const displayName = isHiddenProtected
        ? "Employee"
        : (prof?.full_name ?? "Employee");

      if (!prof || isHiddenProtected) {
        results.push({
          userId: entry.targetUserId,
          fullName: "Employee",
          employeeCode: null,
          status: "failed",
          message: "Employee profile not found.",
        });
        continue;
      }

      const existing = attMap.get(prof.id) ?? null;
      const mode = entry.workMode ?? data.defaultWorkMode ?? (existing?.work_mode as BulkManualAttendanceEntryInput["workMode"]) ?? "wfo";

      // Idempotent / non-destructive skip when existing check-in is present
      if (existing?.check_in_at) {
        const expectedIso = `${data.workDate}T${(entry.actualTimeHm ?? "").slice(0, 5)}:00+05:30`;
        const parsedExpected = Number.isNaN(Date.parse(expectedIso)) ? null : new Date(expectedIso).toISOString();
        if (parsedExpected && existing.check_in_at === parsedExpected && existing.work_mode === mode) {
          results.push({
            userId: prof.id,
            fullName: displayName,
            employeeCode: prof.employee_code,
            status: "skipped",
            checkInAt: String(existing.check_in_at),
            message: "Already marked at this arrival time.",
          });
          continue;
        }
        if (!entry.overwriteExisting) {
          results.push({
            userId: prof.id,
            fullName: displayName,
            employeeCode: prof.employee_code,
            status: "skipped",
            checkInAt: String(existing.check_in_at),
            message: "Already checked in (skipped to protect existing record).",
          });
          continue;
        }
      }

      try {
        const shift = resolveShiftPolicy(shiftPolicies, data.workDate, prof.id);
        const breaks = resolveApplicableBreakPolicies(breakPolicies, data.workDate, {
          userId: prof.id,
          departmentId: prof.department_id,
          workType: prof.work_type,
        });
        const dailySchedule = resolveEffectiveDailySchedule(
          shift,
          toScheduledBreakWindows(breaks).map((b) => ({
            name: b.label,
            category: b.kind,
            startTime: `${String(Math.floor(b.startMinutes / 60)).padStart(2, "0")}:${String(b.startMinutes % 60).padStart(2, "0")}`,
            endTime: `${String(Math.floor(b.endMinutes / 60)).padStart(2, "0")}:${String(b.endMinutes % 60).padStart(2, "0")}`,
          })),
          reqsMap.get(prof.id) ?? [],
        );

        const rowNote = (entry.note ?? data.note ?? "").trim() || null;
        const written = await persistSingleManualAttendanceRecord({
          supabase,
          actorUserId: userId,
          actorRoles: actor.roles,
          actorPermissions: actor.permissions,
          targetProfile: prof,
          targetIsProtected: protectedIds.has(prof.id),
          workDate: data.workDate,
          todayIst: today,
          actionType: "auto",
          actualTimeHm: entry.actualTimeHm,
          workMode: mode,
          officeLocationId: offices[0]?.id ?? null,
          reason: rowNote,
          evidenceRemarks: "Recorded via Bulk Mark Attendance",
          confirmOverwrite: Boolean(entry.overwriteExisting),
          finalizedOverrideApproved: Boolean(data.finalizedOverrideApproved),
          dailySchedule,
          existingDay: existing,
          offices,
          cycle,
          cycleIsFinalized,
          auditPrefix: "attendance.bulk",
        });

        if (!written.ok) {
          results.push({
            userId: prof.id,
            fullName: displayName,
            employeeCode: prof.employee_code,
            status: "failed",
            message: written.message,
          });
        } else {
          results.push({
            userId: prof.id,
            fullName: displayName,
            employeeCode: prof.employee_code,
            status: "succeeded",
            arrivalStatus: written.arrivalStatus,
            displayArrivalLabel: written.displayArrivalLabel,
            checkInAt: written.day.check_in_at,
            message: written.displayArrivalLabel,
          });
        }
      } catch (err) {
        results.push({
          userId: prof.id,
          fullName: displayName,
          employeeCode: prof.employee_code,
          status: "failed",
          message: err instanceof Error ? err.message : "Could not record attendance.",
        });
      }
    }

    const succeeded = results.filter((r) => r.status === "succeeded").length;
    const skipped = results.filter((r) => r.status === "skipped").length;
    const failed = results.filter((r) => r.status === "failed").length;

    await writeAudit(supabase, {
      actorId: userId,
      action: "attendance.bulk_summary",
      entityType: "attendance_batch",
      entityId: null,
      detail: {
        work_date: data.workDate,
        total: results.length,
        succeeded,
        skipped,
        failed,
      },
    });

    return {
      workDate: data.workDate,
      summary: { total: results.length, succeeded, skipped, failed },
      results,
    };
  });
