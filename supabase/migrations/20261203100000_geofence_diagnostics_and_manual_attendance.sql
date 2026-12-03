-- Staged Non-Destructive Migration: Geofence Diagnostics, Manual Attendance Override Audit & Office Location Governance
-- Stage ONLY: DO NOT permanently apply without explicit authorization.
-- Non-destructive: additive tables/columns only; preserves all historical attendance_days rows and timestamps.

-- 1. Privacy-conscious diagnostic logging for WFO geofence check-in attempts (ZERO raw coordinates)
CREATE TABLE IF NOT EXISTS public.geofence_checkin_attempts (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  attempt_token uuid NOT NULL DEFAULT gen_random_uuid(),
  user_id uuid NOT NULL REFERENCES public.profiles(id) ON DELETE CASCADE,
  work_date date NOT NULL,
  attempted_at timestamptz NOT NULL DEFAULT now(),
  office_location_id uuid NULL REFERENCES public.office_locations(id) ON DELETE SET NULL,
  configured_radius_m integer NULL,
  calculated_distance_m numeric(10,1) NULL,
  reported_accuracy_m numeric(10,1) NULL,
  reading_age_ms integer NULL,
  failure_category text NOT NULL CHECK (
    failure_category IN (
      'verified',
      'permission_denied',
      'services_unavailable',
      'timeout',
      'low_accuracy',
      'low_accuracy_uncertain',
      'stale_reading',
      'outside_radius',
      'invalid_office_config',
      'no_office_assigned',
      'auth_failure',
      'network_error'
    )
  ),
  device_category text NULL,
  retry_succeeded boolean NOT NULL DEFAULT false,
  final_attendance_id uuid NULL REFERENCES public.attendance_days(id) ON DELETE SET NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_geofence_attempts_date
  ON public.geofence_checkin_attempts (work_date DESC, attempted_at DESC);

CREATE INDEX IF NOT EXISTS idx_geofence_attempts_user_date
  ON public.geofence_checkin_attempts (user_id, work_date);

ALTER TABLE public.geofence_checkin_attempts ENABLE ROW LEVEL SECURITY;

REVOKE ALL ON public.geofence_checkin_attempts FROM PUBLIC, anon;
GRANT SELECT, INSERT ON public.geofence_checkin_attempts TO authenticated, service_role;

DROP POLICY IF EXISTS geofence_attempts_insert_self ON public.geofence_checkin_attempts;
CREATE POLICY geofence_attempts_insert_self ON public.geofence_checkin_attempts
FOR INSERT TO authenticated
WITH CHECK (user_id = auth.uid());

DROP POLICY IF EXISTS geofence_attempts_select_audit ON public.geofence_checkin_attempts;
CREATE POLICY geofence_attempts_select_audit ON public.geofence_checkin_attempts
FOR SELECT TO authenticated
USING (
  public.has_permission(auth.uid(), 'audit:read:all')
  AND public.can_see_protected_identity(user_id, auth.uid())
);

-- 2. Immutable append-only audit trail for manual attendance creation & corrections
CREATE TABLE IF NOT EXISTS public.attendance_manual_corrections (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  attendance_day_id uuid NOT NULL REFERENCES public.attendance_days(id) ON DELETE CASCADE,
  user_id uuid NOT NULL REFERENCES public.profiles(id) ON DELETE CASCADE,
  work_date date NOT NULL,
  action_type text NOT NULL CHECK (
    action_type IN ('manual_check_in', 'correct_check_in', 'manual_check_out', 'correct_check_out')
  ),
  entry_source text NOT NULL CHECK (
    entry_source IN (
      'manual_hr_override',
      'manual_admin_override',
      'manual_super_admin_override',
      'approved_attendance_correction'
    )
  ),
  actor_id uuid NOT NULL REFERENCES public.profiles(id),
  actor_role text NOT NULL,
  recorded_at timestamptz NOT NULL DEFAULT now(),
  reason text NOT NULL,
  evidence_remarks text NOT NULL,
  evidence_attachment_path text NULL,
  office_location_id uuid NULL REFERENCES public.office_locations(id) ON DELETE SET NULL,
  previous_values jsonb NOT NULL DEFAULT '{}'::jsonb,
  new_values jsonb NOT NULL DEFAULT '{}'::jsonb,
  cycle_key text NOT NULL,
  cycle_was_finalized boolean NOT NULL DEFAULT false,
  secondary_approver_id uuid NULL REFERENCES public.profiles(id),
  secondary_approved_at timestamptz NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_manual_corrections_day
  ON public.attendance_manual_corrections (attendance_day_id, recorded_at DESC);

CREATE INDEX IF NOT EXISTS idx_manual_corrections_user_date
  ON public.attendance_manual_corrections (user_id, work_date);

ALTER TABLE public.attendance_manual_corrections ENABLE ROW LEVEL SECURITY;

REVOKE ALL ON public.attendance_manual_corrections FROM PUBLIC, anon;
GRANT SELECT, INSERT ON public.attendance_manual_corrections TO authenticated, service_role;

DROP POLICY IF EXISTS manual_corrections_select_authorized ON public.attendance_manual_corrections;
CREATE POLICY manual_corrections_select_authorized ON public.attendance_manual_corrections
FOR SELECT TO authenticated
USING (
  (
    public.has_permission(auth.uid(), 'attendance:update:all')
    OR public.has_permission(auth.uid(), 'audit:read:all')
  )
  AND public.can_see_protected_identity(user_id, auth.uid())
);

DROP POLICY IF EXISTS manual_corrections_insert_authorized ON public.attendance_manual_corrections;
CREATE POLICY manual_corrections_insert_authorized ON public.attendance_manual_corrections
FOR INSERT TO authenticated
WITH CHECK (
  public.has_permission(auth.uid(), 'attendance:update:all')
  AND actor_id = auth.uid()
  AND actor_id <> user_id
  AND public.can_see_protected_identity(user_id, auth.uid())
);

-- 3. Additive manual override tracking columns on public.attendance_days
ALTER TABLE public.attendance_days
  ADD COLUMN IF NOT EXISTS entry_source text NOT NULL DEFAULT 'geofence_verified',
  ADD COLUMN IF NOT EXISTS manual_corrected_by uuid NULL REFERENCES public.profiles(id),
  ADD COLUMN IF NOT EXISTS manual_corrected_at timestamptz NULL,
  ADD COLUMN IF NOT EXISTS manual_correction_reason text NULL,
  ADD COLUMN IF NOT EXISTS manual_correction_evidence text NULL,
  ADD COLUMN IF NOT EXISTS manual_correction_count integer NOT NULL DEFAULT 0;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conname = 'attendance_days_entry_source_check'
      AND conrelid = 'public.attendance_days'::regclass
  ) THEN
    ALTER TABLE public.attendance_days
      ADD CONSTRAINT attendance_days_entry_source_check
      CHECK (
        entry_source IN (
          'geofence_verified',
          'wfh_authorized',
          'manual_hr_override',
          'manual_admin_override',
          'manual_super_admin_override',
          'approved_attendance_correction',
          'import'
        )
      );
  END IF;
END $$;

-- Update self-update trigger guard so employees cannot tamper with manual override provenance
CREATE OR REPLACE FUNCTION public.guard_attendance_self_update()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE caller uuid := auth.uid();
BEGIN
  IF caller IS NULL OR public.has_permission(caller, 'attendance:update:all') THEN
    RETURN NEW;
  END IF;

  IF NEW.user_id IS DISTINCT FROM OLD.user_id
     OR NEW.work_date IS DISTINCT FROM OLD.work_date
     OR NEW.exception_type IS DISTINCT FROM OLD.exception_type
     OR NEW.exception_note IS DISTINCT FROM OLD.exception_note
     OR NEW.source IS DISTINCT FROM OLD.source
     OR NEW.import_batch_id IS DISTINCT FROM OLD.import_batch_id
     OR NEW.entry_source IS DISTINCT FROM OLD.entry_source
     OR NEW.manual_corrected_by IS DISTINCT FROM OLD.manual_corrected_by
     OR NEW.manual_corrected_at IS DISTINCT FROM OLD.manual_corrected_at
     OR NEW.manual_correction_reason IS DISTINCT FROM OLD.manual_correction_reason
     OR NEW.manual_correction_evidence IS DISTINCT FROM OLD.manual_correction_evidence
     OR NEW.manual_correction_count IS DISTINCT FROM OLD.manual_correction_count THEN
    RAISE EXCEPTION 'Only an administrator can change these attendance details.';
  END IF;

  IF OLD.entry_source IN (
    'manual_hr_override',
    'manual_admin_override',
    'manual_super_admin_override',
    'approved_attendance_correction'
  ) AND (
    NEW.check_in_at IS DISTINCT FROM OLD.check_in_at
    OR NEW.work_mode IS DISTINCT FROM OLD.work_mode
  ) THEN
    RAISE EXCEPTION 'An approved manual attendance record cannot be overwritten directly. Submit an attendance correction request instead.';
  END IF;

  IF NEW.required_minutes IS DISTINCT FROM OLD.required_minutes AND OLD.check_in_at IS NOT NULL THEN
    RAISE EXCEPTION 'Required hours cannot be changed after check-in.';
  END IF;

  IF OLD.check_in_at IS NOT NULL AND (
       NEW.location_status IS DISTINCT FROM OLD.location_status
       OR NEW.location_latitude IS DISTINCT FROM OLD.location_latitude
       OR NEW.location_longitude IS DISTINCT FROM OLD.location_longitude
       OR NEW.location_accuracy_m IS DISTINCT FROM OLD.location_accuracy_m
       OR NEW.location_distance_m IS DISTINCT FROM OLD.location_distance_m
       OR NEW.office_location_id IS DISTINCT FROM OLD.office_location_id
     ) THEN
    RAISE EXCEPTION 'Check-in location evidence cannot be changed after check-in.';
  END IF;

  RETURN NEW;
END;
$$;

REVOKE EXECUTE ON FUNCTION public.guard_attendance_self_update() FROM PUBLIC, anon, authenticated;

-- 4. Additive governance columns & HR access on public.office_locations
ALTER TABLE public.office_locations
  ADD COLUMN IF NOT EXISTS effective_date date NULL,
  ADD COLUMN IF NOT EXISTS last_modified_by uuid NULL REFERENCES public.profiles(id),
  ADD COLUMN IF NOT EXISTS change_reason text NULL;

DROP POLICY IF EXISTS office_locations_insert ON public.office_locations;
CREATE POLICY office_locations_insert ON public.office_locations
FOR INSERT TO authenticated
WITH CHECK (
  public.has_permission(auth.uid(), 'org:manage:all')
  OR public.has_permission(auth.uid(), 'attendance:update:all')
);

DROP POLICY IF EXISTS office_locations_update ON public.office_locations;
CREATE POLICY office_locations_update ON public.office_locations
FOR UPDATE TO authenticated
USING (
  public.has_permission(auth.uid(), 'org:manage:all')
  OR public.has_permission(auth.uid(), 'attendance:update:all')
)
WITH CHECK (
  public.has_permission(auth.uid(), 'org:manage:all')
  OR public.has_permission(auth.uid(), 'attendance:update:all')
);
