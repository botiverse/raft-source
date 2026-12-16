// GET /api/me/badge (badge single source of truth contract §6, §7;
// #proj-notification:#9): the person's own snapshot
// { computedAt, total, byServer: [{ serverId, count, readSeq }] }, counts
// only, no X-Server-Id. Pins: a person's session reads their own badge and
// nobody else's (no parameter picks another person); an ordinary agent's
// credential, a legacy personal assistant's included, is refused before any
// badge is read; a server the person left is absent from the next snapshot.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { and, eq } from "drizzle-orm";
import { createApiTest } from "../test/integration/apiTest";
import { tokenForHuman } from "../test/integration/credentials";
import { getDb } from "../db/index";
import { agents, serverMembers } from "../db/schema";
import { createAgent } from "../services/agentService";
import { mintAgentCredential } from "../services/agentCredentialService";
import { addMember } from "../services/serverService";
import { __resetNotificationBadgesForTests, __setNotificationBadgeLoaderForTests } from "../services/notifications/badge";
import { createServer, seedUser } from "./channels.api.fixtures";

const test = createApiTest();

type Snapshot = { computedAt: number; total: number; byServer: Array<{ serverId: string; count: number; readSeq: number }> };

async function getBadge(baseUrl: string, bearer: string, query = "", extraHeaders: Record<string, string> = {}) {
  const res = await fetch(`${baseUrl}/api/me/badge${query}`, { headers: { Authorization: `Bearer ${bearer}`, ...extraHeaders } });
  return { status: res.status, body: await res.json().catch(() => ({})) as Record<string, unknown> };
}

let loads: string[] = [];

async function seed() {
  const suffix = randomUUID().slice(0, 8);
  const owner = await seedUser(`badge-owner-${suffix}@slock.test`, `badge-owner-${suffix}`);
  const other = await seedUser(`badge-other-${suffix}@slock.test`, `badge-other-${suffix}`);
  const home = await createServer("Home", `badge-home-${suffix}`, owner.id);
  const away = await createServer("Away", `badge-away-${suffix}`, owner.id);
  const others = await createServer("Others", `badge-others-${suffix}`, other.id);
  await addMember(home.id, other.id, "member");
  const assistant = await createAgent(home.id, `badge-helper-${suffix}`, { runtime: "codex", creatorType: "user", creatorId: owner.id });
  await getDb().update(agents).set({ assistantOwnerUserId: owner.id }).where(eq(agents.id, assistant.id));
  const { apiKey: assistantKey } = await mintAgentCredential({ agentId: assistant.id, scopes: ["read", "send"], name: "badge-assistant", issuedVia: "computer", createdByUserId: null });
  const ordinary = await createAgent(home.id, `badge-agent-${suffix}`, { runtime: "codex", creatorType: "user", creatorId: owner.id });
  const { apiKey: agentKey } = await mintAgentCredential({ agentId: ordinary.id, scopes: ["read", "send"], name: "badge-agent", issuedVia: "computer", createdByUserId: null });
  return { owner, other, home, away, others, assistantKey, agentKey, ownerToken: await tokenForHuman(owner.email), otherToken: await tokenForHuman(other.email) };
}

function installLoader(f: Awaited<ReturnType<typeof seed>>) {
  loads = [];
  // Distinct numbers per (person, server), so a body can only be its own person's.
  __setNotificationBadgeLoaderForTests(async (userId, serverIds, _trigger, observeProgress) => {
    assert.ok(observeProgress);
    observeProgress(27030857);
    loads.push(userId);
    return new Map(serverIds.map((serverId) => [serverId, {
      count: (userId === f.owner.id ? 10 : 20) + (serverId === f.home.id ? 1 : 2),
      readSeq: userId === f.owner.id ? 41 : 7,
    }]));
  });
}

afterEach(() => {
  __resetNotificationBadgesForTests();
});

test("a person reads their own snapshot: counts and readSeq per current server, no names, no X-Server-Id", async ({ app }) => {
  const f = await seed();
  installLoader(f);
  const before = Date.now();
  const res = await getBadge(app.baseUrl, f.ownerToken);
  assert.equal(res.status, 200, JSON.stringify(res.body));
  const body = res.body as Snapshot;
  assert.deepEqual(Object.keys(body).sort(), ["byServer", "computedAt", "total"]);
  assert.equal(Number.isSafeInteger(body.computedAt), true, "integer epoch ms, never an ISO string");
  assert.ok(body.computedAt >= before - 1_000 && body.computedAt <= Date.now());
  assert.deepEqual([...body.byServer].sort((a, b) => a.serverId.localeCompare(b.serverId)), [
    { serverId: f.home.id, count: 11, readSeq: 41 },
    { serverId: f.away.id, count: 12, readSeq: 41 },
  ].sort((a, b) => a.serverId.localeCompare(b.serverId)));
  assert.equal(body.total, 23);
  for (const term of body.byServer) assert.deepEqual(Object.keys(term).sort(), ["count", "readSeq", "serverId"], "counts only");
  assert.deepEqual(loads, [f.owner.id]);
});

test("no other person's badge: a query naming someone else still answers the caller's own", async ({ app }) => {
  const f = await seed();
  installLoader(f);
  const res = await getBadge(app.baseUrl, f.otherToken, `?userId=${f.owner.id}&serverId=${f.away.id}`, { "X-Server-Id": f.home.id });
  assert.equal(res.status, 200, JSON.stringify(res.body));
  const body = res.body as Snapshot;
  assert.deepEqual(body.byServer.map((term) => term.serverId).sort(), [f.home.id, f.others.id].sort());
  assert.equal(body.byServer.every((term) => term.readSeq === 7), true);
  assert.deepEqual(loads, [f.other.id], "only the caller's badge is read");
});

test("an agent's credential, a legacy personal assistant's included, is refused before any badge is read", async ({ app }) => {
  const f = await seed();
  installLoader(f);
  const asAgent = await getBadge(app.baseUrl, f.agentKey);
  assert.notEqual(asAgent.status, 200, JSON.stringify(asAgent.body));
  assert.ok(asAgent.status === 401 || asAgent.status === 403, `agent: ${asAgent.status}`);
  // A removed assistant's key (once its way to act as its owner here): told it was removed.
  const asAssistant = await getBadge(app.baseUrl, f.assistantKey);
  assert.equal(asAssistant.status, 403, JSON.stringify(asAssistant.body));
  assert.equal(asAssistant.body.code, "assistant_removed");
  const asAssistantOnServer = await getBadge(app.baseUrl, f.assistantKey, "", { "X-Server-Id": f.home.id });
  assert.equal(asAssistantOnServer.status, 403, JSON.stringify(asAssistantOnServer.body));
  assert.equal(JSON.stringify([asAgent.body, asAssistant.body, asAssistantOnServer.body]).includes('"byServer"'), false);
  assert.deepEqual(loads, [], "no badge was read for anyone");
});

test("a server the person left or was removed from is absent from the next snapshot", async ({ app }) => {
  const f = await seed();
  installLoader(f);
  const first = (await getBadge(app.baseUrl, f.otherToken)).body as Snapshot;
  assert.deepEqual(first.byServer.map((term) => term.serverId).sort(), [f.home.id, f.others.id].sort());
  await getDb().delete(serverMembers).where(and(eq(serverMembers.serverId, f.home.id), eq(serverMembers.userId, f.other.id)));
  const next = (await getBadge(app.baseUrl, f.otherToken)).body as Snapshot;
  assert.deepEqual(next.byServer.map((term) => term.serverId), [f.others.id]);
  assert.equal(next.total, 22);
  assert.ok(next.computedAt >= first.computedAt);
});

test("an unreadable badge answers 503 with no number", async ({ app }) => {
  const f = await seed();
  __setNotificationBadgeLoaderForTests(async () => { throw new Error("risingwave down"); });
  const res = await getBadge(app.baseUrl, f.ownerToken);
  assert.equal(res.status, 503);
  assert.equal("total" in res.body, false);
});

// Each call is one RisingWave read: a per-person limit (app.ts
// createBadgeReadLimiter, 30 a minute; the harness skips it unless asked).
const limitedTest = createApiTest({ badgeReadRateLimitMax: 2 });

limitedTest("past a person's badge reads a minute: 429 with Retry-After and no read; another person and the rest of /api/me are not counted", async ({ app }) => {
  const f = await seed();
  installLoader(f);
  for (let i = 0; i < 2; i += 1) assert.equal((await getBadge(app.baseUrl, f.ownerToken)).status, 200, `read ${i + 1}`);
  const settings = await fetch(`${app.baseUrl}/api/me/notification-settings`, { headers: { Authorization: `Bearer ${f.ownerToken}` } });
  assert.equal(settings.status, 200, "other /api/me routes are outside the badge budget");
  const refused = await fetch(`${app.baseUrl}/api/me/badge`, { headers: { Authorization: `Bearer ${f.ownerToken}` } });
  assert.equal(refused.status, 429);
  assert.equal((await refused.json() as { code?: string }).code, "badge_rate_limited");
  const retryAfter = Number(refused.headers.get("retry-after"));
  assert.ok(retryAfter > 0 && retryAfter <= 60, `Retry-After: ${refused.headers.get("retry-after")}`);
  assert.deepEqual(loads, [f.owner.id, f.owner.id], "the refused call read nothing");
  assert.equal((await getBadge(app.baseUrl, f.otherToken)).status, 200, "another person has their own budget");
});
