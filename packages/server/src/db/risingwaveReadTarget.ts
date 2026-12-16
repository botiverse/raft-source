import { risingWaveReadTarget, risingWaveReadTargetRefreshFailuresTotal } from "../metrics";
import { onCachedFlagForgotten } from "../services/featureFlagReadCache";

/**
 * Which RisingWave cluster serves this process's main reads
 * (#raft-botiverse-deployment:#411 rollback, #proj-deploy:#93; Tenny's four
 * points 2026-12-12):
 *
 * - "env": the cluster RISINGWAVE_DATABASE_URL names, exactly as before.
 * - "alternate": the cluster RISINGWAVE_ALTERNATE_DATABASE_URL names.
 *
 * The global flag `risingwave_read_alternate_v0`
 * (RISINGWAVE_READ_ALTERNATE_FEATURE_FLAG_KEY, featureFlagService.ts) picks it: on (enabled +
 * default_enabled, read by evaluateGlobalFeatureFlag) means "alternate";
 * off, kill switch, client gate or no row means "env". A rollback is a flag
 * flip instead of a roll.
 *
 * 1. Default unchanged: until the process has read the flag once, and with no
 *    row at all, reads go to "env".
 * 2. Last known good: a failed flag read (Postgres down included), or "on"
 *    while this process has no alternate URL, keeps the target the process
 *    last adopted; it never falls back to "env". Each such refresh logs
 *    `rw_read_target_refresh_failed` and counts
 *    slock_risingwave_read_target_refresh_failures_total{reason} (alertable).
 * 3. The process refreshes on its own every FLAG_READ_CACHE_TTL_MS (30 s), so
 *    an idle replica switches too, and at once when the change notifier
 *    forgets the flag. No other push. Every change logs
 *    `rw_read_target_changed`; slock_risingwave_read_target{target} is 1 for
 *    the target in use, so each task's switch can be confirmed.
 * 4. No extra steady-state connections: the active target's pool keeps
 *    `min = 2` warm connections (5-minute idle timeout above `min`, 2,500 ms
 *    connect timeout); when the target switches, the old target's pool is
 *    immediately removed from selection and closed via `pool.end()` after a
 *    30 s drain grace window (so queued/in-flight callers finish cleanly before
 *    idle connections close); shadow reads only run from the "env" pool
 *    (risingwave.ts), so a switch never opens a reverse shadow.
 *
 * The request path only reads `currentRisingWaveReadTarget()` from memory.
 * Writing the flag in production is a human decision; a rollback that needs a
 * roll anyway sets RISINGWAVE_DATABASE_URL back in the same step
 * (docs/operations/rw-read-target-switch.md).
 */
export const RISINGWAVE_READ_TARGET_REFRESH_MS = 30_000;

export type RisingWaveReadTarget = "env" | "alternate";
export type RisingWaveReadTargetRefreshFailure = "flag_read_failed" | "alternate_unconfigured";

export interface RisingWaveReadTargetDeps {
  /** "alternate" when the flag is on, "env" when it is off or has no row; throws when it cannot be read. */
  readWanted: () => Promise<RisingWaveReadTarget>;
  alternateConfigured: () => boolean;
  log: (event: string, fields: Record<string, unknown>) => void;
}

let adopted: RisingWaveReadTarget | null = null;
let refreshTimer: ReturnType<typeof setInterval> | null = null;
let unsubscribeForget: (() => void) | null = null;
let inFlight: Promise<void> | null = null;
/** Bumps on stop: a subscription that resolves after a stop is dropped. */
let refreshEpoch = 0;
const targetAdoptedListeners = new Set<(target: RisingWaveReadTarget) => void>();

export function onRisingWaveReadTargetAdopted(listener: (target: RisingWaveReadTarget) => void): () => void {
  targetAdoptedListeners.add(listener);
  return () => {
    targetAdoptedListeners.delete(listener);
  };
}

/** The target this process serves main reads from now (sync; "env" until a first successful read). */
export function currentRisingWaveReadTarget(): RisingWaveReadTarget {
  return adopted ?? "env";
}

export function getRisingWaveAlternateDatabaseUrl(env: NodeJS.ProcessEnv = process.env): string | null {
  const value = env.RISINGWAVE_ALTERNATE_DATABASE_URL?.trim();
  return value ? value : null;
}

async function readWantedFromFlag(): Promise<RisingWaveReadTarget> {
  // Dynamic: featureFlagService reaches the db layer, which imports this file.
  const { evaluateGlobalFeatureFlag, RISINGWAVE_READ_ALTERNATE_FEATURE_FLAG_KEY } =
    await import("../services/featureFlagService");
  const evaluation = await evaluateGlobalFeatureFlag(RISINGWAVE_READ_ALTERNATE_FEATURE_FLAG_KEY);
  // No row is "env" whatever a default-on environment would answer.
  if (evaluation.reason === "missing_flag") return "env";
  return evaluation.enabled ? "alternate" : "env";
}

const defaultDeps: RisingWaveReadTargetDeps = {
  readWanted: readWantedFromFlag,
  alternateConfigured: () => getRisingWaveAlternateDatabaseUrl() !== null,
  log: (event, fields) => {
    const line = `[risingwave] ${event} ${JSON.stringify(fields)}`;
    if (event === "rw_read_target_refresh_failed" || event === "rw_read_target_boot_read_timed_out") console.error(line);
    else console.warn(line);
  },
};

function errorMessage(error: unknown): string {
  // The message only: a pg error's message carries no connection string.
  return error instanceof Error ? error.message : String(error);
}

function setTargetGauge(target: RisingWaveReadTarget): void {
  risingWaveReadTarget.set({ target: "env" }, target === "env" ? 1 : 0);
  risingWaveReadTarget.set({ target: "alternate" }, target === "alternate" ? 1 : 0);
}

/** One refresh: adopt the flag's target if it is valid, else keep the current one and report why. */
export function refreshRisingWaveReadTarget(deps: RisingWaveReadTargetDeps = defaultDeps): Promise<void> {
  if (inFlight) return inFlight;
  inFlight = (async () => {
    const kept = currentRisingWaveReadTarget();
    const fail = (reason: RisingWaveReadTargetRefreshFailure, detail?: string) => {
      risingWaveReadTargetRefreshFailuresTotal.inc({ reason });
      deps.log("rw_read_target_refresh_failed", {
        reason,
        kept,
        ever_read: adopted !== null,
        ...(detail ? { error: detail } : {}),
      });
    };
    let wanted: RisingWaveReadTarget;
    try {
      wanted = await deps.readWanted();
    } catch (error) {
      fail("flag_read_failed", errorMessage(error));
      return;
    }
    if (wanted === "alternate" && !deps.alternateConfigured()) {
      fail("alternate_unconfigured");
      return;
    }
    const previous = adopted;
    adopted = wanted;
    setTargetGauge(wanted);
    if (previous === null) {
      deps.log("rw_read_target_adopted", { target: wanted, initial: true });
      for (const listener of targetAdoptedListeners) listener(wanted);
    } else if (previous !== wanted) {
      deps.log("rw_read_target_changed", { from: previous, to: wanted });
      for (const listener of targetAdoptedListeners) listener(wanted);
    }
  })().finally(() => {
    inFlight = null;
  });
  return inFlight;
}

/**
 * Starts the background refresh once per process (idempotent; called by
 * getRisingWavePool). Off under NODE_ENV=test unless `force`: tests drive
 * refreshRisingWaveReadTarget themselves.
 */
export function ensureRisingWaveReadTargetRefresh(
  options: { force?: boolean; deps?: RisingWaveReadTargetDeps } = {},
): void {
  if (refreshTimer) return;
  if (process.env.NODE_ENV === "test" && !options.force) return;
  const deps = options.deps ?? defaultDeps;
  setTargetGauge(currentRisingWaveReadTarget());
  refreshTimer = setInterval(() => void refreshRisingWaveReadTarget(deps), RISINGWAVE_READ_TARGET_REFRESH_MS);
  refreshTimer.unref?.();
  const epoch = refreshEpoch;
  // Dynamic: the key lives in featureFlagService, which reaches the db layer that imports this file.
  void import("../services/featureFlagService").then(({ RISINGWAVE_READ_ALTERNATE_FEATURE_FLAG_KEY }) => {
    if (epoch !== refreshEpoch) return;
    unsubscribeForget = onCachedFlagForgotten(RISINGWAVE_READ_ALTERNATE_FEATURE_FLAG_KEY, () => {
      void refreshRisingWaveReadTarget(deps);
    });
  }, (error) => deps.log("rw_read_target_refresh_failed", {
    reason: "flag_read_failed",
    kept: currentRisingWaveReadTarget(),
    ever_read: adopted !== null,
    error: errorMessage(error),
  }));
  void refreshRisingWaveReadTarget(deps);
}

export const RISINGWAVE_READ_TARGET_BOOT_READ_TIMEOUT_MS = 2_000;

/**
 * Server boot, before the task accepts traffic: start the refresh and wait for
 * the first flag read, bounded by `timeoutMs` (Tenny, #proj-deploy:#93). A new
 * task (autoscale, replacement, any roll) then serves its first reads from the
 * flag's target, not from env, which is the broken cluster during a rollback.
 * On timeout it starts on env as before and logs
 * `rw_read_target_boot_read_timed_out`; the read keeps going and is adopted
 * when it lands. A failed read is already logged by the refresh. Never throws.
 */
export async function primeRisingWaveReadTarget(
  options: { timeoutMs?: number; force?: boolean; deps?: RisingWaveReadTargetDeps } = {},
): Promise<"read" | "timed_out" | "skipped"> {
  if (process.env.NODE_ENV === "test" && !options.force) return "skipped";
  const deps = options.deps ?? defaultDeps;
  const timeoutMs = options.timeoutMs ?? RISINGWAVE_READ_TARGET_BOOT_READ_TIMEOUT_MS;
  ensureRisingWaveReadTargetRefresh({ force: options.force, deps });
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timedOut = new Promise<"timed_out">((resolve) => {
    timer = setTimeout(() => resolve("timed_out"), timeoutMs);
  });
  // Joins the read ensureRisingWaveReadTargetRefresh just started (one in flight).
  const read = refreshRisingWaveReadTarget(deps).then(() => "read" as const, () => "read" as const);
  const outcome = await Promise.race([read, timedOut]);
  clearTimeout(timer);
  if (outcome === "timed_out") {
    deps.log("rw_read_target_boot_read_timed_out", { timeout_ms: timeoutMs, target: currentRisingWaveReadTarget() });
  }
  return outcome;
}

export function stopRisingWaveReadTargetRefresh(): void {
  refreshEpoch += 1;
  if (refreshTimer) clearInterval(refreshTimer);
  refreshTimer = null;
  unsubscribeForget?.();
  unsubscribeForget = null;
}

export const __testRisingWaveReadTarget = {
  reset() {
    stopRisingWaveReadTargetRefresh();
    adopted = null;
    inFlight = null;
  },
  set(target: RisingWaveReadTarget | null) {
    adopted = target;
  },
  isRefreshRunning() {
    return refreshTimer !== null;
  },
};
