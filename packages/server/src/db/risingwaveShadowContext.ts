import { AsyncLocalStorage } from "node:async_hooks";
import type { RisingWaveReadTarget } from "./risingwaveReadTarget";

export type ShadowSqlShape = "2arm" | "3arm" | "4arm" | "5arm";
export type ShadowServerCountBucket = "1" | "2_5" | "6_plus";
export type ShadowSqlVariant = "inline" | "narrow" | "fallback";

export interface ShadowQueryOverride {
  readonly text: string;
  readonly values?: readonly unknown[];
}

export interface ShadowQueryMetadata {
  readonly sqlShape?: ShadowSqlShape;
  readonly serverCount?: number;
  /** Pinned target selected atomically alongside the primary pool before query execution. */
  readonly primaryReadTarget?: RisingWaveReadTarget;
  readonly primarySqlVariant?: ShadowSqlVariant;
  readonly shadowSqlVariant?: ShadowSqlVariant;
  /** Per-request UUID for ScopeDB trace/event joins only (never a Prometheus metric label). */
  readonly shadowCorrelationId?: string;
  readonly shadowQueryOverride?: ShadowQueryOverride;
}

export function bucketShadowServerCount(serverCount: number): ShadowServerCountBucket {
  if (serverCount <= 1) return "1";
  if (serverCount <= 5) return "2_5";
  return "6_plus";
}

const activeQueryNameStore = new AsyncLocalStorage<string>();
const activeQueryMetadataStore = new AsyncLocalStorage<ShadowQueryMetadata>();

/** Bind the logical query_name (e.g. from createTraceDbQueryTracer) for shadow telemetry. */
export function runWithShadowQueryName<T>(queryName: string, fn: () => T): T {
  return activeQueryNameStore.run(queryName, fn);
}

export function getActiveShadowQueryName(): string | undefined {
  return activeQueryNameStore.getStore();
}

/**
 * Bind bounded, caller-constructed SQL shape and server_count metadata (e.g.
 * `2arm` / `3arm` / `5arm` on `channels.activity_unread_totals_batch_by_user.derivation`)
 * so every shadow-read outcome — including `timeout`, `error`, and `dropped_in_flight` —
 * carries the exact shape and server count.
 */
export function runWithShadowQueryMetadata<T>(metadata: ShadowQueryMetadata, fn: () => T): T {
  return activeQueryMetadataStore.run(metadata, fn);
}

export function getActiveShadowQueryMetadata(): ShadowQueryMetadata | undefined {
  return activeQueryMetadataStore.getStore();
}
