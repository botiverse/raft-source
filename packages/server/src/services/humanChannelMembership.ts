import { sql, type SQL, type SQLWrapper } from "drizzle-orm";
import { getDb, type DatabaseExecutor } from "../db";
import { resolveJointHumanEntrySql } from "./jointHumanMembershipAccess";

/**
 * Whether person `userId` is a member of the top-level conversation
 * `channel` (a SQL predicate, correlated on both):
 * - `private` / `dm`: their channel_humans row;
 * - `joint`: their J entry through this local projection
 *   (resolveJointHumanEntrySql: active J and projection, a live channel and
 *   server, the entry identity with the Guest rule, no pending removal, the
 *   source-exit gate). A channel_humans row on a joint copy counts for nothing:
 *   it may be stale, and a member admitted through another server has none;
 * - anything else (public `channel`, `thread`, `task`, unknown): false. A
 *   caller decides public reads itself and judges a thread or task by its
 *   local parent.
 *
 * The same answer as isChannelHuman for these types; with "public channel"
 * added, the same as canUserAccessChannel for a non-guest. One definition
 * for SQL reads that ask "is this person in it" over many rows.
 */
export type HumanChannelMemberSql = ((
  channel: { id: SQLWrapper; type: SQLWrapper },
  userId: SQLWrapper,
) => SQL<boolean>) & {
  /**
   * The local joint copies in scope (top-level `joint` channels only, never a
   * thread or task face): the only joints the predicate can admit. A list
   * read uses them as its joint candidates instead of scanning
   * joint_channel_servers.
   */
  readonly jointLocalChannelIds: readonly string[];
};

/**
 * Builds the predicate. Resolve it once per request or batch (it reads the
 * joint source-exit flags for `scope`), then use it for every row. `scope`
 * bounds the joint projections it can admit, as resolveJointHumanEntrySql's
 * input does (e.g. `{ serverId }` for one server's reads); an empty list admits
 * no joint.
 */
export async function resolveHumanChannelMemberSql(
  scope: Parameters<typeof resolveJointHumanEntrySql>[0],
  tx: DatabaseExecutor = getDb(),
): Promise<HumanChannelMemberSql> {
  const jointEntry = await resolveJointHumanEntrySql(scope, tx);
  const member = (channel: { id: SQLWrapper; type: SQLWrapper }, userId: SQLWrapper) => sql<boolean>`(
    (${channel.type} IN ('private', 'dm') AND EXISTS (
      SELECT 1 FROM channel_humans hcm_ch WHERE hcm_ch.channel_id = ${channel.id} AND hcm_ch.user_id = ${userId}
    ))
    OR (${channel.type} = 'joint' AND ${jointEntry(channel.id, userId)})
  )`;
  return Object.assign(member, { jointLocalChannelIds: jointEntry.localChannelIds });
}

/**
 * The people among `userIds` who are members of `channel`
 * (resolveHumanChannelMemberSql), in a fixed number of queries.
 */
export async function filterHumanChannelMembers(
  channel: { id: string; type: string },
  userIds: readonly string[],
  tx: DatabaseExecutor = getDb(),
): Promise<Set<string>> {
  const ids = [...new Set(userIds)];
  if (ids.length === 0) return new Set();
  if (channel.type !== "private" && channel.type !== "dm" && channel.type !== "joint") return new Set();
  const member = await resolveHumanChannelMemberSql(
    { localChannelIds: channel.type === "joint" ? [channel.id] : [] },
    tx,
  );
  const rows = await tx.execute<{ userId: string }>(sql`
    SELECT u.id::text AS "userId"
    FROM (VALUES ${sql.join(ids.map((id) => sql`(${id}::uuid)`), sql`, `)}) AS u(id)
    WHERE ${member({ id: sql`${channel.id}::uuid`, type: sql`${channel.type}::text` }, sql`u.id`)}`);
  return new Set(rows.rows.map((row) => row.userId));
}

/**
 * isChannelHuman as a SQL predicate, for any conversation type: on a `joint`,
 * the J entry (`member`); on anything else, a channel_humans row, a public
 * channel included (there it means "joined", not "may read"). For reads that
 * list what a person is in (Activity chats, marked-unread scopes, rosters).
 */
export function humanChannelJoinedSql(
  member: HumanChannelMemberSql,
  channel: { id: SQLWrapper; type: SQLWrapper },
  userId: SQLWrapper,
): SQL<boolean> {
  return sql<boolean>`(
    (${channel.type} NOT IN ('private', 'dm', 'joint') AND EXISTS (
      SELECT 1 FROM channel_humans hcj_ch WHERE hcj_ch.channel_id = ${channel.id} AND hcj_ch.user_id = ${userId}
    ))
    OR ${member(channel, userId)}
  )`;
}

/**
 * The people joined to `channel` (humanChannelJoinedSql), as a subquery
 * selecting `user_id`, correlated on `channel`. Candidates are its
 * channel_humans rows and, on a joint, every J member of its joint; each is
 * kept only if the predicate admits them, so a stale row on a joint copy
 * counts for nothing and a J member without a row counts.
 */
export function humanChannelJoinedIdsSql(
  member: HumanChannelMemberSql,
  channel: { id: SQLWrapper; type: SQLWrapper },
): SQL {
  return sql`SELECT hcj_ids.user_id FROM (
      SELECT hcj_ids_ch.user_id FROM channel_humans hcj_ids_ch WHERE hcj_ids_ch.channel_id = ${channel.id}
      UNION
      SELECT hcj_ids_jm.user_id FROM joint_channel_servers hcj_ids_p
      JOIN joint_channel_members hcj_ids_jm ON hcj_ids_jm.joint_channel_id = hcj_ids_p.joint_channel_id
      WHERE hcj_ids_p.local_channel_id = ${channel.id} AND ${channel.type} = 'joint'
    ) hcj_ids WHERE ${humanChannelJoinedSql(member, channel, sql`hcj_ids.user_id`)}`;
}

/**
 * The people among `userIds` joined to `channel` (humanChannelJoinedSql; the
 * batched isChannelHuman), in a fixed number of queries.
 */
export async function filterHumanChannelJoined(
  channel: { id: string; type: string },
  userIds: readonly string[],
  tx: DatabaseExecutor = getDb(),
): Promise<Set<string>> {
  const ids = [...new Set(userIds)];
  if (ids.length === 0) return new Set();
  const member = await resolveHumanChannelMemberSql(
    { localChannelIds: channel.type === "joint" ? [channel.id] : [] },
    tx,
  );
  const rows = await tx.execute<{ userId: string }>(sql`
    SELECT u.id::text AS "userId"
    FROM (VALUES ${sql.join(ids.map((id) => sql`(${id}::uuid)`), sql`, `)}) AS u(id)
    WHERE ${humanChannelJoinedSql(member, { id: sql`${channel.id}::uuid`, type: sql`${channel.type}::text` }, sql`u.id`)}`);
  return new Set(rows.rows.map((row) => row.userId));
}

/**
 * The conversations among `channelIds` that person `userId` has joined
 * (humanChannelJoinedSql; isChannelHuman over many channels for one person),
 * in a fixed number of queries. For a read that lists a person's rows first
 * and checks the few joint copies among them afterwards.
 */
export async function filterChannelsHumanJoined(
  userId: string,
  channelIds: readonly string[],
  tx: DatabaseExecutor = getDb(),
): Promise<Set<string>> {
  const ids = [...new Set(channelIds)];
  if (ids.length === 0) return new Set();
  const member = await resolveHumanChannelMemberSql({ localChannelIds: ids }, tx);
  const rows = await tx.execute<{ id: string }>(sql`
    SELECT c.id::text AS id
    FROM channels c
    WHERE c.id = ANY(${sql.param(ids)}::uuid[])
      AND ${humanChannelJoinedSql(member, { id: sql`c.id`, type: sql`c.type` }, sql`${userId}::uuid`)}`);
  return new Set(rows.rows.map((row) => row.id));
}
