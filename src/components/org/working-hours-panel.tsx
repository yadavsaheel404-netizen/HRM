import { useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { AlertTriangle, Clock, History, Pencil, RotateCcw, ShieldCheck } from "lucide-react";
import { toast } from "sonner";
import {
  getShiftPolicyWorkspace,
  previewShiftPolicyChange,
  restorePreviousShiftPolicy,
  saveShiftPolicy,
} from "@/lib/shift-policy.functions";
import { formatTimeHm12, type ShiftPolicy } from "@/lib/shift/shift-policy";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Textarea } from "@/components/ui/textarea";

type Preview = Awaited<ReturnType<typeof previewShiftPolicyChange>>;

const fmtDate = (iso: string | null | undefined) => {
  if (!iso) return "Open-ended";
  if (iso <= "2000-01-01") return "Standing policy";
  const [y, m, d] = iso.split("-").map(Number) as [number, number, number];
  return new Date(Date.UTC(y, m - 1, d)).toLocaleDateString("en-IN", {
    day: "2-digit",
    month: "short",
    year: "numeric",
    timeZone: "UTC",
  });
};

/** Invalidates every surface that renders schedule-derived values so the browser updates live. */
function useRefreshScheduleViews() {
  const qc = useQueryClient();
  return () =>
    Promise.all([
      qc.invalidateQueries({ queryKey: ["shift-policy"] }),
      qc.invalidateQueries({ queryKey: ["oversight"] }),
      qc.invalidateQueries({ queryKey: ["my-day"] }),
      qc.invalidateQueries({ queryKey: ["company-calendar"] }),
      qc.invalidateQueries({ queryKey: ["attendance-cycle-summary"] }),
      qc.invalidateQueries({ queryKey: ["audit-log"] }),
    ]);
}

export function WorkingHoursPanel() {
  const refreshViews = useRefreshScheduleViews();
  const { data, isLoading } = useQuery({
    queryKey: ["shift-policy"],
    queryFn: () => getShiftPolicyWorkspace(),
    staleTime: 15_000,
  });

  const [editOpen, setEditOpen] = useState(false);
  const [historyOpen, setHistoryOpen] = useState(false);
  const [restoreFrom, setRestoreFrom] = useState<ShiftPolicy | null>(null);
  const [start, setStart] = useState("09:30");
  const [end, setEnd] = useState("18:00");
  const [from, setFrom] = useState("");
  const [until, setUntil] = useState("");
  const [reason, setReason] = useState("");
  const [confirm, setConfirm] = useState(false);
  const [preview, setPreview] = useState<Preview | null>(null);
  const [busy, setBusy] = useState<"preview" | "save" | null>(null);

  const canManage = data?.canManage === true;
  const canManageEmployeeShifts = data?.canManageEmployeeShifts === true;

  function openEdit(source?: ShiftPolicy) {
    if (source?.scope === "employee" && !canManageEmployeeShifts) {
      toast.error("Only Super Admin may modify employee-specific shift schedules.");
      return;
    }
    setRestoreFrom(source ?? null);
    setStart(source?.shiftStart ?? data?.current.shiftStart ?? "09:30");
    setEnd(source?.shiftEnd ?? data?.current.shiftEnd ?? "18:00");
    setFrom(data?.today ?? "");
    setUntil("");
    setReason(source ? `Restore schedule of version ${source.version}` : "");
    setConfirm(false);
    setPreview(null);
    setHistoryOpen(false);
    setEditOpen(true);
  }

  const targetScope = restoreFrom?.scope === "employee" ? ("employee" as const) : ("organization" as const);
  const input = {
    shiftStart: start,
    shiftEnd: end,
    effectiveFrom: from,
    effectiveUntil: until || null,
    reason,
    scope: targetScope,
    userId: targetScope === "employee" ? (restoreFrom?.userId ?? null) : null,
    confirmRetroactive: confirm,
  };
  const touch = <T,>(setter: (v: T) => void) => (v: T) => {
    setter(v);
    setPreview(null);
    setConfirm(false);
  };

  async function runPreview() {
    setBusy("preview");
    try {
      const res = await previewShiftPolicyChange({ data: input });
      setPreview(res);
      if (!res.ok) toast.error(res.errors.join(" "));
    } catch (e) {
      toast.error(e instanceof Error ? e.message : "Could not build the impact preview.");
    } finally {
      setBusy(null);
    }
  }

  async function runSave() {
    setBusy("save");
    try {
      if (restoreFrom) {
        await restorePreviousShiftPolicy({
          data: { policyId: restoreFrom.id, effectiveFrom: from, reason, confirmRetroactive: confirm },
        });
      } else {
        await saveShiftPolicy({ data: input });
      }
      toast.success("Working hours saved. Attendance views are re-deriving now.");
      setEditOpen(false);
      await refreshViews();
    } catch (e) {
      toast.error(e instanceof Error ? e.message : "Could not save working hours.");
    } finally {
      setBusy(null);
    }
  }

  const ok = preview && preview.ok ? preview : null;
  const needsConfirm = ok?.requiresConfirmation === true;
  const canSave =
    !!ok &&
    !ok.blockedByFinalizedCycle &&
    ok.schemaReady &&
    reason.trim().length >= 3 &&
    (!needsConfirm || confirm) &&
    busy === null;

  return (
    <section
      aria-label="Organization working hours"
      className="rounded-lg border border-border/80 bg-muted/20 p-3.5"
    >
      <div className="flex flex-col gap-3 sm:flex-row sm:items-start sm:justify-between">
        <div className="min-w-0">
          <h3 className="flex items-center gap-2 text-xs font-semibold uppercase tracking-wider text-foreground">
            <Clock className="size-3.5 text-primary" />
            Organization Working Hours
          </h3>
          {isLoading || !data ? (
            <p className="mt-2 text-xs text-muted-foreground">Loading schedule…</p>
          ) : (
            <dl className="mt-2 grid grid-cols-2 gap-x-6 gap-y-2 text-xs sm:grid-cols-4">
              <div>
                <dt className="text-muted-foreground">Reporting time</dt>
                <dd className="text-sm font-semibold tabular-nums text-foreground">{data.current.startLabel}</dd>
              </div>
              <div>
                <dt className="text-muted-foreground">Shift end</dt>
                <dd className="text-sm font-semibold tabular-nums text-foreground">{data.current.endLabel}</dd>
              </div>
              <div>
                <dt className="text-muted-foreground">Effective from</dt>
                <dd className="text-sm font-semibold text-foreground">{fmtDate(data.current.effectiveFrom)}</dd>
              </div>
              <div>
                <dt className="text-muted-foreground">Applies to</dt>
                <dd className="text-sm font-semibold text-foreground">Organization-wide</dd>
              </div>
            </dl>
          )}
          {data && data.mine.source === "employee" ? (
            <p className="mt-2 text-[11px] text-muted-foreground">
              Your own schedule is an approved exception: {data.mine.rangeLabel}.
            </p>
          ) : null}
          {data && data.upcoming.length > 0 ? (
            <p className="mt-2 text-[11px] text-muted-foreground">
              Upcoming:{" "}
              {data.upcoming
                .map((u) => `${formatTimeHm12(u.shiftStart)}–${formatTimeHm12(u.shiftEnd)} from ${fmtDate(u.effectiveFrom)}`)
                .join("; ")}
            </p>
          ) : null}
          {data && !data.schemaReady ? (
            <p className="mt-2 flex items-start gap-1.5 text-[11px] text-amber-700 dark:text-amber-300">
              <AlertTriangle className="mt-0.5 size-3 shrink-0" />
              Working-hours storage migration is pending approval; the baseline 10:00 AM – 6:00 PM schedule applies until it is applied.
            </p>
          ) : null}
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <Badge variant={canManage ? "outline" : "neutral"} className="gap-1 text-[11px]">
            <ShieldCheck className="size-3" />
            {canManage ? "HR / Admin Editable" : "Read-Only"}
          </Badge>
          {canManage ? (
            <>
              <Button size="sm" onClick={() => openEdit()} disabled={!data}>
                <Pencil className="mr-1.5 size-3.5" /> Edit Timings
              </Button>
              <Button size="sm" variant="outline" onClick={() => setHistoryOpen(true)} disabled={!data}>
                <History className="mr-1.5 size-3.5" /> View History
              </Button>
            </>
          ) : null}
        </div>
      </div>

      {/* Edit / restore dialog */}
      <Dialog open={editOpen} onOpenChange={setEditOpen}>
        <DialogContent className="max-h-[90vh] overflow-y-auto sm:max-w-xl">
          <DialogHeader>
            <DialogTitle>{restoreFrom ? "Restore previous policy" : "Edit working hours"}</DialogTitle>
            <DialogDescription>
              Creates a new effective-dated version. Earlier dates keep the timing that applied to them; stored check-in
              times are never changed.
            </DialogDescription>
          </DialogHeader>

          <div className="space-y-4 text-sm">
            <div className="grid grid-cols-2 gap-3">
              <div className="space-y-1.5">
                <Label htmlFor="wh-start">Reporting / shift start</Label>
                <Input id="wh-start" type="time" value={start} onChange={(e) => touch(setStart)(e.target.value)} disabled={!!restoreFrom} />
              </div>
              <div className="space-y-1.5">
                <Label htmlFor="wh-end">Shift end</Label>
                <Input id="wh-end" type="time" value={end} onChange={(e) => touch(setEnd)(e.target.value)} disabled={!!restoreFrom} />
              </div>
              <div className="space-y-1.5">
                <Label htmlFor="wh-from">Effective from</Label>
                <Input id="wh-from" type="date" value={from} onChange={(e) => touch(setFrom)(e.target.value)} />
              </div>
              <div className="space-y-1.5">
                <Label htmlFor="wh-until">Effective until (optional)</Label>
                <Input id="wh-until" type="date" value={until} onChange={(e) => touch(setUntil)(e.target.value)} disabled={!!restoreFrom} />
              </div>
              <div className="space-y-1.5">
                <Label>Applies to</Label>
                <p className="flex h-9 items-center rounded-md border bg-muted/40 px-3 text-xs">
                  {targetScope === "employee" ? "Employee-specific override" : "Entire Organization"}
                </p>
              </div>
              <div className="space-y-1.5">
                <Label>Policy status</Label>
                <p className="flex h-9 items-center rounded-md border bg-muted/40 px-3 text-xs">Active on save</p>
              </div>
            </div>
            <div className="space-y-1.5">
              <Label htmlFor="wh-reason">Reason for change</Label>
              <Textarea id="wh-reason" rows={2} value={reason} onChange={(e) => touch(setReason)(e.target.value)} placeholder="e.g. Reporting time moved to 9:30 AM per management notice" />
            </div>

            <div className="flex items-center gap-2">
              <Button variant="secondary" size="sm" onClick={runPreview} disabled={busy !== null || !from || reason.trim().length < 3}>
                {busy === "preview" ? "Calculating…" : "Preview impact"}
              </Button>
              <span className="text-[11px] text-muted-foreground">Required before saving. Nothing is written by the preview.</span>
            </div>

            {preview && !preview.ok ? (
              <div className="rounded-md border border-destructive/40 bg-destructive/10 p-3 text-xs text-destructive">
                {preview.errors.join(" ")}
              </div>
            ) : null}

            {ok ? (
              <div className="space-y-3 rounded-md border bg-muted/20 p-3 text-xs">
                <div className="grid grid-cols-2 gap-3">
                  <div>
                    <p className="text-muted-foreground">Previous policy</p>
                    <p className="font-semibold">{ok.previous.rangeLabel}</p>
                  </div>
                  <div>
                    <p className="text-muted-foreground">New policy</p>
                    <p className="font-semibold">{ok.next.rangeLabel}</p>
                  </div>
                </div>
                {ok.isRetroactive ? (
                  <>
                    <ul className="grid grid-cols-2 gap-x-4 gap-y-1">
                      <li>Affected employees: <strong>{ok.impact.affectedEmployees}</strong></li>
                      <li>On Time → Late: <strong>{ok.impact.onTimeToLate}</strong></li>
                      <li>Late → On Time: <strong>{ok.impact.lateToOnTime}</strong></li>
                      <li>Late minutes changed: <strong>{ok.impact.lateMinutesChanged}</strong></li>
                      <li>Existing attendance corrections: <strong>{ok.impact.withApprovedCorrection}</strong></li>
                      <li>Leave / holiday / off days skipped: <strong>{ok.impact.skippedExceptions}</strong></li>
                      <li>Annotation entries to review: <strong>{ok.slotImpact.needsReview}</strong></li>
                      <li>Finalized payroll cycles: <strong>{ok.finalizedCycles.length === 0 ? "None affected" : ok.finalizedCycles.join(", ")}</strong></li>
                    </ul>
                    {ok.impact.changes.length > 0 ? (
                      <div className="max-h-32 overflow-y-auto rounded border bg-background">
                        <table className="w-full text-[11px]">
                          <tbody>
                            {ok.impact.changes.slice(0, 50).map((c) => (
                              <tr key={`${c.userId}-${c.workDate}`} className="border-b last:border-0">
                                <td className="px-2 py-1">{c.name ?? c.userId.slice(0, 8)}</td>
                                <td className="px-2 py-1 tabular-nums">{c.workDate}</td>
                                <td className="px-2 py-1">
                                  {c.before.status === "late" ? `Late ${c.before.lateMinutes}m` : "On Time"} →{" "}
                                  <strong>{c.after.status === "late" ? `Late ${c.after.lateMinutes}m` : "On Time"}</strong>
                                </td>
                              </tr>
                            ))}
                          </tbody>
                        </table>
                      </div>
                    ) : null}
                    <p className="text-muted-foreground">
                      Derived arrival status is recalculated for the affected dates. Actual check-in/out times, approved
                      leave, corrections and submitted hourly logs are preserved.
                    </p>
                  </>
                ) : (
                  <p className="text-muted-foreground">Future-dated change — no existing attendance is affected.</p>
                )}
                {ok.blockedByFinalizedCycle ? (
                  <p className="flex items-start gap-1.5 text-destructive">
                    <AlertTriangle className="mt-0.5 size-3.5 shrink-0" />
                    This range reaches a finalized payroll cycle. Choose a later effective date or reopen the cycle first.
                  </p>
                ) : null}
                {needsConfirm && !ok.blockedByFinalizedCycle ? (
                  <label className="flex cursor-pointer items-start gap-2">
                    <Checkbox checked={confirm} onCheckedChange={(v) => setConfirm(v === true)} className="mt-0.5" />
                    <span>
                      I confirm this retroactive change should re-derive arrival status for the employees listed above.
                    </span>
                  </label>
                ) : null}
              </div>
            ) : null}

            <div className="flex justify-end gap-2">
              <Button variant="outline" onClick={() => setEditOpen(false)}>Cancel</Button>
              <Button onClick={runSave} disabled={!canSave}>
                {busy === "save" ? "Saving…" : "Save Working Hours"}
              </Button>
            </div>
          </div>
        </DialogContent>
      </Dialog>

      {/* History dialog */}
      <Dialog open={historyOpen} onOpenChange={setHistoryOpen}>
        <DialogContent className="max-h-[90vh] overflow-y-auto sm:max-w-3xl">
          <DialogHeader>
            <DialogTitle>Timing history</DialogTitle>
            <DialogDescription>Every version is retained for audit and accurate historical reporting.</DialogDescription>
          </DialogHeader>
          <div className="overflow-x-auto rounded-md border">
            <table className="w-full text-xs">
              <thead className="bg-muted/50 text-left text-muted-foreground">
                <tr>
                  <th className="px-2 py-2">Ver.</th>
                  <th className="px-2 py-2">Scope</th>
                  <th className="px-2 py-2">Timing</th>
                  <th className="px-2 py-2">Effective</th>
                  <th className="px-2 py-2">Previous</th>
                  <th className="px-2 py-2">Reason / by</th>
                  <th className="px-2 py-2">Status</th>
                  <th className="px-2 py-2" />
                </tr>
              </thead>
              <tbody>
                {(data?.history ?? []).map((p) => {
                  const canRestoreRow =
                    (p.scope === "organization" && canManage) ||
                    (p.scope === "employee" && canManageEmployeeShifts);
                  return (
                    <tr key={p.id} className="border-t align-top">
                      <td className="px-2 py-2 tabular-nums">v{p.version}</td>
                      <td className="px-2 py-2 whitespace-nowrap">
                        {p.scope === "employee" ? (
                          <div className="space-y-0.5">
                            <Badge variant="outline">Employee override</Badge>
                            {p.employeeName ? (
                              <p className="text-[11px] text-muted-foreground">{p.employeeName}</p>
                            ) : null}
                          </div>
                        ) : (
                          <span>Organization</span>
                        )}
                      </td>
                      <td className="px-2 py-2 whitespace-nowrap">
                        {formatTimeHm12(p.shiftStart)} – {formatTimeHm12(p.shiftEnd)}
                      </td>
                      <td className="px-2 py-2 whitespace-nowrap">
                        {fmtDate(p.effectiveFrom)} → {fmtDate(p.effectiveUntil)}
                      </td>
                      <td className="px-2 py-2 whitespace-nowrap">
                        {p.previousShiftStart && p.previousShiftEnd
                          ? `${formatTimeHm12(p.previousShiftStart)} – ${formatTimeHm12(p.previousShiftEnd)}`
                          : "—"}
                      </td>
                      <td className="px-2 py-2">
                        <p>{p.reason ?? "—"}</p>
                        <p className="text-muted-foreground">
                          {p.createdByName ?? "System"} · {p.createdAt ? new Date(p.createdAt).toLocaleString("en-IN", { timeZone: "Asia/Kolkata" }) : "baseline"}
                        </p>
                      </td>
                      <td className="px-2 py-2">
                        <Badge variant={p.status === "active" ? "outline" : "neutral"}>{p.status}</Badge>
                      </td>
                      <td className="px-2 py-2">
                        {canRestoreRow ? (
                          <Button size="sm" variant="ghost" onClick={() => openEdit(p)}>
                            <RotateCcw className="mr-1 size-3" /> Restore
                          </Button>
                        ) : null}
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        </DialogContent>
      </Dialog>
    </section>
  );
}
