import { describe, expect, it } from "vitest";
import {
  canViewProtectedProfile,
  excludeProtectedAccounts,
  isProtectedAccount,
} from "../work-type";
import { maskProtectedAuditActor } from "../work-type.server";

describe("Global Super Admin Identity Privacy", () => {
  const superAdminId = "sa-root-001";
  const protectedIds = new Set([superAdminId]);

  it("identifies protected accounts strictly by role", () => {
    expect(isProtectedAccount(["super_admin"])).toBe(true);
    expect(isProtectedAccount(["founder"])).toBe(false);
    expect(isProtectedAccount(["hr"])).toBe(false);
    expect(isProtectedAccount(["admin"])).toBe(false);
    expect(isProtectedAccount(["manager"])).toBe(false);
    expect(isProtectedAccount(["lead"])).toBe(false);
    expect(isProtectedAccount(["employee"])).toBe(false);
  });

  it("strips Super Admin rows from workforce, request, break, and assignment lists", () => {
    const rows = [
      { id: "req-1", user_id: superAdminId, label: "SA" },
      { id: "req-2", user_id: "emp-1", label: "Employee" },
      { id: superAdminId, label: "SA Profile" },
    ];
    const visible = excludeProtectedAccounts(rows, protectedIds);
    expect(visible).toEqual([{ id: "req-2", user_id: "emp-1", label: "Employee" }]);
  });

  it("blocks non-Super-Admin viewers (Founder, HR, Admin, Manager, Lead, Employee) from viewing SA profile", () => {
    for (const role of ["founder", "hr", "admin", "manager", "lead", "employee"]) {
      expect(
        canViewProtectedProfile({
          viewerId: `${role}-user`,
          viewerRoles: [role],
          targetId: superAdminId,
          targetIsProtected: true,
        }),
      ).toBe(false);
    }

    expect(
      canViewProtectedProfile({
        viewerId: superAdminId,
        viewerRoles: ["super_admin"],
        targetId: superAdminId,
        targetIsProtected: true,
      }),
    ).toBe(true);
  });

  it("masks Super Admin audit actor identity for all non-Super-Admin viewers while preserving logs", () => {
    const entry = {
      id: "audit-1",
      action: "project.completed",
      actor_id: superAdminId,
      actor_email: "sa@theaischool.co.in",
    };

    const forHr = maskProtectedAuditActor(entry, protectedIds, false);
    expect(forHr.actor_id).toBeNull();
    expect(forHr.actor_email).toBe("System Administrator");
    expect(forHr.action).toBe("project.completed");

    const forSa = maskProtectedAuditActor(entry, protectedIds, true);
    expect(forSa.actor_id).toBe(superAdminId);
    expect(forSa.actor_email).toBe("sa@theaischool.co.in");
  });
});
