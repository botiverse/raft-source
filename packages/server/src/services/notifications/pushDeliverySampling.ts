/**
 * Cached, batched sampler for end-to-end mobile push delivery observability
 * (`trace_sample.mobile.push_delivery`, #proj-mobile:#405).
 *
 * Hot-path DB invariants (Tenny #1):
 * - Zero per-push DB queries on the dispatch hot path.
 * - Uses a 30 s per-process cache sharing `FLAG_READ_CACHE_TTL_MS` and
 *   immediate `onCachedFlagForgotten` invalidation from
 *   `featureFlagChangeNotifier.ts` so FFA updates and kill switches apply right
 *   away across replicas.
 * - Two-tier cache:
 *   1. Global fast-path (`globalRateCache`): when the flag row is absent,
 *      disabled, kill-switched, or has only global / `platform` rules, one
 *      cached rate answers every `(userId, serverId)` across the replica with
 *      0 DB queries for the entire TTL window.
 *   2. Identity-scoped cache (`rateByTarget`, capped at 50,000 entries): when
 *      user / server / audience / lab / plan / percentage rules exist, all
 *      cache-missing `(userId, serverId)` pairs in a dispatch group are
 *      evaluated in a single batched `evaluateFeatureFlags(...)` call and
 *      cached per `(serverId, userId)` for 30 s.
 * - Any missing flag, disabled flag, kill switch, invalid variant, or DB read
 *   error fails closed to `0` (unsampled, byte-for-byte unchanged push
 *   payloads) and errors are never cached.
 */
import { eq } from "drizzle-orm";
import {
  MOBILE_PUSH_DELIVERY_TRACE_NAME,
  PUSH_DELIVERY_TRACE_SAMPLE_FLAG_KEY,
  resolveTraceSampleRate,
} from "@botiverse/raft-shared";
import { getDb, type DatabaseExecutor } from "../../db/index";
import { featureFlagRules, featureFlags } from "../../db/schema";
import { FLAG_READ_CACHE_TTL_MS, onCachedFlagForgotten } from "../featureFlagReadCache";
import { evaluateFeatureFlags } from "../featureFlagService";

const MAX_CACHED_RATES = 50_000;

let sampleCacheTtlMs = process.env.NODE_ENV === "test" ? 0 : FLAG_READ_CACHE_TTL_MS;
let cacheGeneration = 0;
let globalRateCache: { rate: number; expiresAt: number } | null = null;
const rateByTarget = new Map<string, { rate: number; expiresAt: number }>();

export function pushDeliverySampleTargetKey(userId: string, serverId: string): string {
  return `${serverId}\0${userId}`;
}

export function clearPushDeliverySampleCache(): void {
  cacheGeneration += 1;
  globalRateCache = null;
  rateByTarget.clear();
}

/** Tests: set TTL (`0` = off, as under NODE_ENV=test) and clear cached entries. */
export function __setPushDeliverySampleCacheTtlForTests(ms: number): void {
  sampleCacheTtlMs = ms;
  clearPushDeliverySampleCache();
}

onCachedFlagForgotten(PUSH_DELIVERY_TRACE_SAMPLE_FLAG_KEY, () => {
  clearPushDeliverySampleCache();
});

export interface PushDeliverySampleTarget {
  userId: string;
  serverId: string;
}

export interface ResolvePushDeliverySampleRatesOptions {
  executor?: DatabaseExecutor;
  env?: NodeJS.ProcessEnv;
}

/**
 * Resolves the push delivery sample rate in `[0, 1]` for every target in
 * `targets`, keyed by `pushDeliverySampleTargetKey(userId, serverId)`.
 */
export async function resolvePushDeliverySampleRates(
  targets: readonly PushDeliverySampleTarget[],
  options: ResolvePushDeliverySampleRatesOptions = {},
): Promise<Map<string, number>> {
  const result = new Map<string, number>();
  if (targets.length === 0) return result;

  const unique: Array<{ key: string; userId: string; serverId: string }> = [];
  const seen = new Set<string>();
  for (const target of targets) {
    const key = pushDeliverySampleTargetKey(target.userId, target.serverId);
    if (seen.has(key)) continue;
    seen.add(key);
    unique.push({ key, userId: target.userId, serverId: target.serverId });
  }

  const useCache = sampleCacheTtlMs > 0 && options.env === undefined;
  const now = Date.now();

  if (useCache && globalRateCache !== null && globalRateCache.expiresAt > now) {
    for (const target of unique) result.set(target.key, globalRateCache.rate);
    return result;
  }

  const missing: Array<{ key: string; userId: string; serverId: string }> = [];
  if (useCache) {
    for (const target of unique) {
      const cached = rateByTarget.get(target.key);
      if (cached && cached.expiresAt > now) {
        result.set(target.key, cached.rate);
      } else {
        missing.push(target);
      }
    }
    if (missing.length === 0) return result;
  } else {
    missing.push(...unique);
  }

  const startedGen = cacheGeneration;
  const db = options.executor ?? getDb();
  const env = options.env ?? process.env;

  try {
    const [flagRow] = await db
      .select({
        key: featureFlags.key,
        enabled: featureFlags.enabled,
        killSwitch: featureFlags.killSwitch,
      })
      .from(featureFlags)
      .where(eq(featureFlags.key, PUSH_DELIVERY_TRACE_SAMPLE_FLAG_KEY));

    if (!flagRow || flagRow.killSwitch === true || flagRow.enabled !== true) {
      if (useCache && cacheGeneration === startedGen) {
        globalRateCache = { rate: 0, expiresAt: Date.now() + sampleCacheTtlMs };
        rateByTarget.clear();
      }
      for (const target of missing) result.set(target.key, 0);
      return result;
    }

    const ruleRows = await db
      .select({ stage: featureFlagRules.stage })
      .from(featureFlagRules)
      .where(eq(featureFlagRules.flagKey, PUSH_DELIVERY_TRACE_SAMPLE_FLAG_KEY));

    const isGlobalOnly = ruleRows.every((rule) => rule.stage === "platform");
    if (isGlobalOnly) {
      const sampleTarget = missing[0]!;
      const [evaluation] = await evaluateFeatureFlags(
        [{
          key: PUSH_DELIVERY_TRACE_SAMPLE_FLAG_KEY,
          userId: sampleTarget.userId,
          serverId: sampleTarget.serverId,
          platform: "mobile",
        }],
        db,
        env,
      );
      const rate = evaluation
        ? resolveTraceSampleRate(MOBILE_PUSH_DELIVERY_TRACE_NAME, [evaluation], 0)
        : 0;
      if (useCache && cacheGeneration === startedGen) {
        globalRateCache = { rate, expiresAt: Date.now() + sampleCacheTtlMs };
        rateByTarget.clear();
      }
      for (const target of missing) result.set(target.key, rate);
      return result;
    }

    const evaluations = await evaluateFeatureFlags(
      missing.map((target) => ({
        key: PUSH_DELIVERY_TRACE_SAMPLE_FLAG_KEY,
        userId: target.userId,
        serverId: target.serverId,
        platform: "mobile" as const,
      })),
      db,
      env,
    );
    const expiresAt = Date.now() + sampleCacheTtlMs;
    const storeCache = useCache && cacheGeneration === startedGen;
    if (storeCache && rateByTarget.size + missing.length > MAX_CACHED_RATES) {
      rateByTarget.clear();
    }
    for (let i = 0; i < missing.length; i += 1) {
      const target = missing[i]!;
      const evaluation = evaluations[i];
      const rate = evaluation
        ? resolveTraceSampleRate(MOBILE_PUSH_DELIVERY_TRACE_NAME, [evaluation], 0)
        : 0;
      result.set(target.key, rate);
      if (storeCache) {
        rateByTarget.set(target.key, { rate, expiresAt });
      }
    }
    return result;
  } catch {
    for (const target of missing) result.set(target.key, 0);
    return result;
  }
}
