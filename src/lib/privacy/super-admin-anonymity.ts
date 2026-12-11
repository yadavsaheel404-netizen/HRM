export type SerializableJson =
  | string
  | number
  | boolean
  | null
  | { [key: string]: SerializableJson | undefined }
  | SerializableJson[];

/**
 * The AI School HRM — Global Super Admin Anonymity & Redaction Utilities.
 *
 * Enforces one uniform rule for all non-Super-Admin viewers (Founder, HR, Admin,
 * Manager, Lead, Employee): whenever a Super Admin performs any action, ordinary
 * recipients see only the updated data and neutral system wording — never the
 * Super Admin's name, role ("Super Admin" / "System Administrator"), email,
 * TAS ID, or profile UUID.
 *
 * Internal immutable security logs (`audit_logs`, `attendance_manual_corrections`)
 * continue retaining the real actor identity strictly for authorized security
 * investigations.
 */

export type ProtectedIdentitySnapshot = {
  ids: ReadonlySet<string>;
  tokens: readonly string[];
};

export const EMPTY_PROTECTED_SNAPSHOT: ProtectedIdentitySnapshot = {
  ids: new Set<string>(),
  tokens: [],
};

/**
 * Notification types whose subject (owner of the submitted item) is the actor_id
 * or entity owner. When the subject is a protected Super Admin account, non-SA
 * recipients must never receive or resolve that notification.
 */
export const SUBJECT_ORIGINATED_NOTIFICATION_TYPES: ReadonlySet<string> = new Set([
  "request.submitted",
  "request.withdrawal_requested",
  "kyc.submitted",
  "document.uploaded",
  "profile.submitted",
  "break_request",
  "task_entry.submitted",
  "eod.submitted",
  "blocker.raised",
  "allocation.acknowledged",
]);

const ROLE_OR_ALIAS_TOKENS = [
  "manual_super_admin_override",
  "manual super admin override",
  "anonymous super admin",
  "super administrator",
  "system administrator",
  "protected account",
  "super admin",
  "super_admin",
] as const;

function escapeRegex(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function collectValidTokens(tokens: readonly string[]): string[] {
  return Array.from(
    new Set(
      tokens
        .map((t) => String(t ?? "").trim())
        .filter((t) => t.length >= 3),
    ),
  ).sort((a, b) => b.length - a.length);
}

/** True when a label or display string exposes Super Admin role/alias wording. */
export function isSuperAdminIdentityLabel(
  value: string | null | undefined,
  extraTokens: readonly string[] = [],
): boolean {
  if (!value || typeof value !== "string") return false;
  const lower = value.trim().toLowerCase();
  if (!lower) return false;
  if (ROLE_OR_ALIAS_TOKENS.some((tok) => lower.includes(tok))) {
    return true;
  }
  for (const token of collectValidTokens(extraTokens)) {
    if (lower.includes(token.toLowerCase())) {
      return true;
    }
  }
  return false;
}

/** Redacts a single actor/reviewer/creator UUID column for non-Super-Admin viewers. */
export function redactActorIdForViewer(
  actorId: string | null | undefined,
  protectedIds: ReadonlySet<string>,
  viewerIsSuperAdmin: boolean,
): string | null {
  if (!actorId) return null;
  if (!viewerIsSuperAdmin && protectedIds.has(actorId)) {
    return null;
  }
  return actorId;
}

/** Nulls any protected UUID field on a shallow row copy for non-Super-Admin viewers. */
export function redactActorColumns<T extends Record<string, unknown>>(
  row: T,
  fields: readonly (keyof T)[],
  protectedIds: ReadonlySet<string>,
  viewerIsSuperAdmin: boolean,
): T {
  if (viewerIsSuperAdmin || protectedIds.size === 0) return row;
  let next: T | null = null;
  for (const field of fields) {
    const val = row[field];
    if (typeof val === "string" && protectedIds.has(val)) {
      if (!next) next = { ...row };
      (next as Record<string, unknown>)[field as string] = null;
    }
  }
  return next ?? row;
}

/**
 * Redacts a resolved actor/reviewer/creator display name for non-Super-Admin viewers.
 * Never returns `"System Administrator"`, `"Protected Account"`, or `"Super Admin"`.
 */
export function redactActorNameForViewer(
  actorId: string | null | undefined,
  resolvedName: string | null | undefined,
  protectedIds: ReadonlySet<string>,
  viewerIsSuperAdmin: boolean,
  fallback: string | null = null,
): string | null {
  if (viewerIsSuperAdmin) return resolvedName ?? null;
  if (actorId && protectedIds.has(actorId)) return fallback;
  if (isSuperAdminIdentityLabel(resolvedName)) return fallback;
  return resolvedName ?? null;
}

/**
 * Scrubs Super Admin identifiers, role labels, and override ref tags from
 * user-visible strings while keeping natural neutral phrasing intact.
 */
export function scrubSuperAdminText(
  text: string | null | undefined,
  tokens: readonly string[] = [],
): string | null {
  if (text == null) return null;
  let out = String(text);

  // Strip manual override ref tag in visible notifications/notes
  out = out.replace(/\s*·?\s*Ref:\s*MAN-[A-Z0-9]+/gi, "");
  out = out.replace(/\[Manual Super Admin Override\]\s*/gi, "");
  out = out.replace(/manual_super_admin_override/gi, "attendance_update");
  out = out.replace(/Manual Super Admin Override/gi, "Attendance Update");

  // Neutralize common actor-attributed phrasing before bare token stripping
  out = out.replace(/\bby\s+(?:System Administrator|Super Administrator|Super Admin)\b/gi, "");
  out = out.replace(/\b(?:System Administrator|Super Administrator|Super Admin)\s+(approved|rejected|reviewed)\s+your\b/gi, (_, verb: string) => `Your`);
  out = out.replace(/\b(?:System Administrator|Super Administrator|Super Admin)\s+rated\b/gi, "Panel rating:");
  out = out.replace(/\b(?:System Administrator|Super Administrator|Super Admin)\b/gi, "Administration");
  out = out.replace(/\bProtected Account\b/gi, "Employee");

  for (const token of collectValidTokens(tokens)) {
    const re = new RegExp(escapeRegex(token), "gi");
    out = out.replace(re, "");
  }

  out = out
    .replace(/\s{2,}/g, " ")
    .replace(/\s+([.,;!?])/g, "$1")
    .trim();

  return out;
}

/** Redacts `manual_super_admin_override` entry source & label for non-Super-Admin viewers. */
export function redactEntrySourceForViewer(
  entrySource: string | null | undefined,
  viewerIsSuperAdmin: boolean,
  defaultLabelResolver?: (source: string | null | undefined) => string,
): { entrySource: string; entrySourceLabel: string } {
  const raw = entrySource || "geofence_verified";
  if (!viewerIsSuperAdmin && raw === "manual_super_admin_override") {
    return {
      entrySource: "approved_attendance_correction",
      entrySourceLabel: "Attendance Updated",
    };
  }
  const label = defaultLabelResolver
    ? defaultLabelResolver(raw)
    : raw === "approved_attendance_correction"
      ? "Attendance Updated"
      : raw.replace(/_/g, " ");
  return { entrySource: raw, entrySourceLabel: label };
}

/**
 * True when a notification row is about a protected Super Admin user (e.g. SA
 * submitting a request, KYC, EOD, task, blocker, or break). Such rows must never
 * appear in a non-Super-Admin user's feed or resolve via deep links.
 */
export function isNotificationProtectedSubject(
  row: {
    type?: string | null;
    actor_id?: string | null;
    title?: string | null;
    body?: string | null;
    entity_type?: string | null;
    entity_id?: string | null;
    metadata?: Record<string, unknown> | null;
  },
  snapshot: ProtectedIdentitySnapshot,
): boolean {
  const meta = (row.metadata ?? {}) as Record<string, unknown>;
  const empId = typeof meta["employeeId"] === "string" ? meta["employeeId"] : null;
  if (empId && snapshot.ids.has(empId)) return true;
  if (row.entity_type === "profile" && row.entity_id && snapshot.ids.has(row.entity_id)) {
    return true;
  }
  if (row.entity_id && snapshot.ids.has(row.entity_id)) {
    return true;
  }

  const notifType = String(row.type ?? "").trim();
  if (SUBJECT_ORIGINATED_NOTIFICATION_TYPES.has(notifType)) {
    if (row.actor_id && snapshot.ids.has(row.actor_id)) return true;
    const textBlob = `${row.title ?? ""} ${row.body ?? ""}`.toLowerCase();
    for (const token of collectValidTokens(snapshot.tokens)) {
      if (textBlob.includes(token.toLowerCase())) return true;
    }
    if (
      textBlob.includes("system administrator") ||
      textBlob.includes("super admin") ||
      textBlob.includes("protected account")
    ) {
      return true;
    }
  }

  return false;
}

function normalizeSaActedTitle(
  type: string,
  title: string,
  meta: Record<string, unknown>,
  tokens: readonly string[],
): string {
  // 1. Manual / corrected attendance notifications
  if (type.startsWith("attendance.manual_") || type.startsWith("attendance.correct_")) {
    const dateMatch = /Your attendance for ([^]+?) was marked/i.exec(title);
    if (dateMatch?.[1]) {
      return `Your attendance for ${dateMatch[1].trim()} has been updated`;
    }
    if (typeof meta["workDate"] === "string" && meta["workDate"]) {
      return "Attendance Updated";
    }
    return "Attendance Updated";
  }

  // 2. Request decision notifications ("<Name> approved/rejected your <type> request ...")
  const reqDecisionMatch = /^(?:System Administrator|Super Admin(?:istrator)?)\s+(approved|rejected|reviewed)\s+your\s+(.+)$/i.exec(title.trim());
  if (reqDecisionMatch) {
    const verb = reqDecisionMatch[1]!.toLowerCase();
    const rest = reqDecisionMatch[2]!.trim();
    return `Your ${rest} was ${verb}`;
  }

  // 3. Withdrawal / generic "by System Administrator" suffix
  let cleaned = title
    .replace(/\s+by\s+(?:System Administrator|Super Administrator|Super Admin)\b/gi, "")
    .replace(/^(?:System Administrator|Super Administrator|Super Admin)\s+(?:reviewed|updated|approved|rejected)\s+/i, "")
    .trim();

  if (/^your\s+.+\s+eod report$/i.test(cleaned)) {
    cleaned = `${cleaned} was reviewed`;
  }

  cleaned = scrubSuperAdminText(cleaned, tokens) ?? "";
  return cleaned || "Account Update";
}

function cleanMetadataForViewer(
  meta: Record<string, unknown> | null | undefined,
  snapshot: ProtectedIdentitySnapshot,
): Record<string, unknown> {
  if (!meta || typeof meta !== "object") return {};
  const next: Record<string, unknown> = {};
  for (const [key, val] of Object.entries(meta)) {
    const lowerKey = key.trim().toLowerCase();
    if (
      lowerKey === "protectedsubject" ||
      lowerKey === "actorrole" ||
      lowerKey === "actorname" ||
      lowerKey === "actoremail" ||
      lowerKey === "actorid"
    ) {
      continue;
    }
    if (lowerKey === "entrysource" && val === "manual_super_admin_override") {
      continue;
    }
    if (typeof val === "string") {
      if (snapshot.ids.has(val) || isSuperAdminIdentityLabel(val, snapshot.tokens)) {
        continue;
      }
      next[key] = val;
    } else if (
      typeof val === "number" ||
      typeof val === "boolean" ||
      val === null
    ) {
      next[key] = val;
    }
  }
  return next;
}

/**
 * Sanitizes a notification row for the viewer:
 * - Super Admin sees their own / authorized notifications unaltered.
 * - Non-Super-Admin viewers never receive protected-subject notifications (`null`).
 * - When a Super Admin performed an action on another user's record, `actor_id`
 *   becomes `null`, titles/bodies become neutral system wording, metadata is
 *   scrubbed, and `action_url` / `section` / `entity_id` deep links remain usable.
 */
export function sanitizeNotificationForViewer<
  T extends {
    user_id?: string | null;
    actor_id?: string | null;
    type?: string | null;
    title?: string | null;
    body?: string | null;
    entity_type?: string | null;
    entity_id?: string | null;
    metadata?: Record<string, unknown> | null;
  },
>(
  row: T,
  snapshot: ProtectedIdentitySnapshot,
  viewerIsSuperAdmin: boolean,
): T | null {
  if (viewerIsSuperAdmin) return row;

  if (isNotificationProtectedSubject(row, snapshot)) {
    return null;
  }

  const meta = (row.metadata ?? {}) as Record<string, unknown>;
  const blob = `${row.title ?? ""} ${row.body ?? ""} ${JSON.stringify(meta)}`.toLowerCase();
  const actorIsProtected = Boolean(row.actor_id && snapshot.ids.has(row.actor_id));
  const mentionsProtectedToken =
    isSuperAdminIdentityLabel(blob, snapshot.tokens) ||
    [...snapshot.ids].some((id) => blob.includes(id.toLowerCase()));

  if (!actorIsProtected && !mentionsProtectedToken) {
    return row;
  }

  const notifType = String(row.type ?? "").trim();
  const nextTitle = normalizeSaActedTitle(
    notifType,
    String(row.title ?? ""),
    meta,
    snapshot.tokens,
  );
  const rawBody = row.body ?? null;
  const nextBody =
    rawBody == null
      ? null
      : scrubSuperAdminText(
          rawBody.replace(/^(?:System Administrator|Super Admin(?:istrator)?)\s+rated\s+/i, "Interview rating: "),
          snapshot.tokens,
        );

  return {
    ...row,
    actor_id: null,
    title: nextTitle,
    body: nextBody,
    metadata: cleanMetadataForViewer(meta, snapshot),
  };
}

/** True if an audit row was acted upon by a protected Super Admin or targets one. */
export function isProtectedAuditRow(
  row: { actor_id?: string | null; entity_id?: string | null },
  protectedIds: ReadonlySet<string>,
): boolean {
  if (row.actor_id && protectedIds.has(row.actor_id)) return true;
  if (row.entity_id && protectedIds.has(row.entity_id)) return true;
  return false;
}

/** Strips Super Admin role arrays and protected identifiers from audit `detail` JSON. */
export function sanitizeAuditDetailForViewer(
  detail: unknown,
  snapshot: ProtectedIdentitySnapshot,
  viewerIsSuperAdmin: boolean,
): SerializableJson {
  if (!detail || typeof detail !== "object" || Array.isArray(detail)) {
    return {};
  }
  if (viewerIsSuperAdmin) {
    return detail as SerializableJson;
  }
  const clean: { [key: string]: SerializableJson | undefined } = {};
  for (const [k, v] of Object.entries(detail as Record<string, unknown>)) {
    if (
      (k === "actor_roles" || k === "granted_by_roles" || k === "revoked_by_roles") &&
      Array.isArray(v)
    ) {
      clean[k] = v.filter((r): r is string => typeof r === "string" && r !== "super_admin");
      continue;
    }
    if (typeof v === "string") {
      if (snapshot.ids.has(v)) {
        clean[k] = null;
      } else {
        clean[k] = scrubSuperAdminText(v, snapshot.tokens);
      }
      continue;
    }
    if (Array.isArray(v)) {
      clean[k] = v
        .filter((item) => !(typeof item === "string" && snapshot.ids.has(item)))
        .map((item) =>
          typeof item === "string"
            ? (scrubSuperAdminText(item, snapshot.tokens) as SerializableJson)
            : (item as SerializableJson),
        );
      continue;
    }
    if (v && typeof v === "object") {
      clean[k] = sanitizeAuditDetailForViewer(v, snapshot, false);
      continue;
    }
    if (typeof v === "number" || typeof v === "boolean" || v === null) {
      clean[k] = v;
    }
  }
  return clean;
}
