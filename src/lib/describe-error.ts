// Dependency-free: safe to import from browser components and server code alike.
/**
 * Turns any thrown value into a human-readable sentence — never "[object Object]".
 *
 * Errors thrown inside a server function are serialized across the RPC
 * boundary, so the browser receives a plain object (`{ message, code, hint }`
 * for Postgres failures), not an `Error` instance. `String(thatObject)` yields
 * "[object Object]", which is why real failures were invisible.
 */
export function describeUnknownError(error: unknown): string {
  if (error instanceof Error && error.message) return error.message;

  if (typeof Response !== "undefined" && error instanceof Response) {
    return `Request failed with status ${error.status}${error.url ? ` at ${error.url}` : ""}`;
  }

  if (typeof error === "string" && error.trim()) return error;

  if (error != null && typeof error === "object") {
    const shape = error as { message?: unknown; details?: unknown; hint?: unknown; code?: unknown };
    const message = typeof shape.message === "string" ? shape.message.trim() : "";
    if (message) {
      const extras = [
        typeof shape.details === "string" && shape.details.trim() ? shape.details.trim() : null,
        typeof shape.hint === "string" && shape.hint.trim() ? shape.hint.trim() : null,
        typeof shape.code === "string" && shape.code.trim() ? `code ${shape.code.trim()}` : null,
      ].filter(Boolean);
      return extras.length ? `${message} (${extras.join("; ")})` : message;
    }
  }

  return "Something went wrong.";
}

const PG_INTERNAL_RE =
  /infinite recursion detected in policy|permission denied for (?:table|relation|schema|function)|violates row-level security policy|relation "[^"]+" (?:does not exist|already exists)|postgres(?:ql)?:\/\/|syntax error at or near/i;

/**
 * Formats an unknown error safely for end-user UI surfaces without leaking
 * internal SQL relation names, policy definitions, or connection details,
 * while surfacing a compact diagnostic reference code for developers.
 */
export function describeUserFacingError(error: unknown): {
  userMessage: string;
  diagnosticCode: string | null;
} {
  const raw = describeUnknownError(error);
  let code: string | null = null;
  if (error != null && typeof error === "object" && "code" in error) {
    const rawCode = (error as { code?: unknown }).code;
    if (typeof rawCode === "string" && rawCode.trim()) code = rawCode.trim();
  }
  if (!code) {
    const m = raw.match(/\b(42P17|42501|42P01|23505|23503|PGRST\d+)\b/);
    if (m?.[1]) code = m[1];
  }

  if (code === "42P17" || /infinite recursion detected in policy/i.test(raw)) {
    return {
      userMessage:
        "A database access policy configuration error prevented loading this page. Your administrator can inspect the server log with the reference code below.",
      diagnosticCode: "DB-42P17",
    };
  }

  if (code === "42501" || PG_INTERNAL_RE.test(raw)) {
    return {
      userMessage:
        "A database permission or schema check blocked this operation. No records were modified.",
      diagnosticCode: code ? `DB-${code}` : "DB-POLICY",
    };
  }

  return {
    userMessage: raw,
    diagnosticCode: code ? `Ref-${code}` : null,
  };
}
