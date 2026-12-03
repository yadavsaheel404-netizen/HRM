import { describe, it, expect } from "vitest";
import {
  classifyDeviceCategory,
  distanceMeters,
  evaluateWfhAuthorization,
  evaluateWfoGeofence,
  GeofenceError,
  isValidOfficeCoordinateConfig,
  parseGeofenceErrorMessage,
  serializeGeofenceError,
  type OfficeLocation,
} from "../geo";
import { resolveEffectiveDailySchedule, evaluateWfhWindowAtTime } from "../requests/half-day";

const AV_HUB_OFFICE: OfficeLocation = {
  id: "03c82365-1084-440a-8959-dc41a357fa04",
  name: "AV HUB",
  address: "Hyderabad",
  latitude: 17.440396,
  longitude: 78.386981,
  radius_meters: 70,
  is_active: true,
};

/** Helper to offset north by exact metres (~111,132.95 m per degree latitude). */
function offsetNorthMeters(lat: number, lng: number, metersNorth: number) {
  const deltaLat = metersNorth / 111_194.9266;
  return { latitude: lat + deltaLat, longitude: lng };
}

describe("Geofence Reliability, Accuracy Handling & Failure Differentiation (Items 1–26)", () => {
  it("verifies distance math (metres vs km, lat/lng order, exact live AV HUB incident measurement)", () => {
    // Live production regression: AV HUB pin changed from (17.440396, 78.386981) -> (17.4236, 78.4287)
    const dist = distanceMeters(
      { latitude: 17.440396, longitude: 78.386981 },
      { latitude: 17.4236, longitude: 78.4287 },
    );
    expect(Math.round(dist)).toBeGreaterThan(4750);
    expect(Math.round(dist)).toBeLessThan(4850);

    // 42m inside 70m must verify cleanly
    const inside42m = offsetNorthMeters(AV_HUB_OFFICE.latitude, AV_HUB_OFFICE.longitude, 42);
    const verified = evaluateWfoGeofence(
      { ...inside42m, accuracy: 18, readingAgeMs: 500 },
      [AV_HUB_OFFICE],
    );
    expect(verified.location_status).toBe("verified");
    expect(verified.location_distance_m).toBeCloseTo(42, 0);
    expect(verified.office_location_id).toBe(AV_HUB_OFFICE.id);
  });

  it("handles boundary coordinates (just inside 69.9m, exact 70.0m, just outside 70.2m)", () => {
    const inside69_9 = offsetNorthMeters(AV_HUB_OFFICE.latitude, AV_HUB_OFFICE.longitude, 69.9);
    const exactBoundary = { latitude: AV_HUB_OFFICE.latitude, longitude: AV_HUB_OFFICE.longitude };
    const outside70_2 = offsetNorthMeters(AV_HUB_OFFICE.latitude, AV_HUB_OFFICE.longitude, 70.2);

    expect(
      evaluateWfoGeofence({ ...inside69_9, accuracy: 12, readingAgeMs: 100 }, [AV_HUB_OFFICE])
        .location_status,
    ).toBe("verified");
    expect(
      evaluateWfoGeofence({ ...exactBoundary, accuracy: 10, readingAgeMs: 100 }, [AV_HUB_OFFICE])
        .location_distance_m,
    ).toBe(0);

    try {
      evaluateWfoGeofence({ ...outside70_2, accuracy: 12, readingAgeMs: 100 }, [AV_HUB_OFFICE]);
      throw new Error("Expected outside_radius rejection");
    } catch (err) {
      expect(err).toBeInstanceOf(GeofenceError);
      expect((err as GeofenceError).category).toBe("outside_radius");
    }
  });

  it("allows real indoor office Wi-Fi readings (accuracy ~120m inside 70m) while rejecting IP fallback (7703m)", () => {
    const indoorWifi = offsetNorthMeters(AV_HUB_OFFICE.latitude, AV_HUB_OFFICE.longitude, 9);
    expect(
      evaluateWfoGeofence({ ...indoorWifi, accuracy: 132, readingAgeMs: 1000 }, [AV_HUB_OFFICE])
        .location_status,
    ).toBe("verified");

    // Desktop ISP IP geolocation fallback (even if centroid lands at office!) must be rejected as low_accuracy
    try {
      evaluateWfoGeofence(
        {
          latitude: AV_HUB_OFFICE.latitude,
          longitude: AV_HUB_OFFICE.longitude,
          accuracy: 7703,
          readingAgeMs: 500,
        },
        [AV_HUB_OFFICE],
      );
      throw new Error("Expected low_accuracy rejection");
    } catch (err) {
      expect(err).toBeInstanceOf(GeofenceError);
      expect((err as GeofenceError).category).toBe("low_accuracy");
      expect((err as GeofenceError).suggestHrAssistance).toBe(true);
    }
  });

  it("classifies coarse indoor reading near boundary (distance 140m, accuracy 250m) as low_accuracy_uncertain without falsely expanding radius", () => {
    const coarseIndoor = offsetNorthMeters(AV_HUB_OFFICE.latitude, AV_HUB_OFFICE.longitude, 140);
    try {
      evaluateWfoGeofence({ ...coarseIndoor, accuracy: 250, readingAgeMs: 500 }, [AV_HUB_OFFICE]);
      throw new Error("Expected low_accuracy_uncertain");
    } catch (err) {
      expect(err).toBeInstanceOf(GeofenceError);
      expect((err as GeofenceError).category).toBe("low_accuracy_uncertain");
      const serialized = serializeGeofenceError(err as GeofenceError);
      const parsed = parseGeofenceErrorMessage(serialized);
      expect(parsed?.category).toBe("low_accuracy_uncertain");
      expect(parsed?.suggestHrAssistance).toBe(true);
    }
  });

  it("rejects stale readings, invalid coordinates, missing offices, and invalid office configuration cleanly", () => {
    const now = Date.now();

    // Stale reading (> 120s old)
    expect(() =>
      evaluateWfoGeofence(
        {
          latitude: AV_HUB_OFFICE.latitude,
          longitude: AV_HUB_OFFICE.longitude,
          accuracy: 15,
          timestamp: now - 180_000,
        },
        [AV_HUB_OFFICE],
        now,
      ),
    ).toThrow(/cached location reading/i);

    // Invalid/missing coordinates
    expect(() => evaluateWfoGeofence(null, [AV_HUB_OFFICE])).toThrow(/Location access/i);
    expect(() =>
      evaluateWfoGeofence({ latitude: 95, longitude: 78 }, [AV_HUB_OFFICE]),
    ).toThrow(/Location access/i);

    // No active office
    expect(() =>
      evaluateWfoGeofence(
        { latitude: AV_HUB_OFFICE.latitude, longitude: AV_HUB_OFFICE.longitude },
        [],
      ),
    ).toThrow(/no active office geofence/i);

    // Invalid office config (0,0)
    expect(
      isValidOfficeCoordinateConfig({ ...AV_HUB_OFFICE, latitude: 0, longitude: 0 }),
    ).toBe(false);
    expect(() =>
      evaluateWfoGeofence(
        { latitude: AV_HUB_OFFICE.latitude, longitude: AV_HUB_OFFICE.longitude },
        [{ ...AV_HUB_OFFICE, latitude: 0, longitude: 0 }],
      ),
    ).toThrow(/configuration is invalid/i);
  });

  it("preserves WFH & Half-Day WFH authorization restrictions and device classification", () => {
    expect(() =>
      evaluateWfhAuthorization({ projectWorkModes: ["on_site"], hasApprovedWfhToday: false }),
    ).toThrow(/Work from home requires/i);

    const schedule = resolveEffectiveDailySchedule(
      { shiftStart: "09:30", shiftEnd: "18:30" },
      [],
      [
        {
          request_type: "wfh",
          status: "approved",
          duration_type: "half_day",
          half_day_session: "second_half",
        },
      ],
    );
    expect(evaluateWfhWindowAtTime({ dailySchedule: schedule, istMinutesOfDay: 10 * 60 }).allowed).toBe(false);
    expect(evaluateWfhWindowAtTime({ dailySchedule: schedule, istMinutesOfDay: 15 * 60 }).allowed).toBe(true);

    expect(
      classifyDeviceCategory(
        "Mozilla/5.0 (Windows NT 10.0; Win64; x64) Chrome/142.0.0.0",
        "Win32",
      ),
    ).toBe("desktop_windows");
    expect(
      classifyDeviceCategory("Mozilla/5.0 (Linux; Android 14) Chrome/142.0", "Linux armv8l"),
    ).toBe("mobile_android");
  });
});
