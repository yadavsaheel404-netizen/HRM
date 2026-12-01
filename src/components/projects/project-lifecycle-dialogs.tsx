import { useEffect, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { AlertTriangle, Archive, CheckCircle2, RotateCcw, Trash2 } from "lucide-react";
import { toast } from "sonner";
import {
  completeProject,
  deleteProject,
  getProjectClosureReadiness,
  reopenCompletedProject,
} from "@/lib/projects.functions";
import { todayIso } from "@/lib/timezone";
import { describeUnknownError } from "@/lib/describe-error";
import { countUnresolvedClosureItems } from "@/lib/projects/project-lifecycle";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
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

type TargetProject = {
  id: string;
  code: string;
  name: string;
  status: string;
};

export function CompleteProjectDialog({
  project,
  open,
  onOpenChange,
  onCompleted,
}: {
  project: TargetProject | null;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onCompleted: () => Promise<void> | void;
}) {
  const [notes, setNotes] = useState("");
  const [ackUnresolved, setAckUnresolved] = useState(false);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    if (open) {
      setNotes("");
      setAckUnresolved(false);
    }
  }, [open, project?.id]);

  const { data: readiness, isLoading } = useQuery({
    queryKey: ["project-closure-readiness", project?.id],
    queryFn: () => getProjectClosureReadiness({ data: { projectId: project!.id } }),
    enabled: Boolean(open && project?.id),
  });

  const deps = readiness?.dependencies;
  const unresolvedCount = deps ? countUnresolvedClosureItems(deps) : 0;

  async function handleConfirm() {
    if (!project) return;
    setBusy(true);
    try {
      const res = await completeProject({
        data: {
          projectId: project.id,
          effectiveCompletionDate: todayIso(),
          notes: notes || null,
          acknowledgeUnresolved: unresolvedCount === 0 || ackUnresolved,
        },
      });
      toast.success(
        `Project "${project.name}" marked completed${
          res.closedAllocations > 0 ? ` (${res.closedAllocations} allocation(s) closed cleanly)` : ""
        }.`,
      );
      onOpenChange(false);
      await onCompleted();
    } catch (error) {
      toast.error(describeUnknownError(error));
    } finally {
      setBusy(false);
    }
  }

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="sm:max-w-lg">
        <DialogHeader>
          <DialogTitle className="flex items-center gap-2">
            <CheckCircle2 className="size-4 text-primary" />
            Complete this project?
          </DialogTitle>
          <DialogDescription>
            {project ? `${project.name} (${project.code})` : "Project closure"}
          </DialogDescription>
        </DialogHeader>

        <div className="space-y-3 text-xs">
          <div className="rounded-md border bg-muted/20 p-3 space-y-1 text-muted-foreground">
            <p>• The project will stop accepting new work, hourly logs, and new allocations.</p>
            <p>• Current allocations will close for future work as of {todayIso()} IST.</p>
            <p>• All historical task entries, EODs, and allocation history remain preserved.</p>
            <p>• Existing employee attendance records will not be changed.</p>
          </div>

          {isLoading || !deps ? (
            <p className="py-2 text-muted-foreground">Checking project closure readiness…</p>
          ) : (
            <div className="space-y-2">
              <div className="grid grid-cols-2 gap-2 rounded-md border p-3">
                <div>
                  <span className="text-muted-foreground">Active allocations</span>
                  <p className="font-semibold text-sm tabular-nums">{deps.liveAllocations}</p>
                </div>
                <div>
                  <span className="text-muted-foreground">Pending acknowledgments</span>
                  <p className="font-semibold text-sm tabular-nums">{deps.pendingAcknowledgments}</p>
                </div>
                <div>
                  <span className="text-muted-foreground">Unreviewed / draft logs</span>
                  <p className="font-semibold text-sm tabular-nums">{deps.unreviewedTaskEntries}</p>
                </div>
                <div>
                  <span className="text-muted-foreground">Pending EOD reviews</span>
                  <p className="font-semibold text-sm tabular-nums">{deps.pendingEodReviews}</p>
                </div>
                <div>
                  <span className="text-muted-foreground">Unresolved blockers</span>
                  <p className="font-semibold text-sm tabular-nums">{deps.unresolvedBlockers}</p>
                </div>
                <div>
                  <span className="text-muted-foreground">Submitted history logs</span>
                  <p className="font-semibold text-sm tabular-nums">{deps.taskEntries}</p>
                </div>
              </div>

              {unresolvedCount > 0 ? (
                <div className="rounded-md border border-amber-500/40 bg-amber-500/10 p-3 text-amber-900 dark:text-amber-200 space-y-2">
                  <div className="flex items-start gap-2 font-medium">
                    <AlertTriangle className="size-4 shrink-0 mt-0.5" />
                    <span>
                      {unresolvedCount} open or pending item(s) exist. Completing will close remaining
                      active assignments and freeze new work logging while preserving submitted history.
                    </span>
                  </div>
                  <label className="flex cursor-pointer items-start gap-2">
                    <Checkbox
                      checked={ackUnresolved}
                      onCheckedChange={(v) => setAckUnresolved(v === true)}
                      className="mt-0.5"
                    />
                    <span>I confirm closing this project and freezing active assignments per closure policy.</span>
                  </label>
                </div>
              ) : null}
            </div>
          )}

          <div className="space-y-1.5">
            <Label htmlFor="complete-notes" className="text-xs">
              Completion notes / reason (optional)
            </Label>
            <Textarea
              id="complete-notes"
              rows={2}
              value={notes}
              onChange={(e) => setNotes(e.target.value)}
              placeholder="e.g. Client delivery signed off on 01 Dec 2026"
            />
          </div>
        </div>

        <DialogFooter>
          <Button variant="outline" onClick={() => onOpenChange(false)} disabled={busy}>
            Cancel
          </Button>
          <Button
            onClick={handleConfirm}
            disabled={busy || isLoading || (unresolvedCount > 0 && !ackUnresolved)}
          >
            {busy ? "Completing…" : "Complete Project"}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

export function ReopenProjectDialog({
  project,
  open,
  onOpenChange,
  onReopened,
}: {
  project: TargetProject | null;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onReopened: () => Promise<void> | void;
}) {
  const [reason, setReason] = useState("");
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    if (open) setReason("");
  }, [open, project?.id]);

  async function handleConfirm() {
    if (!project) return;
    setBusy(true);
    try {
      await reopenCompletedProject({ data: { projectId: project.id, reason } });
      toast.success(`Project "${project.name}" reopened.`);
      onOpenChange(false);
      await onReopened();
    } catch (error) {
      toast.error(describeUnknownError(error));
    } finally {
      setBusy(false);
    }
  }

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="sm:max-w-md">
        <DialogHeader>
          <DialogTitle className="flex items-center gap-2">
            <RotateCcw className="size-4 text-primary" />
            Reopen closed project
          </DialogTitle>
          <DialogDescription>
            {project ? `${project.name} (${project.code})` : "Reopen project"}
          </DialogDescription>
        </DialogHeader>
        <div className="space-y-3 text-xs">
          <p className="rounded-md border bg-muted/20 p-3 text-muted-foreground">
            Reopening restores the project to <strong>Active</strong> and records an audit trail entry.
            Previously closed assignments stay ended so you can intentionally assign staff afterward.
          </p>
          <div className="space-y-1.5">
            <Label htmlFor="reopen-reason">Reason for reopening (required)</Label>
            <Textarea
              id="reopen-reason"
              rows={2}
              value={reason}
              onChange={(e) => setReason(e.target.value)}
              placeholder="e.g. Client requested additional annotation batch"
            />
          </div>
        </div>
        <DialogFooter>
          <Button variant="outline" onClick={() => onOpenChange(false)} disabled={busy}>
            Cancel
          </Button>
          <Button onClick={handleConfirm} disabled={busy || reason.trim().length < 5}>
            {busy ? "Reopening…" : "Confirm Reopen"}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

export function DeleteProjectDialog({
  project,
  open,
  onOpenChange,
  onDeleted,
}: {
  project: TargetProject | null;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onDeleted: () => Promise<void> | void;
}) {
  const [confirmCode, setConfirmCode] = useState("");
  const [reason, setReason] = useState("");
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    if (open) {
      setConfirmCode("");
      setReason("");
    }
  }, [open, project?.id]);

  const { data: readiness, isLoading } = useQuery({
    queryKey: ["project-closure-readiness", project?.id],
    queryFn: () => getProjectClosureReadiness({ data: { projectId: project!.id } }),
    enabled: Boolean(open && project?.id),
  });

  const strategy = readiness?.deleteStrategy ?? "soft_archive_required";
  const deps = readiness?.dependencies;

  async function handleDelete() {
    if (!project) return;
    setBusy(true);
    try {
      const res = await deleteProject({
        data: { projectId: project.id, confirmCode, reason },
      });
      toast.success(
        res.mode === "hard_delete"
          ? `Empty project "${project.name}" permanently deleted.`
          : `Project "${project.name}" safely archived and hidden from active views (history preserved).`,
      );
      onOpenChange(false);
      await onDeleted();
    } catch (error) {
      toast.error(describeUnknownError(error));
    } finally {
      setBusy(false);
    }
  }

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="sm:max-w-lg">
        <DialogHeader>
          <DialogTitle className="flex items-center gap-2 text-destructive">
            {strategy === "hard_delete_eligible" ? (
              <Trash2 className="size-4" />
            ) : (
              <Archive className="size-4" />
            )}
            Delete project
          </DialogTitle>
          <DialogDescription>
            {project ? `${project.name} (${project.code})` : "Remove project"}
          </DialogDescription>
        </DialogHeader>

        <div className="space-y-3 text-xs">
          {isLoading || !deps ? (
            <p className="py-2 text-muted-foreground">Inspecting dependent project records…</p>
          ) : strategy === "hard_delete_eligible" ? (
            <div className="rounded-md border border-destructive/40 bg-destructive/10 p-3 text-destructive space-y-1">
              <p className="font-semibold">Case A: Empty project — permanent removal</p>
              <p>
                This project has zero allocations, task entries, blockers, or calendar overrides and can be
                permanently removed.
              </p>
            </div>
          ) : (
            <div className="rounded-md border border-amber-500/40 bg-amber-500/10 p-3 text-amber-900 dark:text-amber-200 space-y-1.5">
              <div className="flex items-center justify-between gap-2">
                <span className="font-semibold">Case B: Has historical activity — safe soft-archive</span>
                <Badge variant="outline" className="text-[10px]">
                  History preserved
                </Badge>
              </div>
              <p>
                Dependent records exist ({deps.totalAllocations} allocations, {deps.taskEntries} task logs,{" "}
                {deps.totalBlockers} blockers). The project will be safely archived and hidden from ordinary
                views without deleting any employee work logs, EODs, attendance, or audit history.
              </p>
            </div>
          )}

          <div className="space-y-1.5">
            <Label htmlFor="del-reason">Reason for removal (required)</Label>
            <Textarea
              id="del-reason"
              rows={2}
              value={reason}
              onChange={(e) => setReason(e.target.value)}
              placeholder="e.g. Duplicate setup or concluded client engagement"
            />
          </div>

          <div className="space-y-1.5">
            <Label htmlFor="del-confirm">
              Type project code <code className="font-mono font-semibold">{project?.code}</code> to confirm
            </Label>
            <Input
              id="del-confirm"
              value={confirmCode}
              onChange={(e) => setConfirmCode(e.target.value)}
              placeholder={project?.code}
            />
          </div>
        </div>

        <DialogFooter>
          <Button variant="outline" onClick={() => onOpenChange(false)} disabled={busy}>
            Cancel
          </Button>
          <Button
            variant="destructive"
            onClick={handleDelete}
            disabled={
              busy ||
              isLoading ||
              !project ||
              confirmCode.trim() !== project.code ||
              reason.trim().length < 3
            }
          >
            {busy
              ? "Removing…"
              : strategy === "hard_delete_eligible"
                ? "Delete Empty Project"
                : "Safe Delete (Archive)"}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
