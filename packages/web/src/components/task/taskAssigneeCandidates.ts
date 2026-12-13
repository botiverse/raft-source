/**
 * A joint channel can project the same global user through multiple servers.
 * Task ownership is keyed by that global id, so the picker must expose one
 * logical candidate rather than one row per membership provenance.
 *
 * Preserve the first occurrence of each logical id in the option ordering, but
 * choose that id's representative from a stable projection/profile key. Joint
 * projection query order is not an identity property: [A, B] and [B, A] must
 * render the same label and avatar for the same global actor.
 */
type TaskAssigneeMember = {
  id: string;
  serverId?: string;
  name?: string;
  displayName?: string | null;
  avatarUrl?: string | null;
};

function representativeKey(member: TaskAssigneeMember): string {
  return JSON.stringify([
    member.serverId ?? "",
    member.displayName ?? "",
    member.name ?? "",
    member.avatarUrl ?? "",
  ]);
}

export function dedupeTaskAssigneeMembers<T extends TaskAssigneeMember>(members: readonly T[]): T[] {
  const byId = new Map<string, T>();
  for (const member of members) {
    const current = byId.get(member.id);
    if (!current || representativeKey(member) < representativeKey(current)) {
      byId.set(member.id, member);
    }
  }
  return [...byId.values()];
}

type TaskAssigneeKind = "user" | "agent";

/** The fields of a task history event this ordering reads. */
type TaskAssigneeHistoryEvent = {
  eventType: string;
  payload: Record<string, unknown>;
};

function assigneeKey(type: unknown, id: unknown): string | null {
  if ((type !== "user" && type !== "agent") || typeof id !== "string" || id === "") return null;
  return `${type}:${id}`;
}

/**
 * The people who recently owned this task, most recent first, as picker
 * option ids (`user:<id>` / `agent:<id>`).
 *
 * `history` is the task's history in the order the server returns it (oldest
 * first, by event sequence). Each `assignee_changed` event, newest first,
 * contributes its new assignee and then the one it moved from; the current
 * assignee leads when there is any assignee history at all. Ids not in
 * `candidates` (no longer channel members) are dropped: this only reorders
 * the picker, it never adds anyone to it. Events with missing or unknown
 * payload fields contribute nothing. With no assignee history the result is
 * empty, so the picker keeps its usual order.
 */
export function recentTaskAssigneeOptionIds(
  history: readonly TaskAssigneeHistoryEvent[],
  current: { type: TaskAssigneeKind | null | undefined; id: string | null | undefined },
  candidates: ReadonlySet<string>,
): string[] {
  const fromHistory: string[] = [];
  for (let i = history.length - 1; i >= 0; i--) {
    const event = history[i];
    if (event.eventType !== "assignee_changed") continue;
    const payload = event.payload ?? {};
    fromHistory.push(
      ...[assigneeKey(payload.assigneeType, payload.assigneeId), assigneeKey(payload.previousAssigneeType, payload.previousAssigneeId)]
        .filter((key): key is string => key !== null),
    );
  }
  if (fromHistory.length === 0) return [];
  const ordered = [assigneeKey(current.type, current.id), ...fromHistory];
  const seen = new Set<string>();
  const result: string[] = [];
  for (const key of ordered) {
    if (key === null || seen.has(key) || !candidates.has(key)) continue;
    seen.add(key);
    result.push(key);
  }
  return result;
}

/** Moves the options named in `recentIds` to the front in that order; the rest
 *  keep their relative order. */
export function orderRecentAssigneesFirst<T extends { id: string }>(options: readonly T[], recentIds: readonly string[]): T[] {
  if (recentIds.length === 0) return [...options];
  const rank = new Map(recentIds.map((id, index) => [id, index]));
  const recent = options.filter((option) => rank.has(option.id))
    .sort((a, b) => rank.get(a.id)! - rank.get(b.id)!);
  return [...recent, ...options.filter((option) => !rank.has(option.id))];
}
