"use client";

import { useEffect, useMemo, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import {
  AlertTriangle,
  Check,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  Clock,
  Search,
  Users,
  X,
} from "lucide-react";
import { toast } from "sonner";
import type { ActiveWorkforceMember } from "@/lib/attendance/attendance-summary";
import { evaluateMorningPunctuality } from "@/lib/attendance/attendance-monitoring";
import {
  previewBulkManualAttendance,
  previewManualAttendance,
  recordBulkManualAttendance,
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

const WORK_MODE_OPTIONS = optionsOf(ATTENDANCE_WORK_MODE_LABELS);

type DialogTab = "single" | "bulk";
type WorkModeValue = "wfo" | "wfh" | "hybrid" | "client_location" | "field_work";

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

function formatIstShort(iso: string | null | undefined): string {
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

function formatHm12Local(hm: string): string {
  if (!/^([01]\d|2[0-3]):([0-5]\d)$/.test(hm)) return hm;
  const [hStr, mStr] = hm.split(":");
  const h = Number(hStr);
  const suffix = h >= 12 ? "PM" : "AM";
  const h12 = h % 12 === 0 ? 12 : h % 12;
  return `${h12}:${mStr} ${suffix} IST`;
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
  const [tab, setTab] = useState<DialogTab>("single");

  // Single Employee state
  const [dropdownOpen, setDropdownOpen] = useState(false);
  const [empSearch, setEmpSearch] = useState("");
  const [targetUserId, setTargetUserId] = useState("");
  const [workDate, setWorkDate] = useState(defaultDate || todayIso());
  const [actualTimeHm, setActualTimeHm] = useState("09:30");
  const [confirmOverwrite, setConfirmOverwrite] = useState(false);
  const [showMoreOptions, setShowMoreOptions] = useState(false);
  const [timeField, setTimeField] = useState<"arrival" | "checkout">("arrival");
  const [workMode, setWorkMode] = useState<WorkModeValue>("wfo");
  const [note, setNote] = useState("");
  const [finalizedOverrideApproved, setFinalizedOverrideApproved] = useState(false);
  const [busy, setBusy] = useState(false);

  // Bulk Employees state
  const [bulkDate, setBulkDate] = useState(defaultDate || todayIso());
  const [bulkCommonTime, setBulkCommonTime] = useState("09:30");
  const [bulkSearch, setBulkSearch] = useState("");
  const [selectedIds, setSelectedIds] = useState<string[]>([]);
  const [bulkRowTimes, setBulkRowTimes] = useState<Record<string, string>>({});
  const [bulkOverwriteIds, setBulkOverwriteIds] = useState<Record<string, boolean>>({});
  const [bulkWorkMode, setBulkWorkMode] = useState<WorkModeValue>("wfo");
  const [bulkNote, setBulkNote] = useState("");
  const [bulkShowMore, setBulkShowMore] = useState(false);
  const [bulkFinalizedApproved, setBulkFinalizedApproved] = useState(false);
  const [bulkResults, setBulkResults] = useState<{
    summary: { total: number; succeeded: number; skipped: number; failed: number };
    results: Array<{
      userId: string;
      fullName: string;
      employeeCode: string | null;
      status: "succeeded" | "skipped" | "failed";
      message: string;
    }>;
  } | null>(null);

  useEffect(() => {
    if (!open) return;
    const baseDate = defaultDate && defaultDate <= todayIso() ? defaultDate : todayIso();
    setTab("single");
    setDropdownOpen(false);
    setEmpSearch("");
    setConfirmOverwrite(false);
    setShowMoreOptions(false);
    setTimeField("arrival");
    setNote("");
    setFinalizedOverrideApproved(false);

    if (initialRow) {
      setTargetUserId(initialRow.userId);
      setWorkDate(initialRow.workDate);
      setActualTimeHm(initialRow.checkInAt ? toIstHm(initialRow.checkInAt) : "09:30");
      setWorkMode(
        initialRow.workMode && initialRow.workMode !== "unrecorded"
          ? (initialRow.workMode as WorkModeValue)
          : "wfo",
      );
    } else {
      setTargetUserId(eligibleMembers[0]?.userId ?? "");
      setWorkDate(baseDate);
      setActualTimeHm("09:30");
      setWorkMode("wfo");
    }

    setBulkDate(baseDate);
    setBulkCommonTime("09:30");
    setBulkSearch("");
    setSelectedIds([]);
    setBulkRowTimes({});
    setBulkOverwriteIds({});
    setBulkWorkMode("wfo");
    setBulkNote("");
    setBulkShowMore(false);
    setBulkFinalizedApproved(false);
    setBulkResults(null);
  }, [open, initialRow, defaultDate, eligibleMembers]);

  // Reset overwrite confirmation whenever target/date/time/mode changes
  useEffect(() => {
    setConfirmOverwrite(false);
  }, [targetUserId, workDate, actualTimeHm, timeField]);

  const filteredSingleMembers = useMemo(() => {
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

  const singleActionType =
    timeField === "checkout" ? "manual_check_out" : "auto";

  const { data: preview, isFetching: previewLoading } = useQuery({
    queryKey: ["manual-attendance-preview", targetUserId, workDate, singleActionType, actualTimeHm],
    queryFn: () =>
      previewManualAttendance({
        data: {
          targetUserId,
          workDate,
          actionType: timeField === "checkout" ? "manual_check_out" : "manual_check_in",
          actualTimeHm: actualTimeHm || null,
        },
      }),
    enabled: open && tab === "single" && Boolean(targetUserId) && Boolean(workDate),
  });

  const { data: bulkPreview } = useQuery({
    queryKey: ["manual-attendance-bulk-preview", bulkDate],
    queryFn: () => previewBulkManualAttendance({ data: { workDate: bulkDate } }),
    enabled: open && tab === "bulk" && Boolean(bulkDate),
  });

  const hasExistingSingleCheckIn =
    timeField === "arrival" && Boolean(preview?.existingDay?.checkInAt);
  const hasExistingSingleCheckOut =
    timeField === "checkout" && Boolean(preview?.existingDay?.checkOutAt);
  const needsSingleOverwriteConfirm = hasExistingSingleCheckIn || hasExistingSingleCheckOut;

  async function handleSingleSubmit(e: React.FormEvent) {
    e.preventDefault();
    if (!targetUserId || !actualTimeHm) return;

    if (needsSingleOverwriteConfirm && !confirmOverwrite) {
      setConfirmOverwrite(true);
      return;
    }

    const resolvedAction =
      timeField === "checkout"
        ? hasExistingSingleCheckOut
          ? "correct_check_out"
          : "manual_check_out"
        : "auto";

    setBusy(true);
    try {
      const res = await recordManualAttendance({
        data: {
          targetUserId,
          workDate,
          actionType: resolvedAction,
          actualTimeHm,
          workMode,
          reason: note.trim() || null,
          confirmOverwrite: needsSingleOverwriteConfirm ? confirmOverwrite : true,
          finalizedOverrideApproved,
        },
      });
      toast.success(
        `${selectedMember?.fullName ?? "Employee"} marked ${res.displayArrivalLabel} (${formatHm12Local(actualTimeHm)}).`,
      );
      onOpenChange(false);
      await onSuccess();
    } catch (error) {
      toast.error(error instanceof Error ? error.message : "Could not mark attendance.");
    } finally {
      setBusy(false);
    }
  }

  // Bulk helpers
  const filteredBulkMembers = useMemo(() => {
    const q = bulkSearch.trim().toLowerCase();
    return eligibleMembers.filter((m) => {
      const info = bulkPreview?.byUserId[m.userId];
      if (info?.isSelf) return false;
      if (!q) return true;
      return (
        m.fullName.toLowerCase().includes(q) ||
        (m.employeeCode ?? "").toLowerCase().includes(q) ||
        (m.workEmail ?? "").toLowerCase().includes(q)
      );
    });
  }, [eligibleMembers, bulkSearch, bulkPreview]);

  function toggleBulkMember(uid: string) {
    setBulkResults(null);
    setSelectedIds((prev) => {
      if (prev.includes(uid)) {
        return prev.filter((id) => id !== uid);
      }
      setBulkRowTimes((t) => (t[uid] ? t : { ...t, [uid]: bulkCommonTime }));
      return [...prev, uid];
    });
  }

  function selectAllVisible() {
    setBulkResults(null);
    const nextIds = new Set(selectedIds);
    const nextTimes = { ...bulkRowTimes };
    for (const m of filteredBulkMembers) {
      const info = bulkPreview?.byUserId[m.userId];
      if (info?.hasFullDayLeave) continue;
      nextIds.add(m.userId);
      if (!nextTimes[m.userId]) {
        nextTimes[m.userId] = info?.existingCheckInAt ? toIstHm(info.existingCheckInAt) : bulkCommonTime;
      }
    }
    setSelectedIds([...nextIds]);
    setBulkRowTimes(nextTimes);
  }

  function clearBulkSelection() {
    setSelectedIds([]);
    setBulkOverwriteIds({});
    setBulkResults(null);
  }

  function applyCommonTimeToAll() {
    const next: Record<string, string> = { ...bulkRowTimes };
    for (const uid of selectedIds) {
      next[uid] = bulkCommonTime;
    }
    setBulkRowTimes(next);
  }

  async function handleBulkSubmit(e: React.FormEvent) {
    e.preventDefault();
    if (selectedIds.length === 0) {
      toast.error("Select at least one employee.");
      return;
    }
    setBusy(true);
    try {
      const res = await recordBulkManualAttendance({
        data: {
          workDate: bulkDate,
          defaultWorkMode: bulkWorkMode,
          note: bulkNote.trim() || null,
          finalizedOverrideApproved: bulkFinalizedApproved,
          entries: selectedIds.map((uid) => ({
            targetUserId: uid,
            actualTimeHm: bulkRowTimes[uid] || bulkCommonTime,
            workMode: bulkWorkMode,
            overwriteExisting: Boolean(bulkOverwriteIds[uid]),
          })),
        },
      });
      setBulkResults({ summary: res.summary, results: res.results });
      await onSuccess();
      if (res.summary.failed === 0 && res.summary.skipped === 0) {
        toast.success(`Marked attendance for ${res.summary.succeeded} employee(s).`);
        onOpenChange(false);
      } else {
        toast.success(
          `Batch complete: ${res.summary.succeeded} marked, ${res.summary.skipped} skipped, ${res.summary.failed} failed.`,
        );
      }
    } catch (error) {
      toast.error(error instanceof Error ? error.message : "Could not process bulk attendance.");
    } finally {
      setBusy(false);
    }
  }

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="max-w-2xl max-h-[90vh] overflow-y-auto bg-white text-neutral-950 dark:bg-neutral-950 dark:text-neutral-50 sm:p-6">
        <DialogHeader className="space-y-1">
          <DialogTitle className="text-lg font-semibold tracking-tight">
            Mark Attendance
          </DialogTitle>
          <DialogDescription className="text-xs text-neutral-500">
            Select employee(s), date, and arrival time in IST.
          </DialogDescription>
        </DialogHeader>

        {/* Minimal AI School Two-Tab Switcher */}
        <div
          role="tablist"
          aria-label="Mark Attendance mode"
          className="grid grid-cols-2 rounded-lg bg-neutral-100 p-1 dark:bg-neutral-900"
        >
          <button
            type="button"
            role="tab"
            aria-selected={tab === "single"}
            onClick={() => setTab("single")}
            className={`rounded-md py-1.5 text-xs font-medium transition-colors ${
              tab === "single"
                ? "bg-white text-neutral-950 shadow-sm dark:bg-neutral-800 dark:text-white"
                : "text-neutral-500 hover:text-neutral-900 dark:hover:text-neutral-200"
            }`}
          >
            Single Employee
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={tab === "bulk"}
            onClick={() => setTab("bulk")}
            className={`flex items-center justify-center gap-1.5 rounded-md py-1.5 text-xs font-medium transition-colors ${
              tab === "bulk"
                ? "bg-white text-neutral-950 shadow-sm dark:bg-neutral-800 dark:text-white"
                : "text-neutral-500 hover:text-neutral-900 dark:hover:text-neutral-200"
            }`}
          >
            <Users className="size-3.5" />
            Bulk Employees
          </button>
        </div>

        {tab === "single" ? (
          <form onSubmit={handleSingleSubmit} className="space-y-4">
            {/* 1. Searchable Employee Dropdown */}
            <div className="space-y-1.5">
              <Label className="text-xs font-medium text-neutral-700 dark:text-neutral-300">
                Employee
              </Label>
              <div className="relative">
                <button
                  type="button"
                  onClick={() => setDropdownOpen((o) => !o)}
                  className="flex h-10 w-full items-center justify-between rounded-md border border-neutral-200 bg-white px-3 text-left text-sm transition-colors hover:border-neutral-300 focus:outline-none focus:ring-2 focus:ring-neutral-900 dark:border-neutral-800 dark:bg-neutral-900 dark:focus:ring-neutral-200"
                >
                  {selectedMember ? (
                    <span className="flex items-center gap-2 truncate">
                      <span className="font-medium">{selectedMember.fullName}</span>
                      {selectedMember.employeeCode ? (
                        <span className="text-xs text-neutral-400">
                          {selectedMember.employeeCode}
                        </span>
                      ) : null}
                    </span>
                  ) : (
                    <span className="text-neutral-400">Select employee…</span>
                  )}
                  <ChevronDown className="size-4 shrink-0 text-neutral-400" />
                </button>

                {dropdownOpen ? (
                  <div className="absolute z-50 mt-1 w-full rounded-md border border-neutral-200 bg-white shadow-lg dark:border-neutral-800 dark:bg-neutral-900">
                    <div className="flex items-center border-b border-neutral-100 px-2.5 py-2 dark:border-neutral-800">
                      <Search className="mr-2 size-3.5 shrink-0 text-neutral-400" />
                      <input
                        type="text"
                        autoFocus
                        value={empSearch}
                        onChange={(e) => setEmpSearch(e.target.value)}
                        placeholder="Search name, TAS ID, or email…"
                        className="w-full bg-transparent text-xs outline-none placeholder:text-neutral-400"
                      />
                      {empSearch ? (
                        <button
                          type="button"
                          onClick={() => setEmpSearch("")}
                          className="text-neutral-400 hover:text-neutral-700"
                        >
                          <X className="size-3.5" />
                        </button>
                      ) : null}
                    </div>
                    <div className="max-h-52 overflow-y-auto p-1">
                      {filteredSingleMembers.length === 0 ? (
                        <p className="px-2.5 py-3 text-center text-xs text-neutral-400">
                          No active employees match “{empSearch}”
                        </p>
                      ) : (
                        filteredSingleMembers.map((m) => {
                          const isSelected = m.userId === targetUserId;
                          return (
                            <button
                              key={m.userId}
                              type="button"
                              onClick={() => {
                                setTargetUserId(m.userId);
                                setDropdownOpen(false);
                                setEmpSearch("");
                              }}
                              className={`flex w-full items-center justify-between rounded px-2.5 py-2 text-left text-xs transition-colors ${
                                isSelected
                                  ? "bg-neutral-100 font-medium text-neutral-950 dark:bg-neutral-800 dark:text-white"
                                  : "hover:bg-neutral-50 dark:hover:bg-neutral-800/60"
                              }`}
                            >
                              <div className="min-w-0">
                                <p className="truncate font-medium">{m.fullName}</p>
                                <p className="truncate text-[11px] text-neutral-400">
                                  {m.employeeCode ? `${m.employeeCode} · ` : ""}
                                  {m.departmentName || m.workType}
                                </p>
                              </div>
                              {isSelected ? <Check className="size-3.5 shrink-0 text-primary" /> : null}
                            </button>
                          );
                        })
                      )}
                    </div>
                  </div>
                ) : null}
              </div>
            </div>

            {/* 2 & 3. Attendance Date + Arrival Time */}
            <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
              <div className="space-y-1.5">
                <Label htmlFor="single-att-date" className="text-xs font-medium text-neutral-700 dark:text-neutral-300">
                  Attendance Date
                </Label>
                <Input
                  id="single-att-date"
                  type="date"
                  max={todayIso()}
                  value={workDate}
                  onChange={(e) => setWorkDate(e.target.value)}
                  className="h-10"
                  required
                />
              </div>

              <div className="space-y-1.5">
                <Label htmlFor="single-att-time" className="text-xs font-medium text-neutral-700 dark:text-neutral-300">
                  {timeField === "checkout" ? "Check-Out Time (IST)" : "Arrival Time (IST)"}
                </Label>
                <Input
                  id="single-att-time"
                  type="time"
                  value={actualTimeHm}
                  onChange={(e) => setActualTimeHm(e.target.value)}
                  className="h-10"
                  required
                />
              </div>
            </div>

            {/* Compact Reporting Time + On Time / Late Preview */}
            {preview ? (
              <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg bg-neutral-50 px-3.5 py-2.5 text-xs dark:bg-neutral-900">
                <div className="flex items-center gap-2 text-neutral-600 dark:text-neutral-400">
                  <Clock className="size-3.5 text-neutral-400" />
                  <span>
                    Scheduled: <strong className="font-medium text-neutral-900 dark:text-white">{preview.scheduledReportingTimeIst}</strong>
                  </span>
                  {previewLoading ? <span className="text-[11px] text-neutral-400">· checking…</span> : null}
                </div>

                {timeField === "arrival" && preview.previewArrival ? (
                  preview.previewArrival.arrivalStatus === "on_time" ? (
                    <Badge variant="success" className="text-[11px]">
                      <CheckCircle2 className="mr-1 size-3" />
                      On Time
                    </Badge>
                  ) : (
                    <Badge variant="warning" className="text-[11px]">
                      <AlertTriangle className="mr-1 size-3" />
                      {preview.previewArrival.displayLabel}
                    </Badge>
                  )
                ) : null}
              </div>
            ) : null}

            {/* Inline Guard Messages (Self / Leave / Existing Check-in Confirmation / Finalized Cycle) */}
            {preview?.isSelfTarget ? (
              <div className="rounded-md bg-red-50 px-3 py-2 text-xs text-red-700 dark:bg-red-950/40 dark:text-red-300">
                You cannot mark your own attendance here. Submit a request on Requests instead.
              </div>
            ) : null}

            {preview?.hasFullDayLeave ? (
              <div className="rounded-md bg-red-50 px-3 py-2 text-xs text-red-700 dark:bg-red-950/40 dark:text-red-300">
                This employee has an approved Full-Day Leave on {workDate}. Withdraw the leave first.
              </div>
            ) : null}

            {needsSingleOverwriteConfirm ? (
              <div
                className={`rounded-md px-3 py-2.5 text-xs ${
                  confirmOverwrite
                    ? "bg-amber-50 text-amber-900 dark:bg-amber-950/40 dark:text-amber-200"
                    : "bg-neutral-100 text-neutral-700 dark:bg-neutral-900 dark:text-neutral-300"
                }`}
              >
                {confirmOverwrite ? (
                  <p className="font-medium">
                    Confirm update: {formatIstShort(preview?.existingDay?.checkInAt)} →{" "}
                    <span className="text-neutral-950 dark:text-white">
                      {formatHm12Local(actualTimeHm)}
                    </span>
                  </p>
                ) : (
                  <p>
                    Existing {timeField === "checkout" ? "check-out" : "arrival"} recorded at{" "}
                    <strong>
                      {formatIstShort(
                        timeField === "checkout"
                          ? preview?.existingDay?.checkOutAt
                          : preview?.existingDay?.checkInAt,
                      )}
                    </strong>
                    . Submitting will ask you to confirm replacing it.
                  </p>
                )}
              </div>
            ) : null}

            {preview?.cycleIsFinalized ? (
              <div className="space-y-2 rounded-md bg-amber-50 p-3 text-xs text-amber-900 dark:bg-amber-950/40 dark:text-amber-200">
                <p className="font-medium">
                  {actorIsSuperAdmin
                    ? `Payroll cycle ${preview.cycleLabel} is finalized.`
                    : `Payroll cycle ${preview.cycleLabel} is finalized. Only Super Admin can adjust closed periods.`}
                </p>
                {actorIsSuperAdmin ? (
                  <>
                    <label className="flex cursor-pointer items-center gap-2">
                      <input
                        type="checkbox"
                        className="size-4 accent-primary"
                        checked={finalizedOverrideApproved}
                        onChange={(e) => setFinalizedOverrideApproved(e.target.checked)}
                      />
                      <span>Confirm adjustment inside finalized payroll period</span>
                    </label>
                    <Input
                      value={note}
                      onChange={(e) => setNote(e.target.value)}
                      placeholder="Short payroll adjustment note (min 6 characters)"
                      className="h-9 bg-white dark:bg-neutral-900"
                    />
                  </>
                ) : null}
              </div>
            ) : null}

            {/* Expandable More Options */}
            <div>
              <button
                type="button"
                onClick={() => setShowMoreOptions((v) => !v)}
                className="flex items-center gap-1 text-xs font-medium text-neutral-500 hover:text-neutral-900 dark:hover:text-neutral-200"
              >
                {showMoreOptions ? (
                  <ChevronDown className="size-3.5" />
                ) : (
                  <ChevronRight className="size-3.5" />
                )}
                More options
              </button>

              {showMoreOptions ? (
                <div className="mt-2.5 grid gap-3 rounded-lg bg-neutral-50 p-3 dark:bg-neutral-900 sm:grid-cols-2">
                  <div className="space-y-1">
                    <Label htmlFor="single-time-field" className="text-[11px] text-neutral-500">
                      Record type
                    </Label>
                    <select
                      id="single-time-field"
                      value={timeField}
                      onChange={(e) => setTimeField(e.target.value as "arrival" | "checkout")}
                      className="h-9 w-full rounded-md border border-neutral-200 bg-white px-2.5 text-xs dark:border-neutral-800 dark:bg-neutral-950"
                    >
                      <option value="arrival">Arrival (Check-in)</option>
                      <option value="checkout">Departure (Check-out)</option>
                    </select>
                  </div>
                  <div className="space-y-1">
                    <Label htmlFor="single-work-mode" className="text-[11px] text-neutral-500">
                      Work mode
                    </Label>
                    <select
                      id="single-work-mode"
                      value={workMode}
                      onChange={(e) => setWorkMode(e.target.value as WorkModeValue)}
                      className="h-9 w-full rounded-md border border-neutral-200 bg-white px-2.5 text-xs dark:border-neutral-800 dark:bg-neutral-950"
                    >
                      {WORK_MODE_OPTIONS.map((opt) => (
                        <option key={opt.value} value={opt.value}>
                          {opt.label}
                        </option>
                      ))}
                    </select>
                  </div>
                  {!preview?.cycleIsFinalized ? (
                    <div className="space-y-1 sm:col-span-2">
                      <Label htmlFor="single-note" className="text-[11px] text-neutral-500">
                        Optional note
                      </Label>
                      <Input
                        id="single-note"
                        value={note}
                        onChange={(e) => setNote(e.target.value)}
                        placeholder="Optional context saved to audit history"
                        className="h-9 bg-white text-xs dark:bg-neutral-950"
                      />
                    </div>
                  ) : null}
                </div>
              ) : null}
            </div>

            <DialogFooter className="gap-2 pt-2">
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
                  Boolean(preview?.isSelfTarget) ||
                  Boolean(preview?.hasFullDayLeave) ||
                  Boolean(
                    preview?.cycleIsFinalized &&
                      (!actorIsSuperAdmin || !finalizedOverrideApproved || note.trim().length < 6),
                  )
                }
              >
                {busy
                  ? "Saving…"
                  : confirmOverwrite
                    ? "Confirm & Update"
                    : "Mark Attendance"}
              </Button>
            </DialogFooter>
          </form>
        ) : (
          <form onSubmit={handleBulkSubmit} className="space-y-4">
            {/* Shared Date & Arrival Time */}
            <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
              <div className="space-y-1.5">
                <Label htmlFor="bulk-att-date" className="text-xs font-medium text-neutral-700 dark:text-neutral-300">
                  Attendance Date
                </Label>
                <Input
                  id="bulk-att-date"
                  type="date"
                  max={todayIso()}
                  value={bulkDate}
                  onChange={(e) => {
                    setBulkDate(e.target.value);
                    setBulkResults(null);
                  }}
                  className="h-10"
                  required
                />
              </div>
              <div className="space-y-1.5">
                <div className="flex items-center justify-between">
                  <Label htmlFor="bulk-att-time" className="text-xs font-medium text-neutral-700 dark:text-neutral-300">
                    Arrival Time (IST)
                  </Label>
                  {selectedIds.length > 0 ? (
                    <button
                      type="button"
                      onClick={applyCommonTimeToAll}
                      className="text-[11px] font-medium text-primary hover:underline"
                    >
                      Apply to all selected
                    </button>
                  ) : null}
                </div>
                <Input
                  id="bulk-att-time"
                  type="time"
                  value={bulkCommonTime}
                  onChange={(e) => {
                    const nextTime = e.target.value;
                    setBulkCommonTime(nextTime);
                    setBulkRowTimes((prev) => {
                      const updated = { ...prev };
                      for (const uid of selectedIds) {
                        if (!updated[uid]) updated[uid] = nextTime;
                      }
                      return updated;
                    });
                  }}
                  className="h-10"
                  required
                />
              </div>
            </div>

            {bulkPreview?.cycleIsFinalized ? (
              <div className="space-y-2 rounded-md bg-amber-50 p-3 text-xs text-amber-900 dark:bg-amber-950/40 dark:text-amber-200">
                <p className="font-medium">
                  {actorIsSuperAdmin
                    ? `Payroll cycle ${bulkPreview.cycleLabel} is finalized.`
                    : `Payroll cycle ${bulkPreview.cycleLabel} is finalized. Only Super Admin can mark closed cycles.`}
                </p>
                {actorIsSuperAdmin ? (
                  <>
                    <label className="flex cursor-pointer items-center gap-2">
                      <input
                        type="checkbox"
                        className="size-4 accent-primary"
                        checked={bulkFinalizedApproved}
                        onChange={(e) => setBulkFinalizedApproved(e.target.checked)}
                      />
                      <span>Confirm finalized-period batch adjustment</span>
                    </label>
                    <Input
                      value={bulkNote}
                      onChange={(e) => setBulkNote(e.target.value)}
                      placeholder="Short payroll adjustment note (min 6 characters)"
                      className="h-9 bg-white dark:bg-neutral-900"
                    />
                  </>
                ) : null}
              </div>
            ) : null}

            {/* Search + Bulk Actions Bar */}
            <div className="space-y-2">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="relative flex-1 min-w-[200px]">
                  <Search className="absolute left-2.5 top-2.5 size-3.5 text-neutral-400" />
                  <Input
                    value={bulkSearch}
                    onChange={(e) => setBulkSearch(e.target.value)}
                    placeholder="Search by name, email, or TAS ID…"
                    className="h-9 pl-8 text-xs"
                  />
                </div>
                <div className="flex items-center gap-2 text-xs">
                  <Button type="button" size="sm" variant="outline" className="h-8 text-xs" onClick={selectAllVisible}>
                    Select All Visible
                  </Button>
                  <Button
                    type="button"
                    size="sm"
                    variant="ghost"
                    className="h-8 text-xs text-neutral-500"
                    disabled={selectedIds.length === 0}
                    onClick={clearBulkSelection}
                  >
                    Clear Selection
                  </Button>
                  <Badge variant="neutral" className="tabular-nums text-[11px]">
                    {selectedIds.length} selected
                  </Badge>
                </div>
              </div>

              {/* Employee Checklist */}
              <div className="max-h-44 overflow-y-auto rounded-lg border border-neutral-200 divide-y divide-neutral-100 dark:border-neutral-800 dark:divide-neutral-800">
                {filteredBulkMembers.length === 0 ? (
                  <p className="py-4 text-center text-xs text-neutral-400">
                    No matching active employees.
                  </p>
                ) : (
                  filteredBulkMembers.map((m) => {
                    const checked = selectedIds.includes(m.userId);
                    const info = bulkPreview?.byUserId[m.userId];
                    const onLeave = Boolean(info?.hasFullDayLeave);
                    return (
                      <label
                        key={m.userId}
                        className={`flex items-center justify-between gap-2 px-3 py-2 text-xs transition-colors ${
                          onLeave
                            ? "cursor-not-allowed bg-neutral-50 opacity-50 dark:bg-neutral-900"
                            : "cursor-pointer hover:bg-neutral-50 dark:hover:bg-neutral-900/60"
                        }`}
                      >
                        <div className="flex min-w-0 items-center gap-2.5">
                          <input
                            type="checkbox"
                            disabled={onLeave}
                            checked={checked}
                            onChange={() => toggleBulkMember(m.userId)}
                            className="size-4 accent-primary"
                          />
                          <div className="min-w-0">
                            <span className="font-medium text-neutral-900 dark:text-neutral-100">
                              {m.fullName}
                            </span>
                            <span className="ml-1.5 text-[11px] text-neutral-400">
                              {m.employeeCode || m.departmentName || ""}
                            </span>
                          </div>
                        </div>
                        <div className="shrink-0 text-[11px]">
                          {onLeave ? (
                            <Badge variant="neutral" className="text-[10px]">
                              On Leave
                            </Badge>
                          ) : info?.existingCheckInAt ? (
                            <span className="text-neutral-500">
                              In {formatIstShort(info.existingCheckInAt)}
                            </span>
                          ) : (
                            <span className="text-neutral-400">Not checked in</span>
                          )}
                        </div>
                      </label>
                    );
                  })
                )}
              </div>
            </div>

            {/* Selected Review Table with Editable Individual Arrival Times */}
            {selectedIds.length > 0 ? (
              <div className="space-y-1.5">
                <p className="text-xs font-medium text-neutral-700 dark:text-neutral-300">
                  Review ({selectedIds.length}) · {bulkDate}
                </p>
                <div className="max-h-48 overflow-y-auto rounded-lg border border-neutral-200 divide-y divide-neutral-100 dark:border-neutral-800 dark:divide-neutral-800">
                  {selectedIds.map((uid) => {
                    const member = eligibleMembers.find((m) => m.userId === uid);
                    if (!member) return null;
                    const info = bulkPreview?.byUserId[uid];
                    const rowTime = bulkRowTimes[uid] || bulkCommonTime;
                    const baseline =
                      info?.effectiveRequiredCheckIn || bulkPreview?.defaultShiftStartHm || "09:30";
                    const punctuality = /^([01]\d|2[0-3]):([0-5]\d)$/.test(rowTime)
                      ? evaluateMorningPunctuality(
                          `${bulkDate}T${rowTime}:00+05:30`,
                          bulkDate,
                          new Date(),
                          "none",
                          baseline,
                        )
                      : null;

                    return (
                      <div
                        key={uid}
                        className="flex flex-wrap items-center justify-between gap-2 px-3 py-2 text-xs"
                      >
                        <div className="min-w-0 flex-1">
                          <p className="truncate font-medium">{member.fullName}</p>
                          <p className="text-[11px] text-neutral-400">
                            {info?.scheduledReportingTimeIst
                              ? `Scheduled ${info.scheduledReportingTimeIst}`
                              : `Scheduled ${bulkPreview?.defaultReportingLabel ?? "9:30 AM IST"}`}
                          </p>
                        </div>

                        <div className="flex flex-wrap items-center gap-2">
                          {info?.existingCheckInAt ? (
                            <label className="flex cursor-pointer items-center gap-1 rounded bg-neutral-100 px-2 py-1 text-[11px] dark:bg-neutral-900">
                              <input
                                type="checkbox"
                                checked={Boolean(bulkOverwriteIds[uid])}
                                onChange={(e) =>
                                  setBulkOverwriteIds((prev) => ({
                                    ...prev,
                                    [uid]: e.target.checked,
                                  }))
                                }
                                className="size-3.5 accent-primary"
                              />
                              <span>Replace {formatIstShort(info.existingCheckInAt)}</span>
                            </label>
                          ) : null}

                          <Input
                            type="time"
                            value={rowTime}
                            onChange={(e) =>
                              setBulkRowTimes((prev) => ({ ...prev, [uid]: e.target.value }))
                            }
                            aria-label={`Arrival time for ${member.fullName}`}
                            className="h-8 w-28 text-xs"
                          />

                          {punctuality ? (
                            punctuality.arrivalStatus === "on_time" ? (
                              <Badge variant="success" className="w-20 justify-center text-[10px]">
                                On Time
                              </Badge>
                            ) : (
                              <Badge variant="warning" className="min-w-20 justify-center text-[10px]">
                                {punctuality.displayLabel}
                              </Badge>
                            )
                          ) : null}

                          <button
                            type="button"
                            aria-label={`Remove ${member.fullName}`}
                            onClick={() => toggleBulkMember(uid)}
                            className="text-neutral-400 hover:text-neutral-700"
                          >
                            <X className="size-3.5" />
                          </button>
                        </div>
                      </div>
                    );
                  })}
                </div>
              </div>
            ) : null}

            {/* Optional Bulk More Options */}
            <div>
              <button
                type="button"
                onClick={() => setBulkShowMore((v) => !v)}
                className="flex items-center gap-1 text-xs font-medium text-neutral-500 hover:text-neutral-900 dark:hover:text-neutral-200"
              >
                {bulkShowMore ? (
                  <ChevronDown className="size-3.5" />
                ) : (
                  <ChevronRight className="size-3.5" />
                )}
                More options
              </button>
              {bulkShowMore ? (
                <div className="mt-2.5 grid gap-3 rounded-lg bg-neutral-50 p-3 dark:bg-neutral-900 sm:grid-cols-2">
                  <div className="space-y-1">
                    <Label htmlFor="bulk-work-mode" className="text-[11px] text-neutral-500">
                      Work mode
                    </Label>
                    <select
                      id="bulk-work-mode"
                      value={bulkWorkMode}
                      onChange={(e) => setBulkWorkMode(e.target.value as WorkModeValue)}
                      className="h-9 w-full rounded-md border border-neutral-200 bg-white px-2.5 text-xs dark:border-neutral-800 dark:bg-neutral-950"
                    >
                      {WORK_MODE_OPTIONS.map((opt) => (
                        <option key={opt.value} value={opt.value}>
                          {opt.label}
                        </option>
                      ))}
                    </select>
                  </div>
                  {!bulkPreview?.cycleIsFinalized ? (
                    <div className="space-y-1">
                      <Label htmlFor="bulk-note" className="text-[11px] text-neutral-500">
                        Optional note
                      </Label>
                      <Input
                        id="bulk-note"
                        value={bulkNote}
                        onChange={(e) => setBulkNote(e.target.value)}
                        placeholder="Optional batch note"
                        className="h-9 bg-white text-xs dark:bg-neutral-950"
                      />
                    </div>
                  ) : null}
                </div>
              ) : null}
            </div>

            {/* Bulk Result Breakdown (partial success / skips / row errors) */}
            {bulkResults ? (
              <div className="space-y-2 rounded-lg border border-neutral-200 bg-neutral-50 p-3 text-xs dark:border-neutral-800 dark:bg-neutral-900">
                <div className="flex flex-wrap items-center gap-2 font-medium">
                  <span className="text-emerald-700 dark:text-emerald-400">
                    {bulkResults.summary.succeeded} Marked
                  </span>
                  <span className="text-neutral-400">·</span>
                  <span className="text-amber-700 dark:text-amber-400">
                    {bulkResults.summary.skipped} Skipped
                  </span>
                  <span className="text-neutral-400">·</span>
                  <span className="text-red-700 dark:text-red-400">
                    {bulkResults.summary.failed} Failed
                  </span>
                </div>
                <ul className="max-h-32 space-y-1 overflow-y-auto text-[11px]">
                  {bulkResults.results.map((r) => (
                    <li key={r.userId} className="flex items-center justify-between gap-2">
                      <span className="font-medium">{r.fullName}</span>
                      <span
                        className={
                          r.status === "succeeded"
                            ? "text-emerald-700 dark:text-emerald-400"
                            : r.status === "skipped"
                              ? "text-amber-700 dark:text-amber-400"
                              : "text-red-700 dark:text-red-400"
                        }
                      >
                        {r.message}
                      </span>
                    </li>
                  ))}
                </ul>
              </div>
            ) : null}

            <DialogFooter className="gap-2 pt-2">
              <Button
                type="button"
                variant="ghost"
                disabled={busy}
                onClick={() => onOpenChange(false)}
              >
                Close
              </Button>
              <Button
                type="submit"
                disabled={
                  busy ||
                  selectedIds.length === 0 ||
                  Boolean(
                    bulkPreview?.cycleIsFinalized &&
                      (!actorIsSuperAdmin || !bulkFinalizedApproved || bulkNote.trim().length < 6),
                  )
                }
              >
                {busy
                  ? "Marking…"
                  : `Mark Attendance for ${selectedIds.length} Employee${selectedIds.length === 1 ? "" : "s"}`}
              </Button>
            </DialogFooter>
          </form>
        )}
      </DialogContent>
    </Dialog>
  );
}
