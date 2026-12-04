// A person an App knows through a successful card execute (#proj-apps:#130,
// Warden in #proj-vault-app:#22): pressing an App's card, when the App
// answered and Raft recorded the operation `done`, sent the App an execute
// JWT naming this person's `sub` on this Server. From then on the App gets
// exactly what a Server-bound sign-in to it gives, and nothing more:
// - their membership events on this Server carry `sub` (renderEventSubject);
// - the installation's role read answers for them (getAppHumanMemberRole).
// No new disclosure: the App already holds this `sub` for this Server.
//
// Only `done` counts. A card received, a prepare, or an execute refused,
// failed, unknown or resolved by a person never writes a row. The three
// places an App card operation becomes `done` write it in that transaction:
// the execute's own answer, the App's update-token update and a status
// answer (linkCardActionService, linkCardUpdateService,
// linkCardReceiptService).
//
// Per installation, so per App per Server. It ends when the person leaves
// the Server (endAppCardExecutorsOnLeave, with the `server.member_removed`
// event: an event created before the end still names them), when the person
// ends it from their App logins (endAppCardExecutorsForPerson), when the App
// is uninstalled (the installation's ON DELETE CASCADE), and when the
// installation is suspended (endAppCardExecutorsOfInstallation, in the
// suspending transaction; a resume does not bring it back). It is not a
// consent: revoking a consent ends nothing. Stored on its own
// (app_card_executors), never derived
// from link_card_operations: those are purged, and a lost record would drop
// `sub` from a later removal, which the App needs to end the person's access.

import { and, eq, exists, gte, inArray, isNull, or, sql, type SQL } from "drizzle-orm";
import type { AnyPgColumn } from "drizzle-orm/pg-core";
import { type DatabaseExecutor } from "../db/index";
import { appCardExecutors, oauthClientInstalls, oauthClients, serverMembers, users } from "../db/schema";
import { UUID_RE } from "../lib/messageId";
import { oauthClientHasKey } from "./oauthClientKeys";

/** The operation that just became `done`, as link_card_operations records it. */
export type DoneAppCardOperation = {
  viewerId: string;
  serverId: string;
  providerKind: string;
  /** The App's key (`oauth_clients.client_id`, or one of its aliases). */
  providerKey: string;
  /** The installation id, as text. */
  installationKey: string;
};

/**
 * Remember, in the caller's transaction (the one that moved the operation to
 * `done`), that the App knows the person who pressed. Only an App's
 * operation, on its installation on the operation's Server, while that
 * installation is active, the App enabled and the person a current member,
 * not a guest (guests do not use Apps; Warden), whose account is not
 * retired: an answer that lands after a suspension or a departure must not
 * bring the record back. A row the person's departure
 * ended starts again here (a new first execute).
 */
export async function recordAppCardExecute(tx: DatabaseExecutor, op: DoneAppCardOperation): Promise<void> {
  if (op.providerKind !== "app" || !UUID_RE.test(op.installationKey)) return;
  await tx.execute(sql`
    INSERT INTO ${appCardExecutors} (installation_id, client_id, server_id, user_id, first_executed_at, last_executed_at, ended_at)
    SELECT ${oauthClientInstalls.id}, ${oauthClientInstalls.clientId}, ${oauthClientInstalls.serverId}, ${op.viewerId}::uuid, now(), now(), NULL
      FROM ${oauthClientInstalls}
      JOIN ${oauthClients} ON ${oauthClients.id} = ${oauthClientInstalls.clientId}
     WHERE ${oauthClientInstalls.id} = ${op.installationKey}::uuid
       AND ${oauthClientInstalls.serverId} = ${op.serverId}::uuid
       AND ${oauthClientInstalls.status} = 'active'
       AND ${oauthClients.enabled} = true
       AND ${oauthClientHasKey(op.providerKey)}
       AND EXISTS (
         SELECT 1 FROM ${serverMembers} JOIN ${users} ON ${users.id} = ${serverMembers.userId}
          WHERE ${serverMembers.serverId} = ${op.serverId}::uuid AND ${serverMembers.userId} = ${op.viewerId}::uuid
            AND ${serverMembers.role} <> 'guest' AND ${users.retiredAt} IS NULL)
    ON CONFLICT (installation_id, user_id) DO UPDATE SET
      last_executed_at = now(),
      first_executed_at = CASE WHEN ${appCardExecutors}.ended_at IS NULL THEN ${appCardExecutors}.first_executed_at ELSE now() END,
      ended_at = NULL`);
}

const LEAVE_CHUNK = 1000;

/**
 * The person (or people) left the Server: end every App's record of them
 * there. Called with the `server.member_removed` event, after its rows are
 * written: `clock_timestamp()` is then at or after the event's `created_at`,
 * so the removal itself, and every event created before it, still names
 * them; nothing created after does, until a new successful execute.
 */
export async function endAppCardExecutorsOnLeave(executor: DatabaseExecutor, input: { serverId: string; userIds: readonly string[] }): Promise<void> {
  // A deleted Server announces every member at once: bounded statements.
  for (let offset = 0; offset < input.userIds.length; offset += LEAVE_CHUNK) {
    await executor.update(appCardExecutors)
      .set({ endedAt: sql`clock_timestamp()` })
      .where(and(
        eq(appCardExecutors.serverId, input.serverId),
        inArray(appCardExecutors.userId, input.userIds.slice(offset, offset + LEAVE_CHUNK)),
        isNull(appCardExecutors.endedAt),
      ));
  }
}

/**
 * The person ended it from their App logins (DELETE /api/me/app-logins/:clientId):
 * every record of them for this App, on every Server, as a leave ends one:
 * the role read stops, and so does every later event but a removal, which
 * still names them (appCardExecutorKnownForEvent). Returns how many it ended.
 */
export async function endAppCardExecutorsForPerson(executor: DatabaseExecutor, input: { clientId: string; userId: string }): Promise<number> {
  const ended = await executor.update(appCardExecutors)
    .set({ endedAt: sql`clock_timestamp()` })
    .where(and(eq(appCardExecutors.clientId, input.clientId), eq(appCardExecutors.userId, input.userId), isNull(appCardExecutors.endedAt)))
    .returning({ installationId: appCardExecutors.installationId });
  return ended.length;
}

/**
 * The App's installation on this Server is being suspended: forget everyone
 * it knows there, in the suspending transaction. Nothing is delivered to a
 * suspended installation, and a resume starts from nobody.
 */
export async function endAppCardExecutorsOfInstallation(executor: DatabaseExecutor, input: { clientId: string; serverId: string }): Promise<void> {
  await executor.delete(appCardExecutors)
    .where(and(eq(appCardExecutors.clientId, input.clientId), eq(appCardExecutors.serverId, input.serverId)));
}

/**
 * The Apps that know the person through a card execute now (not ended), one
 * entry per App with its first such execute, newest first: their App logins
 * list (listAccountAppLogins).
 */
export async function listAppCardExecutorApps(executor: DatabaseExecutor, userId: string) {
  const firstExecutedAt = sql<string>`min(${appCardExecutors.firstExecutedAt})`;
  const rows = await executor.select({
    id: oauthClients.id, clientKey: oauthClients.clientId, name: oauthClients.name, logoUrl: oauthClients.logoUrl, firstExecutedAt,
  }).from(appCardExecutors)
    .innerJoin(oauthClients, eq(oauthClients.id, appCardExecutors.clientId))
    .where(and(eq(appCardExecutors.userId, userId), isNull(appCardExecutors.endedAt)))
    .groupBy(oauthClients.id, oauthClients.clientId, oauthClients.name, oauthClients.logoUrl);
  return rows
    .map((row) => ({ ...row, firstExecutedAt: new Date(row.firstExecutedAt) }))
    .sort((a, b) => b.firstExecutedAt.getTime() - a.firstExecutedAt.getTime() || a.id.localeCompare(b.id));
}

/**
 * The membership-event test (renderEventSubject): the App knows the person
 * on this installation for this event. A removal (isMemberRemoval) names
 * anyone the installation's record ever held, ended or not, as a sign-in
 * names them with any token ever issued: it tells the App to end access it
 * may still hold, with a `sub` it already has, so ending the record (a leave,
 * or the person from their App logins) never hides a later removal from the
 * App (Tenny). Any other event: a record not ended, or ended at or after the
 * event was created.
 */
export async function appCardExecutorKnownForEvent(
  executor: DatabaseExecutor,
  input: { installationId: string; userId: string; eventCreatedAt: Date; removal: boolean },
): Promise<boolean> {
  const [row] = await executor.select({ one: sql`1` }).from(appCardExecutors)
    .where(and(
      eq(appCardExecutors.installationId, input.installationId),
      eq(appCardExecutors.userId, input.userId),
      input.removal ? undefined : or(isNull(appCardExecutors.endedAt), gte(appCardExecutors.endedAt, input.eventCreatedAt)),
    ))
    .limit(1);
  return !!row;
}

/**
 * The role-read test (getAppHumanMemberRole), as a subquery on the person's
 * column: a record on this installation that has not ended.
 */
export function appCardExecutorKnownNow(executor: DatabaseExecutor, input: { installationId: string; userId: AnyPgColumn }): SQL {
  return exists(executor.select({ one: sql`1` }).from(appCardExecutors).where(and(
    eq(appCardExecutors.installationId, input.installationId),
    eq(appCardExecutors.userId, input.userId),
    isNull(appCardExecutors.endedAt),
  )));
}
