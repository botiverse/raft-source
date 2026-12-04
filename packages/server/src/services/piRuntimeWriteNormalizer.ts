import type { RuntimeConfig } from "@botiverse/raft-shared";

/**
 * #proj-runtime:#124 Phase 1b: close the `pi` -> `pi-sdk` write window before
 * the Phase 2 backfill and Phase 3 (`#17309`) external `pi` CLI rollout.
 *
 * Until Phase 3 ships, every request naming `"pi"` means the legacy in-process
 * Pi SDK runtime. Normalising `"pi"` -> `"pi-sdk"` at the database write
 * boundary guarantees no new or updated row (including stale browser tabs,
 * concurrent PATCH read-then-writes, hosted-Cindy conversions, and hosted
 * migration snapshots/reverts) can persist `"pi"`, so once Phase 2 backfill
 * reaches 0 remaining `"pi"` rows, `--verify` stays at 0 on its own.
 *
 * Read paths stay untouched so pre-backfill `"pi"` rows continue working until
 * Phase 2 completes. Phase 3 removes this normalizer once `"pi"` represents
 * the external `pi` CLI.
 */
export function normalizeLegacyPiRuntimeId(runtime: string): string {
  return runtime === "pi" ? "pi-sdk" : runtime;
}

export function normalizeLegacyPiRuntimeConfig<T extends RuntimeConfig | null | undefined>(
  runtimeConfig: T,
): T {
  if (!runtimeConfig || runtimeConfig.runtime !== "pi") return runtimeConfig;
  return { ...runtimeConfig, runtime: "pi-sdk" } as T;
}

/**
 * During Phase 1b, a client or stale form submitting `"pi"` against a row
 * already stored as `"pi-sdk"` (or vice versa) is editing the same legacy Pi
 * SDK runtime, not switching runtimes.
 */
export function isSameRuntimeDuringPiSdkCutover(a: string, b: string): boolean {
  return normalizeLegacyPiRuntimeId(a) === normalizeLegacyPiRuntimeId(b);
}
