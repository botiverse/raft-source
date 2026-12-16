/**
 * Messages a personal assistant sent as its owner before the assistant was
 * removed (RFC 077): `messages.delegated_by_agent_id` is set and the owner is
 * the author. Nothing writes new ones; the owner can still retract one, and
 * any deletion revokes a message's dependents (attachments, reactions, form
 * values).
 */
import { and, eq, isNull, sql } from "drizzle-orm";
import type { Server as SocketServer } from "socket.io";
import { isMessageCardMetadata, type DelegatedReceiptEntry, type DelegatedReceiptMetadata } from "@botiverse/raft-shared";
import { getDb, type DatabaseExecutor } from "../db/index";
import { attachmentProjectionRevocations, attachments, messageReactions, messages } from "../db/schema";
import * as channelService from "./channelService";
import { onlineMovePairForChannel } from "./channelConversionReadScope";
import { recordIntegrationAuditEventBestEffort } from "./integrationAuditService";
import { clearActionCardSubmittedInput, emitActionCardMessageUpdated } from "./actionCardsService";
import { removeAttachmentObjectHoldsWithExecutor } from "./attachmentObjectHoldService";
import {
  enqueueUnheldObjectsForQuarantineGcWithExecutor,
  kickAttachmentLifecycleGcSweep,
} from "./attachmentLifecycleService";
import { logInboxRowChanged } from "./messageChangeLog";
import { deleteMessageReferences } from "./messageReferences";
import { refreshDeletedMessageActivity, removeDeletedMessageActivity } from "./messageDeletionActivity";
import { prepareMessageChangeReaders, queueMessageChangeNotices, pushMessageChangeNotices, type ChangeNoticeRuntime } from "./messageChangeNotices";
import { deleteMessageBody } from "./messageBodyWriter";

/** A refusal of a delegated-message retraction, with the status and code the route answers with. */
export class DelegatedMessageError extends Error {
  constructor(readonly status: number, readonly code: string, message: string) {
    super(message);
    this.name = "DelegatedMessageError";
  }
}

/** `revoke_reason` of the attachments of a delegated message its owner retracted. */
export const DELEGATED_RETRACT_REVOKE_REASON = "delegated_message_retracted";

export const RETRACTED_DELEGATED_MESSAGE_CONTENT = "This message was retracted by its sender.";

/**
 * The receipts for one delegated message, in the owner's DM with the assistant
 * that sent it: a send's own receipt, or a forward receipt with a line for it.
 */
export function delegatedReceiptsQuery(executor: DatabaseExecutor, ownDmId: string, messageId: string) {
  return executor.select({ id: messages.id, actionMetadata: messages.actionMetadata })
    .from(messages)
    .where(and(
      eq(messages.channelId, ownDmId),
      eq(messages.messageType, "system"),
      eq(messages.systemSubtype, "assistant.delegated_receipt"),
      sql`(${messages.actionMetadata}->'delegatedReceipt'->>'messageId' = ${messageId}
        OR (${messages.actionMetadata}::jsonb)->'delegatedReceipts' @> ${JSON.stringify([{ messageId }])}::jsonb)`,
    ));
}

/** A receipt's metadata once `messageId` was retracted: that line (and the single-send field when it is that one). */
export function markDelegatedReceiptRetracted(metadata: DelegatedReceiptMetadata, messageId: string, deletedAt: string): DelegatedReceiptMetadata {
  const mark = (entry: DelegatedReceiptEntry): DelegatedReceiptEntry => entry.messageId === messageId
    ? { ...entry, deletedAt, retractable: false }
    : entry;
  return {
    ...metadata,
    ...(metadata.delegatedReceipt ? { delegatedReceipt: mark(metadata.delegatedReceipt) } : {}),
    ...(Array.isArray(metadata.delegatedReceipts) ? { delegatedReceipts: metadata.delegatedReceipts.map(mark) } : {}),
  };
}

/**
 * RFC 077 PR 2b: the owner retracts a message their personal assistant sent
 * as them (the assistant is removed; its past messages stay retractable).
 * The row stays (seq, thread anchor, inbox untouched); its content becomes a
 * fixed placeholder, its search text is cleared, and `deleted_at` is set.
 * Copies already delivered (an agent's context, someone's notification)
 * cannot be recalled. Idempotent: a retracted message answers as retracted.
 */
export async function retractDelegatedMessage(input: {
  runtime?: ChangeNoticeRuntime;
  io: SocketServer;
  serverId: string;
  userId: string;
  messageId: string;
}): Promise<{ messageId: string; deletedAt: string; readBefore?: { agents: number } }> {
  const [row] = await getDb().select().from(messages).where(eq(messages.id, input.messageId)).limit(1);
  const storedIn = row ? await channelService.getChannel(row.channelId) : null;
  // A message sent during an online move
  // is stored in the move's canonical channel, on the joint storage server:
  // it belongs to the root it was sent to (the source, on this server).
  const onlineMove = storedIn && storedIn.serverId !== input.serverId
    ? await onlineMovePairForChannel(getDb(), storedIn.id)
    : null;
  const channel = onlineMove && onlineMove.canonicalChannelId === storedIn?.id
    ? await channelService.getChannel(onlineMove.sourceChannelId)
    : storedIn;
  // RFC 082: a card message's text changes only through its sender's card
  // update; a retraction (which rewrites the content) leaves a message card
  // alone. A delegated message is a person's, never a card: this only holds
  // that if either changes.
  if (!row || !channel || channel.serverId !== input.serverId || row.senderType !== "user"
    || row.senderId !== input.userId || !row.delegatedByAgentId || isMessageCardMetadata(row.actionMetadata)) {
    throw new DelegatedMessageError(404, "message_not_found", "No message your assistant sent for you has this id.");
  }
  if (row.deletedAt) return { messageId: row.id, deletedAt: row.deletedAt.toISOString() };

  const now = new Date();
  // Receipts live only in the owner's DM with this assistant; scoping to it
  // keeps the lookup on the channel index (unscoped, it scanned all messages).
  const ownDmId = await channelService.findHumanAgentDmChannelId(input.serverId, input.userId, row.delegatedByAgentId);
  const readers = await prepareMessageChangeReaders({ serverId: input.serverId, localChannelId: channel.id,
    messageId: row.id, seq: row.seq, createdAt: row.createdAt }, { type: "user", id: input.userId }, input.runtime);
  const { receiptIds, receivers, notices, priorDeletion, queuedGcObjectIds } = await getDb().transaction(async (tx) => {
    // A forward carries its sources' text, authors and file names in its
    // forwarded-bundle metadata: that goes too, so it reads as a bare placeholder.
    const [locked] = await tx.select({ content: messages.content, actionMetadata: messages.actionMetadata, deletedAt: messages.deletedAt })
      .from(messages).where(eq(messages.id, row.id)).for("update");
    if (!locked) throw new DelegatedMessageError(404, "message_not_found", "No message your assistant sent for you has this id.");
    if (locked.deletedAt) return { receiptIds: [], receivers: [], notices: [], priorDeletion: locked.deletedAt, queuedGcObjectIds: [] as string[] };
    const forwardedBundle = (locked.actionMetadata as { kind?: unknown } | null)?.kind === "forwarded-bundle";
    const [updated] = await deleteMessageBody(tx, row.id, RETRACTED_DELEGATED_MESSAGE_CONTENT, now, "owner", !forwardedBundle);
    if (!updated) throw new Error("Locked delegated message disappeared");
    const notices = await queueMessageChangeNotices(tx, {
      serverId: input.serverId, localChannelId: channel.id, storageChannelId: row.channelId, messageId: row.id,
      seq: row.seq, actor: { type: "user", id: input.userId }, createdAt: row.createdAt, changedAt: now, ...readers,
      change: "deleted",
    });
    const receivers = await removeDeletedMessageActivity(tx, row.id);
    // Its links to first-party objects go with its text (object_references,
    // #proj-workspace:#336), in this transaction: a write of them still to
    // come finds the message retracted and writes nothing
    // (services/messageReferences.ts). No query when its text had no address
    // on Raft's hosts (it has no rows).
    await deleteMessageReferences(tx, row.id, locked.content);
    // Activity rows showing it (its preview) changed: incremental sync's inbox_row
    // capability rebuilds them (logged here so a rollback logs nothing; the
    // realtime update goes after the commit, below).
    await logInboxRowChanged(tx, { channelId: row.channelId, messageId: row.id });
    const queuedGcObjectIds = await revokeDeletedMessageDependents(tx, row.id, input.serverId, { type: "user", id: input.userId }, now, DELEGATED_RETRACT_REVOKE_REASON);
    // The receipt(s) in the owner's DM with this assistant say "retracted" from now on.
    const receipts = ownDmId ? await delegatedReceiptsQuery(tx, ownDmId, row.id) : [];
    for (const receipt of receipts) {
      const metadata = receipt.actionMetadata as DelegatedReceiptMetadata;
      await tx.update(messages)
        .set({ actionMetadata: markDelegatedReceiptRetracted(metadata, row.id, now.toISOString()), updatedAt: now })
        .where(eq(messages.id, receipt.id));
    }
    return { receiptIds: receipts.map((receipt) => receipt.id), receivers, notices, priorDeletion: null, queuedGcObjectIds };
  });

  if (priorDeletion) return { messageId: row.id, deletedAt: priorDeletion.toISOString() };
  if (queuedGcObjectIds.length > 0) kickAttachmentLifecycleGcSweep(queuedGcObjectIds);
  await input.runtime?.purgeAgentInboxesForDeletedMessage?.({
    serverId: input.serverId,
    localChannelId: channel.id,
    storageChannelId: row.channelId,
    messageId: row.id,
    deletedAt: now.toISOString(),
    reason: "message_deleted",
  }).catch((error) => console.warn("Could not purge held agent inboxes for retracted delegated message", error));
  await pushMessageChangeNotices(notices, input.runtime);
  refreshDeletedMessageActivity(receivers);
  for (const id of [row.id, ...receiptIds]) await emitActionCardMessageUpdated(input.io, { id });
  await recordIntegrationAuditEventBestEffort({
    serverId: input.serverId,
    eventType: "assistant.send_as_owner.deleted",
    outcome: "success",
    source: "web",
    actor: { type: "human", id: input.userId },
    subject: { type: "agent", id: row.delegatedByAgentId },
    target: { type: "message", id: row.id },
    metadata: { messageId: row.id, channelId: row.channelId },
  });
  return { messageId: row.id, deletedAt: now.toISOString(), readBefore: { agents: notices.length } };
}

export async function revokeDeletedMessageDependents(
  tx: DatabaseExecutor, messageId: string, serverId: string, actor: { type: "user" | "agent"; id: string }, now: Date, reason: string,
): Promise<string[]> {
  // Its attachments go with it (task #6): every projection is revoked in the same
  // transaction, so no list, preview or download shows them again, and each
  // releases its hold on the bytes (attachment_object_holds). When Phase 2b
  // quarantine GC is enabled, newly unheld objects are queued for immediate
  // quarantine + active-bucket delete + two-pass edge purge.
  const revoked = await tx.update(attachments)
    .set({ revokedAt: now, revokedById: actor.id, revokedByType: actor.type, revokeReason: reason })
    .where(and(eq(attachments.messageId, messageId), isNull(attachments.revokedAt)))
    .returning({ id: attachments.id, objectId: attachments.objectId });
  const bound = revoked.filter((projection): projection is { id: string; objectId: string } => projection.objectId !== null);
  let queuedGcObjectIds: string[] = [];
  if (bound.length > 0) {
    await tx.insert(attachmentProjectionRevocations).values(bound.map((projection) => ({
      projectionId: projection.id,
      objectId: projection.objectId,
      hostMessageId: messageId,
      requestServerId: serverId,
      revokedById: actor.id,
      revokedByType: actor.type,
      reason: reason,
      revokedAt: now,
    }))).onConflictDoNothing();
    // Revoked projections no longer keep their bytes alive.
    await removeAttachmentObjectHoldsWithExecutor(tx, bound.map((projection) => ({
      holderType: "attachment" as const,
      holderId: projection.id,
      objectId: projection.objectId,
    })), now);
    queuedGcObjectIds = await enqueueUnheldObjectsForQuarantineGcWithExecutor(
      tx,
      bound.map((projection) => projection.objectId),
      now,
    );
  }
  // Reactions go too: a retracted message is a bare placeholder (task #6, Jasper).
  // Link previews need nothing: they are unfurled from the content, which is replaced.
  await tx.delete(messageReactions).where(eq(messageReactions.messageId, messageId));
  // So do the values someone submitted through an action card's form on it (form.v1:
  // user content, Tenny). Today's carriers are agent-sent, so none is retractable yet.
  await clearActionCardSubmittedInput(tx, messageId);
  return queuedGcObjectIds;
}
