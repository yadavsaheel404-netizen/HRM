-- ============================================================================
-- Migration: Company Calendar, Default Weekly Schedule & 27–26 Attendance Cycles
-- Staging migration (apply manually after owner review).
-- Additive & idempotent: upgrades existing public.org_calendar_days cleanly
-- without duplicating tables or touching historical attendance records.
-- ============================================================================

-- 1. Upgrade existing org_calendar_days to support working_day overrides,
--    reasons, notes, scopes, effective policies, and audit metadata.
DO $$
DECLARE
  _constraint text;
BEGIN
  FOR _constraint IN
    SELECT c.conname
    FROM pg_constraint c
    WHERE c.conrelid = 'public.org_calendar_days'::regclass
      AND c.contype = 'c'
      AND pg_get_constraintdef(c.oid) LIKE '%kind%'
  LOOP
    EXECUTE format('ALTER TABLE public.org_calendar_days DROP CONSTRAINT IF EXISTS %I', _constraint);
  END LOOP;
END $$;

ALTER TABLE public.org_calendar_days
  ADD COLUMN IF NOT EXISTS reason text,
  ADD COLUMN IF NOT EXISTS notes text,
  ADD COLUMN IF NOT EXISTS scope_type text NOT NULL DEFAULT 'organization',
  ADD COLUMN IF NOT EXISTS department_id uuid REFERENCES public.departments(id) ON DELETE CASCADE,
  ADD COLUMN IF NOT EXISTS work_type text,
  ADD COLUMN IF NOT EXISTS effective_policy text NOT NULL DEFAULT 'standard_10_00_ist',
  ADD COLUMN IF NOT EXISTS created_by uuid REFERENCES public.profiles(id) ON DELETE SET NULL,
  ADD COLUMN IF NOT EXISTS updated_by uuid REFERENCES public.profiles(id) ON DELETE SET NULL,
  ADD COLUMN IF NOT EXISTS updated_at timestamptz NOT NULL DEFAULT now();

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conrelid = 'public.org_calendar_days'::regclass
      AND conname = 'org_calendar_days_kind_check'
  ) THEN
    ALTER TABLE public.org_calendar_days
      ADD CONSTRAINT org_calendar_days_kind_check
      CHECK (kind IN ('working_day', 'weekly_off', 'holiday'));
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conrelid = 'public.org_calendar_days'::regclass
      AND conname = 'org_calendar_days_scope_type_check'
  ) THEN
    ALTER TABLE public.org_calendar_days
      ADD CONSTRAINT org_calendar_days_scope_type_check
      CHECK (scope_type IN ('organization', 'department', 'work_type', 'project'));
  END IF;
END $$;

-- Enforce one effective override per (date, scope) so repeated saves never create duplicates.
DROP INDEX IF EXISTS public.idx_org_calendar_unique;
DROP INDEX IF EXISTS public.idx_org_calendar_scope_unique;
CREATE UNIQUE INDEX idx_org_calendar_scope_unique
  ON public.org_calendar_days (
    calendar_date,
    scope_type,
    COALESCE(department_id, '00000000-0000-0000-0000-000000000000'::uuid),
    COALESCE(project_id, '00000000-0000-0000-0000-000000000000'::uuid),
    COALESCE(work_type, '')
  );

CREATE INDEX IF NOT EXISTS idx_org_calendar_date_range
  ON public.org_calendar_days (calendar_date, scope_type);

-- 2. Singleton organizational schedule & cycle configuration
CREATE TABLE IF NOT EXISTS public.org_calendar_settings (
  id text PRIMARY KEY CHECK (id = 'default'),
  default_working_weekdays smallint[] NOT NULL DEFAULT '{1,2,3,4,5}',
  cycle_start_day smallint NOT NULL DEFAULT 27 CHECK (cycle_start_day = 27),
  cycle_end_day smallint NOT NULL DEFAULT 26 CHECK (cycle_end_day = 26),
  default_shift_start_ist text NOT NULL DEFAULT '10:00',
  timezone text NOT NULL DEFAULT 'Asia/Kolkata',
  updated_by uuid REFERENCES public.profiles(id) ON DELETE SET NULL,
  updated_at timestamptz NOT NULL DEFAULT now()
);

INSERT INTO public.org_calendar_settings (
  id,
  default_working_weekdays,
  cycle_start_day,
  cycle_end_day,
  default_shift_start_ist,
  timezone
)
VALUES (
  'default',
  '{1,2,3,4,5}',
  27,
  26,
  '10:00',
  'Asia/Kolkata'
)
ON CONFLICT (id) DO NOTHING;

-- 3. 27–26 Attendance / Payroll Cycle Periods (lock / finalization boundary)
CREATE TABLE IF NOT EXISTS public.attendance_cycle_periods (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  cycle_key text NOT NULL UNIQUE,
  cycle_label text NOT NULL,
  start_date date NOT NULL,
  end_date date NOT NULL,
  status text NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'finalized')),
  finalized_by uuid REFERENCES public.profiles(id) ON DELETE SET NULL,
  finalized_at timestamptz,
  notes text,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CHECK (end_date >= start_date)
);

CREATE INDEX IF NOT EXISTS idx_attendance_cycle_periods_dates
  ON public.attendance_cycle_periods (start_date, end_date);

-- 4. Authorization helper & strict RLS (HR, Admin, Super Admin only for mutations;
--    Founder, Manager, Lead, Employee are strictly read-only at DB level too).
CREATE OR REPLACE FUNCTION public.can_manage_company_calendar(_user_id uuid)
RETURNS boolean
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public
AS $$
  SELECT
    public.has_role(_user_id, 'super_admin')
    OR (
      public.has_role(_user_id, 'hr')
      AND (
        public.has_permission(_user_id, 'org:manage:all')
        OR public.has_permission(_user_id, 'import:manage:all')
        OR public.has_permission(_user_id, 'attendance:update:all')
      )
    )
    OR (
      public.has_role(_user_id, 'admin')
      AND (
        public.has_permission(_user_id, 'org:manage:all')
        OR public.has_permission(_user_id, 'import:manage:all')
      )
    );
$$;

REVOKE ALL ON FUNCTION public.can_manage_company_calendar(uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.can_manage_company_calendar(uuid) TO authenticated, service_role;

-- Update org_calendar_days RLS cleanly
DROP POLICY IF EXISTS calendar_write ON public.org_calendar_days;
DROP POLICY IF EXISTS org_calendar_read ON public.org_calendar_days;
DROP POLICY IF EXISTS org_calendar_insert ON public.org_calendar_days;
DROP POLICY IF EXISTS org_calendar_update ON public.org_calendar_days;
DROP POLICY IF EXISTS org_calendar_delete ON public.org_calendar_days;

CREATE POLICY org_calendar_read
  ON public.org_calendar_days
  FOR SELECT TO authenticated
  USING (true);

CREATE POLICY org_calendar_insert
  ON public.org_calendar_days
  FOR INSERT TO authenticated
  WITH CHECK (public.can_manage_company_calendar(auth.uid()));

CREATE POLICY org_calendar_update
  ON public.org_calendar_days
  FOR UPDATE TO authenticated
  USING (public.can_manage_company_calendar(auth.uid()))
  WITH CHECK (public.can_manage_company_calendar(auth.uid()));

CREATE POLICY org_calendar_delete
  ON public.org_calendar_days
  FOR DELETE TO authenticated
  USING (public.can_manage_company_calendar(auth.uid()));

GRANT SELECT, INSERT, UPDATE, DELETE ON public.org_calendar_days TO authenticated;
GRANT ALL ON public.org_calendar_days TO service_role;

-- RLS on org_calendar_settings
ALTER TABLE public.org_calendar_settings ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS org_calendar_settings_select ON public.org_calendar_settings;
DROP POLICY IF EXISTS org_calendar_settings_insert ON public.org_calendar_settings;
DROP POLICY IF EXISTS org_calendar_settings_update ON public.org_calendar_settings;

CREATE POLICY org_calendar_settings_select
  ON public.org_calendar_settings
  FOR SELECT TO authenticated
  USING (true);

CREATE POLICY org_calendar_settings_insert
  ON public.org_calendar_settings
  FOR INSERT TO authenticated
  WITH CHECK (public.can_manage_company_calendar(auth.uid()));

CREATE POLICY org_calendar_settings_update
  ON public.org_calendar_settings
  FOR UPDATE TO authenticated
  USING (public.can_manage_company_calendar(auth.uid()))
  WITH CHECK (public.can_manage_company_calendar(auth.uid()));

GRANT SELECT, INSERT, UPDATE ON public.org_calendar_settings TO authenticated;
GRANT ALL ON public.org_calendar_settings TO service_role;

-- RLS on attendance_cycle_periods
ALTER TABLE public.attendance_cycle_periods ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS attendance_cycle_periods_select ON public.attendance_cycle_periods;
DROP POLICY IF EXISTS attendance_cycle_periods_insert ON public.attendance_cycle_periods;
DROP POLICY IF EXISTS attendance_cycle_periods_update ON public.attendance_cycle_periods;

CREATE POLICY attendance_cycle_periods_select
  ON public.attendance_cycle_periods
  FOR SELECT TO authenticated
  USING (
    public.can_manage_company_calendar(auth.uid())
    OR public.has_permission(auth.uid(), 'attendance:read:all')
    OR public.has_permission(auth.uid(), 'reports:export:scoped')
  );

CREATE POLICY attendance_cycle_periods_insert
  ON public.attendance_cycle_periods
  FOR INSERT TO authenticated
  WITH CHECK (public.can_manage_company_calendar(auth.uid()));

CREATE POLICY attendance_cycle_periods_update
  ON public.attendance_cycle_periods
  FOR UPDATE TO authenticated
  USING (public.can_manage_company_calendar(auth.uid()))
  WITH CHECK (public.can_manage_company_calendar(auth.uid()));

GRANT SELECT, INSERT, UPDATE ON public.attendance_cycle_periods TO authenticated;
GRANT ALL ON public.attendance_cycle_periods TO service_role;
