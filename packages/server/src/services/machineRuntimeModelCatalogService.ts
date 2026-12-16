import {
  currentTimeMs,
  RUNTIME_MODEL_CATALOG_MAX_MACHINE_BYTES,
  RUNTIME_MODEL_CATALOG_MAX_RUNTIME_KEYS,
  runtimeAuthRuntimeFor,
  runtimeAuthSignsInPerProvider,
  safeParseRuntimeModelCatalogEntries,
  safeParseRuntimeModelCatalogKey,
  type MachineRuntimeModelCatalog,
} from "@botiverse/raft-shared";

import { getRedis, isRedisAvailable } from "../redis";

/**
 * One shared model-label catalog per machine (task #700): the daemon reports
 * each runtime's model list (id + the runtime's own label), this service keeps
 * it per machine, and every display surface resolves names from the same
 * copy. Redis-backed with an in-process fallback, mirroring the runtime
 * account usage cache.
 */
const CACHE_KEY_PREFIX = "slock:machine-runtime-model-catalog:v1";

/**
 * Field-per-runtime hash (key = machine): a write touches exactly one runtime
 * with HSET, so a frame on one replica and an upsert on another cannot lose
 * each other's runtime. No TTL on purpose (XX, #8634 review): a stable
 * connection reports once and never re-pushes, so an expiring entry would
 * silently drop the catalog. Fields persist until a report replaces them.
 */
export interface MachineRuntimeModelCatalogBackend {
  hGetAll(key: string): Promise<Record<string, string>>;
  hSet(key: string, field: string, value: string): Promise<void>;
  hDel?(key: string, field: string): Promise<void>;
}

const localHashes = new Map<string, Map<string, string>>();

const localBackend: MachineRuntimeModelCatalogBackend = {
  async hGetAll(key) {
    return Object.fromEntries(localHashes.get(key) ?? []);
  },
  async hSet(key, field, value) {
    const hash = localHashes.get(key) ?? new Map<string, string>();
    hash.set(field, value);
    localHashes.set(key, hash);
  },
  async hDel(key, field) {
    localHashes.get(key)?.delete(field);
  },
};

const redisBackend: MachineRuntimeModelCatalogBackend = {
  async hGetAll(key) {
    return getRedis().hgetall(key);
  },
  async hSet(key, field, value) {
    await getRedis().hset(key, field, value);
  },
  async hDel(key, field) {
    await getRedis().hdel(key, field);
  },
};

export function createMachineRuntimeModelCatalogRoutingBackend({
  isSharedAvailable,
  shared,
  local,
}: {
  isSharedAvailable: () => boolean;
  shared: MachineRuntimeModelCatalogBackend;
  local: MachineRuntimeModelCatalogBackend;
}): MachineRuntimeModelCatalogBackend {
  const current = () => (isSharedAvailable() ? shared : local);
  return {
    async hGetAll(key) {
      return current().hGetAll(key);
    },
    async hSet(key, field, value) {
      await current().hSet(key, field, value);
    },
    async hDel(key, field) {
      const target = current();
      if (target.hDel) await target.hDel(key, field);
    },
  };
}

function defaultBackend(): MachineRuntimeModelCatalogBackend {
  return createMachineRuntimeModelCatalogRoutingBackend({
    isSharedAvailable: isRedisAvailable,
    shared: redisBackend,
    local: localBackend,
  });
}

function cacheKey(machineId: string): string {
  return `${CACHE_KEY_PREFIX}:${machineId}`;
}

/** Defensive re-validation of one stored runtime slice; bad slices are dropped. */
function parseStoredRuntimeSlice(raw: string): MachineRuntimeModelCatalog["runtimes"][string] | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
  const record = parsed as Record<string, unknown>;
  const models = safeParseRuntimeModelCatalogEntries(record.models);
  if (!models) return null;
  const updatedAt = typeof record.updatedAt === "string" ? record.updatedAt : "";
  return record.truncated === true
    ? { models, updatedAt, truncated: true }
    : { models, updatedAt };
}

function utf8ByteLength(value: string): number {
  return Buffer.byteLength(value, "utf8");
}

export interface MachineRuntimeModelCatalogLimits {
  maxRuntimeKeys?: number;
  maxMachineBytes?: number;
}

export class MachineRuntimeModelCatalogService {
  private readonly maxRuntimeKeys: number;
  private readonly maxMachineBytes: number;

  constructor(
    private readonly backend: MachineRuntimeModelCatalogBackend = defaultBackend(),
    private readonly now: () => number = currentTimeMs,
    limits: MachineRuntimeModelCatalogLimits = {},
  ) {
    this.maxRuntimeKeys = Math.max(1, Math.floor(limits.maxRuntimeKeys ?? RUNTIME_MODEL_CATALOG_MAX_RUNTIME_KEYS));
    this.maxMachineBytes = Math.max(1, Math.floor(limits.maxMachineBytes ?? RUNTIME_MODEL_CATALOG_MAX_MACHINE_BYTES));
  }

  async read(machineId: string): Promise<MachineRuntimeModelCatalog> {
    const raw = await this.backend.hGetAll(cacheKey(machineId));
    const catalog: MachineRuntimeModelCatalog = { runtimes: {} };
    let acceptedKeys = 0;
    let totalBytes = 0;
    for (const [runtime, value] of Object.entries(raw)) {
      const runtimeId = safeParseRuntimeModelCatalogKey(runtime);
      if (!runtimeId || runtimeId !== runtime) continue;
      const slice = parseStoredRuntimeSlice(value);
      if (!slice) continue;
      const entryBytes = utf8ByteLength(runtimeId) + utf8ByteLength(value);
      if (acceptedKeys >= this.maxRuntimeKeys || totalBytes + entryBytes > this.maxMachineBytes) {
        continue;
      }
      catalog.runtimes[runtimeId] = slice;
      acceptedKeys += 1;
      totalBytes += entryBytes;
    }
    return catalog;
  }

  /** Whole-list replacement for one runtime (a single HSET per runtime so
   *  concurrent updates to different runtimes do not clobber each other);
   *  returns false when the report is invalid or would push the machine over
   *  its runtime-key or byte budget, keeping the previous copy intact. */
  async writeRuntime(
    machineId: string,
    runtime: string,
    models: unknown,
    options?: { truncated?: boolean },
  ): Promise<boolean> {
    const runtimeId = safeParseRuntimeModelCatalogKey(runtime);
    if (!runtimeId) return false;
    const parsed = safeParseRuntimeModelCatalogEntries(models);
    if (!parsed) return false;
    const serialized = JSON.stringify({
      models: parsed,
      updatedAt: new Date(this.now()).toISOString(),
      ...(options?.truncated === true ? { truncated: true } : {}),
    });
    const newEntryBytes = utf8ByteLength(runtimeId) + utf8ByteLength(serialized);
    if (newEntryBytes > this.maxMachineBytes) return false;

    const key = cacheKey(machineId);
    const existing = await this.backend.hGetAll(key);
    const existingEntries = Object.entries(existing);
    const hasExistingKey = Object.prototype.hasOwnProperty.call(existing, runtimeId);
    if (!hasExistingKey && existingEntries.length >= this.maxRuntimeKeys) return false;

    let totalBytes = newEntryBytes;
    for (const [field, value] of existingEntries) {
      if (field === runtimeId) continue;
      totalBytes += utf8ByteLength(field) + utf8ByteLength(value);
      if (totalBytes > this.maxMachineBytes) return false;
    }

    await this.backend.hSet(key, runtimeId, serialized);
    return true;
  }

  /**
   * The runtime has no models now (its own detection said so after a sign-in
   * change: Pi with no provider left). Its slice is replaced by an empty one,
   * which every read drops, so no surface offers the old models. A single
   * HSET like a write; no field delete is needed by the backends.
   */
  async clearRuntime(machineId: string, runtime: string): Promise<boolean> {
    const runtimeId = safeParseRuntimeModelCatalogKey(runtime);
    if (!runtimeId) return false;
    const serialized = JSON.stringify({ models: [], updatedAt: new Date(this.now()).toISOString() });
    const key = cacheKey(machineId);
    const existing = await this.backend.hGetAll(key);
    const existingEntries = Object.entries(existing);
    const hasExistingKey = Object.prototype.hasOwnProperty.call(existing, runtimeId);
    if (!hasExistingKey) {
      if (existingEntries.length >= this.maxRuntimeKeys) return false;
      let totalBytes = utf8ByteLength(runtimeId) + utf8ByteLength(serialized);
      for (const [field, value] of existingEntries) {
        totalBytes += utf8ByteLength(field) + utf8ByteLength(value);
        if (totalBytes > this.maxMachineBytes) return false;
      }
    }
    await this.backend.hSet(key, runtimeId, serialized);
    return true;
  }

  /**
   * Remove one runtime's hash field completely (used when a Computer upgrades
   * to `builtin-optimistic-preset-models@1` and no longer pushes `builtin`).
   * Falls back to `clearRuntime` on custom test backends without `hDel`.
   */
  async deleteRuntime(machineId: string, runtime: string): Promise<boolean> {
    const runtimeId = safeParseRuntimeModelCatalogKey(runtime);
    if (!runtimeId) return false;
    if (this.backend.hDel) {
      await this.backend.hDel(cacheKey(machineId), runtimeId);
      return true;
    }
    return this.clearRuntime(machineId, runtimeId);
  }
}

export const machineRuntimeModelCatalogService = new MachineRuntimeModelCatalogService();

/**
 * One `machine:runtime_models:catalog` frame from a Computer. An empty list
 * clears the runtime's copy only when the daemon marks it authoritative and
 * the runtime signs in per provider (Pi: its last provider signed out from
 * the web, docs/contracts/runtime-auth.md §6b). Every other report is a
 * whole-list write, and an empty or malformed one keeps the previous copy.
 */
export async function applyRuntimeModelCatalogReport(
  service: Pick<MachineRuntimeModelCatalogService, "writeRuntime" | "clearRuntime">,
  machineId: string,
  report: { runtime: string; models: unknown; authoritative?: unknown; truncated?: unknown },
): Promise<"written" | "cleared" | "kept"> {
  const runtime = safeParseRuntimeModelCatalogKey(report.runtime) ?? "";
  const authRuntime = runtimeAuthRuntimeFor(runtime);
  if (
    report.authoritative === true
    && Array.isArray(report.models) && report.models.length === 0
    && authRuntime !== null && runtimeAuthSignsInPerProvider(authRuntime)
  ) {
    return (await service.clearRuntime(machineId, runtime)) ? "cleared" : "kept";
  }
  if (!runtime) return "kept";
  return (await service.writeRuntime(machineId, runtime, report.models, {
    truncated: report.truncated === true,
  })) ? "written" : "kept";
}

export function __clearMachineRuntimeModelCatalogLocalCacheForTests(): void {
  localHashes.clear();
}
