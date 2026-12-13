import crypto from "node:crypto";
import pg from "pg";
import { attachPoolClientErrorHandler } from "./pgPoolErrorHandler";
import { observeStatement, recordStatementError, statementKindFromText } from "./statementMetrics";
import { getActiveShadowQueryName, runWithShadowQueryName } from "./risingwaveShadowContext";
import { risingWaveShadowReadsTotal } from "../metrics";
import { recordTraceEvent } from "../tracing/semanticTrace";
import { peekCachedGlobalFlagEvaluation } from "../services/featureFlagReadCache";

export { getActiveShadowQueryName, runWithShadowQueryName };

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
 *   to [0, 0.50] in code (`config-rollout-allowlist.json` bounds live config
 *   rollouts strictly to 0.01/0.05/0.10/0.20).
 * - Gated by global feature flag `risingwave_shadow_read` (default ON when
 *   missing; kill_switch=true or enabled=false stops all shadow reads without
 *   a deploy; DB read errors fail closed).
 * - Runs asynchronously after the primary query completes (`setImmediate`),
 *   reusing the primary query's already-fetched rows.
 * - Isolated shadow pool capped at 2 connections per task (7 prod tasks = 14
 *   max connections; 14 max-autoscale tasks = 28 max connections), bounded
 *   in-flight cap (default 4, max 8), 2s timeout, drop-and-count when full.
 * - Event-loop bounded comparison: hashes at most 500 rows (order-independent
 *   when query has no top-level ORDER BY); >500 rows compares counts only.
 * - Telemetry emits only query_name, durations, row counts, outcome, and
 *   receiver_id (UUID only) on mismatch — never row content.
 *
 * Temporary: delete this file and its hook in risingwave.ts once #411 cutover
 * stabilizes.
 */

export const MAX_SHADOW_SAMPLE_RATE = 0.5;
export const DEFAULT_SHADOW_SAMPLE_RATE = 0;
export const MAX_SHADOW_POOL_MAX = 2;
export const DEFAULT_SHADOW_POOL_MAX = 2;
export const MAX_SHADOW_IN_FLIGHT = 8;
export const DEFAULT_SHADOW_IN_FLIGHT = 4;
export const MAX_SHADOW_TIMEOUT_MS = 2_000;
export const MIN_SHADOW_TIMEOUT_MS = 200;
export const DEFAULT_SHADOW_TIMEOUT_MS = 2_000;
export const SHADOW_MAX_HASH_ROWS = 500;
export const MAX_SHADOW_SETTLE_IN_FLIGHT = 2;
export const MIN_SHADOW_SETTLE_DELAY_MS = 200;
export const MAX_SHADOW_SETTLE_DELAY_MS = 5_000;
export const DEFAULT_SHADOW_SETTLE_DELAY_MS = 2_000;

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const RW_RELATION_RE = /\bFROM\s+(?:[a-z_][a-z0-9_]*\.)?"?(rw_[a-z0-9_]+)"?/i;
const INBOX_FILTER_VALUES = new Set(["all", "unread", "mentions", "unread_mentions"]);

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
  | "dropped_in_flight";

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
  filter?: string;
  receiver_id?: string;
  same_target_test?: boolean;
  order_only_diff?: boolean;
  diff_columns?: string[];
  seq_delta?: number;
}

export interface ShadowReadSettleEventAttrs {
  query_name: string;
  initial_outcome: "digest_mismatch" | "row_count_mismatch";
  settle_outcome: ShadowSettleOutcome;
  settle_delay_ms?: number;
  comparison_mode?: ShadowComparisonMode;
  primary_row_count?: number;
  shadow_row_count?: number;
  filter?: string;
  receiver_id?: string;
  same_target_test?: boolean;
  order_only_diff?: boolean;
  diff_columns?: string[];
  seq_delta?: number;
}

export interface ShadowReadDependencies {
  env?: NodeJS.ProcessEnv;
  random?: () => number;
  getPool?: (cfg: RisingWaveShadowConfig) => pg.Pool;
  emitEvent?: (attrs: ShadowReadEventAttrs) => void;
  emitSettleEvent?: (attrs: ShadowReadSettleEventAttrs) => void;
  schedule?: (fn: () => void) => void;
  sleep?: (ms: number) => Promise<void>;
  /** Optional override for the instant global kill-switch feature flag check. */
  isFlagEnabled?: () => boolean | Promise<boolean>;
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
 * (`shadow_max_seq - primary_max_seq`). Only integer deltas are ever logged,
 * never raw sequence values or row contents.
 */
const SEQ_COLUMN_PRIORITY: readonly string[] = [
  "latestActivitySeq",
  "latest_activity_seq",
  "activity_seq",
  "latest_seq",
  "latestSeq",
  "max_seq",
  "maxSeq",
  "seq",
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

interface PrimaryRowsSnapshot {
  readonly rowCount: number;
  readonly ordered: boolean;
  readonly hashes: readonly string[] | null;
  readonly columnDigests: ReadonlyMap<string, ColumnDigestEntry> | null;
  readonly maxSeqByCol: ReadonlyMap<string, bigint> | null;
}

export interface ShadowComparisonResult {
  outcome: "match" | "row_count_mismatch" | "digest_mismatch";
  mode: ShadowComparisonMode;
  orderOnlyDiff?: boolean;
  diffColumns?: string[];
  seqDelta?: number;
}

/**
 * Snapshot primary row count, per-row hashes, per-column value digests, and
 * per-column max sequence numbers synchronously BEFORE scheduling the async
 * shadow query, so later in-place mutations to result.rows by the caller never
 * cause false digest mismatches and zero raw row values are retained.
 */
function snapshotPrimaryRows(
  primaryRows: readonly Record<string, unknown>[],
  ordered: boolean,
): PrimaryRowsSnapshot {
  const rowCount = primaryRows.length;
  if (rowCount > SHADOW_MAX_HASH_ROWS) {
    return { rowCount, ordered, hashes: null, columnDigests: null, maxSeqByCol: null };
  }
  if (rowCount === 0) {
    return { rowCount: 0, ordered, hashes: [], columnDigests: new Map(), maxSeqByCol: new Map() };
  }
  const hashes = primaryRows.map(hashRow);
  if (!ordered) {
    hashes.sort();
  }
  return {
    rowCount,
    ordered,
    hashes,
    columnDigests: collectColumnDigests(primaryRows, ordered),
    maxSeqByCol: collectMaxSeqByColumn(primaryRows),
  };
}

function compareShadowSnapshot(
  primary: PrimaryRowsSnapshot,
  shadowRows: readonly Record<string, unknown>[],
): ShadowComparisonResult {
  if (primary.hashes === null || shadowRows.length > SHADOW_MAX_HASH_ROWS) {
    return {
      outcome: primary.rowCount === shadowRows.length ? "match" : "row_count_mismatch",
      mode: "count_only",
    };
  }
  const mode: ShadowComparisonMode = primary.ordered ? "ordered" : "order_independent";
  if (primary.rowCount !== shadowRows.length) {
    const seqDelta = primary.maxSeqByCol
      ? computeSeqDelta(primary.maxSeqByCol, collectMaxSeqByColumn(shadowRows))
      : undefined;
    return {
      outcome: "row_count_mismatch",
      mode,
      ...(seqDelta !== undefined ? { seqDelta } : {}),
    };
  }
  if (primary.rowCount === 0) {
    return { outcome: "match", mode };
  }
  const shadowHashes = shadowRows.map(hashRow);
  if (!primary.ordered) {
    shadowHashes.sort();
  }
  let mismatched = false;
  for (let i = 0; i < primary.hashes.length; i += 1) {
    if (primary.hashes[i] !== shadowHashes[i]) {
      mismatched = true;
      break;
    }
  }
  if (!mismatched) {
    return { outcome: "match", mode };
  }

  let orderOnlyDiff: boolean | undefined;
  if (primary.ordered) {
    const sortedPrimary = [...primary.hashes].sort();
    const sortedShadow = [...shadowHashes].sort();
    orderOnlyDiff = sortedPrimary.every((h, idx) => h === sortedShadow[idx]);
  }

  const diffColumns = orderOnlyDiff === true || !primary.columnDigests
    ? []
    : computeDiffColumns(primary.columnDigests, collectColumnDigests(shadowRows, primary.ordered), primary.ordered);

  const seqDelta = primary.maxSeqByCol
    ? computeSeqDelta(primary.maxSeqByCol, collectMaxSeqByColumn(shadowRows), diffColumns)
    : undefined;

  return {
    outcome: "digest_mismatch",
    mode,
    ...(orderOnlyDiff !== undefined ? { orderOnlyDiff } : {}),
    ...(diffColumns.length > 0 ? { diffColumns } : {}),
    ...(seqDelta !== undefined ? { seqDelta } : {}),
  };
}

export function compareShadowRows(
  primaryRows: readonly Record<string, unknown>[],
  shadowRows: readonly Record<string, unknown>[],
  ordered: boolean,
): ShadowComparisonResult {
  return compareShadowSnapshot(snapshotPrimaryRows(primaryRows, ordered), shadowRows);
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
let _shadowInFlight = 0;
let _shadowSettleInFlight = 0;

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

export function isRisingWaveShadowPool(pool: pg.Pool): boolean {
  return _shadowPool !== null && pool === _shadowPool;
}

export async function closeRisingWaveShadowPool(): Promise<void> {
  if (_shadowPool) {
    const old = _shadowPool;
    _shadowPool = null;
    _shadowPoolKey = null;
    await old.end().catch(() => {});
  }
}

export function getShadowInFlightForTests(): number {
  return _shadowInFlight;
}

export function getShadowSettleInFlightForTests(): number {
  return _shadowSettleInFlight;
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

function defaultEmitEvent(attrs: ShadowReadEventAttrs): void {
  risingWaveShadowReadsTotal.inc({ outcome: attrs.outcome });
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
    ...(attrs.filter ? { filter: attrs.filter } : {}),
    ...(attrs.receiver_id ? { receiver_id: attrs.receiver_id } : {}),
    ...(attrs.same_target_test ? { same_target_test: true } : {}),
    ...(attrs.order_only_diff !== undefined ? { order_only_diff: attrs.order_only_diff } : {}),
    ...(attrs.diff_columns && attrs.diff_columns.length > 0 ? { diff_columns: attrs.diff_columns } : {}),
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
    ...(attrs.comparison_mode ? { comparison_mode: attrs.comparison_mode } : {}),
    ...(attrs.primary_row_count !== undefined ? { primary_row_count: attrs.primary_row_count } : {}),
    ...(attrs.shadow_row_count !== undefined ? { shadow_row_count: attrs.shadow_row_count } : {}),
    ...(attrs.filter ? { filter: attrs.filter } : {}),
    ...(attrs.receiver_id ? { receiver_id: attrs.receiver_id } : {}),
    ...(attrs.same_target_test ? { same_target_test: true } : {}),
    ...(attrs.order_only_diff !== undefined ? { order_only_diff: attrs.order_only_diff } : {}),
    ...(attrs.diff_columns && attrs.diff_columns.length > 0 ? { diff_columns: attrs.diff_columns } : {}),
    ...(attrs.seq_delta !== undefined ? { seq_delta: attrs.seq_delta } : {}),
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

    const cfg = getRisingWaveShadowConfig(deps.env ?? process.env);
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
    const inboxFilter = extractInboxFilterFromParams(queryText, values);
    const emit = deps.emitEvent ?? defaultEmitEvent;
    const emitSettle = deps.emitSettleEvent ?? defaultEmitSettleEvent;
    const safeEmit = (attrs: ShadowReadEventAttrs): void => {
      try {
        emit({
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

    // Snapshot primary row hashes synchronously before returning so caller
    // in-place mutations to result.rows (e.g. inbox enrichment) never race
    // against the deferred shadow comparison.
    const ordered = hasTopLevelOrderBy(queryText);
    const primarySnapshot = snapshotPrimaryRows(primaryRows, ordered);

    _shadowInFlight += 1;
    reservedInFlight = true;
    const copiedValues = values ? [...values] : undefined;
    const schedule = deps.schedule ?? ((fn) => {
      setImmediate(fn);
    });

    schedule(() => {
      void (async () => {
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
          const shadowResult = await client.query<Record<string, unknown>>(queryText, copiedValues);
          const shadowDurationMs = Math.max(0, Date.now() - queryStartMs);
          observeStatement("risingwave_shadow", "select", queryStartMs);

          const cmp = compareShadowSnapshot(primarySnapshot, shadowResult.rows);
          const receiverId =
            cmp.outcome === "match" ? undefined : extractReceiverIdFromParams(queryText, copiedValues);
          initialAttrs = {
            query_name: queryName,
            primary_duration_ms: Math.max(0, Math.round(primaryDurationMs)),
            shadow_acquire_wait_ms: shadowAcquireWaitMs,
            shadow_duration_ms: shadowDurationMs,
            primary_row_count: primarySnapshot.rowCount,
            shadow_row_count: shadowResult.rows.length,
            outcome: cmp.outcome,
            comparison_mode: cmp.mode,
            ...(receiverId ? { receiver_id: receiverId } : {}),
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
          } else {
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
            primary_row_count: primarySnapshot.rowCount,
            outcome,
            comparison_mode: "skipped",
          });
        } finally {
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

        // Hard in-flight cap of MAX_SHADOW_SETTLE_IN_FLIGHT (2) with drop-on-full (never queue).
        if (_shadowSettleInFlight >= MAX_SHADOW_SETTLE_IN_FLIGHT) {
          safeEmitSettle({
            query_name: queryName,
            initial_outcome: initialOutcome,
            settle_outcome: "dropped_in_flight",
            ...(initialAttrs.receiver_id ? { receiver_id: initialAttrs.receiver_id } : {}),
          });
          return;
        }

        _shadowSettleInFlight += 1;
        let settleOutcome: ShadowSettleOutcome = "error";
        let settleDelayMs: number | undefined;
        let settleCmp: ShadowComparisonResult | undefined;
        let settlePrimaryRowCount: number | undefined;
        let settleShadowRowCount: number | undefined;
        try {
          const sleep = deps.sleep ?? defaultSleep;
          const settleStartMs = Date.now();
          await sleep(cfg.settleDelayMs);
          settleDelayMs = Math.max(0, Date.now() - settleStartMs);

          const shadowPool = (deps.getPool ?? getDefaultShadowPool)(cfg);
          const [primarySettled, shadowSettled] = await Promise.allSettled([
            runBoundedReadOnlyQuery(primaryPool, queryText, copiedValues, cfg.timeoutMs),
            runBoundedReadOnlyQuery(shadowPool, queryText, copiedValues, cfg.timeoutMs),
          ]);

          if (primarySettled.status === "rejected" || shadowSettled.status === "rejected") {
            const pTimeout = primarySettled.status === "rejected" && isTimeoutShadowError(primarySettled.reason);
            const sTimeout = shadowSettled.status === "rejected" && isTimeoutShadowError(shadowSettled.reason);
            settleOutcome = pTimeout || sTimeout ? "timeout" : "error";
          } else {
            settlePrimaryRowCount = primarySettled.value.rows.length;
            settleShadowRowCount = shadowSettled.value.rows.length;
            settleCmp = compareShadowRows(
              primarySettled.value.rows,
              shadowSettled.value.rows,
              ordered,
            );
            settleOutcome = settleCmp.outcome;
          }
        } catch (error) {
          settleOutcome = isTimeoutShadowError(error) ? "timeout" : "error";
        } finally {
          _shadowSettleInFlight = Math.max(0, _shadowSettleInFlight - 1);
        }

        safeEmitSettle({
          query_name: queryName,
          initial_outcome: initialOutcome,
          settle_outcome: settleOutcome,
          ...(settleDelayMs !== undefined ? { settle_delay_ms: settleDelayMs } : {}),
          ...(settleCmp ? { comparison_mode: settleCmp.mode } : {}),
          ...(settlePrimaryRowCount !== undefined ? { primary_row_count: settlePrimaryRowCount } : {}),
          ...(settleShadowRowCount !== undefined ? { shadow_row_count: settleShadowRowCount } : {}),
          ...(initialAttrs.receiver_id ? { receiver_id: initialAttrs.receiver_id } : {}),
          ...(settleCmp?.orderOnlyDiff !== undefined ? { order_only_diff: settleCmp.orderOnlyDiff } : {}),
          ...(settleCmp?.diffColumns && settleCmp.diffColumns.length > 0
            ? { diff_columns: settleCmp.diffColumns }
            : {}),
          ...(settleCmp?.seqDelta !== undefined ? { seq_delta: settleCmp.seqDelta } : {}),
        });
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
