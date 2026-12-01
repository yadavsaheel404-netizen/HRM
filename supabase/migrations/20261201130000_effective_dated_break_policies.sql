-- =====================================================================
-- The AI School HRM — Effective-Dated Dynamic Break Policies
--
-- * Stores versioned organizational/scoped scheduled breaks (never overwrites history).
-- * Preserves all existing break_logs & break_requests rows intact.
-- * Replaces category-only lunch/short_break unique indexes with series-based uniqueness.
-- * Seeds baseline v1 Lunch Break (13:30–14:30) and Short Break (16:45–17:00)
--   so production behavior matches existing schedules until HR configures changes.
--
-- Rollback instructions:
--   1. Drop trigger/RPC/table public.break_policies (after detaching FK on break_logs).
--   2. Re-create idx_break_logs_single_lunch_per_day / idx_break_logs_single_short_break_per_day.
-- =====================================================================

CREATE TABLE IF NOT EXISTS public.break_policies (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  series_id uuid NOT NULL DEFAULT gen_random_uuid(),
  scope text NOT NULL DEFAULT 'organization' CHECK (scope IN ('organization', 'department', 'work_type', 'employee')),
  department_id uuid NULL REFERENCES public.departments(id) ON DELETE CASCADE,
  work_type text NULL,
  user_id uuid NULL REFERENCES auth.users(id) ON DELETE CASCADE,
  name text NOT NULL CHECK (length(trim(name)) > 0),
  category public.break_category NOT NULL DEFAULT 'short_break',
  start_time time NOT NULL,
  end_time time NOT NULL,
  duration_minutes integer NOT NULL CHECK (duration_minutes > 0 AND duration_minutes <= 480),
  effective_from date NOT NULL,
  effective_until date NULL,
  enabled boolean NOT NULL DEFAULT true,
  auto_start boolean NOT NULL DEFAULT true,
  manual_return_confirmation boolean NOT NULL DEFAULT true,
  alert_enabled boolean NOT NULL DEFAULT true,
  alert_repeat_seconds integer NOT NULL DEFAULT 30 CHECK (alert_repeat_seconds >= 5 AND alert_repeat_seconds <= 600),
  status text NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'revoked')),
  version integer NOT NULL DEFAULT 1,
  supersedes_id uuid NULL REFERENCES public.break_policies(id) ON DELETE SET NULL,
  reason text NULL,
  notes text NULL,
  created_by uuid NULL REFERENCES auth.users(id) ON DELETE SET NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  revoked_at timestamptz NULL,
  revoked_by uuid NULL REFERENCES auth.users(id) ON DELETE SET NULL,
  CONSTRAINT break_policies_end_after_start CHECK (end_time > start_time),
  CONSTRAINT break_policies_until_after_from CHECK (effective_until IS NULL OR effective_until >= effective_from),
  CONSTRAINT break_policies_scope_target CHECK (
    (scope = 'organization' AND department_id IS NULL AND work_type IS NULL AND user_id IS NULL)
    OR (scope = 'department' AND department_id IS NOT NULL AND work_type IS NULL AND user_id IS NULL)
    OR (scope = 'work_type' AND department_id IS NULL AND work_type IS NOT NULL AND user_id IS NULL)
    OR (scope = 'employee' AND department_id IS NULL AND work_type IS NULL AND user_id IS NOT NULL)
  )
);

CREATE INDEX IF NOT EXISTS break_policies_active_idx
  ON public.break_policies (scope, effective_from DESC, start_time ASC)
  WHERE status = 'active';

CREATE INDEX IF NOT EXISTS break_policies_series_idx
  ON public.break_policies (series_id, version DESC);

-- Prevent overlapping active enabled windows within the same scope target and overlapping dates
CREATE OR REPLACE FUNCTION public.break_policies_guard()
RETURNS trigger
LANGUAGE plpgsql
SET search_path TO 'public'
AS $$
BEGIN
  IF NEW.status = 'active' AND NEW.enabled = true THEN
    PERFORM pg_advisory_xact_lock(
      hashtextextended(
        'break_policy:' || NEW.scope || ':' ||
        COALESCE(NEW.department_id::text, NEW.work_type, NEW.user_id::text, 'org'),
        0
      )
    );
    IF EXISTS (
      SELECT 1
      FROM public.break_policies p
      WHERE p.id <> NEW.id
        AND p.status = 'active'
        AND p.enabled = true
        AND p.scope = NEW.scope
        AND p.department_id IS NOT DISTINCT FROM NEW.department_id
        AND p.work_type IS NOT DISTINCT FROM NEW.work_type
        AND p.user_id IS NOT DISTINCT FROM NEW.user_id
        AND daterange(p.effective_from, p.effective_until, '[]')
            && daterange(NEW.effective_from, NEW.effective_until, '[]')
        AND p.start_time < NEW.end_time
        AND NEW.start_time < p.end_time
    ) THEN
      RAISE EXCEPTION 'break_policy_overlap: an active scheduled break already overlaps this time window and effective date range'
        USING ERRCODE = '23P01';
    END IF;
  END IF;
  NEW.updated_at := now();
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS break_policies_guard_trg ON public.break_policies;
CREATE TRIGGER break_policies_guard_trg
  BEFORE INSERT OR UPDATE ON public.break_policies
  FOR EACH ROW EXECUTE FUNCTION public.break_policies_guard();

ALTER TABLE public.break_policies ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS break_policies_select ON public.break_policies;
CREATE POLICY break_policies_select
  ON public.break_policies FOR SELECT TO authenticated
  USING (user_id IS NULL OR public.can_see_protected_identity(user_id, auth.uid()));

REVOKE ALL ON public.break_policies FROM anon;
REVOKE INSERT, UPDATE, DELETE, TRUNCATE ON public.break_policies FROM authenticated;
GRANT SELECT ON public.break_policies TO authenticated;
GRANT ALL ON public.break_policies TO service_role;

-- Atomic, authorized, concurrency-safe application of a break policy plan
CREATE OR REPLACE FUNCTION public.apply_break_policy_change(
  p_scope text,
  p_department_id uuid,
  p_work_type text,
  p_user_id uuid,
  p_expected_max_version integer,
  p_truncations jsonb,
  p_revocations jsonb,
  p_inserts jsonb
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'public'
AS $$
DECLARE
  v_actor uuid := auth.uid();
  v_max integer;
  v_item jsonb;
  v_id uuid;
  v_new_ids uuid[] := ARRAY[]::uuid[];
BEGIN
  IF v_actor IS NULL
     OR NOT (
       public.has_role(v_actor, 'hr')
       OR public.has_role(v_actor, 'admin')
       OR public.has_role(v_actor, 'super_admin')
     ) THEN
    RAISE EXCEPTION 'forbidden: only HR, Admin or Super Admin may manage scheduled break policies'
      USING ERRCODE = '42501';
  END IF;

  IF p_scope NOT IN ('organization', 'department', 'work_type', 'employee') THEN
    RAISE EXCEPTION 'invalid scope' USING ERRCODE = '22023';
  END IF;

  PERFORM pg_advisory_xact_lock(
    hashtextextended(
      'break_policy:' || p_scope || ':' || COALESCE(p_department_id::text, p_work_type, p_user_id::text, 'org'),
      0
    )
  );

  SELECT COALESCE(MAX(version), 0) INTO v_max
  FROM public.break_policies
  WHERE scope = p_scope
    AND department_id IS NOT DISTINCT FROM p_department_id
    AND work_type IS NOT DISTINCT FROM p_work_type
    AND user_id IS NOT DISTINCT FROM p_user_id;

  IF v_max <> COALESCE(p_expected_max_version, -1) THEN
    RAISE EXCEPTION 'break_policy_concurrent_modification: another editor changed the break schedule; reload and retry'
      USING ERRCODE = '40001';
  END IF;

  FOR v_item IN SELECT * FROM jsonb_array_elements(COALESCE(p_truncations, '[]'::jsonb)) LOOP
    UPDATE public.break_policies
       SET effective_until = (v_item->>'newUntil')::date
     WHERE id = (v_item->>'id')::uuid AND status = 'active';
  END LOOP;

  FOR v_item IN SELECT * FROM jsonb_array_elements(COALESCE(p_revocations, '[]'::jsonb)) LOOP
    UPDATE public.break_policies
       SET status = 'revoked', revoked_at = now(), revoked_by = v_actor
     WHERE id = (v_item#>>'{}')::uuid AND status = 'active';
  END LOOP;

  FOR v_item IN SELECT * FROM jsonb_array_elements(COALESCE(p_inserts, '[]'::jsonb)) LOOP
    v_max := v_max + 1;
    INSERT INTO public.break_policies (
      series_id, scope, department_id, work_type, user_id,
      name, category, start_time, end_time, duration_minutes,
      effective_from, effective_until,
      enabled, auto_start, manual_return_confirmation, alert_enabled, alert_repeat_seconds,
      status, version, supersedes_id, reason, notes, created_by
    ) VALUES (
      COALESCE(NULLIF(v_item->>'seriesId', '')::uuid, gen_random_uuid()),
      p_scope,
      p_department_id,
      p_work_type,
      p_user_id,
      trim(v_item->>'name'),
      COALESCE(NULLIF(v_item->>'category', ''), 'short_break')::public.break_category,
      (v_item->>'startTime')::time,
      (v_item->>'endTime')::time,
      (v_item->>'durationMinutes')::integer,
      (v_item->>'effectiveFrom')::date,
      NULLIF(v_item->>'effectiveUntil', '')::date,
      COALESCE((v_item->>'enabled')::boolean, true),
      COALESCE((v_item->>'autoStart')::boolean, true),
      COALESCE((v_item->>'manualReturnConfirmation')::boolean, true),
      COALESCE((v_item->>'alertEnabled')::boolean, true),
      COALESCE((v_item->>'alertRepeatSeconds')::integer, 30),
      'active',
      v_max,
      NULLIF(v_item->>'supersedesId', '')::uuid,
      NULLIF(trim(COALESCE(v_item->>'reason', '')), ''),
      NULLIF(trim(COALESCE(v_item->>'notes', '')), ''),
      v_actor
    )
    RETURNING id INTO v_id;
    v_new_ids := v_new_ids || v_id;
  END LOOP;

  RETURN jsonb_build_object('ok', true, 'newIds', to_jsonb(v_new_ids), 'maxVersion', v_max);
END;
$$;

REVOKE ALL ON FUNCTION public.apply_break_policy_change(text, uuid, text, uuid, integer, jsonb, jsonb, jsonb) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.apply_break_policy_change(text, uuid, text, uuid, integer, jsonb, jsonb, jsonb)
  TO authenticated, service_role;

-- Extend break_logs with immutable break policy snapshot fields
ALTER TABLE public.break_logs
  ADD COLUMN IF NOT EXISTS break_policy_id uuid NULL REFERENCES public.break_policies(id) ON DELETE SET NULL,
  ADD COLUMN IF NOT EXISTS break_policy_series_id uuid NULL,
  ADD COLUMN IF NOT EXISTS break_policy_name text NULL,
  ADD COLUMN IF NOT EXISTS break_policy_version integer NULL,
  ADD COLUMN IF NOT EXISTS scheduled_start_at timestamptz NULL,
  ADD COLUMN IF NOT EXISTS scheduled_end_at timestamptz NULL,
  ADD COLUMN IF NOT EXISTS auto_started boolean NOT NULL DEFAULT false;

-- Replace category-locked daily unique indexes with per-policy-series uniqueness
DROP INDEX IF EXISTS public.idx_break_logs_single_lunch_per_day;
DROP INDEX IF EXISTS public.idx_break_logs_single_short_break_per_day;

CREATE UNIQUE INDEX IF NOT EXISTS idx_break_logs_single_policy_per_day
  ON public.break_logs (day_id, break_policy_series_id)
  WHERE break_policy_series_id IS NOT NULL AND is_legacy = false;

-- Seed baseline organization scheduled breaks preserving existing production schedule
-- (HR/Admin/Super Admin can edit, disable, or delete these through the UI without SQL)
INSERT INTO public.break_policies (
  series_id, scope, name, category, start_time, end_time, duration_minutes,
  effective_from, effective_until, enabled, auto_start, manual_return_confirmation,
  alert_enabled, alert_repeat_seconds, status, version, reason
)
SELECT
  v.series_id, 'organization', v.name, v.category::public.break_category,
  v.start_time::time, v.end_time::time, v.duration_minutes,
  DATE '2000-01-01', NULL, true, true, true, true, 30, 'active', v.version, v.reason
FROM (
  VALUES
    ('11111111-1111-4111-8111-111111111101'::uuid, 'Lunch Break', 'lunch', '13:30', '14:30', 60, 1, 'Baseline scheduled lunch break (1:30 PM – 2:30 PM IST)'),
    ('11111111-1111-4111-8111-111111111102'::uuid, 'Short Break', 'short_break', '16:45', '17:00', 15, 2, 'Baseline scheduled short break (4:45 PM – 5:00 PM IST)')
) AS v(series_id, name, category, start_time, end_time, duration_minutes, version, reason)
WHERE NOT EXISTS (SELECT 1 FROM public.break_policies WHERE scope = 'organization');

NOTIFY pgrst, 'reload schema';
