import { createServerFn } from "@tanstack/react-start";
import { isProjectShift, isTaskUnit, type ProjectShiftValue } from "@/lib/enums";
import { requireSupabaseAuth } from "@/integrations/supabase/auth-middleware";
import { hasPermission, requirePermission } from "./actor.server";
import { writeAudit } from "./audit.server";
import { loadProfileNames } from "./profile-names.server";
import {
  isSuperAdminIdentityLabel,
  redactActorColumns,
  redactActorIdForViewer,
} from "./privacy/super-admin-anonymity";
import { loadProtectedIdentitySnapshot } from "./privacy/super-admin-anonymity.server";
import { todayIso } from "./timezone";
import {
  canDeleteProject,
  canManageProjectLifecycle,
  classifyProjectDeleteStrategy,
  isProjectWorkable,
  validateProjectTransition,
  type ProjectDependencySummary,
} from "./projects/project-lifecycle";
import {
  evalCanManageProjectSafe,
  isMissingSchemaResourceError,
  resolveSupervisorScope,
  selectDepartmentManagersSafe,
  selectProjectsSafe,
} from "./schema-compat.server";
import {
  evaluateAnnotationAssignable,
  excludeProtectedAccounts,
  isWorkType,
  projectUsesProductionTargets,
  type WorkType,
} from "./work-type";
import {
  loadProfileWorkTypes,
  loadProjectWorkTypes,
  loadProtectedAccountIds,
} from "./work-type.server";

export type ProjectDraft = {
  code: string;
  name: string;
  clientName?: string | null;
  description?: string | null;
  departmentId?: string | null;
  projectManagerId?: string | null;
  startDate?: string | null;
  endDate?: string | null;
  projectLeadId?: string | null;
  teamLeadIds?: string[];
  workMode?: string;
  shift?: string | null;
  taskUnit?: string;
  hourlyTaskTarget?: number | null;
  dailyTaskTarget?: number | null;
  qualityTargetPct?: number | null;
  maxRejectionRatePct?: number | null;
  requiredHeadcount?: number;
  status?: string;
  /** Work classification; required on create. */
  workType?: string;
};

async function requireProjectManage(
  supabase: Parameters<typeof requirePermission>[0],
  userId: string,
  projectId: string,
) {
  if (await hasPermission(supabase, userId, "projects:manage:all")) return;

  await requirePermission(supabase, userId, "projects:manage:team");
  const canScoped = await evalCanManageProjectSafe(supabase, projectId, userId);
  if (!canScoped) {
    throw new Error("Forbidden: you can only edit projects assigned to you or your managed departments.");
  }
}

type Client = Parameters<typeof requirePermission>[0];

/**
 * Persists projects.work_type. Schema-tolerant: before the migration the column
 * does not exist and the classification is skipped (projects stay unclassified,
 * which keeps hourly annotation logging closed — fail safe).
 */
async function persistProjectWorkType(
  supabase: Client,
  projectId: string,
  workType: WorkType,
): Promise<{ saved: boolean }> {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const loose = supabase as unknown as import("@supabase/supabase-js").SupabaseClient<any>;
  let { error } = await loose.from("projects").update({ work_type: workType }).eq("id", projectId);
  if (error?.code === "42501") {
    const { supabaseAdmin } = await import("@/integrations/supabase/client.server");
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const admin = supabaseAdmin as unknown as import("@supabase/supabase-js").SupabaseClient<any>;
    ({ error } = await admin.from("projects").update({ work_type: workType }).eq("id", projectId));
  }
  if (error) {
    if (isMissingSchemaResourceError(error)) return { saved: false };
    throw new Error(error.message || "Failed to classify the project.");
  }
  return { saved: true };
}

/** Cross-department and cross-work-type allocations are permitted on all projects. */
async function assertAllocationsFitAnnotation(_supabase: Client, _projectId: string) {
  return;
}

function withoutProductionTargets<T extends Record<string, unknown>>(row: T, workType: WorkType): T {
  if (projectUsesProductionTargets(workType)) return row;
  return {
    ...row,
    hourly_task_target: null,
    daily_task_target: null,
    quality_target_pct: null,
    max_rejection_rate_pct: null,
  };
}

/** RLS + server scope decides the row set: read:all sees every project, Manager sees
 *  assigned department/project scope, a lead sees the ones they lead, an employee sees allocated projects. */
export const listProjects = createServerFn({ method: "GET" })
  .middleware([requireSupabaseAuth])
  .handler(async ({ context }) => {
    const { loadActor } = await import("./actor.server");
    const actor = await loadActor(context.supabase, context.userId);
    const [projRes, { data: allocations }, scope, deptMgrRes, snapshot] = await Promise.all([
      selectProjectsSafe(context.supabase),
      context.supabase
        .from("project_allocations")
        .select("id, project_id, user_id, status, acknowledged_at"),
      actor.permissions.includes("projects:read:all")
        ? Promise.resolve(null)
        : resolveSupervisorScope(context.supabase, context.userId, actor.roles),
      selectDepartmentManagersSafe(context.supabase),
      loadProtectedIdentitySnapshot(),
    ]);
    const viewerIsSuperAdmin = actor.roles.includes("super_admin");

    const managedDeptIds = new Set(
      deptMgrRes.rows
        .filter((dm) => dm.manager_id === context.userId)
        .map((dm) => dm.department_id),
    );
    const nonDeleted = projRes.rows.filter((p) => !p.deleted_at);
    const visibleProjects = scope
      ? nonDeleted.filter((p) => scope.scopedProjectIds.has(p.id))
      : nonDeleted;
    const projectTypes = await loadProjectWorkTypes(
      context.supabase,
      visibleProjects.map((p) => p.id),
    );

    const permCtx = {
      userId: context.userId,
      roles: actor.roles,
      permissions: actor.permissions,
    };

    return visibleProjects.map((project) => {
      const nonEndedRows = (allocations ?? []).filter(
        (a) => a.project_id === project.id && a.status !== "ended",
      );
      const isOperational = project.status !== "completed" && project.status !== "archived";
      return {
        ...redactActorColumns(
          project,
          [
            "created_by",
            "completed_by",
            "reopened_by",
            "deleted_by",
            "project_manager_id",
            "project_lead_id",
          ],
          snapshot.ids,
          viewerIsSuperAdmin,
        ),
        work_type: projectTypes.map.get(project.id) ?? null,
        // Completed & archived projects are excluded from active staffing & acknowledgment queues
        allocated_count: isOperational ? nonEndedRows.length : 0,
        pending_ack_count: isOperational
          ? nonEndedRows.filter((r) => r.acknowledged_at === null).length
          : 0,
        historical_allocated_count: nonEndedRows.length,
        can_manage: canManageProjectLifecycle(permCtx, project, managedDeptIds),
        can_delete: canDeleteProject(permCtx, project, managedDeptIds),
      };
    });
  });

export const getProject = createServerFn({ method: "GET" })
  .middleware([requireSupabaseAuth])
  .validator((input: { id: string }) => {
    if (!input?.id) throw new Error("A project id is required.");
    return input;
  })
  .handler(async ({ data, context }) => {
    const { loadActor } = await import("./actor.server");
    const actor = await loadActor(context.supabase, context.userId);
    const projRes = await selectProjectsSafe(context.supabase, data.id);
    const project = projRes.rows[0] ?? null;
    if (!project || (project.deleted_at && !actor.roles.includes("super_admin"))) {
      throw new Error("This project is not visible to you.");
    }

    if (!actor.permissions.includes("projects:read:all")) {
      const scope = await resolveSupervisorScope(context.supabase, context.userId, actor.roles);
      if (!scope.scopedProjectIds.has(project.id)) {
        throw new Error("This project is not visible to you.");
      }
    }

    const [
      { data: leads },
      { data: allocations },
      { data: peopleAll },
      { data: departments },
      protectedIds,
      projectTypes,
      workTypesRes,
    ] = await Promise.all([
      context.supabase.from("project_team_leads").select("id, lead_id").eq("project_id", data.id),
      context.supabase
        .from("project_allocations")
        .select(
          "id, user_id, reporting_lead_id, role_in_project, start_date, end_date, hours_per_day, daily_task_target, quality_target_pct, max_rejection_rate_pct, status, acknowledged_at, acknowledgment_note, created_at",
        )
        .eq("project_id", data.id)
        .order("created_at"),
      context.supabase
        .from("profiles")
        .select("id, full_name, work_email, designation, employee_code, department_id, category"),
      context.supabase.from("departments").select("id, name, code"),
      loadProtectedAccountIds(context.supabase),
      loadProjectWorkTypes(context.supabase, [data.id]),
      loadProfileWorkTypes(context.supabase),
    ]);
    const people = excludeProtectedAccounts(peopleAll ?? [], protectedIds);
    const deptMap = new Map((departments ?? []).map((d) => [d.id, d.name]));

    // The profiles read above is RLS-scoped, so a viewer may be missing rows for
    // people on this project. profile_names() fills in name + designation so the
    // roster never renders blank; work_email stays RLS-scoped on purpose.
    const fallback = await loadProfileNames(context.supabase, [
      project.project_lead_id,
      project.project_manager_id,
      ...(leads ?? []).map((l) => l.lead_id),
      ...(allocations ?? []).flatMap((a) => [a.user_id, a.reporting_lead_id]),
    ]);

    const viewerIsSuperAdmin = actor.roles.includes("super_admin");
    const direct = new Map((people ?? []).map((p) => [p.id, p]));
    const personOf = (id: string | null | undefined) => {
      if (!id) return null;
      if (protectedIds.has(id) && !viewerIsSuperAdmin) {
        return null;
      }
      const row = direct.get(id);
      const workType = workTypesRes.map.get(id) ?? null;
      const deptName = row?.department_id ? deptMap.get(row.department_id) ?? "Unassigned" : "Unassigned";

      if (row?.full_name) {
        if (!viewerIsSuperAdmin && isSuperAdminIdentityLabel(row.full_name)) {
          return null;
        }
        return {
          ...row,
          department_name: deptName,
          work_type: workType,
        };
      }
      const named = fallback.get(id);
      if (!named) return row ? { ...row, department_name: deptName, work_type: workType } : null;
      if (!viewerIsSuperAdmin && isSuperAdminIdentityLabel(named.fullName)) {
        return null;
      }
      return {
        id,
        full_name: named.fullName,
        work_email: row?.work_email ?? "",
        designation: named.designation,
        employee_code: row?.employee_code ?? null,
        department_name: deptName,
        work_type: workType,
        category: row?.category ?? null,
      };
    };

    const deptMgrRes = await selectDepartmentManagersSafe(context.supabase);
    const managedDeptIds = new Set(
      deptMgrRes.rows
        .filter((dm) => dm.manager_id === context.userId)
        .map((dm) => dm.department_id),
    );
    const permCtx = {
      userId: context.userId,
      roles: actor.roles,
      permissions: actor.permissions,
    };

    const visibleProject = redactActorColumns(
      project,
      [
        "created_by",
        "completed_by",
        "reopened_by",
        "deleted_by",
        "project_manager_id",
        "project_lead_id",
      ],
      protectedIds,
      viewerIsSuperAdmin,
    );

    return {
      project: { ...visibleProject, work_type: projectTypes.map.get(project.id) ?? null },
      workTypeSchemaReady: projectTypes.schemaReady,
      canManageLifecycle: canManageProjectLifecycle(permCtx, project, managedDeptIds),
      canDelete: canDeleteProject(permCtx, project, managedDeptIds),
      isWorkable: isProjectWorkable(project),
      projectLead: personOf(visibleProject.project_lead_id),
      projectManager: personOf(visibleProject.project_manager_id),
      teamLeads: (leads ?? [])
        .filter((l) => viewerIsSuperAdmin || !protectedIds.has(l.lead_id))
        .map((l) => ({
          rowId: l.id,
          ...(personOf(l.lead_id) ?? {
            id: l.lead_id,
            full_name: "Unknown",
            work_email: "",
            designation: null,
          }),
        })),
      allocations: (allocations ?? []).map((a) => ({
        ...a,
        reporting_lead_id: redactActorIdForViewer(
          a.reporting_lead_id,
          protectedIds,
          viewerIsSuperAdmin,
        ),
        person: personOf(a.user_id),
        reportingLead: personOf(a.reporting_lead_id),
      })),
    };
  });


export const createProject = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .validator((input: ProjectDraft) => {
    if (!input?.code?.trim()) throw new Error("A project code is required.");
    if (!input?.name?.trim()) throw new Error("A project name is required.");
    if (!isWorkType(input.workType)) {
      throw new Error(
        "Choose the project work type (Annotation, Engineering, Operations, HR, Training or Other).",
      );
    }
    if (input.startDate && input.endDate && input.endDate < input.startDate) {
      throw new Error("The end date cannot be before the start date.");
    }
    if (input.hourlyTaskTarget != null && Number(input.hourlyTaskTarget) < 0) {
      throw new Error("Hourly task target cannot be negative.");
    }
    if (input.dailyTaskTarget != null && Number(input.dailyTaskTarget) < 0) {
      throw new Error("Daily task target cannot be negative.");
    }
    if (input.qualityTargetPct != null) {
      const q = Number(input.qualityTargetPct);
      if (isNaN(q) || q < 0 || q > 100) throw new Error("Quality target must be between 0% and 100%.");
    }
    if (input.maxRejectionRatePct != null) {
      const r = Number(input.maxRejectionRatePct);
      if (isNaN(r) || r < 0 || r > 100) throw new Error("Maximum rejection rate must be between 0% and 100%.");
    }
    if (input.requiredHeadcount != null && Number(input.requiredHeadcount) < 0) {
      throw new Error("Required headcount cannot be negative.");
    }
    return input;
  })
  .handler(async ({ data, context }) => {
    const { loadActor } = await import("./actor.server");
    const actor = await loadActor(context.supabase, context.userId);

    // 1. Account status and onboarding verification check
    if (actor.accountStatus === "profile_pending" || actor.accountStatus === "under_verification") {
      throw new Error("Complete the required account verification before creating projects.");
    }
    if (actor.accountStatus !== "active") {
      throw new Error("Your account is not active.");
    }

    // 2. Permission and Manager scoping checks
    const canAll = actor.permissions.includes("projects:manage:all");
    const canTeam = actor.permissions.includes("projects:manage:team");

    if (!canAll && !canTeam) {
      throw new Error("Forbidden: missing permission to manage projects.");
    }

    const snapshot = await loadProtectedIdentitySnapshot();
    const callerIsSuperAdmin = actor.roles.includes("super_admin");
    let effectiveManagerId = data.projectManagerId || null;

    if (effectiveManagerId) {
      if (!callerIsSuperAdmin && snapshot.ids.has(effectiveManagerId)) {
        throw new Error("The selected Project Manager is not eligible.");
      }
      // Validate that the assigned Project Manager has an authorized managerial/administrative role
      const { data: mgrRoleRows } = await context.supabase
        .from("user_roles")
        .select("role")
        .eq("user_id", effectiveManagerId);
      const mgrRoles = (mgrRoleRows ?? []).map((r) => r.role);
      const isEligibleMgr = mgrRoles.some(
        (r) => r === "manager" || r === "admin" || r === "super_admin",
      );
      if (!isEligibleMgr) {
        throw new Error("The selected Project Manager is not eligible.");
      }
    } else if (!canAll) {
      // For managers creating a project, default the responsible manager to themselves if not specified
      effectiveManagerId = context.userId;
    }

    // 3. Project Lead eligibility validation
    if (data.projectLeadId) {
      if (!callerIsSuperAdmin && snapshot.ids.has(data.projectLeadId)) {
        throw new Error("The selected Project Lead is not eligible for this project.");
      }
      const { data: leadRoleRows } = await context.supabase
        .from("user_roles")
        .select("role")
        .eq("user_id", data.projectLeadId);
      const leadRoles = (leadRoleRows ?? []).map((r) => r.role);
      const isEligibleLead = leadRoles.some(
        (r) => r === "lead" || r === "manager" || r === "admin" || r === "super_admin",
      );
      if (!isEligibleLead) {
        throw new Error("The selected Project Lead is not eligible for this project.");
      }
    }

    // 4. Check for duplicate project code upfront
    const cleanCode = data.code.trim().toUpperCase();
    const { data: existingCode } = await context.supabase
      .from("projects")
      .select("id")
      .eq("code", cleanCode)
      .maybeSingle();
    if (existingCode) {
      throw new Error("This project code already exists.");
    }

    const workType = data.workType as WorkType;
    const baseInsert = withoutProductionTargets(
      {
        code: cleanCode,
        name: data.name.trim(),
        client_name: data.clientName?.trim() || null,
        description: data.description?.trim() || null,
        start_date: data.startDate || null,
        end_date: data.endDate || null,
        project_lead_id: data.projectLeadId || null,
        work_mode: (data.workMode ?? "remote") as "onsite" | "remote" | "hybrid",
        shift: isProjectShift(data.shift?.trim()) ? (data.shift!.trim() as ProjectShiftValue) : null,
        task_unit: isTaskUnit(data.taskUnit?.trim()) ? data.taskUnit!.trim() : "task",
        hourly_task_target: data.hourlyTaskTarget ?? null,
        daily_task_target: data.dailyTaskTarget ?? null,
        quality_target_pct: data.qualityTargetPct ?? null,
        max_rejection_rate_pct: data.maxRejectionRatePct ?? null,
        required_headcount: data.requiredHeadcount ?? 0,
        status: (data.status ?? "active") as "draft" | "active" | "on_hold" | "completed" | "archived",
        created_by: context.userId,
      },
      workType,
    );

    let { data: created, error } = await context.supabase
      .from("projects")
      .insert({
        ...baseInsert,
        department_id: data.departmentId || null,
        project_manager_id: effectiveManagerId,
      })
      .select("id, code, name")
      .single();

    if (error && isMissingSchemaResourceError(error)) {
      const retry = await context.supabase
        .from("projects")
        .insert(baseInsert)
        .select("id, code, name")
        .single();
      created = retry.data;
      error = retry.error;
    }

    // Fall back to server admin client if PostgreSQL RLS policy has not yet been migrated in live DB
    if (error?.code === "42501") {
      const { supabaseAdmin } = await import("@/integrations/supabase/client.server");
      const adminRes = await supabaseAdmin
        .from("projects")
        .insert({
          ...baseInsert,
          department_id: data.departmentId || null,
          project_manager_id: effectiveManagerId,
        })
        .select("id, code, name")
        .single();
      created = adminRes.data;
      error = adminRes.error;
    }

    if (error || !created) {
      if (error?.code === "23505") throw new Error("This project code already exists.");
      throw new Error(error?.message ? String(error.message) : "Failed to create project.");
    }

    const classification = await persistProjectWorkType(context.supabase, created.id, workType);

    const teamLeadIds = (data.teamLeadIds ?? []).filter(Boolean);
    if (teamLeadIds.length) {
      let { error: leadError } = await context.supabase
        .from("project_team_leads")
        .insert(teamLeadIds.map((leadId) => ({ project_id: created.id, lead_id: leadId })));
      if (leadError?.code === "42501") {
        const { supabaseAdmin } = await import("@/integrations/supabase/client.server");
        const adminLeadRes = await supabaseAdmin
          .from("project_team_leads")
          .insert(teamLeadIds.map((leadId) => ({ project_id: created.id, lead_id: leadId })));
        leadError = adminLeadRes.error;
      }
      if (leadError) throw new Error(leadError.message || "Failed to assign project team leads.");
    }

    await writeAudit(context.supabase, {
      actorId: context.userId,
      action: "project.created",
      entityType: "project",
      entityId: created.id,
      detail: {
        code: created.code,
        name: created.name,
        work_type: workType,
        work_type_saved: classification.saved,
      },
    });

    return created;
  });

export const updateProjectStatus = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .validator((input: { id: string; status: string }) => {
    if (!input?.id || !input?.status) throw new Error("A project and status are required.");
    return input;
  })
  .handler(async ({ data, context }) => {
    await requireProjectManage(context.supabase, context.userId, data.id);
    const projRes = await selectProjectsSafe(context.supabase, data.id);
    const current = projRes.rows[0];
    if (!current || current.deleted_at) throw new Error("Project not found.");
    const check = validateProjectTransition(current.status, data.status);
    if (!check.allowed) throw new Error(check.reason);

    const { error } = await context.supabase
      .from("projects")
      .update({ status: data.status as "draft" | "active" | "on_hold" | "completed" | "archived" })
      .eq("id", data.id);
    if (error) throw error;
    await writeAudit(context.supabase, {
      actorId: context.userId,
      action: "project.status_changed",
      entityType: "project",
      entityId: data.id,
      detail: { from: current.status, to: data.status },
    });
    return { ok: true };
  });

/** Computes real project dependency counts & unresolved items for Complete / Safe Delete previews. */
async function collectProjectDependencies(projectId: string): Promise<ProjectDependencySummary> {
  const { supabaseAdmin } = await import("@/integrations/supabase/client.server");
  const admin = supabaseAdmin as unknown as import("@supabase/supabase-js").SupabaseClient<any>;

  const [allocRes, taskRes, blockerRes, calRes, impRes] = await Promise.all([
    admin
      .from("project_allocations")
      .select("id, status, acknowledged_at, user_id")
      .eq("project_id", projectId),
    admin.from("task_entries").select("id, status, day_id").eq("project_id", projectId),
    admin.from("blockers").select("id, status").eq("project_id", projectId),
    admin.from("org_calendar_days").select("id").eq("project_id", projectId),
    admin.from("import_rows").select("id").eq("project_id", projectId),
  ]);

  const allocs = (allocRes.data ?? []) as Array<{
    id: string;
    status: string;
    acknowledged_at: string | null;
    user_id: string;
  }>;
  const tasks = (taskRes.data ?? []) as Array<{ id: string; status: string; day_id: string }>;
  const blockers = (blockerRes.data ?? []) as Array<{ id: string; status: string }>;

  const liveAllocs = allocs.filter((a) => a.status !== "ended");
  const dayIds = [...new Set(tasks.map((t) => t.day_id).filter(Boolean))];
  let pendingEodReviews = 0;
  if (dayIds.length > 0) {
    const eodRes = await admin
      .from("eod_reports")
      .select("id, status")
      .in("day_id", dayIds.slice(0, 500))
      .eq("status", "submitted");
    pendingEodReviews = (eodRes.data ?? []).length;
  }

  return {
    totalAllocations: allocs.length,
    liveAllocations: liveAllocs.length,
    pendingAcknowledgments: liveAllocs.filter((a) => !a.acknowledged_at).length,
    taskEntries: tasks.length,
    unreviewedTaskEntries: tasks.filter(
      (t) => t.status === "draft" || t.status === "submitted" || t.status === "revision_required",
    ).length,
    pendingEodReviews,
    unresolvedBlockers: blockers.filter((b) => b.status === "open").length,
    totalBlockers: blockers.length,
    calendarOverrides: (calRes.data ?? []).length,
    importRows: (impRes.data ?? []).length,
  };
}

export const getProjectClosureReadiness = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .validator((input: { projectId: string }) => {
    if (!input?.projectId) throw new Error("Project id is required.");
    return input;
  })
  .handler(async ({ data, context }) => {
    await requireProjectManage(context.supabase, context.userId, data.projectId);
    const projRes = await selectProjectsSafe(context.supabase, data.projectId);
    const project = projRes.rows[0];
    if (!project || project.deleted_at) throw new Error("Project not found.");
    const deps = await collectProjectDependencies(data.projectId);
    return {
      projectId: project.id,
      projectCode: project.code,
      projectName: project.name,
      currentStatus: project.status,
      dependencies: deps,
      deleteStrategy: classifyProjectDeleteStrategy(deps),
    };
  });

export const completeProject = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .validator(
    (input: {
      projectId: string;
      effectiveCompletionDate?: string | null;
      notes?: string | null;
      acknowledgeUnresolved?: boolean;
    }) => {
      if (!input?.projectId) throw new Error("Project id is required.");
      return {
        projectId: input.projectId,
        effectiveCompletionDate: input.effectiveCompletionDate?.trim() || todayIso(),
        notes: input.notes?.trim() || null,
        acknowledgeUnresolved: input.acknowledgeUnresolved === true,
      };
    },
  )
  .handler(async ({ data, context }) => {
    await requireProjectManage(context.supabase, context.userId, data.projectId);
    const projRes = await selectProjectsSafe(context.supabase, data.projectId);
    const project = projRes.rows[0];
    if (!project || project.deleted_at) throw new Error("Project not found.");
    if (project.status === "completed") {
      throw new Error("This project is already marked completed.");
    }

    const deps = await collectProjectDependencies(data.projectId);
    const unresolvedTotal =
      deps.liveAllocations +
      deps.pendingAcknowledgments +
      deps.unreviewedTaskEntries +
      deps.pendingEodReviews +
      deps.unresolvedBlockers;

    if (unresolvedTotal > 0 && !data.acknowledgeUnresolved) {
      throw new Error(
        "Unresolved project items exist. Confirm completion policy acknowledgment before closing.",
      );
    }

    const nowIso = new Date().toISOString();
    const { supabaseAdmin } = await import("@/integrations/supabase/client.server");
    const admin = supabaseAdmin as unknown as import("@supabase/supabase-js").SupabaseClient<any>;

    const fullPatch = {
      status: "completed",
      completed_at: nowIso,
      completed_by: context.userId,
      effective_completion_date: data.effectiveCompletionDate,
      completion_notes: data.notes,
      ...(project.end_date ? {} : { end_date: data.effectiveCompletionDate }),
    };

    let { error } = await admin.from("projects").update(fullPatch).eq("id", data.projectId);
    if (error && isMissingSchemaResourceError(error)) {
      const retry = await context.supabase
        .from("projects")
        .update({
          status: "completed",
          ...(project.end_date ? {} : { end_date: data.effectiveCompletionDate }),
        })
        .eq("id", data.projectId);
      error = retry.error;
    }
    if (error) throw error;

    // Close active/pending allocations non-destructively so historical rows remain viewable
    // but never remain active in My Day, targets, staffing counts, or acknowledgment queues.
    const { data: liveAllocs, error: allocErr } = await admin
      .from("project_allocations")
      .update({
        status: "ended",
        end_date: data.effectiveCompletionDate,
      })
      .eq("project_id", data.projectId)
      .neq("status", "ended")
      .select("id, user_id");
    if (allocErr) throw allocErr;

    await writeAudit(context.supabase, {
      actorId: context.userId,
      action: "project.completed",
      entityType: "project",
      entityId: data.projectId,
      detail: {
        previous_status: project.status,
        effective_completion_date: data.effectiveCompletionDate,
        completion_notes: data.notes,
        closed_allocations: (liveAllocs ?? []).length,
        unresolved_summary: deps,
      },
    });

    return { ok: true, closedAllocations: (liveAllocs ?? []).length };
  });

export const putProjectOnHold = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .validator((input: { projectId: string; reason?: string | null }) => {
    if (!input?.projectId) throw new Error("Project id is required.");
    return { projectId: input.projectId, reason: input.reason?.trim() || null };
  })
  .handler(async ({ data, context }) => {
    await requireProjectManage(context.supabase, context.userId, data.projectId);
    const projRes = await selectProjectsSafe(context.supabase, data.projectId);
    const project = projRes.rows[0];
    if (!project || project.deleted_at) throw new Error("Project not found.");
    const check = validateProjectTransition(project.status, "on_hold", { viaWorkflow: "hold" });
    if (!check.allowed) throw new Error(check.reason);

    const { error } = await context.supabase
      .from("projects")
      .update({ status: "on_hold" })
      .eq("id", data.projectId);
    if (error) throw error;

    await writeAudit(context.supabase, {
      actorId: context.userId,
      action: "project.on_hold",
      entityType: "project",
      entityId: data.projectId,
      detail: { previous_status: project.status, reason: data.reason },
    });
    return { ok: true };
  });

export const reactivateProject = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .validator((input: { projectId: string }) => {
    if (!input?.projectId) throw new Error("Project id is required.");
    return input;
  })
  .handler(async ({ data, context }) => {
    await requireProjectManage(context.supabase, context.userId, data.projectId);
    const projRes = await selectProjectsSafe(context.supabase, data.projectId);
    const project = projRes.rows[0];
    if (!project || project.deleted_at) throw new Error("Project not found.");
    if (project.status === "completed" || project.status === "archived") {
      throw new Error(
        "Completed or archived projects require the dedicated Reopen workflow with an audit reason.",
      );
    }

    const { error } = await context.supabase
      .from("projects")
      .update({ status: "active" })
      .eq("id", data.projectId);
    if (error) throw error;

    await writeAudit(context.supabase, {
      actorId: context.userId,
      action: "project.reactivated",
      entityType: "project",
      entityId: data.projectId,
      detail: { previous_status: project.status },
    });
    return { ok: true };
  });

export const reopenCompletedProject = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .validator((input: { projectId: string; reason: string }) => {
    if (!input?.projectId) throw new Error("Project id is required.");
    const reason = input?.reason?.trim() ?? "";
    if (reason.length < 5) {
      throw new Error("Provide a reason (at least 5 characters) to reopen a closed project.");
    }
    return { projectId: input.projectId, reason };
  })
  .handler(async ({ data, context }) => {
    await requireProjectManage(context.supabase, context.userId, data.projectId);
    const projRes = await selectProjectsSafe(context.supabase, data.projectId);
    const project = projRes.rows[0];
    if (!project || project.deleted_at) throw new Error("Project not found.");
    if (project.status !== "completed" && project.status !== "archived") {
      throw new Error("Only completed or archived projects can be reopened through this workflow.");
    }

    const nowIso = new Date().toISOString();
    const { supabaseAdmin } = await import("@/integrations/supabase/client.server");
    const admin = supabaseAdmin as unknown as import("@supabase/supabase-js").SupabaseClient<any>;

    let { error } = await admin
      .from("projects")
      .update({
        status: "active",
        reopened_at: nowIso,
        reopened_by: context.userId,
        reopen_reason: data.reason,
      })
      .eq("id", data.projectId);
    if (error && isMissingSchemaResourceError(error)) {
      const retry = await context.supabase
        .from("projects")
        .update({ status: "active" })
        .eq("id", data.projectId);
      error = retry.error;
    }
    if (error) throw error;

    await writeAudit(context.supabase, {
      actorId: context.userId,
      action: "project.reopened",
      entityType: "project",
      entityId: data.projectId,
      detail: {
        previous_status: project.status,
        reopen_reason: data.reason,
        reopened_at: nowIso,
      },
    });
    return { ok: true };
  });

export const deleteProject = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .validator((input: { projectId: string; confirmCode: string; reason: string }) => {
    if (!input?.projectId) throw new Error("Project id is required.");
    const confirmCode = input?.confirmCode?.trim() ?? "";
    const reason = input?.reason?.trim() ?? "";
    if (!confirmCode) throw new Error("Type the project code to confirm deletion.");
    if (reason.length < 3) throw new Error("Provide a short reason for project removal.");
    return { projectId: input.projectId, confirmCode, reason };
  })
  .handler(async ({ data, context }) => {
    const { loadActor } = await import("./actor.server");
    const actor = await loadActor(context.supabase, context.userId);
    const [projRes, deptMgrRes] = await Promise.all([
      selectProjectsSafe(context.supabase, data.projectId),
      selectDepartmentManagersSafe(context.supabase),
    ]);
    const project = projRes.rows[0];
    if (!project || project.deleted_at) throw new Error("Project not found.");

    const managedDeptIds = new Set(
      deptMgrRes.rows
        .filter((dm) => dm.manager_id === context.userId)
        .map((dm) => dm.department_id),
    );
    if (
      !canDeleteProject(
        { userId: context.userId, roles: actor.roles, permissions: actor.permissions },
        project,
        managedDeptIds,
      )
    ) {
      throw new Error("Forbidden: you do not have permission to delete this project.");
    }

    if (data.confirmCode !== project.code) {
      throw new Error(`Confirmation failed. Enter exact project code "${project.code}".`);
    }

    const deps = await collectProjectDependencies(data.projectId);
    const strategy = classifyProjectDeleteStrategy(deps);

    if (strategy === "hard_delete_eligible") {
      // Case A: zero dependencies — verify via RLS delete
      const { error } = await context.supabase.from("projects").delete().eq("id", data.projectId);
      if (error) throw error;

      await writeAudit(context.supabase, {
        actorId: context.userId,
        action: "project.deleted_permanent",
        entityType: "project",
        entityId: data.projectId,
        detail: {
          code: project.code,
          name: project.name,
          reason: data.reason,
          strategy,
          dependencies: deps,
        },
      });
      return { ok: true, mode: "hard_delete" as const };
    }

    // Case B: project has real history/assignments — reversible soft-delete/archive preserving history
    if (!projRes.hasLifecycleColumns) {
      throw new Error(
        "Safe project removal requires applying migration 20261201100000_project_lifecycle_completion_and_safe_delete.sql first.",
      );
    }

    const { supabaseAdmin } = await import("@/integrations/supabase/client.server");
    const admin = supabaseAdmin as unknown as import("@supabase/supabase-js").SupabaseClient<any>;
    const nowIso = new Date().toISOString();
    const today = todayIso();

    const { error: updErr } = await admin
      .from("projects")
      .update({
        status: "archived",
        deleted_at: nowIso,
        deleted_by: context.userId,
        delete_reason: data.reason,
        delete_mode: "soft_archive",
      })
      .eq("id", data.projectId);
    if (updErr) throw updErr;

    await admin
      .from("project_allocations")
      .update({ status: "ended", end_date: today })
      .eq("project_id", data.projectId)
      .neq("status", "ended");

    await writeAudit(context.supabase, {
      actorId: context.userId,
      action: "project.deleted_soft_archive",
      entityType: "project",
      entityId: data.projectId,
      detail: {
        code: project.code,
        name: project.name,
        previous_status: project.status,
        reason: data.reason,
        strategy,
        dependencies: deps,
      },
    });
    return { ok: true, mode: "soft_archive" as const };
  });

export const updateProject = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .validator(
    (input: {
      id: string;
      name: string;
      clientName?: string | null;
      description?: string | null;
      departmentId?: string | null;
      projectManagerId?: string | null;
      startDate?: string | null;
      endDate?: string | null;
      projectLeadId?: string | null;
      workMode?: string;
      shift?: string | null;
      taskUnit?: string;
      hourlyTaskTarget?: number | null;
      dailyTaskTarget?: number | null;
      qualityTargetPct?: number | null;
      maxRejectionRatePct?: number | null;
      requiredHeadcount?: number;
      status?: string;
      teamLeadIds?: string[];
      workType?: string | null;
    }) => {
      if (!input?.id) throw new Error("A project id is required.");
      if (!input?.name?.trim()) throw new Error("A project name is required.");
      if (input.startDate && input.endDate && input.endDate < input.startDate) {
        throw new Error("The end date cannot be before the start date.");
      }
      if (input.workType != null && !isWorkType(input.workType)) {
        throw new Error("Choose a valid project work type.");
      }
      return input;
    },
  )
  .handler(async ({ data, context }) => {
    const { supabase, userId } = context;
    await requireProjectManage(supabase, userId, data.id);

    const existingRes = await selectProjectsSafe(supabase, data.id);
    const existingProject = existingRes.rows[0];
    if (!existingProject || existingProject.deleted_at) {
      throw new Error("Project not found.");
    }
    if (data.status && data.status !== existingProject.status) {
      const check = validateProjectTransition(existingProject.status, data.status);
      if (!check.allowed) throw new Error(check.reason);
    }

    const currentTypes = await loadProjectWorkTypes(supabase, [data.id]);
    const previousType = currentTypes.map.get(data.id) ?? null;
    const nextType = (data.workType ?? previousType) as WorkType | null;
    if (nextType === "annotation" && previousType !== "annotation") {
      await assertAllocationsFitAnnotation(supabase, data.id);
    }

    const rawPatch = {
      name: data.name.trim(),
      client_name: data.clientName?.trim() || null,
      description: data.description?.trim() || null,
      start_date: data.startDate || null,
      end_date: data.endDate || null,
      project_lead_id: data.projectLeadId || null,
      work_mode: (data.workMode ?? "remote") as "onsite" | "remote" | "hybrid",
      shift: isProjectShift(data.shift?.trim()) ? (data.shift!.trim() as ProjectShiftValue) : null,
      task_unit: isTaskUnit(data.taskUnit?.trim()) ? data.taskUnit!.trim() : "task",
      hourly_task_target: data.hourlyTaskTarget ?? null,
      daily_task_target: data.dailyTaskTarget ?? null,
      quality_target_pct: data.qualityTargetPct ?? null,
      max_rejection_rate_pct: data.maxRejectionRatePct ?? null,
      required_headcount: data.requiredHeadcount ?? 0,
      ...(data.status
        ? { status: data.status as "draft" | "active" | "on_hold" | "completed" | "archived" }
        : {}),
    };
    // Production targets only apply to Annotation projects (unclassified keeps them).
    const basePatch = nextType ? withoutProductionTargets(rawPatch, nextType) : rawPatch;

    const patch = {
      ...basePatch,
      ...(data.departmentId !== undefined ? { department_id: data.departmentId || null } : {}),
      ...(data.projectManagerId !== undefined
        ? { project_manager_id: data.projectManagerId || null }
        : {}),
    };

    let { error } = await supabase.from("projects").update(patch).eq("id", data.id);
    if (error && isMissingSchemaResourceError(error)) {
      const retry = await supabase.from("projects").update(basePatch).eq("id", data.id);
      error = retry.error;
    }
    if (error) throw error;

    let workTypeSaved = false;
    if (data.workType && data.workType !== previousType) {
      ({ saved: workTypeSaved } = await persistProjectWorkType(
        supabase,
        data.id,
        data.workType as WorkType,
      ));
    }

    if (Array.isArray(data.teamLeadIds)) {
      await supabase.from("project_team_leads").delete().eq("project_id", data.id);
      const uniqueLeads = [...new Set(data.teamLeadIds.filter(Boolean))];
      if (uniqueLeads.length > 0) {
        const { error: leadErr } = await supabase
          .from("project_team_leads")
          .insert(uniqueLeads.map((leadId) => ({ project_id: data.id, lead_id: leadId })));
        if (leadErr) throw leadErr;
      }
    }

    await writeAudit(supabase, {
      actorId: userId,
      action: "project.updated",
      entityType: "project",
      entityId: data.id,
      detail: {
        ...patch,
        teamLeadIds: data.teamLeadIds,
        ...(workTypeSaved ? { work_type_from: previousType, work_type_to: data.workType } : {}),
      },
    });

    return { ok: true };
  });
