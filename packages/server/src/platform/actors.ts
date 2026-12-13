// Platform entry point: people and agents as an app shows and names them.
// Handles, profiles (display name, avatar), `@handle` lookup and the `@`
// directory. Actors are a user or an agent by id; maps are keyed by
// actorKey. A deleted agent has no name or profile: agent names are unique
// among live agents only, so its old name may now be another agent's handle.
// Users and agents are core's tables; an app stores only actor refs.
import { and, asc, eq, inArray, isNull, sql, type SQL } from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";
import { asServerId, type ServerId } from "@botiverse/raft-shared";
import { getDb, type DatabaseExecutor } from "../db/index";
import { agents, channelAgents, channelHumans, channels, serverMembers, servers, users } from "../db/schema";
import { agentAppAccessActingAs, getActorServerRoleInServer } from "../lib/actorPermissions";
import { canUserSeeHumansThroughLocalChannel, getAgentIdsVisibleThroughLocalChannels } from "../services/channelService";
import { shouldExposeHumanInHiddenDirectory, shouldHideHumanDirectoryFromRequester } from "../services/serverService";
import { activeAppBotOrOrdinaryAgent, agentFindableBy, type AgentFinder } from "../services/agentMemberListPolicy";
import type { ServerRole } from "@botiverse/raft-shared";

/** A person or an agent, by id. */
export type ActorRef = { type: "user" | "agent"; id: string };

/** How a person or agent is shown. */
export interface ActorProfile {
  /** The handle (`@name`). */
  name: string;
  /** The display name, else the handle. */
  displayName: string;
  avatarUrl: string | null;
  /**
   * An agent that is a person's personal assistant (agents.assistant_owner_user_id):
   * that person, by id, handle and display name (else the handle).
   */
  assistantOf?: { id: string; name: string; displayName: string };
}

/** The key of an actor in the maps here: `user:<id>` or `agent:<id>`. */
export const actorKey = (actor: ActorRef): string => `${actor.type}:${actor.id}`;

const idsOf = (actors: readonly ActorRef[], type: ActorRef["type"]) => actors.filter((actor) => actor.type === type).map((actor) => actor.id);

/**
 * Handles of users and live agents, keyed by actorKey; absent when one no
 * longer exists (or a user has no handle). `executor`: read inside the
 * caller's transaction.
 */
export async function actorNames(actors: readonly ActorRef[], executor?: DatabaseExecutor): Promise<Map<string, string>> {
  const db = executor ?? getDb();
  const userIds = idsOf(actors, "user");
  const agentIds = idsOf(actors, "agent");
  const [userRows, agentRows] = await Promise.all([
    userIds.length > 0 ? db.select({ id: users.id, name: users.name }).from(users).where(inArray(users.id, userIds)) : [],
    agentIds.length > 0
      ? db.select({ id: agents.id, name: agents.name }).from(agents).where(and(inArray(agents.id, agentIds), isNull(agents.deletedAt)))
      : [],
  ]);
  const names = new Map<string, string>();
  for (const row of userRows) if (row.name) names.set(actorKey({ type: "user", id: row.id }), row.name);
  for (const row of agentRows) names.set(actorKey({ type: "agent", id: row.id }), row.name);
  return names;
}

/**
 * Whether a `users` row read by id is a live account: there is a row, it has
 * a name and it is not retired (a deleted person is retired too). The one
 * rule for a person: liveActorNames tests each row it reads by it, and so
 * does every caller that reads the row itself.
 */
export function isLiveUserRow(row: { name: string | null; retiredAt: Date | null } | null | undefined): boolean {
  return Boolean(row && row.name) && row!.retiredAt === null;
}

/** Whether the person `userId` is a live account (isLiveUserRow): one primary-key read. */
export async function isLiveUser(userId: string): Promise<boolean> {
  const [row] = await getDb().select({ name: users.name, retiredAt: users.retiredAt }).from(users).where(eq(users.id, userId)).limit(1);
  return isLiveUserRow(row);
}

/**
 * Whether a post into this conversation would reach no one because it is a
 * DM, or a thread or task conversation in a DM, whose person is no longer a
 * live account (isLiveUserRow): a deleted or retired account keeps its DM
 * memberships (history), so the DM still resolves. False for any other
 * conversation, and for a DM with no person in it (two agents, an app's
 * conversation, an agent's own private surface). One read: a thread's and a
 * task conversation's `parent_channel_id` is the channel they are in.
 *
 * The agent writes that ask (each answers DM_PERSON_ACCOUNT_GONE_REFUSAL):
 * everything that resolves a target through resolveWritableAgentTarget (send,
 * the upload target, action prepare, forward) and a task reply. Not judged,
 * on purpose: reactions, an agent's update of its own card, an upload to a
 * channel id it already holds, task follow, and task create, status and
 * assignment (bookkeeping, not a message to the person). Agents cannot
 * create attachment comments at all (attachmentCommentService).
 */
export async function conversationPersonAccountGone(channelId: string): Promise<boolean> {
  const root = alias(channels, "root_conversation");
  const people = await getDb().select({ name: users.name, retiredAt: users.retiredAt }).from(channels)
    .innerJoin(root, eq(root.id, sql`coalesce(${channels.parentChannelId}, ${channels.id})`))
    .innerJoin(channelHumans, eq(channelHumans.channelId, root.id))
    .innerJoin(users, eq(users.id, channelHumans.userId))
    .where(and(eq(channels.id, channelId), eq(root.type, "dm")));
  return people.length > 0 && !people.some(isLiveUserRow);
}

/**
 * Whether an `agents` row read by id, with its server's `deleted_at`
 * (`serverDeletedAt`; `agents.server_id` is NOT NULL with a foreign key, so a
 * join always finds the server), is a live account: there is a row, it is not
 * deleted and its server is not closed. Closing a server leaves its agents'
 * `deleted_at` NULL, and so does the closed-server purge, which renames each
 * to `deleted-agent-<id>` (closedServerPurgeFinish.ts scrubAgentTombstones)
 * before it sets the server's `purged_at`: the closed server is the state
 * both leave, so it is what is tested, never the name. A reopened server's
 * agents are live again. The one rule for an agent: liveActorNames tests each
 * row it reads by it, and so does every caller that reads the row itself.
 */
export function isLiveAgentRow(row: { deletedAt: Date | null; serverDeletedAt: Date | null } | null | undefined): boolean {
  return Boolean(row) && row!.deletedAt === null && row!.serverDeletedAt === null;
}

/**
 * Handles of the actors that are live accounts, keyed by actorKey: a person
 * with a name who is not retired, an agent that is not deleted and whose
 * server is not closed (isLiveUserRow, isLiveAgentRow; the test
 * services/agentMessageReactions.ts marks `no_current_handle` by). Absent: no
 * name of this actor may be written as a handle.
 */
export async function liveActorNames(actors: readonly ActorRef[], executor?: DatabaseExecutor): Promise<Map<string, string>> {
  const db = executor ?? getDb();
  const userIds = idsOf(actors, "user");
  const agentIds = idsOf(actors, "agent");
  // The queries leave out the rows that cannot be live; the rule itself is the two predicates, applied to every row read.
  const [userRows, agentRows] = await Promise.all([
    userIds.length > 0 ? db.select({ id: users.id, name: users.name, retiredAt: users.retiredAt }).from(users).where(and(inArray(users.id, userIds), isNull(users.retiredAt))) : [],
    agentIds.length > 0
      ? db.select({ id: agents.id, name: agents.name, deletedAt: agents.deletedAt, serverDeletedAt: servers.deletedAt }).from(agents)
        .innerJoin(servers, eq(servers.id, agents.serverId))
        .where(and(inArray(agents.id, agentIds), isNull(agents.deletedAt), isNull(servers.deletedAt)))
      : [],
  ]);
  const names = new Map<string, string>();
  for (const row of userRows) if (isLiveUserRow(row)) names.set(actorKey({ type: "user", id: row.id }), row.name);
  for (const row of agentRows) if (isLiveAgentRow(row)) names.set(actorKey({ type: "agent", id: row.id }), row.name);
  return names;
}

/** The person an agent is the personal assistant of, joined beside the agent (actorProfiles). */
const assistantOwners = alias(users, "assistant_owner");

/**
 * Profiles of users and live agents, keyed by actorKey; absent when one no
 * longer exists. The avatar is the one the person or agent set (avatar_url);
 * nothing else of theirs (such as email) is read. A personal
 * assistant's profile names its owner (`assistantOf`), read in the agents'
 * own query: two queries however many actors.
 */
export async function actorProfiles(actors: readonly ActorRef[]): Promise<Map<string, ActorProfile>> {
  const db = getDb();
  const userIds = idsOf(actors, "user");
  const agentIds = idsOf(actors, "agent");
  const [userRows, agentRows] = await Promise.all([
    userIds.length > 0
      ? db.select({ id: users.id, name: users.name, displayName: users.displayName, avatarUrl: users.avatarUrl }).from(users).where(inArray(users.id, userIds))
      : [],
    agentIds.length > 0
      ? db.select({
        id: agents.id,
        name: agents.name,
        displayName: agents.displayName,
        avatarUrl: agents.avatarUrl,
        ownerId: assistantOwners.id,
        ownerName: assistantOwners.name,
        ownerDisplayName: assistantOwners.displayName,
      }).from(agents)
        .leftJoin(assistantOwners, eq(assistantOwners.id, agents.assistantOwnerUserId))
        .where(and(inArray(agents.id, agentIds), isNull(agents.deletedAt)))
      : [],
  ]);
  const profiles = new Map<string, ActorProfile>();
  const profile = (row: { name: string; displayName: string | null; avatarUrl: string | null }) => ({ name: row.name, displayName: row.displayName || row.name, avatarUrl: row.avatarUrl });
  for (const row of userRows) profiles.set(actorKey({ type: "user", id: row.id }), profile(row));
  for (const row of agentRows) {
    const assistantOf = row.ownerId !== null && row.ownerName !== null
      ? { assistantOf: { id: row.ownerId, name: row.ownerName, displayName: row.ownerDisplayName || row.ownerName } }
      : {};
    profiles.set(actorKey({ type: "agent", id: row.id }), { ...profile(row), ...assistantOf });
  }
  return profiles;
}

/**
 * The people (members, any role) and live agents of a server whose handle is
 * one of `handles`, exactly as written (as messages match @mentions). A
 * person and an agent may share a handle: both are returned. Another person's
 * personal assistant is not found, as a handle nobody has (agentFindableBy:
 * `finder` is who names it).
 */
export async function actorsByHandle(serverId: ServerId, handles: readonly string[], finder: AgentFinder): Promise<Array<ActorRef & { name: string }>> {
  if (handles.length === 0) return [];
  const db = getDb();
  const [agentRows, userRows] = await Promise.all([
    db.select({ id: agents.id, name: agents.name }).from(agents)
      .where(and(eq(agents.serverId, serverId), inArray(agents.name, [...handles]), isNull(agents.deletedAt), agentFindableBy(finder))),
    db.select({ id: users.id, name: users.name }).from(serverMembers)
      .innerJoin(users, eq(users.id, serverMembers.userId))
      .where(and(eq(serverMembers.serverId, serverId), inArray(users.name, [...handles]))),
  ]);
  return [
    ...agentRows.map((row) => ({ type: "agent" as const, id: row.id, name: row.name })),
    ...userRows.map((row) => ({ type: "user" as const, id: row.id, name: row.name })),
  ];
}

/**
 * The ILIKE pattern of a mention query: names containing `q`, `%`, `_` and
 * `\` matched literally (mentionCandidates', and platform/mentions').
 */
export const likeContaining = (q: string) => `%${q.replace(/[\\%_]/g, (char) => `\\${char}`)}%`;

/**
 * The directory `@` completes from: people (members of `serverId`, any role,
 * guests included, not retired) and live agents of it whose handle or display
 * name contains `q` (any case, `%` and `_` literal), at most `limit`. Members
 * of `homeChannelId` (when given) first, then people before agents, then by
 * handle. Only candidates: callers decide who may be named where. Another
 * person's personal assistant is never one (agentFindableBy: `finder` is the
 * reader).
 */
export async function mentionCandidates(input: {
  serverId: ServerId;
  q: string;
  homeChannelId: string | null;
  limit: number;
  finder: AgentFinder;
}): Promise<ActorRef[]> {
  const { serverId, q, homeChannelId, limit, finder } = input;
  const db = getDb();
  const pattern = likeContaining(q);
  const inHomeHuman = homeChannelId
    ? sql<boolean>`EXISTS (SELECT 1 FROM ${channelHumans} WHERE ${channelHumans.channelId} = ${homeChannelId} AND ${channelHumans.userId} = ${users.id})`
    : sql<boolean>`FALSE`;
  const inHomeAgent = homeChannelId
    ? sql<boolean>`EXISTS (SELECT 1 FROM ${channelAgents} WHERE ${channelAgents.channelId} = ${homeChannelId} AND ${channelAgents.agentId} = ${agents.id})`
    : sql<boolean>`FALSE`;
  const [people, agentRows] = await Promise.all([
    db.select({ id: users.id, name: users.name, inHome: inHomeHuman }).from(serverMembers)
      .innerJoin(users, eq(users.id, serverMembers.userId))
      .where(and(
        eq(serverMembers.serverId, serverId),
        isNull(users.retiredAt),
        sql`(${users.name} ILIKE ${pattern} OR ${users.displayName} ILIKE ${pattern})`,
      ))
      // Postgres refuses a constant ORDER BY: rank by the home only when there is one.
      .orderBy(...(homeChannelId ? [sql`${inHomeHuman} DESC`] : []), asc(users.name)).limit(limit),
    db.select({ id: agents.id, name: agents.name, inHome: inHomeAgent }).from(agents)
      .where(and(
        eq(agents.serverId, serverId),
        isNull(agents.deletedAt),
        agentFindableBy(finder),
        sql`(${agents.name} ILIKE ${pattern} OR ${agents.displayName} ILIKE ${pattern})`,
      ))
      .orderBy(...(homeChannelId ? [sql`${inHomeAgent} DESC`] : []), asc(agents.name)).limit(limit),
  ]);
  // Members of the home conversation first, people before agents, then by handle.
  return [
    ...people.map((row) => ({ type: "user" as const, id: row.id, name: row.name, inHome: row.inHome })),
    ...agentRows.map((row) => ({ type: "agent" as const, id: row.id, name: row.name, inHome: row.inHome })),
  ]
    .sort((a, b) => Number(b.inHome) - Number(a.inHome) || (a.type === b.type ? a.name.localeCompare(b.name) : a.type === "user" ? -1 : 1))
    .slice(0, limit)
    .map(({ type, id }) => ({ type, id }));
}

/**
 * The first `limit` of `actors` (people and agents of `serverId`, in order)
 * that the person `userId`, of that server, may be shown there, as core's
 * directory has it (the people in one batch, not a query per person):
 * - a guest: only itself and those it meets in a conversation it can read
 *   (the people of GET /api/servers/:id/members/:memberId/profile,
 *   channelService canUserSeeHumansThroughLocalChannel; the agents of
 *   GET /api/agents, getAgentIdsVisibleThroughLocalChannels);
 * - a member of a server that hides its people from members
 *   (servers.hideHumansFromMembers, serverService
 *   shouldHideHumanDirectoryFromRequester): of the people, only itself, those
 *   it shares a conversation with other than #all, and the always-shown ones
 *   (shouldExposeHumanInHiddenDirectory), as that profile route and
 *   POST /api/actors/resolve have it; every agent;
 * - anyone else (an owner or admin, or a member where people are not
 *   hidden): all of them.
 */
export async function actorsShownToPerson(serverId: ServerId, userId: string, actors: readonly ActorRef[], limit: number): Promise<ActorRef[]> {
  const role = await getActorServerRoleInServer(serverId, "user", userId);
  const guest = role === "guest";
  if (!guest && !(role === "member" && await shouldHideHumanDirectoryFromRequester(serverId, userId))) return actors.slice(0, limit);
  const [agentIds, userIds] = await Promise.all([
    // null: every agent.
    guest && actors.some((actor) => actor.type === "agent") ? getAgentIdsVisibleThroughLocalChannels(serverId, userId) : null,
    peopleShownTo(serverId, userId, guest, idsOf(actors, "user")),
  ]);
  return actors.filter((actor) => actor.type === "agent" ? !agentIds || agentIds.has(actor.id) : userIds.has(actor.id)).slice(0, limit);
}

/** Of `ids`, the people a guest, or a member the server hides its people from, may be shown (actorsShownToPerson). */
async function peopleShownTo(serverId: ServerId, userId: string, guest: boolean, ids: readonly string[]): Promise<Set<string>> {
  if (ids.length === 0) return new Set();
  if (guest) return canUserSeeHumansThroughLocalChannel(serverId, userId, ids);
  const [throughConversations, rows] = await Promise.all([
    canUserSeeHumansThroughLocalChannel(serverId, userId, ids),
    getDb().select({ id: serverMembers.userId, role: serverMembers.role, serverSlug: servers.slug }).from(serverMembers)
      .innerJoin(servers, eq(servers.id, serverMembers.serverId))
      .where(and(eq(serverMembers.serverId, serverId), inArray(serverMembers.userId, [...ids]))),
  ]);
  for (const row of rows) if (shouldExposeHumanInHiddenDirectory(row, userId)) throughConversations.add(row.id);
  return throughConversations;
}

const UUID_REF = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * Botiverse, the platform's own Server: its human owners and admins are
 * Raft's platform owners and admins. The same rule, and the same pinned id,
 * as the official App registry's operator (migration 0489,
 * official_app_registry_require_operator) and App Admin's reviews.
 */
export const PLATFORM_SERVER_ID = asServerId("95f993fa-2a68-4797-b8ae-7beb7d984ada");

/** The person `who` picks is a human owner or admin of Botiverse now (an account not retired, the server not deleted). */
const platformOwnerOrAdmin = (who: SQL) => and(
  eq(serverMembers.serverId, PLATFORM_SERVER_ID),
  inArray(serverMembers.role, ["owner", "admin"]),
  isNull(users.retiredAt),
  isNull(servers.deletedAt),
  who,
);

/**
 * Whether the person is a Raft platform owner or admin now: a human owner or
 * admin of Botiverse (PLATFORM_SERVER_ID), an account not retired. Read only.
 */
export async function isPlatformOwnerOrAdmin(userId: string, opts?: { executor?: DatabaseExecutor }): Promise<boolean> {
  if (!UUID_REF.test(userId)) return false;
  const [row] = await (opts?.executor ?? getDb()).select({ role: serverMembers.role }).from(serverMembers)
    .innerJoin(users, eq(users.id, serverMembers.userId))
    .innerJoin(servers, eq(servers.id, serverMembers.serverId))
    .where(platformOwnerOrAdmin(eq(serverMembers.userId, userId.toLowerCase()))).limit(1);
  return row !== undefined;
}

/**
 * Every Raft platform owner or admin now (isPlatformOwnerOrAdmin: a human
 * owner or admin of Botiverse, an account not retired, the server not
 * deleted), with what an email to them needs, by id. The people who may
 * decide App Admin's reviews (marketplace_review_require_decider). Agents are
 * never members, so never here. Read only.
 */
export async function platformOwnersAndAdmins(opts?: { executor?: DatabaseExecutor }): Promise<Array<{
  id: string;
  email: string;
  name: string;
  displayName: string | null;
  displayLanguage: string | null;
}>> {
  return (opts?.executor ?? getDb()).select({
    id: users.id,
    email: users.email,
    name: users.name,
    displayName: users.displayName,
    displayLanguage: users.displayLanguage,
  }).from(serverMembers)
    .innerJoin(users, eq(users.id, serverMembers.userId))
    .innerJoin(servers, eq(servers.id, serverMembers.serverId))
    .where(platformOwnerOrAdmin(sql`true`))
    .orderBy(asc(users.id));
}

/**
 * A person named by id, email or handle (`users.name`) who is a Raft platform
 * owner or admin now (isPlatformOwnerOrAdmin), with their handle; null for
 * anyone else (no such person, not in Botiverse or another role there, a
 * retired account). Read only.
 */
export async function platformOwnerOrAdminByRef(ref: string): Promise<{ id: string; name: string } | null> {
  const value = ref.trim();
  if (!value) return null;
  const who = UUID_REF.test(value) ? eq(users.id, value.toLowerCase()) : value.includes("@") ? eq(users.email, value) : eq(users.name, value);
  const [row] = await getDb().select({ id: users.id, name: users.name }).from(serverMembers)
    .innerJoin(users, eq(users.id, serverMembers.userId))
    .innerJoin(servers, eq(servers.id, serverMembers.serverId))
    .where(platformOwnerOrAdmin(who)).limit(1);
  return row ?? null;
}

/** Each of these agents' own server (an agent is of one server), by id; absent for no such agent. Read only. */
export async function agentServers(agentIds: readonly string[], opts?: { executor?: DatabaseExecutor }): Promise<Map<string, ServerId>> {
  if (agentIds.length === 0) return new Map();
  const rows = await (opts?.executor ?? getDb()).select({ id: agents.id, serverId: agents.serverId }).from(agents).where(inArray(agents.id, [...new Set(agentIds)]));
  return new Map(rows.map((row) => [row.id, asServerId(row.serverId)]));
}

/** What an agent is: an ordinary agent, a person's personal assistant, or an App's bot (managed by an App installation). */
export type AgentKind = "agent" | "personal_assistant" | "app_bot";

/** Each of these live (not deleted) agents' own server and kind, by id; absent for a deleted agent or no such agent. Read only. */
export async function liveAgentKinds(agentIds: readonly string[], opts?: { executor?: DatabaseExecutor }): Promise<Map<string, { serverId: ServerId; kind: AgentKind }>> {
  if (agentIds.length === 0) return new Map();
  const rows = await (opts?.executor ?? getDb()).select({
    id: agents.id,
    serverId: agents.serverId,
    assistantOwnerUserId: agents.assistantOwnerUserId,
    managedByAppInstallId: agents.managedByAppInstallId,
  }).from(agents).where(and(inArray(agents.id, [...new Set(agentIds)]), isNull(agents.deletedAt)));
  return new Map(rows.map((row) => [row.id, {
    serverId: asServerId(row.serverId),
    kind: row.assistantOwnerUserId ? "personal_assistant" : row.managedByAppInstallId ? "app_bot" : "agent",
  }]));
}

/** The live (not retired) human owners of the server now, by id. Read only. */
export async function serverOwnerIds(serverId: ServerId, opts?: { executor?: DatabaseExecutor }): Promise<string[]> {
  const rows = await (opts?.executor ?? getDb()).select({ id: serverMembers.userId }).from(serverMembers)
    .innerJoin(users, eq(users.id, serverMembers.userId))
    .where(and(eq(serverMembers.serverId, serverId), eq(serverMembers.role, "owner"), isNull(users.retiredAt)))
    .orderBy(asc(serverMembers.userId));
  return rows.map((row) => row.id);
}

/**
 * What a principal id is in the server, whatever type it was said to be: an
 * agent of it (`deleted` or not), a member of it (with the role; a retired
 * account too), or neither (null: another server's, someone who left, no
 * such id). Read only.
 */
export async function principalInServer(
  serverId: ServerId,
  id: string,
  opts?: { executor?: DatabaseExecutor },
): Promise<{ kind: "agent"; deleted: boolean } | { kind: "member"; role: "owner" | "admin" | "member" | "guest" } | null> {
  if (!UUID_REF.test(id)) return null;
  const db = opts?.executor ?? getDb();
  const value = id.toLowerCase();
  const [agent] = await db.select({ deletedAt: agents.deletedAt }).from(agents).where(and(eq(agents.serverId, serverId), eq(agents.id, value))).limit(1);
  if (agent) return { kind: "agent", deleted: agent.deletedAt !== null };
  const [member] = await db.select({ role: serverMembers.role }).from(serverMembers).where(and(eq(serverMembers.serverId, serverId), eq(serverMembers.userId, value))).limit(1);
  return member ? { kind: "member", role: member.role } : null;
}

/** Re-exported so apps share core's single "who counts as this agent's person" rule (`creator` branch). */
export { agentAppAccessActingAs };

/** The person's live server role in `serverId`, read fresh on every call; null when not a member. */
export function userServerRole(serverId: ServerId, userId: string): Promise<ServerRole | null> {
  return getActorServerRoleInServer(serverId, "user", userId);
}

/** Live agent profile + creator/server facts for follower management rosters (#proj-workspace:#515). */
export interface ManagedAgentFollowerProfile {
  id: string;
  name: string;
  displayName: string | null;
  status: string;
  avatarUrl: string | null;
  serverId: ServerId;
  serverName: string;
  serverSlug: string;
  creatorType: string | null;
  creatorId: string | null;
  assistantOwnerUserId: string | null;
}

/**
 * Live agents among `agentIds` eligible for follower lists (non-deleted, active app bot or ordinary/assistant agent,
 * server not closed), keyed by agent id. Matches `channelService.getManagedThreadAgentFollowers`.
 */
export async function managedAgentFollowerProfiles(
  agentIds: readonly string[],
  opts?: { executor?: DatabaseExecutor },
): Promise<Map<string, ManagedAgentFollowerProfile>> {
  if (agentIds.length === 0) return new Map();
  const rows = await (opts?.executor ?? getDb())
    .select({
      id: agents.id,
      name: agents.name,
      displayName: agents.displayName,
      status: agents.status,
      avatarUrl: agents.avatarUrl,
      serverId: servers.id,
      serverName: servers.name,
      serverSlug: servers.slug,
      creatorType: agents.creatorType,
      creatorId: agents.creatorId,
      assistantOwnerUserId: agents.assistantOwnerUserId,
    })
    .from(agents)
    .innerJoin(servers, eq(servers.id, agents.serverId))
    .where(and(
      inArray(agents.id, [...new Set(agentIds)]),
      isNull(agents.deletedAt),
      isNull(servers.deletedAt),
      activeAppBotOrOrdinaryAgent(),
    ));
  return new Map(rows.map((row) => [row.id, { ...row, serverId: asServerId(row.serverId) }]));
}
