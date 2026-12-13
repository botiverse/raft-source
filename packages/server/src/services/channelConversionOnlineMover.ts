import { currentDate } from "@botiverse/raft-shared";
import { and, eq, sql, type SQL } from "drizzle-orm";
import { createHash } from "node:crypto";
import { getDb, type DatabaseExecutor } from "../db/index";
import {
  attachments,
  attachmentTransferIntents,
  attachmentUploadReservations,
  attachmentUploadSessions,
  channelConversionJobs,
  channels,
  jointChannels,
  jointChannelServers,
  messages,
  tasks,
} from "../db/schema";
import { CONVERSION_RESOURCE_DESCRIPTORS, parseConversionProgress, type ConversionProgress, type ConversionResourceDescriptor, type OnlineMoverProgress } from "./channelConversionContracts";
import { lockChannelConversionResourceSharedInTransaction, recordConversionPhaseCommit } from "./channelConversionFenceService";
import { stableStringify, type ChannelConversionJob } from "./channelConversionPhaseContext";
import { lockConversionCreatorFirst, prepareOnlineMoveThreadsBatch } from "./channelConversionPreparation";
import { addTraceEvent } from "../tracing/semanticTrace";

/**
 * The online move's mover (step 4).
 *
 * After the start (phase `online_prepare_threads`) the mover first pairs the
 * source's threads and task conversations in batches (runOnlineMoveBatch:
 * prepareOnlineMoveThreadsBatch), then sets `online_move`.
 * In `online_move` every new row is written to the
 * canonical channel, its threads and task conversations; the rows written
 * before it are still in the source, its local threads and its local task
 * conversations. The mover moves them over in small transactions, NEWEST
 * FIRST (by seq for messages, created_at for the other families), until
 * nothing is left; then the job is `online_moved` (the switch, step 5,
 * consumes it). A cancel (`online_cancel`) moves everything back the other
 * way, OLDEST FIRST, before its final transaction restores the source.
 *
 * One batch is one transaction:
 *  - the conversion lock SHARED (writers' form), so the start, a cancel's
 *    final transaction and the switch (exclusive) exclude it; lock_timeout
 *    ONLINE_MOVE_BATCH_LOCK_TIMEOUT on every wait: a batch never queues
 *    writers or readers for long, it is skipped and retried;
 *  - the job row FOR UPDATE SKIP LOCKED: one mover per job at a time (every
 *    replica's worker runs it);
 *  - per resource family (CONVERSION_RESOURCE_DESCRIPTORS: messages, tasks,
 *    attachments incl. pending_channel_id, upload sessions, reservations,
 *    transfer intents), the next rows of the move's direction, locked in id
 *    order, SKIP LOCKED (a row someone holds is left for the next batch),
 *    moved with the same unchanged-content check and phase-ledger record as
 *    the fenced move (channelConversionResources);
 *  - statement_timeout ONLINE_MOVE_BATCH_STATEMENT_TIMEOUT: past it, busy,
 *    and the next batch is half the size.
 * The batch size adapts to the time the last batch took
 * (ONLINE_MOVE_BATCH_TARGET_MS). The cursor in job.progress.onlineMover
 * records the last row moved; the rows still to move are found again from
 * where they are, so a crashed or skipped batch resumes on its own.
 */

export const ONLINE_MOVE_BATCH_INITIAL_ROWS = 32;
export const ONLINE_MOVE_BATCH_MIN_ROWS = 8;
export const ONLINE_MOVE_BATCH_MAX_ROWS = 2048;
/** The time one batch transaction aims at; the next batch's size follows the last one's time. */
export const ONLINE_MOVE_BATCH_TARGET_MS = 250;
/** The sleep between two batches of one job (runOnlineMoveJob). */
export const ONLINE_MOVE_BATCH_THROTTLE_MS = 100;
/** How long a batch waits for any lock (the conversion lock, a row) before it gives up and is retried later. */
export const ONLINE_MOVE_BATCH_LOCK_TIMEOUT = "1s";
/**
 * How long one statement of a batch may run (SET LOCAL statement_timeout).
 * Moving a message's channel_id is a key update (idx_messages_channel_task_number),
 * so a reaction, a new thread or an attachment row on a message being moved
 * waits until the batch commits: past this the batch gives up (busy, nothing
 * changed) and the next one is half the size.
 */
export const ONLINE_MOVE_BATCH_STATEMENT_TIMEOUT = "3s";

export type OnlineMoveDirection = "forward" | "reverse";

export type OnlineMoveBatchResult =
  /** Rows moved; more may remain. */
  | { kind: "moved"; rows: number; ms: number; batchSize: number }
  /** Forward: nothing left to move, the job is now `online_moved`. */
  | { kind: "moved_all" }
  /** online_prepare_threads: these many threads and task conversations were paired; more may remain. */
  | { kind: "prepared"; subConversations: number; ms: number }
  /** online_prepare_threads: none was left without a pair (after this batch's pairs, if any), the job is now `online_move`. */
  | { kind: "prepared_all" }
  /** Reverse: nothing left that a batch moves; the cancel's final transaction runs next. */
  | { kind: "drained" }
  /** The conversion lock or the job row is held (a start, cancel, switch, or another replica's batch); nothing ran. */
  | { kind: "busy" }
  /** The job is not in a phase the mover drives. */
  | { kind: "idle" };

let batchObserverForTest: ((event: {
  direction: OnlineMoveDirection; rows: number; ms: number; batchSize: number; mappingMs: number; messagesMs: number; otherFamiliesMs: number;
}) => void) | null = null;
let beforeBatchCommitForTest: ((tx: DatabaseExecutor) => Promise<void>) | null = null;

/** Test seam: told every committed batch (direction, rows, time, size). */
export function setOnlineMoveBatchObserverForTest(observer: typeof batchObserverForTest): void {
  if (process.env.NODE_ENV !== "test") throw new Error("online move test seams are test-only");
  batchObserverForTest = observer;
}

/** Test seam: runs in a batch's transaction after its moves, before it commits (a crash or a racing writer). */
export function setBeforeOnlineMoveBatchCommitForTest(hook: typeof beforeBatchCommitForTest): void {
  if (process.env.NODE_ENV !== "test") throw new Error("online move test seams are test-only");
  beforeBatchCommitForTest = hook;
}

let threadsBatchSizeForTest: number | null = null;
/** Test seam: how many subconversations one online_prepare_threads batch pairs at most (null: ONLINE_PREPARE_THREADS_BATCH_SIZE). */
export function setOnlineThreadsBatchSizeForTest(size: number | null): void {
  if (process.env.NODE_ENV !== "test") throw new Error("online move test seams are test-only");
  threadsBatchSizeForTest = size;
}

let beforeThreadsBatchCommitForTest: ((tx: DatabaseExecutor) => Promise<void>) | null = null;
/** Test seam: runs in an online_prepare_threads batch's transaction after its pairs, before it commits. */
export function setBeforeOnlineThreadsBatchCommitForTest(hook: typeof beforeThreadsBatchCommitForTest): void {
  if (process.env.NODE_ENV !== "test") throw new Error("online move test seams are test-only");
  beforeThreadsBatchCommitForTest = hook;
}

/** The families in the order a batch moves them: messages last (see runOnlineMoveBatch). */
const MOVE_ORDER = [
  ...CONVERSION_RESOURCE_DESCRIPTORS.filter((descriptor) => descriptor.family !== "messages"),
  ...CONVERSION_RESOURCE_DESCRIPTORS.filter((descriptor) => descriptor.family === "messages"),
];

const RESOURCE_TABLES = {
  messages, tasks, attachments, upload_sessions: attachmentUploadSessions,
  upload_reservations: attachmentUploadReservations, transfer_intents: attachmentTransferIntents,
};

/**
 * Every (local, canonical) pair of an online move: the source and its
 * canonical channel; each host thread projection and its canonical thread
 * (its parent message in either channel); each host task conversation
 * projection and its canonical conversation (its task in either channel).
 * Each arm starts from the two channels and walks primary keys and unique
 * keys from there: threads by parent_channel_id (idx_channels_parent_channel),
 * tasks by channel_id (idx_tasks_channel_created), then the conversations by
 * primary key through an ARRAY of their ids (a join would merge against all of
 * idx_channels_task_id: Tenny's replica plan, 82 ms of 91), its joint by canonical_channel_id (idx_joint_channels_canonical),
 * the host's projection by (joint, server) (the primary key). Read once per
 * batch (loadOnlineMoveMapping) and handed to every family's statement as
 * two arrays.
 */
export function onlineMoveMappingSql(job: Pick<ChannelConversionJob, "serverId" | "sourceChannelId">, canonicalChannelId: string): SQL {
  return sql`
    SELECT ${job.sourceChannelId}::uuid AS local_id, ${canonicalChannelId}::uuid AS canonical_id
    UNION ALL
    SELECT projection.local_channel_id, authority.canonical_channel_id
      FROM ${channels} thread
      JOIN ${messages} parent ON parent.id = thread.parent_message_id
      JOIN ${jointChannels} authority ON authority.canonical_channel_id = thread.id
      JOIN ${jointChannelServers} projection ON projection.joint_channel_id = authority.id AND projection.server_id = ${job.serverId}
     WHERE thread.parent_channel_id IN (${job.sourceChannelId}::uuid, ${canonicalChannelId}::uuid) AND thread.type = 'thread'
       AND parent.channel_id IN (${job.sourceChannelId}::uuid, ${canonicalChannelId}::uuid)
       AND projection.status = 'active' AND projection.role = 'host'
    UNION ALL
    SELECT projection.local_channel_id, authority.canonical_channel_id
      FROM ${channels} conversation
      JOIN ${tasks} task ON task.id = conversation.task_id AND task.conversation_channel_id = conversation.id
      JOIN ${jointChannels} authority ON authority.canonical_channel_id = conversation.id
      JOIN ${jointChannelServers} projection ON projection.joint_channel_id = authority.id AND projection.server_id = ${job.serverId}
     WHERE conversation.id = ANY(ARRAY(
             SELECT candidate.conversation_channel_id FROM ${tasks} candidate
              WHERE candidate.channel_id IN (${job.sourceChannelId}::uuid, ${canonicalChannelId}::uuid)
                AND candidate.conversation_channel_id IS NOT NULL))
       AND conversation.type = 'task' AND task.channel_id IN (${job.sourceChannelId}::uuid, ${canonicalChannelId}::uuid)
       AND projection.status = 'active' AND projection.role = 'host'`;
}

/** An online move's (local, canonical) pairs, as two parallel arrays. */
export type OnlineMoveMapping = { local: string[]; canonical: string[] };

/** The online move's mapping (onlineMoveMappingSql), read once. */
export async function loadOnlineMoveMapping(
  tx: DatabaseExecutor,
  job: Pick<ChannelConversionJob, "serverId" | "sourceChannelId">,
  canonicalChannelId: string,
): Promise<OnlineMoveMapping> {
  const result = await tx.execute(sql`SELECT local_id::text AS local_id, canonical_id::text AS canonical_id FROM (${onlineMoveMappingSql(job, canonicalChannelId)}) pairs`);
  const rows = result.rows as Array<{ local_id: string; canonical_id: string }>;
  return { local: rows.map((row) => row.local_id), canonical: rows.map((row) => row.canonical_id) };
}

/** The mapping as a statement's `mapping` CTE: two array parameters, unnested. */
function mappingValuesSql(mapping: OnlineMoveMapping): SQL {
  return sql`SELECT pair.local_id, pair.canonical_id
    FROM unnest(${`{${mapping.local.join(",")}}`}::uuid[], ${`{${mapping.canonical.join(",")}}`}::uuid[]) AS pair(local_id, canonical_id)`;
}

/**
 * Moving back, a task whose conversation is still the joint (canonical) one
 * stays: its task row moving to the source would make the canonical
 * conversation's parent the source too, next to the local one (one live
 * conversation per task and parent). The cancel's final transaction re-keys
 * it to its local conversation first (rollbackConversionToSource). Forward,
 * every task moves (its canonical conversation keeps the canonical parent).
 */
function familyFilter(descriptor: ConversionResourceDescriptor, direction: OnlineMoveDirection): SQL {
  if (descriptor.family !== "tasks" || direction === "forward") return sql`true`;
  return sql`NOT EXISTS (
    SELECT 1 FROM ${jointChannels} task_joint WHERE task_joint.canonical_channel_id = resource.conversation_channel_id)`;
}

/**
 * How a family's rows are picked per channel of the mapping, each arm one
 * index probe (a LATERAL per mapping row, LIMIT `limit`), never an OR across
 * columns and never a scan of the table:
 *  - messages: newest first by seq (idx_messages_channel_seq), oldest first back;
 *  - tasks: newest first by (created_at, id) (idx_tasks_channel_created), oldest first back;
 *  - attachments: any order, on channel_id (idx_attachments_channel) and,
 *    as a second arm, pending_channel_id (idx_attachments_pending_channel), deduplicated;
 *  - upload sessions: any order, on channel_id (idx_attachment_upload_sessions_channel);
 *  - upload reservations, transfer intents: any order, on channel_id
 *    (idx_attachment_upload_reservations_channel, idx_attachment_transfer_intents_channel,
 *    built CONCURRENTLY by the post-migration index guard).
 * The order matters for messages (U3: a badge never skips a moved unread
 * message) and is kept for tasks; the other families are moved whole either
 * way, so they take whatever order their index gives.
 */
type FamilyPick = { order: SQL | null; arms: Array<SQL>; channelIndex: boolean };

function familyPick(descriptor: ConversionResourceDescriptor, direction: OnlineMoveDirection): FamilyPick {
  if (descriptor.family === "messages") {
    return { order: direction === "forward" ? sql`seq DESC` : sql`seq ASC`, arms: [sql.raw("channel_id")], channelIndex: true };
  }
  if (descriptor.family === "tasks") {
    return { order: direction === "forward" ? sql`created_at DESC, id DESC` : sql`created_at ASC, id ASC`, arms: [sql.raw("channel_id")], channelIndex: true };
  }
  return {
    order: null,
    arms: descriptor.pendingChannel ? [sql.raw("channel_id"), sql.raw("pending_channel_id")] : [sql.raw("channel_id")],
    channelIndex: true,
  };
}

/** The sort key columns an ordered family's arm returns, to order the arms' union by. */
function sortColumns(descriptor: ConversionResourceDescriptor): SQL {
  return descriptor.family === "messages" ? sql`r.seq` : sql`r.created_at`;
}

/**
 * @internal The one statement a batch runs per family (exported for the
 * rendered-SQL and EXPLAIN measurement): the next `limit` rows of the move's
 * direction, picked per mapping channel through an index (familyPick), locked
 * in id order (FOR UPDATE of the picked rows by primary key), moved, and
 * returned before and after for the unchanged-content check.
 */
export function buildMoveFamilySql(
  mapping: OnlineMoveMapping,
  descriptor: ConversionResourceDescriptor,
  direction: OnlineMoveDirection,
  limit: number,
): SQL {
  const table = RESOURCE_TABLES[descriptor.family];
  const fromColumn = direction === "forward" ? sql.raw("local_id") : sql.raw("canonical_id");
  const toColumn = direction === "forward" ? sql.raw("canonical_id") : sql.raw("local_id");
  const pick = familyPick(descriptor, direction);
  const filter = familyFilter(descriptor, direction);
  const arms = pick.arms.map((column) => pick.channelIndex ? sql`
      SELECT r.id, mapping.${fromColumn} AS from_id, mapping.${toColumn} AS to_id${pick.order ? sql`, ${sortColumns(descriptor)} AS sort_key, r.id AS sort_id` : sql``}
        FROM mapping
        CROSS JOIN LATERAL (
          SELECT resource.* FROM ${table} resource
           WHERE resource.${column} = mapping.${fromColumn} AND ${filter}
           ${pick.order ? sql`ORDER BY ${pick.order}` : sql``}
           LIMIT ${limit}
        ) r` : sql`
      SELECT resource.id, mapping.${fromColumn} AS from_id, mapping.${toColumn} AS to_id
        FROM ${table} resource
        JOIN mapping ON resource.${column} = mapping.${fromColumn}
       WHERE ${filter}
       LIMIT ${limit}`);
  const picked = pick.order
    ? sql`SELECT arm.id, arm.from_id, arm.to_id FROM (${sql.join(arms, sql` UNION ALL `)}) arm
       ORDER BY arm.sort_key ${direction === "forward" ? sql`DESC` : sql`ASC`}, arm.sort_id ${direction === "forward" ? sql`DESC` : sql`ASC`}
       LIMIT ${limit}`
    // Both arms can find one attachment (channel_id and pending_channel_id the same): once.
    : sql`SELECT DISTINCT ON (arm.id) arm.id, arm.from_id, arm.to_id FROM (${sql.join(arms, sql` UNION ALL `)}) arm
       ORDER BY arm.id
       LIMIT ${limit}`;
  const { pendingChannel } = descriptor;
  return sql`
    WITH mapping AS (${mappingValuesSql(mapping)}),
    candidates AS MATERIALIZED (${picked}),
    locked AS MATERIALIZED (
      SELECT resource.id, candidates.from_id, candidates.to_id, to_jsonb(resource) AS before_row
        FROM ${table} resource
        JOIN candidates ON candidates.id = resource.id
       -- By primary key: the picked ids as one array (an InitPlan), so the
       -- planner never hash-joins the whole table against the candidates.
       WHERE resource.id = ANY(ARRAY(SELECT candidates.id FROM candidates))
         AND (resource.channel_id = candidates.from_id
          ${pendingChannel ? sql`OR resource.pending_channel_id = candidates.from_id` : sql``})
       ORDER BY resource.id
       -- SKIP LOCKED: a row another transaction holds (a reader's FOR KEY
       -- SHARE on a parent message, a reaction's foreign key, a thread
       -- creator) waits for the next batch instead. A mark-read locks
       -- parent messages in thread order, not id order: waiting for them
       -- here closed deadlock cycles. The mover never waits on a row it moves.
       FOR UPDATE OF resource SKIP LOCKED
    ),
    moved AS (
      UPDATE ${table} resource
         SET channel_id = CASE WHEN resource.channel_id = locked.from_id THEN locked.to_id ELSE resource.channel_id END
           ${pendingChannel ? sql`, pending_channel_id = CASE WHEN resource.pending_channel_id = locked.from_id THEN locked.to_id ELSE resource.pending_channel_id END` : sql``}
        FROM locked
       WHERE resource.id = locked.id
      RETURNING resource.id, locked.before_row, to_jsonb(resource) AS after_row
    )
    SELECT moved.id::text AS id, moved.before_row, moved.after_row
      FROM moved
     ORDER BY moved.id`;
}

/**
 * The next `limit` rows of one family to move in `direction`, moved (see
 * buildMoveFamilySql); their content (everything but the namespace columns)
 * must be unchanged by the move. Returns the moved rows' (id, seq) for the cursor.
 */
async function moveFamilyRows(
  tx: DatabaseExecutor,
  job: ChannelConversionJob,
  mapping: OnlineMoveMapping,
  descriptor: ConversionResourceDescriptor,
  direction: OnlineMoveDirection,
  limit: number,
  ledger: { phase: string; batchKey: string },
): Promise<Array<{ id: string; seq: string | null }>> {
  const result = await tx.execute(buildMoveFamilySql(mapping, descriptor, direction, limit));
  const rows = result.rows as Array<{ id: string; before_row: Record<string, unknown>; after_row: Record<string, unknown> }>;
  // As the fenced move (moveResourceBatch): namespace changes only.
  const content = rows.map((row) => {
    const { channel_id: _beforeChannel, pending_channel_id: _beforePending, server_id: _beforeServer, ...before } = row.before_row;
    const { channel_id: _afterChannel, pending_channel_id: _afterPending, server_id: _afterServer, ...after } = row.after_row;
    if (stableStringify(before) !== stableStringify(after)) throw new Error(`online move changed ${descriptor.family} content`);
    return before;
  });
  if (rows.length) {
    await recordConversionPhaseCommit(tx, {
      jobId: job.id, conversionEpoch: job.conversionEpoch, phase: ledger.phase,
      batchKey: `${ledger.batchKey}:${descriptor.family}`, sourceCount: rows.length, targetCount: rows.length,
      checksumInput: stableStringify(content),
    });
  }
  return rows.map((row) => ({ id: row.id, seq: row.before_row.seq === undefined ? null : String(row.before_row.seq) }));
}

/**
 * How many rows of the move's direction remain (every family, any order),
 * counted up to `cap`, through the same per-channel index arms as a batch.
 * Forward: in the source and its local faces; reverse: in the canonical
 * channel and its threads and conversations (the tasks a reverse batch
 * leaves for the final transaction counted only with `includeHeldTasks`).
 */
export async function countOnlineMoveRemaining(
  tx: DatabaseExecutor,
  job: Pick<ChannelConversionJob, "serverId" | "sourceChannelId">,
  canonicalChannelId: string,
  direction: OnlineMoveDirection,
  cap: number,
  options: { includeHeldTasks?: boolean; mapping?: OnlineMoveMapping } = {},
): Promise<number> {
  const mapping = mappingValuesSql(options.mapping ?? await loadOnlineMoveMapping(tx, job, canonicalChannelId));
  const fromColumn = direction === "forward" ? sql.raw("local_id") : sql.raw("canonical_id");
  let total = 0;
  for (const descriptor of CONVERSION_RESOURCE_DESCRIPTORS) {
    const table = RESOURCE_TABLES[descriptor.family];
    const filter = options.includeHeldTasks ? sql`true` : familyFilter(descriptor, direction);
    const limit = cap - total + 1;
    const pick = familyPick(descriptor, direction);
    const arms = pick.arms.map((column) => pick.channelIndex ? sql`
      SELECT r.id FROM mapping CROSS JOIN LATERAL (
        SELECT resource.id FROM ${table} resource WHERE resource.${column} = mapping.${fromColumn} AND ${filter} LIMIT ${limit}
      ) r` : sql`
      SELECT resource.id FROM ${table} resource JOIN mapping ON resource.${column} = mapping.${fromColumn} WHERE ${filter} LIMIT ${limit}`);
    const result = await tx.execute(sql`
      WITH mapping AS (${mapping})
      SELECT count(*)::int AS count FROM (
        SELECT DISTINCT arm.id FROM (${sql.join(arms, sql` UNION ALL `)}) arm LIMIT ${limit}
      ) bounded`);
    total += Number((result.rows[0] as { count?: unknown } | undefined)?.count ?? 0);
    if (total > cap) return total;
  }
  return total;
}

function moverProgress(progress: ConversionProgress, direction: OnlineMoveDirection): OnlineMoverProgress {
  const current = progress.onlineMover;
  if (current && current.direction === direction) return current;
  return { direction, batchSize: ONLINE_MOVE_BATCH_INITIAL_ROWS, batches: 0, moved: 0, cursor: null };
}

/** The next batch's size: the last one's, scaled to the target time, at most doubling or halving. */
export function nextOnlineMoveBatchSize(size: number, ms: number): number {
  const scaled = ms > 0 ? Math.round(size * ONLINE_MOVE_BATCH_TARGET_MS / ms) : size * 2;
  const bounded = Math.min(size * 2, Math.max(Math.floor(size / 2), scaled));
  return Math.min(ONLINE_MOVE_BATCH_MAX_ROWS, Math.max(ONLINE_MOVE_BATCH_MIN_ROWS, bounded));
}

function isStatementTimeout(error: unknown): boolean {
  for (let current: unknown = error, depth = 0; current && depth < 5; depth += 1) {
    if ((current as { code?: unknown }).code === "57014") return true;
    current = (current as { cause?: unknown }).cause;
  }
  return false;
}

/** After a batch ran out of statement time (its transaction rolled back): halve the stored batch size, never below the minimum. */
async function halveOnlineMoveBatchSize(jobId: string): Promise<void> {
  await getDb().transaction(async (tx) => {
    await tx.execute(sql`SELECT set_config('lock_timeout', ${ONLINE_MOVE_BATCH_LOCK_TIMEOUT}, true)`);
    const [job] = await tx.select({ progress: channelConversionJobs.progress, phase: channelConversionJobs.phase }).from(channelConversionJobs)
      .where(eq(channelConversionJobs.id, jobId)).for("update", { skipLocked: true }).limit(1);
    if (!job) return;
    const progress = parseConversionProgress(job.progress);
    const direction: OnlineMoveDirection = job.phase === "online_cancel" ? "reverse" : "forward";
    const mover = moverProgress(progress, direction);
    await tx.update(channelConversionJobs).set({
      progress: { ...progress, onlineMover: { ...mover, batchSize: Math.max(ONLINE_MOVE_BATCH_MIN_ROWS, Math.floor(mover.batchSize / 2)) } },
    }).where(eq(channelConversionJobs.id, jobId));
  }).catch((error: unknown) => {
    console.warn("[ChannelConversionOnlineMover] halving the batch size failed; the next batch keeps its size", { jobId, error });
  });
}

function isLockWaitAbort(error: unknown): boolean {
  for (let current: unknown = error, depth = 0; current && depth < 5; depth += 1) {
    const code = (current as { code?: unknown }).code;
    if (code === "55P03" || code === "40P01") return true;
    current = (current as { cause?: unknown }).cause;
  }
  return false;
}

/**
 * One batch of an online move's job, in its own transaction (see the module
 * comment). `online_move`: forward, newest first; when nothing is left, the
 * job becomes `online_moved`. `online_cancel`: back, oldest first; when
 * nothing is left a batch moves, "drained" (the caller runs the cancel's
 * final transaction). Any other phase: "idle".
 */
/**
 * A step that commits ends both runs an online move's failure bound counts
 * (onlineMoveFailures, onlineMoveBusy: ONLINE_MOVE_MAX_FAILURES and
 * ONLINE_MOVE_MAX_BUSY): the keys to spread into its progress, none when both are zero.
 */
export function onlineMoveCountsReset(progress: { onlineMoveFailures?: number; onlineMoveBusy?: number }): { onlineMoveFailures?: 0; onlineMoveBusy?: 0 } {
  return {
    ...(progress.onlineMoveFailures ? { onlineMoveFailures: 0 as const } : {}),
    ...(progress.onlineMoveBusy ? { onlineMoveBusy: 0 as const } : {}),
  };
}

export async function runOnlineMoveBatch(jobId: string): Promise<OnlineMoveBatchResult> {
  const [routing] = await getDb().select({
    serverId: channelConversionJobs.serverId, sourceChannelId: channelConversionJobs.sourceChannelId,
    phase: channelConversionJobs.phase, createdByUserId: channelConversionJobs.createdByUserId,
  }).from(channelConversionJobs).where(eq(channelConversionJobs.id, jobId)).limit(1);
  if (!routing) return { kind: "idle" };
  const startedAt = performance.now();
  try {
    return await getDb().transaction(async (tx) => {
      await tx.execute(sql`SELECT set_config('lock_timeout', ${ONLINE_MOVE_BATCH_LOCK_TIMEOUT}, true),
        set_config('statement_timeout', ${ONLINE_MOVE_BATCH_STATEMENT_TIMEOUT}, true)`);
      // A thread-pairing batch: the creator's users row, then the host's
      // servers row, before the fence and the job row (lockConversionCreatorFirst),
      // under this batch's lock_timeout (a busy row is this batch's busy). Read
      // unlocked: a job found in that phase below that was not read in it here
      // (a phase changed meanwhile) waits for the next batch.
      const pairs = routing.phase === "online_prepare_threads";
      if (pairs) await lockConversionCreatorFirst(tx, routing);
      await lockChannelConversionResourceSharedInTransaction(tx, routing.serverId, routing.sourceChannelId);
      const [job] = await tx.select().from(channelConversionJobs)
        .where(and(eq(channelConversionJobs.id, jobId), eq(channelConversionJobs.status, "running")))
        .for("update", { skipLocked: true }).limit(1);
      if (!job) {
        const [exists] = await tx.select({ id: channelConversionJobs.id }).from(channelConversionJobs)
          .where(and(eq(channelConversionJobs.id, jobId), eq(channelConversionJobs.status, "running"))).limit(1);
        return exists ? { kind: "busy" } : { kind: "idle" };
      }
      if (job.phase === "online_prepare_threads" && !pairs) return { kind: "idle" };
      if (job.phase === "online_prepare_threads" && job.canonicalChannelId) {
        return await runOnlineThreadsBatch(tx, job, startedAt);
      }
      if ((job.phase !== "online_move" && job.phase !== "online_cancel") || !job.canonicalChannelId) return { kind: "idle" };
      const direction: OnlineMoveDirection = job.phase === "online_move" ? "forward" : "reverse";
      const progress = parseConversionProgress(job.progress);
      const mover = moverProgress(progress, direction);
      const ledger = { phase: job.phase, batchKey: `${direction}:${mover.batches}` };
      let moved = 0;
      let cursor: OnlineMoverProgress["cursor"] = mover.cursor;
      const mappingAt = performance.now();
      const mapping = await loadOnlineMoveMapping(tx, job, job.canonicalChannelId);
      const split = { mappingMs: performance.now() - mappingAt, messagesMs: 0, otherFamiliesMs: 0 };
      // Messages last: their row locks (a key update: reactions, new threads
      // and attachments on a moving message wait for the commit) are held
      // only for their own statement, not for the other families'.
      for (const descriptor of MOVE_ORDER) {
        const familyAt = performance.now();
        const rows = await moveFamilyRows(tx, job, mapping, descriptor, direction, mover.batchSize, ledger);
        if (descriptor.family === "messages") split.messagesMs += performance.now() - familyAt;
        else split.otherFamiliesMs += performance.now() - familyAt;
        moved += rows.length;
        const last = rows.at(-1);
        if (last && descriptor.family === "messages") cursor = { family: descriptor.family, id: last.id, seq: last.seq };
        else if (last && !cursor) cursor = { family: descriptor.family, id: last.id, seq: null };
      }
      if (moved === 0) {
        // Rows skipped because another transaction holds them are not moved
        // yet: busy (the next batch takes them), not finished.
        if (direction === "reverse") {
          return await countOnlineMoveRemaining(tx, job, job.canonicalChannelId, "reverse", 0, { mapping }) > 0 ? { kind: "busy" } : { kind: "drained" };
        }
        // Nothing a batch moves: the source and its local faces hold nothing
        // more (every family; today's verify). The route stays canonical.
        const remaining = await countOnlineMoveRemaining(tx, job, job.canonicalChannelId, "forward", 0, { mapping });
        if (remaining > 0) return { kind: "busy" };
        const movedAt = currentDate();
        await recordConversionPhaseCommit(tx, {
          // A job the switch sent back (more late rows than it moves) finishes again: its own key.
          jobId: job.id, conversionEpoch: job.conversionEpoch, phase: "online_move",
          batchKey: progress.onlineSwitchReturns ? `moved_all:${progress.onlineSwitchReturns}` : "moved_all",
          sourceCount: mover.moved, targetCount: mover.moved, checksumInput: `${job.id}:${mover.moved}:moved_all`,
        });
        await tx.update(channelConversionJobs).set({
          phase: "online_moved",
          progress: { ...progress, onlineMover: { ...mover, finishedAt: movedAt.toISOString() }, ...onlineMoveCountsReset(progress) },
          updatedAt: movedAt,
        }).where(eq(channelConversionJobs.id, job.id));
        addTraceEvent("server.channel_conversion.online_move.moved_all", {
          job_id: job.id, channel_id: job.sourceChannelId, batches: mover.batches, rows_moved: mover.moved,
        });
        return { kind: "moved_all" };
      }
      await beforeBatchCommitForTest?.(tx);
      const ms = performance.now() - startedAt;
      const nextSize = nextOnlineMoveBatchSize(mover.batchSize, ms);
      const now = currentDate();
      await tx.update(channelConversionJobs).set({
        progress: {
          ...progress,
          // A batch that commits ends a run of failures (ONLINE_MOVE_MAX_FAILURES).
          ...onlineMoveCountsReset(progress),
          onlineMover: {
            ...mover,
            batchSize: nextSize,
            batches: mover.batches + 1,
            moved: mover.moved + moved,
            cursor,
            lastBatchMs: Math.round(ms),
            lastBatchAt: now.toISOString(),
            checksum: createHash("sha256").update(`${mover.checksum ?? ""}:${ledger.batchKey}:${moved}`).digest("hex"),
          },
        },
        updatedAt: now,
      }).where(eq(channelConversionJobs.id, job.id));
      addTraceEvent("server.channel_conversion.online_move.batch", {
        job_id: job.id, channel_id: job.sourceChannelId, direction, batch_index: mover.batches,
        rows_moved: moved, batch_size: mover.batchSize, next_batch_size: nextSize, duration_ms: Math.round(ms),
        mapping_ms: Math.round(split.mappingMs), messages_ms: Math.round(split.messagesMs), other_families_ms: Math.round(split.otherFamiliesMs),
      });
      batchObserverForTest?.({ direction, rows: moved, ms, batchSize: mover.batchSize, ...split });
      return { kind: "moved", rows: moved, ms, batchSize: mover.batchSize };
    });
  } catch (error) {
    const timedOut = isStatementTimeout(error);
    if (isLockWaitAbort(error) || timedOut) {
      addTraceEvent("server.channel_conversion.online_move.batch_busy", {
        job_id: jobId, channel_id: routing.sourceChannelId, duration_ms: Math.round(performance.now() - startedAt),
        reason: timedOut ? "statement_timeout" : "lock_wait",
      });
      // Too much for one statement's time: the next batch is half the size.
      if (timedOut) await halveOnlineMoveBatchSize(jobId);
      return { kind: "busy" };
    }
    throw error;
  }
}

/**
 * One online_prepare_threads batch in the mover batch's transaction (the
 * conversion lock shared, the job row FOR UPDATE, the batch's lock and
 * statement limits): the next unpaired subconversations paired
 * (prepareOnlineMoveThreadsBatch), and progress.threadsPrepared counted up;
 * none left: the job moves on to `online_move` (message moving, as before).
 * Progress keeps a count and a display cursor only, never a list: the
 * mapping is read from the projection rows wherever it is needed
 * (loadOnlineMoveMapping, once per batch).
 */
async function runOnlineThreadsBatch(tx: DatabaseExecutor, job: ChannelConversionJob, startedAt: number): Promise<OnlineMoveBatchResult> {
  const progress = parseConversionProgress(job.progress);
  const before = progress.threadsPrepared ?? 0;
  const result = await prepareOnlineMoveThreadsBatch(tx, job, before, threadsBatchSizeForTest ?? undefined);
  const paired = result.kind === "prepared" ? result.threads + result.taskConversations : 0;
  // Every unpaired subconversation is held by a writer this instant (SKIP
  // LOCKED): nothing done, the next batch takes them.
  if (result.kind === "all_held") return { kind: "busy" };
  if (result.kind === "prepared") await beforeThreadsBatchCommitForTest?.(tx);
  const threadsPrepared = before + paired;
  const now = currentDate();
  const ms = performance.now() - startedAt;
  const done = result.kind === "none_left" || result.noneLeft;
  if (done) {
    await recordConversionPhaseCommit(tx, {
      jobId: job.id, conversionEpoch: job.conversionEpoch, phase: "online_prepare_threads", batchKey: "prepared_all",
      sourceCount: threadsPrepared, targetCount: threadsPrepared, checksumInput: `${job.id}:${threadsPrepared}:prepared_all`,
    });
  }
  // The cursor is only shown while batches run; once all are prepared it is
  // dropped, so the job's progress keeps no subconversation id.
  const { threadCursor: _threadCursor, ...kept } = progress;
  await tx.update(channelConversionJobs).set({
    ...(done ? { phase: "online_move" as const } : {}),
    progress: {
      ...(done ? kept : progress),
      ...onlineMoveCountsReset(progress),
      threadsPrepared,
      ...(result.kind === "prepared" && !done ? { threadCursor: result.lastId } : {}),
      ...(done ? { threadsPreparedAt: now.toISOString() } : {}),
    },
    updatedAt: now,
  }).where(eq(channelConversionJobs.id, job.id));
  if (result.kind === "prepared") {
    addTraceEvent("server.channel_conversion.online_move.threads_batch", {
      job_id: job.id, channel_id: job.sourceChannelId, threads: result.threads, task_conversations: result.taskConversations,
      threads_prepared: threadsPrepared, duration_ms: Math.round(ms),
    });
  }
  if (done) {
    addTraceEvent("server.channel_conversion.online_move.threads_prepared", {
      job_id: job.id, channel_id: job.sourceChannelId, threads_prepared: threadsPrepared,
    });
    return { kind: "prepared_all" };
  }
  return { kind: "prepared", subConversations: paired, ms };
}

/**
 * The switch's late rows (finishOnlineMoveSwitch): whatever is still in the
 * source and its local faces under the switch's exclusive conversion lock,
 * moved forward in its transaction, each family at most `limit` rows (the
 * caller counted at most `limit` in all), with the batches' content check and
 * ledger. Rows another transaction holds are skipped (SKIP LOCKED): the
 * caller counts again. Returns how many moved.
 */
export async function moveOnlineMoveLateRows(
  tx: DatabaseExecutor,
  job: ChannelConversionJob,
  canonicalChannelId: string,
  limit: number,
  options: { mapping?: OnlineMoveMapping; batchKey: string },
): Promise<number> {
  const pairs = options.mapping ?? await loadOnlineMoveMapping(tx, job, canonicalChannelId);
  let moved = 0;
  for (const descriptor of MOVE_ORDER) {
    moved += (await moveFamilyRows(tx, job, pairs, descriptor, "forward", limit, { phase: "online_move", batchKey: options.batchKey })).length;
  }
  return moved;
}

/**
 * The ids of every online job a conversion task drives (the online half of
 * conversionJobNeedsDriving, channelConversionTasks.ts), oldest update first:
 * the mover's (online_prepare_threads, online_move forward, online_cancel back), the switch's
 * (online_moved) and the cleanup after it (online_switched).
 */
export async function listOnlineMoveJobIds(limit: number): Promise<string[]> {
  const rows = await getDb().select({ id: channelConversionJobs.id }).from(channelConversionJobs)
    .where(and(eq(channelConversionJobs.status, "running"), sql`${channelConversionJobs.phase} IN ('online_prepare_threads', 'online_move', 'online_moved', 'online_cancel', 'online_switched')`))
    .orderBy(channelConversionJobs.updatedAt).limit(limit);
  return rows.map((row) => row.id);
}
