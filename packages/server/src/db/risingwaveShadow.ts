import crypto from "node:crypto";
import { deserialize, serialize } from "node:v8";
import pg from "pg";
import { attachPoolClientErrorHandler } from "./pgPoolErrorHandler";
import { observeStatement, recordStatementError, statementKindFromText } from "./statementMetrics";
import {
  currentRisingWaveReadTarget,
  getRisingWaveAlternateDatabaseUrl,
  type RisingWaveReadTarget,
} from "./risingwaveReadTarget";
import {
  bucketShadowServerCount,
  getActiveShadowQueryMetadata,
  getActiveShadowQueryName,
  runWithShadowQueryMetadata,
  runWithShadowQueryName,
  type ShadowQueryMetadata,
  type ShadowQueryOverride,
  type ShadowServerCountBucket,
  type ShadowSqlShape,
  type ShadowSqlVariant,
} from "./risingwaveShadowContext";
import {
  risingWaveShadowActivityDurationSeconds,
  risingWaveShadowActivityReadsTotal,
  risingWaveShadowReadsTotal,
} from "../metrics";
import { recordTraceEvent } from "../tracing/semanticTrace";
import { peekCachedGlobalFlagEvaluation } from "../services/featureFlagReadCache";

export {
  bucketShadowServerCount,
  getActiveShadowQueryMetadata,
  getActiveShadowQueryName,
  runWithShadowQueryMetadata,
  runWithShadowQueryName,
  type ShadowQueryMetadata,
  type ShadowQueryOverride,
  type ShadowServerCountBucket,
  type ShadowSqlShape,
  type ShadowSqlVariant,
};

/**
 * Temporary read-only RisingWave shadow-read harness (#raft-botiverse-deployment:#411).
 *
 * Collects live request-path parity and latency evidence against the new
 * self-hosted RisingWave cluster without affecting user responses or adding any
 * load to the old RisingWave Cloud cluster.
 *
 * Hard bounds (Tenny #411 b5ccb0aa):
 * - Off by default (`RISINGWAVE_SHADOW_DATABASE_URL` unset or sample rate 0).
 * - At most 1x mirror per primary query (no amplification); sample rate clamped
 *   to [0, 1] in code (`config-rollout-allowlist.json` bounds live config
 *   rollouts strictly to 0.01/0.05/0.10/0.20/0.50/1.0).
 * - Gated by global feature flag `risingwave_shadow_read` (default ON when
 *   missing; kill_switch=true or enabled=false stops all shadow reads without
 *   a deploy; DB read errors fail closed).
 * - Runs asynchronously after the primary query completes (`setImmediate`),
 *   with an isolated copy of the sampled result or just its count above 500 rows.
 * - Isolated shadow pool capped at 2 connections per task (7 prod tasks = 14
 *   max connections; 14 max-autoscale tasks = 28 max connections), bounded
 *   in-flight cap (default 4, max 8), 2s timeout, drop-and-count when full.
 * - Event-loop bounded comparison: hashes at most 500 rows (order-independent
 *   when query has no top-level ORDER BY); >500 rows compares counts only.
 * - Mismatch diagnostics permit UUID keys and Activity sequence metadata only.
 *
 * Temporary: delete this file and its hook in risingwave.ts once #411 cutover
 * stabilizes.
 */

export const MAX_SHADOW_SAMPLE_RATE = 1;
export const DEFAULT_SHADOW_SAMPLE_RATE = 0;
export const MAX_SHADOW_POOL_MAX = 2;
export const DEFAULT_SHADOW_POOL_MAX = 2;
export const MAX_SHADOW_IN_FLIGHT = 8;
export const DEFAULT_SHADOW_IN_FLIGHT = 4;
export const MAX_SHADOW_TIMEOUT_MS = 2_000;
export const MIN_SHADOW_TIMEOUT_MS = 200;
export const DEFAULT_SHADOW_TIMEOUT_MS = 2_000;
export const SHADOW_MAX_HASH_ROWS = 500;
export const MAX_SHADOW_SETTLE_PENDING = 64;
export const MAX_SHADOW_SETTLE_IN_FLIGHT = 2;
export const MIN_SHADOW_SETTLE_DELAY_MS = 200;
export const MAX_SHADOW_SETTLE_DELAY_MS = 5_000;
export const DEFAULT_SHADOW_SETTLE_DELAY_MS = 2_000;
export const SHADOW_SETTLE_LADDER_MS = [2_000, 10_000, 30_000, 60_000, 120_000] as const;
export const ACTIVITY_DIFF_MAX_ROWS = 12;

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const RW_RELATION_RE = /\bFROM\s+(?:[a-z_][a-z0-9_]*\.)?"?(rw_[a-z0-9_]+)"?/i;
const INBOX_FILTER_VALUES = new Set(["all", "unread", "mentions", "unread_mentions"]);
const SHADOW_SQL_SHAPE_VALUES: ReadonlySet<ShadowSqlShape> = new Set(["2arm", "3arm", "4arm", "5arm"]);
const SHADOW_SQL_VARIANT_VALUES: ReadonlySet<ShadowSqlVariant> = new Set(["inline", "narrow", "fallback"]);
const SHADOW_READ_TARGET_VALUES: ReadonlySet<RisingWaveReadTarget> = new Set(["env", "alternate"]);

export type ShadowReadOutcome =
  | "match"
  | "row_count_mismatch"
  | "digest_mismatch"
  | "missing_relation"
  | "timeout"
  | "error"
  | "dropped_in_flight";

export type ShadowSettleOutcome =
  | "match"
  | "row_count_mismatch"
  | "digest_mismatch"
  | "timeout"
  | "error"
  | "dropped_in_flight"
  | "skipped";

export type ShadowComparisonMode = "ordered" | "order_independent" | "count_only" | "skipped";

export interface RisingWaveShadowConfig {
  databaseUrl: string;
  sampleRate: number;
  poolMax: number;
  maxInFlight: number;
  timeoutMs: number;
  sameTargetTest: boolean;
  settleRecheckEnabled: boolean;
  settleDelayMs: number;
}

export interface ShadowReadEventAttrs {
  query_name: string;
  primary_duration_ms: number;
  shadow_acquire_wait_ms?: number;
  shadow_duration_ms?: number;
  primary_row_count: number;
  shadow_row_count?: number;
  outcome: ShadowReadOutcome;
  comparison_mode: ShadowComparisonMode;
  sql_shape?: ShadowSqlShape;
  server_count?: number;
  primary_sql_variant?: ShadowSqlVariant;
  shadow_sql_variant?: ShadowSqlVariant;
  shadow_correlation_id?: string;
  filter?: string;
  receiver_id?: string;
  same_target_test?: boolean;
  order_only_diff?: boolean;
  diff_columns?: string[];
  seq_delta?: number;
  activity_diff_rows?: string;
  activity_diff_truncated?: boolean;
  activity_diff_ambiguous?: boolean;
}

export interface ShadowReadSettleEventAttrs {
  query_name: string;
  initial_outcome: "digest_mismatch" | "row_count_mismatch";
  settle_outcome: ShadowSettleOutcome;
  settle_delay_ms?: number;
  settle_attempt?: number;
  settle_tier_ms?: number;
  settle_final?: boolean;
  settle_correlation_id?: string;
  settle_skip_reason?: string;
  comparison_mode?: ShadowComparisonMode;
  primary_row_count?: number;
  shadow_row_count?: number;
  sql_shape?: ShadowSqlShape;
  server_count?: number;
  primary_sql_variant?: ShadowSqlVariant;
  shadow_sql_variant?: ShadowSqlVariant;
  shadow_correlation_id?: string;
  filter?: string;
  receiver_id?: string;
  same_target_test?: boolean;
  order_only_diff?: boolean;
  diff_columns?: string[];
  seq_delta?: number;
  primary_max_read_seq?: string;
  shadow_max_read_seq?: string;
  primary_max_msg_seq?: string;
  shadow_max_msg_seq?: string;
  activity_diff_rows?: string;
  activity_diff_truncated?: boolean;
  activity_diff_ambiguous?: boolean;
}

export interface ShadowReadDependencies {
  env?: NodeJS.ProcessEnv;
  random?: () => number;
  getPool?: (cfg: RisingWaveShadowConfig) => pg.Pool;
  getPrimarySettlePool?: (cfg: RisingWaveShadowConfig) => pg.Pool;
  emitEvent?: (attrs: ShadowReadEventAttrs) => void;
  emitSettleEvent?: (attrs: ShadowReadSettleEventAttrs) => void;
  schedule?: (fn: () => void) => void;
  sleep?: (ms: number) => Promise<void>;
  /** Optional override for the instant global kill-switch feature flag check. */
  isFlagEnabled?: () => boolean | Promise<boolean>;
  /** Optional bounded query-shape metadata override (defaults to AsyncLocalStorage context). */
  queryMetadata?: ShadowQueryMetadata;
}

let shadowFlagOverrideForTests: boolean | null = null;
let resolvedShadowFlagKey: string | null = null;

/** Tests only: force the global `risingwave_shadow_read` kill switch; null restores default behavior. */
export function __setRisingWaveShadowReadEnabledForTests(value: boolean | null): void {
  shadowFlagOverrideForTests = value;
}

/**
 * Synchronous read of the cached global `risingwave_shadow_read` flag answer.
 * Returns `false` when known off so the hot path skips sampling and row hashing;
 * returns `null` on cache miss so the async callback refreshes it once.
 */
function peekRisingWaveShadowReadFlagEnabled(): boolean | null {
  if (shadowFlagOverrideForTests !== null) return shadowFlagOverrideForTests;
  if (process.env.NODE_ENV === "test") return true;
  if (resolvedShadowFlagKey === null) return null;
  const cached = peekCachedGlobalFlagEvaluation(resolvedShadowFlagKey);
  return cached ? cached.enabled : null;
}

/**
 * Instant global kill-switch check (`risingwave_shadow_read`), read through
 * `featureFlagReadCache` (30 s TTL, invalidated immediately on FFA writes).
 * Missing row defaults ON (`true`) so existing shadow reads continue without
 * seeding a row; `kill_switch=true`, `enabled=false`, `default_enabled=false`,
 * or any DB read error returns `false` (fails closed).
 */
export async function isRisingWaveShadowReadFlagEnabled(): Promise<boolean> {
  if (shadowFlagOverrideForTests !== null) return shadowFlagOverrideForTests;
  if (process.env.NODE_ENV === "test") return true;
  try {
    const [{ RISINGWAVE_SHADOW_READ_FEATURE_FLAG_KEY, evaluateGlobalFeatureFlag }, { cachedGlobalFlagEvaluation }] =
      await Promise.all([
        import("../services/featureFlagService"),
        import("../services/featureFlagReadCache"),
      ]);
    resolvedShadowFlagKey = RISINGWAVE_SHADOW_READ_FEATURE_FLAG_KEY;
    const answer = await cachedGlobalFlagEvaluation(RISINGWAVE_SHADOW_READ_FEATURE_FLAG_KEY, async () => {
      const evaluation = await evaluateGlobalFeatureFlag(RISINGWAVE_SHADOW_READ_FEATURE_FLAG_KEY);
      return {
        enabled: evaluation.reason === "missing_flag" ? true : evaluation.enabled,
        variant: evaluation.variant ?? null,
      };
    });
    return answer.enabled;
  } catch {
    return false;
  }
}

function parseClampedFloat(raw: string | undefined, min: number, max: number, fallback: number): number {
  if (!raw?.trim()) return fallback;
  const parsed = Number(raw.trim());
  if (!Number.isFinite(parsed)) return fallback;
  return Math.min(Math.max(parsed, min), max);
}

function parseClampedInt(raw: string | undefined, min: number, max: number, fallback: number): number {
  if (!raw?.trim()) return fallback;
  const parsed = Number(raw.trim());
  if (!Number.isFinite(parsed)) return fallback;
  return Math.min(Math.max(Math.trunc(parsed), min), max);
}

function parseBoolFlag(raw: string | undefined): boolean {
  const normalized = raw?.trim().toLowerCase();
  return normalized === "1" || normalized === "true";
}

export function getRisingWaveShadowConfig(env: NodeJS.ProcessEnv = process.env): RisingWaveShadowConfig | null {
  const databaseUrl = env.RISINGWAVE_SHADOW_DATABASE_URL?.trim();
  if (!databaseUrl) return null;
  const primaryUrl = env.RISINGWAVE_DATABASE_URL?.trim();
  const sameTargetTest = Boolean(primaryUrl && primaryUrl === databaseUrl);
  if (sameTargetTest) {
    const isStaging = env.DEPLOYMENT_ENV?.trim() === "staging";
    const allowSameTarget = env.RISINGWAVE_SHADOW_ALLOW_SAME_URL_STAGING?.trim() === "1";
    if (!isStaging || !allowSameTarget) return null;
  }

  const sampleRate = parseClampedFloat(
    env.RISINGWAVE_SHADOW_SAMPLE_RATE,
    0,
    MAX_SHADOW_SAMPLE_RATE,
    DEFAULT_SHADOW_SAMPLE_RATE,
  );
  if (sampleRate <= 0) return null;

  return {
    databaseUrl,
    sampleRate,
    poolMax: parseClampedInt(env.RISINGWAVE_SHADOW_POOL_MAX, 1, MAX_SHADOW_POOL_MAX, DEFAULT_SHADOW_POOL_MAX),
    maxInFlight: parseClampedInt(
      env.RISINGWAVE_SHADOW_MAX_IN_FLIGHT,
      1,
      MAX_SHADOW_IN_FLIGHT,
      DEFAULT_SHADOW_IN_FLIGHT,
    ),
    timeoutMs: parseClampedInt(
      env.RISINGWAVE_SHADOW_TIMEOUT_MS,
      MIN_SHADOW_TIMEOUT_MS,
      MAX_SHADOW_TIMEOUT_MS,
      DEFAULT_SHADOW_TIMEOUT_MS,
    ),
    sameTargetTest,
    // Dedicated off switch defaulting false so enabling settle re-checks in
    // production (which adds bounded primary reads on mismatch) is a separate step.
    settleRecheckEnabled: parseBoolFlag(env.RISINGWAVE_SHADOW_SETTLE_RECHECK_ENABLED),
    settleDelayMs: parseClampedInt(
      env.RISINGWAVE_SHADOW_SETTLE_DELAY_MS,
      MIN_SHADOW_SETTLE_DELAY_MS,
      MAX_SHADOW_SETTLE_DELAY_MS,
      DEFAULT_SHADOW_SETTLE_DELAY_MS,
    ),
  };
}

/**
 * Detect whether a SELECT/WITH query has a top-level ORDER BY outside
 * parentheses, SQL string/identifier literals, and SQL comments (-- / /* *\/).
 */
export function hasTopLevelOrderBy(sql: string): boolean {
  let depth = 0;
  let inSingle = false;
  let inDouble = false;
  let inLineComment = false;
  let blockCommentDepth = 0;
  const topLevelChunks: string[] = [];
  let start = 0;

  for (let i = 0; i < sql.length; i += 1) {
    const ch = sql[i]!;
    const next = sql[i + 1];

    if (inLineComment) {
      if (ch === "\n") {
        inLineComment = false;
        if (depth === 0) start = i + 1;
      }
      continue;
    }
    if (blockCommentDepth > 0) {
      if (ch === "/" && next === "*") {
        blockCommentDepth += 1;
        i += 1;
      } else if (ch === "*" && next === "/") {
        blockCommentDepth -= 1;
        i += 1;
        if (blockCommentDepth === 0 && depth === 0) start = i + 1;
      }
      continue;
    }
    if (inSingle) {
      if (ch === "'" && next === "'") {
        i += 1;
      } else if (ch === "'") {
        inSingle = false;
        if (depth === 0) start = i + 1;
      }
      continue;
    }
    if (inDouble) {
      if (ch === '"' && next === '"') {
        i += 1;
      } else if (ch === '"') {
        inDouble = false;
        if (depth === 0) start = i + 1;
      }
      continue;
    }

    if (ch === "-" && next === "-") {
      if (depth === 0) topLevelChunks.push(sql.slice(start, i));
      inLineComment = true;
      i += 1;
      continue;
    }
    if (ch === "/" && next === "*") {
      if (depth === 0) topLevelChunks.push(sql.slice(start, i));
      blockCommentDepth = 1;
      i += 1;
      continue;
    }
    if (ch === "'") {
      if (depth === 0) topLevelChunks.push(sql.slice(start, i));
      inSingle = true;
      continue;
    }
    if (ch === '"') {
      if (depth === 0) topLevelChunks.push(sql.slice(start, i));
      inDouble = true;
      continue;
    }
    if (ch === "(") {
      if (depth === 0) topLevelChunks.push(sql.slice(start, i));
      depth += 1;
    } else if (ch === ")") {
      if (depth > 0) depth -= 1;
      if (depth === 0) start = i + 1;
    }
  }
  if (depth === 0 && !inSingle && !inDouble && !inLineComment && blockCommentDepth === 0) {
    topLevelChunks.push(sql.slice(start));
  }
  return /\bORDER\s+BY\b/i.test(topLevelChunks.join(" "));
}

function canonicalValue(val: unknown): unknown {
  if (val === null || val === undefined) return null;
  if (val instanceof Date) return val.toISOString();
  if (typeof val === "bigint") return val.toString();
  if (Buffer.isBuffer(val)) return `hex:${val.toString("hex")}`;
  if (Array.isArray(val)) return val.map(canonicalValue);
  if (typeof val === "object") {
    const obj = val as Record<string, unknown>;
    const sorted: Record<string, unknown> = {};
    for (const key of Object.keys(obj).sort()) {
      sorted[key] = canonicalValue(obj[key]);
    }
    return sorted;
  }
  return val;
}

/**
 * The read-model heartbeat columns an Activity read carries
 * (services/readModelHeartbeat.ts, #raft-architecture:#70): each cluster's
 * own CDC position, never equal across clusters, so not compared.
 */
const UNCOMPARED_COLUMNS: ReadonlySet<string> = new Set(["heartbeatLogSeq", "heartbeatMessageSeq", "heartbeatHorizon", "heartbeatSnapshot", "heartbeatAt"]);

/**
 * Recognized sequence/version columns in priority order for `seq_delta`
 * (`shadow_max_seq - primary_max_seq`). Activity diagnostics distinguish per-arm revisions separately.
 */
const MSG_SEQ_COLUMN_PRIORITY: readonly string[] = [
  "latestActivitySeq",
  "latest_activity_seq",
  "activity_seq",
  "latest_seq",
  "latestSeq",
  "max_seq",
  "maxSeq",
  "seq",
];
const READ_SEQ_COLUMN_PRIORITY: readonly string[] = [
  "readSeq",
  "read_seq",
  "maxReadSeq",
  "max_read_seq",
  "materializedLastReadSeq",
  "last_read_seq",
  "lastReadSeq",
  "max_mention_seq",
  "maxMentionSeq",
  "mentionDoneThroughSeq",
  "mention_done_through_seq",
  "readStateVersion",
  "read_state_version",
  "version",
];
const SEQ_COLUMN_PRIORITY: readonly string[] = [
  ...MSG_SEQ_COLUMN_PRIORITY,
  ...READ_SEQ_COLUMN_PRIORITY,
];
const SEQ_COLUMN_SET: ReadonlySet<string> = new Set(SEQ_COLUMN_PRIORITY);
const INTEGER_STRING_RE = /^-?\d+$/;

function parseSeqBigInt(val: unknown): bigint | null {
  if (typeof val === "bigint") return val;
  if (typeof val === "number" && Number.isSafeInteger(val)) return BigInt(val);
  if (typeof val === "string") {
    const trimmed = val.trim();
    if (INTEGER_STRING_RE.test(trimmed)) {
      try {
        return BigInt(trimmed);
      } catch {
        return null;
      }
    }
  }
  return null;
}

function hashTokens(tokens: readonly string[]): string {
  const hash = crypto.createHash("sha256");
  for (const token of tokens) {
    hash.update(`${token.length}:`);
    hash.update(token);
    hash.update(";");
  }
  return hash.digest("hex");
}

interface ColumnDigestEntry {
  readonly multisetDigest: string;
  readonly orderedDigest?: string;
}

function collectColumnDigests(
  rows: readonly Record<string, unknown>[],
  ordered: boolean,
): ReadonlyMap<string, ColumnDigestEntry> {
  const columns = new Set<string>();
  for (const row of rows) {
    for (const key of Object.keys(row)) {
      if (!UNCOMPARED_COLUMNS.has(key)) columns.add(key);
    }
  }
  const digests = new Map<string, ColumnDigestEntry>();
  for (const col of columns) {
    const tokens = new Array<string>(rows.length);
    for (let i = 0; i < rows.length; i += 1) {
      const row = rows[i]!;
      tokens[i] = Object.prototype.hasOwnProperty.call(row, col)
        ? `v:${JSON.stringify(canonicalValue(row[col]))}`
        : "absent";
    }
    const orderedDigest = ordered ? hashTokens(tokens) : undefined;
    tokens.sort();
    const multisetDigest = hashTokens(tokens);
    digests.set(col, orderedDigest !== undefined ? { multisetDigest, orderedDigest } : { multisetDigest });
  }
  return digests;
}

function collectMaxSeqByColumn(rows: readonly Record<string, unknown>[]): ReadonlyMap<string, bigint> {
  const maxByCol = new Map<string, bigint>();
  for (const row of rows) {
    for (const key of Object.keys(row)) {
      if (UNCOMPARED_COLUMNS.has(key) || !SEQ_COLUMN_SET.has(key)) continue;
      const parsed = parseSeqBigInt(row[key]);
      if (parsed === null) continue;
      const prev = maxByCol.get(key);
      if (prev === undefined || parsed > prev) {
        maxByCol.set(key, parsed);
      }
    }
  }
  return maxByCol;
}

function computeSeqDelta(
  primaryMaxSeq: ReadonlyMap<string, bigint>,
  shadowMaxSeq: ReadonlyMap<string, bigint>,
  diffColumns?: readonly string[],
): number | undefined {
  const toSafeNumber = (col: string): number | undefined => {
    const p = primaryMaxSeq.get(col);
    const s = shadowMaxSeq.get(col);
    if (p === undefined || s === undefined) return undefined;
    const diff = s - p;
    if (diff < BigInt(Number.MIN_SAFE_INTEGER) || diff > BigInt(Number.MAX_SAFE_INTEGER)) {
      return undefined;
    }
    return Number(diff);
  };

  if (diffColumns && diffColumns.length > 0) {
    const diffSet = new Set(diffColumns);
    for (const col of SEQ_COLUMN_PRIORITY) {
      if (!diffSet.has(col)) continue;
      const delta = toSafeNumber(col);
      if (delta !== undefined) return delta;
    }
  }

  let firstSharedZero: number | undefined;
  for (const col of SEQ_COLUMN_PRIORITY) {
    const delta = toSafeNumber(col);
    if (delta === undefined) continue;
    if (delta !== 0) return delta;
    if (firstSharedZero === undefined) firstSharedZero = 0;
  }
  return firstSharedZero;
}

function computeDiffColumns(
  primaryDigests: ReadonlyMap<string, ColumnDigestEntry>,
  shadowDigests: ReadonlyMap<string, ColumnDigestEntry>,
  ordered: boolean,
): string[] {
  const allCols = new Set<string>([...primaryDigests.keys(), ...shadowDigests.keys()]);
  const multisetDiff: string[] = [];
  for (const col of allCols) {
    const p = primaryDigests.get(col);
    const s = shadowDigests.get(col);
    if (!p || !s || p.multisetDigest !== s.multisetDigest) {
      multisetDiff.push(col);
    }
  }
  if (multisetDiff.length > 0) {
    multisetDiff.sort();
    return multisetDiff;
  }
  if (!ordered) return [];
  // Fallback for ordered queries when every column's multiset matched yet rows
  // were not order-only equal (e.g. a column's values swapped across rows).
  const orderedDiff: string[] = [];
  for (const col of allCols) {
    const p = primaryDigests.get(col);
    const s = shadowDigests.get(col);
    if (!p || !s || p.orderedDigest !== s.orderedDigest) {
      orderedDiff.push(col);
    }
  }
  orderedDiff.sort();
  return orderedDiff;
}

function hashRow(row: Record<string, unknown>): string {
  const compared = Object.keys(row).some((key) => UNCOMPARED_COLUMNS.has(key))
    ? Object.fromEntries(Object.entries(row).filter(([key]) => !UNCOMPARED_COLUMNS.has(key)))
    : row;
  const normalized = canonicalValue(compared);
  return crypto.createHash("sha256").update(JSON.stringify(normalized)).digest("hex");
}

export interface ShadowComparisonResult {
  outcome: "match" | "row_count_mismatch" | "digest_mismatch";
  mode: ShadowComparisonMode;
  orderOnlyDiff?: boolean;
  diffColumns?: string[];
  seqDelta?: number;
}

type ActivityArmName = "trigger_latest" | "trigger_row" | "read_seq" | "total" | "parent";

const ACTIVITY_ARM_PRIORITY: Readonly<Record<ActivityArmName, number>> = {
  trigger_latest: 0,
  trigger_row: 1,
  read_seq: 2,
  total: 3,
  parent: 4,
};

interface ActivitySnapshotEntry {
  readonly arm: ActivityArmName;
  readonly hash: string;
  readonly server: string | null;
  readonly target: string | null;
  readonly parent: string | null;
  readonly seq: string | null;
  readonly unread: number | null;
  readonly mentionOnly: boolean | null;
}

export interface ActivityProgressSnapshot {
  readonly serverMaxMsgSeq: ReadonlyMap<string, string>;
  readonly parentMaxMsgSeq: ReadonlyMap<string, string>;
  readonly channelLatestSeq: ReadonlyMap<string, string>;
}

function normalizeUuid(v: unknown): string | null {
  return typeof v === "string" && UUID_RE.test(v.trim()) ? v.trim().toLowerCase() : null;
}

function normalizeDecimalSeq(v: unknown): string | null {
  return (typeof v === "string" || typeof v === "bigint" || Number.isSafeInteger(v))
    && /^\d{1,19}$/.test(String(v))
    ? String(v)
    : null;
}

function normalizeUnreadInt(v: unknown): number | null {
  if (typeof v === "number" && Number.isSafeInteger(v)) return v;
  if (typeof v === "string" && /^-?\d{1,10}$/.test(v.trim())) {
    const parsed = Number(v.trim());
    return Number.isSafeInteger(parsed) ? parsed : null;
  }
  return null;
}

// Keep only validated Activity identifiers, integer counts/booleans, and decimal
// sequences across all 5 arms (parent, total, read_seq, trigger_row, trigger_latest).
// read_seq is the per-server read revision from this statement, not an RW commit
// epoch; trigger_latest and trigger_row use different sequence domains.
function activitySnapshot(rows: readonly Record<string, unknown>[], params?: readonly unknown[]) {
  if (rows.length > SHADOW_MAX_HASH_ROWS) return;
  const revisions = new Map<string, string | null>();
  const entries = new Map<string, ActivitySnapshotEntry>();
  for (const row of rows) {
    const { arm, readSeq, unreadCount, mentionOnly } = row;
    if (arm !== "parent" && arm !== "total" && arm !== "read_seq" && arm !== "trigger_row" && arm !== "trigger_latest") continue;
    const trigger = arm === "trigger_row" || arm === "trigger_latest";
    const server = normalizeUuid(trigger ? params?.at(-1) : row.serverId);
    const target = trigger ? normalizeUuid(params?.at(-2)) : null;
    const parent = normalizeUuid(row.parentChannelId);
    const seq = normalizeDecimalSeq(readSeq);
    const unread = normalizeUnreadInt(unreadCount);
    const mention = typeof mentionOnly === "boolean" ? mentionOnly : null;
    if (arm === "read_seq" && server) revisions.set(server, seq);
    // Keep trigger_row key shape stable (`arm:server:target:-`) so parentChannelId
    // mismatches on trigger_row compare under the same key rather than splitting into two keys.
    const keyParent = trigger ? null : parent;
    const key = [arm, server, target, keyParent].map((part) => part ?? "-").join(":");
    // Don't silently collapse ambiguous keys.
    if (entries.has(key)) return "ambiguous" as const;
    entries.set(key, {
      arm,
      hash: hashRow(row),
      server,
      target,
      parent,
      seq,
      unread,
      mentionOnly: mention,
    });
  }
  return { entries, revisions };
}

type ActivitySnapshot = ReturnType<typeof activitySnapshot>;

function differingActivityKeys(primary: Exclude<ActivitySnapshot, undefined | "ambiguous">, shadow: Exclude<ActivitySnapshot, undefined | "ambiguous">): string[] {
  return [...new Set([...primary.entries.keys(), ...shadow.entries.keys()])]
    .filter((key) => primary.entries.get(key)?.hash !== shadow.entries.get(key)?.hash)
    .sort((a, b) => {
      const armA = (primary.entries.get(a) ?? shadow.entries.get(a))?.arm;
      const armB = (primary.entries.get(b) ?? shadow.entries.get(b))?.arm;
      const prioDiff = (armA ? ACTIVITY_ARM_PRIORITY[armA] : 9) - (armB ? ACTIVITY_ARM_PRIORITY[armB] : 9);
      return prioDiff !== 0 ? prioDiff : a.localeCompare(b);
    });
}

function activityDiff(
  primary: ActivitySnapshot,
  shadow: ActivitySnapshot,
  primaryProgress?: ActivityProgressSnapshot,
  shadowProgress?: ActivityProgressSnapshot,
) {
  if (primary === "ambiguous" || shadow === "ambiguous") return { activity_diff_ambiguous: true };
  if (!primary || !shadow) return {};
  const keys = differingActivityKeys(primary, shadow);
  // Prioritize trigger_latest, trigger_row, read_seq, and total ahead of parent rows
  // so trigger targets and server totals are never pushed out by parent-channel diffs.
  // Compact JSON in a scalar log attribute; null means missing, never zero.
  const rows = keys.slice(0, ACTIVITY_DIFF_MAX_ROWS).map((key) => {
    const p = primary.entries.get(key);
    const s = shadow.entries.get(key);
    const arm = (p ?? s)?.arm;
    const server = p?.server ?? s?.server ?? null;
    const target = p?.target ?? s?.target ?? null;
    const parent = p?.parent ?? s?.parent ?? null;
    const hasUnread = (p?.unread !== null && p?.unread !== undefined) || (s?.unread !== null && s?.unread !== undefined);
    const hasMentionOnly =
      (p?.mentionOnly !== null && p?.mentionOnly !== undefined)
      || (s?.mentionOnly !== null && s?.mentionOnly !== undefined);
    const hasTriggerParent = arm === "trigger_row" && Boolean(p?.parent || s?.parent);
    const pServerMax = server && primaryProgress ? primaryProgress.serverMaxMsgSeq.get(server) ?? null : undefined;
    const sServerMax = server && shadowProgress ? shadowProgress.serverMaxMsgSeq.get(server) ?? null : undefined;
    const parentKey = server && parent ? `${server}:${parent}` : null;
    const pParentMax =
      arm === "parent" && parentKey && primaryProgress ? primaryProgress.parentMaxMsgSeq.get(parentKey) ?? null : undefined;
    const sParentMax =
      arm === "parent" && parentKey && shadowProgress ? shadowProgress.parentMaxMsgSeq.get(parentKey) ?? null : undefined;
    const channelId = target ?? parent;
    const pChanLatest =
      channelId && primaryProgress ? primaryProgress.channelLatestSeq.get(channelId) ?? null : undefined;
    const sChanLatest =
      channelId && shadowProgress ? shadowProgress.channelLatestSeq.get(channelId) ?? null : undefined;
    return {
      key,
      side: p && s ? "both" : p ? "primary" : "shadow",
      primary_revision: server ? primary.revisions.get(server) ?? null : null,
      shadow_revision: server ? shadow.revisions.get(server) ?? null : null,
      primary_seq: p?.seq ?? null,
      shadow_seq: s?.seq ?? null,
      ...(hasUnread ? { primary_unread: p?.unread ?? null, shadow_unread: s?.unread ?? null } : {}),
      ...(hasMentionOnly
        ? { primary_mention_only: p?.mentionOnly ?? null, shadow_mention_only: s?.mentionOnly ?? null }
        : {}),
      ...(hasTriggerParent ? { primary_parent: p?.parent ?? null, shadow_parent: s?.parent ?? null } : {}),
      ...(pServerMax !== undefined || sServerMax !== undefined
        ? { primary_server_max_msg_seq: pServerMax ?? null, shadow_server_max_msg_seq: sServerMax ?? null }
        : {}),
      ...(pParentMax !== undefined || sParentMax !== undefined
        ? { primary_parent_max_msg_seq: pParentMax ?? null, shadow_parent_max_msg_seq: sParentMax ?? null }
        : {}),
      ...(pChanLatest !== undefined || sChanLatest !== undefined
        ? { primary_channel_max_msg_seq: pChanLatest ?? null, shadow_channel_max_msg_seq: sChanLatest ?? null }
        : {}),
    };
  });
  return { activity_diff_rows: JSON.stringify(rows), activity_diff_truncated: keys.length > rows.length };
}

export function buildActivityProgressQuery(
  primary: ActivitySnapshot,
  shadow: ActivitySnapshot,
  params?: readonly unknown[],
): { sql: string; values: string[] } | null {
  if (!primary || !shadow || primary === "ambiguous" || shadow === "ambiguous") return null;
  const userId = normalizeUuid(params?.[0]);
  if (!userId) return null;
  const keys = differingActivityKeys(primary, shadow).slice(0, ACTIVITY_DIFF_MAX_ROWS);
  if (keys.length === 0) return null;

  const serverSet = new Set<string>();
  const parentSet = new Set<string>();
  const channelSet = new Set<string>();
  for (const key of keys) {
    const entry = primary.entries.get(key) ?? shadow.entries.get(key);
    if (!entry) continue;
    const p = primary.entries.get(key);
    const s = shadow.entries.get(key);
    if (p?.server) serverSet.add(p.server);
    if (s?.server) serverSet.add(s.server);
    if (p?.parent) {
      if (entry.arm === "parent") parentSet.add(p.parent);
      channelSet.add(p.parent);
    }
    if (s?.parent) {
      if (entry.arm === "parent") parentSet.add(s.parent);
      channelSet.add(s.parent);
    }
    if (p?.target) channelSet.add(p.target);
    if (s?.target) channelSet.add(s.target);
  }

  const values: string[] = [];
  const bind = (val: string): string => {
    values.push(val);
    return `$${values.length}`;
  };
  let userPlaceholder: string | null = null;
  const getUserPlaceholder = (): string => {
    if (!userPlaceholder) userPlaceholder = bind(userId);
    return userPlaceholder;
  };

  const arms: string[] = [];
  if (serverSet.size > 0) {
    const u = getUserPlaceholder();
    const srvPlaceholders = [...serverSet].sort().map(bind).join(", ");
    arms.push(
      `SELECT 'server_msg' AS "progressKind", i.server_id AS "scopeId", CAST(NULL AS VARCHAR) AS "subScopeId", CAST(MAX(i.latest_activity_seq) AS BIGINT) AS "maxSeq" FROM rw_inbox_serving_v9 i WHERE i.receiver_type = 'user' AND i.receiver_id = ${u} AND i.server_id IN (${srvPlaceholders}) AND (i.kind IN ('thread', 'task') OR i.channel_type IN ('channel', 'private', 'joint', 'dm')) GROUP BY i.server_id`,
    );
  }
  if (parentSet.size > 0) {
    const u = getUserPlaceholder();
    const parPlaceholders = [...parentSet].sort().map(bind).join(", ");
    arms.push(
      `SELECT 'parent_msg' AS "progressKind", i.server_id AS "scopeId", i.parent_channel_id AS "subScopeId", CAST(MAX(i.latest_activity_seq) AS BIGINT) AS "maxSeq" FROM rw_inbox_serving_v9 i WHERE i.receiver_type = 'user' AND i.receiver_id = ${u} AND i.parent_channel_id IN (${parPlaceholders}) AND i.kind IN ('thread', 'task') GROUP BY i.server_id, i.parent_channel_id`,
    );
  }
  if (channelSet.size > 0) {
    const chPlaceholders = [...channelSet].sort().map(bind).join(", ");
    arms.push(
      `SELECT 'channel_latest' AS "progressKind", tl.target_id AS "scopeId", CAST(NULL AS VARCHAR) AS "subScopeId", CAST(tl.latest_seq AS BIGINT) AS "maxSeq" FROM rw_target_latest_v4 tl WHERE tl.target_id IN (${chPlaceholders})`,
    );
  }
  if (arms.length === 0) return null;
  return { sql: arms.join(" UNION ALL "), values };
}

function parseActivityProgressRows(rows: readonly Record<string, unknown>[]): ActivityProgressSnapshot {
  const serverMaxMsgSeq = new Map<string, string>();
  const parentMaxMsgSeq = new Map<string, string>();
  const channelLatestSeq = new Map<string, string>();
  for (const row of rows) {
    const kind = row.progressKind;
    const scopeId = normalizeUuid(row.scopeId);
    const seq = normalizeDecimalSeq(row.maxSeq);
    if (!scopeId || !seq) continue;
    if (kind === "server_msg") {
      serverMaxMsgSeq.set(scopeId, seq);
    } else if (kind === "parent_msg") {
      const subId = normalizeUuid(row.subScopeId);
      if (subId) parentMaxMsgSeq.set(`${scopeId}:${subId}`, seq);
    } else if (kind === "channel_latest") {
      channelLatestSeq.set(scopeId, seq);
    }
  }
  return { serverMaxMsgSeq, parentMaxMsgSeq, channelLatestSeq };
}

function maxDecimalSeqString(values: Iterable<string | null | undefined>): string | undefined {
  let maxVal: bigint | null = null;
  for (const raw of values) {
    if (!raw || !/^\d{1,19}$/.test(raw)) continue;
    const parsed = BigInt(raw);
    if (maxVal === null || parsed > maxVal) maxVal = parsed;
  }
  return maxVal !== null ? maxVal.toString() : undefined;
}

function firstMaxSeqFromPriority(
  maxByCol: ReadonlyMap<string, bigint>,
  priority: readonly string[],
): string | undefined {
  for (const col of priority) {
    const v = maxByCol.get(col);
    if (v !== undefined && v >= 0n) return v.toString();
  }
  return undefined;
}

function collectSettleProgressSummary(
  primaryRows: readonly Record<string, unknown>[],
  shadowRows: readonly Record<string, unknown>[],
  isActivity: boolean,
  primaryProgress?: ActivityProgressSnapshot,
  shadowProgress?: ActivityProgressSnapshot,
): {
  primary_max_read_seq?: string;
  shadow_max_read_seq?: string;
  primary_max_msg_seq?: string;
  shadow_max_msg_seq?: string;
} {
  if (isActivity) {
    const extractActRead = (rows: readonly Record<string, unknown>[]) =>
      maxDecimalSeqString(
        rows
          .filter((r) => r.arm === "read_seq" || r.arm === "trigger_row")
          .map((r) => normalizeDecimalSeq(r.readSeq)),
      );
    const extractActMsg = (rows: readonly Record<string, unknown>[], prog?: ActivityProgressSnapshot) =>
      maxDecimalSeqString([
        ...rows.filter((r) => r.arm === "trigger_latest").map((r) => normalizeDecimalSeq(r.readSeq)),
        ...(prog ? prog.serverMaxMsgSeq.values() : []),
        ...(prog ? prog.parentMaxMsgSeq.values() : []),
        ...(prog ? prog.channelLatestSeq.values() : []),
      ]);
    const pRead = extractActRead(primaryRows);
    const sRead = extractActRead(shadowRows);
    const pMsg = extractActMsg(primaryRows, primaryProgress);
    const sMsg = extractActMsg(shadowRows, shadowProgress);
    return {
      ...(pRead !== undefined ? { primary_max_read_seq: pRead } : {}),
      ...(sRead !== undefined ? { shadow_max_read_seq: sRead } : {}),
      ...(pMsg !== undefined ? { primary_max_msg_seq: pMsg } : {}),
      ...(sMsg !== undefined ? { shadow_max_msg_seq: sMsg } : {}),
    };
  }
  const pCols = collectMaxSeqByColumn(primaryRows);
  const sCols = collectMaxSeqByColumn(shadowRows);
  const pRead = firstMaxSeqFromPriority(pCols, READ_SEQ_COLUMN_PRIORITY);
  const sRead = firstMaxSeqFromPriority(sCols, READ_SEQ_COLUMN_PRIORITY);
  const pMsg = firstMaxSeqFromPriority(pCols, MSG_SEQ_COLUMN_PRIORITY);
  const sMsg = firstMaxSeqFromPriority(sCols, MSG_SEQ_COLUMN_PRIORITY);
  return {
    ...(pRead !== undefined ? { primary_max_read_seq: pRead } : {}),
    ...(sRead !== undefined ? { shadow_max_read_seq: sRead } : {}),
    ...(pMsg !== undefined ? { primary_max_msg_seq: pMsg } : {}),
    ...(sMsg !== undefined ? { shadow_max_msg_seq: sMsg } : {}),
  };
}

function compareCounts(primary: number, shadow: number): ShadowComparisonResult {
  return { outcome: primary === shadow ? "match" : "row_count_mismatch", mode: "count_only" };
}

export function compareShadowRows(
  primaryRows: readonly Record<string, unknown>[],
  shadowRows: readonly Record<string, unknown>[],
  ordered: boolean,
): ShadowComparisonResult {
  if (primaryRows.length > SHADOW_MAX_HASH_ROWS || shadowRows.length > SHADOW_MAX_HASH_ROWS) {
    return compareCounts(primaryRows.length, shadowRows.length);
  }
  const mode: ShadowComparisonMode = ordered ? "ordered" : "order_independent";
  if (primaryRows.length !== shadowRows.length) {
    const seqDelta = computeSeqDelta(collectMaxSeqByColumn(primaryRows), collectMaxSeqByColumn(shadowRows));
    return {
      outcome: "row_count_mismatch",
      mode,
      ...(seqDelta !== undefined ? { seqDelta } : {}),
    };
  }
  const primaryHashes = primaryRows.map(hashRow);
  const shadowHashes = shadowRows.map(hashRow);
  if (!ordered) {
    primaryHashes.sort();
    shadowHashes.sort();
  }
  if (primaryHashes.every((hash, idx) => hash === shadowHashes[idx])) {
    return { outcome: "match", mode };
  }

  // The common match path needs neither column digests nor sequence diagnostics.
  let orderOnlyDiff: boolean | undefined;
  if (ordered) {
    primaryHashes.sort();
    shadowHashes.sort();
    orderOnlyDiff = primaryHashes.every((hash, idx) => hash === shadowHashes[idx]);
  }
  const diffColumns = orderOnlyDiff
    ? []
    : computeDiffColumns(collectColumnDigests(primaryRows, ordered), collectColumnDigests(shadowRows, ordered), ordered);
  const seqDelta = computeSeqDelta(collectMaxSeqByColumn(primaryRows), collectMaxSeqByColumn(shadowRows), diffColumns);
  return {
    outcome: "digest_mismatch",
    mode,
    ...(orderOnlyDiff !== undefined ? { orderOnlyDiff } : {}),
    ...(diffColumns.length > 0 ? { diffColumns } : {}),
    ...(seqDelta !== undefined ? { seqDelta } : {}),
  };
}

/**
 * Extract an allowlisted inbox filter enum ("all" | "unread" | "mentions" |
 * "unread_mentions") from bound parameters when the SQL checks `$N::text = 'all'`.
 * Never emits arbitrary strings or user content.
 */
export function extractInboxFilterFromParams(
  queryText: string,
  values?: readonly unknown[],
): string | undefined {
  if (!values || values.length === 0) return undefined;
  const paramMatch = queryText.match(/\$(\d+)::text\s*=\s*'all'/i);
  if (paramMatch) {
    const idx = Number(paramMatch[1]) - 1;
    const candidate = values[idx];
    if (typeof candidate === "string" && INBOX_FILTER_VALUES.has(candidate)) {
      return candidate;
    }
  }
  return undefined;
}

export function inferShadowQueryName(queryText: string, explicitQueryName?: string): string {
  if (explicitQueryName) return explicitQueryName;
  const match = queryText.match(RW_RELATION_RE);
  return match?.[1]?.toLowerCase() ?? "risingwave_unknown";
}

/**
 * Extract only a validated UUID receiver_id from bound query parameters when
 * the SQL filters on receiver_id / user_id / agent_id. Never reads row content.
 */
export function extractReceiverIdFromParams(queryText: string, values?: readonly unknown[]): string | undefined {
  if (!values || values.length === 0) return undefined;
  const paramMatch = queryText.match(/\b(?:receiver_id|user_id|agent_id)\s*=\s*\$(\d+)/i);
  if (paramMatch) {
    const idx = Number(paramMatch[1]) - 1;
    const candidate = values[idx];
    if (typeof candidate === "string" && UUID_RE.test(candidate)) {
      return candidate.toLowerCase();
    }
  }
  return undefined;
}

function isMissingRelationShadowError(error: unknown): boolean {
  const code = (error as { code?: unknown } | null)?.code;
  const msg = error instanceof Error ? error.message : String(error);
  return (
    code === "42P01"
    || code === "42704"
    || /table or source not found|relation .+ does not exist/i.test(msg)
  );
}

function isTimeoutShadowError(error: unknown): boolean {
  const code = (error as { code?: unknown } | null)?.code;
  const msg = error instanceof Error ? error.message : String(error);
  return (
    code === "57014"
    || /statement timeout|query read timeout|timeout exceeded when trying to connect/i.test(msg)
  );
}

let _shadowPool: pg.Pool | null = null;
let _shadowPoolKey: string | null = null;
let _primarySettlePool: pg.Pool | null = null;
let _primarySettlePoolKey: string | null = null;
let _shadowInFlight = 0;
let _shadowSettlePending = 0;
let _shadowSettleSqlInFlight = 0;
const _shadowSettleSqlWaiters: Array<() => void> = [];

function acquireSettleSqlSlot(): Promise<void> {
  if (_shadowSettleSqlInFlight < MAX_SHADOW_SETTLE_IN_FLIGHT) {
    _shadowSettleSqlInFlight += 1;
    return Promise.resolve();
  }
  return new Promise<void>((resolve) => {
    _shadowSettleSqlWaiters.push(resolve);
  });
}

function releaseSettleSqlSlot(): void {
  const next = _shadowSettleSqlWaiters.shift();
  if (next) {
    next();
  } else {
    _shadowSettleSqlInFlight = Math.max(0, _shadowSettleSqlInFlight - 1);
  }
}

function getDefaultShadowPool(cfg: RisingWaveShadowConfig): pg.Pool {
  const key = `${cfg.databaseUrl}|${cfg.poolMax}|${cfg.timeoutMs}`;
  if (_shadowPool && _shadowPoolKey === key) {
    return _shadowPool;
  }
  if (_shadowPool) {
    void _shadowPool.end().catch(() => {});
  }
  _shadowPoolKey = key;
  _shadowPool = new pg.Pool({
    connectionString: cfg.databaseUrl,
    max: cfg.poolMax,
    connectionTimeoutMillis: cfg.timeoutMs,
    query_timeout: cfg.timeoutMs,
    statement_timeout: cfg.timeoutMs,
    idleTimeoutMillis: 60_000,
    keepAlive: true,
    keepAliveInitialDelayMillis: 10_000,
    ssl: cfg.databaseUrl.includes("risingwave.cloud") ? { rejectUnauthorized: false } : undefined,
  });
  _shadowPool.on("error", () => {
    // Shadow pool errors are isolated and never affect the server process.
  });
  attachPoolClientErrorHandler(_shadowPool, "risingwave_shadow");
  return _shadowPool;
}

function getDefaultPrimarySettlePool(primaryUrl: string, cfg: RisingWaveShadowConfig): pg.Pool {
  const key = `${primaryUrl}|${cfg.poolMax}|${cfg.timeoutMs}`;
  if (_primarySettlePool && _primarySettlePoolKey === key) {
    return _primarySettlePool;
  }
  if (_primarySettlePool) {
    void _primarySettlePool.end().catch(() => {});
  }
  _primarySettlePoolKey = key;
  _primarySettlePool = new pg.Pool({
    connectionString: primaryUrl,
    max: cfg.poolMax,
    connectionTimeoutMillis: cfg.timeoutMs,
    query_timeout: cfg.timeoutMs,
    statement_timeout: cfg.timeoutMs,
    idleTimeoutMillis: 60_000,
    keepAlive: true,
    keepAliveInitialDelayMillis: 10_000,
    ssl: primaryUrl.includes("risingwave.cloud") ? { rejectUnauthorized: false } : undefined,
  });
  _primarySettlePool.on("error", () => {
    // Isolated primary-settle pool errors never affect the user-serving RisingWave pool.
  });
  attachPoolClientErrorHandler(_primarySettlePool, "risingwave_shadow_primary_settle");
  return _primarySettlePool;
}

export function isRisingWaveShadowPool(pool: pg.Pool): boolean {
  return (_shadowPool !== null && pool === _shadowPool)
    || (_primarySettlePool !== null && pool === _primarySettlePool);
}

export async function closeRisingWaveShadowPool(): Promise<void> {
  const closers: Promise<unknown>[] = [];
  if (_shadowPool) {
    const old = _shadowPool;
    _shadowPool = null;
    _shadowPoolKey = null;
    closers.push(old.end().catch(() => {}));
  }
  if (_primarySettlePool) {
    const oldPrimary = _primarySettlePool;
    _primarySettlePool = null;
    _primarySettlePoolKey = null;
    closers.push(oldPrimary.end().catch(() => {}));
  }
  if (closers.length > 0) {
    await Promise.all(closers);
  }
}

export function getPrimarySettlePoolForTests(): pg.Pool | null {
  return _primarySettlePool;
}

export function getShadowInFlightForTests(): number {
  return _shadowInFlight;
}

export function getShadowSettleInFlightForTests(): number {
  return _shadowSettlePending;
}

export function getShadowSettleSqlInFlightForTests(): number {
  return _shadowSettleSqlInFlight;
}

function defaultSleep(ms: number): Promise<void> {
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, ms);
    timer.unref?.();
  });
}

async function runBoundedReadOnlyQuery(
  pool: pg.Pool,
  queryText: string,
  values: readonly unknown[] | undefined,
  timeoutMs: number,
): Promise<pg.QueryResult<Record<string, unknown>>> {
  if (typeof pool?.connect !== "function") {
    throw new Error("shadow_settle_invalid_pool");
  }
  let client: pg.PoolClient | null = null;
  let timedOut = false;
  let settled = false;
  let timer: ReturnType<typeof setTimeout> | null = null;

  const queryPromise = (async (): Promise<pg.QueryResult<Record<string, unknown>>> => {
    const acquired = await pool.connect();
    if (timedOut) {
      try {
        // No query ran on this connection, so return it cleanly instead of
        // destroying a healthy pooled connection during pool saturation.
        acquired.release();
      } catch {
        // Ignore release errors after timeout.
      }
      throw Object.assign(new Error("shadow settle query timeout"), { code: "57014" });
    }
    client = acquired;
    try {
      return await acquired.query<Record<string, unknown>>(queryText, values as unknown[] | undefined);
    } finally {
      if (!timedOut) {
        try {
          acquired.release();
        } catch {
          // Ignore release errors on settle re-check.
        }
        client = null;
      }
    }
  })();
  // Avoid unhandledRejection if queryPromise rejects after timeout wins the race.
  queryPromise.catch(() => {});

  const timeoutPromise = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => {
      if (settled) return;
      timedOut = true;
      if (client) {
        const active = client;
        client = null;
        try {
          active.release(true);
        } catch {
          // Ignore destroy-release errors on timeout.
        }
      }
      reject(Object.assign(new Error("shadow settle query timeout"), { code: "57014" }));
    }, timeoutMs);
    timer.unref?.();
  });

  try {
    return await Promise.race([queryPromise, timeoutPromise]);
  } finally {
    settled = true;
    if (timer) clearTimeout(timer);
  }
}

function normalizeShadowQueryMetadata(meta: ShadowQueryMetadata | undefined): ShadowQueryMetadata | undefined {
  if (!meta) return undefined;
  const sqlShape =
    meta.sqlShape && SHADOW_SQL_SHAPE_VALUES.has(meta.sqlShape) ? meta.sqlShape : undefined;
  const serverCount =
    typeof meta.serverCount === "number" && Number.isSafeInteger(meta.serverCount) && meta.serverCount >= 1
      ? meta.serverCount
      : undefined;
  const primaryReadTarget =
    meta.primaryReadTarget && SHADOW_READ_TARGET_VALUES.has(meta.primaryReadTarget)
      ? meta.primaryReadTarget
      : undefined;
  const primarySqlVariant =
    meta.primarySqlVariant && SHADOW_SQL_VARIANT_VALUES.has(meta.primarySqlVariant)
      ? meta.primarySqlVariant
      : undefined;
  const shadowSqlVariant =
    meta.shadowSqlVariant && SHADOW_SQL_VARIANT_VALUES.has(meta.shadowSqlVariant)
      ? meta.shadowSqlVariant
      : undefined;
  const shadowCorrelationId =
    typeof meta.shadowCorrelationId === "string" && UUID_RE.test(meta.shadowCorrelationId.trim())
      ? meta.shadowCorrelationId.trim().toLowerCase()
      : undefined;
  const rawOverride = meta.shadowQueryOverride;
  const shadowQueryOverride =
    rawOverride
    && typeof rawOverride.text === "string"
    && rawOverride.text.trim().length > 0
    && statementKindFromText(rawOverride.text) === "select"
      ? {
          text: rawOverride.text,
          ...(rawOverride.values !== undefined ? { values: [...rawOverride.values] } : {}),
        }
      : undefined;
  if (
    !sqlShape
    && serverCount === undefined
    && !primaryReadTarget
    && !primarySqlVariant
    && !shadowSqlVariant
    && !shadowCorrelationId
    && !shadowQueryOverride
  ) {
    return undefined;
  }
  return {
    ...(sqlShape ? { sqlShape } : {}),
    ...(serverCount !== undefined ? { serverCount } : {}),
    ...(primaryReadTarget ? { primaryReadTarget } : {}),
    ...(primarySqlVariant ? { primarySqlVariant } : {}),
    ...(shadowSqlVariant ? { shadowSqlVariant } : {}),
    ...(shadowCorrelationId ? { shadowCorrelationId } : {}),
    ...(shadowQueryOverride ? { shadowQueryOverride } : {}),
  };
}

function defaultEmitEvent(attrs: ShadowReadEventAttrs): void {
  risingWaveShadowReadsTotal.inc({ outcome: attrs.outcome });
  if (attrs.sql_shape && attrs.server_count !== undefined) {
    const serverCountBucket = bucketShadowServerCount(attrs.server_count);
    risingWaveShadowActivityReadsTotal.inc({
      sql_shape: attrs.sql_shape,
      server_count_bucket: serverCountBucket,
      outcome: attrs.outcome,
    });
    const observedMs = attrs.shadow_duration_ms;
    if (observedMs !== undefined) {
      risingWaveShadowActivityDurationSeconds.observe(
        {
          sql_shape: attrs.sql_shape,
          server_count_bucket: serverCountBucket,
          outcome: attrs.outcome,
        },
        Math.max(0, observedMs) / 1000,
      );
    }
  }
  recordTraceEvent("db.risingwave.shadow_read", {
    event_kind: "db_shadow_read",
    query_name: attrs.query_name,
    primary_duration_ms: attrs.primary_duration_ms,
    ...(attrs.shadow_acquire_wait_ms !== undefined
      ? { shadow_acquire_wait_ms: attrs.shadow_acquire_wait_ms }
      : {}),
    ...(attrs.shadow_duration_ms !== undefined ? { shadow_duration_ms: attrs.shadow_duration_ms } : {}),
    primary_row_count: attrs.primary_row_count,
    ...(attrs.shadow_row_count !== undefined ? { shadow_row_count: attrs.shadow_row_count } : {}),
    outcome: attrs.outcome,
    comparison_mode: attrs.comparison_mode,
    ...(attrs.sql_shape ? { sql_shape: attrs.sql_shape } : {}),
    ...(attrs.server_count !== undefined ? { server_count: attrs.server_count } : {}),
    ...(attrs.primary_sql_variant ? { primary_sql_variant: attrs.primary_sql_variant } : {}),
    ...(attrs.shadow_sql_variant ? { shadow_sql_variant: attrs.shadow_sql_variant } : {}),
    ...(attrs.shadow_correlation_id ? { shadow_correlation_id: attrs.shadow_correlation_id } : {}),
    ...(attrs.filter ? { filter: attrs.filter } : {}),
    ...(attrs.receiver_id ? { receiver_id: attrs.receiver_id } : {}),
    ...(attrs.same_target_test ? { same_target_test: true } : {}),
    ...(attrs.order_only_diff !== undefined ? { order_only_diff: attrs.order_only_diff } : {}),
    ...(attrs.diff_columns && attrs.diff_columns.length > 0 ? { diff_columns: attrs.diff_columns } : {}),
    ...(attrs.activity_diff_ambiguous ? { activity_diff_ambiguous: true } : {}),
    ...(attrs.activity_diff_rows ? {
      activity_diff_rows: attrs.activity_diff_rows,
      activity_diff_truncated: attrs.activity_diff_truncated,
    } : {}),
    ...(attrs.seq_delta !== undefined ? { seq_delta: attrs.seq_delta } : {}),
  });
}

function defaultEmitSettleEvent(attrs: ShadowReadSettleEventAttrs): void {
  // Emitted under a distinct event name without incrementing
  // risingWaveShadowReadsTotal so the initial mismatch event/counter is never
  // delayed by the 2 s settle wait, lost on exit, or double-counted.
  recordTraceEvent("db.risingwave.shadow_read_settle", {
    event_kind: "db_shadow_read_settle",
    query_name: attrs.query_name,
    initial_outcome: attrs.initial_outcome,
    settle_outcome: attrs.settle_outcome,
    ...(attrs.settle_delay_ms !== undefined ? { settle_delay_ms: attrs.settle_delay_ms } : {}),
    ...(attrs.settle_attempt !== undefined ? { settle_attempt: attrs.settle_attempt } : {}),
    ...(attrs.settle_tier_ms !== undefined ? { settle_tier_ms: attrs.settle_tier_ms } : {}),
    ...(attrs.settle_final !== undefined ? { settle_final: attrs.settle_final } : {}),
    ...(attrs.settle_correlation_id ? { settle_correlation_id: attrs.settle_correlation_id } : {}),
    ...(attrs.settle_skip_reason ? { settle_skip_reason: attrs.settle_skip_reason } : {}),
    ...(attrs.comparison_mode ? { comparison_mode: attrs.comparison_mode } : {}),
    ...(attrs.primary_row_count !== undefined ? { primary_row_count: attrs.primary_row_count } : {}),
    ...(attrs.shadow_row_count !== undefined ? { shadow_row_count: attrs.shadow_row_count } : {}),
    ...(attrs.sql_shape ? { sql_shape: attrs.sql_shape } : {}),
    ...(attrs.server_count !== undefined ? { server_count: attrs.server_count } : {}),
    ...(attrs.primary_sql_variant ? { primary_sql_variant: attrs.primary_sql_variant } : {}),
    ...(attrs.shadow_sql_variant ? { shadow_sql_variant: attrs.shadow_sql_variant } : {}),
    ...(attrs.shadow_correlation_id ? { shadow_correlation_id: attrs.shadow_correlation_id } : {}),
    ...(attrs.filter ? { filter: attrs.filter } : {}),
    ...(attrs.receiver_id ? { receiver_id: attrs.receiver_id } : {}),
    ...(attrs.same_target_test ? { same_target_test: true } : {}),
    ...(attrs.order_only_diff !== undefined ? { order_only_diff: attrs.order_only_diff } : {}),
    ...(attrs.diff_columns && attrs.diff_columns.length > 0 ? { diff_columns: attrs.diff_columns } : {}),
    ...(attrs.activity_diff_ambiguous ? { activity_diff_ambiguous: true } : {}),
    ...(attrs.activity_diff_rows ? {
      activity_diff_rows: attrs.activity_diff_rows,
      activity_diff_truncated: attrs.activity_diff_truncated,
    } : {}),
    ...(attrs.seq_delta !== undefined ? { seq_delta: attrs.seq_delta } : {}),
    ...(attrs.primary_max_read_seq !== undefined ? { primary_max_read_seq: attrs.primary_max_read_seq } : {}),
    ...(attrs.shadow_max_read_seq !== undefined ? { shadow_max_read_seq: attrs.shadow_max_read_seq } : {}),
    ...(attrs.primary_max_msg_seq !== undefined ? { primary_max_msg_seq: attrs.primary_max_msg_seq } : {}),
    ...(attrs.shadow_max_msg_seq !== undefined ? { shadow_max_msg_seq: attrs.shadow_max_msg_seq } : {}),
  });
}

/**
 * Schedule an asynchronous, non-blocking shadow read after a primary RisingWave
 * SELECT query succeeds. Never throws and never awaits in the caller's path.
 */
export function maybeScheduleRisingWaveShadowRead(
  primaryPool: pg.Pool,
  queryText: string,
  values: readonly unknown[] | undefined,
  primaryRows: readonly Record<string, unknown>[],
  primaryDurationMs: number,
  deps: ShadowReadDependencies = {},
): boolean {
  let reservedInFlight = false;
  try {
    if (isRisingWaveShadowPool(primaryPool)) return false;
    if (statementKindFromText(queryText) !== "select") return false;

    const effectiveEnv = deps.env ?? process.env;
    const cfg = getRisingWaveShadowConfig(effectiveEnv);
    if (!cfg) return false;

    // Fast synchronous kill-switch check before sampling or row-hashing.
    if (!deps.isFlagEnabled && peekRisingWaveShadowReadFlagEnabled() === false) {
      return false;
    }

    const roll = (deps.random ?? Math.random)();
    if (roll >= cfg.sampleRate) return false;

    let pendingFlagCheck: Promise<boolean> | null = null;
    if (deps.isFlagEnabled) {
      const checkResult = deps.isFlagEnabled();
      if (typeof checkResult === "boolean") {
        if (!checkResult) return false;
      } else {
        pendingFlagCheck = checkResult.catch(() => false);
      }
    }

    const queryName = inferShadowQueryName(queryText, getActiveShadowQueryName());
    const queryMeta = normalizeShadowQueryMetadata(deps.queryMetadata ?? getActiveShadowQueryMetadata());
    const mainReadTarget: RisingWaveReadTarget =
      queryMeta?.primaryReadTarget
      ?? (currentRisingWaveReadTarget() === "alternate" && getRisingWaveAlternateDatabaseUrl(effectiveEnv)
        ? "alternate"
        : "env");
    const useShadowOverride =
      mainReadTarget === "env"
      && !cfg.sameTargetTest
      && queryMeta?.shadowQueryOverride !== undefined;
    const shadowQueryText = useShadowOverride ? queryMeta.shadowQueryOverride!.text : queryText;
    const primarySqlVariant = queryMeta?.primarySqlVariant;
    const shadowSqlVariant =
      !useShadowOverride && queryMeta?.shadowQueryOverride !== undefined
        ? queryMeta.primarySqlVariant
        : (queryMeta?.shadowSqlVariant ?? queryMeta?.primarySqlVariant);
    const shadowCorrelationId = queryMeta?.shadowCorrelationId;
    const inboxFilter = extractInboxFilterFromParams(queryText, values);
    const emit = deps.emitEvent ?? defaultEmitEvent;
    const emitSettle = deps.emitSettleEvent ?? defaultEmitSettleEvent;
    const safeEmit = (attrs: ShadowReadEventAttrs): void => {
      try {
        emit({
          ...(queryMeta?.sqlShape ? { sql_shape: queryMeta.sqlShape } : {}),
          ...(queryMeta?.serverCount !== undefined ? { server_count: queryMeta.serverCount } : {}),
          ...(primarySqlVariant ? { primary_sql_variant: primarySqlVariant } : {}),
          ...(shadowSqlVariant ? { shadow_sql_variant: shadowSqlVariant } : {}),
          ...(shadowCorrelationId ? { shadow_correlation_id: shadowCorrelationId } : {}),
          ...attrs,
          ...(inboxFilter ? { filter: inboxFilter } : {}),
          ...(cfg.sameTargetTest ? { same_target_test: true } : {}),
        });
      } catch {
        // Never propagate shadow telemetry failures.
      }
    };
    const safeEmitSettle = (attrs: ShadowReadSettleEventAttrs): void => {
      try {
        emitSettle({
          ...(queryMeta?.sqlShape ? { sql_shape: queryMeta.sqlShape } : {}),
          ...(queryMeta?.serverCount !== undefined ? { server_count: queryMeta.serverCount } : {}),
          ...(primarySqlVariant ? { primary_sql_variant: primarySqlVariant } : {}),
          ...(shadowSqlVariant ? { shadow_sql_variant: shadowSqlVariant } : {}),
          ...(shadowCorrelationId ? { shadow_correlation_id: shadowCorrelationId } : {}),
          ...attrs,
          ...(inboxFilter ? { filter: inboxFilter } : {}),
          ...(cfg.sameTargetTest ? { same_target_test: true } : {}),
        });
      } catch {
        // Never propagate shadow settle telemetry failures.
      }
    };

    if (_shadowInFlight >= cfg.maxInFlight) {
      safeEmit({
        query_name: queryName,
        primary_duration_ms: Math.max(0, Math.round(primaryDurationMs)),
        primary_row_count: primaryRows.length,
        outcome: "dropped_in_flight",
        comparison_mode: "skipped",
      });
      return false;
    }

    // Inbox enrichment mutates rows as soon as the primary read returns. Copy only
    // admitted results. V8 serialization preserves pg Buffers, Dates and bigints
    // (structuredClone turns a Buffer into a Uint8Array). Never export these bytes.
    const primaryRowCount = primaryRows.length;
    let savedRows = primaryRowCount <= SHADOW_MAX_HASH_ROWS ? serialize(primaryRows) : undefined;
    const isActivity = queryName === "channels.activity_unread_totals_batch_by_user.derivation";
    _shadowInFlight += 1;
    reservedInFlight = true;
    const copiedValues = values ? [...values] : undefined;
    const shadowValues = useShadowOverride
      ? (queryMeta.shadowQueryOverride!.values !== undefined
        ? [...queryMeta.shadowQueryOverride!.values]
        : copiedValues)
      : copiedValues;
    const schedule = deps.schedule ?? ((fn) => {
      setImmediate(fn);
    });

    schedule(() => {
      void (async () => {
        let ordered = false;
        const acquireStartMs = Date.now();
        let shadowAcquireWaitMs: number | undefined;
        let queryStartMs: number | undefined;
        let client: pg.PoolClient | null = null;
        let initialAttrs: ShadowReadEventAttrs | null = null;
        try {
          if (pendingFlagCheck !== null) {
            if (!(await pendingFlagCheck)) return;
          } else if (!deps.isFlagEnabled) {
            if (!(await isRisingWaveShadowReadFlagEnabled())) return;
          }
          const pool = (deps.getPool ?? getDefaultShadowPool)(cfg);
          client = await pool.connect();
          shadowAcquireWaitMs = Math.max(0, Date.now() - acquireStartMs);
          queryStartMs = Date.now();
          const shadowResult = await client.query<Record<string, unknown>>(shadowQueryText, shadowValues);
          const shadowDurationMs = Math.max(0, Date.now() - queryStartMs);
          observeStatement("risingwave_shadow", "select", queryStartMs);

          // Release both database clients before comparing. A digest error is
          // not a second failed SQL execution and must not skew query metrics.
          const completedClient = client;
          client = null;
          completedClient.release();
          ordered = hasTopLevelOrderBy(queryText) && hasTopLevelOrderBy(shadowQueryText);
          const originalRows: Record<string, unknown>[] | undefined = savedRows ? deserialize(savedRows) : undefined;
          const cmp = originalRows
            ? compareShadowRows(originalRows, shadowResult.rows, ordered)
            : compareCounts(primaryRowCount, shadowResult.rows.length);
          const receiverId =
            cmp.outcome === "match"
              ? undefined
              : (extractReceiverIdFromParams(queryText, copiedValues)
                ?? (useShadowOverride
                  ? extractReceiverIdFromParams(shadowQueryText, shadowValues)
                  : undefined));
          initialAttrs = {
            query_name: queryName,
            primary_duration_ms: Math.max(0, Math.round(primaryDurationMs)),
            shadow_acquire_wait_ms: shadowAcquireWaitMs,
            shadow_duration_ms: shadowDurationMs,
            primary_row_count: primaryRowCount,
            shadow_row_count: shadowResult.rows.length,
            outcome: cmp.outcome,
            comparison_mode: cmp.mode,
            ...(receiverId ? { receiver_id: receiverId } : {}),
            ...(isActivity && originalRows && cmp.mode !== "count_only" && (cmp.outcome === "row_count_mismatch" || cmp.outcome === "digest_mismatch")
              ? activityDiff(activitySnapshot(originalRows, copiedValues), activitySnapshot(shadowResult.rows, shadowValues)) : {}),
            ...(cmp.orderOnlyDiff !== undefined ? { order_only_diff: cmp.orderOnlyDiff } : {}),
            ...(cmp.diffColumns && cmp.diffColumns.length > 0 ? { diff_columns: cmp.diffColumns } : {}),
            ...(cmp.seqDelta !== undefined ? { seq_delta: cmp.seqDelta } : {}),
          };
        } catch (error) {
          const nowMs = Date.now();
          if (shadowAcquireWaitMs === undefined) {
            shadowAcquireWaitMs = Math.max(0, nowMs - acquireStartMs);
          }
          const shadowDurationMs =
            queryStartMs !== undefined ? Math.max(0, nowMs - queryStartMs) : undefined;
          if (client && queryStartMs !== undefined) {
            observeStatement("risingwave_shadow", "select", queryStartMs, error);
          } else if (queryStartMs === undefined) {
            recordStatementError("risingwave_shadow", error);
          }
          const outcome: ShadowReadOutcome = isMissingRelationShadowError(error)
            ? "missing_relation"
            : isTimeoutShadowError(error)
              ? "timeout"
              : "error";
          safeEmit({
            query_name: queryName,
            primary_duration_ms: Math.max(0, Math.round(primaryDurationMs)),
            shadow_acquire_wait_ms: shadowAcquireWaitMs,
            ...(shadowDurationMs !== undefined ? { shadow_duration_ms: shadowDurationMs } : {}),
            primary_row_count: primaryRowCount,
            outcome,
            comparison_mode: "skipped",
          });
        } finally {
          savedRows = undefined; // Do not retain the primary copy during the settle ladder.
          try {
            client?.release();
          } catch {
            // Never let release failure skip in-flight decrement.
          }
          _shadowInFlight = Math.max(0, _shadowInFlight - 1);
        }

        if (!initialAttrs) return;

        // Emit the initial shadow-read event (and its outcome counter) right
        // away so it is never delayed by the settle wait or lost on shutdown.
        safeEmit(initialAttrs);

        const initialOutcome = initialAttrs.outcome;
        if (
          !cfg.settleRecheckEnabled
          || (initialOutcome !== "digest_mismatch" && initialOutcome !== "row_count_mismatch")
        ) {
          return;
        }

        const ladder: readonly number[] = [
          cfg.settleDelayMs,
          ...SHADOW_SETTLE_LADDER_MS.filter((ms) => ms > cfg.settleDelayMs),
        ];
        const settleCorrelationId = shadowCorrelationId ?? crypto.randomUUID();
        const primarySettleUrl =
          (mainReadTarget === "alternate" ? getRisingWaveAlternateDatabaseUrl(effectiveEnv) : undefined)
          ?? effectiveEnv.RISINGWAVE_DATABASE_URL?.trim();

        // Never fall back to the user-serving primaryPool: if neither an explicit
        // primary settle pool nor a primary RisingWave URL is available, skip settle
        // re-check cleanly and record the reason.
        if (!deps.getPrimarySettlePool && !primarySettleUrl) {
          safeEmitSettle({
            query_name: queryName,
            initial_outcome: initialOutcome,
            settle_outcome: "skipped",
            settle_skip_reason: "missing_primary_settle_url",
            settle_attempt: 1,
            settle_tier_ms: ladder[0]!,
            settle_final: true,
            settle_correlation_id: settleCorrelationId,
            ...(initialAttrs.receiver_id ? { receiver_id: initialAttrs.receiver_id } : {}),
          });
          return;
        }

        // Hard pending cap of MAX_SHADOW_SETTLE_PENDING (64) across sleeping +
        // active settle re-checks (bounded memory, drop-on-full), while post-sleep
        // dual-side SQL execution stays capped at MAX_SHADOW_SETTLE_IN_FLIGHT (2).
        if (_shadowSettlePending >= MAX_SHADOW_SETTLE_PENDING) {
          safeEmitSettle({
            query_name: queryName,
            initial_outcome: initialOutcome,
            settle_outcome: "dropped_in_flight",
            settle_attempt: 1,
            settle_tier_ms: ladder[0]!,
            settle_final: true,
            settle_correlation_id: settleCorrelationId,
            ...(initialAttrs.receiver_id ? { receiver_id: initialAttrs.receiver_id } : {}),
          });
          return;
        }

        _shadowSettlePending += 1;
        try {
          const sleep = deps.sleep ?? defaultSleep;
          const settleStartMs = Date.now();
          let prevStepWorkMs = 0;

          for (let idx = 0; idx < ladder.length; idx += 1) {
            const tierMs = ladder[idx]!;
            const prevTierMs = idx === 0 ? 0 : ladder[idx - 1]!;
            const stepDeltaMs = tierMs - prevTierMs;
            const sleepMs = Math.max(0, stepDeltaMs - Math.min(prevStepWorkMs, stepDeltaMs));
            await sleep(sleepMs);

            if (idx > 0) {
              const flagStillOn = deps.isFlagEnabled
                ? Boolean(await Promise.resolve(deps.isFlagEnabled()).catch(() => false))
                : await isRisingWaveShadowReadFlagEnabled();
              if (!flagStillOn) break;
            }

            let settleOutcome: ShadowSettleOutcome = "error";
            let settleDelayMs: number | undefined;
            let settleDiff: ReturnType<typeof activityDiff> = {};
            let settleProgress: ReturnType<typeof collectSettleProgressSummary> = {};
            let settleCmp: ShadowComparisonResult | undefined;
            let settlePrimaryRowCount: number | undefined;
            let settleShadowRowCount: number | undefined;
            let holdsSqlSlot = false;
            const stepWorkStartMs = Date.now();
            try {
              await acquireSettleSqlSlot();
              holdsSqlSlot = true;
              settleDelayMs = Math.max(0, Date.now() - settleStartMs);

              const primarySettlePool = deps.getPrimarySettlePool
                ? deps.getPrimarySettlePool(cfg)
                : getDefaultPrimarySettlePool(primarySettleUrl!, cfg);
              const shadowPool = (deps.getPool ?? getDefaultShadowPool)(cfg);
              const [primarySettled, shadowSettled] = await Promise.allSettled([
                runBoundedReadOnlyQuery(primarySettlePool, queryText, copiedValues, cfg.timeoutMs),
                runBoundedReadOnlyQuery(shadowPool, shadowQueryText, shadowValues, cfg.timeoutMs),
              ]);

              if (primarySettled.status === "rejected" || shadowSettled.status === "rejected") {
                const pTimeout = primarySettled.status === "rejected" && isTimeoutShadowError(primarySettled.reason);
                const sTimeout = shadowSettled.status === "rejected" && isTimeoutShadowError(shadowSettled.reason);
                settleOutcome = pTimeout || sTimeout ? "timeout" : "error";
              } else {
                const pRows = primarySettled.value.rows;
                const sRows = shadowSettled.value.rows;
                settlePrimaryRowCount = pRows.length;
                settleShadowRowCount = sRows.length;
                settleCmp = compareShadowRows(pRows, sRows, ordered);
                settleOutcome = settleCmp.outcome;

                let primaryActProgress: ActivityProgressSnapshot | undefined;
                let shadowActProgress: ActivityProgressSnapshot | undefined;
                if (
                  isActivity
                  && settleCmp.mode !== "count_only"
                  && (settleOutcome === "row_count_mismatch" || settleOutcome === "digest_mismatch")
                ) {
                  const pSnap = activitySnapshot(pRows, copiedValues);
                  const sSnap = activitySnapshot(sRows, shadowValues);
                  const progQuery = buildActivityProgressQuery(pSnap, sSnap, copiedValues ?? shadowValues);
                  if (progQuery) {
                    const [pProg, sProg] = await Promise.allSettled([
                      runBoundedReadOnlyQuery(primarySettlePool, progQuery.sql, progQuery.values, cfg.timeoutMs),
                      runBoundedReadOnlyQuery(shadowPool, progQuery.sql, progQuery.values, cfg.timeoutMs),
                    ]);
                    if (pProg.status === "fulfilled") {
                      const parsed = parseActivityProgressRows(pProg.value.rows);
                      if (
                        parsed.serverMaxMsgSeq.size > 0
                        || parsed.parentMaxMsgSeq.size > 0
                        || parsed.channelLatestSeq.size > 0
                      ) {
                        primaryActProgress = parsed;
                      }
                    }
                    if (sProg.status === "fulfilled") {
                      const parsed = parseActivityProgressRows(sProg.value.rows);
                      if (
                        parsed.serverMaxMsgSeq.size > 0
                        || parsed.parentMaxMsgSeq.size > 0
                        || parsed.channelLatestSeq.size > 0
                      ) {
                        shadowActProgress = parsed;
                      }
                    }
                  }
                  settleDiff = activityDiff(pSnap, sSnap, primaryActProgress, shadowActProgress);
                }
                settleProgress = collectSettleProgressSummary(
                  pRows,
                  sRows,
                  isActivity,
                  primaryActProgress,
                  shadowActProgress,
                );
              }
            } catch (error) {
              settleOutcome = isTimeoutShadowError(error) ? "timeout" : "error";
            } finally {
              if (holdsSqlSlot) {
                releaseSettleSqlSlot();
              }
              prevStepWorkMs = Math.max(0, Date.now() - stepWorkStartMs);
            }

            const isFinal =
              settleOutcome === "match"
              || settleOutcome === "timeout"
              || settleOutcome === "error"
              || idx === ladder.length - 1;

            safeEmitSettle({
              query_name: queryName,
              initial_outcome: initialOutcome,
              settle_outcome: settleOutcome,
              ...(settleDelayMs !== undefined ? { settle_delay_ms: settleDelayMs } : {}),
              settle_attempt: idx + 1,
              settle_tier_ms: tierMs,
              settle_final: isFinal,
              settle_correlation_id: settleCorrelationId,
              ...(settleCmp ? { comparison_mode: settleCmp.mode } : {}),
              ...(settlePrimaryRowCount !== undefined ? { primary_row_count: settlePrimaryRowCount } : {}),
              ...(settleShadowRowCount !== undefined ? { shadow_row_count: settleShadowRowCount } : {}),
              ...(initialAttrs.receiver_id ? { receiver_id: initialAttrs.receiver_id } : {}),
              ...settleDiff,
              ...settleProgress,
              ...(settleCmp?.orderOnlyDiff !== undefined ? { order_only_diff: settleCmp.orderOnlyDiff } : {}),
              ...(settleCmp?.diffColumns && settleCmp.diffColumns.length > 0
                ? { diff_columns: settleCmp.diffColumns }
                : {}),
              ...(settleCmp?.seqDelta !== undefined ? { seq_delta: settleCmp.seqDelta } : {}),
            });

            if (isFinal) break;
          }
        } finally {
          _shadowSettlePending = Math.max(0, _shadowSettlePending - 1);
        }
      })();
    });
    return true;
  } catch {
    if (reservedInFlight) {
      _shadowInFlight = Math.max(0, _shadowInFlight - 1);
    }
    return false;
  }
}
