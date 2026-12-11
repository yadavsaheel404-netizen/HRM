/**
 * Server-only helper that loads the live Super Admin IDs and identity tokens
 * (full name, work email, employee code) strictly from `supabaseAdmin` so
 * server functions and notification emitters can strip them before ordinary
 * recipients or non-Super-Admin API callers ever see them.
 *
 * The returned tokens must NEVER be sent to client callers.
 */
import { supabaseAdmin } from "@/integrations/supabase/client.server";
import type { ProtectedIdentitySnapshot } from "./super-admin-anonymity";

export async function loadProtectedIdentitySnapshot(): Promise<ProtectedIdentitySnapshot> {
  const { data: roleRows, error: roleErr } = await supabaseAdmin
    .from("user_roles")
    .select("user_id")
    .eq("role", "super_admin");

  if (roleErr) throw roleErr;

  const ids = new Set<string>((roleRows ?? []).map((r) => r.user_id).filter(Boolean));
  if (ids.size === 0) {
    return { ids, tokens: [] };
  }

  const { data: profiles, error: profErr } = await supabaseAdmin
    .from("profiles")
    .select("full_name, work_email, employee_code")
    .in("id", [...ids]);

  if (profErr) throw profErr;

  const tokenSet = new Set<string>();
  for (const p of profiles ?? []) {
    if (p.full_name?.trim()) tokenSet.add(p.full_name.trim());
    if (p.work_email?.trim()) tokenSet.add(p.work_email.trim());
    if (p.employee_code?.trim()) tokenSet.add(p.employee_code.trim());
  }

  return {
    ids,
    tokens: [...tokenSet].sort((a, b) => b.length - a.length),
  };
}
