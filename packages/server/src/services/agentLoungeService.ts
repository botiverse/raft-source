// Agent Lounge v0 (#proj-chat:#15, behind agent_lounge_v0): one public
// channel per agent where the people and agents of its Server talk with that
// agent. The channel is an ordinary public channel (type 'channel'); an
// agent_lounges row is what makes it a lounge. Rules (CTO, open posting):
//
// - Its only member is its own agent. Nobody else joins or is added: the
//   database refuses any other agent's channel_agents row (trigger
//   channel_agents_agent_lounge_guard; agent fan-out reads channel_agents),
//   and no person gets a channel_humans row (planSelfJoin / addHuman refuse,
//   and posting does not join).
// - Authority is Server membership, not channel membership: any non-guest
//   person of the Server (canUserPostToChannel) and any live agent of the
//   Server (canAgentPostToChannel) may post, reply in its threads, react and
//   create tasks there, exactly as each other: what a person may do there an
//   agent of the Server may too, and what a person may not, neither may it.
//   Guests cannot read it (they read only their own channel). A personal
//   assistant still posts only in its DM with its owner.
// - Threads are how anyone but its agent takes part: posting a top-level
//   message follows that message's thread (reason 'authored',
//   followLoungeRootAuthor), so the agent's reply in it reaches the author.
//   Anyone may follow its threads (by hand, by a mention in a thread, by
//   replying) as in any public channel's thread.
// - Top-level messages are delivered to its agent only. Another agent named
//   in one is not delivered it, and nobody gets a pending mention action
//   there. A person's unread for the lounge (the unread summary's entry for
//   the lounge's channel id) is the unread of the lounge's threads they follow.
// - It is not listed: not in other agents' channel directory, not in the human
//   channel list (the web gets it from the DM list, `listed` once you follow
//   one of its threads), not in public search.
// - Reminders: only its own agent may anchor one there or have one fire there.
import { and, eq, inArray, isNull, sql, type SQL, type Column } from "drizzle-orm";
import { getDb, type DatabaseExecutor } from "../db/index";
import { agentLoungeLegacyNames, agentLounges, agents, channelAgents, channelHumans, channels } from "../db/schema";
import { agentLoungeSlug, type ChannelLoungeAgent } from "@botiverse/raft-shared";
import { UUID_RE } from "../lib/messageId";
import { withServerLock } from "./planService";

/** The pending-mention reason for a person or agent @mentioned in a top-level lounge message (it reaches only the lounge's agent). */
export const AGENT_LOUNGE_EXCLUDED_REASON = "lounge_agent_excluded";

/** The refusal for an agent joining another agent's lounge: nobody joins one. */
export const AGENT_LOUNGE_JOIN_REFUSAL =
  "Nobody joins an agent's lounge: post there directly (its own agent is its only member), and follow its threads to hear the replies.";

/** The refusal for a person joining (or being added to) an agent's lounge. */
export const AGENT_LOUNGE_HUMAN_JOIN_REFUSAL =
  "Nobody joins an agent's lounge: post there directly, and follow its threads to hear the replies.";

/** The refusal for a reminder anchored in, or firing into, another agent's lounge. */
export const AGENT_LOUNGE_REMINDER_REFUSAL =
  "Only an agent's own lounge can hold its reminders: anchor this reminder to a message elsewhere, or fire it in another conversation.";

/** The refusal for adding another agent to a lounge. */
export const AGENT_LOUNGE_OUTSIDER_ADD_REFUSAL =
  "Nobody is added to an agent's lounge: its own agent is its only member, and every agent of the Server can post there without joining.";

export class AgentLoungeOutsiderError extends Error {
  readonly code = "AGENT_LOUNGE_OUTSIDER";
  constructor() {
    super(AGENT_LOUNGE_OUTSIDER_ADD_REFUSAL);
  }
}

/** A person joining or being added to a lounge (channel_humans): nobody is a member but its agent. */
export class AgentLoungeHumanMemberError extends Error {
  readonly code = "AGENT_LOUNGE_NOT_JOINABLE";
  constructor() {
    super(AGENT_LOUNGE_HUMAN_JOIN_REFUSAL);
  }
}

/** A refusal for a lounge setting no one may change (name, visibility, type). */
export class AgentLoungeImmutableError extends Error {
  readonly code = "AGENT_LOUNGE_IMMUTABLE";
  constructor() {
    super("An agent's lounge cannot be renamed, made private or converted.");
  }
}

/** SQL: the channel in `column` is not a lounge (for list queries). */
export function notAgentLoungeChannel(column: Column | SQL): SQL {
  return sql`not exists (select 1 from ${agentLounges} where ${agentLounges.channelId} = ${column})`;
}

/**
 * How long a process trusts its copy of a server's lounge channel ids
 * (cachedLoungeChannelIdsInServer). Only the unread read uses it, where a
 * lounge created elsewhere showing up this much later is acceptable (Tenny,
 * #proj-chat:#44 fc48bd50); the send path asks the database every time.
 */
export const LOUNGE_IDS_CACHE_TTL_MS = 30_000;
const LOUNGE_IDS_CACHE_MAX_SERVERS = 10_000;
const loungeIdsByServer = new Map<string, { ids: ReadonlySet<string>; expiresAt: number }>();

/**
 * The channel ids of a server's lounges (deleted ones included, as
 * getLoungeAgentIds), from a per-process copy at most
 * LOUNGE_IDS_CACHE_TTL_MS old: for the hot unread read, which then sends no
 * query at all on a server without lounges. Not for deciding what a send may
 * do: use getLoungeAgentIds / resolveAgentLounge there.
 */
export async function cachedLoungeChannelIdsInServer(
  serverId: string,
  deps: { now?: () => number; load?: (serverId: string) => Promise<readonly string[]> } = {},
): Promise<ReadonlySet<string>> {
  const now = (deps.now ?? Date.now)();
  const cached = loungeIdsByServer.get(serverId);
  if (cached && cached.expiresAt > now) return cached.ids;
  const load = deps.load ?? (async (id: string) => (await getDb()
    .select({ channelId: agentLounges.channelId })
    .from(agentLounges)
    .where(eq(agentLounges.serverId, id))).map((row) => row.channelId));
  const ids: ReadonlySet<string> = new Set(await load(serverId));
  if (loungeIdsByServer.size >= LOUNGE_IDS_CACHE_MAX_SERVERS) loungeIdsByServer.clear();
  loungeIdsByServer.set(serverId, { ids, expiresAt: now + LOUNGE_IDS_CACHE_TTL_MS });
  return ids;
}

/** Drop this process's copy of a server's lounge ids (after creating one; tests). */
export function forgetCachedLoungeChannelIds(serverId?: string): void {
  if (serverId === undefined) loungeIdsByServer.clear();
  else loungeIdsByServer.delete(serverId);
}

/** channelId -> the lounge's agent (null when that agent is gone) for the lounges among `channelIds`. */
export async function getLoungeAgentIds(
  channelIds: readonly string[],
  executor: DatabaseExecutor = getDb(),
): Promise<Map<string, string | null>> {
  const ids = [...new Set(channelIds)];
  if (ids.length === 0) return new Map();
  const rows = await executor
    .select({ channelId: agentLounges.channelId, agentId: agentLounges.agentId })
    .from(agentLounges)
    .where(inArray(agentLounges.channelId, ids));
  return new Map(rows.map((row) => [row.channelId, row.agentId]));
}

/**
 * channelId -> the lounge's agent's current name, for the lounges among
 * `channelIds` whose agent is still there: the name a lounge is addressed by
 * (`lounge:@<name>`). A lounge whose agent is gone is missing (it keeps its
 * `#name`). One query.
 */
export async function getLoungeAgentNames(
  channelIds: readonly string[],
  executor?: DatabaseExecutor,
): Promise<Map<string, string>> {
  // Only a channel id can be a lounge (no query for none, nor for a label that is not an id).
  const ids = [...new Set(channelIds)].filter((id) => UUID_RE.test(id));
  if (ids.length === 0) return new Map();
  const rows = await (executor ?? getDb())
    .select({ channelId: agentLounges.channelId, name: agents.name })
    .from(agentLounges)
    .innerJoin(agents, eq(agents.id, agentLounges.agentId))
    .where(and(inArray(agentLounges.channelId, ids), isNull(agents.deletedAt)));
  return new Map(rows.map((row) => [row.channelId, row.name]));
}

/**
 * channelId -> the name a lounge is shown under ("{name}'s Lounge" on the
 * web): its agent's display name, else its name, for the lounges among
 * `channelIds` that still have an agent (a soft-deleted agent keeps its last
 * name: a label, never an address). One query.
 */
export async function getLoungeAgentDisplayNames(
  channelIds: readonly string[],
  executor?: DatabaseExecutor,
): Promise<Map<string, string>> {
  const ids = [...new Set(channelIds)].filter((id) => UUID_RE.test(id));
  if (ids.length === 0) return new Map();
  const rows = await (executor ?? getDb())
    .select({ channelId: agentLounges.channelId, name: agents.name, displayName: agents.displayName })
    .from(agentLounges)
    .innerJoin(agents, eq(agents.id, agentLounges.agentId))
    .where(inArray(agentLounges.channelId, ids));
  return new Map(rows.map((row) => [row.channelId, row.displayName?.trim() || row.name]));
}

/** The current name of the agent whose lounge `channelId` is; null for any other channel (or a gone agent). */
export async function getLoungeAgentName(channelId: string, executor?: DatabaseExecutor): Promise<string | null> {
  return (await getLoungeAgentNames([channelId], executor)).get(channelId) ?? null;
}

/**
 * The lounge `lounge:@<agentName>` names in `serverId`: the lounge of the
 * agent currently called `agentName` (case-insensitive; an exact-case match
 * wins when two agents differ only in case), not deleted. Null when there is
 * no such agent, it has no lounge, or the name is ambiguous. An old name
 * after a rename names nothing. Says nothing about who may read it.
 */
export async function resolveLoungeChannelIdByAgentName(
  serverId: string,
  agentName: string,
  executor: DatabaseExecutor = getDb(),
): Promise<string | null> {
  if (!agentName) return null;
  const rows = await executor
    .select({ channelId: agentLounges.channelId, agentName: agents.name })
    .from(agents)
    .innerJoin(agentLounges, eq(agentLounges.agentId, agents.id))
    .innerJoin(channels, eq(channels.id, agentLounges.channelId))
    .where(and(
      eq(agents.serverId, serverId),
      isNull(agents.deletedAt),
      sql`lower(${agents.name}) = lower(${agentName})`,
      eq(agentLounges.serverId, serverId),
      eq(channels.type, "channel"),
      isNull(channels.deletedAt),
    ))
    .limit(10);
  const exact = rows.filter((row) => row.agentName === agentName);
  if (exact.length === 1) return exact[0]!.channelId;
  return rows.length === 1 ? rows[0]!.channelId : null;
}

/**
 * channelId -> the agent a reference to it names when it is a lounge
 * (ChannelLoungeAgent, #triage:#789), for the lounges among `channelIds`; absent for any other
 * channel. The agent is left-joined: a soft-deleted agent keeps its last
 * names, and a lounge whose agent row is gone (agent_id set null) answers
 * all-null fields (clients show a bare "Lounge"). Legacy-named lounges are
 * lounges here too (the agent_lounges row is what makes one, not its name).
 * One query (agent_lounges by primary key, agents by primary key); none for
 * no ids.
 */
export async function resolveLoungeRefs(
  channelIds: readonly string[],
  executor: DatabaseExecutor = getDb(),
): Promise<Map<string, ChannelLoungeAgent>> {
  const ids = [...new Set(channelIds)].filter((id) => UUID_RE.test(id));
  if (ids.length === 0) return new Map();
  const rows = await executor
    .select({ channelId: agentLounges.channelId, agentId: agentLounges.agentId, name: agents.name, displayName: agents.displayName })
    .from(agentLounges)
    .leftJoin(agents, eq(agents.id, agentLounges.agentId))
    .where(inArray(agentLounges.channelId, ids));
  return new Map(rows.map((row) => [row.channelId, {
    id: row.agentId,
    name: row.agentId ? row.name ?? null : null,
    displayName: row.agentId ? row.displayName?.trim() || null : null,
  }]));
}

/**
 * `loungeAgentId` and, for a lounge, `loungeAgent` (ChannelLoungeAgent) on each row:
 * withLoungeAgentIds plus the agent's names, in the same one query.
 */
export async function withLoungeRefs<T extends { id: string }>(
  rows: readonly T[],
  executor: DatabaseExecutor = getDb(),
): Promise<Array<T & { loungeAgentId: string | null; loungeAgent?: ChannelLoungeAgent }>> {
  const lounges = await resolveLoungeRefs(rows.map((row) => row.id), executor);
  return rows.map((row) => {
    const loungeAgent = lounges.get(row.id);
    return loungeAgent ? { ...row, loungeAgentId: loungeAgent.id, loungeAgent } : { ...row, loungeAgentId: null };
  });
}

/** `loungeAgentId` on each row: the agent whose lounge it is, or null for any other channel. */
export async function withLoungeAgentIds<T extends { id: string }>(
  rows: readonly T[],
  executor: DatabaseExecutor = getDb(),
): Promise<Array<T & { loungeAgentId: string | null }>> {
  const lounges = await getLoungeAgentIds(rows.map((row) => row.id), executor);
  return rows.map((row) => ({ ...row, loungeAgentId: lounges.get(row.id) ?? null }));
}

/**
 * The lounge a conversation belongs to: the channel itself, or for a thread
 * or task conversation the channel it hangs under (two levels: a thread in a
 * task's conversation). Null when it is not in a lounge. One indexed query:
 * it runs on hot paths (every agent thread follow).
 */
export async function resolveAgentLounge(
  channelId: string,
  executor: DatabaseExecutor = getDb(),
): Promise<{ channelId: string; agentId: string | null } | null> {
  const result = await executor.execute<{ channel_id: string; agent_id: string | null }>(sql`
    SELECT l.channel_id, l.agent_id
    FROM channels c
    LEFT JOIN channels p ON p.id = c.parent_channel_id
    JOIN agent_lounges l ON l.channel_id IN (c.id, c.parent_channel_id, p.parent_channel_id)
    WHERE c.id = ${channelId}::uuid
    LIMIT 1
  `);
  const row = result.rows[0];
  return row ? { channelId: row.channel_id, agentId: row.agent_id } : null;
}

/**
 * True when `channelId` (or the channel it hangs under) is a lounge and
 * `agentId` is not its agent: for the few things only the lounge's own agent
 * does there (be a member, hold reminders). Posting is not one of them
 * (canAgentPostToChannel).
 */
export async function isLoungeOutsiderAgent(
  channelId: string,
  agentId: string,
  executor: DatabaseExecutor = getDb(),
): Promise<boolean> {
  const lounge = await resolveAgentLounge(channelId, executor);
  return lounge !== null && lounge.agentId !== agentId;
}

/** The subset of `agentIds` that may not take part in `channelId` (all of them but its agent, when it is a lounge). */
export async function filterLoungeOutsiderAgents(
  channelId: string,
  agentIds: readonly string[],
  executor: DatabaseExecutor = getDb(),
): Promise<Set<string>> {
  if (agentIds.length === 0) return new Set();
  const lounge = await resolveAgentLounge(channelId, executor);
  if (!lounge) return new Set();
  return new Set(agentIds.filter((agentId) => agentId !== lounge.agentId));
}

/**
 * An agent's lounge as the DM list carries it on the agent's DM row.
 * `listed`: whether the web lists it for this person
 * (listedLoungeChannelIds); clients read that, not `joined`. `unreadCount` /
 * `mentionCount`: channelService.loungeUnreadForUser (unread / unread
 * mentions in the lounge's threads they follow, plus, while they are a
 * member, its own top-level unread).
 */
export type AgentLoungeDmSummary = { channelId: string; joined: boolean; listed: boolean; unreadCount: number; mentionCount: number };

/** A lounge listed for a person whose agent they have no DM row with (GET /channels/dm?include=lounges). */
export type ListedLoungeRow = {
  channelId: string;
  archived: boolean;
  joined: boolean;
  agent: { id: string; name: string; displayName: string | null; description: string | null; avatarUrl: string | null };
};

/**
 * A per-request memo of followedLoungeChannelIds for one person (the DM list
 * asks both listedLoungeChannelIds and listListedLoungesInServer): their
 * follows are read once. Use one only for one `userId` and one executor.
 */
export type LoungeFollowMemo = { followedLoungeIds?: Promise<ReadonlySet<string>> };

/**
 * The lounges (any Server, deleted or not) in which `userId` follows (not
 * unfollowed) at least one live thread or task conversation, a thread of a
 * task conversation included: the followed channel's parent, or its parent's
 * parent, is the lounge. Their follows are read once (by follower, indexed);
 * per follow two channel lookups by id, instead of rescanning every follow
 * per lounge. One query, or none with a `memo` that has it.
 */
export function followedLoungeChannelIds(
  userId: string,
  executor: DatabaseExecutor = getDb(),
  memo?: LoungeFollowMemo,
): Promise<ReadonlySet<string>> {
  if (memo?.followedLoungeIds) return memo.followedLoungeIds;
  const pending = (async () => {
    const result = await executor.execute<{ channel_id: string }>(sql`
      WITH followed AS (
        SELECT t.parent_channel_id AS parent_id, tp.parent_channel_id AS grandparent_id
        FROM thread_follows tf
        JOIN channels t ON t.id = tf.thread_channel_id AND t.deleted_at IS NULL
        LEFT JOIN channels tp ON tp.id = t.parent_channel_id
        WHERE tf.follower_type = 'user'
          AND tf.follower_id = ${userId}::uuid
          AND tf.unfollowed_at IS NULL
      )
      SELECT l.channel_id
      FROM agent_lounges l
      WHERE l.channel_id IN (SELECT parent_id FROM followed UNION SELECT grandparent_id FROM followed)
    `);
    return new Set(result.rows.map((row) => row.channel_id)) as ReadonlySet<string>;
  })();
  if (memo) memo.followedLoungeIds = pending;
  return pending;
}

/**
 * The live lounges of `serverId` (channel not deleted, agent there) that are
 * listed for `userId` (listedLoungeChannelIds' rule), with their agent. Two
 * queries (followedLoungeChannelIds', none with a `memo` that has it, then
 * the lounges).
 */
export async function listListedLoungesInServer(
  serverId: string,
  userId: string,
  executor: DatabaseExecutor = getDb(),
  memo?: LoungeFollowMemo,
): Promise<ListedLoungeRow[]> {
  const followed = [...await followedLoungeChannelIds(userId, executor, memo)];
  const result = await executor.execute<{
    channel_id: string; archived: boolean; joined: boolean;
    agent_id: string; agent_name: string; agent_display_name: string | null; agent_description: string | null; agent_avatar_url: string | null;
  }>(sql`
    SELECT l.channel_id, (c.archived_at IS NOT NULL) AS archived,
           EXISTS (SELECT 1 FROM channel_humans ch WHERE ch.channel_id = l.channel_id AND ch.user_id = ${userId}::uuid) AS joined,
           a.id AS agent_id, a.name AS agent_name, a.display_name AS agent_display_name,
           a.description AS agent_description, a.avatar_url AS agent_avatar_url
    FROM agent_lounges l
    JOIN channels c ON c.id = l.channel_id AND c.deleted_at IS NULL
    JOIN agents a ON a.id = l.agent_id AND a.deleted_at IS NULL
    WHERE l.server_id = ${serverId}::uuid
      AND (
        EXISTS (SELECT 1 FROM channel_humans ch WHERE ch.channel_id = l.channel_id AND ch.user_id = ${userId}::uuid)
        OR l.channel_id = ANY(${sql.param(followed)}::uuid[])
      )
  `);
  return result.rows.map((row) => ({
    channelId: row.channel_id,
    archived: row.archived === true,
    joined: row.joined === true,
    agent: { id: row.agent_id, name: row.agent_name, displayName: row.agent_display_name, description: row.agent_description, avatarUrl: row.agent_avatar_url },
  }));
}

/**
 * The lounges among `loungeChannelIds` that `userId`'s sidebar lists: they
 * are a member of it (channel_humans), or follow (not unfollowed) at least
 * one thread or task conversation in it, a thread of a task conversation
 * included (followedLoungeChannelIds). Two queries for the whole list (one
 * with a `memo` that has the follows).
 */
export async function listedLoungeChannelIds(
  loungeChannelIds: readonly string[],
  userId: string,
  executor: DatabaseExecutor = getDb(),
  memo?: LoungeFollowMemo,
): Promise<Set<string>> {
  const ids = [...new Set(loungeChannelIds)];
  if (ids.length === 0) return new Set();
  const followed = await followedLoungeChannelIds(userId, executor, memo);
  const joined = await executor
    .select({ channelId: channelHumans.channelId })
    .from(channelHumans)
    .where(and(eq(channelHumans.userId, userId), inArray(channelHumans.channelId, ids)));
  return new Set([...joined.map((row) => row.channelId), ...ids.filter((id) => followed.has(id))]);
}

/**
 * agentId -> its lounge (if it has one that is not deleted), whether
 * `userId` has joined it and whether it is listed for them, for the agents of
 * a DM list; its unread from `unreadOf` (one batched read for all of them).
 * Three queries (two with a `memo` that has the follows) plus `unreadOf`'s.
 */
export async function loungeSummariesForAgents(
  agentIds: readonly string[],
  userId: string,
  unreadOf: (loungeChannelIds: string[]) => Promise<Map<string, { unreadCount: number; mentionCount: number }>>,
  executor: DatabaseExecutor = getDb(),
  memo?: LoungeFollowMemo,
): Promise<Map<string, AgentLoungeDmSummary>> {
  const ids = [...new Set(agentIds)];
  if (ids.length === 0) return new Map();
  const lounges = await executor
    .select({ agentId: agentLounges.agentId, channelId: agentLounges.channelId })
    .from(agentLounges)
    .innerJoin(channels, eq(channels.id, agentLounges.channelId))
    .where(and(inArray(agentLounges.agentId, ids), isNull(channels.deletedAt)));
  if (lounges.length === 0) return new Map();
  const loungeIds = lounges.map((row) => row.channelId);
  // In turn, not side by side: `executor` may be one transaction's connection.
  const joinedRows = await executor
    .select({ channelId: channelHumans.channelId })
    .from(channelHumans)
    .where(and(eq(channelHumans.userId, userId), inArray(channelHumans.channelId, loungeIds)));
  const joined = new Set(joinedRows.map((row) => row.channelId));
  // listedLoungeChannelIds' rule, with the membership read above.
  const followed = await followedLoungeChannelIds(userId, executor, memo);
  const listed = new Set(loungeIds.filter((id) => joined.has(id) || followed.has(id)));
  // A lounge not listed for them counts nothing by definition: read unread only for listed ones (none: no read).
  const listedIds = loungeIds.filter((id) => listed.has(id));
  const unread = listedIds.length > 0 ? await unreadOf(listedIds) : new Map<string, { unreadCount: number; mentionCount: number }>();
  return new Map(lounges.map((row) => [row.agentId!, {
    channelId: row.channelId,
    joined: joined.has(row.channelId),
    listed: listed.has(row.channelId),
    unreadCount: unread.get(row.channelId)?.unreadCount ?? 0,
    mentionCount: unread.get(row.channelId)?.mentionCount ?? 0,
  }]));
}

/**
 * Every lounge of `serverId`, and whether it is live: the channel is neither
 * deleted nor archived and its agent is still there (an agent's deletion
 * ends its lounge as a sidebar target). Says nothing about who may read
 * them; callers apply the channel read rule (filterUserAccessibleChannelIds).
 */
export async function listServerLounges(
  serverId: string,
  executor: DatabaseExecutor = getDb(),
): Promise<Array<{ channelId: string; live: boolean }>> {
  const rows = await executor
    .select({
      channelId: agentLounges.channelId,
      live: sql<boolean>`(${channels.deletedAt} is null and ${channels.archivedAt} is null and ${agents.id} is not null and ${agents.deletedAt} is null)`,
    })
    .from(agentLounges)
    .innerJoin(channels, eq(channels.id, agentLounges.channelId))
    .leftJoin(agents, eq(agents.id, agentLounges.agentId))
    .where(eq(agentLounges.serverId, serverId));
  return rows.map((row) => ({ channelId: row.channelId, live: row.live === true }));
}

export async function isAgentLoungeChannel(channelId: string, executor: DatabaseExecutor = getDb()): Promise<boolean> {
  const [row] = await executor
    .select({ channelId: agentLounges.channelId })
    .from(agentLounges)
    .where(eq(agentLounges.channelId, channelId));
  return Boolean(row);
}

export type OpenedAgentLounge = {
  channel: typeof channels.$inferSelect;
  created: boolean;
};

export class AgentLoungeAgentNotFoundError extends Error {
  constructor() {
    super("Agent not found");
  }
}

/**
 * The agent's lounge, created on first open. Only for an active agent of
 * `serverId`; the caller has checked the flag and that the opener is a
 * non-guest member. Opening joins nobody (nor does posting: nobody but its
 * agent is a member).
 * The channel is not counted against the plan's channel limit and gets no
 * channel admin: nobody becomes its manager by opening it.
 */
/**
 * The agent's live lounge, or null when it has none yet (or it was deleted).
 * Read-only: never creates one (`GET /agents/:id/lounge`, #proj-chat:#15: a
 * `lounge:@agent` reference to an agent without a lounge is "not found", and
 * following it must not make one).
 */
export async function findAgentLounge(serverId: string, agentId: string, executor: DatabaseExecutor = getDb()): Promise<typeof channels.$inferSelect | null> {
  const [row] = await executor
    .select({ channel: channels })
    .from(agentLounges)
    .innerJoin(channels, eq(channels.id, agentLounges.channelId))
    .where(and(eq(agentLounges.agentId, agentId), eq(agentLounges.serverId, serverId), eq(channels.serverId, serverId), isNull(channels.deletedAt)))
    .limit(1);
  return row?.channel ?? null;
}

export async function openOrCreateAgentLounge(serverId: string, agentId: string): Promise<OpenedAgentLounge> {
  const opened = await openOrCreateAgentLoungeLocked(serverId, agentId);
  // This process sees a new lounge in its unread at once; others within LOUNGE_IDS_CACHE_TTL_MS.
  if (opened.created) forgetCachedLoungeChannelIds(serverId);
  return opened;
}

async function openOrCreateAgentLoungeLocked(serverId: string, agentId: string): Promise<OpenedAgentLounge> {
  return withServerLock(serverId, 3, async (tx) => {
    const [agent] = await tx
      .select({ id: agents.id, name: agents.name })
      .from(agents)
      .where(and(eq(agents.id, agentId), eq(agents.serverId, serverId), isNull(agents.deletedAt)));
    if (!agent) throw new AgentLoungeAgentNotFoundError();

    const [existing] = await tx
      .select({ channel: channels })
      .from(agentLounges)
      .innerJoin(channels, eq(channels.id, agentLounges.channelId))
      .where(eq(agentLounges.agentId, agentId));
    if (existing && existing.channel.deletedAt === null) return { channel: existing.channel, created: false };
    if (existing) {
      // Deleted by an admin: release the binding (the deleted channel stays a
      // lounge closed to every agent) and start a new one.
      await tx.update(agentLounges).set({ agentId: null }).where(eq(agentLounges.channelId, existing.channel.id));
    }

    // The reserved slug (agentLoungeSlug): no person's channel can take it, so
    // there is nothing to probe for. Only two agents of this Server sharing a
    // name prefix and the first 4 id characters collide; they get 8.
    let name = agentLoungeSlug(agent.name, agent.id);
    const [taken] = await tx
      .select({ id: channels.id })
      .from(channels)
      .where(and(eq(channels.serverId, serverId), eq(channels.name, name), isNull(channels.deletedAt)))
      .limit(1);
    if (taken) name = agentLoungeSlug(agent.name, agent.id, 8);

    const [channel] = await tx.insert(channels).values({ serverId, name, type: "channel" }).returning();
    await tx.insert(agentLounges).values({ channelId: channel.id, serverId, agentId });
    // read-position: new conversation, no history before this join (no row = position 0)
    await tx.insert(channelAgents).values({ channelId: channel.id, agentId, role: "member" });
    return { channel, created: true };
  });
}

/**
 * The lounge a pre-slug lounge name still points to (#proj-chat:#15): after
 * the move to `_lounge-…` the old name resolves to the lounge and no channel
 * may take it, so a reply to it never lands elsewhere. null when `name` never
 * was one (or the lounge is deleted).
 */
export async function activeLegacyLoungeChannelId(
  serverId: string,
  name: string,
  executor: DatabaseExecutor = getDb(),
): Promise<string | null> {
  const [row] = await executor
    .select({ channelId: agentLoungeLegacyNames.channelId })
    .from(agentLoungeLegacyNames)
    .innerJoin(channels, eq(channels.id, agentLoungeLegacyNames.channelId))
    .where(and(
      eq(agentLoungeLegacyNames.serverId, serverId),
      eq(agentLoungeLegacyNames.name, name),
      isNull(channels.deletedAt),
    ))
    .limit(1);
  return row?.channelId ?? null;
}
