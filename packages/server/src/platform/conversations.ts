// Platform entry point: conversations as an app's object homes. Resolving an
// agent's `target` to a top-level conversation it can see and the home an
// object put there names, a conversation id (a thread's: its parent) to the
// top-level conversation it is part of, a conversation id to one a person
// can see now, or may post in now (and the home it names), the agent-facing target of a
// conversation (`#channel`, `dm:@peer`), a conversation's name as a person
// sees it (a DM by its peer), its members (and whether one actor is on its
// roster), and whether guests are in it or may read it. A
// home in a joint channel is the joint's canonical channel, never a server's
// projection of it; each server names it by its own projection
// (services/visibilityService jointHomeProjections). The target grammar, DM
// peers, guests' access and channel access are core's
// (services/channelService).
import { and, eq, gte, inArray, isNull, lt } from "drizzle-orm";
import { isGuestRole, taskRefConversationTarget, type ChannelLoungeAgent, type ServerId, type ServerRole } from "@botiverse/raft-shared";
import { getDb, type DatabaseExecutor } from "../db/index";
import { channelHumans, channels, messageMentions, messages, serverMembers, servers } from "../db/schema";
import { channelActorHasCapability, jointRemovesAnyMember, resolveChannelActorContext } from "../lib/channelActorPermissions";
import { UUID_RE, uuidShortIdRange } from "../lib/messageId";
import { getAgentMemberRoles } from "../services/serverService";
import * as channelService from "../services/channelService";
import { getLoungeAgentNames, resolveLoungeRefs } from "../services/agentLoungeService";
import { DmTargetResolutionError } from "../services/dmTargetResolutionError";
import { renderRelatedTargets } from "../services/agentInboxItems";
import { isChannelReadOnlyByBillingFeature, isChannelReadOnlyByQuota } from "../services/planService";
import { canView, jointHomeProjections, localConversationIds, type VisibleRootType } from "../services/visibilityService";

/**
 * Channel-tier authority for managing agent followers on a conversation-homed object (#proj-workspace:#515):
 * reuses the exact thread follower management rule (`getChannelMembershipAuthorityChannelId`,
 * `channelActorHasCapability("removeChannelMembers", "agent")`, and `jointRemovesAnyMember` for joint channels).
 */
export async function conversationAgentFollowerManagement(
  reader: ConversationReader,
  homeChannelId: string,
  opts?: { executor?: DatabaseExecutor },
): Promise<{ managesOwnServer: boolean; managesAnyServer: boolean }> {
  const executor = opts?.executor;
  const localChannelId = (await localConversationIds(reader.serverId, [homeChannelId])).get(homeChannelId) ?? null;
  if (!localChannelId) return { managesOwnServer: false, managesAnyServer: false };
  const authorityChannelId = await channelService.getChannelMembershipAuthorityChannelId(localChannelId, executor);
  if (!authorityChannelId) return { managesOwnServer: false, managesAnyServer: false };
  const authority = await resolveChannelActorContext(reader.serverId, authorityChannelId, "user", reader.userId, executor);
  if (!authority) return { managesOwnServer: false, managesAnyServer: false };
  const managesOwnServer = channelActorHasCapability(authority, "removeChannelMembers", "agent");
  const managesAnyServer = managesOwnServer && (authority.channelType !== "joint" || jointRemovesAnyMember(authority));
  return { managesOwnServer, managesAnyServer };
}

/** The top-level conversation types an object may be homed in. */
export type ConversationType = VisibleRootType;

const CONVERSATION_TYPES: ReadonlySet<string> = new Set<ConversationType>(["channel", "private", "dm", "joint"]);

/** An agent acting in its server. */
export interface ConversationAgent {
  agentId: string;
  serverId: ServerId;
}

/** A person reading in a server. */
export interface ConversationReader {
  userId: string;
  serverId: ServerId;
}

/** A `target` resolved to a top-level conversation; a thread target names its parent. */
export interface ResolvedConversationTarget {
  /** The conversation, as the agent's server has it (a joint by the server's projection). */
  conversationId: string;
  /**
   * The home an object put in this conversation names: the conversation
   * itself, or for a joint projection the joint's canonical channel, so that
   * the object is the joint's on every server in it.
   */
  homeChannelId: string;
  /** The conversation's own target (`#channel`, `dm:@peer`), without a thread or task suffix. */
  target: string;
  /** The thread's short id when the target was a thread. */
  homeFromThread: string | null;
  /** The full UUID suffix when the target named a 36-char thread/message id. */
  homeFromThreadFullId?: string | null;
  /** The task ref (`#channel:#7`, `dm:@peer:#7`, `lounge:@agent:#7`) when the target was a task ref. */
  homeFromTask?: string | null;
}

/**
 * A conversation target for homing and listing (never for posting messages):
 * `#channel`, `dm:@peer`, `lounge:@agent`, a thread target
 * (`#channel:<shortid>`, `dm:@peer:<shortid>`), or a task ref
 * (`#channel:#7`, `dm:@peer:#7`, `lounge:@agent:#7`), each naming its parent
 * conversation; `homeFromThread` keeps the thread's short id, `homeFromTask`
 * keeps the task ref. Null when the agent can't see the conversation, or the
 * target is malformed or names an ambiguous DM peer. Neither the thread nor
 * the task itself is looked up: the suffix is stripped by syntax alone so
 * non-existent task numbers produce the same answer as live ones.
 */
export async function resolveConversationTarget(agent: ConversationAgent, target: string): Promise<ResolvedConversationTarget | null> {
  const trimmed = target.trim();
  const taskConversation = taskRefConversationTarget(trimmed);
  const { baseRef, threadShortId, threadFullId } = taskConversation !== null
    ? { baseRef: taskConversation, threadShortId: null, threadFullId: undefined }
    : channelService.parseChannelRef(trimmed);
  let resolved: Awaited<ReturnType<typeof channelService.resolveChannelByName>>;
  try {
    resolved = await channelService.resolveChannelByName(agent.serverId, agent.agentId, baseRef);
  } catch (error) {
    // An ambiguous or malformed DM peer is not a conversation the agent can name.
    if (error instanceof DmTargetResolutionError) return null;
    throw error;
  }
  if (!resolved || resolved.type === "thread") return null;
  const access = resolved.type === "joint" ? await channelService.resolveChannelAccess({ serverId: agent.serverId, channelId: resolved.channelId }) : null;
  if (resolved.type === "joint" && access?.kind !== "joint") return null;
  return {
    conversationId: resolved.channelId,
    homeChannelId: access?.canonicalChannelId ?? resolved.channelId,
    target: baseRef,
    homeFromThread: threadShortId,
    homeFromThreadFullId: threadFullId ?? null,
    homeFromTask: taskConversation !== null ? trimmed : null,
  };
}

/**
 * The human member(s) of a live DM conversation in `serverId` who still stand
 * in `serverId` (empty for any non-DM conversation). Used by an app creating a
 * v1 object in a DM to auto-follow its human participant.
 */
export async function dmHumanPeers(
  serverId: ServerId,
  conversationId: string,
  opts?: { executor?: DatabaseExecutor },
): Promise<string[]> {
  if (!UUID_RE.test(conversationId)) return [];
  const db = opts?.executor ?? getDb();
  const rows = await db
    .select({ userId: channelHumans.userId })
    .from(channels)
    .innerJoin(channelHumans, eq(channelHumans.channelId, channels.id))
    .innerJoin(serverMembers, and(eq(serverMembers.serverId, serverId), eq(serverMembers.userId, channelHumans.userId)))
    .where(and(eq(channels.id, conversationId), eq(channels.serverId, serverId), eq(channels.type, "dm"), isNull(channels.deletedAt)));
  return [...new Set(rows.map((row) => row.userId))];
}

/**
 * The humans who initiated or @-mentioned `agentId` in a thread of
 * `conversationId` named by `threadShortId` (and optional `threadFullId`):
 * the thread root message's human author (even before any reply creates the
 * thread channel), plus humans whose replies in that thread @-mentioned
 * `agentId`.
 */
export async function threadInitiatorHumans(
  input: {
    serverId: ServerId;
    agentId: string;
    conversationId: string;
    threadShortId: string;
    threadFullId?: string | null;
  },
  opts?: { executor?: DatabaseExecutor },
): Promise<string[]> {
  if (!UUID_RE.test(input.conversationId)) return [];
  const db = opts?.executor ?? getDb();
  const shortId = input.threadShortId.toLowerCase();
  const fullId = input.threadFullId && UUID_RE.test(input.threadFullId) ? input.threadFullId.toLowerCase() : null;
  const bounds = uuidShortIdRange(shortId);

  const projections = await jointHomeProjections([input.serverId], { localChannelIds: [input.conversationId], executor: db });
  const rootChannelIds = [...new Set([input.conversationId, ...projections.map((p) => p.canonicalChannelId)])];

  const rootMatches = await db
    .select({ id: messages.id, senderType: messages.senderType, senderId: messages.senderId })
    .from(messages)
    .where(and(
      inArray(messages.channelId, rootChannelIds),
      isNull(messages.deletedAt),
      fullId
        ? eq(messages.id, fullId)
        : and(gte(messages.id, bounds.lower), ...(bounds.upper ? [lt(messages.id, bounds.upper)] : [])),
    ))
    .limit(2);

  let rootMessage = rootMatches.length === 1 ? rootMatches[0]! : null;
  let threadChannelIds: string[] = [];

  if (rootMessage) {
    const threadRows = await db
      .select({ id: channels.id })
      .from(channels)
      .where(and(eq(channels.type, "thread"), eq(channels.parentMessageId, rootMessage.id), isNull(channels.deletedAt)));
    threadChannelIds = threadRows.map((row) => row.id);
  } else {
    // Fallback: suffix may be the thread channel's own UUID prefix (`threadId=`).
    const candidateThreads = await db
      .select()
      .from(channels)
      .where(and(
        eq(channels.serverId, input.serverId),
        eq(channels.type, "thread"),
        isNull(channels.deletedAt),
        fullId
          ? eq(channels.id, fullId)
          : and(gte(channels.id, bounds.lower), ...(bounds.upper ? [lt(channels.id, bounds.upper)] : [])),
      ))
      .limit(2);
    if (candidateThreads.length === 1) {
      const parent = await channelService.resolveThreadParent(candidateThreads[0]!);
      if (parent && parent.parentChannelId === input.conversationId) {
        threadChannelIds = [candidateThreads[0]!.id];
        if (parent.parentMessageId) {
          const [foundRoot] = await db
            .select({ id: messages.id, senderType: messages.senderType, senderId: messages.senderId })
            .from(messages)
            .where(and(eq(messages.id, parent.parentMessageId), isNull(messages.deletedAt)))
            .limit(1);
          rootMessage = foundRoot ?? null;
        }
      }
    }
  }

  const humans = new Set<string>();
  if (rootMessage?.senderType === "user" && UUID_RE.test(rootMessage.senderId)) {
    humans.add(rootMessage.senderId);
  }
  if (threadChannelIds.length > 0) {
    const mentioners = await db
      .select({ senderId: messages.senderId })
      .from(messages)
      .innerJoin(messageMentions, eq(messageMentions.messageId, messages.id))
      .where(and(
        inArray(messages.channelId, threadChannelIds),
        eq(messages.senderType, "user"),
        isNull(messages.deletedAt),
        eq(messageMentions.targetType, "agent"),
        eq(messageMentions.targetId, input.agentId),
        eq(messageMentions.notifiableAtSend, true),
      ));
    for (const row of mentioners) {
      if (UUID_RE.test(row.senderId)) humans.add(row.senderId);
    }
  }
  return [...humans];
}

/**
 * Homes (conversation ids an object names) as conversations of `serverId`:
 * a joint's canonical channel (or another server's projection) by the
 * server's active projection (visibilityService localConversationIds, beside
 * jointHomeProjections, so core's agent inbox maps a notice's conversation by
 * the same rule).
 */
export { localConversationIds };

/**
 * Of these homes, the ones a resolver left unnamed (absent from `resolved`,
 * as agentConversationRefs and conversationNames leave them) that are a
 * joint's storage channel: a joint the reader's server has no active
 * projection of. Such a home is shown as UNRESOLVED_JOINT_HOME, never by the
 * storage channel's id or name (`joint-storage-…`). No query when every home
 * resolved.
 */
export async function unresolvedJointHomes(homeChannelIds: readonly string[], resolved: ReadonlyMap<string, unknown>): Promise<Set<string>> {
  const unresolved = [...new Set(homeChannelIds.filter((id) => !resolved.has(id) && UUID_RE.test(id)))];
  if (unresolved.length === 0) return new Set();
  const rows = await getDb().select({ id: channels.id }).from(channels).innerJoin(servers, eq(servers.id, channels.serverId))
    .where(and(inArray(channels.id, unresolved), eq(servers.kind, "joint_storage")));
  return new Set(rows.map((row) => row.id));
}

/**
 * A joint home no projection of the reader's server names
 * (unresolvedJointHomes): no id to open, no name (a person's client says
 * "Shared channel" in the reader's language), a joint; for an agent, no
 * target either.
 */
export const UNRESOLVED_JOINT_HOME = { id: null, name: "", type: "joint", target: null } as const;

/**
 * Id, type and agent-facing target of homes as conversations of the agent's
 * server (localConversationIds: a joint's canonical channel by the server's
 * projection), for this agent (a DM by `dm:@peer` as the agent names it,
 * null when it can't); absent for a deleted channel, another server's, or
 * one that is not a top-level conversation.
 */
export async function agentConversationRefs(
  agent: ConversationAgent,
  homeChannelIds: readonly string[],
): Promise<Map<string, { id: string; type: ConversationType; target: string | null }>> {
  const local = await localConversationIds(agent.serverId, homeChannelIds);
  const rows = local.size === 0 ? [] : await getDb().select({ id: channels.id, name: channels.name, type: channels.type }).from(channels).where(and(
    inArray(channels.id, [...new Set(local.values())]),
    eq(channels.serverId, agent.serverId),
    isNull(channels.deletedAt),
  ));
  const dmRefs = await channelService.resolveAgentFacingDmRefs(
    agent.serverId,
    agent.agentId,
    rows.filter((row) => row.type === "dm").map((row) => row.id),
  );
  const byId = new Map<string, { id: string; type: ConversationType; target: string | null }>();
  for (const row of rows) {
    if (!CONVERSATION_TYPES.has(row.type)) continue;
    const type = row.type as ConversationType;
    byId.set(row.id, { id: row.id, type, target: type === "dm" ? dmRefs.get(row.id) ?? null : `#${row.name}` });
  }
  return homeRefs(local, byId);
}

/**
 * How the agent addresses each of these conversations now, by conversation
 * id, for the ones it can open (absent otherwise): sub-conversations too, a
 * thread as `<parent>:<msg8>` and a task conversation as `<board>:#<n>`.
 * The names an agent's inbox shows a notice's related conversation by
 * (services/agentInboxItems renderRelatedTargets), so a notice that names
 * its conversation and the inbox row agree, and the check an app's delivery
 * guard needs for a notice about a conversation.
 */
export function agentConversationTargets(agent: ConversationAgent, conversationIds: readonly string[]): Promise<Map<string, string>> {
  return renderRelatedTargets(agent.serverId, agent.agentId, conversationIds);
}

/** Local, live members who pass normal message delivery's channel check.
 * A public channel remains readable after leaving its roster, but leaving
 * the server itself revokes notices, including notices already queued. */
export async function currentConversationNoticeRecipients(
  serverId: string,
  localChannelId: string,
  agentIds: readonly string[],
  executor?: DatabaseExecutor,
): Promise<Set<string>> {
  const members = await getAgentMemberRoles(serverId, agentIds, executor);
  return channelService.filterAgentsWithChannelAccess(localChannelId, [...members.keys()]);
}

/** Each home's entry, by the conversation it is on the server. */
function homeRefs<T>(local: ReadonlyMap<string, string>, byId: ReadonlyMap<string, T>): Map<string, T> {
  const refs = new Map<string, T>();
  for (const [home, id] of local) {
    const ref = byId.get(id);
    if (ref) refs.set(home, ref);
  }
  return refs;
}

/** A home as the reader names it; a DM also carries its peer's display name, as the sidebar labels it, and who the peer is. */
export type ConversationName = { id: string; name: string; type: ConversationType; peerDisplayName?: string; peer?: { type: "user" | "agent"; id: string }; archived: boolean; loungeAgent?: ChannelLoungeAgent };

/**
 * Id, name and type of homes as conversations of the reader's server
 * (localConversationIds: a joint's canonical channel by the server's
 * projection) as the reader sees them (a DM by its peer's name, every DM in
 * one batch), deleted ones of the server included; absent for another
 * server's, or one that is not a top-level conversation.
 */
export async function conversationNames(
  reader: ConversationReader,
  homeChannelIds: readonly string[],
): Promise<Map<string, ConversationName>> {
  const local = await localConversationIds(reader.serverId, homeChannelIds);
  const rows = local.size === 0 ? [] : await getDb().select({ id: channels.id, name: channels.name, type: channels.type, archivedAt: channels.archivedAt }).from(channels)
    .where(and(inArray(channels.id, [...new Set(local.values())]), eq(channels.serverId, reader.serverId)));
  const [peers, lounges] = await Promise.all([
    channelService.getReadableDMPeersForUser(rows.filter((row) => row.type === "dm").map((row) => row.id), reader.userId),
    // An Agent Lounge by its agent, never its slug (ChannelLoungeAgent, #triage:#789): one query for all.
    resolveLoungeRefs(rows.filter((row) => row.type === "channel").map((row) => row.id)),
  ]);
  const byId = new Map<string, ConversationName>();
  for (const row of rows) {
    if (!CONVERSATION_TYPES.has(row.type)) continue;
    const type = row.type as ConversationType;
    const peer = type === "dm" ? peers.get(row.id) : undefined;
    byId.set(row.id, { id: row.id, name: peer?.name ?? row.name, type, ...(peer?.displayName ? { peerDisplayName: peer.displayName } : {}), ...(peer ? { peer: { type: peer.type, id: peer.id } } : {}), archived: row.archivedAt !== null, ...(lounges.has(row.id) ? { loungeAgent: lounges.get(row.id)! } : {}) });
  }
  return homeRefs(local, byId);
}

/**
 * The top-level conversation a conversation id of `serverId` is part of, and
 * its type: a channel, private channel, DM or joint projection is its own; a
 * thread or task conversation is its parent's (`parent_channel_id`). Null
 * when it isn't a live conversation of that server, or a sub-conversation
 * without a live top-level parent there. Says nothing about who may see it:
 * the caller checks that (platform/visibility canViewHomes).
 */
export async function topLevelConversationOf(
  serverId: ServerId,
  channelId: string,
): Promise<{ conversationId: string; type: ConversationType } | null> {
  type Row = { id: string; type: string; parentChannelId: string | null };
  const row = async (id: string): Promise<Row | null> => {
    const [found] = await getDb().select({ id: channels.id, type: channels.type, parentChannelId: channels.parentChannelId }).from(channels)
      .where(and(eq(channels.id, id), eq(channels.serverId, serverId), isNull(channels.deletedAt))).limit(1);
    return found ?? null;
  };
  let conversation = await row(channelId);
  if (conversation && !CONVERSATION_TYPES.has(conversation.type)) {
    conversation = conversation.parentChannelId ? await row(conversation.parentChannelId) : null;
  }
  if (!conversation || !CONVERSATION_TYPES.has(conversation.type)) return null;
  return { conversationId: conversation.id, type: conversation.type as ConversationType };
}

/**
 * The home an object put in this top-level conversation of `serverId` names
 * (as readableOf has it, for any reader): the conversation itself, or for a
 * joint projection the joint's canonical channel. Null when it isn't a live
 * top-level conversation of that server (a thread's or task's id included),
 * or a joint projection has no active joint. Says nothing about who may see
 * it: the caller has checked that (an app that found a message there with
 * platform/messages messageSource).
 */
export async function conversationHome(serverId: ServerId, conversationId: string): Promise<string | null> {
  if (!UUID_RE.test(conversationId)) return null;
  const conversation = await topLevelConversationOf(serverId, conversationId);
  if (!conversation || conversation.conversationId !== conversationId) return null;
  if (conversation.type !== "joint") return conversationId;
  const joint = (await channelService.resolveChannelAccessMany({ serverId, channelIds: [conversationId] })).get(conversationId);
  return joint?.kind === "joint" ? joint.canonicalChannelId : null;
}

/** A conversation a person can see now, and the home an object put there names. */
export interface ReadableConversation {
  /** The top-level conversation, as the reader's server has it (a joint by the server's projection). */
  conversationId: string;
  type: ConversationType;
  /** The conversation itself, or for a joint projection the joint's canonical channel (as ResolvedConversationTarget). */
  homeChannelId: string;
}

/**
 * Of live top-level conversations of the reader's server, those the reader
 * can see now, by core's channel access (visibilityService canView, as
 * conversationMembers checks it), with the home an object put there names:
 * for a joint projection the joint's canonical channel
 * (channelService resolveChannelAccessMany, as resolveConversationTarget has
 * it); a joint projection with no active joint isn't one. The one rule of
 * readableConversation and readableConversations, in a constant number of
 * queries however many are asked.
 */
async function readableOf(reader: ConversationReader, conversations: ReadonlyArray<{ conversationId: string; type: ConversationType }>): Promise<ReadableConversation[]> {
  const visible = await canView({ type: "user", id: reader.userId, serverId: reader.serverId }, conversations.map(({ conversationId }) => ({ kind: "conversation", channelId: conversationId })));
  const seen = conversations.filter((_, index) => visible[index]);
  const access = await channelService.resolveChannelAccessMany({ serverId: reader.serverId, channelIds: seen.filter(({ type }) => type === "joint").map(({ conversationId }) => conversationId) });
  return seen.flatMap((conversation) => {
    if (conversation.type !== "joint") return [{ ...conversation, homeChannelId: conversation.conversationId }];
    const joint = access.get(conversation.conversationId);
    return joint?.kind === "joint" ? [{ ...conversation, homeChannelId: joint.canonicalChannelId }] : [];
  });
}

/**
 * A conversation id of the reader's server (a thread's or task's: its
 * parent, topLevelConversationOf) as a conversation the reader can see now,
 * and the home an object put there names (readableOf). Null when it isn't a
 * live conversation of that server, the reader can't see it, or a joint
 * projection has no active joint (and for an id that isn't one): one answer
 * for every reason.
 */
export async function readableConversation(reader: ConversationReader, channelId: string): Promise<ReadableConversation | null> {
  if (!UUID_RE.test(channelId)) return null;
  const conversation = await topLevelConversationOf(reader.serverId, channelId);
  if (!conversation) return null;
  const [readable] = await readableOf(reader, [conversation]);
  return readable ?? null;
}

/**
 * A top-level conversation of the reader's server the person may post in now,
 * and the home an object put there names (a joint projection: the joint's
 * canonical channel, as readableOf). The rule core's own send makes for that
 * person (routes/messages.ts createHumanMessage), the one an app's message
 * as the reader is held to (services/firstPartyAppMessages postMessageAsReader):
 * a live conversation of that server, not a thread or task (a thread is named
 * by its root, never as a place), that the person can read
 * (canUserAccessChannel) and post to (canUserPostToChannel), not archived and
 * not read-only by the plan. Null for every other case (and for an id that
 * isn't one): one answer for every reason.
 */
export async function postableConversation(reader: ConversationReader, conversationId: string): Promise<ReadableConversation | null> {
  if (!UUID_RE.test(conversationId)) return null;
  const channel = await channelService.getChannel(conversationId);
  if (!channel || channel.serverId !== reader.serverId || channel.deletedAt || !CONVERSATION_TYPES.has(channel.type)) return null;
  if (!await channelService.canUserAccessChannel(channel.id, reader.userId, reader.serverId)) return null;
  if (!await channelService.canUserPostToChannel(channel.id, reader.userId)) return null;
  if (channel.archivedAt) return null;
  if (await isChannelReadOnlyByBillingFeature(channel.id, reader.serverId) || await isChannelReadOnlyByQuota(channel.id, reader.serverId)) return null;
  const type = channel.type as ConversationType;
  if (type !== "joint") return { conversationId: channel.id, type, homeChannelId: channel.id };
  const access = await channelService.resolveChannelAccess({ serverId: reader.serverId, channelId: channel.id });
  return access?.kind === "joint" ? { conversationId: channel.id, type, homeChannelId: access.canonicalChannelId } : null;
}

/**
 * readableConversation for many top-level conversation ids of the reader's
 * server, in a constant number of queries: those it would answer for, by id.
 * An id that isn't a live top-level conversation of that server is absent, a
 * thread's or task's too: a list of homes names no thread, so there is no
 * parent to walk to.
 */
export async function readableConversations(reader: ConversationReader, conversationIds: readonly string[]): Promise<Map<string, ReadableConversation>> {
  const ids = [...new Set(conversationIds.filter((id) => UUID_RE.test(id)))];
  if (ids.length === 0) return new Map();
  const rows = await getDb().select({ id: channels.id, type: channels.type }).from(channels)
    .where(and(inArray(channels.id, ids), eq(channels.serverId, reader.serverId), isNull(channels.deletedAt)));
  const conversations = rows.flatMap((row) => (CONVERSATION_TYPES.has(row.type) ? [{ conversationId: row.id, type: row.type as ConversationType }] : []));
  return new Map((await readableOf(reader, conversations)).map((conversation) => [conversation.conversationId, conversation]));
}

/**
 * Whether guests of `serverId` are in a top-level conversation of it:
 * `guest_members` when one of its people is a guest of the server, else null.
 * A guest reads only the one channel it belongs to (#wg-rbac:#15), so no
 * conversation is open to guests without them being in it; the
 * `open_to_guests` answer is kept in the type for callers and is never given.
 */
export async function conversationGuestAccess(
  serverId: ServerId,
  conversationId: string,
): Promise<"guest_members" | "open_to_guests" | null> {
  const [guest] = await getDb().select({ userId: channelHumans.userId }).from(channelHumans)
    .innerJoin(serverMembers, and(eq(serverMembers.userId, channelHumans.userId), eq(serverMembers.serverId, serverId), eq(serverMembers.role, "guest")))
    .where(eq(channelHumans.channelId, conversationId)).limit(1);
  return guest ? "guest_members" : null;
}

/**
 * Whether a person or agent is a member of a top-level conversation (on its
 * roster: channelService getChannelMembers, so a joint channel's from every
 * server, `#all` the server's audience), not merely one who may read it (a
 * public channel is read by every member and agent of its server without
 * joining). Asks nothing about whether the conversation is live or whose it
 * is: the caller has resolved it (topLevelConversationOf).
 */
export async function isConversationMember(conversationId: string, actor: { type: "user" | "agent"; id: string }): Promise<boolean> {
  const roster = await channelService.getChannelMembers(conversationId, actor.type === "user" ? { userIds: [actor.id], agentIds: [] } : { userIds: [], agentIds: [actor.id] });
  return actor.type === "user" ? roster.humans.some((human) => human.id === actor.id) : roster.agents.some((agent) => agent.id === actor.id);
}

/** A member of a conversation: a person (with whether they are a guest of the server they take part through) or an agent. */
export interface ConversationMember {
  type: "user" | "agent";
  id: string;
  /** The server they take part through (a joint channel's: their own server's projection; the reader's when in several). */
  serverId: ServerId;
  guest: boolean;
}

/**
 * The members of a top-level conversation of the reader's server that the
 * reader can see: its people and agents (channelService getChannelMembers: a
 * joint channel's from every server, `#all` the server's audience), people
 * first, each once. Null when the conversation doesn't exist, is deleted,
 * another server's, a thread, or one the reader can't see (and for an id
 * that isn't one).
 */
export async function conversationMembers(reader: ConversationReader, conversationId: string): Promise<ConversationMember[] | null> {
  if (!(await seesTopLevelConversation(reader, conversationId))) return null;
  return wholeRoster(conversationId, reader.serverId);
}

/** Whether `conversationId` is a live top-level conversation of the reader's server that the reader can see (conversationMembers' rule). */
async function seesTopLevelConversation(reader: ConversationReader, conversationId: string): Promise<boolean> {
  if (!UUID_RE.test(conversationId)) return false;
  const [row] = await getDb().select({ id: channels.id, type: channels.type, serverId: channels.serverId, deletedAt: channels.deletedAt })
    .from(channels).where(eq(channels.id, conversationId)).limit(1);
  if (!row || row.serverId !== reader.serverId || row.deletedAt !== null || !CONVERSATION_TYPES.has(row.type)) return false;
  const [visible] = await canView({ type: "user", id: reader.userId, serverId: reader.serverId }, [{ kind: "conversation", channelId: row.id }]);
  return visible === true;
}

/** A conversation's roster a page at a time (channelService getChannelMemberPager). */
export type ConversationMemberPages = channelService.ChannelMemberPager;

/**
 * The members of a top-level conversation the reader can see, as
 * conversationMembers has them, read a page at a time where core can
 * (channelService getChannelMemberPager: a channel, private channel, DM or
 * `#all`): `pages`, each person with their server role there; else (a joint
 * channel) the whole roster, `members`. Null when conversationMembers is.
 */
export async function conversationRoster(
  reader: ConversationReader,
  conversationId: string,
): Promise<{ pages: ConversationMemberPages } | { members: ConversationMember[] } | null> {
  if (!(await seesTopLevelConversation(reader, conversationId))) return null;
  const pages = await channelService.getChannelMemberPager(conversationId);
  return pages ? { pages } : { members: await wholeRoster(conversationId, reader.serverId) };
}

async function wholeRoster(conversationId: string, viewedServerId: string): Promise<ConversationMember[]> {
  const roster = await channelService.getChannelMembers(conversationId);
  const members = new Map<string, ConversationMember>();
  for (const human of roster.humans) {
    // A joint roster's person (computed membership): a member of the viewed
    // server takes part through it, anyone else through their first other
    // source; one with neither has no server to stand in and is left out.
    const serverId = human.inViewerServer ? viewedServerId : human.serverId;
    if (!serverId) continue;
    if (!members.has(`user:${human.id}`)) members.set(`user:${human.id}`, { type: "user", id: human.id, serverId: serverId as ServerId, guest: isGuestRole(human.role as ServerRole | null) });
  }
  for (const agent of roster.agents) {
    if (!members.has(`agent:${agent.id}`)) members.set(`agent:${agent.id}`, { type: "agent", id: agent.id, serverId: agent.serverId as ServerId, guest: false });
  }
  return [...members.values()];
}

/**
 * conversationId -> its agent's current name, for the Agent Lounges among
 * `conversationIds`: an agent addresses a lounge `lounge:@<name>` (a thread
 * `lounge:@<name>:<short>`, a task `lounge:@<name>:#7`). One query.
 */
export function loungeAgentNames(conversationIds: readonly string[], executor?: DatabaseExecutor): Promise<Map<string, string>> {
  return getLoungeAgentNames(conversationIds, executor);
}
