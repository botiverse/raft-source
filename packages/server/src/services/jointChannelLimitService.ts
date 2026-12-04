import { and, eq, exists, gt, inArray, isNull, ne, notInArray, sql, type SQL } from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";
import {
  APPSUMO_PLAN_LIMITS,
  MAX_JOINT_CHANNEL_SERVERS,
  canUseProBillingFeatures,
} from "@botiverse/raft-shared";
import { getDb, type DatabaseExecutor, type DatabaseTransaction } from "../db/index";
import { channelConversionJobs, channels, jointChannelInvites, jointChannels, jointChannelServers, servers } from "../db/schema";
import { forEachBounded } from "../lib/boundedConcurrency";
import { acquireServerLock, getServerBillingEntitlement, getServerBillingEntitlements, JOINT_HOST_LOCK_NAMESPACE } from "./planService";
import { resolveParentJointId } from "./jointChannelLimitState";

// Contract v0.3 §18.5–§18.8. Every check here works on the top-level joint;
// callers holding a sub-thread joint id must resolve it first.

export type JointChannelLimitErrorCode =
  | "joint_server_limit"
  | "joint_channel_plan_limit_reached";

export class JointChannelLimitError extends Error {
  constructor(
    message: string,
    readonly code: JointChannelLimitErrorCode,
  ) {
    super(message);
    this.name = "JointChannelLimitError";
  }
}

const REFRESH_CONCURRENCY = 4;

/** Local channel id of one active projection, for emitting projection updates. */
export async function getActiveJointProjectionLocalChannelId(parentJointId: string): Promise<string | null> {
  const [row] = await getDb()
    .select({ localChannelId: jointChannelServers.localChannelId })
    .from(jointChannelServers)
    .where(and(eq(jointChannelServers.jointChannelId, parentJointId), eq(jointChannelServers.status, "active")))
    .limit(1);
  return row?.localChannelId ?? null;
}

export type JointLimitServers = {
  /** Active projections whose real server is not deleted (§18.5). */
  active: string[];
  /** Unexpired pending invite targets that are not already active. */
  pending: string[];
};

export async function listJointLimitServers(
  executor: DatabaseExecutor,
  parentJointId: string,
  now: Date,
): Promise<JointLimitServers> {
  const activeRows = await executor
    .select({ serverId: jointChannelServers.serverId })
    .from(jointChannelServers)
    .innerJoin(servers, eq(servers.id, jointChannelServers.serverId))
    .where(and(
      eq(jointChannelServers.jointChannelId, parentJointId),
      eq(jointChannelServers.status, "active"),
      isNull(servers.deletedAt),
    ));
  const active = [...new Set(activeRows.map((row) => row.serverId))];
  const activeSet = new Set(active);
  const pendingRows = await executor
    .selectDistinct({ serverId: jointChannelInvites.toServerId })
    .from(jointChannelInvites)
    .innerJoin(servers, eq(servers.id, jointChannelInvites.toServerId))
    .where(and(
      eq(jointChannelInvites.jointChannelId, parentJointId),
      eq(jointChannelInvites.status, "pending"),
      gt(jointChannelInvites.expiresAt, now),
      isNull(servers.deletedAt),
    ));
  const pending = pendingRows.map((row) => row.serverId).filter((id) => !activeSet.has(id));
  return { active, pending };
}

/** The one place that decides free vs paid for joint limits (§18.11 item 1). */
export async function freeServerIds(
  executor: DatabaseExecutor,
  serverIds: readonly string[],
  now: Date,
): Promise<Set<string>> {
  if (serverIds.length === 0) return new Set();
  const entitlements = await getServerBillingEntitlements(executor, serverIds, now);
  const free = new Set<string>();
  for (const serverId of serverIds) {
    const entitlement = entitlements.get(serverId);
    if (!entitlement || !canUseProBillingFeatures(entitlement.plan, now)) free.add(serverId);
  }
  return free;
}

/** The Guests bound to an active projection of the joint (P3). */
async function countJointGuestsForCap(
  executor: DatabaseExecutor,
  parentJointId: string,
  releasingGuest?: ReleasingGuest,
): Promise<number> {
  // A Guest whose seat the same transaction ends (releasingGuest) is not
  // counted: its slot is the server it connects (one party for one).
  const result = await executor.execute<{ n: number }>(sql`
    SELECT count(*)::int AS n FROM server_members sm
    JOIN joint_channel_servers p ON p.local_channel_id=sm.guest_channel_id AND p.server_id=sm.server_id
    WHERE p.joint_channel_id=${parentJointId}::uuid AND p.status='active' AND sm.role='guest'
      ${releasingGuest ? sql`AND NOT (sm.server_id=${releasingGuest.serverId}::uuid AND sm.user_id=${releasingGuest.userId}::uuid)` : sql``}`);
  return Number(result.rows[0]?.n ?? 0);
}

/** The top-level joint's host (`created_by_server_id`); null for a missing joint. */
export async function jointHostServerId(executor: DatabaseExecutor, parentJointId: string): Promise<string | null> {
  const [joint] = await executor
    .select({ hostServerId: jointChannels.createdByServerId })
    .from(jointChannels)
    .where(eq(jointChannels.id, parentJointId));
  return joint?.hostServerId ?? null;
}

/**
 * Refresh stale subscriptions for everyone the next admission will count.
 * Runs outside any transaction: the refresh can call the billing provider,
 * and must not hold the joint row lock while it does (§18.11 item 5).
 */
export async function refreshJointEntitlementsBeforeAdmission(
  parentJointId: string | null,
  extraServerIds: readonly string[],
  now: Date,
): Promise<void> {
  const { refreshSubscriptionForServerIfStale } = await import("./billingService");
  const ids = new Set(extraServerIds);
  if (parentJointId) {
    const listed = await listJointLimitServers(getDb(), parentJointId, now);
    for (const id of [...listed.active, ...listed.pending]) ids.add(id);
  }
  await forEachBounded([...ids], REFRESH_CONCURRENCY, async (serverId) => {
    await refreshSubscriptionForServerIfStale(serverId, now);
  });
}

export type JointAdmission =
  /**
   * create / invite: counts active + pending + the new targets. `hostServerId`:
   * the creating server, for a joint not created yet (no parent joint id).
   */
  | { kind: "invite"; targetServerIds: readonly string[]; hostServerId?: string }
  /** accept: counts active + the accepting server (§18.8, Tenny aae3d5ed). */
  | { kind: "accept"; serverId: string }
  /** convert: host only; called so all four entry points share one check. */
  | { kind: "convert"; hostServerId: string };

/**
 * Lock the parent joint row and reject an admission that would break the
 * joint's one party cap (§18.7; P3: servers and Guests together). Only new
 * servers are counted, so a joint that is already full can still re-admit a
 * server it has. Reads the database only; call
 * `refreshJointEntitlementsBeforeAdmission` first.
 */
export async function assertJointAdmission(
  tx: DatabaseTransaction,
  parentJointId: string | null,
  admission: JointAdmission,
  now: Date,
  options: { releasingGuest?: ReleasingGuest } = {},
): Promise<void> {
  if (parentJointId) {
    await tx.execute(sql`SELECT ${jointChannels.id} FROM ${jointChannels} WHERE ${jointChannels.id} = ${parentJointId} FOR UPDATE`);
  }
  await checkJointAdmission(tx, parentJointId, admission, now, options);
}

/**
 * A Guest of the host whose seat the admitting transaction ends once the
 * server connects (a self_connect by that Guest, jointMemberConnectService):
 * its slot is the connecting server's, so the cap counts it once. Only the
 * caller that holds the Guest's member row FOR UPDATE and deletes it in the
 * same commit passes it; a Guest already released is no longer counted anyway.
 */
export interface ReleasingGuest {
  serverId: string;
  userId: string;
}

/**
 * assertJointAdmission's rule without its lock: the caller holds the joint
 * row, or wants a lock-free early answer (the authoritative check still runs
 * under the lock).
 *
 * `newFreeServer`: one more server joins that does not exist yet (an external
 * invitee creating one to connect it). It is counted as one more server,
 * never looked up. With it, `{ kind: "accept" }` without a serverId is the
 * accept of that server alone. The locked assertJointAdmission never passes it.
 */
export async function checkJointAdmission(
  executor: DatabaseExecutor,
  parentJointId: string | null,
  admission: JointAdmission | { kind: "accept"; serverId?: undefined },
  now: Date,
  options: { newFreeServer?: boolean; releasingGuest?: ReleasingGuest } = {},
): Promise<void> {
  let base: string[] = [];
  if (parentJointId) {
    const listed = await listJointLimitServers(executor, parentJointId, now);
    base = admission.kind === "accept" ? listed.active : [...listed.active, ...listed.pending];
  }
  const baseSet = new Set(base);
  const adding = admission.kind === "invite"
    ? admission.targetServerIds
    : admission.kind === "accept" ? (admission.serverId ? [admission.serverId] : []) : [admission.hostServerId];
  const newIds = [...new Set(adding)].filter((id) => !baseSet.has(id));
  const newServer = options.newFreeServer ? 1 : 0;
  if (newIds.length === 0 && newServer === 0) return;

  // One cap for a channel's parties (P3, #wg-rbac:#25): servers and the
  // Guests in it, as countChannelParties counts them.
  const guests = parentJointId ? await countJointGuestsForCap(executor, parentJointId, options.releasingGuest) : 0;
  if (baseSet.size + newIds.length + newServer + guests > MAX_JOINT_CHANNEL_SERVERS) {
    throw new JointChannelLimitError(
      `Joint channels are limited to ${MAX_JOINT_CHANNEL_SERVERS} servers.`,
      "joint_server_limit",
    );
  }
}

/**
 * Condition: a server other than the host has an active projection on the
 * joint and is not deleted.
 */
function otherActiveServerJoined(executor: DatabaseExecutor, jointChannelId: SQL | string, hostServerId: SQL | string): SQL {
  const otherProjection = alias(jointChannelServers, "counted_joint_other_projection");
  const otherServer = alias(servers, "counted_joint_other_server");
  return exists(executor
    .select({ one: sql`1` })
    .from(otherProjection)
    .innerJoin(otherServer, eq(otherServer.id, otherProjection.serverId))
    .where(and(
      sql`${otherProjection.jointChannelId} = ${jointChannelId}`,
      sql`${otherProjection.serverId} <> ${hostServerId}`,
      eq(otherProjection.status, "active"),
      isNull(otherServer.deletedAt),
    )));
}

/**
 * Joints that use a server's hosted slots (AppSumo's plan limit; the Free
 * hosting limit was retired, the external channel rule covers Free). A joint
 * counts when all of:
 * - the server created it (`created_by_server_id`) and it is top-level:
 *   sub-thread joints never count, even though the server that opened the
 *   thread is recorded as their creator;
 * - the joint row is `active` (nothing sets a joint to `closed` today; a
 *   server leaving is per projection, see `disconnectJointChannel`);
 * - the host's own projection is still `active`, and its copy is neither
 *   archived nor deleted (as the external channel count,
 *   externalChannelsOfServerSql; an unarchive re-checks the external rule);
 * - at least one OTHER server has an `active` projection and is not deleted.
 * So a joint whose invites are pending, declined or expired, or whose every
 * other server disconnected, was removed or was deleted, does not count, and
 * neither does an in-flight conversion. Several other servers count once.
 * The authoritative check runs when the first other server connects
 * (`assertHostCanConnectFirstServer`); creating, converting and inviting
 * only get a lock-free preflight.
 */
export async function countHostedJointChannels(
  executor: DatabaseExecutor,
  hostServerId: string,
  options: { excludeJointId?: string } = {},
): Promise<number> {
  const hostProjection = alias(jointChannelServers, "counted_joint_host_projection");
  const hostLocalChannel = alias(channels, "counted_joint_host_local_channel");
  const [row] = await executor
    .select({ count: sql<number>`count(distinct ${jointChannels.id})::int` })
    .from(jointChannels)
    .innerJoin(channels, eq(channels.id, jointChannels.canonicalChannelId))
    .innerJoin(hostProjection, and(
      eq(hostProjection.jointChannelId, jointChannels.id),
      eq(hostProjection.serverId, jointChannels.createdByServerId),
      eq(hostProjection.status, "active"),
    ))
    .innerJoin(hostLocalChannel, eq(hostLocalChannel.id, hostProjection.localChannelId))
    .where(and(
      eq(jointChannels.createdByServerId, hostServerId),
      topLevelActiveJoints(),
      options.excludeJointId ? ne(jointChannels.id, options.excludeJointId) : undefined,
      isNull(hostLocalChannel.archivedAt),
      isNull(hostLocalChannel.deletedAt),
      otherActiveServerJoined(executor, sql`${jointChannels.id}`, sql`${jointChannels.createdByServerId}`),
    ));
  return row?.count ?? 0;
}

/**
 * Who a hosting-limit refusal is shown to. "host": an owner or admin of the
 * host server acting on it (creating, converting, inviting from it,
 * connecting servers of theirs to its channel). "outsider": anyone else (an
 * invitee, an approver on another server, a member connecting their own
 * server): the host's plan, its limit and its other channels are not theirs
 * to know (#wg-rbac:#61).
 */
export type HostLimitAudience = "host" | "outsider";

/** "connect": the joint accept's own check, always shown to the connecting side. */
type HostLimitContext = HostLimitAudience | "connect";

/**
 * A host's limit as someone outside the host server is told it, by every
 * check that refuses them for it: no plan, no number, no other channel.
 */
export const HOST_LIMIT_OUTSIDER_MESSAGE = "This channel's server can't share another channel with people outside it right now. Ask the person who invited you.";

/**
 * Hosted slots: AppSumo only, null for every other plan (other paid plans
 * are unlimited; Free is held to one external channel by the external
 * channel rule, which runs before this check on every connect path).
 */
async function appSumoHostedJointLimit(executor: DatabaseExecutor, serverId: string, now: Date): Promise<number | null> {
  const entitlement = await getServerBillingEntitlement(executor, serverId, now);
  return entitlement.appsumo ? APPSUMO_PLAN_LIMITS[entitlement.appsumo.tier].maxHostedJointChannels : null;
}

function hostPlanLimitError(limit: number, context: HostLimitContext): JointChannelLimitError {
  return new JointChannelLimitError(
    context === "host" ? `This server has reached its plan limit of ${limit} hosted Joint Channels.`
      // Shown to another organisation: never the host's limit (it tells its plan).
      : context === "outsider" ? HOST_LIMIT_OUTSIDER_MESSAGE
      : "The server hosting this Joint Channel has reached its Joint Channel limit. Ask its admin to make room, then accept the invite again.",
    "joint_channel_plan_limit_reached",
  );
}

async function jointHasOtherActiveServer(executor: DatabaseExecutor, jointChannelId: string, hostServerId: string) {
  const [row] = await executor
    .select({ joined: sql<boolean>`${otherActiveServerJoined(executor, jointChannelId, hostServerId)}` })
    .from(jointChannels)
    .where(eq(jointChannels.id, jointChannelId));
  return row?.joined === true;
}

/**
 * Authoritative hosted-slot check (AppSumo's plan limit), run when `connectingServerId` is about to
 * get an active projection on the top-level joint `jointChannelId`. Only the
 * first other server to connect turns a joint into a counted one, so the
 * check applies to the first other connection, and to a disconnected host
 * rejoining a joint with other active servers. Both can make a joint counted.
 * An already-active host or an additional participant does not add a slot. Rejects with
 * `joint_channel_plan_limit_reached` when the host is on AppSumo and its
 * counted joints already fill its plan's slots. Existing joints over the cap
 * (downgrade, history) are left alone; only new connections are blocked.
 *
 * Lock order (ADMISSION_LOCK_ORDER in planService): the caller holds the
 * connecting server's admission lock and `withServerLock(connectingServerId,
 * 3)`; this takes the host's JOINT_HOST lock, then the joint row FOR UPDATE.
 * One JOINT_HOST lock per transaction, and nothing waits for a ns-3 or an
 * admission lock while holding one. Reads the database only; refresh the
 * host's entitlement first.
 */
export async function assertHostCanConnectFirstServer(
  tx: DatabaseTransaction,
  jointChannelId: string,
  connectingServerId: string,
  now: Date,
): Promise<void> {
  const [joint] = await tx
    .select({ hostServerId: jointChannels.createdByServerId })
    .from(jointChannels)
    .where(eq(jointChannels.id, jointChannelId));
  if (!joint) return;
  await acquireServerLock(tx, joint.hostServerId, JOINT_HOST_LOCK_NAMESPACE);
  await tx.execute(sql`SELECT ${jointChannels.id} FROM ${jointChannels} WHERE ${jointChannels.id} = ${jointChannelId} FOR UPDATE`);
  await checkHostCanConnectFirstServer(tx, jointChannelId, { serverId: connectingServerId }, now);
}

/**
 * assertHostCanConnectFirstServer's rule without its locks (see
 * checkJointAdmission): the caller holds them, or wants a lock-free early answer.
 */
export async function checkHostCanConnectFirstServer(
  executor: DatabaseExecutor,
  jointChannelId: string,
  /** The server connecting, or one not created yet (never the host). */
  connecting: { serverId: string } | { newServer: true },
  now: Date,
): Promise<void> {
  const [joint] = await executor
    .select({ hostServerId: jointChannels.createdByServerId })
    .from(jointChannels)
    .where(eq(jointChannels.id, jointChannelId));
  if (!joint) return;
  const { hostServerId } = joint;
  const hasOtherActiveServer = await jointHasOtherActiveServer(executor, jointChannelId, hostServerId);
  if ("serverId" in connecting && hostServerId === connecting.serverId) {
    const [activeHost] = await executor.select({id: jointChannelServers.localChannelId}).from(jointChannelServers)
      .where(and(eq(jointChannelServers.jointChannelId, jointChannelId), eq(jointChannelServers.serverId, connecting.serverId), eq(jointChannelServers.status, "active")));
    if (activeHost || !hasOtherActiveServer) return;
  } else if (hasOtherActiveServer) return;
  const limit = await appSumoHostedJointLimit(executor, hostServerId, now);
  if (limit === null) return;
  if (await countHostedJointChannels(executor, hostServerId, { excludeJointId: jointChannelId }) >= limit) {
    throw hostPlanLimitError(limit, "connect");
  }
}

/**
 * Lock-free early answer where we can already tell a later connection would
 * be rejected: creating a joint with invites, converting a channel, and
 * inviting a server into a joint no other server has joined yet. Rejects when
 * the host is on AppSumo and its counted joints other than `excludeJointId`
 * already fill its plan's slots. `audience` is who the refusal is shown to
 * (HostLimitAudience): the host's own owner or admin is told the plan's
 * limit; anyone else gets the neutral sentence, without it.
 * The accept-time check stays authoritative.
 */
export async function preflightHostJointCapacity(
  hostServerId: string,
  now: Date,
  options: {
    /** Required, so every caller says who reads its refusal. */
    audience: HostLimitAudience;
    /** The joint being invited into; skipped when another server already joined it. */
    excludeJointId?: string;
    /** Re-starting this channel's in-flight conversion resumes it; not checked. */
    resumingConversionOfChannelId?: string;
  },
): Promise<void> {
  const db = getDb();
  if (options.resumingConversionOfChannelId) {
    const [existing] = await db
      .select({ id: channelConversionJobs.id })
      .from(channelConversionJobs)
      .where(and(
        eq(channelConversionJobs.sourceChannelId, options.resumingConversionOfChannelId),
        inArray(channelConversionJobs.status, ["pending", "running", "failed"]),
      ))
      .limit(1);
    if (existing) return;
  }
  if (options.excludeJointId && await jointHasOtherActiveServer(db, options.excludeJointId, hostServerId)) return;
  await refreshJointEntitlementsBeforeAdmission(null, [hostServerId], now);
  const limit = await appSumoHostedJointLimit(db, hostServerId, now);
  if (limit === null) return;
  if (await countHostedJointChannels(db, hostServerId, { excludeJointId: options.excludeJointId }) >= limit) {
    throw hostPlanLimitError(limit, options.audience);
  }
}

function topLevelActiveJoints() {
  // Sub-records (threads, task v2 conversations) follow their parent joint.
  return and(eq(jointChannels.status, "active"), notInArray(channels.type, ["thread", "task"]));
}
