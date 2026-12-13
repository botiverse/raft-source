import { dbTestEveryCase as test } from "../test/integration/dbTest";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import { auth, type OAuthClientProvider } from "@modelcontextprotocol/sdk/client/auth.js";
import { BasicTracer, MemoryTraceSink } from "@botiverse/raft-shared";
import { getDb } from "../db/index";
import { managedMcpCredentials, managedMcpServers, users } from "../db/schema";
import { setDefaultTraceTracer } from "../tracing/semanticTrace";
import { createServer } from "./serverService";
import { createManagedMcpServer } from "./managedMcpService";
import { decryptManagedMcpSecret, encryptManagedMcpSecret } from "./managedMcpCredentialService";
import {
  __clearUnsavedManagedMcpRotationsForTests,
  __failManagedMcpTokenSavesForTests,
  __hangManagedMcpRefreshSaveForTests,
  __setManagedMcpRefreshTimingForTests,
  withManagedMcpOAuth,
} from "./managedMcpOAuthService";
import { managedMcpClientFetch } from "./managedMcpGateway";
import type { ManagedMcpOAuthStorage } from "./managedMcpOAuthProvider";

/**
 * #proj-apps:#146: one refresh per Connection at a time. A rotating provider with reuse detection
 * revokes the whole grant when a spent refresh token comes back, so a burst of parallel calls on an
 * expired token must send the stored refresh token once, and every other caller must use the grant
 * that refresh stored.
 */

const originalCredentialKey = process.env.SLOCK_MCP_CREDENTIAL_KEY;
let sink: MemoryTraceSink;

beforeEach(() => {
  process.env.SLOCK_MCP_CREDENTIAL_KEY = Buffer.alloc(32, 13).toString("base64");
  sink = new MemoryTraceSink();
  setDefaultTraceTracer(new BasicTracer({ sink }));
});

afterEach(() => {
  if (originalCredentialKey === undefined) delete process.env.SLOCK_MCP_CREDENTIAL_KEY;
  else process.env.SLOCK_MCP_CREDENTIAL_KEY = originalCredentialKey;
  setDefaultTraceTracer(null);
  __setManagedMcpRefreshTimingForTests(null);
  __failManagedMcpTokenSavesForTests(null);
  __hangManagedMcpRefreshSaveForTests(false);
  __clearUnsavedManagedMcpRotationsForTests();
});

const serverUrl = new URL("https://mcp.linear.app/mcp");

async function seedExpiredConnection() {
  const [user] = await getDb()
    .insert(users)
    .values({
      email: `mcp-refresh-${randomUUID()}@slock.test`,
      name: `mcp-refresh-${randomUUID().slice(0, 8)}`,
      displayName: "MCP Refresh Owner",
      passwordHash: "hash",
      emailVerified: true,
    })
    .returning();
  const server = await createServer("MCP Refresh Test", `mcp-refresh-${randomUUID()}`, user.id);
  const connection = await createManagedMcpServer({
    serverId: server.id,
    userId: user.id,
    name: "Linear",
    provider: "linear",
    authMode: "oauth",
    endpointUrl: "https://mcp.linear.app/mcp",
    vouchAsCreator: true,
  });
  const storage: ManagedMcpOAuthStorage = {
    redirectUrl: "https://raft.example.test/api/mcp/oauth/callback",
    clientInformation: {
      client_id: "https://raft.example.test/api/mcp/oauth/client-metadata",
      token_endpoint_auth_method: "none",
    },
    tokens: { access_token: "expired-access-token", refresh_token: "durable-refresh-token", token_type: "Bearer" },
    discoveryState: {
      authorizationServerUrl: "https://auth.example.test",
      authorizationServerMetadata: {
        issuer: "https://auth.example.test",
        authorization_endpoint: "https://auth.example.test/authorize",
        token_endpoint: "https://auth.example.test/token",
        response_types_supported: ["code"],
        token_endpoint_auth_methods_supported: ["none"],
      },
      resourceMetadata: {
        resource: "https://mcp.linear.app/mcp",
        authorization_servers: ["https://auth.example.test"],
      },
    },
  };
  await getDb()
    .update(managedMcpCredentials)
    .set({ encryptedOAuth: encryptManagedMcpSecret(storage) })
    .where(eq(managedMcpCredentials.mcpServerId, connection.id));
  await getDb()
    .update(managedMcpServers)
    .set({ oauthStatus: "connected", lastCheckError: null })
    .where(eq(managedMcpServers.id, connection.id));
  const [credential] = await getDb()
    .select()
    .from(managedMcpCredentials)
    .where(eq(managedMcpCredentials.mcpServerId, connection.id));
  return { server, connection, credential };
}

/**
 * A rotating authorization server with reuse detection: each refresh token works once; sending a
 * spent one revokes the grant (every later refresh is refused too), as Todoist's appeared to.
 */
function rotatingProvider(options: { hold?: Promise<void> } = {}) {
  let issued = 0;
  let revoked = false;
  const sent: string[] = [];
  const fetchFn = (async (_input: string | URL | Request, init?: RequestInit) => {
    const params = new URLSearchParams(String(init?.body));
    const refreshToken = params.get("refresh_token") ?? "";
    sent.push(refreshToken);
    if (options.hold) await options.hold;
    const current = issued === 0 ? "durable-refresh-token" : `rotated-refresh-${issued}`;
    if (revoked || refreshToken !== current) {
      revoked = true;
      return new Response(JSON.stringify({ error: "invalid_grant" }), { status: 400, headers: { "Content-Type": "application/json" } });
    }
    issued += 1;
    return new Response(JSON.stringify({
      access_token: `rotated-access-${issued}`,
      refresh_token: `rotated-refresh-${issued}`,
      token_type: "Bearer",
      expires_in: 3600,
    }), { status: 200, headers: { "Content-Type": "application/json" } });
  }) as typeof fetch;
  return { fetchFn, sent, issued: () => issued, revoked: () => revoked };
}

/** The SDK's auth flow as a tool call's MCP client runs it (managedMcpGateway.ts withClient). */
function authAsToolCall(provider: OAuthClientProvider, fetchFn: typeof fetch) {
  return auth(provider, { serverUrl, fetchFn: managedMcpClientFetch(fetchFn, provider).fetch });
}

function gate() {
  let open!: () => void;
  const opened = new Promise<void>((resolve) => {
    open = resolve;
  });
  return { open, opened };
}

async function storedCredential(connectionId: string) {
  const [credential] = await getDb()
    .select()
    .from(managedMcpCredentials)
    .where(eq(managedMcpCredentials.mcpServerId, connectionId));
  return { credential, storage: decryptManagedMcpSecret(credential.encryptedOAuth!) as ManagedMcpOAuthStorage };
}

function refreshEvents() {
  return sink.getAllLogEvents()
    .filter((event) => event.name === "server.managed_mcp.oauth_refresh")
    .map((event) => event.attrs ?? {});
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

test("⭐ parallel calls on an expired token send one refresh; every call gets the rotated grant", async () => {
  const { server, connection, credential } = await seedExpiredConnection();
  const release = gate();
  const provider = rotatingProvider({ hold: release.opened });
  const bothRead = { count: 0, gate: gate() };
  const tokensSeen: Array<string | undefined> = [];
  // A burst of three calls from one agent within a fraction of a second, as in the report: each
  // read the expired grant before any refresh, and each gets a 401 and refreshes.
  const call = () => withManagedMcpOAuth(server.id, connection.id, async (_managed, oauth) => {
    bothRead.count += 1;
    if (bothRead.count === 3) bothRead.gate.open();
    await bothRead.gate.opened;
    const result = await authAsToolCall(oauth, provider.fetchFn);
    tokensSeen.push(oauth.tokens()?.access_token);
    return result;
  });
  const calls = [call(), call(), call()];
  await bothRead.gate.opened;
  // The first refresh is held at the provider while the other two reach the gate and wait.
  await sleep(300);
  release.open();

  assert.deepEqual(await Promise.all(calls), ["AUTHORIZED", "AUTHORIZED", "AUTHORIZED"]);
  assert.deepEqual(provider.sent, ["durable-refresh-token"], "⭐ exactly one refresh request, with the stored refresh token");
  assert.equal(provider.revoked(), false, "no spent refresh token was ever sent");
  assert.deepEqual(tokensSeen, ["rotated-access-1", "rotated-access-1", "rotated-access-1"]);
  const stored = await storedCredential(connection.id);
  assert.equal(stored.storage.tokens?.refresh_token, "rotated-refresh-1", "the rotated refresh token is stored");
  assert.equal(stored.storage.tokens?.access_token, "rotated-access-1");
  assert.equal(stored.credential.leaseOwner, null, "the lease is released");

  const events = refreshEvents();
  assert.deepEqual(events.map((event) => event.outcome).sort(), ["refreshed", "reused_fresh_token", "reused_fresh_token"]);
  const refreshed = events.find((event) => event.outcome === "refreshed")!;
  assert.deepEqual(
    { ...refreshed, waited_ms: typeof refreshed.waited_ms },
    {
      server_id: server.id,
      mcp_server_id: connection.id,
      connection_id: credential.id,
      outcome: "refreshed",
      waited_ms: "number",
      http_status: 200,
      expires_in: 3600,
      refresh_token_rotated: true,
      token_saved: true,
      credential_version_before: credential.credentialVersion,
      credential_version_after: credential.credentialVersion + 1,
    },
  );
  for (const reused of events.filter((event) => event.outcome === "reused_fresh_token")) {
    assert.equal(reused.connection_id, credential.id);
    assert.equal(reused.credential_version_before, credential.credentialVersion);
    assert.ok(Number(reused.credential_version_after) > credential.credentialVersion, "the waiter saw the stored grant move");
    assert.ok(Number(reused.waited_ms) >= 200, "the waiter waited for the refresh");
  }
  const serialized = JSON.stringify(events);
  for (const secret of ["durable-refresh-token", "rotated-refresh-1", "rotated-access-1", "expired-access-token"]) {
    assert.equal(serialized.includes(secret), false, `no token value in the events (${secret})`);
  }
});

test("a call that read the grant before another call refreshed uses the stored grant, sending nothing", async () => {
  const { server, connection } = await seedExpiredConnection();
  const provider = rotatingProvider();
  const lateRead = gate();
  const refreshed = gate();
  const late = withManagedMcpOAuth(server.id, connection.id, async (_managed, oauth) => {
    assert.equal(oauth.tokens()?.access_token, "expired-access-token");
    lateRead.open();
    await refreshed.opened;
    const result = await authAsToolCall(oauth, provider.fetchFn);
    return { result, token: oauth.tokens()?.access_token };
  });
  await lateRead.opened;
  await withManagedMcpOAuth(server.id, connection.id, (_managed, oauth) => authAsToolCall(oauth, provider.fetchFn));
  refreshed.open();

  assert.deepEqual(await late, { result: "AUTHORIZED", token: "rotated-access-1" });
  assert.deepEqual(provider.sent, ["durable-refresh-token"], "the late call never sent the spent refresh token");
  assert.equal((await storedCredential(connection.id)).storage.tokens?.refresh_token, "rotated-refresh-1");
  assert.deepEqual(refreshEvents().map((event) => event.outcome), ["refreshed", "reused_fresh_token"]);
});

test("a refreshed grant whose save fails keeps the call working and is saved by the next refresh here, not sent again", async () => {
  const { server, connection } = await seedExpiredConnection();
  const provider = rotatingProvider();
  let failSaves = true;
  __failManagedMcpTokenSavesForTests(() => failSaves);
  const errors: unknown[][] = [];
  const originalError = console.error;
  console.error = (...args: unknown[]) => {
    errors.push(args);
  };
  let first: { result: string; token: string | undefined };
  try {
    first = await withManagedMcpOAuth(server.id, connection.id, async (_managed, oauth) => ({
      result: await authAsToolCall(oauth, provider.fetchFn),
      token: oauth.tokens()?.access_token,
    }));
  } finally {
    console.error = originalError;
  }
  assert.deepEqual(first, { result: "AUTHORIZED", token: "rotated-access-1" }, "the call goes on with the only copy of the grant");
  assert.equal((await storedCredential(connection.id)).storage.tokens?.refresh_token, "durable-refresh-token", "nothing was saved");
  assert.ok(errors.some(([line, fields]) => line === "mcp.oauth.refresh" && (fields as { tokenSaved?: boolean }).tokenSaved === false), "the failed save is logged");
  assert.deepEqual(
    refreshEvents().map(({ outcome, token_saved }) => ({ outcome, token_saved })),
    [{ outcome: "refreshed", token_saved: false }],
  );

  // The database is back. The next call holds the stored (spent) refresh token; this instance
  // saves and uses the grant it kept instead of sending it.
  failSaves = false;
  const second = await withManagedMcpOAuth(server.id, connection.id, async (_managed, oauth) => ({
    result: await authAsToolCall(oauth, provider.fetchFn),
    token: oauth.tokens()?.access_token,
  }));
  assert.deepEqual(second, { result: "AUTHORIZED", token: "rotated-access-1" });
  assert.deepEqual(provider.sent, ["durable-refresh-token"], "the spent refresh token is not sent again");
  assert.equal((await storedCredential(connection.id)).storage.tokens?.refresh_token, "rotated-refresh-1", "the kept grant is now stored");
  const recovered = refreshEvents()[1];
  assert.equal(recovered.outcome, "reused_fresh_token");
  assert.equal(recovered.recovered_unsaved, true);
  assert.equal(recovered.token_saved, true);
});

test("waiting for another refresh and the refresh request itself are bounded", async () => {
  const { server, connection } = await seedExpiredConnection();
  __setManagedMcpRefreshTimingForTests({ lockWaitMs: 300, requestTimeoutMs: 400 });
  const warnings = console.warn;
  console.warn = () => undefined;
  try {
    // A provider that never answers: the request is aborted at the timeout.
    let requests = 0;
    const stuck = (async (_input: string | URL | Request, init?: RequestInit) => {
      requests += 1;
      return new Promise<Response>((resolve, reject) => {
        init?.signal?.addEventListener("abort", () => reject(new DOMException("aborted", "AbortError")));
        // Only if nothing bounded the request: answer late, so the test fails instead of hanging.
        setTimeout(() => resolve(new Response("late", { status: 503 })), 3_000);
      });
    }) as typeof fetch;
    const holderStarted = gate();
    const holder = withManagedMcpOAuth(server.id, connection.id, async (_managed, oauth) => {
      holderStarted.open();
      return authAsToolCall(oauth, stuck);
    });
    await holderStarted.opened;
    await sleep(50);
    // A second call cannot get the lease within its wait, and fails as a retryable refresh.
    await assert.rejects(
      withManagedMcpOAuth(server.id, connection.id, (_managed, oauth) => authAsToolCall(oauth, stuck)),
      /temporarily unavailable/,
    );
    await assert.rejects(holder, /temporarily unavailable/);
    assert.equal(requests, 1, "the waiter sent nothing");
  } finally {
    console.warn = warnings;
  }
  const events = refreshEvents().map(({ outcome, error }) => ({ outcome, error }));
  assert.deepEqual(events, [
    { outcome: "error", error: "lock_timeout" },
    { outcome: "error", error: "timeout" },
  ]);
  const stored = await storedCredential(connection.id);
  assert.equal(stored.storage.tokens?.refresh_token, "durable-refresh-token");
  assert.equal(stored.credential.leaseOwner, null);
});

test("a refused refresh is reported with its status and OAuth error code", async () => {
  const { server, connection } = await seedExpiredConnection();
  const warnings = console.warn;
  console.warn = () => undefined;
  try {
    await assert.rejects(withManagedMcpOAuth(server.id, connection.id, (_managed, oauth) => authAsToolCall(oauth, (async () =>
      new Response(JSON.stringify({ error: "invalid_grant", error_description: "refresh token alice@example.test revoked" }), {
        status: 400,
        headers: { "Content-Type": "application/json" },
      })) as typeof fetch)));
  } finally {
    console.warn = warnings;
  }
  const [event] = refreshEvents();
  assert.equal(event.outcome, "refused");
  assert.equal(event.http_status, 400);
  assert.equal(event.refresh_error, "invalid_grant");
  assert.equal(JSON.stringify(event).includes("alice"), false, "no provider text");
});

/**
 * The SDK's auth flow as a tool call runs it, with `between` run after the refresh gate answered and
 * before the SDK saves that answer through the provider.
 */
function authWithPause(provider: OAuthClientProvider, fetchFn: typeof fetch, between: () => Promise<void>) {
  const gated = managedMcpClientFetch(fetchFn, provider).fetch;
  return auth(provider, {
    serverUrl,
    fetchFn: (async (input: string | URL | Request, init?: RequestInit) => {
      const response = await gated(input, init);
      if (new URLSearchParams(String(init?.body)).get("grant_type") === "refresh_token") await between();
      return response;
    }) as typeof fetch,
  });
}

for (const path of ["reused", "refreshed"] as const) {
  test(`the SDK's save of a ${path} grant never puts it back over a newer refresh (#18267 review)`, async () => {
    const { server, connection } = await seedExpiredConnection();
    const provider = rotatingProvider();
    const first = withManagedMcpOAuth(server.id, connection.id, async (_managed, oauth) => {
      if (path === "reused") {
        // Refresh by someone else while this call still holds the expired grant.
        await withManagedMcpOAuth(server.id, connection.id, (_m, other) => authAsToolCall(other, provider.fetchFn));
      }
      return authWithPause(oauth, provider.fetchFn, async () => {
        // Between the gate's answer and the SDK's save: a newer refresh lands (the access token
        // expired again, or the provider revoked it early).
        await withManagedMcpOAuth(server.id, connection.id, (_m, other) => authAsToolCall(other, provider.fetchFn));
      });
    });
    assert.equal(await first, "AUTHORIZED");
    const expectedIssued = 2;
    assert.equal(provider.issued(), expectedIssued);
    assert.equal(provider.revoked(), false, "no spent refresh token was sent");
    const stored = await storedCredential(connection.id);
    assert.equal(stored.storage.tokens?.refresh_token, `rotated-refresh-${expectedIssued}`, "the newest grant stays stored");
    assert.equal(stored.storage.tokens?.access_token, `rotated-access-${expectedIssued}`);
    assert.equal(stored.storage.tokens?.issuer, "https://auth.example.test", "stamped with its authorization server, as the SDK would");
  });
}

test("a save that hangs gives up before the lease lapses; the call goes on and the event says unsaved", async () => {
  const { server, connection } = await seedExpiredConnection();
  const provider = rotatingProvider();
  // A 60 s lease less a 59.6 s margin: about 400 ms of save time.
  __setManagedMcpRefreshTimingForTests({ lockWaitMs: 1_000, requestTimeoutMs: 1_000, saveLeaseMarginMs: 59_600 });
  __hangManagedMcpRefreshSaveForTests(true);
  const errors = console.error;
  console.error = () => undefined;
  const started = Date.now();
  let token: string | undefined;
  try {
    await withManagedMcpOAuth(server.id, connection.id, async (_managed, oauth) => {
      await authAsToolCall(oauth, provider.fetchFn);
      token = oauth.tokens()?.access_token;
    });
  } finally {
    console.error = errors;
  }
  assert.ok(Date.now() - started < 5_000, "bounded by the lease, not by the hung database");
  assert.equal(token, "rotated-access-1");
  const [event] = refreshEvents();
  assert.equal(event.outcome, "refreshed");
  assert.equal(event.token_saved, false);
});

test("the SDK's bookkeeping write after a refresh stores the new grant, never the spent one (#18267 review)", async () => {
  const { server, connection } = await seedExpiredConnection();
  const provider = rotatingProvider();
  const first = await withManagedMcpOAuth(server.id, connection.id, async (_managed, oauth) => {
    // The stored client has no `issuer` yet (saved before the SDK stamped it): the SDK writes it back
    // after the refresh and before saving the tokens. Another call refreshes in between.
    const save = oauth.saveTokens.bind(oauth);
    oauth.saveTokens = async (tokens) => {
      await withManagedMcpOAuth(server.id, connection.id, (_m, other) => authAsToolCall(other, provider.fetchFn));
      return save(tokens);
    };
    return authAsToolCall(oauth, provider.fetchFn);
  });
  assert.equal(first, "AUTHORIZED");
  assert.equal(provider.revoked(), false, "the other call never read (and sent) the spent refresh token");
  assert.deepEqual(provider.sent, ["durable-refresh-token", "rotated-refresh-1"]);
  assert.equal((await storedCredential(connection.id)).storage.tokens?.refresh_token, "rotated-refresh-2");
});
