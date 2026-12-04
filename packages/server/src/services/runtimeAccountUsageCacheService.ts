import { randomUUID } from "node:crypto";

import {
  currentTimeMs,
  RUNTIME_ACCOUNT_USAGE_PROVIDERS,
  safeParseRuntimeAccountUsageSnapshot,
  type RuntimeAccountUsageProvider,
  type RuntimeAccountUsageSnapshot,
} from "@botiverse/raft-shared";

import { getRedis, isRedisAvailable } from "../redis";

export const RUNTIME_ACCOUNT_USAGE_CACHE_TTL_SECONDS = 24 * 60 * 60;
export const RUNTIME_ACCOUNT_USAGE_REFRESH_COOLDOWN_SECONDS = 2 * 60;
const CACHE_KEY_PREFIX = "slock:runtime-account-usage:v2";
const REFRESH_KEY_PREFIX = "slock:runtime-account-usage-refresh:v2";
export const DELETE_IF_VALUE_LUA = "if redis.call('get', KEYS[1]) == ARGV[1] then return redis.call('del', KEYS[1]) else return 0 end";

export type RuntimeAccountUsageCacheRead =
  | { state: "missing"; snapshot: null }
  | { state: "fresh" | "stale"; snapshot: RuntimeAccountUsageSnapshot };

export interface RuntimeAccountUsageCacheBackend {
  get(key: string): Promise<string | null>;
  set(key: string, value: string, ttlSeconds: number): Promise<void>;
  setIfAbsent(key: string, value: string, ttlSeconds: number): Promise<boolean>;
  delete(key: string): Promise<void>;
  /** Deletes the key only while it still holds `value` (a lease given back by its holder); true when it did. */
  deleteIfValue(key: string, value: string): Promise<boolean>;
}

type LocalEntry = { value: string; expiresAtMs: number };
const localEntries = new Map<string, LocalEntry>();

const localBackend: RuntimeAccountUsageCacheBackend = {
  async get(key) {
    const entry = localEntries.get(key);
    if (!entry) return null;
    if (entry.expiresAtMs <= currentTimeMs()) {
      localEntries.delete(key);
      return null;
    }
    return entry.value;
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

export function createRuntimeAccountUsageRoutingBackend({
  isSharedAvailable,
  shared,
  local,
}: {
  isSharedAvailable: () => boolean;
  shared: RuntimeAccountUsageCacheBackend;
  local: RuntimeAccountUsageCacheBackend;
}): RuntimeAccountUsageCacheBackend {
  const current = () => isSharedAvailable() ? shared : local;
  return {
    async get(key) {
      return current().get(key);
    },
    async set(key, value, ttlSeconds) {
      await current().set(key, value, ttlSeconds);
    },
    async setIfAbsent(key, value, ttlSeconds) {
      return current().setIfAbsent(key, value, ttlSeconds);
    },
    async delete(key) {
      await current().delete(key);
    },
    // A lease may have been taken on the other storage before availability
    // changed: try both. The value is the holder's own token, so this never
    // deletes anyone else's lease.
    async deleteIfValue(key, value) {
      const deletedLocal = await local.deleteIfValue(key, value);
      const deletedShared = isSharedAvailable() ? await shared.deleteIfValue(key, value) : false;
      return deletedLocal || deletedShared;
    },
  };
}

/** Redis when it is up, else this process's map: the usage cache's storage, shared with records keyed beside it. */
export function defaultRuntimeAccountUsageCacheBackend(): RuntimeAccountUsageCacheBackend {
  return createRuntimeAccountUsageRoutingBackend({
    isSharedAvailable: isRedisAvailable,
    shared: redisBackend,
    local: localBackend,
  });
}

function isProvider(value: string): value is RuntimeAccountUsageProvider {
  return (RUNTIME_ACCOUNT_USAGE_PROVIDERS as readonly string[]).includes(value);
}

function cacheKey(machineId: string, provider: RuntimeAccountUsageProvider): string {
  return `${CACHE_KEY_PREFIX}:${machineId}:${provider}`;
}

function refreshKey(machineId: string, provider: RuntimeAccountUsageProvider): string {
  return `${REFRESH_KEY_PREFIX}:${machineId}:${provider}`;
}

export class RuntimeAccountUsageCacheService {
  constructor(
    private readonly backend: RuntimeAccountUsageCacheBackend = defaultRuntimeAccountUsageCacheBackend(),
    private readonly now: () => number = currentTimeMs,
  ) {}

  async write(machineId: string, value: unknown): Promise<RuntimeAccountUsageSnapshot | null> {
    const parsed = safeParseRuntimeAccountUsageSnapshot(value);
    if (!parsed.success) return null;
    const snapshot = parsed.data;
    await this.backend.set(
      cacheKey(machineId, snapshot.provider),
      JSON.stringify(snapshot),
      RUNTIME_ACCOUNT_USAGE_CACHE_TTL_SECONDS,
    );
    return snapshot;
  }

  async read(machineId: string, providerValue: string): Promise<RuntimeAccountUsageCacheRead> {
    if (!isProvider(providerValue)) return { state: "missing", snapshot: null };
    const raw = await this.backend.get(cacheKey(machineId, providerValue));
    if (!raw) return { state: "missing", snapshot: null };
    let value: unknown;
    try {
      value = JSON.parse(raw);
    } catch {
      return { state: "missing", snapshot: null };
    }
    const parsed = safeParseRuntimeAccountUsageSnapshot(value);
    if (!parsed.success || parsed.data.provider !== providerValue) {
      return { state: "missing", snapshot: null };
    }
    return {
      state: Date.parse(parsed.data.staleAfter) <= this.now() ? "stale" : "fresh",
      snapshot: parsed.data,
    };
  }

  /** Takes the refresh cooldown; returns its holder's token, or null while another one holds it. */
  async tryAcquireRefresh(machineId: string, providerValue: string): Promise<string | null> {
    if (!isProvider(providerValue)) return null;
    const token = randomUUID();
    const acquired = await this.backend.setIfAbsent(
      refreshKey(machineId, providerValue),
      token,
      RUNTIME_ACCOUNT_USAGE_REFRESH_COOLDOWN_SECONDS,
    );
    return acquired ? token : null;
  }

  /**
   * Gives the cooldown back after a refresh that produced no snapshot (timeout,
   * computer offline), so a retry runs at once. Only the cooldown taken with
   * `token`: one that expired and was taken again since stays.
   */
  async releaseRefresh(machineId: string, providerValue: string, token: string): Promise<void> {
    if (!isProvider(providerValue)) return;
    await this.backend.deleteIfValue(refreshKey(machineId, providerValue), token);
  }
}

export const runtimeAccountUsageCacheService = new RuntimeAccountUsageCacheService();

export function __clearRuntimeAccountUsageLocalCacheForTests(): void {
  localEntries.clear();
}
