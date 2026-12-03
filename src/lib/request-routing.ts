// Pure routing rules for leave / WFH / attendance-correction requests.
//
//   Employee (or intern / freelancer / trainer) → reporting LEAD **and** HR.
//     Both decisions are independently required; the request is only approved
//     once both say yes, and a single rejection rejects it.
//   Lead → HR only. A lead's request never routes to another lead.
//   HR / admin tier (admin / founder / super admin) → HR only.
//   Staff with NO reporting lead → BLOCKED. Routing to HR alone would quietly
//     drop the Lead approval the spec requires, so the request is refused.

import { isAdminTier, isLeadSubmitter } from "./approval-routing";

/** HR / executive / admin-tier staff have no lead tier above them. */
function routesToHrOnly(roles: AppRole[]): boolean {
  return (
    isLeadSubmitter(roles) ||
    isAdminTier(roles) ||
    roles.includes("hr") ||
    roles.includes("founder")
  );
}
import type { AppRole } from "./permissions";

export type RequestTier = "lead" | "hr";

export type RequestRoute = {
  tiers: RequestTier[];
  leadApproverId: string | null;
  reason: string;
  /**
   * True when the request MUST NOT be created: a staff submitter with no
   * resolvable reporting lead. Routing to HR alone would silently drop the
   * Lead approval the spec requires, so we fail instead of downgrading.
   */
  blocked: boolean;
  blockedReason?: string;
};

export const NO_REPORTING_LEAD_MESSAGE =
  "Your reporting lead isn't set yet, so this request can't be routed for approval. Ask HR or your admin to assign your reporting lead, then submit again.";

export function routeRequest(input: {
  submitterRoles: AppRole[];
  reportingLeadId: string | null;
}): RequestRoute {
  const { submitterRoles, reportingLeadId } = input;

  if (routesToHrOnly(submitterRoles)) {
    return {
      tiers: ["hr"],
      leadApproverId: null,
      reason: "Lead / HR / admin-tier requests route to HR only, never to another lead.",
      blocked: false,
    };
  }

  if (!reportingLeadId) {
    return {
      tiers: [],
      leadApproverId: null,
      reason:
        "Staff requests need a reporting lead. None is assigned, so the request is blocked rather than downgraded to HR-only.",
      blocked: true,
      blockedReason: NO_REPORTING_LEAD_MESSAGE,
    };
  }

  return {
    tiers: ["lead", "hr"],
    leadApproverId: reportingLeadId,
    reason: "Staff requests need the reporting lead AND HR to approve independently.",
    blocked: false,
  };
}


/** Overall request status from the decision rows. Rejection by anyone wins. */
export function resolveRequestStatus(
  decisions: { decision: "pending" | "approved" | "rejected" }[],
): "pending" | "approved" | "rejected" {
  if (decisions.some((d) => d.decision === "rejected")) return "rejected";
  if (decisions.length > 0 && decisions.every((d) => d.decision === "approved")) return "approved";
  return "pending";
}

/**
 * True when this person is staff who WILL be blocked from submitting requests
 * because no reporting lead is assigned. Leads and admin-tier people route to
 * HR by design, so they never need one.
 */
export function needsReportingLead(input: {
  roles: string[];
  employmentStatus?: string | null;
  reportingLeadId?: string | null;
}): boolean {
  const roles = input.roles as AppRole[];
  if (routesToHrOnly(roles)) return false;
  if (input.employmentStatus && input.employmentStatus !== "active") return false;
  return !input.reportingLeadId;
}

export type ApprovalDecisionValue = "pending" | "approved" | "rejected";

export type RequestApprovalSummary = {
  tier: RequestTier;
  approverId: string | null;
  decision: ApprovalDecisionValue;
  decidedBy?: string | null | undefined;
};

export type StageAuthEvaluation = {
  canAct: boolean;
  isAssignedDirect: boolean;
  isEscalation: boolean;
  reason: string | null;
};

export type RequestQueueTab =
  | "reporting_mine"
  | "hr_final"
  | "withdrawal_reviews"
  | "all"
  | "completed";

/** True for legacy requests where HR approved Stage 2 before Stage 1 was completed. */
export function isLegacyOutOfOrderApproval(
  approvals: readonly RequestApprovalSummary[],
): boolean {
  const stage1 = approvals.find((a) => a.tier === "lead");
  const stage2 = approvals.find((a) => a.tier === "hr");
  return stage1?.decision === "pending" && stage2?.decision === "approved";
}

/**
 * Evaluates whether `actorUserId` is authorized to act on a specific request stage
 * (`lead` = Stage 1 Reporting Person Approval, `hr` = Stage 2 Final HR Approval).
 *
 * Enforces:
 * - No self-approval (`actorUserId === requestUserId` denied)
 * - Founder strictly read-only
 * - Stage 1 depends on explicit `approverId === actorUserId` assignment (including HR
 *   acting as reporting person) OR authorized `requests:approve:lead` escalation — NEVER
 *   unrestricted HR bypass for unassigned requests
 * - Stage 2 requires `requests:approve:hr` AND enforces sequential completion of Stage 1
 *   when Stage 1 is present
 */
export function evaluateStageAuthorization(args: {
  actorUserId: string;
  actorRoles: readonly string[];
  actorPermissions: readonly string[];
  requestUserId: string;
  requestStatus: string;
  approvals: readonly RequestApprovalSummary[];
  tier: RequestTier;
  canEscalateSupervisor: boolean;
}): StageAuthEvaluation {
  const {
    actorUserId,
    actorRoles,
    actorPermissions,
    requestUserId,
    requestStatus,
    approvals,
    tier,
    canEscalateSupervisor,
  } = args;

  if (requestStatus !== "pending") {
    return {
      canAct: false,
      isAssignedDirect: false,
      isEscalation: false,
      reason: "This request is already finalized.",
    };
  }

  if (!actorUserId || actorUserId === requestUserId) {
    return {
      canAct: false,
      isAssignedDirect: false,
      isEscalation: false,
      reason: "You cannot approve or reject your own request.",
    };
  }

  if (actorRoles.includes("founder")) {
    return {
      canAct: false,
      isAssignedDirect: false,
      isEscalation: false,
      reason: "Founder accounts have read-only oversight.",
    };
  }

  const stage = approvals.find((a) => a.tier === tier);
  if (!stage) {
    return {
      canAct: false,
      isAssignedDirect: false,
      isEscalation: false,
      reason: "This request does not require a decision at this stage.",
    };
  }

  if (stage.decision !== "pending") {
    return {
      canAct: false,
      isAssignedDirect: false,
      isEscalation: false,
      reason: "This stage decision has already been recorded.",
    };
  }

  if (tier === "lead") {
    if (stage.approverId !== null && stage.approverId === actorUserId) {
      return {
        canAct: true,
        isAssignedDirect: true,
        isEscalation: false,
        reason: null,
      };
    }

    if (actorPermissions.includes("requests:approve:lead") && canEscalateSupervisor) {
      return {
        canAct: true,
        isAssignedDirect: false,
        isEscalation: true,
        reason: null,
      };
    }

    return {
      canAct: false,
      isAssignedDirect: false,
      isEscalation: false,
      reason:
        "Only the assigned reporting person (or authorized supervisor escalation) may act on Stage 1.",
    };
  }

  // Stage 2: Final HR Approval
  if (!actorPermissions.includes("requests:approve:hr")) {
    return {
      canAct: false,
      isAssignedDirect: false,
      isEscalation: false,
      reason: "HR approval permission is required for Stage 2.",
    };
  }

  const stage1 = approvals.find((a) => a.tier === "lead");
  if (stage1 && stage1.decision === "pending") {
    return {
      canAct: false,
      isAssignedDirect: false,
      isEscalation: false,
      reason: "Awaiting reporting approval.",
    };
  }
  if (stage1 && stage1.decision === "rejected") {
    return {
      canAct: false,
      isAssignedDirect: false,
      isEscalation: false,
      reason: "Rejected at reporting approval stage.",
    };
  }

  return {
    canAct: true,
    isAssignedDirect: true,
    isEscalation: false,
    reason: null,
  };
}

/** True when the viewer is both the assigned Stage 1 Reporting Approver and an authorized Stage 2 HR Approver. */
export function isDualStageApproverForRequest(args: {
  actorUserId: string;
  actorRoles: readonly string[];
  actorPermissions: readonly string[];
  requestUserId: string;
  approvals: readonly RequestApprovalSummary[];
}): boolean {
  const { actorUserId, actorRoles, actorPermissions, requestUserId, approvals } = args;
  if (!actorUserId || actorUserId === requestUserId || actorRoles.includes("founder")) {
    return false;
  }
  if (!actorPermissions.includes("requests:approve:hr")) return false;
  const stage1 = approvals.find((a) => a.tier === "lead");
  const stage2 = approvals.find((a) => a.tier === "hr");
  return Boolean(stage1 && stage1.approverId === actorUserId && stage2);
}

/** Classifies a request cleanly for the HR Approvals queue tabs. */
export function matchesRequestQueueTab(args: {
  tab: RequestQueueTab;
  requestStatus: string;
  reportingAuth: StageAuthEvaluation;
  hrAuth: StageAuthEvaluation;
  withdrawalStatus?: string | null;
  canReviewWithdrawal?: boolean;
}): boolean {
  const {
    tab,
    requestStatus,
    reportingAuth,
    hrAuth,
    withdrawalStatus = "none",
    canReviewWithdrawal = false,
  } = args;
  const hasPendingWithdrawal =
    requestStatus === "approved" && withdrawalStatus === "pending_hr_review";

  if (tab === "reporting_mine") {
    return requestStatus === "pending" && reportingAuth.canAct;
  }
  if (tab === "hr_final") {
    return requestStatus === "pending" && hrAuth.canAct;
  }
  if (tab === "withdrawal_reviews") {
    return hasPendingWithdrawal && canReviewWithdrawal;
  }
  if (tab === "completed") {
    return requestStatus !== "pending" && !hasPendingWithdrawal;
  }
  return true;
}
