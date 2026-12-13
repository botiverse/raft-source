import type Redis from "ioredis";
import { getBoundedRedis, getRedis, isRedisAvailable } from "../redis";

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
/** What a window holds now, without spending: `spent` 0 when no window is open. */
export type FixedWindowPeek = { spent: number; retryAfterSeconds: number };

/** INCRBY the window counter by ARGV[2] units, start its TTL on the first hit (and repair a lost one); returns {count, ttl seconds}. */
const COUNT = `
local units = tonumber(ARGV[2] or "1")
local n = redis.call("INCRBY", KEYS[1], units)
if n == units then redis.call("EXPIRE", KEYS[1], ARGV[1]) end
local ttl = redis.call("TTL", KEYS[1])
if ttl < 0 then redis.call("EXPIRE", KEYS[1], ARGV[1]); ttl = tonumber(ARGV[1]) end
return {n, ttl}`;

/** The window counter and its TTL seconds, spending nothing: {0, -2} when there is none. */
const PEEK = `
local n = tonumber(redis.call("GET", KEYS[1]) or "0")
return {n, redis.call("TTL", KEYS[1])}`;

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
  /**
   * How much of `name`'s current window is spent, spending none: for a budget
   * spent after the work (by its outcome) but checked before it.
   */
  peek(name: string, windowSeconds: number, nowMs?: number): Promise<FixedWindowPeek>;
  /** Tests only: forget this process's counts. */
  clear(): void;
}

export interface FixedWindowCounterOptions {
  /**
   * A hot path that must never wait on Redis (the agent API's read and write budgets):
   * count on the bounded client (no retries, no offline queue) and give up
   * after this many milliseconds, counting in memory instead, as on an error.
   * The bounded client is shared and keeps the command timeout of whoever
   * created it first, so the deadline is also enforced here.
   */
  deadlineMs?: number;
}

class RedisDeadlineError extends Error {}

/** `work`, or a rejection once `deadlineMs` passes without an answer. */
export function withDeadline<T>(work: Promise<T>, deadlineMs: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new RedisDeadlineError(`Redis did not answer within ${deadlineMs} ms`)), deadlineMs);
  });
  return Promise.race([work, deadline]).finally(() => clearTimeout(timer));
}

export function createFixedWindowCounter(options: FixedWindowCounterOptions = {}): FixedWindowCounter {
  const { deadlineMs } = options;
  const client = (): Redis | null => (deadlineMs === undefined ? getRedis() : getBoundedRedis(deadlineMs));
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
      const redis = client();
      if (!redis) return countInMemory(name, windowSeconds, nowMs, spend);
      const call = redis.eval(COUNT, 1, name, String(windowSeconds), String(spend)) as Promise<[number, number]>;
      const result = deadlineMs === undefined ? await call : await withDeadline(call, deadlineMs);
      // Redis TTL uses half-up rounding (floor((pttl + 500) / 1000)), so k seconds can mean up to k*1000 + 499 ms left.
      // Pad resetInMs by 500 ms (capped at the window) so shaping timers don't wake early and emit empty drains.
      const ttl = Math.max(0, Number(result[1]));
      const resetInMs = Math.min(windowSeconds * 1000, ttl * 1000 + 500);
      return [Number(result[0]), ttl > 0 ? ttl : 0.5, resetInMs];
    } catch {
      return countInMemory(name, windowSeconds, nowMs, spend);
    }
  };
  const peekInMemory = (name: string, nowMs: number): FixedWindowPeek => {
    const entry = memory.get(name);
    if (!entry || entry.resetAtMs <= nowMs) return { spent: 0, retryAfterSeconds: 0 };
    return { spent: entry.count, retryAfterSeconds: Math.max(1, Math.ceil((entry.resetAtMs - nowMs) / 1000)) };
  };
  const peek = async (name: string, windowSeconds: number, nowMs = Date.now()): Promise<FixedWindowPeek> => {
    if (!isRedisAvailable()) return peekInMemory(name, nowMs);
    try {
      const redis = client();
      if (!redis) return peekInMemory(name, nowMs);
      const call = redis.eval(PEEK, 1, name) as Promise<[number, number]>;
      const result = deadlineMs === undefined ? await call : await withDeadline(call, deadlineMs);
      const spent = Number(result[0]);
      const ttl = Number(result[1]);
      if (spent <= 0) return { spent: 0, retryAfterSeconds: 0 };
      // A key without a TTL (lost): the next spend repairs it; until then, a whole window.
      return { spent, retryAfterSeconds: ttl > 0 ? ttl : windowSeconds };
    } catch {
      return peekInMemory(name, nowMs);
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
    peek,
    clear: () => memory.clear(),
  };
}
