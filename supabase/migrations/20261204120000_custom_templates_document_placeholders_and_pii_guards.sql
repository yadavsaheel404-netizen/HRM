-- ============================================================================
-- Migration: Custom Template Document Placeholders & Static PII Guards
-- Additive, idempotent migration — preserves all existing templates, versions,
-- dispatch batches, and RLS policies. Do NOT apply without authorization.
-- ============================================================================

ALTER TABLE public.custom_email_templates
  ADD COLUMN IF NOT EXISTS document_placeholders text[] NOT NULL DEFAULT '{}',
  ADD COLUMN IF NOT EXISTS forbidden_source_literals text[] NOT NULL DEFAULT '{}';

ALTER TABLE public.custom_email_template_versions
  ADD COLUMN IF NOT EXISTS document_placeholders text[] NOT NULL DEFAULT '{}',
  ADD COLUMN IF NOT EXISTS forbidden_source_literals text[] NOT NULL DEFAULT '{}';
