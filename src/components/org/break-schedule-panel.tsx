import { useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import {
  AlertTriangle,
  Bell,
  Clock,
  Coffee,
  History,
  Pencil,
  Plus,
  ShieldCheck,
  Trash2,
} from "lucide-react";
import { toast } from "sonner";
import {
  deleteBreakPolicy,
  getBreakPolicyWorkspace,
  previewBreakPolicyChange,
  saveBreakPolicy,
  toggleBreakPolicyEnabled,
  type BreakPolicySaveInput,
} from "@/lib/break-policy.functions";
import {
  BREAK_POLICY_CATEGORY_LABELS,
  SCHEDULED_BREAK_CATEGORIES,
  type BreakPolicy,
  type BreakPolicyCategory,
} from "@/lib/breaks/break-policy";
import { formatTimeHm12, parseTimeToMinutes } from "@/lib/shift/shift-policy";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Textarea } from "@/components/ui/textarea";

type PreviewResult = Awaited<ReturnType<typeof previewBreakPolicyChange>>;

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

function useRefreshBreakViews() {
  const qc = useQueryClient();
  return () =>
    Promise.all([
      qc.invalidateQueries({ queryKey: ["break-policy-workspace"] }),
      qc.invalidateQueries({ queryKey: ["my-day"] }),
      qc.invalidateQueries({ queryKey: ["current-active-break"] }),
      qc.invalidateQueries({ queryKey: ["oversight"] }),
      qc.invalidateQueries({ queryKey: ["audit-log"] }),
    ]);
}

export function BreakSchedulePanel() {
  const refreshViews = useRefreshBreakViews();
  const { data, isLoading } = useQuery({
    queryKey: ["break-policy-workspace"],
    queryFn: () => getBreakPolicyWorkspace(),
    staleTime: 15_000,
  });

  const [editOpen, setEditOpen] = useState(false);
  const [historyOpen, setHistoryOpen] = useState(false);
  const [deleteTarget, setDeleteTarget] = useState<BreakPolicy | null>(null);
  const [editingSeriesId, setEditingSeriesId] = useState<string | null>(null);

  const [name, setName] = useState("");
  const [category, setCategory] = useState<BreakPolicyCategory>("short_break");
  const [startTime, setStartTime] = useState("13:30");
  const [endTime, setEndTime] = useState("14:30");
  const [effectiveFrom, setEffectiveFrom] = useState("");
  const [effectiveUntil, setEffectiveUntil] = useState("");
  const [enabled, setEnabled] = useState(true);
  const [autoStart, setAutoStart] = useState(true);
  const [manualReturnConfirmation, setManualReturnConfirmation] = useState(true);
  const [alertEnabled, setAlertEnabled] = useState(true);
  const [alertRepeatSeconds, setAlertRepeatSeconds] = useState(30);
  const [reason, setReason] = useState("");
  const [notes, setNotes] = useState("");
  const [confirmSameDay, setConfirmSameDay] = useState(false);
  const [preview, setPreview] = useState<PreviewResult | null>(null);
  const [deletePreview, setDeletePreview] = useState<PreviewResult | null>(null);
  const [deleteEffectiveFrom, setDeleteEffectiveFrom] = useState("");
  const [deleteReason, setDeleteReason] = useState("");
  const [deleteConfirm, setDeleteConfirm] = useState(false);
  const [busy, setBusy] = useState<"preview" | "save" | "toggle" | "delete" | null>(null);

  const canManage = data?.canManage === true;
  const schemaReady = data?.schemaReady === true;
  const activeBreaksToday = data?.activeBreaksToday ?? [];
  const activePolicies = data?.activePolicies ?? [];
  const history = data?.history ?? [];

  let computedDuration = 0;
  try {
    computedDuration = Math.max(0, parseTimeToMinutes(endTime) - parseTimeToMinutes(startTime));
  } catch {
    computedDuration = 0;
  }

  function buildProposal(): BreakPolicySaveInput {
    return {
      seriesId: editingSeriesId,
      scope: "organization",
      name,
      category,
      startTime,
      endTime,
      effectiveFrom: effectiveFrom || data?.today || "",
      effectiveUntil: effectiveUntil || null,
      enabled,
      autoStart,
      manualReturnConfirmation,
      alertEnabled,
      alertRepeatSeconds,
      reason: reason.trim() || null,
      notes: notes.trim() || null,
      confirmSameDay,
    };
  }

  function openCreate() {
    setEditingSeriesId(null);
    setName("");
    setCategory("short_break");
    setStartTime("16:00");
    setEndTime("16:15");
    setEffectiveFrom(data?.today ?? "");
    setEffectiveUntil("");
    setEnabled(true);
    setAutoStart(true);
    setManualReturnConfirmation(true);
    setAlertEnabled(true);
    setAlertRepeatSeconds(30);
    setReason("");
    setNotes("");
    setConfirmSameDay(false);
    setPreview(null);
    setEditOpen(true);
  }

  function openEdit(policy: BreakPolicy) {
    setEditingSeriesId(policy.seriesId);
    setName(policy.name);
    setCategory(policy.category);
    setStartTime(policy.startTime);
    setEndTime(policy.endTime);
    setEffectiveFrom(data?.today ?? policy.effectiveFrom);
    setEffectiveUntil(policy.effectiveUntil ?? "");
    setEnabled(policy.enabled);
    setAutoStart(policy.autoStart);
    setManualReturnConfirmation(policy.manualReturnConfirmation);
    setAlertEnabled(policy.alertEnabled);
    setAlertRepeatSeconds(policy.alertRepeatSeconds);
    setReason("");
    setNotes(policy.notes ?? "");
    setConfirmSameDay(false);
    setPreview(null);
    setEditOpen(true);
  }

  async function runPreview() {
    setBusy("preview");
    try {
      const res = await previewBreakPolicyChange({
        data: { mode: "upsert", proposal: buildProposal() },
      });
      setPreview(res);
      setConfirmSameDay(false);
      if (!res.ok && res.errors.length > 0) {
        toast.error(res.errors[0]);
      }
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Could not preview break policy change.");
    } finally {
      setBusy(null);
    }
  }

  async function handleSave() {
    if (!preview || !preview.ok) {
      await runPreview();
      return;
    }
    if (preview.impact?.requiresConfirmation && !confirmSameDay) {
      toast.error("Confirm the same-day schedule change checkbox before applying.");
      return;
    }
    setBusy("save");
    try {
      await saveBreakPolicy({ data: buildProposal() });
      toast.success(
        editingSeriesId
          ? `Updated "${name.trim()}" break policy.`
          : `Added "${name.trim()}" break policy.`,
      );
      setEditOpen(false);
      await refreshViews();
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Could not save break policy.");
    } finally {
      setBusy(null);
    }
  }

  async function handleToggle(policy: BreakPolicy) {
    setBusy("toggle");
    try {
      const nextEnabled = !policy.enabled;
      await toggleBreakPolicyEnabled({
        data: {
          seriesId: policy.seriesId,
          enabled: nextEnabled,
          ...(data?.today ? { effectiveFrom: data.today } : {}),
          confirmSameDay: true,
        },
      });
      toast.success(`${policy.name} ${nextEnabled ? "enabled" : "disabled"}.`);
      await refreshViews();
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Could not toggle break status.");
    } finally {
      setBusy(null);
    }
  }

  async function openDelete(policy: BreakPolicy) {
    setDeleteTarget(policy);
    setDeleteEffectiveFrom(data?.today ?? "");
    setDeleteReason("");
    setDeleteConfirm(false);
    setDeletePreview(null);
    try {
      const res = await previewBreakPolicyChange({
        data: {
          mode: "delete",
          seriesId: policy.seriesId,
          ...(data?.today ? { effectiveFrom: data.today } : {}),
        },
      });
      setDeletePreview(res);
    } catch {
      setDeletePreview(null);
    }
  }

  async function handleConfirmDelete() {
    if (!deleteTarget) return;
    if (deletePreview?.impact?.requiresConfirmation && !deleteConfirm) {
      toast.error("Confirm the same-day removal checkbox before removing.");
      return;
    }
    setBusy("delete");
    try {
      const eff = deleteEffectiveFrom || data?.today;
      const trimmedReason = deleteReason.trim();
      await deleteBreakPolicy({
        data: {
          seriesId: deleteTarget.seriesId,
          ...(eff ? { effectiveFrom: eff } : {}),
          ...(trimmedReason ? { reason: trimmedReason } : {}),
          confirmSameDay: true,
        },
      });
      toast.success(`Removed "${deleteTarget.name}" from upcoming schedules. Historical logs preserved.`);
      setDeleteTarget(null);
      await refreshViews();
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Could not remove break policy.");
    } finally {
      setBusy(null);
    }
  }

  return (
    <div className="rounded-lg border border-border/80 bg-muted/20 p-4 space-y-3">
      <div className="flex flex-col gap-3 lg:flex-row lg:items-center lg:justify-between">
        <div className="space-y-1">
          <div className="flex flex-wrap items-center gap-2">
            <Coffee className="size-4 text-primary" />
            <span className="text-xs font-semibold uppercase tracking-wider text-muted-foreground">
              Scheduled Organizational Breaks
            </span>
            <Badge variant={canManage ? "outline" : "neutral"} className="gap-1 text-[10px]">
              <ShieldCheck className="size-3" />
              {canManage ? "HR / Admin Editable" : "Read-Only"}
            </Badge>
            {data?.activeShift && (
              <Badge variant="outline" className="text-[10px] tabular-nums">
                Shift: {data.activeShift.rangeLabel} IST
              </Badge>
            )}
          </div>

          {isLoading ? (
            <p className="text-xs text-muted-foreground">Loading break schedule…</p>
          ) : activeBreaksToday.length === 0 ? (
            <div className="flex flex-wrap items-center gap-2 text-xs">
              <Badge variant="outline" className="border-amber-500/40 bg-amber-500/10 text-amber-800 dark:text-amber-300">
                0 Scheduled Breaks Active Today
              </Badge>
              <span className="text-muted-foreground">
                No scheduled break cards or automatic timers run today. Employee{" "}
                <strong className="text-foreground">Personalized Break</strong> requests remain available.
              </span>
            </div>
          ) : (
            <div className="flex flex-wrap items-center gap-2">
              {activeBreaksToday.map((b) => (
                <Badge key={b.id} variant="outline" className="text-xs font-medium bg-background">
                  {b.name}: {formatTimeHm12(b.startTime)} – {formatTimeHm12(b.endTime)} ({b.durationMinutes}m)
                </Badge>
              ))}
              <span className="text-[11px] text-muted-foreground">
                · Plus HR-approved Personalized Breaks
              </span>
            </div>
          )}
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <Button
            type="button"
            size="sm"
            variant="outline"
            onClick={() => setHistoryOpen(true)}
            disabled={history.length === 0}
          >
            <History className="mr-1.5 size-3.5" />
            History ({history.length})
          </Button>
          {canManage && (
            <Button
              type="button"
              size="sm"
              onClick={openCreate}
              disabled={!schemaReady}
              title={
                schemaReady
                  ? "Add a scheduled organizational break"
                  : "Apply dynamic break policies migration to enable editing"
              }
            >
              <Plus className="mr-1.5 size-3.5" />
              Add Break
            </Button>
          )}
        </div>
      </div>

      {!schemaReady && !isLoading && (
        <div className="flex items-start gap-2 rounded-md border border-amber-500/40 bg-amber-500/10 px-3 py-2 text-xs text-amber-900 dark:text-amber-200">
          <AlertTriangle className="mt-0.5 size-4 shrink-0" />
          <span>
            Staging migration{" "}
            <code className="font-mono text-[11px]">
              20261201130000_effective_dated_break_policies.sql
            </code>{" "}
            is pending approval. Showing baseline schedule (Lunch 1:30–2:30 PM &amp; Short Break 4:45–5:00 PM) until applied.
          </span>
        </div>
      )}

      {/* Configured Active/Upcoming Break Policies List */}
      {activePolicies.length > 0 && (
        <div className="divide-y divide-border/70 rounded-md border border-border/70 bg-background">
          {activePolicies.map((policy) => (
            <div
              key={policy.id}
              className="flex flex-col gap-2 px-3 py-2.5 text-xs sm:flex-row sm:items-center sm:justify-between"
            >
              <div className="space-y-0.5">
                <div className="flex flex-wrap items-center gap-2">
                  <span className="font-semibold text-foreground">{policy.name}</span>
                  <Badge variant="outline" className="text-[10px]">
                    {BREAK_POLICY_CATEGORY_LABELS[policy.category]}
                  </Badge>
                  <Badge
                    variant={policy.enabled ? "outline" : "neutral"}
                    className={
                      policy.enabled
                        ? "border-emerald-500/40 bg-emerald-500/10 text-emerald-700 dark:text-emerald-300 text-[10px]"
                        : "text-[10px]"
                    }
                  >
                    {policy.enabled ? "Enabled" : "Disabled"}
                  </Badge>
                  {policy.effectiveFrom > (data?.today ?? "") && (
                    <Badge variant="outline" className="border-sky-500/40 text-sky-700 text-[10px]">
                      Starts {fmtDate(policy.effectiveFrom)}
                    </Badge>
                  )}
                </div>
                <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-[11px] text-muted-foreground">
                  <span className="inline-flex items-center gap-1 font-medium text-foreground">
                    <Clock className="size-3" />
                    {formatTimeHm12(policy.startTime)} – {formatTimeHm12(policy.endTime)} IST ({policy.durationMinutes}m)
                  </span>
                  <span>Effective: {fmtDate(policy.effectiveFrom)}</span>
                  <span>
                    {policy.autoStart ? "Auto-starts" : "Manual start"} ·{" "}
                    {policy.alertEnabled ? `Overtime sound (${policy.alertRepeatSeconds}s)` : "Silent overtime"}
                  </span>
                </div>
              </div>

              {canManage && schemaReady && (
                <div className="flex flex-wrap items-center gap-1.5 shrink-0">
                  <Button
                    type="button"
                    size="sm"
                    variant="outline"
                    className="h-7 px-2.5 text-[11px]"
                    disabled={busy === "toggle"}
                    onClick={() => void handleToggle(policy)}
                  >
                    {policy.enabled ? "Disable" : "Enable"}
                  </Button>
                  <Button
                    type="button"
                    size="sm"
                    variant="outline"
                    className="h-7 px-2.5 text-[11px]"
                    onClick={() => openEdit(policy)}
                  >
                    <Pencil className="mr-1 size-3" />
                    Edit
                  </Button>
                  <Button
                    type="button"
                    size="sm"
                    variant="outline"
                    className="h-7 px-2 text-[11px] text-destructive hover:text-destructive"
                    onClick={() => void openDelete(policy)}
                  >
                    <Trash2 className="mr-1 size-3" />
                    Remove
                  </Button>
                </div>
              )}
            </div>
          ))}
        </div>
      )}

      {/* Create / Edit Modal */}
      <Dialog open={editOpen} onOpenChange={setEditOpen}>
        <DialogContent className="max-h-[90vh] overflow-y-auto sm:max-w-lg">
          <DialogHeader>
            <DialogTitle className="flex items-center gap-2 text-base">
              <Coffee className="size-4 text-primary" />
              {editingSeriesId ? "Edit Scheduled Break" : "Add Scheduled Break"}
            </DialogTitle>
            <DialogDescription className="text-xs">
              Configure dynamic organization break windows. Past break logs remain untouched; changes take effect from the selected date forward.
            </DialogDescription>
          </DialogHeader>

          <div className="space-y-4 py-1 text-xs">
            <div className="grid gap-3 sm:grid-cols-2">
              <div className="space-y-1">
                <Label htmlFor="bp-name" className="text-xs">Break Name</Label>
                <Input
                  id="bp-name"
                  placeholder="e.g. Afternoon Tea Break"
                  value={name}
                  onChange={(e) => {
                    setName(e.target.value);
                    setPreview(null);
                  }}
                />
              </div>
              <div className="space-y-1">
                <Label htmlFor="bp-category" className="text-xs">Category</Label>
                <select
                  id="bp-category"
                  className="h-9 w-full rounded-md border border-input bg-background px-2.5 text-xs"
                  value={category}
                  onChange={(e) => {
                    setCategory(e.target.value as BreakPolicyCategory);
                    setPreview(null);
                  }}
                >
                  {SCHEDULED_BREAK_CATEGORIES.map((cat) => (
                    <option key={cat} value={cat}>
                      {BREAK_POLICY_CATEGORY_LABELS[cat]}
                    </option>
                  ))}
                </select>
              </div>
            </div>

            <div className="grid gap-3 sm:grid-cols-3">
              <div className="space-y-1">
                <Label htmlFor="bp-start" className="text-xs">Start Time (IST)</Label>
                <Input
                  id="bp-start"
                  type="time"
                  value={startTime}
                  onChange={(e) => {
                    setStartTime(e.target.value);
                    setPreview(null);
                  }}
                />
              </div>
              <div className="space-y-1">
                <Label htmlFor="bp-end" className="text-xs">End Time (IST)</Label>
                <Input
                  id="bp-end"
                  type="time"
                  value={endTime}
                  onChange={(e) => {
                    setEndTime(e.target.value);
                    setPreview(null);
                  }}
                />
              </div>
              <div className="space-y-1">
                <Label className="text-xs">Duration</Label>
                <div className="flex h-9 items-center rounded-md border border-border/70 bg-muted/40 px-3 font-medium">
                  {computedDuration > 0 ? `${computedDuration} mins` : "Invalid window"}
                </div>
              </div>
            </div>

            <div className="grid gap-3 sm:grid-cols-2">
              <div className="space-y-1">
                <Label htmlFor="bp-from" className="text-xs">Effective From</Label>
                <Input
                  id="bp-from"
                  type="date"
                  value={effectiveFrom}
                  onChange={(e) => {
                    setEffectiveFrom(e.target.value);
                    setPreview(null);
                  }}
                />
              </div>
              <div className="space-y-1">
                <Label htmlFor="bp-until" className="text-xs">Effective Until (optional)</Label>
                <Input
                  id="bp-until"
                  type="date"
                  value={effectiveUntil}
                  onChange={(e) => {
                    setEffectiveUntil(e.target.value);
                    setPreview(null);
                  }}
                />
              </div>
            </div>

            <div className="grid gap-2.5 rounded-md border border-border/70 bg-muted/20 p-3">
              <label className="flex items-center gap-2 cursor-pointer">
                <Checkbox
                  checked={enabled}
                  onCheckedChange={(v) => {
                    setEnabled(v === true);
                    setPreview(null);
                  }}
                />
                <span>Enabled for employees</span>
              </label>
              <label className="flex items-center gap-2 cursor-pointer">
                <Checkbox
                  checked={autoStart}
                  onCheckedChange={(v) => {
                    setAutoStart(v === true);
                    setPreview(null);
                  }}
                />
                <span>Automatically start full-screen break overlay at start time</span>
              </label>
              <label className="flex items-center gap-2 cursor-pointer">
                <Checkbox
                  checked={manualReturnConfirmation}
                  onCheckedChange={(v) => {
                    setManualReturnConfirmation(v === true);
                    setPreview(null);
                  }}
                />
                <span>Require manual &ldquo;I am back&rdquo; confirmation when returning</span>
              </label>
              <div className="flex flex-wrap items-center justify-between gap-2">
                <label className="flex items-center gap-2 cursor-pointer">
                  <Checkbox
                    checked={alertEnabled}
                    onCheckedChange={(v) => {
                      setAlertEnabled(v === true);
                      setPreview(null);
                    }}
                  />
                  <span className="inline-flex items-center gap-1">
                    <Bell className="size-3" /> Play overtime reminder chime if exceeded
                  </span>
                </label>
                {alertEnabled && (
                  <div className="flex items-center gap-1.5">
                    <span className="text-muted-foreground">Every</span>
                    <Input
                      type="number"
                      min={5}
                      max={600}
                      className="h-7 w-16 px-2 text-xs"
                      value={alertRepeatSeconds}
                      onChange={(e) => setAlertRepeatSeconds(Number(e.target.value) || 30)}
                    />
                    <span className="text-muted-foreground">sec</span>
                  </div>
                )}
              </div>
            </div>

            <div className="space-y-1">
              <Label htmlFor="bp-reason" className="text-xs">Reason / Notes (for audit history)</Label>
              <Textarea
                id="bp-reason"
                rows={2}
                placeholder="e.g. Adjusted afternoon break to align with 9:30 AM shift timing"
                value={reason}
                onChange={(e) => setReason(e.target.value)}
              />
            </div>

            {preview && (
              <div
                className={`rounded-md border p-3 space-y-2 ${
                  preview.ok
                    ? "border-border bg-muted/30"
                    : "border-destructive/40 bg-destructive/10 text-destructive"
                }`}
              >
                {!preview.ok ? (
                  <ul className="list-disc pl-4 space-y-1">
                    {preview.errors.map((err, i) => (
                      <li key={i}>{err}</li>
                    ))}
                  </ul>
                ) : (
                  <>
                    <div className="font-semibold text-foreground">
                      Impact Preview · {preview.impact?.checkedInTodayCount ?? 0} currently checked-in employee(s)
                    </div>
                    {preview.warnings.length > 0 && (
                      <ul className="list-disc pl-4 space-y-1 text-amber-800 dark:text-amber-200">
                        {preview.warnings.map((w, i) => (
                          <li key={i}>{w}</li>
                        ))}
                      </ul>
                    )}
                    {preview.impact?.requiresConfirmation && (
                      <label className="flex items-start gap-2 pt-1 font-medium text-foreground cursor-pointer">
                        <Checkbox
                          checked={confirmSameDay}
                          onCheckedChange={(v) => setConfirmSameDay(v === true)}
                        />
                        <span>
                          I understand this takes effect on or before today ({data?.today}) and preserves completed/active break logs.
                        </span>
                      </label>
                    )}
                  </>
                )}
              </div>
            )}

            <div className="flex justify-end gap-2 pt-2">
              <Button type="button" variant="outline" size="sm" onClick={() => setEditOpen(false)}>
                Cancel
              </Button>
              <Button
                type="button"
                variant="outline"
                size="sm"
                disabled={busy !== null}
                onClick={() => void runPreview()}
              >
                {busy === "preview" ? "Checking…" : "Preview Impact"}
              </Button>
              <Button
                type="button"
                size="sm"
                disabled={busy !== null || (preview?.ok === false)}
                onClick={() => void handleSave()}
              >
                {busy === "save" ? "Saving…" : preview?.ok ? "Save Break Policy" : "Check & Save"}
              </Button>
            </div>
          </div>
        </DialogContent>
      </Dialog>

      {/* Delete / Remove Confirmation Dialog */}
      <Dialog open={Boolean(deleteTarget)} onOpenChange={(o) => !o && setDeleteTarget(null)}>
        <DialogContent className="sm:max-w-md">
          <DialogHeader>
            <DialogTitle className="text-base">
              Remove &ldquo;{deleteTarget?.name}&rdquo;?
            </DialogTitle>
            <DialogDescription className="text-xs">
              Deactivates this scheduled break from the selected effective date forward. Earlier break logs, attendance metrics, and audit trails remain intact.
            </DialogDescription>
          </DialogHeader>
          <div className="space-y-3 text-xs">
            <div className="space-y-1">
              <Label htmlFor="bp-del-from">Stop Schedule Effective From</Label>
              <Input
                id="bp-del-from"
                type="date"
                value={deleteEffectiveFrom}
                onChange={(e) => setDeleteEffectiveFrom(e.target.value)}
              />
            </div>
            <div className="space-y-1">
              <Label htmlFor="bp-del-reason">Reason (optional)</Label>
              <Input
                id="bp-del-reason"
                placeholder="e.g. Replacing fixed afternoon break with team flexibility"
                value={deleteReason}
                onChange={(e) => setDeleteReason(e.target.value)}
              />
            </div>
            {deletePreview?.warnings && deletePreview.warnings.length > 0 && (
              <div className="rounded-md border border-amber-500/40 bg-amber-500/10 p-2.5 text-amber-900 dark:text-amber-200 space-y-1">
                {deletePreview.warnings.map((w, i) => (
                  <p key={i}>{w}</p>
                ))}
              </div>
            )}
            {deletePreview?.impact?.requiresConfirmation && (
              <label className="flex items-start gap-2 font-medium cursor-pointer">
                <Checkbox
                  checked={deleteConfirm}
                  onCheckedChange={(v) => setDeleteConfirm(v === true)}
                />
                <span>Confirm removing this scheduled break starting today ({data?.today}).</span>
              </label>
            )}
            <div className="flex justify-end gap-2 pt-2">
              <Button type="button" variant="outline" size="sm" onClick={() => setDeleteTarget(null)}>
                Cancel
              </Button>
              <Button
                type="button"
                variant="destructive"
                size="sm"
                disabled={busy === "delete" || (Boolean(deletePreview?.impact?.requiresConfirmation) && !deleteConfirm)}
                onClick={() => void handleConfirmDelete()}
              >
                {busy === "delete" ? "Removing…" : "Remove Break"}
              </Button>
            </div>
          </div>
        </DialogContent>
      </Dialog>

      {/* Version History Dialog */}
      <Dialog open={historyOpen} onOpenChange={setHistoryOpen}>
        <DialogContent className="max-h-[85vh] overflow-y-auto sm:max-w-2xl">
          <DialogHeader>
            <DialogTitle className="flex items-center gap-2 text-base">
              <History className="size-4 text-primary" />
              Break Policy History
            </DialogTitle>
            <DialogDescription className="text-xs">
              Immutable audit trail of scheduled break configurations. Historical break logs preserve the exact policy snapshot from when each break occurred.
            </DialogDescription>
          </DialogHeader>
          <div className="divide-y divide-border/70 text-xs">
            {history.map((item) => (
              <div key={item.id} className="py-2.5 flex flex-col gap-1 sm:flex-row sm:items-center sm:justify-between">
                <div>
                  <div className="flex flex-wrap items-center gap-2">
                    <span className="font-semibold">{item.name}</span>
                    <Badge variant="outline" className="text-[10px]">
                      v{item.version}
                    </Badge>
                    <Badge variant={item.status === "active" && item.enabled ? "outline" : "neutral"} className="text-[10px]">
                      {item.status === "revoked" ? "Revoked / Ended" : item.enabled ? "Active" : "Disabled"}
                    </Badge>
                  </div>
                  <p className="text-muted-foreground">
                    {formatTimeHm12(item.startTime)} – {formatTimeHm12(item.endTime)} ({item.durationMinutes}m) ·{" "}
                    {fmtDate(item.effectiveFrom)} → {fmtDate(item.effectiveUntil)}
                  </p>
                  {item.reason && <p className="italic text-muted-foreground">&ldquo;{item.reason}&rdquo;</p>}
                </div>
                <span className="text-[11px] text-muted-foreground shrink-0">
                  {item.createdByName ? `By ${item.createdByName}` : "System update"}
                </span>
              </div>
            ))}
          </div>
        </DialogContent>
      </Dialog>
    </div>
  );
}
