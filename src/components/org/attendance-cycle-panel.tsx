import { useMemo, useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import {
  CalendarRange,
  ChevronLeft,
  ChevronRight,
  Download,
  Eye,
  FileSpreadsheet,
  Lock,
  Search,
  Unlock,
} from "lucide-react";
import { toast } from "sonner";
import {
  CALENDAR_KIND_LABELS,
  getAttendanceCycleForDate,
  listAttendanceCycles,
  shiftAttendanceCycleKey,
  type EmployeeCycleSummary,
} from "@/lib/calendar/company-calendar";
import {
  exportAttendanceCycleData,
  getAttendanceCycleSummary,
  getEmployeeCycleDrilldown,
  setAttendanceCycleStatus,
} from "@/lib/calendar.functions";
import { downloadCsv, toCsv, type CsvColumn } from "@/lib/csv";
import { downloadXlsx } from "@/lib/xlsx-export";
import { CATEGORY_LABELS, type UserCategory } from "@/lib/permissions";
import { WORK_TYPE_LABELS } from "@/lib/work-type";
import { todayIso } from "@/lib/timezone";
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
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";

type AttendanceCyclePanelProps = {
  cycleKey: string;
  onCycleKeyChange: (nextKey: string) => void;
  canManage: boolean;
  canExport: boolean;
};

function rowsToCsvColumns(rows: Record<string, string | number | null>[]): CsvColumn<Record<string, string | number | null>>[] {
  const keys = Object.keys(rows[0] ?? {});
  return keys.map((key) => ({
    key,
    header: key,
    value: (row) => row[key],
  }));
}

function fmtIstTime(iso: string | null): string {
  if (!iso) return "—";
  return new Date(iso).toLocaleTimeString("en-IN", {
    timeZone: "Asia/Kolkata",
    hour: "2-digit",
    minute: "2-digit",
    hour12: true,
  });
}

export function AttendanceCyclePanel({
  cycleKey,
  onCycleKeyChange,
  canManage,
  canExport,
}: AttendanceCyclePanelProps) {
  const queryClient = useQueryClient();
  const [search, setSearch] = useState("");
  const [departmentId, setDepartmentId] = useState("");
  const [workType, setWorkType] = useState("");
  const [category, setCategory] = useState("");
  const [busyExport, setBusyExport] = useState(false);
  const [drilldownUserId, setDrilldownUserId] = useState<string | null>(null);
  const [confirmCycleAction, setConfirmCycleAction] = useState<"finalized" | "open" | null>(null);
  const [cycleNotes, setCycleNotes] = useState("");
  const [busyLock, setBusyLock] = useState(false);

  const cycleOptions = useMemo(() => listAttendanceCycles(todayIso(), 12, 3), []);

  const { data, isLoading } = useQuery({
    queryKey: ["attendance-cycle-summary", cycleKey, search, departmentId, workType, category],
    queryFn: () =>
      getAttendanceCycleSummary({
        data: {
          cycleKey,
          search: search.trim() || null,
          departmentId: departmentId || null,
          workType: workType || null,
          category: category || null,
        },
      }),
  });

  const { data: drilldown, isLoading: loadingDrilldown } = useQuery({
    queryKey: ["employee-cycle-drilldown", cycleKey, drilldownUserId],
    queryFn: () =>
      getEmployeeCycleDrilldown({
        data: { cycleKey, userId: drilldownUserId! },
      }),
    enabled: Boolean(drilldownUserId),
  });

  async function handleExport(format: "csv" | "xlsx", targetUserId?: string) {
    setBusyExport(true);
    try {
      const res = await exportAttendanceCycleData({
        data: {
          cycleKey,
          mode: targetUserId ? "employee_drilldown" : "summary",
          search: targetUserId ? null : search.trim() || null,
          departmentId: targetUserId ? null : departmentId || null,
          workType: targetUserId ? null : workType || null,
          category: targetUserId ? null : category || null,
          targetUserId: targetUserId ?? null,
        },
      });
      if (res.rows.length === 0) {
        toast.info("No rows matched the current cycle filters.");
        return;
      }
      const baseName = targetUserId
        ? `employee_cycle_${res.cycle.startDate}_to_${res.cycle.endDate}`
        : `attendance_cycle_${res.cycle.startDate}_to_${res.cycle.endDate}`;

      if (format === "csv") {
        downloadCsv(`${baseName}.csv`, toCsv(res.rows, rowsToCsvColumns(res.rows)));
      } else {
        await downloadXlsx(`${baseName}.xlsx`, `Cycle ${res.cycle.key}`, res.rows);
      }
      toast.success(`Exported ${res.rows.length} row(s) as ${format.toUpperCase()}.`);
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Could not generate export.");
    } finally {
      setBusyExport(false);
    }
  }

  async function handleToggleCycleLock() {
    if (!confirmCycleAction) return;
    setBusyLock(true);
    try {
      await setAttendanceCycleStatus({
        data: {
          cycleKey,
          status: confirmCycleAction,
          notes: cycleNotes.trim() || null,
        },
      });
      setConfirmCycleAction(null);
      setCycleNotes("");
      await Promise.all([
        queryClient.invalidateQueries({ queryKey: ["attendance-cycle-summary"] }),
        queryClient.invalidateQueries({ queryKey: ["company-calendar"] }),
        queryClient.invalidateQueries({ queryKey: ["audit-log"] }),
      ]);
      toast.success(
        confirmCycleAction === "finalized"
          ? "Attendance cycle finalized and protected."
          : "Attendance cycle reopened with audit trail.",
      );
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Could not update cycle status.");
    } finally {
      setBusyLock(false);
    }
  }

  const periodStatus = data?.cyclePeriod?.status ?? "open";
  const currentCycleDefaultKey = getAttendanceCycleForDate(todayIso()).key;

  return (
    <Card className="border-border/80">
      <CardHeader className="space-y-4 border-b border-border/70 pb-4">
        <div className="flex flex-col gap-3 lg:flex-row lg:items-center lg:justify-between">
          <div>
            <CardTitle className="flex items-center gap-2 text-base font-semibold">
              <CalendarRange className="size-4 text-primary" />
              27–26 Attendance & Payroll Cycle Summary
            </CardTitle>
            <CardDescription className="mt-1 text-xs">
              Periods run inclusively from the <strong>27th of the prior month</strong> through the{" "}
              <strong>26th of the closing month</strong> (IST). Actual check-in dates are never shifted; derived summaries only aggregate real attendance records.
            </CardDescription>
          </div>

          <div className="flex flex-wrap items-center gap-2">
            <Badge variant={periodStatus === "finalized" ? "destructive" : "success"}>
              {periodStatus === "finalized" ? "Finalized Period" : "Open Cycle"}
            </Badge>

            {canManage ? (
              <Button
                type="button"
                size="sm"
                variant="outline"
                className="h-8 gap-1.5 text-xs"
                onClick={() => setConfirmCycleAction(periodStatus === "finalized" ? "open" : "finalized")}
              >
                {periodStatus === "finalized" ? (
                  <>
                    <Unlock className="size-3.5" /> Reopen Cycle
                  </>
                ) : (
                  <>
                    <Lock className="size-3.5" /> Finalize Cycle
                  </>
                )}
              </Button>
            ) : null}

            {canExport ? (
              <>
                <Button
                  type="button"
                  size="sm"
                  variant="outline"
                  className="h-8 gap-1.5 text-xs"
                  disabled={busyExport}
                  onClick={() => void handleExport("csv")}
                >
                  <Download className="size-3.5" /> Export CSV
                </Button>
                <Button
                  type="button"
                  size="sm"
                  className="h-8 gap-1.5 text-xs"
                  disabled={busyExport}
                  onClick={() => void handleExport("xlsx")}
                >
                  <FileSpreadsheet className="size-3.5" /> Export XLSX
                </Button>
              </>
            ) : null}
          </div>
        </div>

        {/* Cycle Navigation Bar */}
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div className="flex flex-wrap items-center gap-1.5">
            <Button
              type="button"
              size="sm"
              variant="outline"
              aria-label="Previous 27-26 cycle"
              onClick={() => onCycleKeyChange(shiftAttendanceCycleKey(cycleKey, -1))}
            >
              <ChevronLeft className="size-4" />
            </Button>

            <select
              aria-label="Select 27 to 26 attendance cycle"
              className="h-8 rounded-md border border-input bg-background px-2.5 text-xs font-medium"
              value={cycleKey}
              onChange={(e) => onCycleKeyChange(e.target.value)}
            >
              {cycleOptions.map((c) => (
                <option key={c.key} value={c.key}>
                  {c.label} ({c.shortLabel})
                </option>
              ))}
            </select>

            <Button
              type="button"
              size="sm"
              variant="outline"
              aria-label="Next 27-26 cycle"
              onClick={() => onCycleKeyChange(shiftAttendanceCycleKey(cycleKey, 1))}
            >
              <ChevronRight className="size-4" />
            </Button>

            {cycleKey !== currentCycleDefaultKey ? (
              <Button
                type="button"
                size="sm"
                variant="secondary"
                onClick={() => onCycleKeyChange(currentCycleDefaultKey)}
              >
                Current Cycle
              </Button>
            ) : null}
          </div>

          {data?.cycle ? (
            <p className="font-mono text-xs text-muted-foreground tabular-nums">
              {data.cycle.startDate} → {data.cycle.endDate} ({data.cycle.totalDays} days)
            </p>
          ) : null}
        </div>
      </CardHeader>

      <CardContent className="space-y-5 pt-5">
        {/* Cycle Calendar Metrics Strip */}
        {data?.calendarStats ? (
          <div className="grid gap-3 sm:grid-cols-3 lg:grid-cols-6">
            <MetricBox label="Total Days" value={data.calendarStats.totalCalendarDays} />
            <MetricBox
              label="Standard Working"
              value={data.calendarStats.standardWorkingDays}
              tone="emerald"
            />
            <MetricBox label="Weekly Offs" value={data.calendarStats.weeklyOffs} />
            <MetricBox
              label="Declared Holidays"
              value={data.calendarStats.declaredHolidays}
              tone="red"
            />
            <MetricBox
              label="Special Working"
              value={data.calendarStats.specialWorkingDays}
              tone="emerald"
            />
            <MetricBox
              label="Total Scheduled"
              value={data.calendarStats.totalScheduledWorkingDays}
            />
          </div>
        ) : null}

        {/* Staff Filters */}
        <div className="grid gap-2.5 sm:grid-cols-2 lg:grid-cols-4">
          <div className="relative">
            <Search className="pointer-events-none absolute left-2.5 top-2.5 size-3.5 text-muted-foreground" />
            <Input
              aria-label="Search employee name or TAS ID"
              placeholder="Search name or TAS ID…"
              className="h-8 pl-8 text-xs"
              value={search}
              onChange={(e) => setSearch(e.target.value)}
            />
          </div>

          <select
            aria-label="Filter summary by department"
            className="h-8 rounded-md border border-input bg-background px-2.5 text-xs"
            value={departmentId}
            onChange={(e) => setDepartmentId(e.target.value)}
          >
            <option value="">All Departments</option>
            {(data?.departments ?? []).map((d) => (
              <option key={d.id} value={d.id}>
                {d.name}
              </option>
            ))}
          </select>

          <select
            aria-label="Filter summary by work type"
            className="h-8 rounded-md border border-input bg-background px-2.5 text-xs"
            value={workType}
            onChange={(e) => setWorkType(e.target.value)}
          >
            <option value="">All Work Types</option>
            {Object.entries(WORK_TYPE_LABELS).map(([val, label]) => (
              <option key={val} value={val}>
                {label}
              </option>
            ))}
          </select>

          <select
            aria-label="Filter summary by employment category"
            className="h-8 rounded-md border border-input bg-background px-2.5 text-xs"
            value={category}
            onChange={(e) => setCategory(e.target.value)}
          >
            <option value="">All Categories</option>
            {Object.entries(CATEGORY_LABELS).map(([val, label]) => (
              <option key={val} value={val}>
                {label}
              </option>
            ))}
          </select>
        </div>

        {/* Workforce Aggregate Strip */}
        {data?.totals ? (
          <div className="flex flex-wrap gap-3 rounded-md border border-border/70 bg-muted/25 px-3 py-2 text-xs">
            <span>
              <strong>{data.totals.employees}</strong> Staff
            </span>
            <span>·</span>
            <span>
              <strong>{data.totals.presentDays}</strong> Present
            </span>
            <span>·</span>
            <span>
              <strong>{data.totals.absentDays}</strong> Absent
            </span>
            <span>·</span>
            <span>
              <strong>{data.totals.lateDays}</strong> Late Check-Ins
            </span>
            <span>·</span>
            <span>
              <strong>{data.totals.approvedLeaveDays}</strong> Approved Leave Days
            </span>
            <span>·</span>
            <span>
              <strong>{data.totals.wfhDays}</strong> WFH Days
            </span>
            <span>·</span>
            <span>
              <strong>{data.totals.missedCheckOuts}</strong> Missed Check-Outs
            </span>
            <span>·</span>
            <span>
              <strong>{data.totals.breakComplianceIssues}</strong> Break Issues
            </span>
            <span>·</span>
            <span>
              <strong>{data.totals.totalWorkedHours}h</strong> Worked
            </span>
          </div>
        ) : null}

        {/* Employee Attendance Cycle Table */}
        <div className="overflow-x-auto rounded-md border border-border/80">
          <table className="w-full min-w-[980px] border-collapse text-xs">
            <thead>
              <tr className="border-b bg-muted/40 text-left text-[11px] font-semibold text-muted-foreground">
                <th className="p-2.5">Employee</th>
                <th className="p-2.5">Department / Work Type</th>
                <th className="p-2.5 text-right">Scheduled</th>
                <th className="p-2.5 text-right">Present</th>
                <th className="p-2.5 text-right">Absent</th>
                <th className="p-2.5 text-right">Late</th>
                <th className="p-2.5 text-right">Half Days</th>
                <th className="p-2.5 text-right">Leave</th>
                <th className="p-2.5 text-right">WFH</th>
                <th className="p-2.5 text-right">Corrections</th>
                <th className="p-2.5 text-right">Break Issues</th>
                <th className="p-2.5 text-right">Worked</th>
                <th className="p-2.5 text-right">Drilldown</th>
              </tr>
            </thead>
            <tbody className="divide-y">
              {isLoading ? (
                <tr>
                  <td colSpan={13} className="p-6 text-center text-muted-foreground">
                    Computing 27–26 attendance cycle metrics…
                  </td>
                </tr>
              ) : (data?.employees ?? []).length === 0 ? (
                <tr>
                  <td colSpan={13} className="p-6 text-center text-muted-foreground">
                    No visible employees matched these cycle filters.
                  </td>
                </tr>
              ) : (
                (data?.employees ?? []).map((emp: EmployeeCycleSummary) => (
                  <tr key={emp.userId} className="hover:bg-muted/20">
                    <td className="p-2.5">
                      <div className="font-medium text-foreground">{emp.fullName}</div>
                      <div className="font-mono text-[11px] text-muted-foreground">
                        {emp.employeeCode ?? "—"} ·{" "}
                        {CATEGORY_LABELS[emp.category as UserCategory] ?? emp.category}
                      </div>
                    </td>
                    <td className="p-2.5">
                      <div>{emp.departmentName ?? "Unassigned"}</div>
                      <div className="text-[11px] text-muted-foreground">
                        {WORK_TYPE_LABELS[emp.workType as keyof typeof WORK_TYPE_LABELS] ?? emp.workType}
                      </div>
                    </td>
                    <td className="p-2.5 text-right font-mono tabular-nums">
                      {emp.scheduledWorkingDays}
                    </td>
                    <td className="p-2.5 text-right font-mono font-medium text-emerald-700 tabular-nums dark:text-emerald-400">
                      {emp.presentDays}
                    </td>
                    <td className="p-2.5 text-right font-mono text-primary tabular-nums">
                      {emp.absentDays}
                    </td>
                    <td className="p-2.5 text-right font-mono tabular-nums">{emp.lateDays}</td>
                    <td className="p-2.5 text-right font-mono tabular-nums">{emp.halfDays}</td>
                    <td className="p-2.5 text-right font-mono tabular-nums">
                      {emp.approvedLeaveDays}
                    </td>
                    <td className="p-2.5 text-right font-mono tabular-nums">{emp.wfhDays}</td>
                    <td className="p-2.5 text-right font-mono tabular-nums">
                      {emp.attendanceCorrections}
                    </td>
                    <td className="p-2.5 text-right font-mono tabular-nums">
                      {emp.breakComplianceIssues}
                    </td>
                    <td className="p-2.5 text-right font-mono font-medium tabular-nums">
                      {emp.totalWorkedHours}h
                    </td>
                    <td className="p-2.5 text-right">
                      <Button
                        type="button"
                        size="sm"
                        variant="ghost"
                        className="h-7 gap-1 px-2 text-xs"
                        onClick={() => setDrilldownUserId(emp.userId)}
                      >
                        <Eye className="size-3.5" /> Days
                      </Button>
                    </td>
                  </tr>
                ))
              )}
            </tbody>
          </table>
        </div>
      </CardContent>

      {/* Date-wise Employee Drilldown Modal */}
      <Dialog
        open={Boolean(drilldownUserId)}
        onOpenChange={(open) => {
          if (!open) setDrilldownUserId(null);
        }}
      >
        <DialogContent className="max-h-[88vh] max-w-5xl overflow-hidden flex flex-col">
          <DialogHeader>
            <div className="flex flex-wrap items-center justify-between gap-2 pr-6">
              <div>
                <DialogTitle className="text-base">
                  {drilldown?.summary.fullName ?? "Employee Attendance Drilldown"}
                </DialogTitle>
                <DialogDescription className="text-xs">
                  {drilldown?.summary.employeeCode ?? "—"} ·{" "}
                  {drilldown?.cycle.label} ({drilldown?.cycle.shortLabel})
                </DialogDescription>
              </div>
              {canExport && drilldownUserId ? (
                <div className="flex gap-2">
                  <Button
                    type="button"
                    size="sm"
                    variant="outline"
                    className="h-7 gap-1 text-xs"
                    disabled={busyExport}
                    onClick={() => void handleExport("csv", drilldownUserId)}
                  >
                    <Download className="size-3" /> CSV
                  </Button>
                  <Button
                    type="button"
                    size="sm"
                    className="h-7 gap-1 text-xs"
                    disabled={busyExport}
                    onClick={() => void handleExport("xlsx", drilldownUserId)}
                  >
                    <FileSpreadsheet className="size-3" /> XLSX
                  </Button>
                </div>
              ) : null}
            </div>
          </DialogHeader>

          <div className="flex-1 overflow-y-auto">
            {loadingDrilldown || !drilldown ? (
              <p className="py-8 text-center text-xs text-muted-foreground">
                Loading date-wise 27–26 attendance records…
              </p>
            ) : (
              <div className="overflow-x-auto rounded border">
                <table className="w-full min-w-[820px] border-collapse text-xs">
                  <thead>
                    <tr className="border-b bg-muted/40 text-left text-[11px] font-semibold text-muted-foreground">
                      <th className="p-2">Date</th>
                      <th className="p-2">Day Type</th>
                      <th className="p-2">Shift Policy</th>
                      <th className="p-2">Check-In</th>
                      <th className="p-2">Check-Out</th>
                      <th className="p-2">Status</th>
                      <th className="p-2 text-right">Late</th>
                      <th className="p-2 text-right">Worked</th>
                      <th className="p-2">Breaks</th>
                      <th className="p-2">Leave / Exception</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y">
                    {drilldown.days.map((d) => (
                      <tr key={d.date} className="hover:bg-muted/20">
                        <td className="p-2 font-mono tabular-nums">
                          {d.date}{" "}
                          <span className="text-muted-foreground">({d.dayName})</span>
                        </td>
                        <td className="p-2">
                          <Badge
                            variant={
                              d.dayType === "holiday"
                                ? "destructive"
                                : d.dayType === "weekly_off"
                                  ? "neutral"
                                  : "outline"
                            }
                            className="text-[10px]"
                          >
                            {d.isSpecialWorkingDay
                              ? "Special Working"
                              : CALENDAR_KIND_LABELS[d.dayType]}
                          </Badge>
                          {d.dayLabel ? (
                            <span className="ml-1.5 text-[11px] text-muted-foreground">
                              {d.dayLabel}
                            </span>
                          ) : null}
                        </td>
                        <td className="p-2 text-[11px] text-muted-foreground">
                          {d.scheduledShift}
                        </td>
                        <td className="p-2 font-mono tabular-nums">{fmtIstTime(d.checkInAt)}</td>
                        <td className="p-2 font-mono tabular-nums">{fmtIstTime(d.checkOutAt)}</td>
                        <td className="p-2 font-medium">{d.attendanceStatusLabel}</td>
                        <td className="p-2 text-right font-mono tabular-nums">
                          {d.lateMinutes > 0 ? `${d.lateMinutes}m` : "—"}
                        </td>
                        <td className="p-2 text-right font-mono tabular-nums">
                          {d.workedHours > 0 ? `${d.workedHours}h` : "—"}
                        </td>
                        <td className="p-2 capitalize text-muted-foreground">{d.breakCompliance}</td>
                        <td className="p-2 text-muted-foreground">{d.approvedException ?? "—"}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </div>
        </DialogContent>
      </Dialog>

      {/* Finalize / Reopen Confirmation Dialog */}
      <AlertDialog
        open={Boolean(confirmCycleAction)}
        onOpenChange={(open) => !open && setConfirmCycleAction(null)}
      >
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>
              {confirmCycleAction === "finalized"
                ? `Finalize ${data?.cycle.label ?? cycleKey}?`
                : `Reopen ${data?.cycle.label ?? cycleKey}?`}
            </AlertDialogTitle>
            <AlertDialogDescription>
              {confirmCycleAction === "finalized"
                ? "Finalizing locks this 27–26 attendance/payroll period against accidental calendar edits. Any later date reclassification will require explicit historical adjustment authorization."
                : "Reopening allows authorized HR/Admin edits for this cycle and records the reason in the security audit trail."}
            </AlertDialogDescription>
          </AlertDialogHeader>

          <div className="space-y-1.5">
            <Label htmlFor="cycle-lock-notes" className="text-xs">
              {confirmCycleAction === "open" ? "Required Reason *" : "Notes (optional)"}
            </Label>
            <Input
              id="cycle-lock-notes"
              placeholder={
                confirmCycleAction === "open"
                  ? "Reason for reopening finalized cycle"
                  : "Optional sign-off note"
              }
              value={cycleNotes}
              onChange={(e) => setCycleNotes(e.target.value)}
            />
          </div>

          <AlertDialogFooter>
            <AlertDialogCancel disabled={busyLock}>Cancel</AlertDialogCancel>
            <AlertDialogAction
              disabled={busyLock || (confirmCycleAction === "open" && !cycleNotes.trim())}
              onClick={(e) => {
                e.preventDefault();
                void handleToggleCycleLock();
              }}
            >
              {busyLock
                ? "Updating…"
                : confirmCycleAction === "finalized"
                  ? "Finalize Cycle"
                  : "Reopen Cycle"}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </Card>
  );
}

function MetricBox({
  label,
  value,
  tone,
}: {
  label: string;
  value: number;
  tone?: "emerald" | "red";
}) {
  return (
    <div className="rounded-md border border-border/80 bg-card px-3 py-2.5">
      <p
        className={
          tone === "emerald"
            ? "text-xl font-semibold text-emerald-700 tabular-nums dark:text-emerald-400"
            : tone === "red"
              ? "text-xl font-semibold text-primary tabular-nums"
              : "text-xl font-semibold text-foreground tabular-nums"
        }
      >
        {value}
      </p>
      <p className="text-[11px] text-muted-foreground">{label}</p>
    </div>
  );
}
