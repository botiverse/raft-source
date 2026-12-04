import { getRedis, isRedisAvailable } from "../redis";

// A fixed-window budget that holds across replicas (the pattern of
// machineConnectRateLimit): one counter per name and window, INCR and its TTL
// in one Lua call in Redis. Without Redis the server runs as one replica
// (Redis is what enables multi-replica support), so this process's memory is
// the whole count. A Redis error falls back to the memory count instead of
// failing open. Used by the interactive link card limits
// (linkCardActionLimits.ts) and the card message update limits
// (messageCardService.ts) and the agent API's write budgets
// (agentApiWriteLimits.ts); each holds its own counter, so its memory and its
// test reset are its own.

export type FixedWindowAdmission = { admitted: true } | { admitted: false; retryAfterSeconds: number };
export type FixedWindowGrant = { granted: number; resetInMs: number };

/** INCRBY the window counter by ARGV[2] units, start its TTL on the first hit (and repair a lost one); returns {count, ttl seconds}. */
const COUNT = `
local units = tonumber(ARGV[2] or "1")
local n = redis.call("INCRBY", KEYS[1], units)
if n == units then redis.call("EXPIRE", KEYS[1], ARGV[1]) end
local ttl = redis.call("TTL", KEYS[1])
if ttl < 0 then redis.call("EXPIRE", KEYS[1], ARGV[1]); ttl = tonumber(ARGV[1]) end
return {n, ttl}`;

export interface FixedWindowCounter {
  /** Spends `units` (default one) of `name`'s window of `windowSeconds`; refused once more than `limit` were spent in it. */
  admit(name: string, limit: number, windowSeconds: number, nowMs?: number, units?: number): Promise<FixedWindowAdmission>;
  /**
   * Spends `units` of `name`'s window and answers how many of them fit under
   * `limit` (0 to `units`): a partial budget, for work that can do part of a
   * batch (the rest still counts as spent).
   */
  grant(name: string, limit: number, windowSeconds: number, units: number, nowMs?: number): Promise<number>;
  /**
   * Same partial budget as `grant`, also returning milliseconds until the
   * current window resets so callers shaping over-cap work know when to drain.
   */
  grantWithReset(name: string, limit: number, windowSeconds: number, units: number, nowMs?: number): Promise<FixedWindowGrant>;
  /** Tests only: forget this process's counts. */
  clear(): void;
}

export function createFixedWindowCounter(): FixedWindowCounter {
  const memory = new Map<string, { count: number; resetAtMs: number }>();
  const countInMemory = (name: string, windowSeconds: number, nowMs: number, units: number): [number, number, number] => {
    let entry = memory.get(name);
    if (!entry || entry.resetAtMs <= nowMs) {
      entry = { count: 0, resetAtMs: nowMs + windowSeconds * 1000 };
      memory.set(name, entry);
    }
    entry.count += units;
    if (memory.size > 10_000) {
      for (const [k, v] of memory) if (v.resetAtMs <= nowMs) memory.delete(k);
    }
    const remainingMs = Math.max(1, entry.resetAtMs - nowMs);
    return [entry.count, remainingMs / 1000, remainingMs];
  };
  const count = async (name: string, windowSeconds: number, nowMs: number, spend: number): Promise<[number, number, number]> => {
    if (!isRedisAvailable()) return countInMemory(name, windowSeconds, nowMs, spend);
    try {
      const result = await getRedis().eval(COUNT, 1, name, String(windowSeconds), String(spend)) as [number, number];
      // Redis TTL uses half-up rounding (floor((pttl + 500) / 1000)), so k seconds can mean up to k*1000 + 499 ms left.
      // Pad resetInMs by 500 ms (capped at the window) so shaping timers don't wake early and emit empty drains.
      const ttl = Math.max(0, Number(result[1]));
      const resetInMs = Math.min(windowSeconds * 1000, ttl * 1000 + 500);
      return [Number(result[0]), ttl > 0 ? ttl : 0.5, resetInMs];
    } catch {
      return countInMemory(name, windowSeconds, nowMs, spend);
    }
  };
  const grantWithReset = async (name: string, limit: number, windowSeconds: number, units: number, nowMs = Date.now()): Promise<FixedWindowGrant> => {
    const spend = Math.max(1, Math.floor(units));
    const [spent, , resetInMs] = await count(name, windowSeconds, nowMs, spend);
    return {
      granted: Math.min(spend, Math.max(0, limit - (spent - spend))),
      resetInMs,
    };
  };
  return {
    async admit(name, limit, windowSeconds, nowMs = Date.now(), units = 1) {
      const [spent, ttlSeconds] = await count(name, windowSeconds, nowMs, Math.max(1, Math.floor(units)));
      return spent <= limit ? { admitted: true } : { admitted: false, retryAfterSeconds: Math.max(1, Math.ceil(ttlSeconds)) };
    },
    async grant(name, limit, windowSeconds, units, nowMs = Date.now()) {
      return (await grantWithReset(name, limit, windowSeconds, units, nowMs)).granted;
    },
    grantWithReset,
    clear: () => memory.clear(),
  };
}
