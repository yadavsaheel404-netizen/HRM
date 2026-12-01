/**
 * Pure, isomorphic domain helpers for Project Lifecycle (Draft, Active, On Hold,
 * Completed, Archived, Soft-Deleted) and Safe Project Deletion.
 */

export type ProjectLifecycleStatus = "draft" | "active" | "on_hold" | "completed" | "archived";

export type ProjectPermissionContext = {
  userId: string;
  roles: readonly string[];
  permissions: readonly string[];
};

export type ProjectAccessTarget = {
  id: string;
  status: string;
  deleted_at?: string | null;
  project_manager_id?: string | null;
  created_by?: string | null;
  department_id?: string | null;
};

export type ProjectDependencySummary = {
  totalAllocations: number;
  liveAllocations: number;
  pendingAcknowledgments: number;
  taskEntries: number;
  unreviewedTaskEntries: number;
  pendingEodReviews: number;
  unresolvedBlockers: number;
  totalBlockers: number;
  calendarOverrides: number;
  importRows: number;
};

export type ProjectDeleteStrategy = "hard_delete_eligible" | "soft_archive_required";

/**
 * Authorizes project lifecycle mutations & project deletion:
 *  - Super Admin / Admin: authorized via `projects:manage:all`
 *  - Manager: authorized ONLY for projects they manage, created, or department-manage via `projects:manage:team`
 *  - HR: only if granted `projects:manage:all` or `projects:manage:team` on their own managed project
 *        (never inferred solely from the HR role)
 *  - Founder, Lead, Employee: denied (Founder is strictly read-only)
 */
export function canManageProjectLifecycle(
  actor: ProjectPermissionContext,
  project: ProjectAccessTarget,
  managedDepartmentIds?: ReadonlySet<string>,
): boolean {
  if (actor.roles.includes("founder")) return false;
  if (actor.permissions.includes("projects:manage:all")) return true;
  if (!actor.permissions.includes("projects:manage:team")) return false;

  if (project.project_manager_id && project.project_manager_id === actor.userId) return true;
  if (project.created_by && project.created_by === actor.userId) return true;
  if (
    project.department_id &&
    managedDepartmentIds &&
    managedDepartmentIds.has(project.department_id)
  ) {
    return true;
  }
  return false;
}

/** Strict alias for Delete Project authorization (matches canManageProjectLifecycle + RLS). */
export function canDeleteProject(
  actor: ProjectPermissionContext,
  project: ProjectAccessTarget,
  managedDepartmentIds?: ReadonlySet<string>,
): boolean {
  if (actor.roles.includes("lead") || actor.roles.includes("employee")) {
    if (!actor.permissions.includes("projects:manage:all") && !actor.permissions.includes("projects:manage:team")) {
      return false;
    }
  }
  return canManageProjectLifecycle(actor, project, managedDepartmentIds);
}

/** True iff the project is open for active staffing, acknowledgments, tasks, hourly logs & targets. */
export function isProjectWorkable(project: {
  status?: string | null;
  deleted_at?: string | null;
}): boolean {
  return project.status === "active" && !project.deleted_at;
}

/** True iff staff allocations may be created/edited (active or draft, never completed/archived/deleted). */
export function isProjectStaffable(project: {
  status?: string | null;
  deleted_at?: string | null;
}): boolean {
  return (project.status === "active" || project.status === "draft") && !project.deleted_at;
}

/**
 * Safe Delete classifier:
 *  - Case A (`hard_delete_eligible`): zero dependent allocations, task entries, blockers,
 *    calendar overrides, or import rows -> confirmed hard deletion is safe.
 *  - Case B (`soft_archive_required`): any real work history or dependency exists -> must
 *    use reversible soft-delete/archive to preserve attendance, logs, EODs, and audit trails.
 */
export function classifyProjectDeleteStrategy(
  deps: ProjectDependencySummary,
): ProjectDeleteStrategy {
  const totalDeps =
    deps.totalAllocations +
    deps.taskEntries +
    deps.totalBlockers +
    deps.calendarOverrides +
    deps.importRows;
  return totalDeps === 0 ? "hard_delete_eligible" : "soft_archive_required";
}

export function countUnresolvedClosureItems(deps: ProjectDependencySummary): number {
  return (
    deps.liveAllocations +
    deps.pendingAcknowledgments +
    deps.unreviewedTaskEntries +
    deps.pendingEodReviews +
    deps.unresolvedBlockers
  );
}

export type TransitionValidation =
  | { allowed: true }
  | { allowed: false; reason: string; requiresWorkflow?: "complete" | "reopen" };

/**
 * Enforces explicit semantic distinction between temporary suspension (`on_hold`),
 * final operational closure (`completed`), archival (`archived`), and deliberate Reopen.
 */
export function validateProjectTransition(
  currentStatus: string,
  targetStatus: string,
  opts?: { viaWorkflow?: "complete" | "reopen" | "hold" | "reactivate" | "archive" },
): TransitionValidation {
  if (currentStatus === targetStatus) return { allowed: true };

  if (targetStatus === "completed" && opts?.viaWorkflow !== "complete") {
    return {
      allowed: false,
      reason: "Use the Complete Project confirmation workflow to finalize and close project activity.",
      requiresWorkflow: "complete",
    };
  }

  if (currentStatus === "completed" || currentStatus === "archived") {
    if (targetStatus === "active" && opts?.viaWorkflow !== "reopen") {
      return {
        allowed: false,
        reason: "Completed or archived projects require the authorized Reopen workflow with a reason.",
        requiresWorkflow: "reopen",
      };
    }
    if (currentStatus === "archived" && targetStatus === "on_hold") {
      return {
        allowed: false,
        reason: "Archived projects must be reopened before being placed on hold.",
        requiresWorkflow: "reopen",
      };
    }
  }

  return { allowed: true };
}
