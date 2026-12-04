// What a person's own security action is about to disconnect, read before
// they confirm it (#triage:#605: two owners' machines went offline after their
// own "I no longer have it" and password reset, with no name in the warning).
// Read only; the revoke itself decides at revoke time.
//
// The same selection the revokes use (securityRevokeSelection.ts), over the
// families the action is about to revoke, as the action does:
//   - `lost_device_one` (mySessions.revokeMySession): that one live `full`
//     sign-in of the person; what it approved or issued.
//   - `lost_device_others` (mySessions.revokeMyOtherSessions): every family of
//     the person but the asking one that is revoked already or is a `full`
//     one the action revokes (a live device login is not touched); what they
//     approved or issued, the ones signed out earlier included.
//   - `password_change` (userService.changePassword): every family of the
//     person, the changing sign-in exempt from the approve/issue part; and what
//     every device login holds (deviceSessionKeys.ts).
//   - `password_reset` (userService.resetPassword, by email link): every family
//     of the person, none exempt; and what every device login holds.
//
// Only the person's own families are ever read: every scope is narrowed to
// `session_families.user_id` = the caller. Computers (and legacy machines)
// are named with their server's name and the agents on them; agent keys are a
// count (a Computer's runner credentials are the Computer's, not counted).

import type { SecurityRevokePreview, SecurityRevokePreviewAction, SecurityRevokePreviewComputer } from "@botiverse/raft-shared";
import { SECURITY_REVOKE_PREVIEW_ACTIONS, asServerId } from "@botiverse/raft-shared";
import { and, count, eq, inArray, isNotNull, isNull, or, sql, type SQL } from "drizzle-orm";
import { getDb, type DatabaseExecutor } from "../db/index";
import { agents, computers, machines, servers, sessionFamilies } from "../db/schema";
import { familyInScope } from "./approverSessionGrants";
import { looksLikeSignInId, ownLiveWebFamily } from "./mySessions";
import {
  liveDeviceSessionAgentCredentials,
  liveDeviceSessionComputers,
  liveGrantAgentCredentials,
  liveGrantComputers,
  liveWebSessionIssuedAgentCredentials,
  liveWebSessionIssuedComputers,
  liveWebSessionIssuedMachines,
} from "./securityRevokeSelection";
import { otherLiveWebFamiliesOf } from "./sessionService";

export type SecurityRevokePreviewInput =
  | { action: "lost_device_one"; userId: string; familyId: string }
  | { action: "lost_device_others" | "password_change"; userId: string; currentFamilyId: string }
  | { action: "password_reset"; userId: string };

/** The families the action revokes and follows (approve/issue part), and whether device logins' keys go too. */
function scopeOf(input: SecurityRevokePreviewInput): { families: SQL; deviceLogins: boolean } {
  const own = eq(sessionFamilies.userId, input.userId);
  switch (input.action) {
    case "lost_device_one":
      return { families: ownLiveWebFamily(input.userId, input.familyId), deviceLogins: false };
    case "lost_device_others":
      // Revoked already (the ones signed out earlier), or revoked by this action.
      return {
        families: and(familyInScope({ userId: input.userId, exemptFamilyId: input.currentFamilyId }),
          or(isNotNull(sessionFamilies.revokedAt), otherLiveWebFamiliesOf(input.userId, input.currentFamilyId)))!,
        deviceLogins: false,
      };
    case "password_change":
      return { families: and(own, familyInScope({ userId: input.userId, exemptFamilyId: input.currentFamilyId }))!, deviceLogins: true };
    case "password_reset":
      return { families: and(own, familyInScope({ userId: input.userId }))!, deviceLogins: true };
  }
}

const unique = <T>(values: Iterable<T>): T[] => [...new Set(values)];

/** What the action would disconnect for the person (`input.userId`): their own approvals and keys only. */
export async function previewSecurityRevoke(input: SecurityRevokePreviewInput): Promise<SecurityRevokePreview> {
  const db = getDb();
  const { families, deviceLogins } = scopeOf(input);
  const own = eq(sessionFamilies.userId, input.userId);
  const [grantComputers, issuedComputers, issuedMachines, grantKeys, issuedKeys, deviceComputers, deviceKeys] = await Promise.all([
    liveGrantComputers(db, families),
    liveWebSessionIssuedComputers(db, families),
    liveWebSessionIssuedMachines(db, families),
    liveGrantAgentCredentials(db, families),
    liveWebSessionIssuedAgentCredentials(db, families),
    // Every device login of the person goes with a password change or reset, however it was revoked before.
    deviceLogins ? liveDeviceSessionComputers(db, own) : Promise.resolve([]),
    deviceLogins ? liveDeviceSessionAgentCredentials(db, own) : Promise.resolve([]),
  ]);
  const computerIds = unique([...grantComputers, ...issuedComputers, ...deviceComputers].map((row) => row.computerId));
  const machineIds = unique(issuedMachines.map((row) => row.machineId));
  const agentKeys = unique([
    ...grantKeys.map((row) => row.credentialId),
    ...issuedKeys.map((row) => row.credentialId),
    ...deviceKeys.filter((row) => row.issuedByMachineId === null).map((row) => row.credentialId),
  ]).length;
  return { computers: await describe(db, computerIds, machineIds), agentKeys };
}

/** Each Computer's and legacy machine's name, server and live agents, by server name then name. */
async function describe(db: DatabaseExecutor, computerIds: string[], machineIds: string[]): Promise<SecurityRevokePreviewComputer[]> {
  const [computerRows, machineRows] = await Promise.all([
    computerIds.length === 0 ? [] : db
      .select({ kind: sql<"computer">`'computer'`, id: computers.id, name: computers.name, serverId: computers.serverId, serverName: servers.name, machineId: computers.machineId })
      .from(computers)
      .innerJoin(servers, eq(servers.id, computers.serverId))
      .where(inArray(computers.id, computerIds)),
    machineIds.length === 0 ? [] : db
      .select({ kind: sql<"legacy_machine">`'legacy_machine'`, id: machines.id, name: machines.name, serverId: machines.serverId, serverName: servers.name, machineId: machines.id })
      .from(machines)
      .innerJoin(servers, eq(servers.id, machines.serverId))
      .where(inArray(machines.id, machineIds)),
  ]);
  const rows = [...computerRows, ...machineRows];
  const bound = unique(rows.flatMap((row) => (row.machineId ? [row.machineId] : [])));
  const agentsOn = new Map(bound.length === 0 ? [] : (await db
    .select({ machineId: agents.machineId, serverId: agents.serverId, n: count() })
    .from(agents)
    .where(and(inArray(agents.machineId, bound), isNull(agents.deletedAt)))
    .groupBy(agents.machineId, agents.serverId)).map((row) => [`${row.machineId}:${row.serverId}`, Number(row.n)]));
  return rows
    .map((row): SecurityRevokePreviewComputer => ({
      kind: row.kind,
      id: row.id,
      name: row.name,
      serverId: asServerId(row.serverId),
      serverName: row.serverName,
      agentCount: row.machineId ? agentsOn.get(`${row.machineId}:${row.serverId}`) ?? 0 : 0,
    }))
    .sort((a, b) => a.serverName.localeCompare(b.serverName) || a.name.localeCompare(b.name) || a.id.localeCompare(b.id));
}

type SignedInPreviewAction = Exclude<SecurityRevokePreviewAction, "password_reset">;

const isSignedInPreviewAction = (action: SecurityRevokePreviewAction): action is SignedInPreviewAction => action !== "password_reset";
const SIGNED_IN_PREVIEW_ACTIONS: readonly SignedInPreviewAction[] = SECURITY_REVOKE_PREVIEW_ACTIONS.filter(isSignedInPreviewAction);

/** The action names a route accepts on the signed-in preview (`password_reset` is the reset link's own route). */
export function parseSignedInPreviewAction(raw: unknown): SignedInPreviewAction | null {
  return SIGNED_IN_PREVIEW_ACTIONS.find((action) => action === raw) ?? null;
}

/** Whether a live `full` sign-in of the person has this id (the one-sign-in preview's 404 otherwise, like its DELETE). */
export async function isOwnLiveWebFamily(userId: string, familyId: string): Promise<boolean> {
  if (!looksLikeSignInId(familyId)) return false;
  const [row] = await getDb().select({ id: sessionFamilies.id }).from(sessionFamilies).where(ownLiveWebFamily(userId, familyId));
  return Boolean(row);
}
