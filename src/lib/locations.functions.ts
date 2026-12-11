import { createServerFn } from "@tanstack/react-start";
import { requireSupabaseAuth } from "@/integrations/supabase/auth-middleware";
import { loadActor } from "./actor.server";
import { writeAudit } from "./audit.server";
import {
  evaluateOfficePinShift,
  isValidOfficeCoordinateConfig,
  MIN_OFFICE_CHANGE_REASON_LENGTH,
} from "./geo";
import { OFFICE_SELECT } from "./locations.server";
import { isMissingSchemaResourceError } from "./schema-compat.server";
import { loadProtectedAccountIds } from "./work-type.server";

const EXTENDED_OFFICE_SELECT =
  `${OFFICE_SELECT}, effective_date, last_modified_by, change_reason, updated_at`;

export const listOfficeLocations = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .handler(async ({ context }) => {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const loose = context.supabase as unknown as import("@supabase/supabase-js").SupabaseClient<any>;
    const extRes = await loose
      .from("office_locations")
      .select(EXTENDED_OFFICE_SELECT)
      .order("name");

    let rows: Array<Record<string, unknown>> = [];
    if (!extRes.error) {
      rows = (extRes.data ?? []) as Array<Record<string, unknown>>;
    } else if (isMissingSchemaResourceError(extRes.error)) {
      const baseRes = await context.supabase
        .from("office_locations")
        .select(`${OFFICE_SELECT}, updated_at`)
        .order("name");
      if (baseRes.error) throw baseRes.error;
      rows = (baseRes.data ?? []) as Array<Record<string, unknown>>;
    } else {
      throw extRes.error;
    }

    const actor = await loadActor(context.supabase, context.userId);
    const viewerIsSuperAdmin = actor.roles.includes("super_admin");
    const modifierIds = [
      ...new Set(rows.map((r) => r["last_modified_by"]).filter((x): x is string => Boolean(x))),
    ];
    const protectedIds = await loadProtectedAccountIds(context.supabase);
    const visibleModifierIds = viewerIsSuperAdmin
      ? modifierIds
      : modifierIds.filter((uid) => !protectedIds.has(uid));

    let modifierNames = new Map<string, string | null>();
    if (visibleModifierIds.length > 0) {
      const { loadProfileNames, nameOf } = await import("./profile-names.server");
      const names = await loadProfileNames(context.supabase, visibleModifierIds);
      for (const uid of visibleModifierIds) {
        modifierNames.set(uid, nameOf(names, uid) || null);
      }
    }

    return {
      offices: rows.map((r) => {
        const rawModId = r["last_modified_by"] ? String(r["last_modified_by"]) : null;
        const canShowMod = Boolean(rawModId && (viewerIsSuperAdmin || !protectedIds.has(rawModId)));
        return {
          id: String(r["id"]),
          name: String(r["name"]),
          address: (r["address"] as string | null) ?? null,
          latitude: Number(r["latitude"]),
          longitude: Number(r["longitude"]),
          radius_meters: Number(r["radius_meters"]),
          is_active: Boolean(r["is_active"]),
          effective_date: (r["effective_date"] as string | null) ?? null,
          change_reason: (r["change_reason"] as string | null) ?? null,
          updated_at: (r["updated_at"] as string | null) ?? null,
          last_modified_by_name: canShowMod && rawModId ? (modifierNames.get(rawModId) ?? null) : null,
        };
      }),
    };
  });

export type OfficeLocationInput = {
  id?: string;
  name: string;
  address?: string | null;
  latitude: number;
  longitude: number;
  radiusMeters: number;
  isActive: boolean;
  effectiveDate?: string | null;
  changeReason?: string | null;
  confirmLargeShift?: boolean;
};

export const saveOfficeLocation = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .validator((input: OfficeLocationInput) => {
    if (!input?.name?.trim()) throw new Error("Give the office a name.");
    if (!Number.isFinite(input.latitude) || Math.abs(input.latitude) > 90)
      throw new Error("Latitude must be between -90 and 90.");
    if (!Number.isFinite(input.longitude) || Math.abs(input.longitude) > 180)
      throw new Error("Longitude must be between -180 and 180.");
    if (!Number.isFinite(input.radiusMeters) || input.radiusMeters < 20 || input.radiusMeters > 5000)
      throw new Error("The radius must be between 20 and 5000 metres.");
    if (input.id && (input.changeReason ?? "").trim().length < MIN_OFFICE_CHANGE_REASON_LENGTH) {
      throw new Error(
        `Provide a meaningful change reason (at least ${MIN_OFFICE_CHANGE_REASON_LENGTH} characters) before updating an existing office geofence.`,
      );
    }
    return input;
  })
  .handler(async ({ data, context }) => {
    const { supabase, userId } = context;
    const actor = await loadActor(supabase, userId);
    const canManage =
      actor.permissions.includes("org:manage:all") ||
      actor.permissions.includes("attendance:update:all") ||
      actor.roles.some((r) => r === "super_admin" || r === "admin" || r === "hr");
    if (!canManage) {
      throw new Error("Forbidden: only authorized HR, Admin, or Super Admin users may manage office locations.");
    }

    if (
      !isValidOfficeCoordinateConfig({
        id: data.id ?? "new",
        name: data.name,
        address: data.address ?? null,
        latitude: data.latitude,
        longitude: data.longitude,
        radius_meters: data.radiusMeters,
        is_active: data.isActive,
      })
    ) {
      throw new Error("Invalid office coordinates or radius.");
    }

    const previousRow = data.id
      ? (
          await supabase
            .from("office_locations")
            .select(OFFICE_SELECT)
            .eq("id", data.id)
            .maybeSingle()
        ).data
      : null;

    const shiftInfo = previousRow
      ? evaluateOfficePinShift(
          { latitude: Number(previousRow.latitude), longitude: Number(previousRow.longitude) },
          { latitude: data.latitude, longitude: data.longitude },
        )
      : null;

    if (shiftInfo?.requiresConfirmation && !data.confirmLargeShift) {
      throw new Error(
        `This edit moves the office geofence pin by ${shiftInfo.shiftMeters} m. Explicitly confirm the coordinate change to avoid accidental or partial overwrites.`,
      );
    }

    const basePayload = {
      name: data.name.trim(),
      address: data.address?.trim() || null,
      latitude: data.latitude,
      longitude: data.longitude,
      radius_meters: Math.round(data.radiusMeters),
      is_active: data.isActive,
    };
    const extendedPayload = {
      ...basePayload,
      effective_date: data.effectiveDate?.trim() || null,
      last_modified_by: userId,
      change_reason: data.changeReason?.trim() || null,
    };

    const { supabaseAdmin } = await import("@/integrations/supabase/client.server");
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const admin = supabaseAdmin as unknown as import("@supabase/supabase-js").SupabaseClient<any>;

    let row: Record<string, unknown>;
    const extRes = data.id
      ? await admin
          .from("office_locations")
          .update(extendedPayload)
          .eq("id", data.id)
          .select(EXTENDED_OFFICE_SELECT)
          .single()
      : await admin
          .from("office_locations")
          .insert({ ...extendedPayload, created_by: userId })
          .select(EXTENDED_OFFICE_SELECT)
          .single();

    if (!extRes.error && extRes.data) {
      row = extRes.data as Record<string, unknown>;
    } else if (isMissingSchemaResourceError(extRes.error)) {
      const baseRes = data.id
        ? await admin
            .from("office_locations")
            .update(basePayload)
            .eq("id", data.id)
            .select(OFFICE_SELECT)
            .single()
        : await admin
            .from("office_locations")
            .insert({ ...basePayload, created_by: userId })
            .select(OFFICE_SELECT)
            .single();
      if (baseRes.error) throw baseRes.error;
      row = baseRes.data as Record<string, unknown>;
    } else {
      throw extRes.error;
    }

    await writeAudit(supabase, {
      actorId: userId,
      action: data.id ? "office_location.updated" : "office_location.created",
      entityType: "office_location",
      entityId: String(row["id"]),
      detail: {
        previous: previousRow,
        next: extendedPayload,
        shift_meters: shiftInfo?.shiftMeters ?? 0,
        large_shift_confirmed: Boolean(data.confirmLargeShift),
      },
    });

    return {
      office: {
        id: String(row["id"]),
        name: String(row["name"]),
        address: (row["address"] as string | null) ?? null,
        latitude: Number(row["latitude"]),
        longitude: Number(row["longitude"]),
        radius_meters: Number(row["radius_meters"]),
        is_active: Boolean(row["is_active"]),
        effective_date: (row["effective_date"] as string | null) ?? null,
        change_reason: (row["change_reason"] as string | null) ?? null,
      },
    };
  });
