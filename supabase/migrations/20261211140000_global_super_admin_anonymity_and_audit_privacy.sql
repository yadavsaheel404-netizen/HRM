-- Global Super Admin Anonymity & Internal Audit Privacy Hardening
-- Ensures non-Super-Admin callers cannot discover Super Admin identity via
-- profile_names(), audit_logs, attendance_manual_corrections, break_policies,
-- invitations, or notifications RLS, while preserving full real actor history
-- in internal immutable audit tables for Super Admin / service_role access.

CREATE OR REPLACE FUNCTION public.profile_names(_ids uuid[])
RETURNS TABLE(id uuid, full_name text, designation text)
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path TO 'public'
AS $function$
  SELECT
    p.id,
    p.full_name,
    p.designation
  FROM public.profiles p
  WHERE p.id = ANY(COALESCE(_ids, ARRAY[]::uuid[]))
    AND (
      auth.uid() IS NULL
      OR public.can_see_protected_identity(p.id, auth.uid())
    )
    AND (
      auth.uid() IS NULL
      OR p.id = auth.uid()
      OR public.has_permission(auth.uid(), 'workforce:read:all')
      OR (public.has_permission(auth.uid(), 'workforce:read:team') AND p.reporting_lead_id = auth.uid())
      OR public.is_work_lead_of(p.id, auth.uid())
      OR public.is_work_lead_of(auth.uid(), p.id)
    );
$function$;

DROP POLICY IF EXISTS audit_logs_protected_privacy_select ON public.audit_logs;
CREATE POLICY audit_logs_protected_privacy_select
  ON public.audit_logs
  AS RESTRICTIVE
  FOR SELECT
  TO authenticated
  USING (
    (actor_id IS NULL OR public.can_see_protected_identity(actor_id, auth.uid()))
    AND NOT (
      entity_type = 'profile'
      AND entity_id IS NOT NULL
      AND entity_id ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
      AND NOT public.can_see_protected_identity(entity_id::uuid, auth.uid())
    )
  );

DROP POLICY IF EXISTS manual_corrections_protected_actor_select ON public.attendance_manual_corrections;
CREATE POLICY manual_corrections_protected_actor_select
  ON public.attendance_manual_corrections
  AS RESTRICTIVE
  FOR SELECT
  TO authenticated
  USING (
    (user_id IS NULL OR public.can_see_protected_identity(user_id, auth.uid()))
    AND (actor_id IS NULL OR public.can_see_protected_identity(actor_id, auth.uid()))
    AND (
      secondary_approver_id IS NULL
      OR public.can_see_protected_identity(secondary_approver_id, auth.uid())
    )
  );

DROP POLICY IF EXISTS break_policies_protected_privacy_select ON public.break_policies;
CREATE POLICY break_policies_protected_privacy_select
  ON public.break_policies
  AS RESTRICTIVE
  FOR SELECT
  TO authenticated
  USING (user_id IS NULL OR public.can_see_protected_identity(user_id, auth.uid()));

DROP POLICY IF EXISTS invitations_protected_privacy_select ON public.invitations;
CREATE POLICY invitations_protected_privacy_select
  ON public.invitations
  AS RESTRICTIVE
  FOR SELECT
  TO authenticated
  USING (
    (
      role <> 'super_admin'
      OR (auth.uid() IS NOT NULL AND public.has_role(auth.uid(), 'super_admin'))
    )
    AND (
      invited_user_id IS NULL
      OR public.can_see_protected_identity(invited_user_id, auth.uid())
    )
  );

DROP POLICY IF EXISTS notifications_protected_privacy_select ON public.notifications;
CREATE POLICY notifications_protected_privacy_select
  ON public.notifications
  AS RESTRICTIVE
  FOR SELECT
  TO authenticated
  USING (public.can_see_protected_identity(user_id, auth.uid()));

NOTIFY pgrst, 'reload schema';
