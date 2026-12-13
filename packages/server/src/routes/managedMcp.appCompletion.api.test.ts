// Desktop app MCP sign-in (#proj-desktop:#63; design "Managed MCP OAuth：桌面版系统浏览器 + 本机完成"
// v3.1 §6): start with appCompletion, launch by token, a callback that holds the provider's code
// without a cookie and without exchanging it, and completion only by the starter's own session with
// the completion code and the PKCE verifier. The provider round-trips are faked (and counted);
// rows, attempts, leases, the cleanup task and statuses are real.
import { fixturePasswordHash } from "../test/integration/credentials";
import { createApiTest } from "../test/integration/apiTest";
import assert from "node:assert/strict";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { and, eq } from "drizzle-orm";
import { InvalidGrantError } from "@modelcontextprotocol/sdk/server/auth/errors.js";
import { BasicTracer, MCP_DESKTOP_APP_COMPLETION_FEATURE_FLAG_KEY, MemoryTraceSink } from "@botiverse/raft-shared";
import { openTestApp } from "../test/integration/app";
import { waitForRequestSpans } from "../test/handlerTraceEvents";
import { getDb } from "../db/index";
import {
  durableTasks,
  featureFlags,
  integrationAuditEvents,
  managedMcpCredentials,
  managedMcpOAuthAttempts,
  managedMcpServers,
  serverMembers,
  users,
} from "../db/schema";
import { addMember, createServer } from "../services/serverService";
import { decryptManagedMcpSecret, encryptManagedMcpSecret } from "../services/managedMcpCredentialService";
import { ManagedMcpGatewayError } from "../services/managedMcpGateway";
import { __setManagedMcpOAuthGatewayForTests } from "../services/managedMcpOAuthService";
import { runManagedMcpOAuthAppAttemptCleanup } from "../services/managedMcpOAuthAppAttemptCleanup";
import { DurableTaskDeferral } from "../services/durableTasks";
import type { ManagedMcpOAuthStorage } from "../services/managedMcpOAuthProvider";

const test = createApiTest({ humanActivityMuteFlagDefaultEnabled: true });

type Json = Record<string, any>;

async function seedUser(label: string) {
  const [user] = await getDb().insert(users).values({
    email: `${label}-${randomUUID()}@slock.test`,
    name: label,
    displayName: label,
    passwordHash: await fixturePasswordHash("password123"),
    emailVerified: true,
    profileSetupCompletedAt: new Date(),
  }).returning();
  return user!;
}

/** A fresh sign-in: its own session family. */
async function login(baseUrl: string, email: string): Promise<string> {
  const response = await fetch(`${baseUrl}/api/auth/login`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ email, password: "password123" }),
  });
  assert.equal(response.status, 200);
  return (await response.json() as { accessToken: string }).accessToken;
}

async function setFlag(on: boolean): Promise<void> {
  await getDb().insert(featureFlags)
    .values({ key: MCP_DESKTOP_APP_COMPLETION_FEATURE_FLAG_KEY, randomizationUnit: "server", salt: "test", defaultEnabled: on })
    .onConflictDoUpdate({ target: featureFlags.key, set: { defaultEnabled: on } });
}

function pkce() {
  const verifier = randomBytes(32).toString("base64url");
  return { verifier, challenge: createHash("sha256").update(verifier).digest("base64url") };
}

/** Every provider round-trip, so a test can say none happened before completion. */
const provider = {
  tokenRequests: [] as string[],
  completeError: null as Error | null,
  /** Runs inside the token exchange, i.e. while the completion holds the Connection's lease. */
  duringComplete: null as (() => Promise<void>) | null,
};

async function withApp(run: (ctx: Awaited<ReturnType<typeof seed>>) => Promise<void>): Promise<void> {
  const originalCredentialKey = process.env.SLOCK_MCP_CREDENTIAL_KEY;
  process.env.SLOCK_MCP_CREDENTIAL_KEY = Buffer.alloc(32, 7).toString("base64");
  provider.tokenRequests = [];
  provider.completeError = null;
  provider.duringComplete = null;
  __setManagedMcpOAuthGatewayForTests({
    start: async (_endpoint, p) => {
      await p.saveCodeVerifier("provider-side-verifier");
      p.redirectToAuthorization(new URL(`https://auth.example.test/authorize?state=${encodeURIComponent(await p.state!())}`));
      return "REDIRECT";
    },
    complete: async (_endpoint, p, code) => {
      provider.tokenRequests.push(code);
      if (provider.duringComplete) await provider.duringComplete();
      if (provider.completeError) throw provider.completeError;
      await p.saveTokens({ access_token: `access-for-${code}`, token_type: "Bearer" });
    },
    listTools: async () => [{ name: "search", inputSchema: { type: "object" } }],
  });
  const app = await openTestApp("pglite://", 0, { humanActivityMuteFlagDefaultEnabled: true });
  try {
    await run(await seed(app));
  } finally {
    __setManagedMcpOAuthGatewayForTests(null);
    await app.close();
    if (originalCredentialKey === undefined) delete process.env.SLOCK_MCP_CREDENTIAL_KEY;
    else process.env.SLOCK_MCP_CREDENTIAL_KEY = originalCredentialKey;
  }
}

async function seed(app: Awaited<ReturnType<typeof openTestApp>>) {
  const owner = await seedUser("app-owner");
  const admin = await seedUser("app-admin");
  const server = await createServer("Desktop MCP", `desktop-mcp-${randomUUID()}`, owner.id);
  await addMember(server.id, admin.id, "admin");
  const [mcp] = await getDb().insert(managedMcpServers).values({
    serverVouchedAt: new Date(),
    serverId: server.id, name: "Docs", endpointUrl: "https://docs.example.test/mcp", authMode: "oauth", sourceKind: "url",
  }).returning();
  await setFlag(true);
  const ownerToken = await login(app.baseUrl, owner.email);
  const adminToken = await login(app.baseUrl, admin.email);
  const headers = (token: string, extra: Record<string, string> = {}) => ({
    Authorization: `Bearer ${token}`,
    "X-Server-Id": server.id,
    "Content-Type": "application/json",
    ...extra,
  });
  const desktop = (token: string) => headers(token, { "x-raft-client-platform": "desktop_app" });
  const startUrl = `${app.baseUrl}/api/mcp/apps/${mcp!.id}/connections/oauth/start`;

  /** Starts a desktop app sign-in; `target` is the Connection (`connectionId`) or a new one's name. */
  async function startApp(token: string, target: Json = { name: `Team ${randomUUID().slice(0, 6)}` }) {
    const { verifier, challenge } = pkce();
    const port = 40_000 + Math.floor(Math.random() * 20_000);
    const res = await fetch(startUrl, {
      method: "POST",
      headers: desktop(token),
      body: JSON.stringify({ ...target, appCompletion: { codeChallenge: challenge, codeChallengeMethod: "S256", loopback: { host: "127.0.0.1", port } } }),
    });
    const text = await res.text();
    assert.equal(res.status, 200, text);
    const body = JSON.parse(text) as { attemptId: string; connectionId: string; launchUrl: string };
    // The desktop never gets the authorization URL (it carries the state); the browser gets it
    // from the launch redirect, as here.
    assert.deepEqual(Object.keys(body).sort(), ["attemptId", "connectionId", "launchUrl"]);
    const launched = await fetch(body.launchUrl.replace(/^https?:\/\/[^/]+/u, app.baseUrl), { redirect: "manual" });
    assert.equal(launched.status, 302);
    const authorizationUrl = launched.headers.get("location")!;
    return { ...body, authorizationUrl, verifier, port, setCookie: res.headers.getSetCookie(), state: new URL(authorizationUrl).searchParams.get("state")! };
  }

  /** The provider sends the browser back; no cookie (the desktop page never stored one). */
  async function callback(state: string, query = "code=provider-code") {
    const res = await fetch(`${app.baseUrl}/api/mcp/oauth/callback?state=${encodeURIComponent(state)}&${query}`, { redirect: "manual" });
    const location = res.headers.get("location");
    return { res, location: location ? new URL(location) : null };
  }

  /** Start and callback: the attempt is `awaiting_app`, with the code the loopback got. */
  async function heldSignIn(token = ownerToken, target?: Json) {
    const started = await startApp(token, target);
    const { location } = await callback(started.state);
    assert.ok(location?.searchParams.get("code"), "the loopback gets a completion code");
    return { ...started, code: location!.searchParams.get("code")! };
  }

  async function complete(token: string, attemptId: string, body: Json) {
    const res = await fetch(`${app.baseUrl}/api/mcp/oauth/attempts/${attemptId}/complete`, {
      method: "POST", headers: desktop(token), body: JSON.stringify(body),
    });
    return { status: res.status, body: await res.json() as Json };
  }

  async function attemptRow(id: string) {
    const [row] = await getDb().select().from(managedMcpOAuthAttempts).where(eq(managedMcpOAuthAttempts.id, id));
    return row!;
  }

  async function connectionRow(id: string) {
    const [row] = await getDb().select().from(managedMcpCredentials).where(eq(managedMcpCredentials.id, id));
    return row!;
  }

  async function storageOf(connectionId: string): Promise<ManagedMcpOAuthStorage> {
    return decryptManagedMcpSecret((await connectionRow(connectionId)).encryptedOAuth!) as ManagedMcpOAuthStorage;
  }

  async function statusOf(token: string, attemptId: string) {
    const res = await fetch(`${app.baseUrl}/api/mcp/oauth/attempts/${attemptId}`, { headers: headers(token) });
    return (await res.json() as Json).status as string;
  }

  return {
    app, owner, admin, server, mcp: mcp!, ownerToken, adminToken, headers, desktop, startUrl,
    startApp, callback, heldSignIn, complete, attemptRow, connectionRow, storageOf, statusOf,
  };
}

const REFUSED = "managed_mcp_oauth_invalid_state";

test("start: appCompletion is validated, gated by the flag, sets no cookie and answers a launch URL", async () => {
  await withApp(async (ctx) => {
    const { verifier: _unused, challenge } = pkce();
    const valid = { codeChallenge: challenge, codeChallengeMethod: "S256", loopback: { host: "127.0.0.1", port: 51_234 } };
    const start = (appCompletion: unknown, headers = ctx.desktop(ctx.ownerToken)) => fetch(ctx.startUrl, {
      method: "POST", headers, body: JSON.stringify({ name: "Team", appCompletion }),
    }).then(async (res) => ({ status: res.status, body: await res.json() as Json }));

    for (const [label, appCompletion] of [
      ["plain method", { ...valid, codeChallengeMethod: "plain" }],
      ["short challenge", { ...valid, codeChallenge: "abc" }],
      ["challenge with padding", { ...valid, codeChallenge: `${challenge}=` }],
      ["localhost host", { ...valid, loopback: { host: "localhost", port: 51_234 } }],
      ["::1 host", { ...valid, loopback: { host: "::1", port: 51_234 } }],
      ["privileged port", { ...valid, loopback: { host: "127.0.0.1", port: 80 } }],
      ["port out of range", { ...valid, loopback: { host: "127.0.0.1", port: 70_000 } }],
      ["fractional port", { ...valid, loopback: { host: "127.0.0.1", port: 5000.5 } }],
      ["string port", { ...valid, loopback: { host: "127.0.0.1", port: "5000" } }],
      ["no loopback", { codeChallenge: challenge, codeChallengeMethod: "S256" }],
    ] as const) {
      const refused = await start(appCompletion);
      assert.equal(refused.status, 400, label);
      assert.equal(refused.body.code, "managed_mcp_credential_invalid", label);
    }
    // Only from the desktop app (hygiene, not a boundary).
    const fromWeb = await start(valid, ctx.headers(ctx.ownerToken));
    assert.equal(fromWeb.status, 400);
    assert.equal(fromWeb.body.code, "managed_mcp_credential_invalid");
    assert.equal((await getDb().select().from(managedMcpOAuthAttempts).where(eq(managedMcpOAuthAttempts.mcpServerId, ctx.mcp.id))).length, 0, "refused before anything is written");

    // ⭐ Flag off: a fixed refusal, never the cookie path.
    await setFlag(false);
    const off = await fetch(ctx.startUrl, { method: "POST", headers: ctx.desktop(ctx.ownerToken), body: JSON.stringify({ name: "Team", appCompletion: valid }) });
    assert.equal(off.status, 409);
    assert.equal((await off.json() as Json).code, "managed_mcp_app_completion_unavailable");
    assert.deepEqual(off.headers.getSetCookie(), [], "no binding cookie");
    await setFlag(true);

    const started = await ctx.startApp(ctx.ownerToken);
    assert.deepEqual(started.setCookie, [], "⭐ no binding cookie for an app sign-in");
    const launch = new URL(started.launchUrl);
    assert.match(launch.pathname, /^\/api\/mcp\/oauth\/launch\/[A-Za-z0-9_-]{43}$/u);
    const launchToken = launch.pathname.split("/").pop()!;
    assert.ok(!started.launchUrl.includes(started.attemptId), "the launch URL is not the attempt id");
    const row = await ctx.attemptRow(started.attemptId);
    assert.equal(row.status, "pending");
    assert.equal(row.appCodeChallenge, createHash("sha256").update(started.verifier).digest("base64url"));
    assert.equal(row.appLoopbackUrl, `http://127.0.0.1:${started.port}/mcp/done`, "built by the server from the port");
    assert.ok(row.startSessionFamilyId);
    assert.equal(row.launchTokenHash, createHash("sha256").update(launchToken).digest("hex"), "only the token's hash");
    assert.ok(row.authorizationUrlEnc && !row.authorizationUrlEnc.includes(started.state), "the authorization URL is stored encrypted");
    assert.equal(provider.tokenRequests.length, 0);
  });
});

test("launch: only by the token, only while pending, only to https; spans carry the route, not the token", async () => {
  await withApp(async (ctx) => {
    const tracing = new MemoryTraceSink();
    ctx.app.app.set("serverTracer", new BasicTracer({ sink: tracing }));
    const started = await ctx.startApp(ctx.ownerToken);
    const launchToken = new URL(started.launchUrl).pathname.split("/").pop()!;
    const launch = (path: string) => fetch(`${ctx.app.baseUrl}${path}`, { redirect: "manual" });

    const ok = await launch(`/api/mcp/oauth/launch/${launchToken}`);
    assert.equal(ok.status, 302);
    assert.equal(ok.headers.get("location"), started.authorizationUrl);
    assert.equal(ok.headers.get("cache-control"), "no-store");

    for (const path of [`/api/mcp/oauth/launch/${started.attemptId}`, `/api/mcp/oauth/launch/${randomBytes(32).toString("base64url")}`]) {
      const refused = await launch(path);
      assert.equal(refused.status, 404, `⭐ ${path} does not launch`);
      assert.equal(refused.headers.get("location"), null);
    }

    const [span] = await waitForRequestSpans(() => tracing.getAllSpans().filter((candidate) =>
      candidate.name === "server.http.request" && String(candidate.attrs?.route_pattern ?? "").includes("/launch/")));
    assert.match(String(span?.attrs?.route_pattern), /\/launch\/:launchToken$/u);
    assert.ok(!JSON.stringify(tracing.getAllSpans()).includes(launchToken), "the token never reaches a span");

    // A non-https target is never followed (start refuses one already; this is the route's own check).
    const other = await ctx.startApp(ctx.ownerToken);
    const otherToken = new URL(other.launchUrl).pathname.split("/").pop()!;
    await getDb().update(managedMcpOAuthAttempts)
      .set({ authorizationUrlEnc: encryptManagedMcpSecret({ authorizationUrl: "javascript:alert(1)" }) })
      .where(eq(managedMcpOAuthAttempts.id, other.attemptId));
    assert.equal((await launch(`/api/mcp/oauth/launch/${otherToken}`)).status, 404);
    await getDb().update(managedMcpOAuthAttempts)
      .set({ authorizationUrlEnc: encryptManagedMcpSecret({ authorizationUrl: "http://auth.example.test/authorize" }) })
      .where(eq(managedMcpOAuthAttempts.id, other.attemptId));
    assert.equal((await launch(`/api/mcp/oauth/launch/${otherToken}`)).status, 404);

    // Once the callback ran, the link is spent and its target gone.
    const third = await ctx.startApp(ctx.ownerToken);
    const thirdToken = new URL(third.launchUrl).pathname.split("/").pop()!;
    await ctx.callback(third.state);
    assert.equal((await launch(`/api/mcp/oauth/launch/${thirdToken}`)).status, 404);
    assert.equal((await ctx.attemptRow(third.attemptId)).authorizationUrlEnc, null);
  });
});

test("callback holds the provider's code without a cookie and without a token request; the starter's app completes it", async () => {
  await withApp(async (ctx) => {
    const started = await ctx.startApp(ctx.ownerToken);
    const { res, location } = await ctx.callback(started.state);
    assert.equal(res.status, 302);
    assert.equal(location?.origin, `http://127.0.0.1:${started.port}`);
    assert.equal(location?.pathname, "/mcp/done");
    assert.equal(location?.searchParams.get("attempt"), started.attemptId);
    const code = location!.searchParams.get("code")!;
    assert.match(code, /^[A-Za-z0-9_-]{43}$/u);
    assert.equal(res.headers.get("cache-control"), "no-store");

    // ⭐ Nothing exchanged, nothing stored on the Connection.
    assert.deepEqual(provider.tokenRequests, [], "no token request before completion");
    assert.equal((await ctx.storageOf(started.connectionId)).tokens, undefined);
    assert.equal((await ctx.connectionRow(started.connectionId)).authStatus, "pending");
    const held = await ctx.attemptRow(started.attemptId);
    assert.equal(held.status, "awaiting_app");
    assert.deepEqual(decryptManagedMcpSecret(held.heldProviderCode!), { authorizationCode: "provider-code", state: started.state });
    assert.equal(held.completionCodeHash, createHash("sha256").update(code).digest("hex"));
    assert.ok(held.completionExpiresAt!.getTime() - Date.now() <= 2 * 60_000);
    const tasks = await getDb().select().from(durableTasks).where(eq(durableTasks.kind, "managed_mcp.oauth_app_attempt_cleanup"));
    assert.deepEqual(tasks.map((task) => task.payload), [{ attemptId: started.attemptId }], "the cleanup task is written with the held code");
    assert.equal(tasks[0]!.leaseUntil.getTime(), held.completionExpiresAt!.getTime(), "due when the window ends");
    assert.equal(await ctx.statusOf(ctx.ownerToken, started.attemptId), "pending", "awaiting_app reads as pending");

    // A replayed callback claims nothing more.
    const replay = await ctx.callback(started.state, "code=other-code");
    assert.equal(replay.location?.searchParams.get("error"), "failed");
    assert.equal(replay.location?.searchParams.get("code"), null);

    const ok = await ctx.complete(ctx.ownerToken, started.attemptId, { code, codeVerifier: started.verifier });
    assert.equal(ok.status, 200, JSON.stringify(ok.body));
    assert.deepEqual(ok.body, { attemptId: started.attemptId, status: "connected", connectionId: started.connectionId });
    assert.deepEqual(provider.tokenRequests, ["provider-code"], "the held code is exchanged once, at completion");
    assert.equal((await ctx.storageOf(started.connectionId)).tokens?.access_token, "access-for-provider-code");
    assert.equal((await ctx.connectionRow(started.connectionId)).authStatus, "ready");
    const done = await ctx.attemptRow(started.attemptId);
    assert.equal(done.status, "consumed");
    assert.equal(done.heldProviderCode, null);
    assert.equal(await ctx.statusOf(ctx.ownerToken, started.attemptId), "connected");

    const [audit] = await getDb().select().from(integrationAuditEvents).where(and(
      eq(integrationAuditEvents.eventType, "mcp_connection.signed_in"),
      eq(integrationAuditEvents.targetId, started.connectionId),
    ));
    assert.equal(audit?.metadata.completedVia, "app", "audited as completed via the app");
    const auditText = JSON.stringify(audit);
    for (const secret of [code, started.verifier, "provider-code"]) assert.ok(!auditText.includes(secret), "no code or verifier in the audit");

    // ⭐ Replay: code and verifier are good once.
    const replayed = await ctx.complete(ctx.ownerToken, started.attemptId, { code, codeVerifier: started.verifier });
    assert.equal(replayed.status, 400);
    assert.equal(replayed.body.code, REFUSED);
    assert.equal(provider.tokenRequests.length, 1);
  });
});

test("completion refuses a wrong or missing proof, another person and another session; a wrong verifier ends the sign-in", async () => {
  await withApp(async (ctx) => {
    const held = await ctx.heldSignIn();
    const otherSession = await login(ctx.app.baseUrl, ctx.owner.email);
    const refusals: Array<[string, string, Json]> = [
      ["missing code", ctx.ownerToken, { codeVerifier: held.verifier }],
      ["verifier only, wrong code", ctx.ownerToken, { code: randomBytes(32).toString("base64url"), codeVerifier: held.verifier }],
      ["code only", ctx.ownerToken, { code: held.code }],
      ["another person (an admin of the server)", ctx.adminToken, { code: held.code, codeVerifier: held.verifier }],
      ["⭐ the same person in another session", otherSession, { code: held.code, codeVerifier: held.verifier }],
    ];
    let first: Json | null = null;
    for (const [label, token, body] of refusals) {
      const refused = await ctx.complete(token, held.attemptId, body);
      assert.equal(refused.status, 400, label);
      assert.equal(refused.body.code, REFUSED, label);
      first ??= refused.body;
      assert.deepEqual(refused.body, first, `${label}: the same answer for every refusal`);
      assert.equal((await ctx.attemptRow(held.attemptId)).status, "awaiting_app", `${label}: the sign-in can still be finished`);
    }
    // An unknown attempt reads the same.
    assert.deepEqual((await ctx.complete(ctx.ownerToken, randomUUID(), { code: held.code, codeVerifier: held.verifier })).body, first);

    // ⭐ The right code with a wrong verifier: the attempt is spent, the held code gone.
    const wrong = await ctx.complete(ctx.ownerToken, held.attemptId, { code: held.code, codeVerifier: pkce().verifier });
    assert.equal(wrong.status, 400);
    assert.deepEqual(wrong.body, first);
    const failed = await ctx.attemptRow(held.attemptId);
    assert.equal(failed.status, "failed");
    assert.equal(failed.heldProviderCode, null);
    assert.equal((await ctx.connectionRow(held.connectionId)).authStatus, "error", "the Connection says the sign-in did not finish");
    const retry = await ctx.complete(ctx.ownerToken, held.attemptId, { code: held.code, codeVerifier: held.verifier });
    assert.equal(retry.status, 400, "the right verifier after a wrong one is too late");
    assert.deepEqual(provider.tokenRequests, [], "no token request on any refusal");
    assert.equal(await ctx.statusOf(ctx.ownerToken, held.attemptId), "failed");
  });
});

test("completion after the window is refused; the cleanup task ends awaiting_app and stuck completing attempts", async () => {
  await withApp(async (ctx) => {
    const held = await ctx.heldSignIn();
    const past = new Date(Date.now() - 1_000);
    await getDb().update(managedMcpOAuthAttempts).set({ completionExpiresAt: past }).where(eq(managedMcpOAuthAttempts.id, held.attemptId));
    const expired = await ctx.complete(ctx.ownerToken, held.attemptId, { code: held.code, codeVerifier: held.verifier });
    assert.equal(expired.status, 400);
    assert.equal(expired.body.code, REFUSED);
    assert.equal((await ctx.attemptRow(held.attemptId)).status, "awaiting_app", "refused by the claim itself, whatever the task does");

    // Before the window ends the task waits (a deferral, no attempt spent).
    await assert.rejects(
      runManagedMcpOAuthAppAttemptCleanup({ attemptId: held.attemptId }, { now: () => new Date(past.getTime() - 30_000) }),
      (error) => error instanceof DurableTaskDeferral && error.delayMs === 30_000,
    );
    await runManagedMcpOAuthAppAttemptCleanup({ attemptId: held.attemptId });
    const cleaned = await ctx.attemptRow(held.attemptId);
    assert.equal(cleaned.status, "failed");
    assert.equal(cleaned.heldProviderCode, null, "⭐ the held provider code is deleted");
    const connection = await ctx.connectionRow(held.connectionId);
    assert.equal(connection.authStatus, "error", "an expired sign-in is an error, not the old ready");
    assert.equal(connection.lastError, "OAuth authorization was not completed");
    await runManagedMcpOAuthAppAttemptCleanup({ attemptId: held.attemptId });
    assert.equal((await ctx.attemptRow(held.attemptId)).status, "failed", "running again is harmless");

    // A completion that claimed its attempt and died: given one lease past the window, then ended.
    const stuck = await ctx.heldSignIn();
    const windowEnd = new Date(Date.now() - 10_000);
    await getDb().update(managedMcpOAuthAttempts)
      .set({ status: "completing", completionExpiresAt: windowEnd })
      .where(eq(managedMcpOAuthAttempts.id, stuck.attemptId));
    await assert.rejects(
      runManagedMcpOAuthAppAttemptCleanup({ attemptId: stuck.attemptId }, { now: () => new Date(windowEnd.getTime() + 30_000) }),
      (error) => error instanceof DurableTaskDeferral && error.delayMs === 30_000,
    );
    assert.equal((await ctx.attemptRow(stuck.attemptId)).status, "completing", "not cut off inside its lease");
    await runManagedMcpOAuthAppAttemptCleanup({ attemptId: stuck.attemptId }, { now: () => new Date(windowEnd.getTime() + 60_001) });
    const unstuck = await ctx.attemptRow(stuck.attemptId);
    assert.equal(unstuck.status, "failed");
    assert.equal(unstuck.heldProviderCode, null);
    assert.equal((await ctx.connectionRow(stuck.connectionId)).authStatus, "error");

    // A finished sign-in is left alone: its Connection stays ready.
    const finished = await ctx.heldSignIn();
    assert.equal((await ctx.complete(ctx.ownerToken, finished.attemptId, { code: finished.code, codeVerifier: finished.verifier })).status, 200);
    await runManagedMcpOAuthAppAttemptCleanup({ attemptId: finished.attemptId }, { now: () => new Date(Date.now() + 10 * 60_000) });
    assert.equal((await ctx.attemptRow(finished.attemptId)).status, "consumed");
    assert.equal((await ctx.connectionRow(finished.connectionId)).authStatus, "ready");
  });
});

test("completion re-checks the flag and the starter's permission as of now", async () => {
  await withApp(async (ctx) => {
    const held = await ctx.heldSignIn(ctx.adminToken);
    await setFlag(false);
    const off = await ctx.complete(ctx.adminToken, held.attemptId, { code: held.code, codeVerifier: held.verifier });
    assert.equal(off.status, 409);
    assert.equal(off.body.code, "managed_mcp_app_completion_unavailable");
    assert.equal((await ctx.attemptRow(held.attemptId)).status, "awaiting_app");
    await setFlag(true);

    // The admin who started the shared sign-in is no longer allowed to sign shared accounts in.
    await getDb().update(serverMembers).set({ role: "member" })
      .where(and(eq(serverMembers.serverId, ctx.server.id), eq(serverMembers.userId, ctx.admin.id)));
    const revoked = await ctx.complete(ctx.adminToken, held.attemptId, { code: held.code, codeVerifier: held.verifier });
    assert.equal(revoked.status, 400, JSON.stringify(revoked.body));
    assert.equal(revoked.body.code, REFUSED);
    assert.deepEqual(provider.tokenRequests, [], "⭐ no token request once the permission is gone");
    const failed = await ctx.attemptRow(held.attemptId);
    assert.equal(failed.status, "failed");
    assert.equal(failed.heldProviderCode, null, "the failure clears the held code in the same write");
    assert.equal((await ctx.storageOf(held.connectionId)).tokens, undefined);
  });
});

test("a newer sign-in, a disconnect or an endpoint change before completion leaves no token written", async () => {
  await withApp(async (ctx) => {
    // A newer sign-in of the same Connection (the browser one here) voids the held one at once.
    const held = await ctx.heldSignIn();
    const newer = await fetch(ctx.startUrl, { method: "POST", headers: ctx.headers(ctx.ownerToken), body: JSON.stringify({ connectionId: held.connectionId }) });
    assert.equal(newer.status, 200);
    const replaced = await ctx.attemptRow(held.attemptId);
    assert.equal(replaced.status, "failed", "⭐ replacePendingManagedMcpOAuthAttempt voids awaiting_app");
    assert.equal(replaced.heldProviderCode, null);
    assert.equal((await ctx.complete(ctx.ownerToken, held.attemptId, { code: held.code, codeVerifier: held.verifier })).status, 400);

    // Disconnect in the window.
    const beforeDisconnect = await ctx.heldSignIn(ctx.ownerToken, { connectionId: held.connectionId });
    const signedOut = await fetch(`${ctx.app.baseUrl}/api/mcp/apps/${ctx.mcp.id}/connections/${held.connectionId}/oauth`, { method: "DELETE", headers: ctx.headers(ctx.ownerToken) });
    assert.equal(signedOut.status, 204);
    const disconnected = await ctx.attemptRow(beforeDisconnect.attemptId);
    assert.equal(disconnected.status, "failed", "⭐ disconnect voids awaiting_app");
    assert.equal(disconnected.heldProviderCode, null);
    assert.equal((await ctx.complete(ctx.ownerToken, beforeDisconnect.attemptId, { code: beforeDisconnect.code, codeVerifier: beforeDisconnect.verifier })).status, 400);

    // Superseded by a newer sign-in's fence (written by a start the claim did not see): the original
    // state comparison refuses it under the lease, and the Connection is not marked.
    const fenced = await ctx.heldSignIn(ctx.ownerToken, { connectionId: held.connectionId });
    const storage = await ctx.storageOf(held.connectionId);
    await getDb().update(managedMcpCredentials)
      .set({ encryptedOAuth: encryptManagedMcpSecret({ ...storage, authorizationState: "a-newer-sign-in" }) })
      .where(eq(managedMcpCredentials.id, held.connectionId));
    const superseded = await ctx.complete(ctx.ownerToken, fenced.attemptId, { code: fenced.code, codeVerifier: fenced.verifier });
    assert.equal(superseded.status, 400);
    assert.equal((await ctx.attemptRow(fenced.attemptId)).heldProviderCode, null);

    // The App's configuration changed between callback and completion: the held code is never
    // taken to the new configuration (the configVersion lease).
    const versioned = await ctx.heldSignIn(ctx.ownerToken, { connectionId: held.connectionId });
    const [app] = await getDb().select().from(managedMcpServers).where(eq(managedMcpServers.id, ctx.mcp.id));
    await getDb().update(managedMcpServers).set({ configVersion: app!.configVersion + 1 }).where(eq(managedMcpServers.id, ctx.mcp.id));
    const changed = await ctx.complete(ctx.ownerToken, versioned.attemptId, { code: versioned.code, codeVerifier: versioned.verifier });
    assert.equal(changed.status, 400);
    const changedRow = await ctx.attemptRow(versioned.attemptId);
    assert.equal(changedRow.status, "failed");
    assert.equal(changedRow.heldProviderCode, null);
    assert.deepEqual(provider.tokenRequests, [], "⭐ none of them reached the provider");
    assert.equal((await ctx.storageOf(held.connectionId)).tokens, undefined);
  });
});

test("an endpoint change voids a held sign-in", async () => {
  await withApp(async (ctx) => {
    const held = await ctx.heldSignIn();
    const res = await fetch(`${ctx.app.baseUrl}/api/mcp/apps/${ctx.mcp.id}`, {
      method: "PATCH", headers: ctx.headers(ctx.ownerToken), body: JSON.stringify({ endpointUrl: "https://docs-moved.example.test/mcp" }),
    });
    assert.ok(res.status < 300, await res.text());
    const row = await ctx.attemptRow(held.attemptId);
    assert.equal(row.status, "failed");
    assert.equal(row.heldProviderCode, null);
  });
});

test("an expired provider code asks to connect again and marks the Connection", async () => {
  await withApp(async (ctx) => {
    const held = await ctx.heldSignIn();
    provider.completeError = new ManagedMcpGatewayError("MCP OAuth token exchange failed; check the client configuration and reconnect", "managed_mcp_unreachable", {
      cause: new InvalidGrantError("authorization code expired"),
    });
    const res = await ctx.complete(ctx.ownerToken, held.attemptId, { code: held.code, codeVerifier: held.verifier });
    assert.equal(res.status, 400);
    assert.equal(res.body.code, REFUSED);
    assert.match(String(res.body.error), /Connect the account again/u);
    const connection = await ctx.connectionRow(held.connectionId);
    assert.equal(connection.authStatus, "error");
    assert.match(connection.lastError ?? "", /^OAuth token exchange failed: invalid_grant/u);
    const row = await ctx.attemptRow(held.attemptId);
    assert.equal(row.status, "failed");
    assert.equal(row.heldProviderCode, null);
  });
});

test("provider errors go to the loopback with a fixed word; the browser cookie path is unchanged and the two never claim each other's attempts", async () => {
  await withApp(async (ctx) => {
    const declined = await ctx.startApp(ctx.ownerToken);
    const denied = await ctx.callback(declined.state, "error=access_denied&error_description=The+user+said+no");
    assert.equal(denied.res.status, 302);
    assert.equal(denied.location?.origin, `http://127.0.0.1:${declined.port}`);
    assert.equal(denied.location?.searchParams.get("error"), "denied");
    assert.equal(denied.location?.searchParams.get("attempt"), declined.attemptId);
    assert.ok(!denied.location!.toString().includes("said"), "the provider's text never reaches the loopback");
    assert.equal((await ctx.attemptRow(declined.attemptId)).status, "failed", "failed at once, not awaiting_app");
    const other = await ctx.startApp(ctx.ownerToken);
    assert.equal((await ctx.callback(other.state, "error=server_error")).location?.searchParams.get("error"), "failed");

    // The browser path: the binding cookie is still set, required and cleared.
    const web = await fetch(ctx.startUrl, { method: "POST", headers: ctx.headers(ctx.ownerToken), body: JSON.stringify({ name: "Browser" }) });
    const webBody = await web.json() as { authorizationUrl: string; attemptId: string; connectionId: string; launchUrl?: string };
    assert.equal(webBody.launchUrl, undefined);
    const [binding] = web.headers.getSetCookie();
    assert.match(binding ?? "", /^raft_mcp_oauth_[0-9a-f]{16}=/u);
    const webState = new URL(webBody.authorizationUrl).searchParams.get("state")!;
    const webRow = await ctx.attemptRow(webBody.attemptId);
    assert.equal(webRow.appCodeChallenge, null);
    assert.equal(webRow.authorizationUrlEnc, null, "a browser sign-in stores no launch target");
    const noCookie = await fetch(`${ctx.app.baseUrl}/api/mcp/oauth/callback?state=${encodeURIComponent(webState)}&code=web-code`, { redirect: "manual" });
    assert.equal(noCookie.status, 400, "⭐ a browser sign-in still needs its cookie");
    assert.equal(noCookie.headers.get("location"), null);
    const again = await fetch(ctx.startUrl, { method: "POST", headers: ctx.headers(ctx.ownerToken), body: JSON.stringify({ connectionId: webBody.connectionId }) });
    const againBody = await again.json() as { authorizationUrl: string; attemptId: string };
    const againState = new URL(againBody.authorizationUrl).searchParams.get("state")!;
    const cookie = again.headers.getSetCookie()[0]!.split(";")[0]!;
    const connected = await fetch(`${ctx.app.baseUrl}/api/mcp/oauth/callback?state=${encodeURIComponent(againState)}&code=web-code`, { headers: { Cookie: cookie } });
    assert.equal(connected.status, 200);
    assert.equal(await ctx.statusOf(ctx.ownerToken, againBody.attemptId), "connected");
    assert.deepEqual(provider.tokenRequests, ["web-code"]);

    // The browser claim never consumes an app attempt (and the app claim never holds a browser one).
    const { consumeManagedMcpOAuthAttempt } = await import("../services/managedMcpOAuthService");
    const { holdManagedMcpOAuthAppCallback } = await import("../services/managedMcpOAuthAppCompletion");
    const appStarted = await ctx.startApp(ctx.ownerToken);
    await assert.rejects(consumeManagedMcpOAuthAttempt(appStarted.state), { code: "managed_mcp_oauth_invalid_state" });
    assert.equal((await ctx.attemptRow(appStarted.attemptId)).status, "pending");
    const webOnly = await fetch(ctx.startUrl, { method: "POST", headers: ctx.headers(ctx.ownerToken), body: JSON.stringify({ name: "Browser two" }) });
    const webOnlyBody = await webOnly.json() as { authorizationUrl: string; attemptId: string };
    assert.equal(await holdManagedMcpOAuthAppCallback({ state: new URL(webOnlyBody.authorizationUrl).searchParams.get("state")!, authorizationCode: "x" }), null);
    assert.equal((await ctx.attemptRow(webOnlyBody.attemptId)).status, "pending");
  });
});

test("a new Connection waiting for the app is not reclaimed as abandoned until its window ends", async () => {
  await withApp(async (ctx) => {
    const held = await ctx.heldSignIn(ctx.ownerToken, { name: "Waiting" });
    // Older than the attempt TTL, as a slow sign-in's row would be.
    const old = new Date(Date.now() - 11 * 60_000);
    await getDb().update(managedMcpCredentials).set({ createdAt: old }).where(eq(managedMcpCredentials.id, held.connectionId));
    await getDb().update(managedMcpOAuthAttempts).set({ expiresAt: new Date(Date.now() - 60_000) }).where(eq(managedMcpOAuthAttempts.id, held.attemptId));
    // Another new shared Connection's start runs the reclaim.
    await ctx.startApp(ctx.ownerToken, { name: "Another" });
    assert.ok(await ctx.connectionRow(held.connectionId), "⭐ still there: its sign-in can still finish");
    assert.equal((await ctx.complete(ctx.ownerToken, held.attemptId, { code: held.code, codeVerifier: held.verifier })).status, 200);

    const lapsed = await ctx.heldSignIn(ctx.ownerToken, { name: "Lapsed" });
    await getDb().update(managedMcpCredentials).set({ createdAt: old }).where(eq(managedMcpCredentials.id, lapsed.connectionId));
    await getDb().update(managedMcpOAuthAttempts)
      .set({ expiresAt: new Date(Date.now() - 60_000), completionExpiresAt: new Date(Date.now() - 1_000) })
      .where(eq(managedMcpOAuthAttempts.id, lapsed.attemptId));
    await ctx.startApp(ctx.ownerToken, { name: "Yet another" });
    assert.equal(await ctx.connectionRow(lapsed.connectionId), undefined, "reclaimed once its window ended");
  });
});

// Review round 1 (@Bohan).

test("a malformed attempt id is refused like an unknown one, never a 500", async () => {
  await withApp(async (ctx) => {
    const held = await ctx.heldSignIn();
    const overHttp = await ctx.complete(ctx.ownerToken, "not-a-uuid", { code: held.code, codeVerifier: held.verifier });
    assert.equal(overHttp.status, 404, "the router's path guard answers first");
    const { completeManagedMcpOAuthFromApp } = await import("../services/managedMcpOAuthAppCompletion");
    const [row] = await getDb().select().from(managedMcpOAuthAttempts).where(eq(managedMcpOAuthAttempts.id, held.attemptId));
    await assert.rejects(completeManagedMcpOAuthFromApp({
      serverId: ctx.server.id, userId: ctx.owner.id, sessionFamilyId: row!.startSessionFamilyId,
      attemptId: "not-a-uuid", code: held.code, codeVerifier: held.verifier,
    }), { code: REFUSED }, "⭐ the service refuses it before the uuid comparison could throw");
    assert.equal((await ctx.attemptRow(held.attemptId)).status, "awaiting_app");
  });
});

test("a claimed completion keeps its new Connection from the reclaim for its window plus one lease, as the cleanup does", async () => {
  await withApp(async (ctx) => {
    const old = new Date(Date.now() - 11 * 60_000);
    const claim = async (name: string, windowEndedMsAgo: number) => {
      const held = await ctx.heldSignIn(ctx.ownerToken, { name });
      await getDb().update(managedMcpCredentials).set({ createdAt: old }).where(eq(managedMcpCredentials.id, held.connectionId));
      await getDb().update(managedMcpOAuthAttempts)
        .set({ status: "completing", expiresAt: new Date(Date.now() - 60_000), completionExpiresAt: new Date(Date.now() - windowEndedMsAgo) })
        .where(eq(managedMcpOAuthAttempts.id, held.attemptId));
      return held;
    };
    const slow = await claim("Slow", 30_000);
    await ctx.startApp(ctx.ownerToken, { name: "Another" });
    assert.ok(await ctx.connectionRow(slow.connectionId), "⭐ still inside its lease: not reclaimed");
    const dead = await claim("Dead", 61_000);
    await ctx.startApp(ctx.ownerToken, { name: "Yet another" });
    assert.equal(await ctx.connectionRow(dead.connectionId), undefined, "past the lease too: reclaimed");
  });
});

test("the cleanup cannot end a completion that holds the lease; one ended before the lease exchanges nothing", async () => {
  await withApp(async (ctx) => {
    const held = await ctx.heldSignIn();
    let cleanupDuringCompletion: unknown = null;
    provider.duringComplete = async () => {
      provider.duringComplete = null;
      // Long past window + lease, as for a completion that outlived both.
      cleanupDuringCompletion = await runManagedMcpOAuthAppAttemptCleanup(
        { attemptId: held.attemptId },
        { now: () => new Date(Date.now() + 10 * 60_000) },
      ).then(() => "ran", (error: unknown) => (error as { code?: string }).code ?? error);
    };
    const ok = await ctx.complete(ctx.ownerToken, held.attemptId, { code: held.code, codeVerifier: held.verifier });
    assert.equal(ok.status, 200, JSON.stringify(ok.body));
    assert.equal(cleanupDuringCompletion, "managed_mcp_oauth_busy", "the cleanup waits for the lease (and retries later)");
    const row = await ctx.attemptRow(held.attemptId);
    assert.equal(row.status, "consumed", "⭐ consumed under the lease: never failed while the Connection is ready");
    assert.equal(row.heldProviderCode, null);
    assert.equal((await ctx.connectionRow(held.connectionId)).authStatus, "ready");
    await runManagedMcpOAuthAppAttemptCleanup({ attemptId: held.attemptId }, { now: () => new Date(Date.now() + 10 * 60_000) });
    assert.equal((await ctx.attemptRow(held.attemptId)).status, "consumed", "the retried cleanup leaves it");

    // Claimed, but the cleanup ended it before the completion got the lease.
    const late = await ctx.heldSignIn(ctx.ownerToken, { connectionId: held.connectionId });
    const [claimed] = await getDb().update(managedMcpOAuthAttempts).set({ status: "completing" })
      .where(eq(managedMcpOAuthAttempts.id, late.attemptId)).returning();
    await getDb().update(managedMcpOAuthAttempts).set({ status: "failed", heldProviderCode: null })
      .where(eq(managedMcpOAuthAttempts.id, late.attemptId));
    const requestsBefore = provider.tokenRequests.length;
    const { completeManagedMcpOAuthConnection } = await import("../services/managedMcpOAuthService");
    await assert.rejects(completeManagedMcpOAuthConnection({ state: late.state, authorizationCode: "provider-code", appAttempt: claimed! }), { code: REFUSED });
    assert.equal(provider.tokenRequests.length, requestsBefore, "⭐ nothing exchanged for an attempt the cleanup ended");
    assert.equal((await ctx.attemptRow(late.attemptId)).status, "failed");
  });
});
