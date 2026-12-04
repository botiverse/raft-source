import { and, desc, eq, gte, isNull } from "drizzle-orm";
import { getDb, type DatabaseExecutor } from "../db/index";
import {
  appInstallationRemovals,
  oauthClientInstalls,
  oauthClients,
  servers,
  type AppInstallationRemovalReason,
} from "../db/schema";
import { emitAppInstallationRemovedEvent } from "./appNotificationDeliveryService";
import { oauthClientIsUserManagedPredicate } from "./oauthClientManagementPolicy";

// What an App is told about its own installation that is gone
// (#proj-stamp:#174; docs/raft-app/README.md "Refusal reasons"). An
// uninstall deletes the installation row, and a Server's deletion leaves it
// on a Server that no longer exists, so without a record the App's next call
// reads like any not-found. app_installation_removals keeps one row per
// installation id, written in the removing transaction with the App's
// `installation.removed` event; the lookup, POST /api/oauth/requests/agent and
// the token exchange answer `installation_removed` from it. It speaks only of
// the asking App's own installations: nothing about another App's, nor about
// a Server it was never installed on.

/** One of the App's installations that is gone. */
export type AppInstallationRemoval = {
  installationId: string;
  serverId: string;
  removedAt: Date;
  reason: AppInstallationRemovalReason;
};

/**
 * The `reason` an App-facing refusal adds beside its unchanged status and
 * body. Absent means no information, never "removed".
 */
export type AppRefusalReasonFields =
  | { reason: "installation_removed"; installation_id: string; removed_at: string }
  | { reason: "installation_suspended" }
  | { reason: "agent_deleted" };

export const INSTALLATION_SUSPENDED_REASON = { reason: "installation_suspended" } as const satisfies AppRefusalReasonFields;
export const AGENT_DELETED_REASON = { reason: "agent_deleted" } as const satisfies AppRefusalReasonFields;

export function installationRemovedReason(removal: AppInstallationRemoval): AppRefusalReasonFields {
  return {
    reason: "installation_removed",
    installation_id: removal.installationId,
    removed_at: removal.removedAt.toISOString(),
  };
}

/**
 * Remember that an installation is gone and tell its App, in the caller's
 * transaction (the one that deletes the installation, or deletes its
 * Server). The first write for an installation wins and only it sends the
 * event: a Server deleted and later purged stays `server_deleted`, with one
 * event. `notify: false`: the record only (the closed-server purge's late
 * write). Returns whether this call wrote it.
 */
export async function recordAppInstallationRemoval(
  tx: DatabaseExecutor,
  input: { installationId: string; clientId: string; serverId: string; removedAt: Date; reason: AppInstallationRemovalReason },
  options: { notify: boolean } = { notify: true },
): Promise<boolean> {
  const [written] = await tx.insert(appInstallationRemovals).values({
    installationId: input.installationId,
    clientId: input.clientId,
    serverId: input.serverId,
    removedAt: input.removedAt,
    reason: input.reason,
  }).onConflictDoNothing().returning({ installationId: appInstallationRemovals.installationId });
  if (!written) return false;
  if (options.notify) await emitAppInstallationRemovedEvent(input, tx);
  return true;
}

/**
 * The App's latest installation on this Server that is gone, while it has no
 * installation on the live Server now (any status: a suspended one is
 * `installation_suspended`, and a reinstall is the new installation, never
 * `installation_removed`). `removedSince`: only one removed at or after this
 * time (the token exchange asks about the installation its request was made
 * under). Null otherwise.
 */
export async function findAppInstallationRemoval(
  executor: DatabaseExecutor,
  input: { clientId: string; serverId: string; removedSince?: Date },
): Promise<AppInstallationRemoval | null> {
  const [installed] = await executor.select({ id: oauthClientInstalls.id })
    .from(oauthClientInstalls)
    .innerJoin(servers, eq(servers.id, oauthClientInstalls.serverId))
    .where(and(
      eq(oauthClientInstalls.clientId, input.clientId),
      eq(oauthClientInstalls.serverId, input.serverId),
      isNull(servers.deletedAt),
    ))
    .limit(1);
  if (installed) return null;
  const [removal] = await executor.select({
    installationId: appInstallationRemovals.installationId,
    serverId: appInstallationRemovals.serverId,
    removedAt: appInstallationRemovals.removedAt,
    reason: appInstallationRemovals.reason,
  }).from(appInstallationRemovals)
    .where(and(
      eq(appInstallationRemovals.clientId, input.clientId),
      eq(appInstallationRemovals.serverId, input.serverId),
      input.removedSince ? gte(appInstallationRemovals.removedAt, input.removedSince) : undefined,
    ))
    .orderBy(desc(appInstallationRemovals.removedAt))
    .limit(1);
  return removal ?? null;
}

/**
 * Why the installation lookup found no active installation of this App on
 * this Server, when the answer is the App's own: its installation there is
 * suspended, or gone. Null for everything else (never installed, another
 * App's, a disabled App), which keeps the one not-found.
 */
export async function missingInstallationReason(
  input: { clientId: string; serverId: string },
  executor: DatabaseExecutor = getDb(),
): Promise<AppRefusalReasonFields | null> {
  const [installed] = await executor.select({ status: oauthClientInstalls.status })
    .from(oauthClientInstalls)
    .innerJoin(oauthClients, eq(oauthClients.id, oauthClientInstalls.clientId))
    .innerJoin(servers, eq(servers.id, oauthClientInstalls.serverId))
    .where(and(
      eq(oauthClientInstalls.clientId, input.clientId),
      eq(oauthClientInstalls.serverId, input.serverId),
      eq(oauthClients.enabled, true),
      oauthClientIsUserManagedPredicate(),
      isNull(servers.deletedAt),
    ))
    .limit(1);
  if (installed) return installed.status === "suspended" ? INSTALLATION_SUSPENDED_REASON : null;
  const removal = await findAppInstallationRemoval(executor, input);
  return removal ? installationRemovedReason(removal) : null;
}
