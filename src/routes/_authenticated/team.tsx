import { createFileRoute, useSearch } from "@tanstack/react-router";
import { useQuery, useQueryClient, useSuspenseQuery } from "@tanstack/react-query";
import { useState, useMemo, useEffect } from "react";
import {
  Download,
  RefreshCw,
  Search,
  Filter,
  CheckCircle2,
  AlertTriangle,
  Clock,
  Coffee,
  UserCheck,
  Users,
  LogOut,
  ChevronDown,
  X,
  FileSpreadsheet,
  Info,
  FolderKanban,
  Check,
  Plus,
} from "lucide-react";
import { toast } from "sonner";
import { supabase } from "@/integrations/supabase/client";
import { AppShell } from "@/components/app-shell";
import { errorToAccessScreen } from "@/components/access-denied";
import { actorQueryOptions, useActor } from "@/hooks/use-actor";
import { AttendanceMonitoringTable } from "@/components/attendance/attendance-monitoring-table";
import { EmployeeAttendanceDrawer } from "@/components/attendance/employee-attendance-drawer";
import { ManualAttendanceDialog } from "@/components/attendance/manual-attendance-dialog";
import { canManageManualAttendance } from "@/lib/attendance/manual-attendance";
import {
  exportAttendanceCsv,
  exportAttendanceXlsx,
} from "@/lib/attendance/attendance-export";
import {
  computeAttendanceSummary,
  formatAttendancePct,
} from "@/lib/attendance/attendance-summary";
import { getOversight, listReviewEvents, reviewEodReport } from "@/lib/oversight.functions";
import { resolveBlocker } from "@/lib/daily.functions";
import type { OversightRow } from "@/lib/oversight.server";
import { todayIso, daysAgoIso } from "@/lib/timezone";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Badge } from "@/components/ui/badge";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import {
  Tooltip,
  TooltipContent,
  TooltipProvider,
  TooltipTrigger,
} from "@/components/ui/tooltip";

export const Route = createFileRoute("/_authenticated/team")({
  head: () => ({
    meta: [
      { title: "Attendance & Break Monitoring | The AI School HRM" },
      {
        name: "description",
        content:
          "Track daily check-ins, punctuality, breaks, late returns and attendance compliance.",
      },
      { property: "og:title", content: "Attendance & Break Monitoring | The AI School HRM" },
      {
        property: "og:description",
        content:
          "Track daily check-ins, punctuality, breaks, late returns and attendance compliance.",
      },
      { property: "og:type", content: "website" },
      { name: "twitter:card", content: "summary" },
    ],
  }),
  loader: ({ context }) => context.queryClient.ensureQueryData(actorQueryOptions),
  component: TeamAttendanceMonitoringPage,
  errorComponent: ({ error }) => errorToAccessScreen(error),
});

type DatePreset = "today" | "yesterday" | "last_7_days" | "last_14_days" | "custom";

function TeamAttendanceMonitoringPage() {
  const actor = useActor();
  const searchParams = useSearch({ strict: false }) as {
    employeeId?: string;
    date?: string;
    projectId?: string;
    section?: string;
    eodId?: string;
    blockerId?: string;
  };
  const queryClient = useQueryClient();
  const canReviewEod = actor.can("eod:review:team");
  const canManageBlockers = actor.can("blockers:manage:team");
  const canManualOverride = canManageManualAttendance(actor.roles, actor.permissions);
  const [manualDialogOpen, setManualDialogOpen] = useState(false);
  const [manualInitialRow, setManualInitialRow] = useState<OversightRow | null>(null);

  // Date range state
  const todayStr = useMemo(() => todayIso(new Date()), []);
  const [preset, setPreset] = useState<DatePreset>(searchParams.date ? "custom" : "today");
  const [range, setRange] = useState<{ from: string; to: string }>({
    from: searchParams.date || todayStr,
    to: searchParams.date || todayStr,
  });

  useEffect(() => {
    if (searchParams.date) {
      setPreset("custom");
      setRange({ from: searchParams.date, to: searchParams.date });
    }
  }, [searchParams.date]);

  function applyPreset(p: DatePreset) {
    setPreset(p);
    const now = new Date();
    if (p === "today") {
      setRange({ from: todayIso(now), to: todayIso(now) });
    } else if (p === "yesterday") {
      const y = daysAgoIso(1, now);
      setRange({ from: y, to: y });
    } else if (p === "last_7_days") {
      setRange({ from: daysAgoIso(6, now), to: todayIso(now) });
    } else if (p === "last_14_days") {
      setRange({ from: daysAgoIso(13, now), to: todayIso(now) });
    }
  }

  const [projectFilter, setProjectFilter] = useState<string>(searchParams.projectId || "all");
  const [projectMenuOpen, setProjectMenuOpen] = useState<boolean>(false);
  const [projectSearch, setProjectSearch] = useState<string>("");

  const activeRange = useMemo(() => {
    const base =
      !range.from || !range.to
        ? {}
        : range.from <= range.to
          ? { from: range.from, to: range.to }
          : { from: range.to, to: range.from };
    return {
      ...base,
      projectId: projectFilter === "all" ? null : projectFilter,
    };
  }, [range.from, range.to, projectFilter]);

  // Query oversight data with automatic background polling + focus refresh
  const { data, refetch, isFetching } = useSuspenseQuery({
    queryKey: ["oversight", "monitoring", range.from, range.to, projectFilter],
    queryFn: () => getOversight({ data: activeRange }),
    refetchInterval: 30_000,
    refetchOnWindowFocus: true,
  });

  useEffect(() => {
    if (searchParams.projectId) {
      setProjectFilter(searchParams.projectId);
    }
  }, [searchParams.projectId]);

  // Live Supabase Realtime invalidation whenever attendance_days or break_logs change
  useEffect(() => {
    let timer: ReturnType<typeof setTimeout> | null = null;
    const scheduleInvalidate = () => {
      if (timer) clearTimeout(timer);
      timer = setTimeout(() => {
        void queryClient.invalidateQueries({ queryKey: ["oversight"] });
      }, 600);
    };

    const channel = supabase
      .channel("oversight-monitoring-realtime")
      .on(
        "postgres_changes",
        { event: "*", schema: "public", table: "attendance_days" },
        scheduleInvalidate,
      )
      .on(
        "postgres_changes",
        { event: "*", schema: "public", table: "break_logs" },
        scheduleInvalidate,
      )
      .subscribe();

    return () => {
      if (timer) clearTimeout(timer);
      void supabase.removeChannel(channel);
    };
  }, [queryClient]);

  // Selected employee for Slide-over detail drawer
  const [selectedRow, setSelectedRow] = useState<OversightRow | null>(null);

  useEffect(() => {
    if (!searchParams.employeeId) return;
    const hit = data.rows.find((r) => r.userId === searchParams.employeeId);
    if (hit) setSelectedRow(hit);
  }, [searchParams.employeeId, data.rows]);

  // Filter state
  const [search, setSearch] = useState<string>("");
  const [departmentFilter, setDepartmentFilter] = useState<string>("all");
  const [quickStatusFilter, setQuickStatusFilter] = useState<string>("all");
  const [showAdvancedFilters, setShowAdvancedFilters] = useState<boolean>(false);
  const [roleFilter, setRoleFilter] = useState<string>("all");
  const [workTypeFilter, setWorkTypeFilter] = useState<string>("all");
  const [breakFilter, setBreakFilter] = useState<string>("all");

  // Review events for the selected employee
  const { data: reviewEvents = [], isLoading: eventsLoading } = useQuery({
    queryKey: ["review-events", selectedRow?.userId],
    queryFn: () => listReviewEvents({ data: { userId: selectedRow!.userId } }),
    enabled: Boolean(selectedRow?.userId),
  });

  // Distinct departments across all eligible active workforce members (plus any visible rows)
  const departmentOptions = useMemo(() => {
    const set = new Set<string>();
    for (const m of data.eligibleMembers ?? []) {
      if (m.departmentName) set.add(m.departmentName);
    }
    for (const r of data.rows) {
      if (r.departmentName) set.add(r.departmentName);
    }
    return Array.from(set).sort();
  }, [data.eligibleMembers, data.rows]);

  // Effective reporting time(s) in the visible range (varies by day / employee shift).
  const reportingTimeLabel = useMemo(() => {
    const labels = [...new Set(data.rows.map((r) => r.scheduledCheckInIst))];
    return labels.length === 1 ? labels[0]! : labels.length === 0 ? "shift start" : "each employee's shift start";
  }, [data.rows]);

  const hasPopulationFilters =
    search.trim() !== "" ||
    departmentFilter !== "all" ||
    roleFilter !== "all" ||
    workTypeFilter !== "all";

  // Population scope filters (affect KPIs + table together transparently)
  const populationFilteredMembers = useMemo(() => {
    const members = data.eligibleMembers ?? [];
    if (!hasPopulationFilters) return members;
    const q = search.trim().toLowerCase();
    return members.filter((m) => {
      if (q) {
        const nameMatch = m.fullName.toLowerCase().includes(q);
        const codeMatch = m.employeeCode?.toLowerCase().includes(q);
        const emailMatch = m.workEmail?.toLowerCase().includes(q);
        if (!nameMatch && !codeMatch && !emailMatch) return false;
      }
      if (departmentFilter !== "all" && m.departmentName !== departmentFilter) return false;
      if (roleFilter !== "all" && m.role !== roleFilter) return false;
      if (workTypeFilter !== "all" && m.workType !== workTypeFilter) return false;
      return true;
    });
  }, [
    data.eligibleMembers,
    hasPopulationFilters,
    search,
    departmentFilter,
    roleFilter,
    workTypeFilter,
  ]);

  const populationFilteredRows = useMemo(() => {
    if (!hasPopulationFilters) return data.rows;
    const allowedIds = new Set(populationFilteredMembers.map((m) => m.userId));
    return data.rows.filter((row) => allowedIds.has(row.userId));
  }, [data.rows, hasPopulationFilters, populationFilteredMembers]);

  // Status slice filters apply to the table after population scoping
  const filteredRows = useMemo(() => {
    return populationFilteredRows.filter((row) => {
      if (quickStatusFilter === "on_time" && row.arrivalStatus !== "on_time") return false;
      if (quickStatusFilter === "late" && row.arrivalStatus !== "late") return false;
      if (quickStatusFilter === "on_break" && !row.hasActiveBreak) return false;
      if (quickStatusFilter === "checked_out" && !row.checkOutAt) return false;
      if (quickStatusFilter === "on_leave" && row.arrivalStatus !== "on_leave") return false;
      if (
        quickStatusFilter === "missing_check_in" &&
        row.arrivalStatus !== "missing_check_in" &&
        row.arrivalStatus !== "not_checked_in"
      )
        return false;

      if (breakFilter === "active" && !row.hasActiveBreak) return false;
      if (breakFilter === "lunch" && row.breakStatus !== "on_lunch") return false;
      if (breakFilter === "short" && row.breakStatus !== "on_short_break") return false;
      if (breakFilter === "late_return" && row.breakStatus !== "late_return") return false;
      if (breakFilter === "overdue" && !(row.hasActiveBreak && row.hasOverdueBreak) && row.breakOvertimeMinutes === 0)
        return false;

      return true;
    });
  }, [populationFilteredRows, quickStatusFilter, breakFilter]);

  const availableProjects = data.availableProjects ?? [];
  const filteredProjects = useMemo(() => {
    const q = projectSearch.trim().toLowerCase();
    if (!q) return availableProjects;
    return availableProjects.filter(
      (p) =>
        p.name.toLowerCase().includes(q) ||
        (p.code ?? "").toLowerCase().includes(q) ||
        (p.clientName ?? "").toLowerCase().includes(q),
    );
  }, [availableProjects, projectSearch]);

  const activeProjectOption = useMemo(
    () =>
      projectFilter === "all"
        ? null
        : (data.selectedProject ?? availableProjects.find((p) => p.id === projectFilter) ?? null),
    [projectFilter, data.selectedProject, availableProjects],
  );

  const projectMemberDateKeysSet = useMemo(
    () => (data.projectMemberDateKeys ? new Set(data.projectMemberDateKeys) : null),
    [data.projectMemberDateKeys],
  );

  const activeSummary = useMemo(() => {
    if (!hasPopulationFilters) return data.summary;
    const from = data.filter?.from ?? range.from;
    const to = data.filter?.to ?? range.to;
    return computeAttendanceSummary({
      from,
      to,
      today: todayIso(new Date()),
      eligibleMembers: populationFilteredMembers,
      rows: populationFilteredRows,
      approvedLeaveKeys: new Set(data.approvedLeaveKeys ?? []),
      approvedHalfDayLeaveKeys: new Set(data.approvedHalfDayLeaveKeys ?? []),
      approvedHalfDayWfhKeys: new Set(data.approvedHalfDayWfhKeys ?? []),
      approvedFullDayWfhKeys: new Set(data.approvedFullDayWfhKeys ?? []),
      eligibleMemberDateKeys: projectMemberDateKeysSet,
      calendarSettings: data.calendarSettings,
      calendarOverrides: data.calendarOverrides,
    });
  }, [
    hasPopulationFilters,
    data,
    range.from,
    range.to,
    populationFilteredMembers,
    populationFilteredRows,
    projectMemberDateKeysSet,
  ]);

  const scopeSummaryLabel = useMemo(() => {
    const projectPrefix = activeProjectOption
      ? `Project: ${activeProjectOption.code ? `${activeProjectOption.code} · ` : ""}${activeProjectOption.name}`
      : data.isOrgWide
        ? "Organization-wide"
        : "Assigned team";
    if (!hasPopulationFilters) {
      return `${projectPrefix} · ${activeSummary.uniquePeopleCount} ${activeProjectOption ? "assigned staff" : "active workforce"}`;
    }
    const parts: string[] = [];
    if (departmentFilter !== "all") parts.push(departmentFilter);
    if (roleFilter !== "all") parts.push(roleFilter);
    if (workTypeFilter !== "all") parts.push(workTypeFilter);
    if (search.trim()) parts.push(`“${search.trim()}”`);
    return `${projectPrefix} · Filtered (${parts.join(", ")}) · ${activeSummary.uniquePeopleCount} staff`;
  }, [
    activeProjectOption,
    hasPopulationFilters,
    data.isOrgWide,
    activeSummary.uniquePeopleCount,
    departmentFilter,
    roleFilter,
    workTypeFilter,
    search,
  ]);

  const hasActiveFilters =
    projectFilter !== "all" ||
    search.trim() !== "" ||
    departmentFilter !== "all" ||
    quickStatusFilter !== "all" ||
    roleFilter !== "all" ||
    workTypeFilter !== "all" ||
    breakFilter !== "all";

  function clearFilters() {
    setProjectFilter("all");
    setProjectSearch("");
    setSearch("");
    setDepartmentFilter("all");
    setQuickStatusFilter("all");
    setRoleFilter("all");
    setWorkTypeFilter("all");
    setBreakFilter("all");
  }

  // EOD Review Handler
  async function handleReviewEod(id: string, action: string, note: string) {
    try {
      await reviewEodReport({ data: { id, action, note: note || null } });
      toast.success("Review decision recorded successfully.");
      await Promise.all([
        queryClient.invalidateQueries({ queryKey: ["oversight"] }),
        queryClient.invalidateQueries({ queryKey: ["review-events"] }),
      ]);
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Failed to record review decision.");
      throw err;
    }
  }

  // Blocker Resolve Handler
  async function handleResolveBlocker(id: string, note: string) {
    try {
      await resolveBlocker({ data: { id, note: note || null } });
      toast.success("Blocker resolved.");
      await queryClient.invalidateQueries({ queryKey: ["oversight"] });
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Failed to resolve blocker.");
      throw err;
    }
  }

  const summary = activeSummary;

  return (
    <AppShell
      title="Attendance & Break Monitoring"
      description="Track daily check-ins, working hours, breaks and attendance compliance."
      actions={
        <div className="flex flex-wrap items-center gap-2">
          {canManualOverride ? (
            <Button
              size="sm"
              className="h-9 gap-1.5 text-xs"
              onClick={() => {
                setManualInitialRow(null);
                setManualDialogOpen(true);
              }}
            >
              <Plus className="size-3.5" />
              Manual Attendance
            </Button>
          ) : null}

          {/* Refresh */}
          <Button
            size="sm"
            variant="outline"
            className="h-9 gap-1.5 text-xs"
            onClick={() => refetch()}
            disabled={isFetching}
          >
            <RefreshCw className={`size-3.5 ${isFetching ? "animate-spin" : ""}`} />
            Refresh
          </Button>

          {/* Export Dropdown */}
          <DropdownMenu>
            <DropdownMenuTrigger asChild>
              <Button size="sm" variant="outline" className="h-9 gap-1.5 text-xs">
                <Download className="size-3.5" />
                Export
                <ChevronDown className="size-3.5 opacity-60" />
              </Button>
            </DropdownMenuTrigger>
            <DropdownMenuContent align="end" className="w-48">
              <DropdownMenuItem
                onClick={() =>
                  exportAttendanceCsv(filteredRows, range.from, range.to, activeProjectOption)
                }
              >
                <Download className="mr-2 size-4" />
                Export CSV ({filteredRows.length})
              </DropdownMenuItem>
              <DropdownMenuItem
                onClick={() =>
                  exportAttendanceXlsx(filteredRows, range.from, range.to, activeProjectOption)
                }
              >
                <FileSpreadsheet className="mr-2 size-4" />
                Export Excel (.xlsx)
              </DropdownMenuItem>
            </DropdownMenuContent>
          </DropdownMenu>
        </div>
      }
    >
      <div className="space-y-5">
        {/* Date presets and Custom Range bar */}
        <div className="flex flex-wrap items-center justify-between gap-3 rounded-lg border bg-card p-3 shadow-2xs">
          <div className="flex flex-wrap items-center gap-1.5">
            <span className="text-xs font-semibold text-muted-foreground mr-1">Period:</span>
            <Button
              size="sm"
              variant={preset === "today" ? "default" : "ghost"}
              className="h-7 text-xs px-2.5"
              onClick={() => applyPreset("today")}
            >
              Today
            </Button>
            <Button
              size="sm"
              variant={preset === "yesterday" ? "default" : "ghost"}
              className="h-7 text-xs px-2.5"
              onClick={() => applyPreset("yesterday")}
            >
              Yesterday
            </Button>
            <Button
              size="sm"
              variant={preset === "last_7_days" ? "default" : "ghost"}
              className="h-7 text-xs px-2.5"
              onClick={() => applyPreset("last_7_days")}
            >
              Last 7 Days
            </Button>
            <Button
              size="sm"
              variant={preset === "last_14_days" ? "default" : "ghost"}
              className="h-7 text-xs px-2.5"
              onClick={() => applyPreset("last_14_days")}
            >
              Last 14 Days
            </Button>
            <Button
              size="sm"
              variant={preset === "custom" ? "default" : "ghost"}
              className="h-7 text-xs px-2.5"
              onClick={() => setPreset("custom")}
            >
              Custom
            </Button>
          </div>

          {preset === "custom" && (
            <div className="flex items-center gap-2">
              <Input
                type="date"
                className="h-8 w-36 text-xs"
                value={range.from}
                onChange={(e) => setRange((r) => ({ ...r, from: e.target.value }))}
              />
              <span className="text-xs text-muted-foreground">to</span>
              <Input
                type="date"
                className="h-8 w-36 text-xs"
                value={range.to}
                onChange={(e) => setRange((r) => ({ ...r, to: e.target.value }))}
              />
            </div>
          )}
        </div>

        {/* Scope & Multi-day Clarity Bar */}
        <div className="flex flex-wrap items-center justify-between gap-2 text-xs text-muted-foreground px-0.5">
          <div className="flex flex-wrap items-center gap-2">
            <Badge
              variant={hasPopulationFilters || activeProjectOption ? "secondary" : "outline"}
              className="text-[11px] font-medium"
            >
              {scopeSummaryLabel}
            </Badge>
            {activeProjectOption ? (
              <Badge variant="outline" className="text-[11px] capitalize">
                Status: {activeProjectOption.status.replace(/_/g, " ")}
                {activeProjectOption.status === "completed" ||
                activeProjectOption.status === "archived"
                  ? " (Historical reporting)"
                  : ""}
              </Badge>
            ) : null}
            {summary.mode === "multi_day" && (
              <span>
                Multi-day ({summary.uniquePeopleCount} unique people · {summary.expectedEmployeeDays} expected emp-days · {summary.checkedInEmployeeDays} checked-in · {summary.workingDaysInRange}/{summary.calendarDaysInRange} working days · Leave: {summary.approvedLeaveCount} full + {summary.halfDayLeaveEquivalents}d half · WFH: {summary.approvedWfhCount} ({summary.halfDayWfhEquivalents}d half))
              </span>
            )}
            {summary.mode === "single_day" && (summary.halfDayLeaveEquivalents > 0 || summary.halfDayWfhEquivalents > 0) && (
              <span>
                Half-day adjustments: {summary.halfDayLeaveEquivalents / 0.5} leave ({summary.halfDayLeaveEquivalents}d) · {summary.halfDayWfhEquivalents / 0.5} WFH ({summary.halfDayWfhEquivalents}d)
              </span>
            )}
            {summary.mode === "single_day" && summary.exemptNonWorkingCount > 0 && (
              <span>
                Non-working schedule day ({summary.exemptNonWorkingCount} excused off)
              </span>
            )}
          </div>
          {summary.dataQuality.checkedInExceedsExpected && (
            <span className="inline-flex items-center gap-1 text-amber-700 dark:text-amber-400 font-medium">
              <AlertTriangle className="size-3.5" />
              Checked-in count exceeds scheduled expectations ({summary.checkedInCount} vs {summary.expectedTotal})
            </span>
          )}
        </div>

        {/* COMPACT 8-CARD WORKFORCE KPI STRIP */}
        <TooltipProvider>
          <div className="grid grid-cols-2 sm:grid-cols-4 lg:grid-cols-8 gap-2.5">
            {/* 1. Total Expected */}
            <div className="rounded-lg border bg-card p-3 shadow-2xs flex flex-col justify-between">
              <div className="flex items-center justify-between text-muted-foreground">
                <span className="text-[11px] font-medium uppercase tracking-wider">Expected</span>
                <Tooltip>
                  <TooltipTrigger asChild>
                    <button type="button" className="text-muted-foreground/70 hover:text-foreground">
                      <Users className="size-3.5" />
                    </button>
                  </TooltipTrigger>
                  <TooltipContent className="max-w-xs text-xs">
                    {summary.mode === "single_day"
                      ? "Total active workforce headcount across all eligible roles & categories (Founder, HR, Admin, Manager, Lead, Employee; Full-Time, Intern, Freelancer, Trainer), excluding protected Super Admin accounts and inactive/historical records."
                      : `Total eligible expected employee-days (${summary.expectedEmployeeDays}) across ${summary.workingDaysInRange} working day(s) for ${summary.activeWorkforceCount} active staff (excluding weekly offs, holidays & approved leaves).`}
                  </TooltipContent>
                </Tooltip>
              </div>
              <p className="text-xl font-bold tracking-tight text-foreground mt-2">
                {summary.expectedTotal}
              </p>
              <span className="text-[10px] text-muted-foreground mt-0.5">
                {summary.mode === "multi_day"
                  ? `Emp-Days (${summary.activeWorkforceCount} staff)`
                  : "Active Workforce"}
              </span>
            </div>

            {/* 2. Checked In */}
            <div className="rounded-lg border bg-card p-3 shadow-2xs flex flex-col justify-between">
              <div className="flex items-center justify-between text-muted-foreground">
                <span className="text-[11px] font-medium uppercase tracking-wider">Checked In</span>
                <UserCheck className="size-3.5 text-blue-600" />
              </div>
              <p className="text-xl font-bold tracking-tight text-foreground mt-2">
                {summary.checkedInCount}
              </p>
              <span className="text-[10px] text-muted-foreground mt-0.5">
                {summary.attendancePct != null
                  ? `${formatAttendancePct(summary.attendancePct)} ${summary.mode === "multi_day" ? "compliance" : "attendance"}`
                  : "N/A (0 expected)"}
              </span>
            </div>

            {/* 3. On-Time Arrivals */}
            <div className="rounded-lg border border-emerald-200/60 bg-emerald-50/20 dark:border-emerald-900/40 dark:bg-emerald-950/20 p-3 shadow-2xs flex flex-col justify-between">
              <div className="flex items-center justify-between text-emerald-700 dark:text-emerald-400">
                <span className="text-[11px] font-medium uppercase tracking-wider">On-Time</span>
                <CheckCircle2 className="size-3.5 text-emerald-600" />
              </div>
              <p className="text-xl font-bold tracking-tight text-emerald-700 dark:text-emerald-400 mt-2">
                {summary.onTimeArrivals}
              </p>
              <span className="text-[10px] text-emerald-600/80 dark:text-emerald-400/80 mt-0.5">
                ≤ {reportingTimeLabel}
              </span>
            </div>

            {/* 4. Late Arrivals */}
            <div className="rounded-lg border border-amber-200/60 bg-amber-50/20 dark:border-amber-900/40 dark:bg-amber-950/20 p-3 shadow-2xs flex flex-col justify-between">
              <div className="flex items-center justify-between text-amber-700 dark:text-amber-400">
                <span className="text-[11px] font-medium uppercase tracking-wider">Late</span>
                <AlertTriangle className="size-3.5 text-amber-600" />
              </div>
              <p className="text-xl font-bold tracking-tight text-amber-700 dark:text-amber-400 mt-2">
                {summary.lateArrivals}
              </p>
              <span className="text-[10px] text-amber-600/80 dark:text-amber-400/80 mt-0.5">
                &gt; {reportingTimeLabel}
              </span>
            </div>

            {/* 5. Currently On Break */}
            <div className="rounded-lg border bg-card p-3 shadow-2xs flex flex-col justify-between">
              <div className="flex items-center justify-between text-muted-foreground">
                <span className="text-[11px] font-medium uppercase tracking-wider">On Break</span>
                <Coffee className="size-3.5 text-blue-600" />
              </div>
              <p className="text-xl font-bold tracking-tight text-blue-600 mt-2">
                {summary.currentlyOnBreak}
              </p>
              <span className="text-[10px] text-muted-foreground mt-0.5">Live Open Breaks</span>
            </div>

            {/* 6. Overdue Active Breaks */}
            <div className="rounded-lg border border-rose-200/60 bg-rose-50/20 dark:border-rose-900/40 dark:bg-rose-950/20 p-3 shadow-2xs flex flex-col justify-between">
              <div className="flex items-center justify-between text-rose-700 dark:text-rose-400">
                <span className="text-[11px] font-medium uppercase tracking-wider">Overdue</span>
                <AlertTriangle className="size-3.5 text-rose-600" />
              </div>
              <p className="text-xl font-bold tracking-tight text-rose-700 dark:text-rose-400 mt-2">
                {summary.overdueBreaks}
              </p>
              <span className="text-[10px] text-rose-600/80 dark:text-rose-400/80 mt-0.5">
                {summary.lateReturnBreaksCount > 0
                  ? `Active (${summary.lateReturnBreaksCount} late return)`
                  : "Active Overdue"}
              </span>
            </div>

            {/* 7. Checked Out */}
            <div className="rounded-lg border bg-card p-3 shadow-2xs flex flex-col justify-between">
              <div className="flex items-center justify-between text-muted-foreground">
                <span className="text-[11px] font-medium uppercase tracking-wider">Checked Out</span>
                <LogOut className="size-3.5 text-muted-foreground/70" />
              </div>
              <p className="text-xl font-bold tracking-tight text-foreground mt-2">
                {summary.checkedOutCount}
              </p>
              <span className="text-[10px] text-muted-foreground mt-0.5">Completed Shifts</span>
            </div>

            {/* 8. Not Checked In */}
            <div className="rounded-lg border bg-card p-3 shadow-2xs flex flex-col justify-between">
              <div className="flex items-center justify-between text-muted-foreground">
                <span className="text-[11px] font-medium uppercase tracking-wider">Not Checked In</span>
                <Tooltip>
                  <TooltipTrigger asChild>
                    <button type="button" className="inline-flex items-center gap-0.5 text-muted-foreground/70 hover:text-foreground">
                      <Info className="size-3.5" />
                    </button>
                  </TooltipTrigger>
                  <TooltipContent className="max-w-xs text-xs space-y-1">
                    <p>
                      <strong>Not Checked In</strong> = Expected ({summary.expectedTotal}) − Checked In ({summary.checkedInCount}).
                    </p>
                    <p>
                      Does <strong>not</strong> equal unauthorized absence: includes {summary.approvedLeaveCount} approved leave(s), {summary.exemptNonWorkingCount} holiday/weekly-off(s), and {summary.unexcusedAbsencesCount} unrecorded absence(s).
                    </p>
                  </TooltipContent>
                </Tooltip>
              </div>
              <p className="text-xl font-bold tracking-tight text-foreground mt-2">
                {summary.notCheckedInCount}
              </p>
              <span className="text-[10px] text-muted-foreground mt-0.5">
                {summary.mode === "single_day"
                  ? summary.approvedLeaveCount > 0
                    ? `${summary.unexcusedAbsencesCount} unexcused · ${summary.approvedLeaveCount} leave`
                    : summary.exemptNonWorkingCount > 0 && summary.unexcusedAbsencesCount === 0
                      ? "Excused non-working"
                      : `${summary.unexcusedAbsencesCount} unexcused`
                  : `${summary.unexcusedAbsencesCount} unexcused emp-days`}
              </span>
            </div>
          </div>
        </TooltipProvider>

        {/* PRIMARY SEARCH & FILTER BAR */}
        <div className="space-y-3 rounded-lg border bg-card p-4 shadow-2xs">
          <div className="flex flex-col md:flex-row md:items-center justify-between gap-3">
            {/* Search Input */}
            <div className="relative flex-1 min-w-[240px]">
              <Search className="absolute left-3 top-2.5 size-4 text-muted-foreground" />
              <Input
                placeholder="Search by employee name, TAS ID, or email..."
                value={search}
                onChange={(e) => setSearch(e.target.value)}
                className="h-9 pl-9 text-xs"
              />
              {search && (
                <button
                  onClick={() => setSearch("")}
                  className="absolute right-2.5 top-2.5 text-muted-foreground hover:text-foreground"
                >
                  <X className="size-3.5" />
                </button>
              )}
            </div>

            {/* Quick Project, Department & Quick Status Filters */}
            <div className="flex flex-wrap items-center gap-2">
              {/* Searchable Project Selector */}
              <div className="relative">
                <Button
                  type="button"
                  size="sm"
                  variant={activeProjectOption ? "secondary" : "outline"}
                  className="h-9 gap-1.5 text-xs font-normal max-w-[230px]"
                  aria-label="Filter by Project"
                  onClick={() => setProjectMenuOpen((v) => !v)}
                >
                  <FolderKanban className="size-3.5 shrink-0 text-muted-foreground" />
                  <span className="truncate">
                    {activeProjectOption
                      ? `${activeProjectOption.code ? `${activeProjectOption.code} · ` : ""}${activeProjectOption.name}`
                      : "All Projects"}
                  </span>
                  <ChevronDown className="size-3.5 shrink-0 opacity-60" />
                </Button>

                {projectMenuOpen ? (
                  <div className="absolute right-0 md:left-0 top-10 z-50 w-72 rounded-md border bg-popover p-2 text-popover-foreground shadow-md">
                    <div className="relative mb-2">
                      <Search className="absolute left-2.5 top-2 size-3.5 text-muted-foreground" />
                      <Input
                        placeholder="Search projects..."
                        value={projectSearch}
                        onChange={(e) => setProjectSearch(e.target.value)}
                        className="h-7 pl-8 text-xs"
                        autoFocus
                      />
                    </div>
                    <div className="max-h-60 overflow-y-auto space-y-0.5 text-xs">
                      <button
                        type="button"
                        onClick={() => {
                          setProjectFilter("all");
                          setProjectMenuOpen(false);
                          setProjectSearch("");
                        }}
                        className={`flex w-full items-center justify-between rounded px-2 py-1.5 text-left hover:bg-accent ${
                          projectFilter === "all" ? "bg-accent font-medium" : ""
                        }`}
                      >
                        <span>All Projects</span>
                        {projectFilter === "all" ? <Check className="size-3.5 text-primary" /> : null}
                      </button>
                      {filteredProjects.length === 0 ? (
                        <p className="px-2 py-2 text-muted-foreground">No matching projects.</p>
                      ) : (
                        filteredProjects.map((proj) => (
                          <button
                            key={proj.id}
                            type="button"
                            onClick={() => {
                              setProjectFilter(proj.id);
                              setProjectMenuOpen(false);
                              setProjectSearch("");
                            }}
                            className={`flex w-full items-center justify-between gap-2 rounded px-2 py-1.5 text-left hover:bg-accent ${
                              projectFilter === proj.id ? "bg-accent font-medium" : ""
                            }`}
                          >
                            <div className="min-w-0">
                              <p className="truncate text-foreground">
                                {proj.name}
                              </p>
                              <p className="truncate text-[10px] text-muted-foreground">
                                {proj.code || "No code"} · {proj.status.replace(/_/g, " ")} · {proj.activeMemberCount} active
                              </p>
                            </div>
                            {projectFilter === proj.id ? (
                              <Check className="size-3.5 shrink-0 text-primary" />
                            ) : null}
                          </button>
                        ))
                      )}
                    </div>
                  </div>
                ) : null}
              </div>

              {/* Department Dropdown */}
              <select
                className="h-9 rounded-md border border-input bg-background px-3 text-xs text-foreground focus:ring-1 focus:ring-primary"
                value={departmentFilter}
                onChange={(e) => setDepartmentFilter(e.target.value)}
              >
                <option value="all">All Departments</option>
                {departmentOptions.map((dept) => (
                  <option key={dept} value={dept}>
                    {dept}
                  </option>
                ))}
              </select>

              {/* Quick Attendance Status */}
              <select
                className="h-9 rounded-md border border-input bg-background px-3 text-xs text-foreground focus:ring-1 focus:ring-primary"
                value={quickStatusFilter}
                onChange={(e) => setQuickStatusFilter(e.target.value)}
              >
                <option value="all">All Attendance</option>
                <option value="on_time">On-Time Arrival</option>
                <option value="late">Late Arrival</option>
                <option value="on_break">Currently On Break</option>
                <option value="checked_out">Checked Out</option>
                <option value="on_leave">Approved Leave</option>
                <option value="missing_check_in">Not Checked In / Missing</option>
              </select>

              {/* Advanced Filters Toggle */}
              <Button
                size="sm"
                variant={showAdvancedFilters ? "secondary" : "outline"}
                className="h-9 gap-1.5 text-xs"
                onClick={() => setShowAdvancedFilters((v) => !v)}
              >
                <Filter className="size-3.5" />
                Filters
                {hasActiveFilters && (
                  <span className="size-1.5 rounded-full bg-primary" />
                )}
              </Button>

              {/* Clear filters button */}
              {hasActiveFilters && (
                <Button
                  size="sm"
                  variant="ghost"
                  className="h-9 text-xs text-muted-foreground hover:text-foreground"
                  onClick={clearFilters}
                >
                  Reset
                </Button>
              )}
            </div>
          </div>

          {/* COLLAPSIBLE ADVANCED FILTERS */}
          {showAdvancedFilters && (
            <div className="pt-3 border-t grid grid-cols-1 sm:grid-cols-3 gap-3">
              <div>
                <Label className="text-[11px] text-muted-foreground block mb-1">Workforce Role</Label>
                <select
                  className="h-8 w-full rounded-md border border-input bg-background px-2.5 text-xs text-foreground"
                  value={roleFilter}
                  onChange={(e) => setRoleFilter(e.target.value)}
                >
                  <option value="all">All Roles</option>
                  <option value="employee">Employee</option>
                  <option value="lead">Team Lead</option>
                  <option value="manager">Manager</option>
                  <option value="hr">HR</option>
                  <option value="admin">Admin</option>
                  <option value="founder">Founder</option>
                </select>
              </div>

              <div>
                <Label className="text-[11px] text-muted-foreground block mb-1">Work Type</Label>
                <select
                  className="h-8 w-full rounded-md border border-input bg-background px-2.5 text-xs text-foreground"
                  value={workTypeFilter}
                  onChange={(e) => setWorkTypeFilter(e.target.value)}
                >
                  <option value="all">All Work Types</option>
                  <option value="annotation">Annotation</option>
                  <option value="engineering">Engineering</option>
                  <option value="operations">Operations</option>
                  <option value="hr">HR</option>
                  <option value="training">Training</option>
                  <option value="other">Other</option>
                </select>
              </div>

              <div>
                <Label className="text-[11px] text-muted-foreground block mb-1">Break Compliance</Label>
                <select
                  className="h-8 w-full rounded-md border border-input bg-background px-2.5 text-xs text-foreground"
                  value={breakFilter}
                  onChange={(e) => setBreakFilter(e.target.value)}
                >
                  <option value="all">All Break Statuses</option>
                  <option value="active">Currently On Break</option>
                  <option value="lunch">On Lunch / Meal Break</option>
                  <option value="short">On Short / Scheduled Break</option>
                  <option value="late_return">Late Returns</option>
                  <option value="overdue">Overdue Breaks</option>
                </select>
              </div>
            </div>
          )}
        </div>

        {/* MAIN ATTENDANCE MONITORING TABLE */}
        <AttendanceMonitoringTable
          rows={filteredRows}
          onSelectEmployee={(row) => setSelectedRow(row)}
          selectedDayId={selectedRow?.dayId ?? null}
          onReviewEod={(row) => setSelectedRow(row)}
          canManualOverride={canManualOverride}
          onManualOverride={(row) => {
            setManualInitialRow(row);
            setManualDialogOpen(true);
          }}
        />

        {/* MANUAL ATTENDANCE & VERIFIED CORRECTION DIALOG (HR, Admin, Super Admin ONLY) */}
        {canManualOverride ? (
          <ManualAttendanceDialog
            open={manualDialogOpen}
            onOpenChange={setManualDialogOpen}
            eligibleMembers={data.eligibleMembers ?? []}
            defaultDate={range.to || todayStr}
            initialRow={manualInitialRow}
            actorIsSuperAdmin={actor.roles.includes("super_admin")}
            onSuccess={async () => {
              await Promise.all([
                queryClient.invalidateQueries({ queryKey: ["oversight"] }),
                queryClient.invalidateQueries({ queryKey: ["my-day"] }),
              ]);
            }}
          />
        ) : null}

        {/* SLIDE-OVER EMPLOYEE DETAIL DRAWER */}
        <EmployeeAttendanceDrawer
          row={selectedRow}
          isOpen={Boolean(selectedRow)}
          onClose={() => setSelectedRow(null)}
          canReviewEod={canReviewEod}
          canManageBlockers={canManageBlockers}
          onReviewEodReport={handleReviewEod}
          onResolveBlocker={handleResolveBlocker}
          reviewEvents={reviewEvents}
          isEventsLoading={eventsLoading}
        />
      </div>
    </AppShell>
  );
}
