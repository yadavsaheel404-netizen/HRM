-- =====================================================================
-- The AI School HRM — Remove Allocation Percentage Restrictions
--
-- Non-destructive compatibility migration:
--   * Keeps historical allocation_pct values untouched for archival integrity.
--   * Makes project_allocations.allocation_pct optional (nullable, DEFAULT NULL).
--   * Removes percentage caps & "capacity_full" blocking from candidate lookup RPC.
--   * Excludes completed / archived / soft-deleted projects from active staffing counts.
--
-- Rollback instructions:
--   1. Re-apply NOT NULL + DEFAULT 100 on allocation_pct (after coalescing NULLs to 100).
--   2. Restore previous allocation_pct_used() and get_project_allocation_candidates().
-- =====================================================================

ALTER TABLE public.project_allocations
  DROP CONSTRAINT IF EXISTS project_allocations_allocation_pct_check;

ALTER TABLE public.project_allocations
  ALTER COLUMN allocation_pct DROP NOT NULL,
  ALTER COLUMN allocation_pct SET DEFAULT NULL;

ALTER TABLE public.project_allocations
  ADD CONSTRAINT project_allocations_allocation_pct_check
  CHECK (allocation_pct IS NULL OR (allocation_pct > (0)::numeric AND allocation_pct <= (100)::numeric));

-- Legacy RPC preserved for compatibility, scoped strictly to active projects
CREATE OR REPLACE FUNCTION public.allocation_pct_used(
  _user_id uuid,
  _on_date date DEFAULT public.current_ist_date(),
  _exclude_allocation uuid DEFAULT NULL::uuid
)
RETURNS numeric
LANGUAGE plpgsql
STABLE SECURITY DEFINER
SET search_path TO 'public'
AS $function$
DECLARE
  caller uuid := auth.uid();
  total numeric;
BEGIN
  IF caller IS NOT NULL AND NOT (
       _user_id = caller
       OR public.has_permission(caller, 'allocations:manage:all')
       OR public.has_permission(caller, 'allocations:manage:team')
       OR public.has_permission(caller, 'allocations:read:all')
       OR (public.has_permission(caller, 'allocations:read:team') AND public.is_supervisor_of(_user_id, caller))
     ) THEN
    RAISE EXCEPTION 'Not authorised to view this capacity.';
  END IF;

  SELECT COALESCE(SUM(a.allocation_pct), 0) INTO total
  FROM public.project_allocations a
  JOIN public.projects pr ON pr.id = a.project_id
  WHERE a.user_id = _user_id
    AND a.status <> 'ended'
    AND pr.status = 'active'
    AND pr.deleted_at IS NULL
    AND (_exclude_allocation IS NULL OR a.id <> _exclude_allocation)
    AND a.start_date <= _on_date
    AND (a.end_date IS NULL OR a.end_date >= _on_date);

  RETURN total;
END;
$function$;

-- Candidate lookup RPC: multi-project enabled, zero percentage cap or "capacity_full" status
CREATE OR REPLACE FUNCTION public.get_project_allocation_candidates(
  _project_id uuid,
  _search text DEFAULT NULL::text,
  _department_id uuid DEFAULT NULL::uuid,
  _work_type text DEFAULT NULL::text,
  _role text DEFAULT NULL::text,
  _category text DEFAULT NULL::text,
  _capacity_filter text DEFAULT 'all'::text,
  _assigned_filter text DEFAULT 'all'::text,
  _limit integer DEFAULT 50,
  _offset integer DEFAULT 0
)
RETURNS TABLE(
  id uuid,
  full_name text,
  work_email text,
  employee_code text,
  designation text,
  department_id uuid,
  department_name text,
  work_type text,
  category text,
  primary_role text,
  roles text[],
  used_pct integer,
  available_hours_per_day numeric,
  is_allocated_to_project boolean,
  is_annotation_eligible boolean,
  employment_status text,
  account_status text,
  eligibility_status text,
  eligibility_reason text,
  total_count bigint
)
LANGUAGE plpgsql
STABLE SECURITY DEFINER
SET search_path TO 'public'
AS $function$
DECLARE
  caller uuid := auth.uid();
  p_rec record;
  is_auth boolean := false;
  clamped_limit integer := LEAST(GREATEST(COALESCE(_limit, 50), 1), 200);
  clamped_offset integer := GREATEST(COALESCE(_offset, 0), 0);
  cleaned_search text := NULLIF(TRIM(_search), '');
BEGIN
  IF caller IS NULL THEN
    RAISE EXCEPTION 'Not authenticated';
  END IF;

  SELECT * INTO p_rec FROM public.projects WHERE projects.id = _project_id;
  IF NOT FOUND OR p_rec.deleted_at IS NOT NULL THEN
    RAISE EXCEPTION 'Project not found';
  END IF;

  IF p_rec.status IN ('completed', 'archived') THEN
    RAISE EXCEPTION 'Project is % and no longer accepts new allocations.', p_rec.status;
  END IF;

  IF public.has_permission(caller, 'allocations:manage:all')
     OR public.has_permission(caller, 'projects:manage:all') THEN
    is_auth := true;
  ELSIF (public.has_permission(caller, 'allocations:manage:team')
         OR public.has_permission(caller, 'projects:manage:team')) THEN
    IF p_rec.project_manager_id = caller OR p_rec.created_by = caller THEN
      is_auth := true;
    ELSIF p_rec.department_id IS NOT NULL AND public.is_department_manager(p_rec.department_id, caller) THEN
      is_auth := true;
    END IF;
  END IF;

  IF NOT is_auth THEN
    RAISE EXCEPTION 'Forbidden: you are not authorized to manage allocations on this project.';
  END IF;

  RETURN QUERY
  WITH protected_users AS (
    SELECT ur.user_id FROM public.user_roles ur WHERE ur.role = 'super_admin'
  ),
  user_roles_agg AS (
    SELECT
      ur.user_id,
      array_agg(ur.role::text ORDER BY ur.role) AS all_roles,
      (array_agg(ur.role::text ORDER BY
        CASE ur.role
          WHEN 'super_admin' THEN 1
          WHEN 'founder' THEN 2
          WHEN 'admin' THEN 3
          WHEN 'hr' THEN 4
          WHEN 'manager' THEN 5
          WHEN 'lead' THEN 6
          ELSE 7
        END
      ))[1] AS main_role
    FROM public.user_roles ur
    GROUP BY ur.user_id
  ),
  user_alloc_agg AS (
    SELECT
      pa.user_id,
      COUNT(DISTINCT pa.project_id) FILTER (WHERE pr.status = 'active' AND pr.deleted_at IS NULL)::integer AS active_projects_count,
      bool_or(pa.project_id = _project_id) AS allocated_here
    FROM public.project_allocations pa
    JOIN public.projects pr ON pr.id = pa.project_id
    WHERE pa.status <> 'ended'
      AND pr.deleted_at IS NULL
    GROUP BY pa.user_id
  ),
  candidate_pool AS (
    SELECT
      p.id AS c_id,
      p.full_name AS c_name,
      p.work_email AS c_email,
      p.employee_code AS c_code,
      p.designation AS c_designation,
      p.department_id AS c_dept_id,
      d.name AS c_dept_name,
      p.work_type::text AS c_work_type,
      p.category::text AS c_category,
      COALESCE(ra.main_role, 'employee') AS c_primary_role,
      COALESCE(ra.all_roles, ARRAY['employee']::text[]) AS c_roles,
      -- Repurposed backward-compat column slot: 0 (no percentage capacity cap)
      0::integer AS c_used_pct,
      COALESCE(p.available_hours_per_day, 8.0) AS c_hours,
      COALESCE(ua.allocated_here, false) AS c_allocated_here,
      (p.work_type = 'annotation' AND p_rec.work_type = 'annotation') AS c_annotation_eligible,
      p.employment_status::text AS c_emp_status,
      p.account_status::text AS c_acc_status,
      CASE
        WHEN p.employment_status <> 'active' THEN 'inactive'
        WHEN p.account_status = 'profile_pending' THEN 'profile_pending'
        WHEN p.account_status = 'under_verification' THEN 'under_verification'
        WHEN COALESCE(ua.allocated_here, false) THEN 'already_allocated'
        ELSE 'available'
      END AS c_elig_status,
      CASE
        WHEN p.employment_status <> 'active' THEN 'Employment status is ' || p.employment_status::text
        WHEN p.account_status = 'profile_pending' THEN 'Profile onboarding incomplete'
        WHEN p.account_status = 'under_verification' THEN 'Under HR / KYC verification'
        WHEN COALESCE(ua.allocated_here, false) THEN 'Already allocated to this project'
        ELSE NULL
      END AS c_elig_reason
    FROM public.profiles p
    LEFT JOIN public.departments d ON d.id = p.department_id
    LEFT JOIN user_roles_agg ra ON ra.user_id = p.id
    LEFT JOIN user_alloc_agg ua ON ua.user_id = p.id
    WHERE p.id NOT IN (SELECT pu.user_id FROM protected_users pu)
      AND (
        cleaned_search IS NULL
        OR p.full_name ILIKE ('%' || cleaned_search || '%')
        OR COALESCE(p.employee_code, '') ILIKE ('%' || cleaned_search || '%')
        OR p.work_email ILIKE ('%' || cleaned_search || '%')
      )
      AND (_department_id IS NULL OR p.department_id = _department_id)
      AND (_work_type IS NULL OR _work_type = 'all' OR p.work_type::text = _work_type)
      AND (_category IS NULL OR _category = 'all' OR p.category::text = _category)
      AND (_role IS NULL OR _role = 'all' OR _role = ANY(COALESCE(ra.all_roles, ARRAY['employee']::text[])))
  ),
  filtered_pool AS (
    SELECT cp.*
    FROM candidate_pool cp
    WHERE (
      _assigned_filter IS NULL OR _assigned_filter = 'all'
      OR (_assigned_filter = 'unallocated' AND NOT cp.c_allocated_here)
      OR (_assigned_filter = 'allocated' AND cp.c_allocated_here)
    )
  ),
  counted AS (
    SELECT fp.*, COUNT(*) OVER() AS total_count_val
    FROM filtered_pool fp
  )
  SELECT
    counted.c_id AS id,
    counted.c_name AS full_name,
    counted.c_email AS work_email,
    counted.c_code AS employee_code,
    counted.c_designation AS designation,
    counted.c_dept_id AS department_id,
    counted.c_dept_name AS department_name,
    counted.c_work_type AS work_type,
    counted.c_category AS category,
    counted.c_primary_role AS primary_role,
    counted.c_roles AS roles,
    counted.c_used_pct AS used_pct,
    counted.c_hours AS available_hours_per_day,
    counted.c_allocated_here AS is_allocated_to_project,
    counted.c_annotation_eligible AS is_annotation_eligible,
    counted.c_emp_status AS employment_status,
    counted.c_acc_status AS account_status,
    counted.c_elig_status AS eligibility_status,
    counted.c_elig_reason AS eligibility_reason,
    counted.total_count_val AS total_count
  FROM counted
  ORDER BY
    CASE counted.c_elig_status
      WHEN 'available' THEN 1
      WHEN 'already_allocated' THEN 2
      ELSE 3
    END,
    counted.c_name ASC
  LIMIT clamped_limit
  OFFSET clamped_offset;
END;
$function$;

NOTIFY pgrst, 'reload schema';
