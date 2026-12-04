// App agent runtime control (`agent_runtime_control`, #proj-apps:#105) was
// removed on 2026-11-26. Its group name may still sit in stored data: an
// App's declaration (oauth_clients.outbound_current_groups and its revision),
// an installation's grant (oauth_client_installs.approved_groups, with
// agent_runtime_control_approved_by_user_id), and `app` rows in
// agent_operator_events (migration 0802 stays). The rows here are written
// directly, as an App that used the group before the removal left them.
//
// Pins: a stored declaration or grant of the group never fails a read or a
// write that reads it (listing, install, the installation's update state,
// the notice count, Approve update, token minting): it is ignored, never
// shown, never recorded again, and never in a newly minted token; the old
// start / stop / reset-session paths answer as an unknown route; a token
// minted before the removal with the group is stale (401); a new
// declaration of the group is refused as any unknown group; `app` operator
// event rows are left out of the Activity overview.
import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { and, eq } from "drizzle-orm";
import { getDb } from "../db/index";
import { agentOperatorEvents, oauthAppInstallationTokens, oauthAppPermissionRevisions, oauthClientInstalls, oauthClients, users } from "../db/schema";
import { unknownRouteBody } from "../lib/unknownRoute";
import { listAgentOperatorEvents, recordAgentOperatorEvent } from "../services/agentOperatorEvents";
import { createAgent } from "../services/agentService";
import { APP_INSTALLATION_TOKEN_AUDIENCE, APP_INSTALLATION_TOKEN_PREFIX } from "../services/appInstallationCredentialService";
import { appPermissionUpdateInstallRows, countAppPermissionUpdates } from "../services/appNotificationManagementService";
import { AppOutboundPermissionError, createAppOutboundPermissionRevision } from "../services/appOutboundPermissionService";
import { appPermissionUpdateChange } from "../services/appPermissionUpdateNotices";
import { createOAuthClient } from "../services/oauthService";
import { addMember, createServer } from "../services/serverService";
import { createApiTest } from "../test/integration/apiTest";
import { expectedAppPermissionsBody } from "../test/integration/appPermissions";
import { fixturePasswordHash, tokenForHuman } from "../test/integration/credentials";

const test = createApiTest();

const RETIRED_GROUP = "agent_runtime_control";

async function seedUser(label: string) {
  const suffix = randomUUID();
  const [user] = await getDb().insert(users).values({
    email: `${label}-${suffix}@raft.test`,
    name: `${label}-${suffix.slice(0, 8)}`,
    displayName: label,
    passwordHash: await fixturePasswordHash("password123"),
    emailVerified: true,
    profileSetupCompletedAt: new Date(),
  }).returning();
  return user!;
}

/** A published third-party App on a publisher Server declaring `agent`, and an installing Server with an admin. */
async function seedApp() {
  const suffix = randomUUID().slice(0, 8);
  const owner = await seedUser("rtc-owner");
  const admin = await seedUser("rtc-admin");
  const publisher = await createServer("RTC Publisher", `rtc-pub-${suffix}`, owner.id);
  const server = await createServer("RTC Installer", `rtc-inst-${suffix}`, owner.id);
  await addMember(server.id, admin.id, "admin");
  const { client, clientSecret } = await createOAuthClient({
    serverId: publisher.id,
    createdByUserId: owner.id,
    appType: "third_party_global",
    clientId: `rtc-${suffix}`,
    name: `Removed Runtime Control App ${suffix}`,
    allowedScopes: ["openid", "profile"],
  });
  await createAppOutboundPermissionRevision({ clientId: client.id, actor: { type: "human", id: owner.id }, groups: ["agent"], events: [] });
  await getDb().update(oauthClients).set({ enabled: true, publishStatus: "published", humanMarketplaceVisible: true })
    .where(eq(oauthClients.id, client.id));
  return { suffix, owner, admin, publisher, server, client, clientSecret, adminToken: await tokenForHuman(admin.email) };
}

type World = Awaited<ReturnType<typeof seedApp>>;

/** What an App that declared the group before the removal left: its current set and that revision name it. */
async function storeLegacyDeclaration(world: World) {
  const db = getDb();
  await db.update(oauthClients).set({ outboundCurrentGroups: ["agent", RETIRED_GROUP] }).where(eq(oauthClients.id, world.client.id));
  const [client] = await db.select({ revisionId: oauthClients.outboundCurrentRevisionId }).from(oauthClients).where(eq(oauthClients.id, world.client.id));
  assert.ok(client?.revisionId);
  await db.update(oauthAppPermissionRevisions).set({ requestedGroups: ["agent", RETIRED_GROUP] }).where(eq(oauthAppPermissionRevisions.id, client.revisionId));
}

/** What an installation approved with the group before the removal left: the group in its grant and its approver. */
async function storeLegacyGrant(world: World, installationId: string) {
  await getDb().update(oauthClientInstalls).set({
    approvedGroups: ["agent", RETIRED_GROUP],
    agentRuntimeControlApprovedByUserId: world.admin.id,
  }).where(eq(oauthClientInstalls.id, installationId));
}

function humanHeaders(world: World) {
  return { Authorization: `Bearer ${world.adminToken}`, "X-Server-Id": world.server.id, "Content-Type": "application/json" };
}

async function install(baseUrl: string, world: World, body?: unknown) {
  return fetch(`${baseUrl}/api/integrations/marketplace/${world.client.id}/install`, {
    method: "POST",
    headers: humanHeaders(world),
    body: JSON.stringify(body ?? await expectedAppPermissionsBody(world.client.id)),
  });
}

async function installationOf(world: World) {
  const [row] = await getDb().select().from(oauthClientInstalls)
    .where(and(eq(oauthClientInstalls.clientId, world.client.id), eq(oauthClientInstalls.serverId, world.server.id)));
  return row ?? null;
}

async function installed(baseUrl: string, world: World) {
  const res = await install(baseUrl, world);
  assert.equal(res.status, 200, await res.clone().text());
  const installation = await installationOf(world);
  assert.ok(installation);
  return installation;
}

function mint(baseUrl: string, world: World, installationId: string, groups?: string[]) {
  return fetch(`${baseUrl}/api/oauth/installation-token`, {
    method: "POST",
    headers: {
      Authorization: `Basic ${Buffer.from(`${world.client.clientId}:${world.clientSecret}`).toString("base64")}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({ installation_id: installationId, ...(groups ? { groups } : {}) }),
  });
}

async function marketplaceEntry(baseUrl: string, world: World) {
  const res = await fetch(`${baseUrl}/api/integrations/marketplace`, { headers: humanHeaders(world) });
  assert.equal(res.status, 200, await res.clone().text());
  const entry = (await res.json() as Array<{ id: string; appNotificationGroups: string[]; permissionApprovalRequired: boolean }>)
    .find((candidate) => candidate.id === world.client.id);
  assert.ok(entry, "the App is listed");
  return entry;
}

async function installState(baseUrl: string, world: World) {
  const res = await fetch(`${baseUrl}/api/integrations/marketplace/${world.client.id}/install/app-notifications`, { headers: humanHeaders(world) });
  assert.equal(res.status, 200, await res.clone().text());
  return await res.json() as { approval_required: boolean; requested_groups: string[]; approved_groups: string[]; effective_groups: string[] };
}

async function permissionUpdateCount(baseUrl: string, world: World) {
  const res = await fetch(`${baseUrl}/api/integrations/permission-updates`, { headers: humanHeaders(world) });
  assert.equal(res.status, 200, await res.clone().text());
  return (await res.json() as { count: number }).count;
}

test("a stored declaration of the group: the listing doesn't show it, the install neither confirms nor records it, the token lacks it", async ({ app }) => {
  const world = await seedApp();
  await storeLegacyDeclaration(world);

  assert.deepEqual((await marketplaceEntry(app.baseUrl, world)).appNotificationGroups, ["agent"]);
  assert.deepEqual((await expectedAppPermissionsBody(world.client.id)).expected_groups, ["agent"]);

  // A page that still showed the group confirms a set that is not the App's current one: the usual 409, nothing installed.
  const stale = await install(app.baseUrl, world, { expected_scopes: ["openid", "profile"], expected_groups: ["agent", RETIRED_GROUP] });
  assert.equal(stale.status, 409, await stale.clone().text());
  const staleBody = await stale.json() as { code: string; current_groups: string[] };
  assert.deepEqual([staleBody.code, staleBody.current_groups], ["APP_PERMISSIONS_CHANGED", ["agent"]]);
  assert.equal(await installationOf(world), null);

  const installation = await installed(app.baseUrl, world);
  assert.deepEqual([...installation.approvedGroups], ["agent"]);
  assert.equal(installation.agentRuntimeControlApprovedByUserId, null);

  const minted = await mint(app.baseUrl, world, installation.id);
  const mintedBody = await minted.json() as { groups: string[]; error?: string };
  assert.equal(minted.status, 200, mintedBody.error);
  assert.deepEqual(mintedBody.groups, ["agent"]);

  // Nothing waits for an approval: the group is no update.
  assert.equal((await installState(app.baseUrl, world)).approval_required, false);
  assert.equal(await permissionUpdateCount(app.baseUrl, world), 0);
  const [row] = await appPermissionUpdateInstallRows(world.server.id, { clientId: world.client.id });
  assert.equal(row!.approvalRequired, false);
  assert.deepEqual(appPermissionUpdateChange(row!).newGroups, []);
});

test("a stored approved grant of the group: a new token never carries it; listing, update state, notice and Approve update work", async ({ app }) => {
  const world = await seedApp();
  const installation = await installed(app.baseUrl, world);
  await storeLegacyDeclaration(world);
  await storeLegacyGrant(world, installation.id);
  const agent = await createAgent(world.server.id, `rtc-agent-${world.suffix}`, { runtime: "claude", model: "sonnet", creatorType: "user", creatorId: world.owner.id });

  // Minting: fine, and the scope list lacks the group.
  const minted = await mint(app.baseUrl, world, installation.id);
  const mintedBody = await minted.json() as { access_token: string; groups: string[]; error?: string };
  assert.equal(minted.status, 200, mintedBody.error);
  assert.deepEqual(mintedBody.groups, ["agent"]);
  assert.ok(!mintedBody.groups.includes(RETIRED_GROUP));
  // Asking for it by name is asking for a group that doesn't exist.
  const askedFor = await mint(app.baseUrl, world, installation.id, [RETIRED_GROUP]);
  assert.equal(askedFor.status, 400);
  assert.deepEqual(await askedFor.json(), { code: "invalid_input", errorCode: "invalid_input", error: "Unknown group value" });

  // The token works, and the removed calls answer as any unknown route, even with the group in the stored grant.
  const bearer = { Authorization: `Bearer ${mintedBody.access_token}`, "Content-Type": "application/json" };
  assert.equal((await fetch(`${app.baseUrl}/api/app-installation/agents`, { headers: bearer })).status, 200);
  for (const action of ["start", "stop", "reset-session"]) {
    const path = `/api/app-installation/agents/${agent.id}/${action}`;
    const res = await fetch(`${app.baseUrl}${path}`, { method: "POST", headers: bearer, body: "{}" });
    assert.deepEqual([res.status, await res.json()], [404, unknownRouteBody(path)], action);
  }
  assert.deepEqual((await getDb().select().from(agentOperatorEvents).where(eq(agentOperatorEvents.agentId, agent.id))), [], "no audit row");

  // Listing, the installation's state and the notice: no error, nothing named, nothing waiting.
  const entry = await marketplaceEntry(app.baseUrl, world);
  assert.deepEqual([entry.appNotificationGroups, entry.permissionApprovalRequired], [["agent"], false]);
  const state = await installState(app.baseUrl, world);
  assert.deepEqual(
    [state.approval_required, state.requested_groups, state.approved_groups, state.effective_groups],
    [false, ["agent"], ["agent"], ["agent"]],
  );
  assert.equal(await permissionUpdateCount(app.baseUrl, world), 0);
  assert.equal(await countAppPermissionUpdates(world.server.id), 0);

  // Approve update of what is shown: recorded without the group; its approver column is left as it was (nothing reads it).
  const approved = await fetch(`${app.baseUrl}/api/integrations/marketplace/${world.client.id}/install/app-notifications/grant`, {
    method: "PUT",
    headers: humanHeaders(world),
    body: JSON.stringify(await expectedAppPermissionsBody(world.client.id)),
  });
  assert.equal(approved.status, 200, await approved.clone().text());
  assert.deepEqual((await approved.json() as { approved_groups: string[] }).approved_groups, ["agent"]);
  const after = await installationOf(world);
  assert.deepEqual([...after!.approvedGroups], ["agent"]);
  assert.equal(after!.grantRevision, installation.grantRevision, "dropping a group that doesn't exist changes no grant");
  assert.equal(after!.agentRuntimeControlApprovedByUserId, world.admin.id);
  // So the token minted before still verifies.
  assert.equal((await fetch(`${app.baseUrl}/api/app-installation/agents`, { headers: bearer })).status, 200);
});

test("a token minted before the removal that carries the group is stale: 401, and a new one is minted without it", async ({ app }) => {
  const world = await seedApp();
  const installation = await installed(app.baseUrl, world);
  await storeLegacyDeclaration(world);
  await storeLegacyGrant(world, installation.id);
  // As the token endpoint wrote it while the group existed.
  const oldToken = `${APP_INSTALLATION_TOKEN_PREFIX}${randomUUID().replaceAll("-", "")}`;
  await getDb().insert(oauthAppInstallationTokens).values({
    installationId: installation.id,
    clientId: world.client.id,
    serverId: world.server.id,
    tokenHash: createHash("sha256").update(oldToken).digest("hex"),
    grantRevision: installation.grantRevision,
    effectiveGroups: ["agent", RETIRED_GROUP],
    audience: APP_INSTALLATION_TOKEN_AUDIENCE,
    expiresAt: new Date(Date.now() + 5 * 60_000),
  });
  const read = await fetch(`${app.baseUrl}/api/app-installation/agents`, { headers: { Authorization: `Bearer ${oldToken}` } });
  assert.equal(read.status, 401);
  const minted = await mint(app.baseUrl, world, installation.id);
  const mintedBody = await minted.json() as { access_token: string; groups: string[]; error?: string };
  assert.equal(minted.status, 200, mintedBody.error);
  assert.deepEqual(mintedBody.groups, ["agent"]);
  assert.equal((await fetch(`${app.baseUrl}/api/app-installation/agents`, { headers: { Authorization: `Bearer ${mintedBody.access_token}` } })).status, 200);
});

test("a new declaration of the group is refused as any unknown group; re-declaring without it over a stored one works", async ({ app }) => {
  const world = await seedApp();
  const developerHeaders = { Authorization: `Bearer ${await tokenForHuman(world.owner.email)}`, "X-Server-Id": world.publisher.id, "Content-Type": "application/json" };
  const declare = (groups: string[]) => fetch(`${app.baseUrl}/api/integrations/clients/${world.client.id}/app-notifications/permissions`, {
    method: "PUT",
    headers: developerHeaders,
    body: JSON.stringify({ groups, events: [] }),
  });

  const retired = await declare(["agent", RETIRED_GROUP]);
  const unknown = await declare(["agent", "no_such_group"]);
  assert.equal(retired.status, 400);
  assert.deepEqual(await retired.json(), await unknown.json());
  const direct = await createAppOutboundPermissionRevision({ clientId: world.client.id, actor: { type: "human", id: world.owner.id }, groups: [RETIRED_GROUP], events: [] })
    .catch((error: unknown) => error);
  assert.ok(direct instanceof AppOutboundPermissionError);
  assert.equal(direct.message, "Unknown group value");

  // An App whose stored set still names it declares its set again without it.
  const installation = await installed(app.baseUrl, world);
  await storeLegacyDeclaration(world);
  await storeLegacyGrant(world, installation.id);
  const again = await declare(["agent"]);
  assert.equal(again.status, 200, await again.clone().text());
  const againBody = await again.json() as { current_groups: string[]; invalidated_installation_count: number };
  assert.deepEqual([againBody.current_groups, againBody.invalidated_installation_count], [["agent"], 0]);
  const [client] = await getDb().select({ groups: oauthClients.outboundCurrentGroups }).from(oauthClients).where(eq(oauthClients.id, world.client.id));
  assert.deepEqual(client!.groups, ["agent"]);
});

test("the Activity overview leaves out `app` operator event rows; a person's stays", async ({ app: _app }) => {
  const world = await seedApp();
  const installation = { id: randomUUID() };
  const agent = await createAgent(world.server.id, `rtc-events-${world.suffix}`, { runtime: "claude", model: "sonnet", creatorType: "user", creatorId: world.owner.id });
  // As 0802's rows were written: an App, its installation and the approver, no person as actor.
  await getDb().insert(agentOperatorEvents).values({
    serverId: world.server.id,
    agentId: agent.id,
    occurredAt: new Date(Date.now() - 2_000),
    actorKind: "app",
    actorUserId: null,
    appClientId: world.client.id,
    appInstallationId: installation.id,
    appApprovedByUserId: world.admin.id,
    kind: "stop",
    details: { result: "accepted" },
  });
  await recordAgentOperatorEvent({ serverId: world.server.id, agentId: agent.id, kind: "start", actorUserId: world.owner.id });

  const page = await listAgentOperatorEvents({ id: agent.id, serverId: world.server.id });
  assert.deepEqual(page.events.map((event) => [event.kind, event.actor.kind]), [["start", "user"]]);
});
