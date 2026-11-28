-- ============================================================================
-- Migration: Fix PostgreSQL RLS Infinite Recursion (42P17) on `public.requests`
-- and `public.request_approvals`
--
-- Root cause:
--   `requests_select_assigned_approver` & `requests_update_approver` on
--   `public.requests` directly queried `public.request_approvals`, while
--   `request_approvals_select` on `public.request_approvals` directly queried
--   `public.requests`, forming a circular RLS dependency (`requests` ->
--   `request_approvals` -> `requests` => SQLSTATE 42P17).
--   Additionally, `request_approvals_update_hr` directly subqueried
--   `public.request_approvals` inside its own policy.
--
-- Fix:
--   Move those cross/self lookups into narrowly scoped `SECURITY DEFINER`
--   read-only boolean predicates with `SET search_path = public`, breaking
--   every RLS cycle while enforcing identical strict role & assignment rules.
-- ============================================================================

-- 1. Narrowly scoped SECURITY DEFINER helper: checks ONLY whether `_user_id`
--    is explicitly assigned as the Stage 1 reporting approver on `_request_id`.
CREATE OR REPLACE FUNCTION public.is_assigned_request_reporting_approver(
  _request_id uuid,
  _user_id uuid
)
RETURNS boolean
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public
AS $$
  SELECT _request_id IS NOT NULL
     AND _user_id IS NOT NULL
     AND EXISTS (
       SELECT 1
       FROM public.request_approvals ra
       WHERE ra.request_id = _request_id
         AND ra.tier = 'lead'::public.approval_tier
         AND ra.approver_id = _user_id
     );
$$;

REVOKE ALL ON FUNCTION public.is_assigned_request_reporting_approver(uuid, uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.is_assigned_request_reporting_approver(uuid, uuid) TO authenticated, service_role;

-- 2. Narrowly scoped SECURITY DEFINER helper: checks ONLY whether Stage 1
--    ('lead') is cleared (absent or already 'approved') before Stage 2 ('hr')
--    can act, avoiding self-referential RLS checks on `public.request_approvals`.
CREATE OR REPLACE FUNCTION public.request_stage1_is_cleared_for_hr(
  _request_id uuid
)
RETURNS boolean
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public
AS $$
  SELECT _request_id IS NOT NULL
     AND NOT EXISTS (
       SELECT 1
       FROM public.request_approvals s1
       WHERE s1.request_id = _request_id
         AND s1.tier = 'lead'::public.approval_tier
         AND s1.decision <> 'approved'::public.approval_decision
     );
$$;

REVOKE ALL ON FUNCTION public.request_stage1_is_cleared_for_hr(uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.request_stage1_is_cleared_for_hr(uuid) TO authenticated, service_role;

-- 3. Break cycle on `public.requests` SELECT policy
DROP POLICY IF EXISTS requests_select_assigned_approver ON public.requests;
CREATE POLICY requests_select_assigned_approver
  ON public.requests
  FOR SELECT TO authenticated
  USING (public.is_assigned_request_reporting_approver(id, auth.uid()));

-- 4. Break cycle on `public.requests` UPDATE policy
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
      OR public.is_assigned_request_reporting_approver(id, auth.uid())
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
      OR public.is_assigned_request_reporting_approver(id, auth.uid())
    )
  );

-- 5. Replace direct self-lookup on `public.request_approvals` Stage 2 UPDATE policy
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
    AND public.request_stage1_is_cleared_for_hr(request_approvals.request_id)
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
