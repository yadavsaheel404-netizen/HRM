import { describe, expect, it } from "vitest";
import {
  canDeleteProject,
  canManageProjectLifecycle,
  classifyProjectDeleteStrategy,
  countUnresolvedClosureItems,
  isProjectStaffable,
  isProjectWorkable,
  validateProjectTransition,
  type ProjectDependencySummary,
} from "../projects/project-lifecycle";

describe("Project Lifecycle, Closure Blocking & Safe Deletion", () => {
  const sampleProject = {
    id: "proj-1",
    status: "active",
    deleted_at: null,
    project_manager_id: "mgr-1",
    created_by: "admin-1",
    department_id: "dept-ann",
  };

  describe("Authorization Matrix", () => {
    it("allows Super Admin and Admin to manage lifecycle and delete", () => {
      const sa = { userId: "sa-1", roles: ["super_admin"], permissions: ["projects:manage:all"] };
      const admin = { userId: "admin-2", roles: ["admin"], permissions: ["projects:manage:all"] };

      expect(canManageProjectLifecycle(sa, sampleProject)).toBe(true);
      expect(canDeleteProject(sa, sampleProject)).toBe(true);
      expect(canManageProjectLifecycle(admin, sampleProject)).toBe(true);
      expect(canDeleteProject(admin, sampleProject)).toBe(true);
    });

    it("allows Manager ONLY on owned/department-managed projects", () => {
      const ownerMgr = { userId: "mgr-1", roles: ["manager"], permissions: ["projects:manage:team"] };
      const deptMgr = { userId: "mgr-2", roles: ["manager"], permissions: ["projects:manage:team"] };
      const otherMgr = { userId: "mgr-3", roles: ["manager"], permissions: ["projects:manage:team"] };

      expect(canDeleteProject(ownerMgr, sampleProject)).toBe(true);
      expect(canDeleteProject(deptMgr, sampleProject, new Set(["dept-ann"]))).toBe(true);
      expect(canDeleteProject(otherMgr, sampleProject, new Set(["dept-eng"]))).toBe(false);
    });

    it("denies HR (without explicit manage perm), Founder, Lead, and Employee", () => {
      const hr = { userId: "hr-1", roles: ["hr"], permissions: ["projects:read:all", "workforce:read:all"] };
      const founder = { userId: "fnd-1", roles: ["founder"], permissions: ["projects:manage:all"] };
      const lead = { userId: "lead-1", roles: ["lead"], permissions: ["projects:read:team"] };
      const emp = { userId: "emp-1", roles: ["employee"], permissions: ["projects:read:self"] };

      expect(canManageProjectLifecycle(hr, sampleProject)).toBe(false);
      expect(canDeleteProject(hr, sampleProject)).toBe(false);
      expect(canDeleteProject(founder, sampleProject)).toBe(false);
      expect(canDeleteProject(lead, sampleProject)).toBe(false);
      expect(canDeleteProject(emp, sampleProject)).toBe(false);
    });
  });

  describe("Status Workability & Staffability", () => {
    it("allows work & staffing on active projects and blocks completed/archived/deleted", () => {
      expect(isProjectWorkable({ status: "active", deleted_at: null })).toBe(true);
      expect(isProjectStaffable({ status: "draft", deleted_at: null })).toBe(true);
      expect(isProjectWorkable({ status: "draft", deleted_at: null })).toBe(false);
      expect(isProjectWorkable({ status: "on_hold", deleted_at: null })).toBe(false);
      expect(isProjectStaffable({ status: "on_hold", deleted_at: null })).toBe(false);
      expect(isProjectWorkable({ status: "completed", deleted_at: null })).toBe(false);
      expect(isProjectStaffable({ status: "completed", deleted_at: null })).toBe(false);
      expect(isProjectWorkable({ status: "archived", deleted_at: null })).toBe(false);
      expect(isProjectWorkable({ status: "active", deleted_at: "2026-12-01T00:00:00Z" })).toBe(false);
    });
  });

  describe("Safe Delete Classifier (Case A Hard vs Case B Soft Archive)", () => {
    const emptyDeps: ProjectDependencySummary = {
      totalAllocations: 0,
      liveAllocations: 0,
      pendingAcknowledgments: 0,
      taskEntries: 0,
      unreviewedTaskEntries: 0,
      pendingEodReviews: 0,
      unresolvedBlockers: 0,
      totalBlockers: 0,
      calendarOverrides: 0,
      importRows: 0,
    };

    it("Case A: allows hard delete only when project has zero dependencies/history", () => {
      expect(classifyProjectDeleteStrategy(emptyDeps)).toBe("hard_delete_eligible");
    });

    it("Case B: forces soft archive whenever allocations, tasks, blockers, overrides, or imports exist", () => {
      expect(classifyProjectDeleteStrategy({ ...emptyDeps, totalAllocations: 1 })).toBe("soft_archive_required");
      expect(classifyProjectDeleteStrategy({ ...emptyDeps, taskEntries: 5 })).toBe("soft_archive_required");
      expect(classifyProjectDeleteStrategy({ ...emptyDeps, totalBlockers: 1 })).toBe("soft_archive_required");
      expect(classifyProjectDeleteStrategy({ ...emptyDeps, calendarOverrides: 2 })).toBe("soft_archive_required");
      expect(classifyProjectDeleteStrategy({ ...emptyDeps, importRows: 10 })).toBe("soft_archive_required");
    });

    it("counts unresolved closure items accurately before project completion", () => {
      expect(
        countUnresolvedClosureItems({
          ...emptyDeps,
          liveAllocations: 4,
          pendingAcknowledgments: 2,
          unreviewedTaskEntries: 3,
          pendingEodReviews: 1,
          unresolvedBlockers: 1,
        }),
      ).toBe(11);
    });
  });

  describe("Lifecycle Transition Guard", () => {
    it("blocks bypassing Complete Project or Reopen workflows via raw status update", () => {
      const toComplete = validateProjectTransition("active", "completed");
      expect(toComplete.allowed).toBe(false);
      if (!toComplete.allowed) expect(toComplete.requiresWorkflow).toBe("complete");

      expect(validateProjectTransition("active", "completed", { viaWorkflow: "complete" }).allowed).toBe(true);

      const reopen = validateProjectTransition("completed", "active");
      expect(reopen.allowed).toBe(false);
      if (!reopen.allowed) expect(reopen.requiresWorkflow).toBe("reopen");

      expect(validateProjectTransition("completed", "active", { viaWorkflow: "reopen" }).allowed).toBe(true);
    });
  });
});
