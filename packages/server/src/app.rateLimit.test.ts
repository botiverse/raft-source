import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import express, { type Request } from "express";
import rateLimit, { ipKeyGenerator, MemoryStore } from "express-rate-limit";
import { asMachineId } from "@botiverse/raft-shared";
import {
  appInstallationReadLimiter,
  oauthIdentityTokenLimiter,
  oauthInstallationClientLimiter,
  oauthLookupBatchRateLimit,
  rateLimitUploadKey,
  rateLimitUserMachineOrIpKey,
  rateLimitUserOrIpKey,
  shouldSkipAttachmentRateLimit,
  shouldSkipAuthRateLimit,
  shouldSkipProductFeedbackRateLimit,
} from "./app";
import {
  APP_INSTALLATION_READ_PATTERNS,
  appInstallationRouter,
  hasAppInstallationBearerToken,
  isAppInstallationReadRateLimitedRoute,
} from "./routes/appInstallations";
import { clientIpForRateLimit } from "./lib/clientIpForRateLimit";
import {
  chargeOAuthLookupBatch,
  hasOAuthClientCredentials,
  isOAuthAccountLoginStatusRateLimitedRoute,
  isOAuthInstallationClientRateLimitedRoute,
  oauthIdentityTokenRateLimitKey,
} from "./routes/oauth";

test("rate limit keys preserve authenticated principal identity before IP fallback", () => {
  assert.equal(rateLimitUserOrIpKey({ userId: "user-1", ip: "2001:db8::1" }), "user-1");
  assert.equal(
    rateLimitUserMachineOrIpKey({
      userId: undefined,
      machineId: asMachineId("machine-1"),
      ip: "2001:db8::1",
    }),
    "machine-1",
  );
});

test("rate limit IP fallback normalizes IPv6 subnets", () => {
  assert.equal(rateLimitUserOrIpKey({ ip: "2001:db8::1" }), "2001:db8::/56");
  assert.equal(rateLimitUserMachineOrIpKey({ ip: "2001:db8::abcd:1" }), "2001:db8::/56");
});

test("rate limit IP fallback keeps IPv4 addresses as exact buckets", () => {
  assert.equal(rateLimitUserOrIpKey({ ip: "192.0.2.128" }), "192.0.2.128");
  assert.equal(rateLimitUserMachineOrIpKey({ ip: "::ffff:192.0.2.128" }), "192.0.2.128");
});

test("attachment rate limits isolate the pglite harness without weakening production", () => {
  const harnessRequests = [
    { method: "POST", surface: "upload" },
    { method: "GET", surface: "download" },
    // The download limiter is mounted before the upload router, so the upload
    // POST also traverses this surface.
    { method: "POST", surface: "download" },
  ] as const;

  for (const request of harnessRequests) {
    assert.equal(
      shouldSkipAttachmentRateLimit({ isTestEnv: true, ...request }),
      true,
      `${request.method} ${request.surface} should not inherit a finite shared bucket in the pglite harness`,
    );
  }

  assert.equal(
    shouldSkipAttachmentRateLimit({ isTestEnv: false, method: "POST", surface: "upload" }),
    false,
  );
  assert.equal(
    shouldSkipAttachmentRateLimit({ isTestEnv: false, method: "GET", surface: "download" }),
    false,
  );
  assert.equal(
    shouldSkipAttachmentRateLimit({ isTestEnv: false, method: "GET", surface: "upload" }),
    true,
  );
});

test("auth rate-limit override is explicit and confined to the pglite test harness", () => {
  assert.equal(
    shouldSkipAuthRateLimit({ isTestEnv: true, skipInTestHarness: true, path: "/login" }),
    true,
  );
  assert.equal(
    shouldSkipAuthRateLimit({ isTestEnv: true, skipInTestHarness: false, path: "/login" }),
    false,
  );
  assert.equal(
    shouldSkipAuthRateLimit({ isTestEnv: false, skipInTestHarness: true, path: "/login" }),
    false,
  );

  for (const path of ["/invite-info", "/accept-invite"]) {
    assert.equal(
      shouldSkipAuthRateLimit({ isTestEnv: false, skipInTestHarness: false, path }),
      true,
      `${path} keeps its existing dedicated-limiter exemption`,
    );
  }

  // A request the OAuth identity endpoints' per-token limit counted is not
  // counted again per IP, wherever it runs; one it did not count (no Bearer
  // token) is counted per IP as before.
  for (const isTestEnv of [false, true]) {
    for (const skipInTestHarness of [false, true]) {
      assert.equal(
        shouldSkipAuthRateLimit({ isTestEnv, skipInTestHarness, path: "/membership", countedPerAccessToken: true }),
        true,
        `counted per token (isTestEnv ${isTestEnv}, skipInTestHarness ${skipInTestHarness})`,
      );
    }
  }
  for (const path of ["/membership", "/userinfo", "/authorize", "/token"]) {
    assert.equal(
      shouldSkipAuthRateLimit({ isTestEnv: false, skipInTestHarness: false, path, countedPerAccessToken: false }),
      false,
      `${path} not counted per token stays counted per IP`,
    );
  }
  assert.equal(
    shouldSkipAuthRateLimit({ isTestEnv: false, skipInTestHarness: false, path: "/installation-token", countedByInstallationLimiter: true }),
    true,
    "installation limiters skip authLimiter",
  );
  assert.equal(
    shouldSkipAuthRateLimit({ isTestEnv: false, skipInTestHarness: false, path: "/installation-token", countedByInstallationLimiter: false }),
    false,
  );
});

const sha256Hex = (value: string) => createHash("sha256").update(value).digest("hex");

/** A request beneath an OAuth mount (`server`: the Server-scoped one's segment). */
function oauthRequest(input: { method?: string; path: string; authorization?: string; server?: string }): Pick<Request, "method" | "path" | "headers" | "params"> {
  const headers: Request["headers"] = {};
  if (input.authorization !== undefined) headers.authorization = input.authorization;
  const params: Request["params"] = {};
  if (input.server !== undefined) params.server = input.server;
  return { method: input.method ?? "GET", path: input.path, headers, params };
}

test("the OAuth identity endpoints' per-token key is the token's SHA-256, for those five routes with a Bearer token only", () => {
  const token = "slock_at_identity-limit-example";
  const bearer = `Bearer ${token}`;
  for (const path of ["/userinfo", "/servers", "/membership", "/serverinfo", "/agents"]) {
    const key = oauthIdentityTokenRateLimitKey(oauthRequest({ path, authorization: bearer }));
    assert.equal(key, sha256Hex(token), path);
    assert.ok(key !== null && !key.includes(token), `${path}: the key never carries the token`);
  }
  // As the router matches: HEAD answers as GET, a trailing slash is the same route.
  assert.equal(oauthIdentityTokenRateLimitKey(oauthRequest({ method: "HEAD", path: "/membership", authorization: bearer })), sha256Hex(token));
  assert.equal(oauthIdentityTokenRateLimitKey(oauthRequest({ path: "/userinfo/", authorization: bearer })), sha256Hex(token));
  // The Server-scoped mount serves three of them; servers and membership are 404 there and stay per IP.
  for (const path of ["/userinfo", "/serverinfo", "/agents"]) {
    assert.equal(oauthIdentityTokenRateLimitKey(oauthRequest({ path, authorization: bearer, server: "acme" })), sha256Hex(token), `scoped ${path}`);
  }
  for (const path of ["/servers", "/membership"]) {
    assert.equal(oauthIdentityTokenRateLimitKey(oauthRequest({ path, authorization: bearer, server: "acme" })), null, `scoped ${path}`);
  }
  // #proj-apps:#140: an App's receipt of its agent event, per token on the root mount; the scoped mount 404s it and keeps the per-IP limit.
  assert.equal(oauthIdentityTokenRateLimitKey(oauthRequest({ path: "/agent-events", authorization: bearer })), sha256Hex(token));
  assert.equal(oauthIdentityTokenRateLimitKey(oauthRequest({ path: "/agent-events", authorization: bearer, server: "acme" })), null);
  // Retired OAuth voice routes (#wg-live:#68): no longer in OAUTH_IDENTITY_ROUTES (keep per-IP limit and 404).
  for (const path of ["/agents/agent-1/voice/status", "/agents/agent-2/voice/ask"]) {
    for (const server of [undefined, "acme"]) {
      assert.equal(oauthIdentityTokenRateLimitKey(oauthRequest({ method: "POST", path, authorization: bearer, server })), null, `${server ?? "root"} ${path}`);
    }
  }

  // No Bearer token (no header, another scheme, an empty token): the per-IP limit takes it.
  for (const authorization of [undefined, `Basic ${Buffer.from("client:secret").toString("base64")}`, `bearer ${token}`, "Bearer", "Bearer "]) {
    assert.equal(oauthIdentityTokenRateLimitKey(oauthRequest({ path: "/userinfo", authorization })), null, `Authorization: ${authorization}`);
  }
  // Every other route of the router keeps the per-IP limit, Bearer token or not.
  for (const [method, path] of [
    ["GET", "/authorize"], ["POST", "/authorize/human"], ["POST", "/authorize/account"], ["POST", "/token"], ["GET", "/clients/lookup"],
    ["POST", "/installations/lookup"], ["POST", "/requests/agent"], ["POST", "/agent-events"], ["GET", "/link-preview"],
    ["GET", "/jwks"], ["GET", "/.well-known/openid-configuration"], ["POST", "/userinfo"], ["DELETE", "/membership"],
    ["GET", "/account-logins/sub-1"],
  ]) {
    assert.equal(oauthIdentityTokenRateLimitKey(oauthRequest({ method, path, authorization: bearer })), null, `${method} ${path}`);
  }
});

/** A MemoryStore that records every key it is asked to count. */
class RecordingStore extends MemoryStore {
  readonly keys: string[] = [];

  override async increment(key: string) {
    this.keys.push(key);
    return super.increment(key);
  }
}

/**
 * The limiter in front of a stand-in route: 204, or 401 for a token starting
 * `bad` (as the identity routes answer an invalid token).
 */
async function withLimiter(
  store: RecordingStore,
  enforce: boolean,
  run: (get: (path: string, authorization?: string) => Promise<Response>) => Promise<void>,
  invalidTokensPerIp = 100,
) {
  const app = express();
  app.use("/api/oauth", oauthIdentityTokenLimiter({ perToken: 2, invalidTokensPerIp, enforce, validate: false, store }), (req, res) => {
    res.status(req.headers.authorization?.startsWith("Bearer bad") ? 401 : 204).end();
  });
  const server = createServer(app);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  try {
    await run((path, authorization) => fetch(`${baseUrl}${path}`, authorization === undefined ? {} : { headers: { authorization } }));
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    store.shutdown();
  }
}

test("the upload limiter is keyed per agent (or per user), the address only for neither", () => {
  const machineId = asMachineId("machine-1");
  assert.equal(rateLimitUploadKey({ machineId, params: { id: "agent-a" }, ip: "192.0.2.1" }), "upload:agent:machine-1:agent-a");
  assert.equal(rateLimitUploadKey({ machineId, params: { id: "agent-b" }, ip: "192.0.2.1" }), "upload:agent:machine-1:agent-b");
  assert.equal(rateLimitUploadKey({ actingAgentId: "agent-a", ip: "192.0.2.1" }), "upload:agent:agent-a");
  assert.equal(rateLimitUploadKey({ userId: "user-1", ip: "192.0.2.1" }), "upload:user:user-1");
  assert.equal(rateLimitUploadKey({ ip: "2001:db8::1" }), "2001:db8::/56");
  assert.equal(rateLimitUploadKey({ machineId, params: { id: "x".repeat(500) }, ip: "192.0.2.1" }).length, "upload:agent:machine-1:".length + 64, "a long path id is bounded");
});

test("/internal/agent/:id/upload: many agents on one machine and one address each get their own 10 a minute", async () => {
  const store = new RecordingStore();
  const app = express();
  // Stands in for requireMachineAuth: the machine the key belongs to.
  app.use("/internal/agent/:id/upload", (req, _res, next) => {
    req.machineId = asMachineId("machine-1");
    next();
  }, rateLimit({ windowMs: 60_000, max: 10, keyGenerator: rateLimitUploadKey, store, validate: false }), (_req, res) => {
    res.status(204).end();
  });
  const server = createServer(app);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const upload = (agentId: string) => fetch(`${baseUrl}/internal/agent/${agentId}/upload`, { method: "POST" }).then((res) => res.status);
  try {
    for (let i = 0; i < 10; i += 1) assert.equal(await upload("agent-a"), 204, `agent-a upload ${i + 1}`);
    assert.equal(await upload("agent-a"), 429, "the 11th in the minute");
    assert.equal(await upload("agent-b"), 204, "another agent on the same machine and address is not limited by the first");
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    store.shutdown();
  }
  assert.deepEqual(new Set(store.keys), new Set(["upload:agent:machine-1:agent-a", "upload:agent:machine-1:agent-b"]));
});

test("the per-token limiter's store holds the token's hash, never the token; past the limit it answers the auth limiter's 429 with Retry-After", async () => {
  const token = "slock_at_identity-limit-store";
  const store = new RecordingStore();
  await withLimiter(store, true, async (get) => {
    assert.equal((await get("/api/oauth/userinfo")).status, 204, "no Bearer token passes on uncounted");
    assert.equal((await get("/api/oauth/authorize", `Bearer ${token}`)).status, 204, "another route passes on uncounted");
    assert.deepEqual(store.keys, []);

    assert.equal((await get("/api/oauth/userinfo", `Bearer ${token}`)).status, 204);
    assert.equal((await get("/api/oauth/membership?server_id=x", `Bearer ${token}`)).status, 204);
    const limited = await get("/api/oauth/agents", `Bearer ${token}`);
    assert.equal(limited.status, 429);
    assert.deepEqual(await limited.json(), { error: "Too many requests, please try again later" });
    assert.ok(Number(limited.headers.get("retry-after")) > 0, `Retry-After: ${limited.headers.get("retry-after")}`);
  });
  assert.deepEqual(store.keys, [sha256Hex(token), sha256Hex(token), sha256Hex(token)]);
  for (const key of store.keys) assert.ok(key !== token && !key.includes(token), "a store key never is or carries the token");
});

test("invalid tokens spend the IP's budget and are refused once it is spent, whatever the token; valid tokens never spend it", async () => {
  const store = new RecordingStore();
  await withLimiter(store, true, async (get) => {
    // More valid requests than the IP's invalid-token budget (2), each with its own token: none is refused.
    for (let i = 0; i < 4; i += 1) assert.equal((await get("/api/oauth/userinfo", `Bearer good-${i}`)).status, 204, `valid token ${i}`);
    // A new invalid token each time: 401 until the IP's budget is spent, then 429 before the route runs.
    assert.equal((await get("/api/oauth/userinfo", "Bearer bad-1")).status, 401);
    assert.equal((await get("/api/oauth/membership", "Bearer bad-2")).status, 401);
    const sprayed = await get("/api/oauth/agents", "Bearer bad-3");
    assert.equal(sprayed.status, 429);
    assert.deepEqual(await sprayed.json(), { error: "Too many requests, please try again later" });
    assert.equal(sprayed.headers.get("ratelimit-limit"), "2", "refused by the IP's invalid-token limit");
    assert.ok(Number(sprayed.headers.get("retry-after")) > 0, `Retry-After: ${sprayed.headers.get("retry-after")}`);
    // Checked before the lookup: the IP's valid tokens wait too, until the window resets.
    assert.equal((await get("/api/oauth/userinfo", "Bearer good-new")).status, 429);
    // A request with no Bearer token is not this limit's (the auth limiter's, per IP).
    assert.equal((await get("/api/oauth/userinfo")).status, 204);
  }, 2);
  // bad-3 and good-new were refused before the per-token limit.
  assert.equal(store.keys.length, 6);
});

test("the per-token limiter counts nothing while not enforced (the pglite harness), leaving those routes to the per-IP limit", async () => {
  const store = new RecordingStore();
  await withLimiter(store, false, async (get) => {
    for (let i = 0; i < 3; i += 1) assert.equal((await get("/api/oauth/userinfo", "Bearer slock_at_unenforced")).status, 204);
  });
  assert.deepEqual(store.keys, []);
});

test("installation read route and token matchers cover all 9 GET/HEAD read routes with raft_installation_ tokens", () => {
  for (const path of [
    "/server",
    "/server/",
    "/SERVER",
    "/members",
    "/members/",
    "/MEMBERS",
    "/members/11111111-1111-4111-8111-111111111111/role",
    "/MEMBERS/11111111-1111-4111-8111-111111111111/ROLE",
    "/members/11111111-1111-4111-8111-111111111111/agents/22222222-2222-4222-8222-222222222222/manage",
    "/agents",
    "/Agents",
    "/agents/11111111-1111-4111-8111-111111111111",
    "/agents/11111111-1111-4111-8111-111111111111/",
    "/AGENTS/11111111-1111-4111-8111-111111111111",
    "/agents/11111111-1111-4111-8111-111111111111/status",
    "/agents/11111111-1111-4111-8111-111111111111/status/",
    "/AGENTS/11111111-1111-4111-8111-111111111111/STATUS",
    "/channels",
    "/computers",
  ]) {
    assert.equal(isAppInstallationReadRateLimitedRoute({ method: "GET", path }), true, `GET ${path}`);
    assert.equal(isAppInstallationReadRateLimitedRoute({ method: "HEAD", path }), true, `HEAD ${path}`);
    assert.equal(isAppInstallationReadRateLimitedRoute({ method: "POST", path }), false, `POST ${path}`);
  }
  for (const [method, path] of [
    ["POST", "/agent-reminder-messages"],
    ["GET", "/agent-reminder-messages"],
    ["GET", "/server//"],
    ["GET", "/agents//"],
    ["GET", "/agents/11111111-1111-4111-8111-111111111111//"],
    ["GET", "/agents/11111111-1111-4111-8111-111111111111/status//"],
    ["GET", "/agents/a/b/status"],
    ["GET", "/unknown"],
    ["GET", "/members/a/b/role"],
  ]) {
    assert.equal(isAppInstallationReadRateLimitedRoute({ method, path }), false, `${method} ${path}`);
  }
  assert.equal(hasAppInstallationBearerToken({ headers: { authorization: "Bearer raft_installation_abc" } }), true);
  for (const authorization of [undefined, "Bearer ", "Bearer raft_installation_", "Bearer slock_at_abc", "Basic Zm9vOmJhcg=="]) {
    assert.equal(hasAppInstallationBearerToken({ headers: authorization === undefined ? {} : { authorization } }), false, String(authorization));
  }
});

test("every GET/HEAD/ALL route registered on appInstallationRouter has a 1:1 match in APP_INSTALLATION_READ_PATTERNS", () => {
  const stack = (appInstallationRouter as unknown as {
    stack?: Array<{
      route?: { path?: unknown; methods?: Record<string, boolean> };
      handle?: { stack?: unknown[] };
    }>;
  }).stack ?? [];
  const readPaths: string[] = [];
  for (const layer of stack) {
    assert.equal(
      Array.isArray(layer.handle?.stack),
      false,
      "nested subrouters on appInstallationRouter must be explicitly handled by the rate-limit coverage guard",
    );
    const methods = layer.route?.methods;
    if (!methods || (!methods.get && !methods.head && !methods._all)) continue;
    const rawPaths = Array.isArray(layer.route?.path) ? layer.route.path : [layer.route?.path];
    for (const rawPath of rawPaths) {
      assert.equal(typeof rawPath, "string", `expected string route path on appInstallationRouter, got ${String(rawPath)}`);
      assert.equal(
        /[{}*+?()\\]/.test(rawPath),
        false,
        `route path "${rawPath}" uses Express 5 special syntax; update the coverage guard to expand every variant`,
      );
      readPaths.push(rawPath);
    }
  }
  assert.equal(readPaths.length, 9, `expected 9 GET/HEAD/ALL routes on appInstallationRouter, found ${readPaths.length}: ${readPaths.join(", ")}`);
  assert.equal(
    APP_INSTALLATION_READ_PATTERNS.length,
    readPaths.length,
    "APP_INSTALLATION_READ_PATTERNS must stay 1:1 with registered read routes (no missing or stale leftover patterns)",
  );
  const sampleUuid = "11111111-1111-4111-8111-111111111111";
  const concretePaths = readPaths.map((routePath) => routePath.replace(/:[^/]+/g, sampleUuid));
  for (let i = 0; i < readPaths.length; i += 1) {
    const routePath = readPaths[i]!;
    const concrete = concretePaths[i]!;
    assert.equal(
      isAppInstallationReadRateLimitedRoute({ method: "GET", path: concrete }),
      true,
      `GET ${routePath} (${concrete}) must be covered by APP_INSTALLATION_READ_PATTERNS`,
    );
    assert.equal(
      isAppInstallationReadRateLimitedRoute({ method: "HEAD", path: concrete }),
      true,
      `HEAD ${routePath} (${concrete}) must be covered by APP_INSTALLATION_READ_PATTERNS`,
    );
  }
  for (const pattern of APP_INSTALLATION_READ_PATTERNS) {
    assert.equal(
      concretePaths.some((concrete) => pattern.test(concrete)),
      true,
      `pattern ${pattern} does not match any registered GET/HEAD/ALL route on appInstallationRouter`,
    );
  }
});

test("OAuth installation client route and credential matchers cover only root POST /installation-token and /installations/lookup", () => {
  for (const path of ["/installation-token", "/installation-token/", "/INSTALLATION-TOKEN", "/installations/lookup", "/INSTALLATIONS/LOOKUP"]) {
    assert.equal(isOAuthInstallationClientRateLimitedRoute({ method: "POST", path, params: {} }), true, `root POST ${path}`);
    assert.equal(isOAuthInstallationClientRateLimitedRoute({ method: "GET", path, params: {} }), false, `root GET ${path}`);
    assert.equal(isOAuthInstallationClientRateLimitedRoute({ method: "POST", path, params: { server: "acme" } }), false, `scoped POST ${path}`);
  }
  for (const path of ["/token", "/installation-token//", "/installations/lookup//"]) {
    assert.equal(isOAuthInstallationClientRateLimitedRoute({ method: "POST", path, params: {} }), false, path);
  }
  assert.equal(isOAuthInstallationClientRateLimitedRoute({ method: "GET", path: "/account-logins/sub-1", params: {} }), false);
  assert.equal(hasOAuthClientCredentials({ headers: { authorization: `Basic ${Buffer.from("cid:secret").toString("base64")}` }, body: {} }), true);
  assert.equal(hasOAuthClientCredentials({ headers: {}, body: { client_id: "cid", client_secret: "secret" } }), true);
  assert.equal(hasOAuthClientCredentials({ headers: {}, body: { clientId: "cid", clientSecret: "secret" } }), true);
  assert.equal(hasOAuthClientCredentials({ headers: {}, body: {} }), false);
  assert.equal(hasOAuthClientCredentials({ headers: { authorization: "Basic dXNlcg==" }, body: {} }), false);
});

test("the account login status limiter covers only root GET/HEAD /account-logins/:sub", () => {
  for (const path of ["/account-logins/sub-1", "/account-logins/sub-1/", "/ACCOUNT-LOGINS/sub-1"]) {
    for (const method of ["GET", "HEAD"]) {
      assert.equal(isOAuthAccountLoginStatusRateLimitedRoute({ method, path, params: {} }), true, `root ${method} ${path}`);
    }
    assert.equal(isOAuthAccountLoginStatusRateLimitedRoute({ method: "POST", path, params: {} }), false, `root POST ${path}`);
    assert.equal(isOAuthAccountLoginStatusRateLimitedRoute({ method: "GET", path, params: { server: "acme" } }), false, `scoped GET ${path}`);
  }
  for (const path of ["/account-logins", "/account-logins/", "/account-logins/a/b", "/installation-token", "/servers"]) {
    assert.equal(isOAuthAccountLoginStatusRateLimitedRoute({ method: "GET", path, params: {} }), false, path);
  }
});

test("appInstallationReadLimiter and oauthInstallationClientLimiter key stores by verified IDs (never secrets) and refund only verified requests on the IP invalid budget", async () => {
  const installStore = new RecordingStore();
  const clientStore = new RecordingStore();
  const app = express();
  app.use(express.json());
  app.use("/api/app-installation", appInstallationReadLimiter({
    perInstallation: 2,
    invalidTokensPerIp: 2,
    enforce: true,
    validate: false,
    store: installStore,
  }), async (req, res) => {
    const auth = req.headers.authorization;
    if (auth === "Bearer raft_installation_good") {
      const check = res.locals.appInstallationReadRateLimitCheck as ((id: string) => Promise<{ allowed: true } | { allowed: false; sendResponse: () => void }>) | undefined;
      if (check) {
        const decision = await check("inst-verified-1");
        if (!decision.allowed) {
          decision.sendResponse();
          return;
        }
      }
      res.status(204).end();
      return;
    }
    res.status(401).end();
  });
  app.use("/api/oauth", oauthInstallationClientLimiter({
    perClient: 2,
    invalidClientsPerIp: 2,
    enforce: true,
    validate: false,
    store: clientStore,
  }), async (req, res) => {
    if (req.headers.authorization === `Basic ${Buffer.from("cid:good-secret").toString("base64")}`) {
      const check = res.locals.oauthInstallationClientRateLimitCheck as ((id: string) => Promise<boolean>) | undefined;
      if (check && !(await check("client-verified-1"))) return;
      res.status(204).end();
      return;
    }
    res.status(401).end();
  });

  const server = createServer(app);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  try {
    // Valid installation reads: 2 pass, 3rd is 429 keyed by inst-verified-1 (never token).
    assert.equal((await fetch(`${baseUrl}/api/app-installation/agents`, { headers: { authorization: "Bearer raft_installation_good" } })).status, 204);
    assert.equal((await fetch(`${baseUrl}/api/app-installation/agents`, { headers: { authorization: "Bearer raft_installation_good" } })).status, 204);
    const installLimited = await fetch(`${baseUrl}/api/app-installation/agents`, { headers: { authorization: "Bearer raft_installation_good" } });
    assert.equal(installLimited.status, 429);
    assert.equal(installLimited.headers.get("ratelimit-limit"), "2");
    assert.ok(Number(installLimited.headers.get("retry-after")) > 0);
    // Invalid installation tokens spend only the IP invalid budget, never inst-verified-1.
    assert.equal((await fetch(`${baseUrl}/api/app-installation/agents`, { headers: { authorization: "Bearer raft_installation_bad1" } })).status, 401);
    assert.equal((await fetch(`${baseUrl}/api/app-installation/agents`, { headers: { authorization: "Bearer raft_installation_bad2" } })).status, 401);
    assert.equal((await fetch(`${baseUrl}/api/app-installation/agents`, { headers: { authorization: "Bearer raft_installation_bad3" } })).status, 429);
    assert.deepEqual(installStore.keys, ["inst-verified-1", "inst-verified-1", "inst-verified-1"]);

    // Wrong secret for public client_id never touches clientStore.
    const badBasic = `Basic ${Buffer.from("cid:wrong-secret").toString("base64")}`;
    const goodBasic = `Basic ${Buffer.from("cid:good-secret").toString("base64")}`;
    assert.equal((await fetch(`${baseUrl}/api/oauth/installation-token`, { method: "POST", headers: { authorization: badBasic } })).status, 401);
    assert.deepEqual(clientStore.keys, []);
    // Valid client still gets its full 2-request budget (wrong secret did not spend it).
    assert.equal((await fetch(`${baseUrl}/api/oauth/installation-token`, { method: "POST", headers: { authorization: goodBasic } })).status, 204);
    assert.equal((await fetch(`${baseUrl}/api/oauth/installations/lookup`, { method: "POST", headers: { authorization: goodBasic } })).status, 204);
    const clientLimited = await fetch(`${baseUrl}/api/oauth/installation-token`, { method: "POST", headers: { authorization: goodBasic } });
    assert.equal(clientLimited.status, 429);
    assert.equal(clientLimited.headers.get("ratelimit-limit"), "2");
    assert.deepEqual(clientStore.keys, ["client-verified-1", "client-verified-1", "client-verified-1"]);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    installStore.shutdown();
    clientStore.shutdown();
  }
});

test("product feedback keeps production writes limited while tests and slockdev stay repeatable", () => {
  for (const method of ["GET", "HEAD", "OPTIONS"]) {
    assert.equal(
      shouldSkipProductFeedbackRateLimit({
        isSlockdev: false,
        isTestEnv: false,
        method,
      }),
      true,
      `${method} is a read-only feedback operation`,
    );
  }

  assert.equal(
    shouldSkipProductFeedbackRateLimit({
      isSlockdev: false,
      isTestEnv: false,
      method: "POST",
    }),
    false,
  );
  assert.equal(
    shouldSkipProductFeedbackRateLimit({
      isSlockdev: false,
      isTestEnv: true,
      method: "POST",
    }),
    true,
  );
  assert.equal(
    shouldSkipProductFeedbackRateLimit({
      isSlockdev: true,
      isTestEnv: false,
      method: "POST",
    }),
    true,
  );
});

/**
 * The auth limiter (max 10 here) and the lookup batch's charge on its store, in
 * front of a stand-in lookup for `n` Servers: 204 once all are counted.
 */
async function withLookupBatchLimiter(
  skip: boolean,
  run: (lookup: (servers: number) => Promise<{ status: number; body: string; remaining: string | null; retryAfter: string | null }>) => Promise<void>,
) {
  const store = new MemoryStore();
  const max = 10;
  const app = express();
  app.use(
    rateLimit({
      store,
      keyGenerator: (req) => ipKeyGenerator(clientIpForRateLimit(req)),
      windowMs: 60_000,
      max,
      standardHeaders: true,
      legacyHeaders: false,
      message: { error: "Too many requests, please try again later" },
      validate: false,
      skip: () => skip,
    }),
    oauthLookupBatchRateLimit({ store, max, skip: () => skip }),
    async (req, res) => {
      if (!(await chargeOAuthLookupBatch(res, Number(req.query.n) - 1))) return;
      res.status(204).end();
    },
  );
  const server = createServer(app);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  try {
    await run(async (servers) => {
      const res = await fetch(`${baseUrl}/lookup?n=${servers}`);
      return { status: res.status, body: await res.text(), remaining: res.headers.get("ratelimit-remaining"), retryAfter: res.headers.get("retry-after") };
    });
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    store.shutdown();
  }
}

test("a lookup batch spends one auth-limiter hit per Server on the auth limiter's own counter; past it, the auth limiter's 429", async () => {
  await withLookupBatchLimiter(false, async (lookup) => {
    const first = await lookup(4);
    assert.equal(first.status, 204);
    assert.equal(first.remaining, "6", "four Servers, four hits");
    const single = await lookup(1);
    assert.equal(single.status, 204);
    assert.equal(single.remaining, "5", "a single lookup after it sees the batch's hits");
    const atLimit = await lookup(5);
    assert.equal(atLimit.status, 204, "exactly at the limit");
    assert.equal(atLimit.remaining, "0");
    assert.equal((await lookup(1)).status, 429, "the next single lookup is limited");
  });
  await withLookupBatchLimiter(false, async (lookup) => {
    assert.equal((await lookup(4)).status, 204);
    const over = await lookup(7);
    assert.equal(over.status, 429, "the batch's own Servers take it past the limit");
    assert.equal(over.body, JSON.stringify({ error: "Too many requests, please try again later" }));
    assert.ok(Number(over.retryAfter) > 0, "Retry-After");
  });
});

test("a lookup batch the auth limiter skips is not charged", async () => {
  await withLookupBatchLimiter(true, async (lookup) => {
    for (let i = 0; i < 3; i += 1) assert.equal((await lookup(50)).status, 204);
  });
});
