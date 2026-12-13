/**
 * Per-visible-scope heartbeat seq protocol (#proj-frontend:#138 / #raft-botiverse-deployment:#431).
 *
 * Clients register the conversation IDs currently visible on screen via
 * `HEARTBEAT_SCOPES_SET_EVENT`. The server authorizes each ID with the same
 * read check as `GET /api/messages/sync` and attaches an optional `scopeSeqs`
 * map to `heartbeat` payloads containing each authorized visible scope's max
 * seq from Redis/memory (never querying the database on heartbeat ticks).
 *
 * Compatibility & fail-safe rule:
 * - Older clients ignore `scopeSeqs`.
 * - Newer clients receiving no `scopeSeqs` (older server, Redis unavailable) or
 *   missing a specific scope key (cold replica/cache) MUST fall back to the
 *   server-wide `seq` check for that scope so no message is ever missed.
 */
export const HEARTBEAT_SCOPES_SET_EVENT = "heartbeat:scopes";

/** Maximum visible conversation scopes a single socket may register for heartbeat tracking. */
export const HEARTBEAT_SCOPES_MAX_IDS = 12;

export interface HeartbeatScopesPayload {
  channelIds: string[];
}

export interface HeartbeatPayload {
  seq: number;
  ts: number;
  scopeSeqs?: Record<string, number>;
}

/**
 * Normalize and bound an incoming `heartbeat:scopes` payload.
 * Non-object payloads or non-array `channelIds` return `[]`; entries are
 * trimmed non-empty strings, deduplicated in order, and capped at
 * `HEARTBEAT_SCOPES_MAX_IDS`.
 */
export function parseHeartbeatScopeChannelIds(raw: unknown): string[] {
  if (!raw || typeof raw !== "object") return [];
  const candidate = (raw as { channelIds?: unknown }).channelIds;
  if (!Array.isArray(candidate)) return [];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const item of candidate) {
    if (typeof item !== "string") continue;
    const id = item.trim();
    if (!id || id.length > 128 || seen.has(id)) continue;
    seen.add(id);
    out.push(id);
    if (out.length >= HEARTBEAT_SCOPES_MAX_IDS) break;
  }
  return out;
}
