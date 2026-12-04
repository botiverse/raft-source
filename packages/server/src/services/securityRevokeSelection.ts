// Which live keys a security revoke of a set of session families takes: the
// one selection the revokes (approverSessionGrants.ts, webSessionIssuedKeys.ts,
// deviceSessionKeys.ts) and the read-only preview of a revoke
// (securityRevokePreview.ts, Settings › Account › Signed-in devices) both read,
// so what a person is told will stop and what actually stops can't drift.
//
// Each selector takes `families`, a condition on `session_families` (joined as
// `sessionFamilies`): the revokes pass the revoked families in their scope
// (approverSessionGrants.revokedFamilyInScope), the preview the families its
// action is about to revoke. The selectors add only "still live" and how each
// key records the family; never who may see it (the caller's scope does).

import { and, eq, isNull, notExists, type SQL } from "drizzle-orm";
import type { AnyPgColumn } from "drizzle-orm/pg-core";
import type { DatabaseExecutor } from "../db/index";
import { agentCredentials, computers, deviceLoginGrants, machines, sessionFamilies } from "../db/schema";

/** Live Computers whose key a one-time device-login grant approved by one of `families` issued. */
export function liveGrantComputers(db: DatabaseExecutor, families: SQL | undefined) {
  return db
    .select({ computerId: computers.id, grantId: deviceLoginGrants.id, familyId: sessionFamilies.id, userId: sessionFamilies.userId, serverId: computers.serverId })
    .from(deviceLoginGrants)
    .innerJoin(sessionFamilies, eq(sessionFamilies.id, deviceLoginGrants.approverSessionFamilyId))
    .innerJoin(computers, and(eq(computers.id, deviceLoginGrants.consumedComputerId), eq(computers.keyIssuedByGrantId, deviceLoginGrants.id)))
    .where(and(isNull(computers.revokedAt), families));
}

/** Live agent keys a one-time device-login grant approved by one of `families` minted. */
export function liveGrantAgentCredentials(db: DatabaseExecutor, families: SQL | undefined) {
  return db
    .select({
      credentialId: agentCredentials.id,
      grantId: deviceLoginGrants.id,
      approverUserId: deviceLoginGrants.approverUserId,
      familyId: sessionFamilies.id,
      familyUserId: sessionFamilies.userId,
    })
    .from(deviceLoginGrants)
    .innerJoin(sessionFamilies, eq(sessionFamilies.id, deviceLoginGrants.approverSessionFamilyId))
    .innerJoin(agentCredentials, eq(agentCredentials.id, deviceLoginGrants.consumedAgentCredentialId))
    .where(and(isNull(agentCredentials.revokedAt), families));
}

/** Live Computers whose current key one of `families` (a web session) attached or adopted. */
export function liveWebSessionIssuedComputers(db: DatabaseExecutor, families: SQL | undefined) {
  return db
    .select({ computerId: computers.id, familyId: sessionFamilies.id, userId: sessionFamilies.userId, serverId: computers.serverId })
    .from(computers)
    .innerJoin(sessionFamilies, eq(sessionFamilies.id, computers.keyIssuedByWebSessionFamilyId))
    .where(and(isNull(computers.revokedAt), families));
}

/**
 * Legacy machines whose live `sk_machine_*` key one of `families` registered
 * or rotated: not adopted into a Computer (adoption kills the legacy key).
 */
export function liveWebSessionIssuedMachines(db: DatabaseExecutor, families: SQL | undefined) {
  const noComputer = notExists(db.select({ id: computers.id }).from(computers).where(eq(computers.machineId, machines.id)));
  return db
    .select({ machineId: machines.id, familyId: sessionFamilies.id, issuerUserId: sessionFamilies.userId, serverId: machines.serverId })
    .from(machines)
    .innerJoin(sessionFamilies, eq(sessionFamilies.id, machines.keyIssuedByWebSessionFamilyId))
    .where(and(isNull(machines.legacyKeyMigratedAt), noComputer, families));
}

/** Live agent keys one of `families` (a web session) minted, or got from a bootstrap token it issued. */
export function liveWebSessionIssuedAgentCredentials(db: DatabaseExecutor, families: SQL | undefined) {
  return db
    .select({ credentialId: agentCredentials.id, familyId: sessionFamilies.id, userId: sessionFamilies.userId })
    .from(agentCredentials)
    .innerJoin(sessionFamilies, eq(sessionFamilies.id, agentCredentials.issuedByWebSessionFamilyId))
    .where(and(isNull(agentCredentials.revokedAt), families));
}

/** A device login's live Computer key: the one revoked with that family (deviceSessionKeys.ts). */
export function liveDeviceSessionComputer(familyId: AnyPgColumn | string): SQL {
  return and(eq(computers.keyIssuedBySessionFamilyId, familyId), isNull(computers.revokedAt))!;
}

/** A device login's live agent key (its runner credentials included): revoked with that family (deviceSessionKeys.ts). */
export function liveDeviceSessionAgentCredential(familyId: AnyPgColumn | string): SQL {
  return and(eq(agentCredentials.issuedBySessionFamilyId, familyId), isNull(agentCredentials.revokedAt))!;
}

/** Live Computers a device login among `families` holds the key of. */
export function liveDeviceSessionComputers(db: DatabaseExecutor, families: SQL | undefined) {
  return db
    .select({ computerId: computers.id, familyId: sessionFamilies.id, serverId: computers.serverId })
    .from(computers)
    .innerJoin(sessionFamilies, eq(sessionFamilies.id, computers.keyIssuedBySessionFamilyId))
    .where(and(liveDeviceSessionComputer(sessionFamilies.id), families));
}

/** Live agent keys a device login among `families` minted (a Computer's runner credentials included: `issuedByMachineId`). */
export function liveDeviceSessionAgentCredentials(db: DatabaseExecutor, families: SQL | undefined) {
  return db
    .select({ credentialId: agentCredentials.id, familyId: sessionFamilies.id, issuedByMachineId: agentCredentials.issuedByMachineId })
    .from(agentCredentials)
    .innerJoin(sessionFamilies, eq(sessionFamilies.id, agentCredentials.issuedBySessionFamilyId))
    .where(and(liveDeviceSessionAgentCredential(sessionFamilies.id), families));
}
