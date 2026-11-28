import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { describeUnknownError, describeUserFacingError } from "../describe-error";

const FIX_MIGRATION_SQL = readFileSync(
  path.resolve(__dirname, "../../../supabase/migrations/20261128150000_fix_requests_rls_infinite_recursion.sql"),
  "utf8",
);

describe("Requests RLS 42P17 Fix — Non-Recursive Policy & Security Helper Guarantees", () => {
  it("defines hardened SECURITY DEFINER helpers with fixed search_path and restricted EXECUTE grants", () => {
    expect(FIX_MIGRATION_SQL).toContain(
      "CREATE OR REPLACE FUNCTION public.is_assigned_request_reporting_approver",
    );
    expect(FIX_MIGRATION_SQL).toContain(
      "CREATE OR REPLACE FUNCTION public.request_stage1_is_cleared_for_hr",
    );
    expect(FIX_MIGRATION_SQL).toMatch(/SECURITY DEFINER\s+SET search_path = public/);
    expect(FIX_MIGRATION_SQL).toContain(
      "REVOKE ALL ON FUNCTION public.is_assigned_request_reporting_approver(uuid, uuid) FROM PUBLIC",
    );
    expect(FIX_MIGRATION_SQL).toContain(
      "REVOKE ALL ON FUNCTION public.request_stage1_is_cleared_for_hr(uuid) FROM PUBLIC",
    );
    expect(FIX_MIGRATION_SQL).toContain(
      "GRANT EXECUTE ON FUNCTION public.is_assigned_request_reporting_approver(uuid, uuid) TO authenticated, service_role",
    );
    expect(FIX_MIGRATION_SQL).toContain(
      "GRANT EXECUTE ON FUNCTION public.request_stage1_is_cleared_for_hr(uuid) TO authenticated, service_role",
    );
  });

  it("eliminates direct request_approvals subqueries from all public.requests RLS policies (no 42P17 cycle)", () => {
    const policiesSection = FIX_MIGRATION_SQL.slice(
      FIX_MIGRATION_SQL.indexOf("-- 3. Break cycle on `public.requests` SELECT policy"),
    );
    expect(policiesSection).not.toMatch(/FROM\s+public\.request_approvals/i);
    expect(policiesSection).not.toMatch(/FROM\s+request_approvals/i);
    expect(policiesSection).toContain("public.is_assigned_request_reporting_approver(id, auth.uid())");
    expect(policiesSection).toContain(
      "public.request_stage1_is_cleared_for_hr(request_approvals.request_id)",
    );
  });

  it("preserves Founder read-only and blocks self-approval in policies", () => {
    expect(FIX_MIGRATION_SQL).toContain("NOT public.has_role(auth.uid(), 'founder'::public.app_role)");
    expect(FIX_MIGRATION_SQL).toContain("r.user_id <> auth.uid()");
    expect(FIX_MIGRATION_SQL).toContain("user_id <> auth.uid()");
  });
});

describe("User-Facing Error Sanitization", () => {
  it("redacts PostgreSQL 42P17 recursion and 42501 permission errors cleanly while surfacing safe diagnostic codes", () => {
    const rlsErr = {
      code: "42P17",
      message: 'infinite recursion detected in policy for relation "requests"',
    };
    const formatted = describeUserFacingError(rlsErr);
    expect(formatted.diagnosticCode).toBe("DB-42P17");
    expect(formatted.userMessage).not.toMatch(/infinite recursion|relation "requests"/i);

    const permErr = {
      code: "42501",
      message: 'permission denied for table "relieving_cases"',
    };
    const formattedPerm = describeUserFacingError(permErr);
    expect(formattedPerm.diagnosticCode).toBe("DB-42501");
    expect(formattedPerm.userMessage).not.toContain("relieving_cases");
  });

  it("preserves safe domain messages and developer describeUnknownError output", () => {
    const domain = describeUserFacingError(new Error("Awaiting reporting approval."));
    expect(domain).toEqual({
      userMessage: "Awaiting reporting approval.",
      diagnosticCode: null,
    });
    expect(describeUnknownError({ code: "42P17", message: "boom" })).toBe("boom (code 42P17)");
  });
});
