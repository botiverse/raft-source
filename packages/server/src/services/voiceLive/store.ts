/**
 * Raft-backed `LiveStore` implementation for `@holtjs/live/server/core`:
 * - Durable daily committed seconds AND per-`streamId` idempotency in a single PostgreSQL
 *   transaction (`voice_dictation_settlements` + `voice_dictation_quota_buckets.v2_committed_seconds`),
 *   eliminating Redis/PG split-brain (no lost usage on timeout, no double billing on retry).
 * - Ephemeral state in Redis via the shared `getBoundedRedis(250)` singleton (never unbounded
 *   `getRedis()`):
 *     1. Single-use permit `jti` anti-replay (fail-closed on Redis errors; NEVER falls back to memory)
 *     2. Ephemeral v2 ASR context stash/pop
 *     3. Atomic weighted leases (`acquire`/`touch`/`release`/`count`/`sum`) with release tombstones
 *        sized to the lease's full TTL (late heartbeats cannot resurrect released leases; post-restart
 *        live heartbeats without a tombstone still re-register)
 *     4. 5-minute single-use HTTP fallback supersede records
 * - In-memory ephemeral store (`createMemoryVoiceLiveStore`) is used ONLY when Redis is not
 *   configured (single-node self-hosted deployments) or in unit tests.
 *
 * Privacy invariant: never logs ASR context, hotwords, jti tokens, raw user IDs, or transcript text.
 */
import { randomUUID } from "node:crypto";
import type { LiveStore, QuotaKey } from "@holtjs/live/server/core";
import { currentDate, type VoiceDictationContext } from "@botiverse/raft-shared";
import { and, eq, sql } from "drizzle-orm";
import type Redis from "ioredis";
import { getDb } from "../../db/index";
import { voiceDictationQuotaBuckets, voiceDictationSettlements } from "../../db/schema";
import { voiceLiveStoreErrorsTotal } from "../../metrics";
import { getBoundedRedis, isRedisAvailable } from "../../redis";
import { recordTraceEvent } from "../../tracing/semanticTrace";

export const VOICE_LIVE_SUPERSEDE_WINDOW_MS = 300_000;
export const VOICE_DICTATION_SETTLEMENTS_RETENTION_DAYS = 7;
export const VOICE_DICTATION_SETTLEMENTS_PRUNE_BATCH_SIZE = 500;
export const VOICE_DICTATION_SETTLEMENTS_PRUNE_BUDGET_MS = 20_000;
export const VOICE_DICTATION_SETTLEMENTS_PRUNE_PAUSE_MS = 100;
/**
 * `getBoundedRedis` is a process-wide singleton initialized with its first caller's
 * timeout (other server callers pass 250 ms). Design voiceLive Redis ops to complete
 * well within 250 ms and match that baseline rather than assuming a longer per-caller timeout.
 */
export const VOICE_LIVE_REDIS_COMMAND_TIMEOUT_MS = 250;
export const VOICE_LIVE_REDIS_DEADLINE_MS = 500;
const MIN_RELEASE_TOMBSTONE_TTL_MS = 60_000;
const MAX_SAFE_TTL_MS = 7 * 24 * 60 * 60 * 1000;
const MAX_MEMORY_KEYS = 4_000;
const WARN_THROTTLE_MS = 30_000;
const DAY_MS = 86_400_000;
const UTC_DAY_RE = /^\d{4}-\d{2}-\d{2}$/;

/** Structured quota subject matching `@holtjs/live` 0.4.0 `QuotaKey` (maps directly to PG columns). */
export type VoiceLiveQuotaKey = QuotaKey;

/** Storage contract matching `@holtjs/live/server/core` 0.4.0 `LiveStore` (without optional cross-replica revoke in Step 1). */
export interface VoiceLiveStore extends LiveStore {
  claimOnce(jti: string, untilMs: number): Promise<boolean>;
  putContext(jti: string, ctx: VoiceDictationContext, untilMs: number): Promise<boolean>;
  takeContext(jti: string): Promise<VoiceDictationContext | null>;

  acquire(scope: string, id: string, limit: number, ttlMs: number, weight?: number): Promise<{ ok: boolean; n: number }>;
  touch(scope: string, id: string, ttlMs: number, weight?: number): Promise<void>;
  release(scope: string, id: string): Promise<void>;
  count(scope: string): Promise<number>;
  sum(scope: string): Promise<number>;

  addSeconds(k: VoiceLiveQuotaKey, streamId: string, seconds: number): Promise<{ total: number; duplicate: boolean }>;
  getSeconds(k: VoiceLiveQuotaKey): Promise<number>;

  noteEnded(k: VoiceLiveQuotaKey, streamId: string, seconds: number, endedAtMs: number): Promise<void>;
  claimSupersede(k: VoiceLiveQuotaKey, streamId: string): Promise<{ seconds: number } | null>;
}

export type VoiceLiveStoreBackend = "redis" | "postgres";
export type VoiceLiveStoreOperation = "claim_once" | "context" | "lease" | "quota_read" | "quota_write" | "supersede";

export type VoiceLiveDatabase = ReturnType<typeof getDb>;
export type VoiceLiveRedisClient = Pick<Redis, "status" | "connect" | "once" | "off" | "get" | "set" | "del" | "eval">;

interface MemoryTimed<T> {
  value: T;
  expiresAtMs: number;
}

interface MemoryLeaseEntry {
  expiresAtMs: number;
  weight: number;
  ttlMs: number;
}

interface SupersedeRecord {
  committedSeconds: number;
  endedAtMs: number;
  superseded: boolean;
}

export function voiceLiveUtcDay(ms: number): string {
  return new Date(ms).toISOString().slice(0, 10);
}

export function voiceLiveNextUtcMidnightIso(utcDate: string): string {
  return new Date(Date.parse(`${utcDate}T00:00:00.000Z`) + DAY_MS).toISOString();
}

const TAKE_CONTEXT_LUA = `
local raw = redis.call("GET", KEYS[1])
if raw then
  redis.call("DEL", KEYS[1])
end
return raw
`;

// Lease hash value format: "<expiresAtMs>:<weight>:<ttlMs>" (backward-compatible with 2-part "<exp>:<w>").
const ACQUIRE_LEASE_LUA = `
local function parseEntry(v)
  local sep1 = string.find(v, ":", 1, true)
  if not sep1 then return 0, 0, 0 end
  local exp = tonumber(string.sub(v, 1, sep1 - 1)) or 0
  local sep2 = string.find(v, ":", sep1 + 1, true)
  if not sep2 then
    local w = tonumber(string.sub(v, sep1 + 1)) or 1
    return exp, w, 0
  end
  local w = tonumber(string.sub(v, sep1 + 1, sep2 - 1)) or 1
  local ttl = tonumber(string.sub(v, sep2 + 1)) or 0
  return exp, w, ttl
end
local key = KEYS[1]
local tombKey = KEYS[2]
local id = ARGV[1]
local nowMs = tonumber(ARGV[2])
local expiresAtMs = tonumber(ARGV[3])
local limit = tonumber(ARGV[4])
local weight = tonumber(ARGV[5])
local ttlMs = tonumber(ARGV[6])
local hashTtlSec = tonumber(ARGV[7])
local raw = redis.call("HGETALL", key)
local activeCount = 0
local activeSum = 0
local alreadyPresent = false
local existingWeight = 0
for i = 1, #raw, 2 do
  local k = raw[i]
  local exp, w = parseEntry(raw[i + 1])
  if exp <= nowMs then
    redis.call("HDEL", key, k)
  else
    activeCount = activeCount + 1
    activeSum = activeSum + w
    if k == id then
      alreadyPresent = true
      existingWeight = w
    end
  end
end
local newSum = activeSum - existingWeight + weight
if newSum > limit then
  return { 0, activeCount }
end
redis.call("DEL", tombKey)
redis.call("HSET", key, id, tostring(expiresAtMs) .. ":" .. tostring(weight) .. ":" .. tostring(ttlMs))
local curTtl = redis.call("TTL", key)
if curTtl < hashTtlSec then
  redis.call("EXPIRE", key, hashTtlSec)
end
local newCount = activeCount
if not alreadyPresent then
  newCount = activeCount + 1
end
return { 1, newCount }
`;

const TOUCH_LEASE_LUA = `
local function parseWeight(v)
  local sep1 = string.find(v, ":", 1, true)
  if not sep1 then return 1 end
  local sep2 = string.find(v, ":", sep1 + 1, true)
  if not sep2 then return tonumber(string.sub(v, sep1 + 1)) or 1 end
  return tonumber(string.sub(v, sep1 + 1, sep2 - 1)) or 1
end
local key = KEYS[1]
local tombKey = KEYS[2]
local id = ARGV[1]
local expiresAtMs = ARGV[2]
local weightArg = ARGV[3]
local ttlMs = ARGV[4]
local hashTtlSec = tonumber(ARGV[5])
if redis.call("EXISTS", tombKey) == 1 then
  return 0
end
local w = 1
if weightArg ~= "" then
  w = tonumber(weightArg) or 1
else
  local prev = redis.call("HGET", key, id)
  if prev then
    w = parseWeight(prev)
  end
end
redis.call("HSET", key, id, expiresAtMs .. ":" .. tostring(w) .. ":" .. ttlMs)
local curTtl = redis.call("TTL", key)
if curTtl < hashTtlSec then
  redis.call("EXPIRE", key, hashTtlSec)
end
return 1
`;

const RELEASE_LEASE_LUA = `
local function parseExpAndTtl(v)
  if not v then return 0, 0 end
  local sep1 = string.find(v, ":", 1, true)
  if not sep1 then return 0, 0 end
  local exp = tonumber(string.sub(v, 1, sep1 - 1)) or 0
  local sep2 = string.find(v, ":", sep1 + 1, true)
  if not sep2 then return exp, 0 end
  local ttl = tonumber(string.sub(v, sep2 + 1)) or 0
  return exp, ttl
end
local key = KEYS[1]
local tombKey = KEYS[2]
local id = ARGV[1]
local nowMs = tonumber(ARGV[2])
local minTombMs = tonumber(ARGV[3])
local maxTombMs = tonumber(ARGV[4])
local prev = redis.call("HGET", key, id)
local exp, leaseTtl = parseExpAndTtl(prev)
local remaining = exp - nowMs
local tombMs = minTombMs
if leaseTtl > tombMs then tombMs = leaseTtl end
if remaining > tombMs then tombMs = remaining end
if tombMs > maxTombMs then tombMs = maxTombMs end
redis.call("HDEL", key, id)
redis.call("SET", tombKey, "1", "PX", math.ceil(tombMs))
return 1
`;

const COUNT_AND_SUM_LEASE_LUA = `
local function parseEntry(v)
  local sep1 = string.find(v, ":", 1, true)
  if not sep1 then return 0, 0 end
  local exp = tonumber(string.sub(v, 1, sep1 - 1)) or 0
  local sep2 = string.find(v, ":", sep1 + 1, true)
  local w = 1
  if not sep2 then
    w = tonumber(string.sub(v, sep1 + 1)) or 1
  else
    w = tonumber(string.sub(v, sep1 + 1, sep2 - 1)) or 1
  end
  return exp, w
end
local key = KEYS[1]
local nowMs = tonumber(ARGV[1])
local raw = redis.call("HGETALL", key)
local activeCount = 0
local activeSum = 0
for i = 1, #raw, 2 do
  local k = raw[i]
  local exp, w = parseEntry(raw[i + 1])
  if exp <= nowMs then
    redis.call("HDEL", key, k)
  else
    activeCount = activeCount + 1
    activeSum = activeSum + w
  end
end
return { activeCount, tostring(activeSum) }
`;

const CLAIM_SUPERSEDE_LUA = `
local raw = redis.call("GET", KEYS[1])
if not raw then
  return { 0, "0" }
end
local ok, obj = pcall(cjson.decode, raw)
if not ok or type(obj) ~= "table" then
  return { 0, "0" }
end
local nowMs = tonumber(ARGV[1])
local windowMs = tonumber(ARGV[2])
if obj.superseded == true then
  return { 0, "0" }
end
local endedAt = tonumber(obj.endedAtMs) or 0
if nowMs - endedAt > windowMs then
  redis.call("DEL", KEYS[1])
  return { 0, "0" }
end
obj.superseded = true
local committed = tonumber(obj.committedSeconds) or 0
local ttlMs = redis.call("PTTL", KEYS[1])
if ttlMs > 0 then
  redis.call("SET", KEYS[1], cjson.encode(obj), "PX", ttlMs)
else
  redis.call("DEL", KEYS[1])
end
return { 1, tostring(committed) }
`;

const lastWarnAt = new Map<string, number>();

/** Reset warning throttle state (tests only). */
export function resetVoiceLiveStoreWarningsForTests(): void {
  lastWarnAt.clear();
}

function recordStoreError(
  backend: VoiceLiveStoreBackend,
  operation: VoiceLiveStoreOperation,
  err: unknown,
  nowMs: number,
  onError?: (backend: VoiceLiveStoreBackend, operation: VoiceLiveStoreOperation, err: unknown) => void,
): void {
  try {
    voiceLiveStoreErrorsTotal.labels(backend, operation).inc();
  } catch {
    // Never let metrics registration issues hide the underlying error.
  }
  if (onError) {
    onError(backend, operation, err);
    return;
  }
  const bucket = `${backend}:${operation}`;
  const prev = lastWarnAt.get(bucket) ?? 0;
  if (nowMs - prev >= WARN_THROTTLE_MS) {
    lastWarnAt.set(bucket, nowMs);
    const code = (err && typeof err === "object" && "code" in err && typeof (err as { code?: unknown }).code === "string")
      ? (err as { code: string }).code
      : undefined;
    const name = err instanceof Error ? err.name : typeof err;
    console.warn(`[voice-live-store] ${backend} ${operation} error (name=${name}${code ? ` code=${code}` : ""})`);
  }
}

function assertValidQuotaKey(k: VoiceLiveQuotaKey): void {
  if (!k.scope || !k.sub || !UTC_DAY_RE.test(k.day)) {
    throw new Error("Invalid voiceLive quota key (scope, sub, and YYYY-MM-DD day are required)");
  }
}

function sanitizeWeight(weight: number | undefined): number {
  if (weight === undefined) return 1;
  if (!Number.isFinite(weight) || weight <= 0) {
    throw new Error("Invalid lease weight: must be a positive finite number");
  }
  return weight;
}

function sanitizePositiveTtlMs(ttlMs: number): number {
  if (!Number.isFinite(ttlMs) || ttlMs <= 0) return 0;
  return Math.min(MAX_SAFE_TTL_MS, Math.ceil(ttlMs));
}

function setBounded<T>(map: Map<string, MemoryTimed<T>>, key: string, value: T, expiresAtMs: number, nowMs: number): void {
  if (!map.has(key) && map.size >= MAX_MEMORY_KEYS) {
    for (const [k, entry] of map) {
      if (entry.expiresAtMs <= nowMs) map.delete(k);
    }
    if (map.size >= MAX_MEMORY_KEYS) {
      const oldest = map.keys().next().value;
      if (oldest !== undefined) map.delete(oldest);
    }
  }
  map.set(key, { value, expiresAtMs });
}

function getBounded<T>(map: Map<string, MemoryTimed<T>>, key: string, nowMs: number): T | null {
  const entry = map.get(key);
  if (!entry) return null;
  if (entry.expiresAtMs <= nowMs) {
    map.delete(key);
    return null;
  }
  return entry.value;
}

const firstConnects = new WeakMap<VoiceLiveRedisClient, Promise<void>>();

async function readyClient(client: VoiceLiveRedisClient | null): Promise<VoiceLiveRedisClient> {
  if (!client) throw new Error("Redis is not configured");
  if (client.status === "ready") return client;
  if (client.status !== "wait" && client.status !== "connecting" && client.status !== "connect") {
    throw new Error(`Redis is ${client.status}`);
  }
  if (client.status === "wait") void client.connect().catch(() => {});
  let first = firstConnects.get(client);
  if (!first) {
    first = new Promise<void>((resolve, reject) => {
      const onReady = () => {
        client.off("error", onError);
        resolve();
      };
      const onError = (error: Error) => {
        client.off("ready", onReady);
        reject(error);
      };
      client.once("ready", onReady);
      client.once("error", onError);
    }).finally(() => firstConnects.delete(client));
    firstConnects.set(client, first);
  }
  await first;
  return client;
}

function withDeadline<T>(work: () => Promise<T>, label: string, deadlineMs: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`${label} took over ${deadlineMs} ms`)), deadlineMs);
  });
  return Promise.race([work(), deadline]).finally(() => clearTimeout(timer));
}

async function readCommittedSecondsPg(
  getDatabase: () => VoiceLiveDatabase,
  k: VoiceLiveQuotaKey,
  nowMs: number,
  onError?: (backend: VoiceLiveStoreBackend, operation: VoiceLiveStoreOperation, err: unknown) => void,
): Promise<number> {
  assertValidQuotaKey(k);
  try {
    const db = getDatabase();
    const [row] = await db
      .select({ v2CommittedSeconds: voiceDictationQuotaBuckets.v2CommittedSeconds })
      .from(voiceDictationQuotaBuckets)
      .where(and(
        eq(voiceDictationQuotaBuckets.serverId, k.scope),
        eq(voiceDictationQuotaBuckets.userId, k.sub),
        eq(voiceDictationQuotaBuckets.bucketDate, k.day),
      ))
      .limit(1);
    return Math.max(0, row?.v2CommittedSeconds ?? 0);
  } catch (err) {
    recordStoreError("postgres", "quota_read", err, nowMs, onError);
    throw err;
  }
}

/**
 * Atomically record per-`streamId` idempotency and increment `v2_committed_seconds`
 * inside a single PostgreSQL transaction (no Redis/PG split-brain).
 */
async function addCommittedSecondsAtomicPg(
  getDatabase: () => VoiceLiveDatabase,
  k: VoiceLiveQuotaKey,
  streamId: string,
  seconds: number,
  nowMs: number,
  onError?: (backend: VoiceLiveStoreBackend, operation: VoiceLiveStoreOperation, err: unknown) => void,
): Promise<{ total: number; duplicate: boolean }> {
  assertValidQuotaKey(k);
  if (!streamId) throw new Error("Invalid streamId: must be non-empty");
  const cleanDelta = Math.max(0, Math.ceil(seconds));
  try {
    const db = getDatabase();
    return await db.transaction(async (tx) => {
      const inserted = await tx
        .insert(voiceDictationSettlements)
        .values({
          serverId: k.scope,
          userId: k.sub,
          bucketDate: k.day,
          streamId,
          committedSeconds: cleanDelta,
        })
        .onConflictDoNothing({
          target: [
            voiceDictationSettlements.serverId,
            voiceDictationSettlements.userId,
            voiceDictationSettlements.bucketDate,
            voiceDictationSettlements.streamId,
          ],
        })
        .returning({ streamId: voiceDictationSettlements.streamId });

      if (inserted.length === 0) {
        const [existing] = await tx
          .select({ v2CommittedSeconds: voiceDictationQuotaBuckets.v2CommittedSeconds })
          .from(voiceDictationQuotaBuckets)
          .where(and(
            eq(voiceDictationQuotaBuckets.serverId, k.scope),
            eq(voiceDictationQuotaBuckets.userId, k.sub),
            eq(voiceDictationQuotaBuckets.bucketDate, k.day),
          ))
          .limit(1);
        return { total: Math.max(0, existing?.v2CommittedSeconds ?? 0), duplicate: true };
      }

      if (cleanDelta <= 0) {
        const [existing] = await tx
          .select({ v2CommittedSeconds: voiceDictationQuotaBuckets.v2CommittedSeconds })
          .from(voiceDictationQuotaBuckets)
          .where(and(
            eq(voiceDictationQuotaBuckets.serverId, k.scope),
            eq(voiceDictationQuotaBuckets.userId, k.sub),
            eq(voiceDictationQuotaBuckets.bucketDate, k.day),
          ))
          .limit(1);
        return { total: Math.max(0, existing?.v2CommittedSeconds ?? 0), duplicate: false };
      }

      const [updated] = await tx
        .insert(voiceDictationQuotaBuckets)
        .values({
          id: randomUUID(),
          serverId: k.scope,
          userId: k.sub,
          bucketDate: k.day,
          permitCount: 0,
          meteredSeconds: 0,
          v2CommittedSeconds: cleanDelta,
        })
        .onConflictDoUpdate({
          target: [
            voiceDictationQuotaBuckets.serverId,
            voiceDictationQuotaBuckets.userId,
            voiceDictationQuotaBuckets.bucketDate,
          ],
          set: {
            v2CommittedSeconds: sql`${voiceDictationQuotaBuckets.v2CommittedSeconds} + ${cleanDelta}`,
            updatedAt: sql`now()`,
          },
        })
        .returning({ v2CommittedSeconds: voiceDictationQuotaBuckets.v2CommittedSeconds });

      return { total: Math.max(0, updated?.v2CommittedSeconds ?? cleanDelta), duplicate: false };
    });
  } catch (err) {
    recordStoreError("postgres", "quota_write", err, nowMs, onError);
    throw err;
  }
}

export interface CreateMemoryVoiceLiveStoreOptions {
  getDatabase?: () => VoiceLiveDatabase;
  now?: () => number;
  keyPrefix?: string;
  onError?: (backend: VoiceLiveStoreBackend, operation: VoiceLiveStoreOperation, err: unknown) => void;
}

/**
 * PostgreSQL (durable quota + atomic settlements) + bounded in-memory ephemeral store.
 * ONLY for single-node deployments where Redis is NOT configured, and for unit tests.
 */
export function createMemoryVoiceLiveStore(options: CreateMemoryVoiceLiveStoreOptions = {}): VoiceLiveStore {
  const getDatabase = options.getDatabase ?? (() => getDb());
  const now = options.now ?? (() => Date.now());
  const prefix = options.keyPrefix ?? "voice:live";
  const onError = options.onError;

  const memJtis = new Map<string, MemoryTimed<true>>();
  const memContexts = new Map<string, MemoryTimed<VoiceDictationContext>>();
  const memLeases = new Map<string, Map<string, MemoryLeaseEntry>>();
  const memTombstones = new Map<string, MemoryTimed<true>>();
  const memSupersede = new Map<string, MemoryTimed<SupersedeRecord>>();

  const jtiKey = (jti: string) => `${prefix}:jti:${jti}`;
  const ctxKey = (jti: string) => `${prefix}:ctx:${jti}`;
  const leaseKey = (scope: string) => `${prefix}:lease:${scope}`;
  const tombKey = (scope: string, id: string) => `${prefix}:rel:${scope}:${id}`;
  const supersedeKey = (k: VoiceLiveQuotaKey, streamId: string) =>
    `${prefix}:supersede:${k.project}:${k.scope}:${k.sub}:${streamId}`;

  function pruneScope(scope: string, nowMs: number): Map<string, MemoryLeaseEntry> | null {
    const key = leaseKey(scope);
    const bucket = memLeases.get(key);
    if (!bucket) return null;
    for (const [id, entry] of bucket) {
      if (entry.expiresAtMs <= nowMs) bucket.delete(id);
    }
    if (bucket.size === 0) {
      memLeases.delete(key);
      return null;
    }
    return bucket;
  }

  return {
    async claimOnce(jti, untilMs) {
      const nowMs = now();
      const ttlMs = sanitizePositiveTtlMs(untilMs - nowMs);
      if (ttlMs <= 0) return false;
      const key = jtiKey(jti);
      if (getBounded(memJtis, key, nowMs) === true) return false;
      setBounded(memJtis, key, true, nowMs + ttlMs, nowMs);
      return true;
    },

    async putContext(jti, ctx, untilMs) {
      const nowMs = now();
      const ttlMs = sanitizePositiveTtlMs(untilMs - nowMs);
      if (ttlMs <= 0) return false;
      setBounded(memContexts, ctxKey(jti), ctx, nowMs + ttlMs, nowMs);
      return true;
    },

    async takeContext(jti) {
      const nowMs = now();
      const key = ctxKey(jti);
      const ctx = getBounded(memContexts, key, nowMs);
      memContexts.delete(key);
      return ctx;
    },

    async acquire(scope, id, limit, ttlMs, weight) {
      const nowMs = now();
      const safeWeight = sanitizeWeight(weight);
      const safeTtlMs = sanitizePositiveTtlMs(ttlMs);
      if (safeTtlMs <= 0 || !Number.isFinite(limit) || limit <= 0) {
        const current = pruneScope(scope, nowMs);
        return { ok: false, n: current?.size ?? 0 };
      }
      const key = leaseKey(scope);
      let bucket = pruneScope(scope, nowMs);
      let activeSum = 0;
      let existingWeight = 0;
      if (bucket) {
        for (const [k, entry] of bucket) {
          activeSum += entry.weight;
          if (k === id) existingWeight = entry.weight;
        }
      }
      const newSum = activeSum - existingWeight + safeWeight;
      if (newSum > limit) {
        return { ok: false, n: bucket?.size ?? 0 };
      }
      if (!bucket) {
        if (memLeases.size >= MAX_MEMORY_KEYS) {
          const oldest = memLeases.keys().next().value;
          if (oldest !== undefined) memLeases.delete(oldest);
        }
        bucket = new Map();
        memLeases.set(key, bucket);
      }
      memTombstones.delete(tombKey(scope, id));
      bucket.set(id, { expiresAtMs: nowMs + safeTtlMs, weight: safeWeight, ttlMs: safeTtlMs });
      return { ok: true, n: bucket.size };
    },

    async touch(scope, id, ttlMs, weight) {
      const nowMs = now();
      const safeTtlMs = sanitizePositiveTtlMs(ttlMs);
      if (safeTtlMs <= 0) return;
      if (getBounded(memTombstones, tombKey(scope, id), nowMs) === true) return;
      const key = leaseKey(scope);
      let bucket = memLeases.get(key);
      if (!bucket) {
        if (memLeases.size >= MAX_MEMORY_KEYS) {
          const oldest = memLeases.keys().next().value;
          if (oldest !== undefined) memLeases.delete(oldest);
        }
        bucket = new Map();
        memLeases.set(key, bucket);
      }
      const existing = bucket.get(id);
      const effectiveWeight = weight !== undefined ? sanitizeWeight(weight) : (existing?.weight ?? 1);
      bucket.set(id, { expiresAtMs: nowMs + safeTtlMs, weight: effectiveWeight, ttlMs: safeTtlMs });
    },

    async release(scope, id) {
      const nowMs = now();
      const key = leaseKey(scope);
      const bucket = memLeases.get(key);
      const prev = bucket?.get(id);
      if (bucket) {
        bucket.delete(id);
        if (bucket.size === 0) memLeases.delete(key);
      }
      const tombMs = Math.min(
        MAX_SAFE_TTL_MS,
        Math.max(MIN_RELEASE_TOMBSTONE_TTL_MS, prev?.ttlMs ?? 0, (prev?.expiresAtMs ?? 0) - nowMs),
      );
      setBounded(memTombstones, tombKey(scope, id), true, nowMs + tombMs, nowMs);
    },

    async count(scope) {
      return pruneScope(scope, now())?.size ?? 0;
    },

    async sum(scope) {
      const bucket = pruneScope(scope, now());
      if (!bucket) return 0;
      let total = 0;
      for (const entry of bucket.values()) total += entry.weight;
      return total;
    },

    async addSeconds(k, streamId, seconds) {
      return addCommittedSecondsAtomicPg(getDatabase, k, streamId, seconds, now(), onError);
    },

    async getSeconds(k) {
      return readCommittedSecondsPg(getDatabase, k, now(), onError);
    },

    async noteEnded(k, streamId, seconds, endedAtMs) {
      assertValidQuotaKey(k);
      const nowMs = now();
      const remainingMs = sanitizePositiveTtlMs(endedAtMs + VOICE_LIVE_SUPERSEDE_WINDOW_MS - nowMs);
      if (remainingMs <= 0) return;
      setBounded(
        memSupersede,
        supersedeKey(k, streamId),
        {
          committedSeconds: Math.max(0, Math.ceil(seconds)),
          endedAtMs,
          superseded: false,
        },
        nowMs + remainingMs,
        nowMs,
      );
    },

    async claimSupersede(k, streamId) {
      assertValidQuotaKey(k);
      const nowMs = now();
      const key = supersedeKey(k, streamId);
      const existing = getBounded(memSupersede, key, nowMs);
      if (!existing || existing.superseded || nowMs - existing.endedAtMs > VOICE_LIVE_SUPERSEDE_WINDOW_MS) {
        return null;
      }
      existing.superseded = true;
      return { seconds: existing.committedSeconds };
    },
  };
}

export interface CreateRedisVoiceLiveStoreOptions {
  getDatabase?: () => VoiceLiveDatabase;
  getRedisClient?: () => VoiceLiveRedisClient | null;
  now?: () => number;
  deadlineMs?: number;
  keyPrefix?: string;
  onError?: (backend: VoiceLiveStoreBackend, operation: VoiceLiveStoreOperation, err: unknown) => void;
}

/**
 * PostgreSQL (durable quota + atomic settlements) + shared bounded Redis (`getBoundedRedis(250)`) store.
 * NEVER silently falls back to per-process memory when Redis fails:
 * - `claimOnce`, `acquire`, `count`, `sum` fail closed (throw) on Redis errors
 *   after logging a throttled warning and incrementing `slock_voice_live_store_errors_total`.
 * - `addSeconds` & `getSeconds` execute directly in PostgreSQL (zero Redis split-brain).
 * - Best-effort hints (`putContext`/`takeContext`), cleanup (`touch`/`release`), and delta
 *   dedup (`noteEnded`/`claimSupersede`) log + meter errors without crashing active teardown.
 */
export function createRedisVoiceLiveStore(options: CreateRedisVoiceLiveStoreOptions = {}): VoiceLiveStore {
  const getDatabase = options.getDatabase ?? (() => getDb());
  const getRedisClient = options.getRedisClient ?? (() => getBoundedRedis(VOICE_LIVE_REDIS_COMMAND_TIMEOUT_MS));
  const now = options.now ?? (() => Date.now());
  const deadlineMs = options.deadlineMs ?? VOICE_LIVE_REDIS_DEADLINE_MS;
  const prefix = options.keyPrefix ?? "voice:live";
  const onError = options.onError;

  const jtiKey = (jti: string) => `${prefix}:jti:${jti}`;
  const ctxKey = (jti: string) => `${prefix}:ctx:${jti}`;
  const leaseKey = (scope: string) => `${prefix}:lease:${scope}`;
  const tombKey = (scope: string, id: string) => `${prefix}:rel:${scope}:${id}`;
  const supersedeKey = (k: VoiceLiveQuotaKey, streamId: string) =>
    `${prefix}:supersede:${k.project}:${k.scope}:${k.sub}:${streamId}`;

  async function runRedis<T>(operation: VoiceLiveStoreOperation, work: (client: VoiceLiveRedisClient) => Promise<T>): Promise<T> {
    try {
      return await withDeadline(async () => {
        const client = await readyClient(getRedisClient());
        return work(client);
      }, `voiceLive.${operation}`, deadlineMs);
    } catch (err) {
      recordStoreError("redis", operation, err, now(), onError);
      throw err;
    }
  }

  return {
    async claimOnce(jti, untilMs) {
      const ttlMs = sanitizePositiveTtlMs(untilMs - now());
      if (ttlMs <= 0) return false;
      const result = await runRedis("claim_once", (client) =>
        client.set(jtiKey(jti), "1", "PX", ttlMs, "NX"),
      );
      return result === "OK";
    },

    async putContext(jti, ctx, untilMs) {
      const ttlMs = sanitizePositiveTtlMs(untilMs - now());
      if (ttlMs <= 0) return false;
      try {
        const res = await runRedis("context", (client) =>
          client.set(ctxKey(jti), JSON.stringify(ctx), "PX", ttlMs),
        );
        return res === "OK";
      } catch {
        return false;
      }
    },

    async takeContext(jti) {
      try {
        const raw = await runRedis("context", (client) =>
          client.eval(TAKE_CONTEXT_LUA, 1, ctxKey(jti)),
        );
        if (typeof raw !== "string" || !raw) return null;
        try {
          return JSON.parse(raw) as VoiceDictationContext;
        } catch {
          return null;
        }
      } catch {
        return null;
      }
    },

    async acquire(scope, id, limit, ttlMs, weight) {
      const nowMs = now();
      const safeWeight = sanitizeWeight(weight);
      const safeTtlMs = sanitizePositiveTtlMs(ttlMs);
      if (safeTtlMs <= 0 || !Number.isFinite(limit) || limit <= 0) {
        const n = await this.count(scope);
        return { ok: false, n };
      }
      const expiresAtMs = nowMs + safeTtlMs;
      const hashTtlSec = Math.max(60, Math.ceil(safeTtlMs / 1000) + 60);
      const res = await runRedis("lease", (client) =>
        client.eval(
          ACQUIRE_LEASE_LUA,
          2,
          leaseKey(scope),
          tombKey(scope, id),
          id,
          String(nowMs),
          String(expiresAtMs),
          String(limit),
          String(safeWeight),
          String(safeTtlMs),
          String(hashTtlSec),
        ),
      ) as [number, number];
      return { ok: Number(res?.[0]) === 1, n: Number(res?.[1]) || 0 };
    },

    async touch(scope, id, ttlMs, weight) {
      const nowMs = now();
      const safeTtlMs = sanitizePositiveTtlMs(ttlMs);
      if (safeTtlMs <= 0) return;
      const weightArg = weight !== undefined ? String(sanitizeWeight(weight)) : "";
      const expiresAtMs = nowMs + safeTtlMs;
      const hashTtlSec = Math.max(60, Math.ceil(safeTtlMs / 1000) + 60);
      try {
        await runRedis("lease", (client) =>
          client.eval(
            TOUCH_LEASE_LUA,
            2,
            leaseKey(scope),
            tombKey(scope, id),
            id,
            String(expiresAtMs),
            weightArg,
            String(safeTtlMs),
            String(hashTtlSec),
          ),
        );
      } catch {
        // Best-effort heartbeat; error already logged and metered.
      }
    },

    async release(scope, id) {
      const nowMs = now();
      try {
        await runRedis("lease", (client) =>
          client.eval(
            RELEASE_LEASE_LUA,
            2,
            leaseKey(scope),
            tombKey(scope, id),
            id,
            String(nowMs),
            String(MIN_RELEASE_TOMBSTONE_TTL_MS),
            String(MAX_SAFE_TTL_MS),
          ),
        );
      } catch {
        // Best-effort teardown; lease expires by TTL if Redis is unreachable.
      }
    },

    async count(scope) {
      const nowMs = now();
      const res = await runRedis("lease", (client) =>
        client.eval(COUNT_AND_SUM_LEASE_LUA, 1, leaseKey(scope), String(nowMs)),
      ) as [number, string];
      return Number(res?.[0]) || 0;
    },

    async sum(scope) {
      const nowMs = now();
      const res = await runRedis("lease", (client) =>
        client.eval(COUNT_AND_SUM_LEASE_LUA, 1, leaseKey(scope), String(nowMs)),
      ) as [number, string];
      const parsed = Number(res?.[1]);
      return Number.isFinite(parsed) && parsed > 0 ? parsed : 0;
    },

    async addSeconds(k, streamId, seconds) {
      return addCommittedSecondsAtomicPg(getDatabase, k, streamId, seconds, now(), onError);
    },

    async getSeconds(k) {
      return readCommittedSecondsPg(getDatabase, k, now(), onError);
    },

    async noteEnded(k, streamId, seconds, endedAtMs) {
      assertValidQuotaKey(k);
      const nowMs = now();
      const remainingMs = sanitizePositiveTtlMs(endedAtMs + VOICE_LIVE_SUPERSEDE_WINDOW_MS - nowMs);
      if (remainingMs <= 0) return;
      const record: SupersedeRecord = {
        committedSeconds: Math.max(0, Math.ceil(seconds)),
        endedAtMs,
        superseded: false,
      };
      try {
        await runRedis("supersede", (client) =>
          client.set(supersedeKey(k, streamId), JSON.stringify(record), "PX", remainingMs),
        );
      } catch {
        // Best-effort supersede recording; failure falls back to full HTTP billing.
      }
    },

    async claimSupersede(k, streamId) {
      assertValidQuotaKey(k);
      const nowMs = now();
      try {
        const res = await runRedis("supersede", (client) =>
          client.eval(
            CLAIM_SUPERSEDE_LUA,
            1,
            supersedeKey(k, streamId),
            String(nowMs),
            String(VOICE_LIVE_SUPERSEDE_WINDOW_MS),
          ),
        ) as [number, string];
        if (Number(res?.[0]) !== 1) return null;
        const seconds = Number(res?.[1]);
        return { seconds: Number.isFinite(seconds) && seconds >= 0 ? seconds : 0 };
      } catch {
        return null;
      }
    },
  };
}

export interface CreateVoiceLiveStoreOptions extends CreateRedisVoiceLiveStoreOptions {
  /** `"auto"` selects Redis iff Redis is configured (`isRedisAvailable()` or explicit `getRedisClient`), otherwise single-node memory. */
  mode?: "auto" | "redis" | "memory";
}

export function createVoiceLiveStore(options: CreateVoiceLiveStoreOptions = {}): VoiceLiveStore {
  const mode = options.mode ?? "auto";
  if (mode === "memory") return createMemoryVoiceLiveStore(options);
  if (mode === "redis" || options.getRedisClient) return createRedisVoiceLiveStore(options);

  // Lazy dynamic dispatch (mirrors linkCardReaders.ts): once initRedis() has run,
  // every call stays strictly on Redis (fail-closed on Redis outage, never falling
  // back to per-process memory); single-node deployments without Redis use memory.
  const redisStore = createRedisVoiceLiveStore(options);
  const memoryStore = createMemoryVoiceLiveStore(options);
  const active = () => (isRedisAvailable() ? redisStore : memoryStore);
  return {
    claimOnce: (jti, untilMs) => active().claimOnce(jti, untilMs),
    putContext: (jti, ctx, untilMs) => active().putContext(jti, ctx, untilMs),
    takeContext: (jti) => active().takeContext(jti),
    acquire: (scope, id, limit, ttlMs, weight) => active().acquire(scope, id, limit, ttlMs, weight),
    touch: (scope, id, ttlMs, weight) => active().touch(scope, id, ttlMs, weight),
    release: (scope, id) => active().release(scope, id),
    count: (scope) => active().count(scope),
    sum: (scope) => active().sum(scope),
    addSeconds: (k, streamId, seconds) => active().addSeconds(k, streamId, seconds),
    getSeconds: (k) => active().getSeconds(k),
    noteEnded: (k, streamId, seconds, endedAtMs) => active().noteEnded(k, streamId, seconds, endedAtMs),
    claimSupersede: (k, streamId) => active().claimSupersede(k, streamId),
  };
}

export type VoiceDictationSettlementsRetentionResult = {
  deleted: number;
  batches: number;
  durationMs: number;
  yielded: boolean;
};

/**
 * Hourly maintenance (`server.ts`, `prune_voice_dictation_settlements`):
 * delete `voice_dictation_settlements` rows older than `retentionDays` (default 7 days),
 * oldest first via `idx_voice_dictation_settlements_created_at`, in bounded `ctid` batches
 * guarded by a transaction advisory lock (`FOR UPDATE SKIP LOCKED`) so overlapping ticks
 * never contend and live settlements interleave cleanly.
 *
 * Quota buckets roll over daily at UTC midnight, so rows past 7 days are no longer needed
 * for retry idempotency or short-term troubleshooting. Keeping the table bounded to 7 days
 * also keeps rare `ON DELETE CASCADE` user deletions fast without maintaining an extra
 * `user_id`-leading index on every dictation settlement.
 */
export async function pruneExpiredVoiceDictationSettlements(opts: {
  now?: Date;
  retentionDays?: number;
  batchSize?: number;
  budgetMs?: number;
  pauseMs?: number;
  getDatabase?: () => VoiceLiveDatabase;
} = {}): Promise<VoiceDictationSettlementsRetentionResult> {
  const db = (opts.getDatabase ?? getDb)();
  const now = opts.now ?? currentDate();
  const retentionDays = Math.max(1, Math.floor(opts.retentionDays ?? VOICE_DICTATION_SETTLEMENTS_RETENTION_DAYS));
  const cutoff = new Date(now.getTime() - retentionDays * DAY_MS);
  const batchSize = Math.max(1, Math.floor(opts.batchSize ?? VOICE_DICTATION_SETTLEMENTS_PRUNE_BATCH_SIZE));
  const budgetMs = opts.budgetMs ?? VOICE_DICTATION_SETTLEMENTS_PRUNE_BUDGET_MS;
  const pauseMs = opts.pauseMs ?? VOICE_DICTATION_SETTLEMENTS_PRUNE_PAUSE_MS;
  const startedAt = Date.now();
  let deleted = 0;
  let batches = 0;
  let yielded = false;
  try {
    for (;;) {
      const ids = await db.transaction(async (tx) => {
        const lock = await tx.execute<{ locked: boolean }>(
          sql`SELECT pg_catalog.pg_try_advisory_xact_lock(pg_catalog.hashtext('voice_dictation_settlements.retention')) AS locked`,
        );
        if (!lock.rows[0]?.locked) return null;
        const result = await tx.execute<{ stream_id: string }>(sql`
          DELETE FROM ${voiceDictationSettlements}
          WHERE ctid = ANY(ARRAY(
            SELECT s.ctid FROM ${voiceDictationSettlements} s
            WHERE s.created_at < ${cutoff}
            ORDER BY s.created_at
            LIMIT ${batchSize}
            FOR UPDATE SKIP LOCKED))
          RETURNING stream_id`);
        return result.rows;
      });
      if (!ids) {
        yielded = true;
        break;
      }
      batches += 1;
      deleted += ids.length;
      if (ids.length < batchSize || Date.now() - startedAt >= budgetMs) break;
      if (pauseMs > 0) await new Promise((resolve) => setTimeout(resolve, pauseMs));
    }
  } finally {
    recordTraceEvent("voice_dictation_settlements.retention", {
      event_kind: "voice_dictation_settlements_retention",
      deleted,
      batches,
      yielded,
      duration_ms: Date.now() - startedAt,
    });
  }
  return { deleted, batches, durationMs: Date.now() - startedAt, yielded };
}
