import { withDiscoveredEnvelope } from "./messageShadowWrite";
import { insertForwardBody } from "./messageBodyWriter";
import { assertDmHumanPeersAreMembers } from "./dmSendPolicy";
import { randomUUID, createHash } from "node:crypto";
import { and, asc, eq, inArray, isNotNull, isNull, notInArray } from "drizzle-orm";
import { asServerId, currentDate, isSubConversationType, type ForwardedBundleAttachmentSnapshot } from "@botiverse/raft-shared";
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
import { lockComputedJointActor, lockJointPostingAuthority, managedBotCanUseJointEntry, resolveChannelActorContextsMany } from "../lib/channelActorPermissions";
import { isAllSystemChannel, isEnabledAllChannel, lockAndResolveMessageStorage } from "./channelService";
import { lockOrdinaryMessageExternalDeliveryAdmission } from "./externalDeliveryOutboxService";
import { classifyOrdinaryMessageExternalProjection } from "./ordinaryMessageExternalProjection";
import { jointIdsInLockOrder, resolveJointHumanMembershipScopes } from "./jointHumanMembershipAccess";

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

/**
 * Which persistence-time re-check refused a forward as `authority_changed`.
 * A closed, id-free vocabulary for traces only: never sent to clients.
 */
export type ForwardAuthorityReason =
  | "agent_not_live"
  | "server_member_missing"
  | "source_missing"
  | "source_other_server"
  | "source_deleted"
  | "source_all_disabled"
  | "source_not_member"
  | "source_joint_inactive"
  | "source_all_non_channel"
  | "source_delegated_dm_denied"
  | "destination_missing"
  | "posting_scope_missing"
  | "destination_other_server"
  | "destination_deleted"
  | "destination_archived"
  | "posting_scope_other_server"
  | "posting_scope_deleted"
  | "posting_scope_archived"
  | "destination_shape_mismatch"
  | "posting_scope_sub_conversation"
  | "posting_scope_all_disabled"
  | "destination_not_member"
  | "posting_scope_all_non_channel"
  | "destination_joint_inactive"
  | "destination_joint_storage_mismatch";

export class ForwardPersistenceError extends Error {
  constructor(
    readonly code: "authority_changed" | "source_attachment_changed" | "idempotency_conflict",
    readonly reason?: ForwardAuthorityReason,
  ) {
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

type ForwardAuthorityChannel = typeof channels.$inferSelect;

// Each check below is one clause of what used to be a single OR'ed `if`, in
// the same order, so the boolean outcome (and its short-circuit) is unchanged;
// only the first failing clause is now named.
function sourceAuthorityRefusal(
  channel: ForwardAuthorityChannel | undefined,
  requestServerId: string,
  joinedChannelIds: ReadonlySet<string>,
  activeJointByLocalId: ReadonlyMap<string, unknown>,
): ForwardAuthorityReason | null {
  if (!channel) return "source_missing";
  if (channel.serverId !== requestServerId) return "source_other_server";
  if (channel.deletedAt) return "source_deleted";
  if (isAllSystemChannel(channel) && !isEnabledAllChannel(channel)) return "source_all_disabled";
  if (channel.type !== "channel" && !joinedChannelIds.has(channel.id)) return "source_not_member";
  if (channel.type === "joint" && !activeJointByLocalId.has(channel.id)) return "source_joint_inactive";
  if (channel.name === "all" && channel.type !== "channel") return "source_all_non_channel";
  return null;
}

function destinationAuthorityRefusal(input: {
  destination: ForwardAuthorityChannel | undefined;
  postingScope: ForwardAuthorityChannel | undefined;
  destinationParentChannelId: string | null;
  requestServerId: string;
  destinationStorageChannelId: string;
  joinedChannelIds: ReadonlySet<string>;
  activeJointByLocalId: ReadonlyMap<string, { canonicalChannelId: string }>;
}): ForwardAuthorityReason | null {
  const { destination, postingScope, destinationParentChannelId, requestServerId } = input;
  if (!destination) return "destination_missing";
  if (!postingScope) return "posting_scope_missing";
  if (destination.serverId !== requestServerId) return "destination_other_server";
  if (destination.deletedAt) return "destination_deleted";
  if (destination.archivedAt) return "destination_archived";
  if (postingScope.serverId !== requestServerId) return "posting_scope_other_server";
  if (postingScope.deletedAt) return "posting_scope_deleted";
  if (postingScope.archivedAt) return "posting_scope_archived";
  if (isSubConversationType(destination.type) !== (destinationParentChannelId !== null)) return "destination_shape_mismatch";
  if (isSubConversationType(postingScope.type)) return "posting_scope_sub_conversation";
  if (isAllSystemChannel(postingScope) && !isEnabledAllChannel(postingScope)) return "posting_scope_all_disabled";
  if (!isEnabledAllChannel(postingScope) && !input.joinedChannelIds.has(postingScope.id)) return "destination_not_member";
  if (postingScope.name === "all" && postingScope.type !== "channel") return "posting_scope_all_non_channel";
  if (postingScope.type === "joint") {
    // A joint thread: its storage is the canonical thread, checked by the
    // route; here the local parent projection must still be active.
    if (destinationParentChannelId) {
      if (!input.activeJointByLocalId.has(postingScope.id)) return "destination_joint_inactive";
    } else if (input.activeJointByLocalId.get(postingScope.id)?.canonicalChannelId !== input.destinationStorageChannelId) {
      return "destination_joint_storage_mismatch";
    }
  }
  return null;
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
  /** Defaults to `"user"` (web). `"agent"` is an ordinary agent forwarding under its own identity (#wg-ax:#47). */
  senderType?: "user" | "agent";
  senderId: string;
  content: string;
  randomId: string;
  sourceMessageIds: string[];
  requestServerId: string;
  metadata: InternalForwardBundleMetadata;
}): Promise<{ message: typeof messages.$inferSelect; replayed: boolean }> {
  const senderType = input.senderType ?? "user";
  const fingerprint = fingerprintForward({
    destinationChannelId: input.destinationRequestChannelId,
    sourceMessageIds: input.sourceMessageIds,
    content: input.content,
  });

  const shadowMessageId = randomUUID();
  const projectionIds = new Map<number, string>();
  return withDiscoveredEnvelope(match => withChannelWriterFence(input.destinationRequestChannelId, async (tx) => {
    if (senderType === "agent") {
      // Lock the agent row BEFORE messages / channels / channel_agents so this
      // transaction matches deleteAgent's global order (agents -> messages ->
      // channels -> channel_agents) and cannot deadlock when forwarding to/from
      // a DM while deleteAgent soft-deletes the agent and its DMs.
      // FOR SHARE matches lockJointPostingAuthority so concurrent forwards by
      // the same agent do not serialize against each other.
      const [liveAgent] = await tx.select({ id: agents.id })
        .from(agents)
        .where(and(
          eq(agents.id, input.senderId),
          eq(agents.serverId, input.requestServerId),
          isNull(agents.deletedAt),
        )).limit(1).for("share");
      if (!liveAgent) throw new ForwardPersistenceError("authority_changed", "agent_not_live");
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
    //
    // A joint source is read by J membership (joint_channel_members for a
    // person), not by this server's channel_humans row, which a participant-
    // side member need not have. Its J is taken here, at the same place in
    // that order and the same way lockJointPostingAuthority takes the
    // destination's (lockComputedJointActor: server and member FOR SHARE,
    // the source-exit flag, then J's advisory lock, which every J membership
    // writer holds), so a removal from J serializes with this re-check. With
    // a joint source, every J involved (the destination's too) is taken in
    // joint id order first, so two forwards between the same two joints in
    // opposite directions cannot deadlock; the destination's is then
    // re-entered by lockJointPostingAuthority. The order is the shared one
    // (jointIdsInLockOrder) every multi-J writer uses.
    const jointSourceChannelIds = [...new Set(input.metadata.sourceAuthorityChannelIds)].filter((id) => {
      const channel = channelById.get(id);
      return channel?.type === "joint" && channel.serverId === input.requestServerId;
    });
    const destinationJointPosting = Boolean(destination && postingScope?.type === "joint");
    if (jointSourceChannelIds.length > 0) {
      const jointScopes = await resolveJointHumanMembershipScopes({
        localChannelIds: [...jointSourceChannelIds, ...(destinationJointPosting ? [postingScope!.id] : [])],
        serverId: asServerId(input.requestServerId),
      }, tx);
      // One projection per joint per server, so one scope per J id.
      const scopeByJointId = new Map([...jointScopes.values()].map((scope) => [scope.jointId as string, scope]));
      for (const jointId of jointIdsInLockOrder(scopeByJointId.keys())) {
        const scope = scopeByJointId.get(jointId)!;
        await lockComputedJointActor({
          serverId: input.requestServerId,
          channelId: scope.localChannelId,
          actorType: senderType,
          actorId: input.senderId,
          hostStanding: false,
        }, tx);
      }
    }
    if (destinationJointPosting) {
      await lockJointPostingAuthority(postingScope!.id, senderType, input.senderId, tx);
    }
    // An App Bot (a managed agent) reaches a forward too (the agent API's
    // messageForward, MANAGED_APP_BOT_CAPABILITIES "send"). It has no
    // server_agent_members row, so the ordinary context resolver never admits
    // it to a joint channel; a joint source is then authorized as
    // lockJointPostingAuthority authorizes its destination: its explicitly
    // joined entry, under the install/binding/agent/channel_agents share
    // locks of managedBotCanUseJointEntry, taken after J as there.
    let managedBotJointSourceAccess: string[] | null = null;
    if (senderType === "agent" && jointSourceChannelIds.length > 0) {
      const [identity] = await tx.select({ installId: agents.managedByAppInstallId }).from(agents)
        .where(eq(agents.id, input.senderId)).limit(1);
      if (identity?.installId) {
        managedBotJointSourceAccess = [];
        for (const channelId of jointSourceChannelIds) {
          if (await managedBotCanUseJointEntry({ serverId: input.requestServerId, channelId, agentId: input.senderId }, tx)) {
            managedBotJointSourceAccess.push(channelId);
          }
        }
      }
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
    } else {
      // FOR SHARE, as lockJointPostingAuthority takes this row: upgrading to
      // FOR UPDATE would deadlock concurrent forwards by the same person.
      const serverMember = await tx.select({ userId: serverMembers.userId }).from(serverMembers)
        .where(and(
          eq(serverMembers.serverId, input.requestServerId),
          eq(serverMembers.userId, input.senderId),
        )).limit(1).for("share");
      if (serverMember.length !== 1) throw new ForwardPersistenceError("authority_changed", "server_member_missing");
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
    // Membership as the rest of the server judges it: a joint channel by J
    // (resolveChannelActorContextsMany, read under the J locks above), never
    // its channel_humans / channel_agents row alone; any other channel by
    // that row. A joint posting scope was just authorized by
    // lockJointPostingAuthority (it throws otherwise), so it is not re-read.
    const jointSourceAccess = managedBotJointSourceAccess ?? (jointSourceChannelIds.length === 0 ? [] : [...(await resolveChannelActorContextsMany(
      input.requestServerId, jointSourceChannelIds, senderType, input.senderId, tx,
    )).values()].filter((context) => context.canAccessChannel).map((context) => context.channelId));
    const memberChannelIds = new Set([
      ...[...joinedChannelIds].filter((id) => channelById.get(id)?.type !== "joint"),
      ...jointSourceAccess,
      ...(destinationJointPosting ? [postingScope!.id] : []),
    ]);
    for (const sourceChannelId of input.metadata.sourceAuthorityChannelIds) {
      const channel = channelById.get(sourceChannelId);
      const reason = sourceAuthorityRefusal(channel, input.requestServerId, memberChannelIds, activeJointByLocalId);
      if (reason) throw new ForwardPersistenceError("authority_changed", reason);
    }
    const destinationReason = destinationAuthorityRefusal({
      destination,
      postingScope,
      destinationParentChannelId,
      requestServerId: input.requestServerId,
      destinationStorageChannelId: input.destinationStorageChannelId,
      joinedChannelIds: memberChannelIds,
      activeJointByLocalId,
    });
    // `!destination || !postingScope` is already named by destinationReason;
    // repeated here only so the compiler narrows both below.
    if (destinationReason || !destination || !postingScope) {
      throw new ForwardPersistenceError("authority_changed", destinationReason ?? "destination_missing");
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
        const projectionId = projectionIds.get(messagePosition) ?? randomUUID();
        projectionIds.set(messagePosition, projectionId);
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
    const insertRows = await insertForwardBody(tx, {
      channelId: destinationStorageChannelId,
      senderType,
      senderId: input.senderId,
      randomId: input.randomId,
      content: input.content,
      messageType: "chat",
      searchText: buildSearchText(input.content),
      actionMetadata: publicMetadata,
    }, shadowMessageId, match);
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
  }));
}
