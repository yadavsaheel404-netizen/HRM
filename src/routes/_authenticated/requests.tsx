import { createFileRoute, useSearch } from "@tanstack/react-router";
import { useQuery, useQueryClient, useSuspenseQuery } from "@tanstack/react-query";
import { useEffect, useMemo, useRef, useState } from "react";
import { AlertTriangle, ArrowRight, CheckCircle2, Clock, Info, Loader2, UserCheck } from "lucide-react";
import { toast } from "sonner";
import { AppShell } from "@/components/app-shell";
import { errorToAccessScreen } from "@/components/access-denied";
import { actorQueryOptions, useActor } from "@/hooks/use-actor";
import { useNotificationFocus } from "@/hooks/use-notification-focus";
import {
  cancelRequest,
  decideRequest,
  listMyRequests,
  listRequestQueue,
  previewRequestRouting,
  requestApprovedWithdrawal,
  reviewWithdrawalRequest,
  submitRequest,
  withdrawApprovedRequest,
} from "@/lib/requests.functions";
import { matchesRequestQueueTab, type RequestQueueTab } from "@/lib/request-routing";
import {
  formatRequestDurationLabel,
  normalizeDurationType,
  normalizeHalfDaySession,
  type HalfDaySession,
  type RequestDurationType,
} from "@/lib/requests/half-day";
import { formatTimeHm12 } from "@/lib/shift/shift-policy";
import { REQUEST_STATUS_LABELS, REQUEST_TYPE_LABELS, optionsOf } from "@/lib/enums";
import { todayIso } from "@/lib/timezone";
import { PersonalizedBreakApprovalPanel } from "@/components/breaks/personalized-break-approval-panel";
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
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Tabs, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { Textarea } from "@/components/ui/textarea";

export const Route = createFileRoute("/_authenticated/requests")({
  head: () => ({
    meta: [
      { title: "Leave & WFH requests | The AI School HRM" },
      {
        name: "description",
        content:
          "Raise leave, work-from-home and attendance-correction requests and follow every approval decision.",
      },
      { property: "og:title", content: "Leave & WFH requests | The AI School HRM" },
      {
        property: "og:description",
        content: "Submit requests and track the lead and HR decisions on each one.",
      },
      { property: "og:type", content: "website" },
      { name: "twitter:card", content: "summary" },
    ],
  }),
  loader: ({ context }) => context.queryClient.ensureQueryData(actorQueryOptions),
  component: RequestsPage,
  errorComponent: ({ error }) => errorToAccessScreen(error),
});

const TYPE_OPTIONS = optionsOf(REQUEST_TYPE_LABELS);

type ApprovalRow = {
  id: string;
  tier: string;
  decision: string;
  approver_id: string | null;
  decided_at: string | null;
  note: string | null;
  approver?: { full_name?: string; role_label?: string | null } | null;
  decider?: { full_name?: string; role_label?: string | null } | null;
};

function stageTitle(tier: string): string {
  return tier === "lead" ? "Reporting Person" : "HR";
}

function decisionPhrase(tier: string, decision: string): string {
  const actorNoun = stageTitle(tier);
  if (decision === "approved") return `Approved as ${actorNoun}`;
  if (decision === "rejected") return `Rejected as ${actorNoun}`;
  return "Pending";
}

function formatApproverWithRole(
  person?: { full_name?: string; role_label?: string | null } | null,
  fallback = "Assigned Approver",
): string {
  const name = person?.full_name || fallback;
  return person?.role_label ? `${name} (${person.role_label})` : name;
}

function normalizeQueueTab(raw?: string): RequestQueueTab | null {
  if (!raw) return null;
  if (raw === "reporting" || raw === "reporting_mine") return "reporting_mine";
  if (raw === "hr" || raw === "hr_final") return "hr_final";
  if (raw === "withdrawal_reviews" || raw === "withdrawals") return "withdrawal_reviews";
  if (raw === "all") return "all";
  if (raw === "completed") return "completed";
  return null;
}

function requestBadgeVariant(
  status: string,
): "success" | "destructive" | "warning" | "neutral" {
  if (status === "approved") return "success";
  if (status === "rejected") return "destructive";
  if (status === "cancelled" || status === "withdrawn") return "neutral";
  return "warning";
}

function formatIst(iso: string | null): string {
  if (!iso) return "—";
  return `${new Date(iso).toLocaleString("en-IN", {
    timeZone: "Asia/Kolkata",
    dateStyle: "medium",
    timeStyle: "short",
  })} IST`;
}

function ApprovalTrail({ approvals }: { approvals: ApprovalRow[] }) {
  const ordered = [...approvals].sort((a, b) => (a.tier === "lead" ? -1 : b.tier === "lead" ? 1 : 0));
  const rejectedWithNote = ordered.find((a) => a.decision === "rejected" && a.note?.trim());

  return (
    <div className="space-y-2">
      <div className="flex flex-wrap items-center gap-1.5 text-xs">
        {ordered.map((a, index) => (
          <div key={a.id} className="flex items-center gap-1.5">
            {index > 0 ? <ArrowRight className="size-3.5 text-muted-foreground" /> : null}
            <Badge
              variant={
                a.decision === "approved"
                  ? "success"
                  : a.decision === "rejected"
                    ? "destructive"
                    : "warning"
              }
              className="font-normal"
            >
              {index + 1}. {stageTitle(a.tier)} ·{" "}
              {a.decision === "pending"
                ? `Awaiting ${formatApproverWithRole(a.approver, a.tier === "hr" ? "HR" : "Reporting Person")}`
                : `${decisionPhrase(a.tier, a.decision)} by ${a.decider?.full_name ?? "—"}`}
            </Badge>
          </div>
        ))}
      </div>

      <ul className="space-y-1 text-xs text-muted-foreground">
        {ordered.map((a) => (
          <li key={a.id}>
            <span className="font-medium text-foreground">
              {a.tier === "lead" ? "Stage 1 — Reporting Approval" : "Stage 2 — HR Final Approval"}:
            </span>{" "}
            {a.decision === "pending"
              ? `Awaiting ${formatApproverWithRole(a.approver, a.tier === "hr" ? "HR" : "Reporting Person")}`
              : `${decisionPhrase(a.tier, a.decision)} by ${a.decider?.full_name ?? "—"} on ${formatIst(a.decided_at)}`}
            {a.note ? ` · “${a.note}”` : ""}
          </li>
        ))}
      </ul>

      {rejectedWithNote ? (
        <div
          role="note"
          className="rounded-md border border-destructive/40 bg-destructive/10 px-3 py-2 text-xs text-destructive"
        >
          <span className="font-semibold">
            Rejection reason ({stageTitle(rejectedWithNote.tier)}):
          </span>{" "}
          {rejectedWithNote.note}
        </div>
      ) : null}
    </div>
  );
}

function RequestsPage() {
  const actor = useActor();
  const search = useSearch({ strict: false }) as {
    section?: string;
    requestId?: string;
    breakRequestId?: string;
    queue?: string;
  };
  const queryClient = useQueryClient();
  const canSubmit = actor.can("requests:submit:self");
  const { data: mine } = useSuspenseQuery({
    queryKey: ["my-requests"],
    queryFn: () => listMyRequests(),
  });
  const canViewQueue =
    actor.can("requests:approve:lead") ||
    actor.can("requests:approve:hr") ||
    actor.can("requests:read:team") ||
    actor.can("requests:read:all");
  const { data: queue } = useQuery({
    queryKey: ["request-queue"],
    queryFn: () => listRequestQueue(),
    enabled: canViewQueue,
  });

  useNotificationFocus(
    search.breakRequestId ||
      search.requestId ||
      (search.section ? `section-${search.section}` : null),
  );
  const today = todayIso();
  const [form, setForm] = useState<{
    requestType: string;
    durationType: RequestDurationType;
    halfDaySession: HalfDaySession;
    startDate: string;
    endDate: string;
    reason: string;
  }>({
    requestType: "leave",
    durationType: "full_day",
    halfDaySession: "first_half",
    startDate: today,
    endDate: today,
    reason: "",
  });

  const { data: routing } = useQuery({
    queryKey: ["request-routing", form.startDate],
    queryFn: () => previewRequestRouting({ data: { startDate: form.startDate } }),
    enabled: canSubmit,
  });

  const requestedQueueTab = normalizeQueueTab(search.queue);
  const [queueTab, setQueueTab] = useState<RequestQueueTab | null>(requestedQueueTab);
  const [typeFilter, setTypeFilter] = useState<string>("all");
  const [durationFilter, setDurationFilter] = useState<string>("all");
  const [sessionFilter, setSessionFilter] = useState<string>("all");
  const [statusFilter, setStatusFilter] = useState<string>("all");

  useEffect(() => {
    if (requestedQueueTab) setQueueTab(requestedQueueTab);
  }, [requestedQueueTab]);

  const queueCounts = useMemo(() => {
    const items = queue?.requests ?? [];
    return {
      reporting_mine: items.filter((r) =>
        matchesRequestQueueTab({
          tab: "reporting_mine",
          requestStatus: r.status,
          reportingAuth: r.reportingAuth,
          hrAuth: r.hrAuth,
        }),
      ).length,
      hr_final: items.filter((r) =>
        matchesRequestQueueTab({
          tab: "hr_final",
          requestStatus: r.status,
          reportingAuth: r.reportingAuth,
          hrAuth: r.hrAuth,
        }),
      ).length,
      withdrawal_reviews: items.filter((r) =>
        matchesRequestQueueTab({
          tab: "withdrawal_reviews",
          requestStatus: r.status,
          reportingAuth: r.reportingAuth,
          hrAuth: r.hrAuth,
          withdrawalStatus: r.withdrawal_status,
          canReviewWithdrawal: r.canReviewWithdrawal,
        }),
      ).length,
      all: items.length,
      completed: items.filter((r) =>
        matchesRequestQueueTab({
          tab: "completed",
          requestStatus: r.status,
          reportingAuth: r.reportingAuth,
          hrAuth: r.hrAuth,
          withdrawalStatus: r.withdrawal_status,
          canReviewWithdrawal: r.canReviewWithdrawal,
        }),
      ).length,
    };
  }, [queue]);

  const activeQueueTab: RequestQueueTab =
    queueTab ??
    (queueCounts.reporting_mine > 0
      ? "reporting_mine"
      : queueCounts.hr_final > 0
        ? "hr_final"
        : queueCounts.withdrawal_reviews > 0
          ? "withdrawal_reviews"
          : "all");

  const visibleQueueRequests = useMemo(
    () =>
      (queue?.requests ?? []).filter((r) => {
        if (
          !matchesRequestQueueTab({
            tab: activeQueueTab,
            requestStatus: r.status,
            reportingAuth: r.reportingAuth,
            hrAuth: r.hrAuth,
            withdrawalStatus: r.withdrawal_status,
            canReviewWithdrawal: r.canReviewWithdrawal,
          })
        ) {
          return false;
        }
        if (typeFilter !== "all" && r.request_type !== typeFilter) return false;
        const dur = normalizeDurationType((r as { duration_type?: string }).duration_type);
        const sess = normalizeHalfDaySession((r as { half_day_session?: string }).half_day_session);
        if (durationFilter !== "all" && dur !== durationFilter) return false;
        if (sessionFilter !== "all" && sess !== sessionFilter) return false;
        if (statusFilter !== "all" && r.status !== statusFilter) return false;
        return true;
      }),
    [queue, activeQueueTab, typeFilter, durationFilter, sessionFilter, statusFilter],
  );

  const [busy, setBusy] = useState(false);
  const [notes, setNotes] = useState<Record<string, string>>({});
  const [withdrawalReviewNotes, setWithdrawalReviewNotes] = useState<Record<string, string>>({});
  const [withdrawalFinalizedConfirmMap, setWithdrawalFinalizedConfirmMap] = useState<
    Record<string, boolean>
  >({});
  const [confirmCancel, setConfirmCancel] = useState<{
    id: string;
    label: string;
  } | null>(null);
  const [confirmWithdrawRequest, setConfirmWithdrawRequest] = useState<{
    id: string;
    label: string;
    attendanceSummary: string | null;
  } | null>(null);
  const [confirmWithdrawApproved, setConfirmWithdrawApproved] = useState<{
    id: string;
    label: string;
    personName?: string;
    requiresFinalizedOverride: boolean;
  } | null>(null);
  const [withdrawReason, setWithdrawReason] = useState("");
  const [withdrawError, setWithdrawError] = useState<string | null>(null);
  const [withdrawFinalizedConfirm, setWithdrawFinalizedConfirm] = useState(false);
  const withdrawSubmittingRef = useRef(false);
  const [confirmReject, setConfirmReject] = useState<{
    requestId: string;
    tier: "lead" | "hr";
    personName: string;
    label: string;
  } | null>(null);

  async function refresh() {
    await Promise.all([
      queryClient.invalidateQueries({ queryKey: ["my-requests"] }),
      queryClient.invalidateQueries({ queryKey: ["request-queue"] }),
      queryClient.invalidateQueries({ queryKey: ["my-notifications"] }),
    ]);
  }

  async function submit() {
    setBusy(true);
    try {
      const supportsHalfDay = form.requestType === "leave" || form.requestType === "wfh";
      const durationType: RequestDurationType = supportsHalfDay ? form.durationType : "full_day";
      const result = await submitRequest({
        data: {
          requestType: form.requestType,
          durationType,
          halfDaySession: durationType === "half_day" ? form.halfDaySession : null,
          startDate: form.startDate,
          endDate: durationType === "half_day" ? form.startDate : form.endDate,
          reason: form.reason,
        },
      });
      toast.success(`Request submitted. ${result.routingReason}`);
      setForm({ ...form, reason: "" });
      await refresh();
    } catch (error) {
      toast.error(error instanceof Error ? error.message : "Could not submit the request.");
    } finally {
      setBusy(false);
    }
  }

  async function handleCancel(requestId: string) {
    setBusy(true);
    try {
      await cancelRequest({ data: { requestId } });
      toast.success("Request withdrawn.");
      setConfirmCancel(null);
      await refresh();
    } catch (error) {
      toast.error(error instanceof Error ? error.message : "Could not cancel the request.");
    } finally {
      setBusy(false);
    }
  }

  async function handleRequestWithdrawal() {
    if (!confirmWithdrawRequest || withdrawSubmittingRef.current) return;
    withdrawSubmittingRef.current = true;
    setWithdrawError(null);
    setBusy(true);
    try {
      const res = await requestApprovedWithdrawal({
        data: {
          requestId: confirmWithdrawRequest.id,
          reason: withdrawReason,
        },
      });
      toast.success(
        res?.alreadyRequested
          ? "Withdrawal Requested — Awaiting HR Review."
          : "Withdrawal Requested — Awaiting HR Review.",
      );
      setConfirmWithdrawRequest(null);
      setWithdrawReason("");
      setWithdrawError(null);
      await refresh();
    } catch (error) {
      const msg =
        error instanceof Error ? error.message : "Could not submit the withdrawal request.";
      setWithdrawError(msg);
      toast.error(msg);
    } finally {
      withdrawSubmittingRef.current = false;
      setBusy(false);
    }
  }

  async function handleReviewWithdrawal(requestId: string, decision: "approved" | "rejected") {
    setBusy(true);
    try {
      await reviewWithdrawalRequest({
        data: {
          requestId,
          decision,
          note: withdrawalReviewNotes[requestId] ?? null,
          finalizedOverrideApproved: Boolean(withdrawalFinalizedConfirmMap[requestId]),
        },
      });
      toast.success(
        decision === "approved"
          ? "Withdrawal approved — request marked Withdrawn and attendance reconciled safely."
          : "Withdrawal request rejected — original approval remains intact.",
      );
      await refresh();
    } catch (error) {
      toast.error(error instanceof Error ? error.message : "Could not record withdrawal review.");
    } finally {
      setBusy(false);
    }
  }

  async function handleWithdrawApproved() {
    if (!confirmWithdrawApproved || withdrawSubmittingRef.current) return;
    withdrawSubmittingRef.current = true;
    setWithdrawError(null);
    setBusy(true);
    try {
      await withdrawApprovedRequest({
        data: {
          requestId: confirmWithdrawApproved.id,
          reason: withdrawReason,
          finalizedOverrideApproved: withdrawFinalizedConfirm,
        },
      });
      toast.success("Approved request withdrawn; prior approval and attendance history preserved.");
      setConfirmWithdrawApproved(null);
      setWithdrawReason("");
      setWithdrawError(null);
      setWithdrawFinalizedConfirm(false);
      await refresh();
    } catch (error) {
      const msg =
        error instanceof Error ? error.message : "Could not withdraw the approved request.";
      setWithdrawError(msg);
      toast.error(msg);
    } finally {
      withdrawSubmittingRef.current = false;
      setBusy(false);
    }
  }

  async function decide(
    requestId: string,
    tier: "lead" | "hr",
    decision: "approved" | "rejected",
  ) {
    setBusy(true);
    try {
      const result = await decideRequest({
        data: { requestId, tier, decision, note: notes[`${requestId}-${tier}`] ?? null },
      });
      toast.success(
        result.overall === "pending"
          ? `${stageTitle(tier)} approval recorded — still awaiting the other stage.`
          : `Request ${result.overall}.`,
      );
      setConfirmReject(null);
      await refresh();
    } catch (error) {
      toast.error(error instanceof Error ? error.message : "Could not record the decision.");
    } finally {
      setBusy(false);
    }
  }

  return (
    <AppShell
      title="Requests"
      description="Leave, work-from-home and attendance corrections — with the full decision history."
    >
      <div className={canSubmit ? "grid gap-6 lg:grid-cols-[minmax(0,1fr)_360px]" : "space-y-6"}>
        <div className="space-y-6">
          {canSubmit ? (
            <Card data-focus-id="section-mine">
              <CardHeader>
                <CardTitle className="text-base">My requests</CardTitle>
                <CardDescription>
                  Every decision is recorded with the approver and timestamp in IST.
                </CardDescription>
              </CardHeader>
              <CardContent className="space-y-3">
                {mine.length === 0 ? (
                  <p className="text-sm text-muted-foreground">You have not raised any requests.</p>
                ) : null}
                {mine.map((request) => {
                  const typeLabel =
                    (REQUEST_TYPE_LABELS as Record<string, string>)[request.request_type] ??
                    request.request_type;
                  const durLabel = formatRequestDurationLabel(
                    request.request_type,
                    (request as { duration_type?: string | null }).duration_type,
                    (request as { half_day_session?: string | null }).half_day_session,
                  );
                  const sessStart = (request as { session_start_time?: string | null }).session_start_time;
                  const sessEnd = (request as { session_end_time?: string | null }).session_end_time;
                  const sessionWindowText =
                    sessStart && sessEnd
                      ? `${formatTimeHm12(sessStart)} – ${formatTimeHm12(sessEnd)} IST`
                      : null;
                  return (
                    <div
                      key={request.id}
                      data-focus-id={request.id}
                      className="space-y-2.5 rounded-md border p-3 text-sm"
                    >
                      <div className="flex flex-wrap items-center justify-between gap-2">
                        <div className="flex flex-wrap items-center gap-2">
                          <p className="font-medium">
                            {typeLabel} ·{" "}
                            <span className="tabular-nums">
                              {request.start_date === request.end_date
                                ? request.start_date
                                : `${request.start_date} → ${request.end_date}`}
                            </span>
                          </p>
                          {(request.request_type === "leave" || request.request_type === "wfh") ? (
                            <Badge variant="outline" className="text-[11px] font-normal">
                              {durLabel}
                              {sessionWindowText ? ` · ${sessionWindowText}` : ""}
                            </Badge>
                          ) : null}
                        </div>
                        <div className="flex flex-wrap items-center gap-1.5">
                          {request.status === "approved" &&
                          request.withdrawal_status === "pending_hr_review" ? (
                            <Badge variant="warning">Withdrawal Requested — Awaiting HR Review</Badge>
                          ) : null}
                          <Badge variant={requestBadgeVariant(request.status)}>
                            {(REQUEST_STATUS_LABELS as Record<string, string>)[request.status] ??
                              request.status}
                          </Badge>
                        </div>
                      </div>
                      <p className="text-muted-foreground">{request.reason}</p>
                      <p className="text-xs text-muted-foreground">{request.routing_reason}</p>
                      <ApprovalTrail approvals={request.approvals as unknown as ApprovalRow[]} />
                      {request.status === "approved" &&
                      request.withdrawal_status === "pending_hr_review" ? (
                        <div className="rounded-md border border-amber-500/40 bg-amber-500/10 px-3 py-2 text-xs text-amber-900 dark:text-amber-200">
                          <span className="font-semibold">
                            Withdrawal Requested — Awaiting HR Review
                            {request.withdrawal_requested_at
                              ? ` (submitted ${formatIst(request.withdrawal_requested_at)})`
                              : ""}
                            :
                          </span>{" "}
                          {request.withdrawal_reason || "—"}
                        </div>
                      ) : null}
                      {request.status === "approved" &&
                      request.withdrawal_status === "rejected" ? (
                        <div className="rounded-md border border-destructive/40 bg-destructive/10 px-3 py-2 text-xs text-destructive">
                          <span className="font-semibold">
                            Withdrawal rejected
                            {request.withdrawalReviewedByName
                              ? ` by ${request.withdrawalReviewedByName}`
                              : ""}
                            {request.withdrawal_reviewed_at
                              ? ` on ${formatIst(request.withdrawal_reviewed_at)}`
                              : ""}:
                          </span>{" "}
                          {request.withdrawal_review_note || "—"}
                        </div>
                      ) : null}
                      {request.status === "withdrawn" &&
                      (request.withdrawal_reason || request.withdrawn_at) ? (
                        <div className="rounded-md border border-border bg-muted/40 px-3 py-2 text-xs text-muted-foreground">
                          <span className="font-semibold text-foreground">
                            Withdrawn{request.withdrawnByName ? ` by ${request.withdrawnByName}` : ""}
                            {request.withdrawn_at ? ` on ${formatIst(request.withdrawn_at)}` : ""}:
                          </span>{" "}
                          {request.withdrawal_reason || "—"}
                          {request.withdrawal_review_note ? (
                            <span className="mt-1 block">
                              HR review note: “{request.withdrawal_review_note}”
                            </span>
                          ) : null}
                        </div>
                      ) : null}
                      {request.status === "pending" ? (
                        <Button
                          size="sm"
                          variant="outline"
                          disabled={busy}
                          onClick={() =>
                            setConfirmCancel({
                              id: request.id,
                              label: `${typeLabel} (${request.start_date} → ${request.end_date})`,
                            })
                          }
                        >
                          Withdraw
                        </Button>
                      ) : request.status === "approved" && request.canRequestWithdrawal ? (
                        <Button
                          size="sm"
                          variant="outline"
                          disabled={busy}
                          onClick={() => {
                            setWithdrawReason("");
                            setWithdrawError(null);
                            setConfirmWithdrawRequest({
                              id: request.id,
                              label: `${durLabel} (${request.start_date === request.end_date ? request.start_date : `${request.start_date} → ${request.end_date}`})`,
                              attendanceSummary: request.attendanceImpactSummary ?? null,
                            });
                          }}
                        >
                          {request.withdrawal_status === "rejected"
                            ? "Re-submit Withdrawal"
                            : "Request Withdrawal"}
                        </Button>
                      ) : null}
                    </div>
                  );
                })}
              </CardContent>
            </Card>
          ) : null}

          {/* HR Personalized Break Approval Queue */}
          <PersonalizedBreakApprovalPanel focusBreakRequestId={search.breakRequestId} />

          {canViewQueue ? (
            <Card data-focus-id="section-approvals">
              <CardHeader className="space-y-3">
                <div>
                  <CardTitle className="text-base">
                    {actor.can("requests:approve:lead") ||
                    actor.can("requests:approve:hr") ||
                    queueCounts.reporting_mine > 0
                      ? "HR & Reporting Approval Queue"
                      : "Organisation requests (read-only)"}
                  </CardTitle>
                  <CardDescription>
                    Stage 1 (Reporting Approval) completes first, followed by Stage 2 (HR Final Approval). Each stage decision is recorded independently.
                  </CardDescription>
                </div>

                <Tabs
                  value={activeQueueTab}
                  onValueChange={(v) => setQueueTab(v as RequestQueueTab)}
                >
                  <TabsList className="flex h-auto flex-wrap justify-start gap-1">
                    <TabsTrigger value="reporting_mine" className="text-xs">
                      Reporting Approvals Assigned to Me ({queueCounts.reporting_mine})
                    </TabsTrigger>
                    <TabsTrigger value="hr_final" className="text-xs">
                      Final HR Approvals ({queueCounts.hr_final})
                    </TabsTrigger>
                    <TabsTrigger value="withdrawal_reviews" className="text-xs">
                      Withdrawal Requests ({queueCounts.withdrawal_reviews})
                    </TabsTrigger>
                    <TabsTrigger value="all" className="text-xs">
                      All Authorized Requests ({queueCounts.all})
                    </TabsTrigger>
                    <TabsTrigger value="completed" className="text-xs">
                      Completed ({queueCounts.completed})
                    </TabsTrigger>
                  </TabsList>
                </Tabs>

                <div className="grid grid-cols-2 gap-2 pt-1 sm:grid-cols-4">
                  <select
                    aria-label="Filter by Request Type"
                    className="h-8 rounded-md border border-input bg-background px-2.5 text-xs"
                    value={typeFilter}
                    onChange={(e) => setTypeFilter(e.target.value)}
                  >
                    <option value="all">All Types</option>
                    <option value="leave">Leave</option>
                    <option value="wfh">Work From Home</option>
                    <option value="attendance_correction">Correction</option>
                  </select>
                  <select
                    aria-label="Filter by Duration"
                    className="h-8 rounded-md border border-input bg-background px-2.5 text-xs"
                    value={durationFilter}
                    onChange={(e) => {
                      const val = e.target.value;
                      setDurationFilter(val);
                      if (val === "full_day") setSessionFilter("all");
                    }}
                  >
                    <option value="all">Full &amp; Half Day</option>
                    <option value="full_day">Full Day</option>
                    <option value="half_day">Half Day</option>
                  </select>
                  <select
                    aria-label="Filter by Session"
                    className="h-8 rounded-md border border-input bg-background px-2.5 text-xs"
                    value={sessionFilter}
                    onChange={(e) => setSessionFilter(e.target.value)}
                    disabled={durationFilter === "full_day"}
                  >
                    <option value="all">All Sessions</option>
                    <option value="first_half">First Half</option>
                    <option value="second_half">Second Half</option>
                  </select>
                  <select
                    aria-label="Filter by Status"
                    className="h-8 rounded-md border border-input bg-background px-2.5 text-xs"
                    value={statusFilter}
                    onChange={(e) => setStatusFilter(e.target.value)}
                  >
                    <option value="all">All Statuses</option>
                    <option value="pending">Pending</option>
                    <option value="approved">Approved</option>
                    <option value="rejected">Rejected</option>
                    <option value="cancelled">Cancelled</option>
                    <option value="withdrawn">Withdrawn</option>
                  </select>
                </div>
              </CardHeader>
              <CardContent className="space-y-4">
                {visibleQueueRequests.length === 0 ? (
                  <p className="text-sm text-muted-foreground">
                    No requests match the selected queue filter.
                  </p>
                ) : null}
                {visibleQueueRequests.map((request) => {
                  const approvals = request.approvals as unknown as ApprovalRow[];
                  const stage1 = approvals.find((a) => a.tier === "lead");
                  const stage2 = approvals.find((a) => a.tier === "hr");
                  const person = request.profiles as { full_name?: string } | null;
                  const typeLabel =
                    (REQUEST_TYPE_LABELS as Record<string, string>)[request.request_type] ??
                    request.request_type;
                  const durLabel = formatRequestDurationLabel(
                    request.request_type,
                    (request as { duration_type?: string | null }).duration_type,
                    (request as { half_day_session?: string | null }).half_day_session,
                  );
                  const sessStart = (request as { session_start_time?: string | null }).session_start_time;
                  const sessEnd = (request as { session_end_time?: string | null }).session_end_time;
                  const sessionWindowText =
                    sessStart && sessEnd
                      ? `${formatTimeHm12(sessStart)} – ${formatTimeHm12(sessEnd)} IST`
                      : null;

                  return (
                    <div
                      key={request.id}
                      data-focus-id={request.id}
                      className="space-y-3 rounded-lg border p-3.5 text-sm"
                    >
                      <div className="flex flex-wrap items-center justify-between gap-2">
                        <div>
                          <div className="flex flex-wrap items-center gap-2">
                            <p className="font-medium">
                              {person?.full_name ?? "Employee"} · {typeLabel} ·{" "}
                              <span className="tabular-nums">
                                {request.start_date === request.end_date
                                  ? request.start_date
                                  : `${request.start_date} → ${request.end_date}`}
                              </span>
                            </p>
                            {(request.request_type === "leave" || request.request_type === "wfh") ? (
                              <Badge variant="outline" className="text-[11px] font-normal">
                                {durLabel}
                                {sessionWindowText ? ` · ${sessionWindowText}` : ""}
                              </Badge>
                            ) : null}
                          </div>
                          <p className="mt-0.5 text-xs text-muted-foreground">{request.reason}</p>
                        </div>
                        <div className="flex flex-wrap items-center gap-1.5">
                          {request.status === "approved" &&
                          request.withdrawal_status === "pending_hr_review" ? (
                            <Badge variant="warning">Withdrawal Requested — Awaiting HR Review</Badge>
                          ) : null}
                          <Badge variant={requestBadgeVariant(request.status)}>
                            {(REQUEST_STATUS_LABELS as Record<string, string>)[request.status] ??
                              request.status}
                          </Badge>
                        </div>
                      </div>

                      {request.isDualStageOwner && request.status === "pending" ? (
                        <div className="flex items-start gap-2 rounded-md border border-border bg-muted/40 px-3 py-2 text-xs text-foreground">
                          <Info className="mt-0.5 size-3.5 shrink-0 text-primary" />
                          <span>
                            You are responsible for both reporting and HR approval. Complete each stage separately.
                          </span>
                        </div>
                      ) : null}

                      {request.isLegacyOutOfOrder ? (
                        <div className="flex items-start gap-2 rounded-md border border-amber-500/40 bg-amber-500/10 px-3 py-2 text-xs text-amber-900 dark:text-amber-200">
                          <AlertTriangle className="mt-0.5 size-3.5 shrink-0" />
                          <span>
                            HR final approval was recorded earlier while Reporting Approval remained pending. Complete Stage 1 (Reporting Approval) to finalize this request without altering earlier timestamps.
                          </span>
                        </div>
                      ) : null}

                      <div className="grid gap-3 md:grid-cols-2">
                        {stage1 ? (
                          <div className="space-y-2.5 rounded-md border border-border/80 bg-muted/20 p-3">
                            <div className="flex flex-wrap items-center justify-between gap-2">
                              <span className="text-[11px] font-semibold uppercase tracking-wider text-muted-foreground">
                                1. Reporting Approval
                              </span>
                              <Badge
                                variant={
                                  stage1.decision === "approved"
                                    ? "success"
                                    : stage1.decision === "rejected"
                                      ? "destructive"
                                      : "warning"
                                }
                              >
                                {decisionPhrase("lead", stage1.decision)}
                              </Badge>
                            </div>

                            <div className="space-y-1 text-xs">
                              <p className="flex items-center gap-1.5 text-muted-foreground">
                                <UserCheck className="size-3.5 shrink-0" />
                                <span>
                                  Assigned to:{" "}
                                  <strong className="font-medium text-foreground">
                                    {formatApproverWithRole(stage1.approver, "Reporting Person")}
                                  </strong>
                                </span>
                              </p>
                              {stage1.decision !== "pending" ? (
                                <p className="text-muted-foreground">
                                  {decisionPhrase("lead", stage1.decision)} by{" "}
                                  <span className="font-medium text-foreground">
                                    {stage1.decider?.full_name ?? "—"}
                                  </span>{" "}
                                  on {formatIst(stage1.decided_at)}
                                  {stage1.note ? ` · “${stage1.note}”` : ""}
                                </p>
                              ) : null}
                            </div>

                            {request.reportingAuth.canAct ? (
                              <div className="space-y-2 border-t border-border/60 pt-2">
                                {request.reportingAuth.isEscalation ? (
                                  <Badge variant="info" className="text-[10px]">
                                    Escalation authority
                                  </Badge>
                                ) : null}
                                <Label
                                  htmlFor={`req-note-${request.id}-lead`}
                                  className="text-xs text-muted-foreground"
                                >
                                  Reporting Approval note
                                </Label>
                                <Input
                                  id={`req-note-${request.id}-lead`}
                                  placeholder="Optional comment (recommended if rejecting)"
                                  value={notes[`${request.id}-lead`] ?? ""}
                                  onChange={(e) =>
                                    setNotes({
                                      ...notes,
                                      [`${request.id}-lead`]: e.target.value,
                                    })
                                  }
                                />
                                <div className="flex flex-wrap gap-2">
                                  <Button
                                    size="sm"
                                    disabled={busy}
                                    onClick={() => decide(request.id, "lead", "approved")}
                                  >
                                    Approve as Reporting Person
                                  </Button>
                                  <Button
                                    size="sm"
                                    variant="destructive"
                                    disabled={busy}
                                    onClick={() =>
                                      setConfirmReject({
                                        requestId: request.id,
                                        tier: "lead",
                                        personName: person?.full_name ?? "this employee",
                                        label: `${typeLabel} (${request.start_date} → ${request.end_date})`,
                                      })
                                    }
                                  >
                                    Reject as Reporting Person
                                  </Button>
                                </div>
                              </div>
                            ) : stage1.decision === "pending" && request.reportingAuth.reason ? (
                              <p className="flex items-center gap-1.5 text-[11px] text-muted-foreground">
                                <Clock className="size-3 shrink-0" />
                                {request.reportingAuth.reason}
                              </p>
                            ) : null}
                          </div>
                        ) : null}

                        {stage2 ? (
                          <div className="space-y-2.5 rounded-md border border-border/80 bg-muted/20 p-3">
                            <div className="flex flex-wrap items-center justify-between gap-2">
                              <span className="text-[11px] font-semibold uppercase tracking-wider text-muted-foreground">
                                {stage1 ? "2. HR Final Approval" : "1. HR Final Approval"}
                              </span>
                              <Badge
                                variant={
                                  stage2.decision === "approved"
                                    ? "success"
                                    : stage2.decision === "rejected"
                                      ? "destructive"
                                      : "warning"
                                }
                              >
                                {decisionPhrase("hr", stage2.decision)}
                              </Badge>
                            </div>

                            <div className="space-y-1 text-xs">
                              <p className="flex items-center gap-1.5 text-muted-foreground">
                                <CheckCircle2 className="size-3.5 shrink-0" />
                                <span>
                                  Assigned to:{" "}
                                  <strong className="font-medium text-foreground">
                                    {stage2.approver
                                      ? formatApproverWithRole(stage2.approver, "HR")
                                      : "Authorized HR Approver"}
                                  </strong>
                                </span>
                              </p>
                              {stage2.decision !== "pending" ? (
                                <p className="text-muted-foreground">
                                  {decisionPhrase("hr", stage2.decision)} by{" "}
                                  <span className="font-medium text-foreground">
                                    {stage2.decider?.full_name ?? "—"}
                                  </span>{" "}
                                  on {formatIst(stage2.decided_at)}
                                  {stage2.note ? ` · “${stage2.note}”` : ""}
                                </p>
                              ) : null}
                            </div>

                            {request.hrAuth.canAct ? (
                              <div className="space-y-2 border-t border-border/60 pt-2">
                                <Label
                                  htmlFor={`req-note-${request.id}-hr`}
                                  className="text-xs text-muted-foreground"
                                >
                                  HR Final Approval note
                                </Label>
                                <Input
                                  id={`req-note-${request.id}-hr`}
                                  placeholder="Optional HR comment (recommended if rejecting)"
                                  value={notes[`${request.id}-hr`] ?? ""}
                                  onChange={(e) =>
                                    setNotes({
                                      ...notes,
                                      [`${request.id}-hr`]: e.target.value,
                                    })
                                  }
                                />
                                <div className="flex flex-wrap gap-2">
                                  <Button
                                    size="sm"
                                    disabled={busy}
                                    onClick={() => decide(request.id, "hr", "approved")}
                                  >
                                    Approve as HR
                                  </Button>
                                  <Button
                                    size="sm"
                                    variant="destructive"
                                    disabled={busy}
                                    onClick={() =>
                                      setConfirmReject({
                                        requestId: request.id,
                                        tier: "hr",
                                        personName: person?.full_name ?? "this employee",
                                        label: `${typeLabel} (${request.start_date} → ${request.end_date})`,
                                      })
                                    }
                                  >
                                    Reject as HR
                                  </Button>
                                </div>
                              </div>
                            ) : stage2.decision === "pending" && request.hrAuth.reason ? (
                              <p className="flex items-center gap-1.5 rounded bg-muted/50 px-2 py-1.5 text-[11px] text-muted-foreground">
                                <Clock className="size-3 shrink-0" />
                                {request.hrAuth.reason}
                              </p>
                            ) : null}
                          </div>
                        ) : null}
                      </div>
                      {request.status === "approved" &&
                      request.withdrawal_status === "pending_hr_review" ? (
                        <div className="space-y-2.5 rounded-md border border-amber-500/40 bg-amber-500/10 p-3 text-xs">
                          <div className="flex flex-wrap items-center justify-between gap-2">
                            <span className="font-semibold text-amber-900 dark:text-amber-200">
                              HR Withdrawal Review Required
                            </span>
                            <span className="text-muted-foreground">
                              Requested {formatIst(request.withdrawal_requested_at)}
                            </span>
                          </div>
                          <p className="text-foreground">
                            <span className="font-medium">Employee reason:</span>{" "}
                            {request.withdrawal_reason || "—"}
                          </p>
                          {request.attendanceImpactSummary ? (
                            <p className="text-muted-foreground">
                              <span className="font-medium text-foreground">Attendance record check:</span>{" "}
                              {request.attendanceImpactSummary}
                            </p>
                          ) : null}
                          {request.canReviewWithdrawal ? (
                            <div className="space-y-2 border-t border-amber-500/30 pt-2">
                              <Input
                                placeholder="Review note (optional to approve, min 6 chars required to reject)"
                                value={withdrawalReviewNotes[request.id] ?? ""}
                                onChange={(e) =>
                                  setWithdrawalReviewNotes({
                                    ...withdrawalReviewNotes,
                                    [request.id]: e.target.value,
                                  })
                                }
                              />
                              {request.requiresFinalizedOverride ? (
                                <label className="flex cursor-pointer items-start gap-2 text-[11px] text-amber-900 dark:text-amber-200">
                                  <input
                                    type="checkbox"
                                    className="mt-0.5 size-4 accent-primary"
                                    checked={Boolean(withdrawalFinalizedConfirmMap[request.id])}
                                    onChange={(e) =>
                                      setWithdrawalFinalizedConfirmMap({
                                        ...withdrawalFinalizedConfirmMap,
                                        [request.id]: e.target.checked,
                                      })
                                    }
                                  />
                                  <span>
                                    Confirm Super Admin finalized-cycle adjustment before approving.
                                  </span>
                                </label>
                              ) : null}
                              <div className="flex flex-wrap gap-2">
                                <Button
                                  size="sm"
                                  disabled={
                                    busy ||
                                    (Boolean(request.requiresFinalizedOverride) &&
                                      !withdrawalFinalizedConfirmMap[request.id])
                                  }
                                  onClick={() => void handleReviewWithdrawal(request.id, "approved")}
                                >
                                  Approve Withdrawal
                                </Button>
                                <Button
                                  size="sm"
                                  variant="destructive"
                                  disabled={
                                    busy || (withdrawalReviewNotes[request.id] ?? "").trim().length < 6
                                  }
                                  onClick={() => void handleReviewWithdrawal(request.id, "rejected")}
                                >
                                  Reject Withdrawal
                                </Button>
                              </div>
                            </div>
                          ) : request.reviewWithdrawalDenyReason ? (
                            <p className="text-[11px] text-muted-foreground">
                              {request.reviewWithdrawalDenyReason}
                            </p>
                          ) : null}
                        </div>
                      ) : null}
                      {request.status === "withdrawn" && (request.withdrawal_reason || request.withdrawn_at) ? (
                        <div className="rounded-md border border-border bg-muted/40 px-3 py-2 text-xs text-muted-foreground">
                          <span className="font-semibold text-foreground">
                            Withdrawn{request.withdrawnByName ? ` by ${request.withdrawnByName}` : ""}
                            {request.withdrawn_at ? ` on ${formatIst(request.withdrawn_at)}` : ""}:
                          </span>{" "}
                          {request.withdrawal_reason || "—"}
                          {request.withdrawal_review_note ? (
                            <span className="mt-1 block">
                              HR review note: “{request.withdrawal_review_note}”
                            </span>
                          ) : null}
                        </div>
                      ) : null}
                      {request.status === "approved" &&
                      request.canDirectWithdraw &&
                      request.withdrawal_status !== "pending_hr_review" ? (
                        <div className="flex flex-wrap items-center justify-end gap-2 border-t border-border/60 pt-2">
                          <Button
                            size="sm"
                            variant="outline"
                            disabled={busy}
                            onClick={() => {
                              setWithdrawReason("");
                              setWithdrawError(null);
                              setWithdrawFinalizedConfirm(false);
                              setConfirmWithdrawApproved({
                                id: request.id,
                                personName: person?.full_name ?? "Employee",
                                label: `${durLabel} (${request.start_date === request.end_date ? request.start_date : `${request.start_date} → ${request.end_date}`})`,
                                requiresFinalizedOverride: Boolean(request.requiresFinalizedOverride),
                              });
                            }}
                          >
                            Withdraw approved request (HR)
                          </Button>
                        </div>
                      ) : null}
                    </div>
                  );
                })}
              </CardContent>
            </Card>
          ) : null}
        </div>

        {canSubmit ? (
          <Card className="h-fit">
            <CardHeader>
              <CardTitle className="text-base">New request</CardTitle>
              <CardDescription>
                Staff requests go to the reporting lead and HR; lead requests go to HR only.
              </CardDescription>
            </CardHeader>
            <CardContent className="space-y-3">
              {routing?.blocked ? (
                <p
                  role="alert"
                  className="rounded-md border border-destructive/40 bg-destructive/10 p-3 text-xs text-destructive"
                >
                  {routing.blockedReason}
                </p>
              ) : routing ? (
                <p className="rounded-md border bg-muted/40 p-3 text-xs text-muted-foreground">
                  Approval path:{" "}
                  <span className="font-medium text-foreground">
                    {routing.leadName
                      ? `1. ${routing.leadName} (Reporting Person${routing.leadRoleLabel ? ` · ${routing.leadRoleLabel}` : ""}) → 2. HR Final Approval`
                      : "1. HR Final Approval"}
                  </span>
                </p>
              ) : null}

              <div className="space-y-1.5">
                <Label htmlFor="request-type">Type</Label>
                <select
                  id="request-type"
                  className="h-9 w-full rounded-md border border-input bg-background px-3 text-sm"
                  value={form.requestType}
                  onChange={(e) => {
                    const nextType = e.target.value;
                    setForm((prev) => ({
                      ...prev,
                      requestType: nextType,
                      durationType:
                        nextType === "leave" || nextType === "wfh"
                          ? prev.durationType
                          : "full_day",
                    }));
                  }}
                >
                  {TYPE_OPTIONS.map((o) => (
                    <option key={o.value} value={o.value}>
                      {o.label}
                    </option>
                  ))}
                </select>
              </div>

              {(form.requestType === "leave" || form.requestType === "wfh") && (
                <div className="space-y-2">
                  <Label>Duration</Label>
                  <div className="grid grid-cols-2 gap-2">
                    <Button
                      type="button"
                      size="sm"
                      variant={form.durationType === "full_day" ? "default" : "outline"}
                      onClick={() =>
                        setForm((prev) => ({ ...prev, durationType: "full_day" }))
                      }
                    >
                      Full Day
                    </Button>
                    <Button
                      type="button"
                      size="sm"
                      variant={form.durationType === "half_day" ? "default" : "outline"}
                      onClick={() =>
                        setForm((prev) => ({
                          ...prev,
                          durationType: "half_day",
                          endDate: prev.startDate,
                        }))
                      }
                    >
                      Half Day
                    </Button>
                  </div>
                </div>
              )}

              {(form.requestType === "leave" || form.requestType === "wfh") &&
              form.durationType === "half_day" ? (
                <>
                  <div className="space-y-1.5">
                    <Label htmlFor="start-date">Date</Label>
                    <Input
                      id="start-date"
                      type="date"
                      value={form.startDate}
                      onChange={(e) =>
                        setForm((prev) => ({
                          ...prev,
                          startDate: e.target.value,
                          endDate: e.target.value,
                        }))
                      }
                    />
                  </div>

                  <div className="space-y-2">
                    <Label>Half-Day Session (from org shift policy)</Label>
                    <div className="grid grid-cols-1 gap-2">
                      <button
                        type="button"
                        onClick={() =>
                          setForm((prev) => ({ ...prev, halfDaySession: "first_half" }))
                        }
                        className={`rounded-md border px-3 py-2 text-left text-xs transition-colors ${
                          form.halfDaySession === "first_half"
                            ? "border-primary bg-primary/10 text-foreground"
                            : "border-input bg-background text-muted-foreground hover:bg-muted/40"
                        }`}
                      >
                        <p className="font-semibold text-foreground">First Half</p>
                        <p className="tabular-nums text-[11px] text-muted-foreground">
                          {routing?.halfDayWindows?.firstHalf.label ?? "Loading shift window…"}
                        </p>
                      </button>
                      <button
                        type="button"
                        onClick={() =>
                          setForm((prev) => ({ ...prev, halfDaySession: "second_half" }))
                        }
                        className={`rounded-md border px-3 py-2 text-left text-xs transition-colors ${
                          form.halfDaySession === "second_half"
                            ? "border-primary bg-primary/10 text-foreground"
                            : "border-input bg-background text-muted-foreground hover:bg-muted/40"
                        }`}
                      >
                        <p className="font-semibold text-foreground">Second Half</p>
                        <p className="tabular-nums text-[11px] text-muted-foreground">
                          {routing?.halfDayWindows?.secondHalf.label ?? "Loading shift window…"}
                        </p>
                      </button>
                    </div>
                    {routing?.halfDayWindows?.dividerBreak ? (
                      <p className="text-[11px] text-muted-foreground">
                        Split around {routing.halfDayWindows.dividerBreak.name} (
                        {formatTimeHm12(routing.halfDayWindows.dividerBreak.startTime)} –{" "}
                        {formatTimeHm12(routing.halfDayWindows.dividerBreak.endTime)} IST).
                      </p>
                    ) : null}
                  </div>
                </>
              ) : (
                <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
                  <div className="space-y-1.5">
                    <Label htmlFor="start-date">From</Label>
                    <Input
                      id="start-date"
                      type="date"
                      value={form.startDate}
                      onChange={(e) => setForm({ ...form, startDate: e.target.value })}
                    />
                  </div>
                  <div className="space-y-1.5">
                    <Label htmlFor="end-date">To</Label>
                    <Input
                      id="end-date"
                      type="date"
                      value={form.endDate}
                      onChange={(e) => setForm({ ...form, endDate: e.target.value })}
                    />
                  </div>
                </div>
              )}
              <div className="space-y-1.5">
                <Label htmlFor="reason">Reason</Label>
                <Textarea
                  id="reason"
                  rows={4}
                  value={form.reason}
                  onChange={(e) => setForm({ ...form, reason: e.target.value })}
                  placeholder="Why do you need this?"
                />
              </div>
              <Button
                className="w-full"
                disabled={busy || !form.reason.trim() || routing?.blocked === true}
                onClick={submit}
              >
                {busy ? "Submitting…" : "Submit request"}
              </Button>
            </CardContent>
          </Card>
        ) : null}
      </div>

      <AlertDialog
        open={Boolean(confirmCancel)}
        onOpenChange={(o) => !o && setConfirmCancel(null)}
      >
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>Withdraw pending request?</AlertDialogTitle>
            <AlertDialogDescription>
              This will withdraw your{" "}
              <span className="font-medium text-foreground">{confirmCancel?.label}</span> request
              and remove it from the active approval queue.
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel disabled={busy}>Keep request</AlertDialogCancel>
            <AlertDialogAction
              disabled={busy}
              onClick={(e) => {
                e.preventDefault();
                if (confirmCancel) void handleCancel(confirmCancel.id);
              }}
            >
              {busy ? "Withdrawing…" : "Withdraw request"}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>

      <AlertDialog
        open={Boolean(confirmWithdrawRequest)}
        onOpenChange={(o) => {
          if (!o && !busy) {
            setConfirmWithdrawRequest(null);
            setWithdrawReason("");
            setWithdrawError(null);
          }
        }}
      >
        <AlertDialogContent className="max-h-[90dvh] overflow-y-auto">
          <AlertDialogHeader>
            <AlertDialogTitle>Request withdrawal of approved request?</AlertDialogTitle>
            <AlertDialogDescription>
              Submitting a withdrawal request for{" "}
              <span className="font-medium text-foreground">{confirmWithdrawRequest?.label}</span>{" "}
              routes it to <span className="font-medium text-foreground">HR Review</span>. Existing
              approval decisions and any recorded attendance check-in/out history remain preserved.
            </AlertDialogDescription>
          </AlertDialogHeader>
          <div className="space-y-3 py-1">
            {confirmWithdrawRequest?.attendanceSummary ? (
              <p className="rounded-md border bg-muted/40 px-3 py-2 text-xs text-muted-foreground">
                <span className="font-medium text-foreground">Attendance snapshot:</span>{" "}
                {confirmWithdrawRequest.attendanceSummary}
              </p>
            ) : null}
            {withdrawError ? (
              <div
                role="alert"
                className="rounded-md border border-destructive/40 bg-destructive/10 px-3 py-2 text-xs text-destructive break-words"
              >
                {withdrawError}
              </div>
            ) : null}
            <div className="space-y-1.5">
              <Label htmlFor="request-withdrawal-reason">Reason for withdrawal (required)</Label>
              <Textarea
                id="request-withdrawal-reason"
                rows={3}
                disabled={busy}
                value={withdrawReason}
                onChange={(e) => {
                  setWithdrawReason(e.target.value);
                  if (withdrawError) setWithdrawError(null);
                }}
                placeholder="Explain why you want to withdraw this approved request (minimum 6 characters)"
              />
            </div>
          </div>
          <AlertDialogFooter>
            <AlertDialogCancel disabled={busy}>Cancel</AlertDialogCancel>
            <AlertDialogAction
              disabled={busy || withdrawReason.trim().length < 6}
              onClick={(e) => {
                e.preventDefault();
                void handleRequestWithdrawal();
              }}
            >
              {busy ? (
                <>
                  <Loader2 className="mr-1.5 size-3.5 animate-spin" />
                  Submitting…
                </>
              ) : (
                "Submit withdrawal request"
              )}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>

      <AlertDialog
        open={Boolean(confirmWithdrawApproved)}
        onOpenChange={(o) => {
          if (!o && !busy) {
            setConfirmWithdrawApproved(null);
            setWithdrawReason("");
            setWithdrawError(null);
            setWithdrawFinalizedConfirm(false);
          }
        }}
      >
        <AlertDialogContent className="max-h-[90dvh] overflow-y-auto">
          <AlertDialogHeader>
            <AlertDialogTitle>Withdraw approved request?</AlertDialogTitle>
            <AlertDialogDescription>
              This will mark{" "}
              {confirmWithdrawApproved?.personName ? (
                <>
                  <span className="font-medium text-foreground">
                    {confirmWithdrawApproved.personName}
                  </span>
                  &apos;s{" "}
                </>
              ) : (
                "your "
              )}
              <span className="font-medium text-foreground">{confirmWithdrawApproved?.label}</span>{" "}
              request as <span className="font-medium text-foreground">Withdrawn</span> while
              preserving all prior approval decisions and any recorded check-in/check-out timestamps.
            </AlertDialogDescription>
          </AlertDialogHeader>
          <div className="space-y-3 py-1">
            {withdrawError ? (
              <div
                role="alert"
                className="rounded-md border border-destructive/40 bg-destructive/10 px-3 py-2 text-xs text-destructive break-words"
              >
                {withdrawError}
              </div>
            ) : null}
            <div className="space-y-1.5">
              <Label htmlFor="approved-withdraw-reason">Withdrawal reason (required)</Label>
              <Textarea
                id="approved-withdraw-reason"
                rows={3}
                disabled={busy}
                value={withdrawReason}
                onChange={(e) => {
                  setWithdrawReason(e.target.value);
                  if (withdrawError) setWithdrawError(null);
                }}
                placeholder="Explain why this approved request is being withdrawn (minimum 6 characters)"
              />
            </div>
            {confirmWithdrawApproved?.requiresFinalizedOverride ? (
              <label
                htmlFor="withdraw-finalized-override"
                className="flex cursor-pointer items-start gap-2 rounded-md border border-amber-500/40 bg-amber-500/10 p-2.5 text-xs text-amber-900 dark:text-amber-200"
              >
                <input
                  id="withdraw-finalized-override"
                  type="checkbox"
                  className="mt-0.5 size-4 accent-primary"
                  checked={withdrawFinalizedConfirm}
                  onChange={(e) => setWithdrawFinalizedConfirm(e.target.checked)}
                />
                <span>
                  This date belongs to a finalized 27th–26th attendance cycle. Confirm Super Admin
                  finalized-cycle override before withdrawing.
                </span>
              </label>
            ) : null}
          </div>
          <AlertDialogFooter>
            <AlertDialogCancel disabled={busy}>Keep approved</AlertDialogCancel>
            <AlertDialogAction
              disabled={
                busy ||
                withdrawReason.trim().length < 6 ||
                (Boolean(confirmWithdrawApproved?.requiresFinalizedOverride) &&
                  !withdrawFinalizedConfirm)
              }
              onClick={(e) => {
                e.preventDefault();
                void handleWithdrawApproved();
              }}
            >
              {busy ? "Withdrawing…" : "Withdraw approved request"}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>

      <AlertDialog
        open={Boolean(confirmReject)}
        onOpenChange={(o) => !o && setConfirmReject(null)}
      >
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>
              Reject request as {confirmReject ? stageTitle(confirmReject.tier) : ""}?
            </AlertDialogTitle>
            <AlertDialogDescription>
              You are rejecting{" "}
              <span className="font-medium text-foreground">{confirmReject?.personName}</span>&apos;s{" "}
              <span className="font-medium text-foreground">{confirmReject?.label}</span> request.
              Rejecting at either tier immediately marks the overall request as rejected and notifies
              the employee.
              {confirmReject &&
              !(notes[`${confirmReject.requestId}-${confirmReject.tier}`] ?? "").trim() ? (
                <span className="mt-2 block font-medium text-warning">
                  Note: You haven&apos;t entered a rejection reason yet. Adding a note helps the
                  employee understand why.
                </span>
              ) : null}
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel disabled={busy}>Cancel</AlertDialogCancel>
            <AlertDialogAction
              disabled={busy}
              className="bg-destructive text-destructive-foreground hover:bg-destructive/90"
              onClick={(e) => {
                e.preventDefault();
                if (confirmReject) {
                  void decide(confirmReject.requestId, confirmReject.tier, "rejected");
                }
              }}
            >
              {busy ? "Rejecting…" : "Reject request"}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </AppShell>
  );
}
