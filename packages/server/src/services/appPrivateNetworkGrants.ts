// Private-network grants (#proj-apps:#169; table app_private_network_grants).
//
// A human owner or admin of a Server lets one of that Server's own Apps
// (`server_local`) be reached at its exact HTTPS origin where the name
// resolves to private addresses inside the address ranges they wrote. Agents
// get the grant in their App listing only on this Server's self-hosted
// Computers (a Computer's runner key: isSelfHostedComputerAgentRequest) whose
// recorded Owner is an owner or admin of this Server now
// (computerGetsPrivateNetworkGrants, #proj-apps:#173), and the CLI accepts a resolved address only inside the ranges and private-use
// space (shared privateNetworkGrant.ts). An agent never on such a Computer,
// and an older CLI, gets or uses nothing: the public-address rule stands.
//
// In force only while the App is `server_local` on the grant's Server,
// enabled, and the origin of its agent manifest URL is the grant's origin. The
// row stays when it is not (the settings show it as not in force); it goes with
// the App. The App itself has no way to write it (no agent API, no App
// credential route).

import { isAdminOrOwner, type ServerRole } from "@botiverse/raft-shared";
import {
  normalizePrivateNetworkGrantOrigin,
  normalizePrivateNetworkRanges,
  privateNetworkGrantOriginOf,
  type PrivateNetworkRangeRefusal,
} from "@botiverse/raft-shared/src/privateNetworkGrant";
import { and, eq, inArray, sql } from "drizzle-orm";
import { getDb, type DatabaseExecutor } from "../db/index";
import { agentCredentials, agents, appPrivateNetworkGrants, machines, oauthClients, users } from "../db/schema";
import { lockActorMembershipRow } from "../lib/actorMembershipFence";
import { actorRoleHasServerCapability, getActorServerRoleInServer } from "../lib/actorPermissions";
import { agentManifestOrigins } from "./installedAppOrigins";
import { recordIntegrationAuditEvent } from "./integrationAuditService";
import { oauthClientIsUserManagedPredicate } from "./oauthClientManagementPolicy";
import { resolveAgentManifest } from "./oauthService";

/** What an agent's App listing carries for a grant in force (`privateNetworkAccess`). */
export type PrivateNetworkAccess = {
  origin: string;
  addressRanges: string[];
};

/**
 * Whether an agent API request comes from an agent on one of this Server's
 * self-hosted Computers: made with a runner key a Computer minted for the
 * agent (`issued_via = 'computer'`). Auth already refuses such a key once the
 * agent left that Computer (isRunnerCredentialOffMachine), and the key lives
 * only inside its daemon, which proxies the agent's requests. A Raft-hosted
 * runtime's key is `provision`, an App Bot's `app`, a person's `human`: none
 * gets a grant. Which of these Computers do: computerGetsPrivateNetworkGrants.
 */
export function isSelfHostedComputerAgentRequest(req: {
  principalKind?: string | null;
  agentCredentialIssuedVia?: string | null;
}): boolean {
  return req.principalKind === "agent_credential" && req.agentCredentialIssuedVia === "computer";
}

/**
 * Whether this Server's grants reach agents on this Computer (#proj-apps:#173,
 * Warden): only while its recorded Owner (`daemons.owner_user_id`) is a person
 * who is an owner or admin of this Server, so an admin's grant never opens the
 * network of a member's Computer. Everything else gets none: a Public Computer
 * (no Owner, the default), a member's or Guest's, an Owner who left or whose
 * account is deleted, another Server's machine. Who connected it (Attached by)
 * does not count. Read from the database every time, never cached: a role or
 * an Owner that goes takes the grants with it at the next read.
 */
export async function computerGetsPrivateNetworkGrants(serverId: string, machineId: string): Promise<boolean> {
  const [machine] = await getDb()
    .select({ ownerUserId: machines.ownerUserId })
    .from(machines)
    .where(and(eq(machines.id, machineId), eq(machines.serverId, serverId)))
    .limit(1);
  if (!machine?.ownerUserId) return false;
  return isAdminOrOwner(await getActorServerRoleInServer(serverId, "user", machine.ownerUserId));
}

/**
 * The Computer an agent's runner credential runs on: the machine that minted
 * it, while the agent is still on that machine. Read here rather than taken
 * from auth, whose cached answer may be some seconds old. Null for a key with
 * no recorded machine: whose Computer holds it is unknown, so it gets no grant.
 */
async function runnerCredentialMachineId(credentialId: string): Promise<string | null> {
  const [row] = await getDb()
    .select({ machineId: agentCredentials.issuedByMachineId })
    .from(agentCredentials)
    .innerJoin(agents, and(eq(agents.id, agentCredentials.agentId), eq(agents.machineId, agentCredentials.issuedByMachineId)))
    .where(eq(agentCredentials.id, credentialId))
    .limit(1);
  return row?.machineId ?? null;
}

/**
 * The grants an agent API request may get for these Apps
 * (listPrivateNetworkGrantRows): none unless it comes from an agent on a
 * self-hosted Computer that gets this Server's grants. The Computer is read
 * only when one of the Apps has a grant.
 */
export async function privateNetworkGrantRowsForAgentRequest(
  req: { principalKind?: string | null; agentCredentialIssuedVia?: string | null; agentCredentialId?: string | null },
  serverId: string,
  appIds: readonly string[],
): ReturnType<typeof listPrivateNetworkGrantRows> {
  if (!isSelfHostedComputerAgentRequest(req) || !req.agentCredentialId) return new Map();
  const grants = await listPrivateNetworkGrantRows(serverId, appIds);
  if (grants.size === 0) return grants;
  const machineId = await runnerCredentialMachineId(req.agentCredentialId);
  return machineId && await computerGetsPrivateNetworkGrants(serverId, machineId) ? grants : new Map();
}

/** The App as a grant reads it. */
interface GrantApp {
  appType: string;
  serverId: string;
}

/**
 * The grant applies to this App on this Server with this manifest URL: the
 * App is the Server's own `server_local` App and its manifest's origin is the
 * grant's. (Enabled is checked where the rows are read.)
 */
export function privateNetworkGrantInForce(input: {
  grant: { serverId: string; origin: string };
  app: GrantApp;
  manifestUrl: string | null;
}): boolean {
  return input.app.appType === "server_local"
    && input.app.serverId === input.grant.serverId
    && privateNetworkGrantOriginOf(input.manifestUrl) === input.grant.origin;
}

/**
 * The grants of these Apps on this Server whose App is still the Server's own,
 * enabled `server_local` App, by App id. The caller checks the manifest origin
 * (privateNetworkAccessFor), which it has already resolved for the listing.
 */
export async function listPrivateNetworkGrantRows(
  serverId: string,
  appIds: readonly string[],
  executor: DatabaseExecutor = getDb(),
): Promise<Map<string, { serverId: string; origin: string; addressRanges: string[] }>> {
  if (appIds.length === 0) return new Map();
  const rows = await executor.select({
    clientId: appPrivateNetworkGrants.clientId,
    serverId: appPrivateNetworkGrants.serverId,
    origin: appPrivateNetworkGrants.origin,
    addressRanges: appPrivateNetworkGrants.addressRanges,
  }).from(appPrivateNetworkGrants)
    .innerJoin(oauthClients, eq(oauthClients.id, appPrivateNetworkGrants.clientId))
    .where(and(
      eq(appPrivateNetworkGrants.serverId, serverId),
      inArray(appPrivateNetworkGrants.clientId, [...new Set(appIds)]),
      eq(oauthClients.serverId, serverId),
      eq(oauthClients.appType, "server_local"),
      eq(oauthClients.enabled, true),
    ));
  return new Map(rows.map((row) => [row.clientId, { serverId: row.serverId, origin: row.origin, addressRanges: row.addressRanges }]));
}

/** The listing field for one App: the grant when it is in force for this manifest URL, else undefined (field left out). */
export function privateNetworkAccessFor(
  grants: ReadonlyMap<string, { serverId: string; origin: string; addressRanges: string[] }>,
  app: GrantApp & { id: string },
  manifestUrl: string | null,
): PrivateNetworkAccess | undefined {
  const grant = grants.get(app.id);
  if (!grant || !privateNetworkGrantInForce({ grant, app, manifestUrl })) return undefined;
  return { origin: grant.origin, addressRanges: [...grant.addressRanges] };
}

type AppRow = {
  id: string;
  serverId: string;
  clientId: string | null;
  name: string;
  appType: string;
  enabled: boolean;
  homepageUrl: string | null;
  returnUrl: string | null;
  agentManifestUrl: string | null;
};

const APP_COLUMNS = {
  id: oauthClients.id,
  serverId: oauthClients.serverId,
  clientId: oauthClients.clientId,
  name: oauthClients.name,
  appType: oauthClients.appType,
  enabled: oauthClients.enabled,
  homepageUrl: oauthClients.homepageUrl,
  returnUrl: oauthClients.returnUrl,
  agentManifestUrl: oauthClients.agentManifestUrl,
};

async function manifestUrlOf(serverId: string, app: AppRow): Promise<string | null> {
  const origins = await agentManifestOrigins(serverId, [{ id: app.id, returnUrl: app.returnUrl }]);
  return resolveAgentManifest({
    agentManifestUrl: app.agentManifestUrl,
    homepageUrl: app.homepageUrl,
    origins: origins.get(app.id) ?? [],
  }).url;
}

/** Why an App of this Server cannot hold a grant: only its own `server_local` Apps can (v1). */
export type PrivateNetworkIneligibleReason = "not_server_private" | "disabled";

export interface PrivateNetworkAccessState {
  app: { id: string; clientKey: string | null; name: string; appType: string };
  /** null: the App may hold a grant. */
  ineligibleReason: PrivateNetworkIneligibleReason | null;
  /** The App's agent manifest URL now, and its origin when that is https (what a grant must name). */
  manifestUrl: string | null;
  manifestOrigin: string | null;
  grant: null | {
    origin: string;
    addressRanges: string[];
    /** False while the App is not eligible or its manifest's origin is not the grant's: agents get nothing. */
    inForce: boolean;
    updatedAt: Date;
    updatedBy: { id: string; name: string } | null;
  };
}

function ineligibleReasonOf(app: AppRow): PrivateNetworkIneligibleReason | null {
  if (app.appType !== "server_local") return "not_server_private";
  if (!app.enabled) return "disabled";
  return null;
}

async function readApp(serverId: string, appId: string, executor: DatabaseExecutor, lock: boolean): Promise<AppRow | null> {
  const query = executor.select(APP_COLUMNS).from(oauthClients)
    .where(and(eq(oauthClients.id, appId), eq(oauthClients.serverId, serverId), oauthClientIsUserManagedPredicate()))
    .limit(1);
  const [row] = lock ? await query.for("update") : await query;
  return row ?? null;
}

async function readGrantRow(serverId: string, appId: string, executor: DatabaseExecutor) {
  const [row] = await executor.select({
    id: appPrivateNetworkGrants.id,
    serverId: appPrivateNetworkGrants.serverId,
    origin: appPrivateNetworkGrants.origin,
    addressRanges: appPrivateNetworkGrants.addressRanges,
    updatedAt: appPrivateNetworkGrants.updatedAt,
    updatedByUserId: appPrivateNetworkGrants.updatedByUserId,
    updatedByName: users.name,
  }).from(appPrivateNetworkGrants)
    .leftJoin(users, eq(users.id, appPrivateNetworkGrants.updatedByUserId))
    .where(and(eq(appPrivateNetworkGrants.serverId, serverId), eq(appPrivateNetworkGrants.clientId, appId)))
    .limit(1);
  return row ?? null;
}

/**
 * The settings view of one App made on this Server (any App type, so the page
 * can say why a published or shared one has no grant). Null for an App that
 * is not this Server's own (the route answers 404).
 */
export async function readPrivateNetworkAccess(serverId: string, appId: string): Promise<PrivateNetworkAccessState | null> {
  const db = getDb();
  const app = await readApp(serverId, appId, db, false);
  if (!app) return null;
  const [manifestUrl, grant] = await Promise.all([manifestUrlOf(serverId, app), readGrantRow(serverId, app.id, db)]);
  const ineligibleReason = ineligibleReasonOf(app);
  return {
    app: { id: app.id, clientKey: app.clientId, name: app.name, appType: app.appType },
    ineligibleReason,
    manifestUrl,
    manifestOrigin: privateNetworkGrantOriginOf(manifestUrl),
    grant: grant && {
      origin: grant.origin,
      addressRanges: grant.addressRanges,
      inForce: ineligibleReason === null && privateNetworkGrantInForce({ grant, app, manifestUrl }),
      updatedAt: grant.updatedAt,
      updatedBy: grant.updatedByUserId ? { id: grant.updatedByUserId, name: grant.updatedByName ?? "" } : null,
    },
  };
}

export type SetPrivateNetworkAccessResult =
  | { status: "ok"; changed: boolean }
  /** Not this Server's own App, or the actor lost manageIntegrations here: the same answer as an unknown App. */
  | { status: "not_found" }
  | { status: "ineligible"; reason: PrivateNetworkIneligibleReason }
  /** The App has no https agent manifest URL to grant. */
  | { status: "no_manifest" }
  /** `origin` is not exactly `https://host[:port]`. */
  | { status: "invalid_origin" }
  /** `origin` is not the App's manifest origin now (shown in `manifestOrigin`). */
  | { status: "origin_mismatch"; manifestOrigin: string }
  | { status: "invalid_ranges"; reason: "empty" | "too_many" | "not_a_list" }
  | { status: "invalid_range"; index: number; value: string; refusal: PrivateNetworkRangeRefusal; network?: string };

/**
 * Set (create or replace) the grant of one of this Server's own Apps. The
 * caller sends the origin exactly as shown (the App's manifest origin now)
 * and the ranges; nothing is written unless both are valid and the origin is
 * still the manifest's. Re-checks manageIntegrations under the actor's
 * membership lock (a role lowered mid-request writes nothing), locks the App,
 * and audits every change in the same transaction.
 */
export async function setPrivateNetworkAccess(input: {
  serverId: string;
  appId: string;
  actorUserId: string;
  origin: unknown;
  addressRanges: unknown;
}): Promise<SetPrivateNetworkAccessResult> {
  const origin = typeof input.origin === "string" ? normalizePrivateNetworkGrantOrigin(input.origin) : null;
  if (!origin) return { status: "invalid_origin" };
  const ranges = normalizePrivateNetworkRanges(input.addressRanges);
  if (!ranges.ok) {
    return ranges.reason === "invalid_range"
      ? { status: "invalid_range", index: ranges.index, value: ranges.value, refusal: ranges.refusal, ...(ranges.network ? { network: ranges.network } : {}) }
      : { status: "invalid_ranges", reason: ranges.reason };
  }
  return getDb().transaction(async (tx) => {
    const role = await lockActorMembershipRow(tx, input.serverId, input.actorUserId, "share");
    if (!actorRoleHasServerCapability(role, "manageIntegrations")) return { status: "not_found" } as const;
    const app = await readApp(input.serverId, input.appId, tx, true);
    if (!app) return { status: "not_found" } as const;
    const ineligible = ineligibleReasonOf(app);
    if (ineligible) return { status: "ineligible", reason: ineligible } as const;
    const manifestOrigin = privateNetworkGrantOriginOf(await manifestUrlOf(input.serverId, app));
    if (!manifestOrigin) return { status: "no_manifest" } as const;
    if (manifestOrigin !== origin) return { status: "origin_mismatch", manifestOrigin } as const;

    const previous = await readGrantRow(input.serverId, app.id, tx);
    if (previous && previous.origin === origin && sameList(previous.addressRanges, ranges.ranges)) {
      return { status: "ok", changed: false } as const;
    }
    await tx.insert(appPrivateNetworkGrants).values({
      serverId: input.serverId,
      clientId: app.id,
      origin,
      addressRanges: ranges.ranges,
      updatedByUserId: input.actorUserId,
    }).onConflictDoUpdate({
      target: [appPrivateNetworkGrants.serverId, appPrivateNetworkGrants.clientId],
      set: { origin, addressRanges: ranges.ranges, updatedByUserId: input.actorUserId, updatedAt: sql`now()` },
    });
    await recordIntegrationAuditEvent({
      serverId: input.serverId, clientId: app.id, eventType: "app.private_network_access_set", outcome: "success", source: "web",
      actor: { type: "human", id: input.actorUserId }, target: { type: "app", id: app.id },
      metadata: {
        clientKey: app.clientId, origin, addressRanges: ranges.ranges, actorRole: role,
        ...(previous ? { previousOrigin: previous.origin, previousAddressRanges: previous.addressRanges } : {}),
      },
    }, tx);
    return { status: "ok", changed: true } as const;
  });
}

/**
 * Remove the grant of one of this Server's own Apps (any App type: a grant
 * left on an App since shared can still be removed). Same authority as
 * setting it; audited. No grant: `changed: false`.
 */
export async function removePrivateNetworkAccess(input: {
  serverId: string;
  appId: string;
  actorUserId: string;
}): Promise<{ status: "ok"; changed: boolean } | { status: "not_found" }> {
  return getDb().transaction(async (tx) => {
    const role: ServerRole = await lockActorMembershipRow(tx, input.serverId, input.actorUserId, "share");
    if (!actorRoleHasServerCapability(role, "manageIntegrations")) return { status: "not_found" } as const;
    const app = await readApp(input.serverId, input.appId, tx, true);
    if (!app) return { status: "not_found" } as const;
    const [removed] = await tx.delete(appPrivateNetworkGrants)
      .where(and(eq(appPrivateNetworkGrants.serverId, input.serverId), eq(appPrivateNetworkGrants.clientId, app.id)))
      .returning({ origin: appPrivateNetworkGrants.origin, addressRanges: appPrivateNetworkGrants.addressRanges });
    if (!removed) return { status: "ok", changed: false } as const;
    await recordIntegrationAuditEvent({
      serverId: input.serverId, clientId: app.id, eventType: "app.private_network_access_removed", outcome: "success", source: "web",
      actor: { type: "human", id: input.actorUserId }, target: { type: "app", id: app.id },
      metadata: { clientKey: app.clientId, origin: removed.origin, addressRanges: removed.addressRanges, actorRole: role },
    }, tx);
    return { status: "ok", changed: true } as const;
  });
}

export interface PrivateNetworkGrantInForce {
  app: { id: string; clientKey: string | null; name: string };
  origin: string;
  addressRanges: string[];
  updatedAt: Date;
  updatedBy: { id: string; name: string } | null;
}

/**
 * Every grant in force on this Server, for the Computer page: the App, its
 * origin and ranges, who set it and when. Ordered by App name. Whether they
 * reach one Computer's agents: computerGetsPrivateNetworkGrants.
 */
export async function listPrivateNetworkGrantsInForce(serverId: string): Promise<PrivateNetworkGrantInForce[]> {
  const db = getDb();
  const rows = await db.select({
    ...APP_COLUMNS,
    grantServerId: appPrivateNetworkGrants.serverId,
    origin: appPrivateNetworkGrants.origin,
    addressRanges: appPrivateNetworkGrants.addressRanges,
    updatedAt: appPrivateNetworkGrants.updatedAt,
    updatedByUserId: appPrivateNetworkGrants.updatedByUserId,
    updatedByName: users.name,
  }).from(appPrivateNetworkGrants)
    .innerJoin(oauthClients, eq(oauthClients.id, appPrivateNetworkGrants.clientId))
    .leftJoin(users, eq(users.id, appPrivateNetworkGrants.updatedByUserId))
    .where(and(
      eq(appPrivateNetworkGrants.serverId, serverId),
      eq(oauthClients.serverId, serverId),
      eq(oauthClients.appType, "server_local"),
      eq(oauthClients.enabled, true),
    ));
  if (rows.length === 0) return [];
  const origins = await agentManifestOrigins(serverId, rows.map((row) => ({ id: row.id, returnUrl: row.returnUrl })));
  return rows
    .filter((row) => privateNetworkGrantInForce({
      grant: { serverId: row.grantServerId, origin: row.origin },
      app: row,
      manifestUrl: resolveAgentManifest({ agentManifestUrl: row.agentManifestUrl, homepageUrl: row.homepageUrl, origins: origins.get(row.id) ?? [] }).url,
    }))
    .map((row) => ({
      app: { id: row.id, clientKey: row.clientId, name: row.name },
      origin: row.origin,
      addressRanges: row.addressRanges,
      updatedAt: row.updatedAt,
      updatedBy: row.updatedByUserId ? { id: row.updatedByUserId, name: row.updatedByName ?? "" } : null,
    }))
    .sort((left, right) => left.app.name.localeCompare(right.app.name));
}

function sameList(left: readonly string[], right: readonly string[]): boolean {
  return left.length === right.length && left.every((value, index) => value === right[index]);
}
