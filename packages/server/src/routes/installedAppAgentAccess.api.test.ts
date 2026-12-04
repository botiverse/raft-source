import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { and, eq, isNull, sql } from "drizzle-orm";

import { getDb } from "../db/index";
import {
  integrationAuditEvents,
  oauthAccessRequests,
  oauthAccessTokens,
  oauthAgentAutoGrantBlocks,
  oauthAppPermissionRevisions,
  oauthClientInstalls,
  oauthClients,
  oauthGrants,
  users,
} from "../db/schema";
import { createApiTest } from "../test/integration/apiTest";
import { currentAppPermissions } from "../test/integration/appPermissions";
import { fixturePasswordHash, tokenForHuman } from "../test/integration/credentials";
import { addMember, createServer, removeMember } from "../services/serverService";
import { createAgent } from "../services/agentService";
import { AgentAudienceJwtError, issueAgentAudienceJwt } from "../services/agentAudienceJwtService";
import { mintAppInstallationCredential } from "../services/appInstallationCredentialService";
import { prepareActionCard } from "../services/actionCardsService";
import { addAgent, addHuman, createChannel } from "../services/channelService";
import { installationAgentAccessMode, rangeReachesAgent } from "../services/installAgentAccess";
import {
  __setBeforeAgentAutoGrantForTests,
  createOAuthClient,
  exchangeAccessRequest,
  getAgentInboundOAuthResource,
  installMarketplaceOAuthClient,
  listAgentAvailableOAuthClients,
  oauthAppAgentAccess,
  requestAgentAccess,
  uninstallMarketplaceOAuthClient,
} from "../services/oauthService";

// Installed Apps open to all agents or only selected ones (#proj-apps:#102):
// the installation's range decides every approval path, a person's switch per
// agent is a grant (on) or a revoke plus block (off), and changing the range
// writes no block.
const test = createApiTest({ humanActivityMuteFlagDefaultEnabled: true });

const SCOPES = ["openid", "profile", "agent:notification:write"];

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

/**
 * A published third-party App installed on a Server with an owner, an admin,
 * a member who created an agent, and a plain member. `agentGroup`: the
 * installation holds App Notifications' `agent` group (it can list agents).
 */
async function seedInstalledApp(options: { agentAccess?: "all" | "selected"; agentGroup?: boolean } = {}) {
  const db = getDb();
  const suffix = randomUUID().slice(0, 8);
  const owner = await seedUser("iaa-owner");
  const admin = await seedUser("iaa-admin");
  const creator = await seedUser("iaa-creator");
  const member = await seedUser("iaa-member");
  const publisher = await createServer("IAA Publisher", `iaa-pub-${suffix}`, owner.id);
  const server = await createServer("IAA Installer", `iaa-inst-${suffix}`, owner.id);
  await addMember(server.id, admin.id, "admin");
  await addMember(server.id, creator.id, "member");
  await addMember(server.id, member.id, "member");
  const { client, clientSecret } = await createOAuthClient({
    serverId: publisher.id,
    createdByUserId: owner.id,
    appType: "third_party_global",
    clientId: `iaa-${suffix}`,
    name: `IAA App ${suffix}`,
    allowedScopes: SCOPES,
  });
  await db.update(oauthClients).set({ enabled: true, publishStatus: "published", humanMarketplaceVisible: true })
    .where(eq(oauthClients.id, client.id));
  let revisionId: string | null = null;
  if (options.agentGroup) {
    const [revision] = await db.insert(oauthAppPermissionRevisions).values({
      clientId: client.id, revision: 1, requestedGroups: ["agent"], requestedEvents: [], state: "active",
      createdByType: "human", createdById: owner.id,
    }).returning();
    revisionId = revision!.id;
    await db.update(oauthClients).set({
      outboundRequestRevision: 1, outboundCurrentRevisionId: revisionId, outboundCurrentGroups: ["agent"], outboundCurrentEvents: [],
    }).where(eq(oauthClients.id, client.id));
  }
  const [install] = await db.insert(oauthClientInstalls).values({
    serverId: server.id,
    clientId: client.id,
    installedByUserId: owner.id,
    approvedRequestRevisionId: revisionId,
    approvedGroups: options.agentGroup ? ["agent"] : [],
    grantRevision: revisionId ? 1 : 0,
    approvedScopes: SCOPES,
    agentAccess: options.agentAccess ?? "all",
  }).returning();
  const creatorAgent = await createAgent(server.id, `iaa-creator-${suffix}`, { runtime: "claude", model: "sonnet", creatorType: "user", creatorId: creator.id });
  const ownerAgent = await createAgent(server.id, `iaa-owner-${suffix}`, { runtime: "claude", model: "sonnet", creatorType: "user", creatorId: owner.id });
  const otherAgent = await createAgent(server.id, `iaa-other-${suffix}`, { runtime: "claude", model: "sonnet", creatorType: "user", creatorId: owner.id });
  return { owner, admin, creator, member, publisher, server, client, clientSecret, install: install!, creatorAgent, ownerAgent, otherAgent, suffix };
}

type Fixture = Awaited<ReturnType<typeof seedInstalledApp>>;

function appRequest(baseUrl: string, f: Fixture, agentName: string, scopes = ["agent:notification:write"]) {
  return fetch(`${baseUrl}/api/oauth/requests/agent`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ clientId: f.client.clientId, clientSecret: f.clientSecret, serverSlug: f.server.slug, agentName, scopes }),
  });
}

function api(baseUrl: string, token: string, serverId: string) {
  const headers = { Authorization: `Bearer ${token}`, "X-Server-Id": serverId, "Content-Type": "application/json" };
  return {
    get: (path: string) => fetch(`${baseUrl}/api${path}`, { headers }),
    post: (path: string, body?: unknown) => fetch(`${baseUrl}/api${path}`, { method: "POST", headers, body: JSON.stringify(body ?? {}) }),
    put: (path: string, body?: unknown) => fetch(`${baseUrl}/api${path}`, { method: "PUT", headers, body: JSON.stringify(body ?? {}) }),
    patch: (path: string, body?: unknown) => fetch(`${baseUrl}/api${path}`, { method: "PATCH", headers, body: JSON.stringify(body ?? {}) }),
  };
}

async function activeGrants(agentId: string, clientId: string) {
  return getDb().select().from(oauthGrants).where(and(eq(oauthGrants.agentId, agentId), eq(oauthGrants.clientId, clientId), isNull(oauthGrants.revokedAt)));
}

async function blocksOf(clientId: string) {
  return getDb().select().from(oauthAgentAutoGrantBlocks).where(eq(oauthAgentAutoGrantBlocks.clientId, clientId));
}

async function pendingCount(agentId: string, clientId: string) {
  return (await getDb().select({ id: oauthAccessRequests.id }).from(oauthAccessRequests).where(and(
    eq(oauthAccessRequests.agentId, agentId), eq(oauthAccessRequests.clientId, clientId), eq(oauthAccessRequests.status, "pending"),
  ))).length;
}

async function isOn(f: Fixture, agentId: string) {
  return (await oauthAppAgentAccess(f.server.id, [f.client.id])).get(f.client.id)!.agentIds.includes(agentId);
}

async function setInstallMode(installId: string, mode: "all" | "selected") {
  await getDb().update(oauthClientInstalls).set({ agentAccess: mode }).where(eq(oauthClientInstalls.id, installId));
}

test("on an installation open to all, an App's request is approved as before; a person's switch off holds", async ({ app }) => {
  const f = await seedInstalledApp();
  const res = await appRequest(app.baseUrl, f, f.creatorAgent.name);
  assert.equal(res.status, 200);
  assert.equal((await res.json() as { status: string }).status, "approved");
  const access = (await oauthAppAgentAccess(f.server.id, [f.client.id])).get(f.client.id)!;
  assert.equal(access.allAgents, true);
  assert.equal(access.mode, "all");

  const ownerApi = api(app.baseUrl, await tokenForHuman(f.owner.email), f.server.id);
  const off = await ownerApi.put(`/integrations/agents/${f.otherAgent.id}/apps/${f.client.id}`, { enabled: false });
  assert.equal(off.status, 200, await off.clone().text());
  // An agent that never had a grant gets a block row only.
  assert.deepEqual((await blocksOf(f.client.id)).map((row) => row.agentId), [f.otherAgent.id]);
  assert.equal(await isOn(f, f.otherAgent.id), false);
  const refused = await appRequest(app.baseUrl, f, f.otherAgent.name);
  assert.equal((await refused.json() as { status: string }).status, "pending");
});

test("on a selected installation, an App's request for an agent nobody turned on is refused with no pending request", async ({ app }) => {
  const f = await seedInstalledApp({ agentAccess: "selected" });
  const unknown = await appRequest(app.baseUrl, f, `no-such-agent-${f.suffix}`);
  const notSelected = await appRequest(app.baseUrl, f, f.creatorAgent.name);
  // An App without the `agent` group learns nothing: the very answer for an agent that doesn't exist.
  const view = async (res: Response) => ({
    status: res.status,
    contentType: res.headers.get("content-type"),
    etag: res.headers.get("etag"),
    contentLength: res.headers.get("content-length"),
    body: await res.text(),
  });
  const unknownView = await view(unknown);
  assert.equal(unknownView.status, 404);
  assert.deepEqual(await view(notSelected), unknownView);
  // A scope the App may not ask for is refused before any agent is looked up: the same either way.
  const badScopeUnknown = await view(await appRequest(app.baseUrl, f, `no-such-agent-${f.suffix}`, ["not-a-raft-scope"]));
  assert.equal(badScopeUnknown.status, 400);
  assert.deepEqual(await view(await appRequest(app.baseUrl, f, f.creatorAgent.name, ["not-a-raft-scope"])), badScopeUnknown);
  assert.equal(await pendingCount(f.creatorAgent.id, f.client.id), 0);
  assert.equal((await activeGrants(f.creatorAgent.id, f.client.id)).length, 0);
  const access = (await oauthAppAgentAccess(f.server.id, [f.client.id])).get(f.client.id)!;
  assert.deepEqual(access, { allAgents: false, agentIds: [], exceptAgentIds: [f.creatorAgent.id, f.ownerAgent.id, f.otherAgent.id], mode: "selected" });
});

test("an App with the agent group is told agent_not_selected (403), still with no pending request", async ({ app }) => {
  const f = await seedInstalledApp({ agentAccess: "selected", agentGroup: true });
  const res = await appRequest(app.baseUrl, f, f.creatorAgent.name);
  assert.equal(res.status, 403);
  assert.equal((await res.json() as { error: string }).error, "agent_not_selected");
  assert.equal(await pendingCount(f.creatorAgent.id, f.client.id), 0);
});

test("turning an agent on selects it: the App is approved, and its added scopes extend the grant without re-selection", async ({ app }) => {
  const f = await seedInstalledApp({ agentAccess: "selected" });
  const creatorApi = api(app.baseUrl, await tokenForHuman(f.creator.email), f.server.id);
  const on = await creatorApi.put(`/integrations/agents/${f.creatorAgent.id}/apps/${f.client.id}`, { enabled: true });
  assert.equal(on.status, 200, await on.clone().text());
  assert.deepEqual((await on.json() as { enabled: boolean; changed: boolean }), { enabled: true, changed: true, grantId: (await activeGrants(f.creatorAgent.id, f.client.id))[0]!.id, revokedGrantCount: 0 });
  assert.deepEqual([...(await activeGrants(f.creatorAgent.id, f.client.id))[0]!.scopes].sort(), [...SCOPES].sort());
  assert.equal(await isOn(f, f.creatorAgent.id), true);
  const approved = await appRequest(app.baseUrl, f, f.creatorAgent.name);
  assert.equal((await approved.json() as { status: string }).status, "approved");

  // The developer adds a scope and an admin approves the update: the selected agent is extended automatically.
  await getDb().update(oauthClients).set({ allowedScopes: [...SCOPES, "agent:event:write"] }).where(eq(oauthClients.id, f.client.id));
  await getDb().update(oauthClientInstalls).set({ approvedScopes: [...SCOPES, "agent:event:write"] }).where(eq(oauthClientInstalls.id, f.install.id));
  const extended = await appRequest(app.baseUrl, f, f.creatorAgent.name, ["agent:event:write"]);
  assert.equal((await extended.json() as { status: string }).status, "approved");
  // An agent nobody selected is still refused for the same scope.
  assert.equal((await appRequest(app.baseUrl, f, f.otherAgent.name, ["agent:event:write"])).status, 404);
});

test("on a selected installation the agent's own login waits for a person, whose approval selects it", async ({ app }) => {
  const f = await seedInstalledApp({ agentAccess: "selected" });
  const login = await requestAgentAccess({
    clientId: f.client.id, serverSlug: f.server.slug, agentName: f.creatorAgent.name, scopes: ["agent:notification:write"], initiatedByAgent: true,
  });
  assert.equal(login.grantStatus, "pending");
  const creatorApi = api(app.baseUrl, await tokenForHuman(f.creator.email), f.server.id);
  const approve = await creatorApi.post(`/integrations/requests/${login.request.id}/approve`, { remember: true });
  assert.equal(approve.status, 200, await approve.clone().text());
  assert.equal(await isOn(f, f.creatorAgent.id), true);
  const again = await requestAgentAccess({
    clientId: f.client.id, serverSlug: f.server.slug, agentName: f.creatorAgent.name, scopes: ["agent:notification:write"], initiatedByAgent: true,
  });
  assert.equal(again.grantStatus, "reused");
});

test("Agent Audience JWT: no first-use grant for an agent not selected; issued once it is on", async ({ app }) => {
  const f = await seedInstalledApp({ agentAccess: "selected" });
  await assert.rejects(
    issueAgentAudienceJwt({ serverId: f.server.id, agentId: f.creatorAgent.id, service: f.client.clientId }),
    (err: unknown) => err instanceof AgentAudienceJwtError && err.reason === "agent_not_selected",
  );
  assert.equal((await activeGrants(f.creatorAgent.id, f.client.id)).length, 0);
  const ownerApi = api(app.baseUrl, await tokenForHuman(f.owner.email), f.server.id);
  assert.equal((await ownerApi.put(`/integrations/agents/${f.creatorAgent.id}/apps/${f.client.id}`, { enabled: true })).status, 200);
  const issued = await issueAgentAudienceJwt({ serverId: f.server.id, agentId: f.creatorAgent.id, service: f.client.clientId });
  assert.equal(issued.token_type, "Bearer");

  // Open to all: the first-use grant is made as before.
  await setInstallMode(f.install.id, "all");
  const forAll = await issueAgentAudienceJwt({ serverId: f.server.id, agentId: f.otherAgent.id, service: f.client.clientId });
  assert.equal(forAll.token_type, "Bearer");
});

test("who may switch: owner, admin and the agent's creator; not another member, nor the creator on someone else's agent", async ({ app }) => {
  const f = await seedInstalledApp({ agentAccess: "selected" });
  const path = (agentId: string) => `/integrations/agents/${agentId}/apps/${f.client.id}`;
  const memberApi = api(app.baseUrl, await tokenForHuman(f.member.email), f.server.id);
  const creatorApi = api(app.baseUrl, await tokenForHuman(f.creator.email), f.server.id);
  const adminApi = api(app.baseUrl, await tokenForHuman(f.admin.email), f.server.id);
  const ownerApi = api(app.baseUrl, await tokenForHuman(f.owner.email), f.server.id);
  assert.equal((await memberApi.put(path(f.creatorAgent.id), { enabled: true })).status, 403);
  assert.equal((await creatorApi.put(path(f.ownerAgent.id), { enabled: true })).status, 403);
  assert.equal((await creatorApi.put(path(f.creatorAgent.id), { enabled: "yes" })).status, 400);
  assert.equal((await creatorApi.put(path(f.creatorAgent.id), { enabled: true })).status, 200);
  assert.equal((await adminApi.put(path(f.ownerAgent.id), { enabled: true })).status, 200);
  assert.equal((await ownerApi.put(path(f.otherAgent.id), { enabled: true })).status, 200);
  assert.equal((await ownerApi.put(`/integrations/agents/${f.otherAgent.id}/apps/${randomUUID()}`, { enabled: true })).status, 404);

  const audits = await getDb().select().from(integrationAuditEvents).where(and(
    eq(integrationAuditEvents.clientId, f.client.id), eq(integrationAuditEvents.eventType, "agent.app_access_switched"),
  ));
  assert.equal(audits.length, 3);
  const byCreator = audits.find((row) => row.actorId === f.creator.id)!;
  assert.deepEqual(
    { agentId: byCreator.metadata.agentId, actingAs: byCreator.metadata.actingAs, before: byCreator.metadata.before, after: byCreator.metadata.after },
    { agentId: f.creatorAgent.id, actingAs: "creator", before: false, after: true },
  );
  assert.equal(audits.find((row) => row.actorId === f.admin.id)!.metadata.actingAs, "admin");
});

test("an owner/admin's off is not reopened by the agent's creator; the creator's own off is", async ({ app }) => {
  const f = await seedInstalledApp({ agentAccess: "selected" });
  const path = `/integrations/agents/${f.creatorAgent.id}/apps/${f.client.id}`;
  const creatorApi = api(app.baseUrl, await tokenForHuman(f.creator.email), f.server.id);
  const adminApi = api(app.baseUrl, await tokenForHuman(f.admin.email), f.server.id);

  // The creator's own off: they may turn it on again.
  assert.equal((await creatorApi.put(path, { enabled: true })).status, 200);
  const creatorOff = await creatorApi.put(path, { enabled: false });
  assert.equal(creatorOff.status, 200);
  assert.equal((await creatorOff.json() as { revokedGrantCount: number }).revokedGrantCount, 1);
  assert.equal((await blocksOf(f.client.id))[0]?.blockedByUserId, f.creator.id);
  assert.equal((await creatorApi.put(path, { enabled: true })).status, 200);

  // The admin's off: the creator is refused, by the switch and by approving the agent's own login.
  assert.equal((await adminApi.put(path, { enabled: false })).status, 200);
  assert.equal((await blocksOf(f.client.id))[0]?.blockedByUserId, f.admin.id);
  // A later off by the creator leaves the admin's block as it is.
  assert.equal((await creatorApi.put(path, { enabled: false })).status, 200);
  assert.equal((await blocksOf(f.client.id))[0]?.blockedByUserId, f.admin.id);
  const refused = await creatorApi.put(path, { enabled: true });
  assert.equal(refused.status, 403);
  assert.equal((await refused.json() as { code: string }).code, "agent_access_blocked_by_admin");
  const login = await requestAgentAccess({
    clientId: f.client.id, serverSlug: f.server.slug, agentName: f.creatorAgent.name, scopes: ["agent:notification:write"], initiatedByAgent: true,
  });
  assert.equal(login.grantStatus, "pending");
  const approve = await creatorApi.post(`/integrations/requests/${login.request.id}/approve`, { remember: true });
  assert.equal(approve.status, 403);
  assert.equal((await approve.json() as { code: string }).code, "agent_access_blocked_by_admin");
  assert.equal(await isOn(f, f.creatorAgent.id), false);
  // So is the on-behalf grant.
  const grant = await creatorApi.post(`/integrations/agents/${f.creatorAgent.id}/grants`, { clientId: f.client.id, scopes: ["agent:notification:write"] });
  assert.equal(grant.status, 403);

  // Once the admin is no longer one, the creator may reopen it.
  await getDb().execute(sql`update server_members set role = 'member' where server_id = ${f.server.id} and user_id = ${f.admin.id}`);
  assert.equal((await creatorApi.put(path, { enabled: true })).status, 200);
  assert.equal(await isOn(f, f.creatorAgent.id), true);
});

test("changing the range: the preview lists both sides, the PUT confirms them, and no block is written", async ({ app }) => {
  const f = await seedInstalledApp();
  const ownerApi = api(app.baseUrl, await tokenForHuman(f.owner.email), f.server.id);
  const memberApi = api(app.baseUrl, await tokenForHuman(f.member.email), f.server.id);
  const creatorApi = api(app.baseUrl, await tokenForHuman(f.creator.email), f.server.id);
  const rangePath = `/integrations/installs/${f.install.id}/agent-access`;
  // creatorAgent has a grant (the App asked while open to all); otherAgent was turned off.
  assert.equal((await appRequest(app.baseUrl, f, f.creatorAgent.name)).status, 200);
  assert.equal((await ownerApi.put(`/integrations/agents/${f.otherAgent.id}/apps/${f.client.id}`, { enabled: false })).status, 200);
  const blocksBefore = (await blocksOf(f.client.id)).map((row) => row.agentId);

  assert.equal((await memberApi.get(`${rangePath}?mode=selected`)).status, 403);
  assert.equal((await creatorApi.put(rangePath, { mode: "selected", expected: { turningOff: [], stayingOn: [] } })).status, 403);
  assert.equal((await ownerApi.get(`${rangePath}?mode=some`)).status, 400);

  const preview = await (await ownerApi.get(`${rangePath}?mode=selected`)).json() as Record<string, unknown>;
  assert.deepEqual(preview, {
    installationId: f.install.id, clientId: f.client.id, currentMode: "all", mode: "selected",
    turningOff: [f.ownerAgent.id], stayingOn: [f.creatorAgent.id], turningOn: [], stayingOff: [f.otherAgent.id],
  });
  // Missing or stale sets refuse; the 409 carries the fresh preview.
  assert.equal((await ownerApi.put(rangePath, { mode: "selected" })).status, 400);
  const stale = await ownerApi.put(rangePath, { mode: "selected", expected: { turningOff: [], stayingOn: [f.creatorAgent.id] } });
  assert.equal(stale.status, 409);
  const staleBody = await stale.json() as { code: string; preview: { turningOff: string[] } };
  assert.equal(staleBody.code, "agent_access_changed");
  assert.deepEqual(staleBody.preview.turningOff, [f.ownerAgent.id]);
  const changed = await ownerApi.put(rangePath, { mode: "selected", expected: { turningOff: [f.ownerAgent.id], stayingOn: [f.creatorAgent.id] } });
  assert.equal(changed.status, 200, await changed.clone().text());
  assert.equal((await changed.json() as { changed: boolean }).changed, true);
  assert.deepEqual((await blocksOf(f.client.id)).map((row) => row.agentId), blocksBefore, "switching writes no block");
  assert.deepEqual((await oauthAppAgentAccess(f.server.id, [f.client.id])).get(f.client.id)!.agentIds, [f.creatorAgent.id]);

  // Back to all: widening is confirmed too; the agent a person turned off stays off.
  const back = await (await ownerApi.get(`${rangePath}?mode=all`)).json() as { turningOn: string[]; stayingOff: string[]; turningOff: string[] };
  assert.deepEqual({ turningOn: back.turningOn, stayingOff: back.stayingOff, turningOff: back.turningOff }, {
    turningOn: [f.ownerAgent.id], stayingOff: [f.otherAgent.id], turningOff: [],
  });
  assert.equal((await ownerApi.put(rangePath, { mode: "all", expected: { turningOn: [], stayingOff: [f.otherAgent.id] } })).status, 409);
  assert.equal((await ownerApi.put(rangePath, { mode: "all", expected: { turningOn: [f.ownerAgent.id], stayingOff: [f.otherAgent.id] } })).status, 200);
  assert.deepEqual((await blocksOf(f.client.id)).map((row) => row.agentId), blocksBefore);
  const [row] = await getDb().select().from(oauthClientInstalls).where(eq(oauthClientInstalls.id, f.install.id));
  assert.equal(row!.agentAccess, "all");

  const audits = await getDb().select().from(integrationAuditEvents).where(and(
    eq(integrationAuditEvents.clientId, f.client.id), eq(integrationAuditEvents.eventType, "installation.agent_access_changed"),
  ));
  assert.deepEqual(audits.map((audit) => [audit.metadata.before, audit.metadata.after]).sort(), [["all", "selected"], ["selected", "all"]]);
  assert.deepEqual(audits.find((audit) => audit.metadata.after === "selected")!.metadata.turnedOffAgentIds, [f.ownerAgent.id]);
});

test("the App's agent directory carries agent_access and each agent's app_access", async ({ app }) => {
  const f = await seedInstalledApp({ agentAccess: "selected", agentGroup: true });
  const ownerApi = api(app.baseUrl, await tokenForHuman(f.owner.email), f.server.id);
  assert.equal((await ownerApi.put(`/integrations/agents/${f.creatorAgent.id}/apps/${f.client.id}`, { enabled: true })).status, 200);
  const minted = await mintAppInstallationCredential({ clientId: f.client.id, installationId: f.install.id, requestedGroups: ["agent"] });
  assert.ok(minted);
  const read = async (path: string) => {
    const res = await fetch(`${app.baseUrl}/api/app-installation${path}`, { headers: { Authorization: `Bearer ${minted.token}` } });
    assert.equal(res.status, 200, await res.clone().text());
    return res.json();
  };
  const list = await read("/agents") as { agent_access: string; agents: Array<{ id: string; app_access: boolean }> };
  assert.equal(list.agent_access, "selected");
  const accessById = Object.fromEntries(list.agents.map((agent) => [agent.id, agent.app_access]));
  assert.deepEqual(accessById, { [f.creatorAgent.id]: true, [f.ownerAgent.id]: false, [f.otherAgent.id]: false });
  assert.equal((await read(`/agents/${f.creatorAgent.id}`) as { agent: { app_access: boolean } }).agent.app_access, true);
  assert.equal((await read(`/agents/${f.otherAgent.id}`) as { agent: { app_access: boolean } }).agent.app_access, false);

  await setInstallMode(f.install.id, "all");
  const forAll = await read("/agents") as { agent_access: string; agents: Array<{ app_access: boolean }> };
  assert.equal(forAll.agent_access, "all");
  assert.ok(forAll.agents.every((agent) => agent.app_access));
});

test("what an agent is listed: a selected installation only to agents that are on; login resolution still finds it", async ({ app }) => {
  const f = await seedInstalledApp({ agentAccess: "selected" });
  const listed = async (agentId?: string) => (await listAgentAvailableOAuthClients(f.server.id, { forAgentId: agentId }))
    .some((client) => client.id === f.client.id);
  assert.equal(await listed(), true, "the unfiltered list (login resolution) keeps it");
  assert.equal(await listed(f.creatorAgent.id), false);
  const ownerApi = api(app.baseUrl, await tokenForHuman(f.owner.email), f.server.id);
  assert.equal((await ownerApi.put(`/integrations/agents/${f.creatorAgent.id}/apps/${f.client.id}`, { enabled: true })).status, 200);
  assert.equal(await listed(f.creatorAgent.id), true);
  assert.equal(await listed(f.otherAgent.id), false);
  await setInstallMode(f.install.id, "all");
  assert.equal(await listed(f.otherAgent.id), true);
});

test("removing the agent's creator from the Server keeps the agent selected", async ({ app }) => {
  const f = await seedInstalledApp({ agentAccess: "selected" });
  const creatorApi = api(app.baseUrl, await tokenForHuman(f.creator.email), f.server.id);
  assert.equal((await creatorApi.put(`/integrations/agents/${f.creatorAgent.id}/apps/${f.client.id}`, { enabled: true })).status, 200);
  await removeMember(f.server.id, f.creator.id, { actorUserId: f.owner.id });
  assert.equal((await activeGrants(f.creatorAgent.id, f.client.id)).length, 1);
  assert.equal(await isOn(f, f.creatorAgent.id), true);
  assert.equal((await appRequest(app.baseUrl, f, f.creatorAgent.name)).status, 200);
});

test("uninstall deletes the App's blocks on that Server, so a reinstall starts with a clean selection", async ({ app: _app }) => {
  const f = await seedInstalledApp();
  await getDb().insert(oauthAgentAutoGrantBlocks).values({ agentId: f.otherAgent.id, clientId: f.client.id, serverId: f.server.id, blockedByUserId: f.owner.id });
  // Another Server's block for the same App stays.
  const elsewhere = await createServer("IAA Elsewhere", `iaa-else-${f.suffix}`, f.owner.id);
  const elsewhereAgent = await createAgent(elsewhere.id, `iaa-else-${f.suffix}`, { runtime: "claude", model: "sonnet", creatorType: "user", creatorId: f.owner.id });
  await getDb().insert(oauthAgentAutoGrantBlocks).values({ agentId: elsewhereAgent.id, clientId: f.client.id, serverId: elsewhere.id, blockedByUserId: f.owner.id });
  assert.ok(await uninstallMarketplaceOAuthClient({ serverId: f.server.id, clientId: f.client.id, revokedByUserId: f.owner.id }));
  assert.deepEqual((await blocksOf(f.client.id)).map((row) => row.agentId), [elsewhereAgent.id]);
});

test("install takes the App's suggested range unless the installer chose one", async ({ app: _app }) => {
  const f = await seedInstalledApp();
  const other = await createServer("IAA Second", `iaa-second-${f.suffix}`, f.owner.id);
  const third = await createServer("IAA Third", `iaa-third-${f.suffix}`, f.owner.id);
  await getDb().update(oauthClients).set({ agentAccessDefault: "selected" }).where(eq(oauthClients.id, f.client.id));
  const expected = await currentAppPermissions(f.client.id);
  assert.ok(await installMarketplaceOAuthClient({ serverId: other.id, clientId: f.client.id, installedByUserId: f.owner.id, expected }));
  assert.ok(await installMarketplaceOAuthClient({ serverId: third.id, clientId: f.client.id, installedByUserId: f.owner.id, expected, agentAccess: "all" }));
  const modeOn = async (serverId: string) => (await getDb().select({ agentAccess: oauthClientInstalls.agentAccess }).from(oauthClientInstalls)
    .where(and(eq(oauthClientInstalls.serverId, serverId), eq(oauthClientInstalls.clientId, f.client.id))))[0]?.agentAccess;
  assert.equal(await modeOn(other.id), "selected");
  assert.equal(await modeOn(third.id), "all");
  // The existing installation keeps its own.
  assert.equal(await modeOn(f.server.id), "all");
});

test("the App editor sets agentAccessDefault; only all or selected", async ({ app }) => {
  const owner = await seedUser("iaa-editor");
  const server = await createServer("IAA Editor", `iaa-editor-${randomUUID().slice(0, 8)}`, owner.id);
  const { client } = await createOAuthClient({ serverId: server.id, createdByUserId: owner.id, clientId: `iaa-ed-${randomUUID().slice(0, 8)}`, name: "IAA Editor App", allowedScopes: SCOPES });
  const ownerApi = api(app.baseUrl, await tokenForHuman(owner.email), server.id);
  assert.equal((await ownerApi.patch(`/integrations/clients/${client.id}`, { agentAccessDefault: "some" })).status, 400);
  const saved = await ownerApi.patch(`/integrations/clients/${client.id}`, { agentAccessDefault: "selected" });
  assert.equal(saved.status, 200, await saved.clone().text());
  const [row] = await getDb().select({ agentAccessDefault: oauthClients.agentAccessDefault }).from(oauthClients).where(eq(oauthClients.id, client.id));
  assert.equal(row!.agentAccessDefault, "selected");
  const [audit] = await getDb().select().from(integrationAuditEvents).where(and(
    eq(integrationAuditEvents.clientId, client.id), eq(integrationAuditEvents.eventType, "app.updated"),
  ));
  assert.deepEqual(audit!.diff?.agentAccessDefault, { before: "all", after: "selected" });
});

test("the database refuses any range but all or selected", async ({ app: _app }) => {
  const f = await seedInstalledApp();
  const violates = (constraint: string) => (err: unknown) =>
    String((err as { cause?: { message?: string } }).cause?.message ?? err).includes(constraint);
  await assert.rejects(getDb().execute(sql`update oauth_client_installs set agent_access = 'some' where id = ${f.install.id}`), violates("oauth_client_installs_agent_access_valid"));
  await assert.rejects(getDb().execute(sql`update oauth_clients set agent_access_default = 'none' where id = ${f.client.id}`), violates("oauth_clients_agent_access_default_valid"));
});

test("every way a person turns an agent on or off is audited: approve, on-behalf grant and revoke too", async ({ app }) => {
  const f = await seedInstalledApp({ agentAccess: "selected" });
  const creatorApi = api(app.baseUrl, await tokenForHuman(f.creator.email), f.server.id);
  const adminApi = api(app.baseUrl, await tokenForHuman(f.admin.email), f.server.id);

  // Approve (remembered), as the creator.
  const login = await requestAgentAccess({
    clientId: f.client.id, serverSlug: f.server.slug, agentName: f.creatorAgent.name, scopes: ["agent:notification:write"], initiatedByAgent: true,
  });
  assert.equal((await creatorApi.post(`/integrations/requests/${login.request.id}/approve`, { remember: true })).status, 200);
  // Revoke, as an admin.
  const [grant] = await activeGrants(f.creatorAgent.id, f.client.id);
  assert.equal((await adminApi.post(`/integrations/grants/${grant!.id}/revoke`)).status, 200);
  // On-behalf grant, as an admin.
  const granted = await adminApi.post(`/integrations/agents/${f.ownerAgent.id}/grants`, { clientId: f.client.id, scopes: ["agent:notification:write"] });
  assert.equal(granted.status, 201, await granted.clone().text());

  const audits = await getDb().select().from(integrationAuditEvents).where(and(
    eq(integrationAuditEvents.clientId, f.client.id), eq(integrationAuditEvents.eventType, "agent.app_access_switched"),
  )).orderBy(integrationAuditEvents.createdAt);
  const view = audits.map((row) => ({
    actorId: row.actorId,
    agentId: row.metadata.agentId,
    via: row.metadata.via,
    actingAs: row.metadata.actingAs,
    before: row.metadata.before,
    after: row.metadata.after,
    agentAccess: row.metadata.agentAccess,
  }));
  assert.deepEqual(view, [
    { actorId: f.creator.id, agentId: f.creatorAgent.id, via: "approve", actingAs: "creator", before: false, after: true, agentAccess: "selected" },
    { actorId: f.admin.id, agentId: f.creatorAgent.id, via: "revoke", actingAs: "admin", before: true, after: false, agentAccess: "selected" },
    { actorId: f.admin.id, agentId: f.ownerAgent.id, via: "grant", actingAs: "admin", before: false, after: true, agentAccess: "selected" },
  ]);
});

test("on a selected installation, approving an agent that is off without remember still turns it on, audited", async ({ app }) => {
  const f = await seedInstalledApp({ agentAccess: "selected" });
  const creatorApi = api(app.baseUrl, await tokenForHuman(f.creator.email), f.server.id);
  const login = await requestAgentAccess({
    clientId: f.client.id, serverSlug: f.server.slug, agentName: f.creatorAgent.name, scopes: ["agent:notification:write"], initiatedByAgent: true,
  });
  assert.equal(login.grantStatus, "pending");
  // The route's remember defaults to false: "allow once" for an agent that is off.
  const approve = await creatorApi.post(`/integrations/requests/${login.request.id}/approve`, {});
  assert.equal(approve.status, 200, await approve.clone().text());
  const approved = await approve.json() as { request: { remember: boolean }; grantId: string | null };
  const [grant] = await activeGrants(f.creatorAgent.id, f.client.id);
  assert.ok(grant, "the approval made a grant");
  assert.equal(approved.grantId, grant.id);
  assert.equal(approved.request.remember, true);
  assert.equal(await isOn(f, f.creatorAgent.id), true);
  const audits = await getDb().select().from(integrationAuditEvents).where(and(
    eq(integrationAuditEvents.clientId, f.client.id), eq(integrationAuditEvents.eventType, "agent.app_access_switched"),
  ));
  assert.deepEqual(audits.map((row) => ({
    actorId: row.actorId, agentId: row.metadata.agentId, via: row.metadata.via, actingAs: row.metadata.actingAs,
    before: row.metadata.before, after: row.metadata.after, grantId: row.metadata.grantId,
  })), [{ actorId: f.creator.id, agentId: f.creatorAgent.id, via: "approve", actingAs: "creator", before: false, after: true, grantId: grant.id }]);
  // The token it exchanges for is the grant's, so turning the agent off ends it.
  const exchanged = await exchangeAccessRequest({ clientId: f.client.id, requestId: login.request.id, resource: getAgentInboundOAuthResource(f.server.id) });
  assert.equal(exchanged.token.grantId, grant.id);

  // An agent already on, and any agent on an installation open to all: a one-time approval stays one-time, no switch.
  await setInstallMode(f.install.id, "all");
  const [once] = await getDb().insert(oauthAccessRequests).values({
    serverId: f.server.id, agentId: f.otherAgent.id, clientId: f.client.id, principalType: "agent", scopes: ["agent:notification:write"], status: "pending",
  }).returning();
  const adminApi = api(app.baseUrl, await tokenForHuman(f.admin.email), f.server.id);
  const onceApproved = await adminApi.post(`/integrations/requests/${once!.id}/approve`, { remember: false });
  assert.equal(onceApproved.status, 200, await onceApproved.clone().text());
  assert.equal((await onceApproved.json() as { request: { remember: boolean } }).request.remember, false);
  assert.equal((await activeGrants(f.otherAgent.id, f.client.id)).length, 0);
  assert.equal((await getDb().select().from(integrationAuditEvents).where(and(
    eq(integrationAuditEvents.clientId, f.client.id), eq(integrationAuditEvents.eventType, "agent.app_access_switched"),
  ))).length, 1);
});

test("narrowing to selected ends a turning-off agent's one-time token and unredeemed approved code", async ({ app }) => {
  const f = await seedInstalledApp();
  const db = getDb();
  const ownerApi = api(app.baseUrl, await tokenForHuman(f.owner.email), f.server.id);
  // ownerAgent: on (open to all) with no grant, logged in once; another approval not redeemed yet; one still pending.
  const approvedRequest = (remember = false) => db.insert(oauthAccessRequests).values({
    serverId: f.server.id, agentId: f.ownerAgent.id, clientId: f.client.id, principalType: "agent", scopes: ["agent:notification:write"],
    status: "approved", remember, resolvedAt: new Date(), resolvedByUserId: f.owner.id,
  }).returning().then((rows) => rows[0]!);
  const redeemed = await approvedRequest();
  const exchanged = await exchangeAccessRequest({ clientId: f.client.id, requestId: redeemed.id, resource: getAgentInboundOAuthResource(f.server.id) });
  assert.equal(exchanged.token.grantId, null, "a one-time approval's token has no grant");
  const unredeemed = await approvedRequest();
  const [pending] = await db.insert(oauthAccessRequests).values({
    serverId: f.server.id, agentId: f.ownerAgent.id, clientId: f.client.id, principalType: "agent", scopes: ["agent:notification:write"], status: "pending",
  }).returning();
  // creatorAgent stays on with its grant; its token is untouched.
  const ownerOn = await ownerApi.put(`/integrations/agents/${f.creatorAgent.id}/apps/${f.client.id}`, { enabled: true });
  assert.equal(ownerOn.status, 200);
  const creatorRequest = await db.insert(oauthAccessRequests).values({
    serverId: f.server.id, agentId: f.creatorAgent.id, clientId: f.client.id, principalType: "agent", scopes: ["agent:notification:write"],
    status: "approved", remember: true, resolvedAt: new Date(), resolvedByUserId: f.owner.id,
  }).returning().then((rows) => rows[0]!);
  const creatorToken = await exchangeAccessRequest({ clientId: f.client.id, requestId: creatorRequest.id, resource: getAgentInboundOAuthResource(f.server.id) });

  const rangePath = `/integrations/installs/${f.install.id}/agent-access`;
  const preview = await (await ownerApi.get(`${rangePath}?mode=selected`)).json() as { turningOff: string[]; stayingOn: string[] };
  assert.deepEqual([...preview.turningOff].sort(), [f.ownerAgent.id, f.otherAgent.id].sort());
  const changed = await ownerApi.put(rangePath, { mode: "selected", expected: { turningOff: preview.turningOff, stayingOn: preview.stayingOn } });
  assert.equal(changed.status, 200, await changed.clone().text());

  const tokenOf = async (id: string) => (await db.select({ revokedAt: oauthAccessTokens.revokedAt }).from(oauthAccessTokens).where(eq(oauthAccessTokens.id, id)))[0]!;
  assert.ok((await tokenOf(exchanged.token.id)).revokedAt, "the one-time token is revoked");
  assert.equal((await tokenOf(creatorToken.token.id)).revokedAt, null, "an agent staying on keeps its token");
  const statusOf = async (id: string) => (await db.select({ status: oauthAccessRequests.status }).from(oauthAccessRequests).where(eq(oauthAccessRequests.id, id)))[0]!.status;
  assert.equal(await statusOf(unredeemed.id), "denied");
  await assert.rejects(exchangeAccessRequest({ clientId: f.client.id, requestId: unredeemed.id, resource: getAgentInboundOAuthResource(f.server.id) }), /access_denied/);
  assert.equal(await statusOf(pending!.id), "pending", "a pending request stays for a person to approve (which turns the agent on)");
  assert.equal(await isOn(f, f.ownerAgent.id), false);
  assert.equal(await isOn(f, f.creatorAgent.id), true);
});

test("the Marketplace rows carry the App's suggested range for the install confirmation", async ({ app }) => {
  const f = await seedInstalledApp();
  const elsewhere = await seedUser("iaa-browser");
  const browsing = await createServer("IAA Browsing", `iaa-browse-${f.suffix}`, elsewhere.id);
  const browserApi = api(app.baseUrl, await tokenForHuman(elsewhere.email), browsing.id);
  const rowOf = async () => {
    const res = await browserApi.get("/integrations/marketplace");
    assert.equal(res.status, 200);
    return (await res.json() as Array<{ id: string; agentAccessDefault?: string }>).find((row) => row.id === f.client.id);
  };
  assert.equal((await rowOf())?.agentAccessDefault, "all");
  await getDb().update(oauthClients).set({ agentAccessDefault: "selected" }).where(eq(oauthClients.id, f.client.id));
  assert.equal((await rowOf())?.agentAccessDefault, "selected");
});


test("a range change or an off committed between an App's request and its grant: no grant is made without a person", async ({ app }) => {
  const f = await seedInstalledApp();
  // Switched to selected after the request read `all`: refused, no grant, no pending request.
  __setBeforeAgentAutoGrantForTests(async () => { await setInstallMode(f.install.id, "selected"); });
  try {
    const raced = await appRequest(app.baseUrl, f, f.creatorAgent.name);
    assert.equal(raced.status, 404, await raced.clone().text());
  } finally {
    __setBeforeAgentAutoGrantForTests(null);
  }
  assert.equal((await activeGrants(f.creatorAgent.id, f.client.id)).length, 0);
  assert.equal(await pendingCount(f.creatorAgent.id, f.client.id), 0);

  // Turned off (a block, no grant) after the request read no block: it waits for a person instead.
  await setInstallMode(f.install.id, "all");
  const ownerApi = api(app.baseUrl, await tokenForHuman(f.owner.email), f.server.id);
  __setBeforeAgentAutoGrantForTests(async () => {
    assert.equal((await ownerApi.put(`/integrations/agents/${f.otherAgent.id}/apps/${f.client.id}`, { enabled: false })).status, 200);
  });
  try {
    const raced = await appRequest(app.baseUrl, f, f.otherAgent.name);
    assert.equal((await raced.json() as { status: string }).status, "pending");
  } finally {
    __setBeforeAgentAutoGrantForTests(null);
  }
  assert.equal((await activeGrants(f.otherAgent.id, f.client.id)).length, 0, "never a block and an active grant together");
  assert.equal(await isOn(f, f.otherAgent.id), false);
});

test("turning an agent off denies its requests nobody exchanged yet", async ({ app }) => {
  const f = await seedInstalledApp();
  const approved = await (await appRequest(app.baseUrl, f, f.creatorAgent.name)).json() as { status: string; requestId: string };
  assert.equal(approved.status, "approved");
  const ownerApi = api(app.baseUrl, await tokenForHuman(f.owner.email), f.server.id);
  assert.equal((await ownerApi.put(`/integrations/agents/${f.creatorAgent.id}/apps/${f.client.id}`, { enabled: false })).status, 200);
  const [request] = await getDb().select({ status: oauthAccessRequests.status }).from(oauthAccessRequests).where(eq(oauthAccessRequests.id, approved.requestId));
  assert.equal(request!.status, "denied");
});

test("approving an agent's login from its card selects it and is audited as a switch", async ({ app }) => {
  const f = await seedInstalledApp({ agentAccess: "selected" });
  const channel = await createChannel(f.server.id, `iaa-cards-${f.suffix}`, undefined, "channel");
  await addHuman(channel.id, f.owner.id);
  await addAgent(channel.id, f.creatorAgent.id);
  const login = await requestAgentAccess({
    clientId: f.client.id, serverSlug: f.server.slug, agentName: f.creatorAgent.name, scopes: ["agent:notification:write"], initiatedByAgent: true,
  });
  const card = await prepareActionCard({
    serverId: f.server.id, requesterAgentId: f.creatorAgent.id, targetChannelId: channel.id,
    action: {
      type: "integration:approve_agent_login", requestId: login.request.id, agentId: f.creatorAgent.id, agentName: f.creatorAgent.name,
      clientId: f.client.id, clientKey: f.client.clientId, clientName: f.client.name, scopes: ["agent:notification:write"],
    },
  });
  const ownerApi = api(app.baseUrl, await tokenForHuman(f.owner.email), f.server.id);
  const executed = await ownerApi.post(`/actions/${card.messageId}/execute`, { expectedState: "prepared" });
  assert.equal(executed.status, 200, await executed.clone().text());
  assert.equal(await isOn(f, f.creatorAgent.id), true);
  const [audit] = await getDb().select().from(integrationAuditEvents).where(and(
    eq(integrationAuditEvents.clientId, f.client.id), eq(integrationAuditEvents.eventType, "agent.app_access_switched"),
  ));
  assert.deepEqual(
    { actorId: audit!.actorId, via: audit!.metadata.via, actingAs: audit!.metadata.actingAs, before: audit!.metadata.before, after: audit!.metadata.after },
    { actorId: f.owner.id, via: "action_card", actingAs: "admin", before: false, after: true },
  );
});

test("the agent-facing App list's SQL and rangeReachesAgent agree on every range and grant", async ({ app }) => {
  const f = await seedInstalledApp();
  const ownerApi = api(app.baseUrl, await tokenForHuman(f.owner.email), f.server.id);
  // creatorAgent has an active grant; otherAgent has none.
  assert.equal((await ownerApi.put(`/integrations/agents/${f.creatorAgent.id}/apps/${f.client.id}`, { enabled: true })).status, 200);
  const local = await createOAuthClient({ serverId: f.server.id, createdByUserId: f.owner.id, clientId: `iaa-local-${f.suffix}`, name: "IAA Local", allowedScopes: SCOPES });
  for (const mode of ["all", "selected"] as const) {
    await setInstallMode(f.install.id, mode);
    for (const [agentId, hasGrant] of [[f.creatorAgent.id, true], [f.otherAgent.id, false]] as const) {
      const listed = await listAgentAvailableOAuthClients(f.server.id, { forAgentId: agentId });
      const third = installationAgentAccessMode({ appType: "third_party_global", installId: f.install.id, agentAccess: mode });
      assert.equal(listed.some((client) => client.id === f.client.id), rangeReachesAgent(third, hasGrant), `${mode} ${hasGrant}`);
      // A server_local App has no range, whatever the mode reads.
      const ownServer = installationAgentAccessMode({ appType: "server_local", installId: null, agentAccess: mode });
      assert.equal(listed.some((client) => client.id === local.client.id), rangeReachesAgent(ownServer, false), `server_local ${mode}`);
    }
  }
});
