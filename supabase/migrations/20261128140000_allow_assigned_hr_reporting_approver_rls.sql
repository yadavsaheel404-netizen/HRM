-- ============================================================================
-- Migration: Allow Explicitly Assigned HR Reporting Approvers + Enforce
-- Sequential Two-Stage Approval Order at RLS Level
-- Staging migration (apply only after owner approval).
-- Does NOT modify existing request_approvals, requests, roles, or profiles.
-- ============================================================================

-- 1. Explicitly assigned Stage 1 reporting approvers (including HR users assigned
--    as reporting_lead_id) must be able to view the underlying request row.
DROP POLICY IF EXISTS requests_select_assigned_approver ON public.requests;
CREATE POLICY requests_select_assigned_approver
  ON public.requests
  FOR SELECT TO authenticated
  USING (
    EXISTS (
      SELECT 1
      FROM public.request_approvals ra
      WHERE ra.request_id = requests.id
        AND ra.tier = 'lead'::public.approval_tier
        AND ra.approver_id = auth.uid()
    )
  );

-- 2. Stage 1 ('lead') update policy:
--    - Denies self-approval and Founder edits
--    - Allows update ONLY when decision is still 'pending' and request is 'pending'
--    - Authorizes EITHER the explicitly assigned Stage 1 approver (`approver_id = auth.uid()`)
--      OR an authorized lead/supervisor escalation (`requests:approve:lead` + subordinate scope)
--    - Never grants unassigned HR users blanket Stage 1 access
DROP POLICY IF EXISTS request_approvals_update_lead ON public.request_approvals;
CREATE POLICY request_approvals_update_lead
  ON public.request_approvals
  FOR UPDATE TO authenticated
  USING (
    tier = 'lead'::public.approval_tier
    AND decision = 'pending'::public.approval_decision
    AND NOT public.has_role(auth.uid(), 'founder'::public.app_role)
    AND EXISTS (
      SELECT 1
      FROM public.requests r
      WHERE r.id = request_approvals.request_id
        AND r.user_id <> auth.uid()
        AND r.status = 'pending'::public.request_status
        AND (
          request_approvals.approver_id = auth.uid()
          OR (
            public.has_permission(auth.uid(), 'requests:approve:lead'::text)
            AND public.can_review_subordinate_or_escalate(r.user_id, auth.uid())
          )
        )
    )
  )
  WITH CHECK (
    tier = 'lead'::public.approval_tier
    AND NOT public.has_role(auth.uid(), 'founder'::public.app_role)
    AND EXISTS (
      SELECT 1
      FROM public.requests r
      WHERE r.id = request_approvals.request_id
        AND r.user_id <> auth.uid()
    )
  );

-- 3. Stage 2 ('hr') update policy:
--    - Denies self-approval and Founder edits
--    - Requires `requests:approve:hr`
--    - Enforces sequential policy: Stage 2 cannot be decided while a Stage 1 row
--      is still 'pending' or already 'rejected'
DROP POLICY IF EXISTS request_approvals_update_hr ON public.request_approvals;
CREATE POLICY request_approvals_update_hr
  ON public.request_approvals
  FOR UPDATE TO authenticated
  USING (
    tier = 'hr'::public.approval_tier
    AND decision = 'pending'::public.approval_decision
    AND NOT public.has_role(auth.uid(), 'founder'::public.app_role)
    AND public.has_permission(auth.uid(), 'requests:approve:hr'::text)
    AND EXISTS (
      SELECT 1
      FROM public.requests r
      WHERE r.id = request_approvals.request_id
        AND r.user_id <> auth.uid()
        AND r.status = 'pending'::public.request_status
    )
    AND NOT EXISTS (
      SELECT 1
      FROM public.request_approvals s1
      WHERE s1.request_id = request_approvals.request_id
        AND s1.tier = 'lead'::public.approval_tier
        AND s1.decision <> 'approved'::public.approval_decision
    )
  )
  WITH CHECK (
    tier = 'hr'::public.approval_tier
    AND NOT public.has_role(auth.uid(), 'founder'::public.app_role)
    AND EXISTS (
      SELECT 1
      FROM public.requests r
      WHERE r.id = request_approvals.request_id
        AND r.user_id <> auth.uid()
    )
  );

-- 4. Requests overall-status update policy:
--    - Allows explicitly assigned Stage 1 reporting approvers (e.g. HR assigned as
--      reporting_lead_id) to recalculate and update parent `requests.status` / `decided_at`
--    - Keeps Founder strictly read-only and blocks self-approval
DROP POLICY IF EXISTS requests_update_approver ON public.requests;
CREATE POLICY requests_update_approver
  ON public.requests
  FOR UPDATE TO authenticated
  USING (
    user_id <> auth.uid()
    AND NOT public.has_role(auth.uid(), 'founder'::public.app_role)
    AND (
      public.has_permission(auth.uid(), 'requests:approve:hr'::text)
      OR (
        public.has_permission(auth.uid(), 'requests:approve:lead'::text)
        AND public.can_review_subordinate_or_escalate(user_id, auth.uid())
      )
      OR EXISTS (
        SELECT 1
        FROM public.request_approvals ra
        WHERE ra.request_id = requests.id
          AND ra.tier = 'lead'::public.approval_tier
          AND ra.approver_id = auth.uid()
      )
    )
  )
  WITH CHECK (
    user_id <> auth.uid()
    AND NOT public.has_role(auth.uid(), 'founder'::public.app_role)
    AND (
      public.has_permission(auth.uid(), 'requests:approve:hr'::text)
      OR (
        public.has_permission(auth.uid(), 'requests:approve:lead'::text)
        AND public.can_review_subordinate_or_escalate(user_id, auth.uid())
      )
      OR EXISTS (
        SELECT 1
        FROM public.request_approvals ra
        WHERE ra.request_id = requests.id
          AND ra.tier = 'lead'::public.approval_tier
          AND ra.approver_id = auth.uid()
      )
    )
  );
