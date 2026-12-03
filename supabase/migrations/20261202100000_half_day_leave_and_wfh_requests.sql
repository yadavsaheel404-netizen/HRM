-- Staged Non-Destructive Migration: Half-Day Leave & Half-Day WFH Requests + Work-Mode Segments
-- Safe to apply online: additive columns with defaults, idempotent CHECK constraints, and partial index.
-- Does NOT modify existing attendance timestamps, requests, or RLS policies.

-- 1. Extend public.requests for Full-Day vs Half-Day (First Half / Second Half)
ALTER TABLE public.requests
  ADD COLUMN IF NOT EXISTS duration_type text NOT NULL DEFAULT 'full_day',
  ADD COLUMN IF NOT EXISTS half_day_session text NULL,
  ADD COLUMN IF NOT EXISTS session_start_time time NULL,
  ADD COLUMN IF NOT EXISTS session_end_time time NULL,
  ADD COLUMN IF NOT EXISTS effective_shift_start time NULL,
  ADD COLUMN IF NOT EXISTS effective_shift_end time NULL;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conname = 'requests_duration_type_check'
      AND conrelid = 'public.requests'::regclass
  ) THEN
    ALTER TABLE public.requests
      ADD CONSTRAINT requests_duration_type_check
      CHECK (duration_type IN ('full_day', 'half_day'));
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conname = 'requests_half_day_session_check'
      AND conrelid = 'public.requests'::regclass
  ) THEN
    ALTER TABLE public.requests
      ADD CONSTRAINT requests_half_day_session_check
      CHECK (half_day_session IS NULL OR half_day_session IN ('first_half', 'second_half'));
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conname = 'requests_half_day_consistency_check'
      AND conrelid = 'public.requests'::regclass
  ) THEN
    ALTER TABLE public.requests
      ADD CONSTRAINT requests_half_day_consistency_check
      CHECK (
        (duration_type = 'full_day' AND half_day_session IS NULL)
        OR (
          duration_type = 'half_day'
          AND half_day_session IN ('first_half', 'second_half')
          AND start_date = end_date
          AND request_type IN ('leave', 'wfh')
        )
      );
  END IF;
END $$;

CREATE INDEX IF NOT EXISTS idx_requests_user_active_dates
  ON public.requests (user_id, start_date, end_date)
  WHERE status IN ('pending', 'approved');

-- 2. Extend public.attendance_days with chronological within-day work mode transitions
-- Keeps single daily attendance row per (user_id, work_date) without duplicate attendance rows.
ALTER TABLE public.attendance_days
  ADD COLUMN IF NOT EXISTS work_mode_segments jsonb NOT NULL DEFAULT '[]'::jsonb;

-- 3. Preserve non-approver immutability on new half-day snapshot columns
CREATE OR REPLACE FUNCTION public.guard_request_approver_update()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
BEGIN
  IF auth.uid() IS NULL OR NEW.user_id = auth.uid() THEN
    RETURN NEW;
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
     OR NEW.created_at IS DISTINCT FROM OLD.created_at
     OR NEW.duration_type IS DISTINCT FROM OLD.duration_type
     OR NEW.half_day_session IS DISTINCT FROM OLD.half_day_session
     OR NEW.session_start_time IS DISTINCT FROM OLD.session_start_time
     OR NEW.session_end_time IS DISTINCT FROM OLD.session_end_time
     OR NEW.effective_shift_start IS DISTINCT FROM OLD.effective_shift_start
     OR NEW.effective_shift_end IS DISTINCT FROM OLD.effective_shift_end
  THEN
    RAISE EXCEPTION 'Approvers may only record a decision on a request.';
  END IF;

  RETURN NEW;
END;
$$;

REVOKE EXECUTE ON FUNCTION public.guard_request_approver_update() FROM PUBLIC, anon, authenticated;
