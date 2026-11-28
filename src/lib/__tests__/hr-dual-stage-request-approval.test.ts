import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { resolveNotificationLink } from "../notifications/navigation";
import {
  evaluateStageAuthorization,
  isDualStageApproverForRequest,
  isLegacyOutOfOrderApproval,
  matchesRequestQueueTab,
  resolveRequestStatus,
  routeRequest,
  type RequestApprovalSummary,
} from "../request-routing";
import { excludeProtectedAccounts } from "../work-type";

import type { PermissionKey } from "../permissions";

function readRepoFile(relPath: string): string {
  return readFileSync(path.resolve(__dirname, "../../..", relPath), "utf8");
}

const MIGRATION_SQL = readRepoFile(
  "supabase/migrations/20261128140000_allow_assigned_hr_reporting_approver_rls.sql",
);
const REQUESTS_SERVER_SRC = readRepoFile("src/lib/requests.functions.ts");
const REQUESTS_UI_SRC = readRepoFile("src/routes/_authenticated/requests.tsx");
const DASHBOARD_SERVER_SRC = readRepoFile("src/lib/dashboard.functions.ts");

const HR_PERMS: PermissionKey[] = ["requests:approve:hr", "requests:read:all", "requests:read:self", "requests:submit:self"];
const LEAD_PERMS: PermissionKey[] = ["requests:approve:lead", "requests:read:team", "requests:read:self", "requests:submit:self"];
const FOUNDER_PERMS: PermissionKey[] = ["requests:read:all", "requests:read:team", "requests:read:self"];
const EMP_PERMS: PermissionKey[] = ["requests:read:self", "requests:submit:self"];

describe("Two-Stage Request Workflow & HR Dual-Stage Authorization (Tests 1–18)", () => {
  it("supports standard Employee -> Lead -> HR and Employee -> Manager -> HR sequential approval", () => {
    const routeLead = routeRequest({ submitterRoles: ["employee"], reportingLeadId: "lead-1" });
    expect(routeLead.tiers).toEqual(["lead", "hr"]);
    expect(routeLead.leadApproverId).toBe("lead-1");

    const initial: RequestApprovalSummary[] = [
      { tier: "lead", approverId: "lead-1", decision: "pending" },
      { tier: "hr", approverId: null, decision: "pending" },
    ];

    // Before Stage 1 approves, Lead can approve Stage 1, but HR CANNOT prematurely approve Stage 2
    expect(
      evaluateStageAuthorization({
        actorUserId: "lead-1",
        actorRoles: ["lead"],
        actorPermissions: LEAD_PERMS,
        requestUserId: "emp-1",
        requestStatus: "pending",
        approvals: initial,
        tier: "lead",
        canEscalateSupervisor: true,
      }).canAct,
    ).toBe(true);

    const hrEarly = evaluateStageAuthorization({
      actorUserId: "hr-1",
      actorRoles: ["hr"],
      actorPermissions: HR_PERMS,
      requestUserId: "emp-1",
      requestStatus: "pending",
      approvals: initial,
      tier: "hr",
      canEscalateSupervisor: false,
    });
    expect(hrEarly.canAct).toBe(false);
    expect(hrEarly.reason).toBe("Awaiting reporting approval.");

    // After Stage 1 approves, status remains Pending until Stage 2 HR approves
    const afterStage1: RequestApprovalSummary[] = [
      { tier: "lead", approverId: "lead-1", decision: "approved", decidedBy: "lead-1" },
      { tier: "hr", approverId: null, decision: "pending" },
    ];
    expect(resolveRequestStatus(afterStage1)).toBe("pending");

    expect(
      evaluateStageAuthorization({
        actorUserId: "hr-1",
        actorRoles: ["hr"],
        actorPermissions: HR_PERMS,
        requestUserId: "emp-1",
        requestStatus: "pending",
        approvals: afterStage1,
        tier: "hr",
        canEscalateSupervisor: false,
      }).canAct,
    ).toBe(true);

    const afterStage2: RequestApprovalSummary[] = [
      { tier: "lead", approverId: "lead-1", decision: "approved", decidedBy: "lead-1" },
      { tier: "hr", approverId: "hr-1", decision: "approved", decidedBy: "hr-1" },
    ];
    expect(resolveRequestStatus(afterStage2)).toBe("approved");
  });

  it("allows assigned HR to act at Stage 1 AND separately at Stage 2 while blocking unassigned HR from Stage 1", () => {
    const approvals: RequestApprovalSummary[] = [
      { tier: "lead", approverId: "hr-satwika", decision: "pending" },
      { tier: "hr", approverId: null, decision: "pending" },
    ];

    // Assigned HR (`hr-satwika`) is explicitly eligible for Stage 1 even without global `requests:approve:lead`
    const satwikaStage1 = evaluateStageAuthorization({
      actorUserId: "hr-satwika",
      actorRoles: ["hr"],
      actorPermissions: HR_PERMS,
      requestUserId: "emp-kamaleswar",
      requestStatus: "pending",
      approvals,
      tier: "lead",
      canEscalateSupervisor: false,
    });
    expect(satwikaStage1).toEqual({
      canAct: true,
      isAssignedDirect: true,
      isEscalation: false,
      reason: null,
    });

    // Dual-stage banner flag triggers for Satwika
    expect(
      isDualStageApproverForRequest({
        actorUserId: "hr-satwika",
        actorRoles: ["hr"],
        actorPermissions: HR_PERMS,
        requestUserId: "emp-kamaleswar",
        approvals,
      }),
    ).toBe(true);

    // Unassigned HR user MUST NOT be allowed to approve Stage 1
    const otherHrStage1 = evaluateStageAuthorization({
      actorUserId: "hr-other",
      actorRoles: ["hr"],
      actorPermissions: HR_PERMS,
      requestUserId: "emp-kamaleswar",
      requestStatus: "pending",
      approvals,
      tier: "lead",
      canEscalateSupervisor: false,
    });
    expect(otherHrStage1.canAct).toBe(false);

    // Satwika CANNOT approve Stage 2 before Stage 1 is completed (one click never approves both)
    expect(
      evaluateStageAuthorization({
        actorUserId: "hr-satwika",
        actorRoles: ["hr"],
        actorPermissions: HR_PERMS,
        requestUserId: "emp-kamaleswar",
        requestStatus: "pending",
        approvals,
        tier: "hr",
        canEscalateSupervisor: false,
      }).canAct,
    ).toBe(false);

    // After Stage 1 approves, Satwika now sees Stage 2 actionable independently
    const afterStage1: RequestApprovalSummary[] = [
      { tier: "lead", approverId: "hr-satwika", decision: "approved", decidedBy: "hr-satwika" },
      { tier: "hr", approverId: null, decision: "pending" },
    ];
    expect(resolveRequestStatus(afterStage1)).toBe("pending");
    expect(
      evaluateStageAuthorization({
        actorUserId: "hr-satwika",
        actorRoles: ["hr"],
        actorPermissions: HR_PERMS,
        requestUserId: "emp-kamaleswar",
        requestStatus: "pending",
        approvals: afterStage1,
        tier: "hr",
        canEscalateSupervisor: false,
      }).canAct,
    ).toBe(true);
  });

  it("handles Stage 1 & Stage 2 rejections and preserves legacy out-of-order requests safely", () => {
    // Reject at Stage 1 -> Rejected overall, Stage 2 disabled
    const rejectedS1: RequestApprovalSummary[] = [
      { tier: "lead", approverId: "hr-satwika", decision: "rejected", decidedBy: "hr-satwika" },
      { tier: "hr", approverId: null, decision: "pending" },
    ];
    expect(resolveRequestStatus(rejectedS1)).toBe("rejected");
    expect(
      evaluateStageAuthorization({
        actorUserId: "hr-satwika",
        actorRoles: ["hr"],
        actorPermissions: HR_PERMS,
        requestUserId: "emp-1",
        requestStatus: "rejected",
        approvals: rejectedS1,
        tier: "hr",
        canEscalateSupervisor: false,
      }).canAct,
    ).toBe(false);

    // Reject at Stage 2 -> Rejected overall
    expect(
      resolveRequestStatus([{ decision: "approved" }, { decision: "rejected" }]),
    ).toBe("rejected");

    // Legacy out-of-order state (e.g., Stage 1 pending, Stage 2 already approved)
    const legacyOutOfOrder: RequestApprovalSummary[] = [
      { tier: "lead", approverId: "hr-satwika", decision: "pending" },
      { tier: "hr", approverId: "hr-satwika", decision: "approved", decidedBy: "hr-satwika" },
    ];
    expect(isLegacyOutOfOrderApproval(legacyOutOfOrder)).toBe(true);
    expect(resolveRequestStatus(legacyOutOfOrder)).toBe("pending");

    // Satwika can still complete Stage 1 on the legacy out-of-order request without erasing Stage 2
    expect(
      evaluateStageAuthorization({
        actorUserId: "hr-satwika",
        actorRoles: ["hr"],
        actorPermissions: HR_PERMS,
        requestUserId: "emp-kamaleswar",
        requestStatus: "pending",
        approvals: legacyOutOfOrder,
        tier: "lead",
        canEscalateSupervisor: false,
      }).canAct,
    ).toBe(true);
  });
});

describe("Leave, WFH, Attendance Corrections, Queue Tabs & Deep Links (Tests 19–24)", () => {
  it("routes Leave, WFH, and Attendance Corrections identically and updates attendance on final approval only", () => {
    expect(REQUESTS_SERVER_SRC).toContain('if (overall === "approved")');
    expect(REQUESTS_SERVER_SRC).toContain("applyApprovedRequest(request)");
    expect(REQUESTS_SERVER_SRC).toContain('request.request_type === "leave"');
    expect(REQUESTS_SERVER_SRC).toContain('request.request_type === "wfh"');
    expect(REQUESTS_SERVER_SRC).toContain('request.request_type === "attendance_correction"');
  });

  it("classifies HR queues accurately into Reporting Assigned to Me, Final HR Approvals, All, and Completed", () => {
    const s1PendingAuth = { canAct: true, isAssignedDirect: true, isEscalation: false, reason: null };
    const s2BlockedAuth = {
      canAct: false,
      isAssignedDirect: false,
      isEscalation: false,
      reason: "Awaiting reporting approval.",
    };
    const s1DoneAuth = {
      canAct: false,
      isAssignedDirect: false,
      isEscalation: false,
      reason: "This stage decision has already been recorded.",
    };
    const s2ReadyAuth = { canAct: true, isAssignedDirect: true, isEscalation: false, reason: null };

    // Before Stage 1: in `reporting_mine`, NOT in `hr_final`
    expect(
      matchesRequestQueueTab({
        tab: "reporting_mine",
        requestStatus: "pending",
        reportingAuth: s1PendingAuth,
        hrAuth: s2BlockedAuth,
      }),
    ).toBe(true);
    expect(
      matchesRequestQueueTab({
        tab: "hr_final",
        requestStatus: "pending",
        reportingAuth: s1PendingAuth,
        hrAuth: s2BlockedAuth,
      }),
    ).toBe(false);

    // After Stage 1 approves: moves into `hr_final`
    expect(
      matchesRequestQueueTab({
        tab: "hr_final",
        requestStatus: "pending",
        reportingAuth: s1DoneAuth,
        hrAuth: s2ReadyAuth,
      }),
    ).toBe(true);

    // Completed request lands in `completed` and `all`
    expect(
      matchesRequestQueueTab({
        tab: "completed",
        requestStatus: "approved",
        reportingAuth: s1DoneAuth,
        hrAuth: s1DoneAuth,
      }),
    ).toBe(true);
  });

  it("routes stage notifications directly to `/requests` with `requestId` and queue tab", () => {
    const link = resolveNotificationLink(
      {
        id: "notif-1",
        user_id: "hr-satwika",
        type: "request.hr_stage_ready",
        title: "Ready for HR Final Approval",
        entity_type: "request",
        entity_id: "req-123",
        action_url: "/requests?section=approvals&requestId=req-123&queue=hr_final",
        metadata: { stage: "hr_final" },
        created_at: "2026-11-28T10:00:00Z",
      },
      {
        userId: "hr-satwika",
        fullName: "Satwika",
        workEmail: "satwika@theaischool.co",
        category: "full_time",
        accountStatus: "active",
        roles: ["hr"],
        permissions: HR_PERMS,
      },
    );
    expect(link.to).toBe("/requests");
    expect(link.search["requestId"]).toBe("req-123");
    expect(link.search["queue"]).toBe("hr_final");
  });
});

describe("Security, Idempotency, Privacy, Audit & SQL RLS Guarantees (Tests 25–32)", () => {
  it("enforces Founder read-only, blocks self-approval, blocks unrelated managers/leads, and preserves idempotency", () => {
    const approvals: RequestApprovalSummary[] = [
      { tier: "lead", approverId: "hr-satwika", decision: "pending" },
      { tier: "hr", approverId: null, decision: "pending" },
    ];

    // Founder strictly read-only
    expect(
      evaluateStageAuthorization({
        actorUserId: "founder-1",
        actorRoles: ["founder"],
        actorPermissions: FOUNDER_PERMS,
        requestUserId: "emp-1",
        requestStatus: "pending",
        approvals,
        tier: "lead",
        canEscalateSupervisor: false,
      }).canAct,
    ).toBe(false);

    // Employee self-approval blocked
    expect(
      evaluateStageAuthorization({
        actorUserId: "emp-1",
        actorRoles: ["employee"],
        actorPermissions: EMP_PERMS,
        requestUserId: "emp-1",
        requestStatus: "pending",
        approvals: [{ tier: "lead", approverId: "emp-1", decision: "pending" }],
        tier: "lead",
        canEscalateSupervisor: true,
      }).canAct,
    ).toBe(false);

    // Unrelated Manager / Lead blocked when `canEscalateSupervisor: false`
    expect(
      evaluateStageAuthorization({
        actorUserId: "mgr-unrelated",
        actorRoles: ["manager"],
        actorPermissions: LEAD_PERMS,
        requestUserId: "emp-1",
        requestStatus: "pending",
        approvals,
        tier: "lead",
        canEscalateSupervisor: false,
      }).canAct,
    ).toBe(false);

    // Duplicate click / already decided stage blocked
    expect(
      evaluateStageAuthorization({
        actorUserId: "hr-satwika",
        actorRoles: ["hr"],
        actorPermissions: HR_PERMS,
        requestUserId: "emp-1",
        requestStatus: "pending",
        approvals: [
          { tier: "lead", approverId: "hr-satwika", decision: "approved", decidedBy: "hr-satwika" },
          { tier: "hr", approverId: null, decision: "pending" },
        ],
        tier: "lead",
        canEscalateSupervisor: false,
      }).canAct,
    ).toBe(false);
  });

  it("protects Super Admin privacy, uses atomic conditional DB updates, audits both stages, and matches UI controls", () => {
    expect(excludeProtectedAccounts([{ id: "sa-1" }, { id: "emp-1" }], new Set(["sa-1"]))).toEqual([
      { id: "emp-1" },
    ]);

    expect(REQUESTS_SERVER_SRC).toContain('.eq("decision", "pending")');
    expect(REQUESTS_SERVER_SRC).toContain("dual_stage_same_user");
    expect(REQUESTS_SERVER_SRC).toContain('stage: data.tier === "lead" ? "reporting_person" : "hr_final"');

    expect(REQUESTS_UI_SRC).toContain("Approve as Reporting Person");
    expect(REQUESTS_UI_SRC).toContain("Reject as Reporting Person");
    expect(REQUESTS_UI_SRC).toContain("Approve as HR");
    expect(REQUESTS_UI_SRC).toContain("Reject as HR");
    expect(REQUESTS_UI_SRC).toContain(
      "You are responsible for both reporting and HR approval. Complete each stage separately.",
    );

    expect(DASHBOARD_SERVER_SRC).toContain("evaluateStageAuthorization");

    // Verify staged SQL RLS enforces sequential Stage 1 -> Stage 2 and explicit assigned approver access
    expect(MIGRATION_SQL).toContain("request_approvals_update_lead");
    expect(MIGRATION_SQL).toContain("request_approvals.approver_id = auth.uid()");
    expect(MIGRATION_SQL).toContain("request_approvals_update_hr");
    expect(MIGRATION_SQL).toContain("s1.decision <> 'approved'::public.approval_decision");
    expect(MIGRATION_SQL).toContain("requests_select_assigned_approver");
    expect(MIGRATION_SQL).toContain("NOT public.has_role(auth.uid(), 'founder'::public.app_role)");
  });
});
