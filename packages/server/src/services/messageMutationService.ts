import { hasThreadReplies } from "./personalMessageVisibility";
import { inboxNotificationFacts, personalMessageHides } from "../db/schema";
import { createHash } from "node:crypto";
import { and, eq, sql } from "drizzle-orm";
import type { Server as SocketServer } from "socket.io";
import { MESSAGE_EDIT_DELETE_FEATURE_FLAG_KEY, projectInlineQuoteContent, asServerId, isMessageCardMetadata, isMessageUiKind, stripLeadingBom } from "@botiverse/raft-shared";
import { evaluateFeatureFlag } from "./featureFlagService";
import { withChannelWriterFence } from "./channelConversionFenceService";
import { resolveMessageResourceAccess, type MessageResourceActor } from "./messageResourceAccess";
import { canView } from "./visibilityService";
import { checkHumanPostAdmission } from "./humanPostAdmission";
import * as channelService from "./channelService";
import { getChannelBillingReadOnly, isChannelReadOnlyByQuota } from "./planService";
import { isTaskConversationReadOnlyById } from "./taskChannelSurface";
import { resolveShadowOwner } from "./messageShadowWrite";
import { configuredMessageShadowOwners } from "./messageShadowRole";
import { getDb, type DatabaseExecutor } from "../db/index";
import { archiveMessageRevision, deleteMessageBody, editPlainAuthorBody, hasMessageEnvelopeColumn } from "./messageBodyWriter";
import { prepareMessageChangeReaders, queueMessageChangeNotices, pushMessageChangeNotices, type ChangeNoticeRuntime } from "./messageChangeNotices";
import { buildSearchText } from "./searchTokenizer";
import { recordMessageReferences, deleteMessageReferences } from "./messageReferences";
import { logInboxRowChanged, logMessageChanged, logOwnInboxRowChanged } from "./messageChangeLog";
import { refreshDeletedMessageActivity, removeDeletedMessageActivity } from "./messageDeletionActivity";
import { emitActionCardMessageUpdated } from "./actionCardsService";
import { revokeDeletedMessageDependents, retractDelegatedMessage } from "./delegatedMessageRetraction";
import { kickAttachmentLifecycleGcSweep } from "./attachmentLifecycleService";
import { recordEditedMessageMentions } from "./messageService";

import { MESSAGE_MUTATION_WINDOW_MS } from "../config/messageMutationWindow";
export { MESSAGE_MUTATION_WINDOW_MS };

const MAX_EDITS_PER_MESSAGE = 10;
const MAX_EDITS_PER_MINUTE = 30;

export class MessageMutationError extends Error {
  constructor(readonly status: number, readonly code: string, message: string, readonly currentRevision?: string, readonly content?: string) {
    super(message);
  }
}
function missing(): never { throw new MessageMutationError(404, "message_not_found", "Message not found"); }

export interface MessageMutationContext {
  io: SocketServer;
  runtime?: ChangeNoticeRuntime;
  actor: MessageResourceActor;
  serverId: string;
  messageId: string;
  receivedAt: Date;
}
type Change = { kind: "edit"; content: string; expectedRevision: string; requestId: string } | { kind: "delete" };

async function authorize(ctx: MessageMutationContext, change: Pick<Change, "kind">) {
  if (!await mutationEnabled(ctx.serverId)) missing();
  const access = await resolveMessageResourceAccess(ctx);
  if (access.kind !== "readable" || access.message.senderId !== ctx.actor.id || access.message.senderType !== ctx.actor.type) missing();
  const { message, localChannelId } = access;
  const [visible] = await canView({ type: ctx.actor.type, id: ctx.actor.id, serverId: asServerId(ctx.serverId) },
    [{ kind: "conversation", channelId: localChannelId }]);
  if (!visible) missing();
  // A generated view (#proj-chat:#74) was checked against the text it was sent with; neither changes after sending.
  if (message.messageType !== "chat" || isMessageCardMetadata(message.actionMetadata) || isMessageUiKind(message.actionMetadata)
      || (message.actionMetadata as { kind?: string } | null)?.kind === "action-card") {
    throw new MessageMutationError(409, "edit_unavailable", "This message cannot be changed here.");
  }
  if (change.kind === "edit") {
    const server = asServerId(ctx.serverId);
    const canPost = ctx.actor.type === "user"
      ? (await checkHumanPostAdmission(server, ctx.actor.id, localChannelId)).ok
      : await channelService.canAgentPostToChannel(localChannelId, ctx.actor.id)
        && !await isTaskConversationReadOnlyById(server, localChannelId)
        && !await getChannelBillingReadOnly(localChannelId, server)
        && !await isChannelReadOnlyByQuota(localChannelId, server);
    if (!canPost || (await channelService.getConversationArchiveRoot(localChannelId)).archived) {
      throw new MessageMutationError(403, "channel_read_only", "You can no longer post in this conversation.");
    }
  }
  return access;
}
export async function hideMessageForUser(ctx: MessageMutationContext) {
  if (ctx.actor.type !== "user" || !await mutationEnabled(ctx.serverId)) missing();
  const access = await resolveMessageResourceAccess({ ...ctx, includePersonallyHidden: true });
  if (access.kind !== "readable") missing();
  const [visible] = await canView({ type: "user", id: ctx.actor.id, serverId: asServerId(ctx.serverId) },
    [{ kind: "conversation", channelId: access.localChannelId }]);
  if (!visible) missing();
  const messageId = access.message.id;
  const userId = ctx.actor.id;
  const { receivers, keepRoot } = await getDb().transaction(async tx => {
    const state = await tx.execute(sql`SELECT ${hasThreadReplies(sql`${messageId}::uuid`)} AS keep_root`);
    const keepRoot = state.rows[0]?.keep_root === true;
    const inserted = await tx.insert(personalMessageHides).values({ userId, messageId })
      .onConflictDoNothing().returning({ id: personalMessageHides.messageId });
    if (inserted.length) {
      // Removing an already-cached row also works after the socket was offline.
      await tx.execute(sql`SELECT public.change_log_add(NULL, 'user', ${userId}::uuid, NULL, 'message', ${messageId}::text, ${keepRoot ? 'upsert' : 'delete'})`);
      // Their Activity row may show it (its preview, a thread's parent preview): inbox_row capability.
      await logOwnInboxRowChanged(tx, { serverId: ctx.serverId, userId, channelId: access.localChannelId, messageId });
    }
    const receivers = await tx.delete(inboxNotificationFacts).where(and(eq(inboxNotificationFacts.receiverType, "user"),
      eq(inboxNotificationFacts.receiverId, userId), eq(inboxNotificationFacts.messageId, messageId)))
      .returning({ type: inboxNotificationFacts.receiverType, id: inboxNotificationFacts.receiverId, serverId: inboxNotificationFacts.serverId });
    return { receivers, keepRoot };
  });
  refreshDeletedMessageActivity(receivers);
  const result = { messageId, channelId: access.localChannelId, hidden: true, ...(keepRoot ? { hiddenForMe: true } : {}) };
  ctx.io?.to(`user:${ctx.actor.id}`).emit("message:hidden", result);
  return result;
}

async function mutationEnabled(serverId: string) {
  return (await evaluateFeatureFlag({ key: MESSAGE_EDIT_DELETE_FEATURE_FLAG_KEY, serverId })).enabled === true;
}

async function admittedEditSnapshot(tx: DatabaseExecutor, ctx: MessageMutationContext,
  messageId: string, channelId: string) {
  const hasEnvelope = await hasMessageEnvelopeColumn(tx);
  const result = await tx.execute<{ revision: string; content: string; created_at: Date; deleted_at: Date | null;
    unsupported: boolean; encrypted: boolean }>(sql`
    SELECT m.content, m.created_at, m.deleted_at, COALESCE(s.body_revision,1)::text AS revision,
      ${hasEnvelope ? sql`m.body_ciphertext IS NOT NULL` : sql`false`} AS encrypted,
      (m.delegated_by_agent_id IS NOT NULL OR m.message_type <> 'chat'
        OR COALESCE(m.action_metadata->>'kind' IN ('action-card','message-card'), false)
        OR EXISTS (SELECT FROM action_cards a WHERE a.message_id = m.id)) AS unsupported
    FROM messages m LEFT JOIN message_mutation_states s ON s.message_id=m.id
    WHERE m.id=${messageId}::uuid AND m.sender_id=${ctx.actor.id} AND m.sender_type=${ctx.actor.type}`);
  const row = result.rows[0];
  if (!row) missing();
  if (row.deleted_at) throw new MessageMutationError(409, "message_deleted", "This message has already been deleted.");
  const pilots = configuredMessageShadowOwners();
  const storageOwner = pilots.size ? await resolveShadowOwner(tx, channelId).catch(() => null) : null;
  if (row.unsupported || row.encrypted || pilots.has(ctx.serverId)
      || (pilots.size && (!storageOwner || pilots.has(storageOwner)))) {
    throw new MessageMutationError(409, "edit_unavailable", "This message is unavailable for editing.");
  }
  return row;
}

export async function beginMessageEdit(ctx: MessageMutationContext) {
  const access = await authorize(ctx, { kind: "edit" });
  const row = await admittedEditSnapshot(getDb(), ctx, access.message.id, access.message.channelId);
  checkDeadline(row.created_at, ctx.receivedAt);
  if (BigInt(row.revision) > BigInt(MAX_EDITS_PER_MESSAGE)) {
    throw new MessageMutationError(409, "edit_limit_reached", "This message has reached the edit limit.");
  }
  return { content: projectInlineQuoteContent(row.content), bodyRevision: row.revision, mutableUntil: new Date(new Date(row.created_at).getTime() + MESSAGE_MUTATION_WINDOW_MS).toISOString() };
}

export async function editMessage(ctx: MessageMutationContext, change: Omit<Extract<Change, {kind: "edit"}>, "kind">) {
  const operation = { ...change, kind: "edit" as const };
  const initial = await authorize(ctx, operation);
  const content = stripLeadingBom(change.content);
  if (!content.trim() || content.length > 32_000 || !/^[1-9][0-9]{0,18}$/.test(change.expectedRevision)
      || !change.requestId.trim() || change.requestId.length > 128) {
    throw new MessageMutationError(400, "invalid_request", "Provide text, a positive revision and a request ID.");
  }
  const hash = createHash("sha256").update(JSON.stringify([change.expectedRevision, content])).digest("hex");
  const readers = await prepareMessageChangeReaders({ serverId: ctx.serverId, localChannelId: initial.localChannelId,
    messageId: initial.message.id, seq: initial.message.seq, createdAt: initial.message.createdAt }, ctx.actor, ctx.runtime);
  const result = await withChannelWriterFence(initial.localChannelId, async tx => {
    // All replicas serialize this actor's edits, including edits to different messages.
    await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtextextended(${"message-edit:" + ctx.actor.id}, 0))`);
    const access = await authorize(ctx, operation);
    if (access.localChannelId !== initial.localChannelId) missing();
    const id = access.message.id;
    // READ COMMITTED refreshes the state snapshot after a concurrent first writer releases the parent lock.
    await tx.execute(sql`SELECT id FROM messages WHERE id=${id}::uuid FOR UPDATE`);
    const row = await admittedEditSnapshot(tx, ctx, id, access.message.channelId);
    const prior = await tx.execute<{ request_hash: string; revision: string; created_at: Date; read_agent_count: number }>(sql`
      SELECT request_hash, (revision + 1)::text AS revision, created_at, read_agent_count FROM message_revisions
      WHERE message_id = ${id}::uuid AND request_id = ${change.requestId}`);
    const replay = prior.rows[0];
    if (replay) {
      if (replay.request_hash !== hash) throw new MessageMutationError(409, "idempotency_conflict", "Request ID already used.");
      return { id, storageChannelId: access.message.channelId, revision: replay.revision, editedAt: new Date(replay.created_at), previousContent: null, notices: [], readAgents: replay.read_agent_count };
    }
    checkDeadline(row.created_at, ctx.receivedAt);
    if (row.revision !== change.expectedRevision) throw new MessageMutationError(409, "message_revision_conflict", "Message changed.", row.revision, projectInlineQuoteContent(row.content));
    if (content === row.content) throw new MessageMutationError(400, "invalid_request", "The message text is unchanged.");
    const editor = ctx.actor.type === "user" ? sql`editor_user_id` : sql`editor_agent_id`;
    // Deletion clears history, including its contribution to this burst limit. Send limits still apply.
    const limits = await tx.execute<{ message_limit: boolean; limited: boolean }>(sql`SELECT
      (SELECT count(*) FROM message_revisions WHERE message_id = ${id}::uuid) >= ${MAX_EDITS_PER_MESSAGE} AS message_limit,
       (SELECT count(*) FROM message_revisions WHERE ${editor} = ${ctx.actor.id}::uuid
          AND created_at >= ${new Date(ctx.receivedAt.getTime() - 60_000).toISOString()}) >= ${MAX_EDITS_PER_MINUTE} AS limited`);
    if (limits.rows[0]?.message_limit) throw new MessageMutationError(409, "edit_limit_reached", "This message has reached the edit limit.");
    if (limits.rows[0]?.limited) throw new MessageMutationError(429, "rate_limited", "Too many edits. Try again later.");
    const notices = await queueMessageChangeNotices(tx, {
      serverId: ctx.serverId, localChannelId: access.localChannelId, storageChannelId: access.message.channelId,
      messageId: id, seq: access.message.seq, createdAt: new Date(row.created_at), actor: ctx.actor,
      changedAt: ctx.receivedAt, ...readers, change: "edited",
    });
    const readAgents = notices.length;
    await archiveMessageRevision(tx, id, row.revision, row.content, ctx.actor, change.requestId, hash, ctx.receivedAt, readAgents);
    const revision = await editPlainAuthorBody(tx, id, content, buildSearchText(content), ctx.receivedAt);
    await recordEditedMessageMentions(tx, access.message, access.localChannelId, ctx.serverId, ctx.actor, content);
    await logMessageChanged(tx, { messageId: id, channelId: access.message.channelId });
    await logInboxRowChanged(tx, { channelId: access.message.channelId, messageId: id });
    return { id, storageChannelId: access.message.channelId, revision, editedAt: ctx.receivedAt, previousContent: row.content, notices, readAgents };
  });
  if (result.previousContent !== null) {
    await ctx.runtime?.updateAgentInboxesForEditedMessage?.({
      serverId: ctx.serverId,
      localChannelId: initial.localChannelId,
      storageChannelId: result.storageChannelId,
      messageId: result.id,
      content,
      editedAt: result.editedAt.toISOString(),
      reason: "message_edited",
    }).catch((error) => console.warn("Could not update held agent inboxes for edited message", error));
    await pushMessageChangeNotices(result.notices, ctx.runtime);
    recordMessageReferences({ messageId: result.id, content, previousContent: result.previousContent });
    await emitActionCardMessageUpdated(ctx.io, { id: result.id }, { changeLogged: true });
  }
  return { messageId: result.id, bodyRevision: result.revision, editedAt: result.editedAt.toISOString(), readBefore: { agents: result.readAgents } };
}

function checkDeadline(createdAt: Date, receivedAt: Date) {
  if (receivedAt.getTime() - new Date(createdAt).getTime() > MESSAGE_MUTATION_WINDOW_MS) {
    throw new MessageMutationError(409, "message_mutation_window_expired", "The time to edit or delete this message has expired.");
  }
}

export async function deleteMessage(ctx: MessageMutationContext) {
  const operation = { kind: "delete" as const };
  const initial = await authorize(ctx, operation);
  if (ctx.actor.type === "user" && initial.message.delegatedByAgentId) {
    const result = await retractDelegatedMessage({ io: ctx.io, runtime: ctx.runtime, serverId: ctx.serverId, userId: ctx.actor.id, messageId: initial.message.id });
    return { ...result, deletedBy: "owner" };
  }
  const readers = await prepareMessageChangeReaders({ serverId: ctx.serverId, localChannelId: initial.localChannelId,
    messageId: initial.message.id, seq: initial.message.seq, createdAt: initial.message.createdAt }, ctx.actor, ctx.runtime);
  const result = await withChannelWriterFence(initial.localChannelId, async tx => {
    const access = await authorize(ctx, operation);
    if (access.localChannelId !== initial.localChannelId) missing();
    const id = access.message.id;
    const locked = await tx.execute<{ content: string; deleted_at: Date | null; created_at: Date }>(sql`
      SELECT content, deleted_at, created_at FROM messages WHERE id = ${id}::uuid
        AND NOT EXISTS (SELECT FROM action_cards a WHERE a.message_id=messages.id) FOR UPDATE`);
    const row = locked.rows[0];
    if (!row) missing();
    if (row.deleted_at) return { id, storageChannelId: access.message.channelId, deletedAt: new Date(row.deleted_at), receivers: [], changed: false, notices: [], readAgents: undefined, queuedGcObjectIds: [] as string[] };
    checkDeadline(row.created_at, ctx.receivedAt);
    const notices = await queueMessageChangeNotices(tx, {
      serverId: ctx.serverId, localChannelId: access.localChannelId, storageChannelId: access.message.channelId,
      messageId: id, seq: access.message.seq, createdAt: new Date(row.created_at), actor: ctx.actor,
      changedAt: ctx.receivedAt, ...readers, change: "deleted",
    });
    const readAgents = notices.length;
    await deleteMessageBody(tx, id, "This message was deleted by its author.", ctx.receivedAt, "author");
    await deleteMessageReferences(tx, id, row.content);
    const queuedGcObjectIds = await revokeDeletedMessageDependents(tx, id, ctx.serverId, ctx.actor, ctx.receivedAt, "message_deleted");
    const receivers = await removeDeletedMessageActivity(tx, id);
    await logMessageChanged(tx, { messageId: id, channelId: access.message.channelId });
    await logInboxRowChanged(tx, { channelId: access.message.channelId, messageId: id });
    return { id, storageChannelId: access.message.channelId, deletedAt: ctx.receivedAt, receivers, changed: true, notices, readAgents, queuedGcObjectIds };
  });
  if (result.changed) {
    if (result.queuedGcObjectIds.length > 0) kickAttachmentLifecycleGcSweep(result.queuedGcObjectIds);
    await ctx.runtime?.purgeAgentInboxesForDeletedMessage?.({
      serverId: ctx.serverId,
      localChannelId: initial.localChannelId,
      storageChannelId: result.storageChannelId,
      messageId: result.id,
      deletedAt: result.deletedAt.toISOString(),
      reason: "message_deleted",
    }).catch((error) => console.warn("Could not purge held agent inboxes for deleted message", error));
    await pushMessageChangeNotices(result.notices, ctx.runtime);
    refreshDeletedMessageActivity(result.receivers);
    await emitActionCardMessageUpdated(ctx.io, { id: result.id }, { changeLogged: true });
  }
  return { messageId: result.id, deletedAt: result.deletedAt.toISOString(), deletedBy: "author", ...(result.readAgents === undefined ? {} : { readBefore: { agents: result.readAgents } }) };
}
