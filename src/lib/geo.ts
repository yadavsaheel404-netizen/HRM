/** Client-safe geo helpers shared by the check-in UI and the server-side gate. */

export type Coords = {
  latitude: number;
  longitude: number;
  accuracy?: number | null;
  timestamp?: number | null;
  readingAgeMs?: number | null;
};

export type OfficeLocation = {
  id: string;
  name: string;
  address: string | null;
  latitude: number;
  longitude: number;
  radius_meters: number;
  is_active: boolean;
};

export type GeofenceFailureCategory =
  | "verified"
  | "permission_denied"
  | "services_unavailable"
  | "timeout"
  | "low_accuracy"
  | "low_accuracy_uncertain"
  | "stale_reading"
  | "outside_radius"
  | "invalid_office_config"
  | "no_office_assigned"
  | "auth_failure"
  | "network_error";

/** Reject browser location fixes older than 2 minutes as stale. */
export const MAX_READING_AGE_MS = 120_000;

/**
 * Maximum reported uncertainty tolerated for WFO geofence checks.
 * Real indoor desktop Wi-Fi fixes at AV HUB typically report 100–220 m accuracy with
 * centroids within 3–35 m of the office pin, whereas IP-geolocation fallbacks report
 * 2,000–10,000+ m accuracy and snap to city/ISP nodes kilometres away.
 */
export const MAX_TRUSTED_ACCURACY_METERS = 500;

/**
 * When a fix falls slightly outside `radius_meters` AND has coarse accuracy (> 150 m)
 * whose uncertainty circle overlaps the office, classify it as uncertain indoor accuracy
 * instead of asserting the employee is definitely outside the building.
 */
export const UNCERTAIN_ACCURACY_THRESHOLD_METERS = 150;

/** Minimum precision required when pinning/updating an office coordinate from "Use my position". */
export const MAX_OFFICE_PIN_ACCURACY_METERS = 50;

/** Warn & require explicit confirmation when editing an office pin by more than this distance. */
export const LARGE_OFFICE_SHIFT_WARNING_METERS = 250;

/** Minimum length for meaningful office geofence change reasons. */
export const MIN_OFFICE_CHANGE_REASON_LENGTH = 8;

/** Target GPS accuracy at which multi-sample browser acquisition resolves immediately. */
export const GOOD_ACCURACY_METERS = 50;

export const GEOFENCE_ERROR_PREFIX = "GEOFENCE_ERROR::";

export class GeofenceError extends Error {
  readonly category: GeofenceFailureCategory;
  readonly distanceMeters: number | null;
  readonly accuracyMeters: number | null;
  readonly readingAgeMs: number | null;
  readonly officeId: string | null;
  readonly officeName: string | null;
  readonly configuredRadiusMeters: number | null;
  readonly suggestHrAssistance: boolean;

  constructor(
    message: string,
    meta: {
      category: GeofenceFailureCategory;
      distanceMeters?: number | null;
      accuracyMeters?: number | null;
      readingAgeMs?: number | null;
      officeId?: string | null;
      officeName?: string | null;
      configuredRadiusMeters?: number | null;
      suggestHrAssistance?: boolean;
    },
  ) {
    super(message);
    this.name = "GeofenceError";
    this.category = meta.category;
    this.distanceMeters = meta.distanceMeters ?? null;
    this.accuracyMeters = meta.accuracyMeters ?? null;
    this.readingAgeMs = meta.readingAgeMs ?? null;
    this.officeId = meta.officeId ?? null;
    this.officeName = meta.officeName ?? null;
    this.configuredRadiusMeters = meta.configuredRadiusMeters ?? null;
    this.suggestHrAssistance = meta.suggestHrAssistance ?? true;
  }
}

export type SerializedGeofenceFailure = {
  category: GeofenceFailureCategory;
  message: string;
  distanceMeters: number | null;
  accuracyMeters: number | null;
  readingAgeMs: number | null;
  officeId: string | null;
  officeName: string | null;
  configuredRadiusMeters: number | null;
  suggestHrAssistance: boolean;
};

export function serializeGeofenceError(err: GeofenceError): string {
  const payload: SerializedGeofenceFailure = {
    category: err.category,
    message: err.message,
    distanceMeters: err.distanceMeters,
    accuracyMeters: err.accuracyMeters,
    readingAgeMs: err.readingAgeMs,
    officeId: err.officeId,
    officeName: err.officeName,
    configuredRadiusMeters: err.configuredRadiusMeters,
    suggestHrAssistance: err.suggestHrAssistance,
  };
  return `${GEOFENCE_ERROR_PREFIX}${JSON.stringify(payload)}`;
}

export function parseGeofenceErrorMessage(rawMessage: string): SerializedGeofenceFailure | null {
  if (!rawMessage) return null;
  const idx = rawMessage.indexOf(GEOFENCE_ERROR_PREFIX);
  if (idx === -1) return null;
  try {
    const jsonPart = rawMessage.slice(idx + GEOFENCE_ERROR_PREFIX.length);
    const parsed = JSON.parse(jsonPart) as SerializedGeofenceFailure;
    if (parsed && typeof parsed.message === "string" && typeof parsed.category === "string") {
      return parsed;
    }
  } catch {
    // Ignore parse error and fall through to standard message display
  }
  return null;
}

export function classifyDeviceCategory(
  userAgent?: string | null,
  platform?: string | null,
): string {
  const ua = (userAgent ?? "").toLowerCase();
  const plat = (platform ?? "").toLowerCase();
  if (/android/.test(ua)) return "mobile_android";
  if (/iphone|ipad|ipod/.test(ua)) return "mobile_ios";
  if (/windows|win32|win64/.test(ua) || /win/.test(plat)) return "desktop_windows";
  if (/macintosh|mac os/.test(ua) || /mac/.test(plat)) return "desktop_mac";
  if (/linux/.test(ua)) return "desktop_linux";
  return "other";
}

/** Great-circle distance in metres (haversine). */
export function distanceMeters(a: Coords, b: { latitude: number; longitude: number }): number {
  const R = 6_371_000;
  const toRad = (deg: number) => (deg * Math.PI) / 180;
  const dLat = toRad(b.latitude - a.latitude);
  const dLon = toRad(b.longitude - a.longitude);
  const lat1 = toRad(a.latitude);
  const lat2 = toRad(b.latitude);
  const h =
    Math.sin(dLat / 2) ** 2 + Math.sin(dLon / 2) ** 2 * Math.cos(lat1) * Math.cos(lat2);
  return 2 * R * Math.asin(Math.min(1, Math.sqrt(h)));
}

/** Evaluates how far an existing office coordinate pin is shifting so large jumps require confirmation. */
export function evaluateOfficePinShift(
  previous: { latitude: number; longitude: number },
  next: { latitude: number; longitude: number },
  thresholdMeters: number = LARGE_OFFICE_SHIFT_WARNING_METERS,
): { isLargeShift: boolean; shiftMeters: number; requiresConfirmation: boolean } {
  const shiftMeters = Math.round(
    distanceMeters(
      { latitude: Number(previous.latitude), longitude: Number(previous.longitude) },
      { latitude: Number(next.latitude), longitude: Number(next.longitude) },
    ),
  );
  const isLargeShift = Number.isFinite(shiftMeters) && shiftMeters > thresholdMeters;
  return {
    isLargeShift,
    shiftMeters,
    requiresConfirmation: isLargeShift,
  };
}

export function isValidOfficeCoordinateConfig(office: OfficeLocation): boolean {
  const lat = Number(office.latitude);
  const lng = Number(office.longitude);
  const rad = Number(office.radius_meters);
  return (
    Number.isFinite(lat) &&
    Number.isFinite(lng) &&
    Number.isFinite(rad) &&
    lat >= -90 &&
    lat <= 90 &&
    lng >= -180 &&
    lng <= 180 &&
    !(lat === 0 && lng === 0) &&
    rad >= 10 &&
    rad <= 10_000
  );
}

/** Nearest configured office and whether the reading falls inside its radius. */
export function nearestOffice(coords: Coords, offices: OfficeLocation[]) {
  const active = offices.filter((o) => o.is_active && isValidOfficeCoordinateConfig(o));
  const first = active[0];
  if (!first) return null;
  let best: { office: OfficeLocation; distance: number } = {
    office: first,
    distance: distanceMeters(coords, first),
  };
  for (const office of active.slice(1)) {
    const distance = distanceMeters(coords, office);
    if (distance < best.distance) best = { office, distance };
  }
  return { ...best, withinRadius: best.distance <= Number(best.office.radius_meters) };
}

export const LOCATION_STATUS_LABELS: Record<string, string> = {
  verified: "Location verified",
  not_required: "Not required for this work mode",
  not_provided: "Not provided",
  failed: "Outside office radius",
};

/** Work modes that must be proven on-site. */
export const LOCATION_REQUIRED_MODES = ["wfo"] as const;
export const requiresLocation = (mode: string) =>
  (LOCATION_REQUIRED_MODES as readonly string[]).includes(mode);

export type VerifiedLocationEvidence = {
  location_status: "verified";
  location_latitude: number;
  location_longitude: number;
  location_accuracy_m: number | null;
  location_distance_m: number;
  office_location_id: string;
};

/**
 * Pure server/client geofence validator for WFO check-in:
 * - Rejects check-in when 0 active offices or invalid office coordinates exist.
 * - Rejects missing, NaN, out-of-range, or stale (> 120s) readings.
 * - Rejects coarse IP-level accuracy (> 500 m) BEFORE geofence comparison so ISP
 *   IP centroids neither spoof presence nor falsely blame employees.
 * - Keeps the strict `radius_meters` boundary (never auto-expands geofence by accuracy).
 * - Distinguishes `outside_radius` (precise fix clearly outside) vs `low_accuracy_uncertain`
 *   (coarse indoor fix > 150 m whose uncertainty circle still overlaps the office).
 */
export function evaluateWfoGeofence(
  reading:
    | {
        latitude?: unknown;
        longitude?: unknown;
        accuracy?: unknown;
        timestamp?: unknown;
        readingAgeMs?: unknown;
      }
    | null
    | undefined,
  offices: OfficeLocation[],
  nowMs: number = Date.now(),
): VerifiedLocationEvidence {
  const activeRaw = offices.filter((o) => o.is_active);
  if (activeRaw.length === 0) {
    throw new GeofenceError(
      "Office check-in is unavailable because no active office geofence is configured. Contact your administrator.",
      { category: "no_office_assigned", suggestHrAssistance: true },
    );
  }

  const validOffices = activeRaw.filter(isValidOfficeCoordinateConfig);
  if (validOffices.length === 0) {
    throw new GeofenceError(
      "Office geofence configuration is invalid. Contact your HR or Admin team.",
      {
        category: "invalid_office_config",
        officeId: activeRaw[0]?.id ?? null,
        officeName: activeRaw[0]?.name ?? null,
        suggestHrAssistance: true,
      },
    );
  }

  const lat = reading == null ? NaN : Number(reading.latitude);
  const lng = reading == null ? NaN : Number(reading.longitude);

  if (
    !reading ||
    reading.latitude == null ||
    reading.longitude == null ||
    reading.latitude === "" ||
    reading.longitude === "" ||
    !Number.isFinite(lat) ||
    !Number.isFinite(lng) ||
    lat < -90 ||
    lat > 90 ||
    lng < -180 ||
    lng > 180
  ) {
    throw new GeofenceError(
      "Location access is required to check in as Work from office. Allow location access, or request HR assistance if your device cannot share GPS.",
      { category: "services_unavailable", suggestHrAssistance: true },
    );
  }

  const rawAge =
    reading.readingAgeMs != null && Number.isFinite(Number(reading.readingAgeMs))
      ? Number(reading.readingAgeMs)
      : reading.timestamp != null && Number.isFinite(Number(reading.timestamp))
        ? nowMs - Number(reading.timestamp)
        : null;
  const readingAgeMs = rawAge != null ? Math.max(0, Math.round(rawAge)) : null;

  if (readingAgeMs != null && readingAgeMs > MAX_READING_AGE_MS) {
    throw new GeofenceError(
      `Your browser returned a cached location reading (${Math.round(readingAgeMs / 1000)}s old). Tap Retry Location Check for a fresh reading.`,
      { category: "stale_reading", readingAgeMs, suggestHrAssistance: true },
    );
  }

  const accuracy =
    reading.accuracy == null || reading.accuracy === "" || !Number.isFinite(Number(reading.accuracy))
      ? null
      : Math.max(0, Number(reading.accuracy));

  const coords: Coords = { latitude: lat, longitude: lng, accuracy, readingAgeMs };
  const match = nearestOffice(coords, validOffices);
  if (!match) {
    throw new GeofenceError("No active office geofence is configured.", {
      category: "no_office_assigned",
      suggestHrAssistance: true,
    });
  }

  const roundedDist = Math.round(match.distance * 10) / 10;
  const radius = Number(match.office.radius_meters);

  if (accuracy != null && accuracy > MAX_TRUSTED_ACCURACY_METERS) {
    throw new GeofenceError(
      `Your device location accuracy is too coarse (±${Math.round(accuracy)} m), which typically happens on desktop IP geolocation. Move near a window, switch to a mobile browser on office Wi-Fi, or request HR assistance.`,
      {
        category: "low_accuracy",
        distanceMeters: roundedDist,
        accuracyMeters: Math.round(accuracy),
        readingAgeMs,
        officeId: match.office.id,
        officeName: match.office.name,
        configuredRadiusMeters: radius,
        suggestHrAssistance: true,
      },
    );
  }

  if (!match.withinRadius) {
    if (
      accuracy != null &&
      accuracy > UNCERTAIN_ACCURACY_THRESHOLD_METERS &&
      match.distance - accuracy <= radius
    ) {
      throw new GeofenceError(
        `Your location signal has low indoor accuracy (±${Math.round(accuracy)} m, estimated ${Math.round(match.distance)} m from ${match.office.name}). Move near a window or retry on a mobile device, or request HR assistance.`,
        {
          category: "low_accuracy_uncertain",
          distanceMeters: roundedDist,
          accuracyMeters: Math.round(accuracy),
          readingAgeMs,
          officeId: match.office.id,
          officeName: match.office.name,
          configuredRadiusMeters: radius,
          suggestHrAssistance: true,
        },
      );
    }

    throw new GeofenceError(
      `You appear to be outside the office radius for ${match.office.name} (${Math.round(match.distance)} m away, permitted radius ${radius} m${accuracy != null ? `, accuracy ±${Math.round(accuracy)} m` : ""}).`,
      {
        category: "outside_radius",
        distanceMeters: roundedDist,
        accuracyMeters: accuracy != null ? Math.round(accuracy) : null,
        readingAgeMs,
        officeId: match.office.id,
        officeName: match.office.name,
        configuredRadiusMeters: radius,
        suggestHrAssistance: true,
      },
    );
  }

  return {
    location_status: "verified",
    location_latitude: coords.latitude,
    location_longitude: coords.longitude,
    location_accuracy_m: accuracy,
    location_distance_m: roundedDist,
    office_location_id: match.office.id,
  };
}

/**
 * Pure WFH authorization validator:
 * Allows WFH check-in ONLY when the employee holds at least one active remote/hybrid
 * project allocation, has an explicitly authorized remote profile assignment,
 * OR has an approved WFH request covering today's IST work date.
 */
export function evaluateWfhAuthorization(args: {
  projectWorkModes: readonly (string | null | undefined)[];
  hasApprovedWfhToday: boolean;
  isAuthorizedRemoteRole?: boolean;
  halfDayWfhDenialReason?: string | null;
}): true {
  if (args.hasApprovedWfhToday) return true;
  if (args.isAuthorizedRemoteRole) return true;
  const hasRemoteCapableProject = args.projectWorkModes.some(
    (mode) => mode === "remote" || mode === "hybrid",
  );
  if (hasRemoteCapableProject) return true;

  throw new Error(
    args.halfDayWfhDenialReason ||
      "Work from home requires an approved WFH request for today or a remote/hybrid project assignment.",
  );
}

/**
 * Acquires a fresh browser geolocation fix with smart multi-sample refinement.
 * Uses `watchPosition` for up to `sampleWindowMs` (default 5.5s) to prefer a high-precision
 * GPS/Wi-Fi reading over an initial coarse cell/IP estimate, and resolves early as soon as
 * a fresh reading arrives with `accuracy <= 50 m`.
 */
export function readBrowserPosition(options?: {
  sampleWindowMs?: number;
  timeoutMs?: number;
  goodAccuracyMeters?: number;
}): Promise<Coords> {
  const sampleWindowMs = options?.sampleWindowMs ?? 5_500;
  const timeoutMs = options?.timeoutMs ?? 15_000;
  const goodAccuracyMeters = options?.goodAccuracyMeters ?? GOOD_ACCURACY_METERS;

  return new Promise((resolve, reject) => {
    if (typeof navigator === "undefined" || !navigator.geolocation) {
      reject(
        new GeofenceError(
          "This browser or device cannot share location services, so office self check-in is unavailable. Try Chrome on your phone or request HR assistance.",
          { category: "services_unavailable", suggestHrAssistance: true },
        ),
      );
      return;
    }

    let settled = false;
    let watchId: number | null = null;
    let bestFix: Coords | null = null;
    let windowTimer: ReturnType<typeof setTimeout> | null = null;
    let hardTimer: ReturnType<typeof setTimeout> | null = null;

    const cleanup = () => {
      if (windowTimer) clearTimeout(windowTimer);
      if (hardTimer) clearTimeout(hardTimer);
      if (watchId != null && typeof navigator !== "undefined" && navigator.geolocation) {
        try {
          navigator.geolocation.clearWatch(watchId);
        } catch {
          // ignore
        }
      }
    };

    const finishWithFix = (fix: Coords) => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve(fix);
    };

    const failWithGeoError = (category: GeofenceFailureCategory, message: string) => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(new GeofenceError(message, { category, suggestHrAssistance: true }));
    };

    const mapNativeError = (err: GeolocationPositionError) => {
      if (err.code === err.PERMISSION_DENIED) {
        failWithGeoError(
          "permission_denied",
          "Location permission is disabled in your browser. Enable location access in your browser site settings and retry.",
        );
        return;
      }
      if (err.code === err.POSITION_UNAVAILABLE) {
        failWithGeoError(
          "services_unavailable",
          "Device location services are unavailable right now. Turn on Wi-Fi/GPS location services or try on a mobile browser.",
        );
        return;
      }
      failWithGeoError(
        "timeout",
        "Location acquisition timed out. Move near a window or check device location settings, then tap Retry.",
      );
    };

    hardTimer = setTimeout(() => {
      if (bestFix) {
        finishWithFix(bestFix);
      } else {
        failWithGeoError(
          "timeout",
          "Location acquisition timed out before a fresh reading arrived. Move near a window and tap Retry.",
        );
      }
    }, timeoutMs);

    try {
      watchId = navigator.geolocation.watchPosition(
        (pos) => {
          const ageMs = pos.timestamp ? Math.max(0, Date.now() - pos.timestamp) : 0;
          const acc = Number.isFinite(pos.coords.accuracy) ? pos.coords.accuracy : null;
          const candidate: Coords = {
            latitude: pos.coords.latitude,
            longitude: pos.coords.longitude,
            accuracy: acc,
            timestamp: pos.timestamp || Date.now(),
            readingAgeMs: ageMs,
          };

          // Keep the freshest & most accurate reading
          if (
            !bestFix ||
            (candidate.accuracy != null &&
              (bestFix.accuracy == null || candidate.accuracy < bestFix.accuracy))
          ) {
            bestFix = candidate;
          }

          if (acc != null && acc <= goodAccuracyMeters && ageMs <= MAX_READING_AGE_MS) {
            finishWithFix(candidate);
            return;
          }

          if (!windowTimer) {
            windowTimer = setTimeout(() => {
              if (bestFix) finishWithFix(bestFix);
            }, sampleWindowMs);
          }
        },
        (err) => {
          if (bestFix) {
            finishWithFix(bestFix);
          } else {
            mapNativeError(err);
          }
        },
        { enableHighAccuracy: true, timeout: timeoutMs, maximumAge: 0 },
      );
    } catch {
      // Fallback to single getCurrentPosition if watchPosition is unsupported
      navigator.geolocation.getCurrentPosition(
        (pos) =>
          finishWithFix({
            latitude: pos.coords.latitude,
            longitude: pos.coords.longitude,
            accuracy: pos.coords.accuracy,
            timestamp: pos.timestamp || Date.now(),
            readingAgeMs: pos.timestamp ? Math.max(0, Date.now() - pos.timestamp) : 0,
          }),
        mapNativeError,
        { enableHighAccuracy: true, timeout: timeoutMs, maximumAge: 0 },
      );
    }
  });
}
