import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { afterEach, beforeAll, afterAll, beforeEach } from "vitest";
import { and, asc, eq, inArray, like } from "drizzle-orm";

import { getDb } from "../db/index";
import {
  actionCards,
  agents,
  channelAgents,
  featureFlags,
  integrationAuditEvents,
  managedMcpAppExclusions,
  managedMcpAssignments,
  managedMcpCredentials,
  managedMcpOAuthAttempts,
  managedMcpPersonalGrants,
  managedMcpServers,
  mcpAppTemplates,
  notificationOutbox,
  serverMembers,
  users,
} from "../db/schema";
import { createApiTest } from "../test/integration/apiTest";
import { fixturePasswordHash, tokenForHuman } from "../test/integration/credentials";
import { seedBoundGuest } from "../test/guestFixture";
import { addMember, createServer } from "../services/serverService";
import { createAgent } from "../services/agentService";
import { createChannel } from "../services/channelService";
import { ensureMcpConnectionCard } from "../services/managedMcpConnectionCardService";
import { mintAgentCredential } from "../services/agentCredentialService";
import { encryptManagedMcpSecret } from "../services/managedMcpCredentialService";
import { __setManagedMcpOAuthGatewayForTests } from "../services/managedMcpOAuthService";
import { setMcpConnectionAgents } from "../services/managedMcpAccountsService";
import { admittedMcpConnectionId, executeManagedMcpCall, getManagedMcpRuntimeSnapshot } from "../services/managedMcpService";
import { agentManagedMcpFingerprint } from "../services/agentConfigRevision";
import { listServerAuditEvents } from "../services/integrationAuditService";
import { appOffForAgentAllowsGive, classifyPersonalGrantTarget, type McpAccountInUseFacts } from "../services/managedMcpPersonalGrantRules";
import type { McpAgentOwnerFacts } from "../services/managedMcpConnectionOwnership";
import { MCP_ACCOUNT_MODEL_FEATURE_FLAG_KEY, MCP_PERSONAL_ACCOUNTS_FEATURE_FLAG_KEY } from "../services/featureFlagService";
import express from "express";
import type { AddressInfo } from "node:net";
import { dispatchOwnerRoute } from "../services/ownerRouteDispatch";
import { runInOwnerDispatch } from "../services/ownerDispatchContext";
import { managedMcpRouter } from "./managedMcp";

// RFC 087 PR 2: members' own MCP accounts. Who may switch "Members can connect their own account",
// start and finish a personal sign-in (re-checked at the callback), choose a Connection's agents
// (personal grants and moves, shared pins and the default), delete or revoke one, and what each role
// reads; the notices (Tenny's guard on O6) and the `mcp_connection.*` audit, which never carries the
// account label, the endpoint or a secret.
const test = createApiTest({ humanActivityMuteFlagDefaultEnabled: true });

const ENDPOINT = "https://docs-accounts.example.test/mcp";
const LABEL = "member-mailbox@corp.example";
const originalCredentialKey = process.env.SLOCK_MCP_CREDENTIAL_KEY;
beforeAll(() => {
  process.env.SLOCK_MCP_CREDENTIAL_KEY = Buffer.alloc(32, 11).toString("base64");
});
afterAll(() => {
  if (originalCredentialKey === undefined) delete process.env.SLOCK_MCP_CREDENTIAL_KEY;
  else process.env.SLOCK_MCP_CREDENTIAL_KEY = originalCredentialKey;
});
beforeEach(() => {
  __setManagedMcpOAuthGatewayForTests({
    start: async (_endpoint, provider) => {
      provider.redirectToAuthorization(new URL(`https://auth.example.test/authorize?state=${encodeURIComponent(await provider.state!())}`));
      return "REDIRECT";
    },
    complete: async (_endpoint, provider, code) => {
      await provider.saveTokens({ access_token: `access-for-${code}`, token_type: "Bearer" });
      // The real gateway reads it from a copy of the raw token answer (the SDK strips it from the tokens).
      return { workspaceName: LABEL };
    },
    listTools: async () => [{ name: "search", inputSchema: { type: "object" } }],
  });
});
afterEach(() => {
  __setManagedMcpOAuthGatewayForTests(null);
});

type Json = Record<string, any>;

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

async function setFlag(on: boolean): Promise<void> {
  await getDb().insert(featureFlags)
    .values({ key: MCP_PERSONAL_ACCOUNTS_FEATURE_FLAG_KEY, randomizationUnit: "server", salt: "test", defaultEnabled: on })
    .onConflictDoUpdate({ target: featureFlags.key, set: { defaultEnabled: on } });
}

const storage = (token: string) => encryptManagedMcpSecret({ redirectUrl: "https://raft.example.test/api/mcp/oauth/callback", tokens: { access_token: token, token_type: "Bearer" } });

/**
 * An owner, an admin, two members and a guest; an OAuth App every agent has (vouched) with two ready
 * shared Connections (Team: the default, added by the owner; Ops, added by the admin); agents of the
 * owner and of each member, and each member's personal assistant.
 */
async function seed() {
  const suffix = randomUUID().slice(0, 6);
  const owner = await seedUser("acct-owner");
  const admin = await seedUser("acct-admin");
  const member = await seedUser("acct-member");
  const other = await seedUser("acct-other");
  const guest = await seedUser("acct-guest");
  const server = await createServer("MCP Accounts", `mcp-accounts-${suffix}`, owner.id);
  await addMember(server.id, admin.id, "admin");
  await addMember(server.id, member.id, "member");
  await addMember(server.id, other.id, "member");
  await seedBoundGuest({ serverId: server.id, userId: guest.id });
  const agent = (label: string, creatorId: string) =>
    createAgent(server.id, `${label}${suffix}`, { runtime: "claude", model: "sonnet", creatorType: "user", creatorId });
  const ownersAgent = await agent("OwnersBot", owner.id);
  const membersAgent = await agent("MembersBot", member.id);
  const othersAgent = await agent("OthersBot", other.id);
  const membersAssistant = await agent("MembersPA", member.id);
  await getDb().update(agents).set({ assistantOwnerUserId: member.id }).where(eq(agents.id, membersAssistant.id));
  const othersAssistant = await agent("OthersPA", other.id);
  await getDb().update(agents).set({ assistantOwnerUserId: other.id }).where(eq(agents.id, othersAssistant.id));
  const [app] = await getDb().insert(managedMcpServers).values({
    serverId: server.id, name: "Docs", endpointUrl: ENDPOINT, authMode: "oauth", sourceKind: "url",
    serverVouchedAt: new Date(), oauthStatus: "connected", toolCatalog: [{ name: "search", inputSchema: { type: "object" } }],
  }).returning();
  const shared = async (name: string, createdByUserId: string, isServerDefault: boolean) => (await getDb().insert(managedMcpCredentials).values({
    serverId: server.id, mcpServerId: app!.id, isServerDefault, name, authKind: "oauth", authStatus: "ready", createdByUserId,
    signedInByUserId: createdByUserId, encryptedOAuth: storage(`${name}-token`), authorizedEndpointUrl: ENDPOINT, accountLabel: `${name.toLowerCase()}@corp.example`,
  }).returning())[0]!;
  const team = await shared("Team", owner.id, true);
  const ops = await shared("Ops", admin.id, false);
  return { suffix, owner, admin, member, other, guest, server, app: app!, team, ops, ownersAgent, membersAgent, othersAgent, membersAssistant, othersAssistant };
}
type Seeded = Awaited<ReturnType<typeof seed>>;

/** A ready personal Connection of `ownerId`, as a completed personal sign-in leaves it. */
async function personalConnection(f: Seeded, ownerId: string, name: string) {
  return (await getDb().insert(managedMcpCredentials).values({
    serverId: f.server.id, mcpServerId: f.app.id, isServerDefault: false, name, authKind: "oauth", authStatus: "ready",
    createdByUserId: ownerId, signedInByUserId: ownerId, ownerKind: "personal", ownerUserId: ownerId,
    encryptedOAuth: storage(`${name}-token`), authorizedEndpointUrl: ENDPOINT, accountLabel: LABEL,
  }).returning())[0]!;
}

async function call(baseUrl: string, f: Seeded, method: string, path: string, email: string, body?: unknown) {
  const res = await fetch(`${baseUrl}/api/mcp${path}`, {
    method,
    headers: { Authorization: `Bearer ${await tokenForHuman(email)}`, "X-Server-Id": f.server.id, "Content-Type": "application/json" },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  const text = await res.text();
  return { status: res.status, body: (text ? JSON.parse(text) : null) as Json, headers: res.headers };
}

/** An agent's own credential: never a person's own session. */
async function asAgent(baseUrl: string, f: Seeded, method: string, path: string, body?: unknown) {
  const { apiKey } = await mintAgentCredential({ agentId: f.ownersAgent.id, scopes: ["read", "send"], name: `acct-${randomUUID().slice(0, 6)}`, issuedVia: "computer", createdByUserId: null });
  const res = await fetch(`${baseUrl}/api/mcp${path}`, {
    method,
    headers: { Authorization: `Bearer ${apiKey}`, "X-Server-Id": f.server.id, "Content-Type": "application/json" },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  return res.status;
}

async function audit(f: Seeded, eventType: string) {
  return getDb().select().from(integrationAuditEvents)
    .where(and(eq(integrationAuditEvents.serverId, f.server.id), eq(integrationAuditEvents.eventType, eventType)))
    .orderBy(asc(integrationAuditEvents.createdAt), asc(integrationAuditEvents.id));
}

async function notices(prefix: string) {
  const rows = await getDb()
    .select({ receiverId: notificationOutbox.receiverId, eventKey: notificationOutbox.eventKey, payload: notificationOutbox.payload })
    .from(notificationOutbox)
    .where(like(notificationOutbox.eventKey, `${prefix}%`));
  return rows.map((row) => ({ ...row, eventKey: row.eventKey ?? "" }));
}

async function grantsOf(f: Seeded) {
  const rows = await getDb().select().from(managedMcpPersonalGrants).where(eq(managedMcpPersonalGrants.mcpServerId, f.app.id));
  return new Map(rows.map((row) => [row.agentId, row.connectionId]));
}

async function pinOf(agentId: string, appId: string) {
  const [row] = await getDb().select().from(managedMcpAssignments)
    .where(and(eq(managedMcpAssignments.agentId, agentId), eq(managedMcpAssignments.mcpServerId, appId)));
  return row ? { mode: row.connectionMode, bound: row.boundConnectionId } : null;
}

/** A personal sign-in through the routes, as the browser does it; returns what the callback needs. */
async function startPersonal(baseUrl: string, f: Seeded, email: string, body: Json) {
  const started = await call(baseUrl, f, "POST", `/apps/${f.app.id}/connections/oauth/start`, email, { kind: "personal", ...body });
  if (started.status !== 200) return { started, finish: null };
  const state = new URL(started.body.authorizationUrl as string).searchParams.get("state")!;
  const cookie = started.headers.getSetCookie()[0]!.split(";")[0]!;
  const finish = async (code: string) => fetch(`${baseUrl}/api/mcp/oauth/callback?state=${encodeURIComponent(state)}&code=${code}`, { headers: { Cookie: cookie } });
  return { started, finish };
}

test("members-can-connect: admins in their own session while the flag is on; audited; everyone reads it", async ({ app }) => {
  const f = await seed();
  const path = `/apps/${f.app.id}/members-can-connect`;

  // Flag off (no row): refused for everyone; reads say off and that personal accounts are not here.
  const off = await call(app.baseUrl, f, "PUT", path, f.owner.email, { enabled: true });
  assert.equal(off.status, 409);
  assert.equal(off.body.code, "managed_mcp_personal_accounts_off");
  const offView = await call(app.baseUrl, f, "GET", `/apps/${f.app.id}`, f.member.email);
  assert.equal(offView.body.membersCanConnect, false);
  assert.equal(offView.body.personalAccounts, false);

  await setFlag(true);
  assert.equal((await call(app.baseUrl, f, "PUT", path, f.member.email, { enabled: true })).status, 403, "a member");
  assert.equal((await call(app.baseUrl, f, "PUT", path, f.guest.email, { enabled: true })).status, 403, "a guest");
  const agentStatus = await asAgent(app.baseUrl, f, "PUT", path, { enabled: true });
  assert.ok(agentStatus === 401 || agentStatus === 403, `an agent's credential (${agentStatus})`);
  assert.equal((await call(app.baseUrl, f, "PUT", path, f.admin.email, { enabled: "yes" })).status, 400);
  assert.equal((await call(app.baseUrl, f, "PUT", path, f.admin.email, {})).status, 400);

  const on = await call(app.baseUrl, f, "PUT", path, f.admin.email, { enabled: true });
  assert.equal(on.status, 200);
  assert.equal(on.body.membersCanConnect, true);
  assert.equal((await call(app.baseUrl, f, "PUT", path, f.owner.email, { enabled: true })).status, 200, "again: no change");
  const memberView = await call(app.baseUrl, f, "GET", `/apps/${f.app.id}`, f.member.email);
  assert.equal(memberView.body.membersCanConnect, true, "every viewer reads it");
  assert.equal(memberView.body.personalAccounts, true);

  // Off keeps existing personal Connections (Q26).
  const mine = await personalConnection(f, f.member.id, "Mine");
  assert.equal((await call(app.baseUrl, f, "PUT", path, f.owner.email, { enabled: false })).status, 200);
  assert.equal((await getDb().select().from(managedMcpCredentials).where(eq(managedMcpCredentials.id, mine.id))).length, 1);

  const events = await audit(f, "mcp_connection.members_can_connect_changed");
  assert.deepEqual(events.map((event) => [event.actorId, (event.metadata as Json).enabled, (event.metadata as Json).previous]), [
    [f.admin.id, true, false],
    [f.owner.id, false, true],
  ]);
  assert.equal(events[0]!.eventCategory, "membership");
  assert.equal((events[0]!.metadata as Json).actorRole, "admin");
  const page = await listServerAuditEvents(f.server.id, { limit: 200 });
  assert.equal(page.events.filter((event) => event.eventType === "mcp_connection.members_can_connect_changed").length, 2, "on the server's audit page");

  // Flag off again: writes refused, the stored value reads as off.
  await setFlag(false);
  assert.equal((await call(app.baseUrl, f, "PUT", path, f.owner.email, { enabled: true })).status, 409);
});

test("personal sign-in: a member, toggle and flag on; the callback makes the starter's own Connection and gives it the agents, telling their owners and the admins", async ({ app }) => {
  const f = await seed();
  await setFlag(true);
  const startPath = `/apps/${f.app.id}/connections/oauth/start`;

  // Toggle off: refused, nothing written.
  const refused = await call(app.baseUrl, f, "POST", startPath, f.member.email, { kind: "personal", name: "Mine" });
  assert.equal(refused.status, 403);
  assert.equal(refused.body.code, "managed_mcp_members_cannot_connect");
  await getDb().update(managedMcpServers).set({ membersCanConnect: true }).where(eq(managedMcpServers.id, f.app.id));

  // A guest never; an agent's credential never; no default; agents the member can't find are no agents.
  const byGuest = await call(app.baseUrl, f, "POST", startPath, f.guest.email, { kind: "personal", name: "Guest's" });
  assert.equal(byGuest.status, 403);
  assert.equal(byGuest.body.code, "managed_mcp_personal_not_member");
  const agentStatus = await asAgent(app.baseUrl, f, "POST", startPath, { kind: "personal", name: "Agent's" });
  assert.ok(agentStatus === 401 || agentStatus === 403, `an agent's credential (${agentStatus})`);
  assert.equal((await call(app.baseUrl, f, "POST", startPath, f.member.email, { kind: "personal", name: "Mine", makeDefault: true })).status, 400);
  assert.equal((await call(app.baseUrl, f, "POST", startPath, f.member.email, { kind: "personal", name: "Mine", intent: { agentIds: [f.othersAssistant.id] } })).status, 404);
  // A shared sign-in is still the admins'; it names agents only while the flag is on (RFC 087 §7.1, PR 3).
  assert.equal((await call(app.baseUrl, f, "POST", startPath, f.member.email, { name: "Shared" })).status, 403);
  await setFlag(false);
  assert.equal((await call(app.baseUrl, f, "POST", startPath, f.owner.email, { name: "Shared", intent: { agentIds: [f.ownersAgent.id] } })).status, 400);
  await setFlag(true);
  assert.equal((await getDb().select().from(managedMcpCredentials).where(eq(managedMcpCredentials.mcpServerId, f.app.id))).length, 2, "nothing written by a refusal");

  const { started, finish } = await startPersonal(app.baseUrl, f, f.member.email, { name: "Mine", intent: { agentIds: [f.membersAgent.id, f.othersAgent.id] } });
  assert.equal(started.status, 200, JSON.stringify(started.body));
  const connectionId = started.body.connectionId as string;
  const [pending] = await getDb().select().from(managedMcpCredentials).where(eq(managedMcpCredentials.id, connectionId));
  assert.equal(pending!.ownerKind, "personal");
  assert.equal(pending!.ownerUserId, f.member.id);
  assert.equal(pending!.isServerDefault, false);
  const [attempt] = await getDb().select().from(managedMcpOAuthAttempts).where(eq(managedMcpOAuthAttempts.id, started.body.attemptId as string));
  assert.deepEqual(attempt!.intent, { kind: "personal", agentIds: [f.membersAgent.id, f.othersAgent.id], name: "Mine" });

  // Nobody else signs in someone's own Connection, an admin included.
  const adminTry = await call(app.baseUrl, f, "POST", startPath, f.owner.email, { connectionId });
  assert.equal(adminTry.status, 404);
  const otherTry = await call(app.baseUrl, f, "POST", startPath, f.other.email, { kind: "personal", connectionId });
  assert.equal(otherTry.status, 404);

  const done = await finish!("member-code");
  assert.equal(done.status, 200, await done.text());
  const [ready] = await getDb().select().from(managedMcpCredentials).where(eq(managedMcpCredentials.id, connectionId));
  assert.equal(ready!.authStatus, "ready");
  assert.equal(ready!.signedInByUserId, f.member.id);
  assert.equal(ready!.ownerUserId, f.member.id);
  const grants = await grantsOf(f);
  assert.equal(grants.get(f.membersAgent.id), connectionId);
  assert.equal(grants.get(f.othersAgent.id), connectionId);
  assert.equal(await admittedMcpConnectionId(getDb(), f.server.id, f.othersAgent.id, f.app.id), connectionId, "the agent now acts as the member");

  // Tenny's guard: the other member's agent (not the member's own) tells its owner and the admins;
  // the member's own agent tells nobody; the member is never told about their own act.
  const sent = await notices("mcp_personal_grant:");
  const receivers = sent.map((notice) => notice.receiverId).sort();
  assert.deepEqual(receivers, [f.owner.id, f.admin.id, f.other.id].sort());
  assert.ok(sent.every((notice) => notice.eventKey.endsWith(f.othersAgent.id)));
  const text = JSON.stringify(sent[0]!.payload);
  assert.match(text, /acct-member/u);
  assert.match(text, /Docs/u);
  assert.match(text, new RegExp(`OthersBot${f.suffix}`, "u"));

  // Audit: created, signed_in, agents_changed (via sign_in), none carrying the label or the endpoint.
  const [created] = await audit(f, "mcp_connection.created");
  assert.equal(created!.actorId, f.member.id);
  assert.deepEqual(created!.metadata, { appId: f.app.id, appName: "Docs", connectionId, ownerKind: "personal", ownerUserId: f.member.id, authKind: "oauth" });
  assert.equal((await audit(f, "mcp_connection.signed_in")).length, 1);
  const [changed] = await audit(f, "mcp_connection.agents_changed");
  assert.deepEqual((changed!.metadata as Json).added, [f.membersAgent.id, f.othersAgent.id]);
  assert.equal((changed!.metadata as Json).via, "sign_in");
  assert.equal((changed!.metadata as Json).granted_by, f.member.id);
  assert.equal((changed!.metadata as Json).actorRole, "member", "the callback's grant runs under the owner's membership fence");

  // Signing in again on one's own Connection: a sign-in, not a creation.
  const again = await startPersonal(app.baseUrl, f, f.member.email, { connectionId });
  assert.equal(again.started.status, 200);
  assert.equal((await again.finish!("again")).status, 200);
  assert.equal((await audit(f, "mcp_connection.created")).length, 1);
  assert.equal((await audit(f, "mcp_connection.signed_in")).length, 2);

  // A personal account needs an OAuth App (API-key personal Connections are not built: O2).
  await getDb().update(managedMcpServers).set({ authMode: "headers" }).where(eq(managedMcpServers.id, f.app.id));
  const keyApp = await call(app.baseUrl, f, "POST", startPath, f.member.email, { kind: "personal", name: "Key" });
  assert.equal(keyApp.status, 400);
  assert.equal(keyApp.body.code, "managed_mcp_personal_oauth_only");

  const all = JSON.stringify(await getDb().select().from(integrationAuditEvents).where(eq(integrationAuditEvents.serverId, f.server.id)));
  assert.equal(all.includes(LABEL), false, "never the account label");
  assert.equal(all.includes("docs-accounts.example.test"), false, "never the endpoint");
  assert.equal(all.includes("access-for-"), false, "never a token");
});

test("a sign-in's name is optional: omitted, the new Connection takes the App's name; a provided one is still checked", async ({ app }) => {
  const f = await seed();
  await setFlag(true);
  await getDb().update(managedMcpServers).set({ membersCanConnect: true }).where(eq(managedMcpServers.id, f.app.id));
  const startPath = `/apps/${f.app.id}/connections/oauth/start`;
  assert.equal((await call(app.baseUrl, f, "POST", startPath, f.member.email, { kind: "personal", name: "   " })).status, 400, "blank");
  assert.equal((await call(app.baseUrl, f, "POST", startPath, f.member.email, { kind: "personal", name: "x".repeat(121) })).status, 400, "over 120");
  assert.equal((await call(app.baseUrl, f, "POST", startPath, f.member.email, { kind: "personal", name: 7 })).status, 400, "not a string");

  const { started, finish } = await startPersonal(app.baseUrl, f, f.member.email, {});
  assert.equal(started.status, 200, JSON.stringify(started.body));
  const connectionId = started.body.connectionId as string;
  const [appRow] = await getDb().select({ name: managedMcpServers.name }).from(managedMcpServers).where(eq(managedMcpServers.id, f.app.id));
  const [pending] = await getDb().select().from(managedMcpCredentials).where(eq(managedMcpCredentials.id, connectionId));
  assert.equal(pending!.name, appRow!.name);
  assert.equal((await finish!("unnamed-code")).status, 200);
  const [ready] = await getDb().select().from(managedMcpCredentials).where(eq(managedMcpCredentials.id, connectionId));
  assert.equal(ready!.authStatus, "ready");
  assert.equal(ready!.accountLabel, LABEL);
});

test("personal sign-in callback re-checks: toggle off, flag off, the person a guest or gone in between: nothing is created", async ({ app }) => {
  const f = await seed();
  await setFlag(true);
  await getDb().update(managedMcpServers).set({ membersCanConnect: true }).where(eq(managedMcpServers.id, f.app.id));

  const refusedCase = async (label: string, change: () => Promise<void>, undo: () => Promise<void>) => {
    const { started, finish } = await startPersonal(app.baseUrl, f, f.member.email, { name: `Mine ${label}`, intent: { agentIds: [f.membersAgent.id] } });
    assert.equal(started.status, 200, `${label}: ${JSON.stringify(started.body)}`);
    await change();
    const res = await finish!(`code-${label}`);
    assert.equal(res.status, 400, label);
    const rows = await getDb().select().from(managedMcpCredentials).where(eq(managedMcpCredentials.id, started.body.connectionId as string));
    assert.equal(rows.length, 0, `${label}: the pending Connection is not created`);
    assert.equal((await grantsOf(f)).size, 0, `${label}: no grant`);
    await undo();
  };

  await refusedCase("toggle", async () => {
    assert.equal((await call(app.baseUrl, f, "PUT", `/apps/${f.app.id}/members-can-connect`, f.admin.email, { enabled: false })).status, 200);
  }, async () => {
    await getDb().update(managedMcpServers).set({ membersCanConnect: true }).where(eq(managedMcpServers.id, f.app.id));
  });
  await refusedCase("flag", () => setFlag(false), () => setFlag(true));
  await refusedCase("guest", async () => {
    await seedBoundGuest({ serverId: f.server.id, userId: f.member.id });
  }, async () => {
    await getDb().update(serverMembers).set({ role: "member", guestChannelId: null })
      .where(and(eq(serverMembers.serverId, f.server.id), eq(serverMembers.userId, f.member.id)));
  });
  await refusedCase("left", async () => {
    await getDb().delete(serverMembers).where(and(eq(serverMembers.serverId, f.server.id), eq(serverMembers.userId, f.member.id)));
  }, async () => {
    await addMember(f.server.id, f.member.id, "member");
  });

  assert.equal((await audit(f, "mcp_connection.created")).length, 0);
  assert.equal((await audit(f, "mcp_connection.signed_in")).length, 0);

  // A sign-in on an existing own Connection refused at the callback keeps the Connection. (The flag
  // turning off does not refuse signing in again an existing one: see the kill-switch test.)
  const mine = await personalConnection(f, f.member.id, "Kept");
  const { started, finish } = await startPersonal(app.baseUrl, f, f.member.email, { connectionId: mine.id });
  assert.equal(started.status, 200);
  await seedBoundGuest({ serverId: f.server.id, userId: f.member.id });
  assert.equal((await finish!("kept")).status, 400);
  assert.equal((await getDb().select().from(managedMcpCredentials).where(eq(managedMcpCredentials.id, mine.id))).length, 1);
});

test("personal sign-in when members_can_connect is off: server owner/admin allowed, non-admin refused, admin demoted before callback refused", async ({ app }) => {
  const f = await seed();
  await setFlag(true);
  const startPath = `/apps/${f.app.id}/connections/oauth/start`;

  // Regular member is refused while members_can_connect is off.
  const memberRefused = await call(app.baseUrl, f, "POST", startPath, f.member.email, { kind: "personal", name: "Member" });
  assert.equal(memberRefused.status, 403);
  assert.equal(memberRefused.body.code, "managed_mcp_members_cannot_connect");

  // Server admin can start and finish their own personal sign-in while members_can_connect is off.
  const adminRun = await startPersonal(app.baseUrl, f, f.admin.email, { name: "Admin Own", intent: { agentIds: [f.ownersAgent.id] } });
  assert.equal(adminRun.started.status, 200, JSON.stringify(adminRun.started.body));
  const adminConnId = adminRun.started.body.connectionId as string;
  const adminDone = await adminRun.finish!("admin-code");
  assert.equal(adminDone.status, 200, await adminDone.text());
  const [adminConn] = await getDb().select().from(managedMcpCredentials).where(eq(managedMcpCredentials.id, adminConnId));
  assert.equal(adminConn!.ownerKind, "personal");
  assert.equal(adminConn!.ownerUserId, f.admin.id);
  assert.equal(adminConn!.isServerDefault, false);
  assert.equal(adminConn!.authStatus, "ready");
  assert.equal((await grantsOf(f)).get(f.ownersAgent.id), adminConnId);

  // Server owner can also start personal sign-in while members_can_connect is off.
  const ownerRun = await startPersonal(app.baseUrl, f, f.owner.email, { name: "Owner Own" });
  assert.equal(ownerRun.started.status, 200, JSON.stringify(ownerRun.started.body));
  assert.equal((await ownerRun.finish!("owner-code")).status, 200);

  // Callback re-check: if the admin is demoted to member before callback while toggle is off, refuse and create nothing.
  const demotedRun = await startPersonal(app.baseUrl, f, f.admin.email, { name: "Admin Demoted", intent: { agentIds: [f.membersAgent.id] } });
  assert.equal(demotedRun.started.status, 200, JSON.stringify(demotedRun.started.body));
  await getDb().update(serverMembers).set({ role: "member" })
    .where(and(eq(serverMembers.serverId, f.server.id), eq(serverMembers.userId, f.admin.id)));
  const demotedDone = await demotedRun.finish!("demoted-code");
  assert.equal(demotedDone.status, 400);
  assert.equal(
    (await getDb().select().from(managedMcpCredentials).where(eq(managedMcpCredentials.id, demotedRun.started.body.connectionId as string))).length,
    0,
    "demoted admin callback must not create Connection",
  );
  assert.equal((await grantsOf(f)).has(f.membersAgent.id), false, "demoted admin callback must not create grant");
  await getDb().update(serverMembers).set({ role: "admin" })
    .where(and(eq(serverMembers.serverId, f.server.id), eq(serverMembers.userId, f.admin.id)));

  // Callback re-check: if toggle turns off mid-flight while the starter stays admin, callback still succeeds.
  await getDb().update(managedMcpServers).set({ membersCanConnect: true }).where(eq(managedMcpServers.id, f.app.id));
  const toggleOffRun = await startPersonal(app.baseUrl, f, f.admin.email, { name: "Admin Toggle Off" });
  assert.equal(toggleOffRun.started.status, 200);
  await getDb().update(managedMcpServers).set({ membersCanConnect: false }).where(eq(managedMcpServers.id, f.app.id));
  assert.equal((await toggleOffRun.finish!("toggle-off-admin")).status, 200);

  // Admin is still gated by the feature flag, OAuth-only, and non-retired membership.
  await setFlag(false);
  const flagOff = await call(app.baseUrl, f, "POST", startPath, f.admin.email, { kind: "personal", name: "FlagOff" });
  assert.equal(flagOff.status, 409);
  assert.equal(flagOff.body.code, "managed_mcp_personal_accounts_off");
  await setFlag(true);

  const [headerApp] = await getDb().insert(managedMcpServers).values({
    serverId: f.server.id,
    name: `HeaderAdmin-${f.suffix}`,
    provider: "custom",
    authMode: "headers",
    endpointUrl: "https://header-admin.example.test/mcp",
    createdByUserId: f.owner.id,
  }).returning();
  const headerRefused = await call(app.baseUrl, f, "POST", `/apps/${headerApp!.id}/connections/oauth/start`, f.admin.email, { kind: "personal", name: "Key" });
  assert.equal(headerRefused.status, 400);
  assert.equal(headerRefused.body.code, "managed_mcp_personal_oauth_only");
});

test("personal sign-in on a registered-only App: the member's own client is taken, none is refused, as for a shared one", async ({ app }) => {
  const f = await seed();
  await setFlag(true);
  const [template] = await getDb().select({ mode: mcpAppTemplates.oauthClientMode }).from(mcpAppTemplates).where(eq(mcpAppTemplates.key, "asana"));
  assert.ok(template, "the asana template is seeded");
  await getDb().update(mcpAppTemplates).set({ oauthClientMode: "registered" }).where(eq(mcpAppTemplates.key, "asana"));
  try {
    await getDb().update(managedMcpServers).set({ templateKey: "asana", membersCanConnect: true }).where(eq(managedMcpServers.id, f.app.id));
    const own = { clientId: "member-own-client", tokenEndpointAuthMethod: "none" };

    const withClient = await startPersonal(app.baseUrl, f, f.member.email, { name: "Mine", oauthClient: own });
    assert.equal(withClient.started.status, 200, JSON.stringify(withClient.started.body));
    const [created] = await getDb().select().from(managedMcpCredentials).where(eq(managedMcpCredentials.id, withClient.started.body.connectionId as string));
    assert.equal(created!.ownerKind, "personal");
    assert.equal(created!.ownerUserId, f.member.id);

    const startPath = `/apps/${f.app.id}/connections/oauth/start`;
    const without = await call(app.baseUrl, f, "POST", startPath, f.member.email, { kind: "personal", name: "Mine again", oauthClient: null });
    assert.notEqual(without.status, 200);
    assert.equal(without.body.code, "managed_mcp_oauth_client_registration_unsupported");
    const shared = await call(app.baseUrl, f, "POST", startPath, f.owner.email, { kind: "shared", name: "Shared", oauthClient: null });
    assert.equal(shared.body.code, "managed_mcp_oauth_client_registration_unsupported", "the same rule for a shared one");
  } finally {
    await getDb().update(mcpAppTemplates).set({ oauthClientMode: template!.mode }).where(eq(mcpAppTemplates.key, "asana"));
  }
});

test("agents API, personal: the owner only, any agent they can find; an agent on another member's own account is refused, never moved", async ({ app }) => {
  const f = await seed();
  await setFlag(true);
  const mine = await personalConnection(f, f.member.id, "Mine");
  const theirs = await personalConnection(f, f.other.id, "Theirs");
  const put = (email: string, connectionId: string, body: Json) => call(app.baseUrl, f, "PUT", `/connections/${connectionId}/agents`, email, body);

  // The other member gives theirs to the owner's agent: not theirs, so its owner and the admins are told.
  const first = await put(f.other.email, theirs.id, { agentIds: [f.ownersAgent.id] });
  assert.equal(first.status, 200, JSON.stringify(first.body));
  assert.deepEqual(first.body, { connectionId: theirs.id, kind: "personal", allAgents: false, agentIds: [f.ownersAgent.id], added: [f.ownersAgent.id], removed: [], moved: [], notGiven: [] });
  assert.deepEqual((await notices("mcp_personal_grant:")).map((notice) => notice.receiverId).sort(), [f.owner.id, f.admin.id].sort());

  // Who may: the owner only, flag on; not all agents; not a legacy personal assistant, someone else's or their own.
  assert.equal((await put(f.admin.email, mine.id, { agentIds: [f.membersAgent.id] })).status, 403, "an admin");
  assert.equal((await put(f.other.email, mine.id, { agentIds: [f.membersAgent.id] })).status, 403, "another member");
  assert.equal((await put(f.guest.email, mine.id, { agentIds: [f.membersAgent.id] })).status, 403, "a guest");
  const agentStatus = await asAgent(app.baseUrl, f, "PUT", `/connections/${mine.id}/agents`, { agentIds: [f.membersAgent.id] });
  assert.ok(agentStatus === 401 || agentStatus === 403, `an agent's credential (${agentStatus})`);
  assert.equal((await put(f.member.email, mine.id, { allAgents: true, agentIds: [] })).status, 400);
  assert.equal((await put(f.member.email, mine.id, { agentIds: [f.othersAssistant.id] })).status, 404, "another person's personal assistant is no agent to them");
  assert.equal((await put(f.member.email, mine.id, { agentIds: [f.membersAssistant.id] })).status, 404, "nor is their own legacy assistant (#proj-assistant:#41)");
  assert.equal((await put(f.member.email, randomUUID(), { agentIds: [] })).status, 404);
  await setFlag(false);
  const flagOff = await put(f.member.email, mine.id, { agentIds: [f.membersAgent.id] });
  assert.equal(flagOff.status, 409);
  assert.equal(flagOff.body.code, "managed_mcp_personal_accounts_off");
  await setFlag(true);
  // The toggle off does not stop the owner choosing agents for an existing Connection (Q26).
  assert.equal((await getDb().select().from(managedMcpServers).where(eq(managedMcpServers.id, f.app.id)))[0]!.membersCanConnect, false);

  // The member gives theirs to their own agent (given) and to the owner's agent, which is on the
  // other member's own account: refused, never moved (#wg-apps-ux:#61).
  const given = await put(f.member.email, mine.id, { agentIds: [f.membersAgent.id, f.ownersAgent.id] });
  assert.equal(given.status, 200, JSON.stringify(given.body));
  assert.deepEqual(given.body, {
    connectionId: mine.id, kind: "personal", allAgents: false, agentIds: [f.membersAgent.id], added: [f.membersAgent.id], removed: [], moved: [],
    notGiven: [{ agentId: f.ownersAgent.id, reason: "uses_another_personal_account" }],
  });
  const grants = await grantsOf(f);
  assert.equal(grants.get(f.ownersAgent.id), theirs.id, "still the other member's");
  assert.equal(grants.get(f.membersAgent.id), mine.id);
  assert.equal(await admittedMcpConnectionId(getDb(), f.server.id, f.ownersAgent.id, f.app.id), theirs.id);
  assert.deepEqual(await notices("mcp_personal_grant_moved:"), []);
  const sent = await notices(`mcp_personal_grant:`);
  assert.equal(sent.some((notice) => notice.receiverId === f.member.id), false);
  assert.equal(sent.some((notice) => notice.eventKey.includes(f.membersAgent.id)), false, "their own agent tells nobody");

  // Choosing none removes them all; the agent falls back to its shared account (the default).
  const none = await put(f.member.email, mine.id, { agentIds: [] });
  assert.deepEqual(none.body.removed, [f.membersAgent.id]);
  assert.equal(await admittedMcpConnectionId(getDb(), f.server.id, f.membersAgent.id, f.app.id), f.team.id);

  const changed = await audit(f, "mcp_connection.agents_changed");
  const write = changed.find((event) => (event.metadata as Json).connectionId === mine.id && ((event.metadata as Json).added as string[]).length === 1)!;
  assert.deepEqual([(write.metadata as Json).added, (write.metadata as Json).moved_from, (write.metadata as Json).via], [[f.membersAgent.id], [], "agents_api"]);
  assert.equal(write.subjectId, f.member.id);
  const all = JSON.stringify(changed);
  assert.equal(all.includes(LABEL), false);
  assert.equal(all.includes("docs-accounts.example.test"), false);
});

test("agents API, shared: admins only; pins exactly the listed agents, unlisted ones follow the default; allAgents is the default; an admin pinning someone else's Connection is audited, from every route", async ({ app }) => {
  const f = await seed();
  const put = (email: string, connectionId: string, body: Json) => call(app.baseUrl, f, "PUT", `/connections/${connectionId}/agents`, email, body);

  assert.equal((await put(f.member.email, f.ops.id, { agentIds: [f.membersAgent.id] })).status, 403, "a member");
  assert.equal((await put(f.guest.email, f.ops.id, { agentIds: [] })).status, 403, "a guest");
  const agentStatus = await asAgent(app.baseUrl, f, "PUT", `/connections/${f.ops.id}/agents`, { agentIds: [] });
  assert.ok(agentStatus === 401 || agentStatus === 403, `an agent's credential (${agentStatus})`);

  // The admin pins two agents to the Connection they added.
  const pinned = await put(f.admin.email, f.ops.id, { agentIds: [f.membersAgent.id, f.othersAgent.id] });
  assert.equal(pinned.status, 200, JSON.stringify(pinned.body));
  assert.deepEqual(await pinOf(f.membersAgent.id, f.app.id), { mode: "pinned", bound: f.ops.id });
  assert.equal(await admittedMcpConnectionId(getDb(), f.server.id, f.othersAgent.id, f.app.id), f.ops.id);

  // The owner narrows it to one: the other goes back to the default (its shared account), not a dead pin.
  const narrowed = await put(f.owner.email, f.ops.id, { agentIds: [f.membersAgent.id] });
  assert.deepEqual(narrowed.body.removed, [f.othersAgent.id]);
  assert.deepEqual(await pinOf(f.othersAgent.id, f.app.id), { mode: "default", bound: null });
  assert.equal(await admittedMcpConnectionId(getDb(), f.server.id, f.othersAgent.id, f.app.id), f.team.id);

  // Pinning to another shared Connection reports the move.
  const toTeam = await put(f.admin.email, f.team.id, { agentIds: [f.membersAgent.id] });
  assert.deepEqual(toTeam.body.moved, [{ agentId: f.membersAgent.id, fromConnectionId: f.ops.id, fromKind: "shared", fromOwnerUserId: null }]);

  // allAgents: the default; with agentIds it is refused.
  assert.equal((await put(f.owner.email, f.ops.id, { allAgents: true, agentIds: [f.ownersAgent.id] })).status, 400);
  const all = await put(f.owner.email, f.ops.id, { allAgents: true, agentIds: [] });
  assert.equal(all.status, 200);
  assert.equal(all.body.allAgents, true);
  const [opsRow] = await getDb().select().from(managedMcpCredentials).where(eq(managedMcpCredentials.id, f.ops.id));
  assert.equal(opsRow!.isServerDefault, true);
  assert.equal(await admittedMcpConnectionId(getDb(), f.server.id, f.ownersAgent.id, f.app.id), f.ops.id);
  // A personal Connection is never pinned through the shared path, nor the default.
  await setFlag(true);
  const mine = await personalConnection(f, f.member.id, "Mine");
  assert.equal((await put(f.owner.email, mine.id, { allAgents: true, agentIds: [] })).status, 403, "an admin can't choose a member's own account's agents");

  // The assignments routes write the same audit (Tenny): the owner pins an agent to the admin's Connection.
  const single = await call(app.baseUrl, f, "PUT", `/agents/${f.ownersAgent.id}/assignments/${f.app.id}`, f.owner.email, { connectionId: f.team.id });
  assert.equal(single.status, 200, JSON.stringify(single.body));
  const bulk = await call(app.baseUrl, f, "PUT", `/agents/${f.othersAgent.id}/assignments`, f.owner.email, { assignments: [{ mcpServerId: f.app.id, connectionId: f.ops.id }] });
  assert.equal(bulk.status, 200, JSON.stringify(bulk.body));

  const events = await audit(f, "mcp_connection.agents_changed");
  const row = (connectionId: string, actorId: string, via: string, added: string[]) =>
    events.find((event) => {
      const metadata = event.metadata as Json;
      return metadata.connectionId === connectionId && event.actorId === actorId && metadata.via === via && JSON.stringify(metadata.added) === JSON.stringify(added);
    });
  const byCreator = row(f.ops.id, f.admin.id, "agents_api", [f.membersAgent.id, f.othersAgent.id]);
  assert.equal((byCreator!.metadata as Json).byConnectionCreator, true);
  const ownerOnAdmins = events.find((event) => (event.metadata as Json).connectionId === f.ops.id && event.actorId === f.owner.id && (event.metadata as Json).via === "agents_api" && ((event.metadata as Json).removed as string[]).length === 1);
  assert.equal((ownerOnAdmins!.metadata as Json).connectionCreatedBy, f.admin.id);
  assert.equal((ownerOnAdmins!.metadata as Json).byConnectionCreator, false, "an admin changed pins of a Connection someone else added");
  const allAgentsEvent = events.find((event) => (event.metadata as Json).allAgents === true);
  assert.equal((allAgentsEvent!.metadata as Json).connectionId, f.ops.id);
  const viaSingle = row(f.team.id, f.owner.id, "assignments", [f.ownersAgent.id]);
  assert.ok(viaSingle, "the single assignment route");
  const viaBulk = row(f.ops.id, f.owner.id, "assignments", [f.othersAgent.id]);
  assert.equal((viaBulk!.metadata as Json).byConnectionCreator, false, "the bulk route: the owner pinned to the admin's Connection");
  assert.equal(JSON.stringify(events).includes("@corp.example"), false, "never a label");
});

test("delete: a member's own by its owner or an admin (revoke, the owner told); a shared one by admins; tokens and grants go", async ({ app }) => {
  const f = await seed();
  await setFlag(true);
  const mine = await personalConnection(f, f.member.id, "Mine");
  const theirs = await personalConnection(f, f.other.id, "Theirs");
  await getDb().insert(managedMcpPersonalGrants).values({ serverId: f.server.id, agentId: f.othersAgent.id, mcpServerId: f.app.id, connectionId: theirs.id, grantedByUserId: f.other.id });
  const del = (email: string, connectionId: string) => call(app.baseUrl, f, "DELETE", `/connections/${connectionId}`, email);

  assert.equal((await del(f.other.email, mine.id)).status, 403, "another member");
  assert.equal((await del(f.guest.email, mine.id)).status, 403, "a guest");
  assert.equal((await del(f.member.email, f.team.id)).status, 403, "a member, a shared one");
  const agentStatus = await asAgent(app.baseUrl, f, "DELETE", `/connections/${mine.id}`);
  assert.ok(agentStatus === 401 || agentStatus === 403, `an agent's credential (${agentStatus})`);

  // The owner deletes their own, flag off or not; nobody is told.
  await setFlag(false);
  assert.equal((await del(f.member.email, mine.id)).status, 204);
  await setFlag(true);
  assert.equal((await notices("mcp_personal_revoked:")).length, 0);

  // An admin revokes the other member's: its grant goes with it, the agent falls back, the owner is told.
  assert.equal((await del(f.admin.email, theirs.id)).status, 204);
  assert.equal((await getDb().select().from(managedMcpCredentials).where(eq(managedMcpCredentials.id, theirs.id))).length, 0);
  assert.equal((await grantsOf(f)).size, 0);
  assert.equal(await admittedMcpConnectionId(getDb(), f.server.id, f.othersAgent.id, f.app.id), f.team.id);
  const revoked = await notices("mcp_personal_revoked:");
  assert.deepEqual(revoked.map((notice) => notice.receiverId), [f.other.id]);
  assert.match(JSON.stringify(revoked[0]!.payload), /removed your Docs account/u);

  // A shared one: an admin, through either route; it was the default, so the App has none now.
  assert.equal((await call(app.baseUrl, f, "DELETE", `/apps/${f.app.id}/connections/${f.ops.id}`, f.member.email)).status, 403);
  assert.equal((await call(app.baseUrl, f, "DELETE", `/apps/${f.app.id}/connections/${f.ops.id}`, f.owner.email)).status, 204);
  assert.equal((await del(f.owner.email, f.team.id)).status, 204);
  const [appRow] = await getDb().select().from(managedMcpServers).where(eq(managedMcpServers.id, f.app.id));
  assert.equal(appRow!.oauthStatus, "disconnected");
  assert.equal((await del(f.owner.email, f.team.id)).status, 404);

  const deleted = await audit(f, "mcp_connection.deleted");
  assert.deepEqual(deleted.map((event) => [event.actorId, (event.metadata as Json).connectionId, (event.metadata as Json).revokedBy ?? null]), [
    [f.member.id, mine.id, null],
    [f.admin.id, theirs.id, f.admin.id],
    [f.owner.id, f.ops.id, null],
    [f.owner.id, f.team.id, null],
  ]);
  assert.deepEqual((deleted[1]!.metadata as Json).agentIds, [f.othersAgent.id]);
  assert.equal((deleted[3]!.metadata as Json).wasServerDefault, true);
  assert.equal(JSON.stringify(deleted).includes("@corp.example"), false);
});

test("reads: GET /accounts and the App view per role; agents in external channels are marked", async ({ app }) => {
  const f = await seed();
  await setFlag(true);
  const mine = await personalConnection(f, f.member.id, "Mine");
  const theirs = await personalConnection(f, f.other.id, "Theirs");
  await getDb().insert(managedMcpPersonalGrants).values([
    { serverId: f.server.id, agentId: f.membersAssistant.id, mcpServerId: f.app.id, connectionId: mine.id, grantedByUserId: f.member.id },
    { serverId: f.server.id, agentId: f.membersAgent.id, mcpServerId: f.app.id, connectionId: mine.id, grantedByUserId: f.member.id },
    { serverId: f.server.id, agentId: f.othersAssistant.id, mcpServerId: f.app.id, connectionId: theirs.id, grantedByUserId: f.other.id },
  ]);
  await getDb().insert(managedMcpAssignments).values({ serverId: f.server.id, agentId: f.ownersAgent.id, mcpServerId: f.app.id, enabled: true, connectionMode: "pinned", boundConnectionId: f.ops.id });
  // The member's agent is in a channel with a Guest bound to it: an external channel.
  const external = await createChannel(f.server.id, `external-${f.suffix}`, undefined, "private");
  const visitor = await seedUser("acct-visitor");
  await seedBoundGuest({ serverId: f.server.id, userId: visitor.id, channelId: external.id });
  await getDb().insert(channelAgents).values({ channelId: external.id, agentId: f.membersAgent.id });

  const asMember = await call(app.baseUrl, f, "GET", "/accounts", f.member.email);
  assert.equal(asMember.status, 200);
  assert.deepEqual(Object.keys(asMember.body).sort(), ["mine", "personalAccounts"]);
  assert.equal(asMember.body.mine.length, 1);
  const row = asMember.body.mine[0];
  assert.equal(row.connectionId, mine.id);
  assert.equal(row.kind, "personal");
  assert.equal(row.authKind, "oauth");
  assert.equal(row.label, LABEL);
  assert.deepEqual(row.owner, { userId: f.member.id, departed: false, displayName: "acct-member" });
  assert.deepEqual(row.signedInBy, { userId: f.member.id, departed: false, displayName: "acct-member", signedInAt: null });
  assert.equal(row.status, "ready");
  assert.deepEqual(row.app, { id: f.app.id, name: "Docs", logoUrl: null });
  assert.deepEqual(row.agents, [{ agentId: f.membersAgent.id, inExternalChannels: true }], "not their own legacy PA");

  const asAdmin = await call(app.baseUrl, f, "GET", "/accounts", f.admin.email);
  assert.deepEqual(asAdmin.body.mine, []);
  // Rows created in the same millisecond tie on createdAt and fall back to the random id: compare as sets.
  const byId = (a: readonly unknown[], b: readonly unknown[]) => String(a[0]).localeCompare(String(b[0]));
  assert.deepEqual(asAdmin.body.shared.map((account: Json) => [account.connectionId, account.allAgents]).sort(byId), [[f.team.id, true], [f.ops.id, false]].sort(byId));
  assert.deepEqual(asAdmin.body.shared.find((account: Json) => account.connectionId === f.ops.id).agents, [{ agentId: f.ownersAgent.id, inExternalChannels: false }]);
  assert.deepEqual(asAdmin.body.members.map((account: Json) => account.connectionId).sort(), [mine.id, theirs.id].sort());
  const theirsRow = asAdmin.body.members.find((account: Json) => account.connectionId === theirs.id);
  assert.deepEqual(theirsRow.agents, [], "another person's personal assistant is not shown to an admin");
  assert.equal((await call(app.baseUrl, f, "GET", "/accounts", f.guest.email)).status, 403);

  // The App view: a member sees only their own Connections (with viewer-findable agents, G1) and what their own agents use.
  const memberView = await call(app.baseUrl, f, "GET", `/apps/${f.app.id}`, f.member.email);
  assert.deepEqual(memberView.body.connections.map((connection: Json) => [connection.id, connection.ownerKind, connection.owner?.userId, connection.owner?.displayName]), [[mine.id, "personal", f.member.id, "acct-member"]]);
  assert.deepEqual(memberView.body.connections[0].agents, [{ agentId: f.membersAgent.id, inExternalChannels: true }], "not their own legacy PA");
  const accountOf = (view: Json, agentId: string) => view.myAgents.find((entry: Json) => entry.agentId === agentId)?.account;
  assert.deepEqual(accountOf(memberView.body, f.membersAgent.id), { kind: "personal", connectionId: mine.id, name: "Mine", label: LABEL, ownerUserId: f.member.id, ownerDisplayName: "acct-member" });
  // Grace (#proj-assistant:#41): the member's own legacy personal assistant is not one of their agents here.
  assert.equal(memberView.body.myAgents.some((entry: Json) => entry.agentId === f.membersAssistant.id), false, "no legacy PA in myAgents");
  const otherView = await call(app.baseUrl, f, "GET", `/apps/${f.app.id}`, f.other.email);
  assert.deepEqual(otherView.body.connections.map((connection: Json) => connection.id), [theirs.id]);
  assert.deepEqual(otherView.body.connections[0].agents, [], "nor does its owner see their legacy PA");
  assert.deepEqual(accountOf(otherView.body, f.othersAgent.id), { kind: "shared", name: "Team", label: "team@corp.example" }, "kind and label, no shared id for a member");
  const adminView = await call(app.baseUrl, f, "GET", `/apps/${f.app.id}`, f.admin.email);
  assert.deepEqual(adminView.body.connections.map((connection: Json) => [connection.id, connection.ownerKind]).sort(byId), [
    [f.team.id, "shared"], [f.ops.id, "shared"], [mine.id, "personal"], [theirs.id, "personal"],
  ].sort(byId));
  assert.deepEqual(adminView.body.connections.find((connection: Json) => connection.id === f.team.id).owner, null);
  assert.deepEqual(adminView.body.connections.find((connection: Json) => connection.id === f.ops.id).agents, [{ agentId: f.ownersAgent.id, inExternalChannels: false }]);
  assert.deepEqual(adminView.body.connections.find((connection: Json) => connection.id === mine.id).agents, [{ agentId: f.membersAgent.id, inExternalChannels: true }], "admin sees membersAgent but not member's PA");
  assert.deepEqual(adminView.body.connections.find((connection: Json) => connection.id === theirs.id).agents, [], "admin does not see other's PA");
});

test("GET /accounts reports authKind per row (oauth vs headers, falling back to App authMode when null)", async ({ app }) => {
  const f = await seed();
  await setFlag(true);
  // Simulate a legacy OAuth shared Connection whose `auth_kind` column is NULL (no accountLabel either).
  await getDb().update(managedMcpCredentials)
    .set({ authKind: null, accountLabel: null })
    .where(eq(managedMcpCredentials.id, f.ops.id));
  // Add an API-key (`headers`) MCP App with both a ready key and a `needs_auth` key (e.g. after endpoint origin change).
  const [headersApp] = await getDb().insert(managedMcpServers).values({
    serverId: f.server.id,
    name: "KeyApp",
    provider: "custom",
    authMode: "headers",
    sourceKind: "url",
    endpointUrl: "https://keys.example.test/mcp",
    createdByUserId: f.owner.id,
  }).returning();
  const [explicitKey] = await getDb().insert(managedMcpCredentials).values({
    serverId: f.server.id,
    mcpServerId: headersApp!.id,
    name: "Prod key",
    ownerKind: "shared",
    authKind: "headers",
    authStatus: "needs_auth",
    isServerDefault: true,
    createdByUserId: f.owner.id,
  }).returning();
  const [legacyKey] = await getDb().insert(managedMcpCredentials).values({
    serverId: f.server.id,
    mcpServerId: headersApp!.id,
    name: "Legacy key",
    ownerKind: "shared",
    authKind: null,
    authStatus: "ready",
    isServerDefault: false,
    createdByUserId: f.owner.id,
  }).returning();

  const asAdmin = await call(app.baseUrl, f, "GET", "/accounts", f.admin.email);
  assert.equal(asAdmin.status, 200);
  const authKindById = new Map(asAdmin.body.shared.map((row: Json) => [row.connectionId, row.authKind]));
  assert.equal(authKindById.get(f.team.id), "oauth");
  assert.equal(authKindById.get(f.ops.id), "oauth", "null auth_kind on an OAuth App falls back to oauth even without accountLabel");
  assert.equal(authKindById.get(explicitKey!.id), "headers", "needs_auth API-key Connection still reports headers, not oauth");
  assert.equal(authKindById.get(legacyKey!.id), "headers", "null auth_kind on a headers App falls back to headers");
});

test("a personal sign-in leaves the App's tool catalogue alone; a shared one updates it", async ({ app }) => {
  const f = await seed();
  await setFlag(true);
  await getDb().update(managedMcpServers)
    .set({ membersCanConnect: true, toolCatalog: [{ name: "shared-only", inputSchema: { type: "object" } }] })
    .where(eq(managedMcpServers.id, f.app.id));
  const catalogue = async () => {
    const [row] = await getDb().select({ toolCatalog: managedMcpServers.toolCatalog, catalogVersion: managedMcpServers.catalogVersion })
      .from(managedMcpServers).where(eq(managedMcpServers.id, f.app.id));
    return { names: row!.toolCatalog.map((tool) => tool.name), version: row!.catalogVersion };
  };
  const before = await catalogue();

  // The member's own account lists other tools (the fake provider lists `search`): what everyone sees stays.
  const personal = await startPersonal(app.baseUrl, f, f.member.email, { name: "Mine" });
  assert.equal(personal.started.status, 200);
  assert.equal((await personal.finish!("member-code")).status, 200);
  const [mine] = await getDb().select().from(managedMcpCredentials).where(eq(managedMcpCredentials.id, personal.started.body.connectionId as string));
  assert.equal(mine!.authStatus, "ready", "the member's sign-in completed");
  assert.deepEqual(await catalogue(), before, "a member's own account doesn't change the App's catalogue");

  // A shared sign-in (an admin's new Connection) does, as before.
  const started = await call(app.baseUrl, f, "POST", `/apps/${f.app.id}/connections/oauth/start`, f.owner.email, { name: "Another shared" });
  assert.equal(started.status, 200);
  const state = new URL(started.body.authorizationUrl as string).searchParams.get("state")!;
  const cookie = started.headers.getSetCookie()[0]!.split(";")[0]!;
  const done = await fetch(`${app.baseUrl}/api/mcp/oauth/callback?state=${encodeURIComponent(state)}&code=shared-code`, { headers: { Cookie: cookie } });
  assert.equal(done.status, 200);
  const after = await catalogue();
  assert.deepEqual(after.names, ["search"]);
  assert.ok(after.version > before.version);
});

test("GET /apps connectionCount: managers count every Connection; anyone else the shared ones and their own", async ({ app }) => {
  const f = await seed();
  await personalConnection(f, f.member.id, "Mine");
  await personalConnection(f, f.other.id, "Theirs");
  await personalConnection(f, f.other.id, "Theirs too");
  const countAs = async (email: string) => {
    const res = await call(app.baseUrl, f, "GET", "/apps", email);
    assert.equal(res.status, 200);
    return (res.body.apps as Json[]).find((item) => item.id === f.app.id)!.status.connectionCount as number;
  };
  assert.equal(await countAs(f.admin.email), 5, "2 shared + 3 personal");
  assert.equal(await countAs(f.owner.email), 5);
  assert.equal(await countAs(f.member.email), 3, "2 shared + their own");
  assert.equal(await countAs(f.other.email), 4, "2 shared + their two");
});

test("shared agents API: the list an admin saves is the list they can see; the agents' config revision moves", async ({ app }) => {
  const f = await seed();
  // The admin's legacy personal assistant, pinned to Ops from before (nobody can find it now, the
  // admin included: #proj-assistant:#41).
  const adminsAssistant = await createAgent(f.server.id, `AdminsPA${f.suffix}`, { runtime: "claude", model: "sonnet", creatorType: "user", creatorId: f.admin.id });
  await getDb().update(agents).set({ assistantOwnerUserId: f.admin.id }).where(eq(agents.id, adminsAssistant.id));
  const pinAssistant = await call(app.baseUrl, f, "PUT", `/agents/${adminsAssistant.id}/assignments/${f.app.id}`, f.admin.email, { connectionId: f.ops.id });
  assert.equal(pinAssistant.status, 403, "its owner can no longer change its Apps");
  await getDb().insert(managedMcpAssignments).values({ serverId: f.server.id, agentId: adminsAssistant.id, mcpServerId: f.app.id, enabled: true, connectionMode: "pinned", boundConnectionId: f.ops.id });
  const revision = async (agentId: string) => (await getDb().select({ revision: agents.configRevision }).from(agents).where(eq(agents.id, agentId)))[0]!.revision;
  const before = await revision(f.membersAgent.id);

  // The owner saves Ops' list: the admin's assistant is neither unpinned nor named back.
  const saved = await call(app.baseUrl, f, "PUT", `/connections/${f.ops.id}/agents`, f.owner.email, { agentIds: [f.membersAgent.id] });
  assert.equal(saved.status, 200, JSON.stringify(saved.body));
  assert.deepEqual(saved.body.agentIds, [f.membersAgent.id]);
  assert.deepEqual(saved.body.removed, []);
  assert.deepEqual(await pinOf(adminsAssistant.id, f.app.id), { mode: "pinned", bound: f.ops.id });
  assert.ok(await revision(f.membersAgent.id) > before, "the pinned agent's config revision moved, so its daemon takes the change");
  const all = await call(app.baseUrl, f, "PUT", `/connections/${f.ops.id}/agents`, f.owner.email, { allAgents: true, agentIds: [] });
  assert.deepEqual(all.body.agentIds, [f.membersAgent.id], "allAgents names only agents the caller can find");
  assert.deepEqual(await pinOf(adminsAssistant.id, f.app.id), { mode: "pinned", bound: f.ops.id });

  // PUT /apps/:appId/default is audited the same way (allAgents on the new default and the old one).
  const toTeam = await call(app.baseUrl, f, "PUT", `/apps/${f.app.id}/default`, f.owner.email, { connectionId: f.team.id });
  assert.equal(toTeam.status, 200);
  const defaults = (await audit(f, "mcp_connection.agents_changed"))
    .filter((event) => (event.metadata as Json).via === "default")
    .map((event) => [(event.metadata as Json).connectionId, (event.metadata as Json).allAgents, (event.metadata as Json).actorRole])
    // One transaction's rows share created_at: compare as a set.
    .sort((a, b) => Number(b[1]) - Number(a[1]));
  assert.deepEqual(defaults, [[f.team.id, true, "owner"], [f.ops.id, false, "owner"]]);
  const viaApi = (await audit(f, "mcp_connection.agents_changed")).filter((event) => (event.metadata as Json).allAgents === true && (event.metadata as Json).via === "agents_api");
  assert.equal(viaApi.length, 1, "the agents API's allAgents is audited once");
});

test("older per-Connection routes on a member's own Connection: sign-out by its owner or an admin (revoke), rename by its owner, App-scoped delete by its owner", async ({ app }) => {
  const f = await seed();
  await setFlag(true);
  const mine = await personalConnection(f, f.member.id, "Mine");
  const theirs = await personalConnection(f, f.other.id, "Theirs");
  const signOut = (email: string, connectionId: string) => call(app.baseUrl, f, "DELETE", `/apps/${f.app.id}/connections/${connectionId}/oauth`, email);
  const row = async (id: string) => (await getDb().select().from(managedMcpCredentials).where(eq(managedMcpCredentials.id, id)))[0];

  // Each is given to an agent that also has the shared default (vouched App).
  await getDb().insert(managedMcpPersonalGrants).values([
    { serverId: f.server.id, agentId: f.membersAgent.id, mcpServerId: f.app.id, connectionId: mine.id, grantedByUserId: f.member.id },
    { serverId: f.server.id, agentId: f.othersAgent.id, mcpServerId: f.app.id, connectionId: theirs.id, grantedByUserId: f.other.id },
  ]);

  // Sign-out: another member no; the owner yes (no admin capability needed), nobody told.
  assert.equal((await signOut(f.other.email, mine.id)).status, 403);
  assert.equal((await row(mine.id))!.authStatus, "ready", "a refusal signs nothing out");
  assert.equal((await signOut(f.member.email, mine.id)).status, 204);
  assert.equal((await row(mine.id))!.authStatus, "needs_auth");
  assert.equal((await row(mine.id))!.signedInByUserId, null);
  // The owner's own sign-out keeps the grant: its agent waits for them (refused, not the shared default).
  assert.equal((await grantsOf(f)).get(f.membersAgent.id), mine.id, "owner's sign-out keeps the grant");
  assert.equal(await admittedMcpConnectionId(getDb(), f.server.id, f.membersAgent.id, f.app.id), null, "owner's sign-out: refused until they sign in again");
  // An admin signing out someone else's: a revoke, audited and told, and it takes the account back
  // from its agents in the same write, so they use their shared layer again.
  assert.equal(await admittedMcpConnectionId(getDb(), f.server.id, f.othersAgent.id, f.app.id), theirs.id);
  assert.equal((await signOut(f.admin.email, theirs.id)).status, 204);
  assert.equal((await grantsOf(f)).has(f.othersAgent.id), false, "an admin's revoke deletes the grants");
  assert.equal(await admittedMcpConnectionId(getDb(), f.server.id, f.othersAgent.id, f.app.id), f.team.id, "freed agent uses the shared default");
  assert.equal((await row(theirs.id))!.authStatus, "needs_auth", "the Connection itself stays");
  const signedOut = await audit(f, "mcp_connection.signed_out");
  assert.deepEqual(signedOut.map((event) => [event.actorId, (event.metadata as Json).connectionId, (event.metadata as Json).revokedBy ?? null, (event.metadata as Json).agentIds ?? null]), [
    [f.member.id, mine.id, null, null],
    [f.admin.id, theirs.id, f.admin.id, [f.othersAgent.id]],
  ]);
  const told = await notices("mcp_personal_signed_out:");
  assert.deepEqual(told.map((notice) => notice.receiverId), [f.other.id]);
  assert.match(JSON.stringify(told[0]!.payload), /signed out your Docs account/u);
  assert.match(JSON.stringify(told[0]!.payload), /The agent you gave it to no longer uses it and now uses the shared account, if it has one\. After you sign in again, you can give it back to that agent\./u);
  // A shared one: as before, admins only.
  assert.equal((await signOut(f.member.email, f.ops.id)).status, 403);
  assert.equal((await signOut(f.admin.email, f.ops.id)).status, 204);

  // Rename: the owner only, a name only; an admin can't rename a member's own.
  const rename = (email: string, connectionId: string, patch: Json) => call(app.baseUrl, f, "PATCH", `/apps/${f.app.id}/connections/${connectionId}`, email, patch);
  const renamed = await rename(f.member.email, mine.id, { name: "Work mail" });
  assert.equal(renamed.status, 200, JSON.stringify(renamed.body));
  assert.equal((await row(mine.id))!.name, "Work mail");
  assert.equal((await rename(f.admin.email, mine.id, { name: "Admin's" })).status, 403);
  assert.equal((await rename(f.member.email, mine.id, { headers: { "X-Api-Key": "k" } })).status, 400);
  assert.equal((await rename(f.member.email, f.ops.id, { name: "Not mine" })).status, 403, "a member can't rename a shared one");
  const agentStatus = await asAgent(app.baseUrl, f, "PATCH", `/apps/${f.app.id}/connections/${mine.id}`, { name: "Agent's" });
  assert.ok(agentStatus === 401 || agentStatus === 403, `an agent's credential (${agentStatus})`);

  // A refused delete leaves the sign-in alone (authorized before any token goes).
  const kept = await personalConnection(f, f.member.id, "Kept");
  assert.equal((await call(app.baseUrl, f, "DELETE", `/apps/${f.app.id}/connections/${kept.id}`, f.other.email)).status, 403);
  assert.equal((await row(kept.id))!.encryptedOAuth, kept.encryptedOAuth, "the tokens are untouched");
  assert.equal((await row(kept.id))!.authStatus, "ready");
  // The App-scoped delete: the owner, with no admin capability.
  assert.equal((await call(app.baseUrl, f, "DELETE", `/apps/${f.app.id}/connections/${kept.id}`, f.member.email)).status, 204);
  assert.equal(await row(kept.id), undefined);
});

test("an unusable personal account can't be given to agents (taking them back still works); the kill switch still lets its owner sign it in again", async ({ app }) => {
  const f = await seed();
  await setFlag(true);
  const mine = await personalConnection(f, f.member.id, "Mine");
  const put = (agentIds: string[]) => call(app.baseUrl, f, "PUT", `/connections/${mine.id}/agents`, f.member.email, { agentIds });
  const choose = (agentId: string) => call(app.baseUrl, f, "PUT", `/connections/${mine.id}/agents/${agentId}`, f.member.email);
  assert.equal((await put([f.membersAgent.id])).status, 200);

  // Expired: giving it to another agent (replace, or the card's add) is refused with a sentence; the
  // agent on the shared default keeps it.
  await getDb().update(managedMcpCredentials).set({ authStatus: "expired" }).where(eq(managedMcpCredentials.id, mine.id));
  const expired = await put([f.membersAgent.id, f.othersAgent.id]);
  assert.equal(expired.status, 403);
  assert.equal(expired.body.code, "managed_mcp_connection_not_usable");
  assert.match(expired.body.error as string, /needs signing in again before agents can use it/u);
  assert.equal((await choose(f.othersAgent.id)).body.code, "managed_mcp_connection_not_usable");
  assert.equal((await grantsOf(f)).has(f.othersAgent.id), false, "nothing written by a refusal");
  assert.equal(await admittedMcpConnectionId(getDb(), f.server.id, f.othersAgent.id, f.app.id), f.team.id, "still on its shared account");
  // Saving the same set, or taking agents back, still works.
  assert.equal((await put([f.membersAgent.id])).status, 200);
  const takenBack = await put([]);
  assert.equal(takenBack.status, 200, JSON.stringify(takenBack.body));
  assert.deepEqual(takenBack.body.removed, [f.membersAgent.id]);

  // Signed out (no endpoint) and authorized for another endpoint: refused too.
  await getDb().update(managedMcpCredentials).set({ authStatus: "needs_auth", authorizedEndpointUrl: null }).where(eq(managedMcpCredentials.id, mine.id));
  assert.equal((await put([f.membersAgent.id])).body.code, "managed_mcp_connection_not_usable");
  await getDb().update(managedMcpCredentials).set({ authStatus: "ready", authorizedEndpointUrl: "https://elsewhere.example.test/mcp" }).where(eq(managedMcpCredentials.id, mine.id));
  assert.equal((await put([f.membersAgent.id])).body.code, "managed_mcp_connection_not_usable");
  await getDb().update(managedMcpCredentials).set({ authorizedEndpointUrl: ENDPOINT }).where(eq(managedMcpCredentials.id, mine.id));
  assert.equal((await put([f.membersAgent.id])).status, 200, "usable again: given");

  // ⭐ Kill switch off: the owner can still sign their existing account in again (start and callback),
  // without choosing agents; a new personal account stays refused.
  await getDb().update(managedMcpServers).set({ membersCanConnect: true }).where(eq(managedMcpServers.id, f.app.id));
  await getDb().update(managedMcpCredentials).set({ authStatus: "expired" }).where(eq(managedMcpCredentials.id, mine.id));
  await setFlag(false);
  const fresh = await startPersonal(app.baseUrl, f, f.member.email, { name: "New while off" });
  assert.equal(fresh.started.status, 409);
  assert.equal(fresh.started.body.code, "managed_mcp_personal_accounts_off");
  const withAgents = await startPersonal(app.baseUrl, f, f.member.email, { connectionId: mine.id, intent: { agentIds: [f.othersAgent.id] } });
  assert.equal(withAgents.started.status, 409, "choosing agents with it stays behind the flag");
  const again = await startPersonal(app.baseUrl, f, f.member.email, { connectionId: mine.id });
  assert.equal(again.started.status, 200, JSON.stringify(again.started.body));
  const done = await again.finish!("again-code");
  assert.equal(done.status, 200, await done.text());
  assert.equal((await getDb().select().from(managedMcpCredentials).where(eq(managedMcpCredentials.id, mine.id)))[0]!.authStatus, "ready");
  assert.equal(await admittedMcpConnectionId(getDb(), f.server.id, f.membersAgent.id, f.app.id), mine.id, "its agent uses it again");
  // Someone else's Connection is not "existing" for them.
  const notTheirs = await startPersonal(app.baseUrl, f, f.other.email, { connectionId: mine.id });
  assert.equal(notTheirs.started.status, 409);
  await setFlag(true);
});

test("abuse guards: rate limits, reclaim only one's own abandoned rows, a grant notice once per Connection and agent", async ({ app }) => {
  const f = await seed();
  await setFlag(true);
  const mine = await personalConnection(f, f.member.id, "Mine");

  // Grant, take back, grant again: the admins hear about it once (the outbox's stable key).
  const put = (agentIds: string[]) => call(app.baseUrl, f, "PUT", `/connections/${mine.id}/agents`, f.member.email, { agentIds });
  assert.equal((await put([f.othersAgent.id])).status, 200);
  assert.equal((await put([])).status, 200);
  assert.equal((await put([f.othersAgent.id])).status, 200);
  const sent = await notices("mcp_personal_grant:");
  assert.equal(sent.filter((notice) => notice.receiverId === f.admin.id).length, 1);
  assert.equal(sent.filter((notice) => notice.receiverId === f.other.id).length, 1);

  // An admin's abandoned shared sign-in survives a member's personal start; a shared start reclaims it.
  await getDb().update(managedMcpServers).set({ membersCanConnect: true }).where(eq(managedMcpServers.id, f.app.id));
  const longAgo = new Date(Date.now() - 2 * 60 * 60 * 1000);
  const [abandoned] = await getDb().insert(managedMcpCredentials).values({
    serverId: f.server.id, mcpServerId: f.app.id, isServerDefault: false, name: "Abandoned", authKind: "oauth", authStatus: "pending",
    createdByUserId: f.admin.id, createdAt: longAgo,
  }).returning();
  const personal = await call(app.baseUrl, f, "POST", `/apps/${f.app.id}/connections/oauth/start`, f.member.email, { kind: "personal", name: "Fresh" });
  assert.equal(personal.status, 200);
  assert.equal((await getDb().select().from(managedMcpCredentials).where(eq(managedMcpCredentials.id, abandoned!.id))).length, 1, "not the member's to reclaim");
  const shared = await call(app.baseUrl, f, "POST", `/apps/${f.app.id}/connections/oauth/start`, f.owner.email, { name: "Another" });
  assert.equal(shared.status, 200);
  assert.equal((await getDb().select().from(managedMcpCredentials).where(eq(managedMcpCredentials.id, abandoned!.id))).length, 0, "a shared start reclaims shared rows");

  // Rate limits: the agents API and personal starts, per person.
  let last = 0;
  for (let i = 0; i < 31; i += 1) last = (await call(app.baseUrl, f, "PUT", `/connections/${mine.id}/agents`, f.member.email, { agentIds: "nope" })).status;
  assert.equal(last, 429, "the agents API is rate limited");
  for (let i = 0; i < 11; i += 1) last = (await call(app.baseUrl, f, "POST", `/apps/${f.app.id}/connections/oauth/start`, f.other.email, { kind: "personal" })).status;
  assert.equal(last, 429, "personal starts are rate limited");
  assert.notEqual((await call(app.baseUrl, f, "POST", `/apps/${f.app.id}/connections/oauth/start`, f.owner.email, { name: "Shared again" })).status, 429, "a shared start is not");
});

test("sign-in starts and agent assignments: a person's own session only (card dispatch refused); the person's own session works", async ({ app }) => {
  const f = await seed();
  const routes: Array<{ method: "POST" | "PUT"; path: string; body: Json }> = [
    { method: "POST", path: `/apps/${f.app.id}/connections/oauth/start`, body: { name: "Shared start" } },
    { method: "POST", path: `/servers/${f.app.id}/oauth/start`, body: {} },
    // The Connect card dialog's own write.
    { method: "PUT", path: `/agents/${f.membersAgent.id}/assignments/${f.app.id}`, body: { connectionId: f.ops.id, enabled: true } },
    { method: "PUT", path: `/agents/${f.membersAgent.id}/assignments`, body: { assignments: [{ mcpServerId: f.app.id, connectionId: f.ops.id, enabled: true }] } },
  ];
  const attempts = async () => (await getDb().select().from(managedMcpOAuthAttempts).where(eq(managedMcpOAuthAttempts.mcpServerId, f.app.id))).length;

  // A confirmed card's dispatch: the owner's full session, run inside a dispatch (ownerDispatchRequestId set).
  // dispatchOwnerRoute itself refuses /api/mcp before any request (the delegable backstop), so the route's
  // own check is exercised with the request as a dispatch would run it.
  const dispatchStub = express();
  dispatchStub.use(express.json());
  dispatchStub.use((req, _res, next) => {
    req.userId = f.owner.id;
    req.serverId = f.server.id as typeof req.serverId;
    req.sessionScope = "full";
    runInOwnerDispatch(randomUUID(), () => next());
  });
  dispatchStub.use("/api/mcp", managedMcpRouter);
  const dispatchListener = dispatchStub.listen(0);
  try {
    const port = (dispatchListener.address() as AddressInfo).port;
    for (const route of routes) {
      const res = await fetch(`http://127.0.0.1:${port}/api/mcp${route.path}`, {
        method: route.method, headers: { "Content-Type": "application/json" }, body: JSON.stringify(route.body),
      });
      assert.equal(res.status, 403, `${route.method} ${route.path} inside a dispatch`);
      assert.equal((await res.json() as Json).code, "MCP_ACCOUNT_PERSON_ONLY", route.path);
    }
  } finally {
    await new Promise((resolve) => dispatchListener.close(resolve));
  }
  // And the real dispatcher, with the owner's own token: refused by its backstop before the route.
  const ownerToken = await tokenForHuman(f.owner.email);
  const expressApp = app.app as unknown as Parameters<typeof dispatchOwnerRoute>[0]["ownerRequest"]["app"];
  const dispatched = await dispatchOwnerRoute({
    ownerRequest: { app: expressApp, headers: { authorization: `Bearer ${ownerToken}` }, clientIp: "203.0.113.7" },
    serverId: f.server.id,
    request: { method: routes[2]!.method, path: `/api/mcp${routes[2]!.path}`, body: routes[2]!.body },
    cardMessageId: randomUUID(),
  });
  assert.equal(dispatched.status, 409, JSON.stringify(dispatched.body));
  assert.equal(dispatched.body.code, "request_not_available");
  assert.equal(await attempts(), 0, "no sign-in started by a refusal");
  assert.equal(await pinOf(f.membersAgent.id, f.app.id), null, "no assignment written by a refusal");

  // The person's own session: every one of them works.
  for (const route of routes) {
    const own = await call(app.baseUrl, f, route.method, route.path, f.owner.email, route.body);
    assert.equal(own.status, 200, `${route.method} ${route.path}: ${JSON.stringify(own.body)}`);
  }
  assert.equal(await attempts(), 2);
  assert.deepEqual(await pinOf(f.membersAgent.id, f.app.id), { mode: "pinned", bound: f.ops.id });
  // The member who created the agent, in their own session: the card's single-assignment PUT re-sends the current choice.
  const byCreator = await call(app.baseUrl, f, "PUT", `/agents/${f.membersAgent.id}/assignments/${f.app.id}`, f.member.email, { connectionId: f.ops.id, enabled: true });
  assert.equal(byCreator.status, 200, JSON.stringify(byCreator.body));
});

/* ------------------------------------------------------------------ RFC 087 PR 3: the Connect card (§7.1) */

/** An open `integration:connect_mcp` card for this agent, posted in a channel it is in. */
async function openCard(f: Seeded, agentId: string): Promise<string> {
  const channel = await createChannel(f.server.id, `card-${randomUUID().slice(0, 8)}`, undefined, "private");
  await getDb().insert(channelAgents).values({ channelId: channel.id, agentId });
  const card = await ensureMcpConnectionCard({ serverId: f.server.id, agentId, mcpServerId: f.app.id, revision: 1, targetChannelId: channel.id });
  assert.ok(card.cardMessageId);
  return card.cardMessageId;
}

async function cardState(messageId: string) {
  return (await getDb().select({ state: actionCards.state }).from(actionCards).where(eq(actionCards.messageId, messageId)))[0]?.state;
}

const CARD_VIEW_KEYS = ["agentId", "app", "binding", "canAuthorizeNew", "canSetServerDefault", "candidates", "mcpServerId", "newConnectionPinnable", "pendingGrant", "viewerRole"];

test("card view: options and the agent's account per role (admin, member with the toggle on and off, guest); flag off is today's view", async ({ app }) => {
  const f = await seed();
  // The API orders by creation time, then UUID. Fast inserts can share a
  // timestamp, so make the fixture's expected Team-before-Ops order explicit.
  await getDb().update(managedMcpCredentials).set({ createdAt: new Date("2026-01-01T00:00:00Z") }).where(eq(managedMcpCredentials.id, f.team.id));
  await getDb().update(managedMcpCredentials).set({ createdAt: new Date("2026-01-01T00:00:01Z") }).where(eq(managedMcpCredentials.id, f.ops.id));
  const view = async (email: string, agentId: string) => {
    const res = await call(app.baseUrl, f, "GET", `/servers/${f.app.id}/connection-authorization?agentId=${agentId}`, email);
    assert.equal(res.status, 200, JSON.stringify(res.body));
    return res.body;
  };
  await getDb().insert(managedMcpAssignments).values({ serverId: f.server.id, agentId: f.ownersAgent.id, mcpServerId: f.app.id, enabled: true, connectionMode: "pinned", boundConnectionId: f.ops.id });

  // Flag off: exactly the fields old clients read, for every role.
  for (const email of [f.admin.email, f.member.email, f.guest.email]) {
    assert.deepEqual(Object.keys(await view(email, f.membersAgent.id)).sort(), CARD_VIEW_KEYS, email);
  }

  await setFlag(true);
  // An admin: the shared accounts with the agents each names, and connecting a new one.
  const asAdmin = await view(f.admin.email, f.membersAgent.id);
  assert.deepEqual(Object.keys(asAdmin).sort(), [...CARD_VIEW_KEYS, "account", "options"].sort(), "additive");
  assert.equal(asAdmin.viewerRole, "server_manager");
  assert.deepEqual(asAdmin.options.shared, {
    connections: [
      {
        connectionId: f.team.id,
        name: "Team",
        label: "team@corp.example",
        status: "ready",
        agentIds: [],
        allAgents: true,
        signedInBy: { userId: f.owner.id, departed: false, displayName: "acct-owner", signedInAt: null },
      },
      {
        connectionId: f.ops.id,
        name: "Ops",
        label: "ops@corp.example",
        status: "ready",
        agentIds: [f.ownersAgent.id],
        allAgents: false,
        signedInBy: { userId: f.admin.id, departed: false, displayName: "acct-admin", signedInAt: null },
      },
    ],
    canConnectShared: true,
  });
  assert.deepEqual(asAdmin.options.personal, { connections: [], canConnectPersonal: true }, "admins can always connect their own personal account on an OAuth App");
  assert.deepEqual(asAdmin.account, { kind: "shared", connectionId: f.team.id, name: "Team", label: "team@corp.example" });

  // Non-OAuth (headers) App: even an admin gets canConnectPersonal: false.
  const [headerCardApp] = await getDb().insert(managedMcpServers).values({
    serverId: f.server.id,
    name: `HeaderCard-${f.suffix}`,
    provider: "custom",
    authMode: "headers",
    endpointUrl: "https://header-card.example.test/mcp",
    createdByUserId: f.owner.id,
  }).returning();
  const adminHeaderCard = await call(
    app.baseUrl,
    f,
    "GET",
    `/servers/${headerCardApp!.id}/connection-authorization?agentId=${encodeURIComponent(f.membersAgent.id)}`,
    f.admin.email,
  );
  assert.equal(adminHeaderCard.status, 200);
  assert.equal((adminHeaderCard.body.options as { personal: { canConnectPersonal: boolean } }).personal.canConnectPersonal, false);

  // A member, the toggle off, no account of their own: nothing to press on someone else's agent
  // ("Ask an admin"), and no more than an observer learned before.
  const offOthers = await view(f.member.email, f.othersAgent.id);
  assert.equal(offOthers.viewerRole, "observer");
  assert.deepEqual(offOthers.options, { personal: { connections: [], canConnectPersonal: false } });
  assert.equal(offOthers.account, null);
  assert.deepEqual(offOthers.candidates, []);
  // On their own agent: the account it uses (kind and label; no shared id for a member, as the App view).
  const offOwn = await view(f.member.email, f.membersAgent.id);
  assert.equal(offOwn.viewerRole, "agent_manager");
  assert.equal(offOwn.options.shared, undefined, "shared accounts are the admins'");
  assert.deepEqual(offOwn.account, { kind: "shared", name: "Team", label: "team@corp.example" });

  // The toggle on: the member may connect their own; their READY own Connections are listed.
  await getDb().update(managedMcpServers).set({ membersCanConnect: true }).where(eq(managedMcpServers.id, f.app.id));
  const mine = await personalConnection(f, f.member.id, "Mine");
  const pending = await personalConnection(f, f.member.id, "Pending");
  await getDb().update(managedMcpCredentials).set({ authStatus: "pending" }).where(eq(managedMcpCredentials.id, pending.id));
  await personalConnection(f, f.other.id, "Theirs");
  const onOthers = await view(f.member.email, f.othersAgent.id);
  assert.deepEqual(onOthers.options, {
    personal: { connections: [{ connectionId: mine.id, name: "Mine", label: LABEL, status: "ready", agentIds: [] }], canConnectPersonal: true },
  }, "no shared accounts: they are the admins'");
  assert.deepEqual(onOthers.account, { kind: "shared", name: null, label: null }, "may act, so the kind; the label is the agent's managers'");
  // The toggle off again: their existing account can still be given (Q26), no new one.
  await getDb().update(managedMcpServers).set({ membersCanConnect: false }).where(eq(managedMcpServers.id, f.app.id));
  const kept = await view(f.member.email, f.othersAgent.id);
  assert.deepEqual(kept.options.personal.connections.map((option: Json) => option.connectionId), [mine.id]);
  assert.equal(kept.options.personal.canConnectPersonal, false);
  await getDb().update(managedMcpServers).set({ membersCanConnect: true }).where(eq(managedMcpServers.id, f.app.id));

  // A guest: never a personal account, nothing to press.
  const asGuest = await view(f.guest.email, f.membersAgent.id);
  assert.deepEqual(asGuest.options, { personal: { connections: [], canConnectPersonal: false } });
  assert.equal(asGuest.account, null);
  // Someone else's personal assistant is no agent to them.
  const hidden = await view(f.member.email, f.othersAssistant.id);
  assert.deepEqual(hidden.options, { personal: { connections: [], canConnectPersonal: false } });

  // Given the member's account, the agent uses it: its owner sees which, others whose it is.
  await getDb().insert(managedMcpPersonalGrants).values({ serverId: f.server.id, agentId: f.othersAgent.id, mcpServerId: f.app.id, connectionId: mine.id, grantedByUserId: f.member.id });
  assert.deepEqual((await view(f.member.email, f.othersAgent.id)).account, {
    kind: "personal", connectionId: mine.id, name: "Mine", label: LABEL, ownerUserId: f.member.id, ownerDisplayName: "acct-member",
  });
  assert.deepEqual((await view(f.member.email, f.othersAgent.id)).options.personal.connections[0].agentIds, [f.othersAgent.id]);
  assert.deepEqual((await view(f.other.email, f.othersAgent.id)).account, {
    kind: "personal", name: "Mine", label: null, ownerUserId: f.member.id, ownerDisplayName: "acct-member",
  }, "the agent's own manager: R15, named by its owner (\"acct-member's account\"); the label (their sign-in) is the owner's and admins' (#wg-apps-ux:#59)");
  assert.deepEqual((await view(f.admin.email, f.othersAgent.id)).account.connectionId, mine.id);
  assert.equal((await view(f.guest.email, f.othersAgent.id)).account, null, "nothing to do here: nothing learned");
});

test("card choice: a member gives their own account (grant, notices, audit, the card closes); never someone else's or a shared one; an admin pins a shared one", async ({ app }) => {
  const f = await seed();
  await setFlag(true);
  const mine = await personalConnection(f, f.member.id, "Mine");
  const theirs = await personalConnection(f, f.other.id, "Theirs");
  const choose = (email: string, connectionId: string, agentId: string) => call(app.baseUrl, f, "PUT", `/connections/${connectionId}/agents/${agentId}`, email);
  // The other member's agent is refused (its shared account expired) and asked in a card.
  await getDb().update(managedMcpCredentials).set({ authStatus: "expired" }).where(eq(managedMcpCredentials.id, f.team.id));
  const card = await openCard(f, f.othersAgent.id);
  assert.equal(await admittedMcpConnectionId(getDb(), f.server.id, f.othersAgent.id, f.app.id), null);

  // Who may not: someone else's own account, a shared one (a member), an agent's credential, a card
  // dispatch, the flag off, an agent the member can't find.
  assert.equal((await choose(f.member.email, theirs.id, f.othersAgent.id)).status, 403, "another member's own account");
  assert.equal((await choose(f.member.email, f.ops.id, f.othersAgent.id)).status, 403, "a shared one");
  assert.equal((await choose(f.admin.email, mine.id, f.othersAgent.id)).status, 403, "an admin can't give a member's own account");
  assert.equal((await choose(f.guest.email, mine.id, f.othersAgent.id)).status, 403, "a guest");
  assert.equal((await choose(f.member.email, mine.id, f.othersAssistant.id)).status, 404, "someone else's personal assistant");
  const agentStatus = await asAgent(app.baseUrl, f, "PUT", `/connections/${mine.id}/agents/${f.othersAgent.id}`);
  assert.ok(agentStatus === 401 || agentStatus === 403, `an agent's credential (${agentStatus})`);
  // A card dispatch: the real dispatcher refuses /api/mcp by its backstop before any request; the
  // route's own check still holds for a request run inside a dispatch (the member's full session).
  const dispatched = await dispatchOwnerRoute({
    ownerRequest: { app: app.app as unknown as Parameters<typeof dispatchOwnerRoute>[0]["ownerRequest"]["app"], headers: { authorization: `Bearer ${await tokenForHuman(f.member.email)}` }, clientIp: "203.0.113.7" },
    serverId: f.server.id,
    request: { method: "PUT", path: `/api/mcp/connections/${mine.id}/agents/${f.othersAgent.id}`, body: {} },
    cardMessageId: randomUUID(),
  });
  assert.equal(dispatched.status, 409, JSON.stringify(dispatched.body));
  assert.equal(dispatched.body.code, "request_not_available");
  const choiceStub = express();
  choiceStub.use(express.json());
  choiceStub.use((req, _res, next) => {
    req.userId = f.member.id;
    req.serverId = f.server.id as typeof req.serverId;
    req.sessionScope = "full";
    runInOwnerDispatch(randomUUID(), () => next());
  });
  choiceStub.use("/api/mcp", managedMcpRouter);
  const choiceListener = choiceStub.listen(0);
  try {
    const port = (choiceListener.address() as AddressInfo).port;
    const res = await fetch(`http://127.0.0.1:${port}/api/mcp/connections/${mine.id}/agents/${f.othersAgent.id}`, {
      method: "PUT", headers: { "Content-Type": "application/json" }, body: "{}",
    });
    assert.equal(res.status, 403, "inside a dispatch");
    assert.equal((await res.json() as Json).code, "MCP_ACCOUNT_PERSON_ONLY");
  } finally {
    await new Promise((resolve) => choiceListener.close(resolve));
  }
  await setFlag(false);
  const flagOff = await choose(f.member.email, mine.id, f.othersAgent.id);
  assert.equal(flagOff.status, 409);
  assert.equal(flagOff.body.code, "managed_mcp_personal_accounts_off");
  await setFlag(true);
  assert.equal((await grantsOf(f)).size, 0, "nothing written by a refusal");
  assert.equal(await cardState(card), "prepared");

  // The member's own agent first, then the card's: the account keeps its agents (add, not replace).
  assert.equal((await choose(f.member.email, mine.id, f.membersAgent.id)).status, 200);
  const chosen = await choose(f.member.email, mine.id, f.othersAgent.id);
  assert.equal(chosen.status, 200, JSON.stringify(chosen.body));
  assert.deepEqual(chosen.body, { connectionId: mine.id, kind: "personal", allAgents: false, agentIds: [f.membersAgent.id, f.othersAgent.id], added: [f.othersAgent.id], removed: [], moved: [], notGiven: [] });
  assert.equal(await admittedMcpConnectionId(getDb(), f.server.id, f.othersAgent.id, f.app.id), mine.id);
  assert.equal(await cardState(card), "executed", "the personal grant admits the agent: the card closes");
  // Not the member's agent: its owner and the admins are told; the member's own agent tells nobody.
  const sent = await notices("mcp_personal_grant:");
  assert.deepEqual(sent.map((notice) => notice.receiverId).sort(), [f.owner.id, f.admin.id, f.other.id].sort());
  assert.ok(sent.every((notice) => notice.eventKey.endsWith(f.othersAgent.id)));
  const changed = (await audit(f, "mcp_connection.agents_changed")).map((event) => event.metadata as Json);
  assert.deepEqual(changed.map((metadata) => [metadata.connectionId, metadata.added, metadata.removed, metadata.via]), [
    [mine.id, [f.membersAgent.id], [], "agents_api"],
    [mine.id, [f.othersAgent.id], [], "agents_api"],
  ]);
  // Choosing it again changes nothing and tells nobody again.
  assert.deepEqual((await choose(f.member.email, mine.id, f.othersAgent.id)).body.added, []);
  assert.equal((await notices("mcp_personal_grant:")).length, sent.length);

  // An admin chooses a shared account for an agent: a pin; the account's other pins and the default stay.
  await getDb().insert(managedMcpAssignments).values({ serverId: f.server.id, agentId: f.membersAgent.id, mcpServerId: f.app.id, enabled: true, connectionMode: "pinned", boundConnectionId: f.ops.id });
  const adminCard = await openCard(f, f.ownersAgent.id);
  assert.equal((await choose(f.member.email, f.ops.id, f.ownersAgent.id)).status, 403, "a member never pins");
  const pinned = await choose(f.admin.email, f.ops.id, f.ownersAgent.id);
  assert.equal(pinned.status, 200, JSON.stringify(pinned.body));
  assert.deepEqual(pinned.body, { connectionId: f.ops.id, kind: "shared", allAgents: false, agentIds: [f.membersAgent.id, f.ownersAgent.id], added: [f.ownersAgent.id], removed: [], moved: [] });
  assert.deepEqual(await pinOf(f.ownersAgent.id, f.app.id), { mode: "pinned", bound: f.ops.id });
  assert.deepEqual(await pinOf(f.membersAgent.id, f.app.id), { mode: "pinned", bound: f.ops.id });
  assert.equal((await getDb().select().from(managedMcpCredentials).where(eq(managedMcpCredentials.id, f.team.id)))[0]!.isServerDefault, true);
  assert.equal(await cardState(adminCard), "executed");
  const pinEvent = (await audit(f, "mcp_connection.agents_changed")).map((event) => event.metadata as Json).find((metadata) => metadata.connectionId === f.ops.id);
  assert.deepEqual([pinEvent!.added, pinEvent!.via], [[f.ownersAgent.id], "agents_api"]);
});

test("card sign-in: a new personal account from the card is the member's and is given the card's agent; a new shared one is pinned; the callback re-checks the toggle, the person and the agents", async ({ app }) => {
  const f = await seed();
  await setFlag(true);
  await getDb().update(managedMcpServers).set({ membersCanConnect: true }).where(eq(managedMcpServers.id, f.app.id));
  await getDb().update(managedMcpCredentials).set({ authStatus: "expired" }).where(eq(managedMcpCredentials.id, f.team.id));
  const card = await openCard(f, f.othersAgent.id);

  // Personal, from the card: the intent is stored before the redirect, the callback makes the
  // member's own Connection and gives it the agent, which closes the card.
  const personal = await startPersonal(app.baseUrl, f, f.member.email, { name: "Mine", intent: { agentIds: [f.othersAgent.id], actionCardMessageId: card } });
  assert.equal(personal.started.status, 200, JSON.stringify(personal.started.body));
  const [attempt] = await getDb().select().from(managedMcpOAuthAttempts).where(eq(managedMcpOAuthAttempts.id, personal.started.body.attemptId as string));
  assert.deepEqual(attempt!.intent, { kind: "personal", actionCardMessageId: card, agentIds: [f.othersAgent.id], name: "Mine" });
  assert.equal((await personal.finish!("card-code")).status, 200);
  const connectionId = personal.started.body.connectionId as string;
  const [created] = await getDb().select().from(managedMcpCredentials).where(eq(managedMcpCredentials.id, connectionId));
  assert.deepEqual([created!.ownerKind, created!.ownerUserId, created!.authStatus], ["personal", f.member.id, "ready"]);
  assert.equal((await grantsOf(f)).get(f.othersAgent.id), connectionId);
  assert.equal(await cardState(card), "executed");

  // Mid sign-in the toggle goes off, or the person leaves: nothing is created, the card stays open.
  const second = await openCard(f, f.ownersAgent.id);
  const toggled = await startPersonal(app.baseUrl, f, f.member.email, { name: "Toggled", intent: { agentIds: [f.ownersAgent.id], actionCardMessageId: second } });
  await getDb().update(managedMcpServers).set({ membersCanConnect: false }).where(eq(managedMcpServers.id, f.app.id));
  assert.equal((await toggled.finish!("toggled")).status, 400);
  await getDb().update(managedMcpServers).set({ membersCanConnect: true }).where(eq(managedMcpServers.id, f.app.id));
  const left = await startPersonal(app.baseUrl, f, f.other.email, { name: "Left", intent: { agentIds: [f.ownersAgent.id], actionCardMessageId: second } });
  await getDb().delete(serverMembers).where(and(eq(serverMembers.serverId, f.server.id), eq(serverMembers.userId, f.other.id)));
  assert.equal((await left.finish!("left")).status, 400);
  for (const refused of [toggled, left]) {
    assert.equal((await getDb().select().from(managedMcpCredentials).where(eq(managedMcpCredentials.id, refused.started.body.connectionId as string))).length, 0);
  }
  assert.equal((await grantsOf(f)).has(f.ownersAgent.id), false);
  assert.equal(await cardState(second), "prepared");

  // The agent deleted mid sign-in: the account is made, given to the agents still there.
  const gone = await startPersonal(app.baseUrl, f, f.member.email, { name: "Gone", intent: { agentIds: [f.membersAgent.id, f.ownersAgent.id] } });
  await getDb().update(agents).set({ deletedAt: new Date() }).where(eq(agents.id, f.ownersAgent.id));
  assert.equal((await gone.finish!("gone")).status, 200);
  const grants = await grantsOf(f);
  assert.equal(grants.get(f.membersAgent.id), gone.started.body.connectionId);
  assert.equal(grants.has(f.ownersAgent.id), false, "a deleted agent is given nothing");
  await getDb().update(agents).set({ deletedAt: null }).where(eq(agents.id, f.ownersAgent.id));

  // Shared, from the card (an admin): the new Connection is pinned to the card's agent at the callback,
  // with the agents re-checked then; the card closes.
  const sharedStart = await call(app.baseUrl, f, "POST", `/apps/${f.app.id}/connections/oauth/start`, f.admin.email, {
    name: "Ops 2", intent: { agentIds: [f.ownersAgent.id, f.othersAgent.id], actionCardMessageId: second },
  });
  assert.equal(sharedStart.status, 200, JSON.stringify(sharedStart.body));
  const [sharedAttempt] = await getDb().select().from(managedMcpOAuthAttempts).where(eq(managedMcpOAuthAttempts.id, sharedStart.body.attemptId as string));
  assert.deepEqual(sharedAttempt!.intent, { kind: "shared", actionCardMessageId: second, agentIds: [f.ownersAgent.id, f.othersAgent.id], name: "Ops 2" });
  await getDb().update(agents).set({ deletedAt: new Date() }).where(eq(agents.id, f.othersAgent.id));
  const state = new URL(sharedStart.body.authorizationUrl as string).searchParams.get("state")!;
  const cookie = sharedStart.headers.getSetCookie()[0]!.split(";")[0]!;
  const sharedDone = await fetch(`${app.baseUrl}/api/mcp/oauth/callback?state=${encodeURIComponent(state)}&code=shared`, { headers: { Cookie: cookie } });
  assert.equal(sharedDone.status, 200, await sharedDone.text());
  const sharedId = sharedStart.body.connectionId as string;
  assert.deepEqual(await pinOf(f.ownersAgent.id, f.app.id), { mode: "pinned", bound: sharedId });
  assert.equal(await pinOf(f.othersAgent.id, f.app.id), null, "a deleted agent is not pinned");
  assert.equal(await cardState(second), "executed");
  const pinEvent = (await audit(f, "mcp_connection.agents_changed")).map((event) => event.metadata as Json).find((metadata) => metadata.connectionId === sharedId);
  assert.deepEqual([pinEvent!.added, pinEvent!.via], [[f.ownersAgent.id], "sign_in"]);

  // A member's shared start is still refused, agents or not.
  assert.equal((await call(app.baseUrl, f, "POST", `/apps/${f.app.id}/connections/oauth/start`, f.member.email, { name: "Nope", intent: { agentIds: [f.membersAgent.id] } })).status, 403);
});

/* ------------------------------------------------------------------ RFC 087 PR 4: notices, makeDefault pin, configRevision */

test("RFC 087 PR 4 notices: callback personal grant tells creator and admins; a callback never moves an agent off another member's account", async ({ app }) => {
  const f = await seed();
  await setFlag(true);
  await getDb().update(managedMcpServers).set({ membersCanConnect: true }).where(eq(managedMcpServers.id, f.app.id));

  // 1) Callback grant on someone else's agent: creator (other) + admins (owner, admin) are told; granter is not.
  const first = await startPersonal(app.baseUrl, f, f.member.email, { name: "Member 1", intent: { agentIds: [f.othersAgent.id, f.membersAgent.id] } });
  assert.equal(first.started.status, 200);
  assert.equal((await first.finish!("cb-1")).status, 200);
  const firstConnId = first.started.body.connectionId as string;
  const grantAfterFirst = (await notices("mcp_personal_grant:")).filter((n) => n.eventKey === `mcp_personal_grant:${firstConnId}:${f.othersAgent.id}`);
  assert.deepEqual(grantAfterFirst.map((n) => n.receiverId).sort(), [f.owner.id, f.admin.id, f.other.id].sort(), "creator and admins told on callback grant");
  assert.equal((await notices("mcp_personal_grant:")).some((n) => n.eventKey.includes(f.membersAgent.id)), false, "own agent tells nobody");

  // 2) A callback naming an agent on another member's own account: refused, never moved; nobody told (#wg-apps-ux:#61).
  const second = await startPersonal(app.baseUrl, f, f.owner.email, { name: "Owner 1", intent: { agentIds: [f.othersAgent.id] } });
  assert.equal(second.started.status, 200);
  assert.equal((await second.finish!("cb-2")).status, 200);
  const secondConnId = second.started.body.connectionId as string;
  assert.equal((await grantsOf(f)).get(f.othersAgent.id), firstConnId, "still the member's");
  assert.equal((await notices("mcp_personal_grant:")).some((n) => n.eventKey === `mcp_personal_grant:${secondConnId}:${f.othersAgent.id}`), false);
  const put = (email: string, connectionId: string, body: Json) => call(app.baseUrl, f, "PUT", `/connections/${connectionId}/agents`, email, body);

  // 4) Deleting or signing out a personal Connection bumps its granted agents' configRevision.
  const revOf = async (agentId: string) => (await getDb().select({ rev: agents.configRevision }).from(agents).where(eq(agents.id, agentId)))[0]!.rev;
  const beforeSignOut = await revOf(f.othersAgent.id);
  assert.equal((await call(app.baseUrl, f, "DELETE", `/apps/${f.app.id}/connections/${firstConnId}/oauth`, f.member.email)).status, 204);
  const afterSignOut = await revOf(f.othersAgent.id);
  assert.ok(afterSignOut > beforeSignOut, "sign-out bumps granted agent configRevision");
  assert.equal((await call(app.baseUrl, f, "DELETE", `/connections/${firstConnId}`, f.member.email)).status, 204);
  assert.ok((await revOf(f.othersAgent.id)) > afterSignOut, "delete bumps granted agent configRevision");

  // 5) Guests and departed users never receive server-scoped grant/move/revoke notices.
  const guestOwned = await personalConnection(f, f.other.id, "Others Personal");
  await seedBoundGuest({ serverId: f.server.id, userId: f.other.id });
  assert.equal((await call(app.baseUrl, f, "DELETE", `/connections/${guestOwned.id}`, f.admin.email)).status, 204);
  assert.equal((await notices("mcp_personal_revoked:")).some((n) => n.receiverId === f.other.id), false, "guest receives no revoke notice");
  // Granting a personal Connection to a guest-created agent tells admins, not the guest creator.
  const mine2 = await personalConnection(f, f.member.id, "Member 2");
  assert.equal((await put(f.member.email, mine2.id, { agentIds: [f.othersAgent.id] })).status, 200);
  const forMine2 = (await notices("mcp_personal_grant:")).filter((n) => n.eventKey === `mcp_personal_grant:${mine2.id}:${f.othersAgent.id}`);
  assert.deepEqual(forMine2.map((n) => n.receiverId).sort(), [f.owner.id, f.admin.id].sort(), "guest creator excluded from O6 notice");
});

test("RFC 087 PR 4 makeDefault + intent.agentIds (Tenny follow-up): agents following the default stay unpinned; agents pinned elsewhere get pinned", async ({ app }) => {
  const f = await seed();
  await setFlag(true);
  // Four agents:
  // - f.membersAgent: no assignment row (follows default)
  // - f.ownersAgent: explicit default row (follows default)
  // - f.othersAgent: pinned to f.ops
  // - deadPinAgent: pinned to null (dead pin)
  const deadPinAgent = await createAgent(f.server.id, `DeadPin${f.suffix}`, { runtime: "claude", model: "sonnet", creatorType: "user", creatorId: f.owner.id });
  await getDb().insert(managedMcpAssignments).values([
    { serverId: f.server.id, agentId: f.ownersAgent.id, mcpServerId: f.app.id, enabled: true, connectionMode: "default", boundConnectionId: null },
    { serverId: f.server.id, agentId: f.othersAgent.id, mcpServerId: f.app.id, enabled: true, connectionMode: "pinned", boundConnectionId: f.ops.id },
    { serverId: f.server.id, agentId: deadPinAgent.id, mcpServerId: f.app.id, enabled: true, connectionMode: "pinned", boundConnectionId: null },
  ]);
  // Expire current default so open cards on both default-following and dead-pin agents close on completion.
  await getDb().update(managedMcpCredentials).set({ authStatus: "expired" }).where(eq(managedMcpCredentials.id, f.team.id));
  const defaultCard = await openCard(f, f.membersAgent.id);
  const deadPinCard = await openCard(f, deadPinAgent.id);

  const started = await call(app.baseUrl, f, "POST", `/apps/${f.app.id}/connections/oauth/start`, f.admin.email, {
    name: "New Default",
    makeDefault: true,
    intent: { agentIds: [f.membersAgent.id, f.ownersAgent.id, f.othersAgent.id, deadPinAgent.id] },
  });
  assert.equal(started.status, 200, JSON.stringify(started.body));
  const newDefaultId = started.body.connectionId as string;
  const state = new URL(started.body.authorizationUrl as string).searchParams.get("state")!;
  const cookie = started.headers.getSetCookie()[0]!.split(";")[0]!;
  const done = await fetch(`${app.baseUrl}/api/mcp/oauth/callback?state=${encodeURIComponent(state)}&code=new-def`, { headers: { Cookie: cookie } });
  assert.equal(done.status, 200, await done.text());

  // New Connection is the default, both cards closed, and every agent uses it now.
  const [newConn] = await getDb().select().from(managedMcpCredentials).where(eq(managedMcpCredentials.id, newDefaultId));
  assert.equal(newConn!.isServerDefault, true);
  assert.equal(await cardState(defaultCard), "executed");
  assert.equal(await cardState(deadPinCard), "executed");
  for (const agentId of [f.membersAgent.id, f.ownersAgent.id, f.othersAgent.id, deadPinAgent.id]) {
    assert.equal(await admittedMcpConnectionId(getDb(), f.server.id, agentId, f.app.id), newDefaultId);
  }

  // Default-following agents stayed UNPINNED; pinned-elsewhere agents got pinned to the new Connection.
  assert.equal(await pinOf(f.membersAgent.id, f.app.id), null, "agent with no row stays unpinned");
  assert.deepEqual(await pinOf(f.ownersAgent.id, f.app.id), { mode: "default", bound: null }, "agent in default mode stays unpinned");
  assert.deepEqual(await pinOf(f.othersAgent.id, f.app.id), { mode: "pinned", bound: newDefaultId }, "agent pinned to Ops gets pinned to the new Connection");
  assert.deepEqual(await pinOf(deadPinAgent.id, f.app.id), { mode: "pinned", bound: newDefaultId }, "agent with a dead pin gets pinned to the new Connection");

  // Switching the default later moves the unpinned agents automatically, while pinned ones stay put.
  await getDb().update(managedMcpCredentials).set({ authStatus: "ready" }).where(eq(managedMcpCredentials.id, f.team.id));
  assert.equal((await call(app.baseUrl, f, "PUT", `/apps/${f.app.id}/default`, f.owner.email, { connectionId: f.team.id })).status, 200);
  assert.equal(await admittedMcpConnectionId(getDb(), f.server.id, f.membersAgent.id, f.app.id), f.team.id);
  assert.equal(await admittedMcpConnectionId(getDb(), f.server.id, f.ownersAgent.id, f.app.id), f.team.id);
  assert.equal(await admittedMcpConnectionId(getDb(), f.server.id, f.othersAgent.id, f.app.id), newDefaultId);

  // Guard: onlyWhenPinnedElsewhere is refused outside shared add mode; when the Connection is no
  // longer the default, shared add pins every requested agent so none are stranded on another default.
  await assert.rejects(
    getDb().transaction((tx) => setMcpConnectionAgents(tx, {
      serverId: f.server.id, connectionId: newDefaultId, actorUserId: f.admin.id, actorRole: "admin",
      agentIds: [f.membersAgent.id], mode: "replace", onlyWhenPinnedElsewhere: true,
    })),
    { code: "managed_mcp_connection_request_invalid" },
  );
  const notDefaultAnymore = await getDb().transaction((tx) => setMcpConnectionAgents(tx, {
    serverId: f.server.id, connectionId: newDefaultId, actorUserId: f.admin.id, actorRole: "admin",
    agentIds: [f.membersAgent.id], mode: "add", onlyWhenPinnedElsewhere: true,
  }));
  assert.deepEqual(notDefaultAnymore.result.added, [f.membersAgent.id], "not the default anymore: pins the agent");
});

test("RFC 087 web picker G2/G3/G13: GET /apps/:appId/account-agents gates, privacy boundary, external channels, explicit-off vs ungranted", async ({ app }) => {
  const f = await seed();
  // An agent of the member's with no grant and no assignment.
  const membersUngranted = await createAgent(f.server.id, `MembersFree${f.suffix}`, { runtime: "claude", model: "sonnet", creatorType: "user", creatorId: f.member.id });
  // 1) Flag OFF -> 409 even for admin.
  await setFlag(false);
  const flagOffAdmin = await call(app.baseUrl, f, "GET", `/apps/${f.app.id}/account-agents`, f.admin.email);
  assert.equal(flagOffAdmin.status, 409);
  assert.equal(flagOffAdmin.body.code, "managed_mcp_personal_accounts_off");

  await setFlag(true);
  // 2) Guest -> 403; non-admin member when membersCanConnect=false and no own personal account -> 403.
  assert.equal((await call(app.baseUrl, f, "GET", `/apps/${f.app.id}/account-agents`, f.guest.email)).status, 403);
  const blockedMember = await call(app.baseUrl, f, "GET", `/apps/${f.app.id}/account-agents`, f.member.email);
  assert.equal(blockedMember.status, 403);
  assert.equal(blockedMember.body.code, "managed_mcp_members_cannot_connect");

  // 3) Header-auth (non-OAuth) App: admin allowed, member refused with managed_mcp_personal_oauth_only (400).
  const [headerApp] = await getDb().insert(managedMcpServers).values({
    serverId: f.server.id,
    name: `HeaderApp-${f.suffix}`,
    provider: "custom",
    authMode: "headers",
    endpointUrl: "https://header-app.example.test/mcp",
    createdByUserId: f.owner.id,
    serverVouchedAt: null,
  }).returning();
  assert.equal((await call(app.baseUrl, f, "GET", `/apps/${headerApp!.id}/account-agents`, f.admin.email)).status, 200);
  const memberHeader = await call(app.baseUrl, f, "GET", `/apps/${headerApp!.id}/account-agents`, f.member.email);
  assert.equal(memberHeader.status, 400);
  assert.equal(memberHeader.body.code, "managed_mcp_personal_oauth_only");

  // 4) Member who already owns a personal Connection can still read candidates even when membersCanConnect=false (Q26).
  const mine = await personalConnection(f, f.member.id, "Mine");
  const theirs = await personalConnection(f, f.other.id, "Theirs");
  assert.equal((await call(app.baseUrl, f, "GET", `/apps/${f.app.id}/account-agents`, f.member.email)).status, 200);

  // Turn on membersCanConnect, remove vouch so we can verify appExplicitlyOff vs appEnabled (ungranted) cleanly.
  await getDb().update(managedMcpServers).set({ membersCanConnect: true, serverVouchedAt: null }).where(eq(managedMcpServers.id, f.app.id));
  await getDb().insert(managedMcpPersonalGrants).values([
    { serverId: f.server.id, agentId: f.membersAgent.id, mcpServerId: f.app.id, connectionId: mine.id, grantedByUserId: f.member.id },
    { serverId: f.server.id, agentId: f.ownersAgent.id, mcpServerId: f.app.id, connectionId: theirs.id, grantedByUserId: f.other.id },
  ]);
  // Explicit off on othersAgent; explicit on + shared pin on ownersAgent; ungranted on membersUngranted; dead pin on membersAgent.
  await getDb().insert(managedMcpAssignments).values([
    { serverId: f.server.id, agentId: f.othersAgent.id, mcpServerId: f.app.id, enabled: false, connectionMode: "default", boundConnectionId: null },
    { serverId: f.server.id, agentId: f.ownersAgent.id, mcpServerId: f.app.id, enabled: true, connectionMode: "pinned", boundConnectionId: f.ops.id },
    { serverId: f.server.id, agentId: f.membersAgent.id, mcpServerId: f.app.id, enabled: true, connectionMode: "pinned", boundConnectionId: null },
  ]);
  // Put othersAgent (not bound to any account!) in a guest external channel so G3 is verified on unbound candidates too.
  const external = await createChannel(f.server.id, `picker-ext-${f.suffix}`, undefined, "private");
  const visitor = await seedUser("picker-visitor");
  await seedBoundGuest({ serverId: f.server.id, userId: visitor.id, channelId: external.id });
  await getDb().insert(channelAgents).values({ channelId: external.id, agentId: f.othersAgent.id });

  const asMember = await call(app.baseUrl, f, "GET", `/apps/${f.app.id}/account-agents`, f.member.email);
  assert.equal(asMember.status, 200);
  assert.equal(asMember.body.appId, f.app.id);
  assert.equal(asMember.body.personalAccounts, true);
  const memberAgents = new Map<string, Json>(asMember.body.agents.map((row: Json) => [row.agentId, row]));
  assert.equal(memberAgents.has(membersUngranted.id), true, "viewer sees their own agent");
  assert.equal(memberAgents.has(f.membersAssistant.id), false, "viewer never sees their own legacy PA");
  assert.equal(memberAgents.has(f.othersAssistant.id), false, "viewer never sees another person's PA");
  // Unbound candidate in external channel is marked (G3) and distinguishes explicit off (G13).
  assert.deepEqual(memberAgents.get(f.othersAgent.id), {
    agentId: f.othersAgent.id,
    inExternalChannels: true,
    appExplicitlyOff: true,
    appEnabled: false,
    personalAccount: null,
  });
  // Ungranted on a non-vouched App: appExplicitlyOff=false, appEnabled=false (personal grant still allowed, G13).
  assert.deepEqual(memberAgents.get(membersUngranted.id), {
    agentId: membersUngranted.id,
    inExternalChannels: false,
    appExplicitlyOff: false,
    appEnabled: false,
    personalAccount: null,
  });
  // Viewer's own personal grant includes connectionId; no sharedPin key for non-admin.
  assert.deepEqual(memberAgents.get(f.membersAgent.id), {
    agentId: f.membersAgent.id,
    inExternalChannels: false,
    appExplicitlyOff: false,
    appEnabled: true,
    personalAccount: { isViewer: true, ownerUserId: f.member.id, ownerDisplayName: "acct-member", usable: true, connectionId: mine.id },
  });
  assert.equal("sharedPin" in memberAgents.get(f.ownersAgent.id)!, false, "non-admin never receives sharedPin");
  assert.equal("pinnedToRemovedAccount" in memberAgents.get(f.ownersAgent.id)!, false, "non-admin never receives pinnedToRemovedAccount");
  // Another member's personal grant: ONLY ownerUserId + ownerDisplayName + usable (no connectionId, no email/label, Q21).
  assert.deepEqual(memberAgents.get(f.ownersAgent.id), {
    agentId: f.ownersAgent.id,
    inExternalChannels: false,
    appExplicitlyOff: false,
    appEnabled: true,
    personalAccount: { isViewer: false, ownerUserId: f.other.id, ownerDisplayName: "acct-other", usable: true },
  });
  assert.equal(JSON.stringify(asMember.body).includes(LABEL), false, "member picker response never leaks personal email/label");
  assert.equal(JSON.stringify(asMember.body).includes("ops@corp.example"), false, "member picker response never leaks shared email/label");
  assert.equal(JSON.stringify(asMember.body).includes("Theirs"), false, "member picker response never leaks another member's connection name");
  assert.equal(JSON.stringify(asMember.body).includes(theirs.id), false, "member picker response never leaks another member's connectionId");

  // Cross-member myAgents: owner's agent using another member's personal account shows ownerDisplayName (G14) and omits connectionId for non-admin creator.
  await getDb().insert(managedMcpPersonalGrants).values({
    serverId: f.server.id,
    agentId: f.othersAgent.id,
    mcpServerId: f.app.id,
    connectionId: mine.id,
    grantedByUserId: f.member.id,
  });
  await getDb().update(managedMcpAssignments).set({ enabled: true }).where(and(
    eq(managedMcpAssignments.serverId, f.server.id),
    eq(managedMcpAssignments.agentId, f.othersAgent.id),
    eq(managedMcpAssignments.mcpServerId, f.app.id),
  ));
  const otherAppView = await call(app.baseUrl, f, "GET", `/apps/${f.app.id}`, f.other.email);
  assert.equal(otherAppView.status, 200);
  const othersAgentAccount = otherAppView.body.myAgents.find((entry: Json) => entry.agentId === f.othersAgent.id)?.account;
  assert.deepEqual(othersAgentAccount, {
    kind: "personal",
    name: "Mine",
    label: null,
    ownerUserId: f.member.id,
    ownerDisplayName: "acct-member",
  }, "non-admin sees ownerDisplayName on another member's personal grant for their own agent, without connectionId or its label (the owner's sign-in)");
  // The same rule on the Connect card's current account and the agent catalogue (visibleManagedMcpAccountLabel).
  const otherCard = await call(app.baseUrl, f, "GET", `/servers/${f.app.id}/connection-authorization?agentId=${encodeURIComponent(f.othersAgent.id)}`, f.other.email);
  assert.equal(otherCard.status, 200, JSON.stringify(otherCard.body));
  assert.equal((otherCard.body.account as Json | null)?.kind, "personal");
  assert.equal((otherCard.body.account as Json).label, null, "the card never shows another member's personal label");
  const otherCatalog = await call(app.baseUrl, f, "GET", `/agents/${f.othersAgent.id}`, f.other.email);
  const otherCatalogAccount = ((otherCatalog.body.servers as Json[]).find((row) => row.id === f.app.id)?.agentConnection as Json | undefined)?.account as Json | undefined;
  assert.equal(otherCatalogAccount?.label ?? null, null, "nor the agent catalogue");
  const ownerCard = await call(app.baseUrl, f, "GET", `/servers/${f.app.id}/connection-authorization?agentId=${encodeURIComponent(f.othersAgent.id)}`, f.member.email);
  assert.equal((ownerCard.body.account as Json).label, LABEL, "its owner sees it wherever they see the row");
  const adminAppView = await call(app.baseUrl, f, "GET", `/apps/${f.app.id}`, f.admin.email);
  assert.equal(adminAppView.status, 200);
  // Restore explicit off on othersAgent and drop temporary grant.
  await getDb().delete(managedMcpPersonalGrants).where(and(
    eq(managedMcpPersonalGrants.serverId, f.server.id),
    eq(managedMcpPersonalGrants.agentId, f.othersAgent.id),
    eq(managedMcpPersonalGrants.mcpServerId, f.app.id),
  ));
  await getDb().update(managedMcpAssignments).set({ enabled: false }).where(and(
    eq(managedMcpAssignments.serverId, f.server.id),
    eq(managedMcpAssignments.agentId, f.othersAgent.id),
    eq(managedMcpAssignments.mcpServerId, f.app.id),
  ));

  // Admin view: sees personalAccount WITH connectionId + sharedPin (live pin populated, dead pin null), still excludes others' PAs.
  const asAdmin = await call(app.baseUrl, f, "GET", `/apps/${f.app.id}/account-agents`, f.admin.email);
  assert.equal(asAdmin.status, 200);
  const adminAgents = new Map<string, Json>(asAdmin.body.agents.map((row: Json) => [row.agentId, row]));
  assert.equal(adminAgents.has(f.membersAssistant.id), false, "admin does not see member's PA");
  assert.equal(adminAgents.has(f.othersAssistant.id), false, "admin does not see other's PA");
  assert.deepEqual(adminAgents.get(f.ownersAgent.id), {
    agentId: f.ownersAgent.id,
    inExternalChannels: false,
    appExplicitlyOff: false,
    appEnabled: true,
    personalAccount: { isViewer: false, ownerUserId: f.other.id, ownerDisplayName: "acct-other", usable: true, connectionId: theirs.id },
    sharedPin: { connectionId: f.ops.id, name: "Ops", label: "ops@corp.example" },
    pinnedToRemovedAccount: false,
  });
  assert.deepEqual(adminAgents.get(f.membersAgent.id), {
    agentId: f.membersAgent.id,
    inExternalChannels: false,
    appExplicitlyOff: false,
    appEnabled: true,
    personalAccount: { isViewer: false, ownerUserId: f.member.id, ownerDisplayName: "acct-member", usable: true, connectionId: mine.id },
    sharedPin: null,
    pinnedToRemovedAccount: true,
  });

  // personalAccount.usable reflects runtime admission (ready + endpoint audience match): signed-out, expired, or endpoint-mismatched personal Connections stay reported with usable=false.
  await getDb().update(managedMcpCredentials).set({ authStatus: "needs_auth" }).where(eq(managedMcpCredentials.id, theirs.id));
  const afterSignOut = await call(app.baseUrl, f, "GET", `/apps/${f.app.id}/account-agents`, f.member.email);
  assert.deepEqual(afterSignOut.body.agents.find((row: Json) => row.agentId === f.ownersAgent.id)?.personalAccount, {
    isViewer: false,
    ownerUserId: f.other.id,
    ownerDisplayName: "acct-other",
    usable: false,
  }, "signed-out personal grant stays reported with usable=false and no connectionId for non-admin");
  await getDb().update(managedMcpCredentials).set({ authStatus: "expired" }).where(eq(managedMcpCredentials.id, theirs.id));
  const afterExpire = await call(app.baseUrl, f, "GET", `/apps/${f.app.id}/account-agents`, f.admin.email);
  assert.equal(afterExpire.body.agents.find((row: Json) => row.agentId === f.ownersAgent.id)?.personalAccount?.usable, false, "expired personal grant has usable=false");
  await getDb().update(managedMcpCredentials).set({
    authStatus: "ready",
    authorizedEndpointUrl: "https://other-endpoint.example.test/mcp",
  }).where(eq(managedMcpCredentials.id, theirs.id));
  const afterMismatch = await call(app.baseUrl, f, "GET", `/apps/${f.app.id}/account-agents`, f.member.email);
  assert.equal(afterMismatch.body.agents.find((row: Json) => row.agentId === f.ownersAgent.id)?.personalAccount?.usable, false, "endpoint-mismatched personal grant has usable=false");
  await getDb().update(managedMcpCredentials).set({
    authStatus: "ready",
    authorizedEndpointUrl: f.app.endpointUrl,
  }).where(eq(managedMcpCredentials.id, theirs.id));

  // Creator auto-grant on non-vouched App vs vouched App + explicit off:
  // On non-vouched headerApp (created by owner), ownersAgent is auto-granted (appEnabled=true), membersAgent is not (appEnabled=false).
  const headerAdmin = await call(app.baseUrl, f, "GET", `/apps/${headerApp!.id}/account-agents`, f.admin.email);
  const headerAgents = new Map<string, Json>(headerAdmin.body.agents.map((row: Json) => [row.agentId, row]));
  assert.equal(headerAgents.get(f.ownersAgent.id)!.appEnabled, true, "creator auto-grant counts as appEnabled");
  assert.equal(headerAgents.get(f.ownersAgent.id)!.appExplicitlyOff, false);
  assert.equal(headerAgents.get(f.membersAgent.id)!.appEnabled, false, "ungranted non-creator agent on non-vouched App");
  assert.equal(headerAgents.get(f.membersAgent.id)!.appExplicitlyOff, false);
  // Re-vouch f.app: membersUngranted (no assignment row) becomes appEnabled=true, while explicit-off othersAgent stays appExplicitlyOff=true, appEnabled=false.
  await getDb().update(managedMcpServers).set({ serverVouchedAt: new Date() }).where(eq(managedMcpServers.id, f.app.id));
  const vouchedMember = await call(app.baseUrl, f, "GET", `/apps/${f.app.id}/account-agents`, f.member.email);
  const vouchedAgents = new Map<string, Json>(vouchedMember.body.agents.map((row: Json) => [row.agentId, row]));
  assert.equal(vouchedAgents.get(membersUngranted.id)!.appEnabled, true, "vouched App auto-enables agents without assignment");
  assert.equal(vouchedAgents.get(f.othersAgent.id)!.appExplicitlyOff, true, "explicit off overrides server vouch");
  assert.equal(vouchedAgents.get(f.othersAgent.id)!.appEnabled, false);

  // Whitespace-only displayName falls back to users.name (G14).
  await getDb().update(users).set({ displayName: "   " }).where(eq(users.id, f.other.id));
  const fallbackRes = await call(app.baseUrl, f, "GET", `/apps/${f.app.id}/account-agents`, f.member.email);
  const fallbackOwner = fallbackRes.body.agents.find((row: Json) => row.agentId === f.ownersAgent.id)?.personalAccount;
  assert.equal(fallbackOwner.ownerDisplayName, f.other.name, "blank displayName trims and falls back to username");

  // Inactive personal grants from demoted-to-guest, departed, or retired owners are excluded (matches admitFromRows).
  await getDb().update(serverMembers).set({ role: "guest", guestChannelId: external.id }).where(and(eq(serverMembers.serverId, f.server.id), eq(serverMembers.userId, f.other.id)));
  const afterGuest = await call(app.baseUrl, f, "GET", `/apps/${f.app.id}/account-agents`, f.member.email);
  assert.equal(afterGuest.body.agents.find((row: Json) => row.agentId === f.ownersAgent.id)?.personalAccount, null, "guest owner's inactive grant is not reported");
  await getDb().update(serverMembers).set({ role: "member", guestChannelId: null }).where(and(eq(serverMembers.serverId, f.server.id), eq(serverMembers.userId, f.other.id)));
  await getDb().update(users).set({ retiredAt: new Date() }).where(eq(users.id, f.other.id));
  const afterRetire = await call(app.baseUrl, f, "GET", `/apps/${f.app.id}/account-agents`, f.member.email);
  assert.equal(afterRetire.body.agents.find((row: Json) => row.agentId === f.ownersAgent.id)?.personalAccount, null, "retired owner's inactive grant is not reported");
  await getDb().update(users).set({ retiredAt: null }).where(eq(users.id, f.other.id));
  await getDb().delete(serverMembers).where(and(eq(serverMembers.serverId, f.server.id), eq(serverMembers.userId, f.other.id)));
  const afterDepart = await call(app.baseUrl, f, "GET", `/apps/${f.app.id}/account-agents`, f.member.email);
  assert.equal(afterDepart.body.agents.find((row: Json) => row.agentId === f.ownersAgent.id)?.personalAccount, null, "departed owner's inactive grant is not reported");

  // Cross-server appId -> 404 (indistinguishable from unknown UUID), non-member -> 403, unknown app -> 404.
  const otherServer = await createServer(`OtherPicker-${f.suffix}`, `other-picker-${f.suffix}`, f.owner.id);
  const [otherServerApp] = await getDb().insert(managedMcpServers).values({
    serverId: otherServer.id,
    name: `OtherServerApp-${f.suffix}`,
    provider: "custom",
    authMode: "oauth",
    endpointUrl: "https://other-server-app.example.test/mcp",
    createdByUserId: f.owner.id,
    membersCanConnect: true,
  }).returning();
  assert.equal((await call(app.baseUrl, f, "GET", `/apps/${otherServerApp!.id}/account-agents`, f.admin.email)).status, 404);
  const outsider = await seedUser("picker-outsider");
  assert.equal((await call(app.baseUrl, f, "GET", `/apps/${f.app.id}/account-agents`, outsider.email)).status, 403);
  assert.equal((await call(app.baseUrl, f, "GET", `/apps/${randomUUID()}/account-agents`, f.admin.email)).status, 404);
});

test("#proj-apps:#121: account-agents says an agent is pinned to a removed team account, which admission refuses rather than falling back to the default", async ({ app }) => {
  const f = await seed();
  await setFlag(true);
  // ownersAgent pinned to Ops; membersAgent follows the default; othersAgent has no assignment row.
  await getDb().insert(managedMcpAssignments).values([
    { serverId: f.server.id, agentId: f.ownersAgent.id, mcpServerId: f.app.id, enabled: true, connectionMode: "pinned", boundConnectionId: f.ops.id },
    { serverId: f.server.id, agentId: f.membersAgent.id, mcpServerId: f.app.id, enabled: true, connectionMode: "default", boundConnectionId: null },
  ]);
  const before = await call(app.baseUrl, f, "GET", `/apps/${f.app.id}/account-agents`, f.admin.email);
  assert.equal(before.status, 200);
  const rowsBefore = new Map<string, Json>(before.body.agents.map((row: Json) => [row.agentId, row]));
  assert.equal(rowsBefore.get(f.ownersAgent.id)!.pinnedToRemovedAccount, false);
  assert.equal(rowsBefore.get(f.ownersAgent.id)!.sharedPin.connectionId, f.ops.id);
  assert.equal(rowsBefore.get(f.membersAgent.id)!.pinnedToRemovedAccount, false, "an agent following the default is not pinned");
  assert.equal(rowsBefore.get(f.othersAgent.id)!.pinnedToRemovedAccount, false, "no assignment row: follows the default");
  const summaryBefore = (await call(app.baseUrl, f, "GET", `/apps/${f.app.id}`, f.admin.email)).body.agentsSummary;

  // Deleting Ops sets the pin's bound_connection_id to NULL (ON DELETE SET NULL); the mode stays pinned.
  await getDb().delete(managedMcpCredentials).where(eq(managedMcpCredentials.id, f.ops.id));
  assert.deepEqual(await pinOf(f.ownersAgent.id, f.app.id), { mode: "pinned", bound: null });
  const after = await call(app.baseUrl, f, "GET", `/apps/${f.app.id}/account-agents`, f.admin.email);
  const rowsAfter = new Map<string, Json>(after.body.agents.map((row: Json) => [row.agentId, row]));
  assert.equal(rowsAfter.get(f.ownersAgent.id)!.sharedPin, null);
  assert.equal(rowsAfter.get(f.ownersAgent.id)!.pinnedToRemovedAccount, true, "pinned to an account that is gone");
  assert.equal(rowsAfter.get(f.membersAgent.id)!.pinnedToRemovedAccount, false);
  // The App's summary counts it the same way: no connection, not using the default.
  const summaryAfter = (await call(app.baseUrl, f, "GET", `/apps/${f.app.id}`, f.admin.email)).body.agentsSummary;
  assert.equal(summaryAfter.noConnection, (summaryBefore.noConnection ?? 0) + 1);
  assert.equal(summaryAfter.pinned, summaryBefore.pinned - 1);
  assert.equal(summaryAfter.usingDefault, summaryBefore.usingDefault);
});

test("DELETE /mcp/connections/:id/agents/:agentId atomically removes one agent from personal or shared connections without clobbering concurrent grants", async ({ app }) => {
  const f = await seed();
  await setFlag(true);
  await getDb().update(managedMcpServers).set({ membersCanConnect: true }).where(eq(managedMcpServers.id, f.app.id));
  const mine = await personalConnection(f, f.member.id, "Mine");

  // Grant to two agents, then atomically remove only one: the other stays intact.
  await call(app.baseUrl, f, "PUT", `/connections/${mine.id}/agents/${f.membersAgent.id}`, f.member.email);
  await call(app.baseUrl, f, "PUT", `/connections/${mine.id}/agents/${f.othersAgent.id}`, f.member.email);

  // Someone who is neither the owner, an admin nor the agent's creator (a guest included) learns
  // nothing (404, never the account's agents); an admin may take it off an agent (#wg-apps-ux:#61),
  // but one not on it answers 404 too. Unknown agent / unknown connection answer 404.
  const stranger = await call(app.baseUrl, f, "DELETE", `/connections/${mine.id}/agents/${f.membersAgent.id}`, f.other.email);
  assert.equal(stranger.status, 404);
  assert.equal(stranger.body.agentIds, undefined);
  const adminNoop = await call(app.baseUrl, f, "DELETE", `/connections/${mine.id}/agents/${f.ownersAgent.id}`, f.admin.email);
  assert.equal(adminNoop.status, 404, JSON.stringify(adminNoop.body));
  assert.equal(adminNoop.body.agentIds, undefined);
  assert.equal((await call(app.baseUrl, f, "DELETE", `/connections/${mine.id}/agents/${f.membersAgent.id}`, f.guest.email)).status, 404);
  assert.equal((await call(app.baseUrl, f, "DELETE", `/connections/${mine.id}/agents/${randomUUID()}`, f.member.email)).status, 404);
  assert.equal((await call(app.baseUrl, f, "DELETE", `/connections/${randomUUID()}/agents/${f.membersAgent.id}`, f.member.email)).status, 404);
  // Someone else's personal assistant answers 404 (privacy boundary).
  assert.equal((await call(app.baseUrl, f, "DELETE", `/connections/${mine.id}/agents/${f.othersAssistant.id}`, f.member.email)).status, 404);

  // Person's own session only: a confirmed card's dispatch is refused.
  const dispatchStub = express();
  dispatchStub.use((req, _res, next) => {
    req.userId = f.member.id;
    req.serverId = f.server.id as typeof req.serverId;
    req.sessionScope = "full";
    runInOwnerDispatch(randomUUID(), () => next());
  });
  dispatchStub.use("/api/mcp", managedMcpRouter);
  const dispatchListener = dispatchStub.listen(0);
  try {
    const port = (dispatchListener.address() as AddressInfo).port;
    const dispatched = await fetch(`http://127.0.0.1:${port}/api/mcp/connections/${mine.id}/agents/${f.membersAgent.id}`, { method: "DELETE" });
    assert.equal(dispatched.status, 403);
    assert.equal((await dispatched.json() as Json).code, "MCP_ACCOUNT_PERSON_ONLY");
  } finally {
    await new Promise((resolve) => dispatchListener.close(resolve));
  }

  // Cross-server connectionId answers 404.
  const otherServer = await createServer(`OtherDel-${f.suffix}`, `other-del-${f.suffix}`, f.owner.id);
  const [otherServerApp] = await getDb().insert(managedMcpServers).values({
    serverId: otherServer.id,
    name: `OtherDelApp-${f.suffix}`,
    provider: "custom",
    authMode: "oauth",
    endpointUrl: "https://other-del.example.test/mcp",
    createdByUserId: f.owner.id,
  }).returning();
  const [otherServerConn] = await getDb().insert(managedMcpCredentials).values({
    serverId: otherServer.id,
    mcpServerId: otherServerApp!.id,
    name: "OtherShared",
    authKind: "oauth",
    authStatus: "ready",
    isServerDefault: true,
    ownerKind: "shared",
    createdByUserId: f.owner.id,
    signedInByUserId: f.owner.id,
  }).returning();
  assert.equal((await call(app.baseUrl, f, "DELETE", `/connections/${otherServerConn!.id}/agents/${f.membersAgent.id}`, f.admin.email)).status, 404);

  // Owner demoted to guest cannot DELETE even their own personal connection (managed_mcp_personal_not_member).
  const guestChannel = await createChannel(f.server.id, `demote-${f.suffix}`, undefined, "private");
  await getDb().update(serverMembers).set({ role: "guest", guestChannelId: guestChannel.id }).where(and(eq(serverMembers.serverId, f.server.id), eq(serverMembers.userId, f.member.id)));
  const ownAsGuest = await call(app.baseUrl, f, "DELETE", `/connections/${mine.id}/agents/${f.membersAgent.id}`, f.member.email);
  assert.equal(ownAsGuest.status, 403);
  assert.equal(ownAsGuest.body.code, "managed_mcp_personal_not_member");
  await getDb().update(serverMembers).set({ role: "member", guestChannelId: null }).where(and(eq(serverMembers.serverId, f.server.id), eq(serverMembers.userId, f.member.id)));

  // Personal DELETE still works when members_can_connect is turned off (Q26).
  await getDb().update(managedMcpServers).set({ membersCanConnect: false }).where(eq(managedMcpServers.id, f.app.id));
  const [beforeMemberAgent] = await getDb().select({ configRevision: agents.configRevision }).from(agents).where(eq(agents.id, f.membersAgent.id));
  const removedOne = await call(app.baseUrl, f, "DELETE", `/connections/${mine.id}/agents/${f.membersAgent.id}`, f.member.email);
  assert.equal(removedOne.status, 200, JSON.stringify(removedOne.body));
  assert.deepEqual(removedOne.body, {
    connectionId: mine.id,
    kind: "personal",
    allAgents: false,
    agentIds: [f.othersAgent.id],
    added: [],
    removed: [f.membersAgent.id],
    moved: [],
    notGiven: [],
  });
  const [afterMemberAgent] = await getDb().select({ configRevision: agents.configRevision }).from(agents).where(eq(agents.id, f.membersAgent.id));
  assert.ok(afterMemberAgent!.configRevision > beforeMemberAgent!.configRevision, "removing personal grant bumps agent configRevision");

  // Idempotent when already removed.
  const repeat = await call(app.baseUrl, f, "DELETE", `/connections/${mine.id}/agents/${f.membersAgent.id}`, f.member.email);
  assert.equal(repeat.status, 200);
  assert.deepEqual(repeat.body.removed, []);
  assert.deepEqual(repeat.body.agentIds, [f.othersAgent.id]);

  // Works even if the personal Connection expired: connection-authorization includes the owner's own
  // non-ready connection ONLY for an agent it is currently granted to (so the drawer can show its
  // status and take it back via DELETE, while Connect card filters to `status === "ready"`).
  await getDb().update(managedMcpCredentials).set({ authStatus: "expired" }).where(eq(managedMcpCredentials.id, mine.id));
  const expiredView = await call(app.baseUrl, f, "GET", `/servers/${f.app.id}/connection-authorization?agentId=${f.othersAgent.id}`, f.member.email);
  assert.equal(expiredView.status, 200);
  assert.equal(expiredView.body.viewerRole, "observer");
  assert.deepEqual(expiredView.body.options.personal.connections, [
    { connectionId: mine.id, name: "Mine", label: LABEL, status: "expired", agentIds: [f.othersAgent.id] },
  ], "owner sees their own expired personal connection when granted to this agent");
  assert.equal(expiredView.body.account, null, "an expired personal grant is refused (no shared fallback, RFC 087 §5): no account in use");
  // Same expired connection is NOT listed for an agent it is not granted to, nor to another user.
  const otherAgentView = await call(app.baseUrl, f, "GET", `/servers/${f.app.id}/connection-authorization?agentId=${f.membersAgent.id}`, f.member.email);
  assert.deepEqual(otherAgentView.body.options.personal.connections, [], "non-ready ungranted personal connection stays hidden");
  const otherUserView = await call(app.baseUrl, f, "GET", `/servers/${f.app.id}/connection-authorization?agentId=${f.othersAgent.id}`, f.other.email);
  assert.deepEqual(otherUserView.body.options.personal.connections, [], "another user never sees the owner's expired personal connection");

  const removedExpired = await call(app.baseUrl, f, "DELETE", `/connections/${mine.id}/agents/${f.othersAgent.id}`, f.member.email);
  assert.equal(removedExpired.status, 200, "owner can atomically remove an agent from an expired personal connection");
  assert.deepEqual(removedExpired.body.removed, [f.othersAgent.id]);
  assert.deepEqual(removedExpired.body.agentIds, []);
  const afterRemoveExpired = await call(app.baseUrl, f, "GET", `/servers/${f.app.id}/connection-authorization?agentId=${f.othersAgent.id}`, f.member.email);
  assert.deepEqual(afterRemoveExpired.body.options.personal.connections, [], "expired connection disappears once taken back");
  assert.equal(afterRemoveExpired.body.account, null, "observer with nothing left to act on sees account: null");

  // Shared connection: admin unpins one agent while keeping another pinned agent and allAgents untouched.
  await call(app.baseUrl, f, "PUT", `/connections/${f.ops.id}/agents`, f.admin.email, { agentIds: [f.ownersAgent.id, f.membersAgent.id] });
  assert.equal((await call(app.baseUrl, f, "DELETE", `/connections/${f.ops.id}/agents/${f.membersAgent.id}`, f.member.email)).status, 403);
  // Deleting against the default connection (`f.team`, allAgents: true) leaves allAgents: true and leaves f.ops's pin untouched!
  const onDefault = await call(app.baseUrl, f, "DELETE", `/connections/${f.team.id}/agents/${f.membersAgent.id}`, f.admin.email);
  assert.equal(onDefault.status, 200);
  assert.equal(onDefault.body.allAgents, true, "DELETE never drops allAgents on the server default");
  assert.deepEqual(onDefault.body.removed, []);
  assert.deepEqual(await pinOf(f.membersAgent.id, f.app.id), { mode: "pinned", bound: f.ops.id }, "DELETE on another shared connection leaves existing pin intact");

  // Unpinning from a broken/expired shared connection when a ready server default exists closes open Connect cards and bumps configRevision.
  await getDb().update(managedMcpCredentials).set({ authStatus: "expired" }).where(eq(managedMcpCredentials.id, f.ops.id));
  const card = await openCard(f, f.membersAgent.id);
  const [beforeSharedUnpin] = await getDb().select({ configRevision: agents.configRevision }).from(agents).where(eq(agents.id, f.membersAgent.id));
  const unpinned = await call(app.baseUrl, f, "DELETE", `/connections/${f.ops.id}/agents/${f.membersAgent.id}`, f.admin.email);
  assert.equal(unpinned.status, 200, JSON.stringify(unpinned.body));
  assert.deepEqual(unpinned.body, {
    connectionId: f.ops.id,
    kind: "shared",
    allAgents: false,
    agentIds: [f.ownersAgent.id],
    added: [],
    removed: [f.membersAgent.id],
    moved: [],
  });
  const [afterSharedUnpin] = await getDb().select({ configRevision: agents.configRevision }).from(agents).where(eq(agents.id, f.membersAgent.id));
  assert.ok(afterSharedUnpin!.configRevision > beforeSharedUnpin!.configRevision, "shared unpin bumps agent configRevision");
  assert.equal(await cardState(card), "executed", "shared unpin back to ready server default closes open Connect card");

  // Shared unpin leaves `enabled: false` untouched.
  await getDb().update(managedMcpAssignments)
    .set({ enabled: false })
    .where(and(eq(managedMcpAssignments.agentId, f.ownersAgent.id), eq(managedMcpAssignments.mcpServerId, f.app.id)));
  const unpinnedOff = await call(app.baseUrl, f, "DELETE", `/connections/${f.ops.id}/agents/${f.ownersAgent.id}`, f.admin.email);
  assert.equal(unpinnedOff.status, 200);
  const [offAssignment] = await getDb().select({ enabled: managedMcpAssignments.enabled, connectionMode: managedMcpAssignments.connectionMode })
    .from(managedMcpAssignments)
    .where(and(eq(managedMcpAssignments.agentId, f.ownersAgent.id), eq(managedMcpAssignments.mcpServerId, f.app.id)));
  assert.deepEqual(offAssignment, { enabled: false, connectionMode: "default" }, "shared unpin never turns an off App back on");

  // Idempotent when not pinned to this shared connection.
  const repeatUnpin = await call(app.baseUrl, f, "DELETE", `/connections/${f.ops.id}/agents/${f.membersAgent.id}`, f.admin.email);
  assert.equal(repeatUnpin.status, 200);
  assert.deepEqual(repeatUnpin.body.removed, []);
  assert.deepEqual(repeatUnpin.body.agentIds, []);

  // Audit recorded both personal and shared single-agent removals.
  const auditRows = (await audit(f, "mcp_connection.agents_changed")).map((event) => event.metadata as Json);
  assert.ok(auditRows.some((m) => m.connectionId === mine.id && Array.isArray(m.removed) && m.removed.includes(f.membersAgent.id) && m.via === "agents_api"));
  assert.ok(auditRows.some((m) => m.connectionId === f.ops.id && Array.isArray(m.removed) && m.removed.includes(f.membersAgent.id) && m.via === "agents_api"));

  // Flag off (the kill switch) still lets the owner take an agent back, so none is stranded on an
  // account they can no longer manage; giving it to an agent stays refused. Shared DELETE works too.
  await getDb().insert(managedMcpPersonalGrants).values({ serverId: f.server.id, agentId: f.membersAgent.id, mcpServerId: f.app.id, connectionId: mine.id, grantedByUserId: f.member.id });
  await setFlag(false);
  const flagOff = await call(app.baseUrl, f, "DELETE", `/connections/${mine.id}/agents/${f.membersAgent.id}`, f.member.email);
  assert.equal(flagOff.status, 200, JSON.stringify(flagOff.body));
  assert.deepEqual(flagOff.body.removed, [f.membersAgent.id], "taking an agent back works with the flag off");
  assert.equal((await grantsOf(f)).has(f.membersAgent.id), false);
  const addWhileOff = await call(app.baseUrl, f, "PUT", `/connections/${mine.id}/agents/${f.membersAgent.id}`, f.member.email);
  assert.equal(addWhileOff.status, 409);
  assert.equal(addWhileOff.body.code, "managed_mcp_personal_accounts_off", "giving it to an agent stays refused while off");
  assert.equal((await grantsOf(f)).has(f.membersAgent.id), false);
  const sharedWhileFlagOff = await call(app.baseUrl, f, "DELETE", `/connections/${f.ops.id}/agents/${f.membersAgent.id}`, f.admin.email);
  assert.equal(sharedWhileFlagOff.status, 200, "shared DELETE still works while mcp_personal_accounts flag is off");
});

test("GET /mcp/agents/:agentId includes viewer-scoped agentConnection.account only while mcp_personal_accounts is on", async ({ app }) => {
  const f = await seed();
  const catalogApp = async (email: string, agentId: string, appId = f.app.id) => {
    const res = await call(app.baseUrl, f, "GET", `/agents/${agentId}`, email);
    assert.equal(res.status, 200, JSON.stringify(res.body));
    const entry = (res.body.servers as Json[]).find((row) => row.id === appId);
    assert.ok(entry);
    return entry.agentConnection as Json;
  };

  // Guest caller is refused by viewAgents.
  assert.equal((await call(app.baseUrl, f, "GET", `/agents/${f.membersAgent.id}`, f.guest.email)).status, 403);

  // Flag off: account field is absent for every role.
  for (const email of [f.admin.email, f.member.email, f.other.email]) {
    const conn = await catalogApp(email, f.membersAgent.id);
    assert.equal("account" in conn, false, `flag off omits account for ${email}`);
  }

  // Flag on, shared default in use: admin gets connectionId + label, creator gets name and label without id
  // (a shared account's label is shown to everyone who sees the row), observer gets null.
  await setFlag(true);
  assert.deepEqual((await catalogApp(f.admin.email, f.membersAgent.id)).account, {
    kind: "shared",
    connectionId: f.team.id,
    name: "Team",
    label: "team@corp.example",
  });
  assert.deepEqual((await catalogApp(f.member.email, f.membersAgent.id)).account, {
    kind: "shared",
    name: "Team",
    label: "team@corp.example",
  });
  assert.equal((await catalogApp(f.other.email, f.membersAgent.id)).account, null, "observer learns nothing about shared account");

  // No-auth App has account: null even when ready and enabled.
  const [noAuthApp] = await getDb().insert(managedMcpServers).values({
    serverId: f.server.id,
    name: `NoAuth-${f.suffix}`,
    provider: "custom",
    authMode: "none",
    endpointUrl: "https://no-auth-catalog.example.test/mcp",
    createdByUserId: f.owner.id,
    serverVouchedAt: new Date(),
  }).returning();
  assert.equal((await catalogApp(f.admin.email, f.membersAgent.id, noAuthApp!.id)).account, null, "authMode none has no account");

  // Personal account granted by `other` (observer on membersAgent) to `membersAgent`:
  // - `admin`: gets connectionId + label + owner
  // - `member` (agent creator): gets name + owner, no connectionId or label (Q21)
  // - `other` (personal account owner, even as observer on the agent): gets own connectionId + label + owner
  const othersPersonal = await personalConnection(f, f.other.id, "OthersPersonal");
  await getDb().insert(managedMcpPersonalGrants).values({
    serverId: f.server.id,
    agentId: f.membersAgent.id,
    mcpServerId: f.app.id,
    connectionId: othersPersonal.id,
    grantedByUserId: f.other.id,
  });
  assert.deepEqual((await catalogApp(f.admin.email, f.membersAgent.id)).account, {
    kind: "personal",
    connectionId: othersPersonal.id,
    name: "OthersPersonal",
    label: LABEL,
    ownerUserId: f.other.id,
    ownerDisplayName: "acct-other",
  });
  assert.deepEqual((await catalogApp(f.member.email, f.membersAgent.id)).account, {
    kind: "personal",
    name: "OthersPersonal",
    label: null,
    ownerUserId: f.other.id,
    ownerDisplayName: "acct-other",
  });
  assert.deepEqual((await catalogApp(f.other.email, f.membersAgent.id)).account, {
    kind: "personal",
    connectionId: othersPersonal.id,
    name: "OthersPersonal",
    label: LABEL,
    ownerUserId: f.other.id,
    ownerDisplayName: "acct-other",
  });

  // Creator (`agent_manager`) who owns the personal account on their own agent receives `connectionId`.
  const membersPersonal = await personalConnection(f, f.member.id, "MembersPersonal");
  await getDb().update(managedMcpPersonalGrants)
    .set({ connectionId: membersPersonal.id, grantedByUserId: f.member.id })
    .where(and(eq(managedMcpPersonalGrants.agentId, f.membersAgent.id), eq(managedMcpPersonalGrants.mcpServerId, f.app.id)));
  assert.deepEqual((await catalogApp(f.member.email, f.membersAgent.id)).account, {
    kind: "personal",
    connectionId: membersPersonal.id,
    name: "MembersPersonal",
    label: LABEL,
    ownerUserId: f.member.id,
    ownerDisplayName: "acct-member",
  });
  // Restore `othersPersonal` on `membersAgent` for the inactive-owner checks below.
  await getDb().update(managedMcpPersonalGrants)
    .set({ connectionId: othersPersonal.id, grantedByUserId: f.other.id })
    .where(and(eq(managedMcpPersonalGrants.agentId, f.membersAgent.id), eq(managedMcpPersonalGrants.mcpServerId, f.app.id)));

  // Whitespace-only displayName falls back to users.name (liveUserDisplayName, G14).
  await getDb().update(users).set({ displayName: "   " }).where(eq(users.id, f.other.id));
  assert.equal((await catalogApp(f.member.email, f.membersAgent.id)).account.ownerDisplayName, f.other.name);
  await getDb().update(users).set({ displayName: "acct-other" }).where(eq(users.id, f.other.id));

  // Retired, demoted-to-guest, or departed personal owner: grant is no longer admitted, so account falls back to shared.
  const sharedAccount = { kind: "shared", connectionId: f.team.id, name: "Team", label: "team@corp.example" };
  await getDb().update(users).set({ retiredAt: new Date() }).where(eq(users.id, f.other.id));
  assert.deepEqual((await catalogApp(f.admin.email, f.membersAgent.id)).account, sharedAccount, "retired personal owner falls back to shared default");
  await getDb().update(users).set({ retiredAt: null }).where(eq(users.id, f.other.id));

  const guestChan = await createChannel(f.server.id, `acct-guest-${f.suffix}`, undefined, "private");
  await getDb().update(serverMembers).set({ role: "guest", guestChannelId: guestChan.id }).where(and(eq(serverMembers.serverId, f.server.id), eq(serverMembers.userId, f.other.id)));
  assert.deepEqual((await catalogApp(f.admin.email, f.membersAgent.id)).account, sharedAccount, "guest personal owner falls back to shared default");
  await getDb().delete(serverMembers).where(and(eq(serverMembers.serverId, f.server.id), eq(serverMembers.userId, f.other.id)));
  assert.deepEqual((await catalogApp(f.admin.email, f.membersAgent.id)).account, sharedAccount, "departed personal owner falls back to shared default");
  await getDb().insert(serverMembers).values({ serverId: f.server.id, userId: f.other.id, role: "member" });

  // Observer who is NOT the personal account owner sees null.
  await getDb().insert(managedMcpPersonalGrants).values({
    serverId: f.server.id,
    agentId: f.ownersAgent.id,
    mcpServerId: f.app.id,
    connectionId: othersPersonal.id,
    grantedByUserId: f.other.id,
  });
  assert.equal((await catalogApp(f.member.email, f.ownersAgent.id)).account, null, "observer who does not own the personal account sees null");

  // Server disabled (`enabled: false`) reports account: null.
  await getDb().update(managedMcpServers).set({ enabled: false }).where(eq(managedMcpServers.id, f.app.id));
  assert.equal((await catalogApp(f.admin.email, f.membersAgent.id)).account, null, "server-disabled App reports account: null");
  await getDb().update(managedMcpServers).set({ enabled: true }).where(eq(managedMcpServers.id, f.app.id));

  // An unusable personal account over a ready shared default is refused, never replaced (RFC 087 §5): account: null.
  await getDb().update(managedMcpCredentials).set({ authStatus: "expired" }).where(eq(managedMcpCredentials.id, othersPersonal.id));
  assert.equal((await catalogApp(f.admin.email, f.membersAgent.id)).account, null, "expired personal grant: no shared fallback, account: null");
  // Unusable connections (both personal & shared expired -> login_required) report account: null.
  await getDb().update(managedMcpCredentials).set({ authStatus: "expired" }).where(inArray(managedMcpCredentials.id, [othersPersonal.id, f.team.id]));
  assert.equal((await catalogApp(f.admin.email, f.membersAgent.id)).account, null, "login_required reports account: null");
  await getDb().update(managedMcpCredentials).set({ authStatus: "ready" }).where(inArray(managedMcpCredentials.id, [othersPersonal.id, f.team.id]));

  // Shared connection signedInBy edge cases in connection-authorization: null signer, departed signer, retired signer.
  await getDb().update(managedMcpCredentials).set({ signedInByUserId: null }).where(eq(managedMcpCredentials.id, f.ops.id));
  await getDb().update(managedMcpCredentials).set({ signedInByUserId: f.other.id }).where(eq(managedMcpCredentials.id, f.team.id));
  await getDb().delete(serverMembers).where(and(eq(serverMembers.serverId, f.server.id), eq(serverMembers.userId, f.other.id)));
  const authDeparted = await call(app.baseUrl, f, "GET", `/servers/${f.app.id}/connection-authorization?agentId=${f.membersAgent.id}`, f.admin.email);
  assert.equal(authDeparted.status, 200);
  const departedById = new Map<string, Json>((authDeparted.body.options.shared.connections as Json[]).map((row) => [row.connectionId, row]));
  assert.equal(departedById.get(f.ops.id)!.signedInBy, null, "null signedInByUserId serializes as null");
  assert.deepEqual(departedById.get(f.team.id)!.signedInBy, { userId: f.other.id, departed: true, displayName: "acct-other", signedInAt: null }, "departed (non-retired) signer keeps displayName with departed: true");
  await getDb().update(users).set({ retiredAt: new Date() }).where(eq(users.id, f.other.id));
  const authRetired = await call(app.baseUrl, f, "GET", `/servers/${f.app.id}/connection-authorization?agentId=${f.membersAgent.id}`, f.admin.email);
  const retiredById = new Map<string, Json>((authRetired.body.options.shared.connections as Json[]).map((row) => [row.connectionId, row]));
  assert.deepEqual(retiredById.get(f.team.id)!.signedInBy, { userId: f.other.id, departed: true, displayName: null, signedInAt: null }, "retired signer reports departed: true and displayName: null");
  await getDb().update(users).set({ retiredAt: null }).where(eq(users.id, f.other.id));
  await getDb().insert(serverMembers).values({ serverId: f.server.id, userId: f.other.id, role: "member" });

  // App explicitly off for the agent: account is null even when a personal grant exists.
  await getDb().insert(managedMcpAssignments).values({
    serverId: f.server.id,
    agentId: f.membersAgent.id,
    mcpServerId: f.app.id,
    enabled: false,
    connectionMode: "default",
  });
  assert.equal((await catalogApp(f.admin.email, f.membersAgent.id)).account, null, "switched-off App reports account: null");
  assert.equal((await catalogApp(f.other.email, f.membersAgent.id)).account, null, "switched-off App reports account: null to personal owner too");
});

test("#wg-apps-ux:#49 item 1: every viewer gets why the App can't be used (off, needs sign-in, can't connect), without the account", async ({ app }) => {
  const f = await seed();
  await setFlag(true);
  const reasonAs = async (email: string) => {
    const list = await call(app.baseUrl, f, "GET", "/apps", email);
    assert.equal(list.status, 200);
    const item = (list.body.apps as Json[]).find((entry) => entry.id === f.app.id)!;
    const view = await call(app.baseUrl, f, "GET", `/apps/${f.app.id}`, email);
    assert.equal(view.status, 200);
    assert.equal(item.status.reason, view.body.server.health.reason, "the list and the view agree");
    return { reason: item.status.reason as string | null, defaultStatus: item.status.defaultConnectionStatus };
  };
  // A ready shared default, a clean check: usable for everyone.
  assert.deepEqual(await reasonAs(f.member.email), { reason: null, defaultStatus: null });

  // The default's sign-in expired, and the check that found it failed: "sign-in expired", not "can't connect".
  await getDb().update(managedMcpCredentials).set({ authStatus: "expired" }).where(eq(managedMcpCredentials.id, f.team.id));
  await getDb().update(managedMcpServers).set({ lastCheckedAt: new Date(), lastCheckError: "Sign in again" }).where(eq(managedMcpServers.id, f.app.id));
  assert.deepEqual(await reasonAs(f.member.email), { reason: "sign_in_expired", defaultStatus: null }, "a member gets the reason, never the default's status");
  assert.deepEqual(await reasonAs(f.admin.email), { reason: "sign_in_expired", defaultStatus: "expired" });
  // A member with their own ready account can use it; another member still can't.
  const mine = await personalConnection(f, f.member.id, "Mine");
  assert.equal((await reasonAs(f.member.email)).reason, null);
  assert.equal((await reasonAs(f.other.email)).reason, "sign_in_expired");
  // Signed out (nobody's sign-in left): "needs sign-in"; a failed sign-in again that keeps the signer is still lapsed.
  await getDb().update(managedMcpCredentials).set({ authStatus: "needs_auth", signedInByUserId: null }).where(eq(managedMcpCredentials.id, f.team.id));
  assert.equal((await reasonAs(f.other.email)).reason, "needs_sign_in");
  await getDb().update(managedMcpCredentials).set({ authStatus: "error", signedInByUserId: f.owner.id }).where(eq(managedMcpCredentials.id, f.team.id));
  assert.equal((await reasonAs(f.other.email)).reason, "sign_in_expired");
  // With no default, the viewer's own lapsed account says "expired" to them alone.
  await getDb().update(managedMcpCredentials).set({ isServerDefault: false }).where(eq(managedMcpCredentials.id, f.team.id));
  await getDb().update(managedMcpCredentials).set({ authStatus: "expired" }).where(eq(managedMcpCredentials.id, mine.id));
  assert.equal((await reasonAs(f.member.email)).reason, "sign_in_expired");
  assert.equal((await reasonAs(f.other.email)).reason, "needs_sign_in");
  // An API-key App without a ready key: "needs an API key".
  await getDb().update(managedMcpServers).set({ authMode: "headers" }).where(eq(managedMcpServers.id, f.app.id));
  assert.equal((await reasonAs(f.other.email)).reason, "needs_api_key");
  await getDb().update(managedMcpServers).set({ authMode: "oauth" }).where(eq(managedMcpServers.id, f.app.id));

  // Signed in again, but the server doesn't answer: "can't connect".
  await getDb().update(managedMcpCredentials).set({ authStatus: "ready", isServerDefault: true }).where(eq(managedMcpCredentials.id, f.team.id));
  await getDb().update(managedMcpServers).set({ lastCheckError: "MCP server could not be reached" }).where(eq(managedMcpServers.id, f.app.id));
  assert.equal((await reasonAs(f.other.email)).reason, "unreachable");

  // Turned off beats both.
  await getDb().update(managedMcpServers).set({ enabled: false }).where(eq(managedMcpServers.id, f.app.id));
  assert.equal((await reasonAs(f.other.email)).reason, "disabled");
});

test("#wg-apps-ux:#49 item 3: someone other than an agent's owner turning its App off or taking an account off it tells the owner, in fixed words", async ({ app }) => {
  const f = await seed();
  await setFlag(true);
  // The outbox has no insertion order to read back: each step asks for the notices it added.
  const seen = new Set<string>();
  const newNotices = async () => (await notices("mcp_agent_revoked:"))
    .filter((notice) => !seen.has(notice.eventKey) && seen.add(notice.eventKey))
    .map((notice) => {
      const payload = notice.payload as Json;
      return { receiverId: notice.receiverId, titleKey: payload.titleKey, titleArgs: payload.titleArgs, bodyArgs: payload.bodyArgs, title: payload.title, body: payload.body };
    });
  const agentName = (agent: { name: string; displayName: string | null }) => agent.displayName || agent.name;

  // An admin turns Docs off for the member's agent (Agent profile › Apps revoke, the App detail's switch).
  assert.equal((await call(app.baseUrl, f, "PUT", `/agents/${f.membersAgent.id}/assignments/${f.app.id}`, f.admin.email, { enabled: false })).status, 200);
  assert.deepEqual(await newNotices(), [{
    receiverId: f.member.id,
    titleKey: "push.title.mcp_agent_app_revoked",
    titleArgs: [agentName(f.membersAgent), "Docs"],
    bodyArgs: ["acct-admin", "Docs", agentName(f.membersAgent), "MCP Accounts"],
    title: `${agentName(f.membersAgent)} can no longer use Docs`,
    body: `acct-admin turned off Docs for ${agentName(f.membersAgent)} on MCP Accounts.`,
  }]);
  // Turning it off again took nothing away: no second notice.
  assert.equal((await call(app.baseUrl, f, "PUT", `/agents/${f.membersAgent.id}/assignments/${f.app.id}`, f.admin.email, { enabled: false })).status, 200);
  assert.deepEqual(await newNotices(), []);
  // The owner turning off their own agent's App is told nothing; nor is anyone for an assignment that leaves it on.
  const membersSecond = await createAgent(f.server.id, `MembersTwo${f.suffix}`, { runtime: "claude", model: "sonnet", creatorType: "user", creatorId: f.member.id });
  assert.equal((await call(app.baseUrl, f, "PUT", `/agents/${membersSecond.id}/assignments/${f.app.id}`, f.member.email, { enabled: false })).status, 200);
  // A legacy personal assistant's Apps are changed by nobody here, its owner included (#proj-assistant:#41).
  assert.equal((await call(app.baseUrl, f, "PUT", `/agents/${f.membersAssistant.id}/assignments/${f.app.id}`, f.member.email, { enabled: false })).status, 403);
  assert.equal((await call(app.baseUrl, f, "PUT", `/agents/${f.othersAgent.id}/assignments/${f.app.id}`, f.admin.email, { enabled: true })).status, 200);
  assert.deepEqual(await newNotices(), []);
  // The bulk save, too.
  assert.equal((await call(app.baseUrl, f, "PUT", `/agents/${f.othersAgent.id}/assignments`, f.admin.email, { assignments: [{ mcpServerId: f.app.id, enabled: false }] })).status, 200);
  assert.deepEqual((await newNotices()).map((notice) => [notice.receiverId, notice.titleKey]), [[f.other.id, "push.title.mcp_agent_app_revoked"]]);

  // The other member gives their own account to the member's agent, then takes it back: the member is told.
  await call(app.baseUrl, f, "PUT", `/agents/${f.membersAgent.id}/assignments/${f.app.id}`, f.admin.email, { enabled: true });
  const theirs = await personalConnection(f, f.other.id, "Theirs");
  assert.equal((await call(app.baseUrl, f, "PUT", `/connections/${theirs.id}/agents/${f.membersAgent.id}`, f.other.email)).status, 200);
  assert.equal((await call(app.baseUrl, f, "DELETE", `/connections/${theirs.id}/agents/${f.membersAgent.id}`, f.other.email)).status, 200);
  assert.deepEqual(await newNotices(), [{
    receiverId: f.member.id,
    titleKey: "push.title.mcp_agent_account_revoked",
    titleArgs: [agentName(f.membersAgent), "acct-other", "Docs"],
    bodyArgs: ["acct-other", "MCP Accounts", agentName(f.membersAgent)],
    title: `${agentName(f.membersAgent)} can no longer use acct-other’s Docs account`,
    body: `acct-other took it back on MCP Accounts. ${agentName(f.membersAgent)} uses the shared account, if there is one.`,
  }]);
  // Taking it back from their own agent tells nobody.
  assert.equal((await call(app.baseUrl, f, "PUT", `/connections/${theirs.id}/agents`, f.other.email, { agentIds: [f.othersAgent.id, f.membersAgent.id] })).status, 200);
  assert.equal((await call(app.baseUrl, f, "PUT", `/connections/${theirs.id}/agents`, f.other.email, { agentIds: [f.membersAgent.id] })).status, 200);
  assert.deepEqual(await newNotices(), []);

  // An admin removes that account: the member's agent loses it (the member is told); the other member,
  // whose account it was, gets their own "removed your account" notice instead.
  assert.equal((await call(app.baseUrl, f, "PUT", `/connections/${theirs.id}/agents`, f.other.email, { agentIds: [f.membersAgent.id, f.othersAgent.id] })).status, 200);
  assert.equal((await call(app.baseUrl, f, "DELETE", `/connections/${theirs.id}`, f.admin.email)).status, 204);
  const removed = await newNotices();
  assert.deepEqual(removed.map((notice) => [notice.receiverId, notice.titleKey, notice.body]), [[
    f.member.id,
    "push.title.mcp_agent_account_revoked",
    `acct-admin removed acct-other’s Docs account on MCP Accounts. ${agentName(f.membersAgent)} uses the shared account, if there is one.`,
  ]]);
  assert.deepEqual((await notices("mcp_personal_revoked:")).map((notice) => notice.receiverId), [f.other.id]);

  // An admin signs out a member's account: the agent's owner reads "removed"; the account's owner
  // signing out their own (the grant stays, refused until they sign in again) tells nobody.
  const again = await personalConnection(f, f.other.id, "Again");
  assert.equal((await call(app.baseUrl, f, "PUT", `/connections/${again.id}/agents/${f.membersAgent.id}`, f.other.email)).status, 200);
  assert.equal((await call(app.baseUrl, f, "DELETE", `/apps/${f.app.id}/connections/${again.id}/oauth`, f.other.email)).status, 204);
  assert.deepEqual(await newNotices(), []);
  await getDb().update(managedMcpCredentials).set({ authStatus: "ready", encryptedOAuth: storage("Again-token"), signedInByUserId: f.other.id, authorizedEndpointUrl: ENDPOINT }).where(eq(managedMcpCredentials.id, again.id));
  assert.equal((await call(app.baseUrl, f, "DELETE", `/apps/${f.app.id}/connections/${again.id}/oauth`, f.admin.email)).status, 204);
  assert.deepEqual((await newNotices()).map((notice) => [notice.receiverId, notice.body]), [[
    f.member.id,
    `acct-admin removed acct-other’s Docs account on MCP Accounts. ${agentName(f.membersAgent)} uses the shared account, if there is one.`,
  ]]);

  // The account's owner deletes their own account: "took it back".
  const third = await personalConnection(f, f.other.id, "Third");
  assert.equal((await call(app.baseUrl, f, "PUT", `/connections/${third.id}/agents/${f.membersAgent.id}`, f.other.email)).status, 200);
  assert.equal((await call(app.baseUrl, f, "DELETE", `/connections/${third.id}`, f.other.email)).status, 204);
  assert.deepEqual((await newNotices()).map((notice) => [notice.receiverId, notice.body]), [[
    f.member.id,
    `acct-other took it back on MCP Accounts. ${agentName(f.membersAgent)} uses the shared account, if there is one.`,
  ]]);

  // An account taken off an agent whose App is turned off took nothing from it: no notice.
  const fourth = await personalConnection(f, f.other.id, "Fourth");
  assert.equal((await call(app.baseUrl, f, "PUT", `/connections/${fourth.id}/agents/${f.membersAgent.id}`, f.other.email)).status, 200);
  await getDb().update(managedMcpAssignments).set({ enabled: false }).where(and(eq(managedMcpAssignments.agentId, f.membersAgent.id), eq(managedMcpAssignments.mcpServerId, f.app.id)));
  assert.equal((await call(app.baseUrl, f, "DELETE", `/connections/${fourth.id}/agents/${f.membersAgent.id}`, f.other.email)).status, 200);
  assert.deepEqual(await newNotices(), []);

  // Only fixed words and names: no account label.
  assert.equal(JSON.stringify(await notices("mcp_agent_revoked:")).includes(LABEL), false);
});

test("#wg-apps-ux:#61 (Tenny dfd0b785, Warden 7294baba): a member's own sign-in keeps its tools on its account; only Agents on that account use them, and only while the App has none", async ({ app }) => {
  const f = await seed();
  await setFlag(true);
  await getDb().update(managedMcpServers).set({ membersCanConnect: true, toolCatalog: [] }).where(eq(managedMcpServers.id, f.app.id));
  const appRow = async () => (await getDb().select().from(managedMcpServers).where(eq(managedMcpServers.id, f.app.id)))[0]!;
  const credential = async (id: string) => (await getDb().select().from(managedMcpCredentials).where(eq(managedMcpCredentials.id, id)))[0]!;
  const versionBefore = (await appRow()).catalogVersion;

  // The member's own sign-in (the fake provider lists `search`): kept on the account, not the App.
  const personal = await startPersonal(app.baseUrl, f, f.member.email, { name: "Mine" });
  assert.equal(personal.started.status, 200);
  assert.equal((await personal.finish!("member-code")).status, 200);
  const mineId = personal.started.body.connectionId as string;
  assert.deepEqual((await credential(mineId)).toolCatalog?.map((tool) => tool.name), ["search"]);
  assert.deepEqual([(await appRow()).toolCatalog, (await appRow()).catalogVersion], [[], versionBefore], "the App's catalogue is untouched");
  assert.equal((await credential(f.team.id)).toolCatalog, null, "never on a shared Connection");
  await getDb().insert(managedMcpPersonalGrants)
    .values({ serverId: f.server.id, agentId: f.membersAgent.id, mcpServerId: f.app.id, connectionId: mineId, grantedByUserId: f.member.id })
    .onConflictDoNothing();

  const snapshotTools = async (agentId: string) => (await getManagedMcpRuntimeSnapshot(f.server.id, agentId)).tools
    .filter((tool) => tool.mcpServerId === f.app.id).map((tool) => tool.toolName);
  let calls = 0;
  const callOAuth = (async () => { calls += 1; return { content: [{ type: "text" as const, text: "ok" }], isError: false }; }) as unknown as Parameters<typeof executeManagedMcpCall>[4];
  const run = async (agentId: string, toolName: string) => executeManagedMcpCall(f.server.id, agentId, {
    mcpServerId: f.app.id, toolName, arguments: {}, expectedConfigVersion: (await appRow()).configVersion, expectedAssignmentVersion: 1,
  }, undefined, callOAuth);
  const refusedAs = async (agentId: string, toolName: string) => {
    const before = calls;
    await assert.rejects(run(agentId, toolName), (error: Error & { code?: string }) => error.code === "managed_mcp_tool_not_allowed");
    assert.equal(calls, before, "nothing reached the provider");
  };

  // The Agent on the member's account: that account's list. The owner's Agent, on the shared
  // default: the App's list only (none), never the member's.
  assert.deepEqual(await snapshotTools(f.membersAgent.id), ["search"]);
  assert.deepEqual(await snapshotTools(f.ownersAgent.id), []);
  await run(f.membersAgent.id, "search");
  assert.equal(calls, 1);
  await refusedAs(f.membersAgent.id, "delete_everything");
  await refusedAs(f.ownersAgent.id, "search");

  // allowed_tools only narrows: a list without `search` refuses it; unset allows the account's tools.
  await getDb().insert(managedMcpAssignments).values({ serverId: f.server.id, mcpServerId: f.app.id, agentId: f.membersAgent.id, allowedTools: ["other"] });
  assert.deepEqual(await snapshotTools(f.membersAgent.id), []);
  await refusedAs(f.membersAgent.id, "search");
  await refusedAs(f.membersAgent.id, "other");
  await getDb().update(managedMcpAssignments).set({ allowedTools: null })
    .where(and(eq(managedMcpAssignments.agentId, f.membersAgent.id), eq(managedMcpAssignments.mcpServerId, f.app.id)));
  await run(f.membersAgent.id, "search");
  assert.equal(calls, 2);

  // A shared sign-in records the App's list: the Agent on the member's account switches to it, and
  // its next config differs.
  const fingerprintBefore = await agentManagedMcpFingerprint(f.server.id, f.membersAgent.id);
  __setManagedMcpOAuthGatewayForTests({
    start: async (_endpoint, provider) => {
      provider.redirectToAuthorization(new URL(`https://auth.example.test/authorize?state=${encodeURIComponent(await provider.state!())}`));
      return "REDIRECT";
    },
    complete: async (_endpoint, provider, code) => {
      await provider.saveTokens({ access_token: `access-for-${code}`, token_type: "Bearer" });
      return { workspaceName: LABEL };
    },
    listTools: async () => [{ name: "app_search", inputSchema: { type: "object" } }],
  });
  const started = await call(app.baseUrl, f, "POST", `/apps/${f.app.id}/connections/oauth/start`, f.owner.email, { name: "Another shared" });
  assert.equal(started.status, 200);
  const state = new URL(started.body.authorizationUrl as string).searchParams.get("state")!;
  const cookie = started.headers.getSetCookie()[0]!.split(";")[0]!;
  assert.equal((await fetch(`${app.baseUrl}/api/mcp/oauth/callback?state=${encodeURIComponent(state)}&code=shared-code`, { headers: { Cookie: cookie } })).status, 200);
  assert.deepEqual((await appRow()).toolCatalog.map((tool) => tool.name), ["app_search"]);
  assert.deepEqual(await snapshotTools(f.membersAgent.id), ["app_search"]);
  await refusedAs(f.membersAgent.id, "search");
  assert.notEqual(await agentManagedMcpFingerprint(f.server.id, f.membersAgent.id), fingerprintBefore);

  // The owner's sign-out clears the account's list, and the Agent's next config differs again.
  const fingerprintSignedIn = await agentManagedMcpFingerprint(f.server.id, f.membersAgent.id);
  assert.equal((await call(app.baseUrl, f, "DELETE", `/apps/${f.app.id}/connections/${mineId}/oauth`, f.member.email)).status, 204);
  assert.equal((await credential(mineId)).toolCatalog, null);
  assert.notEqual(await agentManagedMcpFingerprint(f.server.id, f.membersAgent.id), fingerprintSignedIn);
});

/* ------------------------------------------------------------------ #wg-apps-ux:#61: whom a member's own account goes to */

test("#61 rule: own / direct / refused (another member's account; App off for someone else's agent always, for one's own by the switch); the giver's role is never read", () => {
  // The row as stored: the rule must not read `assistantOwnerUserId` (#proj-assistant:#41).
  const agent: McpAgentOwnerFacts & { assistantOwnerUserId: string | null } = { creatorType: "user", creatorId: "creator", assistantOwnerUserId: null };
  const none: McpAccountInUseFacts = { used: null, explicitlyOff: false };
  const shared: McpAccountInUseFacts = { used: { connectionId: "team", ownerKind: "shared", ownerUserId: null }, explicitlyOff: false };
  const alices: McpAccountInUseFacts = { used: { connectionId: "alice", ownerKind: "personal", ownerUserId: "alice" }, explicitlyOff: false };
  const givers: McpAccountInUseFacts = { used: { connectionId: "mine-2", ownerKind: "personal", ownerUserId: "giver" }, explicitlyOff: false };
  const off: McpAccountInUseFacts = { ...none, explicitlyOff: true };
  const classify = (giverUserId: string, inUse: McpAccountInUseFacts, membersCanConnect = false, who: typeof agent = agent) =>
    classifyPersonalGrantTarget({ giverUserId, agent: who, inUse, membersCanConnect });
  assert.deepEqual(classify("creator", shared), { kind: "own" });
  // #proj-assistant:#41: `assistantOwnerUserId` is never read; only the human creator makes an Agent one's own.
  assert.deepEqual(classify("pa-owner", shared, false, { ...agent, assistantOwnerUserId: "pa-owner" }), { kind: "direct" }, "a legacy assistant is not its owner's own");
  assert.deepEqual(classify("creator", none, false, { ...agent, assistantOwnerUserId: "pa-owner" }), { kind: "own" }, "only the creator counts");
  assert.deepEqual(classify("giver", none), { kind: "direct" });
  assert.deepEqual(classify("giver", shared), { kind: "direct" }, "personal over shared: nobody asked");
  assert.deepEqual(classify("giver", givers), { kind: "direct" }, "on another of the giver's own accounts");
  assert.deepEqual(classify("giver", alices), { kind: "refused", reason: "uses_another_personal_account" });
  assert.deepEqual(classify("creator", alices), { kind: "refused", reason: "uses_another_personal_account" }, "never moved, one's own agent included");
  assert.deepEqual(classify("giver", off, true), { kind: "refused", reason: "app_off_for_agent" }, "someone else's: whatever the switch");
  assert.deepEqual(classify("giver", off, false), { kind: "refused", reason: "app_off_for_agent" });
  assert.deepEqual(classify("creator", off, true), { kind: "own" }, "one's own: the switch decides");
  assert.deepEqual(classify("creator", off, false), { kind: "refused", reason: "app_off_for_agent" });
  assert.deepEqual(
    [[true, true], [true, false], [false, true], [false, false]].map(([ownAgent, membersCanConnect]) => appOffForAgentAllowsGive({ ownAgent: ownAgent!, membersCanConnect: membersCanConnect! })),
    [true, false, false, false],
  );
});

test("#61 (a): someone else's agent on the shared account, a legacy pin or none is given directly; its creator and the admins are told, never a label", async ({ app }) => {
  const f = await seed();
  await setFlag(true);
  const mine = await personalConnection(f, f.member.id, "Mine");
  // On the shared default; pinned to Ops (a legacy pin); on no account (a new agent of the other member, with the default gone below).
  assert.equal((await call(app.baseUrl, f, "PUT", `/connections/${f.ops.id}/agents`, f.admin.email, { agentIds: [f.ownersAgent.id] })).status, 200);
  assert.equal(await admittedMcpConnectionId(getDb(), f.server.id, f.othersAgent.id, f.app.id), f.team.id);
  const given = await call(app.baseUrl, f, "PUT", `/connections/${mine.id}/agents`, f.member.email, { agentIds: [f.othersAgent.id, f.ownersAgent.id] });
  assert.equal(given.status, 200, JSON.stringify(given.body));
  assert.deepEqual([given.body.added.sort(), given.body.notGiven], [[f.othersAgent.id, f.ownersAgent.id].sort(), []]);
  assert.equal(await admittedMcpConnectionId(getDb(), f.server.id, f.othersAgent.id, f.app.id), mine.id, "personal over shared");
  assert.equal(await admittedMcpConnectionId(getDb(), f.server.id, f.ownersAgent.id, f.app.id), mine.id, "personal over a legacy pin");
  const told = await notices("mcp_personal_grant:");
  assert.deepEqual(told.filter((notice) => notice.eventKey.endsWith(f.othersAgent.id)).map((notice) => notice.receiverId).sort(), [f.other.id, f.owner.id, f.admin.id].sort(), "its creator and the admins");
  assert.deepEqual(told.filter((notice) => notice.eventKey.endsWith(f.ownersAgent.id)).map((notice) => notice.receiverId).sort(), [f.owner.id, f.admin.id].sort());
  assert.match(JSON.stringify(told.find((notice) => notice.receiverId === f.other.id)!.payload), /now uses acct-member's own Docs account/u);

  await getDb().update(managedMcpCredentials).set({ isServerDefault: false }).where(eq(managedMcpCredentials.id, f.team.id));
  const fresh = await createAgent(f.server.id, `Fresh${f.suffix}`, { runtime: "claude", model: "sonnet", creatorType: "user", creatorId: f.other.id });
  assert.equal(await admittedMcpConnectionId(getDb(), f.server.id, fresh.id, f.app.id), null);
  assert.deepEqual((await call(app.baseUrl, f, "PUT", `/connections/${mine.id}/agents/${fresh.id}`, f.member.email)).body.added, [fresh.id]);
  assert.equal(await admittedMcpConnectionId(getDb(), f.server.id, fresh.id, f.app.id), mine.id);
});

test("#61 (b): the App off for an agent: someone else's is refused (app_off_for_agent) whatever the switch; one's own is given only while members can connect", async ({ app }) => {
  const f = await seed();
  await setFlag(true);
  const mine = await personalConnection(f, f.member.id, "Mine");
  for (const agentId of [f.othersAgent.id, f.membersAgent.id]) {
    assert.equal((await call(app.baseUrl, f, "PUT", `/agents/${agentId}/assignments/${f.app.id}`, f.admin.email, { enabled: false })).status, 200);
  }
  const give = (agentId: string) => call(app.baseUrl, f, "PUT", `/connections/${mine.id}/agents/${agentId}`, f.member.email);
  const membersCanConnect = (on: boolean) => getDb().update(managedMcpServers).set({ membersCanConnect: on }).where(eq(managedMcpServers.id, f.app.id));

  await membersCanConnect(false);
  assert.deepEqual((await give(f.othersAgent.id)).body.notGiven, [{ agentId: f.othersAgent.id, reason: "app_off_for_agent" }]);
  assert.deepEqual((await give(f.membersAgent.id)).body.notGiven, [{ agentId: f.membersAgent.id, reason: "app_off_for_agent" }]);
  assert.equal((await grantsOf(f)).size, 0, "nothing written");

  await membersCanConnect(true);
  const others = await give(f.othersAgent.id);
  assert.deepEqual([others.body.added, others.body.notGiven], [[], [{ agentId: f.othersAgent.id, reason: "app_off_for_agent" }]], "someone else's: still refused");
  const own = await give(f.membersAgent.id);
  assert.deepEqual([own.body.added, own.body.notGiven], [[f.membersAgent.id], []], "one's own: the switch decides");
  assert.deepEqual([...(await grantsOf(f)).keys()], [f.membersAgent.id]);
  assert.equal((await notices("mcp_personal_grant:")).length, 0, "nobody told: refused, or one's own");
});

test("#61 (c): an agent on Alice's account: Bob is refused and nothing changes; once Alice, an admin or its creator takes it back, Bob can give it", async ({ app }) => {
  const f = await seed();
  await setFlag(true);
  const carol = await seedUser("acct-carol");
  await addMember(f.server.id, carol.id, "member");
  const carols = await createAgent(f.server.id, `CarolsBot${f.suffix}`, { runtime: "claude", model: "sonnet", creatorType: "user", creatorId: carol.id });
  const alices = await personalConnection(f, f.other.id, "Alice's");
  const bobs = await personalConnection(f, f.member.id, "Bob's");
  const give = (email: string, connectionId: string) => call(app.baseUrl, f, "PUT", `/connections/${connectionId}/agents/${carols.id}`, email);

  for (const taker of [f.other, f.admin, carol]) {
    assert.deepEqual((await give(f.other.email, alices.id)).body.added, [carols.id], "Alice gives hers");
    const beforeNotices = (await notices("mcp_")).length;
    const refused = await give(f.member.email, bobs.id);
    assert.equal(refused.status, 200, JSON.stringify(refused.body));
    assert.deepEqual([refused.body.added, refused.body.moved, refused.body.notGiven], [[], [], [{ agentId: carols.id, reason: "uses_another_personal_account" }]]);
    assert.equal((await grantsOf(f)).get(carols.id), alices.id, "never moved");
    assert.equal(await admittedMcpConnectionId(getDb(), f.server.id, carols.id, f.app.id), alices.id);
    assert.equal((await notices("mcp_")).length, beforeNotices, "nobody told");
    // Alice giving the account it already has: a no-op.
    const again = await give(f.other.email, alices.id);
    assert.deepEqual([again.body.added, again.body.notGiven], [[], []]);

    const taken = await call(app.baseUrl, f, "DELETE", `/connections/${alices.id}/agents/${carols.id}`, taker.email);
    assert.equal(taken.status, 200, JSON.stringify(taken.body));
    assert.deepEqual(taken.body.removed, [carols.id]);
    const given = await give(f.member.email, bobs.id);
    assert.deepEqual([given.body.added, given.body.notGiven], [[carols.id], []], `after ${taker.displayName} took it back`);
    assert.equal(await admittedMcpConnectionId(getDb(), f.server.id, carols.id, f.app.id), bobs.id);
    assert.equal((await call(app.baseUrl, f, "DELETE", `/connections/${bobs.id}/agents/${carols.id}`, f.member.email)).status, 200);
  }
});

test("#61: who may take a member's account off an agent, and what they learn; the owner and the agent's creator are told", async ({ app }) => {
  const f = await seed();
  await setFlag(true);
  const others = await personalConnection(f, f.other.id, "Other's");
  assert.deepEqual((await call(app.baseUrl, f, "PUT", `/connections/${others.id}/agents`, f.other.email, { agentIds: [f.membersAgent.id, f.othersAgent.id, f.ownersAgent.id] })).body.added.length, 3);
  const bystander = await seedUser("acct-bystander");
  await addMember(f.server.id, bystander.id, "member");
  const del = (agentId: string, email: string) => call(app.baseUrl, f, "DELETE", `/connections/${others.id}/agents/${agentId}`, email);

  // A bystander: 404, nothing read; a creator asking about their agent not on it: 404.
  const byBystander = await del(f.membersAgent.id, bystander.email);
  assert.deepEqual([byBystander.status, byBystander.body.agentIds], [404, undefined]);
  const membersSecond = await createAgent(f.server.id, `MembersTwo${f.suffix}`, { runtime: "claude", model: "sonnet", creatorType: "user", creatorId: f.member.id });
  const notOn = await del(membersSecond.id, f.member.email);
  assert.deepEqual([notOn.status, notOn.body.agentIds], [404, undefined]);
  assert.equal((await grantsOf(f)).size, 3);

  // The creator takes it off their agent: they learn only that one; the owner is told.
  const byCreator = await del(f.membersAgent.id, f.member.email);
  assert.equal(byCreator.status, 200, JSON.stringify(byCreator.body));
  assert.deepEqual([byCreator.body.removed, byCreator.body.agentIds], [[f.membersAgent.id], []]);
  assert.deepEqual((await notices("mcp_personal_taken_back:")).map((notice) => notice.receiverId), [f.other.id]);
  const again = await del(f.membersAgent.id, f.member.email);
  assert.deepEqual([again.status, again.body.agentIds], [404, undefined]);

  // An admin takes it off the owner's agent: the account's owner and the agent's creator are told.
  const byAdmin = await del(f.ownersAgent.id, f.admin.email);
  assert.deepEqual([byAdmin.status, byAdmin.body.removed, byAdmin.body.agentIds], [200, [f.ownersAgent.id], []]);
  assert.deepEqual((await notices("mcp_personal_taken_back:")).map((notice) => notice.receiverId), [f.other.id, f.other.id]);
  assert.deepEqual((await notices("mcp_agent_revoked:account:")).map((notice) => notice.receiverId), [f.owner.id], "the agent's creator");

  // The owner reads the whole list.
  const byOwner = await call(app.baseUrl, f, "PUT", `/connections/${others.id}/agents`, f.other.email, { agentIds: [f.othersAgent.id, membersSecond.id] });
  assert.deepEqual(byOwner.body.agentIds.sort(), [f.othersAgent.id, membersSecond.id].sort());
  // Their own legacy personal assistant is no agent to them (#proj-assistant:#41).
  assert.equal((await call(app.baseUrl, f, "PUT", `/connections/${others.id}/agents`, f.other.email, { agentIds: [f.othersAssistant.id] })).status, 404);
});

test("#61: every give and take-back is audited with the actor, the agent, the App and the account kind; no notice or audit entry carries the account label or an email", async ({ app }) => {
  const f = await seed();
  await setFlag(true);
  const mine = await personalConnection(f, f.member.id, "Mine");
  assert.equal((await call(app.baseUrl, f, "PUT", `/connections/${mine.id}/agents/${f.othersAgent.id}`, f.member.email)).status, 200);
  assert.equal((await call(app.baseUrl, f, "PUT", `/connections/${mine.id}/agents/${f.ownersAgent.id}`, f.member.email)).status, 200);
  assert.equal((await call(app.baseUrl, f, "DELETE", `/connections/${mine.id}/agents/${f.othersAgent.id}`, f.member.email)).status, 200, "by its owner");
  assert.equal((await call(app.baseUrl, f, "DELETE", `/connections/${mine.id}/agents/${f.ownersAgent.id}`, f.admin.email)).status, 200, "by an admin");
  assert.equal((await call(app.baseUrl, f, "PUT", `/connections/${f.ops.id}/agents`, f.admin.email, { agentIds: [f.othersAgent.id] })).status, 200, "a shared pin");

  const rows = await audit(f, "mcp_connection.agents_changed");
  const facts = rows.map((row) => {
    const metadata = row.metadata as Json;
    return [row.actorId, metadata.appId, metadata.ownerKind, metadata.added, metadata.removed];
  });
  assert.deepEqual(facts, [
    [f.member.id, f.app.id, "personal", [f.othersAgent.id], []],
    [f.member.id, f.app.id, "personal", [f.ownersAgent.id], []],
    [f.member.id, f.app.id, "personal", [], [f.othersAgent.id]],
    [f.admin.id, f.app.id, "personal", [], [f.ownersAgent.id]],
    [f.admin.id, f.app.id, "shared", [f.othersAgent.id], []],
  ]);
  assert.equal((rows[3]!.metadata as Json).via, "take_back");
  const everything = JSON.stringify({ rows, notices: await notices("mcp_") });
  assert.equal(everything.includes(LABEL), false, "no account label");
  for (const user of [f.owner, f.admin, f.member, f.other]) assert.equal(everything.includes(user.email), false, "no email");
  assert.ok((await notices("mcp_")).length >= 4, "the notices were checked");
});

test("#61 (Tenny 858e197a, round 2): with the account model on, an admin-excluded agent's member account is used and counts: another member's give is refused, the grant stays", async ({ app }) => {
  const f = await seed();
  await setFlag(true);
  const setModel = (on: boolean) => getDb().insert(featureFlags)
    .values({ key: MCP_ACCOUNT_MODEL_FEATURE_FLAG_KEY, randomizationUnit: "server", salt: "test", defaultEnabled: on })
    .onConflictDoUpdate({ target: featureFlags.key, set: { defaultEnabled: on } });
  try {
    await setModel(true);
    // Round 2 (cindyz 8999b277): an admin's exclusion only keeps the default shared account away, so
    // Bob's account given to the agent is used, members_can_connect or not.
    await getDb().update(managedMcpServers).set({ membersCanConnect: false }).where(eq(managedMcpServers.id, f.app.id));
    const bobs = await personalConnection(f, f.other.id, "Bobs");
    const alices = await personalConnection(f, f.member.id, "Alices");
    await getDb().insert(managedMcpPersonalGrants).values({ serverId: f.server.id, agentId: f.ownersAgent.id, mcpServerId: f.app.id, connectionId: bobs.id, grantedByUserId: f.other.id });
    await getDb().insert(managedMcpAppExclusions).values({ serverId: f.server.id, mcpServerId: f.app.id, agentId: f.ownersAgent.id, source: "admin", excludedByUserId: f.owner.id });
    assert.equal(await admittedMcpConnectionId(getDb(), f.server.id, f.ownersAgent.id, f.app.id), bobs.id, "excluded from the default; Bob's account is used");

    const given = await call(app.baseUrl, f, "PUT", `/connections/${alices.id}/agents/${f.ownersAgent.id}`, f.member.email);
    assert.deepEqual(given.body.notGiven, [{ agentId: f.ownersAgent.id, reason: "uses_another_personal_account" }], JSON.stringify(given.body));
    assert.equal((await grantsOf(f)).get(f.ownersAgent.id), bobs.id, "Bob's grant stays");
  } finally {
    await setModel(false);
  }
});
