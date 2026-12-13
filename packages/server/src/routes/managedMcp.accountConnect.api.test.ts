import assert from "node:assert/strict";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { afterAll, afterEach, beforeAll, beforeEach, vi } from "vitest";
import { and, asc, eq } from "drizzle-orm";
import { MCP_DESKTOP_APP_COMPLETION_FEATURE_FLAG_KEY } from "@botiverse/raft-shared";

import { getDb } from "../db/index";
import {
  agents,
  featureFlags,
  integrationAuditEvents,
  managedMcpAppAccounts,
  managedMcpCredentials,
  managedMcpPersonalGrants,
  managedMcpServers,
  serverMembers,
  users,
} from "../db/schema";
import { createApiTest } from "../test/integration/apiTest";
import { fixturePasswordHash, tokenForHuman } from "../test/integration/credentials";
import { addMember, createServer } from "../services/serverService";
import { createAgent } from "../services/agentService";
import { decryptManagedMcpHeaders, encryptManagedMcpHeaders, encryptManagedMcpSecret } from "../services/managedMcpCredentialService";
import { __setManagedMcpOAuthGatewayForTests, APP_OAUTH_STATUS_FOR_CONNECTION } from "../services/managedMcpOAuthService";
import { isMcpPersonalAccountTaken, isMcpSharedAccountTaken } from "../services/managedMcpAccountModel";
import { admittedMcpConnectionId } from "../services/managedMcpService";
import { __mirrorSharedAccountAsDefaultForTests } from "../services/managedMcpAccountApi";
import { MCP_ACCOUNT_MODEL_FEATURE_FLAG_KEY, MCP_PERSONAL_ACCOUNTS_FEATURE_FLAG_KEY } from "../services/featureFlagService";

// #wg-apps-ux:#61 PR C part 2: POST /api/mcp/apps/:appId/accounts (shared: admin only, API key or
// OAuth, replaces the shared account; personal: once per person, OAuth), the desktop app's launchUrl
// on these starts, a personal sign-in's `result` on its attempt (its starter only), and that an API
// key is never echoed, logged or audited.

// The API-key handshake: no network in tests. Records the keys it was offered, to prove the key
// reached the handshake and nowhere else.
const handshakes = vi.hoisted(() => ({ keys: [] as string[], during: null as null | (() => Promise<void>) }));
vi.mock("../services/managedMcpGateway", async (importOriginal) => {
  const original = await importOriginal<typeof import("../services/managedMcpGateway")>();
  return {
    ...original,
    listManagedMcpTools: async (_endpoint: string, headers: Record<string, string>) => {
      handshakes.keys.push(...Object.values(headers));
      if (handshakes.during) await handshakes.during();
      return [{ name: "lookup", description: "Look up", inputSchema: { type: "object" } }];
    },
  };
});

const test = createApiTest({ humanActivityMuteFlagDefaultEnabled: true });

const ENDPOINT = "https://docs-account-connect.example.test/mcp";
const KEY_ONE = "sk-first-secret-value";
const KEY_TWO = "sk-second-secret-value";
const originalCredentialKey = process.env.SLOCK_MCP_CREDENTIAL_KEY;
beforeAll(() => {
  process.env.SLOCK_MCP_CREDENTIAL_KEY = Buffer.alloc(32, 13).toString("base64");
});
afterAll(() => {
  if (originalCredentialKey === undefined) delete process.env.SLOCK_MCP_CREDENTIAL_KEY;
  else process.env.SLOCK_MCP_CREDENTIAL_KEY = originalCredentialKey;
});
beforeEach(() => {
  handshakes.keys = [];
  handshakes.during = null;
  __setManagedMcpOAuthGatewayForTests({
    start: async (_endpoint, provider) => {
      provider.redirectToAuthorization(new URL(`https://auth.example.test/authorize?state=${encodeURIComponent(await provider.state!())}`));
      return "REDIRECT";
    },
    complete: async (_endpoint, provider, code) => {
      await provider.saveTokens({ access_token: `access-for-${code}`, token_type: "Bearer" });
      return { workspaceName: "member-workspace" };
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

async function setFlag(key: string, on: boolean): Promise<void> {
  await getDb().insert(featureFlags)
    .values({ key, randomizationUnit: "server", salt: "test", defaultEnabled: on })
    .onConflictDoUpdate({ target: featureFlags.key, set: { defaultEnabled: on } });
}

async function seed() {
  const suffix = randomUUID().slice(0, 6);
  const owner = await seedUser("connect-owner");
  const admin = await seedUser("connect-admin");
  const member = await seedUser("connect-member");
  const other = await seedUser("connect-other");
  const server = await createServer("MCP Account Connect", `mcp-connect-${suffix}`, owner.id);
  await addMember(server.id, admin.id, "admin");
  await addMember(server.id, member.id, "member");
  await addMember(server.id, other.id, "member");
  const membersAgent = await createAgent(server.id, `MembersBot${suffix}`, { runtime: "claude", model: "sonnet", creatorType: "user", creatorId: member.id });
  const othersAgent = await createAgent(server.id, `OthersBot${suffix}`, { runtime: "claude", model: "sonnet", creatorType: "user", creatorId: other.id });
  const othersAssistant = await createAgent(server.id, `OthersPA${suffix}`, { runtime: "claude", model: "sonnet", creatorType: "user", creatorId: other.id });
  await getDb().update(agents).set({ assistantOwnerUserId: other.id }).where(eq(agents.id, othersAssistant.id));
  const [keyApp, oauthApp] = await getDb().insert(managedMcpServers).values([
    { serverId: server.id, name: "Keys", endpointUrl: ENDPOINT, authMode: "headers", sourceKind: "url", requiredHeaderNames: ["X-Api-Key"], oauthStatus: "connected" },
    { serverId: server.id, name: "Docs", endpointUrl: ENDPOINT, authMode: "oauth", sourceKind: "url", oauthStatus: "connected", membersCanConnect: true },
  ]).returning();
  await setFlag(MCP_ACCOUNT_MODEL_FEATURE_FLAG_KEY, true);
  await setFlag(MCP_PERSONAL_ACCOUNTS_FEATURE_FLAG_KEY, true);
  return { suffix, owner, admin, member, other, server, keyApp: keyApp!, oauthApp: oauthApp!, membersAgent, othersAgent, othersAssistant };
}
type Seeded = Awaited<ReturnType<typeof seed>>;

async function call(baseUrl: string, f: Seeded, method: string, path: string, auth: { email?: string; token?: string }, body?: unknown, extra: Record<string, string> = {}) {
  const token = auth.token ?? await tokenForHuman(auth.email!);
  const res = await fetch(`${baseUrl}/api/mcp${path}`, {
    method,
    headers: { Authorization: `Bearer ${token}`, "X-Server-Id": f.server.id, "Content-Type": "application/json", ...extra },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  const text = await res.text();
  return { status: res.status, text, body: (text ? JSON.parse(text) : null) as Json, headers: res.headers };
}

async function audit(f: Seeded, eventType: string) {
  return getDb().select().from(integrationAuditEvents)
    .where(and(eq(integrationAuditEvents.serverId, f.server.id), eq(integrationAuditEvents.eventType, eventType)))
    .orderBy(asc(integrationAuditEvents.createdAt), asc(integrationAuditEvents.id));
}

async function login(baseUrl: string, email: string): Promise<string> {
  const response = await fetch(`${baseUrl}/api/auth/login`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ email, password: "password123" }),
  });
  assert.equal(response.status, 200);
  return (await response.json() as { accessToken: string }).accessToken;
}

function appCompletion() {
  const verifier = randomBytes(32).toString("base64url");
  const challenge = createHash("sha256").update(verifier).digest("base64url");
  return { codeChallenge: challenge, codeChallengeMethod: "S256", loopback: { host: "127.0.0.1", port: 40_000 + Math.floor(Math.random() * 20_000) } };
}

test("shared API key: an admin connects it, then replaces it; never echoed or audited; the old default column follows", async ({ app }) => {
  const f = await seed();
  const path = `/apps/${f.keyApp.id}/accounts`;
  const shared = (email: string, key: string, label?: string) => call(app.baseUrl, f, "POST", path, { email }, { kind: "shared", headers: { "X-Api-Key": key }, ...(label ? { label } : {}) });

  // Admin only: a member, even with members_can_connect on, never opens the shared account.
  await getDb().update(managedMcpServers).set({ membersCanConnect: true }).where(eq(managedMcpServers.id, f.keyApp.id));
  assert.equal((await shared(f.member.email, KEY_ONE)).status, 403);
  assert.deepEqual(handshakes.keys, [], "a refused caller's key reaches nothing");

  const created = await shared(f.admin.email, KEY_ONE);
  assert.equal(created.status, 201, created.text);
  assert.deepEqual(Object.keys(created.body), ["accountId"]);
  assert.ok(!created.text.includes(KEY_ONE), "never echoed");
  const accountId = created.body.accountId as string;
  const [row] = await getDb().select().from(managedMcpCredentials).where(eq(managedMcpCredentials.id, accountId));
  assert.equal(row!.isServerDefault, true, "dual-write: the shared account is the old default");
  assert.equal(row!.ownerKind, "shared");
  assert.equal(row!.accountLabel, "API key", "a fixed name when none is typed");
  assert.deepEqual(decryptManagedMcpHeaders(row!.encryptedHeaders!), { "X-Api-Key": KEY_ONE });
  const [account] = await getDb().select().from(managedMcpAppAccounts).where(and(eq(managedMcpAppAccounts.mcpServerId, f.keyApp.id), eq(managedMcpAppAccounts.kind, "shared")));
  assert.equal(account!.connectionId, accountId);
  const [appRow] = await getDb().select().from(managedMcpServers).where(eq(managedMcpServers.id, f.keyApp.id));
  assert.deepEqual(appRow!.toolCatalog.map((tool) => tool.name), ["lookup"], "the App's tools from the handshake");
  // The old reads say the same.
  const connections = await call(app.baseUrl, f, "GET", `/apps/${f.keyApp.id}/connections`, { email: f.owner.email });
  assert.deepEqual(connections.body.connections.map((connection: Json) => [connection.id, connection.isServerDefault]), [[accountId, true]]);
  assert.ok(!connections.text.includes(KEY_ONE));

  // "替换共享账号": the same account, a new key; admin only.
  assert.equal((await shared(f.member.email, KEY_TWO)).status, 403);
  const replaced = await shared(f.owner.email, KEY_TWO, "Ops key");
  assert.equal(replaced.status, 200, replaced.text);
  assert.deepEqual(replaced.body, { accountId });
  assert.ok(!replaced.text.includes(KEY_TWO));
  const [after] = await getDb().select().from(managedMcpCredentials).where(eq(managedMcpCredentials.id, accountId));
  assert.deepEqual(decryptManagedMcpHeaders(after!.encryptedHeaders!), { "X-Api-Key": KEY_TWO });
  assert.equal(after!.signedInByUserId, f.owner.id);
  assert.equal(after!.accountLabel, "Ops key");
  assert.equal(after!.isServerDefault, true);
  assert.equal((await getDb().select().from(managedMcpCredentials).where(eq(managedMcpCredentials.mcpServerId, f.keyApp.id))).length, 1, "replaced, not added");
  assert.deepEqual(handshakes.keys, [KEY_ONE, KEY_TWO], "each key checked once by the handshake");

  // Audited as a sign-in each time, never with a key or a label.
  const signedIn = await audit(f, "mcp_connection.signed_in");
  assert.deepEqual(signedIn.map((event) => event.actorId), [f.admin.id, f.owner.id], "the replacement as a new sign-in");
  assert.equal((await audit(f, "mcp_connection.created")).length, 1);
  const everything = JSON.stringify(await getDb().select().from(integrationAuditEvents).where(eq(integrationAuditEvents.serverId, f.server.id)));
  for (const secret of [KEY_ONE, KEY_TWO, "Ops key", "API key"]) assert.ok(!everything.includes(secret), `the audit never carries ${secret}`);
});

test("shared OAuth: an admin's sign-in lands on the shared account (or makes and adopts the default); desktop gets launchUrl", async ({ app }) => {
  const f = await seed();
  const path = `/apps/${f.oauthApp.id}/accounts`;
  assert.equal((await call(app.baseUrl, f, "POST", path, { email: f.member.email }, { kind: "shared" })).status, 403);
  assert.equal((await call(app.baseUrl, f, "POST", path, { email: f.admin.email }, { kind: "shared", agentIds: [f.membersAgent.id] })).status, 400);

  // No shared account yet: the sign-in makes the default and adopts it.
  const first = await call(app.baseUrl, f, "POST", path, { email: f.admin.email }, { kind: "shared" });
  assert.equal(first.status, 200, first.text);
  assert.deepEqual(Object.keys(first.body).sort(), ["accountId", "attemptId", "authorizationUrl", "connectionId"]);
  const [account] = await getDb().select().from(managedMcpAppAccounts).where(and(eq(managedMcpAppAccounts.mcpServerId, f.oauthApp.id), eq(managedMcpAppAccounts.kind, "shared")));
  assert.equal(account!.connectionId, first.body.accountId);
  const [defaultRow] = await getDb().select().from(managedMcpCredentials).where(eq(managedMcpCredentials.id, first.body.accountId));
  assert.equal(defaultRow!.isServerDefault, true);

  // Again (a replacement): the same shared account, signed in anew.
  const again = await call(app.baseUrl, f, "POST", path, { email: f.owner.email }, { kind: "shared" });
  assert.equal(again.status, 200, again.text);
  assert.equal(again.body.accountId, first.body.accountId);

  // The desktop app: the same start, answered with the launch URL (#proj-desktop:#63).
  await setFlag(MCP_DESKTOP_APP_COMPLETION_FEATURE_FLAG_KEY, true);
  const session = await login(app.baseUrl, f.admin.email);
  const desktop = await call(app.baseUrl, f, "POST", path, { token: session }, { kind: "shared", appCompletion: appCompletion() }, { "x-raft-client-platform": "desktop_app" });
  assert.equal(desktop.status, 200, desktop.text);
  assert.deepEqual(Object.keys(desktop.body).sort(), ["accountId", "attemptId", "connectionId", "launchUrl"]);
  const signIn = await call(app.baseUrl, f, "POST", `/accounts/${first.body.accountId}/sign-in`, { token: session }, { appCompletion: appCompletion() }, { "x-raft-client-platform": "desktop_app" });
  assert.equal(signIn.status, 200, signIn.text);
  assert.ok(typeof signIn.body.launchUrl === "string" && !("authorizationUrl" in signIn.body));
});

test("personal: once per person; the agents chosen are given at the callback and the attempt's result says so, to its starter only", async ({ app }) => {
  const f = await seed();
  const path = `/apps/${f.oauthApp.id}/accounts`;
  // The other member's assistant already uses the other member's own account.
  const [theirs] = await getDb().insert(managedMcpCredentials).values({
    serverId: f.server.id, mcpServerId: f.oauthApp.id, isServerDefault: false, name: "Theirs", authKind: "oauth", authStatus: "ready",
    ownerKind: "personal", ownerUserId: f.other.id, createdByUserId: f.other.id, signedInByUserId: f.other.id,
    encryptedOAuth: encryptManagedMcpSecret({ redirectUrl: "https://raft.example.test/api/mcp/oauth/callback", tokens: { access_token: "t", token_type: "Bearer" } }),
    authorizedEndpointUrl: ENDPOINT,
  }).returning();
  await getDb().update(agents).set({ assistantOwnerUserId: null }).where(eq(agents.id, f.othersAssistant.id));
  await getDb().insert(managedMcpPersonalGrants).values({ serverId: f.server.id, agentId: f.othersAssistant.id, mcpServerId: f.oauthApp.id, connectionId: theirs!.id, grantedByUserId: f.other.id });

  const unknown = randomUUID();
  const started = await call(app.baseUrl, f, "POST", path, { email: f.member.email }, {
    kind: "personal",
    label: "My docs",
    agentIds: [f.membersAgent.id, unknown, f.othersAssistant.id],
  });
  assert.equal(started.status, 200, started.text);
  assert.deepEqual(Object.keys(started.body).sort(), ["accountId", "attemptId", "authorizationUrl", "connectionId"]);
  const state = new URL(started.body.authorizationUrl).searchParams.get("state")!;
  const cookie = started.headers.getSetCookie()[0]!.split(";")[0]!;
  const callback = await fetch(`${app.baseUrl}/api/mcp/oauth/callback?state=${encodeURIComponent(state)}&code=c1`, { headers: { Cookie: cookie } });
  assert.equal(callback.status, 200);

  const attempt = await call(app.baseUrl, f, "GET", `/oauth/attempts/${started.body.attemptId}`, { email: f.member.email });
  assert.equal(attempt.status, 200, attempt.text);
  assert.equal(attempt.body.status, "connected");
  assert.deepEqual(attempt.body.result.given, [f.membersAgent.id]);
  assert.deepEqual(new Map((attempt.body.result.notGiven as Json[]).map((item) => [item.agentId, item.reason])), new Map([
    [unknown, "not_found"],
    [f.othersAssistant.id, "uses_another_personal_account"],
  ]));
  assert.equal((await call(app.baseUrl, f, "GET", `/oauth/attempts/${started.body.attemptId}`, { email: f.admin.email })).status, 404, "not its starter");
  const [mine] = await getDb().select().from(managedMcpCredentials).where(eq(managedMcpCredentials.id, started.body.accountId));
  assert.equal(mine!.ownerUserId, f.member.id);
  assert.equal(mine!.name, "My docs");

  // One own account per App.
  const second = await call(app.baseUrl, f, "POST", path, { email: f.member.email }, { kind: "personal" });
  assert.equal(second.status, 409);
  assert.equal(second.body.code, "managed_mcp_account_exists");
  assert.equal((await call(app.baseUrl, f, "POST", path, { email: f.member.email }, { kind: "personal", headers: { "X-Api-Key": "x" } })).status, 400);
});

test("personal account row: written with its Connection, kept when the start is reused, one per person by the index (races too), gone with the account", async ({ app }) => {
  const f = await seed();
  const path = `/apps/${f.oauthApp.id}/accounts`;
  const accountRows = (ownerUserId: string) => getDb().select().from(managedMcpAppAccounts).where(and(
    eq(managedMcpAppAccounts.mcpServerId, f.oauthApp.id),
    eq(managedMcpAppAccounts.ownerUserId, ownerUserId),
  ));

  const started = await call(app.baseUrl, f, "POST", path, { email: f.member.email }, { kind: "personal" });
  assert.equal(started.status, 200, started.text);
  const [row] = await accountRows(f.member.id);
  assert.ok(row, "the new personal Connection is the member's account from its start");
  assert.equal(row.kind, "personal");
  assert.equal(row.connectionId, started.body.accountId);
  assert.equal(row.serverId, f.server.id);

  // Starting again before signing in reuses the abandoned start, and its row.
  const again = await call(app.baseUrl, f, "POST", path, { email: f.member.email }, { kind: "personal" });
  assert.equal(again.status, 200, again.text);
  assert.equal(again.body.accountId, started.body.accountId);
  assert.deepEqual((await accountRows(f.member.id)).map((item) => item.id), [row.id]);

  // What the unlocked check can't stop, the index does: a second personal Connection of the member
  // written as their account (a racing start's insert) is refused.
  const [second] = await getDb().insert(managedMcpCredentials).values({
    serverId: f.server.id, mcpServerId: f.oauthApp.id, isServerDefault: false, name: "Race", authKind: "oauth", authStatus: "pending",
    ownerKind: "personal", ownerUserId: f.member.id, createdByUserId: f.member.id,
  }).returning();
  await assert.rejects(
    getDb().insert(managedMcpAppAccounts).values({ serverId: f.server.id, mcpServerId: f.oauthApp.id, kind: "personal", ownerUserId: f.member.id, connectionId: second!.id, createdByUserId: f.member.id }),
    (error) => isMcpPersonalAccountTaken(error),
  );
  await getDb().delete(managedMcpCredentials).where(eq(managedMcpCredentials.id, second!.id));
  // A start that makes a new personal Connection (here the old start route, under another name) meets
  // the same index: 409, and its Connection is not kept.
  const viaOldRoute = await call(app.baseUrl, f, "POST", `/apps/${f.oauthApp.id}/connections/oauth/start`, { email: f.member.email }, { kind: "personal", name: "Another" });
  assert.equal(viaOldRoute.status, 409, viaOldRoute.text);
  assert.equal(viaOldRoute.body.code, "managed_mcp_account_exists");
  assert.deepEqual((await getDb().select({ id: managedMcpCredentials.id }).from(managedMcpCredentials).where(and(
    eq(managedMcpCredentials.mcpServerId, f.oauthApp.id),
    eq(managedMcpCredentials.ownerUserId, f.member.id),
  ))).map((item) => item.id), [started.body.accountId]);

  // Two starts at once: one account; a start that lost the race answers 409 managed_mcp_account_exists.
  const racing = await Promise.all([1, 2, 3].map(() => call(app.baseUrl, f, "POST", path, { email: f.other.email }, { kind: "personal" })));
  const rows = await accountRows(f.other.id);
  assert.equal(rows.length, 1, "one personal account per person and App");
  for (const res of racing) {
    if (res.status === 200) assert.equal(res.body.accountId, rows[0]!.connectionId, "a start that went through is on the one account");
    else {
      assert.equal(res.status, 409, res.text);
      assert.equal(res.body.code, "managed_mcp_account_exists");
    }
  }
  assert.equal((await getDb().select().from(managedMcpCredentials).where(and(
    eq(managedMcpCredentials.mcpServerId, f.oauthApp.id),
    eq(managedMcpCredentials.ownerUserId, f.other.id),
  ))).length, 1, "a refused start leaves no second Connection behind");

  // Removing the account removes its row (the Connection's delete cascades to it).
  const removed = await call(app.baseUrl, f, "DELETE", `/accounts/${started.body.accountId}`, { email: f.member.email });
  assert.ok(removed.status === 200 || removed.status === 204, removed.text);
  assert.deepEqual(await accountRows(f.member.id), []);
  assert.deepEqual(await getDb().select().from(managedMcpCredentials).where(eq(managedMcpCredentials.id, started.body.accountId)), []);
});

test("Tenny 07699945: making a ready shared account the default follows its own state, never a stale oauth_status; audited, configs move; a completed sign-in admits again", async ({ app }) => {
  const f = await seed();
  // The backfill's single_shared_not_default: the shared account is ready but not the default, and
  // the App's oauth_status mirror says disconnected.
  const [team] = await getDb().insert(managedMcpCredentials).values({
    serverId: f.server.id, mcpServerId: f.oauthApp.id, isServerDefault: false, name: "Team", authKind: "oauth", authStatus: "ready",
    createdByUserId: f.owner.id, signedInByUserId: f.owner.id,
    encryptedOAuth: encryptManagedMcpSecret({ redirectUrl: "https://raft.example.test/api/mcp/oauth/callback", tokens: { access_token: "t", token_type: "Bearer" } }),
    authorizedEndpointUrl: ENDPOINT,
  }).returning();
  await getDb().insert(managedMcpAppAccounts).values({ serverId: f.server.id, mcpServerId: f.oauthApp.id, kind: "shared", connectionId: team!.id, createdByUserId: f.owner.id, isDefault: true });
  await getDb().update(managedMcpServers).set({ oauthStatus: "disconnected" }).where(eq(managedMcpServers.id, f.oauthApp.id));
  const admitted = () => admittedMcpConnectionId(getDb(), f.server.id, f.membersAgent.id, f.oauthApp.id);
  assert.equal(await admitted(), team!.id, "working before");
  const revision = async () => (await getDb().select({ revision: agents.configRevision }).from(agents).where(eq(agents.id, f.membersAgent.id)))[0]!.revision;
  const before = await revision();

  // The mirror alone (the default moved, the Connection untouched): a ready account stays admitted
  // even where the App's mirror said disconnected (Tenny's case before any start touches it).
  await getDb().transaction((tx) => __mirrorSharedAccountAsDefaultForTests(tx, { serverId: f.server.id, appId: f.oauthApp.id, connectionId: team!.id, actorUserId: f.admin.id, actorRole: "admin" }));
  assert.equal(await admitted(), team!.id, "no agent drops");
  await getDb().update(managedMcpCredentials).set({ isServerDefault: false }).where(eq(managedMcpCredentials.id, team!.id));
  await getDb().update(managedMcpServers).set({ oauthStatus: "disconnected" }).where(eq(managedMcpServers.id, f.oauthApp.id));

  // An admin signs it in again. The mirror makes it the default and the App's oauth_status follows
  // the Connection's own state (ready: its tokens are kept, #proj-apps:#143), never the stale
  // "disconnected" it found; the sign-in runs on a new Connection.
  const started = await call(app.baseUrl, f, "POST", `/accounts/${team!.id}/sign-in`, { email: f.admin.email }, {});
  assert.equal(started.status, 200, started.text);
  assert.equal(started.body.accountId, team!.id);
  assert.notEqual(started.body.connectionId, team!.id, "a new Connection signs in");
  const [row] = await getDb().select().from(managedMcpCredentials).where(eq(managedMcpCredentials.id, team!.id));
  assert.equal(row!.isServerDefault, true, "the old column follows the shared account");
  assert.equal(row!.authStatus, "ready");
  const [appRow] = await getDb().select().from(managedMcpServers).where(eq(managedMcpServers.id, f.oauthApp.id));
  assert.equal(appRow!.oauthStatus, APP_OAUTH_STATUS_FOR_CONNECTION[row!.authStatus], "the mirror is the Connection's own state");
  assert.equal(await admitted(), team!.id, "still admitted while the sign-in is pending");
  assert.ok(await revision() > before, "the agents' configs move with the default");
  const moved = (await audit(f, "mcp_connection.agents_changed")).filter((event) => (event.metadata as Json).via === "shared_account");
  // Twice: the mirror alone above, then the sign-in's start.
  assert.deepEqual(moved.map((event) => [(event.metadata as Json).connectionId, (event.metadata as Json).allAgents]), [[team!.id, true], [team!.id, true]]);
  assert.equal(moved[1]!.actorId, f.admin.id);
  assert.equal((moved[1]!.metadata as Json).actorRole, "admin", "the role read under the membership lock (Warden 93d28e97)");

  // The sign-in completes: swapped in, admitted on the new Connection, the mirror connected.
  const state = new URL(started.body.authorizationUrl).searchParams.get("state")!;
  const cookie = started.headers.getSetCookie()[0]!.split(";")[0]!;
  const callback = await fetch(`${app.baseUrl}/api/mcp/oauth/callback?state=${encodeURIComponent(state)}&code=c1`, { headers: { Cookie: cookie } });
  assert.equal(callback.status, 200);
  assert.equal((await getDb().select().from(managedMcpServers).where(eq(managedMcpServers.id, f.oauthApp.id)))[0]!.oauthStatus, "connected");
  assert.equal(await admitted(), started.body.connectionId);
});

test("shared API key (Warden ec6ff19b): an admin demoted during the handshake writes nothing, connecting or replacing", async ({ app }) => {
  const f = await seed();
  const path = `/apps/${f.keyApp.id}/accounts`;
  const demote = async () => {
    await getDb().update(serverMembers).set({ role: "member" }).where(and(eq(serverMembers.serverId, f.server.id), eq(serverMembers.userId, f.admin.id)));
  };
  const connections = async () => getDb().select().from(managedMcpCredentials).where(eq(managedMcpCredentials.mcpServerId, f.keyApp.id));
  handshakes.during = demote;
  const refused = await call(app.baseUrl, f, "POST", path, { email: f.admin.email }, { kind: "shared", headers: { "X-Api-Key": KEY_ONE } });
  assert.equal(refused.status, 403, refused.text);
  assert.equal((await connections()).length, 0, "nothing connected");

  // Replacing: the owner connects, the admin (an admin again) replaces and is demoted meanwhile.
  handshakes.during = null;
  await getDb().update(serverMembers).set({ role: "admin" }).where(and(eq(serverMembers.serverId, f.server.id), eq(serverMembers.userId, f.admin.id)));
  assert.equal((await call(app.baseUrl, f, "POST", path, { email: f.owner.email }, { kind: "shared", headers: { "X-Api-Key": KEY_ONE } })).status, 201);
  const [before] = await connections();
  handshakes.during = demote;
  const replace = await call(app.baseUrl, f, "POST", path, { email: f.admin.email }, { kind: "shared", headers: { "X-Api-Key": KEY_TWO } });
  assert.equal(replace.status, 403, replace.text);
  const [after] = await connections();
  assert.equal(after!.credentialVersion, before!.credentialVersion, "the key is not replaced");
  assert.equal(decryptManagedMcpHeaders(after!.encryptedHeaders!)["X-Api-Key"], KEY_ONE);
});

test("two admins connecting the shared account at once (Tenny 07699945): one account, never a 500; the index's refusal is a 409", async ({ app }) => {
  const f = await seed();
  // A default from the old model and no shared account row yet: both adopt it, serialized on the App.
  const [old] = await getDb().insert(managedMcpCredentials).values({
    serverId: f.server.id, mcpServerId: f.keyApp.id, isServerDefault: true, name: "Keys", authKind: "headers", authStatus: "ready",
    encryptedHeaders: encryptManagedMcpHeaders({ "X-Api-Key": "sk-old" }), headerNames: ["X-Api-Key"], createdByUserId: f.owner.id, authorizedEndpointUrl: ENDPOINT,
  }).returning();
  const path = `/apps/${f.keyApp.id}/accounts`;
  const results = await Promise.all([f.owner, f.admin].map((who, index) =>
    call(app.baseUrl, f, "POST", path, { email: who.email }, { kind: "shared", headers: { "X-Api-Key": index === 0 ? KEY_ONE : KEY_TWO } })));
  for (const result of results) assert.ok([200, 201, 409].includes(result.status), `${result.status} ${result.text}`);
  const accounts = await getDb().select().from(managedMcpAppAccounts).where(and(eq(managedMcpAppAccounts.mcpServerId, f.keyApp.id), eq(managedMcpAppAccounts.kind, "shared")));
  assert.deepEqual(accounts.map((row) => row.connectionId), [old!.id], "one shared account: the adopted default");

  // The index itself, as the route maps it.
  const [other] = await getDb().insert(managedMcpCredentials).values({
    serverId: f.server.id, mcpServerId: f.keyApp.id, isServerDefault: false, name: "Second", authKind: "headers", authStatus: "ready",
    encryptedHeaders: encryptManagedMcpHeaders({ "X-Api-Key": "sk-2" }), headerNames: ["X-Api-Key"], createdByUserId: f.owner.id, authorizedEndpointUrl: ENDPOINT,
  }).returning();
  const refused = await getDb().insert(managedMcpAppAccounts).values({ serverId: f.server.id, mcpServerId: f.keyApp.id, kind: "shared", connectionId: other!.id, isDefault: true }).then(() => null, (error: unknown) => error);
  assert.ok(isMcpSharedAccountTaken(refused), String(refused));
  assert.equal(isMcpPersonalAccountTaken(refused), false);
});
