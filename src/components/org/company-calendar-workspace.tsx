import { useEffect, useMemo, useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import {
  AlertTriangle,
  CalendarDays,
  CheckCircle2,
  ChevronLeft,
  ChevronRight,
  Clock,
  Info,
  RotateCcw,
  Save,
  ShieldCheck,
} from "lucide-react";
import { toast } from "sonner";
import {
  CALENDAR_KIND_LABELS,
  CALENDAR_POLICY_LABELS,
  MONTH_NAMES,
  getAttendanceCycleForDate,
  parseIsoDateParts,
  resolveCalendarDay,
  type CalendarDayKind,
  type CalendarEffectivePolicy,
  type CalendarScopeType,
} from "@/lib/calendar/company-calendar";
import {
  getCompanyCalendarWorkspace,
  restoreCalendarDateDefault,
  saveCalendarDayOverride,
} from "@/lib/calendar.functions";
import { WORK_TYPE_LABELS } from "@/lib/work-type";
import { todayIso } from "@/lib/timezone";
import { cn } from "@/lib/utils";
import { BreakSchedulePanel } from "@/components/org/break-schedule-panel";
import { WorkingHoursPanel } from "@/components/org/working-hours-panel";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Textarea } from "@/components/ui/textarea";

const WEEKDAY_HEADERS = ["Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"] as const;

type DepartmentOption = { id: string; name: string; code?: string | null };

type CompanyCalendarWorkspaceProps = {
  departments: DepartmentOption[];
  initialDate?: string | null | undefined;
  canManage: boolean;
  onDateSelectCycleChange?: (cycleKey: string) => void;
};

export function CompanyCalendarWorkspace({
  departments,
  initialDate,
  canManage,
  onDateSelectCycleChange,
}: CompanyCalendarWorkspaceProps) {
  const queryClient = useQueryClient();
  const initialIso = useMemo(() => {
    if (initialDate && /^\d{4}-\d{2}-\d{2}$/.test(initialDate)) {
      try {
        parseIsoDateParts(initialDate);
        return initialDate;
      } catch {
        // Fallback to today IST
      }
    }
    return todayIso();
  }, [initialDate]);

  const initialParts = parseIsoDateParts(initialIso);
  const [viewYear, setViewYear] = useState(initialParts.year);
  const [viewMonth, setViewMonth] = useState(initialParts.month);
  const [selectedDate, setSelectedDate] = useState(initialIso);
  const [filterDeptId, setFilterDeptId] = useState("");
  const [filterWorkType, setFilterWorkType] = useState("");
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    if (initialDate && /^\d{4}-\d{2}-\d{2}$/.test(initialDate)) {
      try {
        const p = parseIsoDateParts(initialDate);
        setViewYear(p.year);
        setViewMonth(p.month);
        setSelectedDate(initialDate);
      } catch {
        // ignore invalid deep-link query param
      }
    }
  }, [initialDate]);

  const { data, isLoading } = useQuery({
    queryKey: ["company-calendar", viewYear, viewMonth, filterDeptId, filterWorkType],
    queryFn: () =>
      getCompanyCalendarWorkspace({
        data: {
          year: viewYear,
          month: viewMonth,
          departmentId: filterDeptId || null,
          workType: filterWorkType || null,
        },
      }),
  });

  const resolvedSelected = useMemo(() => {
    if (!data) {
      return resolveCalendarDay(selectedDate, []);
    }
    const gridHit = data.grid.find((c) => c.date === selectedDate);
    if (gridHit) return gridHit;
    return resolveCalendarDay(
      selectedDate,
      data.overrides,
      {
        departmentId: filterDeptId || null,
        workType: filterWorkType || null,
      },
      data.settings.defaultWorkingWeekdays,
    );
  }, [data, selectedDate, filterDeptId, filterWorkType]);

  // Editor form state synchronized whenever the selected date changes
  const [draftKind, setDraftKind] = useState<CalendarDayKind>(resolvedSelected.effectiveKind);
  const [draftLabel, setDraftLabel] = useState(resolvedSelected.label ?? "");
  const [draftReason, setDraftReason] = useState(resolvedSelected.reason ?? "");
  const [draftNotes, setDraftNotes] = useState(resolvedSelected.notes ?? "");
  const [draftScopeType, setDraftScopeType] = useState<"organization" | "department" | "work_type">(
    resolvedSelected.scopeType === "department" || resolvedSelected.scopeType === "work_type"
      ? resolvedSelected.scopeType
      : "organization",
  );
  const [draftDeptId, setDraftDeptId] = useState(resolvedSelected.departmentId ?? "");
  const [draftWorkType, setDraftWorkType] = useState(resolvedSelected.workType ?? "annotation");
  const [draftPolicy, setDraftPolicy] = useState<string>(resolvedSelected.effectivePolicy);
  const [notifyEmployees, setNotifyEmployees] = useState(true);
  const [allowFinalizedOverride, setAllowFinalizedOverride] = useState(false);
  const [historicalReason, setHistoricalReason] = useState("");

  useEffect(() => {
    setDraftKind(resolvedSelected.effectiveKind);
    setDraftLabel(
      resolvedSelected.isOverridden
        ? (resolvedSelected.label ?? "")
        : resolvedSelected.effectiveKind === "holiday"
          ? ""
          : "",
    );
    setDraftReason(resolvedSelected.reason ?? "");
    setDraftNotes(resolvedSelected.notes ?? "");
    setDraftScopeType(
      resolvedSelected.scopeType === "department" || resolvedSelected.scopeType === "work_type"
        ? resolvedSelected.scopeType
        : "organization",
    );
    setDraftDeptId(resolvedSelected.departmentId ?? "");
    setDraftWorkType(resolvedSelected.workType ?? "annotation");
    setDraftPolicy(resolvedSelected.effectivePolicy);
    setAllowFinalizedOverride(false);
    setHistoricalReason("");
  }, [
    selectedDate,
    resolvedSelected.isOverridden,
    resolvedSelected.effectiveKind,
    resolvedSelected.label,
    resolvedSelected.reason,
    resolvedSelected.notes,
    resolvedSelected.scopeType,
    resolvedSelected.departmentId,
    resolvedSelected.workType,
    resolvedSelected.effectivePolicy,
  ]);

  function resetDraft() {
    setDraftKind(resolvedSelected.effectiveKind);
    setDraftLabel(resolvedSelected.isOverridden ? (resolvedSelected.label ?? "") : "");
    setDraftReason(resolvedSelected.reason ?? "");
    setDraftNotes(resolvedSelected.notes ?? "");
    setDraftScopeType(
      resolvedSelected.scopeType === "department" || resolvedSelected.scopeType === "work_type"
        ? resolvedSelected.scopeType
        : "organization",
    );
    setDraftDeptId(resolvedSelected.departmentId ?? "");
    setDraftWorkType(resolvedSelected.workType ?? "annotation");
    setDraftPolicy(resolvedSelected.effectivePolicy);
    setAllowFinalizedOverride(false);
    setHistoricalReason("");
  }

  function shiftMonth(delta: number) {
    const probe = new Date(Date.UTC(viewYear, viewMonth - 1 + delta, 1));
    setViewYear(probe.getUTCFullYear());
    setViewMonth(probe.getUTCMonth() + 1);
  }

  function jumpToToday() {
    const today = data?.todayIst ?? todayIso();
    const p = parseIsoDateParts(today);
    setViewYear(p.year);
    setViewMonth(p.month);
    setSelectedDate(today);
    onDateSelectCycleChange?.(getAttendanceCycleForDate(today).key);
  }

  function handleSelectCell(dateIso: string, isCurrentMonth: boolean) {
    setSelectedDate(dateIso);
    const parts = parseIsoDateParts(dateIso);
    if (!isCurrentMonth) {
      setViewYear(parts.year);
      setViewMonth(parts.month);
    }
    onDateSelectCycleChange?.(getAttendanceCycleForDate(dateIso).key);
  }

  async function handleSaveOverride(e: React.FormEvent) {
    e.preventDefault();
    if (!canManage) return;
    setBusy(true);
    try {
      const res = await saveCalendarDayOverride({
        data: {
          calendarDate: selectedDate,
          kind: draftKind,
          label: draftLabel.trim() || null,
          reason: draftReason.trim() || null,
          notes: draftNotes.trim() || null,
          scopeType: draftScopeType,
          departmentId: draftScopeType === "department" ? draftDeptId || null : null,
          workType: draftScopeType === "work_type" ? draftWorkType || null : null,
          effectivePolicy: draftPolicy,
          notifyEmployees,
          allowFinalizedOverride,
          historicalAdjustmentReason: historicalReason.trim() || null,
        },
      });
      await Promise.all([
        queryClient.invalidateQueries({ queryKey: ["company-calendar"] }),
        queryClient.invalidateQueries({ queryKey: ["calendar-days"] }),
        queryClient.invalidateQueries({ queryKey: ["attendance-cycle-summary"] }),
        queryClient.invalidateQueries({ queryKey: ["audit-log"] }),
      ]);
      const noteSuffix =
        res.notifiedCount > 0
          ? ` In-app schedule notification sent to ${res.notifiedCount} employee${res.notifiedCount === 1 ? "" : "s"}.`
          : "";
      toast.success(`Saved calendar policy for ${selectedDate}.${noteSuffix}`);
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Could not save calendar override.");
    } finally {
      setBusy(false);
    }
  }

  async function handleRestoreDefault() {
    if (!canManage || !resolvedSelected.overrideId) return;
    setBusy(true);
    try {
      await restoreCalendarDateDefault({
        data: {
          overrideId: resolvedSelected.overrideId,
          calendarDate: selectedDate,
          allowFinalizedOverride,
          historicalAdjustmentReason: historicalReason.trim() || null,
        },
      });
      await Promise.all([
        queryClient.invalidateQueries({ queryKey: ["company-calendar"] }),
        queryClient.invalidateQueries({ queryKey: ["calendar-days"] }),
        queryClient.invalidateQueries({ queryKey: ["attendance-cycle-summary"] }),
        queryClient.invalidateQueries({ queryKey: ["audit-log"] }),
      ]);
      toast.success(`Restored ${selectedDate} to default schedule.`);
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Could not restore default schedule.");
    } finally {
      setBusy(false);
    }
  }

  const todayIst = data?.todayIst ?? todayIso();
  const isHistoricalDate = selectedDate < todayIst;
  const isFinalizedCycle = data?.cyclePeriod?.status === "finalized";
  const selectedCycle = getAttendanceCycleForDate(selectedDate);
  const yearOptions = Array.from({ length: 7 }, (_, i) => 2024 + i);

  return (
    <Card className="border-border/80">
      <CardHeader className="space-y-4 border-b border-border/70 pb-4">
        <div className="flex flex-col gap-3 lg:flex-row lg:items-center lg:justify-between">
          <div>
            <CardTitle className="flex items-center gap-2 text-base font-semibold">
              <CalendarDays className="size-4 text-primary" />
              Company Calendar & Working-Day Policy
            </CardTitle>
            <CardDescription className="mt-1 text-xs">
              Default policy: <strong className="font-medium text-foreground">Mon–Fri Working Days</strong>,{" "}
              <strong className="font-medium text-foreground">Sat–Sun Weekly Offs</strong>, and{" "}
              <strong className="font-medium text-foreground">27th–26th</strong> attendance/payroll cycles.
              Click any date to configure holidays or overrides.
            </CardDescription>
          </div>

          <div className="flex flex-wrap items-center gap-2">
            <Badge variant={canManage ? "outline" : "neutral"} className="gap-1 text-[11px]">
              <ShieldCheck className="size-3" />
              {canManage ? "HR / Admin Editable" : "Read-Only View"}
            </Badge>
            <Badge variant="outline" className="text-[11px] tabular-nums">
              {selectedCycle.label}: {selectedCycle.shortLabel}
            </Badge>
          </div>
        </div>

        {data?.migrationPending ? (
          <div className="flex items-start gap-2 rounded-md border border-amber-500/40 bg-amber-500/10 px-3 py-2 text-xs text-amber-900 dark:text-amber-200">
            <AlertTriangle className="mt-0.5 size-4 shrink-0" />
            <span>
              Staging calendar migration{" "}
              <code className="font-mono text-[11px]">
                20261128120000_company_calendar_and_27_26_attendance_cycles.sql
              </code>{" "}
              is pending approval. Holiday & weekly-off previews work normally; apply the migration before saving Special Working Day overrides or finalized cycle locks.
            </span>
          </div>
        ) : null}

        <WorkingHoursPanel />

        <BreakSchedulePanel />

        {/* Toolbar: Month navigation, Today shortcut, Scope Filters */}
        <div className="flex flex-col gap-3 md:flex-row md:items-center md:justify-between">
          <div className="flex flex-wrap items-center gap-1.5">
            <Button
              type="button"
              size="sm"
              variant="outline"
              aria-label="Previous month"
              onClick={() => shiftMonth(-1)}
            >
              <ChevronLeft className="size-4" />
            </Button>

            <select
              aria-label="Select calendar month"
              className="h-8 rounded-md border border-input bg-background px-2.5 text-xs font-medium"
              value={viewMonth}
              onChange={(e) => setViewMonth(Number(e.target.value))}
            >
              {MONTH_NAMES.map((name, idx) => (
                <option key={name} value={idx + 1}>
                  {name}
                </option>
              ))}
            </select>

            <select
              aria-label="Select calendar year"
              className="h-8 rounded-md border border-input bg-background px-2 text-xs font-medium tabular-nums"
              value={viewYear}
              onChange={(e) => setViewYear(Number(e.target.value))}
            >
              {yearOptions.map((y) => (
                <option key={y} value={y}>
                  {y}
                </option>
              ))}
            </select>

            <Button
              type="button"
              size="sm"
              variant="outline"
              aria-label="Next month"
              onClick={() => shiftMonth(1)}
            >
              <ChevronRight className="size-4" />
            </Button>

            <Button type="button" size="sm" variant="secondary" onClick={jumpToToday}>
              Today
            </Button>
          </div>

          <div className="flex flex-wrap items-center gap-2">
            <select
              aria-label="Filter calendar by department"
              className="h-8 rounded-md border border-input bg-background px-2.5 text-xs"
              value={filterDeptId}
              onChange={(e) => setFilterDeptId(e.target.value)}
            >
              <option value="">All Departments (Org-wide)</option>
              {departments.map((d) => (
                <option key={d.id} value={d.id}>
                  {d.name}
                </option>
              ))}
            </select>

            <select
              aria-label="Filter calendar by work type"
              className="h-8 rounded-md border border-input bg-background px-2.5 text-xs"
              value={filterWorkType}
              onChange={(e) => setFilterWorkType(e.target.value)}
            >
              <option value="">All Work Types</option>
              {Object.entries(WORK_TYPE_LABELS).map(([val, label]) => (
                <option key={val} value={val}>
                  {label}
                </option>
              ))}
            </select>
          </div>
        </div>

        {/* Compact Status Legend */}
        <div className="flex flex-wrap items-center gap-x-5 gap-y-1.5 text-[11px] text-muted-foreground">
          <span className="inline-flex items-center gap-1.5">
            <span className="size-2.5 rounded-full bg-emerald-600" aria-hidden="true" />
            Working Day (Mon–Fri)
          </span>
          <span className="inline-flex items-center gap-1.5">
            <span className="size-2.5 rounded-full bg-zinc-400 dark:bg-zinc-500" aria-hidden="true" />
            Weekly Off (Sat–Sun)
          </span>
          <span className="inline-flex items-center gap-1.5">
            <span className="size-2.5 rounded-full bg-primary" aria-hidden="true" />
            Company Holiday
          </span>
          <span className="inline-flex items-center gap-1.5">
            <span className="size-2.5 rounded-full border border-emerald-700 bg-emerald-500/20" aria-hidden="true" />
            Special Working Weekend
          </span>
        </div>
      </CardHeader>

      <CardContent className="pt-5">
        <div className="grid gap-6 xl:grid-cols-[minmax(0,1fr)_360px]">
          {/* Monthly Grid */}
          <div>
            <div className="grid grid-cols-7 gap-1 pb-1.5 text-center text-[11px] font-semibold uppercase tracking-wide text-muted-foreground">
              {WEEKDAY_HEADERS.map((day) => (
                <div key={day} className="py-1">
                  {day}
                </div>
              ))}
            </div>

            {isLoading && !data ? (
              <div className="grid grid-cols-7 gap-1">
                {Array.from({ length: 35 }).map((_, idx) => (
                  <div
                    key={idx}
                    className="h-20 animate-pulse rounded-md border border-border/50 bg-muted/30"
                  />
                ))}
              </div>
            ) : (
              <div role="grid" aria-label={`${MONTH_NAMES[viewMonth - 1]} ${viewYear} calendar`} className="grid grid-cols-7 gap-1.5">
                {(data?.grid ?? []).map((cell) => {
                  const isSelected = cell.date === selectedDate;
                  const dayNum = Number(cell.date.slice(8, 10));

                  const cellSurface =
                    cell.effectiveKind === "holiday"
                      ? "border-primary/40 bg-primary/10 hover:bg-primary/15 text-foreground"
                      : cell.effectiveKind === "weekly_off"
                        ? "border-border/70 bg-muted/55 hover:bg-muted text-muted-foreground"
                        : cell.isSpecialWorkingDay
                          ? "border-emerald-600/50 bg-emerald-500/10 hover:bg-emerald-500/15 text-foreground"
                          : "border-border/80 bg-card hover:bg-accent/40 text-foreground";

                  const dotColor =
                    cell.effectiveKind === "holiday"
                      ? "bg-primary"
                      : cell.effectiveKind === "weekly_off"
                        ? "bg-zinc-400"
                        : "bg-emerald-600";

                  const shortText =
                    cell.effectiveKind === "holiday"
                      ? cell.label || "Holiday"
                      : cell.isSpecialWorkingDay
                        ? cell.label || "Special Work"
                        : cell.effectiveKind === "weekly_off"
                          ? cell.isOverridden
                            ? cell.label || "Off Override"
                            : "Weekly Off"
                          : cell.isOverridden
                            ? cell.label || "Override"
                            : "Working";

                  return (
                    <button
                      key={cell.date}
                      type="button"
                      aria-pressed={isSelected}
                      aria-label={`${cell.dayName}, ${cell.date}: ${CALENDAR_KIND_LABELS[cell.effectiveKind]}${cell.label ? ` (${cell.label})` : ""}`}
                      onClick={() => handleSelectCell(cell.date, cell.isCurrentMonth)}
                      className={cn(
                        "group relative flex min-h-[76px] flex-col justify-between rounded-md border p-1.5 text-left transition focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary sm:min-h-[86px] sm:p-2",
                        cellSurface,
                        !cell.isCurrentMonth && "opacity-45",
                        cell.isToday && "ring-1 ring-neutral-900 dark:ring-white",
                        isSelected && "ring-2 ring-primary ring-offset-1 ring-offset-background",
                      )}
                    >
                      <div className="flex w-full items-center justify-between gap-1">
                        <span
                          className={cn(
                            "inline-flex size-5 items-center justify-center rounded-full text-xs font-semibold tabular-nums",
                            cell.isToday && "bg-neutral-950 text-white dark:bg-white dark:text-neutral-950",
                          )}
                        >
                          {dayNum}
                        </span>
                        <span className="flex items-center gap-1">
                          {cell.isOverridden ? (
                            <span
                              title="Custom Override"
                              className="hidden rounded bg-foreground/10 px-1 py-0.5 text-[9px] font-medium uppercase tracking-tight sm:inline"
                            >
                              Set
                            </span>
                          ) : null}
                          <span className={cn("size-2 rounded-full", dotColor)} aria-hidden="true" />
                        </span>
                      </div>

                      <div className="mt-1 space-y-0.5">
                        <p
                          className={cn(
                            "line-clamp-2 text-[10px] leading-tight sm:text-[11px]",
                            cell.effectiveKind === "holiday"
                              ? "font-semibold text-primary"
                              : cell.isSpecialWorkingDay
                                ? "font-semibold text-emerald-700 dark:text-emerald-300"
                                : cell.effectiveKind === "weekly_off"
                                  ? "text-muted-foreground"
                                  : "text-muted-foreground",
                          )}
                        >
                          {shortText}
                        </p>
                      </div>
                    </button>
                  );
                })}
              </div>
            )}
          </div>

          {/* Selected Date Detail & Configuration Panel */}
          <aside
            aria-label="Selected date details"
            className="flex flex-col justify-between rounded-lg border border-border bg-card p-4"
          >
            <div className="space-y-4">
              <div className="border-b border-border/70 pb-3">
                <div className="flex items-start justify-between gap-2">
                  <div>
                    <p className="text-[11px] font-medium uppercase tracking-wider text-muted-foreground">
                      {resolvedSelected.dayName}
                    </p>
                    <h3 className="font-mono text-base font-semibold tabular-nums">
                      {resolvedSelected.date}
                    </h3>
                  </div>
                  <Badge
                    variant={
                      resolvedSelected.effectiveKind === "holiday"
                        ? "destructive"
                        : resolvedSelected.effectiveKind === "weekly_off"
                          ? "neutral"
                          : "success"
                    }
                  >
                    {resolvedSelected.isSpecialWorkingDay
                      ? "Special Working Day"
                      : CALENDAR_KIND_LABELS[resolvedSelected.effectiveKind]}
                  </Badge>
                </div>

                <div className="mt-2 flex flex-wrap gap-1.5 text-[11px] text-muted-foreground">
                  <span className="rounded bg-muted px-1.5 py-0.5">
                    Default: {CALENDAR_KIND_LABELS[resolvedSelected.defaultKind]}
                  </span>
                  <span className="rounded bg-muted px-1.5 py-0.5">
                    Cycle: {selectedCycle.shortLabel}
                  </span>
                </div>
              </div>

              {resolvedSelected.updatedAt ? (
                <div className="flex items-center gap-1.5 rounded-md bg-muted/40 px-2.5 py-1.5 text-[11px] text-muted-foreground">
                  <Clock className="size-3.5 shrink-0" />
                  <span>
                    Last updated by{" "}
                    <strong className="font-medium text-foreground">
                      {resolvedSelected.updatedByName ?? "HR Admin"}
                    </strong>{" "}
                    on{" "}
                    {new Date(resolvedSelected.updatedAt).toLocaleString("en-IN", {
                      timeZone: "Asia/Kolkata",
                      dateStyle: "medium",
                      timeStyle: "short",
                    })}{" "}
                    IST
                  </span>
                </div>
              ) : null}

              {canManage ? (
                <form onSubmit={handleSaveOverride} className="space-y-3.5">
                  <div className="space-y-1.5">
                    <Label className="text-xs font-medium">Day Classification</Label>
                    <div className="grid grid-cols-3 gap-1.5">
                      {(["working_day", "weekly_off", "holiday"] as const).map((kind) => (
                        <button
                          key={kind}
                          type="button"
                          disabled={busy}
                          onClick={() => setDraftKind(kind)}
                          className={cn(
                            "rounded-md border px-2 py-1.5 text-center text-[11px] font-medium transition",
                            draftKind === kind
                              ? kind === "holiday"
                                ? "border-primary bg-primary text-primary-foreground"
                                : kind === "weekly_off"
                                  ? "border-neutral-900 bg-neutral-900 text-white dark:border-white dark:bg-white dark:text-neutral-950"
                                  : "border-emerald-700 bg-emerald-700 text-white"
                              : "border-border bg-background text-foreground hover:bg-muted",
                          )}
                        >
                          {kind === "working_day"
                            ? "Working Day"
                            : kind === "weekly_off"
                              ? "Weekly Off"
                              : "Holiday"}
                        </button>
                      ))}
                    </div>
                  </div>

                  <div className="space-y-1">
                    <Label htmlFor="cal-holiday-label" className="text-xs">
                      {draftKind === "holiday" ? "Holiday Name *" : "Label / Title"}
                    </Label>
                    <Input
                      id="cal-holiday-label"
                      required={draftKind === "holiday"}
                      placeholder={
                        draftKind === "holiday"
                          ? "e.g. Republic Day, Diwali"
                          : draftKind === "working_day" && resolvedSelected.defaultKind === "weekly_off"
                            ? "e.g. Special Sprint / Client Release"
                            : "Optional label"
                      }
                      value={draftLabel}
                      onChange={(e) => setDraftLabel(e.target.value)}
                    />
                  </div>

                  <div className="space-y-1">
                    <Label htmlFor="cal-reason" className="text-xs">
                      {draftKind === "working_day" && resolvedSelected.defaultKind === "weekly_off"
                        ? "Reason for Weekend Working Override"
                        : "Reason"}
                    </Label>
                    <Input
                      id="cal-reason"
                      placeholder="Business / operational reason"
                      value={draftReason}
                      onChange={(e) => setDraftReason(e.target.value)}
                    />
                  </div>

                  <div className="grid gap-2.5 sm:grid-cols-2">
                    <div className="space-y-1">
                      <Label htmlFor="cal-scope" className="text-xs">
                        Applies To
                      </Label>
                      <select
                        id="cal-scope"
                        className="h-9 w-full rounded-md border border-input bg-background px-2 text-xs"
                        value={draftScopeType}
                        onChange={(e) => setDraftScopeType(e.target.value as "organization" | "department" | "work_type")}
                      >
                        <option value="organization">Organization-wide</option>
                        <option value="department">Specific Department</option>
                        <option value="work_type">Specific Work Type</option>
                      </select>
                    </div>

                    <div className="space-y-1">
                      <Label htmlFor="cal-policy" className="text-xs">
                        Effective Policy
                      </Label>
                      <select
                        id="cal-policy"
                        className="h-9 w-full rounded-md border border-input bg-background px-2 text-xs"
                        value={draftPolicy}
                        onChange={(e) => setDraftPolicy(e.target.value)}
                      >
                        {Object.entries(CALENDAR_POLICY_LABELS).map(([k, v]) => (
                          <option key={k} value={k}>
                            {v}
                          </option>
                        ))}
                      </select>
                    </div>
                  </div>

                  {draftScopeType === "department" ? (
                    <div className="space-y-1">
                      <Label htmlFor="cal-scope-dept" className="text-xs">
                        Department *
                      </Label>
                      <select
                        id="cal-scope-dept"
                        required
                        className="h-9 w-full rounded-md border border-input bg-background px-2 text-xs"
                        value={draftDeptId}
                        onChange={(e) => setDraftDeptId(e.target.value)}
                      >
                        <option value="">Select department…</option>
                        {departments.map((d) => (
                          <option key={d.id} value={d.id}>
                            {d.name}
                          </option>
                        ))}
                      </select>
                    </div>
                  ) : null}

                  {draftScopeType === "work_type" ? (
                    <div className="space-y-1">
                      <Label htmlFor="cal-scope-wt" className="text-xs">
                        Work Type *
                      </Label>
                      <select
                        id="cal-scope-wt"
                        className="h-9 w-full rounded-md border border-input bg-background px-2 text-xs"
                        value={draftWorkType}
                        onChange={(e) => setDraftWorkType(e.target.value)}
                      >
                        {Object.entries(WORK_TYPE_LABELS).map(([k, v]) => (
                          <option key={k} value={k}>
                            {v}
                          </option>
                        ))}
                      </select>
                    </div>
                  ) : null}

                  <div className="space-y-1">
                    <Label htmlFor="cal-notes" className="text-xs">
                      Optional Notes
                    </Label>
                    <Textarea
                      id="cal-notes"
                      rows={2}
                      placeholder="Shift instructions, compensatory notes, etc."
                      value={draftNotes}
                      onChange={(e) => setDraftNotes(e.target.value)}
                    />
                  </div>

                  {!isHistoricalDate &&
                  (draftKind === "holiday" ||
                    (draftKind === "working_day" && resolvedSelected.defaultKind === "weekly_off")) ? (
                    <label className="flex items-start gap-2 rounded-md border border-border/70 bg-muted/30 p-2.5 text-xs">
                      <input
                        type="checkbox"
                        className="mt-0.5 size-3.5 accent-primary"
                        checked={notifyEmployees}
                        onChange={(e) => setNotifyEmployees(e.target.checked)}
                      />
                      <span className="text-muted-foreground">
                        Send deep-linked <strong className="text-foreground">in-app notification</strong> to affected employees{" "}
                        <span className="block text-[11px]">(No bulk email is dispatched)</span>
                      </span>
                    </label>
                  ) : null}

                  {isHistoricalDate ? (
                    <div className="space-y-2 rounded-md border border-amber-500/40 bg-amber-500/10 p-2.5 text-[11px] text-amber-900 dark:text-amber-200">
                      <div className="flex items-start gap-1.5">
                        <Info className="mt-0.5 size-3.5 shrink-0" />
                        <span>
                          <strong>Historical date ({selectedDate}):</strong> Reclassifying preserves all existing check-ins, check-outs, breaks, task entries, and EOD reports. No retrospective notifications are sent.
                        </span>
                      </div>
                      {isFinalizedCycle ? (
                        <div className="space-y-2 border-t border-amber-500/30 pt-2">
                          <label className="flex items-start gap-1.5 font-medium">
                            <input
                              type="checkbox"
                              className="mt-0.5 size-3.5 accent-primary"
                              checked={allowFinalizedOverride}
                              onChange={(e) => setAllowFinalizedOverride(e.target.checked)}
                            />
                            <span>Authorize audited historical adjustment for finalized cycle</span>
                          </label>
                          <Input
                            placeholder="Required historical adjustment reason"
                            value={historicalReason}
                            onChange={(e) => setHistoricalReason(e.target.value)}
                            className="h-8 bg-background text-xs text-foreground"
                          />
                        </div>
                      ) : null}
                    </div>
                  ) : null}

                  <div className="flex flex-wrap gap-2 pt-1">
                    <Button type="submit" size="sm" className="flex-1 gap-1.5" disabled={busy}>
                      <Save className="size-3.5" />
                      {busy ? "Saving…" : "Save Changes"}
                    </Button>
                    {resolvedSelected.isOverridden && resolvedSelected.overrideId ? (
                      <Button
                        type="button"
                        size="sm"
                        variant="outline"
                        disabled={busy}
                        onClick={handleRestoreDefault}
                        className="gap-1"
                        title="Restore to default Mon–Fri / Sat–Sun rule"
                      >
                        <RotateCcw className="size-3.5" />
                        Restore Default
                      </Button>
                    ) : null}
                    <Button
                      type="button"
                      size="sm"
                      variant="ghost"
                      disabled={busy}
                      onClick={resetDraft}
                    >
                      Cancel
                    </Button>
                  </div>
                </form>
              ) : (
                <div className="space-y-3 text-xs">
                  <div className="rounded-md border border-border/70 bg-muted/20 p-3 space-y-2">
                    <div className="flex justify-between gap-2">
                      <span className="text-muted-foreground">Effective Policy</span>
                      <span className="font-medium text-foreground">
                        {CALENDAR_POLICY_LABELS[
                          resolvedSelected.effectivePolicy as CalendarEffectivePolicy
                        ] ?? CALENDAR_POLICY_LABELS.standard_10_00_ist}
                      </span>
                    </div>
                    <div className="flex justify-between gap-2">
                      <span className="text-muted-foreground">Applies To</span>
                      <span className="font-medium capitalize text-foreground">
                        {resolvedSelected.scopeType.replace(/_/g, " ")}
                      </span>
                    </div>
                    {resolvedSelected.label ? (
                      <div className="flex justify-between gap-2">
                        <span className="text-muted-foreground">Label</span>
                        <span className="font-medium text-foreground">{resolvedSelected.label}</span>
                      </div>
                    ) : null}
                    {resolvedSelected.reason ? (
                      <div className="border-t border-border/60 pt-2">
                        <span className="block text-muted-foreground">Reason</span>
                        <p className="mt-0.5 text-foreground">{resolvedSelected.reason}</p>
                      </div>
                    ) : null}
                  </div>
                  <p className="flex items-center gap-1.5 text-[11px] text-muted-foreground">
                    <CheckCircle2 className="size-3.5 text-emerald-600" />
                    Read-only view. Contact HR or Admin to update organization holidays or working days.
                  </p>
                </div>
              )}
            </div>
          </aside>
        </div>
      </CardContent>
    </Card>
  );
}
