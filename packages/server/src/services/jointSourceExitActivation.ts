import { createHash } from "node:crypto";
import { sql } from "drizzle-orm";
import type { DatabaseExecutor } from "../db";
import {
  createFirstServerAllowFeatureFlagRule,
  enableFeatureFlagDefaultAsOperator,
  type FeatureFlagOperatorActor,
} from "./featureFlagService";
import {
  JOINT_SOURCE_EXIT_FEATURE_FLAG_KEY,
  jointHumanHasLiveSourceSql,
  jointMembershipRemovalPendingSql,
} from "./jointHumanMembershipAccess";

/** An ACTIVE top-level joint: a joint record whose canonical channel is not a
 * sub-conversation (thread or task v2 conversation; isSubRecordType /
 * resolveParentJointId in jointChannelLimitState.ts). Sub-records carry their
 * own created_by_server_id (whoever first opened the thread or started the
 * task, possibly a participant), so they never name a host here. */
export const ACTIVE_TOP_LEVEL_JOINT = sql`j.status='active' AND EXISTS (SELECT 1 FROM channels canon
  WHERE canon.id=j.canonical_channel_id AND canon.type NOT IN ('thread','task'))`;

/** Every non-deleted server that CREATED at least one active top-level joint.
 * joint_channels.created_by_server_id is what the flag is evaluated against
 * (resolveJointSourceExitJointIds, resolveJointHumanMembershipScopes) and what
 * countJointMembersWithoutLiveSource counts by: the host for this flag. No
 * live local projection is required. The script's --all-active-hosts and
 * enableJointSourceExitForAllServers share this selection. */
export async function activeTopLevelJointHosts(tx: DatabaseExecutor): Promise<string[]> {
  return (await tx.execute<{ id: string }>(sql`
    SELECT DISTINCT j.created_by_server_id AS id
    FROM joint_channels j JOIN servers s ON s.id=j.created_by_server_id AND s.deleted_at IS NULL
    WHERE ${ACTIVE_TOP_LEVEL_JOINT}
    ORDER BY 1`)).rows.map((row) => row.id);
}

/** SHA-256 of the sorted, de-duplicated, lower-cased host list (any order,
 * case or duplicates give the same digest). */
export function jointSourceExitHostsDigest(ids: readonly string[]): string {
  const hosts = [...new Set(ids.map((id) => id.toLowerCase()))].sort();
  return createHash("sha256").update(JSON.stringify(hosts)).digest("hex");
}

/** Current members of the hosts' active joints who hold no live source, per
 * joint. Turning source exit on would deny them silently, with no removal,
 * audit or revocation, so activation refuses while any exist. Members already
 * queued for removal are denied either way and do not count. `"all"`: every
 * active joint whatever its creator (deleted server, sub-record or not), what
 * defaultEnabled=true turns on. */
export async function countJointMembersWithoutLiveSource(
  tx: DatabaseExecutor,
  hostServerIds: readonly string[] | "all",
): Promise<Array<{ hostServerId: string; jointId: string; members: number }>> {
  const hosts = hostServerIds === "all" ? null : [...new Set(hostServerIds)].sort();
  if (hosts?.length === 0) return [];
  const result = await tx.execute<{ hostServerId: string; jointId: string; members: number }>(sql`
    SELECT j.created_by_server_id AS "hostServerId", j.id AS "jointId", count(*)::int AS members
    FROM joint_channels j JOIN joint_channel_members m ON m.joint_channel_id=j.id
    WHERE j.status='active' AND ${hosts ? sql`j.created_by_server_id IN (${sql.join(hosts.map((id) => sql`${id}::uuid`), sql`, `)})` : sql`true`}
      AND NOT (${jointMembershipRemovalPendingSql(sql`m.joint_channel_id`, "user", sql`m.user_id`)})
      AND NOT (${jointHumanHasLiveSourceSql(sql`m.joint_channel_id`, sql`m.user_id`)})
    GROUP BY j.created_by_server_id, j.id
    ORDER BY j.created_by_server_id, j.id`);
  return result.rows.map((row) => ({ ...row, members: Number(row.members) }));
}

export class JointSourceExitActivationRefusedError extends Error {
  constructor(readonly withoutLiveSource: Array<{ hostServerId: string; jointId: string; members: number }>) {
    super(`Source exit not enabled: ${withoutLiveSource.reduce((sum, row) => sum + row.members, 0)} joint member(s) have no live source (${
      withoutLiveSource.map((row) => `host ${row.hostServerId} joint ${row.jointId}: ${row.members}`).join("; ")})`);
  }
}

/**
 * Turn joint_source_exit_v1 on for `hostServerIds` (the flag's first server
 * allow rule) only if none of their joints has a member without a live
 * source. The count and the rule are one primary transaction under the flag's
 * exclusive lock; every membership writer holds the shared lock before its J
 * lock (acquireJointSourceExitFlagReadLock), so no leave can end a last
 * source between the check and the flag change. Refuses, writing nothing,
 * with the counts otherwise. Returns null when the flag row does not exist.
 */
export async function activateJointSourceExit(input: {
  hostServerIds: string[];
  expectedConfigVersion: number;
  actor: FeatureFlagOperatorActor;
  auditEventId?: string | null;
}) {
  return createFirstServerAllowFeatureFlagRule({
    flagKey: JOINT_SOURCE_EXIT_FEATURE_FLAG_KEY,
    serverIds: input.hostServerIds,
    expectedConfigVersion: input.expectedConfigVersion,
    actor: input.actor,
    auditEventId: input.auditEventId ?? null,
    preflight: async (tx, hosts) => {
      const withoutLiveSource = await countJointMembersWithoutLiveSource(tx, hosts);
      if (withoutLiveSource.length) throw new JointSourceExitActivationRefusedError(withoutLiveSource);
    },
  });
}

export type JointSourceExitDefaultOnBlock = "kill_switch_on" | "flag_disabled" | "already_default_on" | "hosts_changed";

/** enableJointSourceExitForAllServers refused before writing: the flag's state
 * would make "on for every server" untrue or unchecked, or the host set moved
 * since the reviewed dry-run. */
export class JointSourceExitDefaultOnBlockedError extends Error {
  constructor(readonly reason: JointSourceExitDefaultOnBlock, readonly hostsDigest: string | null = null) {
    super(`Source exit not enabled for all servers: ${reason}`);
  }
}

/**
 * Turn joint_source_exit_v1 on for EVERY server (defaultEnabled=true; an
 * existing server allow rule stays as it is) only if no active joint, of any
 * host, has a member without a live source. One primary transaction:
 * config-version lock, then the flag's exclusive lock (the order
 * createFirstServerAllowFeatureFlagRule takes), version check, flag row FOR
 * UPDATE, then the hosts and the count are read inside it. Every joint member
 * row is written under the flag's shared lock (prepareJointHumanMembershipMirror,
 * the only writer of joint_channel_members), so no joint or member can appear
 * between the check and the flag change; a joint row created before its writer
 * reaches that lock is uncommitted (not counted) and its members, written after
 * the lock, see the flag already on. Refuses, writing nothing:
 * JointSourceExitActivationRefusedError with counts;
 * JointSourceExitDefaultOnBlockedError when the kill switch is on or the flag
 * disabled (the default would be written but evaluate off, and a later flip
 * would turn every server on with a stale check), when the default is already
 * on, or when `expectedHostsDigest` no longer matches the in-transaction host
 * selection. Returns null when the flag row does not exist.
 */
export async function enableJointSourceExitForAllServers(input: {
  expectedConfigVersion: number;
  expectedHostsDigest?: string | null;
  actor: FeatureFlagOperatorActor;
  auditEventId?: string | null;
}) {
  let hostIds: string[] = [];
  let hostsDigest = "";
  const written = await enableFeatureFlagDefaultAsOperator({
    flagKey: JOINT_SOURCE_EXIT_FEATURE_FLAG_KEY,
    expectedConfigVersion: input.expectedConfigVersion,
    actor: input.actor,
    auditEventId: input.auditEventId ?? null,
    preflight: async (tx, { flag }) => {
      if (flag.killSwitch) throw new JointSourceExitDefaultOnBlockedError("kill_switch_on");
      if (!flag.enabled) throw new JointSourceExitDefaultOnBlockedError("flag_disabled");
      if (flag.defaultEnabled) throw new JointSourceExitDefaultOnBlockedError("already_default_on");
      hostIds = await activeTopLevelJointHosts(tx);
      hostsDigest = jointSourceExitHostsDigest(hostIds);
      if (input.expectedHostsDigest != null && input.expectedHostsDigest !== hostsDigest)
        throw new JointSourceExitDefaultOnBlockedError("hosts_changed", hostsDigest);
      const withoutLiveSource = await countJointMembersWithoutLiveSource(tx, "all");
      if (withoutLiveSource.length) throw new JointSourceExitActivationRefusedError(withoutLiveSource);
    },
  });
  if (!written) return null;
  return { configVersion: written.configVersion, defaultEnabled: written.flag.defaultEnabled, rules: written.rules, hostIds, hostsDigest };
}
