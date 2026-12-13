import { AsyncLocalStorage } from "node:async_hooks";

// Who holds the pool's connections when a checkout has to queue (#proj-deploy:#57).
//
// Production sees a single task saturate its pool for under 30 s with many
// short holds. Traces record a connection only when it is held > 100 ms, so
// those bursts cannot be attributed (12-02 23:35Z, one task at 40/40 with
// 2 queued). When a checkout has to wait, this writes one line per pool, at
// most every PG_POOL_QUEUE_SNAPSHOT_INTERVAL_MS, naming the holder of every
// checked-out connection (HTTP route template, machine WS message type, or
// the background span that acquired it) and how long each has been held.
//
// Cost: each checkout reads one AsyncLocalStorage store and keeps the
// reference on its existing checkout record; the snapshot itself only runs
// when a checkout queues, and is rate-limited per pool. Never SQL text,
// parameters, or user/message ids: a holder is a route template, a message
// type, or a span name; a checkout with none of those is `unattributed`,
// suffixed with its `db_callsite` or its last statement's 16-hex query hash.

export const DEFAULT_PG_POOL_QUEUE_SNAPSHOT_INTERVAL_MS = 10_000;
export const MIN_PG_POOL_QUEUE_SNAPSHOT_INTERVAL_MS = 1_000;
/** Holders listed per ranking (by count, by total held ms); the rest are only counted. */
export const POOL_QUEUE_SNAPSHOT_TOP = 10;
const MAX_HOLDER_LABEL_LENGTH = 120;
export const UNATTRIBUTED_POOL_HOLDER = "unattributed";
export const POOL_QUEUE_SNAPSHOT_PREFIX = "[db] pool queue snapshot";

/**
 * `PG_POOL_QUEUE_SNAPSHOT_INTERVAL_MS`: minimum gap between two snapshot lines
 * of one pool (default 10000). 0 turns the snapshot off. Positive values below
 * 1000 are raised to 1000; anything unparsable falls back to the default.
 */
export function resolvePoolQueueSnapshotIntervalMs(env: NodeJS.ProcessEnv): number {
  const raw = env.PG_POOL_QUEUE_SNAPSHOT_INTERVAL_MS;
  if (raw === undefined || raw.trim() === "") return DEFAULT_PG_POOL_QUEUE_SNAPSHOT_INTERVAL_MS;
  const parsed = Number(raw);
  if (!Number.isFinite(parsed) || parsed < 0) return DEFAULT_PG_POOL_QUEUE_SNAPSHOT_INTERVAL_MS;
  if (parsed === 0) return 0;
  return Math.max(MIN_PG_POOL_QUEUE_SNAPSHOT_INTERVAL_MS, Math.floor(parsed));
}

/** What acquired a connection. `describe` runs only when a snapshot is written. */
export interface PoolHolder {
  describe(): string;
}

const poolHolderStore = new AsyncLocalStorage<PoolHolder>();

/** Runs `work` with `holder` named as the holder of every connection it checks out. */
export function runWithPoolHolder<T>(holder: PoolHolder, work: () => T): T {
  return poolHolderStore.run(holder, work);
}

/** A holder with a fixed label (a job, a phase, a message type). */
export function fixedPoolHolder(label: string): PoolHolder {
  return { describe: () => label };
}

/** The holder of the current async context, read once per checkout. */
export function currentPoolHolder(): PoolHolder | undefined {
  return poolHolderStore.getStore();
}

// Span name by span context, for checkouts made outside any explicit holder
// (background jobs open a span; the checkout already records its trace parent).
// Weak, so a span that is never ended does not keep its entry alive.
const spanNamesByContext = new WeakMap<object, string>();

/** Called by the server tracer for every span it opens (tracing/eventLoopStall.ts). */
export function notePoolHolderSpan(context: object | null | undefined, name: string): void {
  if (context && typeof context === "object") spanNamesByContext.set(context, name);
}

function clampLabel(label: string): string {
  return label.length > MAX_HOLDER_LABEL_LENGTH ? `${label.slice(0, MAX_HOLDER_LABEL_LENGTH - 1)}…` : label;
}

/**
 * What an unattributed checkout ran, for its label: the `db_callsite` its last
 * statement ran under, else the exact hash of its last work statement (the
 * `query_exact_hash` traces carry; never the SQL text), plus the exact hash of
 * the first one when they differ. Read only when a snapshot is written.
 */
export interface UnattributedCheckoutHint {
  callsite?: string;
  queryHash?: string;
  /** exactHash of the first work statement on this checkout; shown when it differs from queryHash. */
  firstQueryHash?: string;
  /** Only BEGIN has run on the connection so far. */
  beginOnly?: boolean;
}

/**
 * The label of one checkout: its explicit holder, else the span it ran in,
 * else `unattributed`, refined by `hint` when it has one
 * (`unattributed:callsite=…`, or `unattributed:sql=<exact hash>[,first=<exact hash>]`). Prod 12-07: 1,351
 * unattributed holders in a deploy window, one held 12.6 s (#proj-deploy:#64).
 */
export function poolHolderLabel(
  holder: PoolHolder | undefined,
  traceParent: object | null | undefined,
  hint?: UnattributedCheckoutHint,
): string {
  if (holder) {
    try {
      const label = holder.describe();
      if (label) return clampLabel(label);
    } catch {
      // A holder that cannot describe itself falls through to the span name.
    }
  }
  const spanName = traceParent ? spanNamesByContext.get(traceParent) : undefined;
  if (spanName) return clampLabel(spanName);
  if (hint?.callsite) return clampLabel(`${UNATTRIBUTED_POOL_HOLDER}:callsite=${hint.callsite}`);
  if (hint?.queryHash) {
    const first = hint.firstQueryHash && hint.firstQueryHash !== hint.queryHash ? `,first=${hint.firstQueryHash}` : "";
    return `${UNATTRIBUTED_POOL_HOLDER}:sql=${hint.queryHash}${first}`;
  }
  if (hint?.beginOnly) return `${UNATTRIBUTED_POOL_HOLDER}:begin`;
  return UNATTRIBUTED_POOL_HOLDER;
}

export interface CheckedOutConnection {
  holder: string;
  heldMs: number;
}

export interface PoolQueueCounts {
  total: number;
  idle: number;
  waiting: number;
  max: number | null;
}

export interface PoolHolderSummary {
  holder: string;
  n: number;
  held_ms: number;
  max_ms: number;
}

export interface PoolQueueSnapshot {
  pool: string;
  total: number;
  idle: number;
  waiting: number;
  max: number | null;
  checked_out: number;
  /** Clients counted by the pool but not handed to anyone yet (handshake in progress). */
  connecting: number;
  oldest_held_ms: number;
  /** Queued checkouts since the previous line that did not write one (rate limit). */
  queued_since_last: number;
  /** Distinct holders among the checked-out connections. */
  holders: number;
  top_by_count: PoolHolderSummary[];
  top_by_held_ms: PoolHolderSummary[];
}

export function summarizePoolHolders(
  connections: readonly CheckedOutConnection[],
  top = POOL_QUEUE_SNAPSHOT_TOP,
): { holders: number; byCount: PoolHolderSummary[]; byHeldMs: PoolHolderSummary[] } {
  const byHolder = new Map<string, PoolHolderSummary>();
  for (const { holder, heldMs } of connections) {
    const entry = byHolder.get(holder) ?? { holder, n: 0, held_ms: 0, max_ms: 0 };
    entry.n += 1;
    entry.held_ms += heldMs;
    entry.max_ms = Math.max(entry.max_ms, heldMs);
    byHolder.set(holder, entry);
  }
  const all = [...byHolder.values()];
  const byCount = [...all].sort((a, b) => b.n - a.n || b.held_ms - a.held_ms || a.holder.localeCompare(b.holder)).slice(0, top);
  const byHeldMs = [...all].sort((a, b) => b.held_ms - a.held_ms || b.n - a.n || a.holder.localeCompare(b.holder)).slice(0, top);
  return { holders: all.length, byCount, byHeldMs };
}

export interface PoolQueueSnapshotter {
  /** A checkout of this pool has to wait. Writes a line unless one was written within the interval. */
  noteQueued(): void;
}

export interface PoolQueueSnapshotterOptions {
  pool: string;
  intervalMs: number;
  now: () => number;
  counts: () => PoolQueueCounts;
  /** Checked-out connections, and clients still connecting (no holder yet). */
  checkedOut: (nowMs: number) => { connections: CheckedOutConnection[]; connecting: number };
  log: (line: string) => void;
}

export function createPoolQueueSnapshotter(options: PoolQueueSnapshotterOptions): PoolQueueSnapshotter {
  const { intervalMs } = options;
  if (intervalMs <= 0) return { noteQueued() {} };
  let lastWrittenMs: number | null = null;
  let queuedSinceLast = 0;
  return {
    noteQueued() {
      const nowMs = options.now();
      if (lastWrittenMs !== null && nowMs - lastWrittenMs < intervalMs) {
        queuedSinceLast += 1;
        return;
      }
      lastWrittenMs = nowMs;
      const queuedBefore = queuedSinceLast;
      queuedSinceLast = 0;
      try {
        const counts = options.counts();
        const { connections, connecting } = options.checkedOut(nowMs);
        const { holders, byCount, byHeldMs } = summarizePoolHolders(connections);
        const snapshot: PoolQueueSnapshot = {
          pool: options.pool,
          total: counts.total,
          idle: counts.idle,
          waiting: counts.waiting,
          max: counts.max,
          checked_out: connections.length,
          connecting,
          oldest_held_ms: connections.reduce((max, c) => Math.max(max, c.heldMs), 0),
          queued_since_last: queuedBefore,
          holders,
          top_by_count: byCount,
          top_by_held_ms: byHeldMs,
        };
        options.log(`${POOL_QUEUE_SNAPSHOT_PREFIX} ${JSON.stringify(snapshot)}`);
      } catch {
        // Diagnostics must never affect a checkout.
      }
    },
  };
}
