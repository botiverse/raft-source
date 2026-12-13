// #proj-deploy:#45 at the agent-api middleware: an accepted key is answered
// from the shared auth cache for up to 30 s (AGENT_CREDENTIAL_AUTH_CACHE_TTL_MS).
// A revocation broadcast (what the revoke / delete-agent routes, a server
// delete, an App's bot key rotation and a bot grant revoke send after commit)
// ends it at once; a change with no broadcast (here: a row changed by hand)
// ends it at the TTL, never later. An
// expired key and another key are never answered from someone's entry; the
// kill switch off means no cache at all; the raw key never reaches the store.
import { createApiTest } from "../test/integration/apiTest";
import { tokenForHuman } from "../test/integration/credentials";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import { vi } from "vitest";
import { getDb } from "../db/index";
import { agentCredentials, oauthClientInstalls, servers, users } from "../db/schema";
import { createServer, deleteServer } from "../services/serverService";
import { createOAuthClient } from "../services/oauthService";
import { createAgent, deleteAgent } from "../services/agentService";
import {
  AGENT_API_KEY_HMAC_SECRET_ENV,
  mintAgentCredential,
  revokeAgentCredentialWithOutcome,
} from "../services/agentCredentialService";
import {
  AGENT_CREDENTIAL_AUTH_CACHE_TTL_MS,
  InMemoryAgentCredentialAuthStore,
  __newAgentCredentialAuthCacheForTests,
  __setAgentCredentialAuthCacheEnabledForTests,
  __setAgentCredentialAuthCacheForTests,
} from "../services/agentCredentialAuthCache";
import {
  InMemoryAgentCredentialRefusalStore,
  setAgentCredentialRefusalGuardForTests,
} from "../services/agentCredentialRefusalGuard";
import { broadcastAgentCredentialRevocation } from "../replicaRouter";
import { agentCredentialAuthCacheTotal } from "../metrics";

const test = createApiTest();

let now = 1_000_000_000;
let store: InMemoryAgentCredentialAuthStore;
const advance = (ms: number) => { now += ms; };

beforeEach(() => {
  vi.stubEnv(AGENT_API_KEY_HMAC_SECRET_ENV, "agent-api-key-hmac-test-secret-0123456789");
  // A refusal must come from a lookup in these tests, not the refusal guard's verdict cache.
  setAgentCredentialRefusalGuardForTests(new InMemoryAgentCredentialRefusalStore(() => now), { limit: 1000, windowSeconds: 1, blockSeconds: 1, verdictCacheSeconds: 1 });
  store = new InMemoryAgentCredentialAuthStore(() => now);
  __setAgentCredentialAuthCacheForTests(__newAgentCredentialAuthCacheForTests({ store: () => store, now: () => now }));
  __setAgentCredentialAuthCacheEnabledForTests(true);
});

afterEach(() => {
  __setAgentCredentialAuthCacheForTests(null);
  __setAgentCredentialAuthCacheEnabledForTests(null);
  setAgentCredentialRefusalGuardForTests(null);
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

async function mintKey(label = "AuthCacheExt") {
  const suffix = randomUUID();
  const [owner] = await getDb().insert(users).values({
    email: `auth-cache-${suffix}@slock.test`,
    name: `auth-cache-${suffix}`,
    passwordHash: "hash",
    emailVerified: true,
  }).returning();
  const server = await createServer("Auth Cache", `auth-cache-${suffix}`, owner!.id);
  const agent = await createAgent(server.id, label, { runtime: "external", model: "external" });
  const minted = await mintAgentCredential({ agentId: agent.id, scopes: ["read"], issuedVia: "human", createdByUserId: owner!.id, name: "cache" });
  return { ...minted, agentId: agent.id, serverId: server.id, ownerId: owner!.id };
}

async function status(baseUrl: string, apiKey: string): Promise<number> {
  const res = await fetch(`${baseUrl}/internal/agent-api`, { headers: { Authorization: `Bearer ${apiKey}` } });
  await res.arrayBuffer();
  return res.status;
}

/** A task's first request learns the key's agent, its second fills the entry: from the third on, hits. */
async function warm(baseUrl: string, apiKey: string): Promise<void> {
  assert.equal(await status(baseUrl, apiKey), 200);
  assert.equal(await status(baseUrl, apiKey), 200);
}

const revokeRow = (credentialId: string) =>
  getDb().update(agentCredentials).set({ revokedAt: new Date(), revokedReason: "test" }).where(eq(agentCredentials.id, credentialId));

async function cacheCount(outcome: "hit" | "miss" | "bypass", missReason?: string): Promise<number> {
  const metric = await agentCredentialAuthCacheTotal.get();
  return metric.values
    .filter((v) => v.labels.outcome === outcome && (missReason === undefined || v.labels.miss_reason === missReason))
    .reduce((sum, v) => sum + v.value, 0);
}

test("from the third request a key is answered from the cache: hit counted, raw key never stored", async ({ app }) => {
  const key = await mintKey();
  const [hits, misses, absent] = [await cacheCount("hit"), await cacheCount("miss"), await cacheCount("miss", "absent")];
  await warm(app.baseUrl, key.apiKey);
  assert.equal(await status(app.baseUrl, key.apiKey), 200);
  assert.equal(await cacheCount("miss") - misses, 2);
  assert.equal(await cacheCount("miss", "absent") - absent, 2, "both warm-up misses labelled absent");
  assert.equal(await cacheCount("hit") - hits, 1);
  assert.equal(await cacheCount("hit", "none") - hits, 1);
  assert.equal(store.entries.size, 1);
  for (const [slot, { raw }] of store.entries) {
    assert.ok(!slot.includes(key.apiKey) && !raw.includes(key.apiKey), "only the key's HMAC");
    assert.ok(!raw.includes(key.apiKey.slice(9)), "no part of the secret either");
  }
});

test("kill switch off: every request is looked up, nothing is stored", async ({ app }) => {
  __setAgentCredentialAuthCacheEnabledForTests(false);
  const key = await mintKey();
  const bypass = await cacheCount("bypass");
  for (let i = 0; i < 3; i += 1) assert.equal(await status(app.baseUrl, key.apiKey), 200);
  assert.equal(await cacheCount("bypass") - bypass, 3);
  assert.equal(store.entries.size, 0);
});

test("revoked on another task (shared store, no pub/sub): refused on the next request", async ({ app }) => {
  const key = await mintKey();
  await warm(app.baseUrl, key.apiKey);
  await revokeRow(key.credentialId);
  // Another task's broadcast reaches this one only through the shared counter.
  await __newAgentCredentialAuthCacheForTests({ store: () => store, now: () => now }).revokeAgent(key.agentId);
  assert.equal(await status(app.baseUrl, key.apiKey), 401);
});

test("revoked with no broadcast: works until the TTL, refused from the TTL on (the bound)", async ({ app }) => {
  const key = await mintKey();
  await warm(app.baseUrl, key.apiKey);
  await revokeRow(key.credentialId);
  advance(AGENT_CREDENTIAL_AUTH_CACHE_TTL_MS - 1);
  assert.equal(await status(app.baseUrl, key.apiKey), 200, "inside the bound the cached entry still answers");
  advance(1);
  assert.equal(await status(app.baseUrl, key.apiKey), 401, "at 30 s the key is looked up and refused");
});

test("revoke + broadcast (what the revoke route does after commit): refused on the next request", async ({ app }) => {
  const key = await mintKey();
  await warm(app.baseUrl, key.apiKey);
  assert.equal(await revokeAgentCredentialWithOutcome({ credentialId: key.credentialId, agentId: key.agentId, serverId: key.serverId, reason: "user_revoked", revokedByUserId: key.ownerId }), "revoked");
  await broadcastAgentCredentialRevocation(key.agentId);
  assert.equal(await status(app.baseUrl, key.apiKey), 401);
});

test("agent deleted + broadcast: refused on the next request", async ({ app }) => {
  const key = await mintKey();
  await warm(app.baseUrl, key.apiKey);
  await deleteAgent(key.agentId);
  await broadcastAgentCredentialRevocation(key.agentId);
  assert.equal(await status(app.baseUrl, key.apiKey), 401);
});

test("server tombstoned by hand (no broadcast): refused from the TTL on", async ({ app }) => {
  const key = await mintKey();
  await warm(app.baseUrl, key.apiKey);
  await getDb().update(servers).set({ deletedAt: new Date() }).where(eq(servers.id, key.serverId));
  advance(AGENT_CREDENTIAL_AUTH_CACHE_TTL_MS);
  assert.equal(await status(app.baseUrl, key.apiKey), 401);
});

test("a cached key past its expires_at is refused as expired at once", async ({ app }) => {
  // Only Date is faked: the cache's clock and the lookup's both read it.
  vi.useFakeTimers({ toFake: ["Date"], now: Date.now() });
  try {
    __setAgentCredentialAuthCacheForTests(__newAgentCredentialAuthCacheForTests({ store: () => store }));
    const key = await mintKey();
    const expiresAt = new Date(Date.now() + 5_000);
    await getDb().update(agentCredentials).set({ expiresAt }).where(eq(agentCredentials.id, key.credentialId));
    const hits = await cacheCount("hit");
    await warm(app.baseUrl, key.apiKey);
    assert.equal(await status(app.baseUrl, key.apiKey), 200);
    assert.equal(await cacheCount("hit") - hits, 1, "the third request was a hit");
    vi.setSystemTime(expiresAt.getTime());
    const res = await fetch(`${app.baseUrl}/internal/agent-api`, { headers: { Authorization: `Bearer ${key.apiKey}` } });
    assert.equal(res.status, 401);
    assert.equal(((await res.json()) as { code?: string }).code, "agent_credential_expired");
  } finally {
    vi.useRealTimers();
  }
});

test("no cross-key leakage: a cached key answers only for itself", async ({ app }) => {
  const a = await mintKey("AuthCacheA");
  const b = await mintKey("AuthCacheB");
  await warm(app.baseUrl, a.apiKey);
  await warm(app.baseUrl, b.apiKey);
  // Same prefix as a's live, cached key, wrong secret part.
  const wrong = `${a.apiKey.slice(0, -1)}${a.apiKey.at(-1) === "0" ? "1" : "0"}`;
  assert.equal(await status(app.baseUrl, wrong), 401);
  // Revoking b (with its broadcast) leaves a's entry alone.
  await revokeRow(b.credentialId);
  await broadcastAgentCredentialRevocation(b.agentId);
  assert.equal(await status(app.baseUrl, b.apiKey), 401);
  const hits = await cacheCount("hit");
  assert.equal(await status(app.baseUrl, a.apiKey), 200);
  assert.equal(await cacheCount("hit") - hits, 1);
});

test("a refused key is never cached: once valid, the next request after the guard's verdict is accepted", async ({ app }) => {
  const key = await mintKey();
  await revokeRow(key.credentialId);
  assert.equal(await status(app.baseUrl, key.apiKey), 401);
  await getDb().update(agentCredentials).set({ revokedAt: null, revokedReason: null }).where(eq(agentCredentials.id, key.credentialId));
  advance(1_000); // the refusal guard's verdict cache (1 s here, 60 s by default) is the only negative cache
  assert.equal(await status(app.baseUrl, key.apiKey), 200);
});

test("counter key expired between two revocations: an entry signed before the second is refused on the next request", async ({ app }) => {
  const key = await mintKey();
  await warm(app.baseUrl, key.apiKey);
  await broadcastAgentCredentialRevocation(key.agentId); // first revocation: the counter key lives 1 h
  advance(3_590_000);
  await warm(app.baseUrl, key.apiKey); // an entry signed with the first revocation's counter
  const hits = await cacheCount("hit");
  assert.equal(await status(app.baseUrl, key.apiKey), 200);
  assert.equal(await cacheCount("hit") - hits, 1);
  advance(10_000); // the counter key expires; the entry is still inside its 30 s
  await revokeRow(key.credentialId);
  await broadcastAgentCredentialRevocation(key.agentId);
  assert.equal(await status(app.baseUrl, key.apiKey), 401);
});

test("Redis flush then a revocation: an entry signed before it is refused on the next request", async ({ app }) => {
  const key = await mintKey();
  await warm(app.baseUrl, key.apiKey);
  await broadcastAgentCredentialRevocation(key.agentId);
  await warm(app.baseUrl, key.apiKey); // an entry signed with the first revocation's counter
  const hits = await cacheCount("hit");
  assert.equal(await status(app.baseUrl, key.apiKey), 200);
  assert.equal(await cacheCount("hit") - hits, 1);
  store.counters.clear(); // flush or failover loses the counter; the entry survives
  await revokeRow(key.credentialId);
  await broadcastAgentCredentialRevocation(key.agentId);
  assert.equal(await status(app.baseUrl, key.apiKey), 401);
});

test("server soft-deleted: its agents' cached keys are refused on the next request", async ({ app }) => {
  const key = await mintKey();
  await warm(app.baseUrl, key.apiKey);
  assert.equal((await deleteServer(key.serverId, { deletedByUserId: key.ownerId }))?.newlyDeleted, true);
  assert.equal(await status(app.baseUrl, key.apiKey), 401);
});

/** An App with its Bot granted on another Server and a Bot key minted through the bot-token route. */
async function appBotKey(baseUrl: string) {
  const owner = await mintKey("AuthCacheAppOwner");
  const installer = await mintKey("AuthCacheInstaller");
  const [installerOwner] = await getDb().select({ email: users.email }).from(users).where(eq(users.id, installer.ownerId));
  const { client, clientSecret } = await createOAuthClient({
    serverId: owner.serverId,
    createdByUserId: owner.ownerId,
    clientId: `auth-cache-bot-${randomUUID().slice(0, 8)}`,
    name: "Auth Cache Bot App",
    enableBot: true,
  });
  const [install] = await getDb().insert(oauthClientInstalls).values({
    serverId: installer.serverId, clientId: client.id, installedByUserId: installer.ownerId, status: "active", botGrant: "pending",
  }).returning();
  const installerToken = await tokenForHuman(installerOwner!.email);
  const setGrant = (action: "grant" | "revoke") => fetch(`${baseUrl}/api/integrations/clients/${client.id}/install/bot`, {
    method: "POST",
    headers: { Authorization: `Bearer ${installerToken}`, "X-Server-Id": installer.serverId, "Content-Type": "application/json" },
    body: JSON.stringify({ action }),
  });
  const granted = await setGrant("grant");
  assert.equal(granted.status, 200, await granted.clone().text());
  const issue = async (rotate: boolean) => {
    const res = await fetch(`${baseUrl}/api/oauth/installations/${install!.id}/bot-token`, {
      method: "POST",
      headers: { Authorization: `Basic ${Buffer.from(`${client.clientId}:${clientSecret}`).toString("base64")}`, "Content-Type": "application/json" },
      body: JSON.stringify({ rotate }),
    });
    assert.equal(res.status, 200, await res.clone().text());
    return (await res.json() as { apiKey: string; rotated: boolean });
  };
  return { apiKey: (await issue(false)).apiKey, installId: install!.id, issue, setGrant };
}

test("App rotates its bot key: the old key's cached auth is refused on the next request, the new key works", async ({ app }) => {
  const bot = await appBotKey(app.baseUrl);
  await warm(app.baseUrl, bot.apiKey);
  const rotated = await bot.issue(true);
  assert.equal(rotated.rotated, true);
  assert.equal(await status(app.baseUrl, bot.apiKey), 401);
  assert.equal(await status(app.baseUrl, rotated.apiKey), 200);
});

test("App Bot grant revoked (bot disabled): its cached key is refused on the next request", async ({ app }) => {
  const bot = await appBotKey(app.baseUrl);
  await warm(app.baseUrl, bot.apiKey);
  const revoked = await bot.setGrant("revoke");
  assert.equal(revoked.status, 200, await revoked.clone().text());
  assert.equal(await status(app.baseUrl, bot.apiKey), 401);
});

test("a rolled-back bot disable broadcasts nothing: the cached key still answers", async ({ app }) => {
  const bot = await appBotKey(app.baseUrl);
  await warm(app.baseUrl, bot.apiKey);
  const { disableManagedAppBot } = await import("../services/appBotIdentityService");
  const rollback = new Error("rollback");
  await assert.rejects(getDb().transaction(async (tx) => {
    await disableManagedAppBot(tx, { installId: bot.installId });
    throw rollback;
  }), rollback);
  const hits = await cacheCount("hit");
  assert.equal(await status(app.baseUrl, bot.apiKey), 200);
  assert.equal(await cacheCount("hit") - hits, 1, "answered from the same entry");
});
