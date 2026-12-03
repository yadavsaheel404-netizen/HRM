-- Staged Non-Destructive Migration: Approved-Request Withdrawal & HR Withdrawal Review
-- DO NOT apply directly without authorization; verify in a rolled-back transaction first.
-- Preserves all submitted_at, decided_at, approval trail rows, and recorded attendance timestamps.

-- 1. Extend request_status enum with 'withdrawn'
ALTER TYPE public.request_status ADD VALUE IF NOT EXISTS 'withdrawn';

-- 2. Add additive withdrawal request & HR review metadata columns on public.requests
ALTER TABLE public.requests
  ADD COLUMN IF NOT EXISTS withdrawal_status text NOT NULL DEFAULT 'none',
  ADD COLUMN IF NOT EXISTS withdrawal_requested_at timestamptz NULL,
  ADD COLUMN IF NOT EXISTS withdrawal_requested_by uuid NULL REFERENCES public.profiles(id) ON DELETE SET NULL,
  ADD COLUMN IF NOT EXISTS withdrawal_reason text NULL,
  ADD COLUMN IF NOT EXISTS withdrawal_reviewed_at timestamptz NULL,
  ADD COLUMN IF NOT EXISTS withdrawal_reviewed_by uuid NULL REFERENCES public.profiles(id) ON DELETE SET NULL,
  ADD COLUMN IF NOT EXISTS withdrawal_review_note text NULL,
  ADD COLUMN IF NOT EXISTS withdrawn_at timestamptz NULL,
  ADD COLUMN IF NOT EXISTS withdrawn_by uuid NULL REFERENCES public.profiles(id) ON DELETE SET NULL,
  ADD COLUMN IF NOT EXISTS prior_status text NULL;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conname = 'requests_withdrawal_status_check'
      AND conrelid = 'public.requests'::regclass
  ) THEN
    ALTER TABLE public.requests
      ADD CONSTRAINT requests_withdrawal_status_check
      CHECK (withdrawal_status IN ('none', 'pending_hr_review', 'approved', 'rejected'));
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conname = 'requests_prior_status_check'
      AND conrelid = 'public.requests'::regclass
  ) THEN
    ALTER TABLE public.requests
      ADD CONSTRAINT requests_prior_status_check
      CHECK (prior_status IS NULL OR prior_status IN ('pending', 'approved'));
  END IF;
END $$;

-- Use withdrawal_status / withdrawn_at predicates so this migration safely executes
-- in the same transaction as ALTER TYPE ... ADD VALUE without Postgres 55P04 errors.
CREATE INDEX IF NOT EXISTS idx_requests_withdrawal_pending
  ON public.requests (withdrawal_requested_at DESC)
  WHERE withdrawal_status = 'pending_hr_review';

CREATE INDEX IF NOT EXISTS idx_requests_withdrawn_at
  ON public.requests (withdrawn_at DESC)
  WHERE withdrawn_at IS NOT NULL;

-- 3. Enforce dual-control withdrawal rules & immutable core fields at the DB trigger layer
CREATE OR REPLACE FUNCTION public.guard_request_approver_update()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
BEGIN
  IF auth.uid() IS NULL THEN
    RETURN NEW;
  END IF;

  -- Employee self-updates:
  --   Pending requests -> existing cancelRequest flow
  --   Approved requests -> may ONLY request withdrawal ('pending_hr_review'), NEVER self-withdraw directly
  IF NEW.user_id = auth.uid() THEN
    IF OLD.status = 'approved' THEN
      IF NEW.status IS DISTINCT FROM OLD.status THEN
        RAISE EXCEPTION 'Approved requests require HR review before being marked withdrawn.';
      END IF;

      IF NEW.user_id IS DISTINCT FROM OLD.user_id
         OR NEW.request_type IS DISTINCT FROM OLD.request_type
         OR NEW.start_date IS DISTINCT FROM OLD.start_date
         OR NEW.end_date IS DISTINCT FROM OLD.end_date
         OR NEW.reason IS DISTINCT FROM OLD.reason
         OR NEW.day_id IS DISTINCT FROM OLD.day_id
         OR NEW.requested_check_in IS DISTINCT FROM OLD.requested_check_in
         OR NEW.requested_check_out IS DISTINCT FROM OLD.requested_check_out
         OR NEW.routing_reason IS DISTINCT FROM OLD.routing_reason
         OR NEW.submitted_at IS DISTINCT FROM OLD.submitted_at
         OR NEW.decided_at IS DISTINCT FROM OLD.decided_at
         OR NEW.created_at IS DISTINCT FROM OLD.created_at
         OR NEW.duration_type IS DISTINCT FROM OLD.duration_type
         OR NEW.half_day_session IS DISTINCT FROM OLD.half_day_session
         OR NEW.session_start_time IS DISTINCT FROM OLD.session_start_time
         OR NEW.session_end_time IS DISTINCT FROM OLD.session_end_time
         OR NEW.effective_shift_start IS DISTINCT FROM OLD.effective_shift_start
         OR NEW.effective_shift_end IS DISTINCT FROM OLD.effective_shift_end
         OR NEW.withdrawn_at IS DISTINCT FROM OLD.withdrawn_at
         OR NEW.withdrawn_by IS DISTINCT FROM OLD.withdrawn_by
         OR NEW.withdrawal_reviewed_at IS DISTINCT FROM OLD.withdrawal_reviewed_at
         OR NEW.withdrawal_reviewed_by IS DISTINCT FROM OLD.withdrawal_reviewed_by
         OR NEW.withdrawal_review_note IS DISTINCT FROM OLD.withdrawal_review_note
         OR NEW.prior_status IS DISTINCT FROM OLD.prior_status
      THEN
        RAISE EXCEPTION 'You cannot alter approved request details or record HR withdrawal decisions on your own request.';
      END IF;

      IF OLD.withdrawal_status NOT IN ('none', 'rejected')
         OR NEW.withdrawal_status <> 'pending_hr_review'
         OR NEW.withdrawal_requested_by IS DISTINCT FROM auth.uid()
         OR length(trim(coalesce(NEW.withdrawal_reason, ''))) < 6
      THEN
        RAISE EXCEPTION 'Withdrawal requests must transition cleanly to pending_hr_review with a valid reason.';
      END IF;
    END IF;

    RETURN NEW;
  END IF;

  -- Non-self approver / HR updates:
  IF NEW.user_id IS DISTINCT FROM OLD.user_id
     OR NEW.request_type IS DISTINCT FROM OLD.request_type
     OR NEW.start_date IS DISTINCT FROM OLD.start_date
     OR NEW.end_date IS DISTINCT FROM OLD.end_date
     OR NEW.reason IS DISTINCT FROM OLD.reason
     OR NEW.day_id IS DISTINCT FROM OLD.day_id
     OR NEW.requested_check_in IS DISTINCT FROM OLD.requested_check_in
     OR NEW.requested_check_out IS DISTINCT FROM OLD.requested_check_out
     OR NEW.routing_reason IS DISTINCT FROM OLD.routing_reason
     OR NEW.submitted_at IS DISTINCT FROM OLD.submitted_at
     OR NEW.created_at IS DISTINCT FROM OLD.created_at
     OR NEW.duration_type IS DISTINCT FROM OLD.duration_type
     OR NEW.half_day_session IS DISTINCT FROM OLD.half_day_session
     OR NEW.session_start_time IS DISTINCT FROM OLD.session_start_time
     OR NEW.session_end_time IS DISTINCT FROM OLD.session_end_time
     OR NEW.effective_shift_start IS DISTINCT FROM OLD.effective_shift_start
     OR NEW.effective_shift_end IS DISTINCT FROM OLD.effective_shift_end
  THEN
    RAISE EXCEPTION 'Approvers may only record a decision or authorized withdrawal on a request.';
  END IF;

  IF (
       NEW.withdrawal_status IS DISTINCT FROM OLD.withdrawal_status
       OR NEW.withdrawn_at IS DISTINCT FROM OLD.withdrawn_at
       OR NEW.withdrawn_by IS DISTINCT FROM OLD.withdrawn_by
       OR NEW.withdrawal_reviewed_by IS DISTINCT FROM OLD.withdrawal_reviewed_by
     )
     AND NOT public.has_permission(auth.uid(), 'requests:approve:hr')
  THEN
    RAISE EXCEPTION 'Only authorized HR, Admin, or Super Admin reviewers may decide withdrawal requests.';
  END IF;

  RETURN NEW;
END;
$$;

REVOKE EXECUTE ON FUNCTION public.guard_request_approver_update() FROM PUBLIC, anon, authenticated;

-- 4. Replace direct self-withdraw shortcut with self withdrawal-request policy (HR review required)
DROP POLICY IF EXISTS requests_update_self_withdraw_approved ON public.requests;
DROP POLICY IF EXISTS requests_update_self_request_withdrawal ON public.requests;
CREATE POLICY requests_update_self_request_withdrawal ON public.requests
FOR UPDATE TO authenticated
USING (
  user_id = auth.uid()
  AND status = 'approved'
  AND request_type IN ('leave', 'wfh')
  AND withdrawal_status IN ('none', 'rejected')
  AND public.has_permission(auth.uid(), 'requests:submit:self')
)
WITH CHECK (
  user_id = auth.uid()
  AND status = 'approved'
  AND withdrawal_status = 'pending_hr_review'
  AND public.has_permission(auth.uid(), 'requests:submit:self')
);

-- 5. Allow first-time employee self-check-in to populate entry_source on a day
--    whose previously approved leave placeholder was cleanly withdrawn (OLD.check_in_at IS NULL).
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

  IF NEW.entry_source IS DISTINCT FROM OLD.entry_source THEN
    IF OLD.check_in_at IS NOT NULL
       OR NEW.entry_source NOT IN ('geofence_verified', 'wfh_authorized')
    THEN
      RAISE EXCEPTION 'Only an administrator can change these attendance details.';
    END IF;
  END IF;

  IF NEW.user_id IS DISTINCT FROM OLD.user_id
     OR NEW.work_date IS DISTINCT FROM OLD.work_date
     OR NEW.exception_type IS DISTINCT FROM OLD.exception_type
     OR NEW.exception_note IS DISTINCT FROM OLD.exception_note
     OR NEW.source IS DISTINCT FROM OLD.source
     OR NEW.import_batch_id IS DISTINCT FROM OLD.import_batch_id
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
