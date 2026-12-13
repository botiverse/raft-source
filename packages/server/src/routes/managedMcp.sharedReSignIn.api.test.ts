import assert from "node:assert/strict";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { afterAll, afterEach, beforeAll, beforeEach } from "vitest";
import { and, asc, eq } from "drizzle-orm";
import { MCP_DESKTOP_APP_COMPLETION_FEATURE_FLAG_KEY } from "@botiverse/raft-shared";

import { getDb } from "../db/index";
import {
  agents,
  featureFlags,
  integrationAuditEvents,
  managedMcpAppAccounts,
  managedMcpCredentials,
  managedMcpOAuthAttempts,
  managedMcpServers,
  serverMembers,
  users,
} from "../db/schema";
import { createApiTest } from "../test/integration/apiTest";
import { fixturePasswordHash, tokenForHuman } from "../test/integration/credentials";
import { addMember, createServer } from "../services/serverService";
import { createAgent } from "../services/agentService";
import { decryptManagedMcpSecret, encryptManagedMcpSecret } from "../services/managedMcpCredentialService";
import { __setManagedMcpOAuthGatewayForTests } from "../services/managedMcpOAuthService";
import { runManagedMcpOAuthAppAttemptCleanup } from "../services/managedMcpOAuthAppAttemptCleanup";
import { admittedMcpConnectionId } from "../services/managedMcpService";
import { MCP_ACCOUNT_MODEL_FEATURE_FLAG_KEY } from "../services/featureFlagService";
import type { ManagedMcpOAuthStorage } from "../services/managedMcpOAuthProvider";

// #proj-apps:#143 (Tenny cbc9c103): with the account model on, signing the App's shared OAuth account
// in again keeps its old Connection and tokens serving the agents until the new sign-in's callback
// succeeds; then one transaction swaps the new Connection in. A failed, refused or abandoned sign-in
// leaves the account as it was and no second shared Connection behind.

const test = createApiTest({ humanActivityMuteFlagDefaultEnabled: true });

const ENDPOINT = "https://docs-resign.example.test/mcp";
const OLD_TOKEN = "old-team-access-token";
const originalCredentialKey = process.env.SLOCK_MCP_CREDENTIAL_KEY;
const provider = { completeError: null as Error | null, duringComplete: null as null | (() => Promise<void>) };

beforeAll(() => {
  process.env.SLOCK_MCP_CREDENTIAL_KEY = Buffer.alloc(32, 17).toString("base64");
});
afterAll(() => {
  if (originalCredentialKey === undefined) delete process.env.SLOCK_MCP_CREDENTIAL_KEY;
  else process.env.SLOCK_MCP_CREDENTIAL_KEY = originalCredentialKey;
});
beforeEach(() => {
  provider.completeError = null;
  provider.duringComplete = null;
  __setManagedMcpOAuthGatewayForTests({
    start: async (_endpoint, p) => {
      await p.saveCodeVerifier("provider-side-verifier");
      p.redirectToAuthorization(new URL(`https://auth.example.test/authorize?state=${encodeURIComponent(await p.state!())}`));
      return "REDIRECT";
    },
    complete: async (_endpoint, p, code) => {
      if (provider.duringComplete) await provider.duringComplete();
      if (provider.completeError) throw provider.completeError;
      await p.saveTokens({ access_token: `access-for-${code}`, token_type: "Bearer" });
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

/** An App whose shared account is a ready OAuth Connection ("Team"), the default, with agents on it. */
async function seed() {
  const suffix = randomUUID().slice(0, 6);
  const owner = await seedUser("resign-owner");
  const admin = await seedUser("resign-admin");
  const member = await seedUser("resign-member");
  const server = await createServer("MCP Re-sign-in", `mcp-resign-${suffix}`, owner.id);
  await addMember(server.id, admin.id, "admin");
  await addMember(server.id, member.id, "member");
  const agent = await createAgent(server.id, `ResignBot${suffix}`, { runtime: "claude", model: "sonnet", creatorType: "user", creatorId: member.id });
  const [mcp] = await getDb().insert(managedMcpServers).values({
    serverId: server.id, name: "Docs", endpointUrl: ENDPOINT, authMode: "oauth", sourceKind: "url", oauthStatus: "connected", serverVouchedAt: new Date(),
  }).returning();
  const [team] = await getDb().insert(managedMcpCredentials).values({
    serverId: server.id, mcpServerId: mcp!.id, isServerDefault: true, name: "Team", authKind: "oauth", authStatus: "ready",
    createdByUserId: owner.id, signedInByUserId: owner.id,
    encryptedOAuth: encryptManagedMcpSecret({
      redirectUrl: "https://raft.example.test/api/mcp/oauth/callback",
      tokens: { access_token: OLD_TOKEN, token_type: "Bearer", refresh_token: "old-refresh" },
    } satisfies ManagedMcpOAuthStorage),
    authorizedEndpointUrl: ENDPOINT,
  }).returning();
  await getDb().insert(managedMcpAppAccounts).values({ serverId: server.id, mcpServerId: mcp!.id, kind: "shared", connectionId: team!.id, createdByUserId: owner.id, isDefault: true });
  await setFlag(MCP_ACCOUNT_MODEL_FEATURE_FLAG_KEY, true);
  return { owner, admin, member, server, mcp: mcp!, team: team!, agent };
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

/** A browser sign-in again: by the account's own route or by `POST /apps/:appId/accounts {kind:"shared"}`. */
async function signInAgain(baseUrl: string, f: Seeded, email: string, via: "sign-in" | "accounts" = "sign-in") {
  const res = via === "sign-in"
    ? await call(baseUrl, f, "POST", `/accounts/${f.team.id}/sign-in`, { email }, {})
    : await call(baseUrl, f, "POST", `/apps/${f.mcp.id}/accounts`, { email }, { kind: "shared" });
  assert.equal(res.status, 200, res.text);
  return {
    ...res.body as { attemptId: string; connectionId: string; accountId: string; authorizationUrl: string },
    state: new URL(res.body.authorizationUrl).searchParams.get("state")!,
    cookie: res.headers.getSetCookie()[0]!.split(";")[0]!,
  };
}

async function browserCallback(baseUrl: string, started: { state: string; cookie: string }, query = "code=c1") {
  const res = await fetch(`${baseUrl}/api/mcp/oauth/callback?state=${encodeURIComponent(started.state)}&${query}`, { headers: { Cookie: started.cookie } });
  await res.text();
  return res.status;
}

async function connection(id: string) {
  const [row] = await getDb().select().from(managedMcpCredentials).where(eq(managedMcpCredentials.id, id));
  return row ?? null;
}

async function sharedConnections(f: Seeded) {
  return getDb().select().from(managedMcpCredentials)
    .where(and(eq(managedMcpCredentials.mcpServerId, f.mcp.id), eq(managedMcpCredentials.ownerKind, "shared")));
}

async function sharedAccountRows(f: Seeded) {
  return getDb().select().from(managedMcpAppAccounts)
    .where(and(eq(managedMcpAppAccounts.mcpServerId, f.mcp.id), eq(managedMcpAppAccounts.kind, "shared")));
}

function tokensOf(row: { encryptedOAuth: string | null } | null) {
  return row?.encryptedOAuth ? (decryptManagedMcpSecret(row.encryptedOAuth) as ManagedMcpOAuthStorage).tokens : undefined;
}

async function revision(agentId: string) {
  return (await getDb().select({ revision: agents.configRevision }).from(agents).where(eq(agents.id, agentId)))[0]!.revision;
}

async function signedInAudits(f: Seeded) {
  return getDb().select().from(integrationAuditEvents)
    .where(and(eq(integrationAuditEvents.serverId, f.server.id), eq(integrationAuditEvents.eventType, "mcp_connection.signed_in")))
    .orderBy(asc(integrationAuditEvents.createdAt), asc(integrationAuditEvents.id));
}

async function attemptStatus(baseUrl: string, f: Seeded, email: string, attemptId: string) {
  const res = await call(baseUrl, f, "GET", `/oauth/attempts/${attemptId}`, { email });
  assert.equal(res.status, 200, res.text);
  return res.body as { status: string; connectionId: string | null };
}

/** The account as it was: the old Connection, the default, ready, its tokens, and the agent on it. */
async function assertUntouched(f: Seeded, message: string) {
  const team = await connection(f.team.id);
  assert.ok(team, `${message}: the old Connection stays`);
  assert.equal(team.isServerDefault, true, `${message}: still the default`);
  assert.equal(team.authStatus, "ready", message);
  assert.equal(tokensOf(team)?.access_token, OLD_TOKEN, `${message}: its tokens intact`);
  assert.deepEqual((await sharedAccountRows(f)).map((row) => row.connectionId), [f.team.id], `${message}: the account row`);
  assert.equal(await admittedMcpConnectionId(getDb(), f.server.id, f.agent.id, f.mcp.id), f.team.id, `${message}: admitted on it`);
  assert.equal((await getDb().select().from(managedMcpServers).where(eq(managedMcpServers.id, f.mcp.id)))[0]!.oauthStatus, "connected", message);
}

test("pending: the old account keeps serving with its tokens; the new Connection is in no account view; success swaps it in, in one go", async ({ app }) => {
  const f = await seed();
  const before = await revision(f.agent.id);

  const started = await signInAgain(app.baseUrl, f, f.admin.email);
  assert.equal(started.accountId, f.team.id, "the account signed in again");
  assert.notEqual(started.connectionId, f.team.id, "a new Connection signs in");

  // ⭐ Pending: nothing about the account moved.
  await assertUntouched(f, "pending");
  const pending = await connection(started.connectionId);
  assert.equal(pending!.ownerKind, "shared");
  assert.equal(pending!.isServerDefault, false);
  assert.equal(pending!.authStatus, "pending");
  assert.equal(pending!.name, "Team", "named after the account");
  assert.equal(tokensOf(pending), undefined, "the old tokens are never copied");
  // Never a second shared account: the account views show the one account.
  for (const email of [f.admin.email, f.member.email]) {
    const view = await call(app.baseUrl, f, "GET", `/apps/${f.mcp.id}/accounts`, { email });
    assert.equal(view.status, 200, view.text);
    assert.equal(view.body.shared.accountId, f.team.id, email);
    assert.equal(view.body.shared.status, "ready", email);
    assert.ok(!JSON.stringify(view.body).includes(started.connectionId), `${email}: the pending Connection is in no account view`);
  }
  assert.equal((await attemptStatus(app.baseUrl, f, f.admin.email, started.attemptId)).status, "pending");

  // ⭐ Success: one transaction swaps it in.
  assert.equal(await browserCallback(app.baseUrl, started), 200);
  assert.equal(await connection(f.team.id), null, "the old Connection and its tokens are gone");
  const next = await connection(started.connectionId);
  assert.equal(next!.isServerDefault, true, "the default moved");
  assert.equal(next!.authStatus, "ready");
  assert.equal(tokensOf(next)?.access_token, "access-for-c1");
  assert.deepEqual((await sharedAccountRows(f)).map((row) => row.connectionId), [started.connectionId], "the account row names it");
  assert.deepEqual((await sharedConnections(f)).map((row) => row.id), [started.connectionId], "one shared Connection");
  assert.equal(await admittedMcpConnectionId(getDb(), f.server.id, f.agent.id, f.mcp.id), started.connectionId, "admitted on the new one");
  assert.equal((await getDb().select().from(managedMcpServers).where(eq(managedMcpServers.id, f.mcp.id)))[0]!.oauthStatus, "connected");
  assert.ok(await revision(f.agent.id) > before, "configs bumped");
  const audits = await signedInAudits(f);
  assert.equal(audits.length, 1);
  assert.equal(audits[0]!.targetId, started.connectionId);
  assert.equal(audits[0]!.actorId, f.admin.id);
  assert.equal((audits[0]!.metadata as Json).replaced, true);
  assert.equal((audits[0]!.metadata as Json).replacedConnectionId, f.team.id);
  assert.equal((audits[0]!.metadata as Json).actorRole, "admin");
  assert.deepEqual(await attemptStatus(app.baseUrl, f, f.admin.email, started.attemptId), { attemptId: started.attemptId, status: "connected", connectionId: started.connectionId });
  // The account's id is now the new Connection's; the old one is gone.
  const view = await call(app.baseUrl, f, "GET", `/apps/${f.mcp.id}/accounts`, { email: f.admin.email });
  assert.equal(view.body.shared.accountId, started.connectionId);
  assert.equal((await call(app.baseUrl, f, "POST", `/accounts/${f.team.id}/sign-in`, { email: f.admin.email }, {})).status, 404);
});

test("a provider error, a refused callback or a failed exchange leaves the old account as it was and no second shared Connection", async ({ app }) => {
  const f = await seed();
  // The provider sends the browser back with an error.
  const denied = await signInAgain(app.baseUrl, f, f.admin.email);
  assert.equal(await browserCallback(app.baseUrl, denied, "error=access_denied"), 400);
  await assertUntouched(f, "provider error");
  assert.equal(await connection(denied.connectionId), null, "the new Connection goes");
  assert.deepEqual(await attemptStatus(app.baseUrl, f, f.admin.email, denied.attemptId), { attemptId: denied.attemptId, status: "failed", connectionId: null }, "the starter still reads it as failed");

  // Another browser (no binding cookie).
  const unbound = await signInAgain(app.baseUrl, f, f.admin.email);
  assert.equal(await browserCallback(app.baseUrl, { ...unbound, cookie: "x=y" }), 400);
  await assertUntouched(f, "unbound callback");
  assert.equal(await connection(unbound.connectionId), null);

  // The token exchange fails.
  provider.completeError = new Error("invalid_grant");
  const failed = await signInAgain(app.baseUrl, f, f.admin.email, "accounts");
  assert.equal(await browserCallback(app.baseUrl, failed), 400);
  await assertUntouched(f, "failed exchange");
  assert.equal(await connection(failed.connectionId), null);
  assert.equal((await attemptStatus(app.baseUrl, f, f.admin.email, failed.attemptId)).status, "failed");

  // The starter is no longer an admin when the callback comes: the swap is refused, nothing kept.
  provider.completeError = null;
  const demoted = await signInAgain(app.baseUrl, f, f.admin.email);
  await getDb().update(serverMembers).set({ role: "member" }).where(and(eq(serverMembers.serverId, f.server.id), eq(serverMembers.userId, f.admin.id)));
  assert.equal(await browserCallback(app.baseUrl, demoted), 400);
  await assertUntouched(f, "demoted starter");
  assert.equal(await connection(demoted.connectionId), null);
  assert.equal((await attemptStatus(app.baseUrl, f, f.admin.email, demoted.attemptId)).status, "failed");
  assert.deepEqual((await sharedConnections(f)).map((row) => row.id), [f.team.id], "only the account's own");
  assert.equal((await signedInAudits(f)).length, 0, "no sign-in audited");
});

test("abandoned: the account is untouched; the same admin's retry reuses the row, and a later start reclaims it once expired", async ({ app }) => {
  const f = await seed();
  const first = await signInAgain(app.baseUrl, f, f.admin.email);
  // The same admin again: the same pending row, one replacement at a time.
  const retry = await signInAgain(app.baseUrl, f, f.admin.email);
  assert.equal(retry.connectionId, first.connectionId, "reused");
  assert.equal((await sharedConnections(f)).length, 2);
  await assertUntouched(f, "retried");

  // Abandoned past the attempt TTL: the next shared start (another admin) reclaims it.
  const past = new Date(Date.now() - 60 * 60_000);
  await getDb().update(managedMcpOAuthAttempts).set({ expiresAt: past }).where(eq(managedMcpOAuthAttempts.connectionId, first.connectionId));
  await getDb().update(managedMcpCredentials).set({ createdAt: past }).where(eq(managedMcpCredentials.id, first.connectionId));
  const later = await signInAgain(app.baseUrl, f, f.owner.email);
  assert.equal(await connection(first.connectionId), null, "the abandoned replacement is gone");
  assert.deepEqual((await sharedConnections(f)).map((row) => row.id).sort(), [f.team.id, later.connectionId].sort());
  assert.equal((await attemptStatus(app.baseUrl, f, f.admin.email, first.attemptId).catch(() => ({ status: "gone" }))).status !== "connected", true);
  await assertUntouched(f, "reclaimed");
  // A stale callback of the abandoned one can do nothing.
  assert.equal(await browserCallback(app.baseUrl, first), 400);
  await assertUntouched(f, "stale callback");

  // The account itself is never "abandoned": a reclaim never touches it, even old and unused.
  await getDb().update(managedMcpCredentials).set({ createdAt: past }).where(eq(managedMcpCredentials.id, f.team.id));
  assert.equal(await browserCallback(app.baseUrl, later), 200);
  assert.deepEqual((await sharedConnections(f)).map((row) => row.id), [later.connectionId]);
});

test("through POST /apps/:appId/accounts {kind:\"shared\"}: the same swap", async ({ app }) => {
  const f = await seed();
  const started = await signInAgain(app.baseUrl, f, f.owner.email, "accounts");
  assert.equal(started.accountId, f.team.id);
  assert.notEqual(started.connectionId, f.team.id);
  await assertUntouched(f, "pending");
  assert.equal(await browserCallback(app.baseUrl, started), 200);
  assert.deepEqual((await sharedAccountRows(f)).map((row) => row.connectionId), [started.connectionId]);
  assert.deepEqual((await sharedConnections(f)).map((row) => row.id), [started.connectionId]);
  assert.equal(await admittedMcpConnectionId(getDb(), f.server.id, f.agent.id, f.mcp.id), started.connectionId);
  assert.equal((await signedInAudits(f))[0]!.metadata.replacedConnectionId, f.team.id);

  // A shared account that is not signed in (no tokens to keep) is signed in on itself, as before.
  await getDb().update(managedMcpCredentials).set({ authStatus: "error" }).where(eq(managedMcpCredentials.id, started.connectionId));
  const plain = await signInAgain(app.baseUrl, f, f.owner.email, "accounts");
  assert.equal(plain.connectionId, started.connectionId);
  assert.equal(plain.accountId, started.connectionId);
});

test("the desktop completion path ends in the same swap; an expired app sign-in leaves no replacement", async ({ app }) => {
  const f = await seed();
  await setFlag(MCP_DESKTOP_APP_COMPLETION_FEATURE_FLAG_KEY, true);
  const login = async (email: string) => {
    const res = await fetch(`${app.baseUrl}/api/auth/login`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ email, password: "password123" }) });
    assert.equal(res.status, 200);
    return (await res.json() as { accessToken: string }).accessToken;
  };
  const session = await login(f.admin.email);
  const desktopHeaders = { "x-raft-client-platform": "desktop_app" };
  const startApp = async () => {
    const verifier = randomBytes(32).toString("base64url");
    const appCompletion = {
      codeChallenge: createHash("sha256").update(verifier).digest("base64url"),
      codeChallengeMethod: "S256",
      loopback: { host: "127.0.0.1", port: 40_000 + Math.floor(Math.random() * 20_000) },
    };
    const res = await call(app.baseUrl, f, "POST", `/accounts/${f.team.id}/sign-in`, { token: session }, { appCompletion }, desktopHeaders);
    assert.equal(res.status, 200, res.text);
    assert.equal(res.body.accountId, f.team.id);
    const launched = await fetch(String(res.body.launchUrl).replace(/^https?:\/\/[^/]+/u, app.baseUrl), { redirect: "manual" });
    assert.equal(launched.status, 302);
    const state = new URL(launched.headers.get("location")!).searchParams.get("state")!;
    const back = await fetch(`${app.baseUrl}/api/mcp/oauth/callback?state=${encodeURIComponent(state)}&code=app-code`, { redirect: "manual" });
    const code = new URL(back.headers.get("location")!).searchParams.get("code")!;
    assert.ok(code, "held for the app");
    return { attemptId: res.body.attemptId as string, connectionId: res.body.connectionId as string, code, verifier };
  };

  // Held for the app: still the old account.
  const expired = await startApp();
  assert.notEqual(expired.connectionId, f.team.id);
  await assertUntouched(f, "awaiting the app");
  // The app never completes it: the cleanup ends it and the replacement goes.
  await getDb().update(managedMcpOAuthAttempts).set({ completionExpiresAt: new Date(Date.now() - 1000) }).where(eq(managedMcpOAuthAttempts.id, expired.attemptId));
  await runManagedMcpOAuthAppAttemptCleanup({ attemptId: expired.attemptId });
  assert.equal(await connection(expired.connectionId), null);
  await assertUntouched(f, "expired app sign-in");

  // Completed by the app: swapped.
  const before = await revision(f.agent.id);
  const held = await startApp();
  const done = await call(app.baseUrl, f, "POST", `/oauth/attempts/${held.attemptId}/complete`, { token: session }, { code: held.code, codeVerifier: held.verifier }, desktopHeaders);
  assert.equal(done.status, 200, done.text);
  assert.equal(done.body.connectionId, held.connectionId);
  assert.equal(await connection(f.team.id), null);
  assert.deepEqual((await sharedAccountRows(f)).map((row) => row.connectionId), [held.connectionId]);
  assert.equal((await connection(held.connectionId))!.isServerDefault, true);
  assert.equal(await admittedMcpConnectionId(getDb(), f.server.id, f.agent.id, f.mcp.id), held.connectionId);
  assert.ok(await revision(f.agent.id) > before);
  const [audit] = await signedInAudits(f);
  assert.equal((audit!.metadata as Json).completedVia, "app");
  assert.equal((audit!.metadata as Json).replacedConnectionId, f.team.id);
});

test("two admins signing it in again at once: the later callback wins, one shared account, nothing left over", async ({ app }) => {
  const f = await seed();
  const byOwner = await signInAgain(app.baseUrl, f, f.owner.email);
  const byAdmin = await signInAgain(app.baseUrl, f, f.admin.email, "accounts");
  assert.notEqual(byOwner.connectionId, byAdmin.connectionId, "each signs in its own Connection");
  assert.equal(byOwner.accountId, f.team.id);
  assert.equal(byAdmin.accountId, f.team.id);
  await assertUntouched(f, "both pending");

  assert.equal(await browserCallback(app.baseUrl, byOwner, "code=owner"), 200);
  assert.deepEqual((await sharedAccountRows(f)).map((row) => row.connectionId), [byOwner.connectionId]);
  assert.equal(await browserCallback(app.baseUrl, byAdmin, "code=admin"), 200);
  assert.deepEqual((await sharedAccountRows(f)).map((row) => row.connectionId), [byAdmin.connectionId], "the later one wins");
  assert.deepEqual((await sharedConnections(f)).map((row) => row.id), [byAdmin.connectionId], "the earlier one went with the swap");
  assert.equal(tokensOf(await connection(byAdmin.connectionId))?.access_token, "access-for-admin");
  const audits = await signedInAudits(f);
  assert.deepEqual(audits.map((event) => (event.metadata as Json).replacedConnectionId), [f.team.id, byOwner.connectionId]);

  // Truly concurrent callbacks: serialized on the App row, one account either way.
  // (The account's id is now the admin's Connection: start through the App's accounts route.)
  const a = await signInAgain(app.baseUrl, f, f.owner.email, "accounts");
  const b = await signInAgain(app.baseUrl, f, f.admin.email, "accounts");
  assert.equal(a.accountId, byAdmin.connectionId);
  const statuses = await Promise.all([browserCallback(app.baseUrl, a, "code=a"), browserCallback(app.baseUrl, b, "code=b")]);
  assert.deepEqual(statuses, [200, 200]);
  const rows = await sharedAccountRows(f);
  assert.equal(rows.length, 1);
  assert.ok([a.connectionId, b.connectionId].includes(rows[0]!.connectionId));
  assert.deepEqual((await sharedConnections(f)).map((row) => row.id), [rows[0]!.connectionId], "one shared Connection, the account's");
  assert.equal((await getDb().select().from(managedMcpCredentials).where(and(eq(managedMcpCredentials.mcpServerId, f.mcp.id), eq(managedMcpCredentials.isServerDefault, true)))).length, 1);
});

test("the shared account removed while it is signed in again: the sign-in does not bring it back (Warden b78a3eab)", async ({ app }) => {
  const f = await seed();
  const pending = await signInAgain(app.baseUrl, f, f.admin.email);
  // Another admin removes the account meanwhile.
  const removed = await call(app.baseUrl, f, "DELETE", `/accounts/${f.team.id}`, { email: f.owner.email });
  assert.equal(removed.status, 200, removed.text);
  assert.equal(await browserCallback(app.baseUrl, pending), 400);
  assert.deepEqual(await sharedAccountRows(f), [], "no account comes back");
  assert.equal(await connection(pending.connectionId), null, "the new Connection goes");
  assert.deepEqual(await sharedConnections(f), []);
  assert.equal((await attemptStatus(app.baseUrl, f, f.admin.email, pending.attemptId)).status, "failed");
  assert.equal((await signedInAudits(f)).length, 0, "no sign-in audited");
});
