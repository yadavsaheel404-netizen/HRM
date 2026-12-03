import { createFileRoute } from "@tanstack/react-router";
import { useQueryClient, useSuspenseQuery } from "@tanstack/react-query";
import { useState } from "react";
import { toast } from "sonner";
import { MapPin } from "lucide-react";
import { AppShell } from "@/components/app-shell";
import { HubSubNav, ORG_HUB_TABS } from "@/components/hub-subnav";
import { actorQueryOptions, useActor } from "@/hooks/use-actor";
import { errorToAccessScreen } from "@/components/access-denied";
import { listOfficeLocations, saveOfficeLocation } from "@/lib/locations.functions";
import {
  classifyDeviceCategory,
  evaluateOfficePinShift,
  MAX_OFFICE_PIN_ACCURACY_METERS,
  MIN_OFFICE_CHANGE_REASON_LENGTH,
  readBrowserPosition,
} from "@/lib/geo";
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "@/components/ui/alert-dialog";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";

export const Route = createFileRoute("/_authenticated/office-locations")({
  head: () => ({
    meta: [
      { title: "Office locations | The AI School HRM" },
      {
        name: "description",
        content:
          "Configure the office sites and geofence radius used to verify work-from-office check-ins.",
      },
      { property: "og:title", content: "Office locations | The AI School HRM" },
      {
        property: "og:description",
        content: "Manage office coordinates and the check-in radius for WFO verification.",
      },
      { property: "og:type", content: "website" },
      { name: "twitter:card", content: "summary" },
    ],
  }),
  loader: ({ context }) => context.queryClient.ensureQueryData(actorQueryOptions),
  component: OfficeLocationsPage,
  errorComponent: ({ error }) => errorToAccessScreen(error),
});

const BLANK = {
  id: "",
  name: "",
  address: "",
  latitude: "",
  longitude: "",
  radiusMeters: "70",
  isActive: true,
  effectiveDate: "",
  changeReason: "",
};

function OfficeLocationsPage() {
  const actor = useActor();
  const queryClient = useQueryClient();
  const canManage =
    actor.can("org:manage:all") ||
    actor.can("attendance:update:all") ||
    actor.roles.some((r) => r === "hr" || r === "admin" || r === "super_admin");
  const { data } = useSuspenseQuery({
    queryKey: ["office-locations"],
    queryFn: () => listOfficeLocations(),
  });
  const [form, setForm] = useState(BLANK);
  const [busy, setBusy] = useState(false);
  const [locating, setLocating] = useState(false);
  const [confirmDeactivate, setConfirmDeactivate] = useState(false);
  const [confirmShift, setConfirmShift] = useState<{
    shiftMeters: number;
    oldLat: number;
    oldLng: number;
    newLat: number;
    newLng: number;
  } | null>(null);

  const existingOffice = form.id
    ? data.offices.find((o) => o.id === form.id)
    : undefined;

  async function save(confirmLargeShift = false) {
    setBusy(true);
    try {
      const targetLat = Number(form.latitude);
      const targetLng = Number(form.longitude);
      const result = await saveOfficeLocation({
        data: {
          ...(form.id ? { id: form.id } : {}),
          name: form.name,
          address: form.address || null,
          latitude: targetLat,
          longitude: targetLng,
          radiusMeters: Number(form.radiusMeters),
          isActive: form.isActive,
          effectiveDate: form.effectiveDate || null,
          changeReason: form.changeReason || null,
          confirmLargeShift,
        },
      });
      if (
        Math.abs(result.office.latitude - targetLat) > 1e-6 ||
        Math.abs(result.office.longitude - targetLng) > 1e-6
      ) {
        throw new Error("Persisted coordinates did not match the requested values.");
      }
      toast.success(
        form.id
          ? `Office persisted at ${result.office.latitude.toFixed(6)}, ${result.office.longitude.toFixed(6)} (${result.office.radius_meters}m).`
          : `Office added at ${result.office.latitude.toFixed(6)}, ${result.office.longitude.toFixed(6)}.`,
      );
      setConfirmDeactivate(false);
      setConfirmShift(null);
      setForm(BLANK);
      await queryClient.invalidateQueries({ queryKey: ["office-locations"] });
    } catch (error) {
      toast.error(error instanceof Error ? error.message : "Could not save the office.");
    } finally {
      setBusy(false);
    }
  }

  async function useMyPosition() {
    const deviceCat = classifyDeviceCategory(
      typeof navigator !== "undefined" ? navigator.userAgent : null,
      typeof navigator !== "undefined" ? navigator.platform : null,
    );
    if (deviceCat.startsWith("desktop_") || deviceCat === "other") {
      toast.error(
        "Desktop geolocation is disabled for pinning office coordinates because Wi-Fi/IP lookups can drift by several kilometres. Enter verified map coordinates manually or use a GPS phone outdoors at the office entrance.",
      );
      return;
    }
    setLocating(true);
    try {
      const pos = await readBrowserPosition({ sampleWindowMs: 6500 });
      if (pos.accuracy == null || pos.accuracy > MAX_OFFICE_PIN_ACCURACY_METERS) {
        toast.error(
          `Blocked coarse location pin (accuracy ±${pos.accuracy != null ? Math.round(pos.accuracy) : "unknown"} m; must be ≤ ${MAX_OFFICE_PIN_ACCURACY_METERS} m). Enter verified map coordinates manually or retry outdoors.`,
        );
        return;
      }
      setForm((f) => ({
        ...f,
        latitude: String(pos.latitude),
        longitude: String(pos.longitude),
      }));
      toast.success(`Coordinates filled (accuracy ±${Math.round(pos.accuracy)} m).`);
    } catch (error) {
      toast.error(error instanceof Error ? error.message : "Location unavailable.");
    } finally {
      setLocating(false);
    }
  }

  function handleSubmit(e: React.FormEvent) {
    e.preventDefault();
    if (existingOffice?.is_active && !form.isActive) {
      setConfirmDeactivate(true);
      return;
    }
    if (existingOffice) {
      const shift = evaluateOfficePinShift(
        { latitude: Number(existingOffice.latitude), longitude: Number(existingOffice.longitude) },
        { latitude: Number(form.latitude), longitude: Number(form.longitude) },
      );
      if (shift.requiresConfirmation) {
        setConfirmShift({
          shiftMeters: shift.shiftMeters,
          oldLat: Number(existingOffice.latitude),
          oldLng: Number(existingOffice.longitude),
          newLat: Number(form.latitude),
          newLng: Number(form.longitude),
        });
        return;
      }
    }
    void save(false);
  }

  const canSave =
    Boolean(form.name.trim()) &&
    form.latitude.trim() !== "" &&
    form.longitude.trim() !== "" &&
    !Number.isNaN(Number(form.latitude)) &&
    !Number.isNaN(Number(form.longitude)) &&
    (!form.id || form.changeReason.trim().length >= MIN_OFFICE_CHANGE_REASON_LENGTH);

  return (
    <AppShell
      title="Office locations"
      description="Work-from-office check-ins are only accepted inside one of these radii."
    >
      <HubSubNav tabs={ORG_HUB_TABS} />
      <div className="grid gap-4 lg:grid-cols-3">
        <Card className="lg:col-span-2">
          <CardHeader>
            <CardTitle className="text-base">Configured offices</CardTitle>
            <CardDescription>
              Only active offices are used to verify a work-from-office check-in.
            </CardDescription>
          </CardHeader>
          <CardContent className="space-y-3">
            {data.offices.length === 0 && (
              <p className="text-sm text-muted-foreground">No offices configured yet.</p>
            )}
            {data.offices.map((office) => (
              <div
                key={office.id}
                className={`flex flex-wrap items-start justify-between gap-3 rounded-md border p-3 text-sm ${
                  form.id === office.id ? "border-primary/60 bg-primary/5" : ""
                }`}
              >
                <div className="space-y-1">
                  <div className="flex flex-wrap items-center gap-2 font-medium">
                    <MapPin className="size-4 shrink-0 text-muted-foreground" />
                    <span>{office.name}</span>
                    <Badge variant={office.is_active ? "success" : "neutral"}>
                      {office.is_active ? "Active" : "Inactive"}
                    </Badge>
                  </div>
                  {office.address && (
                    <p className="text-muted-foreground">{office.address}</p>
                  )}
                  <p className="tabular-nums text-xs text-muted-foreground">
                    {Number(office.latitude).toFixed(6)}, {Number(office.longitude).toFixed(6)} ·
                    radius {office.radius_meters}m
                    {office.effective_date ? ` · Effective ${office.effective_date}` : ""}
                  </p>
                  {office.last_modified_by_name || office.change_reason ? (
                    <p className="text-[11px] text-muted-foreground">
                      {office.last_modified_by_name ? `Updated by ${office.last_modified_by_name}` : "Updated"}
                      {office.change_reason ? ` — ${office.change_reason}` : ""}
                    </p>
                  ) : null}
                </div>
                {canManage && (
                  <Button
                    size="sm"
                    variant="secondary"
                    onClick={() =>
                      setForm({
                        id: office.id,
                        name: office.name,
                        address: office.address ?? "",
                        latitude: String(office.latitude),
                        longitude: String(office.longitude),
                        radiusMeters: String(office.radius_meters),
                        isActive: office.is_active,
                        effectiveDate: office.effective_date ?? "",
                        changeReason: "",
                      })
                    }
                  >
                    Edit
                  </Button>
                )}
              </div>
            ))}
          </CardContent>
        </Card>

        {canManage && (
          <Card>
            <CardHeader>
              <CardTitle className="text-base">{form.id ? "Edit office" : "Add office"}</CardTitle>
              <CardDescription>
                A tighter radius is stricter; GPS accuracy on phones is typically 10–50m.
              </CardDescription>
            </CardHeader>
            <CardContent>
              <form onSubmit={handleSubmit} className="space-y-3">
                <div className="space-y-1.5">
                  <Label htmlFor="office-name">Name</Label>
                  <Input
                    id="office-name"
                    required
                    value={form.name}
                    onChange={(e) => setForm({ ...form, name: e.target.value })}
                    placeholder="AV HUB"
                  />
                </div>
                <div className="space-y-1.5">
                  <Label htmlFor="office-address">Address (optional)</Label>
                  <Input
                    id="office-address"
                    value={form.address}
                    onChange={(e) => setForm({ ...form, address: e.target.value })}
                  />
                </div>
                <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
                  <div className="space-y-1.5">
                    <Label htmlFor="office-lat">Latitude</Label>
                    <Input
                      id="office-lat"
                      required
                      inputMode="decimal"
                      value={form.latitude}
                      onChange={(e) => setForm({ ...form, latitude: e.target.value })}
                      placeholder="17.440396"
                    />
                  </div>
                  <div className="space-y-1.5">
                    <Label htmlFor="office-lng">Longitude</Label>
                    <Input
                      id="office-lng"
                      required
                      inputMode="decimal"
                      value={form.longitude}
                      onChange={(e) => setForm({ ...form, longitude: e.target.value })}
                      placeholder="78.386981"
                    />
                  </div>
                </div>
                <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
                  <div className="space-y-1.5">
                    <Label htmlFor="office-radius">Radius (metres)</Label>
                    <Input
                      id="office-radius"
                      type="number"
                      min={20}
                      max={5000}
                      value={form.radiusMeters}
                      onChange={(e) => setForm({ ...form, radiusMeters: e.target.value })}
                    />
                  </div>
                  <div className="space-y-1.5">
                    <Label htmlFor="office-effective-date">Effective date (optional)</Label>
                    <Input
                      id="office-effective-date"
                      type="date"
                      value={form.effectiveDate}
                      onChange={(e) => setForm({ ...form, effectiveDate: e.target.value })}
                    />
                  </div>
                </div>
                <div className="space-y-1.5">
                  <Label htmlFor="office-reason">
                    Change reason {form.id ? `(required, min ${MIN_OFFICE_CHANGE_REASON_LENGTH} chars)` : "(optional)"}
                  </Label>
                  <Input
                    id="office-reason"
                    required={Boolean(form.id)}
                    value={form.changeReason}
                    onChange={(e) => setForm({ ...form, changeReason: e.target.value })}
                    placeholder="e.g. Verified office entrance GPS coordinates"
                  />
                </div>
                <label
                  htmlFor="office-active"
                  className="flex cursor-pointer items-center gap-2 text-sm"
                >
                  <input
                    id="office-active"
                    type="checkbox"
                    className="size-4 accent-primary"
                    checked={form.isActive}
                    onChange={(e) => setForm({ ...form, isActive: e.target.checked })}
                  />
                  <span>Active (used for WFO geofence verification)</span>
                </label>
                <div className="flex flex-wrap gap-2 pt-1">
                  <Button type="submit" disabled={busy || locating || !canSave}>
                    {busy ? "Saving…" : form.id ? "Save changes" : "Add office"}
                  </Button>
                  <Button
                    type="button"
                    variant="secondary"
                    disabled={locating || busy}
                    onClick={() => void useMyPosition()}
                  >
                    {locating ? "Locating…" : "Use my position"}
                  </Button>
                  {form.id && (
                    <Button
                      type="button"
                      variant="ghost"
                      disabled={busy}
                      onClick={() => setForm(BLANK)}
                    >
                      Cancel
                    </Button>
                  )}
                </div>
              </form>
            </CardContent>
          </Card>
        )}
      </div>

      <AlertDialog open={confirmDeactivate} onOpenChange={setConfirmDeactivate}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>Deactivate {form.name}?</AlertDialogTitle>
            <AlertDialogDescription>
              Employees checking in under Work-From-Office (WFO) at{" "}
              <span className="font-medium text-foreground">{form.name}</span> will no longer match
              this geofence until it is re-activated.
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel disabled={busy}>Cancel</AlertDialogCancel>
            <AlertDialogAction
              disabled={busy}
              onClick={(e) => {
                e.preventDefault();
                void save(true);
              }}
            >
              {busy ? "Saving…" : "Deactivate office"}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>

      <AlertDialog
        open={Boolean(confirmShift)}
        onOpenChange={(o) => !o && setConfirmShift(null)}
      >
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>Confirm coordinate shift ({confirmShift?.shiftMeters} m)?</AlertDialogTitle>
            <AlertDialogDescription>
              You are moving <span className="font-medium text-foreground">{form.name}</span> from{" "}
              <span className="tabular-nums font-medium text-foreground">
                {confirmShift?.oldLat.toFixed(6)}, {confirmShift?.oldLng.toFixed(6)}
              </span>{" "}
              to{" "}
              <span className="tabular-nums font-medium text-foreground">
                {confirmShift?.newLat.toFixed(6)}, {confirmShift?.newLng.toFixed(6)}
              </span>
              . Double-check both Latitude and Longitude so half-edited or desktop IP coordinates do not break WFO check-ins.
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel disabled={busy}>Cancel</AlertDialogCancel>
            <AlertDialogAction
              disabled={busy}
              onClick={(e) => {
                e.preventDefault();
                void save(true);
              }}
            >
              {busy ? "Saving…" : "Confirm & save coordinates"}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </AppShell>
  );
}
