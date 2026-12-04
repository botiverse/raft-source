// People's changes to agents' access to Apps, told to the first-party apps
// that hear of them (FirstPartyApp.agentAppAccess, apps/firstPartyApps.ts):
// an agent's own access request approved or denied by a person, or its
// access turned off by one (the switch, a revoke, the installation narrowed
// to selected agents). Called by oauthService and the approve-login action
// card inside the change's transaction, after the change, only for real
// changes (a pending request resolved; an agent on before and off after).
// Never for a request denied by turning access off (the turn-off is the
// change), an uninstall, or a change Raft made itself (a closed server's
// purge, a home move).
//
// All of it runs in a savepoint of the change's transaction, every read
// through it: what core reads for the apps (the server's slug, the App, each
// agent's owner and access, a request's scopes, one read each for the batch),
// then each app in a savepoint of its own. A failure anywhere is logged and
// rolled back to its savepoint, and the change commits. An app is asked only
// while its flag may be on for the server (the process's short flag cache):
// with it off, a change costs no read here.
import { and, eq, isNull } from "drizzle-orm";
import { asServerId, type ServerId } from "@botiverse/raft-shared";
import { agentAppAccessApps } from "../apps/firstPartyApps";
import type { DatabaseExecutor } from "../db/index";
import { oauthClients, oauthGrants, servers } from "../db/schema";
import { appEnabledOn } from "../platform/flags";
import type { AppAgentAccessChange, FirstPartyApp } from "../platform/apps";
import { serializeErrorForLog } from "../tracing/safeErrorLog";
import { findAgentOwnerIds } from "./computerAgents";
import { cachedServerFlagAnswers } from "./featureFlagReadCache";
import { appNoticeOutbox } from "./firstPartyAppHost";
import { oauthAppAgentAccess } from "./oauthService";

export type AgentAppAccessChangeInput = {
  change: AppAgentAccessChange["change"];
  serverId: string;
  clientId: string;
  /** The agents it changed (one, or every agent a range change turned off). */
  agentIds: readonly string[];
  /** The person who made it. */
  actorUserId: string;
  at: Date;
  /** A request's change: the scopes the request asked for. */
  requestScopes?: readonly string[];
};

let agentAppAccessAppsOverride: readonly FirstPartyApp[] | null = null;
/** Test hook: the apps told of access changes, instead of the registry's, until the returned restore is called. */
export function __setAgentAppAccessAppsForTests(apps: readonly FirstPartyApp[]): () => void {
  const previous = agentAppAccessAppsOverride;
  agentAppAccessAppsOverride = apps;
  return () => { agentAppAccessAppsOverride = previous; };
}

function logFailure(app: string, input: AgentAppAccessChangeInput, err: unknown): void {
  console.error("[AgentAppAccess] first-party app step failed; the access change is not affected", {
    event: "agent_app_access.app_step_failed",
    app,
    change: input.change,
    clientId: input.clientId,
    agentCount: input.agentIds.length,
    error: serializeErrorForLog(err),
  });
}

/**
 * Tells the apps that hear of access changes of this one, inside `tx` (the
 * change's transaction), all in a savepoint. Never throws, and never leaves
 * `tx` failed.
 */
export async function tellAppsOfAgentAppAccessChange(tx: DatabaseExecutor, input: AgentAppAccessChangeInput): Promise<void> {
  if (input.agentIds.length === 0) return;
  const registered = agentAppAccessAppsOverride ?? agentAppAccessApps();
  if (registered.length === 0) return;
  try {
    await tx.transaction(async (savepoint) => {
      const serverId = asServerId(input.serverId);
      const apps = await appsMaybeOn(savepoint, registered, serverId);
      if (apps.length === 0) return;
      const changes = await describeChanges(savepoint, input, serverId);
      for (const app of apps) {
        try {
          await savepoint.transaction((own) => app.agentAppAccess!.changed(changes, { executor: own, noticeOutbox: appNoticeOutbox(app, undefined) }));
        } catch (err) {
          logFailure(app.id, input, err);
        }
      }
    });
  } catch (err) {
    logFailure("core", input, err);
  }
}

/** The apps whose flag may be on for the server: from the process's short flag cache, a miss read through `executor`. */
async function appsMaybeOn(executor: DatabaseExecutor, registered: readonly FirstPartyApp[], serverId: ServerId): Promise<FirstPartyApp[]> {
  const on: FirstPartyApp[] = [];
  for (const app of registered) {
    const [maybeOn] = await cachedServerFlagAnswers([serverId], app.flag, (missing) => appEnabledOn(missing as ServerId[], app.flag, { executor }));
    if (maybeOn === true) on.push(app);
  }
  return on;
}

/** The change as the apps get it, one per agent: one read each for the server, the App, the owners, the access and (a request's) grants. */
async function describeChanges(executor: DatabaseExecutor, input: AgentAppAccessChangeInput, serverId: ServerId): Promise<AppAgentAccessChange[]> {
  const agentIds = [...new Set(input.agentIds)];
  const [server] = await executor.select({ slug: servers.slug }).from(servers).where(eq(servers.id, input.serverId)).limit(1);
  const [client] = await executor.select({ id: oauthClients.id, key: oauthClients.clientId, name: oauthClients.name }).from(oauthClients)
    .where(eq(oauthClients.id, input.clientId)).limit(1);
  if (!server || !client) return [];
  // The agent's owner (its creator, or a personal assistant's person), compared and never handed on.
  const owners = await findAgentOwnerIds(executor, agentIds);
  const on = new Set((await oauthAppAgentAccess(input.serverId, [input.clientId], { executor })).get(input.clientId)?.agentIds ?? []);
  const covered = new Map<string, Set<string>>();
  if (input.requestScopes) {
    const grants = await executor.select({ agentId: oauthGrants.agentId, scopes: oauthGrants.scopes }).from(oauthGrants)
      .where(and(eq(oauthGrants.serverId, input.serverId), eq(oauthGrants.clientId, input.clientId), isNull(oauthGrants.revokedAt)));
    for (const grant of grants) {
      const scopes = covered.get(grant.agentId) ?? new Set<string>();
      for (const scope of grant.scopes ?? []) scopes.add(scope);
      covered.set(grant.agentId, scopes);
    }
  }
  return agentIds.map((agentId) => ({
    change: input.change,
    agentId,
    serverId,
    serverSlug: server.slug,
    integration: { id: client.id, key: client.key, name: client.name },
    byAgentOwner: owners.get(agentId) === input.actorUserId,
    accessOn: on.has(agentId),
    ...(input.requestScopes
      ? { requestedScopes: [...new Set(input.requestScopes)].filter((scope) => !covered.get(agentId)?.has(scope)) }
      : {}),
    at: input.at,
  }));
}
