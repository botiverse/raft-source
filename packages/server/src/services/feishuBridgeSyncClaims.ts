/**
 * Cross-replica claims and markers for the Feishu member sync and chat check
 * (F4b; peng and Tenny, #botiverse-raft-IM-bridge:#72). Redis across replicas
 * (SET NX with a TTL: the first replica to claim a window does the work, the
 * others skip it); this process's memory where the server runs without Redis
 * (one replica: local development, tests). A Redis error is `unavailable`:
 * the caller then makes no Feishu request (it fails closed), and an inbound
 * message goes on with the names it has.
 */
import { randomUUID } from "node:crypto";

import { getBoundedRedis, isRedisAvailable } from "../redis";

/** A Redis that hangs answers no slower than this (Tenny #72): a claim then reads as unavailable. */
const REDIS_COMMAND_TIMEOUT_MS = 1_000;

type SetResult = "set" | "held" | "unavailable";
/** A lock taken: `token` is its holder's, the one thing that can give it back. */
export type FeishuLockResult = { kind: "locked"; token: string } | { kind: "held" } | { kind: "unavailable" };

/** Delete the key only while it still holds this holder's token (Tenny #72 de52675d). */
const UNLOCK_IF_HOLDER = "if redis.call('GET', KEYS[1]) == ARGV[1] then return redis.call('DEL', KEYS[1]) else return 0 end";

export interface FeishuSyncClaims {
  /** Set `key` for `seconds` (a marker: e.g. the chat was read). */
  mark(key: string, seconds: number): Promise<boolean>;
  /** Whether `key` is set; null when it cannot be read. */
  isMarked(key: string): Promise<boolean | null>;
  /** Remove a marker (best effort: it expires anyway). */
  clear(key: string): Promise<void>;
  /**
   * Take `key` for `seconds` if nobody holds it (SET NX), with a fresh random holder token: a window or a lock
   * that only its holder can give back (`unlock`).
   */
  lock(key: string, seconds: number): Promise<FeishuLockResult>;
  /**
   * Give a lock back if `token` still holds it (compare and delete; best effort, it expires anyway). A holder
   * that stalled past its lock's expiry never deletes the lock another replica has taken since.
   */
  unlock(key: string, token: string): Promise<void>;
}

export function createFeishuSyncClaims(options: { nowMs?: () => number } = {}): FeishuSyncClaims {
  const nowMs = options.nowMs ?? (() => Date.now());
  const redis = () => {
    const client = getBoundedRedis(REDIS_COMMAND_TIMEOUT_MS);
    if (!client) throw new Error("Redis is not configured");
    return client;
  };
  const memory = new Map<string, { until: number; holder: string }>();
  const live = (key: string) => {
    const entry = memory.get(key);
    if (entry === undefined) return false;
    if (entry.until > nowMs()) return true;
    memory.delete(key);
    return false;
  };
  const prune = () => {
    if (memory.size <= 10_000) return;
    for (const [key, entry] of memory) if (entry.until <= nowMs()) memory.delete(key);
  };
  const setNx = async (key: string, value: string, seconds: number): Promise<SetResult> => {
    if (isRedisAvailable()) {
      try {
        return (await redis().set(key, value, "EX", seconds, "NX")) === "OK" ? "set" : "held";
      } catch {
        return "unavailable";
      }
    }
    if (live(key)) return "held";
    memory.set(key, { until: nowMs() + seconds * 1000, holder: value });
    prune();
    return "set";
  };
  return {
    async lock(key, seconds) {
      const token = randomUUID();
      const result = await setNx(key, token, seconds);
      return result === "set" ? { kind: "locked", token } : { kind: result };
    },
    async mark(key, seconds) {
      if (isRedisAvailable()) {
        try {
          await redis().set(key, "1", "EX", seconds);
          return true;
        } catch {
          return false;
        }
      }
      memory.set(key, { until: nowMs() + seconds * 1000, holder: "1" });
      prune();
      return true;
    },
    async unlock(key, token) {
      if (isRedisAvailable()) {
        try {
          await redis().eval(UNLOCK_IF_HOLDER, 1, key, token);
        } catch {
          // It expires on its own.
        }
        return;
      }
      if (live(key) && memory.get(key)?.holder === token) memory.delete(key);
    },
    async clear(key) {
      if (isRedisAvailable()) {
        try {
          await redis().del(key);
        } catch {
          // It expires on its own.
        }
        return;
      }
      memory.delete(key);
    },
    async isMarked(key) {
      if (isRedisAvailable()) {
        try {
          return (await redis().exists(key)) === 1;
        } catch {
          return null;
        }
      }
      return live(key);
    },
  };
}

/** One pair's generation: what a claim or marker is keyed by (a new pair or reinstall starts afresh). */
export function feishuPairGenerationKey(prefix: string, pair: { bindingId: string; bindingEpoch: number; connectionEpoch: number }): string {
  return `feishu-bridge:${prefix}:${pair.bindingId}:${pair.bindingEpoch}:${pair.connectionEpoch}`;
}
