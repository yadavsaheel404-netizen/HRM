-- =====================================================================
-- The AI School HRM — Effective-dated organization / employee shift policies
--
-- * Versioned, date-effective reporting (shift start) & shift end times.
-- * NO existing attendance, task entry, break, payroll or allocation row is touched.
--   Late arrival / hourly slots are DERIVED from the effective policy at read time,
--   so a same-day policy change re-derives classifications without rewriting history.
-- * Only the baseline (10:00–18:00, the currently configured behaviour) is seeded.
--   The 9:30 AM change is entered by HR through the Company Calendar UI.
-- * Writes happen only through public.apply_shift_policy_change() (HR / Admin / Super Admin),
--   which serialises concurrent editors and rejects stale plans.
-- =====================================================================

CREATE TABLE IF NOT EXISTS public.shift_policies (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  scope text NOT NULL DEFAULT 'organization' CHECK (scope IN ('organization', 'employee')),
  user_id uuid NULL REFERENCES auth.users(id) ON DELETE CASCADE,
  shift_start time NOT NULL,
  shift_end time NOT NULL,
  effective_from date NOT NULL,
  effective_until date NULL,
  status text NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'revoked')),
  reason text NULL,
  version integer NOT NULL DEFAULT 1,
  supersedes_id uuid NULL REFERENCES public.shift_policies(id) ON DELETE SET NULL,
  previous_shift_start time NULL,
  previous_shift_end time NULL,
  created_by uuid NULL REFERENCES auth.users(id) ON DELETE SET NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  revoked_at timestamptz NULL,
  revoked_by uuid NULL REFERENCES auth.users(id) ON DELETE SET NULL,
  CONSTRAINT shift_policies_end_after_start CHECK (shift_end > shift_start),
  CONSTRAINT shift_policies_until_after_from CHECK (effective_until IS NULL OR effective_until >= effective_from),
  CONSTRAINT shift_policies_scope_user CHECK (
    (scope = 'organization' AND user_id IS NULL) OR (scope = 'employee' AND user_id IS NOT NULL)
  )
);

CREATE INDEX IF NOT EXISTS shift_policies_scope_idx
  ON public.shift_policies (scope, user_id, effective_from DESC)
  WHERE status = 'active';

-- Non-overlap invariant for active policies of the same scope (+ employee).
CREATE OR REPLACE FUNCTION public.shift_policies_guard()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = public
AS $$
BEGIN
  IF NEW.status = 'active' THEN
    PERFORM pg_advisory_xact_lock(
      hashtextextended('shift_policy:' || NEW.scope || ':' || COALESCE(NEW.user_id::text, 'org'), 0)
    );
    IF EXISTS (
      SELECT 1
      FROM public.shift_policies p
      WHERE p.id <> NEW.id
        AND p.status = 'active'
        AND p.scope = NEW.scope
        AND p.user_id IS NOT DISTINCT FROM NEW.user_id
        AND daterange(p.effective_from, p.effective_until, '[]')
            && daterange(NEW.effective_from, NEW.effective_until, '[]')
    ) THEN
      RAISE EXCEPTION 'shift_policy_overlap: an active policy already covers part of this period'
        USING ERRCODE = '23P01';
    END IF;
  END IF;
  NEW.updated_at := now();
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS shift_policies_guard_trg ON public.shift_policies;
CREATE TRIGGER shift_policies_guard_trg
  BEFORE INSERT OR UPDATE ON public.shift_policies
  FOR EACH ROW EXECUTE FUNCTION public.shift_policies_guard();

-- History is append-only: rows may be truncated/revoked via the RPC but never deleted by clients.
ALTER TABLE public.shift_policies ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS shift_policies_select ON public.shift_policies;
CREATE POLICY shift_policies_select
  ON public.shift_policies FOR SELECT TO authenticated
  USING (true);

REVOKE ALL ON public.shift_policies FROM anon;
REVOKE INSERT, UPDATE, DELETE, TRUNCATE ON public.shift_policies FROM authenticated;
GRANT SELECT ON public.shift_policies TO authenticated;
GRANT ALL ON public.shift_policies TO service_role;

-- Atomic, authorised, concurrency-safe application of a computed plan.
CREATE OR REPLACE FUNCTION public.apply_shift_policy_change(
  p_scope text,
  p_user_id uuid,
  p_expected_max_version integer,
  p_truncations jsonb,
  p_revocations jsonb,
  p_inserts jsonb
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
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
    RAISE EXCEPTION 'forbidden: only HR, Admin or Super Admin may change shift policies'
      USING ERRCODE = '42501';
  END IF;

  IF p_scope NOT IN ('organization', 'employee') THEN
    RAISE EXCEPTION 'invalid scope' USING ERRCODE = '22023';
  END IF;

  PERFORM pg_advisory_xact_lock(
    hashtextextended('shift_policy:' || p_scope || ':' || COALESCE(p_user_id::text, 'org'), 0)
  );

  SELECT COALESCE(MAX(version), 0) INTO v_max
  FROM public.shift_policies
  WHERE scope = p_scope AND user_id IS NOT DISTINCT FROM p_user_id;

  IF v_max <> COALESCE(p_expected_max_version, -1) THEN
    RAISE EXCEPTION 'shift_policy_concurrent_modification: another editor changed the schedule; reload and retry'
      USING ERRCODE = '40001';
  END IF;

  FOR v_item IN SELECT * FROM jsonb_array_elements(COALESCE(p_truncations, '[]'::jsonb)) LOOP
    UPDATE public.shift_policies
       SET effective_until = (v_item->>'newUntil')::date
     WHERE id = (v_item->>'id')::uuid AND status = 'active';
  END LOOP;

  FOR v_item IN SELECT * FROM jsonb_array_elements(COALESCE(p_revocations, '[]'::jsonb)) LOOP
    UPDATE public.shift_policies
       SET status = 'revoked', revoked_at = now(), revoked_by = v_actor
     WHERE id = (v_item#>>'{}')::uuid AND status = 'active';
  END LOOP;

  FOR v_item IN SELECT * FROM jsonb_array_elements(COALESCE(p_inserts, '[]'::jsonb)) LOOP
    v_max := v_max + 1;
    INSERT INTO public.shift_policies (
      scope, user_id, shift_start, shift_end, effective_from, effective_until,
      status, reason, version, supersedes_id, previous_shift_start, previous_shift_end, created_by
    ) VALUES (
      p_scope,
      p_user_id,
      (v_item->>'shiftStart')::time,
      (v_item->>'shiftEnd')::time,
      (v_item->>'effectiveFrom')::date,
      NULLIF(v_item->>'effectiveUntil', '')::date,
      'active',
      v_item->>'reason',
      v_max,
      NULLIF(v_item->>'supersedesId', '')::uuid,
      NULLIF(v_item->>'previousShiftStart', '')::time,
      NULLIF(v_item->>'previousShiftEnd', '')::time,
      v_actor
    )
    RETURNING id INTO v_id;
    v_new_ids := v_new_ids || v_id;
  END LOOP;

  RETURN jsonb_build_object('ok', true, 'newIds', to_jsonb(v_new_ids), 'maxVersion', v_max);
END;
$$;

REVOKE ALL ON FUNCTION public.apply_shift_policy_change(text, uuid, integer, jsonb, jsonb, jsonb) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.apply_shift_policy_change(text, uuid, integer, jsonb, jsonb, jsonb)
  TO authenticated, service_role;

-- Baseline: the schedule the organization has been running on (10:00 – 18:00 IST).
-- This is NOT the 9:30 change; HR enters that via /org → Company Calendar.
INSERT INTO public.shift_policies (
  scope, user_id, shift_start, shift_end, effective_from, effective_until,
  status, reason, version, created_by
)
SELECT 'organization', NULL, '10:00', '18:00', DATE '2000-01-01', NULL,
       'active', 'Baseline organization schedule (10:00 AM – 6:00 PM IST)', 1, NULL
WHERE NOT EXISTS (SELECT 1 FROM public.shift_policies WHERE scope = 'organization');

NOTIFY pgrst, 'reload schema';
