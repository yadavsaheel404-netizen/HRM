import { useEffect, useMemo, useRef, useState } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { toast } from "sonner";
import { reconcileScheduledBreaks } from "@/lib/breaks.functions";
import {
  ChevronDown,
  ChevronUp,
  Clock,
  Coffee,
  Hourglass,
  Play,
  Sparkles,
  Utensils,
} from "lucide-react";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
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
import {
  BREAK_CATEGORY_DISPLAY,
  formatDurationHuman,
  formatTimeWithSecondsIst,
  type ValidBreakCategory,
} from "@/lib/breaks/break-management";
import {
  evaluateDynamicScheduledBreakWindow,
  type ResolvedScheduledBreak,
} from "@/lib/breaks/break-policy";
import {
  cancelPersonalizedBreak,
  requestPersonalizedBreak,
  startBreak,
} from "@/lib/daily.functions";

export type BreakLogItem = {
  id: string;
  category: string;
  started_at: string;
  ended_at: string | null;
  expected_end_at?: string | null;
  allowed_minutes?: number | null;
  overtime_seconds?: number | null;
  return_status?: string | null;
  note?: string | null;
  is_legacy?: boolean | null;
  break_policy_id?: string | null;
  break_policy_series_id?: string | null;
  break_policy_name?: string | null;
  scheduled_start_at?: string | null;
  scheduled_end_at?: string | null;
};

export type BreakRequestItem = {
  id: string;
  user_id: string;
  work_date: string;
  requested_minutes: number;
  reason: string;
  status: "pending" | "approved" | "rejected" | "consumed" | "cancelled";
  approved_minutes: number | null;
  decided_by: string | null;
  decided_at: string | null;
  decision_note: string | null;
  consumed_break_id: string | null;
  created_at: string;
};

interface BreakTrackerProps {
  breaks: BreakLogItem[];
  breakRequests?: BreakRequestItem[];
  scheduledBreaks?: ResolvedScheduledBreak[];
  checkedIn: boolean;
  checkedOut: boolean;
  workDate: string;
  onRefresh: () => void | Promise<void>;
}

function logMatchesPolicy(b: BreakLogItem, policy: ResolvedScheduledBreak): boolean {
  if (b.break_policy_series_id) {
    return b.break_policy_series_id === policy.seriesId;
  }
  return b.category === policy.category && b.is_legacy !== true;
}

export function BreakTracker({
  breaks,
  breakRequests = [],
  scheduledBreaks = [],
  checkedIn,
  checkedOut,
  workDate,
  onRefresh,
}: BreakTrackerProps) {
  // Live tick state updated every 1s for accurate live countdowns
  const [nowDate, setNowDate] = useState<Date>(() => new Date());
  const [busy, setBusy] = useState<string | null>(null);

  // Modal dialog state for requesting personalized break
  const [isRequestModalOpen, setIsRequestModalOpen] = useState<boolean>(false);
  const [customHours, setCustomHours] = useState<number>(0);
  const [customMinutes, setCustomMinutes] = useState<number>(30);
  const [customReason, setCustomReason] = useState<string>("");
  const [isHistoryExpanded, setIsHistoryExpanded] = useState<boolean>(false);
  const reconciledSeriesRef = useRef<Set<string>>(new Set());
  const queryClient = useQueryClient();

  useEffect(() => {
    const timer = setInterval(() => {
      setNowDate(new Date());
    }, 1000);
    return () => clearInterval(timer);
  }, []);

  // Find currently open break (if any)
  const openBreak = useMemo(() => {
    return breaks.find((b) => b.ended_at === null) ?? null;
  }, [breaks]);

  // Evaluate each configured scheduled break dynamically
  const evaluatedScheduled = useMemo(() => {
    return scheduledBreaks.map((policy) => {
      const takenLog = breaks.find((b) => logMatchesPolicy(b, policy)) ?? null;
      const isActive = Boolean(openBreak && logMatchesPolicy(openBreak, policy));
      const isCompleted = Boolean(takenLog && takenLog.ended_at !== null);
      const windowEval = evaluateDynamicScheduledBreakWindow(policy, workDate, nowDate);
      return {
        policy,
        takenLog,
        isActive,
        isCompleted,
        windowEval,
      };
    });
  }, [scheduledBreaks, breaks, openBreak, workDate, nowDate]);

  // Proactively reconcile any currently open auto-start scheduled break once its window opens
  useEffect(() => {
    if (!checkedIn || checkedOut || openBreak) return;
    const due = evaluatedScheduled.find(
      (item) =>
        item.policy.autoStart &&
        item.windowEval.canStart &&
        !item.takenLog &&
        !reconciledSeriesRef.current.has(item.policy.seriesId),
    );
    if (!due) return;
    reconciledSeriesRef.current.add(due.policy.seriesId);
    void reconcileScheduledBreaks().then((res) => {
      if (res?.activeBreak) {
        void queryClient.invalidateQueries({ queryKey: ["current-active-break"] });
        void onRefresh();
      }
    });
  }, [evaluatedScheduled, checkedIn, checkedOut, openBreak, queryClient, onRefresh]);

  // Latest personalized break request for today
  const latestPersonalRequest = useMemo(() => {
    const todayReqs = breakRequests.filter((r) => r.work_date === workDate);
    return todayReqs[0] ?? null;
  }, [breakRequests, workDate]);

  const hasApprovedPersonalRequest = useMemo(() => {
    return latestPersonalRequest?.status === "approved";
  }, [latestPersonalRequest]);

  async function handleStartScheduledBreak(policy: ResolvedScheduledBreak) {
    if (!checkedIn) {
      toast.error("You must check in before taking a break.");
      return;
    }
    if (checkedOut) {
      toast.error("Cannot take a break after checkout.");
      return;
    }
    setBusy(`start-${policy.id}`);
    try {
      if (policy.autoStart) {
        const res = await reconcileScheduledBreaks();
        if (res?.activeBreak) {
          await queryClient.invalidateQueries({ queryKey: ["current-active-break"] });
          await onRefresh();
          return;
        }
      }
      await startBreak({ data: { category: policy.category, policyId: policy.id } });
      await queryClient.invalidateQueries({ queryKey: ["current-active-break"] });
      toast.success(`${policy.name} started. Live timer running.`);
      await onRefresh();
    } catch (err) {
      toast.error(err instanceof Error ? err.message : `Failed to start ${policy.name}.`);
    } finally {
      setBusy(null);
    }
  }

  async function handleStartPersonalizedBreak() {
    if (!latestPersonalRequest || latestPersonalRequest.status !== "approved") {
      toast.error("Approved personalized break request not found.");
      return;
    }
    setBusy("start-personal");
    try {
      await startBreak({
        data: {
          category: "personal",
          requestId: latestPersonalRequest.id,
        },
      });
      await queryClient.invalidateQueries({ queryKey: ["current-active-break"] });
      toast.success("Personalized break started. Countdown running.");
      await onRefresh();
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Failed to start personalized break.");
    } finally {
      setBusy(null);
    }
  }

  async function handleSubmitPersonalizedRequest() {
    const totalMinutes = customHours * 60 + customMinutes;
    if (totalMinutes <= 0) {
      toast.error("Please enter a duration greater than 0 minutes.");
      return;
    }
    if (!customReason.trim()) {
      toast.error("Please provide a reason for the personalized break.");
      return;
    }
    setBusy("request-personal");
    try {
      await requestPersonalizedBreak({
        data: {
          hours: customHours,
          minutes: customMinutes,
          reason: customReason,
        },
      });
      toast.success("Personalized break request submitted to HR for approval.");
      setIsRequestModalOpen(false);
      setCustomReason("");
      await onRefresh();
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Failed to submit request.");
    } finally {
      setBusy(null);
    }
  }

  async function handleCancelRequest(requestId: string) {
    setBusy(`cancel-${requestId}`);
    try {
      await cancelPersonalizedBreak({ data: { requestId } });
      toast.success("Personalized break request cancelled.");
      await onRefresh();
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Failed to cancel request.");
    } finally {
      setBusy(null);
    }
  }

  const totalReqMinutes = customHours * 60 + customMinutes;

  return (
    <Card className="w-full border-border shadow-sm">
      <CardHeader className="pb-4">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div className="space-y-1">
            <CardTitle className="flex items-center gap-2 text-lg font-semibold tracking-tight">
              <Coffee className="size-5 text-primary" /> Daily Breaks
            </CardTitle>
            <CardDescription className="text-sm">
              {scheduledBreaks.length > 0
                ? "Organization-configured daily break schedule with server-authoritative timers and manual return confirmation."
                : "No scheduled company breaks are configured for today. Personalized Break requests remain available."}
            </CardDescription>
          </div>
          <Badge variant="outline" className="font-mono text-xs text-muted-foreground border-border/80">
            Asia/Kolkata (IST)
          </Badge>
        </div>
      </CardHeader>

      <CardContent className="space-y-6">
        <div>
          <div className="mb-3 flex items-center justify-between">
            <h3 className="text-sm font-semibold uppercase tracking-wider text-muted-foreground">
              Available Daily Breaks
            </h3>
            {openBreak && (
              <span className="text-xs text-amber-600 font-medium bg-amber-500/10 px-2 py-0.5 rounded border border-amber-500/20">
                Break in progress — Complete active break first
              </span>
            )}
          </div>

          <div
            className={`grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-5 ${
              openBreak ? "opacity-50 pointer-events-none" : ""
            }`}
          >
            {/* Dynamic Scheduled Break Cards (0 when none configured) */}
            {evaluatedScheduled.map(({ policy, isActive, isCompleted, windowEval }) => {
              const isMeal = policy.category === "lunch";
              const Icon = isMeal ? Utensils : Coffee;

              return (
                <div
                  key={policy.id}
                  className="rounded-xl border border-border bg-card p-5 flex flex-col justify-between hover:border-border/80 hover:shadow-sm transition-all"
                >
                  <div className="space-y-3">
                    <div className="flex items-start justify-between gap-2">
                      <div className="flex items-center gap-2.5">
                        <div
                          className={`p-2 rounded-lg ${
                            isMeal
                              ? "bg-red-500/10 text-red-600 dark:bg-red-500/20"
                              : "bg-neutral-500/10 text-foreground dark:bg-neutral-500/20"
                          }`}
                        >
                          <Icon className="size-4" />
                        </div>
                        <div>
                          <h4 className="font-semibold text-base text-foreground leading-snug">
                            {policy.name}
                          </h4>
                          <p className="text-xs text-muted-foreground font-mono">
                            {policy.windowLabel}
                          </p>
                        </div>
                      </div>
                      {isCompleted ? (
                        <Badge
                          variant="outline"
                          className="border-emerald-500/30 text-emerald-600 bg-emerald-500/5 text-xs font-medium"
                        >
                          Completed
                        </Badge>
                      ) : isActive ? (
                        <Badge variant="warning" className="text-xs font-medium animate-pulse">
                          Active
                        </Badge>
                      ) : !windowEval.canStart && windowEval.code === "after_window" ? (
                        <Badge variant="outline" className="text-xs text-muted-foreground">
                          Missed
                        </Badge>
                      ) : (
                        <Badge
                          variant="outline"
                          className="border-primary/30 text-primary bg-primary/5 text-xs font-medium"
                        >
                          Scheduled
                        </Badge>
                      )}
                    </div>

                    <div className="space-y-1.5 text-xs">
                      <div className="flex items-center justify-between text-muted-foreground">
                        <span>Standard duration:</span>
                        <span className="font-medium text-foreground">
                          {policy.durationMinutes} minutes max
                        </span>
                      </div>
                      <div className="flex items-center justify-between text-muted-foreground">
                        <span>Return deadline:</span>
                        <span className="font-medium text-foreground">
                          Fixed {policy.returnLabel}
                        </span>
                      </div>
                    </div>

                    <div className="pt-2 border-t border-border/50 text-xs min-h-[38px] flex items-center">
                      {isCompleted ? (
                        <span className="text-muted-foreground">
                          Completed for today. One {policy.name.toLowerCase()} per day.
                        </span>
                      ) : isActive ? (
                        <span className="text-primary font-medium flex items-center gap-1.5">
                          <Hourglass className="size-3.5 shrink-0" /> Full-screen timer active · End break to return.
                        </span>
                      ) : !windowEval.canStart ? (
                        <span className="text-muted-foreground flex items-center gap-1.5">
                          <Clock className="size-3.5 shrink-0" /> {windowEval.reason}
                        </span>
                      ) : (
                        <span className="text-emerald-600 dark:text-emerald-400 font-medium flex items-center gap-1.5">
                          <Hourglass className="size-3.5 shrink-0" /> Open now ·{" "}
                          {formatDurationHuman(windowEval.timeRemainingSeconds)} available
                        </span>
                      )}
                    </div>
                  </div>

                  <div className="pt-4 mt-auto">
                    <div className="rounded-lg border border-border/80 bg-muted/40 p-2.5 text-center text-xs">
                      {isCompleted ? (
                        <span className="font-medium text-emerald-600 dark:text-emerald-400">
                          ✓ {policy.name} completed for today
                        </span>
                      ) : isActive ? (
                        <span className="font-semibold text-primary animate-pulse">
                          ● Active (Click End Break in timer)
                        </span>
                      ) : windowEval.canStart && checkedIn && !checkedOut ? (
                        <Button
                          size="sm"
                          disabled={busy === `start-${policy.id}`}
                          className="w-full bg-red-600 hover:bg-red-700 text-white font-semibold text-xs h-8"
                          onClick={() => void handleStartScheduledBreak(policy)}
                        >
                          Enter Full-Screen {policy.name}
                        </Button>
                      ) : (
                        <span className="text-muted-foreground">
                          {policy.autoStart ? "Automatically starts at " : "Window opens at "}
                          <strong className="text-foreground">
                            {policy.windowLabel.split(" – ")[0]} IST
                          </strong>
                        </span>
                      )}
                    </div>
                  </div>
                </div>
              );
            })}

            {/* Always-available Independent Personalized Break Card */}
            <div className="rounded-xl border border-border bg-card p-5 flex flex-col justify-between hover:border-border/80 hover:shadow-sm transition-all">
              <div className="space-y-3">
                <div className="flex items-start justify-between gap-2">
                  <div className="flex items-center gap-2.5">
                    <div className="p-2 rounded-lg bg-amber-500/10 text-amber-600 dark:bg-amber-500/20">
                      <Sparkles className="size-4" />
                    </div>
                    <div>
                      <h4 className="font-semibold text-base text-foreground leading-snug">
                        Personalized Break
                      </h4>
                      <p className="text-xs text-muted-foreground">
                        Custom duration &amp; reason
                      </p>
                    </div>
                  </div>
                  {latestPersonalRequest?.status === "pending" && (
                    <Badge variant="outline" className="border-amber-500/40 text-amber-600 bg-amber-500/10 text-xs">
                      Pending HR
                    </Badge>
                  )}
                  {latestPersonalRequest?.status === "approved" && (
                    <Badge variant="outline" className="border-emerald-500/40 text-emerald-600 bg-emerald-500/10 text-xs font-semibold">
                      Approved ({latestPersonalRequest.approved_minutes}m)
                    </Badge>
                  )}
                  {latestPersonalRequest?.status === "rejected" && (
                    <Badge variant="outline" className="border-destructive/40 text-destructive bg-destructive/10 text-xs">
                      Rejected
                    </Badge>
                  )}
                </div>

                <div className="space-y-1.5 text-xs text-muted-foreground">
                  <p>Request a custom duration and reason. Requires prior review and approval by HR or Admin.</p>
                </div>

                <div className="pt-2 border-t border-border/50 text-xs min-h-[38px] flex items-center">
                  {hasApprovedPersonalRequest ? (
                    <span className="text-emerald-600 dark:text-emerald-400 font-medium">
                      ✓ Ready to start · Approved for {latestPersonalRequest?.approved_minutes} mins.
                    </span>
                  ) : latestPersonalRequest?.status === "pending" ? (
                    <span className="text-amber-600 dark:text-amber-400">
                      Pending HR review for {latestPersonalRequest.requested_minutes} mins.
                    </span>
                  ) : latestPersonalRequest?.status === "rejected" ? (
                    <span className="text-destructive">
                      Rejected by HR{latestPersonalRequest.decision_note ? `: ${latestPersonalRequest.decision_note}` : ""}.
                    </span>
                  ) : (
                    <span className="text-muted-foreground">
                      No active request. Submit a custom request to HR.
                    </span>
                  )}
                </div>
              </div>

              <div className="pt-4 mt-auto">
                {hasApprovedPersonalRequest ? (
                  <Button
                    type="button"
                    size="default"
                    disabled={!checkedIn || checkedOut || Boolean(openBreak) || busy === "start-personal"}
                    onClick={handleStartPersonalizedBreak}
                    className="w-full font-semibold h-10 bg-emerald-600 text-white hover:bg-emerald-700"
                  >
                    <Play className="mr-1.5 size-4" /> Start Personalized Break
                  </Button>
                ) : latestPersonalRequest?.status === "pending" ? (
                  <Button
                    type="button"
                    size="default"
                    variant="outline"
                    disabled={busy?.startsWith("cancel-")}
                    onClick={() => handleCancelRequest(latestPersonalRequest.id)}
                    className="w-full font-medium h-10 border-amber-500/30 text-amber-700 dark:text-amber-300 hover:bg-amber-500/10"
                  >
                    Cancel Request
                  </Button>
                ) : (
                  <Button
                    type="button"
                    size="default"
                    variant="outline"
                    onClick={() => setIsRequestModalOpen(true)}
                    className="w-full font-semibold h-10"
                  >
                    Request Break
                  </Button>
                )}
              </div>
            </div>
          </div>
        </div>

        {/* Collapsible Today's Break History */}
        <div className="pt-2 border-t border-border/60">
          <button
            type="button"
            onClick={() => setIsHistoryExpanded((prev) => !prev)}
            className="w-full flex items-center justify-between p-3 rounded-lg hover:bg-muted/40 transition-colors text-left border border-border/40 focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring"
            aria-expanded={isHistoryExpanded}
            aria-controls="break-history-panel"
          >
            <div className="flex items-center gap-2.5">
              <span className="text-sm font-semibold text-foreground">
                Today&apos;s Break History
              </span>
              <Badge variant="secondary" className="text-xs px-2 py-0.5">
                {breaks.length}
              </Badge>
              {breaks.length > 0 && (
                <span className="hidden sm:inline text-xs text-muted-foreground">
                  ({breaks.filter((b) => b.return_status === "on_time").length} on time
                  {breaks.filter((b) => b.return_status === "late_return").length > 0
                    ? `, ${breaks.filter((b) => b.return_status === "late_return").length} late return`
                    : ""}
                  )
                </span>
              )}
            </div>

            <div className="flex items-center gap-1.5 text-xs text-muted-foreground font-medium">
              <span>{isHistoryExpanded ? "Hide Details" : "View History"}</span>
              {isHistoryExpanded ? (
                <ChevronUp className="size-4 text-foreground" />
              ) : (
                <ChevronDown className="size-4 text-foreground" />
              )}
            </div>
          </button>

          {isHistoryExpanded && (
            <div id="break-history-panel" className="mt-3 space-y-2">
              {breaks.length === 0 ? (
                <div className="rounded-lg border border-border/60 bg-muted/20 p-6 text-center text-sm text-muted-foreground">
                  No breaks logged yet today.
                </div>
              ) : (
                <div className="rounded-lg border border-border/80 overflow-hidden shadow-sm">
                  <div className="overflow-x-auto">
                    <table className="w-full text-left text-xs">
                      <thead className="bg-muted/50 border-b border-border/60 text-muted-foreground font-medium">
                        <tr>
                          <th className="py-2.5 px-3">Break Type</th>
                          <th className="py-2.5 px-3">Start Time</th>
                          <th className="py-2.5 px-3">End Time</th>
                          <th className="py-2.5 px-3">Duration</th>
                          <th className="py-2.5 px-3">Status</th>
                          <th className="py-2.5 px-3">Notes / Reason</th>
                        </tr>
                      </thead>
                      <tbody className="divide-y divide-border/50 bg-card">
                        {breaks.map((b) => {
                          const isOvertime = b.return_status === "late_return" && (b.overtime_seconds || 0) > 0;
                          const durationSeconds = b.ended_at
                            ? Math.max(0, Math.round((new Date(b.ended_at).getTime() - new Date(b.started_at).getTime()) / 1000))
                            : null;
                          const displayName =
                            b.break_policy_name?.trim() ||
                            BREAK_CATEGORY_DISPLAY[b.category as ValidBreakCategory] ||
                            b.category.replace(/_/g, " ");

                          return (
                            <tr key={b.id} className="hover:bg-muted/30 transition-colors">
                              <td className="py-2.5 px-3 font-medium text-foreground">
                                <div className="flex items-center gap-1.5">
                                  <span>{displayName}</span>
                                  {b.is_legacy && (
                                    <Badge variant="outline" className="text-[10px] px-1 py-0 text-muted-foreground border-border">
                                      Legacy
                                    </Badge>
                                  )}
                                </div>
                              </td>
                              <td className="py-2.5 px-3 font-mono text-muted-foreground">
                                {formatTimeWithSecondsIst(b.started_at)}
                              </td>
                              <td className="py-2.5 px-3 font-mono text-muted-foreground">
                                {b.ended_at ? formatTimeWithSecondsIst(b.ended_at) : (
                                  <span className="text-primary font-semibold">Active now</span>
                                )}
                              </td>
                              <td className="py-2.5 px-3 font-medium text-foreground">
                                {durationSeconds !== null ? formatDurationHuman(durationSeconds) : "—"}
                              </td>
                              <td className="py-2.5 px-3">
                                {b.ended_at && !isOvertime && !b.is_legacy && (
                                  <Badge variant="outline" className="text-[10px] text-emerald-600 border-emerald-500/30 bg-emerald-500/5">
                                    On Time
                                  </Badge>
                                )}
                                {isOvertime && (
                                  <Badge variant="destructive" className="text-[10px]">
                                    Late Return (+{formatDurationHuman(b.overtime_seconds!)})
                                  </Badge>
                                )}
                                {!b.ended_at && (
                                  <Badge variant="outline" className="text-[10px] border-primary/40 text-primary bg-primary/10">
                                    Running
                                  </Badge>
                                )}
                                {b.is_legacy && !isOvertime && (
                                  <span className="text-muted-foreground text-[11px]">—</span>
                                )}
                              </td>
                              <td className="py-2.5 px-3 text-muted-foreground italic max-w-xs truncate">
                                {b.note ? `“${b.note}”` : "—"}
                              </td>
                            </tr>
                          );
                        })}
                      </tbody>
                    </table>
                  </div>
                </div>
              )}
            </div>
          )}
        </div>
      </CardContent>

      {/* Request Personalized Break Modal */}
      <Dialog open={isRequestModalOpen} onOpenChange={setIsRequestModalOpen}>
        <DialogContent className="sm:max-w-md">
          <DialogHeader>
            <DialogTitle className="flex items-center gap-2">
              <Sparkles className="size-5 text-amber-600" /> Request Personalized Break
            </DialogTitle>
            <DialogDescription>
              Submit a custom duration and reason for HR review. Once approved, your personalized break will become ready to start.
            </DialogDescription>
          </DialogHeader>

          <div className="space-y-4 py-2">
            <div className="grid grid-cols-2 gap-3">
              <div className="space-y-1.5">
                <Label htmlFor="modal-break-hours" className="text-xs font-medium">
                  Hours (0–4)
                </Label>
                <Input
                  id="modal-break-hours"
                  type="number"
                  min={0}
                  max={4}
                  value={customHours}
                  onChange={(e) => setCustomHours(Math.max(0, Math.min(4, parseInt(e.target.value) || 0)))}
                  className="h-9"
                />
              </div>
              <div className="space-y-1.5">
                <Label htmlFor="modal-break-mins" className="text-xs font-medium">
                  Minutes (0–59)
                </Label>
                <Input
                  id="modal-break-mins"
                  type="number"
                  min={0}
                  max={59}
                  value={customMinutes}
                  onChange={(e) => setCustomMinutes(Math.max(0, Math.min(59, parseInt(e.target.value) || 0)))}
                  className="h-9"
                />
              </div>
            </div>

            <div className="rounded-md bg-muted/40 p-2.5 text-xs flex items-center justify-between">
              <span className="text-muted-foreground">Total Requested Duration:</span>
              <span className={`font-semibold ${totalReqMinutes > 0 ? "text-foreground" : "text-destructive"}`}>
                {totalReqMinutes > 0 ? `${totalReqMinutes} minutes (${formatDurationHuman(totalReqMinutes * 60)})` : "Duration must be > 0"}
              </span>
            </div>

            <div className="space-y-1.5">
              <Label htmlFor="modal-break-reason" className="text-xs font-medium">
                Reason for Request <span className="text-destructive">*</span>
              </Label>
              <Textarea
                id="modal-break-reason"
                rows={3}
                placeholder="Explain the purpose of this break for HR review (e.g. Doctor appointment, bank visit, urgent family call)..."
                value={customReason}
                onChange={(e) => setCustomReason(e.target.value)}
                className="resize-none text-sm"
              />
            </div>
          </div>

          <DialogFooter className="gap-2 sm:gap-0">
            <Button
              type="button"
              variant="outline"
              onClick={() => setIsRequestModalOpen(false)}
            >
              Cancel
            </Button>
            <Button
              type="button"
              disabled={totalReqMinutes <= 0 || !customReason.trim() || busy === "request-personal"}
              onClick={handleSubmitPersonalizedRequest}
            >
              {busy === "request-personal" ? "Submitting…" : "Submit for HR Approval"}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </Card>
  );
}
