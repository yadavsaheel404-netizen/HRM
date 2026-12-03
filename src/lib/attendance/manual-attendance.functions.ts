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
import { isMissingSchemaResourceError } from "../schema-compat.server";
import { loadShiftPolicies } from "../shift/shift-policy.server";
import { formatMinutes12, parseTimeToMinutes, resolveShiftPolicy } from "../shift/shift-policy";
import { loadResolvedBreaksForEmployee } from "../breaks/break-policy.server";
import { toScheduledBreakWindows } from "../breaks/break-policy";
import { resolveEffectiveDailySchedule } from "../requests/half-day";
import { loadApprovedRequestsForUserDate } from "../requests/requests-schema.server";
import { todayIso } from "../timezone";
import { evaluateMorningPunctuality } from "./attendance-monitoring";
import {
  canManageManualAttendance,
  formatEntrySourceLabel,
  resolveManualEntrySource,
  validateManualAttendanceInput,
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
      throw new Error("You do not have permission to view this protected account.");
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
      existingDay: ctx.existingDay
        ? {
            id: ctx.existingDay.id,
            workMode: ctx.existingDay.work_mode,
            checkInAt: ctx.existingDay.check_in_at,
            checkOutAt: ctx.existingDay.check_out_at,
            locationStatus: ctx.existingDay.location_status,
            officeLocationId: ctx.existingDay.office_location_id,
            entrySource: ctx.existingDay.entry_source ?? "geofence_verified",
            entrySourceLabel: formatEntrySourceLabel(ctx.existingDay.entry_source ?? "geofence_verified"),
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
  actionType: ManualAttendanceActionType;
  actualTimeHm: string;
  workMode: "wfo" | "wfh" | "hybrid" | "client_location" | "field_work";
  officeLocationId?: string | null;
  reason: string;
  evidenceRemarks: string;
  confirmedVerified: boolean;
  finalizedOverrideApproved?: boolean;
};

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
      throw new Error("Forbidden: only authorized HR, Admin, or Super Admin users may record manual attendance.");
    }

    const targetIsProtected = protectedIds.has(data.targetUserId);
    const { data: targetProfile, error: profErr } = await admin
      .from("profiles")
      .select("id, full_name, employee_code, employment_status")
      .eq("id", data.targetUserId)
      .maybeSingle();
    if (profErr) throw profErr;
    if (!targetProfile) throw new Error("Employee profile not found.");

    const today = todayIso();
    const ctx = await resolveTargetScheduleAndCycle(data.targetUserId, data.workDate);

    const validation = validateManualAttendanceInput({
      actorUserId: userId,
      actorRoles: actor.roles,
      actorPermissions: actor.permissions,
      targetUserId: data.targetUserId,
      targetIsProtectedSuperAdmin: targetIsProtected,
      targetEmploymentStatus: targetProfile.employment_status ?? "active",
      workDate: data.workDate,
      todayIst: today,
      actionType: data.actionType,
      actualTimeHm: data.actualTimeHm,
      workMode: data.workMode,
      officeLocationId: data.officeLocationId ?? null,
      hasActiveOffices: ctx.offices.length > 0,
      reason: data.reason,
      evidenceRemarks: data.evidenceRemarks,
      confirmedVerified: data.confirmedVerified,
      existingCheckInAt: ctx.existingDay?.check_in_at ?? null,
      existingCheckOutAt: ctx.existingDay?.check_out_at ?? null,
      hasFullDayApprovedLeave: ctx.dailySchedule.hasFullDayLeave,
      effectiveShiftStartHm: ctx.dailySchedule.effectiveRequiredCheckIn,
      cycleIsFinalized: ctx.cycleIsFinalized,
      finalizedOverrideApproved: Boolean(data.finalizedOverrideApproved),
    });

    if (!validation.ok) {
      throw new Error(validation.message);
    }

    const nowIso = new Date().toISOString();
    const entrySource = resolveManualEntrySource(actor.roles);
    const actorRole = actor.roles.includes("super_admin")
      ? "super_admin"
      : actor.roles.includes("hr")
        ? "hr"
        : "admin";
    const isCheckInAction =
      data.actionType === "manual_check_in" || data.actionType === "correct_check_in";
    const existing = ctx.existingDay;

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

    const basePatch: Record<string, unknown> = {
      user_id: data.targetUserId,
      work_date: data.workDate,
      work_mode: data.workMode,
      office_location_id: data.workMode === "wfo" ? (data.officeLocationId ?? null) : null,
      // Explicitly never mark manual overrides as GPS geofence verified!
      location_status: "not_required",
      exception_note: `[${formatEntrySourceLabel(entrySource)}] ${data.reason.trim()}`,
    };

    if (isCheckInAction) {
      basePatch["check_in_at"] = validation.verifiedTimestampIso;
      basePatch["required_minutes"] =
        ctx.dailySchedule.effectiveRequiredMinutes > 0
          ? ctx.dailySchedule.effectiveRequiredMinutes
          : (existing?.required_minutes ?? 480);
    } else {
      basePatch["check_out_at"] = validation.verifiedTimestampIso;
    }

    const prevCount = Number(existing?.manual_correction_count ?? 0);
    const extendedPatch: Record<string, unknown> = {
      ...basePatch,
      entry_source: entrySource,
      manual_corrected_by: userId,
      manual_corrected_at: nowIso,
      manual_correction_reason: data.reason.trim(),
      manual_correction_evidence: data.evidenceRemarks.trim(),
      manual_correction_count: prevCount + 1,
    };

    let updatedDay: Record<string, unknown>;
    const extRes = existing
      ? await admin.from("attendance_days").update(extendedPatch).eq("id", existing.id).select("*").single()
      : await admin.from("attendance_days").insert(extendedPatch).select("*").single();

    if (!extRes.error && extRes.data) {
      updatedDay = extRes.data as Record<string, unknown>;
    } else if (isMissingSchemaResourceError(extRes.error)) {
      const baseRes = existing
        ? await admin.from("attendance_days").update(basePatch).eq("id", existing.id).select("*").single()
        : await admin.from("attendance_days").insert(basePatch).select("*").single();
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

    // Append immutable before/after correction log (non-blocking if migration pending)
    const { error: corrErr } = await admin.from("attendance_manual_corrections").insert({
      attendance_day_id: dayId,
      user_id: data.targetUserId,
      work_date: data.workDate,
      action_type: data.actionType,
      entry_source: entrySource,
      actor_id: userId,
      actor_role: actorRole,
      recorded_at: nowIso,
      reason: data.reason.trim(),
      evidence_remarks: data.evidenceRemarks.trim(),
      office_location_id: data.officeLocationId ?? null,
      previous_values: previousValues ?? {},
      new_values: newValues,
      cycle_key: ctx.cycle.key,
      cycle_was_finalized: ctx.cycleIsFinalized,
    });
    if (corrErr && !isMissingSchemaResourceError(corrErr)) {
      console.error("[manual-attendance] failed to insert immutable log", corrErr);
    }

    await writeAudit(supabase, {
      actorId: userId,
      action: `attendance.${data.actionType}`,
      entityType: "attendance_day",
      entityId: dayId,
      detail: {
        target_user_id: data.targetUserId,
        employee_code: targetProfile.employee_code,
        work_date: data.workDate,
        entry_source: entrySource,
        reason: data.reason.trim(),
        evidence_remarks: data.evidenceRemarks.trim(),
        verified_timestamp_iso: validation.verifiedTimestampIso,
        recorded_at_iso: nowIso,
        previous_values: previousValues,
        new_values: newValues,
        cycle_key: ctx.cycle.key,
        cycle_was_finalized: ctx.cycleIsFinalized,
      },
    });

    // Notify employee cleanly WITHOUT exposing private administrative evidence or Super Admin identity
    const actorLabel = actorRole === "super_admin"
      ? "System Administrator"
      : actorRole === "hr"
        ? "HR"
        : "Admin";
    const formattedDate = new Date(`${data.workDate}T00:00:00+05:30`).toLocaleDateString("en-IN", {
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

    await notify(supabase, {
      userId: data.targetUserId,
      actorId: userId,
      type: `attendance.${data.actionType}`,
      title: `Your attendance for ${formattedDate} was updated by ${actorLabel}`,
      body: isCheckInAction
        ? `Verified arrival: ${formattedTime} IST (${validation.displayArrivalLabel}) · Ref: MAN-${shortRef}`
        : `Verified departure: ${formattedTime} IST · Ref: MAN-${shortRef}`,
      entityType: "attendance_day",
      entityId: dayId,
      section: "attendance",
      actionLabel: "View My Day",
      actionUrl: `/my-day?date=${data.workDate}&section=attendance`,
      metadata: {
        workDate: data.workDate,
        actionType: data.actionType,
        arrivalStatus: validation.arrivalStatus,
        minutesLate: validation.minutesLate,
        entrySource,
      },
    });

    return {
      day: {
        id: dayId,
        user_id: String(updatedDay["user_id"]),
        work_date: String(updatedDay["work_date"]),
        work_mode: String(updatedDay["work_mode"]),
        check_in_at: (updatedDay["check_in_at"] as string | null) ?? null,
        check_out_at: (updatedDay["check_out_at"] as string | null) ?? null,
        location_status: (updatedDay["location_status"] as string | null) ?? null,
        entry_source: String(updatedDay["entry_source"] ?? entrySource),
      },
      arrivalStatus: validation.arrivalStatus,
      minutesLate: validation.minutesLate,
      displayArrivalLabel: validation.displayArrivalLabel,
      entrySource,
      entrySourceLabel: formatEntrySourceLabel(entrySource),
    };
  });
