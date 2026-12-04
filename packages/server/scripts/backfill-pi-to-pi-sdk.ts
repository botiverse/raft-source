#!/usr/bin/env -S node --import=@oxc-node/core/register
/**
 * #proj-runtime:#124 Phase 2: Migrate legacy Pi SDK agents from `runtime = 'pi'`
 * to `runtime = 'pi-sdk'` so Phase 3 (`botiverse/slock#17309`) can claim `'pi'`
 * for the external `pi` CLI via OAR (`command: "pi"`).
 *
 * Also supports a pre-Phase-3 rollback mode (`--revert`) that flips `'pi-sdk'`
 * back to `'pi'` with the exact same slice, lock, timeout, and `config_revision`
 * mechanics so a 11-30 release rollback to a pre-#17294 server has a ready DB
 * revert path.
 *
 * CRITICAL — `--revert` IS ONLY VALID BEFORE PHASE 3:
 *   - Until Phase 3 (`botiverse/slock#17309`) ships, `'pi'` and `'pi-sdk'` mean
 *     the same legacy Pi SDK runtime, so reverting `'pi-sdk'` -> `'pi'` is safe.
 *   - After Phase 3 deploys, `'pi'` means the external `pi` CLI, and running
 *     `--revert` would turn every legacy Pi SDK agent into an external CLI agent.
 *   - `--revert --apply` refuses to run unless `--confirm-before-phase-3` is
 *     explicitly passed, and Phase 3 (`botiverse/slock#17309`) deletes `--revert`
 *     in the same PR that changes the meaning of `'pi'`.
 *
 * What this script updates on `agents`:
 *   - Forward (default): `runtime = 'pi'` -> `'pi-sdk'`, and
 *     `runtime_config->>'runtime' = 'pi'` -> `'pi-sdk'`
 *   - Revert (`--revert`, pre-Phase-3 rollback only): `runtime = 'pi-sdk'` -> `'pi'`,
 *     and `runtime_config->>'runtime' = 'pi-sdk'` -> `'pi'`
 *   - Rewrites only the top-level `"runtime"` key of `runtime_config` via
 *     `jsonb_set(runtime_config, '{runtime}', ..., false)`
 *   - Increments `config_revision = config_revision + 1` on every updated row so
 *     daemons never drop subsequent `agent:config` / `agent:start` frames as
 *     stale (`services/agentConfigRevision.ts`).
 *
 * Encryption at rest (`services/agentSecretCrypto.ts`):
 *   - AAD binds `{ schema: "agent-secret-v1", agentId, field }` — NOT
 *     `runtime`. Updating only `runtime` and `runtime_config.runtime` preserves
 *     all encrypted `provider.apiKey` and `envVars` ciphertexts byte-for-byte
 *     and requires no `SLOCK_PROVIDER_CREDENTIAL_KEY`.
 *
 * What this script intentionally does NOT touch:
 *   - `agents.updated_at` (preserved so recency sorts are not scrambled)
 *   - `agent_migration_hosted_targets.runtime_snapshot` (never mutated; checked
 *     read-only by `--verify`)
 *   - `agent_runtime_profiles` (daemon-reported observed runtime; pre-upgrade
 *     Computers still report `'pi'` on the wire until upgraded)
 *   - `agent_config_change_events` (historical audit log)
 *   - `daemons.runtimes` (Computer-reported capability list)
 *   - Any row whose `runtime` and `runtime_config->>'runtime'` do not match the
 *     selected source runtime
 *
 * Scope & safety:
 *   - Migrates BOTH active (`deleted_at IS NULL`) and soft-deleted rows so
 *     `--verify` guarantees 0 remaining source-runtime rows in `agents`.
 *   - `--verify` (and `--revert --verify`) also checks
 *     `agent_migration_hosted_targets.runtime_snapshot` for any in-flight hosted
 *     migration whose revert snapshot still records the source runtime.
 *   - Walks `agents` by primary key (`id`) in bounded batches; each batch runs
 *     in a short transaction with `lock_timeout = 2s` and `statement_timeout = 30s`,
 *     acquiring row locks in deterministic `id` order (`ORDER BY id FOR UPDATE`)
 *     and re-checking the predicate under the lock so concurrent writes are never
 *     clobbered.
 *   - Retryable PG errors (lock timeout, statement timeout, deadlock,
 *     serialization failure) are retried with bounded backoff.
 *   - Idempotent & resumable via `--start-after <agent-uuid>`.
 *
 * Rollout gate (CRITICAL — read before running):
 *   1. Forward `--apply` precondition: Phase 1 (`#17294`) + Phase 1b (`#17358`)
 *      MUST be 100% live in the target environment's Server (zero pre-#17294
 *      replicas) before forward `--apply` runs.
 *   2. Revert `--revert --apply --confirm-before-phase-3` precondition: ONLY
 *      valid before Phase 3 (`#17309`) deploys, and ONLY when rolling back from
 *      Phase 1/1b (`#17294` + `#17358`) to a pre-#17294 Server (after stopping
 *      1b writers so no new `'pi-sdk'` rows are written during the revert pass).
 *   3. NEVER add this script to shared `aws-server-post-migration-steps.json`.
 *   4. Production execution (both forward `--apply` and `--revert --apply`) goes
 *      through the NotZZ launchers with release-owner approval and must pass
 *      `--sleep-ms` (e.g. `--sleep-ms 20`).
 *
 * Usage:
 *   # Forward (pi -> pi-sdk):
 *   DATABASE_URL=... pnpm --filter @botiverse/raft-server db:backfill-pi-to-pi-sdk -- [--dry-run]
 *   DATABASE_URL=... pnpm --filter @botiverse/raft-server db:backfill-pi-to-pi-sdk -- --apply \
 *     [--batch 500] [--sleep-ms 20] [--start-after <uuid>] [--max-batches N] [--progress-every N]
 *   DATABASE_URL=... pnpm --filter @botiverse/raft-server db:backfill-pi-to-pi-sdk -- --verify
 *
 *   # Pre-Phase-3 rollback (pi-sdk -> pi):
 *   DATABASE_URL=... pnpm --filter @botiverse/raft-server db:backfill-pi-to-pi-sdk -- --revert [--dry-run]
 *   DATABASE_URL=... pnpm --filter @botiverse/raft-server db:backfill-pi-to-pi-sdk -- --revert --apply \
 *     --confirm-before-phase-3 [--batch 500] [--sleep-ms 20] [--start-after <uuid>] [--max-batches N]
 *   DATABASE_URL=... pnpm --filter @botiverse/raft-server db:backfill-pi-to-pi-sdk -- --revert --verify
 */
import "dotenv/config";
import { setTimeout as sleep } from "node:timers/promises";
import { pathToFileURL } from "node:url";
import pg from "pg";

/** The subset of pg.Client / PGlite this script uses. */
export interface Queryable {
  query<T>(text: string, params?: unknown[]): Promise<{ rows: T[] }>;
}

export type Direction = "forward" | "revert";

export const REVERT_PRE_PHASE_3_REFUSAL =
  "--revert --apply requires --confirm-before-phase-3. "
  + "--revert is ONLY valid before Phase 3 (botiverse/slock#17309) deploys: "
  + "after Phase 3, runtime = 'pi' identifies the external pi CLI, and reverting would "
  + "turn every legacy Pi SDK agent into an external CLI agent. "
  + "Phase 3 deletes --revert in the same PR that changes the meaning of 'pi'.";

interface DirectionSpec {
  readonly direction: Direction;
  readonly from: "pi" | "pi-sdk";
  readonly to: "pi-sdk" | "pi";
  readonly tagPrefix: string;
  readonly runtimeMatch: string;
  readonly configRuntimeMatch: string;
  readonly matchPredicate: string;
  readonly toSqlLiteral: string;
  readonly toJsonbLiteral: string;
  readonly verificationQueries: Readonly<Record<string, string>>;
}

const FORWARD_RUNTIME_IS_PI = `a.runtime = 'pi'`;
const FORWARD_CONFIG_IS_PI = `(jsonb_typeof(a.runtime_config) = 'object' AND a.runtime_config ->> 'runtime' = 'pi')`;

const REVERT_RUNTIME_IS_PI_SDK = `a.runtime = 'pi-sdk'`;
const REVERT_CONFIG_IS_PI_SDK = `(jsonb_typeof(a.runtime_config) = 'object' AND a.runtime_config ->> 'runtime' = 'pi-sdk')`;

export const VERIFICATION_QUERIES: Readonly<Record<string, string>> = {
  "(a) no agents row has runtime = 'pi'":
    `SELECT count(*)::int AS n FROM agents AS a WHERE ${FORWARD_RUNTIME_IS_PI}`,
  "(b) no agents row has runtime_config->>'runtime' = 'pi'":
    `SELECT count(*)::int AS n FROM agents AS a WHERE ${FORWARD_CONFIG_IS_PI}`,
  "(c) no in-flight hosted migration revert snapshot has runtime = 'pi'":
    `SELECT count(*)::int AS n FROM agent_migration_hosted_targets AS t WHERE jsonb_typeof(t.runtime_snapshot) = 'object' AND t.runtime_snapshot ->> 'runtime' = 'pi'`,
};

export const REVERT_VERIFICATION_QUERIES: Readonly<Record<string, string>> = {
  "(a) no agents row has runtime = 'pi-sdk'":
    `SELECT count(*)::int AS n FROM agents AS a WHERE ${REVERT_RUNTIME_IS_PI_SDK}`,
  "(b) no agents row has runtime_config->>'runtime' = 'pi-sdk'":
    `SELECT count(*)::int AS n FROM agents AS a WHERE ${REVERT_CONFIG_IS_PI_SDK}`,
  "(c) no in-flight hosted migration revert snapshot has runtime = 'pi-sdk'":
    `SELECT count(*)::int AS n FROM agent_migration_hosted_targets AS t WHERE jsonb_typeof(t.runtime_snapshot) = 'object' AND t.runtime_snapshot ->> 'runtime' = 'pi-sdk'`,
};

const DIRECTION_SPECS: Readonly<Record<Direction, DirectionSpec>> = {
  forward: {
    direction: "forward",
    from: "pi",
    to: "pi-sdk",
    tagPrefix: "PI_TO_PI_SDK",
    runtimeMatch: FORWARD_RUNTIME_IS_PI,
    configRuntimeMatch: FORWARD_CONFIG_IS_PI,
    matchPredicate: `(${FORWARD_RUNTIME_IS_PI} OR ${FORWARD_CONFIG_IS_PI})`,
    toSqlLiteral: `'pi-sdk'`,
    toJsonbLiteral: `'"pi-sdk"'::jsonb`,
    verificationQueries: VERIFICATION_QUERIES,
  },
  revert: {
    direction: "revert",
    from: "pi-sdk",
    to: "pi",
    tagPrefix: "PI_SDK_TO_PI_REVERT",
    runtimeMatch: REVERT_RUNTIME_IS_PI_SDK,
    configRuntimeMatch: REVERT_CONFIG_IS_PI_SDK,
    matchPredicate: `(${REVERT_RUNTIME_IS_PI_SDK} OR ${REVERT_CONFIG_IS_PI_SDK})`,
    toSqlLiteral: `'pi'`,
    toJsonbLiteral: `'"pi"'::jsonb`,
    verificationQueries: REVERT_VERIFICATION_QUERIES,
  },
};

export interface BatchOptions {
  /** Migration direction: 'forward' (pi -> pi-sdk) or 'revert' (pi-sdk -> pi, pre-Phase-3 only). */
  direction: Direction;
  /** Rows per primary-key id slice. */
  batchSize: number;
  /** Pause after every slice (ms). */
  sleepMs: number;
  lockTimeout: string;
  statementTimeout: string;
  maxAttempts: number;
  /** false: dry-run (read-only count); true: apply updates. */
  write: boolean;
  /** Resume point: only ids greater than this. null = from the start. */
  startAfter: string | null;
  /** Stop after this many slices (null = run to the end). */
  maxBatches: number | null;
  /** Log a progress line every this many slices. */
  progressEvery: number;
  /** Polled between slices; true = stop cleanly after the current slice. */
  shouldStop: () => boolean;
  log: (line: string) => void;
}

export const DEFAULT_BATCH_OPTIONS: BatchOptions = {
  direction: "forward",
  batchSize: 500,
  sleepMs: 0,
  lockTimeout: "2s",
  statementTimeout: "30s",
  maxAttempts: 5,
  write: false,
  startAfter: null,
  maxBatches: null,
  progressEvery: 20,
  shouldStop: () => false,
  log: (line) => console.log(line),
};

export interface MigrationCounts {
  /** Total matching rows updated (or, in dry-run, that would be updated). */
  total: number;
  /** Active (deleted_at IS NULL) rows with runtime matching the source runtime. */
  activeRuntime: number;
  /** Soft-deleted (deleted_at IS NOT NULL) rows with runtime matching the source runtime. */
  deletedRuntime: number;
  /** Rows where runtime <> source but runtime_config->>'runtime' = source. */
  configOnly: number;
}

export interface SliceResult {
  /** Highest id in the slice; null when no rows remain after `afterId`. */
  lastId: string | null;
  /** Rows inspected in the slice. */
  scanned: number;
  counts: MigrationCounts;
}

interface RawCountRow {
  total: number;
  active_runtime: number;
  deleted_runtime: number;
  config_only: number;
}

function zeroCounts(): MigrationCounts {
  return {
    total: 0,
    activeRuntime: 0,
    deletedRuntime: 0,
    configOnly: 0,
  };
}

function addCounts(target: MigrationCounts, delta: MigrationCounts): void {
  target.total += delta.total;
  target.activeRuntime += delta.activeRuntime;
  target.deletedRuntime += delta.deletedRuntime;
  target.configOnly += delta.configOnly;
}

function formatCounts(counts: MigrationCounts, spec: DirectionSpec): string {
  const key = spec.from === "pi" ? "pi" : "pi_sdk";
  return `total=${counts.total} active_runtime_${key}=${counts.activeRuntime} deleted_runtime_${key}=${counts.deletedRuntime} config_only_${key}=${counts.configOnly}`;
}

function resumeHint(options: Pick<BatchOptions, "direction" | "write">, lastId: string): string {
  const flags: string[] = [];
  if (options.direction === "revert") flags.push("--revert");
  if (options.write) {
    flags.push("--apply");
    if (options.direction === "revert") flags.push("--confirm-before-phase-3");
  }
  flags.push("--start-after", lastId);
  return flags.join(" ");
}

/**
 * Processes one primary-key id slice in its own transaction: fixes the next
 * `batchSize` rows of `agents` after `afterId`, then either updates matching
 * rows under `ORDER BY id FOR UPDATE` (apply) or counts them without locking
 * (dry-run).
 */
export async function runSlice(
  db: Queryable,
  afterId: string | null,
  options: Pick<BatchOptions, "batchSize" | "lockTimeout" | "statementTimeout" | "write"> & { direction?: Direction },
): Promise<SliceResult> {
  const spec = DIRECTION_SPECS[options.direction ?? "forward"];
  await db.query(options.write ? "BEGIN" : "BEGIN READ ONLY");
  try {
    await db.query(
      `SELECT set_config('lock_timeout', $1, true), set_config('statement_timeout', $2, true), set_config('jit', 'off', true)`,
      [options.lockTimeout, options.statementTimeout],
    );
    const { rows: [bounds] } = await db.query<{ last_id: string | null; scanned: number }>(
      `WITH slice AS (
         SELECT id FROM agents ${afterId === null ? "" : "WHERE id > $2::uuid"} ORDER BY id LIMIT $1
       )
       SELECT (SELECT id::text FROM slice ORDER BY id DESC LIMIT 1) AS last_id, (SELECT count(*) FROM slice)::int AS scanned`,
      afterId === null ? [options.batchSize] : [options.batchSize, afterId],
    );
    const lastId = bounds?.last_id ?? null;
    if (lastId === null) {
      await db.query("COMMIT");
      return { lastId: null, scanned: 0, counts: zeroCounts() };
    }

    const range = afterId === null ? `a.id <= $1::uuid` : `a.id <= $1::uuid AND a.id > $2::uuid`;
    const params = afterId === null ? [lastId] : [lastId, afterId];

    let row: RawCountRow | undefined;
    if (options.write) {
      const result = await db.query<RawCountRow>(
        `WITH locked AS (
           SELECT
             a.id,
             a.deleted_at,
             (${spec.runtimeMatch}) AS had_runtime,
             (${spec.configRuntimeMatch}) AS had_config
           FROM agents AS a
           WHERE ${range} AND ${spec.matchPredicate}
           ORDER BY a.id
           FOR UPDATE
         ),
         updated AS (
           UPDATE agents AS a
           SET
             runtime = CASE WHEN ${spec.runtimeMatch} THEN ${spec.toSqlLiteral} ELSE a.runtime END,
             runtime_config = CASE
               WHEN ${spec.configRuntimeMatch}
               THEN jsonb_set(a.runtime_config, '{runtime}', ${spec.toJsonbLiteral}, false)
               ELSE a.runtime_config
             END,
             config_revision = a.config_revision + 1
           FROM locked
           WHERE a.id = locked.id
           RETURNING
             locked.had_runtime,
             locked.had_config,
             (locked.deleted_at IS NULL) AS is_active
         )
         SELECT
           count(*)::int AS total,
           count(*) FILTER (WHERE had_runtime AND is_active)::int AS active_runtime,
           count(*) FILTER (WHERE had_runtime AND NOT is_active)::int AS deleted_runtime,
           count(*) FILTER (WHERE NOT had_runtime AND had_config)::int AS config_only
         FROM updated`,
        params,
      );
      row = result.rows[0];
    } else {
      const result = await db.query<RawCountRow>(
        `SELECT
           count(*)::int AS total,
           count(*) FILTER (WHERE (${spec.runtimeMatch}) AND a.deleted_at IS NULL)::int AS active_runtime,
           count(*) FILTER (WHERE (${spec.runtimeMatch}) AND a.deleted_at IS NOT NULL)::int AS deleted_runtime,
           count(*) FILTER (WHERE NOT (${spec.runtimeMatch}) AND (${spec.configRuntimeMatch}))::int AS config_only
         FROM agents AS a
         WHERE ${range} AND ${spec.matchPredicate}`,
        params,
      );
      row = result.rows[0];
    }

    await db.query("COMMIT");
    return {
      lastId,
      scanned: bounds?.scanned ?? 0,
      counts: {
        total: row?.total ?? 0,
        activeRuntime: row?.active_runtime ?? 0,
        deletedRuntime: row?.deleted_runtime ?? 0,
        configOnly: row?.config_only ?? 0,
      },
    };
  } catch (error) {
    await db.query("ROLLBACK").catch(() => undefined);
    throw error;
  }
}

function isRetryable(error: unknown): boolean {
  const code = (error as { code?: string } | null)?.code;
  // lock_not_available, query_canceled (statement_timeout), deadlock, serialization
  return code === "55P03" || code === "57014" || code === "40P01" || code === "40001";
}

export interface BackfillResult {
  direction: Direction;
  /** True when the walk reached the end of `agents`. */
  completed: boolean;
  /** Last id processed: pass it as --start-after to resume. null if nothing was processed. */
  lastId: string | null;
  batches: number;
  scanned: number;
  counts: MigrationCounts;
  elapsedMs: number;
}

/**
 * Walks `agents` by primary key in fixed slices from `options.startAfter`,
 * migrating (or, in dry-run, counting) rows for `options.direction`.
 */
export async function runBackfill(
  db: Queryable,
  options: BatchOptions = DEFAULT_BATCH_OPTIONS,
): Promise<BackfillResult> {
  const spec = DIRECTION_SPECS[options.direction];
  const started = Date.now();
  const counts = zeroCounts();
  let afterId = options.startAfter;
  let lastId: string | null = options.startAfter;
  let batches = 0;
  let scanned = 0;
  let slowestMs = 0;
  let slowestOverallMs = 0;
  let completed = false;

  const progress = (suffix: string, slowest: number) => {
    options.log(
      `[${spec.tagPrefix}_BACKFILL_${suffix}] direction=${spec.direction} mode=${options.write ? "apply" : "dry-run"} `
        + `batches=${batches} scanned=${scanned} ${formatCounts(counts, spec)} `
        + `last_id=${lastId ?? "-"} elapsed=${((Date.now() - started) / 1000).toFixed(1)}s slowest_batch_ms=${slowest}`,
    );
  };

  for (;;) {
    if (options.maxBatches !== null && batches >= options.maxBatches) break;
    if (options.shouldStop()) break;

    let result: SliceResult | undefined;
    const batchStarted = Date.now();
    for (let attempt = 1; ; attempt++) {
      try {
        result = await runSlice(db, afterId, options);
        break;
      } catch (error) {
        if (!isRetryable(error) || attempt >= options.maxAttempts) {
          if (lastId !== null) {
            options.log(`[${spec.tagPrefix}_BACKFILL_RESUME] ${resumeHint(options, lastId)}`);
          }
          throw error;
        }
        options.log(
          `[${spec.tagPrefix}_BACKFILL_RETRY] after=${afterId ?? "-"} attempt=${attempt} reason=${(error as Error).message}`,
        );
        await sleep(Math.min(1000 * attempt, 5000));
      }
    }

    if (result.lastId === null) {
      completed = true;
      break;
    }

    slowestMs = Math.max(slowestMs, Date.now() - batchStarted);
    slowestOverallMs = Math.max(slowestOverallMs, slowestMs);
    batches += 1;
    scanned += result.scanned;
    addCounts(counts, result.counts);
    afterId = lastId = result.lastId;

    if (batches % options.progressEvery === 0) {
      progress("PROGRESS", slowestMs);
      slowestMs = 0;
    }

    if (result.scanned < options.batchSize) {
      completed = true;
      break;
    }

    if (options.sleepMs > 0) await sleep(options.sleepMs);
  }

  progress(completed ? "DONE" : "STOPPED", slowestOverallMs);
  if (!completed && lastId !== null) {
    options.log(`[${spec.tagPrefix}_BACKFILL_RESUME] ${resumeHint(options, lastId)}`);
  }

  return {
    direction: spec.direction,
    completed,
    lastId,
    batches,
    scanned,
    counts,
    elapsedMs: Date.now() - started,
  };
}

/**
 * Verification checks:
 * - `forward` (default): every check must count 0 before Phase 3 merges/deploys.
 * - `revert` (pre-Phase-3 rollback): every check must count 0 before rolling back
 *   to a pre-#17294 server.
 */
export async function verify(
  db: Queryable,
  statementTimeout = "5min",
  direction: Direction = "forward",
): Promise<Array<{ check: string; count: number; ok: boolean }>> {
  const spec = DIRECTION_SPECS[direction];
  const results = [];
  await db.query("BEGIN READ ONLY");
  try {
    await db.query(`SELECT set_config('statement_timeout', $1, true)`, [statementTimeout]);
    for (const [check, query] of Object.entries(spec.verificationQueries)) {
      const { rows: [row] } = await db.query<{ n: number }>(query);
      const count = row?.n ?? 0;
      results.push({ check, count, ok: count === 0 });
    }
    await db.query("COMMIT");
  } catch (error) {
    await db.query("ROLLBACK").catch(() => undefined);
    throw error;
  }
  return results;
}

export type Mode = "dry-run" | "apply" | "verify";

export interface CliOptions {
  direction: Direction;
  mode: Mode;
  confirmBeforePhase3: boolean;
  batchSize: number;
  sleepMs: number;
  startAfter: string | null;
  maxBatches: number | null;
  progressEvery: number;
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const STRICT_NON_NEG_INT = /^\d+$/;

function readFlagValue(argv: readonly string[], index: number, flag: string): string {
  const value = argv[index];
  if (value === undefined) throw new Error(`${flag} requires a value`);
  return value;
}

function parseStrictInt(raw: string, errorMessage: string): number {
  if (!STRICT_NON_NEG_INT.test(raw)) throw new Error(errorMessage);
  const parsed = Number(raw);
  if (!Number.isSafeInteger(parsed)) throw new Error(errorMessage);
  return parsed;
}

export function parseArgs(argv: readonly string[]): CliOptions {
  let explicitMode: Mode | null = null;
  const setMode = (next: Mode) => {
    if (explicitMode !== null && explicitMode !== next) {
      throw new Error(`Conflicting mode flags: --${explicitMode} and --${next}`);
    }
    explicitMode = next;
  };

  const options: CliOptions = {
    direction: "forward",
    mode: "dry-run",
    confirmBeforePhase3: false,
    batchSize: DEFAULT_BATCH_OPTIONS.batchSize,
    sleepMs: 0,
    startAfter: null,
    maxBatches: null,
    progressEvery: DEFAULT_BATCH_OPTIONS.progressEvery,
  };

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    if (arg === "--") continue;
    else if (arg === "--revert") options.direction = "revert";
    else if (arg === "--confirm-before-phase-3") options.confirmBeforePhase3 = true;
    else if (arg === "--dry-run") setMode("dry-run");
    else if (arg === "--apply") setMode("apply");
    else if (arg === "--verify") setMode("verify");
    else if (arg === "--batch") {
      options.batchSize = parseStrictInt(readFlagValue(argv, ++i, "--batch"), "--batch must be 1..10000");
    } else if (arg === "--sleep-ms") {
      options.sleepMs = parseStrictInt(readFlagValue(argv, ++i, "--sleep-ms"), "--sleep-ms must be 0..60000");
    } else if (arg === "--start-after") {
      options.startAfter = readFlagValue(argv, ++i, "--start-after");
    } else if (arg === "--max-batches") {
      options.maxBatches = parseStrictInt(readFlagValue(argv, ++i, "--max-batches"), "--max-batches must be a positive integer");
    } else if (arg === "--progress-every") {
      options.progressEvery = parseStrictInt(readFlagValue(argv, ++i, "--progress-every"), "--progress-every must be a positive integer");
    } else {
      throw new Error(`Unknown argument: ${arg}`);
    }
  }

  options.mode = explicitMode ?? "dry-run";

  if (options.confirmBeforePhase3 && options.direction !== "revert") {
    throw new Error("--confirm-before-phase-3 is only valid with --revert");
  }
  if (options.direction === "revert" && options.mode === "apply" && !options.confirmBeforePhase3) {
    throw new Error(REVERT_PRE_PHASE_3_REFUSAL);
  }
  if (options.batchSize < 1 || options.batchSize > 10_000) {
    throw new Error("--batch must be 1..10000");
  }
  if (options.sleepMs < 0 || options.sleepMs > 60_000) {
    throw new Error("--sleep-ms must be 0..60000");
  }
  if (options.startAfter !== null && !UUID.test(options.startAfter)) {
    throw new Error("--start-after must be an agent id (uuid)");
  }
  if (options.maxBatches !== null && options.maxBatches < 1) {
    throw new Error("--max-batches must be a positive integer");
  }
  if (options.progressEvery < 1) {
    throw new Error("--progress-every must be a positive integer");
  }
  return options;
}

function printVerification(
  results: Awaited<ReturnType<typeof verify>>,
  direction: Direction,
): boolean {
  const prefix = DIRECTION_SPECS[direction].tagPrefix;
  for (const result of results) {
    console.log(`[${prefix}_VERIFY_${result.ok ? "OK" : "FAILED"}] ${result.check}: ${result.count}`);
  }
  return results.every((result) => result.ok);
}

async function main(): Promise<void> {
  const options = parseArgs(process.argv.slice(2));
  const spec = DIRECTION_SPECS[options.direction];
  const connectionString = process.env.DATABASE_URL?.trim();
  if (!connectionString) throw new Error("DATABASE_URL is required");

  if (options.direction === "revert") {
    console.log(
      `[${spec.tagPrefix}_NOTICE] Pre-Phase-3 rollback mode ('pi-sdk' -> 'pi'). `
        + `ONLY valid before Phase 3 (#17309) deploys; after Phase 3, 'pi' means the external pi CLI.`,
    );
  }

  const client = new pg.Client({ connectionString });
  await client.connect();

  let stopSignal: "SIGINT" | "SIGTERM" | null = null;
  const onSignal = (signal: "SIGINT" | "SIGTERM") => {
    stopSignal = signal;
    console.log(
      `[${spec.tagPrefix}_BACKFILL_STOPPING] ${signal}: stopping after the current batch (send again to abort now)`,
    );
  };
  process.once("SIGINT", () => onSignal("SIGINT"));
  process.once("SIGTERM", () => onSignal("SIGTERM"));

  try {
    if (options.mode === "verify") {
      if (!printVerification(await verify(client, undefined, options.direction), options.direction)) {
        process.exitCode = 1;
      }
      return;
    }

    if (options.mode === "apply" && options.sleepMs === 0) {
      console.log(
        `[${spec.tagPrefix}_BACKFILL_WARNING] --sleep-ms 0: no pause between batches (production runs must pass --sleep-ms)`,
      );
    }

    const result = await runBackfill(client, {
      ...DEFAULT_BATCH_OPTIONS,
      direction: options.direction,
      write: options.mode === "apply",
      batchSize: options.batchSize,
      sleepMs: options.sleepMs,
      startAfter: options.startAfter,
      maxBatches: options.maxBatches,
      progressEvery: options.progressEvery,
      shouldStop: () => stopSignal !== null,
    });

    if (options.mode === "dry-run") {
      console.log(
        options.direction === "revert"
          ? "dry-run; pass --revert --apply --confirm-before-phase-3 to write"
          : "dry-run; pass --apply to write",
      );
    }

    if (!result.completed) {
      console.log(`[${spec.tagPrefix}_VERIFY_SKIPPED] pass incomplete; resume with the --start-after above`);
      if (stopSignal === "SIGINT") process.exitCode = 130;
      else if (stopSignal === "SIGTERM") process.exitCode = 143;
      return;
    }

    if (options.mode === "apply" && !printVerification(await verify(client, undefined, options.direction), options.direction)) {
      process.exitCode = 1;
    }
  } finally {
    await client.end();
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((error: unknown) => {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  });
}
