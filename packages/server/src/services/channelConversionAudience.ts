import { lockJointHumanMembershipChannel, prepareJointHumanMembershipMirror } from "./jointHumanMembershipMirror";
import { currentDate } from "@botiverse/raft-shared";
import { and, eq, inArray, isNull, sql, type SQL } from "drizzle-orm";
import { type AnyPgTable } from "drizzle-orm/pg-core";
import { createHash } from "node:crypto";
import type { Server as SocketServer } from "socket.io";
import { getDb, type DatabaseExecutor } from "../db/index";
import {
  activitySyncChanges,
  activitySyncRows,
  activitySyncScopes,
  agentChannelReadCursors,
  channelAgents,
  channelConversionJobs,
  channelExternalInvites,
  channelHumans,
  channels,
  inboxNotificationFacts,
  inboxSuppressionStates,
  inboxTargetMuteStates,
  jointChannelServers,
  notificationOutbox,
  serverMembers,
  threadFollows,
  userChannelDisplayPrefs,
  userChannelInboxStates,
  userChannelNotificationPrefs,
  userChannelReadCursors
} from "../db/schema";
import {
  requireActionCardReconfirmationAfterCutover
} from "./actionCardConversionService";
import {
  conversionScopeIds,
  parseConversionProgress,
  type ConversionAudienceResult,
  type ConversionCleanupCounter,
  type ConversionCleanupLedger
} from "./channelConversionContracts";
import {
  recordConversionPhaseCommit,
  releaseChannelConversionFence,
  withChannelConversionResourceLock
} from "./channelConversionFenceService";
import { advance, conversionTraceAttrs, persistResourceBatchProgress, requireCanonicalChannelId, stableStringify, type ChannelConversionJob } from "./channelConversionPhaseContext";
import { CHANNEL_CONVERSION_BATCH_SIZE, conversionThreadMapping } from "./channelConversionResources";
import { clearSuppressionForReceivers } from "./inboxSuppressionWriters";

import type { ConversionPhaseContext } from "./channelConversionPhaseContext";
type AudienceCleanupMutation =
  | "legacy_public_acl_leak"
  | "follow_resurrection"
  | "pin_sidebar_residue"
  | "unread_inbox_activity_residue"
  | "pending_push_socket_leak"
  | "rejoin_restores_old_state"
  | "activity_change_only_principal_discovery"
  | "cleanup_non_idempotent";

let audienceCleanupMutationForTest: AudienceCleanupMutation | null = null;

export function setAudienceCleanupMutationForTest(mutation: AudienceCleanupMutation | null): void {
  if (process.env.NODE_ENV !== "test") throw new Error("audience cleanup hooks are test-only");
  audienceCleanupMutationForTest = mutation;
}


export type ChannelConversionAudienceCutover = {
  serverId: string;
  sourceChannelId: string;
  conversionEpoch: string;
  scopeChannelIds: string[];
  lostUserIds: string[];
  lostAgentIds: string[];
};

function audienceCutoverFromJob(job: ChannelConversionJob): ChannelConversionAudienceCutover {
  const progress = parseConversionProgress(job.progress);
  const audience = progress.audienceCutover;
  const threadIds = Array.isArray(audience?.threadIds)
    ? audience?.threadIds.filter((id): id is string => typeof id === "string")
    : [];
  return {
    serverId: job.serverId,
    sourceChannelId: job.sourceChannelId,
    conversionEpoch: job.conversionEpoch,
    scopeChannelIds: [...conversionScopeIds({ serverId: job.serverId, sourceChannelId: job.sourceChannelId, canonicalChannelId: job.canonicalChannelId }), ...threadIds],
    lostUserIds: Array.isArray(audience?.lostUserIds)
      ? audience?.lostUserIds.filter((id): id is string => typeof id === "string")
      : [],
    lostAgentIds: Array.isArray(audience?.lostAgentIds)
      ? audience?.lostAgentIds.filter((id): id is string => typeof id === "string")
      : [],
  };
}

/**
 * The audience a conversion cut off, for evicting its sockets. After a gated
 * online switch the job records no threads yet (threadIdsDeferred, until its
 * first cleanup batch): they are read here, unlocked, after the commit
 * (Tenny, #wg-rbac:#114 d7dab2be). A failed read still evicts the channel's
 * own rooms; the threads' rooms are then left to the first cleanup batch's
 * eviction, never skipped.
 */
export async function getChannelConversionAudienceCutover(jobId: string): Promise<ChannelConversionAudienceCutover | null> {
  const [job] = await getDb().select().from(channelConversionJobs).where(eq(channelConversionJobs.id, jobId));
  if (!job) return null;
  const progress = parseConversionProgress(job.progress);
  if (!progress.audienceCutoverAt) return null;
  const cutover = audienceCutoverFromJob(job);
  if (!progress.audienceCutover?.threadIdsDeferred || !job.canonicalChannelId) return cutover;
  try {
    const threadIds = await conversionScopeThreadIds(getDb(), job, job.canonicalChannelId);
    return { ...cutover, scopeChannelIds: [...new Set([...cutover.scopeChannelIds, ...threadIds])] };
  } catch (error) {
    console.warn("[ChannelConversion] reading the scope's threads for eviction failed; evicting the channel's rooms only", { jobId, error });
    return cutover;
  }
}

/** Remove lost principals from every request-facing room before the route
 * emits its post-cutover channel update. Persisted ACL checks protect future
 * reconnects; this closes the already-connected socket window.
 */
export function applyChannelConversionAudienceRealtimeCutover(
  io: Pick<SocketServer, "in"> | undefined,
  cutover: ChannelConversionAudienceCutover | null,
): void {
  if (!io || !cutover || audienceCleanupMutationForTest === "pending_push_socket_leak") return;
  for (const userId of cutover.lostUserIds) {
    for (const channelId of cutover.scopeChannelIds) {
      // A user room is globally identity-scoped. Adding `server:*` here would
      // be a Socket.IO room UNION, not an intersection, and could evict every
      // socket in the server. Restrict the operator to the lost principal.
      io.in(`user:${userId}`).socketsLeave(`channel:${channelId}`);
    }
  }
  for (const agentId of cutover.lostAgentIds) {
    for (const channelId of cutover.scopeChannelIds) {
      io.in(`agent:${agentId}`).socketsLeave(`channel:${channelId}`);
    }
  }
}

/** The conversion scope's threads and task conversations (local and canonical faces), without the source and its canonical channel. */
export async function conversionScopeThreadIds(
  executor: DatabaseExecutor,
  job: ChannelConversionJob,
  canonicalChannelId: string,
): Promise<string[]> {
  return (await conversionScopeChannelIds(executor, job, canonicalChannelId)).filter((id) => id !== job.sourceChannelId && id !== canonicalChannelId);
}

async function conversionScopeChannelIds(
  tx: DatabaseExecutor,
  job: ChannelConversionJob,
  canonicalChannelId: string,
): Promise<string[]> {
  const result = await tx.execute(sql`
    WITH threads AS (${conversionThreadMapping(job.serverId, canonicalChannelId)})
    SELECT id::text FROM (
      SELECT ${job.sourceChannelId}::uuid AS id UNION SELECT ${canonicalChannelId}::uuid
      UNION SELECT local_id FROM threads UNION SELECT canonical_id FROM threads
    ) scope ORDER BY id
  `);
  return (result.rows as Array<{ id?: unknown }>).flatMap((row) => typeof row.id === "string" ? [row.id] : []);
}

function audienceChecksum(value: unknown): string {
  return createHash("sha256").update(stableStringify(value)).digest("hex");
}

export async function audienceCutover(
  { tx, job, progress, span }: ConversionPhaseContext,
  options: { applyMutations?: boolean; advanceJob?: boolean; discoverResidue?: boolean; setJointType?: boolean; deferThreads?: boolean } = {},
): Promise<ConversionAudienceResult> {
  const applyMutations = options.applyMutations !== false;
  const canonicalChannelId = await requireCanonicalChannelId(tx, job);
  const [source] = await tx.select({ type: channels.type }).from(channels).where(eq(channels.id, job.sourceChannelId)).limit(1);
  if (!source || (source.type !== "channel" && source.type !== "private" && source.type !== "joint")) {
    throw new Error("source channel missing during audience cutover");
  }

  const oldHumans = await tx.select({ userId: channelHumans.userId })
    .from(channelHumans).where(eq(channelHumans.channelId, job.sourceChannelId));
  const oldAgents = await tx.select({ agentId: channelAgents.agentId })
    .from(channelAgents).where(eq(channelAgents.channelId, job.sourceChannelId));
  // Public channels previously used an implicit server-wide read shortcut. A
  // converted Joint has only its explicit channel_humans/channel_agents ACL,
  // exactly like a newly-created Joint; the old public shortcut is not copied.
  if (applyMutations && source.type === "channel" && audienceCleanupMutationForTest === "legacy_public_acl_leak") {
    const publicUsers = (await tx.select({ userId: serverMembers.userId }).from(serverMembers).where(eq(serverMembers.serverId, job.serverId))).map((row) => row.userId);
    const publicAgents = (await tx.execute(sql`SELECT id::text AS id FROM agents WHERE server_id = ${job.serverId} AND deleted_at IS NULL ORDER BY id`)).rows.flatMap((row) => typeof (row as { id?: unknown }).id === "string" ? [(row as { id: string }).id] : []);
    // read-position: test-only mutation (audienceCleanupMutationForTest)
    await tx.insert(channelHumans).values(publicUsers.map((userId) => ({ channelId: job.sourceChannelId, userId }))).onConflictDoNothing();
    // read-position: test-only mutation (audienceCleanupMutationForTest)
    await tx.insert(channelAgents).values(publicAgents.map((agentId) => ({ channelId: job.sourceChannelId, agentId }))).onConflictDoNothing();
  }
  if (applyMutations && (source.type === "private" || source.type === "channel")) {
    await tx.delete(channelHumans).where(and(
      eq(channelHumans.channelId, job.sourceChannelId),
      sql`NOT EXISTS (SELECT 1 FROM ${serverMembers} member WHERE member.server_id = ${job.serverId} AND member.user_id = ${channelHumans.userId})`,
    ));
    await tx.delete(channelAgents).where(and(
      eq(channelAgents.channelId, job.sourceChannelId),
      sql`NOT EXISTS (SELECT 1 FROM agents member WHERE member.id = ${channelAgents.agentId} AND member.server_id = ${job.serverId} AND member.deleted_at IS NULL)`,
    ));
  }

  const finalUsers = await tx.select({ userId: channelHumans.userId }).from(channelHumans)
    .where(eq(channelHumans.channelId, job.sourceChannelId));
  const finalAgents = await tx.select({ agentId: channelAgents.agentId }).from(channelAgents)
    .where(eq(channelAgents.channelId, job.sourceChannelId));
  const finalUserSet = new Set(finalUsers.map((row) => row.userId));
  const finalAgentSet = new Set(finalAgents.map((row) => row.agentId));
  // The gated online switch (deferThreads) records only the channel-level
  // audience: its first cleanup batch reads the threads (O(threads), not in
  // the switch's transaction).
  const threadIds = options.deferThreads ? [] : await conversionScopeThreadIds(tx, job, canonicalChannelId);
  const scopeIds = [job.sourceChannelId, canonicalChannelId, ...threadIds];
  // The 13-table residue discovery: here for the fenced path; the online
  // switch leaves it to its first cleanup batch (discoverResidue: false).
  const residuePrincipals = options.discoverResidue === false
    ? { userIds: [], agentIds: [] }
    : await discoverConversionResiduePrincipals(tx, job, scopeIds);
  const serverMemberState = job.sourceChannelType === "channel"
    ? await tx.select({ userId: serverMembers.userId }).from(serverMembers).where(eq(serverMembers.serverId, job.serverId))
    : [];
  const formerPublicUsers = job.sourceChannelType === "channel"
    ? serverMemberState.map(row => row.userId) : [];
  const formerPublicAgents = job.sourceChannelType === "channel"
    ? (await tx.execute(sql`SELECT id::text AS id FROM agents WHERE server_id = ${job.serverId} AND deleted_at IS NULL`)).rows.map(row => String(row.id)) : [];
  const lostUserIds = [...new Set([...formerPublicUsers, ...oldHumans.map((row) => row.userId), ...residuePrincipals.userIds])].filter((id) => !finalUserSet.has(id)).sort();
  const lostAgentIds = [...new Set([...formerPublicAgents, ...oldAgents.map((row) => row.agentId), ...residuePrincipals.agentIds])].filter((id) => !finalAgentSet.has(id)).sort();
  const result: ConversionAudienceResult = {
    threadIds,
    retainedUserIds: [...finalUserSet].sort(),
    lostUserIds,
    retainedAgentIds: [...finalAgentSet].sort(),
    lostAgentIds,
    sourceType: job.sourceChannelType,
    ...(options.deferThreads ? { threadIdsDeferred: true } : {}),
  };
  const ledger = {
    epoch: job.conversionEpoch,
    sourceType: result.sourceType,
    scopeCount: threadIds.length + 2,
    retainedUserCount: result.retainedUserIds.length,
    lostUserCount: result.lostUserIds.length,
    retainedAgentCount: result.retainedAgentIds.length,
    lostAgentCount: result.lostAgentIds.length,
    checksum: audienceChecksum(result),
  };
  if (applyMutations && options.setJointType !== false) await tx.update(channels).set({
    type: "joint",
    guestVisible: false,
  }).where(eq(channels.id, job.sourceChannelId));
  if (options.advanceJob !== false) {
    await advance(tx, job.id, "residual_cleanup", {
      progress: {
        ...progress,
        audienceCutoverAt: currentDate().toISOString(),
        audienceCutover: result,
        audienceCutoverLedger: ledger,
      },
    });
  }
  span?.addEvent("server.channel_conversion.phase.finished", conversionTraceAttrs(job, { outcome: "ok", rowsCopied: result.retainedUserIds.length }));
  return result;
}

/**
 * Everyone (people and agents) who still has personal state in the
 * conversion's scope: inbox facts, follows, inbox states, cursors, prefs,
 * suppressions, mutes, the push outbox, activity rows and changes, agent read
 * cursors, and (people) the scope pinned or ordered in their sidebar. The
 * cleanup's discovery of whom to clean beyond the source's former audience.
 */
export async function discoverConversionResiduePrincipals(
  tx: DatabaseExecutor,
  job: Pick<ChannelConversionJob, "serverId">,
  scopeIds: readonly string[],
): Promise<{ userIds: string[]; agentIds: string[] }> {
  // One probe per scope id. A single IN/ANY list over the whole scope lets the
  // planner sum per-channel estimates (a busy channel's 720 ids came to ~945k
  // estimated vs 16k real inbox_notification_facts rows) and pick a full seq
  // scan of the table. LATERAL + OFFSET 0 keeps the per-id index lookup.
  const residueBranch = (columns: SQL, table: AnyPgTable, match: SQL) => sql`
    SELECT DISTINCT hit.id, hit.type
      FROM unnest(${sql.param([...scopeIds])}::uuid[]) AS scope(id)
     CROSS JOIN LATERAL (SELECT ${columns} FROM ${table} WHERE ${match} OFFSET 0) hit`;
  const residue = await tx.execute(sql.join([
    residueBranch(sql`receiver_id::text AS id, receiver_type::text AS type`, inboxNotificationFacts, sql`source_channel_id = scope.id`),
    residueBranch(sql`follower_id::text AS id, follower_type::text AS type`, threadFollows, sql`thread_channel_id = scope.id`),
    residueBranch(sql`user_id::text AS id, 'user'::text AS type`, userChannelInboxStates, sql`channel_id = scope.id`),
    residueBranch(sql`user_id::text AS id, 'user'::text AS type`, userChannelReadCursors, sql`channel_id = scope.id`),
    residueBranch(sql`user_id::text AS id, 'user'::text AS type`, userChannelDisplayPrefs, sql`channel_id = scope.id`),
    residueBranch(sql`user_id::text AS id, 'user'::text AS type`, userChannelNotificationPrefs, sql`channel_id = scope.id`),
    residueBranch(sql`receiver_id::text AS id, receiver_type::text AS type`, inboxSuppressionStates, sql`target_channel_id = scope.id`),
    residueBranch(sql`receiver_id::text AS id, receiver_type::text AS type`, inboxSuppressionStates, sql`source_channel_id = scope.id`),
    residueBranch(sql`receiver_id::text AS id, receiver_type::text AS type`, inboxTargetMuteStates, sql`source_channel_id = scope.id`),
    residueBranch(sql`receiver_id::text AS id, receiver_type::text AS type`, notificationOutbox, sql`source_channel_id = scope.id`),
    residueBranch(sql`principal_id::text AS id, 'user'::text AS type`, activitySyncRows, sql`server_id = ${job.serverId}::uuid AND row_id = scope.id`),
    residueBranch(sql`principal_id::text AS id, 'user'::text AS type`, activitySyncChanges, sql`server_id = ${job.serverId}::uuid AND row_id = scope.id AND ${audienceCleanupMutationForTest !== "activity_change_only_principal_discovery"}`),
    residueBranch(sql`agent_id::text AS id, 'agent'::text AS type`, agentChannelReadCursors, sql`channel_id = scope.id`),
  ], sql` UNION `));
  const residueUsers = (residue.rows as Array<{ id?: unknown; type?: unknown }>)
    .filter((row) => row.type === "user" && typeof row.id === "string")
    .map((row) => row.id as string);
  const residueAgents = (residue.rows as Array<{ id?: unknown; type?: unknown }>)
    .filter((row) => row.type === "agent" && typeof row.id === "string")
    .map((row) => row.id as string);
  const serverMemberState = await tx.select({
    userId: serverMembers.userId,
    channelOrder: serverMembers.sidebarChannelOrder,
    pinnedRefs: serverMembers.pinnedRefs,
    pinnedChannelIds: serverMembers.pinnedChannelIds,
    pinnedOrder: serverMembers.pinnedOrder,
  }).from(serverMembers).where(eq(serverMembers.serverId, job.serverId));
  const scope = new Set(scopeIds);
  const pinnedResidueUsers = serverMemberState.filter((member) =>
    (Array.isArray(member.channelOrder) && member.channelOrder.some((id) => scope.has(id)))
    || (Array.isArray(member.pinnedRefs) && member.pinnedRefs.some((ref) => ref.kind === "channel" && scope.has(ref.id)))
    || (Array.isArray(member.pinnedChannelIds) && member.pinnedChannelIds.some((id) => scope.has(id)))
    || (Array.isArray(member.pinnedOrder) && member.pinnedOrder.some((id) => scope.has(id)))
  ).map((member) => member.userId);
  return { userIds: [...new Set([...residueUsers, ...pinnedResidueUsers])].sort(), agentIds: [...new Set(residueAgents)].sort() };
}

function boundedCleanupRows(table: AnyPgTable, condition: SQL | undefined) {
  return sql`${table}.ctid IN (SELECT ctid FROM ${table} WHERE ${condition ?? sql`true`} LIMIT ${CHANNEL_CONVERSION_BATCH_SIZE})`;
}

export async function residualCleanup(
  { tx, job, progress, span }: ConversionPhaseContext,
  options: {
    advanceJob?: boolean;
    applyMutations?: boolean;
    /** Told this batch's outcome: whether a family filled its batch (another batch is needed) and how many rows it removed. */
    report?: (batch: { hasMore: boolean; rows: number }) => void;
    /**
     * Server member rows (pins, sidebar order) another transaction holds are
     * skipped, never waited on, and left for the next batch (hasMore). For a
     * caller holding a joint's membership lock (J): a server removal takes
     * its member row before J, so waiting for it here would close a cycle.
     */
    skipLockedMembers?: boolean;
  } = {},
): Promise<ConversionCleanupLedger> {
  const applyMutations = options.applyMutations !== false;
  const canonicalChannelId = await requireCanonicalChannelId(tx, job);
  const audience = progress.audienceCutover;
  const scopeIds = [job.sourceChannelId, canonicalChannelId, ...(Array.isArray(audience?.threadIds) ? audience?.threadIds : [])];
  const lostUserIds = Array.isArray(audience?.lostUserIds) ? audience?.lostUserIds : [];
  const lostAgentIds = Array.isArray(audience?.lostAgentIds) ? audience?.lostAgentIds : [];
  const now = currentDate();
  let followRows = 0;
  let pinRows = 0;
  let inboxRows = 0;
  let readCursorRows = 0;
  let displayPrefRows = 0;
  let notificationFactRows = 0;
  let suppressionRows = 0;
  let muteRows = 0;
  let activityRowRows = 0;
  let activityChangeRows = 0;
  let activityScopeRows = 0;
  let pushRows = 0;
  let agentFollowRows = 0;
  let agentNotificationFactRows = 0;
  let agentReadCursorRows = 0;
  let membersSkipped = false;

  if (applyMutations && lostUserIds.length > 0 && audienceCleanupMutationForTest !== "follow_resurrection") {
    // An explicit thread notification level goes with the follow (NULL: derived from it again).
    const updated = await tx.update(threadFollows).set({ unfollowedAt: now, doneAt: null, notificationLevel: null }).where(boundedCleanupRows(threadFollows, and(
      eq(threadFollows.followerType, "user"),
      inArray(threadFollows.followerId, lostUserIds),
      inArray(threadFollows.threadChannelId, scopeIds),
      isNull(threadFollows.unfollowedAt),
    ))).returning({ threadChannelId: threadFollows.threadChannelId });
    followRows = updated.length;
  }

  // What can still show the channel goes first (follows above, the push
  // outbox, inbox facts and states, activity); pins, cursors and prefs after:
  // a cleanup that runs in batches after the switch (online_switched) ends
  // what a cut off person could still be shown soonest.
  if (applyMutations && lostUserIds.length > 0 && audienceCleanupMutationForTest !== "pending_push_socket_leak") {
    const push = await tx.update(notificationOutbox).set({ status: "revoked", processedAt: now, updatedAt: now, lastError: "channel_conversion_audience_cutover" }).where(boundedCleanupRows(notificationOutbox, and(eq(notificationOutbox.receiverType, "user"), inArray(notificationOutbox.receiverId, lostUserIds), inArray(notificationOutbox.sourceChannelId, scopeIds), inArray(notificationOutbox.status, ["pending", "processing"])))).returning({ id: notificationOutbox.id });
    pushRows = push.length;
  }

  if (applyMutations && lostUserIds.length > 0 && audienceCleanupMutationForTest !== "unread_inbox_activity_residue") {
    notificationFactRows = (await tx.delete(inboxNotificationFacts).where(boundedCleanupRows(inboxNotificationFacts, and(eq(inboxNotificationFacts.receiverType, "user"), inArray(inboxNotificationFacts.receiverId, lostUserIds), inArray(inboxNotificationFacts.sourceChannelId, scopeIds)))).returning({ id: inboxNotificationFacts.id })).length;
    // A suppression can be keyed by a canonical target while retaining the
    // converted source in `source_channel_id` (or vice versa for a projected
    // thread). Discovery intentionally considers both identities; cleanup
    // must use the same scope predicate or a stale suppression can recreate a
    // lost user's notification state on retry/rejoin.
    suppressionRows = await clearSuppressionForReceivers({
      receiverIds: lostUserIds,
      channelIds: scopeIds,
      executor: tx,
      limit: CHANNEL_CONVERSION_BATCH_SIZE,
    });
    muteRows = (await tx.delete(inboxTargetMuteStates).where(boundedCleanupRows(inboxTargetMuteStates, and(eq(inboxTargetMuteStates.receiverType, "user"), inArray(inboxTargetMuteStates.receiverId, lostUserIds), inArray(inboxTargetMuteStates.sourceChannelId, scopeIds)))).returning({ receiverId: inboxTargetMuteStates.receiverId })).length;
    const userScopes = and(inArray(userChannelInboxStates.userId, lostUserIds), inArray(userChannelInboxStates.channelId, scopeIds));
    inboxRows += (await tx.delete(userChannelInboxStates).where(boundedCleanupRows(userChannelInboxStates, userScopes)).returning({ userId: userChannelInboxStates.userId })).length;
    // Activity rows are derived windows, not authority. Remove only rows whose
    // row id is in this conversion scope; preserve unrelated channels for a
    // retained principal. Any affected scope is rolled to a new epoch with a
    // zero watermark and empty snapshot metadata, so a stale change frame or
    // orphaned scope cannot re-materialize the retired channel/thread.
    const affectedActivityScopes = await tx.execute(sql`
      SELECT DISTINCT server_id::text AS "serverId", principal_id::text AS "principalId", filter, window_id AS "windowId"
        FROM ${activitySyncRows}
       WHERE server_id = ${job.serverId}::uuid
         AND principal_id IN (${sql.join(lostUserIds.map((id) => sql`${id}::uuid`), sql`, `)})
         AND row_id IN (${sql.join(scopeIds.map((id) => sql`${id}::uuid`), sql`, `)})
      UNION
      SELECT DISTINCT server_id::text, principal_id::text, filter, window_id
        FROM ${activitySyncChanges}
       WHERE server_id = ${job.serverId}::uuid
         AND principal_id IN (${sql.join(lostUserIds.map((id) => sql`${id}::uuid`), sql`, `)})
         AND row_id IN (${sql.join(scopeIds.map((id) => sql`${id}::uuid`), sql`, `)})
    `);
    activityRowRows = (await tx.delete(activitySyncRows).where(boundedCleanupRows(activitySyncRows, and(
      eq(activitySyncRows.serverId, job.serverId),
      inArray(activitySyncRows.principalId, lostUserIds),
      inArray(activitySyncRows.rowId, scopeIds),
    ))).returning({ rowId: activitySyncRows.rowId })).length;
    for (const raw of affectedActivityScopes.rows as Array<Record<string, unknown>>) {
      const serverId = typeof raw.serverId === "string" ? raw.serverId : null;
      const principalId = typeof raw.principalId === "string" ? raw.principalId : null;
      const filter = typeof raw.filter === "string" ? raw.filter : null;
      const windowId = typeof raw.windowId === "string" ? raw.windowId : null;
      if (!serverId || !principalId || !filter || !windowId) continue;
      activityChangeRows += (await tx.delete(activitySyncChanges).where(boundedCleanupRows(activitySyncChanges, and(
        eq(activitySyncChanges.serverId, serverId),
        eq(activitySyncChanges.principalId, principalId),
        eq(activitySyncChanges.filter, filter as "all" | "unread" | "mentions"),
        eq(activitySyncChanges.windowId, windowId),
      ))).returning({ seq: activitySyncChanges.seq })).length;
      activityScopeRows += (await tx.update(activitySyncScopes).set({
        epoch: sql`${activitySyncScopes.epoch} + 1`,
        watermark: 0n,
        scopeDigest: null,
        metadata: null,
        updatedAt: now,
      }).where(and(
        eq(activitySyncScopes.serverId, serverId),
        eq(activitySyncScopes.principalId, principalId),
        eq(activitySyncScopes.filter, filter as "all" | "unread" | "mentions"),
        eq(activitySyncScopes.windowId, windowId),
      )).returning({ principalId: activitySyncScopes.principalId })).length;
    }
  }

  if (applyMutations && lostUserIds.length > 0 && audienceCleanupMutationForTest !== "pin_sidebar_residue") {
    const memberQuery = tx.select({ serverId: serverMembers.serverId, userId: serverMembers.userId, channelOrder: serverMembers.sidebarChannelOrder, pinnedRefs: serverMembers.pinnedRefs, pinnedChannelIds: serverMembers.pinnedChannelIds, pinnedOrder: serverMembers.pinnedOrder })
      .from(serverMembers).where(and(eq(serverMembers.serverId, job.serverId), inArray(serverMembers.userId, lostUserIds)));
    const members = options.skipLockedMembers
      ? await memberQuery.orderBy(serverMembers.userId).for("no key update", { skipLocked: true })
      : await memberQuery;
    if (options.skipLockedMembers) {
      const [present] = await tx.select({ count: sql<number>`count(*)::int` }).from(serverMembers)
        .where(and(eq(serverMembers.serverId, job.serverId), inArray(serverMembers.userId, lostUserIds)));
      membersSkipped = Number(present?.count ?? 0) > members.length;
    }
    const scope = new Set(scopeIds);
    for (const member of members) {
      const refs = Array.isArray(member.pinnedRefs) ? member.pinnedRefs.filter((ref) => !(ref.kind === "channel" && scope.has(ref.id))) : member.pinnedRefs;
      const channelOrder = Array.isArray(member.channelOrder) ? member.channelOrder.filter((id) => !scope.has(id)) : member.channelOrder;
      const pinnedChannelIds = Array.isArray(member.pinnedChannelIds) ? member.pinnedChannelIds.filter((id) => !scope.has(id)) : member.pinnedChannelIds;
      const pinnedOrder = Array.isArray(member.pinnedOrder) ? member.pinnedOrder.filter((id) => !scope.has(id)) : member.pinnedOrder;
      if (JSON.stringify(refs) !== JSON.stringify(member.pinnedRefs) || JSON.stringify(channelOrder) !== JSON.stringify(member.channelOrder) || JSON.stringify(pinnedChannelIds) !== JSON.stringify(member.pinnedChannelIds) || JSON.stringify(pinnedOrder) !== JSON.stringify(member.pinnedOrder)) {
        await tx.update(serverMembers).set({ pinnedRefs: refs, sidebarChannelOrder: channelOrder, pinnedChannelIds, pinnedOrder, pinnedVersion: sql`${serverMembers.pinnedVersion} + 1` }).where(and(eq(serverMembers.serverId, member.serverId), eq(serverMembers.userId, member.userId)));
        pinRows += 1;
        if (pinRows === CHANNEL_CONVERSION_BATCH_SIZE) break;
      }
    }
  }

  if (applyMutations && lostUserIds.length > 0 && audienceCleanupMutationForTest !== "unread_inbox_activity_residue") {
    if (audienceCleanupMutationForTest !== "rejoin_restores_old_state") {
      readCursorRows = (await tx.delete(userChannelReadCursors).where(boundedCleanupRows(userChannelReadCursors, and(inArray(userChannelReadCursors.userId, lostUserIds), inArray(userChannelReadCursors.channelId, scopeIds)))).returning({ userId: userChannelReadCursors.userId })).length;
    }
    displayPrefRows = (await tx.delete(userChannelDisplayPrefs).where(boundedCleanupRows(userChannelDisplayPrefs, and(inArray(userChannelDisplayPrefs.userId, lostUserIds), inArray(userChannelDisplayPrefs.channelId, scopeIds)))).returning({ userId: userChannelDisplayPrefs.userId })).length;
    // The channel notification level is per-user channel state too; counted
    // with the display prefs (same ledger counter, same batching).
    displayPrefRows += (await tx.delete(userChannelNotificationPrefs).where(boundedCleanupRows(userChannelNotificationPrefs, and(inArray(userChannelNotificationPrefs.userId, lostUserIds), inArray(userChannelNotificationPrefs.channelId, scopeIds)))).returning({ userId: userChannelNotificationPrefs.userId })).length;
  }

  // Agents do not have personal sidebar/unread state, but their thread follow
  // and notification facts must not survive a permission cutover either.
  if (applyMutations && lostAgentIds.length > 0) {
    if (audienceCleanupMutationForTest !== "follow_resurrection") {
      agentFollowRows = (await tx.update(threadFollows).set({ unfollowedAt: now, doneAt: null }).where(boundedCleanupRows(threadFollows, and(eq(threadFollows.followerType, "agent"), inArray(threadFollows.followerId, lostAgentIds), inArray(threadFollows.threadChannelId, scopeIds), isNull(threadFollows.unfollowedAt)))).returning({ followerId: threadFollows.followerId })).length;
    }
    if (audienceCleanupMutationForTest !== "unread_inbox_activity_residue") {
      agentNotificationFactRows = (await tx.delete(inboxNotificationFacts).where(boundedCleanupRows(inboxNotificationFacts, and(eq(inboxNotificationFacts.receiverType, "agent"), inArray(inboxNotificationFacts.receiverId, lostAgentIds), inArray(inboxNotificationFacts.sourceChannelId, scopeIds)))).returning({ id: inboxNotificationFacts.id })).length;
      agentReadCursorRows = (await tx.delete(agentChannelReadCursors).where(boundedCleanupRows(agentChannelReadCursors, and(inArray(agentChannelReadCursors.agentId, lostAgentIds), inArray(agentChannelReadCursors.channelId, scopeIds)))).returning({ agentId: agentChannelReadCursors.agentId })).length;
    }
  }

  const prior = progress.residualCleanupDeferred === true
    ? undefined
    : progress.residualCleanupLedger;
  const retainedCount = (key: ConversionCleanupCounter, value: number) => prior && audienceCleanupMutationForTest !== "cleanup_non_idempotent"
    ? prior[key] + value
    : value;
  const counts = {
    epoch: job.conversionEpoch,
    scopeCount: scopeIds.length,
    followRows: retainedCount("followRows", followRows),
    pinRows: retainedCount("pinRows", pinRows),
    inboxRows: retainedCount("inboxRows", inboxRows),
    readCursorRows: retainedCount("readCursorRows", readCursorRows),
    displayPrefRows: retainedCount("displayPrefRows", displayPrefRows),
    notificationFactRows: retainedCount("notificationFactRows", notificationFactRows),
    suppressionRows: retainedCount("suppressionRows", suppressionRows),
    muteRows: retainedCount("muteRows", muteRows),
    activityRowRows: retainedCount("activityRowRows", activityRowRows),
    activityChangeRows: retainedCount("activityChangeRows", activityChangeRows),
    activityScopeRows: retainedCount("activityScopeRows", activityScopeRows),
    pushRows: retainedCount("pushRows", pushRows),
    agentFollowRows: retainedCount("agentFollowRows", agentFollowRows),
    agentNotificationFactRows: retainedCount("agentNotificationFactRows", agentNotificationFactRows),
    agentReadCursorRows: retainedCount("agentReadCursorRows", agentReadCursorRows),
    lostUserCount: lostUserIds.length,
    lostAgentCount: lostAgentIds.length,
  };
  if (prior && audienceCleanupMutationForTest === "cleanup_non_idempotent") {
    // Witnessed mutation: pretend the previous epoch ledger did not exist.
    // A same-epoch replay then records zero newly-removed rows and changes the
    // stable output checksum, which is the observable non-idempotence contract.
    counts.followRows = followRows;
    counts.pinRows = pinRows;
    counts.inboxRows = inboxRows;
    counts.readCursorRows = readCursorRows;
    counts.displayPrefRows = displayPrefRows;
    counts.notificationFactRows = notificationFactRows;
    counts.suppressionRows = suppressionRows;
    counts.muteRows = muteRows;
    counts.activityRowRows = activityRowRows;
    counts.activityChangeRows = activityChangeRows;
    counts.activityScopeRows = activityScopeRows;
    counts.pushRows = pushRows;
    counts.agentFollowRows = agentFollowRows;
    counts.agentNotificationFactRows = agentNotificationFactRows;
    counts.agentReadCursorRows = agentReadCursorRows;
  }
  const ledger = { ...counts, checksum: audienceChecksum(counts) };
  const batchCounts = [followRows, pinRows, inboxRows, readCursorRows, displayPrefRows, notificationFactRows,
    suppressionRows, muteRows, activityRowRows, activityChangeRows, pushRows,
    agentFollowRows, agentNotificationFactRows, agentReadCursorRows];
  const batchNumber = Number(progress.cleanupBatchNumber ?? 0);
  options.report?.({ hasMore: membersSkipped || batchCounts.some(count => count >= CHANNEL_CONVERSION_BATCH_SIZE), rows: batchCounts.reduce((a, b) => a + b, 0) });
  if (options.advanceJob !== false && batchCounts.some(count => count > 0)) {
    await recordConversionPhaseCommit(tx, {
      jobId: job.id, conversionEpoch: job.conversionEpoch, phase: job.phase,
      batchKey: `cleanup:${batchNumber}`, sourceCount: batchCounts.reduce((a, b) => a + b, 0),
      targetCount: 0, checksumInput: stableStringify(counts),
    });
  }
  if (options.advanceJob !== false && batchCounts.some(count => count >= CHANNEL_CONVERSION_BATCH_SIZE)) {
    await persistResourceBatchProgress(tx, job, { ...progress, residualCleanupLedger: ledger, cleanupBatchNumber: batchNumber + 1 });
    return ledger;
  }
  if (options.advanceJob !== false) {
    await advance(tx, job.id, "finalize", {
      progress: { ...progress, ...(applyMutations ? { residualCleanupAt: now.toISOString(), residualCleanupLedger: ledger } : { residualCleanupDeferred: true }) },
    });
  }
  span?.addEvent("server.channel_conversion.phase.finished", conversionTraceAttrs(job, {
    outcome: "ok",
    rowsCopied: followRows + pinRows + inboxRows + readCursorRows + displayPrefRows
      + notificationFactRows + suppressionRows + muteRows + activityRowRows
      + activityChangeRows + activityScopeRows + pushRows + agentFollowRows
      + agentNotificationFactRows + agentReadCursorRows,
  }));
  return ledger;
}

/** Test-only same-epoch replay seam. It executes the real cleanup body under
 * the production source lock but does not advance a terminal job. This lets
 * the permanent idempotence tooth compare the persisted ledger with a second
 * cleanup pass without direct table edits or a synthetic counter assertion.
 */
export async function replayResidualCleanupForTest(jobId: string): Promise<ConversionCleanupLedger> {
  if (process.env.NODE_ENV !== "test") throw new Error("audience cleanup replay is test-only");
  const db = getDb();
  const [routing] = await db
    .select({ serverId: channelConversionJobs.serverId, sourceChannelId: channelConversionJobs.sourceChannelId })
    .from(channelConversionJobs)
    .where(eq(channelConversionJobs.id, jobId))
    .limit(1);
  if (!routing) throw new Error("conversion job not found");
  return withChannelConversionResourceLock(routing.serverId, routing.sourceChannelId, async (tx) => {
    const [job] = await tx.select().from(channelConversionJobs).where(eq(channelConversionJobs.id, jobId)).limit(1);
    if (!job) throw new Error("conversion job not found");
    return residualCleanup({ tx, job, progress: parseConversionProgress(job.progress) }, { advanceJob: false });
  });
}

export async function finalize(
  { tx, job, progress, span }: ConversionPhaseContext) {
  if (!progress.audienceCutoverAt || !progress.residualCleanupAt) {
    throw new Error("conversion cutover and residual cleanup must commit before completion");
  }
  await lockJointHumanMembershipChannel(tx, job.sourceChannelId);
  const mirrorHumans = await prepareJointHumanMembershipMirror(tx, { channelIds: [job.sourceChannelId] }, "join");
  const [updated] = await tx
    .update(channels)
    .set({
      // The source is always cut over to Joint.  The legacy-public mutation
      // only suppresses explicit ACL materialisation above; retaining the old
      // `channel` type here would make the mutation pass by changing the
      // product contract rather than leaking the old public shortcut.
      type: "joint",
      // Preserve lifecycle independently of conversion; converting an
      // archived channel must never reopen it for writes.
    })
    .where(eq(channels.id, job.sourceChannelId))
    .returning({ id: channels.id, serverId: channels.serverId });
  if (!updated) throw new Error("source channel missing during finalize");
  if (updated.serverId !== job.serverId) throw new Error("source channel server mismatch during finalize");
  await mirrorHumans.apply();

  await tx
    .update(channelConversionJobs)
    .set({
      state: "succeeded",
      phase: "done",
      status: "done",
      completedAt: currentDate(),
      leaseOwner: null,
      leaseExpiresAt: null,
      updatedAt: currentDate(),
      progress: { ...progress, finalizedAt: currentDate().toISOString() },
    })
    .where(eq(channelConversionJobs.id, job.id));
  await requireActionCardReconfirmationAfterCutover(tx, {
    id: job.id,
    serverId: job.serverId,
    sourceChannelId: job.sourceChannelId,
    conversionEpoch: job.conversionEpoch,
  });
  await releaseChannelConversionFence(tx, job.id, "succeeded");
  // The invite row is the last lock this transaction takes.
  await handOffExternalConnect(tx, job);
  span?.addEvent("server.channel_conversion.phase.finished", conversionTraceAttrs(job, { outcome: "ok" }));
}

/** What a hand-off did: the reservations it moved to their connection step, and the emailed joiners it refused (left during an online move). */
export interface ExternalConnectHandOff {
  moved: number;
  refusedLeavers: number;
}

/**
 * An external invite connecting a server once this channel is joint
 * (#wg-rbac:#16, P2a-3) moves to its connection step in the commit that makes
 * the source joint: the fenced conversion's finalize, or an online move's
 * switch (finishOnlineMoveSwitch, its last step). The worker connects the
 * server from that row, also after a crash right after the commit. Called
 * last: the invite row is the last lock either transaction takes (as
 * connectJointChannel takes J before it), and its writes name no users row
 * (no new foreign key to check).
 * Only the reservation this run converts for (its generation): never a later
 * reservation of the same invite on a reused job. Matched on the source
 * channel too, so the update finds its row through the channel's index (at
 * most one invite of a channel is connecting) rather than scanning the table.
 * A self_connect operation's reservation (self_connecting, design v3 §10)
 * moves the same way, and its actor's membership is resolved from what this
 * transaction wrote (resolveSelfConnectCreation); an older release's
 * finalize moves `connecting` ones only, which the worker then makes up for.
 * An emailed operation waiting for the joint (awaiting_joint_creation) is
 * resolved the same way (resolveJointCreationSources), in either
 * transaction.
 * Nothing to do (no statement) when no connection rides this job.
 */
export async function handOffExternalConnect(
  tx: DatabaseExecutor,
  job: Pick<ChannelConversionJob, "id" | "sourceChannelId" | "externalConnectGeneration">,
): Promise<ExternalConnectHandOff> {
  const generation = job.externalConnectGeneration;
  if (!generation) return { moved: 0, refusedLeavers: 0 };
  const moved = await tx.update(channelExternalInvites)
    .set({ connectPhase: "connection", connectNextAttemptAt: null })
    .where(and(
      eq(channelExternalInvites.channelId, job.sourceChannelId),
      eq(channelExternalInvites.connectConversionJobId, job.id),
      eq(channelExternalInvites.connectGeneration, generation),
      inArray(channelExternalInvites.status, ["connecting", "self_connecting"]),
      eq(channelExternalInvites.connectPhase, "conversion"),
    ))
    .returning({ id: channelExternalInvites.id, status: channelExternalInvites.status });
  const resolved = await resolveJointCreationSources(tx, job.id, generation, job.sourceChannelId);
  for (const invite of moved) if (invite.status === "self_connecting") await resolveSelfConnectCreation(tx, invite.id);
  return { moved: moved.length, refusedLeavers: resolved.refusedLeaver ? 1 : 0 };
}

/**
 * A self_connect operation on a private channel (design v3 §4), once the
 * conversion it reserved committed: the joint this conversion made (the source
 * channel is now the host's projection of it) and its actor's membership of
 * it, which must be the stint the reservation bound: their joint membership's
 * joined_at is the channel_humans joined_at the reservation read (the mirror
 * carries it over, and nobody could be added back to the channel under the
 * conversion fence before the finalize; a later rejoin has a later joined_at,
 * so a leave and rejoin during an online move, which admits writers, never
 * matches either).
 * Then member_at_start at that generation: each server the operation connects
 * is a source of exactly it. Anything else (they left, the joint is not this
 * conversion's, the stint differs) leaves it unresolved: the worker refuses
 * the connection (planInviteSources), never a first join. True when resolved.
 * Called under the invite row's lock (handOffExternalConnect's move, in the
 * finalize or an online move's switch, or recoverSelfConnectFinalize).
 */
export async function resolveSelfConnectCreation(tx: DatabaseExecutor, inviteId: string): Promise<boolean> {
  const [resolved] = (await tx.execute<{ generation: number }>(sql`
    SELECT m.generation
    FROM channel_external_invites i
    JOIN joint_channel_servers p ON p.local_channel_id = i.channel_id AND p.server_id = i.host_server_id AND p.role = 'host' AND p.status = 'active'
    JOIN joint_channels j ON j.id = p.joint_channel_id AND j.created_by_server_id = i.host_server_id AND j.status = 'active'
    JOIN joint_channel_members m ON m.joint_channel_id = p.joint_channel_id AND m.user_id = i.connect_joiner_user_id
    WHERE i.id = ${inviteId}::uuid AND i.origin = 'self_connect' AND i.status = 'self_connecting'
      AND i.source_state = 'awaiting_joint_creation' AND i.self_member_joined_at IS NOT NULL
      AND m.joined_at = i.self_member_joined_at`)).rows;
  if (!resolved) return false;
  await tx.update(channelExternalInvites)
    .set({ sourceState: "member_at_start", sourceStartGeneration: null, sourceGeneration: Number(resolved.generation) })
    .where(eq(channelExternalInvites.id, inviteId));
  return true;
}

/**
 * The operation waiting for the joint this conversion made
 * (awaiting_joint_creation; externalInviteConnectService "Membership
 * sources"): a host owner/admin's own direct connect, or an emailed invite
 * whose joiner was in the private channel when its reservation started
 * (emailedMemberAtReservation). Resolved from the membership this transaction
 * just wrote, under its J lock and the invite row (locked by the move above).
 * The joiner a member now: member_at_start at exactly that generation, so
 * every server the operation connects is a source of it. Not one (an
 * owner/admin who was not in the private channel): awaiting_first_join with
 * their counter now, so its first connection admits them as an ordinary
 * first join.
 * An emailed joiner was in the private channel at the reservation
 * (emailedMemberAtReservation), so no channel_humans row of theirs now means
 * they left or were removed since: during an online move, which admits
 * writers, by any leave; under a fence, by a removal from the host server
 * (removeMember, not fenced). Decided on their own row (never on counts): gone,
 * the operation records no_sources ("never re-adds a joiner who left"), so
 * the worker refuses each of its servers while they are no member
 * (planInviteSources: membership_changed, the refusal its connection records
 * and emails) and never admits them as a first join; one added back another
 * way gets the servers connected with no source of that membership. Anyone
 * who joined meanwhile is a member through the mirror, never through this
 * invite. Neither the switch nor the finalize is failed by it. One who left
 * and was added back before it is in the channel: member_at_start of that
 * membership. It only narrows: more refusals, never more admissions.
 * Only the emailed flow: a host owner/admin's own direct connect may start
 * outside the channel, so their absence says nothing about a leave.
 */
async function resolveJointCreationSources(
  tx: DatabaseExecutor, jobId: string, generation: string, sourceChannelId: string,
): Promise<{ refusedLeaver: boolean }> {
  const [invite] = await tx.select({ id: channelExternalInvites.id, joinerUserId: channelExternalInvites.connectJoinerUserId, origin: channelExternalInvites.origin })
    .from(channelExternalInvites)
    .where(and(
      eq(channelExternalInvites.channelId, sourceChannelId),
      eq(channelExternalInvites.connectConversionJobId, jobId),
      eq(channelExternalInvites.connectGeneration, generation),
      eq(channelExternalInvites.status, "connecting"),
      eq(channelExternalInvites.sourceState, "awaiting_joint_creation"),
    ));
  if (!invite?.joinerUserId) return { refusedLeaver: false };
  const [projection] = await tx.select({ jointChannelId: jointChannelServers.jointChannelId }).from(jointChannelServers)
    .where(eq(jointChannelServers.localChannelId, sourceChannelId));
  if (!projection) return { refusedLeaver: false };
  const membership = await tx.execute<{ generation: number | null; counter: number | null; inChannel: boolean }>(sql`SELECT
      (SELECT generation FROM joint_channel_members WHERE joint_channel_id = ${projection.jointChannelId}::uuid AND user_id = ${invite.joinerUserId}::uuid) AS generation,
      (SELECT last_generation FROM joint_membership_generations WHERE joint_channel_id = ${projection.jointChannelId}::uuid
        AND principal_kind = 'user' AND principal_id = ${invite.joinerUserId}::uuid) AS counter,
      EXISTS (SELECT 1 FROM channel_humans WHERE channel_id = ${sourceChannelId}::uuid AND user_id = ${invite.joinerUserId}::uuid) AS "inChannel"`);
  const row = membership.rows[0];
  const memberGeneration = row?.generation == null ? null : Number(row.generation);
  const leftSinceReservation = invite.origin === "external_invite" && row?.inChannel !== true;
  const state = leftSinceReservation
    ? { sourceState: "no_sources" as const, sourceStartGeneration: null, sourceGeneration: null }
    : memberGeneration === null
      ? { sourceState: "awaiting_first_join" as const, sourceStartGeneration: Number(row?.counter ?? 0), sourceGeneration: null }
      : { sourceState: "member_at_start" as const, sourceStartGeneration: null, sourceGeneration: memberGeneration };
  await tx.update(channelExternalInvites).set(state).where(eq(channelExternalInvites.id, invite.id));
  return { refusedLeaver: leftSinceReservation };
}
