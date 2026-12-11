-- =====================================================================
-- The AI School HRM — Restrict employee-specific shift schedule changes
-- to Super Admin only.
--
-- * Preserves all existing organization and employee shift_policies rows.
-- * Keeps SELECT read access intact for authorized views.
-- * Keeps organization-wide shift schedule changes working for HR, Admin,
--   and Super Admin.
-- * Blocks HR, Admin, and all non-Super-Admin roles from creating,
--   updating/truncating, or revoking/deleting employee-specific shift
--   policies (both directly and via cross-scope RPC arguments).
-- =====================================================================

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
  v_is_super_admin boolean := false;
  v_max integer;
  v_item jsonb;
  v_target_id uuid;
  v_row_scope text;
  v_row_user_id uuid;
  v_id uuid;
  v_new_ids uuid[] := ARRAY[]::uuid[];
BEGIN
  IF v_actor IS NULL THEN
    RAISE EXCEPTION 'forbidden: authenticated actor required to change shift policies'
      USING ERRCODE = '42501';
  END IF;

  IF p_scope NOT IN ('organization', 'employee') THEN
    RAISE EXCEPTION 'invalid scope' USING ERRCODE = '22023';
  END IF;

  IF p_scope = 'organization' AND p_user_id IS NOT NULL THEN
    RAISE EXCEPTION 'invalid_scope_user: organization shift policies cannot target a specific user'
      USING ERRCODE = '22023';
  END IF;

  IF p_scope = 'employee' AND p_user_id IS NULL THEN
    RAISE EXCEPTION 'invalid_scope_user: employee shift policies require a target user_id'
      USING ERRCODE = '22023';
  END IF;

  v_is_super_admin := public.has_role(v_actor, 'super_admin');

  IF p_scope = 'employee' OR p_user_id IS NOT NULL THEN
    IF NOT v_is_super_admin THEN
      RAISE EXCEPTION 'forbidden: only Super Admin may create, update, or delete employee-specific shift schedules'
        USING ERRCODE = '42501';
    END IF;
  ELSE
    IF NOT (
      v_is_super_admin
      OR public.has_role(v_actor, 'hr')
      OR public.has_role(v_actor, 'admin')
    ) THEN
      RAISE EXCEPTION 'forbidden: only HR, Admin or Super Admin may change organization shift policies'
        USING ERRCODE = '42501';
    END IF;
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
    v_target_id := (v_item->>'id')::uuid;
    v_row_scope := NULL;
    v_row_user_id := NULL;
    SELECT scope, user_id
      INTO v_row_scope, v_row_user_id
      FROM public.shift_policies
     WHERE id = v_target_id;

    IF FOUND THEN
      IF v_row_scope = 'employee' AND NOT v_is_super_admin THEN
        RAISE EXCEPTION 'forbidden: only Super Admin may modify employee-specific shift schedules'
          USING ERRCODE = '42501';
      END IF;
      IF v_row_scope <> p_scope OR v_row_user_id IS DISTINCT FROM p_user_id THEN
        RAISE EXCEPTION 'forbidden: target shift policy does not match requested scope'
          USING ERRCODE = '42501';
      END IF;
    END IF;

    UPDATE public.shift_policies
       SET effective_until = (v_item->>'newUntil')::date
     WHERE id = v_target_id
       AND status = 'active'
       AND scope = p_scope
       AND user_id IS NOT DISTINCT FROM p_user_id;
  END LOOP;

  FOR v_item IN SELECT * FROM jsonb_array_elements(COALESCE(p_revocations, '[]'::jsonb)) LOOP
    v_target_id := (v_item#>>'{}')::uuid;
    v_row_scope := NULL;
    v_row_user_id := NULL;
    SELECT scope, user_id
      INTO v_row_scope, v_row_user_id
      FROM public.shift_policies
     WHERE id = v_target_id;

    IF FOUND THEN
      IF v_row_scope = 'employee' AND NOT v_is_super_admin THEN
        RAISE EXCEPTION 'forbidden: only Super Admin may modify employee-specific shift schedules'
          USING ERRCODE = '42501';
      END IF;
      IF v_row_scope <> p_scope OR v_row_user_id IS DISTINCT FROM p_user_id THEN
        RAISE EXCEPTION 'forbidden: target shift policy does not match requested scope'
          USING ERRCODE = '42501';
      END IF;
    END IF;

    UPDATE public.shift_policies
       SET status = 'revoked', revoked_at = now(), revoked_by = v_actor
     WHERE id = v_target_id
       AND status = 'active'
       AND scope = p_scope
       AND user_id IS NOT DISTINCT FROM p_user_id;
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

-- Re-assert strict least-privilege grants so direct client writes remain impossible.
ALTER TABLE public.shift_policies ENABLE ROW LEVEL SECURITY;

REVOKE ALL ON public.shift_policies FROM anon;
REVOKE INSERT, UPDATE, DELETE, TRUNCATE ON public.shift_policies FROM authenticated;
GRANT SELECT ON public.shift_policies TO authenticated;
GRANT ALL ON public.shift_policies TO service_role;

REVOKE ALL ON FUNCTION public.apply_shift_policy_change(text, uuid, integer, jsonb, jsonb, jsonb) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.apply_shift_policy_change(text, uuid, integer, jsonb, jsonb, jsonb)
  TO authenticated, service_role;

NOTIFY pgrst, 'reload schema';
