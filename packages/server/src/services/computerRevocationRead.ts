// Why a machine's Computer was revoked (#603), for the machine list
// (`revocation` on GET /api/servers/:id/machines): the Computer page's revoked
// state and the agent page's "Computer access revoked" line read it.
//
// Only machines with no live Computer, by their latest revoked one. The cause
// is the row's (computerRevocationCause.ts); a row revoked before #603 has
// none until the backfill (scripts/backfill-computer-revocation-cause.ts) maps
// it, and reads as revoked, without a reason, until then.
//
// Names: only those the copy for the via uses (ComputerRevocation), and only
// a person this viewer may see. An owner or admin (viewServerSettings, who
// reads the server's audit log) sees a person who is or was a member of this
// server (server_members, server_membership_departures): never someone from
// elsewhere, such as an operator. Anyone else only a current member, as the
// page's Attached by (getComputerLinkedMachineCreators). A retired account
// names no one.

import {
  computerRevocationDepartureReason,
  type ComputerRevocation,
  type ComputerRevokedVia,
  type ServerRole,
} from "@botiverse/raft-shared";
import { and, desc, eq, inArray, isNotNull, isNull, or, sql } from "drizzle-orm";
import { getDb, type DatabaseExecutor } from "../db/index";
import { computers, serverMembers, serverMembershipDepartures, users } from "../db/schema";
import { actorRoleHasServerCapability } from "../lib/actorPermissions";

/** Which names the copy for a via says: whose departure it was, and who did it. */
function namesUsed(via: ComputerRevokedVia | null): { subject: boolean; by: "always" | "with_subject" | "never" } {
  switch (via) {
    case "member_left":
    case "account_deleted":
      return { subject: true, by: "never" };
    case "member_removed":
      return { subject: true, by: "with_subject" };
    case "key_revoked_manually":
      return { subject: false, by: "always" };
    default:
      return { subject: false, by: "never" };
  }
}

/** Display names of `userIds` this viewer may see on this server. */
async function namesForViewer(executor: DatabaseExecutor, serverId: string, viewerRole: ServerRole | null, userIds: string[]): Promise<Map<string, string>> {
  const ids = [...new Set(userIds)];
  if (ids.length === 0 || !viewerRole || viewerRole === "guest") return new Map();
  const isMember = sql`exists (select 1 from ${serverMembers} where ${serverMembers.serverId} = ${serverId} and ${serverMembers.userId} = ${users.id})`;
  const wasMember = sql`exists (select 1 from ${serverMembershipDepartures} where ${serverMembershipDepartures.serverId} = ${serverId} and ${serverMembershipDepartures.userId} = ${users.id})`;
  const seen = actorRoleHasServerCapability(viewerRole, "viewServerSettings") ? or(isMember, wasMember) : isMember;
  const rows = await executor
    .select({ id: users.id, name: users.name, displayName: users.displayName })
    .from(users)
    .where(and(inArray(users.id, ids), isNull(users.retiredAt), seen));
  return new Map(rows.map((row) => [row.id, row.displayName || row.name]));
}

/**
 * The latest revoke of each of `machineIds` whose Computers are all revoked
 * (one with a live Computer has none), for this viewer.
 */
export async function loadMachineRevocations(input: {
  serverId: string;
  machineIds: readonly string[];
  viewerRole: ServerRole | null;
  executor?: DatabaseExecutor;
}): Promise<Map<string, ComputerRevocation>> {
  const executor = input.executor ?? getDb();
  const result = new Map<string, ComputerRevocation>();
  if (input.machineIds.length === 0) return result;
  const live = sql`exists (select 1 from ${computers} as live where live.machine_id = ${computers.machineId} and live.revoked_at is null)`;
  const revoked = await executor
    .select({
      machineId: computers.machineId,
      revokedAt: computers.revokedAt,
      via: computers.revokedVia,
      byUserId: computers.revokedByUserId,
      subjectUserId: computers.revokedSubjectUserId,
    })
    .from(computers)
    .where(and(
      eq(computers.serverId, input.serverId),
      inArray(computers.machineId, [...input.machineIds]),
      isNotNull(computers.revokedAt),
      sql`not ${live}`,
    ))
    .orderBy(desc(computers.revokedAt));
  const latest = new Map<string, (typeof revoked)[number] & { machineId: string; revokedAt: Date }>();
  for (const row of revoked) {
    if (!row.machineId || !row.revokedAt || latest.has(row.machineId)) continue;
    latest.set(row.machineId, { ...row, machineId: row.machineId, revokedAt: row.revokedAt });
  }
  if (latest.size === 0) return result;
  const rows = [...latest.values()];
  const wanted = rows.flatMap((row) => {
    const used = namesUsed(row.via);
    return [used.subject ? row.subjectUserId : null, used.by !== "never" ? row.byUserId : null];
  }).filter((id): id is string => Boolean(id));
  const names = await namesForViewer(executor, input.serverId, input.viewerRole, wanted);
  for (const row of rows) {
    const used = namesUsed(row.via);
    const subjectUserName = used.subject && row.subjectUserId ? names.get(row.subjectUserId) ?? null : null;
    const byUserName = row.byUserId && (used.by === "always" || (used.by === "with_subject" && subjectUserName))
      ? names.get(row.byUserId) ?? null
      : null;
    result.set(row.machineId, {
      at: row.revokedAt.toISOString(),
      via: row.via,
      byUserName,
      subjectUserName,
      departureReason: computerRevocationDepartureReason(row.via),
    });
  }
  return result;
}
