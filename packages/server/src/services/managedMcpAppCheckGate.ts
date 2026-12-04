import { randomUUID } from "node:crypto";

import { currentTimeMs } from "@botiverse/raft-shared";

import { getBoundedRedis } from "../redis";

/**
 * Who may contact an MCP App's server right now, for the check the details page asks for when it opens
 * (#587 site 9). Two rules, both per App:
 *
 * - An automatic check is skipped when the App was checked within `MCP_APP_AUTO_CHECK_FRESH_MS`, by
 *   anyone, from any trigger (the caller reads `last_checked_at`).
 * - One check at a time: a check holds a claim, shared by every replica through Redis (SET NX EX; this
 *   replica's memory when Redis is not configured or does not answer). An automatic check that finds
 *   the claim taken does not contact the server; the caller waits a bounded time for the running
 *   check's answer instead. A manual check (`force`) always runs; it still takes the claim, so
 *   automatic checks that arrive meanwhile wait for its answer instead of sending their own.
 *
 * Redis is the bounded client (short command timeout, no offline queue): a Redis outage costs the
 * dedup across replicas, never a hung Refresh. The claim expires by itself after `CLAIM_SECONDS`,
 * longer than one check can run (15 s probe, 20 s gateway call), so a replica that dies mid-check
 * never blocks the App for longer than that.
 */
export const MCP_APP_AUTO_CHECK_FRESH_MS = 60 * 60 * 1000;
/** How long an automatic check that found another check running waits for its answer. */
export const MCP_APP_CHECK_WAIT_MS = 25_000;
const CLAIM_SECONDS = 60;
const CLAIM_KEY_PREFIX = "slock:mcp-app-check:v1";
const REDIS_COMMAND_TIMEOUT_MS = 500;

export type McpAppCheckClaimBackend = {
  /** True when the key was free and is now `token`'s for `ttlSeconds`. */
  claim(key: string, token: string, ttlSeconds: number): Promise<boolean>;
  /** Takes the key whoever held it (a manual check). */
  take(key: string, token: string, ttlSeconds: number): Promise<void>;
  /** Frees the key only while it is still `token`'s. */
  release(key: string, token: string): Promise<void>;
};

type LocalClaim = { token: string; expiresAtMs: number };
const localClaims = new Map<string, LocalClaim>();

function liveLocalClaim(key: string): LocalClaim | null {
  const entry = localClaims.get(key);
  if (!entry) return null;
  if (entry.expiresAtMs <= currentTimeMs()) {
    localClaims.delete(key);
    return null;
  }
  return entry;
}

const localBackend: McpAppCheckClaimBackend = {
  async claim(key, token, ttlSeconds) {
    if (liveLocalClaim(key)) return false;
    localClaims.set(key, { token, expiresAtMs: currentTimeMs() + ttlSeconds * 1_000 });
    return true;
  },
  async take(key, token, ttlSeconds) {
    localClaims.set(key, { token, expiresAtMs: currentTimeMs() + ttlSeconds * 1_000 });
  },
  async release(key, token) {
    if (liveLocalClaim(key)?.token === token) localClaims.delete(key);
  },
};

// Compare-and-delete in one step, so a claim taken by a later check is never freed by an earlier one.
const RELEASE_IF_OWNED = "if redis.call('get', KEYS[1]) == ARGV[1] then return redis.call('del', KEYS[1]) else return 0 end";

/**
 * Redis when it is configured, falling back to this replica's memory for a command Redis does not
 * answer in time: the claim then holds only on this replica, which is still one check per App here.
 */
const defaultBackend: McpAppCheckClaimBackend = {
  async claim(key, token, ttlSeconds) {
    const redis = getBoundedRedis(REDIS_COMMAND_TIMEOUT_MS);
    if (!redis) return localBackend.claim(key, token, ttlSeconds);
    try {
      return (await redis.set(key, token, "EX", ttlSeconds, "NX")) === "OK";
    } catch {
      return localBackend.claim(key, token, ttlSeconds);
    }
  },
  async take(key, token, ttlSeconds) {
    const redis = getBoundedRedis(REDIS_COMMAND_TIMEOUT_MS);
    await localBackend.take(key, token, ttlSeconds);
    if (redis) await redis.set(key, token, "EX", ttlSeconds).catch(() => undefined);
  },
  async release(key, token) {
    await localBackend.release(key, token);
    const redis = getBoundedRedis(REDIS_COMMAND_TIMEOUT_MS);
    if (redis) await redis.eval(RELEASE_IF_OWNED, 1, key, token).catch(() => undefined);
  },
};

/** Whether a check at `lastCheckedAt` still answers an automatic check at `nowMs`. */
export function mcpAppCheckIsFresh(lastCheckedAt: Date | null, nowMs: number): boolean {
  if (!lastCheckedAt) return false;
  // A clock a little ahead of this replica's reads as just checked, not as stale.
  return nowMs - lastCheckedAt.getTime() < MCP_APP_AUTO_CHECK_FRESH_MS;
}

/**
 * Runs `check` under the App's claim. `force` (manual) always runs; otherwise it runs only when the
 * claim was free, and the result says whether it ran. The claim is given back without holding up
 * the answer.
 */
export async function withMcpAppCheckClaim(
  mcpServerId: string,
  options: { force: boolean },
  check: () => Promise<void>,
  backend: McpAppCheckClaimBackend = defaultBackend,
): Promise<{ ran: boolean }> {
  const key = `${CLAIM_KEY_PREFIX}:${mcpServerId}`;
  const token = randomUUID();
  if (options.force) await backend.take(key, token, CLAIM_SECONDS).catch(() => undefined);
  else if (!(await backend.claim(key, token, CLAIM_SECONDS))) return { ran: false };
  try {
    await check();
    return { ran: true };
  } finally {
    void backend.release(key, token).catch(() => undefined);
  }
}

/** Tests only. */
export function resetMcpAppCheckClaimsForTests(): void {
  localClaims.clear();
}
