-- =====================================================================
-- The AI School HRM — Global Super Admin Identity Privacy (Non-Recursive RLS)
--
-- Adds RESTRICTIVE SELECT RLS policies across remaining employee-linked tables
-- using the SECURITY DEFINER helper public.can_see_protected_identity(..., auth.uid()).
-- Because can_see_protected_identity only queries user_roles as owner, there is
-- zero PostgreSQL 42P17 RLS recursion risk.
--
-- Rollback instructions:
--   DROP POLICY IF EXISTS *_protected_privacy_select ON each table listed below.
-- =====================================================================

-- 1. requests
DROP POLICY IF EXISTS requests_protected_privacy_select ON public.requests;
CREATE POLICY requests_protected_privacy_select
  ON public.requests AS RESTRICTIVE FOR SELECT TO authenticated
  USING (public.can_see_protected_identity(user_id, auth.uid()));

-- 2. break_requests
DROP POLICY IF EXISTS break_requests_protected_privacy_select ON public.break_requests;
CREATE POLICY break_requests_protected_privacy_select
  ON public.break_requests AS RESTRICTIVE FOR SELECT TO authenticated
  USING (public.can_see_protected_identity(user_id, auth.uid()));

-- 3. relieving_cases
DROP POLICY IF EXISTS relieving_cases_protected_privacy_select ON public.relieving_cases;
CREATE POLICY relieving_cases_protected_privacy_select
  ON public.relieving_cases AS RESTRICTIVE FOR SELECT TO authenticated
  USING (public.can_see_protected_identity(user_id, auth.uid()));

-- 4. automation_flags
DROP POLICY IF EXISTS automation_flags_protected_privacy_select ON public.automation_flags;
CREATE POLICY automation_flags_protected_privacy_select
  ON public.automation_flags AS RESTRICTIVE FOR SELECT TO authenticated
  USING (public.can_see_protected_identity(user_id, auth.uid()));

-- 5. project_allocations
DROP POLICY IF EXISTS project_allocations_protected_privacy_select ON public.project_allocations;
CREATE POLICY project_allocations_protected_privacy_select
  ON public.project_allocations AS RESTRICTIVE FOR SELECT TO authenticated
  USING (public.can_see_protected_identity(user_id, auth.uid()));

-- 6. department_managers
DROP POLICY IF EXISTS department_managers_protected_privacy_select ON public.department_managers;
CREATE POLICY department_managers_protected_privacy_select
  ON public.department_managers AS RESTRICTIVE FOR SELECT TO authenticated
  USING (public.can_see_protected_identity(manager_id, auth.uid()));

-- 7. employee_records (closes permissive FOR ALL bypass by HR/Admin)
DROP POLICY IF EXISTS employee_records_protected_privacy_select ON public.employee_records;
CREATE POLICY employee_records_protected_privacy_select
  ON public.employee_records AS RESTRICTIVE FOR SELECT TO authenticated
  USING (profile_id IS NULL OR public.can_see_protected_identity(profile_id, auth.uid()));

-- 8. employee_employment_history (non-recursive SECURITY DEFINER lookup via record_id -> employee_records.profile_id)
CREATE OR REPLACE FUNCTION public.can_see_employee_record_history(_record_id uuid, _viewer uuid DEFAULT auth.uid())
RETURNS boolean
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path TO 'public'
AS $$
  SELECT COALESCE(
    (
      SELECT (er.profile_id IS NULL OR public.can_see_protected_identity(er.profile_id, _viewer))
      FROM public.employee_records er
      WHERE er.id = _record_id
    ),
    true
  );
$$;

REVOKE ALL ON FUNCTION public.can_see_employee_record_history(uuid, uuid) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.can_see_employee_record_history(uuid, uuid) TO authenticated, service_role;

DROP POLICY IF EXISTS employee_employment_history_protected_privacy_select ON public.employee_employment_history;
CREATE POLICY employee_employment_history_protected_privacy_select
  ON public.employee_employment_history AS RESTRICTIVE FOR SELECT TO authenticated
  USING (public.can_see_employee_record_history(record_id, auth.uid()));

-- 9. shift_policies (employee-specific rows remain private)
DROP POLICY IF EXISTS shift_policies_protected_privacy_select ON public.shift_policies;
CREATE POLICY shift_policies_protected_privacy_select
  ON public.shift_policies AS RESTRICTIVE FOR SELECT TO authenticated
  USING (user_id IS NULL OR public.can_see_protected_identity(user_id, auth.uid()));

NOTIFY pgrst, 'reload schema';
