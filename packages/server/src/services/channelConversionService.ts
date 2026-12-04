import { isAgentLoungeChannel } from "./agentLoungeService";
import { assertJointAdmission } from "./jointChannelLimitService";
import { countChannelParties, EXTERNAL_CHANNEL_MAX_SLOTS } from "./externalChannelLimitService";
import { announceJointInvitesForJoints } from "./listChangedRealtime";
import { currentDate, isActiveChannelConversionJob, noopTracer, projectConversionState, type ChannelConversionCommandView, type ChannelConversionJobView, type ChannelConversionState, type TraceContext, type Tracer } from "@botiverse/raft-shared";
import { and, desc, eq, inArray, isNull, sql } from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";
import { createHash, randomUUID } from "node:crypto";
import type { Server as SocketServer } from "socket.io";
import { getDb, type DatabaseExecutor, type DatabaseTransaction } from "../db/index";
import {
  attestedSendPendingDrafts,
  channelAgents,
  channelConversionCommands,
  channelConversionFences,
  channelConversionJobs,
  channelHumans,
  channels,
  externalChannelBindings,
  jointChannels,
  jointChannelServers,
  messageMentions,
  messages,
  serverMembers,
  servers,
  shareArtifacts,
  tasks,
  workflowInstances
} from "../db/schema";
import {
  freezeActionCardsForConversion,
  isActionCardConversionMutationForTest,
  requireActionCardReconfirmationAfterCutover,
  unfreezeActionCardsAfterCancellation
} from "./actionCardConversionService";
import { applyChannelConversionAudienceRealtimeCutover, audienceCutover, conversionScopeThreadIds, discoverConversionResiduePrincipals, finalize, getChannelConversionAudienceCutover, handOffExternalConnect, residualCleanup } from "./channelConversionAudience";
import {
  CONVERSION_RESOURCE_DESCRIPTORS,
  parseConversionProgress,
  type ConversionProgress
} from "./channelConversionContracts";
import {
  acquireChannelConversionFence,
  conversionJobRefusesWriters,
  getActiveChannelConversionFence,
  lockChannelConversionResourceInTransaction,
  lockChannelConversionResourceSharedInTransaction,
  onlineDrainGateHolds,
  recordConversionPhaseCommit,
  probeChannelConversionResourceLockFree,
  releaseChannelConversionFence,
  withChannelConversionResourceBoundedLock,
  withChannelConversionResourceTryLock
} from "./channelConversionFenceService";
import { ChannelConversionBusyError, ChannelConversionError, conversionTraceAttrs, stableStringify, stateForLegacyPhase, type ChannelConversionJob, type ChannelConversionPhase } from "./channelConversionPhaseContext";
import { assertNoActiveAttachmentTransfers, carryTaskNumberHighWater, ChannelConversionUploadsInFlightError, moveParentMessages, moveThreadMessages, prepare, prepareExternalBindingsForChannelConversion, onlineMoveAbortContext, OnlineMoveStartBudget, OnlineMoveStartBudgetExceededError, onlineMoveStatementCapMs, prepareOnlineMove, prepareTasks, prepareThreads, verify } from "./channelConversionPreparation";
import { CHANNEL_CONVERSION_ONLINE_GATED_SWITCH_FEATURE_FLAG_KEY, CHANNEL_CONVERSION_ONLINE_MOVE_FEATURE_FLAG_KEY, EXTERNAL_CONNECT_ONLINE_MOVE_FEATURE_FLAG_KEY, evaluateFeatureFlag } from "./featureFlagService";
import { conversionResourceTable, restoreConversionResources } from "./channelConversionResources";
import { countOnlineMoveRemaining, loadOnlineMoveMapping, moveOnlineMoveLateRows, onlineMoveCountsReset, runOnlineMoveBatch, ONLINE_MOVE_BATCH_THROTTLE_MS } from "./channelConversionOnlineMover";
import { isOnlineMovePhase, type OnlineMoveRoutedPhase } from "./channelConversionReadScope";
import { lockJointHumanAdmissionSource, lockJointHumanMembershipJoints, lockJointUsersFirst, prepareJointHumanMembershipMirror } from "./jointHumanMembershipMirror";
import { addTraceEvent, errorClassOf, recordTraceEvent } from "../tracing/semanticTrace";
export { applyChannelConversionAudienceRealtimeCutover, getChannelConversionAudienceCutover, replayResidualCleanupForTest, setAudienceCleanupMutationForTest, type ChannelConversionAudienceCutover } from "./channelConversionAudience";
export { ChannelConversionBusyError, ChannelConversionError } from "./channelConversionPhaseContext";
export { assertNoActiveAttachmentTransfersBeforeAdmission, ChannelConversionUploadsInFlightError } from "./channelConversionPreparation";
export { CHANNEL_CONVERSION_BATCH_SIZE } from "./channelConversionResources";

export type { ChannelConversionPhase } from "./channelConversionPhaseContext";
export type ChannelConversionPrivacyRevalidator = (input: {
  serverId: string;
  channelId: string;
  now: Date;
}) => Promise<readonly { kind: string; reason?: string }[]>;
type ChannelConversionReceipt = ChannelConversionJob & { canCancel: boolean };
type ChannelConversionTraceOutcome = "ok" | "failed" | "timeout";
export type ChannelConversionPreJobPhase =
  | "source_lookup"
  | "active_job_check"
  | "eligibility_check"
  | "upload_check"
  | "scope_size_check"
  | "source_lock"
  | "job_insert";
type ChannelConversionEligibilitySubcheck = "direct_task" | "thread_task";
export type ChannelConversionPreJobTrace = (event: {
  phase: ChannelConversionPreJobPhase;
  outcome: "started" | "ok" | "failed";
  errorClass?: string;
  eligibilitySubcheck?: ChannelConversionEligibilitySubcheck;
}) => void;

/** A request's bounded wait for the conversion lock ran out: the 409 "in progress" refusal. */
const conversionBusy = (cause: unknown) => new ChannelConversionBusyError({ cause });
const NEXT_PHASE: Record<Exclude<ChannelConversionPhase, "done">, ChannelConversionPhase> = {
  prepare: "prepare_tasks",
  // The online start prepares the channel's own pair inline; the mover pairs
  // the threads, moves everything over, then the switch (step 5).
  online_prepare_threads: "online_move",
  online_move: "online_moved",
  online_moved: "online_moved",
  online_cancel: "done",
  online_switched: "done",
  prepare_tasks: "move_parent_messages",
  move_parent_messages: "prepare_threads",
  prepare_threads: "move_thread_messages",
  move_thread_messages: "verify",
  verify: "audience_cutover",
  audience_cutover: "residual_cleanup",
  residual_cleanup: "finalize",
  finalize: "done",
};

export interface ChannelConversionTaskInventoryItem {
  kind: "direct" | "thread";
  messageId: string;
  channelId: string;
  taskStatus: string;
  taskNumber: number | null;
  parentMessageId?: string;
  threadChannelId?: string;
}

export interface ChannelConversionTaskInventory {
  directTaskCount: number;
  threadTaskCount: number;
  totalCount: number;
  canonicalDirectTaskCount: number;
  canonicalThreadTaskCount: number;
  canonicalTaskCount: number;
  shadowOnlyTaskCount: number;
  directTasks: ChannelConversionTaskInventoryItem[];
  threadTasks: ChannelConversionTaskInventoryItem[];
}

export function describeChannelConversionPreJobFailure(phase: ChannelConversionPreJobPhase, error: unknown) {
  const timedOut = isLikelyTimeout(error);
  const phaseCopy: Record<ChannelConversionPreJobPhase, string> = {
    source_lookup: "looking up the source channel",
    active_job_check: "checking for an existing conversion job",
    eligibility_check: "checking whether the channel contains tasks",
    upload_check: "checking whether attachment uploads have finished",
    scope_size_check: "counting the channel's threads and task conversations",
    source_lock: "reserving the source channel",
    job_insert: "creating the conversion job",
  };
  return {
    status: timedOut ? 503 : 500,
    code: `channel_conversion_${phase}${timedOut ? "_timeout" : "_failed"}`,
    error: `Channel conversion ${timedOut ? "timed out" : "failed"} while ${phaseCopy[phase]}. The source channel was not locked and history remains intact. Please retry or contact support.`,
    phase,
    retryable: true,
  };
}

/**
 * The most threads and task conversations a channel may have and still be
 * converted (slock issue 15637). Each one becomes two conversations in the
 * conversion's scope (its local projection and its canonical copy), and the
 * cutover statements grow with that scope: the 2026-11-19 incident channel
 * (331 threads, 28 task conversations: 720 scope ids) timed out every
 * audience cutover. Tenny's starting number; not measured on staging.
 */
export const CHANNEL_CONVERSION_MAX_SUBCONVERSATIONS = 100;

/**
 * An online move's only size limit: threads and task conversations, a wide
 * safety cap (Tenny, #wg-rbac:#113: try first, do not count first). The
 * online start prepares each one inline under its 5 s budget
 * (CHANNEL_CONVERSION_ONLINE_START_BUDGET_MS), about 2 ms each on a local
 * Postgres (channelConversionOnlineMoveTiming.realPg.test.ts, "end to end",
 * medians of two series of 5 runs: 359 at the 2026-11-19 incident's size
 * 0.76 s, 500 1.0-1.15 s, 1000 2.0-2.4 s, 2000 4.1 s). At 500 the start takes
 * about a fifth of its budget locally, so a database four times slower still
 * fits; past it a person would more and more wait out the budget for a busy
 * answer. The switch is not what limits: 35 to 100 ms at every size
 * measured. Local numbers, not staging: raise it with a staging measurement.
 */
export const CHANNEL_CONVERSION_ONLINE_MAX_SUBCONVERSATIONS = 500;

/**
 * The most messages (any state: a rollback moves every row) the channel and
 * its threads and task conversations may hold and still be converted. A
 * rollback moves each one back, and each move fires two row triggers
 * (message_server_timeline_on_update, messages_follow_parent_channel_id).
 * Derived, not measured: the incident's cancel moved 4,048 messages in 4m23s,
 * about 65 ms a message, so 15 s of statement_timeout fits about 230; 150
 * leaves about a third spare (Ray; Tenny decided, #wg-rbac:#100). That rate
 * is an upper bound (it includes the rest of the rollback). Raise it with
 * PR 3's batched rollback, or a staging measurement.
 *
 * Fenced conversions only. An online move never moves messages in one
 * statement: the mover and its run back (cancel, the failure bound) commit
 * about 32 rows a batch, so more messages only mean more batches while the
 * channel stays writable (Tenny, #wg-rbac:83fd925c msg 0e110448; #wg-rbac:#112).
 */
export const CHANNEL_CONVERSION_MAX_MESSAGES = 150;

export interface ConversionScopeSize {
  /** Threads and task conversations, counted up to one past their limit (0 when the messages alone are over). */
  subconversations: number;
  /** Messages in the source and those conversations, counted up to one past their limit. */
  messages: number;
}

/**
 * The scope's size in bounded index probes, so a quiet channel costs as little
 * as a busy one (no OR / IN-subquery the planner could turn into a scan of
 * messages). First the source's own messages (idx_messages_channel_seq, at
 * most limit + 1 rows); over the limit, nothing else is read. Then its threads
 * through its at most 150 parent messages (idx_channels_parent_message) and its
 * task conversations (idx_channels_task_parent_channel), at most limit + 1
 * together; then each one's messages, one LATERAL probe per id, the total
 * stopping at the message limit + 1.
 */
let scopeLimitsForTest: { subconversations: number; messages: number; onlineSubconversations?: number } | null = null;

/**
 * Test seam (the incident-size measurement): the scope limits a start checks.
 * The online cap is `onlineSubconversations`, else `subconversations`.
 */
export function setConversionScopeLimitsForTest(limits: { subconversations: number; messages: number; onlineSubconversations?: number } | null): void {
  if (process.env.NODE_ENV !== "test") throw new Error("conversion scope limits are test-only");
  scopeLimitsForTest = limits;
}

function scopeLimits(): { subconversations: number; messages: number } {
  return scopeLimitsForTest ?? { subconversations: CHANNEL_CONVERSION_MAX_SUBCONVERSATIONS, messages: CHANNEL_CONVERSION_MAX_MESSAGES };
}

/** An online move's cap on threads and task conversations (CHANNEL_CONVERSION_ONLINE_MAX_SUBCONVERSATIONS). */
function onlineSubconversationsLimit(): number {
  return scopeLimitsForTest?.onlineSubconversations ?? scopeLimitsForTest?.subconversations ?? CHANNEL_CONVERSION_ONLINE_MAX_SUBCONVERSATIONS;
}

export async function measureConversionScope(
  executor: DatabaseExecutor,
  sourceChannelId: string,
  options: { countMessages?: boolean } = {},
): Promise<ConversionScopeSize> {
  if (options.countMessages === false) return { subconversations: await countSubconversations(executor, sourceChannelId, onlineSubconversationsLimit()), messages: 0 };
  const messageCap = scopeLimits().messages + 1;
  const own = await executor.execute(sql`
    SELECT count(*)::int AS count FROM (
      SELECT 1 FROM ${messages} WHERE channel_id = ${sourceChannelId} LIMIT ${messageCap}
    ) bounded`);
  const ownMessages = Number((own.rows[0] as { count?: unknown } | undefined)?.count ?? 0);
  if (ownMessages > scopeLimits().messages) return { subconversations: 0, messages: ownMessages };

  const scope = await executor.execute(sql`
    (SELECT thread_channel.id::text AS id
       FROM ${messages} parent_message
       JOIN ${channels} thread_channel
         ON thread_channel.parent_message_id = parent_message.id
        AND thread_channel.type = 'thread'
        AND thread_channel.deleted_at IS NULL
      WHERE parent_message.channel_id = ${sourceChannelId})
    UNION ALL
    (SELECT task_conversation.id::text
       FROM ${channels} task_conversation
      WHERE task_conversation.parent_channel_id = ${sourceChannelId}
        AND task_conversation.type = 'task'
        AND task_conversation.deleted_at IS NULL)
    LIMIT ${scopeLimits().subconversations + 1}`);
  const scopeIds = (scope.rows as Array<{ id?: unknown }>).flatMap((row) => typeof row.id === "string" ? [row.id] : []);
  if (scopeIds.length > scopeLimits().subconversations || scopeIds.length === 0) {
    return { subconversations: scopeIds.length, messages: ownMessages };
  }
  const nested = await executor.execute(sql`
    SELECT count(*)::int AS count FROM (
      SELECT 1
        FROM unnest(${sql.raw("ARRAY[")}${sql.join(scopeIds.map((id) => sql`${id}::uuid`), sql`, `)}${sql.raw("]")}) AS scope(id)
        CROSS JOIN LATERAL (
          SELECT 1 FROM ${messages} scoped WHERE scoped.channel_id = scope.id LIMIT ${messageCap}
        ) probe
       LIMIT ${messageCap}
    ) bounded`);
  const nestedMessages = Number((nested.rows[0] as { count?: unknown } | undefined)?.count ?? 0);
  return { subconversations: scopeIds.length, messages: Math.min(ownMessages + nestedMessages, messageCap) };
}

/**
 * An online move's scope: its threads and task conversations only, up to one
 * past `limit` (the online cap; the same two index arms as measureConversionScope). Without
 * the message bound in front, the thread arm walks the source's messages
 * (idx_messages_channel_seq, then idx_channels_parent_message per message)
 * until it has limit + 1 threads or runs out (online_prepare_threads'
 * batches walk the same rows later, 128 at a time).
 */
async function countSubconversations(executor: DatabaseExecutor, sourceChannelId: string, limit: number): Promise<number> {
  const scope = await executor.execute(sql`
    SELECT count(*)::int AS count FROM (
      (SELECT 1
         FROM ${messages} parent_message
         JOIN ${channels} thread_channel
           ON thread_channel.parent_message_id = parent_message.id
          AND thread_channel.type = 'thread'
          AND thread_channel.deleted_at IS NULL
        WHERE parent_message.channel_id = ${sourceChannelId})
      UNION ALL
      (SELECT 1
         FROM ${channels} task_conversation
        WHERE task_conversation.parent_channel_id = ${sourceChannelId}
          AND task_conversation.type = 'task'
          AND task_conversation.deleted_at IS NULL)
      LIMIT ${limit + 1}
    ) bounded`);
  return Number((scope.rows[0] as { count?: unknown } | undefined)?.count ?? 0);
}

/**
 * Refuses, before the source is fenced, a channel too large to convert today.
 * An online move (`online`) is held only to its wide threads and task
 * conversations cap (CHANNEL_CONVERSION_ONLINE_MAX_SUBCONVERSATIONS); its
 * messages move in batches (CHANNEL_CONVERSION_MAX_MESSAGES), and its start
 * is then tried under its budget: over it, the start rolls back with a 409 and
 * nothing reserved.
 */
export async function assertConversionScopeWithinLimit(
  executor: DatabaseExecutor,
  sourceChannelId: string,
  mode: "fenced" | "online" = "fenced",
): Promise<void> {
  const size = await measureConversionScope(executor, sourceChannelId, { countMessages: mode === "fenced" });
  const subconversationsLimit = mode === "online" ? onlineSubconversationsLimit() : scopeLimits().subconversations;
  const tooMany = size.subconversations > subconversationsLimit
    ? `more than ${subconversationsLimit} threads and task conversations`
    : size.messages > scopeLimits().messages
      ? `more than ${scopeLimits().messages} messages`
      : null;
  if (!tooMany) return;
  // Counts only (each capped one past its limit): how many real conversions the limit turns away.
  addTraceEvent("server.channel_conversion.scope_too_large", {
    channel_id: sourceChannelId,
    limit_hit: size.subconversations > subconversationsLimit ? "subconversations" : "messages",
    mode,
    subconversations: size.subconversations,
    messages: size.messages,
    outcome: "refused",
  });
  throw new ChannelConversionError(
    `This channel has ${tooMany}, which is more than can be moved to a shared channel right now. Nothing was changed. Start a new shared channel instead.`,
    "channel_conversion_too_large",
  );
}

/**
 * A Guest is bound to one channel of its server; a conversion (P3) carries
 * them into the joint channel: its finalize mirrors their membership through
 * the host projection. Start and a retry of a restored job check under the
 * conversion resource lock, which a Guest's acceptance takes too (shared, via
 * withChannelWriterFence) before binding.
 */
export async function assertBoundGuestsFitPartyCap(executor: DatabaseExecutor, channel: { id: string; serverId: string }): Promise<void> {
  // P3 (Tenny, PR #13205): the Guests it carries count toward the joint's one
  // party cap (countChannelParties: the host and its Guests) together with the
  // server it is converted to share with. A conversion never makes a joint
  // channel that is over the cap from the start.
  if (await countChannelParties(executor, { ...channel, type: "private" }) + 1 > EXTERNAL_CHANNEL_MAX_SLOTS) {
    throw new ChannelConversionError(
      `This channel has too many guests to be shared with another server: a shared channel holds at most ${EXTERNAL_CHANNEL_MAX_SLOTS} parties, servers and guests together.`,
      "joint_party_limit",
    );
  }
}

export async function startChannelToJointConversion(input: {
  serverId: string;
  sourceChannelId: string;
  createdByUserId: string;
  tracePreJobPhase?: ChannelConversionPreJobTrace;
  transaction?: DatabaseTransaction;
  revalidateExternalPrivacy?: ChannelConversionPrivacyRevalidator;
  /**
   * How the conversion runs, decided by the caller. Omitted (an admin start,
   * a command): channel_conversion_online_move_v1 for the server, read here
   * before any lock. "fenced": today's fenced conversion, whatever the flag
   * says. "online": the online move, whatever the flag says. A caller that
   * starts inside its own transaction (an external invite's reservation,
   * which holds locks already) decides before that transaction and passes
   * it, so no flag read (a second pooled connection) runs under its locks.
   */
  mode?: "fenced" | "online";
  /**
   * With mode "online" and `transaction`: the caller's budget for its whole
   * transaction (beginCallerOnlineMoveBudget). The start steps under it, its
   * limits stay set for the caller's own steps after it, and the caller maps
   * a busy abort (onlineMoveStartBusyError) for the transaction as a whole.
   */
  onlineBudget?: OnlineMoveStartBudget;
}): Promise<ChannelConversionReceipt> {
  await revalidateExternalPrivacyBeforeConversion(input.revalidateExternalPrivacy, input.serverId, input.sourceChannelId);
  // Decided before any lock: a flag read must not hold the conversion lock.
  const onlineMove = input.mode ? input.mode === "online" : await isChannelConversionOnlineMoveEnabled(input.serverId);
  return withChannelConversionResourceBoundedLock(input.serverId, input.sourceChannelId, conversionBusy, async (tx) => {
    if (!onlineMove) return startConversionInTransaction(tx, input);
    if (input.onlineBudget) {
      try {
        return await startConversionInTransaction(tx, input, { onlineMove: input.onlineBudget });
      } catch (error) {
        throw onlineMoveStartBusyError(error, input.sourceChannelId);
      }
    }
    // The online start holds the conversion lock exclusively (writers queue
    // on it) and then row locks writers wait on: bound every lock wait, every
    // statement and the transaction as a whole (OnlineMoveStartBudget), so it
    // gives up, and rolls back, instead of stalling them.
    const restoreTimeouts = await setOnlineMoveStartTimeouts(tx);
    const budget = new OnlineMoveStartBudget(
      tx, CHANNEL_CONVERSION_ONLINE_START_BUDGET_MS, CHANNEL_CONVERSION_ONLINE_START_STATEMENT_TIMEOUT_MS, CHANNEL_CONVERSION_ONLINE_START_LOCK_TIMEOUT_MS,
    );
    let failed = false;
    try {
      return await startConversionInTransaction(tx, input, { onlineMove: budget });
    } catch (error) {
      failed = true;
      throw onlineMoveStartBusyError(error, input.sourceChannelId);
    } finally {
      // A failure aborted the transaction (or the caller's savepoint): its
      // rollback reverts these transaction-local settings, and no statement
      // can run in it before then. Restore them only on the way out of a success.
      if (!failed) await restoreTimeouts();
    }
  }, input.transaction);
}

/**
 * An online start's abort (isOnlineMoveStartAbort) as the 409 its callers
 * answer (its transaction rolled back: nothing changed); any other error as
 * it is. By cause (#wg-rbac:#113: staging, 331 threads, ran out at 5.05 s):
 * - `size`: the budget spent between steps, or a step's statement over the
 *   time left (57014): the start's work grows with the channel's threads and
 *   tasks, which a retry doesn't change. channel_conversion_too_large.
 * - `lock`: a lock wait given up or a deadlock (55P03, 40P01; a tie with the
 *   statement time is reported as the lock wait): someone held the channel.
 *   channel_conversion_online_start_busy, try again.
 * The trace carries the step it stopped in and the time spent.
 */
export function onlineMoveStartBusyError(error: unknown, sourceChannelId: string): unknown {
  if (error instanceof ChannelConversionError && (error.code === "channel_conversion_online_start_busy" || error.code === "channel_conversion_too_large")) return error;
  // The conversion lock's own bounded wait (a phase holding it): its 409 "in progress", as before.
  if (error instanceof ChannelConversionBusyError) return error;
  if (!isOnlineMoveStartAbort(error)) return error;
  const cause = isLockWaitAbort(error) ? "lock" : "size";
  const where = onlineMoveAbortContext(error);
  addTraceEvent("server.channel_conversion.online_move.start_aborted", {
    channel_id: sourceChannelId,
    error_class: error instanceof OnlineMoveStartBudgetExceededError ? "OnlineMoveStartBudgetExceeded" : classifyConversionErrorClass(error),
    outcome: "timeout",
    cause,
    ...(where ? { step: where.step, elapsed_ms: where.elapsedMs } : {}),
  });
  if (cause === "size") {
    return new ChannelConversionError(
      "This channel has too many threads and task conversations to move to a shared channel right now. Nothing was changed. Start a new shared channel instead.",
      "channel_conversion_too_large",
    );
  }
  return new ChannelConversionError(
    "The channel is busy right now, so the move could not start. Nothing was changed. Try again in a moment.",
    "channel_conversion_online_start_busy",
  );
}

/**
 * The online start's limits for a caller's whole transaction (an external
 * invite's reservation, which starts the online move inline): the start's
 * lock and statement limits set now, transaction-local, and its budget
 * (CHANNEL_CONVERSION_ONLINE_START_BUDGET_MS) counted from now. The caller
 * runs its own work after the start as steps of it too (OnlineMoveStartBudget.step),
 * never restores the limits, and maps an abort with onlineMoveStartBusyError.
 */
export async function beginCallerOnlineMoveBudget(tx: DatabaseExecutor): Promise<OnlineMoveStartBudget> {
  await setOnlineMoveStartTimeouts(tx);
  return new OnlineMoveStartBudget(
    tx, CHANNEL_CONVERSION_ONLINE_START_BUDGET_MS, CHANNEL_CONVERSION_ONLINE_START_STATEMENT_TIMEOUT_MS, CHANNEL_CONVERSION_ONLINE_START_LOCK_TIMEOUT_MS,
  );
}

/**
 * The online start's limits (channel_conversion_online_move_v1): a lock wait
 * longer than CHANNEL_CONVERSION_ONLINE_START_LOCK_TIMEOUT_MS (a writer or a
 * reader holding the source row or one of its threads), a statement longer
 * than CHANNEL_CONVERSION_ONLINE_START_STATEMENT_TIMEOUT_MS, a deadlock, or
 * the whole transaction going past CHANNEL_CONVERSION_ONLINE_START_BUDGET_MS
 * (checked between steps, each step capped at what is left) aborts the start:
 * its transaction rolls back and nothing changes. At the size limits the
 * start takes about 0.25 s (channelConversionOnlineMoveTiming.realPg.test.ts).
 */
export const CHANNEL_CONVERSION_ONLINE_START_LOCK_TIMEOUT_MS = 2_000;
export const CHANNEL_CONVERSION_ONLINE_START_STATEMENT_TIMEOUT_MS = 10_000;
export const CHANNEL_CONVERSION_ONLINE_START_BUDGET_MS = 5_000;

async function setOnlineMoveStartTimeouts(tx: DatabaseExecutor): Promise<() => Promise<void>> {
  const previous = await tx.execute(sql`
    SELECT current_setting('lock_timeout') AS lock_timeout, current_setting('statement_timeout') AS statement_timeout`);
  const row = previous.rows[0] as { lock_timeout?: unknown; statement_timeout?: unknown } | undefined;
  await tx.execute(sql`SELECT set_config('lock_timeout', ${`${CHANNEL_CONVERSION_ONLINE_START_LOCK_TIMEOUT_MS}ms`}, true),
    set_config('statement_timeout', ${`${onlineMoveStatementCapMs(Math.min(CHANNEL_CONVERSION_ONLINE_START_STATEMENT_TIMEOUT_MS, CHANNEL_CONVERSION_ONLINE_START_BUDGET_MS))}ms`}, true)`);
  return async () => {
    await tx.execute(sql`SELECT set_config('lock_timeout', ${typeof row?.lock_timeout === "string" ? row.lock_timeout : "0"}, true),
      set_config('statement_timeout', ${typeof row?.statement_timeout === "string" ? row.statement_timeout : "0"}, true)`);
  };
}

/** The SQLSTATEs a transaction that gave up waiting ends with: lock_not_available (55P03, lock_timeout), deadlock_detected (40P01). */
function isLockWaitAbort(error: unknown): boolean {
  for (let current: unknown = error, depth = 0; current && depth < 5; depth += 1) {
    const code = (current as { code?: unknown }).code;
    if (code === "55P03" || code === "40P01") return true;
    current = (current as { cause?: unknown }).cause;
  }
  return false;
}

/** A lock wait given up, a deadlock, a statement over its time (57014), or the start's whole budget spent. */
export function isOnlineMoveStartAbort(error: unknown): boolean {
  if (error instanceof OnlineMoveStartBudgetExceededError || isLockWaitAbort(error)) return true;
  for (let current: unknown = error, depth = 0; current && depth < 5; depth += 1) {
    if ((current as { code?: unknown }).code === "57014") return true;
    current = (current as { cause?: unknown }).cause;
  }
  return false;
}

/** channel_conversion_online_move_v1, server-scoped; a failed read is off. */
async function isChannelConversionOnlineMoveEnabled(serverId: string): Promise<boolean> {
  try {
    return (await evaluateFeatureFlag({ key: CHANNEL_CONVERSION_ONLINE_MOVE_FEATURE_FLAG_KEY, serverId })).enabled === true;
  } catch (error) {
    console.warn("[ChannelConversion] online move flag read failed; starting a fenced conversion", { serverId, errorClass: errorClassOf(error) });
    return false;
  }
}

/**
 * Whether an external invite's connection of a private channel on `hostServerId`
 * rides the online move: both channel_conversion_online_move_v1 and
 * external_connect_online_move_v1 on for the host server. A failed read of
 * either is off (fenced). Read before the reservation's transaction.
 */
export async function isExternalConnectOnlineMoveEnabled(hostServerId: string): Promise<boolean> {
  if (!await isChannelConversionOnlineMoveEnabled(hostServerId)) return false;
  try {
    return (await evaluateFeatureFlag({ key: EXTERNAL_CONNECT_ONLINE_MOVE_FEATURE_FLAG_KEY, serverId: hostServerId })).enabled === true;
  } catch (error) {
    console.warn("[ChannelConversion] external connect online move flag read failed; the connection rides a fenced conversion", { serverId: hostServerId, errorClass: errorClassOf(error) });
    return false;
  }
}

/** The start's work in its transaction, which holds the conversion lock: fenced (today's), or online. */
async function startConversionInTransaction(
  tx: DatabaseTransaction,
  input: Parameters<typeof startChannelToJointConversion>[0],
  options: { onlineMove?: OnlineMoveStartBudget } = {},
): Promise<ChannelConversionReceipt> {
  const startedAt = performance.now();
  // Online: every pre-job check is a step of the start's budget (traced with
  // its time as server.channel_conversion.online_move.step, its statements
  // and lock waits capped at what is left), so a slow one is named, not
  // folded into the next step's budget refusal. Fenced: as before.
  const budget = options.onlineMove;
  const step = <T>(name: string, work: () => Promise<T>): Promise<T> => budget ? budget.step(name, work) : work();
  const phase = <T>(name: ChannelConversionPreJobPhase, work: () => Promise<T>): Promise<T> => step(name, () => tracePreJobPhase(input, name, work));
  const [source] = await phase("source_lookup", () => tx
    .select()
    .from(channels)
    .where(and(
      eq(channels.id, input.sourceChannelId),
      isNull(channels.deletedAt),
    ))
    .limit(1));
  if (!source || source.serverId !== input.serverId) throw new ChannelConversionError("Channel not found", "channel_not_found");
  if (source.type !== "channel" && source.type !== "private") {
    throw new ChannelConversionError("Only public or private channels can be converted", "unsupported_channel_type");
  }
  if (source.name === "all") {
    throw new ChannelConversionError("The #all channel cannot be converted", "reserved_channel");
  }
  if (await step("lounge_check", () => isAgentLoungeChannel(source.id, tx))) {
    throw new ChannelConversionError("An agent's lounge cannot be converted", "reserved_channel");
  }
  // Contract v0.3 §18.7: conversion is one of the four admission points.
  // It only ever adds the host, so it cannot break a limit today; calling
  // the shared check keeps the four entry points from drifting apart.
  await step("joint_admission", () => assertJointAdmission(tx, null, { kind: "convert", hostServerId: input.serverId }, currentDate()));

  const [activeJob] = await phase("active_job_check", () => tx
    .select()
    .from(channelConversionJobs)
    .where(and(
      eq(channelConversionJobs.sourceChannelId, source.id),
      inArray(channelConversionJobs.status, ["pending", "running", "failed"]),
    ))
    .limit(1));
  // The active job and its epoch are the durable source-of-truth. A duplicate
  // start never creates a second fence or silently advances a phase.
  if (activeJob) {
    // A compensated failure has deliberately released its source fence and
    // restored the ordinary channel. Keep the receipt as the durable retry
    // record; the command executor will mint a fresh epoch when the caller
    // explicitly starts/retries it. Treating this row as an active fenced
    // job would make a restored source permanently fail closed.
    if (activeJob.status === "failed" && normalizeProgress(activeJob.progress).rollbackState === "restored") {
      return projectConversionJob(activeJob);
    }
    // An online move holds no fence by design: writers are admitted (and
    // after its switch the channel is joint already).
    if (isOnlineMovePhase(activeJob.phase) || activeJob.phase === "online_switched") return projectConversionJob(activeJob);
    const activeFence = await tx
      .select({ status: channelConversionFences.status })
      .from(channelConversionFences)
      .where(and(
        eq(channelConversionFences.sourceChannelId, source.id),
        eq(channelConversionFences.status, "active"),
      ))
      .limit(1);
    if (activeFence.length === 0) {
      throw new ChannelConversionError(
        "Active conversion job is missing its source fence; retry or repair is required",
        "channel_conversion_fence_missing",
      );
    }
    return projectConversionJob(activeJob);
  }
  const taskInventory = await phase("eligibility_check", async () => {
    return collectTaskInventory(tx, source.id, input);
  });
  const now = currentDate();
  const externalBindingsPaused = await phase("source_lock", async () => {
    // Match external outbound admission's conversation-first lock order.
    // The conversion fence owns write admission; archive remains lifecycle state.
    const [lockedSource] = await tx.select().from(channels).where(and(
      eq(channels.id, source.id), eq(channels.serverId, source.serverId), isNull(channels.deletedAt),
    )).for("update").limit(1);
    if (!lockedSource || (lockedSource.type !== "channel" && lockedSource.type !== "private")) {
      throw new ChannelConversionError("Channel changed before conversion could reserve it", "channel_conversion_source_changed");
    }
    await assertBoundGuestsFitPartyCap(tx, lockedSource);
    return prepareExternalBindingsForChannelConversion(tx, lockedSource.serverId, lockedSource.id, false);
  });
  // Before anything is fenced or frozen (the source row lock keeps new
  // threads out; the binding pause above rolls back with this refusal).
  await phase("scope_size_check", () => assertConversionScopeWithinLimit(tx, source.id, options.onlineMove ? "online" : "fenced"));
  // Uploads are a start precondition. Keep the prepare-phase assertion too:
  // the source lock prevents new writers after this point, but a transfer
  // already committed before the lock must still be rechecked by the worker.
  await phase("upload_check", () => assertNoActiveAttachmentTransfers(tx, {
    serverId: input.serverId,
    sourceChannelId: source.id,
  }));
  // Online move: the start touches no thread or task conversation (no
  // per-subconversation lock or statement); online_prepare_threads pairs
  // them in batches after it commits (prepareOnlineMoveThreadsBatch).

  const [job] = await phase("job_insert", () => tx
    .insert(channelConversionJobs)
    .values({
      serverId: input.serverId,
      sourceChannelId: source.id,
      sourceChannelType: source.type as "channel" | "private",
      status: "pending",
      phase: "prepare",
      createdByUserId: input.createdByUserId,
      progress: {
        version: 1, ledgerVersion: 2, resources: {},
        lockedAt: now.toISOString(),
        sourceArchiveSnapshot: {
          archivedAt: source.archivedAt?.toISOString() ?? null,
          archivedByUserId: source.archivedByUserId,
          archivedByAgentId: source.archivedByAgentId,
        },


        taskInventory: {
          directTaskCount: taskInventory.directTaskCount,
          threadTaskCount: taskInventory.threadTaskCount,
          totalCount: taskInventory.totalCount,
          canonicalDirectTaskCount: taskInventory.canonicalDirectTaskCount,
          canonicalThreadTaskCount: taskInventory.canonicalThreadTaskCount,
          canonicalTaskCount: taskInventory.canonicalTaskCount,
          shadowOnlyTaskCount: taskInventory.shadowOnlyTaskCount,
        },
        externalBindingsPaused,
      },
    })
    .returning());
  if (options.onlineMove) {
    await step("freeze_action_cards", () => freezeActionCardsForConversion(tx, {
      id: job.id,
      serverId: input.serverId,
      sourceChannelId: source.id,
      conversionEpoch: job.conversionEpoch,
    }));
    await step("phase_commit", () => recordConversionPhaseCommit(tx, {
      jobId: job.id,
      conversionEpoch: job.conversionEpoch,
      phase: "prepared",
      checksumInput: `${job.id}:${source.id}:prepared`,
    }));
    // No fence row: writers are admitted. The route to the canonical
    // channel changes in this transaction, under the source row's FOR UPDATE.
    // Tried, not counted (#wg-rbac:#113): the start's budget is the gate.
    // Its own time is recorded (progress.onlineStartMs and the trace) for
    // the staging calibration of the online cap.
    const prepared = await prepareOnlineMove(tx, job.id, options.onlineMove, { startedAt });
    addTraceEvent("server.channel_conversion.online_move.started", {
      job_id: job.id, channel_id: source.id, online_start_ms: parseConversionProgress(prepared.progress).onlineStartMs ?? null,
    });
    return projectConversionJob(prepared);
  }
  const fence = await acquireChannelConversionFence(tx, {
    jobId: job.id,
    serverId: input.serverId,
    sourceChannelId: source.id,
    conversionEpoch: job.conversionEpoch,
  });
  await freezeActionCardsForConversion(tx, {
    id: job.id,
    serverId: input.serverId,
    sourceChannelId: source.id,
    conversionEpoch: fence.conversionEpoch,
  });
  await recordConversionPhaseCommit(tx, {
    jobId: job.id,
    conversionEpoch: job.conversionEpoch,
    phase: "prepared",
    checksumInput: `${job.id}:${source.id}:prepared`,
  });
  await recordConversionPhaseCommit(tx, {
    jobId: job.id,
    conversionEpoch: job.conversionEpoch,
    phase: "fenced",
    checksumInput: `${job.id}:${fence.conversionEpoch}:fenced`,
  });
  const [fencedJob] = await tx
    .update(channelConversionJobs)
    .set({ state: "fenced", updatedAt: now })
    .where(eq(channelConversionJobs.id, job.id))
    .returning();
  return projectConversionJob(fencedJob ?? job);
}

/**
 * A conversion start's first step, before any lock (it may call Slack). A
 * caller that takes the conversion lock before starting (an external
 * invite's connection, P2a-3) runs it first and starts without a revalidator.
 */
export async function revalidateExternalPrivacyBeforeConversion(
  revalidate: ChannelConversionPrivacyRevalidator | undefined,
  serverId: string,
  channelId: string,
): Promise<void> {
  if (!revalidate) return;
  const receipts = await revalidate({ serverId, channelId, now: currentDate() });
  if (receipts.some((receipt) => receipt.kind === "unavailable")) {
    throw new ChannelConversionError(
      "Slack channel privacy could not be verified before conversion",
      "external_binding_privacy_unavailable",
    );
  }
}

const EXTERNAL_CONVERSION_RECONFIRM_REASON = "channel_conversion_reconfirmation_required";

/**
 * Freezes every live external conversation before Channel history moves into
 * Joint storage. The binding remains anchored to the same permission-facing
 * local channel id; its old epoch is drained, then invalidated so neither
 * inbound nor outbound work can cross the conversion boundary. Provisioning
 * must run a fresh preflight/reconfirmation before the new epoch can resume.
 */
async function collectTaskInventory(
  tx: DatabaseExecutor,
  sourceChannelId: string,
  input?: { tracePreJobPhase?: ChannelConversionPreJobTrace },
): Promise<ChannelConversionTaskInventory> {
  const directTaskResult = await traceEligibilitySubcheck(input ?? {}, "direct_task", () => tx.execute(sql`
      SELECT
        'direct'::text AS "kind",
        task_message.id::text AS "messageId",
        task_message.channel_id::text AS "channelId",
        task_message.task_status::text AS "taskStatus",
        task_message.task_number AS "taskNumber"
        FROM ${messages} task_message
       WHERE task_message.channel_id = ${sourceChannelId}
         AND task_message.task_status IS NOT NULL
       ORDER BY task_message.seq ASC
    `));

  const threadTaskResult = await traceEligibilitySubcheck(input ?? {}, "thread_task", () => tx.execute(sql`
      SELECT
        'thread'::text AS "kind",
        task_message.id::text AS "messageId",
        task_message.channel_id::text AS "channelId",
        task_message.task_status::text AS "taskStatus",
        task_message.task_number AS "taskNumber",
        parent_message.id::text AS "parentMessageId",
        thread_channel.id::text AS "threadChannelId"
        FROM ${messages} parent_message
        JOIN ${channels} thread_channel
          ON thread_channel.parent_message_id = parent_message.id
         AND thread_channel.type = 'thread'
         AND thread_channel.deleted_at IS NULL
        JOIN ${messages} task_message
          ON task_message.channel_id = thread_channel.id
         AND task_message.task_status IS NOT NULL
       WHERE parent_message.channel_id = ${sourceChannelId}
       ORDER BY parent_message.seq ASC, task_message.seq ASC
    `));
  // v2 task identity is authoritative in `tasks`, including message-less
  // rows. Keep the legacy message scan only as an eligibility warning for
  // rows that still carry a frozen shadow; it must never replace a canonical
  // row or become a second task representation.
  const canonicalDirect = await tx
    .select({ id: tasks.id, messageId: tasks.messageId, channelId: tasks.channelId, status: tasks.status, taskNumber: tasks.taskNumber })
    .from(tasks)
    .where(eq(tasks.channelId, sourceChannelId));
  const threadChannels = await tx.execute(sql`
    SELECT thread_channel.id::text AS "threadChannelId", parent_message.id::text AS "parentMessageId"
      FROM ${channels} thread_channel
      JOIN ${messages} parent_message ON parent_message.id = thread_channel.parent_message_id
     WHERE parent_message.channel_id = ${sourceChannelId}
       AND thread_channel.type = 'thread' AND thread_channel.deleted_at IS NULL
  `);
  const threadChannelIds = (threadChannels.rows as Array<{ threadChannelId: string }>).map((row) => row.threadChannelId);
  const canonicalThread = threadChannelIds.length === 0
    ? []
    : await tx
      .select({ id: tasks.id, messageId: tasks.messageId, channelId: tasks.channelId, status: tasks.status, taskNumber: tasks.taskNumber })
      .from(tasks)
      .where(inArray(tasks.channelId, threadChannelIds));

  const canonicalMessageIds = new Set(
    [...canonicalDirect, ...canonicalThread]
      .map((row) => row.messageId)
      .filter((id): id is string => typeof id === "string"),
  );
  const canonicalDirectTasks = canonicalDirect.map((row) => normalizeTaskInventoryRow({
    kind: "direct", messageId: row.messageId ?? row.id, channelId: row.channelId,
    taskStatus: row.status, taskNumber: row.taskNumber,
  }, "direct"));
  const canonicalThreadTasks = canonicalThread.map((row) => normalizeTaskInventoryRow({
    kind: "thread", messageId: row.messageId ?? row.id, channelId: row.channelId,
    taskStatus: row.status, taskNumber: row.taskNumber,
  }, "thread"));
  // Legacy shadows without a Task v2 row are promoted; existing canonical
  // identity remains authoritative and never requires destructive consent.
  const directTasks = directTaskResult.rows
    .map((row) => normalizeTaskInventoryRow(row, "direct"))
    .filter((row) => !canonicalMessageIds.has(row.messageId));
  const threadTasks = threadTaskResult.rows
    .map((row) => normalizeTaskInventoryRow(row, "thread"))
    .filter((row) => !canonicalMessageIds.has(row.messageId));
  const shadowOnlyTaskCount = directTasks.length + threadTasks.length;
  return {
    directTaskCount: directTasks.length,
    threadTaskCount: threadTasks.length,
    totalCount: shadowOnlyTaskCount,
    canonicalDirectTaskCount: canonicalDirectTasks.length,
    canonicalThreadTaskCount: canonicalThreadTasks.length,
    canonicalTaskCount: canonicalDirectTasks.length + canonicalThreadTasks.length,
    shadowOnlyTaskCount,
    directTasks,
    threadTasks,
  };
}

function normalizeTaskInventoryRow(
  row: unknown,
  kind: "direct" | "thread",
): ChannelConversionTaskInventoryItem {
  const value = row && typeof row === "object" ? row as Record<string, unknown> : {};
  return {
    kind,
    messageId: String(value.messageId ?? ""),
    channelId: String(value.channelId ?? ""),
    taskStatus: String(value.taskStatus ?? ""),
    taskNumber: typeof value.taskNumber === "number" ? value.taskNumber : null,
    ...(typeof value.parentMessageId === "string" ? { parentMessageId: value.parentMessageId } : {}),
    ...(typeof value.threadChannelId === "string" ? { threadChannelId: value.threadChannelId } : {}),
  };
}

async function tracePreJobPhase<T>(
  input: { tracePreJobPhase?: ChannelConversionPreJobTrace },
  phase: ChannelConversionPreJobPhase,
  work: () => Promise<T>,
): Promise<T> {
  input.tracePreJobPhase?.({ phase, outcome: "started" });
  try {
    const result = await work();
    input.tracePreJobPhase?.({ phase, outcome: "ok" });
    return result;
  } catch (error) {
    input.tracePreJobPhase?.({
      phase,
      outcome: "failed",
      errorClass: classifyConversionErrorClass(error),
    });
    throw error;
  }
}

async function traceEligibilitySubcheck<T>(
  input: { tracePreJobPhase?: ChannelConversionPreJobTrace },
  eligibilitySubcheck: ChannelConversionEligibilitySubcheck,
  work: () => Promise<T>,
): Promise<T> {
  input.tracePreJobPhase?.({ phase: "eligibility_check", eligibilitySubcheck, outcome: "started" });
  try {
    const result = await work();
    input.tracePreJobPhase?.({ phase: "eligibility_check", eligibilitySubcheck, outcome: "ok" });
    return result;
  } catch (error) {
    input.tracePreJobPhase?.({
      phase: "eligibility_check",
      eligibilitySubcheck,
      outcome: "failed",
      errorClass: classifyConversionErrorClass(error),
    });
    throw error;
  }
}

export async function retryChannelConversionJob(jobId: string, transaction?: DatabaseTransaction): Promise<ChannelConversionReceipt> {
  const db = transaction ?? getDb();
  const [routing] = await db
    .select({ serverId: channelConversionJobs.serverId, sourceChannelId: channelConversionJobs.sourceChannelId })
    .from(channelConversionJobs)
    .where(eq(channelConversionJobs.id, jobId))
    .limit(1);
  if (!routing) throw new ChannelConversionError("Conversion job not found", "job_not_found");

  const job = await withChannelConversionResourceBoundedLock(
    routing.serverId,
    routing.sourceChannelId,
    conversionBusy,
    async (tx) => {
    const [existing] = await tx
      .select()
      .from(channelConversionJobs)
      .where(eq(channelConversionJobs.id, jobId))
      .limit(1);
    if (!existing) return null;
    // The cleanup after an online switch kept failing: the channel is joint
    // already and holds no fence. Retry resumes the cleanup (the worker's
    // online pass), nothing else.
    if (existing.phase === "online_switched") {
      if (existing.status !== "failed") {
        throw new ChannelConversionError("Only a failed conversion can be retried", "channel_conversion_retry_not_allowed");
      }
      const resumedAt = currentDate();
      const [resumed] = await tx.update(channelConversionJobs).set({
        state: stateForLegacyPhase("online_switched"),
        status: "running",
        error: null,
        updatedAt: resumedAt,
        progress: { ...normalizeProgress(existing.progress), onlineCleanupFailures: 0, onlineCleanupBusy: 0, relockedAt: resumedAt.toISOString(), retryState: "running", completionBroadcastAt: null },
      }).where(eq(channelConversionJobs.id, existing.id)).returning();
      return resumed ?? null;
    }
    // An online move whose run back kept failing (ONLINE_MOVE_MAX_FAILURES):
    // the channel is not restored yet. Retry resumes the run back (the
    // worker's online pass), nothing else; it ends as it would have
    // (failed and restored after a failed move, canceled after a cancel).
    if (existing.status === "failed" && existing.phase === "online_cancel" && normalizeProgress(existing.progress).rollbackState !== "restored") {
      return resumeOnlineMoveRunBack(tx, existing, {});
    }
    // Retry is an operation on a failed receipt. A pending/running job is only
    // accepted here when its retained fence is missing, which is the explicit
    // repair path used after a crash between job insert and fence persistence.
    // Never reset a live or terminal job from a stale client retry (or a race
    // with another runner) and accidentally replay an already-committed phase.
    const [activeFence] = await tx
      .select({ status: channelConversionFences.status })
      .from(channelConversionFences)
      .where(and(
        eq(channelConversionFences.jobId, existing.id),
        eq(channelConversionFences.status, "active"),
      ))
      .limit(1);
    if (
      existing.status !== "failed"
      && activeFence
    ) {
      throw new ChannelConversionError(
        "Only a failed conversion can be retried",
        "channel_conversion_retry_not_allowed",
      );
    }
    if (["done", "canceled", "succeeded"].includes(existing.status) || existing.phase === "done" || isOnlineMovePhase(existing.phase)) {
      throw new ChannelConversionError(
        "Only a failed conversion can be retried",
        "channel_conversion_retry_not_allowed",
      );
    }
    const existingProgress = normalizeProgress(existing.progress);
    const rolledBack = existing.status === "failed" && existingProgress.rollbackState === "restored";
    const progress: ConversionProgress = rolledBack
      ? parseConversionProgress({
        ledgerVersion: 2,
        ...(existingProgress.sourceArchiveSnapshot ? { sourceArchiveSnapshot: existingProgress.sourceArchiveSnapshot } : {}),
        ...(existingProgress.taskInventory ? { taskInventory: existingProgress.taskInventory } : {}),
        retryState: "running",
      })
      : existingProgress;
    const lockedAt = currentDate();
    const nextEpoch = rolledBack ? randomUUID() : existing.conversionEpoch;
    if (rolledBack) {
      // The restored source took writes (and could take a Guest) since its fence was released.
      await assertBoundGuestsFitPartyCap(tx, { id: existing.sourceChannelId, serverId: existing.serverId });
      // The restored source is unfenced: refuse a scope too large before fencing it again.
      await assertConversionScopeWithinLimit(tx, existing.sourceChannelId);
      await tx.update(channelConversionJobs).set({
        conversionEpoch: nextEpoch,
        canonicalChannelId: null,
        jointChannelId: null,
        phase: "prepare",
      }).where(eq(channelConversionJobs.id, existing.id));
    }
    await acquireChannelConversionFence(tx, {
      jobId: existing.id,
      serverId: existing.serverId,
      sourceChannelId: existing.sourceChannelId,
      conversionEpoch: nextEpoch,
    });
    if (rolledBack) {
      await freezeActionCardsForConversion(tx, {
        id: existing.id,
        serverId: existing.serverId,
        sourceChannelId: existing.sourceChannelId,
        conversionEpoch: nextEpoch,
      });
    }
    if (isActionCardConversionMutationForTest("failed_retry_unfreeze")) {
      await unfreezeActionCardsAfterCancellation(tx, {
        id: existing.id,
        serverId: existing.serverId,
        sourceChannelId: existing.sourceChannelId,
        conversionEpoch: nextEpoch,
      });
    }
    const [updated] = await tx
      .update(channelConversionJobs)
      .set({
        state: rolledBack ? "fenced"
          : isConversionState(progress.previousState)
          ? progress.previousState
          : existing.phase === "prepare" ? "fenced" : "copying",
        status: "pending",
        // Every phase is its own transactional/idempotent retry boundary.
        // Resume the failed phase directly so the receipt's Retry action has
        // precise semantics instead of silently replaying earlier stages.
        phase: rolledBack ? "prepare" : existing.phase,
        error: null,
        leaseOwner: null,
        leaseExpiresAt: null,
        updatedAt: lockedAt,
        progress: { ...progress, relockedAt: lockedAt.toISOString(), retryState: "running", completionBroadcastAt: null },
      })
      .where(eq(channelConversionJobs.id, jobId))
      .returning();
    return updated ?? null;
  }, transaction);
  if (!job) throw new ChannelConversionError("Conversion job not found", "job_not_found");
  return projectConversionJob(job);
}

export async function runChannelConversionJob(
  jobId: string,
  opts: {
    maxPhases?: number;
    io?: Pick<SocketServer, "in">;
    failBeforePhase?: ChannelConversionPhase;
    tracer?: Tracer | null;
    traceParent?: TraceContext | null;
    /** Each phase this run attempted: the phase, and whether it got the conversion lock (false: busy, it did not run). */
    onPhaseAttempt?: (attempt: ChannelConversionPhaseAttempt) => void;
  } = {},
): Promise<ChannelConversionReceipt> {
  const tracer = opts.tracer ?? noopTracer;
  let remaining = opts.maxPhases ?? Number.POSITIVE_INFINITY;
  while (remaining > 0) {
    const job = await getChannelConversionJob(jobId);
    if (!job) throw new ChannelConversionError("Conversion job not found", "job_not_found");
    if (job.phase === "done" || job.status === "done") return job;
    if (job.status === "failed") return job;
    if (job.status === "canceled") return job;
    // An online move is driven by its mover (runOnlineMoveJob), not by
    // phases, through its switch and the cleanup after it.
    if (isOnlineMovePhase(job.phase) || job.phase === "online_switched") return job;
    if (opts.failBeforePhase && job.phase === opts.failBeforePhase) {
      await recordJobFailure(job, `injected failure before ${job.phase}`, new Error("InjectedChannelConversionFailure"));
      return (await getChannelConversionJob(job.id))!;
    }
    const lock = await runOnePhase(job, tracer, opts.traceParent ?? null, opts.failBeforePhase);
    opts.onPhaseAttempt?.({ phase: job.phase, lockAcquired: lock === "acquired" });
    // Busy: another transaction (another replica's phase, a retry or cancel)
    // holds the conversion lock. Nothing ran and nothing was recorded; whoever
    // holds it, or the next worker pass, moves the job on. Stop here instead
    // of asking again: a run with no phase limit (a retry's) would spin.
    if (lock === "busy") break;
    if (opts.io) applyChannelConversionAudienceRealtimeCutover(opts.io, await getChannelConversionAudienceCutover(job.id));
    remaining -= 1;
  }
  const job = await getChannelConversionJob(jobId);
  if (!job) throw new ChannelConversionError("Conversion job not found", "job_not_found");
  return job;
}

export type ChannelConversionPhaseAttempt = { phase: ChannelConversionPhase; lockAcquired: boolean };

export async function getChannelConversionJob(jobId: string): Promise<ChannelConversionReceipt | null> {
  const db = getDb();
  const [job] = await db.select().from(channelConversionJobs).where(eq(channelConversionJobs.id, jobId)).limit(1);
  return job ? projectConversionJob(job) : null;
}

/** Legacy fields keep their existing active-job-only shape. The new read model
 * also carries terminal jobs, so clients never infer cancellation from channel.type. */
export type ConversionCommandView = ChannelConversionCommandView;

export function conversionCommandView(command: typeof channelConversionCommands.$inferSelect): ConversionCommandView {
  return {
    id: command.id, kind: command.kind, status: command.status, jobId: command.jobId,
    error: command.error, createdAt: command.createdAt.toISOString(),
  };
}

export async function attachLatestChannelConversionJobs<T extends { id: string; serverId: string }>(
  rows: T[],
): Promise<Array<T & { conversionJob: ChannelConversionJobView | null; conversionCommand: ConversionCommandView | null; conversionState: ChannelConversionState }>> {
  if (rows.length === 0) return [];
  // Both facts must come from one read snapshot: a command committed between
  // two ordinary reads must not be paired with the pre-command failed job.
  return getDb().transaction(async (db) => {
    const jobs = await db
      .selectDistinctOn([channelConversionJobs.sourceChannelId])
      .from(channelConversionJobs)
      .where(and(
        inArray(channelConversionJobs.serverId, [...new Set(rows.map((row) => row.serverId))]),
        inArray(channelConversionJobs.sourceChannelId, rows.map((row) => row.id)),
      ))
      .orderBy(channelConversionJobs.sourceChannelId, sql`CASE WHEN ${channelConversionJobs.status} IN ('pending', 'running', 'failed') THEN 0 ELSE 1 END`,
        desc(channelConversionJobs.updatedAt), desc(channelConversionJobs.createdAt));
    const bySource = new Map<string, ChannelConversionJobView>();
    for (const job of jobs) {
      if (!bySource.has(job.sourceChannelId)) bySource.set(job.sourceChannelId, conversionJobView(job));
    }
    const commands = await db.selectDistinctOn([channelConversionCommands.sourceChannelId]).from(channelConversionCommands).where(and(
      inArray(channelConversionCommands.sourceChannelId, rows.map(row => row.id)),
      inArray(channelConversionCommands.serverId, [...new Set(rows.map(row => row.serverId))]),
    )).orderBy(channelConversionCommands.sourceChannelId, sql`CASE WHEN ${channelConversionCommands.status} = 'pending' THEN 0 ELSE 1 END`, desc(channelConversionCommands.createdAt));
    const commandsBySource = new Map<string, ConversionCommandView>();
    for (const command of commands) {
      if (!commandsBySource.has(command.sourceChannelId)) commandsBySource.set(command.sourceChannelId, conversionCommandView(command));
    }
    return rows.map((row) => {
      const job = bySource.get(row.id) ?? null;
      const command = commandsBySource.get(row.id) ?? null;
      return {
        ...row,
        conversionJob: isActiveChannelConversionJob(job) ? job : null,
        conversionCommand: command,
        conversionState: projectConversionState(command, job),
      };
    });
  }, { isolationLevel: "repeatable read", accessMode: "read only" });
}

export function canCancelChannelConversion(job: Pick<ChannelConversionJob, "status" | "phase" | "progress" | "canonicalChannelId" | "jointChannelId">): boolean {
  const progress = normalizeProgress(job.progress);
  if (job.status === "failed" && progress.rollbackState === "restored") return true;
  return ["pending", "running", "failed"].includes(job.status)
    && !progress.audienceCutoverAt
    && !["residual_cleanup", "finalize", "done", "online_switched"].includes(job.phase);
}

/**
 * The progress keys a client reads (JointConversionSection, the channel
 * store's conversion state). The stored progress is the runner's working
 * state: it holds the converted audience (every agent and person on the
 * server, for a public channel, personal assistants included), task and upload
 * ids. None of that leaves the server.
 */
const CLIENT_CONVERSION_PROGRESS_KEYS = [
  "canonicalCopyStarted", "uploadCount", "errorCode", "failedAt", "relockedAt", "rollbackState",
] as const;

/** A conversion job as any client receives it: ChannelConversionJobView, with only the progress it reads. */
export function conversionJobView(
  job: Pick<ChannelConversionJob, "id" | "status" | "phase" | "progress" | "error"> & { canCancel?: boolean },
): ChannelConversionJobView {
  const stored = job.progress && typeof job.progress === "object" && !Array.isArray(job.progress)
    ? job.progress as Record<string, unknown>
    : {};
  const progress: Record<string, unknown> = {};
  for (const key of CLIENT_CONVERSION_PROGRESS_KEYS) {
    if (stored[key] !== undefined) progress[key] = stored[key];
  }
  return {
    id: job.id,
    status: job.status,
    // The cleanup after an online switch is, to a client, the cleanup phase it
    // already knows (its step and progress): a client older than the phase
    // must not show an unknown one.
    phase: job.phase === "online_switched" ? "residual_cleanup" : job.phase,
    canCancel: job.canCancel ?? canCancelChannelConversion(job as ChannelConversionJob),
    // The writer fence's own rule (conversionJobRefusesWriters), not a copy.
    blocksSending: conversionJobRefusesWriters(job),
    progress,
    error: job.error,
  };
}

function projectConversionJob(job: ChannelConversionJob): ChannelConversionReceipt {
  return { ...job, canCancel: canCancelChannelConversion(job) };
}

export async function cancelChannelConversionJob(jobId: string, transaction?: DatabaseTransaction): Promise<ChannelConversionReceipt> {
  const db = transaction ?? getDb();
  const [routing] = await db
    .select({ serverId: channelConversionJobs.serverId, sourceChannelId: channelConversionJobs.sourceChannelId })
    .from(channelConversionJobs)
    .where(eq(channelConversionJobs.id, jobId))
    .limit(1);
  if (!routing) throw new ChannelConversionError("Conversion job not found", "job_not_found");

  return withChannelConversionResourceBoundedLock(routing.serverId, routing.sourceChannelId, conversionBusy, (tx) => cancelInTransaction(tx, jobId), transaction)
    .catch((error: unknown) => {
      // An online move's rollback gave up a lock wait (or lost a deadlock
      // check): its transaction rolled back, nothing changed. The same 409
      // "in progress" a busy conversion lock answers; the request can be sent again.
      if (isLockWaitAbort(error)) throw new ChannelConversionBusyError({ cause: error });
      throw error;
    });
}

async function cancelInTransaction(tx: DatabaseTransaction, jobId: string): Promise<ChannelConversionReceipt> {
  const [job] = await tx.select().from(channelConversionJobs).where(eq(channelConversionJobs.id, jobId)).limit(1);
  if (!job) throw new ChannelConversionError("Conversion job not found", "job_not_found");
  if (job.status === "canceled") return projectConversionJob(job);
  // An online move whose run back kept failing (failed, not restored):
  // cancel resumes the run back, now for the cancel (it ends canceled).
  if (job.status === "failed" && job.phase === "online_cancel" && normalizeProgress(job.progress).rollbackState !== "restored") {
    return projectConversionJob(await resumeOnlineMoveRunBack(tx, job, { cancel: true }));
  }
  // An online move is canceled in batches (U2): this only turns the mover
  // around (online_cancel; the route stays canonical); runOnlineMoveJob moves
  // everything back, oldest first, and finishOnlineMoveCancel restores the
  // source in one small transaction at the end.
  if (job.status === "running" && isOnlineMovePhase(job.phase)) {
    if (job.phase === "online_cancel") return projectConversionJob(job);
    const now = currentDate();
    const [turned] = await tx.update(channelConversionJobs).set({
      phase: "online_cancel",
      progress: { ...normalizeProgress(job.progress), cancelRequestedAt: now.toISOString(), completionBroadcastAt: null },
      updatedAt: now,
    }).where(eq(channelConversionJobs.id, job.id)).returning();
    return projectConversionJob(turned ?? job);
  }
  if (["done", "succeeded"].includes(job.status) || job.phase === "done") {
    throw new ChannelConversionError(
      "This conversion has already reached a terminal state and cannot be canceled",
      "channel_conversion_cancel_not_allowed",
    );
  }
  if (!canCancelChannelConversion(job)) {
    throw new ChannelConversionError(
      "This conversion has already switched channel access; retry it to finish.",
      "channel_conversion_cancel_after_copy",
    );
  }
  await rollbackConversionToSource(tx, job);
  const [canceled] = await tx
    .update(channelConversionJobs)
    .set({
      state: "canceled",
      status: "canceled",
      phase: "done",
      progress: { ...normalizeProgress(job.progress), completionBroadcastAt: null },
      leaseOwner: null,
      leaseExpiresAt: null,
      updatedAt: currentDate(),
    })
    .where(eq(channelConversionJobs.id, job.id))
    .returning();
  return projectConversionJob(canceled);
}

/**
 * A failed online move's run back (online_cancel, the source not restored)
 * running again, in `tx`, which holds the conversion lock exclusively: the
 * source row too (the online route comes back with the running status), its
 * failure count reset. `cancel`: from now on for a cancel (it ends canceled,
 * not failed).
 */
async function resumeOnlineMoveRunBack(tx: DatabaseTransaction, job: ChannelConversionJob, options: { cancel?: boolean }): Promise<ChannelConversionJob> {
  await tx.execute(sql`SELECT set_config('lock_timeout', ${ONLINE_MOVE_CANCEL_SOURCE_LOCK_TIMEOUT}, true)`);
  await tx.select({ id: channels.id }).from(channels).where(eq(channels.id, job.sourceChannelId)).for("update");
  const now = currentDate();
  const { onlineMoveFailedAt, ...progress } = normalizeProgress(job.progress);
  const [resumed] = await tx.update(channelConversionJobs).set({
    state: stateForLegacyPhase("online_cancel"),
    status: "running",
    error: null,
    updatedAt: now,
    progress: {
      ...progress,
      ...(options.cancel ? { cancelRequestedAt: now.toISOString() } : onlineMoveFailedAt ? { onlineMoveFailedAt } : {}),
      onlineMoveFailures: 0,
      onlineMoveBusy: 0,
      onlineSwitchSizeBusy: 0,
      relockedAt: now.toISOString(),
      retryState: "running",
      completionBroadcastAt: null,
    },
  }).where(eq(channelConversionJobs.id, job.id)).returning();
  return resumed ?? job;
}

/**
 * The most rows the online cancel's final transaction moves back itself: the
 * ones written to the canonical side after the last reverse batch found it
 * empty (a send between that scan and the exclusive conversion lock). More
 * than this: the transaction changes nothing and another batch runs first.
 */
export const ONLINE_MOVE_CANCEL_DRAIN_MAX_ROWS = 256;

/**
 * The online cancel's final transaction (U2): the conversion lock exclusively
 * (bounded), so no writer and no batch runs; then, under it, the canonical
 * channel, its threads and task conversations are checked again (a send can
 * have committed after the last reverse batch's empty scan, before this lock):
 * at most ONLINE_MOVE_CANCEL_DRAIN_MAX_ROWS rows left, and
 * rollbackConversionToSource moves them back in this same transaction (with
 * the tasks it re-keys), removes the joint rows, canonical threads and task
 * conversations, and takes the source FOR UPDATE last (the route goes back to
 * the source as the job leaves online_cancel, in this commit). An
 * acknowledged send is therefore never stranded on a removed canonical row.
 * The switch (step 5) must recheck the same way, under the same locks, that
 * the source and its local faces hold nothing before it makes the channel joint.
 */
export async function finishOnlineMoveCancel(jobId: string): Promise<"canceled" | "not_drained" | "busy" | "idle"> {
  const [routing] = await getDb().select({ serverId: channelConversionJobs.serverId, sourceChannelId: channelConversionJobs.sourceChannelId })
    .from(channelConversionJobs).where(eq(channelConversionJobs.id, jobId)).limit(1);
  if (!routing) return "idle";
  try {
    return await withChannelConversionResourceBoundedLock(routing.serverId, routing.sourceChannelId, conversionBusy, async (tx) => {
      // Writers and readers queue on the exclusive lock this holds: the whole
      // transaction runs under a budget, as the start's (checked between
      // steps, each step's statements and lock waits capped at what is left).
      const budget = new OnlineMoveStartBudget(
        tx, CHANNEL_CONVERSION_ONLINE_CANCEL_BUDGET_MS, CHANNEL_CONVERSION_ONLINE_CANCEL_STATEMENT_TIMEOUT_MS, CHANNEL_CONVERSION_ONLINE_START_LOCK_TIMEOUT_MS,
      );
      const [job] = await tx.select().from(channelConversionJobs).where(eq(channelConversionJobs.id, jobId)).limit(1);
      if (!job || job.status !== "running" || job.phase !== "online_cancel" || !job.canonicalChannelId) return "idle";
      const canonicalChannelId = job.canonicalChannelId;
      const left = await budget.step("recheck", () => countOnlineMoveRemaining(tx, job, canonicalChannelId, "reverse", ONLINE_MOVE_CANCEL_DRAIN_MAX_ROWS));
      if (left > ONLINE_MOVE_CANCEL_DRAIN_MAX_ROWS) return "not_drained";
      await rollbackConversionToSource(tx, job, (step, work) => budget.step(`rollback_${step}`, work));
      const now = currentDate();
      const progress = normalizeProgress(job.progress);
      // The move kept failing (ONLINE_MOVE_MAX_FAILURES) and was run back for
      // that, not for a cancel: it ends failed with the source restored, as a
      // fenced conversion's compensated failure (markJobFailed), so Retry
      // starts it again and a reservation riding it settles as an error.
      if (progress.onlineMoveFailedAt) {
        await tx.update(channelConversionJobs).set({
          state: "retry_waiting",
          status: "failed",
          // As a restored fenced failure: Retry restarts from prepare (fenced).
          phase: "prepare",
          error: ONLINE_MOVE_FAILED_RESTORED_MESSAGE,
          // rollbackConversionToSource removed the projection.
          canonicalChannelId: null,
          jointChannelId: null,
          progress: {
            ...progress,
            onlineCancelDrained: left,
            failedAt: now.toISOString(),
            awaitingRetryAt: now.toISOString(),
            retryState: "awaiting_retry",
            sourceLock: "released",
            rollbackState: "restored",
            rollbackAt: now.toISOString(),
            errorPhase: progress.errorPhase ?? "online_move",
            errorCode: ONLINE_MOVE_FAILED_ERROR_CODE,
            completionBroadcastAt: null,
          },
          leaseOwner: null,
          leaseExpiresAt: null,
          updatedAt: now,
        }).where(eq(channelConversionJobs.id, job.id));
        addTraceEvent("server.channel_conversion.online_move.failed_restored", { job_id: job.id, channel_id: job.sourceChannelId, rows_drained: left });
        return "canceled" as const;
      }
      await tx.update(channelConversionJobs).set({
        state: "canceled",
        status: "canceled",
        phase: "done",
        progress: { ...progress, completionBroadcastAt: null, onlineCancelDrained: left },
        leaseOwner: null,
        leaseExpiresAt: null,
        updatedAt: now,
      }).where(eq(channelConversionJobs.id, job.id));
      addTraceEvent("server.channel_conversion.online_move.canceled", { job_id: job.id, channel_id: job.sourceChannelId, rows_drained: left });
      return "canceled" as const;
    });
  } catch (error) {
    // Busy, a lock wait or a deadlock given up, a statement over its time, or
    // the whole budget spent: the transaction rolled back, nothing changed.
    if (error instanceof ChannelConversionBusyError || isOnlineMoveStartAbort(error)) {
      addTraceEvent("server.channel_conversion.online_move.cancel_final_busy", {
        job_id: jobId, channel_id: routing.sourceChannelId,
        error_class: error instanceof OnlineMoveStartBudgetExceededError ? "OnlineMoveBudgetExceeded" : classifyConversionErrorClass(error),
      });
      return "busy";
    }
    throw error;
  }
}

/** The online cancel's final transaction's whole budget, and its per-statement cap (lock waits: the start's cap). */
export const CHANNEL_CONVERSION_ONLINE_CANCEL_BUDGET_MS = 5_000;
export const CHANNEL_CONVERSION_ONLINE_CANCEL_STATEMENT_TIMEOUT_MS = 3_000;

/**
 * The most late rows the switch moves in its own transaction: rows written to
 * the source or its local faces after the last batch found them empty (see
 * finishOnlineMoveSwitch). About 4 ms a row cold (Ray), so 64 fit well inside
 * the switch's budget; more than this and the job goes back to the mover.
 */
export const ONLINE_MOVE_SWITCH_LATE_ROWS_MAX = 64;

/** The switch's whole budget, its per-statement cap and its lock waits: the online cancel's final transaction's. */
export const CHANNEL_CONVERSION_ONLINE_SWITCH_BUDGET_MS = 5_000;
export const CHANNEL_CONVERSION_ONLINE_SWITCH_STATEMENT_TIMEOUT_MS = 3_000;
export const CHANNEL_CONVERSION_ONLINE_SWITCH_LOCK_TIMEOUT_MS = 2_000;

let switchLateRowsMaxForTest: number | null = null;
/** Test seam (the timing measurement): the late-row limit the switch moves in its transaction. */
export function setOnlineMoveSwitchLateRowsMaxForTest(limit: number | null): void {
  if (process.env.NODE_ENV !== "test") throw new Error("online switch seams are test-only");
  switchLateRowsMaxForTest = limit;
}

let switchStepObserverForTest: ((step: string, ms: number) => void) | null = null;
/** Test seam: told each step of a switch's transaction and how long it took. */
export function setOnlineMoveSwitchStepObserverForTest(observer: typeof switchStepObserverForTest): void {
  if (process.env.NODE_ENV !== "test") throw new Error("online switch seams are test-only");
  switchStepObserverForTest = observer;
}

let beforeSwitchCommitForTest: ((tx: DatabaseExecutor) => Promise<void>) | null = null;
/** Test seam: runs in the switch's transaction after all its writes, before it commits. */
export function setBeforeOnlineMoveSwitchCommitForTest(hook: typeof beforeSwitchCommitForTest): void {
  if (process.env.NODE_ENV !== "test") throw new Error("online switch seams are test-only");
  beforeSwitchCommitForTest = hook;
}

/** Thrown inside the switch's transaction to roll it back and answer busy. */
class OnlineMoveSwitchBusy extends Error {
  /** `size`: given up on its own work's length, not a lock (onlineMoveSwitchBusyCause). */
  constructor(readonly reason: string, readonly size = false) {
    super(`online move switch busy: ${reason}`);
    this.name = "OnlineMoveSwitchBusy";
  }
}

/** The switch's steps that wait on a lock others hold (users, the conversion lock, the members, the source row): their time is traced on a busy switch, for diagnosis only. */
const ONLINE_MOVE_SWITCH_LOCK_STEPS: ReadonlySet<string> = new Set(["users", "conversion_lock", "admission", "source_lock"]);

/**
 * Why a switch gave up (#wg-rbac:#113, Tenny 863804fb), by error code only.
 * `size`: a statement over its time (57014; never a lock wait, since every
 * step's lock_timeout is at most its statement_timeout and Postgres reports a
 * tie as the lock timeout): the channel's size does not change between tries
 * (ONLINE_MOVE_SWITCH_MAX_SIZE_BUSY). `lock`: everything else (55P03, 40P01,
 * the conversion lock not obtained, late rows someone holds or the people
 * changed under it, the switch's budget spent): at the online cap the switch
 * does about 50 ms of its own work against a 5 s budget, so a budget overrun
 * without a statement timeout is contention or a slow database, not size. It
 * retries with backoff (ONLINE_MOVE_MAX_BUSY).
 */
function onlineMoveSwitchBusyCause(error: unknown): "lock" | "size" {
  if (error instanceof OnlineMoveSwitchBusy && error.size) return "size";
  for (let current: unknown = error, depth = 0; current && depth < 5; depth += 1) {
    if ((current as { code?: unknown }).code === "57014") return "size";
    current = (current as { cause?: unknown }).cause;
  }
  return "lock";
}

/**
 * The online move's switch (step 5): one small transaction that makes the
 * source the host's joint projection once the mover moved everything
 * (`online_moved`). Shaped like the online cancel's final transaction, under
 * the same budget (5 s in all, 3 s a statement, 2 s a lock wait):
 *
 *  1. the source's people read unlocked, then their users rows KEY SHARE in
 *     id order (lockJointUsersFirst), before every other lock;
 *  2. the conversion lock exclusively (writers and mover batches take it
 *     shared, so none runs now);
 *  3. the job by primary key: nothing unless running and `online_moved`;
 *  4. the late-row recheck: rows written to the source or its local faces
 *     after the last batch found them empty (countOnlineMoveRemaining).
 *     None: on. At most ONLINE_MOVE_SWITCH_LATE_ROWS_MAX: moved here, then
 *     counted again (a row someone holds is skipped: busy). More: the job
 *     goes back to `online_move` and the mover takes them;
 *  5. the people again, under the lock: one not locked in 1 is busy;
 *  6. the server's admission source (servers FOR SHARE, the members'
 *     server_members rows KEY SHARE: lockJointHumanAdmissionSource), so a
 *     member leaving the server now either commits first (their channel
 *     membership is gone when the mirror reads it) or waits for this commit
 *     (and their removal then ends their joint membership). Server-level
 *     removal and server deletion take server_members (and servers) without
 *     the conversion lock, and every channel-level writer that takes
 *     server_members does so after the conversion lock (shared): the order
 *     conversion lock, then members agrees with all of them (pinned by
 *     channelConversionOnlineSwitch.realPg.test.ts, both orders);
 *  7. the source row FOR UPDATE, waiting at most 500 ms (below
 *     deadlock_timeout: this is the side that gives up);
 *  8. the off-server people and agents removed from the channel, and the
 *     audience read from what is left (audienceCutover without its type
 *     change);
 *  9. the membership mirror's locks (flag, J), the source made `joint`
 *     (guest_visible off; its projection exists since the start), the mirror
 *     applied: every remaining person is a joint member in this commit;
 * 10. action cards to reconfirm, the ledger, and the job to
 *     `online_switched` with the cut off audience recorded (the cheap sets:
 *     the source's former members and agents, and for a public channel the
 *     whole server; the residue discovery is the first cleanup batch's);
 * 11. only when an external invite's connection rides this job
 *     (external_connect_generation): its reservation's hand-off
 *     (handOffExternalConnect, as the fenced finalize's), the invite row the
 *     last lock taken (connectJointChannel also takes J before it; revoke,
 *     settle and lapse take it with no conversion lock or J after it), then
 *     its membership sources from the mirror just applied. An emailed joiner
 *     no longer in the channel is refused there (as in the finalize), never
 *     the switch.
 *
 * The type change, the job leaving the routed phases and the invite's
 * hand-off commit together: the route hands over from the online move's to
 * the joint projection's (both the canonical channel), and there is never a
 * committed switch whose invite still waits in `conversion`. Any lock wait or
 * statement given up, a deadlock, or the budget spent: rolled back, "busy"
 * when it waited on others, "busy_size" when it ran out of time on its own
 * work (onlineMoveSwitchBusyCause; the job stays `online_moved`, the invite
 * `connecting` in `conversion`); any other error rolls back the same way and
 * is thrown.
 */
export async function finishOnlineMoveSwitch(jobId: string): Promise<OnlineMoveSwitchOutcome> {
  const [routing] = await getDb().select({ serverId: channelConversionJobs.serverId, sourceChannelId: channelConversionJobs.sourceChannelId, phase: channelConversionJobs.phase, status: channelConversionJobs.status })
    .from(channelConversionJobs).where(eq(channelConversionJobs.id, jobId)).limit(1);
  if (!routing || routing.status !== "running" || routing.phase !== "online_moved") return "idle";
  if (await isOnlineGatedSwitchEnabled(routing.serverId)) return finishOnlineMoveSwitchGated(jobId, routing);
  return onlineMoveSwitchTransaction(jobId, routing, null);
}

type OnlineMoveSwitchOutcome = "switched" | "not_drained" | "busy" | "busy_size" | "idle";
type OnlineMoveSwitchRouting = { serverId: string; sourceChannelId: string };

/**
 * The switch's transaction (finishOnlineMoveSwitch's steps). `gate` null:
 * today's, in one transaction. A gate (the gated switch, its verify done):
 * the per-pair recheck is the verify's, so this one checks the gate and the
 * source alone, and records only the channel-level audience.
 */
async function onlineMoveSwitchTransaction(jobId: string, routing: OnlineMoveSwitchRouting, gate: { epoch: string } | null): Promise<OnlineMoveSwitchOutcome> {
  const guessedUserIds = await sourceChannelHumanIds(getDb(), routing.sourceChannelId);
  const lateRowsMax = switchLateRowsMaxForTest ?? ONLINE_MOVE_SWITCH_LATE_ROWS_MAX;
  const timing = { startedAt: performance.now(), lockStepsMs: 0 };
  try {
    return await getDb().transaction(async (tx) => {
      const budget = new OnlineMoveStartBudget(
        tx, CHANNEL_CONVERSION_ONLINE_SWITCH_BUDGET_MS, CHANNEL_CONVERSION_ONLINE_SWITCH_STATEMENT_TIMEOUT_MS, CHANNEL_CONVERSION_ONLINE_SWITCH_LOCK_TIMEOUT_MS,
      );
      const step = async <T>(name: string, work: () => Promise<T>): Promise<T> => {
        const startedAt = performance.now();
        try {
          return await budget.step(name, work);
        } finally {
          const ms = performance.now() - startedAt;
          if (ONLINE_MOVE_SWITCH_LOCK_STEPS.has(name)) timing.lockStepsMs += ms;
          switchStepObserverForTest?.(name, ms);
        }
      };
      await step("users", () => lockJointUsersFirst(tx, { userIds: guessedUserIds }));
      await step("conversion_lock", () => lockChannelConversionResourceInTransaction(tx, routing.serverId, routing.sourceChannelId));
      const [job] = await step("job", () => tx.select().from(channelConversionJobs).where(eq(channelConversionJobs.id, jobId)).limit(1));
      if (!job || job.status !== "running" || job.phase !== "online_moved" || !job.canonicalChannelId || !job.jointChannelId) return "idle";
      const canonicalChannelId = job.canonicalChannelId;
      const { onlineDrainGate, onlineDrainVerified, ...ungated } = normalizeProgress(job.progress);
      if (gate && (!onlineDrainGateHolds(job) || onlineDrainGate?.epoch !== gate.epoch || onlineDrainVerified !== gate.epoch)) {
        throw new OnlineMoveSwitchBusy("gate_lost");
      }
      // Gated: every pair was rechecked by the verify, under the gate; only
      // the source's own rows are looked at again here (a fixed cost).
      const mapping = gate
        ? { local: [job.sourceChannelId], canonical: [canonicalChannelId] }
        : await step("mapping", () => loadOnlineMoveMapping(tx, job, canonicalChannelId));
      const late = await step("recheck", () => countOnlineMoveRemaining(tx, job, canonicalChannelId, "forward", lateRowsMax, { mapping }));
      if (late > lateRowsMax) {
        await tx.update(channelConversionJobs).set({
          phase: "online_move",
          progress: { ...ungated, onlineSwitchReturns: (ungated.onlineSwitchReturns ?? 0) + 1, ...onlineMoveCountsReset(ungated) },
          updatedAt: currentDate(),
        }).where(eq(channelConversionJobs.id, job.id));
        addTraceEvent("server.channel_conversion.online_move.switch_not_drained", { job_id: job.id, channel_id: job.sourceChannelId, late_rows: late, gated: gate !== null });
        return "not_drained" as const;
      }
      if (late > 0) {
        await step("late_rows", () => moveOnlineMoveLateRows(tx, job, canonicalChannelId, lateRowsMax, { mapping, batchKey: `switch_late:${randomUUID()}` }));
        const left = await step("late_rows_recheck", () => countOnlineMoveRemaining(tx, job, canonicalChannelId, "forward", 0, { mapping }));
        if (left > 0) throw new OnlineMoveSwitchBusy("late_rows_held");
      }
      const locked = new Set(guessedUserIds);
      const humans = await step("humans", () => sourceChannelHumanIds(tx, job.sourceChannelId));
      if (humans.some((id) => !locked.has(id))) throw new OnlineMoveSwitchBusy("people_changed");
      await step("admission", () => lockJointHumanAdmissionSource(tx, job.serverId, humans));
      await step("source_lock", async () => {
        await tx.execute(sql`SELECT set_config('lock_timeout', ${ONLINE_MOVE_CANCEL_SOURCE_LOCK_TIMEOUT}, true)`);
        await tx.select({ id: channels.id }).from(channels).where(eq(channels.id, job.sourceChannelId)).for("update");
      });
      const progress = ungated;
      const gateLateRows = gate ? onlineDrainGate?.lateRows ?? 0 : 0;
      // The off-server people and agents leave the channel, and the audience
      // (who keeps access, who is cut off) is recorded; the source becomes
      // joint below, after the mirror's locks. Gated: the channel-level
      // audience only; the threads are the first cleanup batch's to read.
      const audience = await step("audience", () => audienceCutover({ tx, job, progress }, { advanceJob: false, discoverResidue: false, setJointType: false, deferThreads: gate !== null }));
      const mirror = await step("mirror_prepare", () => prepareJointHumanMembershipMirror(tx, { channelIds: [job.sourceChannelId] }, "join"));
      await step("type", async () => {
        const [updated] = await tx.update(channels).set({ type: "joint", guestVisible: false })
          .where(and(eq(channels.id, job.sourceChannelId), eq(channels.serverId, job.serverId), sql`${channels.type} IN ('channel', 'private')`))
          .returning({ id: channels.id });
        if (!updated) throw new Error("online move switch: the source channel is missing or not an ordinary channel");
      });
      await step("mirror_apply", () => mirror.apply());
      const cards = await step("cards", () => requireActionCardReconfirmationAfterCutover(tx, {
        id: job.id, serverId: job.serverId, sourceChannelId: job.sourceChannelId, conversionEpoch: job.conversionEpoch,
      }));
      const now = currentDate();
      const ledger = {
        epoch: job.conversionEpoch,
        sourceType: audience.sourceType,
        scopeCount: audience.threadIds.length + 2,
        retainedUserCount: audience.retainedUserIds.length,
        lostUserCount: audience.lostUserIds.length,
        retainedAgentCount: audience.retainedAgentIds.length,
        lostAgentCount: audience.lostAgentIds.length,
        checksum: createHash("sha256").update(stableStringify(audience)).digest("hex"),
      };
      await step("job_update", async () => {
        await recordConversionPhaseCommit(tx, {
          jobId: job.id, conversionEpoch: job.conversionEpoch, phase: "online_move", batchKey: "switched",
          sourceCount: audience.retainedUserIds.length, targetCount: audience.lostUserIds.length, checksumInput: ledger.checksum,
        });
        await tx.update(channelConversionJobs).set({
          phase: "online_switched",
          state: stateForLegacyPhase("online_switched"),
          progress: {
            ...progress,
            audienceCutoverAt: now.toISOString(),
            audienceCutover: audience,
            audienceCutoverLedger: ledger,
            onlineSwitchedAt: now.toISOString(),
            onlineSwitchLateRows: late + gateLateRows,
            ...(gate ? { onlineSwitchGated: true } : {}),
            ...onlineMoveCountsReset(progress),
            completionBroadcastAt: null,
          },
          updatedAt: now,
        }).where(eq(channelConversionJobs.id, job.id));
      });
      const handOff = job.externalConnectGeneration
        ? await step("external_connect", () => handOffExternalConnect(tx, job))
        : null;
      await beforeSwitchCommitForTest?.(tx);
      addTraceEvent("server.channel_conversion.online_move.switched", {
        job_id: job.id, channel_id: job.sourceChannelId, late_rows: late + gateLateRows, cards, gated: gate !== null,
        ...(handOff ? { external_connect_moved: handOff.moved, external_connect_refused_leavers: handOff.refusedLeavers } : {}),
        retained_users: audience.retainedUserIds.length, lost_users: audience.lostUserIds.length, lost_agents: audience.lostAgentIds.length,
      });
      return "switched" as const;
    });
  } catch (error) {
    return onlineMoveSwitchBusyOutcome(error, jobId, routing, timing, gate ? "switch" : null);
  }
}

/**
 * A switch's (or a gated switch's gate or verify transaction's) error: busy
 * or busy_size when it gave up (OnlineMoveSwitchBusy, the conversion busy, a
 * lock wait, statement or budget given up: traced switch_busy), else rethrown.
 */
function onlineMoveSwitchBusyOutcome(
  error: unknown,
  jobId: string,
  routing: OnlineMoveSwitchRouting,
  timing: { startedAt: number; lockStepsMs: number },
  gatedStep: "gate" | "verify" | "switch" | null,
): "busy" | "busy_size" {
  if (error instanceof OnlineMoveSwitchBusy || error instanceof ChannelConversionBusyError || isOnlineMoveStartAbort(error)) {
    const elapsedMs = performance.now() - timing.startedAt;
    const cause = onlineMoveSwitchBusyCause(error);
    addTraceEvent("server.channel_conversion.online_move.switch_busy", {
      job_id: jobId, channel_id: routing.sourceChannelId, cause,
      elapsed_ms: Math.round(elapsedMs), lock_steps_ms: Math.round(timing.lockStepsMs),
      error_class: error instanceof OnlineMoveSwitchBusy ? error.reason
        : error instanceof OnlineMoveStartBudgetExceededError ? "OnlineMoveBudgetExceeded" : classifyConversionErrorClass(error),
      ...(gatedStep ? { gated_step: gatedStep } : {}),
    });
    return cause === "size" ? "busy_size" : "busy";
  }
  throw error;
}

/** Pairs the gated switch's verify rechecks per chunk (a mover batch's mapping, sliced). */
export const ONLINE_DRAIN_VERIFY_CHUNK_PAIRS = 128;
/** How long one verify transaction goes on taking chunks before it commits its cursor and the next takes over. */
export const ONLINE_DRAIN_VERIFY_TRANSACTION_MS = 1_000;
/**
 * The longest a gate may refuse writers before the gated switch gives up
 * (busy_size: the channel's size, as a switch out of time). Past the writers'
 * wait (CHANNEL_WRITER_GATE_RETRY_MS) they are answered 409 already, so this
 * only bounds how long that lasts.
 */
export const ONLINE_DRAIN_GATE_MAX_MS = CHANNEL_CONVERSION_ONLINE_SWITCH_BUDGET_MS;
/** A verify transaction's (and a gate clear's) lock waits and statements: a mover batch's. */
const ONLINE_DRAIN_VERIFY_LOCK_TIMEOUT = "1s";
const ONLINE_DRAIN_VERIFY_STATEMENT_TIMEOUT = "3s";

let drainVerifyChunkForTest: { pairs: number; transactionMs: number } | null = null;
/** Test seam: the verify's chunk (pairs) and how long a verify transaction goes on (so a small channel takes several). */
export function setOnlineDrainVerifyChunkForTest(chunk: typeof drainVerifyChunkForTest): void {
  if (process.env.NODE_ENV !== "test") throw new Error("online switch seams are test-only");
  drainVerifyChunkForTest = chunk;
}

let gatedSwitchForTest: boolean | null = null;
/** Test seam: the gated switch on (true) or off (false) whatever channel_conversion_online_gated_switch_v1 says; null reads the flag. */
export function setOnlineGatedSwitchForTest(on: boolean | null): void {
  if (process.env.NODE_ENV !== "test") throw new Error("online switch seams are test-only");
  gatedSwitchForTest = on;
}

type OnlineDrainGateReport = { outcome: OnlineMoveSwitchOutcome | "error"; refusalMs: number; verifyTransactions: number; lateRows: number };
let drainGateHooksForTest: {
  /** After the gate committed, before the first verify transaction. */
  afterGate?: () => Promise<void>;
  /** After the verify marked the gate verified, before the switch's transaction. */
  afterVerify?: () => Promise<void>;
  /** Told how a gated switch ended and how long its gate refused writers. */
  report?: (report: OnlineDrainGateReport) => void;
} | null = null;
/** Test seam: hooks into a gated switch (finishOnlineMoveSwitchGated). */
export function setOnlineDrainGateHooksForTest(hooks: typeof drainGateHooksForTest): void {
  if (process.env.NODE_ENV !== "test") throw new Error("online switch seams are test-only");
  drainGateHooksForTest = hooks;
}

/** channel_conversion_online_gated_switch_v1, server-scoped; a failed read is off (today's switch). */
async function isOnlineGatedSwitchEnabled(serverId: string): Promise<boolean> {
  if (gatedSwitchForTest !== null) return gatedSwitchForTest;
  try {
    return (await evaluateFeatureFlag({ key: CHANNEL_CONVERSION_ONLINE_GATED_SWITCH_FEATURE_FLAG_KEY, serverId })).enabled === true;
  } catch (error) {
    console.warn("[ChannelConversion] gated switch flag read failed; switching in one transaction", { serverId, errorClass: errorClassOf(error) });
    return false;
  }
}

/**
 * The gated switch (channel_conversion_online_gated_switch_v1, #wg-rbac:#114
 * PR c): the switch's per-pair recheck taken out of its transaction, so the
 * switch does a fixed amount of work whatever the channel's thread count.
 *
 *  1. The gate (setOnlineDrainGate): the conversion lock exclusively (it
 *     waits out the writers in flight, at most the switch's lock wait), the
 *     job row, the gate in its progress. From its commit on, every writer's
 *     fence refuses (onlineDrainGateHolds; withChannelWriterFence waits it
 *     out), so nothing new lands in the source or its local faces.
 *  2. The verify (verifyOnlineDrainChunks): transactions under the lock
 *     shared and the job row (SKIP LOCKED), rechecking the pairs in id order,
 *     ONLINE_DRAIN_VERIFY_CHUNK_PAIRS at a time, moving any row written before
 *     the gate (more than the switch moves: back to the mover), the gate's
 *     cursor committed with each; the last marks the gate verified.
 *  3. The switch (onlineMoveSwitchTransaction with the gate): as today's,
 *     less the per-pair recheck (the gate and the source alone) and the
 *     threads' audience (the first cleanup batch's).
 *
 * Any outcome but switched clears the gate (clearOnlineDrainGate); a crash
 * leaves it to the next driver pass (runOnlineMoveJob) or the next gate,
 * which replaces it. It never expires on a timer (the replicas' clocks
 * differ), and any phase change voids it. The refusal window (the gate's
 * commit to the switch's, or to the gate's clearing) is traced
 * (online_move.drain_gate).
 */
async function finishOnlineMoveSwitchGated(jobId: string, routing: OnlineMoveSwitchRouting): Promise<OnlineMoveSwitchOutcome> {
  const lateRowsMax = switchLateRowsMaxForTest ?? ONLINE_MOVE_SWITCH_LATE_ROWS_MAX;
  const timing = { startedAt: performance.now(), lockStepsMs: 0 };
  let gate: { epoch: string; setAt: number } | null = null;
  let outcome: OnlineMoveSwitchOutcome | null = null;
  let verifyTransactions = 0;
  let lateRows = 0;
  let step: "gate" | "verify" | "switch" = "gate";
  try {
    const set = await setOnlineDrainGate(jobId, routing, timing);
    if (set === null) {
      outcome = "idle";
      return outcome;
    }
    gate = { epoch: set, setAt: performance.now() };
    await drainGateHooksForTest?.afterGate?.();
    step = "verify";
    for (;;) {
      if (performance.now() - gate.setAt > ONLINE_DRAIN_GATE_MAX_MS) throw new OnlineMoveSwitchBusy("gate_over_time", true);
      verifyTransactions += 1;
      const verified = await verifyOnlineDrainChunks(jobId, routing, gate.epoch, lateRowsMax);
      lateRows += verified.lateRows;
      if (verified.kind === "more") continue;
      if (verified.kind !== "verified") {
        outcome = verified.kind;
        return outcome;
      }
      break;
    }
    await drainGateHooksForTest?.afterVerify?.();
    step = "switch";
    outcome = await onlineMoveSwitchTransaction(jobId, routing, { epoch: gate.epoch });
    return outcome;
  } catch (error) {
    // The switch's transaction classifies its own; the gate's and the verify's here.
    outcome = onlineMoveSwitchBusyOutcome(error, jobId, routing, timing, step);
    return outcome;
  } finally {
    if (gate) {
      if (outcome !== "switched") await clearOnlineDrainGate(jobId, gate.epoch);
      const report: OnlineDrainGateReport = { outcome: outcome ?? "error", refusalMs: performance.now() - gate.setAt, verifyTransactions, lateRows };
      addTraceEvent("server.channel_conversion.online_move.drain_gate", {
        job_id: jobId, channel_id: routing.sourceChannelId, outcome: report.outcome,
        refusal_ms: Math.round(report.refusalMs), verify_transactions: verifyTransactions, late_rows: lateRows,
      });
      drainGateHooksForTest?.report?.(report);
    }
  }
}

/**
 * The gated switch's first transaction: the conversion lock exclusively,
 * waiting at most the switch's lock wait (writers and mover batches hold it
 * shared: the writers in flight finish first, and are all a verify has to
 * look for), then the job row, then the gate (a new epoch, on this mover
 * finish). Nothing else is locked: the order is a mover batch's. The job's
 * updated_at is not touched (the failure count keys on it). Returns the
 * epoch, or null when the job is no longer waiting for its switch.
 */
async function setOnlineDrainGate(jobId: string, routing: OnlineMoveSwitchRouting, timing: { lockStepsMs: number }): Promise<string | null> {
  return getDb().transaction(async (tx) => {
    await tx.execute(sql`SELECT set_config('lock_timeout', ${`${CHANNEL_CONVERSION_ONLINE_SWITCH_LOCK_TIMEOUT_MS}ms`}, true),
      set_config('statement_timeout', ${`${CHANNEL_CONVERSION_ONLINE_SWITCH_STATEMENT_TIMEOUT_MS}ms`}, true)`);
    const lockAt = performance.now();
    try {
      await lockChannelConversionResourceInTransaction(tx, routing.serverId, routing.sourceChannelId);
    } finally {
      timing.lockStepsMs += performance.now() - lockAt;
    }
    const [job] = await tx.select().from(channelConversionJobs).where(eq(channelConversionJobs.id, jobId)).for("update").limit(1);
    if (!job || job.status !== "running" || job.phase !== "online_moved" || !job.canonicalChannelId || !job.jointChannelId) return null;
    const { onlineDrainGate: _stale, onlineDrainVerified: _staleVerified, ...progress } = normalizeProgress(job.progress);
    const epoch = randomUUID();
    await tx.update(channelConversionJobs).set({
      progress: {
        ...progress,
        onlineDrainGate: { epoch, setAt: currentDate().toISOString(), moverFinishedAt: progress.onlineMover?.finishedAt ?? null, lateRows: 0, verifyTransactions: 0 },
      },
    }).where(eq(channelConversionJobs.id, job.id));
    return epoch;
  });
}

/**
 * One verify transaction of a gated switch: the conversion lock shared (the
 * writers are refused by the gate, not the lock), the job row FOR UPDATE SKIP
 * LOCKED, then the pairs after the gate's cursor in local id order,
 * ONLINE_DRAIN_VERIFY_CHUNK_PAIRS at a time, until they are all checked or
 * ONLINE_DRAIN_VERIFY_TRANSACTION_MS is spent: in each chunk the rows the
 * move would still move (countOnlineMoveRemaining), moved here when there are
 * at most `lateRowsMax` and counted again (one held by someone: busy), or the
 * job sent back to the mover when there are more (not_drained, as today's
 * switch). The cursor, and once every pair is clean the verified mark,
 * commit with it. The gate gone or replaced: busy.
 */
async function verifyOnlineDrainChunks(
  jobId: string,
  routing: OnlineMoveSwitchRouting,
  epoch: string,
  lateRowsMax: number,
): Promise<{ kind: "verified" | "more" | "not_drained" | "idle"; lateRows: number }> {
  const startedAt = performance.now();
  return getDb().transaction(async (tx) => {
    await tx.execute(sql`SELECT set_config('lock_timeout', ${ONLINE_DRAIN_VERIFY_LOCK_TIMEOUT}, true),
      set_config('statement_timeout', ${ONLINE_DRAIN_VERIFY_STATEMENT_TIMEOUT}, true)`);
    await lockChannelConversionResourceSharedInTransaction(tx, routing.serverId, routing.sourceChannelId);
    const [job] = await tx.select().from(channelConversionJobs)
      .where(and(eq(channelConversionJobs.id, jobId), eq(channelConversionJobs.status, "running")))
      .for("update", { skipLocked: true }).limit(1);
    if (!job) {
      const [exists] = await tx.select({ id: channelConversionJobs.id }).from(channelConversionJobs)
        .where(and(eq(channelConversionJobs.id, jobId), eq(channelConversionJobs.status, "running"))).limit(1);
      if (exists) throw new OnlineMoveSwitchBusy("job_held");
      return { kind: "idle" as const, lateRows: 0 };
    }
    if (job.phase !== "online_moved" || !job.canonicalChannelId) return { kind: "idle" as const, lateRows: 0 };
    const canonicalChannelId = job.canonicalChannelId;
    const progress = normalizeProgress(job.progress);
    const gate = progress.onlineDrainGate;
    if (!gate || gate.epoch !== epoch || !onlineDrainGateHolds(job)) throw new OnlineMoveSwitchBusy("gate_lost");
    const mapping = await loadOnlineMoveMapping(tx, job, canonicalChannelId);
    const pairs = mapping.local.map((local, index) => ({ local, canonical: mapping.canonical[index]! }))
      .sort((a, b) => (a.local < b.local ? -1 : a.local > b.local ? 1 : 0));
    const after = gate.verifiedThrough;
    let index = after === undefined ? 0 : pairs.findIndex((pair) => pair.local > after);
    if (index < 0) index = pairs.length;
    let cursor = after;
    let late = 0;
    while (index < pairs.length) {
      const chunk = pairs.slice(index, index + (drainVerifyChunkForTest?.pairs ?? ONLINE_DRAIN_VERIFY_CHUNK_PAIRS));
      const chunkMapping = { local: chunk.map((pair) => pair.local), canonical: chunk.map((pair) => pair.canonical) };
      const found = await countOnlineMoveRemaining(tx, job, canonicalChannelId, "forward", lateRowsMax, { mapping: chunkMapping });
      if (found > lateRowsMax) {
        const { onlineDrainGate: _gate, onlineDrainVerified: _verified, ...ungated } = progress;
        await tx.update(channelConversionJobs).set({
          phase: "online_move",
          progress: { ...ungated, onlineSwitchReturns: (ungated.onlineSwitchReturns ?? 0) + 1, ...onlineMoveCountsReset(ungated) },
          updatedAt: currentDate(),
        }).where(eq(channelConversionJobs.id, job.id));
        addTraceEvent("server.channel_conversion.online_move.switch_not_drained", { job_id: job.id, channel_id: job.sourceChannelId, late_rows: found, gated: true });
        return { kind: "not_drained" as const, lateRows: late };
      }
      if (found > 0) {
        await moveOnlineMoveLateRows(tx, job, canonicalChannelId, lateRowsMax, { mapping: chunkMapping, batchKey: `gate_late:${randomUUID()}` });
        if (await countOnlineMoveRemaining(tx, job, canonicalChannelId, "forward", 0, { mapping: chunkMapping }) > 0) throw new OnlineMoveSwitchBusy("late_rows_held");
        late += found;
      }
      index += chunk.length;
      cursor = chunk.at(-1)!.local;
      if (performance.now() - startedAt >= (drainVerifyChunkForTest?.transactionMs ?? ONLINE_DRAIN_VERIFY_TRANSACTION_MS)) break;
    }
    const verified = index >= pairs.length;
    await tx.update(channelConversionJobs).set({
      progress: {
        ...progress,
        onlineDrainGate: { ...gate, ...(cursor === undefined ? {} : { verifiedThrough: cursor }), lateRows: (gate.lateRows ?? 0) + late, verifyTransactions: (gate.verifyTransactions ?? 0) + 1 },
        ...(verified ? { onlineDrainVerified: epoch } : {}),
      },
    }).where(eq(channelConversionJobs.id, job.id));
    return { kind: verified ? "verified" as const : "more" as const, lateRows: late };
  });
}

/**
 * Takes a gate off a job's progress: `epoch` that gate only (the gated
 * switch's own, ending without a switch), null any (a driver pass finding
 * one left by a crash). The job row waited for briefly; a failure is logged,
 * and the next driver pass tries again. A gate left on a job no longer in
 * online_moved holds nothing (onlineDrainGateHolds) and is taken off too.
 */
async function clearOnlineDrainGate(jobId: string, epoch: string | null): Promise<void> {
  try {
    await getDb().transaction(async (tx) => {
      await tx.execute(sql`SELECT set_config('lock_timeout', ${ONLINE_DRAIN_VERIFY_LOCK_TIMEOUT}, true),
        set_config('statement_timeout', ${ONLINE_DRAIN_VERIFY_STATEMENT_TIMEOUT}, true)`);
      const [job] = await tx.select().from(channelConversionJobs).where(eq(channelConversionJobs.id, jobId)).for("update").limit(1);
      if (!job) return;
      const { onlineDrainGate, onlineDrainVerified, ...progress } = normalizeProgress(job.progress);
      if (!onlineDrainGate && onlineDrainVerified === undefined) return;
      if (epoch !== null && onlineDrainGate?.epoch !== epoch) return;
      await tx.update(channelConversionJobs).set({ progress }).where(eq(channelConversionJobs.id, job.id));
    });
  } catch (error) {
    console.warn("[ChannelConversion] clearing an online switch's writer gate failed; the next driver pass retries", { jobId, errorClass: errorClassOf(error) });
  }
}

/** How many cleanup batches after the switch may fail in a row before the job shows as failed (Retry resumes it). */
export const ONLINE_SWITCHED_CLEANUP_MAX_FAILURES = 5;
/**
 * How many cleanup batches after the switch may give up in a row (a lock wait
 * or a statement over its time) before the job shows as failed the same way:
 * a batch that always takes longer than its statement time would otherwise
 * retry forever. At the worker's pace (a pass every 500 ms, behind its other
 * jobs) that is half a minute or more of nothing but busy batches.
 */
export const ONLINE_SWITCHED_CLEANUP_MAX_BUSY = 30;
/** A cleanup batch's lock waits and statements (it holds the conversion lock shared, like a mover batch). */
const ONLINE_SWITCHED_CLEANUP_LOCK_TIMEOUT = "1s";
const ONLINE_SWITCHED_CLEANUP_STATEMENT_TIMEOUT = "3s";

let cleanupFailureForTest: string | null = null;
/** Test seam: every cleanup batch after the switch throws this error (a cleanup that keeps failing). */
export function setOnlineSwitchedCleanupFailureForTest(message: string | null): void {
  if (process.env.NODE_ENV !== "test") throw new Error("online switch seams are test-only");
  cleanupFailureForTest = message;
}

let cleanupTimeoutForTest = false;
/** Test seam: every cleanup batch after the switch runs over its statement time (57014, as Postgres reports it). */
export function setOnlineSwitchedCleanupTimeoutForTest(timeout: boolean): void {
  if (process.env.NODE_ENV !== "test") throw new Error("online switch seams are test-only");
  cleanupTimeoutForTest = timeout;
}

/**
 * Why a batch gave up, for its busy trace (the wrapper's class alone says
 * "Error"): `cause` lock_timeout (55P03), deadlock (40P01),
 * statement_timeout (57014), budget (an online budget spent) or other; the
 * Postgres SQLSTATE and the innermost error's class from the cause chain; and
 * the start of the statement that gave up (its SQL text only, never its
 * parameters), when the driver's error carries it.
 */
function busyCauseAttrs(error: unknown): { cause: string; pg_code?: string; root_error_class: string; statement?: string } {
  let pgCode: string | undefined;
  let statement: string | undefined;
  let root: unknown = error;
  for (let current: unknown = error, depth = 0; current && typeof current === "object" && depth < 5; depth += 1) {
    const code = (current as { code?: unknown }).code;
    if (pgCode === undefined && typeof code === "string" && /^[0-9A-Z]{5}$/.test(code)) pgCode = code;
    const query = (current as { query?: unknown }).query;
    if (statement === undefined && typeof query === "string") statement = query.replace(/\s+/g, " ").trim().slice(0, 120);
    root = current;
    current = (current as { cause?: unknown }).cause;
  }
  const cause = error instanceof OnlineMoveStartBudgetExceededError ? "budget"
    : pgCode === "55P03" ? "lock_timeout"
      : pgCode === "40P01" ? "deadlock"
        : pgCode === "57014" ? "statement_timeout"
          : "other";
  return {
    cause,
    ...(pgCode ? { pg_code: pgCode } : {}),
    root_error_class: root instanceof Error ? root.constructor.name : typeof root,
    ...(statement ? { statement } : {}),
  };
}

/**
 * One cleanup batch after the switch (`online_switched`): the cut off
 * people's and agents' leftover personal state in the conversion's scope
 * (residualCleanup, at most CHANNEL_CONVERSION_BATCH_SIZE rows a family),
 * then, once a batch finds nothing more, the job is done. In its own
 * transaction: the conversion lock SHARED (writers pass; the switch, a retry
 * and a cancel are excluded), the job row FOR UPDATE SKIP LOCKED (one batch
 * per job), then the joint's membership lock (J), so whoever has access now
 * (a person added back, an agent re-added) is read under it and skipped: a
 * rejoin during cleanup keeps its state. The first batch also finds everyone
 * else with leftover state in the scope (discoverConversionResiduePrincipals)
 * and records them with the cut off audience.
 *
 * "evict": this batch is the first after the switch (its sockets' eviction is
 * sent again, idempotent: a crash between the switch's commit and its
 * eviction is made up here).
 */
export async function runOnlineSwitchedCleanupBatch(jobId: string): Promise<{ kind: "cleaned"; evict: boolean } | { kind: "done"; evict: boolean } | { kind: "busy" } | { kind: "idle" } | { kind: "failed"; error: unknown }> {
  const [routing] = await getDb().select({ serverId: channelConversionJobs.serverId, sourceChannelId: channelConversionJobs.sourceChannelId })
    .from(channelConversionJobs).where(eq(channelConversionJobs.id, jobId)).limit(1);
  if (!routing) return { kind: "idle" };
  let snapshot: ChannelConversionJob | null = null;
  // Where the batch was when it gave up (cleanup_busy's `step`).
  let step = "begin";
  try {
    return await getDb().transaction(async (tx) => {
      await tx.execute(sql`SELECT set_config('lock_timeout', ${ONLINE_SWITCHED_CLEANUP_LOCK_TIMEOUT}, true),
        set_config('statement_timeout', ${ONLINE_SWITCHED_CLEANUP_STATEMENT_TIMEOUT}, true)`);
      step = "conversion_lock";
      await lockChannelConversionResourceSharedInTransaction(tx, routing.serverId, routing.sourceChannelId);
      step = "job_row";
      const [job] = await tx.select().from(channelConversionJobs)
        .where(and(eq(channelConversionJobs.id, jobId), eq(channelConversionJobs.status, "running"), eq(channelConversionJobs.phase, "online_switched")))
        .for("update", { skipLocked: true }).limit(1);
      if (!job) {
        const [exists] = await tx.select({ id: channelConversionJobs.id }).from(channelConversionJobs)
          .where(and(eq(channelConversionJobs.id, jobId), eq(channelConversionJobs.status, "running"), eq(channelConversionJobs.phase, "online_switched"))).limit(1);
        return exists ? { kind: "busy" as const } : { kind: "idle" as const };
      }
      snapshot = job;
      if (!job.jointChannelId) throw new Error("online switched job has no joint channel");
      const jointChannelId = job.jointChannelId;
      if (cleanupFailureForTest) throw new Error(cleanupFailureForTest);
      if (cleanupTimeoutForTest) throw Object.assign(new Error("canceling statement due to statement timeout"), { code: "57014" });
      const progress = normalizeProgress(job.progress);
      const audience = progress.audienceCutover;
      if (!audience) throw new Error("online switched job has no recorded audience");
      const evict = progress.cleanupBatchNumber === undefined && progress.onlineResidueDiscoveredAt === undefined;
      step = "membership_lock";
      await lockJointHumanMembershipJoints(tx, [jointChannelId]);
      step = "scope";
      // A gated switch recorded no threads (threadIdsDeferred): read here,
      // in the first batch, before anything uses the scope.
      const threadIds = audience.threadIdsDeferred ? await conversionScopeThreadIds(tx, job, job.canonicalChannelId!) : audience.threadIds;
      // After a gated switch, the backstop for a writer that never checks the
      // gate (Tenny, #wg-rbac:#114 d7dab2be): the move's forward recheck over
      // every pair once more, the rows it finds moved and traced, a batch at
      // a time until one finds none. The job is not done before that.
      let backstopAt = progress.onlineLateRowsBackstopAt;
      let lateAfterSwitch = progress.onlineLateRowsAfterSwitch ?? 0;
      if (progress.onlineSwitchGated && !backstopAt) {
        step = "backstop";
        const mapping = await loadOnlineMoveMapping(tx, job, job.canonicalChannelId!);
        const found = await countOnlineMoveRemaining(tx, job, job.canonicalChannelId!, "forward", 0, { mapping });
        if (found === 0) {
          backstopAt = currentDate().toISOString();
        } else {
          const moved = await moveOnlineMoveLateRows(tx, job, job.canonicalChannelId!, ONLINE_MOVE_SWITCH_LATE_ROWS_MAX, { mapping, batchKey: `backstop:${randomUUID()}` });
          lateAfterSwitch += moved;
          addTraceEvent("server.channel_conversion.online_move.late_rows_after_switch", { job_id: job.id, channel_id: job.sourceChannelId, rows_moved: moved });
        }
      }
      // The first batch: everyone else with leftover state (the 13-table discovery).
      let lostUserIds = audience.lostUserIds;
      let lostAgentIds = audience.lostAgentIds;
      let discoveredAt = progress.onlineResidueDiscoveredAt;
      if (!discoveredAt) {
        step = "discover_residue";
        const residue = await discoverConversionResiduePrincipals(tx, job, [job.sourceChannelId, job.canonicalChannelId!, ...threadIds]);
        const retainedUsers = new Set(audience.retainedUserIds);
        const retainedAgents = new Set(audience.retainedAgentIds);
        lostUserIds = [...new Set([...lostUserIds, ...residue.userIds.filter((id) => !retainedUsers.has(id))])].sort();
        lostAgentIds = [...new Set([...lostAgentIds, ...residue.agentIds.filter((id) => !retainedAgents.has(id))])].sort();
        discoveredAt = currentDate().toISOString();
      }
      // Under J: whoever has access now is not cleaned (a person added back
      // is a joint member again; an agent re-added is in channel_agents).
      step = "access_now";
      const members = lostUserIds.length === 0 ? [] : (await tx.execute<{ user_id: string }>(sql`
        SELECT user_id::text AS user_id FROM joint_channel_members
         WHERE joint_channel_id = ${jointChannelId}::uuid
           AND user_id IN (${sql.join(lostUserIds.map((id) => sql`${id}::uuid`), sql`, `)})`)).rows.map((row) => row.user_id);
      const agentsBack = lostAgentIds.length === 0 ? [] : (await tx.select({ agentId: channelAgents.agentId }).from(channelAgents)
        .where(and(eq(channelAgents.channelId, job.sourceChannelId), inArray(channelAgents.agentId, lostAgentIds)))).map((row) => row.agentId);
      const withAccess = new Set([...members, ...agentsBack]);
      const recordedAudience = { ...audience, threadIds, ...(audience.threadIdsDeferred ? { threadIdsDeferred: false } : {}), lostUserIds, lostAgentIds };
      let outcome = { hasMore: false, rows: 0 };
      step = "residual_cleanup";
      const ledger = await residualCleanup({
        tx, job, progress: { ...progress, audienceCutover: { ...recordedAudience, lostUserIds: lostUserIds.filter((id) => !withAccess.has(id)), lostAgentIds: lostAgentIds.filter((id) => !withAccess.has(id)) } },
      }, { advanceJob: false, skipLockedMembers: true, report: (batch) => { outcome = batch; } });
      step = "record";
      const batchNumber = Number(progress.cleanupBatchNumber ?? 0);
      if (outcome.rows > 0) {
        await recordConversionPhaseCommit(tx, {
          jobId: job.id, conversionEpoch: job.conversionEpoch, phase: "online_switched",
          batchKey: `cleanup:${batchNumber}`, sourceCount: outcome.rows, targetCount: 0, checksumInput: ledger.checksum,
        });
      }
      const now = currentDate();
      const nextProgress = {
        ...progress,
        audienceCutover: recordedAudience,
        onlineResidueDiscoveredAt: discoveredAt,
        residualCleanupLedger: ledger,
        cleanupBatchNumber: batchNumber + 1,
        onlineCleanupFailures: 0,
        onlineCleanupBusy: 0,
        ...(progress.onlineSwitchGated ? { onlineLateRowsAfterSwitch: lateAfterSwitch, ...(backstopAt ? { onlineLateRowsBackstopAt: backstopAt } : {}) } : {}),
      };
      if (outcome.hasMore || (progress.onlineSwitchGated && !backstopAt)) {
        await tx.update(channelConversionJobs).set({ progress: nextProgress, updatedAt: now }).where(eq(channelConversionJobs.id, job.id));
        return { kind: "cleaned" as const, evict };
      }
      await recordConversionPhaseCommit(tx, {
        jobId: job.id, conversionEpoch: job.conversionEpoch, phase: "online_switched", batchKey: "done",
        sourceCount: batchNumber + 1, targetCount: 0, checksumInput: ledger.checksum,
      });
      await tx.update(channelConversionJobs).set({
        state: "succeeded",
        phase: "done",
        status: "done",
        completedAt: now,
        leaseOwner: null,
        leaseExpiresAt: null,
        updatedAt: now,
        progress: { ...nextProgress, residualCleanupAt: now.toISOString(), finalizedAt: now.toISOString(), completionBroadcastAt: null },
      }).where(eq(channelConversionJobs.id, job.id));
      addTraceEvent("server.channel_conversion.online_move.done", { job_id: job.id, channel_id: job.sourceChannelId, cleanup_batches: batchNumber + 1 });
      return { kind: "done" as const, evict };
    });
  } catch (error) {
    if (isOnlineMoveStartAbort(error)) {
      addTraceEvent("server.channel_conversion.online_move.cleanup_busy", {
        job_id: jobId, channel_id: routing.sourceChannelId, error_class: classifyConversionErrorClass(error),
        step, ...busyCauseAttrs(error),
      });
      // Counted too (a batch that never fits its time must end visibly), but
      // only a batch that ran: another replica's batch (the job row skipped)
      // returned busy above without throwing.
      await recordOnlineSwitchedCleanupFailure(jobId, snapshot, error, "busy");
      return { kind: "busy" };
    }
    await recordOnlineSwitchedCleanupFailure(jobId, snapshot, error, "error");
    return { kind: "failed", error };
  }
}

/**
 * A cleanup batch after the switch failed: an error ("error", counted in
 * onlineCleanupFailures, bound ONLINE_SWITCHED_CLEANUP_MAX_FAILURES) or a
 * lock wait or statement it gave up ("busy", onlineCleanupBusy, bound
 * ONLINE_SWITCHED_CLEANUP_MAX_BUSY). Counted on the job; past its bound in a
 * row the job is failed with a message the channel's conversion notice shows
 * (and Retry resumes the cleanup), instead of a job that runs forever. A
 * batch that commits resets both. The channel stays the joint channel it
 * already is: nothing to compensate.
 */
async function recordOnlineSwitchedCleanupFailure(jobId: string, snapshot: ChannelConversionJob | null, error: unknown, kind: "error" | "busy"): Promise<void> {
  if (kind === "error") console.error("[ChannelConversion] cleanup after the online switch failed", { jobId, error });
  try {
    await getDb().transaction(async (tx) => {
      await tx.execute(sql`SELECT set_config('lock_timeout', ${ONLINE_SWITCHED_CLEANUP_LOCK_TIMEOUT}, true)`);
      const [job] = await tx.select().from(channelConversionJobs)
        .where(and(eq(channelConversionJobs.id, jobId), eq(channelConversionJobs.status, "running"), eq(channelConversionJobs.phase, "online_switched")))
        .for("update", { skipLocked: true }).limit(1);
      if (!job || (snapshot && job.updatedAt.getTime() !== (snapshot as ChannelConversionJob).updatedAt.getTime())) return;
      const progress = normalizeProgress(job.progress);
      const counter = kind === "error" ? "onlineCleanupFailures" : "onlineCleanupBusy";
      const failures = (progress[counter] ?? 0) + 1;
      const now = currentDate();
      if (failures < (kind === "error" ? ONLINE_SWITCHED_CLEANUP_MAX_FAILURES : ONLINE_SWITCHED_CLEANUP_MAX_BUSY)) {
        await tx.update(channelConversionJobs).set({ progress: { ...progress, [counter]: failures }, updatedAt: now })
          .where(eq(channelConversionJobs.id, job.id));
        return;
      }
      await tx.update(channelConversionJobs).set({
        state: "retry_waiting",
        status: "failed",
        error: "Channel conversion failed while cleaning obsolete personal state. The channel is already shared; retry to finish cleaning up.",
        updatedAt: now,
        progress: {
          ...progress,
          [counter]: failures,
          failedAt: now.toISOString(),
          awaitingRetryAt: now.toISOString(),
          retryState: "awaiting_retry",
          errorClass: classifyConversionErrorClass(error),
          errorPhase: "online_switched",
          errorCode: kind === "error" ? "channel_conversion_cleanup_failed" : "channel_conversion_cleanup_timed_out",
          completionBroadcastAt: null,
        },
      }).where(eq(channelConversionJobs.id, job.id));
      addTraceEvent("server.channel_conversion.online_move.cleanup_failed", { job_id: job.id, channel_id: job.sourceChannelId, failures, reason: kind, error_class: classifyConversionErrorClass(error) });
    });
  } catch (recordError) {
    console.error("[ChannelConversion] recording a cleanup failure after the online switch failed", { jobId, recordError });
  }
}

/**
 * Drive an online move's job: batches (runOnlineMoveBatch) with
 * ONLINE_MOVE_BATCH_THROTTLE_MS between them, forward until it is
 * online_moved, then the switch (finishOnlineMoveSwitch) and the cleanup
 * batches after it (runOnlineSwitchedCleanupBatch) until it is done; or back
 * until it is drained and the cancel's final transaction ran. Stops after
 * `maxBatches` batches or `maxMs`, or when a batch is busy (another replica,
 * a start, a cancel's final transaction, the switch). `stopBefore: "switch"`
 * leaves a moved job parked in online_moved (tests of the mover alone).
 * `io`: the cut off people's and agents' sockets leave the channel's rooms
 * right after the switch commits, and again on the first cleanup batch (a
 * crash in between is made up there; leaving a room is idempotent).
 * `beforeBatch`: asked before every batch after the first (whether the
 * durable task still holds its lease, channelConversionTasks.ts); false stops the run.
 */
export async function runOnlineMoveJob(jobId: string, opts: { maxBatches?: number; maxMs?: number; throttleMs?: number; stopBefore?: "switch"; io?: Pick<SocketServer, "in">; beforeBatch?: () => Promise<boolean> } = {}): Promise<ChannelConversionReceipt | null> {
  const deadline = performance.now() + (opts.maxMs ?? Number.POSITIVE_INFINITY);
  const throttleMs = opts.throttleMs ?? ONLINE_MOVE_BATCH_THROTTLE_MS;
  const evict = async () => {
    if (opts.io) applyChannelConversionAudienceRealtimeCutover(opts.io, await getChannelConversionAudienceCutover(jobId));
  };
  for (let batch = 0; batch < (opts.maxBatches ?? Number.POSITIVE_INFINITY) && performance.now() < deadline; batch += 1) {
    if (batch > 0 && throttleMs > 0) await new Promise((resolve) => setTimeout(resolve, throttleMs));
    if (batch > 0 && opts.beforeBatch && !(await opts.beforeBatch())) break;
    const [current] = await getDb().select({
      phase: channelConversionJobs.phase, status: channelConversionJobs.status, updatedAt: channelConversionJobs.updatedAt,
      gated: sql<boolean>`(${channelConversionJobs.progress} ? 'onlineDrainGate' OR ${channelConversionJobs.progress} ? 'onlineDrainVerified')`,
    }).from(channelConversionJobs).where(eq(channelConversionJobs.id, jobId)).limit(1);
    if (!current || current.status !== "running") break;
    // A gate this pass finds was left by a gated switch that never ended
    // (a crash, a lost lease): taken off before anything else, once a pass
    // (Tenny, #wg-rbac:#114 d7dab2be). A switch about to run sets its own.
    if (batch === 0 && current.gated) await clearOnlineDrainGate(jobId, null);
    if (current.phase === "online_switched") {
      const cleaned = await runOnlineSwitchedCleanupBatch(jobId);
      if ((cleaned.kind === "cleaned" || cleaned.kind === "done") && cleaned.evict) await evict();
      if (cleaned.kind === "cleaned") continue;
      break;
    }
    if (!isOnlineMovePhase(current.phase)) break;
    // Before the switch commits: a batch, the switch or the cancel's final
    // transaction that throws is counted on the job (recordOnlineMoveFailure;
    // ONLINE_MOVE_MAX_FAILURES in a row runs the move back and fails it), and
    // this run stops. One that answers busy (a lock wait or statement given
    // up, rows held by others) is counted apart (ONLINE_MOVE_MAX_BUSY in a
    // row, the same outcome): a move that never gets through is bounded too,
    // so the invite riding it is never held unrevocable for good.
    // A switch that ran out of time on its own work (busy_size: the
    // channel's size, not a lock) is counted apart again, and bounded
    // tighter (ONLINE_MOVE_SWITCH_MAX_SIZE_BUSY): retrying it is not going to fit.
    let next: "continue" | "stop" | "busy" | "busy_size";
    try {
      next = await runOnlineMoveStep(jobId, current.phase, opts, evict);
    } catch (error) {
      await recordOnlineMoveFailure(jobId, { phase: current.phase, updatedAt: current.updatedAt }, { kind: "error", error });
      break;
    }
    if (next === "busy" || next === "busy_size") {
      // Not keyed on updated_at: a busy batch may have halved its size (a write) since the read above.
      await recordOnlineMoveFailure(jobId, { phase: current.phase, updatedAt: null }, next === "busy" ? { kind: "busy" } : { kind: "busy_size" });
      break;
    }
    if (next === "stop") break;
  }
  return getChannelConversionJob(jobId);
}

/** One turn of runOnlineMoveJob before the switch: the switch (online_moved), or a batch forward or back (and the cancel's final transaction once drained). */
async function runOnlineMoveStep(
  jobId: string,
  phase: OnlineMoveRoutedPhase,
  opts: { stopBefore?: "switch" },
  evict: () => Promise<void>,
): Promise<"continue" | "stop" | "busy" | "busy_size"> {
  if (phase === "online_moved") {
    if (opts.stopBefore === "switch") return "stop";
    injectOnlineMoveFailureForTest("switch");
    const switched = await finishOnlineMoveSwitch(jobId);
    if (switched === "switched") { await evict(); return "continue"; }
    if (switched === "not_drained") return "continue";
    return switched === "busy" || switched === "busy_size" ? switched : "stop";
  }
  injectOnlineMoveFailureForTest(phase === "online_cancel" ? "reverse" : "forward");
  const result = await runOnlineMoveBatch(jobId);
  if (result.kind === "drained") {
    injectOnlineMoveFailureForTest("cancel_final");
    const finished = await finishOnlineMoveCancel(jobId);
    if (finished === "busy") return "busy";
    if (finished === "canceled" || finished === "idle") return "stop";
    return "continue";
  }
  // Moved everything: the switch runs next (the loop's next turn).
  if (result.kind === "moved_all") return "continue";
  // online_prepare_threads: a batch paired some, or none was left (the job
  // is online_move now): the next batch (pairs more, or moves messages).
  if (result.kind === "prepared" || result.kind === "prepared_all") return "continue";
  // Busy (another replica's batch, a start, a cancel's final transaction, or
  // a lock wait or statement given up behind a long reader) or idle: stop
  // here. A job held up behind a long reader therefore gets one attempt per
  // worker pass (every 500 ms), not a retry loop that would hold a pooled
  // connection waiting.
  if (result.kind === "busy") return "busy";
  return result.kind === "moved" ? "continue" : "stop";
}

/**
 * How many times in a row an online move may fail before its switch commits
 * (a batch, the switch or the cancel's final transaction throwing anything
 * but a lock wait, a statement given up, a deadlock or its budget spent:
 * those are busy, counted apart: ONLINE_MOVE_MAX_BUSY) before it stops trying, as the cleanup
 * after the switch does (ONLINE_SWITCHED_CLEANUP_MAX_FAILURES). Counted in
 * progress.onlineMoveFailures; a batch (either way) or a switch that commits
 * resets it. Moving forward, the bound runs the move back (online_cancel,
 * onlineMoveFailedAt): the channel is restored as a cancel restores it, and
 * the job ends failed (rollbackState restored, ONLINE_MOVE_FAILED_ERROR_CODE),
 * not canceled. Moving back, the bound fails the job with the source not
 * restored (sourceLock retained, writers refused, as a fenced conversion's
 * failed rollback): Retry or Cancel resumes the run back.
 */
export const ONLINE_MOVE_MAX_FAILURES = 5;
/**
 * How many steps in a row an online move may answer busy before its switch
 * (a lock wait or statement given up, rows another transaction holds; a
 * switch out of time on its own work is ONLINE_MOVE_SWITCH_MAX_SIZE_BUSY's), as
 * the cleanup after the switch (ONLINE_SWITCHED_CLEANUP_MAX_BUSY): past it,
 * the same outcome as ONLINE_MOVE_MAX_FAILURES (Cody, #wg-rbac:#100
 * cacec885): a move that never gets through ends failed, so a reservation
 * riding it never stays unrevocable for good. Counted in
 * progress.onlineMoveBusy, reset as onlineMoveFailures is. "Idle" (another
 * replica holds the job, or nothing to do) is never counted, nor is a busy
 * answer while another replica holds the job row (the count is SKIP LOCKED).
 */
export const ONLINE_MOVE_MAX_BUSY = 30;
/**
 * How many switches may run out of time on their own work (busy_size, not a
 * lock wait: onlineMoveSwitchBusyCause) before the move is run back, as the
 * busy bound does (Tenny, #wg-rbac:#113): the first try and one retry. The
 * channel's size does not change between tries, so retrying 30 times only
 * holds the writers 30 more times. Counted in progress.onlineSwitchSizeBusy,
 * apart from onlineMoveBusy, and not reset by a batch that commits (a
 * not_drained switch sends the job back to the mover): only by the run back.
 */
export const ONLINE_MOVE_SWITCH_MAX_SIZE_BUSY = 2;
export const ONLINE_MOVE_FAILED_ERROR_CODE = "channel_conversion_online_move_failed";
const ONLINE_MOVE_FAILED_RESTORED_MESSAGE = "Channel conversion failed while moving channel history. The original channel has been restored. You can use it or retry conversion.";
const ONLINE_MOVE_RESTORE_FAILED_MESSAGE = "Channel conversion failed while restoring the original channel. Retry, or cancel, to finish restoring it.";
/** The failure bound's own transactions: short lock waits (the job row, the source row) and statements. */
const ONLINE_MOVE_FAILURE_LOCK_TIMEOUT = "1s";
const ONLINE_MOVE_FAILURE_STATEMENT_TIMEOUT = "3s";

type OnlineMoveFailureStep = "forward" | "reverse" | "switch" | "cancel_final";
let onlineMoveFailureForTest: ((step: OnlineMoveFailureStep) => unknown) | null = null;
/**
 * Test seam: asked before each step runOnlineMoveJob takes before the switch
 * (a batch forward or back, the switch, the cancel's final transaction); an
 * error it returns is thrown in place of that step (an online move that keeps
 * failing). Null or undefined: the step runs.
 */
export function setOnlineMoveFailureForTest(hook: typeof onlineMoveFailureForTest): void {
  if (process.env.NODE_ENV !== "test") throw new Error("online move seams are test-only");
  onlineMoveFailureForTest = hook;
}

function injectOnlineMoveFailureForTest(step: OnlineMoveFailureStep): void {
  const error = onlineMoveFailureForTest?.(step);
  if (error) throw error;
}

/**
 * An online move's step before the switch threw (runOnlineMoveJob): counted
 * on the job if it is still as that step found it (its phase and updated_at:
 * the failed transaction rolled back; a newer cancel, retry or batch is not
 * charged with it). Below ONLINE_MOVE_MAX_FAILURES only the count is written
 * (the job row, SKIP LOCKED: another replica's batch holds it, nothing
 * counted). At the bound, under the conversion lock exclusively (as a cancel,
 * so no batch, switch or writer runs): forward, the job turns to
 * online_cancel with onlineMoveFailedAt; back, it is failed with the source
 * not restored, under the source row too (writers are refused from this
 * commit on). A busy bound transaction writes nothing: the next failure
 * reaches the bound again.
 */
async function recordOnlineMoveFailure(
  jobId: string,
  snapshot: { phase: string; updatedAt: Date | null },
  outcome: { kind: "error"; error: unknown } | { kind: "busy" } | { kind: "busy_size" },
): Promise<void> {
  const error = outcome.kind === "error" ? outcome.error : null;
  if (outcome.kind === "error") console.error("[ChannelConversion] online move step failed", { jobId, phase: snapshot.phase, error });
  const counter = outcome.kind === "error" ? "onlineMoveFailures" as const : outcome.kind === "busy" ? "onlineMoveBusy" as const : "onlineSwitchSizeBusy" as const;
  const bound = outcome.kind === "error" ? ONLINE_MOVE_MAX_FAILURES : outcome.kind === "busy" ? ONLINE_MOVE_MAX_BUSY : ONLINE_MOVE_SWITCH_MAX_SIZE_BUSY;
  const errorClassOfOutcome = () => outcome.kind === "error" ? classifyConversionErrorClass(error) : outcome.kind;
  const unchanged = (job: ChannelConversionJob | undefined): job is ChannelConversionJob => !!job && job.status === "running"
    && job.phase === snapshot.phase && (snapshot.updatedAt === null || job.updatedAt.getTime() === snapshot.updatedAt.getTime());
  try {
    const reached = await getDb().transaction(async (tx) => {
      await tx.execute(sql`SELECT set_config('lock_timeout', ${ONLINE_MOVE_FAILURE_LOCK_TIMEOUT}, true),
        set_config('statement_timeout', ${ONLINE_MOVE_FAILURE_STATEMENT_TIMEOUT}, true)`);
      const [job] = await tx.select().from(channelConversionJobs).where(eq(channelConversionJobs.id, jobId))
        .for("update", { skipLocked: true }).limit(1);
      if (!unchanged(job)) return null;
      const progress = normalizeProgress(job.progress);
      const failures = (progress[counter] ?? 0) + 1;
      if (failures >= bound) return { serverId: job.serverId, sourceChannelId: job.sourceChannelId, failures };
      await tx.update(channelConversionJobs).set({ progress: { ...progress, [counter]: failures }, updatedAt: currentDate() })
        .where(eq(channelConversionJobs.id, job.id));
      addTraceEvent(outcome.kind === "error" ? "server.channel_conversion.online_move.step_failed" : "server.channel_conversion.online_move.step_busy", { job_id: job.id, channel_id: job.sourceChannelId, phase: job.phase, failures, error_class: errorClassOfOutcome(), counter });
      return null;
    });
    if (!reached) return;
    await withChannelConversionResourceBoundedLock(reached.serverId, reached.sourceChannelId, conversionBusy, async (tx) => {
      await tx.execute(sql`SELECT set_config('lock_timeout', ${ONLINE_MOVE_FAILURE_LOCK_TIMEOUT}, true),
        set_config('statement_timeout', ${ONLINE_MOVE_FAILURE_STATEMENT_TIMEOUT}, true)`);
      const [job] = await tx.select().from(channelConversionJobs).where(eq(channelConversionJobs.id, jobId)).for("update").limit(1);
      if (!unchanged(job)) return;
      const progress = normalizeProgress(job.progress);
      const now = currentDate();
      const errorClass = errorClassOfOutcome();
      if (job.phase === "online_prepare_threads" || job.phase === "online_move" || job.phase === "online_moved") {
        // Run back as a cancel does (the route stays canonical until the
        // cancel's final transaction restores the source), then failed.
        await tx.update(channelConversionJobs).set({
          phase: "online_cancel",
          progress: {
            ...progress, onlineMoveFailures: 0, onlineMoveBusy: 0, onlineSwitchSizeBusy: 0, onlineMoveFailedAt: now.toISOString(),
            errorClass, errorPhase: job.phase, completionBroadcastAt: null,
          },
          updatedAt: now,
        }).where(eq(channelConversionJobs.id, job.id));
        addTraceEvent("server.channel_conversion.online_move.failed_running_back", { job_id: job.id, channel_id: job.sourceChannelId, phase: job.phase, failures: reached.failures, error_class: errorClass });
        return;
      }
      // Running back failed too: the job stops, failed, the channel not
      // restored. The online route leaves the canonical channel with this
      // status (it changes only under the source row); writers are refused
      // (conversionJobRefusesWriters: a failed online move).
      await tx.execute(sql`SELECT set_config('lock_timeout', ${ONLINE_MOVE_CANCEL_SOURCE_LOCK_TIMEOUT}, true)`);
      await tx.select({ id: channels.id }).from(channels).where(eq(channels.id, job.sourceChannelId)).for("update");
      await tx.update(channelConversionJobs).set({
        state: "retry_waiting",
        status: "failed",
        error: ONLINE_MOVE_RESTORE_FAILED_MESSAGE,
        leaseOwner: null,
        leaseExpiresAt: null,
        updatedAt: now,
        progress: {
          ...progress,
          [counter]: reached.failures,
          failedAt: now.toISOString(),
          awaitingRetryAt: now.toISOString(),
          retryState: "awaiting_retry",
          sourceLock: "retained",
          errorClass,
          errorPhase: "online_cancel",
          errorCode: ONLINE_MOVE_FAILED_ERROR_CODE,
          completionBroadcastAt: null,
        },
      }).where(eq(channelConversionJobs.id, job.id));
      addTraceEvent("server.channel_conversion.online_move.failed_retained", { job_id: job.id, channel_id: job.sourceChannelId, failures: reached.failures, error_class: errorClass });
    });
  } catch (recordError) {
    console.error("[ChannelConversion] recording an online move failure failed; the next failure counts again", { jobId, recordError });
  }
}

/** How long an online move's cancel waits for the source row (below PostgreSQL's 1 s deadlock_timeout). */
const ONLINE_MOVE_CANCEL_SOURCE_LOCK_TIMEOUT = "500ms";

/** The phases whose transaction writes the source channel's people into the joint (audienceCutover's run ends with the finalize). */
const AUDIENCE_WRITING_PHASES: ReadonlySet<ChannelConversionPhase> = new Set(["audience_cutover", "finalize"]);

/** Everyone in the source channel, sorted. */
async function sourceChannelHumanIds(executor: DatabaseExecutor, sourceChannelId: string): Promise<string[]> {
  const rows = await executor.select({ userId: channelHumans.userId }).from(channelHumans)
    .where(eq(channelHumans.channelId, sourceChannelId)).orderBy(channelHumans.userId);
  return rows.map((row) => row.userId);
}

let rollbackFailureForTest = false;

/** Test seam: make the failure compensation hit a real statement_timeout after its writes. */
export function setConversionRollbackFailureForTest(fail: boolean): void {
  if (process.env.NODE_ENV !== "test") throw new Error("conversion rollback seams are test-only");
  rollbackFailureForTest = fail;
}

let phaseUsersLockObserverForTest: ((jobId: string) => void) | null = null;

/** Test seam: called when a phase's transaction has taken its users rows (audience phases). */
export function setConversionPhaseUsersLockObserverForTest(observer: ((jobId: string) => void) | null): void {
  if (process.env.NODE_ENV !== "test") throw new Error("conversion phase observers are test-only");
  phaseUsersLockObserverForTest = observer;
}

/**
 * One phase in one transaction under the conversion lock, taken with a try:
 * "busy" when another transaction holds it (nothing ran, nothing is
 * recorded, no failure). The users rows (KEY SHARE) come first as before; a
 * try never waits, so taking it after them keeps the one lock order
 * (users, conversion, admission, lifecycle, channel/member, flags, J).
 *
 * Before any of that, a standalone probe of the lock (autocommit, holds
 * nothing): held, and the pass is busy without reading the channel's people,
 * locking their users rows or opening a transaction. Every replica's worker
 * asks every 500 ms; only the in-transaction try decides.
 *
 * A phase that fails is rolled back to a savepoint and its failure recorded
 * in the same transaction, still under the lock: no other runner can take the
 * lock between the failure and its record (and run the failing phase again).
 */
async function runOnePhase(job: ChannelConversionJob, tracer: Tracer, traceParent: TraceContext | null, failBeforePhase?: ChannelConversionPhase): Promise<"acquired" | "busy"> {
  if (!await probeChannelConversionResourceLockFree(job.serverId, job.sourceChannelId)) return "busy";
  const phaseSpan = tracer.startSpan("server.channel_conversion.phase", {
    parent: traceParent,
    surface: "server",
    kind: "internal",
    attrs: conversionTraceAttrs(job, { outcome: "ok" }),
  });
  let outcome: ChannelConversionTraceOutcome = "ok";
  let errorClass: string | undefined;
  let attemptedJob = job;
  // The audience cutover and the finalize write the joint membership of
  // everyone in the source channel (joint_channel_members, admissions; no
  // acting person): their users rows first (lockJointUsersFirst; only
  // locked), before the conversion lock and the J lock, as every joint
  // membership writer takes them (an FK check taking one only at the insert
  // closes a cycle with that person's account deletion: users row FOR UPDATE,
  // then the servers they own). Read unlocked: under the published conversion
  // fence nobody joins the source channel (its writers refuse), and the
  // transaction does nothing when it finds one it did not lock (or a phase
  // that writes them it did not expect): the next pass reads them again.
  const audienceUserIds = AUDIENCE_WRITING_PHASES.has(job.phase) ? await sourceChannelHumanIds(getDb(), job.sourceChannelId) : null;
  let lock: "acquired" | "busy" = "acquired";
  let phaseError: { error: unknown } | null = null;
  try {
    await getDb().transaction(async (outer) => {
      if (audienceUserIds) {
        await lockJointUsersFirst(outer, { userIds: audienceUserIds });
        phaseUsersLockObserverForTest?.(job.id);
      }
      const attempt = await withChannelConversionResourceTryLock(job.serverId, job.sourceChannelId, async (lockedTx) => {
        try {
          await lockedTx.transaction(async (tx) => {
            const [current] = await tx
              .select()
              .from(channelConversionJobs)
              .where(eq(channelConversionJobs.id, job.id))
              .limit(1);
            if (!current || current.status === "done" || current.phase === "done" || current.status === "canceled" || current.status === "failed") return;
            if (AUDIENCE_WRITING_PHASES.has(current.phase)) {
              const locked = new Set(audienceUserIds ?? []);
              if (!audienceUserIds || (await sourceChannelHumanIds(tx, current.sourceChannelId)).some((id) => !locked.has(id))) return;
            }
            attemptedJob = current;
            const fence = await getActiveChannelConversionFence(tx, current.sourceChannelId);
            if (!fence || fence.jobId !== current.id || fence.conversionEpoch !== current.conversionEpoch) {
              throw new ChannelConversionError(
                "Conversion source fence is missing or belongs to another epoch",
                "channel_conversion_fence_mismatch",
              );
            }

            // No lease: the conversion lock is the claim (lease_owner and
            // lease_expires_at are no longer written; nothing ever read them).
            await tx
              .update(channelConversionJobs)
              .set({
                state: current.phase === "prepare" ? "draining" : stateForLegacyPhase(current.phase),
                status: "running",
                error: null,
                updatedAt: currentDate(),
              })
              .where(eq(channelConversionJobs.id, current.id));

            if (current.phase === "prepare") await prepare({ tx, job: current, progress: normalizeProgress(current.progress), span: phaseSpan });
            else if (current.phase === "prepare_tasks") await prepareTasks({ tx, job: current, progress: normalizeProgress(current.progress), span: phaseSpan });
            else if (current.phase === "move_parent_messages") await moveParentMessages({ tx, job: current, progress: normalizeProgress(current.progress), span: phaseSpan });
            else if (current.phase === "prepare_threads") await prepareThreads({ tx, job: current, progress: normalizeProgress(current.progress), span: phaseSpan });
            else if (current.phase === "move_thread_messages") await moveThreadMessages({ tx, job: current, progress: normalizeProgress(current.progress), span: phaseSpan });
            else if (current.phase === "verify") await verify({ tx, job: current, progress: normalizeProgress(current.progress), span: phaseSpan });
            else if (current.phase === "audience_cutover") {
              // Access changes, destructive personal-state cleanup, and success are
              // one commit. Until this transaction commits every copied row can be
              // returned to the source; no newly-created job can stop halfway through
              // an irreversible cutover.
              await audienceCutover({ tx, job: current, progress: normalizeProgress(current.progress), span: phaseSpan });
              let [next] = await tx.select().from(channelConversionJobs).where(eq(channelConversionJobs.id, current.id));
              if (failBeforePhase === "residual_cleanup") throw new Error("InjectedChannelConversionFailure");
              do {
                await residualCleanup({ tx, job: next, progress: normalizeProgress(next.progress), span: phaseSpan });
                [next] = await tx.select().from(channelConversionJobs).where(eq(channelConversionJobs.id, current.id));
              } while (next.phase === "residual_cleanup");
              if (failBeforePhase === "finalize") throw new Error("InjectedChannelConversionFailure");
              await finalize({ tx, job: next, progress: normalizeProgress(next.progress), span: phaseSpan });
            }
            else if (current.phase === "residual_cleanup") await residualCleanup({ tx, job: current, progress: normalizeProgress(current.progress), span: phaseSpan });
            else if (current.phase === "finalize") await finalize({ tx, job: current, progress: normalizeProgress(current.progress), span: phaseSpan });
          });
        } catch (err) {
          // The savepoint rolled the phase back; the conversion lock is still ours.
          phaseError = { error: err };
          // An audience phase holds KEY SHARE on every member's users row
          // (lockJointUsersFirst on `outer`) until this transaction ends, and
          // /api/auth/refresh needs FOR UPDATE on those rows. The compensation
          // rewrites every moved message (row triggers included) and can run
          // for minutes: never run it under those locks. Record the failure
          // with the source fenced; Cancel (no users locks) restores it, Retry
          // resumes the phase.
          await markJobFailed(lockedTx, attemptedJob, err instanceof Error ? err.message : String(err), err, { compensate: !audienceUserIds });
        }
      }, outer);
      if (!attempt.acquired) lock = "busy";
    });
    if (phaseError) {
      const err = (phaseError as { error: unknown }).error;
      outcome = classifyConversionTraceOutcome(err);
      errorClass = classifyConversionErrorClass(err);
      phaseSpan.addEvent("server.channel_conversion.phase.failed", conversionTraceAttrs(job, { outcome, errorClass }));
    }
  } catch (err) {
    // The phase's transaction itself failed (its connection, its commit, or
    // recording the failure in it): record the failure in a new one.
    outcome = classifyConversionTraceOutcome(err);
    errorClass = classifyConversionErrorClass(err);
    phaseSpan.addEvent("server.channel_conversion.phase.failed", conversionTraceAttrs(job, { outcome, errorClass }));
    const recorded = await recordJobFailure(attemptedJob, err instanceof Error ? err.message : String(err), err);
    if (recorded === "busy") {
      phaseSpan.addEvent("server.channel_conversion.phase.failure_deferred", conversionTraceAttrs(job, { outcome, errorClass }));
    }
  } finally {
    phaseSpan.end(outcome === "ok" ? "ok" : "error", {
      attrs: { ...conversionTraceAttrs(job, { outcome, errorClass }), lock_acquired: lock === "acquired" ? true : "busy" },
    });
  }
  return lock;
}

/** Compensate committed pre-cutover work after a phase failure.  The source
 * fence is held for the whole operation, so no writer can observe a half
 * restored projection.  This deliberately stops before audience cleanup,
 * whose deleted personal state cannot be reconstructed from the conversion
 * tables alone. */
/** A step of rollbackConversionToSource: run as is, or under a time budget (the online cancel's final transaction). */
type RollbackStep = <T>(step: string, work: () => Promise<T>) => Promise<T>;
const runRollbackStep: RollbackStep = (_step, work) => work();

async function rollbackConversionToSource(tx: DatabaseExecutor, job: ChannelConversionJob, step: RollbackStep = runRollbackStep): Promise<void> {
  // An online move (channel_conversion_online_move_v1) admits writers and
  // routes the source's new messages to the canonical channel: the route
  // goes back to the source only under the source row's FOR UPDATE (the
  // writers' storage resolution holds it FOR KEY SHARE), and the job leaves
  // online_move in this same transaction. Its threads and task conversations
  // were prepared from the source's own parents, which may not have moved
  // yet: look for them in both channels. Only those that have a pair are
  // found and undone (paired by online_prepare_threads' batches, or created
  // paired during the move by createOnlineMoveThreadInTransaction); a cancel
  // in the middle of online_prepare_threads leaves the not yet paired ones as
  // they are, plain local threads that never changed.
  const onlineMove = normalizeProgress(job.progress).onlineMovePreparedAt !== undefined;
  const ownedProjection = await resolveOwnedConversionProjection(tx, job);
  const canonicalChannelId = ownedProjection?.canonicalChannelId ?? null;
  const jointChannelId = ownedProjection?.jointChannelId ?? null;
  // Drop the job's foreign-key references before deleting the temporary
  // projection. The rollback runs in the same transaction, so this does not
  // expose an unowned intermediate state, and it prevents the FK from making
  // compensation itself fail closed.
  if (canonicalChannelId || jointChannelId) {
    await tx.update(channelConversionJobs).set({ canonicalChannelId: null, jointChannelId: null })
      .where(eq(channelConversionJobs.id, job.id));
  }
  if (!canonicalChannelId) {
    const promotedTaskIds = normalizeProgress(job.progress).promotedTaskIds;
    if (Array.isArray(promotedTaskIds) && promotedTaskIds.length > 0) {
      await tx.delete(tasks).where(inArray(tasks.id, promotedTaskIds.filter((id): id is string => typeof id === "string")));
    }
    await restoreExternalBindings(tx, job);
    await releaseChannelConversionFence(tx, job.id, "failed_rollback");
    await unfreezeActionCardsAfterCancellation(tx, {
      id: job.id, serverId: job.serverId, sourceChannelId: job.sourceChannelId, conversionEpoch: job.conversionEpoch,
    });
    return;
  }

  // Lock everything this rollback deletes or re-keys before changing any of
  // it, in the order read-state resolution takes FOR KEY SHARE on the same
  // rows (readMutationSequencer): per thread in local-thread-id order the
  // projection, joint, storage thread and parent message, then the parent
  // joint, its projections and the canonical channel. Moving a message back
  // rewrites channel_id, a key column, so parents need FOR UPDATE too. A
  // rollback that waits here therefore holds nothing a reader needs next.
  // Rows are locked in ORDER BY order; within one row, PostgreSQL locks the
  // tables in FOR UPDATE OF list order (not FROM order — verified on PG 18),
  // so that list is the per-thread lock order and must stay projection,
  // joint_thread, canonical_thread, parent.
  const { threadRows, taskConversationRows } = await step("lock_rows", async () => {
    const threadRows = await tx.execute(sql`
      SELECT projection.local_channel_id::text AS local_id,
             joint_thread.canonical_channel_id::text AS canonical_id,
             canonical_thread.parent_message_id::text AS parent_message_id,
             projection.joint_channel_id::text AS joint_id
        FROM ${jointChannelServers} projection
        JOIN ${jointChannels} joint_thread ON joint_thread.id = projection.joint_channel_id
        JOIN ${channels} canonical_thread ON canonical_thread.id = joint_thread.canonical_channel_id
        JOIN ${messages} parent ON parent.id = canonical_thread.parent_message_id
       WHERE projection.server_id = ${job.serverId}
         AND joint_thread.created_by_server_id = ${job.serverId}
         AND joint_thread.id <> ${jointChannelId ?? "00000000-0000-0000-0000-000000000000"}::uuid
         AND canonical_thread.type = 'thread'
         AND ${onlineMove ? sql`parent.channel_id IN (${canonicalChannelId}, ${job.sourceChannelId})` : sql`parent.channel_id = ${canonicalChannelId}`}
       ORDER BY projection.local_channel_id
       FOR UPDATE OF projection, joint_thread, canonical_thread, parent
    `);
    // Task v2 conversations this job turned into joint ones (prepare_threads),
    // locked the same way after the threads: per conversation in local-id
    // order the projection, joint, canonical conversation and task. The task
    // row is re-keyed back (conversation_channel_id) below.
    const taskConversationRows = await tx.execute(sql`
      SELECT projection.local_channel_id::text AS local_id,
             joint_conversation.canonical_channel_id::text AS canonical_id,
             task.id::text AS task_id,
             projection.joint_channel_id::text AS joint_id
        FROM ${jointChannelServers} projection
        JOIN ${jointChannels} joint_conversation ON joint_conversation.id = projection.joint_channel_id
        JOIN ${channels} canonical_conversation ON canonical_conversation.id = joint_conversation.canonical_channel_id
        JOIN ${tasks} task ON task.id = canonical_conversation.task_id
       WHERE projection.server_id = ${job.serverId}
         AND joint_conversation.created_by_server_id = ${job.serverId}
         AND joint_conversation.id <> ${jointChannelId ?? "00000000-0000-0000-0000-000000000000"}::uuid
         AND canonical_conversation.type = 'task'
         AND ${onlineMove ? sql`task.channel_id IN (${canonicalChannelId}, ${job.sourceChannelId})` : sql`task.channel_id = ${canonicalChannelId}`}
         AND task.conversation_channel_id = canonical_conversation.id
       ORDER BY projection.local_channel_id
       FOR UPDATE OF projection, joint_conversation, canonical_conversation, task
    `);
    if (jointChannelId) {
      await tx.execute(sql`SELECT 1 FROM ${jointChannels} WHERE id = ${jointChannelId}::uuid FOR UPDATE`);
      await tx.execute(sql`
        SELECT 1 FROM ${jointChannelServers} WHERE joint_channel_id = ${jointChannelId}::uuid ORDER BY server_id FOR UPDATE
      `);
    }
    await tx.execute(sql`SELECT 1 FROM ${channels} WHERE id = ${canonicalChannelId}::uuid FOR UPDATE`);
    if (onlineMove) {
      // Last, after every row above, as read-state resolution takes the
      // parent channel last (a thread, then its parent: readMutationSequencer):
      // a mark-read holding a thread's rows and waiting for the source never
      // waits on a row this rollback holds. A whole-scope mark-read
      // (global_read_all) takes root channels first, then threads, so it may
      // hold the source while asking for a row locked above: this wait is
      // bounded below deadlock_timeout, so this rollback is the one that gives
      // up (cancelChannelConversionJob answers busy, nothing changed), never
      // the reader.
      const previous = await tx.execute(sql`SELECT current_setting('lock_timeout') AS lock_timeout`);
      await tx.execute(sql`SELECT set_config('lock_timeout', ${ONLINE_MOVE_CANCEL_SOURCE_LOCK_TIMEOUT}, true)`);
      await tx.select({ id: channels.id }).from(channels).where(eq(channels.id, job.sourceChannelId)).for("update");
      const restore = (previous.rows[0] as { lock_timeout?: unknown } | undefined)?.lock_timeout;
      await tx.execute(sql`SELECT set_config('lock_timeout', ${typeof restore === "string" ? restore : "0"}, true)`);
    }
    return { threadRows, taskConversationRows };
  });

  await step("threads", async () => {
    const restoredThreads = threadRows.rows as Array<{ local_id: string; canonical_id: string; parent_message_id: string; joint_id: string }>;
    // An online cancel's final transaction (it runs under a time budget):
    // the same statements for every thread at once instead of a round of
    // them per thread (331 threads took 1.7 s one by one). Same order.
    if (onlineMove) {
      await restoreThreadsSetBased(tx, restoredThreads);
      return;
    }
    for (const row of restoredThreads) {
      await moveRowsBackToSource(tx, row.canonical_id, row.local_id);
      await tx.update(messages)
        .set({ threadId: row.local_id })
        .where(and(eq(messages.id, row.parent_message_id), eq(messages.threadId, row.canonical_id)));
      await tx.delete(jointChannelServers).where(eq(jointChannelServers.jointChannelId, row.joint_id));
      await tx.delete(jointChannels).where(eq(jointChannels.id, row.joint_id));
      await tx.delete(channels).where(eq(channels.id, row.canonical_id));
      await tx.update(channels)
        .set({ parentMessageId: row.parent_message_id })
        .where(eq(channels.id, row.local_id));
    }
  });

  await step("task_conversations", async () => {
    for (const row of taskConversationRows.rows as Array<{ local_id: string; canonical_id: string; task_id: string; joint_id: string }>) {
      await moveRowsBackToSource(tx, row.canonical_id, row.local_id);
      // Re-key the task to its original conversation BEFORE the task moves back
      // to the source channel below: the task_conversation_tasks migration trigger then re-derives the
      // parent channel of that row (the canonical row is gone by then).
      await tx.update(tasks)
        .set({ conversationChannelId: row.local_id })
        .where(and(eq(tasks.id, row.task_id), eq(tasks.conversationChannelId, row.canonical_id)));
      await tx.delete(jointChannelServers).where(eq(jointChannelServers.jointChannelId, row.joint_id));
      await tx.delete(jointChannels).where(eq(jointChannels.id, row.joint_id));
      await tx.delete(channels).where(eq(channels.id, row.canonical_id));
      await tx.update(channels)
        .set({ parentChannelId: job.sourceChannelId })
        .where(eq(channels.id, row.local_id));
    }
  });

  await step("root", async () => {
    await moveRowsBackToSource(tx, canonicalChannelId, job.sourceChannelId);
    // The tasks are back in the source: keep its numbering past any number the
    // canonical channel handed out (RFC 078: never reused).
    await carryTaskNumberHighWater(tx, canonicalChannelId, job.sourceChannelId);
    const promotedTaskIds = normalizeProgress(job.progress).promotedTaskIds;
    if (Array.isArray(promotedTaskIds) && promotedTaskIds.length > 0) {
      await tx.delete(tasks).where(inArray(tasks.id, promotedTaskIds.filter((id): id is string => typeof id === "string")));
    }
    if (jointChannelId) {
      // Its pending invites go with the joint (cascade): off their invitees' lists.
      await announceJointInvitesForJoints(tx, [jointChannelId]);
      await tx.delete(jointChannelServers).where(eq(jointChannelServers.jointChannelId, jointChannelId));
      await tx.delete(jointChannels).where(eq(jointChannels.id, jointChannelId));
    }
    await tx.delete(channels).where(eq(channels.id, canonicalChannelId));
  });

  // Restore bindings paused by this epoch.  The source lock serializes this
  // with binding writers; only our reconfirmation marker is eligible.
  await restoreExternalBindings(tx, job);
  await releaseChannelConversionFence(tx, job.id, "failed_rollback");
  await unfreezeActionCardsAfterCancellation(tx, {
    id: job.id, serverId: job.serverId, sourceChannelId: job.sourceChannelId, conversionEpoch: job.conversionEpoch,
  });
}

/**
 * Find only the projection this conversion is allowed to compensate.  The
 * job's routing columns are mutable retry state, so they are not sufficient
 * authority after an interrupted or corrupted attempt.  The deterministic
 * storage-channel name plus its creating server binds the cleanup to this
 * conversion id and prevents a bad job row from deleting another channel.
 */
async function resolveOwnedConversionProjection(
  tx: DatabaseExecutor,
  job: ChannelConversionJob,
): Promise<{ canonicalChannelId: string; jointChannelId: string } | null> {
  const expectedName = `joint-storage-convert-${job.id.replaceAll("-", "")}`;
  const rows = await tx.execute(sql`
    SELECT canonical.id::text AS canonical_id, joint.id::text AS joint_id
      FROM ${jointChannels} joint
      JOIN ${channels} canonical ON canonical.id = joint.canonical_channel_id
      JOIN ${servers} storage ON storage.id = canonical.server_id
     WHERE joint.created_by_server_id = ${job.serverId}
       AND storage.kind = 'joint_storage'
       AND canonical.name = ${expectedName}
  `);
  const candidates = rows.rows as Array<{ canonical_id?: unknown; joint_id?: unknown }>;
  const unique = new Map<string, string>();
  for (const row of candidates) {
    if (typeof row.canonical_id === "string" && typeof row.joint_id === "string") {
      unique.set(row.canonical_id, row.joint_id);
    }
  }
  if (unique.size > 1) throw new Error("Ambiguous conversion projection ownership");
  if (unique.size === 0) return null;
  const [entry] = unique.entries();
  return entry ? { canonicalChannelId: entry[0], jointChannelId: entry[1] } : null;
}

async function restoreExternalBindings(tx: DatabaseExecutor, job: ChannelConversionJob): Promise<void> {
  await tx.execute(sql`
    UPDATE ${externalChannelBindings}
       SET state = 'active',
           state_reason = NULL,
           binding_epoch = GREATEST(binding_epoch - 1, 0),
           updated_at = now()
     WHERE server_id = ${job.serverId}
       AND channel_id = ${job.sourceChannelId}
       AND state = 'paused'
       AND state_reason = ${EXTERNAL_CONVERSION_RECONFIRM_REASON}
  `);
}

/**
 * rollbackConversionToSource's per-thread restore for many threads in one
 * round of statements, in the per-thread loop's order: every row moved back
 * from the canonical thread to its local thread (each resource family and
 * the other channel-keyed tables, as moveRowsBackToSource), the parent's
 * thread_id back to the local thread, the joint rows and canonical thread
 * removed, then the local thread's parent restored (after the canonical
 * thread is gone: one live thread per parent message). Its caller holds
 * every one of these rows locked already.
 */
async function restoreThreadsSetBased(
  tx: DatabaseExecutor,
  rows: ReadonlyArray<{ local_id: string; canonical_id: string; parent_message_id: string; joint_id: string }>,
): Promise<void> {
  if (rows.length === 0) return;
  const pairs = sql`(VALUES ${sql.join(rows.map((row) => sql`(${row.local_id}::uuid, ${row.canonical_id}::uuid, ${row.parent_message_id}::uuid, ${row.joint_id}::uuid)`), sql`, `)}) AS pair(local_id, canonical_id, parent_message_id, joint_id)`;
  for (const descriptor of CONVERSION_RESOURCE_DESCRIPTORS) {
    const table = conversionResourceTable(descriptor.family);
    await tx.execute(sql`UPDATE ${table} resource SET channel_id = pair.local_id
      ${descriptor.pendingChannel ? sql`, pending_channel_id = CASE WHEN resource.pending_channel_id = pair.canonical_id THEN pair.local_id ELSE resource.pending_channel_id END` : sql``}
      FROM ${pairs} WHERE resource.channel_id = pair.canonical_id`);
    if (descriptor.pendingChannel) {
      await tx.execute(sql`UPDATE ${table} resource SET pending_channel_id = pair.local_id
        FROM ${pairs} WHERE resource.pending_channel_id = pair.canonical_id`);
    }
  }
  for (const table of [messageMentions, workflowInstances, shareArtifacts, attestedSendPendingDrafts]) {
    await tx.execute(sql`UPDATE ${table} keyed SET channel_id = pair.local_id FROM ${pairs} WHERE keyed.channel_id = pair.canonical_id`);
  }
  await tx.execute(sql`UPDATE ${messages} parent SET thread_id = pair.local_id::text
    FROM ${pairs} WHERE parent.id = pair.parent_message_id AND parent.thread_id = pair.canonical_id::text`);
  const jointIds = rows.map((row) => row.joint_id);
  await tx.delete(jointChannelServers).where(inArray(jointChannelServers.jointChannelId, jointIds));
  await tx.delete(jointChannels).where(inArray(jointChannels.id, jointIds));
  await tx.delete(channels).where(inArray(channels.id, rows.map((row) => row.canonical_id)));
  await tx.execute(sql`UPDATE ${channels} local_thread SET parent_message_id = pair.parent_message_id
    FROM ${pairs} WHERE local_thread.id = pair.local_id`);
}

async function moveRowsBackToSource(tx: DatabaseExecutor, fromChannelId: string, sourceChannelId: string): Promise<void> {
  await restoreConversionResources(tx, fromChannelId, sourceChannelId);
  await tx.update(messageMentions).set({ channelId: sourceChannelId }).where(eq(messageMentions.channelId, fromChannelId));
  await tx.update(workflowInstances).set({ channelId: sourceChannelId }).where(eq(workflowInstances.channelId, fromChannelId));
  await tx.update(shareArtifacts).set({ channelId: sourceChannelId }).where(eq(shareArtifacts.channelId, fromChannelId));
  await tx.update(attestedSendPendingDrafts).set({ channelId: sourceChannelId }).where(eq(attestedSendPendingDrafts.channelId, fromChannelId));
}

/**
 * Record a phase's failure (and compensate, before cutover) in a transaction
 * of its own: when the phase's transaction could not record it (lost
 * connection, failed commit), and the injected test failure. Waits for the
 * conversion lock at most CHANNEL_CONVERSION_LOCK_WAIT_TIMEOUT: still held,
 * "busy", and the job is left as it is for the next pass, which runs the
 * phase again (and records its failure then, under the lock it holds)
 * instead of a worker waiting out another transaction's phase.
 */
async function recordJobFailure(expected: ChannelConversionJob, error: string, cause?: unknown): Promise<"done" | "busy"> {
  const jobId = expected.id;
  try {
    await withChannelConversionResourceBoundedLock(expected.serverId, expected.sourceChannelId, conversionBusy, (tx) => markJobFailed(tx, expected, error, cause));
    return "done";
  } catch (lockError) {
    if (!(lockError instanceof ChannelConversionBusyError)) throw lockError;
    console.warn("[ChannelConversion] failure not recorded: the conversion lock is busy; the next pass retries the phase", { jobId, phase: expected.phase });
    addTraceEvent("server.channel_conversion.mark_failed.lock_busy", conversionTraceAttrs(expected, { outcome: "timeout", errorClass: classifyConversionErrorClass(cause) }));
    return "busy";
  }
}

export const CHANNEL_CONVERSION_DRIVER_EXHAUSTED_CODE = "channel_conversion_driver_exhausted";

/**
 * A job whose durable task ran out of attempts (needs_attention, no open task
 * for its epoch; found by the backfill, channelConversionTasks.ts): nothing
 * drives it any more, so it must not stay `running` (#wg-rbac:#114, Tenny).
 * Under the conversion lock, `stillExhausted` re-reads the job's tasks first
 * (every replica sweeps; a Retry may have re-armed it meanwhile). Then, by
 * where the job stopped, the failed state people already know, with
 * errorCode channel_conversion_driver_exhausted and nothing run automatically
 * (the restore or the step may be what kept failing):
 * - fenced (pending/running): a phase failure without compensation; the fence
 *   stays; Retry resumes the phase, Cancel restores.
 * - online move (online_move, online_moved, online_cancel): failed, not
 *   restored (the run back's own failed state): writers are refused; Retry or
 *   Cancel resume the run back.
 * - online_switched (the channel is joint): failed as a cleanup failure;
 *   Retry resumes the cleanup.
 * - finished (done, canceled, failed) with its completion not told: the
 *   telling is given up (completionBroadcastAt set); clients read it anyway.
 * `busy`: the conversion lock is held; the next sweep tries again.
 */
export async function failChannelConversionJobDriverExhausted(
  jobId: string,
  stillExhausted: (tx: DatabaseTransaction, job: ChannelConversionJob) => Promise<{ lastError: string | null } | null>,
): Promise<"failed" | "telling_given_up" | "skipped" | "busy"> {
  const [snapshot] = await getDb().select({ serverId: channelConversionJobs.serverId, sourceChannelId: channelConversionJobs.sourceChannelId })
    .from(channelConversionJobs).where(eq(channelConversionJobs.id, jobId)).limit(1);
  if (!snapshot) return "skipped";
  try {
    return await withChannelConversionResourceBoundedLock(snapshot.serverId, snapshot.sourceChannelId, conversionBusy, async (tx) => {
      const [job] = await tx.select().from(channelConversionJobs).where(eq(channelConversionJobs.id, jobId)).limit(1);
      const exhausted = job ? await stillExhausted(tx, job) : null;
      if (!job || !exhausted) return "skipped";
      const now = currentDate();
      const progress = normalizeProgress(job.progress);
      // The sweep runs on the lane's timer, outside any request span: a
      // standalone event (the process default tracer), not addTraceEvent,
      // which needs an active span and would drop it. Alerted on (AndyLok,
      // #proj-o11y:2dbcf284), so every attribute is on the event itself.
      const trace = (outcome: string) => recordTraceEvent("server.channel_conversion.driver_exhausted", {
        // last_error: the spent task's (ERROR_<class>, LEASE_EXPIRED, a deferral's code): the alert's error category.
        job_id: job.id, channel_id: job.sourceChannelId, phase: job.phase, status: job.status, outcome, last_error: exhausted.lastError ?? "unknown",
      });
      if (job.status === "done" || job.status === "canceled" || job.status === "failed") {
        await tx.update(channelConversionJobs).set({ progress: { ...progress, completionBroadcastAt: now.toISOString() } })
          .where(eq(channelConversionJobs.id, job.id));
        trace("telling_given_up");
        return "telling_given_up";
      }
      if (job.phase === "online_switched") {
        await tx.update(channelConversionJobs).set({
          state: "retry_waiting",
          status: "failed",
          error: "Channel conversion failed while cleaning obsolete personal state. The channel is already shared; retry to finish cleaning up.",
          updatedAt: now,
          progress: {
            ...progress, failedAt: now.toISOString(), awaitingRetryAt: now.toISOString(), retryState: "awaiting_retry",
            errorPhase: "online_switched", errorCode: CHANNEL_CONVERSION_DRIVER_EXHAUSTED_CODE, completionBroadcastAt: null,
          },
        }).where(eq(channelConversionJobs.id, job.id));
        trace("failed");
        return "failed";
      }
      if (isOnlineMovePhase(job.phase)) {
        // As the run back's own failure: the route changes only under the source row.
        await tx.execute(sql`SELECT set_config('lock_timeout', ${ONLINE_MOVE_CANCEL_SOURCE_LOCK_TIMEOUT}, true)`);
        await tx.select({ id: channels.id }).from(channels).where(eq(channels.id, job.sourceChannelId)).for("update");
        await tx.update(channelConversionJobs).set({
          state: "retry_waiting",
          status: "failed",
          phase: "online_cancel",
          error: job.phase === "online_cancel" && !progress.onlineMoveFailedAt && progress.cancelRequestedAt
            ? ONLINE_MOVE_RESTORE_FAILED_MESSAGE
            : "Channel conversion failed while moving channel history. Retry, or cancel, to restore the original channel.",
          leaseOwner: null,
          leaseExpiresAt: null,
          updatedAt: now,
          progress: {
            ...progress,
            // Not a cancel: the run back, when resumed, ends failed and restored.
            ...(progress.cancelRequestedAt ? {} : { onlineMoveFailedAt: progress.onlineMoveFailedAt ?? now.toISOString() }),
            failedAt: now.toISOString(), awaitingRetryAt: now.toISOString(), retryState: "awaiting_retry", sourceLock: "retained",
            errorPhase: job.phase, errorCode: CHANNEL_CONVERSION_DRIVER_EXHAUSTED_CODE, completionBroadcastAt: null,
          },
        }).where(eq(channelConversionJobs.id, job.id));
        trace("failed");
        return "failed";
      }
      await markJobFailed(tx, job, "the conversion's driver ran out of attempts", undefined, { compensate: false, errorCode: CHANNEL_CONVERSION_DRIVER_EXHAUSTED_CODE });
      trace("failed");
      return "failed";
    });
  } catch (error) {
    if (error instanceof ChannelConversionBusyError || isLockWaitAbort(error)) return "busy";
    throw error;
  }
}

/** In `tx`, which holds the conversion lock (the failed phase's own transaction, or recordJobFailure's). */
async function markJobFailed(tx: DatabaseTransaction, expected: ChannelConversionJob, error: string, cause?: unknown, options: { compensate?: boolean; errorCode?: string } = {}) {
  const jobId = expected.id;
  const [job] = await tx.select().from(channelConversionJobs).where(eq(channelConversionJobs.id, jobId)).limit(1);
  // Compare with the persisted snapshot *before* the failed transaction.
  // The phase's writes were rolled back (its savepoint, or its transaction).
  // A newer cancel, retry, phase or batch must never receive this old error.
  if (!job || job.status === "done" || job.status === "canceled" || job.status === "failed"
    || job.phase === "done" || job.phase !== expected.phase || job.status !== expected.status
    || job.conversionEpoch !== expected.conversionEpoch || job.leaseOwner !== expected.leaseOwner
    || job.updatedAt.getTime() !== expected.updatedAt.getTime()
    || stableStringify(job.progress) !== stableStringify(expected.progress)) return;
  const failedAt = currentDate();
  const phaseCopy: Record<ChannelConversionPhase, string> = {
    prepare: "preparing the conversion",
    prepare_tasks: "preserving task identity",
    move_parent_messages: "moving channel history",
    prepare_threads: "preparing thread projections",
    move_thread_messages: "moving thread history",
    verify: "verifying copied history",
    audience_cutover: "computing channel access",
    residual_cleanup: "cleaning obsolete personal state",
    finalize: "committing the Joint channel",
    done: "finishing the conversion",
    online_prepare_threads: "preparing thread projections",
    online_move: "moving channel history",
    online_moved: "moving channel history",
    online_cancel: "restoring the original channel",
    online_switched: "cleaning obsolete personal state",
  };
  const rollbackEligible = options.compensate !== false && canCancelChannelConversion(job);
  const userFacingError = cause instanceof ChannelConversionUploadsInFlightError
    ? cause.message
    : cause instanceof ChannelConversionError
      ? error
    : null;
  // Database/transport diagnostics belong to server logs, never the receipt.
  console.error("[ChannelConversion] phase failed", { jobId, phase: job.phase, cause });
  // Failures before audience cutover are compensating failures: restore every
  // committed move and release the source fence so the user can return to the
  // ordinary channel. New jobs commit cutover, cleanup and Done together;
  // only legacy jobs already past cutover need forward recovery.
  // The compensation runs in a savepoint: if it fails too (a large channel's
  // rollback hitting statement_timeout), the failure must still be recorded.
  // Otherwise the whole transaction rolls back, the job stays pending/running
  // and the worker picks it up again forever. Unrestored, the job keeps its
  // source fence and Retry resumes the failed phase.
  let restored = false;
  if (rollbackEligible) {
    try {
      await tx.transaction(async (savepoint) => {
        await rollbackConversionToSource(savepoint, job);
        if (rollbackFailureForTest) await savepoint.execute(sql`SET LOCAL statement_timeout = '1ms'; SELECT pg_sleep(0.05)`);
      });
      restored = true;
    } catch (rollbackError) {
      console.error("[ChannelConversion] rollback failed; recording the failure with the source fence retained", { jobId, phase: job.phase, rollbackError });
    }
  }
  if (isActionCardConversionMutationForTest("failed_retry_unfreeze")) {
    await unfreezeActionCardsAfterCancellation(tx, {
      id: job.id,
      serverId: job.serverId,
      sourceChannelId: job.sourceChannelId,
      conversionEpoch: job.conversionEpoch,
    });
  }
  const failureMessage = userFacingError
    ?? `Channel conversion failed while ${phaseCopy[job.phase] ?? "running a conversion phase"}. ${restored ? "The original channel has been restored. You can use it or retry conversion." : "Retry to finish the conversion, or cancel it to restore the original channel."}`;
  await tx
    .update(channelConversionJobs)
    .set({
      state: "retry_waiting",
      status: "failed",
      error: failureMessage,
      // A compensated failure deletes its temporary projection. Clear the
      // routing references in the receipt as part of the same transition so
      // the persisted job cannot point at a channel that no longer exists.
      ...(restored ? { canonicalChannelId: null, jointChannelId: null } : {}),
      leaseOwner: null,
      leaseExpiresAt: null,
      updatedAt: failedAt,
      progress: {
        ...normalizeProgress(job.progress),
        failedAt: failedAt.toISOString(),
        awaitingRetryAt: failedAt.toISOString(),
        previousState: job.state,
        retryState: "awaiting_retry",
        sourceLock: restored ? "released" : "retained",
        ...(restored ? { rollbackState: "restored", rollbackAt: failedAt.toISOString() } : {}),
        errorClass: classifyConversionErrorClass(cause),
        errorPhase: job.phase,
        ...(cause instanceof ChannelConversionError ? { errorCode: cause.code } : {}),
        ...(options.errorCode ? { errorCode: options.errorCode } : {}),
        ...(cause instanceof ChannelConversionUploadsInFlightError
          ? { uploadScope: cause.uploadScope, uploadCount: cause.uploadCount }
          : {}),
      },
    })
    .where(eq(channelConversionJobs.id, jobId));
}

function normalizeProgress(progress: unknown): ConversionProgress {
  return parseConversionProgress(progress);
}

function isConversionState(value: unknown): value is ChannelConversionJob["state"] {
  return typeof value === "string" && [
    "prepared",
    "fenced",
    "draining",
    "copying",
    "projections_rebuilt",
    "audience_cutover",
    "residual_cleanup",
    "verifying",
    "succeeded",
    "retry_waiting",
    "failed",
    "canceled",
  ].includes(value);
}

function classifyConversionTraceOutcome(error: unknown): ChannelConversionTraceOutcome {
  if (isLikelyTimeout(error)) return "timeout";
  return "failed";
}

function classifyConversionErrorClass(error: unknown): string {
  if (isLikelyTimeout(error)) return "TimeoutError";
  return errorClassOf(error);
}

function isLikelyTimeout(error: unknown): boolean {
  if (!(error instanceof Error)) return false;
  return /timeout|timed out|statement timeout|canceling statement due to statement timeout/i.test(error.message);
}

export async function getJointShapeForLocalChannel(channelId: string) {
  const db = getDb();
  const canonicalThread = alias(channels, "shape_canonical_thread");
  const localThread = alias(channels, "shape_local_thread");
  const parentMessage = alias(messages, "shape_parent_message");

  const [parent] = await db
    .select({
      localChannelId: jointChannelServers.localChannelId,
      serverId: jointChannelServers.serverId,
      role: jointChannelServers.role,
      jointChannelId: jointChannelServers.jointChannelId,
      canonicalChannelId: jointChannels.canonicalChannelId,
    })
    .from(jointChannelServers)
    .innerJoin(jointChannels, eq(jointChannels.id, jointChannelServers.jointChannelId))
    .where(and(eq(jointChannelServers.localChannelId, channelId), eq(jointChannelServers.status, "active")))
    .limit(1);
  if (!parent) return null;

  const threadRows = await db
    .select({
      localThreadId: jointChannelServers.localChannelId,
      canonicalThreadId: jointChannels.canonicalChannelId,
      parentMessageId: canonicalThread.parentMessageId,
      parentContent: parentMessage.content,
      localParentMessageId: localThread.parentMessageId,
    })
    .from(jointChannelServers)
    .innerJoin(jointChannels, eq(jointChannels.id, jointChannelServers.jointChannelId))
    .innerJoin(localThread, eq(localThread.id, jointChannelServers.localChannelId))
    .innerJoin(canonicalThread, eq(canonicalThread.id, jointChannels.canonicalChannelId))
    .innerJoin(parentMessage, eq(parentMessage.id, canonicalThread.parentMessageId))
    .where(and(
      eq(jointChannelServers.serverId, parent.serverId),
      eq(localThread.type, "thread"),
      eq(canonicalThread.type, "thread"),
      eq(parentMessage.channelId, parent.canonicalChannelId),
    ));

  const memberRows = await db
    .select({ userId: channelHumans.userId })
    .from(channelHumans)
    .where(eq(channelHumans.channelId, parent.localChannelId));
  const agentRows = await db
    .select({ agentId: channelAgents.agentId })
    .from(channelAgents)
    .where(eq(channelAgents.channelId, parent.localChannelId));

  const parentMessages = await db
    .select({ content: messages.content, threadId: messages.threadId, senderType: messages.senderType })
    .from(messages)
    .where(eq(messages.channelId, parent.canonicalChannelId));

  return {
    parent,
    threadRows,
    memberUserIds: memberRows.map((row) => row.userId).sort(),
    memberAgentIds: agentRows.map((row) => row.agentId).sort(),
    parentMessages,
  };
}
