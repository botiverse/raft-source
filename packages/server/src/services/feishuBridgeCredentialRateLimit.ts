/**
 * The Feishu bridge's credential-entry budget (design "飞书 bridge MVP" v5,
 * 1.1 step 2.0). Entering credentials makes Raft call Feishu with them, so
 * without a budget our egress would test keys for anyone: per server 10 an
 * hour, per person 5 per 10 minutes. Every attempt that reaches the check
 * counts, whether it then succeeds or fails; both budgets count each attempt.
 *
 * Counted across replicas in Redis (fixed windows). Where the server runs
 * without Redis (one replica: local development, tests) this process's memory
 * is the whole count. A Redis error refuses (`limiter_unavailable`, answered
 * 503): this endpoint fails closed, unlike the budgets that fail open (Tenny,
 * #botiverse-raft-IM-bridge:#70).
 */
import { getRedis, isRedisAvailable } from "../redis";

export const FEISHU_CREDENTIALS_SERVER_LIMIT = 10;
export const FEISHU_CREDENTIALS_SERVER_WINDOW_SECONDS = 60 * 60;
export const FEISHU_CREDENTIALS_ACTOR_LIMIT = 5;
export const FEISHU_CREDENTIALS_ACTOR_WINDOW_SECONDS = 10 * 60;

export type FeishuCredentialAdmission =
  | { admitted: true }
  | { admitted: false; reason: "rate_limited"; retryAfterSeconds: number }
  | { admitted: false; reason: "limiter_unavailable" };

const COUNT = `
local n = redis.call("INCR", KEYS[1])
if n == 1 then redis.call("EXPIRE", KEYS[1], ARGV[1]) end
local ttl = redis.call("TTL", KEYS[1])
if ttl < 0 then redis.call("EXPIRE", KEYS[1], ARGV[1]); ttl = tonumber(ARGV[1]) end
return {n, ttl}`;

const memory = new Map<string, { count: number; resetAtMs: number }>();

function countInMemory(key: string, windowSeconds: number, nowMs: number): [number, number] {
  let entry = memory.get(key);
  if (!entry || entry.resetAtMs <= nowMs) {
    entry = { count: 0, resetAtMs: nowMs + windowSeconds * 1000 };
    memory.set(key, entry);
  }
  entry.count += 1;
  if (memory.size > 10_000) {
    for (const [k, v] of memory) if (v.resetAtMs <= nowMs) memory.delete(k);
  }
  return [entry.count, (entry.resetAtMs - nowMs) / 1000];
}

/**
 * Count one hit on each fixed window (Redis across replicas; this process's
 * memory where the server runs without Redis). Null when Redis errored: the
 * caller fails closed. Also the callback ingress's per-IP windows (F3;
 * unsigned and signed-failure counted apart, #botiverse-raft-IM-bridge:#80).
 */
export async function countFeishuFixedWindows(
  windows: ReadonlyArray<{ key: string; seconds: number }>,
  nowMs: number,
): Promise<Array<[count: number, ttlSeconds: number]> | null> {
  const counts: Array<[number, number]> = [];
  if (isRedisAvailable()) {
    try {
      for (const window of windows) {
        const [count, ttl] = await getRedis().eval(COUNT, 1, window.key, String(window.seconds)) as [number, number];
        counts.push([Number(count), Number(ttl)]);
      }
    } catch {
      return null;
    }
  } else {
    for (const window of windows) counts.push(countInMemory(window.key, window.seconds, nowMs));
  }
  return counts;
}

/** Seconds until every window over its limit resets; 0 when none is over. */
export function feishuRetryAfterSeconds(
  windows: ReadonlyArray<{ limit: number; seconds: number }>,
  counts: ReadonlyArray<[number, number]>,
): number {
  let retryAfterSeconds = 0;
  windows.forEach((window, index) => {
    const [count, ttl] = counts[index]!;
    if (!Number.isFinite(count) || count > window.limit) {
      retryAfterSeconds = Math.max(retryAfterSeconds, Math.max(1, Math.ceil(Number.isFinite(ttl) ? ttl : window.seconds)));
    }
  });
  return retryAfterSeconds;
}

/** Count one credential entry against the server's and the person's windows. */
export async function admitFeishuCredentialEntry(input: {
  serverId: string;
  userId: string;
  nowMs?: number;
}): Promise<FeishuCredentialAdmission> {
  const nowMs = input.nowMs ?? Date.now();
  const windows = [
    { key: `slock:feishu-credentials:server:${input.serverId}`, limit: FEISHU_CREDENTIALS_SERVER_LIMIT, seconds: FEISHU_CREDENTIALS_SERVER_WINDOW_SECONDS },
    { key: `slock:feishu-credentials:actor:${input.userId}`, limit: FEISHU_CREDENTIALS_ACTOR_LIMIT, seconds: FEISHU_CREDENTIALS_ACTOR_WINDOW_SECONDS },
  ];
  const counts = await countFeishuFixedWindows(windows, nowMs);
  if (!counts) return { admitted: false, reason: "limiter_unavailable" };
  const retryAfterSeconds = feishuRetryAfterSeconds(windows, counts);
  return retryAfterSeconds > 0 ? { admitted: false, reason: "rate_limited", retryAfterSeconds } : { admitted: true };
}

/**
 * F6b: preflight and enable read each chosen group from Feishu (its details and the bot's membership),
 * so they have their own budget per server, apart from credential entry's (Tenny #74: a few rechecks
 * must not lock out an admin who is fixing credentials). Every request that reaches the check counts,
 * passed or not; fails closed like credential entry.
 */
export const FEISHU_PAIR_CHECK_SERVER_LIMIT = 10;
export const FEISHU_PAIR_CHECK_SERVER_WINDOW_SECONDS = 10 * 60;

export async function admitFeishuPairCheck(input: { serverId: string; nowMs?: number }): Promise<FeishuCredentialAdmission> {
  const windows = [
    { key: `slock:feishu-pair-check:server:${input.serverId}`, limit: FEISHU_PAIR_CHECK_SERVER_LIMIT, seconds: FEISHU_PAIR_CHECK_SERVER_WINDOW_SECONDS },
  ];
  const counts = await countFeishuFixedWindows(windows, input.nowMs ?? Date.now());
  if (!counts) return { admitted: false, reason: "limiter_unavailable" };
  const retryAfterSeconds = feishuRetryAfterSeconds(windows, counts);
  return retryAfterSeconds > 0 ? { admitted: false, reason: "rate_limited", retryAfterSeconds } : { admitted: true };
}

/** Test seam: forget the in-memory windows. */
export function resetFeishuCredentialRateLimitForTests(): void {
  memory.clear();
}
