// What the closed-server purge keeps of a server (closedServerPurgeDelete.ts:
// the channel step skips `all`, the apps are told `apps`). One rule for the
// purge and for what of a closed server is still read: platform/visibility
// closedServerJointObjects asks keptChannelsOf too (an app object homed in
// `apps` is kept, and read by a joint's live servers), so the two never drift.
// Who keeps a joint alive at all is jointKeptAliveSql's, in one place: a joint
// nothing else keeps is the purge's to delete (orphanedJointsOf), not kept.
import { and, eq, inArray, or, sql, type SQL } from "drizzle-orm";
import type { ServerId } from "@botiverse/raft-shared";
import type { DatabaseExecutor } from "../db/index";
import { agentMigrationReceiptChannels, channels, jointChannels, jointChannelServers } from "../db/schema";
import { uuidArray } from "./visibilityService";

/**
 * The channels the purge keeps (header): roots by why, and every kept channel
 * of the server (roots, `joint` channels, what is under them: `all`, what the
 * channel step skips and the finish's row deletes keep). `apps`: what the
 * apps are told (keepChannelIds), `all` without the server's copies of the
 * joints it has left (and what is under them), and the storage channels of
 * every joint the server is still in (a projection of
 * KEPT_STORAGE_PROJECTION_STATUSES), and what is under them: the joint's
 * messages there are another server's (joint_storage) and stay, so an app
 * object of the server homed there stays with them (Tenny, 2026-11: the server's Artifacts in a joint follow its
 * messages there). Only for the apps: a finish row naming a storage channel
 * is still the closed server's own (a read cursor, a pref) and goes.
 */
export interface KeptChannels {
  joint: ReadonlySet<string>;
  receipt: ReadonlySet<string>;
  all: string[];
  apps: string[];
  /**
   * The joints this server's purge deletes (orphanedJointsOf): no other
   * server keeps them alive (jointKeptAliveSql). Their channels stay out of
   * `apps`, except a joint an open server still sees a channel of
   * (liveCopiesOf): the joint step leaves it untouched, so the server's app
   * objects homed in it stay too, and the joint step deletes them only when
   * it deletes the joint (v1.64.0 static review L6). `joint` and `all` still
   * name the server's own copies, so the channel step leaves them to the
   * joint step (closedServerPurgeDelete.ts), which deletes each joint as a
   * whole.
   */
  orphanedJoints: OrphanedJoint[];
}

/** A top-level joint (its canonical channel) the purge of a server deletes. */
export interface OrphanedJoint {
  jointId: string;
  canonicalChannelId: string;
}

const DAY_MS = 24 * 3_600_000;
/** A server is purged this long after it was closed (re-exported by closedServerPurgeDelete.ts). */
export const CLOSED_SERVER_PURGE_AFTER_MS = 30 * DAY_MS;
/** A server closed before this (now - CLOSED_SERVER_PURGE_AFTER_MS) is the purge's, and keeps no joint. */
export const closedServerPurgeCutoff = (now: Date) => new Date(now.getTime() - CLOSED_SERVER_PURGE_AFTER_MS);

/**
 * Who keeps a joint alive once `purgingServerId` is purged, at `now` (the
 * run's clock; Tenny, #proj-raft-computer:#55 64111140): another server that
 * is OPEN with an ACTIVE projection of the joint, or one closed LESS than
 * CLOSED_SERVER_PURGE_AFTER_MS before `now` with a projection of ANY status
 * (closing disconnects its projections, serverService
 * softDeleteServerInTransaction and the mirror's `retire`, so a status means
 * nothing there). A server closed that long or more keeps nothing, purged or
 * not: a closed server is never reopened (close_server, drizzle 0912, is the
 * only writer of servers.deleted_at, and trigger
 * servers_deleted_at_owner_only refuses clearing it with 42501,
 * db/serversDeletedAtOwnerOnly.test.ts; manual
 * agent-knowledge/server-management.md:162 "No undelete / restore"); its 30
 * days are the window for disputes and manual fixes, not for a reopen. An
 * open server whose projection is disconnected, and the creator as such,
 * keep nothing: no path brings a disconnected server back without an active
 * member's invite (channelService acceptJointChannelInvite: the invite's
 * sender must hold an active projection). The one place the rule is
 * written: change it here, and the purge (orphanedJointsOf) and the
 * visibility readers (keptChannelsOf `apps`) both follow.
 */
export function jointKeptAliveSql(jointId: SQL, purgingServerId: string, now: Date): SQL {
  return sql`EXISTS (SELECT 1 FROM joint_channel_servers keeper
      JOIN servers keeper_server ON keeper_server.id = keeper.server_id
     WHERE keeper.joint_channel_id = ${jointId}
       AND keeper.server_id <> ${purgingServerId}::uuid
       AND ((keeper_server.deleted_at IS NULL AND keeper.status = 'active')
            OR keeper_server.deleted_at >= ${closedServerPurgeCutoff(now).toISOString()}::timestamptz))`;
}

const rowsOf = <T>(result: unknown) => (result as { rows: T[] }).rows;

/**
 * The top-level joints the server is a member of (a projection of any status,
 * or the creator: joint_channels.created_by_server_id) that nothing keeps
 * alive without it (jointKeptAliveSql): its purge deletes them. A joint thread
 * or task conversation is a joint too, deleted with its top-level one.
 */
export async function orphanedJointsOf(tx: DatabaseExecutor, serverId: ServerId, now: Date): Promise<OrphanedJoint[]> {
  return rowsOf<{ joint_id: string; canonical_channel_id: string }>(await tx.execute(sql`
    WITH member_joints AS (
      SELECT joint_channel_id AS id FROM joint_channel_servers WHERE server_id = ${serverId}::uuid
      UNION
      SELECT id FROM joint_channels WHERE created_by_server_id = ${serverId}::uuid
    )
    SELECT joint.id::text AS joint_id, joint.canonical_channel_id::text AS canonical_channel_id
      FROM member_joints
      JOIN joint_channels joint ON joint.id = member_joints.id
      JOIN channels canonical ON canonical.id = joint.canonical_channel_id
     WHERE canonical.parent_channel_id IS NULL
       AND canonical.type NOT IN ('thread', 'task')
       AND NOT ${jointKeptAliveSql(sql`joint.id`, serverId, now)}
     ORDER BY joint.id`)).map((row) => ({ jointId: row.joint_id, canonicalChannelId: row.canonical_channel_id }));
}

/** Whether the joint is still one the server's purge deletes (read again before each joint's deletes). */
export async function stillOrphaned(tx: DatabaseExecutor, jointId: string, serverId: ServerId, now: Date): Promise<boolean> {
  const [row] = rowsOf<{ orphaned: boolean }>(await tx.execute(sql`
    SELECT NOT ${jointKeptAliveSql(sql`${jointId}::uuid`, serverId, now)} AS orphaned FROM joint_channels WHERE id = ${jointId}::uuid`));
  return row?.orphaned === true;
}

/**
 * Every channel of an orphaned joint, in the order the joint step deletes
 * them so that a stop anywhere resumes (the server's own projection row,
 * which makes it find the joint again, goes last, with the canonical channel,
 * in one transaction):
 * - `children`: every server's copies of the joint's threads and task
 *   conversations, what is under every server's copy of the joint, then the
 *   canonical channel's threads and task conversations (their joint rows go
 *   with them by cascade);
 * - `peerCopies`: the other servers' copies of the joint (their projection
 *   rows by cascade; a disconnected copy is normally soft-deleted, see
 *   `liveCopies`);
 * - `ownCopy`, and the canonical channel (the joint and its remaining rows by cascade).
 * `purgedPeers`: the other members already purged, whose Artifacts homed here
 * no purge of theirs will visit again.
 * `liveCopies` (liveCopiesOf): the joint's channels an open server still
 * sees. While there is one, the joint step deletes nothing
 * of the joint (Tenny, #proj-raft-computer:#55 review 1).
 */
export interface JointDeletion extends OrphanedJoint {
  children: string[];
  peerCopies: string[];
  ownCopy: string | null;
  purgedPeers: ServerId[];
  liveCopies: Array<{ channelId: string; serverId: ServerId }>;
  /**
   * The other members closed CLOSED_SERVER_PURGE_AFTER_MS or more and not
   * yet purged (closedPeersOf). The joint step deletes the joint only when
   * the flag gives every one of them `delete` too: the per-server flag is a
   * hold, and a held server's share of a joint stays with it (v1.64.0 static
   * review L7).
   */
  closedPeers: ServerId[];
  all: ReadonlySet<string>;
}

/** An orphaned joint's channels (JointDeletion's lists), for many joints in a constant number of queries. */
type JointChannels = Pick<JointDeletion, "jointId" | "canonicalChannelId" | "children" | "peerCopies" | "ownCopy" | "all">;

/**
 * The channels of each orphaned joint (JointDeletion), three queries however
 * many joints: keptChannelsOf asks it for every orphaned joint of the server
 * on each call, the visibility readers included (platform/visibility
 * keptInJoint), so its cost must not grow with the joints.
 */
export async function orphanedJointChannelsOf(tx: DatabaseExecutor, joints: readonly OrphanedJoint[], serverId: ServerId): Promise<JointChannels[]> {
  if (joints.length === 0) return [];
  const canonicals = joints.map((joint) => joint.canonicalChannelId);
  const copies = rowsOf<{ joint_id: string; server_id: string; local_channel_id: string }>(await tx.execute(sql`
    SELECT joint_channel_id::text AS joint_id, server_id::text, local_channel_id::text FROM joint_channel_servers
     WHERE joint_channel_id = ANY(${uuidArray(joints.map((joint) => joint.jointId))}) ORDER BY server_id`));
  const childCopies = rowsOf<{ parent: string; id: string }>(await tx.execute(sql`
    SELECT child_canonical.parent_channel_id::text AS parent, copy.local_channel_id::text AS id FROM joint_channel_servers copy
      JOIN joint_channels child ON child.id = copy.joint_channel_id
      JOIN channels child_canonical ON child_canonical.id = child.canonical_channel_id
     WHERE child_canonical.parent_channel_id = ANY(${uuidArray(canonicals)}) ORDER BY 2`));
  // What is under every copy and under each canonical channel, in one query.
  const under = rowsOf<{ parent: string; id: string }>(await tx.execute(sql`
    SELECT parent_channel_id::text AS parent, id::text AS id FROM channels
     WHERE parent_channel_id = ANY(${uuidArray([...canonicals, ...copies.map((row) => row.local_channel_id)])}) ORDER BY 2`));
  const underOf = new Map<string, string[]>();
  for (const row of under) underOf.set(row.parent, [...(underOf.get(row.parent) ?? []), row.id]);
  return joints.map((joint) => {
    const canonical = joint.canonicalChannelId;
    const own = copies.filter((row) => row.joint_id === joint.jointId);
    const copyIds = own.map((row) => row.local_channel_id);
    const tops = new Set([canonical, ...copyIds]);
    const children = [...new Set([
      ...childCopies.filter((row) => row.parent === canonical).map((row) => row.id),
      ...copyIds.flatMap((id) => underOf.get(id) ?? []),
      ...(underOf.get(canonical) ?? []),
    ])].filter((id) => !tops.has(id));
    const ownCopy = own.find((row) => row.server_id === serverId)?.local_channel_id;
    return {
      ...joint,
      children,
      peerCopies: own.filter((row) => row.server_id !== serverId && row.local_channel_id !== canonical).map((row) => row.local_channel_id),
      ownCopy: ownCopy && ownCopy !== canonical ? ownCopy : null,
      all: new Set([...children, ...tops]),
    };
  });
}

/**
 * Of these channels, the ones an open server still sees: not soft-deleted,
 * on an OPEN server (servers.deleted_at IS NULL) that is not the purging one
 * and not the joint storage server (servers.kind; an old-model joint's
 * canonical channel on a normal server counts as that server's). A closed
 * server's copy never blocks (Tenny, #proj-raft-computer:#55 64111140): one
 * closed less than 30 days ago keeps the whole joint (jointKeptAliveSql), so
 * the joint is not planned at all; one closed longer is the purge's, and a
 * closed server is never reopened (close_server is the only writer of
 * servers.deleted_at; manual agent-knowledge/server-management.md:162 "No
 * undelete / restore"). An open server's copy blocks whatever its
 * projection says: a disconnect soft-deletes the server's copies, but
 * task-conversation copies used to stay active (channelService
 * disconnectJointProjectionInTransaction, #wg-rbac:#115), and thread copies
 * whose own projection stayed active under a soft-deleted parent copy exist
 * in production (Ray, #55 5c85ed73).
 */
async function liveCopiesOf(tx: DatabaseExecutor, channelIds: readonly string[], serverId: ServerId): Promise<JointDeletion["liveCopies"]> {
  if (channelIds.length === 0) return [];
  return rowsOf<{ id: string; server_id: string }>(await tx.execute(sql`
    SELECT channel.id::text AS id, channel.server_id::text AS server_id FROM channels channel
      JOIN servers owner ON owner.id = channel.server_id
     WHERE channel.id = ANY(${uuidArray(channelIds)})
       AND channel.deleted_at IS NULL
       AND channel.server_id <> ${serverId}::uuid
       AND owner.kind <> 'joint_storage'
       AND owner.deleted_at IS NULL
     ORDER BY 1`)).map((row) => ({ channelId: row.id, serverId: row.server_id as ServerId }));
}

/**
 * The joint's other members (a projection of any status, or its creator; not
 * the joint storage server) closed at least CLOSED_SERVER_PURGE_AFTER_MS
 * before `now` and not yet purged: they keep nothing (jointKeptAliveSql), but
 * their own purge may be held by the flag (JointDeletion.closedPeers). One
 * closed less long keeps the joint, so it is never one of these.
 */
export async function closedPeersOf(tx: DatabaseExecutor, jointId: string, serverId: ServerId, now: Date): Promise<ServerId[]> {
  return rowsOf<{ id: string }>(await tx.execute(sql`
    SELECT member.id::text AS id FROM servers member
     WHERE member.id <> ${serverId}::uuid AND member.purged_at IS NULL AND member.kind <> 'joint_storage'
       AND member.deleted_at < ${closedServerPurgeCutoff(now).toISOString()}::timestamptz
       AND (member.id IN (SELECT server_id FROM joint_channel_servers WHERE joint_channel_id = ${jointId}::uuid)
            OR member.id = (SELECT created_by_server_id FROM joint_channels WHERE id = ${jointId}::uuid))
     ORDER BY member.id`)).map((row) => row.id as ServerId);
}

export async function jointDeletionOf(tx: DatabaseExecutor, joint: OrphanedJoint, serverId: ServerId, now: Date): Promise<JointDeletion> {
  const [planned] = await orphanedJointChannelsOf(tx, [joint], serverId);
  const purgedPeers = rowsOf<{ id: string }>(await tx.execute(sql`
    SELECT member.id::text AS id FROM servers member
     WHERE member.id <> ${serverId}::uuid AND member.purged_at IS NOT NULL
       AND (member.id IN (SELECT server_id FROM joint_channel_servers WHERE joint_channel_id = ${joint.jointId}::uuid)
            OR member.id = (SELECT created_by_server_id FROM joint_channels WHERE id = ${joint.jointId}::uuid))
     ORDER BY member.id`)).map((row) => row.id as ServerId);
  return {
    ...planned!,
    purgedPeers,
    liveCopies: await liveCopiesOf(tx, [...planned!.all], serverId),
    closedPeers: await closedPeersOf(tx, joint.jointId, serverId, now),
  };
}

/**
 * The projection statuses whose joint's storage channel the apps keep
 * (KeptChannels.apps): only a joint the server is still in (Tenny,
 * 2026-11); one it has disconnected from is purged as before.
 */
export const KEPT_STORAGE_PROJECTION_STATUSES = ["active"] as const satisfies ReadonlyArray<typeof jointChannelServers.$inferSelect.status>;

/** `now`: the clock the keep rule (jointKeptAliveSql) is read at; the purge passes its run's. */
export async function keptChannelsOf(tx: DatabaseExecutor, serverId: ServerId, now: Date = new Date()): Promise<KeptChannels> {
  const projections = await tx.select({ id: jointChannelServers.localChannelId, status: jointChannelServers.status }).from(jointChannelServers)
    .where(eq(jointChannelServers.serverId, serverId));
  const joint = projections.map((row) => row.id);
  const receipt = (await tx.select({ id: agentMigrationReceiptChannels.channelId }).from(agentMigrationReceiptChannels)
    .where(eq(agentMigrationReceiptChannels.serverId, serverId))).map((row) => row.id);
  const canonical = (await tx.select({ id: jointChannels.canonicalChannelId }).from(jointChannels)
    .innerJoin(channels, eq(channels.id, jointChannels.canonicalChannelId))
    .where(eq(channels.serverId, serverId))).map((row) => row.id);
  const roots = [...new Set([...joint, ...canonical, ...receipt])];
  // closedServerPurgeDelete.ts isKept's rule as one query: a `joint` channel, a root, or a channel under a root.
  const all = (await tx.select({ id: channels.id }).from(channels)
    .where(and(
      eq(channels.serverId, serverId),
      roots.length > 0
        ? or(eq(channels.type, "joint"), inArray(channels.id, roots), inArray(channels.parentChannelId, roots))
        : eq(channels.type, "joint"),
    ))).map((row) => row.id);
  // The storage channels of the server's joints, wherever they are: its projections (idx_joint_channel_servers_server)
  // to their joint by key. A joint's creator has a projection too (channelService createJointChannel), and so has
  // every server in a joint thread or task conversation it opened. Then what is under them (one uuid[] parameter).
  // A child's (a thread's, a task conversation's) is kept only under a kept top-level one: a disconnect
  // disconnects the server's thread copies but not its task conversations' (channelService
  // disconnectJointProjectionInTransaction), so a child's own projection alone doesn't say the server is still in.
  const projected = await tx.select({ id: jointChannels.canonicalChannelId, parentChannelId: channels.parentChannelId }).from(jointChannelServers)
    .innerJoin(jointChannels, eq(jointChannels.id, jointChannelServers.jointChannelId))
    .innerJoin(channels, eq(channels.id, jointChannels.canonicalChannelId))
    .where(and(eq(jointChannelServers.serverId, serverId), inArray(jointChannelServers.status, [...KEPT_STORAGE_PROJECTION_STATUSES])));
  const storage = projected.filter((row) => row.parentChannelId === null).map((row) => row.id);
  const underStorage = storage.length === 0 ? [] : (await tx.select({ id: channels.id }).from(channels)
    .where(sql`${channels.parentChannelId} = ANY(${uuidArray(storage)})`)).map((row) => row.id);
  // Not for the apps: the server's own copies of the joints it has left, and what is under them (its copies of
  // their threads and task conversations), whatever their own projection says. The channel step still keeps them.
  const leftCopies = projections.filter((row) => !(KEPT_STORAGE_PROJECTION_STATUSES as readonly string[]).includes(row.status)).map((row) => row.id);
  const left = new Set(leftCopies.length === 0 ? [] : [...leftCopies, ...(await tx.select({ id: channels.id }).from(channels)
    .where(sql`${channels.parentChannelId} = ANY(${uuidArray(leftCopies)})`)).map((row) => row.id)]);
  // The joints the purge deletes (jointKeptAliveSql): none of their channels is kept for the apps, but for a joint
  // an open server still sees a channel of (liveCopiesOf): the joint step leaves that one whole, so the apps keep
  // the server's objects homed in it until the joint step deletes the joint (v1.64.0 static review L6). One query,
  // and four more when there is one at all (orphanedJointChannelsOf, liveCopiesOf), however many joints.
  const orphanedJoints = await orphanedJointsOf(tx, serverId, now);
  const orphanedChannels = await orphanedJointChannelsOf(tx, orphanedJoints, serverId);
  const live = new Set((await liveCopiesOf(tx, orphanedChannels.flatMap((planned) => [...planned.all]), serverId)).map((copy) => copy.channelId));
  const deleted = new Set(orphanedChannels.filter((planned) => ![...planned.all].some((id) => live.has(id))).flatMap((planned) => [...planned.all]));
  const apps = [...new Set([...all.filter((id) => !left.has(id)), ...storage, ...underStorage])].filter((id) => !deleted.has(id));
  return { joint: new Set([...joint, ...canonical]), receipt: new Set(receipt), all, apps, orphanedJoints };
}
