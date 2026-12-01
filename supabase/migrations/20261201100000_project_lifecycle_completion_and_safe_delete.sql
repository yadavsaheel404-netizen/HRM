-- =====================================================================
-- The AI School HRM — Project Lifecycle Completion & Safe Delete
--
-- Rollback instructions:
--   1. Re-create previous guard_project_allocation(), guard_allocation_acknowledgment(),
--      can_log_work(), can_log_annotation_work(), can_view_project(), and projects_delete policy.
--   2. Drop index idx_projects_active_visible and added lifecycle columns (only if unused).
--   No existing project, allocation, task entry, EOD, or attendance row is mutated or deleted.
-- =====================================================================

ALTER TABLE public.projects
  ADD COLUMN IF NOT EXISTS completed_at timestamptz NULL,
  ADD COLUMN IF NOT EXISTS completed_by uuid NULL REFERENCES public.profiles(id) ON DELETE SET NULL,
  ADD COLUMN IF NOT EXISTS effective_completion_date date NULL,
  ADD COLUMN IF NOT EXISTS completion_notes text NULL,
  ADD COLUMN IF NOT EXISTS reopened_at timestamptz NULL,
  ADD COLUMN IF NOT EXISTS reopened_by uuid NULL REFERENCES public.profiles(id) ON DELETE SET NULL,
  ADD COLUMN IF NOT EXISTS reopen_reason text NULL,
  ADD COLUMN IF NOT EXISTS deleted_at timestamptz NULL,
  ADD COLUMN IF NOT EXISTS deleted_by uuid NULL REFERENCES public.profiles(id) ON DELETE SET NULL,
  ADD COLUMN IF NOT EXISTS delete_reason text NULL,
  ADD COLUMN IF NOT EXISTS delete_mode text NULL;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conrelid = 'public.projects'::regclass
      AND conname = 'projects_delete_mode_check'
  ) THEN
    ALTER TABLE public.projects
      ADD CONSTRAINT projects_delete_mode_check
      CHECK (delete_mode IS NULL OR delete_mode IN ('soft_archive', 'hard_delete'));
  END IF;
END $$;

CREATE INDEX IF NOT EXISTS idx_projects_active_visible
  ON public.projects (status, created_at DESC)
  WHERE deleted_at IS NULL;

-- 1. Enforce project status = 'active' AND deleted_at IS NULL inside work-logging RPCs
CREATE OR REPLACE FUNCTION public.can_log_work(
  _user_id uuid,
  _project_id uuid,
  _on_date date DEFAULT public.current_ist_date()
)
RETURNS boolean
LANGUAGE plpgsql
STABLE SECURITY DEFINER
SET search_path TO 'public'
AS $function$
DECLARE caller uuid := auth.uid();
BEGIN
  IF caller IS NOT NULL AND NOT (
       _user_id = caller
       OR public.has_permission(caller, 'allocations:read:all')
       OR (public.has_permission(caller, 'allocations:read:team') AND public.is_supervisor_of(_user_id, caller))
     ) THEN
    RAISE EXCEPTION 'Not authorised.';
  END IF;

  RETURN EXISTS (
    SELECT 1
    FROM public.project_allocations a
    JOIN public.projects pr ON pr.id = a.project_id
    WHERE a.user_id = _user_id
      AND a.project_id = _project_id
      AND a.status = 'active'
      AND a.acknowledged_at IS NOT NULL
      AND a.start_date <= _on_date
      AND (a.end_date IS NULL OR a.end_date >= _on_date)
      AND pr.status = 'active'
      AND pr.deleted_at IS NULL
  );
END;
$function$;

CREATE OR REPLACE FUNCTION public.can_log_annotation_work(
  _user_id uuid,
  _project_id uuid,
  _on_date date DEFAULT public.current_ist_date()
)
RETURNS boolean
LANGUAGE plpgsql
STABLE SECURITY DEFINER
SET search_path TO 'public'
AS $function$
DECLARE caller uuid := auth.uid();
BEGIN
  IF caller IS NOT NULL AND NOT (
       _user_id = caller
       OR public.has_permission(caller, 'allocations:read:all')
       OR (public.has_permission(caller, 'allocations:read:team') AND public.is_supervisor_of(_user_id, caller))
     ) THEN
    RAISE EXCEPTION 'Not authorised.';
  END IF;

  RETURN public.is_annotation_contributor(_user_id)
     AND EXISTS (
       SELECT 1
       FROM public.project_allocations a
       JOIN public.projects pr ON pr.id = a.project_id
       WHERE a.user_id = _user_id
         AND a.project_id = _project_id
         AND a.status = 'active'
         AND a.acknowledged_at IS NOT NULL
         AND a.start_date <= _on_date
         AND (a.end_date IS NULL OR a.end_date >= _on_date)
         AND pr.work_type = 'annotation'
         AND pr.status = 'active'
         AND pr.deleted_at IS NULL
     );
END;
$function$;

-- 2. Prevent creating/reactivating allocations on completed, archived, or soft-deleted projects
CREATE OR REPLACE FUNCTION public.guard_project_allocation()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'public'
AS $function$
DECLARE
  pr_status public.project_status;
  pr_deleted_at timestamptz;
BEGIN
  IF NEW.status = 'ended' THEN
    RETURN NEW;
  END IF;

  SELECT pr.status, pr.deleted_at
    INTO pr_status, pr_deleted_at
  FROM public.projects pr
  WHERE pr.id = NEW.project_id;

  IF NOT FOUND OR pr_deleted_at IS NOT NULL THEN
    RAISE EXCEPTION 'Cannot allocate staff to a removed or deleted project.'
      USING ERRCODE = '42501';
  END IF;

  IF pr_status IN ('completed', 'archived') THEN
    RAISE EXCEPTION 'Cannot allocate or reactivate staff on a % project.', pr_status
      USING ERRCODE = '42501';
  END IF;

  IF public.is_protected_account(NEW.user_id) THEN
    RAISE EXCEPTION 'System administrator accounts cannot be allocated to projects.'
      USING ERRCODE = '42501';
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM public.profiles p
    WHERE p.id = NEW.user_id AND p.employment_status = 'active'
  ) THEN
    RAISE EXCEPTION 'Only active employees can be allocated to projects.'
      USING ERRCODE = '42501';
  END IF;

  RETURN NEW;
END;
$function$;

-- 3. Prevent acknowledging allocations that belong to non-active or deleted projects
CREATE OR REPLACE FUNCTION public.guard_allocation_acknowledgment()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'public'
AS $function$
DECLARE
  caller uuid := auth.uid();
  manager boolean := false;
  pr_status public.project_status;
  pr_deleted_at timestamptz;
BEGIN
  IF caller IS NULL THEN
    RETURN NEW;
  END IF;

  manager := public.has_permission(caller, 'allocations:manage:all')
          OR (
            public.has_permission(caller, 'allocations:manage:team')
            AND public.can_manage_project(NEW.project_id, caller)
          );

  IF NEW.acknowledged_at IS DISTINCT FROM OLD.acknowledged_at THEN
    IF OLD.acknowledged_at IS NOT NULL THEN
      RAISE EXCEPTION 'An acknowledgment cannot be changed once recorded.';
    END IF;
    IF caller <> NEW.user_id OR NEW.acknowledged_by IS DISTINCT FROM caller THEN
      RAISE EXCEPTION 'Only the assigned person can acknowledge this allocation.';
    END IF;

    SELECT pr.status, pr.deleted_at
      INTO pr_status, pr_deleted_at
    FROM public.projects pr
    WHERE pr.id = NEW.project_id;

    IF pr_deleted_at IS NOT NULL OR pr_status <> 'active' THEN
      RAISE EXCEPTION 'Cannot acknowledge an allocation because the project is no longer active.'
        USING ERRCODE = '42501';
    END IF;
  END IF;

  IF NEW.acknowledged_by IS DISTINCT FROM OLD.acknowledged_by
     AND NEW.acknowledged_by IS DISTINCT FROM caller THEN
    RAISE EXCEPTION 'Only the assigned person can acknowledge this allocation.';
  END IF;

  IF NOT manager THEN
    IF caller <> OLD.user_id THEN
      RAISE EXCEPTION 'You cannot modify this allocation.';
    END IF;
    IF NEW.project_id IS DISTINCT FROM OLD.project_id
       OR NEW.user_id IS DISTINCT FROM OLD.user_id
       OR NEW.reporting_lead_id IS DISTINCT FROM OLD.reporting_lead_id
       OR NEW.role_in_project IS DISTINCT FROM OLD.role_in_project
       OR NEW.start_date IS DISTINCT FROM OLD.start_date
       OR NEW.end_date IS DISTINCT FROM OLD.end_date
       OR NEW.hours_per_day IS DISTINCT FROM OLD.hours_per_day
       OR NEW.allocation_pct IS DISTINCT FROM OLD.allocation_pct
       OR NEW.daily_task_target IS DISTINCT FROM OLD.daily_task_target
       OR NEW.quality_target_pct IS DISTINCT FROM OLD.quality_target_pct
       OR NEW.max_rejection_rate_pct IS DISTINCT FROM OLD.max_rejection_rate_pct
       OR NEW.allocated_by IS DISTINCT FROM OLD.allocated_by
       OR NEW.over_allocation_override IS DISTINCT FROM OLD.over_allocation_override THEN
      RAISE EXCEPTION 'You can only acknowledge this allocation, not change its terms.';
    END IF;
    IF NEW.status IS DISTINCT FROM OLD.status
       AND NOT (OLD.status = 'pending_acknowledgment' AND NEW.status = 'active') THEN
      RAISE EXCEPTION 'You cannot change the status of this allocation.';
    END IF;
  END IF;

  RETURN NEW;
END;
$function$;

-- 4. Hide soft-deleted projects from ordinary viewers while keeping Super Admin visibility
CREATE OR REPLACE FUNCTION public.can_view_project(_project_id uuid, _user_id uuid)
RETURNS boolean
LANGUAGE sql
STABLE SECURITY DEFINER
SET search_path TO 'public'
AS $function$
  SELECT EXISTS (
    SELECT 1
    FROM public.projects pr
    WHERE pr.id = _project_id
      AND (pr.deleted_at IS NULL OR public.has_role(_user_id, 'super_admin'))
  )
  AND (
    public.has_permission(_user_id, 'projects:read:all')
    OR (
      public.has_permission(_user_id, 'projects:read:team')
      AND (
        public.is_project_lead(_project_id, _user_id)
        OR EXISTS (
          SELECT 1
          FROM public.projects p
          WHERE p.id = _project_id
            AND (
              p.project_manager_id = _user_id
              OR p.created_by = _user_id
              OR public.is_department_manager(p.department_id, _user_id)
            )
        )
      )
    )
    OR public.is_allocated_to_project(_project_id, _user_id)
  );
$function$;

-- 5. Align projects_delete RLS policy with can_manage_project (Super Admin, Admin, or authorized Manager)
DROP POLICY IF EXISTS projects_delete ON public.projects;
CREATE POLICY projects_delete
  ON public.projects
  FOR DELETE
  TO authenticated
  USING (public.can_manage_project(id, auth.uid()));

NOTIFY pgrst, 'reload schema';
