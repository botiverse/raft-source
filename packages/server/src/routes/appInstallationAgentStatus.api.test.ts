import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { and, eq } from "drizzle-orm";
import { createApiTest } from "../test/integration/apiTest";
import {
  agents,
  oauthAccessTokens,
  oauthAppPermissionRevisions,
  oauthClientInstalls,
  oauthClients,
  oauthGrants,
  serverAgentMembers,
  serverMembers,
  users,
} from "../db/schema";
import {
  createManagedAppBot,
  disableManagedAppBot,
  uninstallManagedAppBot,
} from "../services/appBotIdentityService";
import { createAgent, deleteAgent } from "../services/agentService";
import { issueAgentAudienceJwt } from "../services/agentAudienceJwtService";
import { mintAppInstallationCredential } from "../services/appInstallationCredentialService";
import {
  createOAuthClient,
  grantAgentAccessOnBehalf,
  revokeGrant,
} from "../services/oauthService";
import { removeMember } from "../services/serverService";

const test = createApiTest({ skipAuthRateLimit: true });

test("installation agent status reports witnessed liveness (including personal assistants and real App Bots) with uniform non-oracle misses", async ({ app, db, seed }) => {
  const owner = await seed.human();
  const assistantOwner = await seed.human();
  const retiredOwner = await seed.human();
  const driftedOwner = await seed.human();
  const server = await seed.server({ owner, members: [assistantOwner, retiredOwner, driftedOwner] });
  const foreignServer = await seed.server({ owner });
  const suffix = randomUUID().slice(0, 8);

  const client = await createOAuthClient({
    serverId: server.id,
    createdByUserId: owner.id,
    appType: "third_party_global",
    name: "Status fixture",
    clientId: `status-${suffix}`,
    allowedScopes: ["openid", "profile"],
  });
  const otherClient = await createOAuthClient({
    serverId: server.id,
    createdByUserId: owner.id,
    appType: "third_party_global",
    name: "Other app fixture",
    clientId: `other-status-${suffix}`,
    allowedScopes: ["openid", "profile"],
  });
  const botClient = await createOAuthClient({
    serverId: server.id,
    createdByUserId: owner.id,
    appType: "third_party_global",
    name: "Bot app fixture",
    clientId: `bot-status-${suffix}`,
    allowedScopes: ["openid", "profile"],
  });
  await db.update(oauthClients).set({ enableBot: true }).where(eq(oauthClients.id, botClient.client.id));

  const [revision] = await db.insert(oauthAppPermissionRevisions).values({
    clientId: client.client.id,
    revision: 1,
    requestedGroups: ["server", "agent"],
    requestedEvents: [],
    state: "active",
    createdByType: "human",
    createdById: owner.id,
  }).returning();
  await db.update(oauthClients).set({
    outboundRequestRevision: 1,
    outboundCurrentRevisionId: revision!.id,
    outboundCurrentGroups: ["server", "agent"],
    outboundCurrentEvents: [],
  }).where(eq(oauthClients.id, client.client.id));

  const [install] = await db.insert(oauthClientInstalls).values({
    serverId: server.id,
    clientId: client.client.id,
    installedByUserId: owner.id,
    approvedRequestRevisionId: revision!.id,
    approvedGroups: ["server", "agent"],
    approvedScopes: ["openid", "profile"],
    grantRevision: 1,
  }).returning();
  await db.insert(oauthClientInstalls).values({
    serverId: foreignServer.id,
    clientId: client.client.id,
    installedByUserId: owner.id,
    approvedRequestRevisionId: revision!.id,
    approvedGroups: ["server", "agent"],
    approvedScopes: ["openid", "profile"],
    grantRevision: 1,
  });
  await db.insert(oauthClientInstalls).values({
    serverId: server.id,
    clientId: otherClient.client.id,
    installedByUserId: owner.id,
    approvedScopes: ["openid", "profile"],
  });
  const [botInstall] = await db.insert(oauthClientInstalls).values({
    serverId: server.id,
    clientId: botClient.client.id,
    installedByUserId: owner.id,
    approvedScopes: ["openid", "profile"],
    botGrant: "granted",
  }).returning();

  const mint = async (groups: string[]) => {
    const minted = await mintAppInstallationCredential({
      clientId: client.client.id,
      installationId: install!.id,
      requestedGroups: groups,
    });
    assert.ok(minted);
    return minted.token;
  };
  const agentToken = await mint(["agent"]);
  const serverOnlyToken = await mint(["server"]);

  const readRaw = async (agentId: string, token = agentToken, method: "GET" | "HEAD" = "GET") => {
    const res = await fetch(`${app.baseUrl}/api/app-installation/agents/${agentId}/status`, {
      method,
      headers: { Authorization: `Bearer ${token}` },
    });
    return {
      status: res.status,
      raw: await res.text(),
      cache: res.headers.get("cache-control"),
    };
  };
  const activeFalse = { status: 200, raw: '{"active":false}', cache: "private, no-store" };
  const activeTrue = { status: 200, raw: '{"active":true}', cache: "private, no-store" };

  // Seed ordinary agents and personal assistants via createAgent (matching production server_agent_members).
  const jwtAgent = await createAgent(server.id, `jwt-${suffix}`, { creatorType: "user", creatorId: owner.id });
  const tokenAgent = await createAgent(server.id, `tok-${suffix}`, { creatorType: "user", creatorId: owner.id });
  const onBehalfAgent = await createAgent(server.id, `ob-${suffix}`, { creatorType: "user", creatorId: owner.id });
  const neverAgent = await createAgent(server.id, `never-${suffix}`, { creatorType: "user", creatorId: owner.id });
  const otherAppAgent = await createAgent(server.id, `other-${suffix}`, { creatorType: "user", creatorId: owner.id });
  const foreignAgent = await createAgent(foreignServer.id, `foreign-${suffix}`, { creatorType: "user", creatorId: owner.id });

  const assistant = await createAgent(server.id, `pa-${suffix}`, {
    creatorType: "user",
    creatorId: assistantOwner.id,
    kind: "personal_assistant",
  });
  await db.update(agents).set({ assistantOwnerUserId: assistantOwner.id }).where(eq(agents.id, assistant.id));

  const unloggedAssistant = await createAgent(server.id, `pa-unlogged-${suffix}`, {
    creatorType: "user",
    creatorId: retiredOwner.id,
    kind: "personal_assistant",
  });
  await db.update(agents).set({ assistantOwnerUserId: retiredOwner.id }).where(eq(agents.id, unloggedAssistant.id));

  const driftedAssistant = await createAgent(server.id, `pa-drift-${suffix}`, {
    creatorType: "user",
    creatorId: driftedOwner.id,
    kind: "personal_assistant",
  });
  await db.update(agents).set({ assistantOwnerUserId: driftedOwner.id }).where(eq(agents.id, driftedAssistant.id));

  // Real managed App Bot via createManagedAppBot: intentionally has NO server_agent_members row.
  const botView = await createManagedAppBot(db, { installId: botInstall!.id, serverId: server.id });
  const botMemberships = await db.select().from(serverAgentMembers).where(eq(serverAgentMembers.agentId, botView.agentId));
  assert.equal(botMemberships.length, 0, "fixture: real App Bots carry no server_agent_members row");

  // Other-app and foreign-server logins must never witness access for THIS installation.
  await issueAgentAudienceJwt({ serverId: server.id, agentId: otherAppAgent.id, service: otherClient.client.clientId });
  await issueAgentAudienceJwt({ serverId: foreignServer.id, agentId: foreignAgent.id, service: client.client.clientId });

  // Every miss returns the exact same byte-identical response and headers.
  assert.deepEqual(await readRaw(neverAgent.id), activeFalse, "ordinary agent that never signed in");
  assert.deepEqual(await readRaw(otherAppAgent.id), activeFalse, "agent signed in to another App");
  assert.deepEqual(await readRaw(foreignAgent.id), activeFalse, "agent signed in to this App on another Server");
  assert.deepEqual(await readRaw(assistant.id), activeFalse, "personal assistant before signing in");
  assert.deepEqual(await readRaw(unloggedAssistant.id), activeFalse, "unlogged personal assistant");
  assert.deepEqual(await readRaw(botView.agentId), activeFalse, "App Bot without login to this App");
  assert.deepEqual(await readRaw(randomUUID()), activeFalse, "unknown UUID");
  assert.deepEqual(await readRaw("not-a-uuid"), activeFalse, "malformed non-UUID");
  assert.deepEqual(await readRaw("foo%2Fbar"), activeFalse, "URL-encoded slash non-UUID");
  assert.deepEqual(await readRaw(`${jwtAgent.id}%20`), activeFalse, "URL-encoded trailing space non-UUID");

  // Auth & scope errors keep 401/403 and private, no-store.
  const noGroup = await readRaw(jwtAgent.id, serverOnlyToken);
  assert.equal(noGroup.status, 403);
  assert.equal(noGroup.cache, "private, no-store");
  const badToken = await readRaw(jwtAgent.id, "raft_installation_invalid");
  assert.equal(badToken.status, 401);
  assert.equal(badToken.cache, "private, no-store");

  // 1. Ordinary agent via Agent Audience JWT (creates oauth_grants with grantSource="agent_login").
  await issueAgentAudienceJwt({ serverId: server.id, agentId: jwtAgent.id, service: client.client.clientId });
  assert.deepEqual(await readRaw(jwtAgent.id), activeTrue);
  assert.deepEqual(await readRaw(jwtAgent.id.toUpperCase()), activeTrue, "UUID casing is accepted");
  assert.deepEqual(await readRaw(jwtAgent.id, agentToken, "HEAD"), { status: 200, raw: "", cache: "private, no-store" }, "HEAD returns 200 empty body with private, no-store");
  // Temporarily stopped/offline agents are still live (must not trigger SSH key revocation).
  await db.update(agents).set({ status: "stopped" }).where(eq(agents.id, jwtAgent.id));
  assert.deepEqual(await readRaw(jwtAgent.id), activeTrue, "stopped agent remains active");
  await db.update(agents).set({ status: "inactive" }).where(eq(agents.id, jwtAgent.id));
  assert.deepEqual(await readRaw(jwtAgent.id), activeTrue, "inactive agent remains active");

  // 2. Ordinary agent via expired unrevoked OAuth access token (one-time, grantId=null).
  const past = new Date("2020-01-01T00:00:00Z");
  await db.insert(oauthAccessTokens).values({
    serverId: server.id,
    principalType: "agent",
    agentId: tokenAgent.id,
    clientId: client.client.id,
    tokenHash: randomUUID(),
    scopes: ["openid"],
    createdAt: past,
    expiresAt: past,
  });
  assert.deepEqual(await readRaw(tokenAgent.id), activeTrue, "expired unrevoked token still witnesses login");

  // Revocation regression: an earlier one-time (grant_id IS NULL) token must NOT survive a later revokeGrant.
  const laterGrant = await grantAgentAccessOnBehalf({
    serverId: server.id,
    agentId: tokenAgent.id,
    clientId: client.client.id,
    scopes: ["openid"],
    grantedByUserId: owner.id,
    actingAs: "admin",
  });
  await revokeGrant({ serverId: server.id, grantId: laterGrant.grantId, revokedByUserId: owner.id, actingAs: "admin" });
  assert.deepEqual(await readRaw(tokenAgent.id), activeFalse, "revokeGrant clears witness even when an older one-time (grant_id IS NULL) token existed");

  // A fresh one-time approval issued strictly AFTER the revocation block re-establishes witness.
  const afterRevoke = new Date(Date.now() + 5_000);
  await db.insert(oauthAccessTokens).values({
    serverId: server.id,
    principalType: "agent",
    agentId: tokenAgent.id,
    clientId: client.client.id,
    tokenHash: randomUUID(),
    scopes: ["openid"],
    createdAt: afterRevoke,
    expiresAt: afterRevoke,
  });
  assert.deepEqual(await readRaw(tokenAgent.id), activeTrue, "fresh one-time token issued after revocation block restores witness");
  await db.update(oauthAccessTokens)
    .set({ revokedAt: new Date() })
    .where(and(eq(oauthAccessTokens.agentId, tokenAgent.id), eq(oauthAccessTokens.clientId, client.client.id)));
  assert.deepEqual(await readRaw(tokenAgent.id), activeFalse, "explicitly revoked token clears witness");

  // 3. grant_source="person" (grantAgentAccessOnBehalf) witnesses access until revoked.
  const personGrant = await grantAgentAccessOnBehalf({
    serverId: server.id,
    agentId: onBehalfAgent.id,
    clientId: client.client.id,
    scopes: ["openid", "profile"],
    grantedByUserId: owner.id,
    actingAs: "admin",
  });
  assert.deepEqual(await readRaw(onBehalfAgent.id), activeTrue, "person-granted standing access reports active: true");
  await revokeGrant({ serverId: server.id, grantId: personGrant.grantId, revokedByUserId: owner.id, actingAs: "admin" });
  assert.deepEqual(await readRaw(onBehalfAgent.id), activeFalse, "revoking person grant reports active: false");

  // 4. Personal assistant: excluded from /agents directory, yet active: true here once signed in.
  await issueAgentAudienceJwt({ serverId: server.id, agentId: assistant.id, service: client.client.clientId });
  const dirRes = await fetch(`${app.baseUrl}/api/app-installation/agents`, {
    headers: { Authorization: `Bearer ${agentToken}` },
  });
  assert.equal(dirRes.status, 200);
  const dirBody = await dirRes.json() as { agents: Array<{ id: string }> };
  assert.equal(dirBody.agents.some((a) => a.id === assistant.id), false, "personal assistant stays hidden from directory");
  assert.deepEqual(await readRaw(assistant.id), activeTrue, "signed-in personal assistant reports active: true");
  await db.update(agents).set({ assistantPausedAt: new Date() }).where(eq(agents.id, assistant.id));
  assert.deepEqual(await readRaw(assistant.id), activeTrue, "paused personal assistant remains active");
  await db.update(agents).set({ assistantPausedAt: null }).where(eq(agents.id, assistant.id));

  // Unlogged personal assistant still reports false even when its sibling logged in.
  assert.deepEqual(await readRaw(unloggedAssistant.id), activeFalse);

  // Personal assistant with retired owner returns active: false even if agent row wasn't soft-deleted yet.
  await db.insert(oauthAccessTokens).values({
    serverId: server.id,
    principalType: "agent",
    agentId: unloggedAssistant.id,
    clientId: client.client.id,
    tokenHash: randomUUID(),
    scopes: ["openid"],
    expiresAt: past,
  });
  assert.deepEqual(await readRaw(unloggedAssistant.id), activeTrue);
  await db.update(users).set({ retiredAt: new Date() }).where(eq(users.id, retiredOwner.id));
  assert.deepEqual(await readRaw(unloggedAssistant.id), activeFalse, "retired assistant owner marks assistant inactive");

  // Defense-in-depth: assistant whose owner lost server_members directly (without deleteAgent) reports active: false.
  await issueAgentAudienceJwt({ serverId: server.id, agentId: driftedAssistant.id, service: client.client.clientId });
  assert.deepEqual(await readRaw(driftedAssistant.id), activeTrue);
  await db.delete(serverMembers).where(and(
    eq(serverMembers.serverId, server.id),
    eq(serverMembers.userId, driftedOwner.id),
  ));
  assert.deepEqual(await readRaw(driftedAssistant.id), activeFalse, "assistant with departed owner server_members row reports active: false");

  // Removing the personal assistant's owner via removeMember archives/deletes the assistant -> active: false.
  await removeMember(server.id, assistantOwner.id);
  assert.deepEqual(await readRaw(assistant.id), activeFalse, "departed owner's assistant reports active: false");

  // 5. Explicit grant revocation via revokeGrant flips active: true -> false (even if a token linked to that grant existed).
  const [jwtGrant] = await db.select({ id: oauthGrants.id }).from(oauthGrants).where(and(
    eq(oauthGrants.serverId, server.id),
    eq(oauthGrants.agentId, jwtAgent.id),
    eq(oauthGrants.clientId, client.client.id),
  ));
  assert.ok(jwtGrant);
  await db.insert(oauthAccessTokens).values({
    serverId: server.id,
    principalType: "agent",
    agentId: jwtAgent.id,
    clientId: client.client.id,
    grantId: jwtGrant.id,
    tokenHash: randomUUID(),
    scopes: ["openid"],
    expiresAt: new Date(Date.now() + 3_600_000),
  });
  await revokeGrant({ serverId: server.id, grantId: jwtGrant.id, revokedByUserId: owner.id, actingAs: "admin" });
  assert.deepEqual(await readRaw(jwtAgent.id), activeFalse, "revoking agent grant clears witness");

  // 6. Real App Bot (no server_agent_members row): active while binding + bot install are active;
  // false when disabled, when bot install is suspended, or when uninstalled.
  await grantAgentAccessOnBehalf({
    serverId: server.id,
    agentId: botView.agentId,
    clientId: client.client.id,
    scopes: ["openid"],
    grantedByUserId: owner.id,
    actingAs: "admin",
  });
  assert.deepEqual(await readRaw(botView.agentId), activeTrue, "real active App Bot (without server_agent_members) reports active: true");
  await disableManagedAppBot(db, { installId: botInstall!.id });
  assert.deepEqual(await readRaw(botView.agentId), activeFalse, "disabled App Bot reports active: false");
  await createManagedAppBot(db, { installId: botInstall!.id, serverId: server.id });
  assert.deepEqual(await readRaw(botView.agentId), activeTrue, "re-activated App Bot reports active: true");
  await db.update(oauthClientInstalls).set({ status: "suspended" }).where(eq(oauthClientInstalls.id, botInstall!.id));
  assert.deepEqual(await readRaw(botView.agentId), activeFalse, "App Bot on suspended install reports active: false");
  await db.update(oauthClientInstalls).set({ status: "active" }).where(eq(oauthClientInstalls.id, botInstall!.id));
  assert.deepEqual(await readRaw(botView.agentId), activeTrue);
  await uninstallManagedAppBot(db, { installId: botInstall!.id });
  assert.deepEqual(await readRaw(botView.agentId), activeFalse, "uninstalled App Bot reports active: false");

  // 7. Deleting an ordinary agent -> active: false.
  await issueAgentAudienceJwt({ serverId: server.id, agentId: neverAgent.id, service: client.client.clientId });
  assert.deepEqual(await readRaw(neverAgent.id), activeTrue);
  await deleteAgent(neverAgent.id);
  assert.deepEqual(await readRaw(neverAgent.id), activeFalse, "deleted agent reports active: false");

  // 8. Missing server_agent_members row on ordinary agent -> active: false.
  const membershipAgent = await createAgent(server.id, `mem-${suffix}`, { creatorType: "user", creatorId: owner.id });
  await issueAgentAudienceJwt({ serverId: server.id, agentId: membershipAgent.id, service: client.client.clientId });
  assert.deepEqual(await readRaw(membershipAgent.id), activeTrue);
  await db.delete(serverAgentMembers).where(and(
    eq(serverAgentMembers.serverId, server.id),
    eq(serverAgentMembers.agentId, membershipAgent.id),
  ));
  assert.deepEqual(await readRaw(membershipAgent.id), activeFalse, "ordinary agent without server membership reports active: false");

  // 9. Calling App installation failures -> 401 (never disguised as active: false):
  // stale grantRevision, suspended installation, and uninstalled (deleted) installation.
  await db.update(oauthClientInstalls).set({ grantRevision: 2 }).where(eq(oauthClientInstalls.id, install!.id));
  const stale = await readRaw(membershipAgent.id);
  assert.equal(stale.status, 401, "stale grantRevision answers 401");
  assert.equal(stale.cache, "private, no-store");

  const freshToken = await mint(["agent"]);
  await db.update(oauthClientInstalls).set({ status: "suspended" }).where(eq(oauthClientInstalls.id, install!.id));
  const suspended = await readRaw(membershipAgent.id, freshToken);
  assert.equal(suspended.status, 401, "suspended installation answers 401");
  assert.equal(suspended.cache, "private, no-store");

  await db.delete(oauthClientInstalls).where(eq(oauthClientInstalls.id, install!.id));
  const uninstalled = await readRaw(membershipAgent.id, freshToken);
  assert.equal(uninstalled.status, 401, "uninstalled App answers 401");
  assert.equal(uninstalled.cache, "private, no-store");
});
