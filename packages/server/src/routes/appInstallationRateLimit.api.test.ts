import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import { createApiTest } from "../test/integration/apiTest";
import { getDb } from "../db/index";
import { oauthAppPermissionRevisions, oauthClientInstalls, oauthClients } from "../db/schema";
import { createOAuthClient } from "../services/oauthService";
import { mintAppInstallationCredential } from "../services/appInstallationCredentialService";

// A3 (#proj-stamp:#130, Tenny):
// - `/api/app-installation/*` read routes are limited per verified installation
//   (600/min/replica in prod), never spending `authLimiter` (so valid App
//   backend reads never starve `/api/oauth/token`).
// - `POST /api/oauth/installation-token` and `POST /api/oauth/installations/lookup`
//   on the root mount share a per-verified-client budget (300/min/replica in
//   prod), never spending `authLimiter`.
// - Missing credentials, non-installation Bearer prefixes, writes (`POST
//   /agent-reminder-messages`), unknown paths (404), and scoped `/oidc/:server`
//   404s stay on `authLimiter` (200/min/IP).
// - Invalid credentials (401) spend a per-IP invalid budget (200/min in prod)
//   and never spend a valid installation's or client's quota.
const PER_INSTALL = 3;
const PER_CLIENT = 3;
const INVALID_PER_IP = 4;
const PER_IP = 200;

const test = createApiTest({
  appInstallationReadRateLimitMax: PER_INSTALL,
  appInstallationInvalidTokenRateLimitMax: INVALID_PER_IP,
  oauthInstallationClientRateLimitMax: PER_CLIENT,
  oauthInstallationInvalidClientRateLimitMax: INVALID_PER_IP,
});

const RATE_LIMITED = { error: "Too many requests, please try again later" };

function basic(clientId: string, secret: string) {
  return `Basic ${Buffer.from(`${clientId}:${secret}`).toString("base64")}`;
}

async function ipAuthBudgetLeft(baseUrl: string): Promise<number> {
  const res = await fetch(`${baseUrl}/api/oauth/authorize`);
  await res.body?.cancel();
  assert.equal(res.headers.get("ratelimit-limit"), String(PER_IP), "fixture: /authorize is behind the per-IP authLimiter");
  return Number(res.headers.get("ratelimit-remaining"));
}

async function seedApps<H extends { id: string }>(
  db: ReturnType<typeof getDb>,
  seed: { human: () => Promise<H>; server: (input: { owner: H }) => Promise<{ id: string; slug: string }> },
) {
  const owner = await seed.human();
  const serverA = await seed.server({ owner });
  const serverB = await seed.server({ owner });
  const suffix = randomUUID().slice(0, 8);
  const appA = await createOAuthClient({
    serverId: serverA.id,
    createdByUserId: owner.id,
    appType: "third_party_global",
    name: "Install Limit App A",
    clientId: `inst-lim-a-${suffix}`,
  });
  const appB = await createOAuthClient({
    serverId: serverA.id,
    createdByUserId: owner.id,
    appType: "third_party_global",
    name: "Install Limit App B",
    clientId: `inst-lim-b-${suffix}`,
  });
  const [revA] = await db.insert(oauthAppPermissionRevisions).values({
    clientId: appA.client.id,
    revision: 1,
    requestedGroups: ["server", "agent"],
    requestedEvents: [],
    state: "active",
    createdByType: "human",
    createdById: owner.id,
  }).returning();
  await db.update(oauthClients).set({
    outboundRequestRevision: 1,
    outboundCurrentRevisionId: revA!.id,
    outboundCurrentGroups: ["server", "agent"],
    outboundCurrentEvents: [],
  }).where(eq(oauthClients.id, appA.client.id));
  const [installA1] = await db.insert(oauthClientInstalls).values({
    serverId: serverA.id,
    clientId: appA.client.id,
    installedByUserId: owner.id,
    approvedRequestRevisionId: revA!.id,
    approvedGroups: ["server", "agent"],
    grantRevision: 1,
  }).returning();
  const [installA2] = await db.insert(oauthClientInstalls).values({
    serverId: serverB.id,
    clientId: appA.client.id,
    installedByUserId: owner.id,
    approvedRequestRevisionId: revA!.id,
    approvedGroups: ["server", "agent"],
    grantRevision: 1,
  }).returning();
  const [installB1] = await db.insert(oauthClientInstalls).values({
    serverId: serverA.id,
    clientId: appB.client.id,
    installedByUserId: owner.id,
    approvedGroups: [],
    grantRevision: 1,
  }).returning();
  const tokenA1First = await mintAppInstallationCredential({ clientId: appA.client.id, installationId: installA1!.id, requestedGroups: ["server", "agent"] });
  const tokenA1Second = await mintAppInstallationCredential({ clientId: appA.client.id, installationId: installA1!.id, requestedGroups: ["server", "agent"] });
  const tokenA2 = await mintAppInstallationCredential({ clientId: appA.client.id, installationId: installA2!.id, requestedGroups: ["server", "agent"] });
  assert.ok(tokenA1First && tokenA1Second && tokenA2);
  return {
    owner,
    serverA,
    serverB,
    appA,
    appB,
    installA1: installA1!,
    installA2: installA2!,
    installB1: installB1!,
    tokenA1First: tokenA1First.token,
    tokenA1Second: tokenA1Second.token,
    tokenA2: tokenA2.token,
  };
}

test("installation read endpoints are limited per verified installation (shared across rotated tokens), never spending authLimiter", async ({ app, db, seed }) => {
  const f = await seedApps(db, seed);
  const before = await ipAuthBudgetLeft(app.baseUrl);
  const read = (path: string, token?: string) => fetch(`${app.baseUrl}/api/app-installation${path}`, token === undefined ? {} : { headers: { Authorization: `Bearer ${token}` } });

  // Installation A1: two different tokens minted for the same installation share ONE budget,
  // including HEAD and mixed-case paths (Express default case-insensitive routing).
  const r1 = await read(`/members/${f.owner.id}/role`, f.tokenA1First);
  assert.equal(r1.status, 200);
  assert.equal(r1.headers.get("ratelimit-limit"), String(PER_INSTALL));
  assert.equal(r1.headers.get("cache-control"), "private, max-age=60");

  const r2 = await read("/AGENTS", f.tokenA1Second);
  assert.equal(r2.status, 200);
  assert.equal(r2.headers.get("ratelimit-limit"), String(PER_INSTALL));

  const r3 = await fetch(`${app.baseUrl}/api/app-installation/members/${f.owner.id}/role`, {
    method: "HEAD",
    headers: { Authorization: `Bearer ${f.tokenA1First}` },
  });
  assert.equal(r3.status, 200);
  assert.equal(r3.headers.get("ratelimit-limit"), String(PER_INSTALL));
  assert.equal(r3.headers.get("cache-control"), "private, max-age=60");

  const limitedA1 = await fetch(`${app.baseUrl}/api/app-installation/members/${f.owner.id}/role`, {
    method: "HEAD",
    headers: { Authorization: `Bearer ${f.tokenA1Second}` },
  });
  assert.equal(limitedA1.status, 429);
  assert.equal(limitedA1.headers.get("ratelimit-limit"), String(PER_INSTALL));
  assert.ok(Number(limitedA1.headers.get("retry-after")) > 0);
  assert.equal(limitedA1.headers.get("cache-control"), "private, no-store");

  const limitedA1Get = await read(`/members/${f.owner.id}/role`, f.tokenA1Second);
  assert.equal(limitedA1Get.status, 429);
  assert.deepEqual(await limitedA1Get.json(), RATE_LIMITED);
  assert.equal(limitedA1Get.headers.get("cache-control"), "private, no-store");

  // Installation A2 of the same App from the same IP has its own independent budget,
  // covering GET/HEAD /agents/:agentId/status end to end.
  const statusPath = `/agents/${randomUUID()}/status`;
  const a2Role = await read(`/members/${f.owner.id}/role`, f.tokenA2);
  assert.equal(a2Role.status, 200);
  assert.equal(a2Role.headers.get("ratelimit-limit"), String(PER_INSTALL));

  const a2StatusGet = await read(statusPath, f.tokenA2);
  assert.equal(a2StatusGet.status, 200);
  assert.equal(a2StatusGet.headers.get("ratelimit-limit"), String(PER_INSTALL));
  assert.equal(a2StatusGet.headers.get("cache-control"), "private, no-store");
  assert.deepEqual(await a2StatusGet.json(), { active: false });

  const a2StatusHead = await fetch(`${app.baseUrl}/api/app-installation${statusPath}`, {
    method: "HEAD",
    headers: { Authorization: `Bearer ${f.tokenA2}` },
  });
  assert.equal(a2StatusHead.status, 200);
  assert.equal(a2StatusHead.headers.get("ratelimit-limit"), String(PER_INSTALL));
  assert.equal(a2StatusHead.headers.get("cache-control"), "private, no-store");

  const a2Limited = await read(statusPath, f.tokenA2);
  assert.equal(a2Limited.status, 429);
  assert.equal(a2Limited.headers.get("ratelimit-limit"), String(PER_INSTALL));
  assert.equal(a2Limited.headers.get("cache-control"), "private, no-store");
  assert.deepEqual(await a2Limited.json(), RATE_LIMITED);

  // None of those 9 installation reads touched authLimiter.
  assert.equal(await ipAuthBudgetLeft(app.baseUrl), before - 1, "valid installation reads must not spend authLimiter");
});

// #proj-apps:#137: the owners/admins list spends the same per-installation
// budget as the per-person role read; its refusals count too.
test("GET /members?role= shares the per-installation read budget with the per-person role read", async ({ app, db, seed }) => {
  const f = await seedApps(db, seed);
  const before = await ipAuthBudgetLeft(app.baseUrl);
  const read = (path: string, token: string) => fetch(`${app.baseUrl}/api/app-installation${path}`, { headers: { Authorization: `Bearer ${token}` } });
  const first = await read("/members?role=owner,admin", f.tokenA1First);
  assert.equal(first.status, 403, "fixture: this installation lacks server_admins");
  assert.equal(first.headers.get("ratelimit-limit"), String(PER_INSTALL));
  assert.equal((await read(`/members/${f.owner.id}/role`, f.tokenA1Second)).status, 200);
  assert.equal((await read("/members?role=owner", f.tokenA1First)).status, 403);
  const limited = await read("/members?role=owner,admin", f.tokenA1Second);
  assert.equal(limited.status, 429);
  assert.deepEqual(await limited.json(), RATE_LIMITED);
  assert.equal(limited.headers.get("cache-control"), "private, no-store");
  assert.equal((await read("/members?role=owner", f.tokenA2)).status, 403, "another installation has its own budget");
  assert.equal(await ipAuthBudgetLeft(app.baseUrl), before - 1, "installation reads must not spend authLimiter");
});

test("missing token, non-installation prefix, unknown 404 path, and write route stay on authLimiter", async ({ app, db, seed }) => {
  const f = await seedApps(db, seed);
  const before = await ipAuthBudgetLeft(app.baseUrl);

  const noToken = await fetch(`${app.baseUrl}/api/app-installation/agents`);
  assert.equal(noToken.status, 401);
  assert.equal(noToken.headers.get("ratelimit-limit"), String(PER_IP));

  const wrongPrefix = await fetch(`${app.baseUrl}/api/app-installation/agents`, { headers: { Authorization: "Bearer slock_at_not-an-install-token" } });
  assert.equal(wrongPrefix.status, 401);
  assert.equal(wrongPrefix.headers.get("ratelimit-limit"), String(PER_IP));

  // Unknown paths and double-slash 404s under /api/app-installation must NOT bypass authLimiter.
  for (const path of ["/does-not-exist", "/server//"]) {
    const notFound = await fetch(`${app.baseUrl}/api/app-installation${path}`, { headers: { Authorization: `Bearer ${f.tokenA1First}` } });
    assert.equal(notFound.status, 404, path);
    assert.equal(notFound.headers.get("ratelimit-limit"), String(PER_IP), path);
  }

  // Double-slash 404s under /api/oauth must also stay on authLimiter.
  for (const path of ["/installation-token//", "/installations/lookup//"]) {
    const notFound = await fetch(`${app.baseUrl}/api/oauth${path}`, {
      method: "POST",
      headers: { Authorization: basic(f.appA.client.clientId, f.appA.clientSecret), "Content-Type": "application/json" },
      body: JSON.stringify({ server_id: f.serverA.id }),
    });
    assert.equal(notFound.status, 404, path);
    assert.equal(notFound.headers.get("ratelimit-limit"), String(PER_IP), path);
  }

  // POST /agent-reminder-messages is a write route and stays on authLimiter.
  const writeRoute = await fetch(`${app.baseUrl}/api/app-installation/agent-reminder-messages`, {
    method: "POST",
    headers: { Authorization: `Bearer ${f.tokenA1First}`, "Content-Type": "application/json" },
    body: JSON.stringify({}),
  });
  assert.equal(writeRoute.status, 400);
  assert.equal(writeRoute.headers.get("ratelimit-limit"), String(PER_IP));

  assert.equal(await ipAuthBudgetLeft(app.baseUrl), before - 8, "all seven spent authLimiter");
});

test("spraying invalid installation tokens or malformed %ZZ paths hits the IP invalid budget without spending valid installation or authLimiter budgets", async ({ app, db, seed }) => {
  const f = await seedApps(db, seed);
  const before = await ipAuthBudgetLeft(app.baseUrl);

  // Send invalid tokens and a malformed `%ZZ` path (Express URIError 400 before handler):
  // neither may be refunded or spend installA2's verified quota.
  const bad1 = await fetch(`${app.baseUrl}/api/app-installation/members/${f.owner.id}/role`, {
    headers: { Authorization: `Bearer raft_installation_spray-${randomUUID()}` },
  });
  assert.equal(bad1.status, 401);
  assert.equal(bad1.headers.get("cache-control"), "private, no-store");

  const badUri = await fetch(`${app.baseUrl}/api/app-installation/members/%ZZ/role`, {
    headers: { Authorization: `Bearer raft_installation_spray-${randomUUID()}` },
  });
  assert.equal(badUri.status, 400, "malformed percent-encoding fails in Express param decode");

  const badStatusUri = await fetch(`${app.baseUrl}/api/app-installation/agents/%ZZ/status`, {
    headers: { Authorization: `Bearer raft_installation_spray-${randomUUID()}` },
  });
  assert.equal(badStatusUri.status, 400, "malformed percent-encoding on /agents/:agentId/status fails in Express param decode");

  // Install A2 still gets its full PER_INSTALL budget (invalid tokens did not spend it).
  for (let i = 1; i <= PER_INSTALL; i += 1) {
    const ok = await fetch(`${app.baseUrl}/api/app-installation/members/${f.owner.id}/role`, {
      headers: { Authorization: `Bearer ${f.tokenA2}` },
    });
    assert.equal(ok.status, 200, `install A2 full budget #${i}`);
  }
  assert.equal((await fetch(`${app.baseUrl}/api/app-installation/members/${f.owner.id}/role`, {
    headers: { Authorization: `Bearer ${f.tokenA2}` },
  })).status, 429);

  // Valid 403 (missing group) is post-verification so it does NOT spend the IP invalid-token budget.
  const agentOnly = await mintAppInstallationCredential({ clientId: f.appA.client.id, installationId: f.installA1.id, requestedGroups: ["agent"] });
  assert.ok(agentOnly);
  const forbidden = await fetch(`${app.baseUrl}/api/app-installation/members/${f.owner.id}/role`, {
    headers: { Authorization: `Bearer ${agentOnly.token}` },
  });
  assert.equal(forbidden.status, 403);
  assert.equal(forbidden.headers.get("cache-control"), "private, no-store");

  // Three invalid hits already spent (bad1 + badUri + badStatusUri); INVALID_PER_IP - 3 more exhaust the IP invalid budget.
  for (let i = 4; i <= INVALID_PER_IP; i += 1) {
    const res = await fetch(`${app.baseUrl}/api/app-installation/members/${f.owner.id}/role`, {
      headers: { Authorization: `Bearer raft_installation_spray-${randomUUID()}` },
    });
    assert.equal(res.status, 401, `spray #${i}`);
    assert.equal(res.headers.get("cache-control"), "private, no-store");
  }
  const blocked = await fetch(`${app.baseUrl}/api/app-installation/members/${f.owner.id}/role`, {
    headers: { Authorization: `Bearer raft_installation_spray-${randomUUID()}` },
  });
  assert.equal(blocked.status, 429);
  assert.equal(blocked.headers.get("ratelimit-limit"), String(INVALID_PER_IP));
  assert.deepEqual(await blocked.json(), RATE_LIMITED);

  // authLimiter was untouched by the invalid-token spray.
  assert.equal(await ipAuthBudgetLeft(app.baseUrl), before - 1);
});

test("POST /api/oauth/installation-token and /installations/lookup share a per-client budget, skip authLimiter, and resist wrong-secret DoS", async ({ app, db, seed }) => {
  const f = await seedApps(db, seed);
  const before = await ipAuthBudgetLeft(app.baseUrl);

  // Wrong secret with App A's public client_id must NOT spend App A's verified per-client budget.
  for (let i = 1; i <= 2; i += 1) {
    const wrong = await fetch(`${app.baseUrl}/api/oauth/installations/lookup`, {
      method: "POST",
      headers: { Authorization: basic(f.appA.client.clientId, "wrong-secret"), "Content-Type": "application/json" },
      body: JSON.stringify({ server_id: f.serverA.id }),
    });
    assert.equal(wrong.status, 401, `wrong secret #${i}`);
  }

  // App A still gets its full PER_CLIENT budget across Basic, JSON body, and form-urlencoded body.
  const c1 = await fetch(`${app.baseUrl}/api/oauth/installations/lookup`, {
    method: "POST",
    headers: { Authorization: basic(f.appA.client.clientId, f.appA.clientSecret), "Content-Type": "application/json" },
    body: JSON.stringify({ server_id: f.serverA.id }),
  });
  assert.equal(c1.status, 200);
  assert.equal(c1.headers.get("ratelimit-limit"), String(PER_CLIENT));

  const c2 = await fetch(`${app.baseUrl}/api/oauth/installation-token`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ client_id: f.appA.client.clientId, client_secret: f.appA.clientSecret, installation_id: f.installA1.id }),
  });
  assert.equal(c2.status, 200);
  assert.equal(c2.headers.get("ratelimit-limit"), String(PER_CLIENT));

  // Malformed Basic header (no colon) + valid form-urlencoded creds must STILL
  // parse before oauthInstallationLimiter and share App A's verified bucket
  // (never fall through to authLimiter and bypass PER_CLIENT).
  const c3 = await fetch(`${app.baseUrl}/api/oauth/INSTALLATION-TOKEN`, {
    method: "POST",
    headers: {
      Authorization: "Basic eA==",
      "Content-Type": "application/x-www-form-urlencoded",
    },
    body: new URLSearchParams({
      client_id: f.appA.client.clientId,
      client_secret: f.appA.clientSecret,
      installation_id: f.installA2.id,
    }),
  });
  assert.equal(c3.status, 200);
  assert.equal(c3.headers.get("ratelimit-limit"), String(PER_CLIENT));

  const limitedA = await fetch(`${app.baseUrl}/api/oauth/installations/lookup`, {
    method: "POST",
    headers: { Authorization: basic(f.appA.client.clientId, f.appA.clientSecret), "Content-Type": "application/json" },
    body: JSON.stringify({ server_id: f.serverA.id }),
  });
  assert.equal(limitedA.status, 429);
  assert.equal(limitedA.headers.get("ratelimit-limit"), String(PER_CLIENT));
  assert.ok(Number(limitedA.headers.get("retry-after")) > 0);
  assert.deepEqual(await limitedA.json(), RATE_LIMITED);

  // App B from the same IP has its own independent per-client budget, and valid
  // 400/404 responses spend PER_CLIENT without spending the IP invalid budget.
  const b1 = await fetch(`${app.baseUrl}/api/oauth/installations/lookup`, {
    method: "POST",
    headers: { Authorization: basic(f.appB.client.clientId, f.appB.clientSecret), "Content-Type": "application/json" },
    body: JSON.stringify({ server_id: f.serverA.id }),
  });
  assert.equal(b1.status, 200);
  assert.equal(b1.headers.get("ratelimit-limit"), String(PER_CLIENT));

  const b2 = await fetch(`${app.baseUrl}/api/oauth/installations/lookup`, {
    method: "POST",
    headers: { Authorization: basic(f.appB.client.clientId, f.appB.clientSecret), "Content-Type": "application/json" },
    body: JSON.stringify({ server_id: "not-a-uuid" }),
  });
  assert.equal(b2.status, 400);
  assert.equal(b2.headers.get("ratelimit-limit"), String(PER_CLIENT));

  const b3 = await fetch(`${app.baseUrl}/api/oauth/installations/lookup`, {
    method: "POST",
    headers: { Authorization: basic(f.appB.client.clientId, f.appB.clientSecret), "Content-Type": "application/json" },
    body: JSON.stringify({ server_id: f.serverB.id }),
  });
  assert.equal(b3.status, 404);
  assert.equal(b3.headers.get("ratelimit-limit"), String(PER_CLIENT));

  const limitedB = await fetch(`${app.baseUrl}/api/oauth/installations/lookup`, {
    method: "POST",
    headers: { Authorization: basic(f.appB.client.clientId, f.appB.clientSecret), "Content-Type": "application/json" },
    body: JSON.stringify({ server_id: f.serverA.id }),
  });
  assert.equal(limitedB.status, 429);
  assert.equal(limitedB.headers.get("ratelimit-limit"), String(PER_CLIENT));

  // None of those client calls spent authLimiter; now verify missing credentials & scoped 404 DO spend authLimiter.
  assert.equal(await ipAuthBudgetLeft(app.baseUrl), before - 1, "valid client calls must not spend authLimiter");

  const missingCreds = await fetch(`${app.baseUrl}/api/oauth/installation-token`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ installation_id: f.installA1.id }),
  });
  assert.equal(missingCreds.status, 401);
  assert.equal(missingCreds.headers.get("ratelimit-limit"), String(PER_IP));

  const scopedNotFound = await fetch(`${app.baseUrl}/oidc/${f.serverA.slug}/api/oauth/installations/lookup`, {
    method: "POST",
    headers: { Authorization: basic(f.appA.client.clientId, f.appA.clientSecret), "Content-Type": "application/json" },
    body: JSON.stringify({ server_id: f.serverA.id }),
  });
  assert.equal(scopedNotFound.status, 404);
  assert.equal(scopedNotFound.headers.get("ratelimit-limit"), String(PER_IP));

  // Finish burning the remaining INVALID_PER_IP slots (2 already used above -> 2 more -> 5th is 429).
  for (let i = 3; i <= INVALID_PER_IP; i += 1) {
    const bad = await fetch(`${app.baseUrl}/api/oauth/installation-token`, {
      method: "POST",
      headers: { Authorization: basic(f.appA.client.clientId, `wrong-${i}`), "Content-Type": "application/json" },
      body: JSON.stringify({ installation_id: f.installA1.id }),
    });
    assert.equal(bad.status, 401, `bad secret #${i}`);
  }
  const blockedSpray = await fetch(`${app.baseUrl}/api/oauth/installation-token`, {
    method: "POST",
    headers: { Authorization: basic(f.appB.client.clientId, "wrong-again"), "Content-Type": "application/json" },
    body: JSON.stringify({ installation_id: f.installB1.id }),
  });
  assert.equal(blockedSpray.status, 429);
  assert.equal(blockedSpray.headers.get("ratelimit-limit"), String(INVALID_PER_IP));
});
