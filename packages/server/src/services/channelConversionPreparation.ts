import { currentDate } from "@botiverse/raft-shared";
import { and, eq, inArray, isNull, or, sql, type SQL } from "drizzle-orm";
import { getDb, type DatabaseExecutor } from "../db/index";
import {
  attachmentTransferIntents,
  channelConversionJobs,
  attachmentUploadReservations,
  attachmentUploadSessions,
  channels,
  externalChannelBindings,
  externalDeliveryPartitions,
  externalInboundEvents,
  jointChannels,
  jointChannelServers,
  messages,
  servers,
  tasks
} from "../db/schema";
import {
  parseConversionProgress,
  type ConversionThreadProjection,
  type ConversionUploadScope
} from "./channelConversionContracts";
import {
  ChannelConversionLedgerConflictError,
  recordConversionPhaseCommit
} from "./channelConversionFenceService";
import { advance, ChannelConversionError, conversionTraceAttrs, persistResourceBatchProgress, requireCanonicalChannelId, requireStorageNamespaceId, stableStringify, stateForLegacyPhase, type ChannelConversionJob, type ChannelConversionPhase } from "./channelConversionPhaseContext";
import { CHANNEL_CONVERSION_BATCH_SIZE, conversionThreadMapping, moveConversionResources, verifyConversionResources } from "./channelConversionResources";
import { addTraceEvent } from "../tracing/semanticTrace";
import { taskConversationChannelName } from "./taskConversationService";
import { RESERVATION_IN_FLIGHT, SESSION_IN_FLIGHT, TRANSFER_INTENT_IN_FLIGHT } from "./channelConversionUploadActivity";

import type { ConversionPhaseContext } from "./channelConversionPhaseContext";
import { lockJointUsersFirst } from "./jointHumanMembershipMirror";
export class ChannelConversionUploadsInFlightError extends ChannelConversionError {
  constructor(
    public readonly uploadScope: ConversionUploadScope,
    public readonly uploadCount: number,
  ) {
    super(
      `Channel conversion is paused because ${uploadCount} attachment upload${uploadCount === 1 ? " is" : "s are"} still in progress. Return to the original channel and wait for the upload${uploadCount === 1 ? "" : "s"} to finish, or cancel ${uploadCount === 1 ? "it" : "them"}; then return to Settings and retry conversion.`,
      "channel_conversion_uploads_in_flight",
    );
  }
}


const EXTERNAL_CONVERSION_RECONFIRM_REASON = "channel_conversion_reconfirmation_required";
export async function prepareExternalBindingsForChannelConversion(
  tx: DatabaseExecutor,
  serverId: string,
  sourceChannelId: string,
  applyPause = true,
): Promise<number> {
  const bindings = await tx.select().from(externalChannelBindings).where(and(
    eq(externalChannelBindings.serverId, serverId),
    eq(externalChannelBindings.channelId, sourceChannelId),
    inArray(externalChannelBindings.state, ["active", "paused", "quarantined"]),
  )).for("update");
  let paused = 0;
  const now = currentDate();
  for (const binding of bindings) {
    if (
      binding.state === "paused"
      && binding.stateReason === EXTERNAL_CONVERSION_RECONFIRM_REASON
    ) continue;
    if (binding.state !== "active") {
      throw new ChannelConversionError(
        "External channel binding must be active before conversion",
        "external_binding_not_ready_for_conversion",
      );
    }
    if (binding.privacyFreshUntil <= now) {
      throw new ChannelConversionError(
        "External channel privacy must be verified before conversion",
        "external_binding_privacy_stale",
      );
    }
    if (binding.privacyClass !== "public") {
      throw new ChannelConversionError(
        "Private external channel bindings require an audience migration contract before conversion",
        "private_external_binding_conversion_unsupported",
      );
    }
    const [partition] = await tx.select({
      cursorPosition: externalDeliveryPartitions.cursorPosition,
      lastEnqueuedPosition: externalDeliveryPartitions.lastEnqueuedPosition,
    }).from(externalDeliveryPartitions).where(and(
      eq(externalDeliveryPartitions.bindingId, binding.id),
      eq(externalDeliveryPartitions.bindingEpoch, binding.bindingEpoch),
    )).for("update").limit(2);
    if (partition && partition.cursorPosition !== partition.lastEnqueuedPosition) {
      throw new ChannelConversionError(
        "External channel binding still has outbound work to drain",
        "external_binding_conversion_drain_pending",
      );
    }
    const [inbound] = await tx.select({ id: externalInboundEvents.id })
      .from(externalInboundEvents).where(and(
        eq(externalInboundEvents.bindingId, binding.id),
        eq(externalInboundEvents.bindingEpoch, binding.bindingEpoch),
        inArray(externalInboundEvents.status, ["queued", "processing"]),
      )).for("update").limit(1);
    if (inbound) {
      throw new ChannelConversionError(
        "External channel binding still has inbound work to drain",
        "external_binding_conversion_drain_pending",
      );
    }
    if (!applyPause) continue;
    const [updated] = await tx.update(externalChannelBindings).set({
      state: "paused",
      stateReason: EXTERNAL_CONVERSION_RECONFIRM_REASON,
      bindingEpoch: binding.bindingEpoch + 1,
      updatedAt: sql`now()`,
    }).where(and(
      eq(externalChannelBindings.id, binding.id),
      eq(externalChannelBindings.state, "active"),
      eq(externalChannelBindings.connectionEpoch, binding.connectionEpoch),
      eq(externalChannelBindings.bindingEpoch, binding.bindingEpoch),
    )).returning({ id: externalChannelBindings.id });
    if (!updated) {
      throw new ChannelConversionError(
        "External channel binding changed during conversion",
        "external_binding_conversion_fence_mismatch",
      );
    }
    paused += 1;
  }
  return paused;
}

async function ensureJointStorageNamespace(executor: DatabaseExecutor, ownerId: string): Promise<string> {
  const [existing] = await executor
    .select({ id: servers.id })
    .from(servers)
    .where(and(eq(servers.slug, "__joint_storage__"), eq(servers.kind, "joint_storage"), isNull(servers.deletedAt)))
    .limit(1);
  if (existing) return existing.id;

  const [created] = await executor
    .insert(servers)
    .values({
      name: "Joint Storage Namespace",
      slug: "__joint_storage__",
      kind: "joint_storage",
      ownerId,
      plan: "founder",
      agentAllChannelGreetingEnabled: false,
    })
    .returning({ id: servers.id });
  return created.id;
}

/**
 * Conversion cannot copy a source set while an upload can still publish into
 * that set.  The advisory source lock prevents a new writer from racing this
 * read; the durable rows below make the decision restartable and observable.
 * Completed/consumed rows are safe, while a completed upload with an
 * unconsumed reservation is still in-flight from conversion's point of view.
 */
export async function assertNoActiveAttachmentTransfers(
  tx: DatabaseExecutor,
  scopeInput: { serverId: string; sourceChannelId: string; canonicalChannelId?: string | null },
): Promise<void> {
  const result = await tx.execute(sql`
    WITH scope AS (
      SELECT ${scopeInput.sourceChannelId}::uuid AS channel_id
      UNION
      SELECT thread_channel.id
        FROM ${channels} thread_channel
        JOIN ${messages} parent_message
          ON parent_message.id = thread_channel.parent_message_id
       WHERE thread_channel.type = 'thread'
         AND thread_channel.deleted_at IS NULL
         AND parent_message.channel_id = ${scopeInput.sourceChannelId}
      UNION
      SELECT ${scopeInput.canonicalChannelId ?? scopeInput.sourceChannelId}::uuid
      UNION
      -- Task v2 conversations under the source or canonical channel: the
      -- host's conversations (before and after they become local
      -- projections) and their canonical rows.
      SELECT task_conversation.id
        FROM ${channels} task_conversation
       WHERE task_conversation.type = 'task'
         AND task_conversation.deleted_at IS NULL
         AND task_conversation.parent_channel_id IN (
           ${scopeInput.sourceChannelId}, ${scopeInput.canonicalChannelId ?? scopeInput.sourceChannelId}
         )
      UNION
      SELECT joint_thread.canonical_channel_id
        FROM ${jointChannelServers} thread_projection
        JOIN ${jointChannels} joint_thread
          ON joint_thread.id = thread_projection.joint_channel_id
        JOIN ${channels} canonical_thread
          ON canonical_thread.id = joint_thread.canonical_channel_id
         AND canonical_thread.type = 'thread'
        JOIN ${messages} parent_message
          ON parent_message.id = canonical_thread.parent_message_id
       WHERE thread_projection.server_id = ${scopeInput.serverId}
         AND thread_projection.status = 'active'
         AND parent_message.channel_id IN (
           ${scopeInput.sourceChannelId}, ${scopeInput.canonicalChannelId ?? scopeInput.sourceChannelId}
         )
      UNION
      SELECT thread_projection.local_channel_id
        FROM ${jointChannelServers} thread_projection
        JOIN ${jointChannels} joint_thread
          ON joint_thread.id = thread_projection.joint_channel_id
        JOIN ${channels} canonical_thread
          ON canonical_thread.id = joint_thread.canonical_channel_id
         AND canonical_thread.type = 'thread'
        JOIN ${messages} parent_message
          ON parent_message.id = canonical_thread.parent_message_id
       WHERE thread_projection.server_id = ${scopeInput.serverId}
         AND thread_projection.status = 'active'
         AND parent_message.channel_id IN (
           ${scopeInput.sourceChannelId}, ${scopeInput.canonicalChannelId ?? scopeInput.sourceChannelId}
         )
    ), active_rows AS (
      SELECT 'session'::text AS kind, upload.id::text AS id, upload.attachment_id::text AS logical_id
        FROM ${attachmentUploadSessions} upload
        JOIN scope ON scope.channel_id = upload.channel_id
       WHERE ${SESSION_IN_FLIGHT}
      UNION ALL
      SELECT 'transfer_intent'::text AS kind, intent.id::text AS id, intent.reservation_id::text AS logical_id
        FROM ${attachmentTransferIntents} intent
        JOIN scope ON scope.channel_id = intent.channel_id
       WHERE ${TRANSFER_INTENT_IN_FLIGHT}
      UNION ALL
      SELECT 'reservation'::text AS kind, reservation.id::text AS id, reservation.id::text AS logical_id
        FROM ${attachmentUploadReservations} reservation
        JOIN scope ON scope.channel_id = reservation.channel_id
       WHERE ${RESERVATION_IN_FLIGHT}
    )
    SELECT kind, id, logical_id FROM active_rows ORDER BY kind, id
  `);
  const rows = result.rows as Array<{ kind?: unknown; id?: unknown; logical_id?: unknown }>;
  if (rows.length === 0) return;
  const uploadScope = {
    sessionIds: rows.filter((row) => row.kind === "session").map((row) => String(row.id)),
    transferIntentIds: rows.filter((row) => row.kind === "transfer_intent").map((row) => String(row.id)),
    reservationIds: rows.filter((row) => row.kind === "reservation").map((row) => String(row.id)),
  };
  const logicalUploadCount = new Set(
    rows.map((row) => String(row.logical_id ?? row.id)),
  ).size;
  throw new ChannelConversionUploadsInFlightError(uploadScope, logicalUploadCount);
}

/** Read-only admission preflight. The worker repeats this check after its
 * durable fence is established to cover a transfer racing the preflight. */
export async function assertNoActiveAttachmentTransfersBeforeAdmission(input: {
  serverId: string;
  sourceChannelId: string;
}): Promise<void> {
  await getDb().transaction((tx) => assertNoActiveAttachmentTransfers(tx, input));
}

export async function prepare(
  { tx, job, progress, span }: ConversionPhaseContext) {
  await assertNoActiveAttachmentTransfers(tx, job);
  const externalBindingsPaused = await prepareExternalBindingsForChannelConversion(tx, job.serverId, job.sourceChannelId);
  const [source] = await tx.select().from(channels).where(eq(channels.id, job.sourceChannelId)).limit(1);
  if (!source) throw new Error("source channel missing");
  if (!job.createdByUserId) throw new Error("conversion creator missing");
  const storageNamespaceId = await ensureJointStorageNamespace(tx, job.createdByUserId);

  let canonicalChannelId = job.canonicalChannelId;
  if (!canonicalChannelId) {
    const [canonical] = await tx
      .insert(channels)
      .values({
        serverId: storageNamespaceId,
        name: `joint-storage-convert-${job.id.replaceAll("-", "")}`,
        description: source.description,
        type: "channel",
        createdAt: source.createdAt,
      })
      .returning({ id: channels.id });
    canonicalChannelId = canonical.id;
  }

  let jointChannelId = job.jointChannelId;
  if (!jointChannelId) {
    const [joint] = await tx
      .insert(jointChannels)
      .values({
        canonicalChannelId,
        createdByServerId: job.serverId,
        createdByUserId: job.createdByUserId,
      })
      .returning({ id: jointChannels.id });
    jointChannelId = joint.id;
  }

  await tx
    .insert(jointChannelServers)
    .values({
      jointChannelId,
      serverId: job.serverId,
      localChannelId: job.sourceChannelId,
      role: "host",
      joinedByUserId: job.createdByUserId,
    })
    .onConflictDoNothing();

  // The insert is deliberately idempotent, but the retained projection is
  // the phase's business/authority output. Always read it back so retries
  // evidence what is actually persisted rather than the values we intended
  // to write. The ledger comparison then rejects any same-epoch drift.
  const persistedPrepareOutputs = await tx
    .select({
      canonicalChannelId: channels.id,
      canonicalServerId: channels.serverId,
      canonicalName: channels.name,
      canonicalDescription: channels.description,
      canonicalType: channels.type,
      canonicalParentMessageId: channels.parentMessageId,
      canonicalCreatedAt: channels.createdAt,
      jointChannelId: jointChannels.id,
      jointCanonicalChannelId: jointChannels.canonicalChannelId,
      jointCreatedByServerId: jointChannels.createdByServerId,
      jointCreatedByUserId: jointChannels.createdByUserId,
      jointStatus: jointChannels.status,
      localChannelId: jointChannelServers.localChannelId,
      projectionServerId: jointChannelServers.serverId,
      projectionJointChannelId: jointChannelServers.jointChannelId,
      projectionRole: jointChannelServers.role,
      projectionStatus: jointChannelServers.status,
      projectionJoinedByUserId: jointChannelServers.joinedByUserId,
      projectionDisconnectedByUserId: jointChannelServers.disconnectedByUserId,
    })
    .from(jointChannelServers)
    .innerJoin(jointChannels, eq(jointChannels.id, jointChannelServers.jointChannelId))
    .innerJoin(channels, eq(channels.id, jointChannels.canonicalChannelId))
    .where(and(
      eq(jointChannelServers.serverId, job.serverId),
      or(
        eq(jointChannelServers.localChannelId, job.sourceChannelId),
        eq(jointChannelServers.jointChannelId, jointChannelId),
      ),
    ))
    .limit(2);
  const [persistedPrepareOutput] = persistedPrepareOutputs;
  const canonicalCreatedAt = source.createdAt instanceof Date
    ? source.createdAt.toISOString()
    : new Date(source.createdAt).toISOString();
  if (
    persistedPrepareOutputs.length !== 1
    || !persistedPrepareOutput
    || persistedPrepareOutput.canonicalChannelId !== canonicalChannelId
    || persistedPrepareOutput.canonicalServerId !== storageNamespaceId
    || persistedPrepareOutput.canonicalName !== `joint-storage-convert-${job.id.replaceAll("-", "")}`
    || persistedPrepareOutput.canonicalDescription !== source.description
    || persistedPrepareOutput.canonicalType !== "channel"
    || persistedPrepareOutput.canonicalParentMessageId !== null
    || persistedPrepareOutput.canonicalCreatedAt.toISOString() !== canonicalCreatedAt
    || persistedPrepareOutput.jointChannelId !== jointChannelId
    || persistedPrepareOutput.jointCanonicalChannelId !== canonicalChannelId
    || persistedPrepareOutput.jointCreatedByServerId !== job.serverId
    || persistedPrepareOutput.jointCreatedByUserId !== job.createdByUserId
    || persistedPrepareOutput.jointStatus !== "active"
    || persistedPrepareOutput.localChannelId !== job.sourceChannelId
    || persistedPrepareOutput.projectionServerId !== job.serverId
    || persistedPrepareOutput.projectionJointChannelId !== jointChannelId
    || persistedPrepareOutput.projectionRole !== "host"
    || persistedPrepareOutput.projectionStatus !== "active"
    || persistedPrepareOutput.projectionJoinedByUserId !== job.createdByUserId
    || persistedPrepareOutput.projectionDisconnectedByUserId !== null
  ) {
    throw new ChannelConversionLedgerConflictError(
      job.id,
      job.conversionEpoch,
      `${job.conversionEpoch}:prepare:all`,
    );
  }

  await advance(tx, job.id, "prepare_tasks", {
    canonicalChannelId,
    jointChannelId,
    progress: {
      ...progress,
      preparedAt: currentDate().toISOString(),
      canonicalCopyStarted: true,
      externalBindingsPaused,
      persistedPrepareOutput: {
        ...persistedPrepareOutput,
        canonicalCreatedAt: persistedPrepareOutput.canonicalCreatedAt.toISOString(),
      },
    },
  });
  span?.addEvent("server.channel_conversion.phase.finished", conversionTraceAttrs(job, { outcome: "ok" }));
}

export async function prepareTasks(
  { tx, job, progress, span }: ConversionPhaseContext) {
  // Any legacy message-only task is promoted
  // into the canonical Task v2 table before messages move.  Existing
  // canonical rows are untouched, so UUID/number/status/assignment/revision
  // and history remain stable.
  const directTaskResult = await tx.execute(sql`
    INSERT INTO ${tasks} (
      id, channel_id, task_number, title, status, created_by_type, created_by_id,
      claimed_by_type, claimed_by_id, claimed_at, completed_at, revision,
      message_id, created_at, updated_at
    )
    SELECT gen_random_uuid(), m.channel_id, m.task_number, m.content, m.task_status,
      m.sender_type, m.sender_id, m.task_assignee_type, m.task_assignee_id,
      m.task_claimed_at, m.task_completed_at, 0, m.id, m.created_at, now()
    FROM ${messages} m
    WHERE m.channel_id = ${job.sourceChannelId}
      AND m.task_status IS NOT NULL
      AND m.task_number IS NOT NULL
      AND NOT EXISTS (SELECT 1 FROM ${tasks} t WHERE t.message_id = m.id)
    ORDER BY m.id LIMIT ${CHANNEL_CONVERSION_BATCH_SIZE}
    ON CONFLICT (message_id) DO NOTHING
    RETURNING id
  `);

  const threadTaskResult = await tx.execute(sql`
    INSERT INTO ${tasks} (
      id, channel_id, task_number, title, status, created_by_type, created_by_id,
      claimed_by_type, claimed_by_id, claimed_at, completed_at, revision,
      message_id, created_at, updated_at
    )
    SELECT gen_random_uuid(), m.channel_id, m.task_number, m.content, m.task_status,
      m.sender_type, m.sender_id, m.task_assignee_type, m.task_assignee_id,
      m.task_claimed_at, m.task_completed_at, 0, m.id, m.created_at, now()
    FROM ${messages} m
    JOIN ${channels} thread_channel ON thread_channel.id = m.channel_id
      AND thread_channel.type = 'thread' AND thread_channel.deleted_at IS NULL
    JOIN ${messages} parent_message ON parent_message.id = thread_channel.parent_message_id
    WHERE parent_message.channel_id = ${job.sourceChannelId}
      AND m.task_status IS NOT NULL
      AND m.task_number IS NOT NULL
      AND NOT EXISTS (SELECT 1 FROM ${tasks} t WHERE t.message_id = m.id)
    ORDER BY m.id LIMIT ${CHANNEL_CONVERSION_BATCH_SIZE}
    ON CONFLICT (message_id) DO NOTHING
    RETURNING id
  `);

  const directTaskRows = (Number(progress.taskRowsAffected ?? 0) + directTaskResult.rows.length);
  const threadTaskRows = (Number(progress.threadTaskRowsAffected ?? 0) + threadTaskResult.rows.length);
  const promoted = [...directTaskResult.rows, ...threadTaskResult.rows];
  const promotedTaskIds = [
    ...(progress.promotedTaskIds ?? []),
    ...promoted.map((row) => String((row as { id: unknown }).id)),
  ];
  if (promoted.length) await recordConversionPhaseCommit(tx, {
    jobId: job.id, conversionEpoch: job.conversionEpoch, phase: job.phase,
    batchKey: `tasks:${Number(progress.taskRowsAffected ?? 0) + Number(progress.threadTaskRowsAffected ?? 0)}`,
    sourceCount: promoted.length, targetCount: promoted.length, checksumInput: stableStringify(promoted),
  });
  progress.promotedTaskIds = promotedTaskIds;
  progress.taskRowsAffected = directTaskRows;
  progress.threadTaskRowsAffected = threadTaskRows;
  if (directTaskResult.rows.length === CHANNEL_CONVERSION_BATCH_SIZE || threadTaskResult.rows.length === CHANNEL_CONVERSION_BATCH_SIZE) {
    await persistResourceBatchProgress(tx, job, progress);
    return;
  }
  await advance(tx, job.id, "move_parent_messages", {
    progress: {
      ...progress,
      taskIdentityPreservedAt: currentDate().toISOString(),

      taskRowsAffected: directTaskRows,
      threadTaskRowsAffected: threadTaskRows,
      promotedTaskIds,
    },
  });
  span?.addEvent("server.channel_conversion.phase.finished", conversionTraceAttrs(job, {
    outcome: "ok",
    rowsCopied: directTaskRows + threadTaskRows,

    taskRowsAffected: directTaskRows,
    threadTaskRowsAffected: threadTaskRows,

  }));
}

// One transaction moves at most this many rows from each resource family.
// Every batch commits its cursor and content checksum with the actual writes.
export { CHANNEL_CONVERSION_BATCH_SIZE } from "./channelConversionResources";

/** Raise `toChannelId`'s task-number high-water mark to at least `fromChannelId`'s. */
export async function carryTaskNumberHighWater(tx: DatabaseExecutor, fromChannelId: string, toChannelId: string): Promise<void> {
  await tx.execute(sql`
    UPDATE ${channels} target
       SET task_number_high_water = source.task_number_high_water
      FROM ${channels} source
     WHERE source.id = ${fromChannelId}::uuid
       AND target.id = ${toChannelId}::uuid
       AND target.task_number_high_water < source.task_number_high_water
  `);
}

async function moveResources({ tx, job, progress }: ConversionPhaseContext, scope: "parent" | "thread", mapping: SQL, nextPhase: ChannelConversionPhase) {
  const resourceScope = scope;
  const before = progress.resources[resourceScope]?.messages?.moved ?? 0;
  const complete = await moveConversionResources(tx, job, mapping, resourceScope, progress);
  if (complete) await advance(tx, job.id, nextPhase, { progress });
  else await persistResourceBatchProgress(tx, job, progress);
  return (progress.resources[resourceScope]?.messages?.moved ?? 0) - before;
}

export async function moveParentMessages(
  { tx, job, progress, span }: ConversionPhaseContext) {
  const canonicalChannelId = await requireCanonicalChannelId(tx, job);
  // The tasks move to the canonical channel, so its task numbering carries on
  // past the source's high-water mark too (RFC 078: numbers are never reused,
  // also not a deleted v2 task's). Idempotent across batches and retries.
  await carryTaskNumberHighWater(tx, job.sourceChannelId, canonicalChannelId);
  const moved = await moveResources({ tx, job, progress }, "parent", sql`
    SELECT ${job.sourceChannelId}::uuid AS local_id, ${canonicalChannelId}::uuid AS canonical_id
  `, "prepare_threads");
  span?.addEvent("server.channel_conversion.phase.finished", conversionTraceAttrs(job, { outcome: "ok", rowsCopied: moved }));
}

export async function prepareThreads(
  { tx, job, progress, span }: ConversionPhaseContext) {
  const canonicalChannelId = await requireCanonicalChannelId(tx, job);
  const storageNamespaceId = await requireStorageNamespaceId(tx, canonicalChannelId);
  const sourceThreads = await prepareCanonicalThreads(tx, job, canonicalChannelId, storageNamespaceId);

  const preparedThreads = (typeof progress.preparedThreads === "number" ? progress.preparedThreads : 0) + sourceThreads.length;
  if (sourceThreads.length) await recordConversionPhaseCommit(tx, {
    jobId: job.id, conversionEpoch: job.conversionEpoch, phase: job.phase,
    batchKey: `threads:${progress.preparedThreadsCursor ?? "start"}`,
    sourceCount: sourceThreads.length, targetCount: sourceThreads.length,
    checksumInput: stableStringify(sourceThreads),
  });
  progress.preparedThreads = preparedThreads;
  if (sourceThreads.length) progress.preparedThreadsCursor = sourceThreads.at(-1)!.oldThreadId;
  if (sourceThreads.length === CHANNEL_CONVERSION_BATCH_SIZE) {
    await persistResourceBatchProgress(tx, job, progress);
    return;
  }
  const preparedTaskConversations = await prepareTaskConversationProjections(tx, job, canonicalChannelId, storageNamespaceId, canonicalChannelId);
  progress.preparedTaskConversations = (progress.preparedTaskConversations ?? 0) + preparedTaskConversations;
  if (preparedTaskConversations === CHANNEL_CONVERSION_BATCH_SIZE) {
    await persistResourceBatchProgress(tx, job, progress);
    return;
  }
  const threadProjectionMap = await readThreadProjectionMap(tx, job, canonicalChannelId);
  await advance(tx, job.id, "move_thread_messages", {
    progress: { ...progress, preparedThreads, threadProjectionMap },
  });
  span?.addEvent("server.channel_conversion.phase.finished", conversionTraceAttrs(job, {
    outcome: "ok",
    rowsCopied: preparedThreads,
  }));
}

type PreparedSourceThread = {
  oldThreadId: string;
  oldThreadDescription: string | null;
  oldThreadCreatedAt: Date;
  parentMessageId: string;
};

/**
 * The first locks of a conversion transaction that pairs the source's
 * threads or task conversations, or prepares its joint (the fenced `prepare`
 * and `prepare_threads` phases, an online_prepare_threads batch): their
 * inserts name the job's creator (joint_channels.created_by_user_id,
 * joint_channel_servers.joined_by_user_id, the storage namespace's owner) and
 * the host server (created_by_server_id, server_id), and the foreign-key
 * checks of those inserts take both rows FOR KEY SHARE. Taken here instead,
 * before the writer fence or conversion lock and the job row, in account
 * deletion's order (the person's users row FOR UPDATE, then the servers they
 * own): the creator's users row first (lockJointUsersFirst), then the host's
 * servers row FOR KEY SHARE, on purpose and in that place, not left to the
 * FK check after the job and channel locks (which closed a cycle with the
 * host owner's deletion). The storage namespace's servers row is not one
 * account deletion locks (kind joint_storage). A job's creator and server
 * never change once it is inserted (the creator only becomes NULL when that
 * person's row is deleted, and then there is no row to lock), so a caller may
 * read them before it locks the job row. Under the caller's lock_timeout: a
 * busy row is the caller's busy outcome.
 */
export async function lockConversionCreatorFirst(tx: DatabaseExecutor, job: Pick<ChannelConversionJob, "createdByUserId" | "serverId">): Promise<void> {
  await lockJointUsersFirst(tx, { userIds: [job.createdByUserId] });
  await tx.execute(sql`SELECT id FROM servers WHERE id = ${job.serverId}::uuid FOR KEY SHARE`);
}

/**
 * One batch of the host's threads under messages of `parentChannelId` (the
 * canonical channel once the parents moved; the source channel itself in an
 * online move, where the parents move later) becomes joint threads: each
 * local thread becomes the host's projection (parent_message_id nulled), a
 * canonical thread on the storage server takes the parent message (a thread
 * points at its parent message's id, so it stays valid when the parent
 * moves), the parent message's thread_id points at it, and joint_channels +
 * joint_channel_servers link them. Returns the threads of this batch.
 */
async function prepareCanonicalThreads(
  tx: DatabaseExecutor,
  job: ChannelConversionJob,
  parentChannelId: string,
  storageNamespaceId: string,
  /** Only these threads (an online_prepare_threads batch, locked by its caller). */
  onlyIds?: readonly string[],
): Promise<PreparedSourceThread[]> {
  const sourceThreadsResult = await tx.execute(sql`
      SELECT
        thread_channel.id::text AS "oldThreadId",
        thread_channel.description AS "oldThreadDescription",
        thread_channel.created_at AS "oldThreadCreatedAt",
        thread_channel.parent_message_id::text AS "parentMessageId"
      FROM ${channels} thread_channel
      JOIN ${messages} parent_message
        ON parent_message.id = thread_channel.parent_message_id
      WHERE thread_channel.server_id = ${job.serverId}
        AND thread_channel.type = 'thread'
        AND thread_channel.deleted_at IS NULL
        AND parent_message.channel_id = ${parentChannelId}
        ${onlyIds ? sql`AND thread_channel.id = ANY(${`{${onlyIds.join(",")}}`}::uuid[])` : sql``}
        AND NOT EXISTS (
          SELECT 1
          FROM ${jointChannelServers} existing_projection
          WHERE existing_projection.local_channel_id = thread_channel.id
            AND existing_projection.status = 'active'
        )
      ORDER BY thread_channel.id LIMIT ${CHANNEL_CONVERSION_BATCH_SIZE}
  `);
  const sourceThreads = sourceThreadsResult.rows as PreparedSourceThread[];

  if (sourceThreads.length === 0) return sourceThreads;
  // Set-based (a fixed number of statements however many threads; each one
  // could stall on a cold page while the batch holds its threads FOR UPDATE):
  // the same rows, in the same order, as the former per-thread loop.
  const localIds = uuidArrayParam(sourceThreads.map((thread) => thread.oldThreadId));
  // Detach first, in a statement of its own: one live thread per parent
  // message (idx_channels_active_thread_parent), and the canonical thread
  // below takes the parent.
  await tx.execute(sql`UPDATE ${channels} SET parent_message_id = NULL WHERE id = ANY(${localIds}::uuid[])`);
  const written = await tx.execute(sql`
    WITH pair AS MATERIALIZED (
      SELECT source.ord, source.local_id, source.parent_message_id, source.name,
             local_thread.description,
             -- The former loop copied created_at through a JS Date (milliseconds).
             date_trunc('milliseconds', local_thread.created_at) AS created_at,
             gen_random_uuid() AS canonical_id,
             gen_random_uuid() AS joint_id
        FROM unnest(
               ${localIds}::uuid[],
               ${uuidArrayParam(sourceThreads.map((thread) => thread.parentMessageId))}::uuid[],
               ${textArrayParam(sourceThreads.map((thread) => `thread-${thread.parentMessageId.slice(0, 8)}`))}::text[]
             ) WITH ORDINALITY AS source(local_id, parent_message_id, name, ord)
        JOIN ${channels} local_thread ON local_thread.id = source.local_id
    ),
    canonical AS (
      INSERT INTO ${channels} (id, server_id, name, description, type, parent_message_id, created_at)
      SELECT canonical_id, ${storageNamespaceId}::uuid, name, description, 'thread', parent_message_id, created_at
        FROM pair ORDER BY ord
      RETURNING id
    ),
    joint AS (
      INSERT INTO ${jointChannels} (id, canonical_channel_id, created_by_server_id, created_by_user_id)
      SELECT pair.joint_id, canonical.id, ${job.serverId}::uuid, ${job.createdByUserId}::uuid
        FROM canonical JOIN pair ON pair.canonical_id = canonical.id
       ORDER BY pair.ord
      RETURNING id
    ),
    projection AS (
      INSERT INTO ${jointChannelServers} (joint_channel_id, server_id, local_channel_id, role, status, joined_by_user_id)
      SELECT joint.id, ${job.serverId}::uuid, pair.local_id, 'host', 'active', ${job.createdByUserId}::uuid
        FROM joint JOIN pair ON pair.joint_id = joint.id
       ORDER BY pair.ord
      RETURNING local_channel_id
    ),
    parent AS (
      UPDATE ${messages} parent_message SET thread_id = pair.canonical_id::text
        FROM pair WHERE parent_message.id = pair.parent_message_id
      RETURNING parent_message.id
    )
    SELECT (SELECT count(*) FROM projection)::int AS projections, (SELECT count(*) FROM parent)::int AS parents
  `);
  assertSetBasedPairing("threads", sourceThreads.length, written.rows[0] as { projections: number; parents: number });
  return sourceThreads;
}

/** A Postgres array literal of uuids (safe: every element is a uuid). */
function uuidArrayParam(ids: readonly string[]): string {
  return `{${ids.join(",")}}`;
}

/** A Postgres array literal of text, each element quoted and escaped. */
function textArrayParam(values: readonly string[]): string {
  return `{${values.map((value) => `"${value.replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"`).join(",")}}`;
}

/** A set-based pairing wrote one row of each kind per locked subconversation, or the batch fails. */
function assertSetBasedPairing(kind: string, expected: number, written: { projections: number; parents?: number }): void {
  const counts = [Number(written.projections), ...(written.parents === undefined ? [] : [Number(written.parents)])];
  if (counts.some((count) => count !== expected)) {
    throw new Error(`set-based ${kind} preparation wrote ${counts.join("/")} rows for ${expected} subconversations`);
  }
}

/**
 * Task v2: the host's existing task conversations become joint task
 * conversations, mirroring what the thread loop above does for threads. By
 * now the tasks have moved to the canonical channel (move_parent_messages),
 * and the task_conversation_tasks migration trigger has pointed each canonical conversation's
 * parent_channel_id at it. For each such conversation still on the host
 * server without a projection:
 *  - the existing row becomes the host's LOCAL projection (parent = the source
 *    channel, which stays the host's local joint channel; follows, read
 *    cursors and inbox state keyed on it stay valid),
 *  - a new canonical conversation is created on the joint storage server and
 *    `tasks.conversation_channel_id` points at it,
 *  - joint_channels + joint_channel_servers link them; move_thread_messages
 *    then moves the conversation's messages into the canonical row
 *    (conversionThreadMapping's task arm).
 * Re-selection is idempotent (a converted task's conversation is on the
 * storage server). No task conversations exist with task v2 off: a no-op.
 * Returns how many conversations this batch converted.
 */
async function prepareTaskConversationProjections(
  tx: DatabaseExecutor,
  job: ChannelConversionJob,
  canonicalChannelId: string,
  storageNamespaceId: string,
  /** The channel the tasks are in: the canonical channel, or the source in an online move. */
  taskChannelId: string,
  /** An online_prepare_threads batch: only these conversations (locked by its caller), and no ledger entry of its own (the batch records one). */
  batch?: { onlyIds: readonly string[] },
): Promise<number> {
  const result = await tx.execute(sql`
    SELECT
      conversation.id::text AS "oldConversationId",
      conversation.description AS "description",
      conversation.created_at AS "createdAt",
      task.id::text AS "taskId"
    FROM ${tasks} task
    JOIN ${channels} conversation
      ON conversation.id = task.conversation_channel_id
     AND conversation.type = 'task'
     AND conversation.deleted_at IS NULL
    WHERE task.channel_id = ${taskChannelId}
      AND conversation.server_id = ${job.serverId}
      ${batch ? sql`AND conversation.id = ANY(${`{${batch.onlyIds.join(",")}}`}::uuid[])` : sql``}
      AND NOT EXISTS (
        SELECT 1
        FROM ${jointChannelServers} existing_projection
        WHERE existing_projection.local_channel_id = conversation.id
          AND existing_projection.status = 'active'
      )
    ORDER BY conversation.id LIMIT ${CHANNEL_CONVERSION_BATCH_SIZE}
  `);
  const sourceConversations = result.rows as Array<{
    oldConversationId: string;
    description: string | null;
    createdAt: Date | string;
    taskId: string;
  }>;
  if (sourceConversations.length) {
    // Set-based, as prepareCanonicalThreads: the same rows as the former
    // per-conversation loop, in a fixed number of statements.
    const localIds = uuidArrayParam(sourceConversations.map((source) => source.oldConversationId));
    // Detach first: (task_id, parent_channel_id) is unique per live task
    // conversation, and the canonical row below takes the canonical parent.
    await tx.execute(sql`UPDATE ${channels} SET parent_channel_id = ${job.sourceChannelId}::uuid WHERE id = ANY(${localIds}::uuid[])`);
    const written = await tx.execute(sql`
      WITH pair AS MATERIALIZED (
        SELECT source.ord, source.local_id, source.task_id, source.name,
               local_conversation.description,
               -- The former loop copied created_at through a JS Date (milliseconds).
               date_trunc('milliseconds', local_conversation.created_at) AS created_at,
               gen_random_uuid() AS canonical_id,
               gen_random_uuid() AS joint_id
          FROM unnest(
                 ${localIds}::uuid[],
                 ${uuidArrayParam(sourceConversations.map((source) => source.taskId))}::uuid[],
                 ${textArrayParam(sourceConversations.map((source) => taskConversationChannelName(source.taskId)))}::text[]
               ) WITH ORDINALITY AS source(local_id, task_id, name, ord)
          JOIN ${channels} local_conversation ON local_conversation.id = source.local_id
      ),
      canonical AS (
        INSERT INTO ${channels} (id, server_id, name, description, type, task_id, parent_message_id, parent_channel_id, created_at)
        SELECT canonical_id, ${storageNamespaceId}::uuid, name, description, 'task', task_id, NULL, ${canonicalChannelId}::uuid, created_at
          FROM pair ORDER BY ord
        RETURNING id
      ),
      task AS (
        UPDATE ${tasks} task SET conversation_channel_id = pair.canonical_id
          FROM pair WHERE task.id = pair.task_id AND task.conversation_channel_id = pair.local_id
        RETURNING task.id
      ),
      joint AS (
        INSERT INTO ${jointChannels} (id, canonical_channel_id, created_by_server_id, created_by_user_id)
        SELECT pair.joint_id, canonical.id, ${job.serverId}::uuid, ${job.createdByUserId}::uuid
          FROM canonical JOIN pair ON pair.canonical_id = canonical.id
         ORDER BY pair.ord
        RETURNING id
      ),
      projection AS (
        INSERT INTO ${jointChannelServers} (joint_channel_id, server_id, local_channel_id, role, status, joined_by_user_id)
        SELECT joint.id, ${job.serverId}::uuid, pair.local_id, 'host', 'active', ${job.createdByUserId}::uuid
          FROM joint JOIN pair ON pair.joint_id = joint.id
         ORDER BY pair.ord
        RETURNING local_channel_id
      )
      SELECT (SELECT count(*) FROM projection)::int AS projections, (SELECT count(*) FROM task)::int AS tasks
    `);
    const counts = written.rows[0] as { projections: number; tasks: number };
    // The task's re-key is conditional (as before): a task no longer on this
    // conversation keeps its own; only the projections must all be written.
    assertSetBasedPairing("task conversations", sourceConversations.length, { projections: counts.projections });
  }
  if (sourceConversations.length && !batch) await recordConversionPhaseCommit(tx, {
    jobId: job.id, conversionEpoch: job.conversionEpoch, phase: job.phase,
    batchKey: `task_conversations:${sourceConversations[0]!.oldConversationId}`,
    sourceCount: sourceConversations.length, targetCount: sourceConversations.length,
    checksumInput: stableStringify(sourceConversations.map(({ oldConversationId, taskId }) => ({ oldConversationId, taskId }))),
  });
  return sourceConversations.length;
}

export async function moveThreadMessages(
  { tx, job, progress, span }: ConversionPhaseContext) {
  const canonicalChannelId = await requireCanonicalChannelId(tx, job);
  const moved = await moveResources({ tx, job, progress }, "thread", conversionThreadMapping(job.serverId, canonicalChannelId), "verify");
  span?.addEvent("server.channel_conversion.phase.finished", conversionTraceAttrs(job, { outcome: "ok", rowsCopied: moved }));
}

export async function verify(
  { tx, job, progress, span }: ConversionPhaseContext) {
  const canonicalChannelId = await requireCanonicalChannelId(tx, job);
  await verifyConversionResources(tx, sql`
    SELECT ${job.sourceChannelId}::uuid AS channel_id
    UNION SELECT local_id FROM (${conversionThreadMapping(job.serverId, canonicalChannelId)}) threads
  `);

  await advance(tx, job.id, "audience_cutover", {
    progress: { ...progress, verifiedAt: currentDate().toISOString() },
  });
  span?.addEvent("server.channel_conversion.phase.finished", conversionTraceAttrs(job, { outcome: "ok" }));
}

async function readThreadProjectionMap(
  tx: DatabaseExecutor,
  job: ChannelConversionJob,
  /** The channel the parent messages are in (the canonical, or the source in an online move). */
  parentChannelId: string,
): Promise<ConversionThreadProjection[]> {
  const result = await tx.execute(sql`
    SELECT
      projection.local_channel_id::text AS "localThreadId",
      joint_thread.canonical_channel_id::text AS "canonicalThreadId",
      canonical_thread.server_id::text AS "canonicalServerId",
      canonical_thread.parent_message_id::text AS "canonicalParentMessageId",
      projection.joint_channel_id::text AS "jointChannelId",
      joint_thread.created_by_server_id::text AS "jointCreatedByServerId",
      joint_thread.created_by_user_id::text AS "jointCreatedByUserId",
      joint_thread.status::text AS "jointStatus",
      projection.server_id::text AS "projectionServerId",
      projection.role::text AS role,
      projection.status::text AS status,
      projection.joined_by_user_id::text AS "joinedByUserId",
      projection.disconnected_by_user_id::text AS "disconnectedByUserId"
    FROM ${jointChannelServers} projection
    JOIN ${jointChannels} joint_thread
      ON joint_thread.id = projection.joint_channel_id
    JOIN ${channels} canonical_thread
      ON canonical_thread.id = joint_thread.canonical_channel_id
    JOIN ${messages} parent_message
      ON parent_message.id = canonical_thread.parent_message_id
    WHERE projection.server_id = ${job.serverId}
      AND canonical_thread.type = 'thread'
      AND parent_message.channel_id = ${parentChannelId}
    ORDER BY projection.local_channel_id, projection.joint_channel_id
  `);
  return (result.rows as Array<Record<string, unknown>>).map((row) => ({
    localThreadId: String(row.localThreadId),
    canonicalThreadId: String(row.canonicalThreadId),
    canonicalServerId: String(row.canonicalServerId),
    canonicalParentMessageId: String(row.canonicalParentMessageId),
    jointChannelId: String(row.jointChannelId),
    jointCreatedByServerId: String(row.jointCreatedByServerId),
    jointCreatedByUserId: typeof row.jointCreatedByUserId === "string" ? row.jointCreatedByUserId : null,
    jointStatus: String(row.jointStatus),
    projectionServerId: String(row.projectionServerId),
    role: String(row.role),
    status: String(row.status),
    joinedByUserId: typeof row.joinedByUserId === "string" ? row.joinedByUserId : null,
    disconnectedByUserId: typeof row.disconnectedByUserId === "string" ? row.disconnectedByUserId : null,
  }));
}

let onlineMoveStepObserverForTest: ((step: string, ms: number) => void) | null = null;

/** Test seam (the timing measurement): told each step of the online start and how long it took. */
export function setOnlineMoveStepObserverForTest(observer: ((step: string, ms: number) => void) | null): void {
  if (process.env.NODE_ENV !== "test") throw new Error("online move step observers are test-only");
  onlineMoveStepObserverForTest = observer;
}

/** The online start ran out of its whole-transaction budget between two steps (nothing is committed). */
export class OnlineMoveStartBudgetExceededError extends Error {
  readonly code = "online_move_start_budget_exceeded" as const;
  constructor(readonly step: string) {
    super(`online move start ran out of its time budget before ${step}`);
    this.name = "OnlineMoveStartBudgetExceededError";
  }
}

/**
 * The online start's time budget for its whole transaction (writers queue on
 * the exclusive conversion lock it holds for all of it). Before each step it
 * aborts once the budget is spent, and caps that step's statements and lock
 * waits at what is left (statement_timeout, lock_timeout: transaction-local),
 * so the transaction ends within the budget plus one round trip.
 */
export class OnlineMoveStartBudget {
  private readonly deadline: number;
  private readonly startedAt = performance.now();
  private readonly statementCapMs: number;
  constructor(
    private readonly tx: DatabaseExecutor,
    totalMs: number,
    statementCapMs: number,
    private readonly lockCapMs: number,
  ) {
    this.deadline = this.startedAt + (onlineMoveBudgetsLiftedForTest ? LIFTED_BUDGET_MS : totalMs);
    this.statementCapMs = onlineMoveBudgetsLiftedForTest ? LIFTED_BUDGET_MS : statementCapMs;
  }

  /** Milliseconds since the budget began (its transaction's work so far). */
  elapsedMs(): number {
    return performance.now() - this.startedAt;
  }

  /**
   * One step under the budget. Each step is traced with its time
   * (server.channel_conversion.online_move.step), and an abort carries the
   * step it stopped in and the time spent (onlineMoveAbortContext), so a
   * refused start or switch says where its budget went (#wg-rbac:#113).
   */
  async step<T>(step: string, work: () => Promise<T>): Promise<T> {
    const remaining = Math.floor(this.deadline - performance.now());
    if (remaining <= 0) throw tagOnlineMoveAbort(new OnlineMoveStartBudgetExceededError(step), step, this.elapsedMs());
    const startedAt = performance.now();
    try {
      await this.tx.execute(sql`SELECT set_config('statement_timeout', ${`${Math.min(this.statementCapMs, remaining)}ms`}, true),
        set_config('lock_timeout', ${`${Math.min(this.lockCapMs, remaining)}ms`}, true)`);
      return await onlineMoveStep(step, work);
    } catch (error) {
      throw tagOnlineMoveAbort(error, step, this.elapsedMs());
    } finally {
      addTraceEvent("server.channel_conversion.online_move.step", { step, ms: Math.round(performance.now() - startedAt) });
    }
  }
}

const ABORT_CONTEXT = Symbol("onlineMoveAbortContext");

/** The innermost step an error left (a nested step tags it first) and the budget's time spent then. */
function tagOnlineMoveAbort(error: unknown, step: string, elapsedMs: number): unknown {
  if (error && typeof error === "object" && !(ABORT_CONTEXT in error)) {
    Object.defineProperty(error, ABORT_CONTEXT, { value: { step, elapsedMs: Math.round(elapsedMs) }, enumerable: false });
  }
  return error;
}

/** Where an online-move budget's abort stopped: its step and the time spent; null for an error no budget step saw. */
export function onlineMoveAbortContext(error: unknown): { step: string; elapsedMs: number } | null {
  if (!error || typeof error !== "object" || !(ABORT_CONTEXT in error)) return null;
  return (error as { [ABORT_CONTEXT]: { step: string; elapsedMs: number } })[ABORT_CONTEXT];
}

const LIFTED_BUDGET_MS = 600_000;
let onlineMoveBudgetsLiftedForTest = false;
/**
 * Test seam (the scaling measurement): every OnlineMoveStartBudget (the
 * start's, the switch's, the cancel's final transaction's) and its statement
 * cap become ten minutes, so a size past the real budgets can be timed to its
 * end. Lock waits keep their caps.
 */
export function setOnlineMoveBudgetsLiftedForTest(lifted: boolean): void {
  if (process.env.NODE_ENV !== "test") throw new Error("online move budget seams are test-only");
  onlineMoveBudgetsLiftedForTest = lifted;
}

/** A statement cap as the seam leaves it (lifted: ten minutes). */
export function onlineMoveStatementCapMs(capMs: number): number {
  return onlineMoveBudgetsLiftedForTest ? LIFTED_BUDGET_MS : capMs;
}

/** Runs one step of the online start; times it only while the test seam is set. */
async function onlineMoveStep<T>(step: string, work: () => Promise<T>): Promise<T> {
  if (!onlineMoveStepObserverForTest) return work();
  const startedAt = performance.now();
  try {
    return await work();
  } finally {
    onlineMoveStepObserverForTest?.(step, performance.now() - startedAt);
  }
}

/**
 * The online move: the start's preparation, inline in the
 * start's transaction (which holds the conversion lock exclusively and the
 * source row FOR UPDATE): today's prepare (canonical channel, joint rows,
 * host projection) and prepare_tasks phases with their ledger entries, and the
 * task-number high-water carried to the canonical channel. It does nothing per
 * thread or task conversation: their pairs are made afterwards, in batches,
 * by online_prepare_threads (prepareOnlineMoveThreadsBatch). The job ends in
 * phase `online_prepare_threads`, a routed phase: from this commit on
 * onlineMoveCanonicalForRoot routes the source's new root messages to the
 * canonical channel. Its ledger entry (phase online_prepare_threads, batch
 * "prepared") records what was prepared.
 */
export async function prepareOnlineMove(
  tx: DatabaseExecutor,
  jobId: string,
  budget: OnlineMoveStartBudget,
  options: { startedAt?: number } = {},
): Promise<ChannelConversionJob> {
  const onlineMoveStep = <T>(step: string, work: () => Promise<T>) => budget.step(step, work);
  const reload = async () => {
    const [current] = await tx.select().from(channelConversionJobs).where(eq(channelConversionJobs.id, jobId)).limit(1);
    if (!current) throw new Error("conversion job missing while preparing an online move");
    return current;
  };
  let current = await reload();
  if (current.phase !== "prepare") throw new Error(`online move prepares from phase prepare, not ${current.phase}`);
  await onlineMoveStep("prepare", () => prepare({ tx, job: current, progress: parseConversionProgress(current.progress) }));
  current = await reload();
  await onlineMoveStep("prepare_tasks", async () => {
    while (current.phase === "prepare_tasks") {
      await prepareTasks({ tx, job: current, progress: parseConversionProgress(current.progress) });
      current = await reload();
    }
  });
  if (current.phase !== "move_parent_messages") throw new Error(`online move expected move_parent_messages after prepare_tasks, not ${current.phase}`);
  const canonicalChannelId = await requireCanonicalChannelId(tx, current);
  // The canonical channel numbers the tasks created during the move: past
  // every number the source handed out (RFC 078: never reused).
  await onlineMoveStep("high_water", () => carryTaskNumberHighWater(tx, current.sourceChannelId, canonicalChannelId));

  // The start's own time so far (its caller's clock, from its first read of
  // the source), recorded for the staging calibration of the online cap.
  const onlineStartMs = Math.round(performance.now() - (options.startedAt ?? performance.now()));
  const progress = parseConversionProgress(current.progress);
  const preparedAt = currentDate();
  await recordConversionPhaseCommit(tx, {
    jobId: current.id, conversionEpoch: current.conversionEpoch, phase: "online_prepare_threads", batchKey: "prepared",
    sourceCount: 0,
    targetCount: 0,
    checksumInput: stableStringify({
      canonicalChannelId,
      jointChannelId: current.jointChannelId,
      taskRowsAffected: progress.taskRowsAffected ?? 0,
      threadTaskRowsAffected: progress.threadTaskRowsAffected ?? 0,
    }),
  });
  const [prepared] = await tx.update(channelConversionJobs).set({
    phase: "online_prepare_threads",
    state: stateForLegacyPhase("online_prepare_threads"),
    status: "running",
    progress: {
      ...progress,
      threadsPrepared: 0,
      onlineMovePreparedAt: preparedAt.toISOString(),
      ...(options.startedAt === undefined ? {} : { onlineStartMs }),
    },
    updatedAt: preparedAt,
  }).where(eq(channelConversionJobs.id, current.id)).returning();
  if (!prepared) throw new Error("conversion job missing while preparing an online move");
  return prepared;
}

/** The most subconversations one online_prepare_threads batch pairs. */
export const ONLINE_PREPARE_THREADS_BATCH_SIZE = CHANNEL_CONVERSION_BATCH_SIZE;

/**
 * The next live subconversations of an online move's source that have no
 * pair yet: the host's threads whose parent message is in the source and the
 * host's task conversations whose task is in the source (the scopes
 * prepareCanonicalThreads and prepareTaskConversationProjections pair), with
 * no active projection, in id order, at most `limit`, locked FOR UPDATE in
 * that order. Selected by "no projection yet", never by a cursor: a thread
 * created during the move (createOnlineMoveThreadInTransaction) has its pair
 * already, and one whose id sorts before an earlier batch's is still found.
 *
 * FOR UPDATE, not FOR NO KEY UPDATE: a writer to a thread resolves its route
 * under the thread row FOR KEY SHARE (lockAndResolveMessageStorage) and its
 * insert's foreign key takes the same lock, so this lock is what makes a
 * reply land either before the batch (the local thread, moved later) or after
 * it (the canonical thread), never across it. The source row is taken FOR KEY
 * SHARE first, as writers and thread creators take it (parent before thread);
 * read-state resolution takes a thread FOR KEY SHARE and then its parent FOR
 * KEY SHARE, which never waits on this batch's KEY SHARE (no cycle).
 */
async function lockUnpreparedSubConversations(
  tx: DatabaseExecutor,
  job: Pick<ChannelConversionJob, "serverId" | "sourceChannelId">,
  limit: number,
): Promise<Array<{ id: string; kind: "thread" | "task" }>> {
  await tx.select({ id: channels.id }).from(channels).where(eq(channels.id, job.sourceChannelId)).for("key share");
  // SKIP LOCKED (Tenny be50147f): a thread a reply holds right now is left for
  // the next batch (it still has no projection, so it is selected again, and
  // the exhaustive check below keeps the phase from ending without it); the
  // rest of the batch is paired at once instead of waiting out the lock.
  const result = await tx.execute(sql`${unpairedSubConversationsByParentSql(job, limit)} FOR UPDATE OF sub SKIP LOCKED`);
  return (result.rows as Array<{ id: string; kind: string }>).map((row) => ({ id: row.id, kind: row.kind === "task" ? "task" : "thread" }));
}

/**
 * A batch's selection (Ray 9f19f946): the source's subconversations through
 * their own `parent_channel_id` (the parent_channel_id index with server_id),
 * so its cost is this channel's subconversations, not the server's threads.
 * On production every live thread with a parent message has parent_channel_id
 * = that message's channel and every live task conversation = its task's
 * channel (0 mismatches over ~1.07M and 31,773); conversion re-keys only the
 * canonical copy. The exhaustive scope (unpreparedSubConversationsSql) stays
 * the reference: the phase ends only when it finds nothing either, and a row
 * it finds that this one misses fails the batch.
 */
function unpairedSubConversationsByParentSql(job: Pick<ChannelConversionJob, "serverId" | "sourceChannelId">, limit: number): SQL {
  return sql`
    SELECT sub.id::text AS id, sub.type::text AS kind
      FROM ${channels} sub
     WHERE sub.parent_channel_id = ${job.sourceChannelId}
       AND sub.type IN ('thread', 'task')
       AND sub.deleted_at IS NULL
       AND sub.server_id = ${job.serverId}
       AND NOT EXISTS (
         SELECT 1 FROM ${jointChannelServers} existing_projection
          WHERE existing_projection.local_channel_id = sub.id
            AND existing_projection.status = 'active')
     ORDER BY sub.id
     LIMIT ${limit}`;
}

/** The exhaustive scope: threads by their parent message, task conversations by their task (the start's scope, and the pairing statements' predicates). */
function unpreparedSubConversationsSql(job: Pick<ChannelConversionJob, "serverId" | "sourceChannelId">, limit: number): SQL {
  return sql`
    SELECT sub.id::text AS id, sub.type::text AS kind
      FROM ${channels} sub
     WHERE sub.id IN (
       SELECT thread_channel.id
         FROM ${messages} parent_message
         JOIN ${channels} thread_channel
           ON thread_channel.parent_message_id = parent_message.id
          AND thread_channel.type = 'thread'
          AND thread_channel.deleted_at IS NULL
          AND thread_channel.server_id = ${job.serverId}
        WHERE parent_message.channel_id = ${job.sourceChannelId}
       UNION ALL
       SELECT conversation.id
         FROM ${tasks} task
         JOIN ${channels} conversation
           ON conversation.id = task.conversation_channel_id
          AND conversation.type = 'task'
          AND conversation.deleted_at IS NULL
          AND conversation.server_id = ${job.serverId}
        WHERE task.channel_id = ${job.sourceChannelId}
     )
       AND sub.deleted_at IS NULL
       AND NOT EXISTS (
         SELECT 1 FROM ${jointChannelServers} existing_projection
          WHERE existing_projection.local_channel_id = sub.id
            AND existing_projection.status = 'active')
     ORDER BY sub.id
     LIMIT ${limit}`;
}

/**
 * Whether the phase may end: the exhaustive scope finds no unpaired
 * subconversation. One it finds that the fast selection cannot see (a
 * subconversation whose parent_channel_id is not the source) fails the batch
 * rather than ending the phase without it.
 */
async function noUnpairedSubConversationsLeft(tx: DatabaseExecutor, job: Pick<ChannelConversionJob, "serverId" | "sourceChannelId">): Promise<boolean> {
  const left = (await tx.execute(unpreparedSubConversationsSql(job, 1))).rows as Array<{ id: string }>;
  if (left.length === 0) return true;
  const visible = (await tx.execute(sql`SELECT 1 FROM ${channels} WHERE id = ${left[0]!.id} AND parent_channel_id = ${job.sourceChannelId}`)).rows.length > 0;
  if (!visible) {
    throw new Error(`online_prepare_threads: subconversation ${left[0]!.id} is in the source's scope but its parent_channel_id is not the source`);
  }
  return false;
}

export type OnlineThreadsBatchResult =
  /**
   * These subconversations were paired (maybe fewer than locked: one paired
   * meanwhile is skipped). `noneLeft`: a short batch looked again after its
   * pairs and found none left without a pair (the caller moves the job on
   * to online_move in this same commit).
   */
  | { kind: "prepared"; locked: number; threads: number; taskConversations: number; lastId: string; noneLeft: boolean }
  /** None left without a pair: the caller moves the job on to online_move. */
  | { kind: "none_left" }
  /** Every unpaired subconversation is held by a writer right now (SKIP LOCKED): the next batch. */
  | { kind: "all_held" };

/**
 * One online_prepare_threads batch, in the caller's transaction (the mover's
 * batch: the conversion lock shared, the job row FOR UPDATE): the next
 * unpaired subconversations locked (lockUnpreparedSubConversations), then
 * today's preparation for just those ids: for each thread its canonical copy,
 * the parent's thread_id, the joint record and the host's local projection;
 * for each task conversation the same with the task re-keyed. A thread's
 * projection row commits in the same transaction as its route switch (Ray's
 * invariant: no reader sees a canonical reply without its mapping). One
 * ledger entry per batch, keyed by how many were paired before it.
 */
export async function prepareOnlineMoveThreadsBatch(
  tx: DatabaseExecutor,
  job: ChannelConversionJob,
  threadsPreparedBefore: number,
  limit: number = ONLINE_PREPARE_THREADS_BATCH_SIZE,
): Promise<OnlineThreadsBatchResult> {
  const canonicalChannelId = await requireCanonicalChannelId(tx, job);
  const locked = await lockUnpreparedSubConversations(tx, job, limit);
  if (locked.length === 0) {
    // Nothing selectable now: either every subconversation is paired, or the
    // rest are held by writers (SKIP LOCKED) and the next batch takes them.
    return await noUnpairedSubConversationsLeft(tx, job) ? { kind: "none_left" } : { kind: "all_held" };
  }
  const storageNamespaceId = await requireStorageNamespaceId(tx, canonicalChannelId);
  const threadIds = locked.filter((row) => row.kind === "thread").map((row) => row.id);
  const taskConversationIds = locked.filter((row) => row.kind === "task").map((row) => row.id);
  const threads = threadIds.length
    ? await prepareCanonicalThreads(tx, job, job.sourceChannelId, storageNamespaceId, threadIds)
    : [];
  const taskConversations = taskConversationIds.length
    ? await prepareTaskConversationProjections(tx, job, canonicalChannelId, storageNamespaceId, job.sourceChannelId, { onlyIds: taskConversationIds })
    : 0;
  const paired = threads.length + taskConversations;
  await recordConversionPhaseCommit(tx, {
    jobId: job.id, conversionEpoch: job.conversionEpoch, phase: "online_prepare_threads",
    batchKey: `threads:${threadsPreparedBefore}`,
    sourceCount: locked.length, targetCount: paired,
    checksumInput: stableStringify({ locked: locked.map((row) => row.id), threads: threads.map((row) => row.oldThreadId), taskConversations }),
  });
  // Locked rows of which none could be paired: the selection and the pairing
  // statements disagree. Never `busy` (the lane would retry forever, no
  // attempt counted, no alert; Tenny be50147f): the attempt fails, and the
  // task's attempts and its exhaustion (#16199) take over.
  if (paired === 0) {
    throw new Error(`online_prepare_threads: locked subconversations none of which could be paired: ${locked.map((row) => row.id).join(",")}`);
  }
  const noneLeft = locked.length < limit && await noUnpairedSubConversationsLeft(tx, job);
  return { kind: "prepared", locked: locked.length, threads: threads.length, taskConversations, lastId: locked.at(-1)!.id, noneLeft };
}
