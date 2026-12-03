/**
 * The AI School HRM — Project-Wise Attendance Membership Helpers (pure, isomorphic).
 *
 * Derives employee membership in a project strictly from `project_allocations`
 * effective dates and project lifecycle completion bounds — NEVER from allocation %.
 */

export type OversightProjectOption = {
  id: string;
  name: string;
  code: string | null;
  status: string;
  clientName: string | null;
  effectiveCompletionDate: string | null;
  activeMemberCount: number;
};

export type ProjectAllocationLite = {
  userId: string;
  projectId: string;
  projectName: string;
  projectCode: string | null;
  projectStatus: string;
  startDate: string;
  endDate: string | null;
  status: string;
  endedAt: string | null;
  effectiveCompletionDate: string | null;
  completedAt: string | null;
  projectUpdatedAt: string | null;
};

export function isoDateInIst(timestamp: string | null | undefined): string | null {
  if (!timestamp) return null;
  const ms = Date.parse(timestamp);
  if (Number.isNaN(ms)) return null;
  const IST_OFFSET_MS = (5 * 60 + 30) * 60_000;
  return new Date(ms + IST_OFFSET_MS).toISOString().slice(0, 10);
}

/**
 * Returns true if an allocation record represents active project membership on `dateIso`.
 * Respects:
 *  - `alloc.startDate <= dateIso`
 *  - `alloc.endDate` (and `alloc.endedAt` if status is 'ended' and `endDate` is missing)
 *  - `projectStatus`: excludes `'draft'`; for `'completed'` or `'archived'` enforces cutoff at
 *    `effectiveCompletionDate ?? completedAt ?? projectUpdatedAt` so historical views remain intact
 *    while Today/future completed-project queries show 0 active staffing.
 */
export function isProjectAllocationEffectiveOnDate(
  alloc: ProjectAllocationLite,
  dateIso: string,
): boolean {
  if (!alloc.projectId || !alloc.userId) return false;
  if (alloc.projectStatus === "draft") return false;
  if (alloc.startDate && dateIso < alloc.startDate) return false;

  const allocEnd =
    alloc.endDate ??
    (alloc.status === "ended" ? isoDateInIst(alloc.endedAt) : null);
  if (allocEnd && dateIso > allocEnd) return false;

  if (alloc.projectStatus === "completed" || alloc.projectStatus === "archived") {
    const projectCutoff =
      alloc.effectiveCompletionDate ??
      isoDateInIst(alloc.completedAt) ??
      isoDateInIst(alloc.projectUpdatedAt);
    if (projectCutoff && dateIso > projectCutoff) return false;
  }

  return true;
}

/**
 * Resolves unique member IDs and `(userId|workDate)` keys assigned to `projectId`
 * across a date array. Multi-project employees are deduplicated per `(project, date)`.
 */
export function resolveProjectMembershipForRange(
  allocations: readonly ProjectAllocationLite[],
  projectId: string,
  dates: readonly string[],
  eligibleUserIds?: ReadonlySet<string> | null,
): { memberIds: Set<string>; memberDateKeys: Set<string> } {
  const memberIds = new Set<string>();
  const memberDateKeys = new Set<string>();

  const projectAllocs = allocations.filter((a) => a.projectId === projectId);
  if (projectAllocs.length === 0 || dates.length === 0) {
    return { memberIds, memberDateKeys };
  }

  for (const d of dates) {
    for (const a of projectAllocs) {
      if (eligibleUserIds && !eligibleUserIds.has(a.userId)) continue;
      if (isProjectAllocationEffectiveOnDate(a, d)) {
        memberIds.add(a.userId);
        memberDateKeys.add(`${a.userId}|${d}`);
      }
    }
  }

  return { memberIds, memberDateKeys };
}

/**
 * Resolves active project badge labels (`code || name`) per user on a reference date
 * (deduplicated per user).
 */
export function resolveUserProjectsOnDate(
  allocations: readonly ProjectAllocationLite[],
  dateIso: string,
): Map<string, Array<{ projectId: string; code: string | null; name: string }>> {
  const map = new Map<string, Array<{ projectId: string; code: string | null; name: string }>>();
  const seenPerUser = new Set<string>();

  for (const a of allocations) {
    if (!isProjectAllocationEffectiveOnDate(a, dateIso)) continue;
    const dedupKey = `${a.userId}|${a.projectId}`;
    if (seenPerUser.has(dedupKey)) continue;
    seenPerUser.add(dedupKey);
    const list = map.get(a.userId) ?? [];
    list.push({ projectId: a.projectId, code: a.projectCode, name: a.projectName });
    map.set(a.userId, list);
  }

  return map;
}
