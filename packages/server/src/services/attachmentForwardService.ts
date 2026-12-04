import { insertMessageBody } from "./messageBodyWriter";
import { lockAssistantDelegatedMessageAuthority } from "./assistantDelegatedMessageAuthority";
import { assertDmHumanPeersAreMembers } from "./dmSendPolicy";
import { randomUUID, createHash } from "node:crypto";
import { and, asc, eq, inArray, isNotNull, isNull, notInArray } from "drizzle-orm";
import { currentDate, isSubConversationType, type ForwardedBundleAttachmentSnapshot } from "@botiverse/raft-shared";
import { getDb, type DatabaseExecutor } from "../db/index";
import {
  agents,
  attachmentObjects,
  attachments,
  channelAgents,
  channelHumans,
  channels,
  jointChannels,
  jointChannelServers,
  messages,
  serverMembers,
  userChannelInboxStates,
} from "../db/schema";
import { buildSearchText } from "./searchTokenizer";
import { withChannelWriterFence } from "./channelConversionFenceService";
import { addAttachmentObjectHoldsWithExecutor } from "./attachmentObjectHoldService";
import { lockJointPostingAuthority } from "../lib/channelActorPermissions";
import { isAllSystemChannel, isEnabledAllChannel, lockAndResolveMessageStorage } from "./channelService";
import { lockOrdinaryMessageExternalDeliveryAdmission } from "./externalDeliveryOutboxService";
import { classifyOrdinaryMessageExternalProjection } from "./ordinaryMessageExternalProjection";
import { mayAssistantReadOwnerConversation, readableOwnerDmPolicy } from "./assistantDmScope";

type InternalForwardAttachmentSnapshot = {
  sourceProjectionId: string;
  filename: string;
  mimeType?: string | null;
};

type InternalForwardItem = Record<string, unknown> & {
  sourceHostMessageId: string;
  attachmentSnapshots?: InternalForwardAttachmentSnapshot[];
};

export type InternalForwardBundleMetadata = Record<string, unknown> & {
  kind: "forwarded-bundle";
  forwardedItems: InternalForwardItem[];
  sourceAuthorityChannelIds: string[];
};

export class ForwardPersistenceError extends Error {
  constructor(readonly code: "authority_changed" | "source_attachment_changed" | "idempotency_conflict") {
    super(code === "authority_changed"
      ? "Source or destination access changed before the forward committed"
      : code === "source_attachment_changed"
        ? "One or more source messages or attachments changed before the forward committed"
        : "This forward request id was already used for different content");
    this.name = "ForwardPersistenceError";
  }
}

function fingerprintForward(input: {
  destinationChannelId: string;
  sourceMessageIds: string[];
  content: string;
}): string {
  return createHash("sha256")
    .update(JSON.stringify(input))
    .digest("hex");
}

function metadataFingerprint(value: unknown): string | null {
  if (!value || typeof value !== "object") return null;
  const fingerprint = (value as { forwardRequestFingerprint?: unknown }).forwardRequestFingerprint;
  return typeof fingerprint === "string" ? fingerprint : null;
}

/**
 * Phase E forward persistence boundary.
 *
 * The destination message, its destination-owned projections, and the user
 * random-id idempotency record commit in one transaction. Source projections
 * and immutable objects are locked and revalidated immediately before the
 * destination rows are inserted; a revoked, rebound, missing, or non-active
 * source fails the whole transaction. Projection-only forwarding never writes
 * an attachment_object_charge row. Each destination's transaction takes a
 * reply's outbound admission locks: Joint posting authority, then the
 * external delivery admission right before the insert. The latter holds
 * nothing while the shared classifier keeps action-metadata messages (a
 * bundle) out of the external outbox.
 */
const SUBCONVERSATION_TYPES: Array<"thread" | "task"> = ["thread", "task"];

/**
 * A forward's channel rows FOR UPDATE (sources, destination, destination
 * parent), in two ordered statements: root channels in id order, then threads
 * and task conversations in id order. A send into a Joint thread locks the
 * parent before the thread (lockSendRouteAndResolveStorage); one
 * `WHERE id IN (...)` locked them in scan order, so a forward could hold the
 * parent and wait for the thread a send held while the send waited for the
 * parent (40P01). Pinned by jointThreadSendForwardLockOrder.realPg.test.ts.
 */
export async function lockForwardAuthorityChannels(tx: DatabaseExecutor, channelIds: readonly string[]) {
  if (channelIds.length === 0) return [];
  const ids = [...channelIds];
  const roots = await tx.select().from(channels)
    .where(and(inArray(channels.id, ids), notInArray(channels.type, SUBCONVERSATION_TYPES)))
    .orderBy(asc(channels.id))
    .for("update");
  const subconversations = await tx.select().from(channels)
    .where(and(inArray(channels.id, ids), inArray(channels.type, SUBCONVERSATION_TYPES)))
    .orderBy(asc(channels.id))
    .for("update");
  return [...roots, ...subconversations];
}

export async function persistForwardBundle(input: {
  destinationStorageChannelId: string;
  destinationRequestChannelId: string;
  /**
   * Set when the destination is a thread or task conversation: the channel
   * that holds it (this server's local face). Post authority is that
   * channel's, as for a reply; the conversation itself has no membership.
   */
  destinationParentChannelId?: string | null;
  /** Defaults to `"user"` (web + assistant-as-owner). `"agent"` is an ordinary agent forwarding under its own identity (#wg-ax:#47). */
  senderType?: "user" | "agent";
  senderId: string;
  content: string;
  randomId: string;
  sourceMessageIds: string[];
  requestServerId: string;
  metadata: InternalForwardBundleMetadata;
  /** RFC 077: an assistant forwarded this for its owner (`senderId`). Only valid with `senderType: "user"`. */
  delegatedByAgentId?: string;
}): Promise<{ message: typeof messages.$inferSelect; replayed: boolean }> {
  const senderType = input.senderType ?? "user";
  if (senderType === "agent" && input.delegatedByAgentId) {
    throw new Error("Agent native forwards cannot carry delegatedByAgentId");
  }
  const fingerprint = fingerprintForward({
    destinationChannelId: input.destinationRequestChannelId,
    sourceMessageIds: input.sourceMessageIds,
    content: input.content,
  });

  return withChannelWriterFence(input.destinationRequestChannelId, async (tx) => {
    if (senderType === "agent") {
      // Lock the agent row BEFORE messages / channels / channel_agents so this
      // transaction matches deleteAgent's global order (agents -> messages ->
      // channels -> channel_agents) and cannot deadlock when forwarding to/from
      // a DM while deleteAgent soft-deletes the agent and its DMs.
      // FOR SHARE matches lockJointPostingAuthority so concurrent forwards by
      // the same agent do not serialize against each other.
      const [liveAgent] = await tx.select({ id: agents.id, assistantOwnerUserId: agents.assistantOwnerUserId })
        .from(agents)
        .where(and(
          eq(agents.id, input.senderId),
          eq(agents.serverId, input.requestServerId),
          isNull(agents.deletedAt),
        )).limit(1).for("share");
      if (!liveAgent || liveAgent.assistantOwnerUserId) throw new ForwardPersistenceError("authority_changed");
    }

    const [existing] = await tx.select().from(messages).where(and(
      eq(messages.senderType, senderType),
      eq(messages.senderId, input.senderId),
      eq(messages.randomId, input.randomId),
    )).limit(1).for("update");
    if (existing) {
      if (
        existing.channelId !== input.destinationStorageChannelId
        || existing.content !== input.content
        || metadataFingerprint(existing.actionMetadata) !== fingerprint
      ) {
        throw new ForwardPersistenceError("idempotency_conflict");
      }
      return { message: existing, replayed: true };
    }

    const destinationParentChannelId = input.destinationParentChannelId ?? null;
    const authorityChannelIds = [...new Set([
      ...input.metadata.sourceAuthorityChannelIds,
      input.destinationRequestChannelId,
      ...(destinationParentChannelId ? [destinationParentChannelId] : []),
    ])];
    const authorityChannels = await lockForwardAuthorityChannels(tx, authorityChannelIds);
    // The storage id this forward inserts into, resolved now under the
    // destination row's lock (held FOR UPDATE just above, so the KEY SHARE
    // re-lock waits on nothing): lockAndResolveMessageStorage. The id the
    // caller resolved before the transaction is only compared below.
    const destinationStorageChannelId = await lockAndResolveMessageStorage(tx, input.destinationRequestChannelId);
    const channelById = new Map(authorityChannels.map((channel) => [channel.id, channel]));
    const destination = channelById.get(input.destinationRequestChannelId);
    // The channel whose membership admits the post: the destination itself,
    // or the channel holding a destination thread / task conversation.
    const postingScope = destinationParentChannelId ? channelById.get(destinationParentChannelId) : destination;
    // A reply's re-authorization of a Joint sender at the persistence boundary
    // (messageService.broadcastAndDeliver takes it before anything else it
    // locks). Here it follows the channel rows (already FOR UPDATE, so its
    // FOR SHARE re-lock waits on nothing) and precedes the joint projection,
    // member and channel membership rows below: the global order channel ->
    // server -> member -> joint (J) -> channel membership. It is given the
    // local root, not the destination: a Joint thread's local face carries no
    // parent pointer, so a walk up from it would stop before the joint row.
    if (destination && postingScope?.type === "joint") {
      await lockJointPostingAuthority(postingScope.id, senderType, input.senderId, tx);
    }
    const jointAuthorityChannelIds = authorityChannels
      .filter((channel) => channel.type === "joint")
      .map((channel) => channel.id);
    const activeJointRows = jointAuthorityChannelIds.length === 0 ? [] : await tx
      .select({
        localChannelId: jointChannelServers.localChannelId,
        canonicalChannelId: jointChannels.canonicalChannelId,
      })
      .from(jointChannelServers)
      .innerJoin(jointChannels, eq(jointChannels.id, jointChannelServers.jointChannelId))
      .where(and(
        inArray(jointChannelServers.localChannelId, jointAuthorityChannelIds),
        eq(jointChannelServers.serverId, input.requestServerId),
        eq(jointChannelServers.status, "active"),
        eq(jointChannels.status, "active"),
      ))
      .for("update");
    const activeJointByLocalId = new Map(activeJointRows.map((row) => [row.localChannelId, row]));
    if (senderType === "agent") {
      // Agent row was already locked FOR SHARE and verified at transaction start.
    } else if (input.delegatedByAgentId) {
      // The delegation fence takes Server -> member -> Agent before channel
      // membership rows. In particular, do not take member before Server.
      await lockAssistantDelegatedMessageAuthority(tx, {
        serverId: input.requestServerId, ownerUserId: input.senderId, agentId: input.delegatedByAgentId,
      });
    } else {
      // FOR SHARE, as lockJointPostingAuthority takes this row: upgrading to
      // FOR UPDATE would deadlock concurrent forwards by the same person.
      const serverMember = await tx.select({ userId: serverMembers.userId }).from(serverMembers)
        .where(and(
          eq(serverMembers.serverId, input.requestServerId),
          eq(serverMembers.userId, input.senderId),
        )).limit(1).for("share");
      if (serverMember.length !== 1) throw new ForwardPersistenceError("authority_changed");
    }
    const joinedChannelIds = senderType === "agent"
      ? new Set((await tx.select({ channelId: channelAgents.channelId }).from(channelAgents).where(and(
        eq(channelAgents.agentId, input.senderId),
        inArray(channelAgents.channelId, authorityChannelIds),
      )).for("update")).map((membership) => membership.channelId))
      : new Set((await tx.select({ channelId: channelHumans.channelId }).from(channelHumans).where(and(
        eq(channelHumans.userId, input.senderId),
        inArray(channelHumans.channelId, authorityChannelIds),
      )).for("update")).map((membership) => membership.channelId));
    for (const sourceChannelId of input.metadata.sourceAuthorityChannelIds) {
      const channel = channelById.get(sourceChannelId);
      if (
        !channel
        || channel.serverId !== input.requestServerId
        || channel.deletedAt
        || (isAllSystemChannel(channel) && !isEnabledAllChannel(channel))
        || (channel.type !== "channel" && !joinedChannelIds.has(channel.id))
        || (channel.type === "joint" && !activeJointByLocalId.has(channel.id))
        || (channel.name === "all" && channel.type !== "channel")
      ) {
        throw new ForwardPersistenceError("authority_changed");
      }
    }
    // RFC 077: an assistant forwarding for its owner reads its sources as the
    // delegated actor (buildForwardedBundleMetadata); re-checked here, so a
    // DM switch turned off since then refuses a DM source.
    if (senderType === "user" && input.delegatedByAgentId) {
      const policy = await readableOwnerDmPolicy({ agentId: input.delegatedByAgentId, serverId: input.requestServerId, ownerUserId: input.senderId });
      for (const sourceChannelId of input.metadata.sourceAuthorityChannelIds) {
        if (!await mayAssistantReadOwnerConversation(policy, channelById.get(sourceChannelId)!)) {
          throw new ForwardPersistenceError("authority_changed");
        }
      }
    }
    if (
      !destination
      || !postingScope
      || destination.serverId !== input.requestServerId
      || destination.deletedAt
      || destination.archivedAt
      || postingScope.serverId !== input.requestServerId
      || postingScope.deletedAt
      || postingScope.archivedAt
      || isSubConversationType(destination.type) !== (destinationParentChannelId !== null)
      || isSubConversationType(postingScope.type)
      || (isAllSystemChannel(postingScope) && !isEnabledAllChannel(postingScope))
      || (!isEnabledAllChannel(postingScope) && !joinedChannelIds.has(postingScope.id))
      || (postingScope.name === "all" && postingScope.type !== "channel")
      || (postingScope.type === "joint" && (destinationParentChannelId
        // A joint thread: its storage is the canonical thread, checked by the
        // route; here the local parent projection must still be active.
        ? !activeJointByLocalId.has(postingScope.id)
        : activeJointByLocalId.get(postingScope.id)?.canonicalChannelId !== input.destinationStorageChannelId))
    ) {
      throw new ForwardPersistenceError("authority_changed");
    }

    const sourceProjectionIds = input.metadata.forwardedItems.flatMap((item) =>
      (item.attachmentSnapshots ?? []).map((snapshot) => snapshot.sourceProjectionId)
    );
    const uniqueProjectionIds = [...new Set(sourceProjectionIds)];
    if (uniqueProjectionIds.length !== sourceProjectionIds.length) {
      throw new ForwardPersistenceError("source_attachment_changed");
    }

    const sourceHostMessageIds = input.metadata.forwardedItems.map((item) => item.sourceHostMessageId);
    if (new Set(sourceHostMessageIds).size !== sourceHostMessageIds.length) {
      throw new ForwardPersistenceError("source_attachment_changed");
    }
    const lockedSourceMessages = await tx.select().from(messages)
      .where(inArray(messages.id, sourceHostMessageIds))
      .for("update");
    const sourceMessageById = new Map(lockedSourceMessages.map((message) => [message.id, message]));
    for (const item of input.metadata.forwardedItems) {
      const message = sourceMessageById.get(item.sourceHostMessageId);
      if (
        !message
        || message.messageType !== "chat"
        || message.content !== item.contentSnapshot
        || message.createdAt.toISOString() !== item.sourceCreatedAt
      ) {
        throw new ForwardPersistenceError("source_attachment_changed");
      }
    }

    const sourceMappings = uniqueProjectionIds.length === 0 ? [] : await tx
      .select({ id: attachments.id, objectId: attachments.objectId })
      .from(attachments)
      .where(inArray(attachments.id, uniqueProjectionIds));
    const objectIds = [...new Set(
      sourceMappings.map((projection) => projection.objectId).filter((id): id is string => !!id),
    )].sort();
    const objects = objectIds.length === 0 ? [] : await tx
      .select()
      .from(attachmentObjects)
      .where(inArray(attachmentObjects.id, objectIds))
      .orderBy(asc(attachmentObjects.id))
      .for("update");
    const objectById = new Map(objects.map((object) => [object.id, object]));
    const sourceProjections = uniqueProjectionIds.length === 0 ? [] : await tx
      .select()
      .from(attachments)
      .where(inArray(attachments.id, uniqueProjectionIds))
      .orderBy(asc(attachments.id))
      .for("update");
    const sourceById = new Map(sourceProjections.map((projection) => [projection.id, projection]));

    const destinationProjectionRows: Array<typeof attachments.$inferInsert> = [];
    let messagePosition = 0;
    const forwardedItems = input.metadata.forwardedItems.map((item) => {
      const { sourceHostMessageId, ...publicItem } = item;
      const attachmentSnapshots = (item.attachmentSnapshots ?? []).map((snapshot) => {
        const source = sourceById.get(snapshot.sourceProjectionId);
        const object = source ? objectById.get(source.objectId) : null;
        if (
          !source
          || !source.messageId
          || source.revokedAt
          || source.pendingChannelId
          || !object
          || object.lifecycleState !== "active"
          || source.messageId !== sourceHostMessageId
        ) {
          throw new ForwardPersistenceError("source_attachment_changed");
        }
        const projectionId = randomUUID();
        destinationProjectionRows.push({
          id: projectionId,
          objectId: object.id,
          messageId: null,
          pendingChannelId: destinationStorageChannelId,
          createdById: input.senderId,
          createdByType: senderType,
          messagePosition: messagePosition++,
          channelId: destinationStorageChannelId,
          uploaderId: object.uploaderId,
          uploaderType: object.uploaderType,
          filename: snapshot.filename,
        });
        return {
          id: projectionId,
          filename: snapshot.filename,
          mimeType: object.mimeType,
          sizeBytes: object.sizeBytes,
          width: object.width,
          height: object.height,
        } satisfies ForwardedBundleAttachmentSnapshot;
      });
      return {
        ...publicItem,
        attachmentSnapshots,
        attachmentPolicy: attachmentSnapshots.length > 0 ? "projected" : "excluded",
      };
    });
    const { sourceAuthorityChannelIds: _sourceAuthorityChannelIds, ...metadataWithoutAuthorityInputs } = input.metadata;
    const publicMetadata = {
      ...metadataWithoutAuthorityInputs,
      forwardedItems,
      forwardRequestFingerprint: fingerprint,
    };

    // A reply's outbound (Slack Bridge) admission, right before the insert as
    // a reply takes it, with the decision the shared classifier gives this
    // message. Its authority row is a Joint thread's local parent, otherwise
    // the requested conversation (messageService.broadcastAndDeliver).
    await lockOrdinaryMessageExternalDeliveryAdmission({
      executor: tx,
      authorityChannelId: destinationParentChannelId && destinationStorageChannelId !== input.destinationRequestChannelId
        ? destinationParentChannelId
        : input.destinationRequestChannelId,
      requestedChannelId: input.destinationRequestChannelId,
      canonicalConversationId: destinationStorageChannelId,
      decision: classifyOrdinaryMessageExternalProjection({ senderType, messageType: "chat", actionMetadata: publicMetadata }),
    });
    if (postingScope.type === "dm") {
      await assertDmHumanPeersAreMembers(tx, destinationStorageChannelId, senderType, input.senderId);
    }
    const insertRows = await insertMessageBody(tx, {
      channelId: destinationStorageChannelId,
      senderType,
      senderId: input.senderId,
      randomId: input.randomId,
      content: input.content,
      messageType: "chat",
      searchText: buildSearchText(input.content),
      actionMetadata: publicMetadata,
      ...(senderType === "user" && input.delegatedByAgentId ? { delegatedByAgentId: input.delegatedByAgentId } : {}),
    }).onConflictDoNothing().returning();
    const [message] = insertRows;
    if (!message) {
      throw new ForwardPersistenceError("idempotency_conflict");
    }

    if (destinationProjectionRows.length > 0) {
      await tx.insert(attachments).values(destinationProjectionRows.map((projection) => ({
        ...projection,
        messageId: message.id,
        pendingChannelId: null,
      })));
      // Each forwarded copy holds the shared bytes on its own; the source
      // objects are locked FOR UPDATE and checked active above.
      await addAttachmentObjectHoldsWithExecutor(tx, destinationProjectionRows.map((projection) => ({
        holderType: "attachment" as const,
        holderId: projection.id!,
        objectId: projection.objectId,
      })));
    }
    await tx.update(userChannelInboxStates)
      .set({ doneAt: null, updatedAt: currentDate() })
      .where(and(
        eq(userChannelInboxStates.channelId, destinationStorageChannelId),
        isNotNull(userChannelInboxStates.doneAt),
      ));
    return { message, replayed: false };
  });
}
