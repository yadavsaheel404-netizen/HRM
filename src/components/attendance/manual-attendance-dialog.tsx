"use client";

import { useEffect, useMemo, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import {
  AlertTriangle,
  CheckCircle2,
  Clock,
  Info,
  Search,
  ShieldCheck,
  UserCheck,
} from "lucide-react";
import { toast } from "sonner";
import type { ActiveWorkforceMember } from "@/lib/attendance/attendance-summary";
import {
  MANUAL_ACTION_LABELS,
  type ManualAttendanceActionType,
} from "@/lib/attendance/manual-attendance";
import {
  previewManualAttendance,
  recordManualAttendance,
} from "@/lib/attendance/manual-attendance.functions";
import { ATTENDANCE_WORK_MODE_LABELS, optionsOf } from "@/lib/enums";
import type { OversightRow } from "@/lib/oversight.server";
import { todayIso } from "@/lib/timezone";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Textarea } from "@/components/ui/textarea";

const WORK_MODE_OPTIONS = optionsOf(ATTENDANCE_WORK_MODE_LABELS);

function toIstHm(iso: string | null | undefined): string {
  if (!iso) return "";
  try {
    const ms = Date.parse(iso);
    if (Number.isNaN(ms)) return "";
    const ist = new Date(ms + (5 * 60 + 30) * 60_000);
    return ist.toISOString().slice(11, 16);
  } catch {
    return "";
  }
}

function formatIstFull(iso: string | null | undefined): string {
  if (!iso) return "—";
  try {
    return `${new Date(iso).toLocaleTimeString("en-IN", {
      timeZone: "Asia/Kolkata",
      hour: "2-digit",
      minute: "2-digit",
      hour12: true,
    })} IST`;
  } catch {
    return "—";
  }
}

export function ManualAttendanceDialog({
  open,
  onOpenChange,
  eligibleMembers,
  defaultDate,
  initialRow,
  actorIsSuperAdmin,
  onSuccess,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  eligibleMembers: ActiveWorkforceMember[];
  defaultDate: string;
  initialRow: OversightRow | null;
  actorIsSuperAdmin: boolean;
  onSuccess: () => Promise<void> | void;
}) {
  const [empSearch, setEmpSearch] = useState("");
  const [targetUserId, setTargetUserId] = useState("");
  const [workDate, setWorkDate] = useState(defaultDate || todayIso());
  const [actionType, setActionType] = useState<ManualAttendanceActionType>("manual_check_in");
  const [actualTimeHm, setActualTimeHm] = useState("");
  const [workMode, setWorkMode] = useState<"wfo" | "wfh" | "hybrid" | "client_location" | "field_work">("wfo");
  const [officeLocationId, setOfficeLocationId] = useState<string>("");
  const [reason, setReason] = useState("");
  const [evidenceRemarks, setEvidenceRemarks] = useState("");
  const [confirmedVerified, setConfirmedVerified] = useState(false);
  const [finalizedOverrideApproved, setFinalizedOverrideApproved] = useState(false);
  const [busy, setBusy] = useState(false);

  // Sync dialog defaults when opened for a specific row or "+ Manual Attendance"
  useEffect(() => {
    if (!open) return;
    if (initialRow) {
      setTargetUserId(initialRow.userId);
      setWorkDate(initialRow.workDate);
      const hasCheckIn = Boolean(initialRow.checkInAt);
      const nextAction: ManualAttendanceActionType = hasCheckIn
        ? "correct_check_in"
        : "manual_check_in";
      setActionType(nextAction);
      setActualTimeHm(hasCheckIn ? toIstHm(initialRow.checkInAt) : "");
      setWorkMode(
        initialRow.workMode && initialRow.workMode !== "unrecorded"
          ? (initialRow.workMode as typeof workMode)
          : "wfo",
      );
    } else {
      setTargetUserId(eligibleMembers[0]?.userId ?? "");
      setWorkDate(defaultDate || todayIso());
      setActionType("manual_check_in");
      setActualTimeHm("");
      setWorkMode("wfo");
    }
    setEmpSearch("");
    setReason("");
    setEvidenceRemarks("");
    setConfirmedVerified(false);
    setFinalizedOverrideApproved(false);
  }, [open, initialRow, defaultDate, eligibleMembers]);

  const filteredMembers = useMemo(() => {
    const q = empSearch.trim().toLowerCase();
    if (!q) return eligibleMembers;
    return eligibleMembers.filter(
      (m) =>
        m.fullName.toLowerCase().includes(q) ||
        (m.employeeCode ?? "").toLowerCase().includes(q) ||
        (m.workEmail ?? "").toLowerCase().includes(q),
    );
  }, [eligibleMembers, empSearch]);

  const selectedMember = useMemo(
    () => eligibleMembers.find((m) => m.userId === targetUserId) ?? null,
    [eligibleMembers, targetUserId],
  );

  const { data: preview, isFetching: previewLoading } = useQuery({
    queryKey: ["manual-attendance-preview", targetUserId, workDate, actionType, actualTimeHm],
    queryFn: () =>
      previewManualAttendance({
        data: {
          targetUserId,
          workDate,
          actionType,
          actualTimeHm: actualTimeHm || null,
        },
      }),
    enabled: open && Boolean(targetUserId) && Boolean(workDate),
  });

  // Auto-adjust sensible defaults from preview
  useEffect(() => {
    if (!preview) return;
    if (!officeLocationId && preview.offices.length > 0) {
      setOfficeLocationId(preview.existingDay?.officeLocationId ?? preview.offices[0]!.id);
    }
  }, [preview, officeLocationId]);

  const isCheckInAction =
    actionType === "manual_check_in" || actionType === "correct_check_in";

  async function handleSubmit(e: React.FormEvent) {
    e.preventDefault();
    if (!targetUserId) {
      toast.error("Select an employee first.");
      return;
    }
    if (!actualTimeHm) {
      toast.error("Enter the verified actual time.");
      return;
    }

    setBusy(true);
    try {
      const res = await recordManualAttendance({
        data: {
          targetUserId,
          workDate,
          actionType,
          actualTimeHm,
          workMode,
          officeLocationId: workMode === "wfo" ? officeLocationId || null : null,
          reason,
          evidenceRemarks,
          confirmedVerified,
          finalizedOverrideApproved,
        },
      });
      toast.success(
        `Attendance saved (${res.entrySourceLabel}) — Status: ${res.displayArrivalLabel}`,
      );
      onOpenChange(false);
      await onSuccess();
    } catch (error) {
      toast.error(error instanceof Error ? error.message : "Could not record manual attendance.");
    } finally {
      setBusy(false);
    }
  }

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="max-w-2xl max-h-[90vh] overflow-y-auto">
        <DialogHeader>
          <DialogTitle className="flex items-center gap-2">
            <ShieldCheck className="size-5 text-primary" />
            Manual Attendance &amp; Verified Time Correction
          </DialogTitle>
          <DialogDescription>
            Record or correct an employee&apos;s verified actual arrival or departure time in IST. Punctuality (On Time / Late) is calculated automatically against the effective shift policy and recorded in the immutable audit log.
          </DialogDescription>
        </DialogHeader>

        <form onSubmit={handleSubmit} className="space-y-4 text-sm">
          {/* Employee Search + Selector + Read-Only Employee ID */}
          <div className="grid gap-3 sm:grid-cols-3">
            <div className="space-y-1.5 sm:col-span-2">
              <Label htmlFor="manual-emp-select">Employee</Label>
              <div className="relative mb-1.5">
                <Search className="absolute left-2.5 top-2 size-3.5 text-muted-foreground" />
                <Input
                  placeholder="Search name, TAS ID, or email..."
                  value={empSearch}
                  onChange={(e) => setEmpSearch(e.target.value)}
                  className="h-8 pl-8 text-xs"
                />
              </div>
              <select
                id="manual-emp-select"
                className="h-9 w-full rounded-md border border-input bg-background px-3 text-xs"
                value={targetUserId}
                onChange={(e) => setTargetUserId(e.target.value)}
                required
              >
                <option value="">Select active employee…</option>
                {filteredMembers.map((m) => (
                  <option key={m.userId} value={m.userId}>
                    {m.fullName} ({m.employeeCode || "No ID"}) · {m.departmentName || m.workType}
                  </option>
                ))}
              </select>
            </div>

            <div className="space-y-1.5">
              <Label>Employee ID</Label>
              <Input
                readOnly
                value={selectedMember?.employeeCode || "—"}
                className="h-9 bg-muted/40 font-mono text-xs"
              />
              <p className="text-[11px] text-muted-foreground capitalize">
                {selectedMember?.departmentName || "Operations"} · {selectedMember?.workType ?? ""}
              </p>
            </div>
          </div>

          {preview?.isSelfTarget ? (
            <div className="flex items-start gap-2 rounded-md border border-destructive/50 bg-destructive/10 p-3 text-xs text-destructive">
              <AlertTriangle className="mt-0.5 size-4 shrink-0" />
              <span>
                Segregation-of-duties policy blocks self-correction. Submit an Attendance Correction request on /requests for independent approval.
              </span>
            </div>
          ) : null}

          {/* Date, Action Type, Verified Time */}
          <div className="grid gap-3 sm:grid-cols-3">
            <div className="space-y-1.5">
              <Label htmlFor="manual-date">Work Date (IST)</Label>
              <Input
                id="manual-date"
                type="date"
                max={todayIso()}
                value={workDate}
                onChange={(e) => setWorkDate(e.target.value)}
                required
              />
            </div>

            <div className="space-y-1.5">
              <Label htmlFor="manual-action">Action</Label>
              <select
                id="manual-action"
                className="h-9 w-full rounded-md border border-input bg-background px-2.5 text-xs"
                value={actionType}
                onChange={(e) => {
                  const next = e.target.value as ManualAttendanceActionType;
                  setActionType(next);
                  if (preview?.existingDay) {
                    if (next === "correct_check_in") {
                      setActualTimeHm(toIstHm(preview.existingDay.checkInAt));
                    } else if (next === "correct_check_out") {
                      setActualTimeHm(toIstHm(preview.existingDay.checkOutAt));
                    }
                  }
                }}
              >
                {(Object.keys(MANUAL_ACTION_LABELS) as ManualAttendanceActionType[]).map((key) => (
                  <option key={key} value={key}>
                    {MANUAL_ACTION_LABELS[key]}
                  </option>
                ))}
              </select>
            </div>

            <div className="space-y-1.5">
              <Label htmlFor="manual-time">
                {isCheckInAction ? "Verified Actual Arrival (IST)" : "Verified Actual Check-Out (IST)"}
              </Label>
              <Input
                id="manual-time"
                type="time"
                value={actualTimeHm}
                onChange={(e) => setActualTimeHm(e.target.value)}
                required
              />
            </div>
          </div>

          {/* Work Mode & Office Location */}
          <div className="grid gap-3 sm:grid-cols-2">
            <div className="space-y-1.5">
              <Label htmlFor="manual-work-mode">Work Mode</Label>
              <select
                id="manual-work-mode"
                className="h-9 w-full rounded-md border border-input bg-background px-3 text-xs"
                value={workMode}
                onChange={(e) => setWorkMode(e.target.value as typeof workMode)}
              >
                {WORK_MODE_OPTIONS.map((opt) => (
                  <option key={opt.value} value={opt.value}>
                    {opt.label}
                  </option>
                ))}
              </select>
            </div>

            <div className="space-y-1.5">
              <Label htmlFor="manual-office">
                Office Location {workMode === "wfo" ? "(required)" : "(N/A)"}
              </Label>
              <select
                id="manual-office"
                className="h-9 w-full rounded-md border border-input bg-background px-3 text-xs"
                value={workMode === "wfo" ? officeLocationId : ""}
                disabled={workMode !== "wfo"}
                onChange={(e) => setOfficeLocationId(e.target.value)}
              >
                {workMode !== "wfo" ? (
                  <option value="">Not required for remote/field mode</option>
                ) : (
                  (preview?.offices ?? []).map((off) => (
                    <option key={off.id} value={off.id}>
                      {off.name} ({off.radiusMeters}m geofence)
                    </option>
                  ))
                )}
              </select>
            </div>
          </div>

          {/* Live Server Schedule & Punctuality Preview */}
          {preview ? (
            <div className="rounded-lg border bg-muted/30 p-3 text-xs space-y-2">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <span className="font-semibold text-foreground flex items-center gap-1.5">
                  <Clock className="size-3.5 text-primary" />
                  Shift &amp; Calculation Preview {previewLoading ? "(updating…)" : ""}
                </span>
                <div className="flex flex-wrap items-center gap-1.5">
                  <Badge variant="outline" className="text-[10px]">
                    Reporting: {preview.scheduledReportingTimeIst}
                  </Badge>
                  <Badge
                    variant={preview.cycleIsFinalized ? "destructive" : "secondary"}
                    className="text-[10px]"
                  >
                    Cycle: {preview.cycleLabel} ({preview.cycleIsFinalized ? "Finalized" : "Open"})
                  </Badge>
                </div>
              </div>

              {preview.hasFullDayLeave ? (
                <p className="text-destructive font-medium">
                  Conflict: Employee has an approved Full-Day Leave on {workDate}.
                </p>
              ) : null}

              {preview.halfDayLeaveSession ? (
                <p className="text-sky-700 dark:text-sky-300">
                  Half-Day Leave ({preview.halfDayLeaveSession === "first_half" ? "First Half" : "Second Half"}) is active on this date — effective check-in baseline is {preview.scheduledReportingTimeIst}.
                </p>
              ) : null}

              <div className="grid gap-2 sm:grid-cols-2 pt-1 border-t border-border/60">
                <div>
                  <span className="text-[11px] text-muted-foreground block">Existing Record (Before):</span>
                  {preview.existingDay?.checkInAt ? (
                    <p className="font-medium text-foreground">
                      In: {formatIstFull(preview.existingDay.checkInAt)}
                      {preview.existingDay.checkOutAt
                        ? ` · Out: ${formatIstFull(preview.existingDay.checkOutAt)}`
                        : ""}
                      <span className="block text-[11px] text-muted-foreground">
                        Source: {preview.existingDay.entrySourceLabel}
                      </span>
                    </p>
                  ) : (
                    <p className="text-muted-foreground">No check-in recorded for {workDate}</p>
                  )}
                </div>

                <div>
                  <span className="text-[11px] text-muted-foreground block">Calculated Classification (After):</span>
                  {isCheckInAction && preview.previewArrival ? (
                    <div className="flex items-center gap-1.5 mt-0.5">
                      {preview.previewArrival.arrivalStatus === "on_time" ? (
                        <Badge variant="success" className="text-[11px]">
                          <CheckCircle2 className="mr-1 size-3" />
                          On Time
                        </Badge>
                      ) : (
                        <Badge variant="warning" className="text-[11px]">
                          <AlertTriangle className="mr-1 size-3" />
                          {preview.previewArrival.displayLabel}
                        </Badge>
                      )}
                      <span className="text-[11px] text-muted-foreground">
                        (Source: Manual Override)
                      </span>
                    </div>
                  ) : (
                    <p className="text-muted-foreground">
                      {actualTimeHm ? `Verified time: ${actualTimeHm} IST` : "Enter actual verified time above"}
                    </p>
                  )}
                </div>
              </div>
            </div>
          ) : null}

          {preview?.cycleIsFinalized ? (
            <div className="rounded-md border border-amber-500/40 bg-amber-500/10 p-3 text-xs space-y-2">
              <p className="font-medium text-amber-900 dark:text-amber-200 flex items-center gap-1.5">
                <Info className="size-4 shrink-0" />
                {actorIsSuperAdmin
                  ? "Finalized 27th–26th Payroll Cycle: explicit Super Admin override confirmation required."
                  : "This 27th–26th attendance cycle is Finalized. Only a Super Admin can authorize retrospective cycle adjustments."}
              </p>
              {actorIsSuperAdmin ? (
                <label className="flex items-center gap-2 cursor-pointer">
                  <input
                    type="checkbox"
                    className="size-4 accent-primary"
                    checked={finalizedOverrideApproved}
                    onChange={(e) => setFinalizedOverrideApproved(e.target.checked)}
                  />
                  <span>Authorize retrospective adjustment inside finalized cycle ({preview.cycleLabel})</span>
                </label>
              ) : null}
            </div>
          ) : null}

          {/* Mandatory Reason & Verification Evidence */}
          <div className="space-y-1.5">
            <Label htmlFor="manual-reason">Correction Reason (required)</Label>
            <Input
              id="manual-reason"
              required
              value={reason}
              onChange={(e) => setReason(e.target.value)}
              placeholder="e.g. Office geofence check-in failed repeatedly during morning arrival"
            />
          </div>

          <div className="space-y-1.5">
            <Label htmlFor="manual-evidence">
              Verification Evidence / Remarks (required, private to HR/Admin)
            </Label>
            <Textarea
              id="manual-evidence"
              required
              rows={2}
              value={evidenceRemarks}
              onChange={(e) => setEvidenceRemarks(e.target.value)}
              placeholder="e.g. Verified against office security desk entry log & lead confirmation at 9:22 AM"
            />
          </div>

          <label className="flex items-start gap-2 rounded-md border bg-muted/20 p-2.5 text-xs cursor-pointer">
            <input
              type="checkbox"
              className="mt-0.5 size-4 accent-primary"
              checked={confirmedVerified}
              onChange={(e) => setConfirmedVerified(e.target.checked)}
            />
            <span>
              I confirm that this employee&apos;s actual arrival/departure time has been independently verified, and understand this record will be marked as a Manual Override (not geofence verified) in the immutable audit log.
            </span>
          </label>

          <DialogFooter>
            <Button
              type="button"
              variant="ghost"
              disabled={busy}
              onClick={() => onOpenChange(false)}
            >
              Cancel
            </Button>
            <Button
              type="submit"
              disabled={
                busy ||
                !targetUserId ||
                !actualTimeHm ||
                !confirmedVerified ||
                Boolean(preview?.isSelfTarget) ||
                Boolean(preview?.hasFullDayLeave) ||
                Boolean(preview?.cycleIsFinalized && (!actorIsSuperAdmin || !finalizedOverrideApproved))
              }
            >
              <UserCheck className="mr-1.5 size-4" />
              {busy ? "Recording…" : "Save Verified Attendance"}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}
