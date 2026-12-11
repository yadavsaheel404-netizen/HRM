import { describe, expect, it } from "vitest";
import {
  isProtectedAuditRow,
  isSuperAdminIdentityLabel,
  redactActorColumns,
  redactActorIdForViewer,
  redactActorNameForViewer,
  redactEntrySourceForViewer,
  sanitizeAuditDetailForViewer,
  sanitizeNotificationForViewer,
  scrubSuperAdminText,
  type ProtectedIdentitySnapshot,
} from "../privacy/super-admin-anonymity";
import {
  canViewProtectedProfile,
  excludeProtectedAccounts,
  isProtectedAccount,
} from "../work-type";
import { maskProtectedAuditActor } from "../work-type.server";

describe("Global Super Admin Identity Privacy", () => {
  const superAdminId = "11111111-1111-4111-8111-111111111111";
  const protectedIds = new Set([superAdminId]);
  const snapshot: ProtectedIdentitySnapshot = {
    ids: protectedIds,
    tokens: ["Saheel Yadav", "sa@theaischool.co.in", "TAS-001", superAdminId],
  };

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

  it("masks Super Admin audit actor identity for all non-Super-Admin viewers without emitting admin labels", () => {
    const entry = {
      id: "audit-1",
      action: "project.completed",
      actor_id: superAdminId,
      actor_email: "sa@theaischool.co.in",
    };

    const forHr = maskProtectedAuditActor(entry, protectedIds, false);
    expect(forHr.actor_id).toBeNull();
    expect(forHr.actor_email).toBeNull();
    expect(forHr.action).toBe("project.completed");

    const forSa = maskProtectedAuditActor(entry, protectedIds, true);
    expect(forSa.actor_id).toBe(superAdminId);
    expect(forSa.actor_email).toBe("sa@theaischool.co.in");
  });

  it("neutralizes legacy and live SA-acted attendance notifications while keeping deep links working", () => {
    const legacyAttendanceNotif = {
      id: "notif-1",
      user_id: "hr-user-1",
      actor_id: superAdminId,
      type: "attendance.manual_check_in",
      title: "Your attendance for 11 December 2026 was marked by System Administrator",
      body: "Updated by Saheel Yadav (TAS-001) · Ref: MAN-88412",
      entity_type: "attendance_day",
      entity_id: "day-123",
      action_url: "/my-day?date=2026-12-11",
      metadata: {
        workDate: "2026-12-11",
        entrySource: "manual_super_admin_override",
        actorRole: "super_admin",
        actorName: "Saheel Yadav",
      },
    };

    const sanitized = sanitizeNotificationForViewer(legacyAttendanceNotif, snapshot, false);
    expect(sanitized).not.toBeNull();
    expect(sanitized!.actor_id).toBeNull();
    expect(sanitized!.title).toBe("Your attendance for 11 December 2026 has been updated");
    expect(sanitized!.action_url).toBe("/my-day?date=2026-12-11");

    const serialized = JSON.stringify(sanitized).toLowerCase();
    expect(serialized).not.toContain("saheel");
    expect(serialized).not.toContain("tas-001");
    expect(serialized).not.toContain("super admin");
    expect(serialized).not.toContain("system administrator");
    expect(serialized).not.toContain("manual_super_admin_override");
    expect(serialized).not.toContain("ref: man-");
    expect(serialized).not.toContain(superAdminId);

    // Super Admin retains raw notification visibility
    const forSa = sanitizeNotificationForViewer(legacyAttendanceNotif, snapshot, true);
    expect(forSa!.actor_id).toBe(superAdminId);
  });

  it("neutralizes request/withdrawal decision notifications and suppresses SA-subject submissions", () => {
    const approvalNotif = {
      id: "notif-2",
      user_id: "emp-1",
      actor_id: superAdminId,
      type: "request.hr_approved",
      title: "System Administrator approved your leave request (2026-12-15)",
      body: "Approved by Super Admin.",
      entity_type: "request",
      entity_id: "req-99",
      action_url: "/requests?requestId=req-99",
      metadata: { requestId: "req-99" },
    };

    const safeApproval = sanitizeNotificationForViewer(approvalNotif, snapshot, false);
    expect(safeApproval).not.toBeNull();
    expect(safeApproval!.actor_id).toBeNull();
    expect(safeApproval!.title).toBe("Your leave request (2026-12-15) was approved");
    expect(safeApproval!.action_url).toBe("/requests?requestId=req-99");
    expect(JSON.stringify(safeApproval).toLowerCase()).not.toContain("super admin");
    expect(JSON.stringify(safeApproval).toLowerCase()).not.toContain("system administrator");

    const legacySubjectNotif = {
      id: "notif-3",
      user_id: "hr-user-1",
      actor_id: superAdminId,
      type: "request.submitted",
      title: "Saheel Yadav submitted a wfh request",
      body: "Work from home for 2026-11-21",
      entity_type: "request",
      entity_id: "req-sa-1",
      metadata: { employeeId: superAdminId },
    };

    expect(sanitizeNotificationForViewer(legacySubjectNotif, snapshot, false)).toBeNull();
    expect(sanitizeNotificationForViewer(legacySubjectNotif, snapshot, true)).not.toBeNull();
  });

  it("redacts actor UUIDs, names, entry_source labels, and audit details uniformly across all 6 non-SA roles", () => {
    expect(redactActorIdForViewer(superAdminId, protectedIds, false)).toBeNull();
    expect(redactActorIdForViewer("hr-1", protectedIds, false)).toBe("hr-1");
    expect(redactActorIdForViewer(superAdminId, protectedIds, true)).toBe(superAdminId);

    expect(redactActorNameForViewer(superAdminId, "Saheel Yadav", protectedIds, false, null)).toBeNull();
    expect(redactActorNameForViewer("any-id", "System Administrator", protectedIds, false, null)).toBeNull();
    expect(redactActorNameForViewer("any-id", "Protected Account", protectedIds, false, null)).toBeNull();
    expect(redactActorNameForViewer("mgr-1", "Priya Nair", protectedIds, false, null)).toBe("Priya Nair");
    expect(redactActorNameForViewer(superAdminId, "Saheel Yadav", protectedIds, true, null)).toBe("Saheel Yadav");

    expect(redactEntrySourceForViewer("manual_super_admin_override", false)).toEqual({
      entrySource: "approved_attendance_correction",
      entrySourceLabel: "Attendance Updated",
    });

    const row = redactActorColumns(
      {
        id: "day-1",
        manual_corrected_by: superAdminId,
        reviewed_by: "mgr-1",
      },
      ["manual_corrected_by", "reviewed_by"],
      protectedIds,
      false,
    );
    expect(row.manual_corrected_by).toBeNull();
    expect(row.reviewed_by).toBe("mgr-1");

    expect(isSuperAdminIdentityLabel("System Administrator")).toBe(true);
    expect(isSuperAdminIdentityLabel("Saheel Yadav", snapshot.tokens)).toBe(true);
    expect(isSuperAdminIdentityLabel("HR Manager")).toBe(false);

    expect(scrubSuperAdminText("Updated by Saheel Yadav (TAS-001) · Ref: MAN-102", snapshot.tokens)).toBe(
      "Updated by ()",
    );

    expect(isProtectedAuditRow({ actor_id: superAdminId, entity_id: "att-1" }, protectedIds)).toBe(true);
    expect(isProtectedAuditRow({ actor_id: "hr-1", entity_id: superAdminId }, protectedIds)).toBe(true);
    expect(isProtectedAuditRow({ actor_id: "hr-1", entity_id: "att-1" }, protectedIds)).toBe(false);

    const detail = sanitizeAuditDetailForViewer(
      {
        actor_roles: ["super_admin", "hr"],
        actor_id: superAdminId,
        note: "Modified by Saheel Yadav",
      },
      snapshot,
      false,
    ) as Record<string, unknown>;
    expect(detail["actor_roles"]).toEqual(["hr"]);
    expect(detail["actor_id"]).toBeNull();
    expect(String(detail["note"]).toLowerCase()).not.toContain("saheel");
  });
});

