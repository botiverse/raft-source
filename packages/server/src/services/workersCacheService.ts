import {
  currentTimeMs,
  safeParseWorkersSnapshot,
  workerHoldingSchema,
  type ConversationWorkerState,
  type WorkerHolding,
  type WorkersSnapshotOmitted,
  type WorkersSnapshotWire,
  workersSnapshotOmittedFrom,
} from "@botiverse/raft-shared";

import { getRedis, isRedisAvailable } from "../redis";
import {
  createRuntimeAccountUsageRoutingBackend,
  DELETE_IF_VALUE_LUA,
  type RuntimeAccountUsageCacheBackend,
} from "./runtimeAccountUsageCacheService";

/**
 * Worker v1: the last Workers snapshot of each Computer
 * (docs/contracts/worker-snapshot.md), as the server kept it: already capped
 * and filtered to agents assigned to the Computer with `worker_v1` on
 * (agentOrchestrator `ingestWorkersSnapshot`), with `receivedAt`, the server's
 * own clock (freshness is never the daemon's word). Kept 15 minutes: a
 * missing key is "unknown" (an offline or older Computer), never "no Workers".
 */
export const WORKERS_CACHE_TTL_SECONDS = 15 * 60;
const CACHE_KEY_PREFIX = "slock:workers:v1";

export type WorkersCacheBackend = Pick<RuntimeAccountUsageCacheBackend, "get" | "set"> & {
  /** Several keys in one batch read (Redis: one MGET; memory: one pass), in the keys' order. */
  getMany(keys: readonly string[]): Promise<(string | null)[]>;
};

export interface StoredWorkersSnapshot {
  /** #22: a row may name no `object` (a Worker that holds no full conversation). */
  snapshot: WorkersSnapshotWire;
  /** When this server received it (ISO, the server's clock). */
  receivedAt: string;
  /**
   * Per agent, its rows the caps dropped (capWorkersSnapshot); only agents that lost some. Kept BESIDE the snapshot:
   * the snapshot is read back with the strict schema, so a field in it would make an older replica read the whole
   * Computer as unknown during a deploy. An older replica ignores this key (and writes none: read as {}).
   */
  omitted?: WorkersSnapshotOmitted;
}

type LocalEntry = { value: string; expiresAtMs: number };
const localEntries = new Map<string, LocalEntry>();

function localValue(key: string, nowMs: number): string | null {
  const entry = localEntries.get(key);
  if (!entry) return null;
  if (entry.expiresAtMs <= nowMs) {
    localEntries.delete(key);
    return null;
  }
  return entry.value;
}

const localBackend: RuntimeAccountUsageCacheBackend = {
  async get(key) {
    return localValue(key, currentTimeMs());
  },
  async set(key, value, ttlSeconds) {
    localEntries.set(key, { value, expiresAtMs: currentTimeMs() + ttlSeconds * 1_000 });
  },
  async setIfAbsent(key, value, ttlSeconds) {
    if (await this.get(key)) return false;
    await this.set(key, value, ttlSeconds);
    return true;
  },
  async delete(key) {
    localEntries.delete(key);
  },
  async deleteIfValue(key, value) {
    if (await this.get(key) !== value) return false;
    localEntries.delete(key);
    return true;
  },
};

const redisBackend: RuntimeAccountUsageCacheBackend = {
  async get(key) {
    return getRedis().get(key);
  },
  async set(key, value, ttlSeconds) {
    await getRedis().set(key, value, "EX", ttlSeconds);
  },
  async setIfAbsent(key, value, ttlSeconds) {
    return (await getRedis().set(key, value, "EX", ttlSeconds, "NX")) === "OK";
  },
  async delete(key) {
    await getRedis().del(key);
  },
  async deleteIfValue(key, value) {
    return (await getRedis().eval(DELETE_IF_VALUE_LUA, 1, key, value)) === 1;
  },
};

/** Redis when it is up (every replica reads one copy), this replica's memory otherwise; the usage cache's routing. */
function defaultBackend(): WorkersCacheBackend {
  const routed = createRuntimeAccountUsageRoutingBackend({
    isSharedAvailable: isRedisAvailable,
    shared: redisBackend,
    local: localBackend,
  });
  return {
    get: (key) => routed.get(key),
    set: (key, value, ttlSeconds) => routed.set(key, value, ttlSeconds),
    async getMany(keys) {
      if (keys.length === 0) return [];
      if (isRedisAvailable()) return getRedis().mget(...keys);
      const nowMs = currentTimeMs();
      return keys.map((key) => localValue(key, nowMs));
    },
  };
}

export function workersCacheKey(machineId: string): string {
  return `${CACHE_KEY_PREFIX}:${machineId}`;
}

function parseStored(value: unknown): StoredWorkersSnapshot | null {
  if (!value || typeof value !== "object") return null;
  const { snapshot, receivedAt, omitted } = value as Record<string, unknown>;
  if (typeof receivedAt !== "string" || Number.isNaN(Date.parse(receivedAt))) return null;
  const parsed = safeParseWorkersSnapshot(snapshot);
  return parsed.success ? { snapshot: parsed.data, receivedAt, omitted: workersSnapshotOmittedFrom(omitted) } : null;
}

export class WorkersCacheService {
  constructor(private readonly backend: WorkersCacheBackend = defaultBackend()) {}

  /** Re-validated on write (strict schema): what is not a snapshot is not kept. */
  async write(machineId: string, snapshot: unknown, receivedAt: string, omitted: WorkersSnapshotOmitted = {}): Promise<StoredWorkersSnapshot | null> {
    const stored = parseStored({ snapshot, receivedAt, omitted });
    if (!stored) return null;
    await this.backend.set(workersCacheKey(machineId), JSON.stringify(stored), WORKERS_CACHE_TTL_SECONDS);
    return stored;
  }

  /** Null: no snapshot within the TTL, or one that no longer reads (unknown). */
  async read(machineId: string): Promise<StoredWorkersSnapshot | null> {
    return parseRaw(await this.backend.get(workersCacheKey(machineId)));
  }

  /**
   * `read` for several Computers in one round trip (a list of agents: never
   * one read per agent). A Computer without a snapshot is left out. A failed
   * read throws; the caller decides what unknown means.
   */
  async readMany(machineIds: readonly string[]): Promise<Map<string, StoredWorkersSnapshot>> {
    const ids = [...new Set(machineIds)];
    const found = new Map<string, StoredWorkersSnapshot>();
    if (ids.length === 0) return found;
    const keys = ids.map(workersCacheKey);
    const raws = await this.backend.getMany(keys);
    ids.forEach((machineId, index) => {
      const stored = parseRaw(raws[index] ?? null);
      if (stored) found.set(machineId, stored);
    });
    return found;
  }

  /**
   * One agent's state of a conversation as last derived (`none` included),
   * kept `ttlSeconds`: past it, nothing handles it as far as anyone knows.
   * Per agent (`agentConversationStateKey`): two agents never overwrite each
   * other.
   */
  async writeConversationState(agentConversationKey: string, state: ConversationWorkerState, ttlSeconds: number): Promise<void> {
    await this.backend.set(conversationWorkerStateCacheKey(agentConversationKey), JSON.stringify(state), ttlSeconds);
  }

  /** These agents' states of conversations (one batched read), in the keys' order; null where none is kept. */
  async readConversationStates(agentConversationKeys: readonly string[]): Promise<Array<ConversationWorkerState | null>> {
    if (agentConversationKeys.length === 0) return [];
    const raws = await this.backend.getMany(agentConversationKeys.map(conversationWorkerStateCacheKey));
    return raws.map((raw) => {
      if (!raw) return null;
      try {
        const value = JSON.parse(raw) as ConversationWorkerState;
        return value && typeof value === "object" && typeof value.state === "string" ? value : null;
      } catch {
        return null;
      }
    });
  }
}

/**
 * #22 (docs/contracts/worker-holdings.md, "After a gap"): the server's record
 * of what one Worker launch holds, REPLACED from each snapshot that has its
 * row (the resync source; events are its timeline only). Kept past the row's
 * last snapshot so that the launch's `ended`, which may arrive after a snapshot
 * without it, still finds what it held: WORKER_HOLDINGS_RECORD_TTL_SECONDS, an
 * hour past the ended record's age limit.
 */
export const WORKER_HOLDINGS_RECORD_TTL_SECONDS = 2 * 60 * 60;

export interface WorkerHoldingsRecord {
  holdings: WorkerHolding[];
  /** When the snapshot it came from was received (ISO, the server's clock). */
  receivedAt: string;
}

export function workerHoldingsRecordCacheKey(agentId: string, launchId: string): string {
  return `slock:worker-holdings:v1:${agentId}:${launchId}`;
}

export async function writeWorkerHoldingsRecord(agentId: string, launchId: string, record: WorkerHoldingsRecord, backend: WorkersCacheBackend = sharedBackend()): Promise<void> {
  await backend.set(workerHoldingsRecordCacheKey(agentId, launchId), JSON.stringify(record), WORKER_HOLDINGS_RECORD_TTL_SECONDS);
}

/** Null: no snapshot named the launch within the TTL, or what is kept no longer reads. */
export async function readWorkerHoldingsRecord(agentId: string, launchId: string, backend: WorkersCacheBackend = sharedBackend()): Promise<WorkerHoldingsRecord | null> {
  const raw = await backend.get(workerHoldingsRecordCacheKey(agentId, launchId));
  if (!raw) return null;
  try {
    const value = JSON.parse(raw) as WorkerHoldingsRecord;
    if (!value || !Array.isArray(value.holdings) || typeof value.receivedAt !== "string") return null;
    const holdings = value.holdings.filter((each) => safeParseWorkerHolding(each));
    return holdings.length === value.holdings.length ? { holdings, receivedAt: value.receivedAt } : null;
  } catch {
    return null;
  }
}

let defaultBackendInstance: WorkersCacheBackend | null = null;
function sharedBackend(): WorkersCacheBackend {
  defaultBackendInstance ??= defaultBackend();
  return defaultBackendInstance;
}

function safeParseWorkerHolding(value: unknown): boolean {
  return workerHoldingSchema.safeParse(value).success;
}

/** One agent's Worker state of a conversation (workerConversationState.ts), by `agentConversationStateKey`. */
export function conversationWorkerStateCacheKey(agentConversationKey: string): string {
  return `slock:worker-conversation:v2:${agentConversationKey}`;
}

function parseRaw(raw: string | null): StoredWorkersSnapshot | null {
  if (!raw) return null;
  try {
    return parseStored(JSON.parse(raw));
  } catch {
    return null;
  }
}

export const workersCacheService = new WorkersCacheService();
