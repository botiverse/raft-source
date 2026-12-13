// #proj-apps:#140: `GET /api/oauth/agent-events?externalEventId=` tells an App
// whether Raft accepted one of its agent events, without sending it again (its
// POST timed out, say). A positive receipt only: whatever it does not show
// (never sent, pruned, another App's, another agent's, another Server's) is one
// 404. It reads and nothing else: no delivery claim, no wake, no write. The
// POST's refusals, in its order, before the id is looked at.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";

import { createApiTest } from "../test/integration/apiTest";
import { fixturePasswordHash, signInForTest } from "../test/integration/credentials";
import { getDb } from "../db/index";
import { oauthClients, thirdPartyAgentEvents, users } from "../db/schema";
import { createServer } from "../services/serverService";
import { createAgent } from "../services/agentService";
import { createOAuthClient, issueHumanAuthorizationCode, requestAgentAccess } from "../services/oauthService";
import type { AgentMessage } from "@botiverse/raft-shared";

const test = createApiTest();

const RETURN_URL = "https://stamp.example.test/callback";
const SCOPES = ["openid", "profile", "agent:notification:write"];
const NOT_FOUND = { code: "not_found", errorCode: "not_found", error: "no agent event with this externalEventId" };

type Base = { baseUrl: string };
type Answer = { status: number; body: any; cacheControl: string | null };

async function seedUser(label: string) {
  const suffix = randomUUID().slice(0, 8);
  const [user] = await getDb().insert(users).values({
    email: `${label}-${suffix}@slock.test`,
    name: `${label}-${suffix}`,
    passwordHash: await fixturePasswordHash("password123"),
    emailVerified: true,
    profileSetupCompletedAt: new Date(),
  }).returning();
  return user!;
}

async function seedServer(owner: { id: string }, label: string) {
  const suffix = randomUUID().slice(0, 8);
  const server = await createServer(`Receipt ${label}`, `rcpt-${label}-${suffix}`, owner.id);
  return server;
}

async function seedApp(serverId: string, ownerId: string, label: string) {
  const { client, clientSecret } = await createOAuthClient({
    serverId,
    createdByUserId: ownerId,
    vouchAsCreator: true,
    clientId: `${label}-${randomUUID().slice(0, 8)}`,
    name: label,
    returnUrl: RETURN_URL,
    allowedScopes: [...SCOPES, "agent:event:write"],
  });
  return { client, clientSecret };
}

type App = Awaited<ReturnType<typeof seedApp>>;

async function exchange(app: Base, f: App, body: Record<string, unknown>) {
  const res = await fetch(`${app.baseUrl}/api/oauth/token`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ clientId: f.client.clientId, clientSecret: f.clientSecret, ...body }),
  });
  assert.equal(res.status, 200, `token exchange failed (${res.status}): ${await res.clone().text()}`);
  return (await res.json() as { access_token: string }).access_token;
}

async function agentToken(app: Base, f: App, server: { id: string; slug: string }, agentId: string, options: { scopes?: string[]; bound?: boolean } = {}) {
  const { request } = await requestAgentAccess({
    clientId: f.client.id,
    serverSlug: server.slug,
    agentId,
    scopes: options.scopes ?? SCOPES,
    initiatedByAgent: true,
  });
  return exchange(app, f, {
    grantType: "urn:slock:grant-type:agent_request",
    requestId: request.id,
    ...(options.bound === false ? {} : { resource: `urn:raft:server:${server.id}:agent-inbound` }),
  });
}

async function humanToken(app: Base, f: App, userId: string, serverId: string) {
  const { code } = await issueHumanAuthorizationCode({
    clientKey: f.client.clientId,
    userId,
    serverId,
    returnUrl: RETURN_URL,
    scopes: ["openid", "profile"],
    approverSessionFamilyId: (await signInForTest(userId)).familyId,
  });
  return exchange(app, f, { grantType: "authorization_code", code });
}

async function post(app: Base, token: string, body: Record<string, unknown>): Promise<Answer> {
  const res = await fetch(`${app.baseUrl}/api/oauth/agent-events`, {
    method: "POST",
    headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
    body: JSON.stringify({ kind: "notification", ...body }),
  });
  return { status: res.status, body: await res.json(), cacheControl: res.headers.get("cache-control") };
}

async function receipt(app: Base, token: string, query: Record<string, string | string[]>): Promise<Answer> {
  const params = new URLSearchParams();
  for (const [name, value] of Object.entries(query)) {
    for (const one of Array.isArray(value) ? value : [value]) params.append(name, one);
  }
  const res = await fetch(`${app.baseUrl}/api/oauth/agent-events?${params}`, { headers: { Authorization: `Bearer ${token}` } });
  return { status: res.status, body: await res.json(), cacheControl: res.headers.get("cache-control") };
}

async function storedByExternalId(externalEventId: string) {
  return getDb().select().from(thirdPartyAgentEvents).where(eq(thirdPartyAgentEvents.externalEventId, externalEventId));
}

/** One owner, one Server, two agents, two Apps of the Server; Stamp's token for the first agent. */
async function seed(app: Base & { app: any }) {
  const owner = await seedUser("receipt-owner");
  const server = await seedServer(owner, "a");
  const agent = await createAgent(server.id, `RcptBot${randomUUID().slice(0, 4)}`, { runtime: "external", model: "external" });
  const otherAgent = await createAgent(server.id, `RcptOther${randomUUID().slice(0, 4)}`, { runtime: "external", model: "external" });
  const stamp = await seedApp(server.id, owner.id, "stamp");
  const other = await seedApp(server.id, owner.id, "other");
  const token = await agentToken(app, stamp, server, agent.id);
  const delivered: Array<{ agentId: string; message: AgentMessage }> = [];
  app.app.set("agentOrchestrator", {
    ...app.app.get("agentOrchestrator"),
    deliverMessage: async (agentId: string, message: AgentMessage) => {
      delivered.push({ agentId, message });
    },
  });
  return { owner, server, agent, otherAgent, stamp, other, token, delivered };
}

test("an accepted event's receipt: its id, externalEventId, payloadHash, times, objectRef and delivery, nothing else", async ({ app }) => {
  const f = await seed(app);
  const sent = await post(app, f.token, {
    summary: "Checks failed on PR 123",
    externalEventId: "checks-123-1",
    object: { ref: "pr-123" },
    relation: "author",
    payload: { run: 42 },
  });
  assert.equal(sent.status, 202, JSON.stringify(sent.body));
  const [row] = await storedByExternalId("checks-123-1");

  const got = await receipt(app, f.token, { externalEventId: "checks-123-1" });
  assert.equal(got.status, 200, JSON.stringify(got.body));
  assert.deepEqual(got.body, {
    id: sent.body.id,
    externalEventId: "checks-123-1",
    payloadHash: sent.body.payloadHash,
    createdAt: row!.createdAt.toISOString(),
    expiresAt: sent.body.expiresAt,
    objectRef: "pr-123",
    delivery: sent.body.delivery,
  });
  assert.equal(got.cacheControl, "no-store");

  // The snake_case name, the id as the POST normalizes it (trimmed), and the
  // token's own agent named: the same receipt.
  assert.deepEqual((await receipt(app, f.token, { external_event_id: "  checks-123-1 " })).body, got.body);
  assert.deepEqual((await receipt(app, f.token, { externalEventId: "checks-123-1", agentId: f.agent.id })).body, got.body);
  assert.deepEqual((await receipt(app, f.token, { externalEventId: "checks-123-1", agent_id: f.agent.id })).body, got.body);

  // No objectRef sent: none answered.
  const bare = await post(app, f.token, { summary: "A reminder is due", externalEventId: "reminder-7" });
  assert.equal(bare.status, 202, JSON.stringify(bare.body));
  const bareReceipt = await receipt(app, f.token, { externalEventId: "reminder-7" });
  assert.equal(bareReceipt.status, 200);
  assert.deepEqual(Object.keys(bareReceipt.body).sort(), ["createdAt", "delivery", "expiresAt", "externalEventId", "id", "payloadHash"]);
});

test("everything not shown is one 404: never sent, another App's, another agent's, another Server's, pruned", async ({ app }) => {
  const f = await seed(app);
  const sent = await post(app, f.token, { summary: "Build 9 failed", externalEventId: "build-9" });
  assert.equal(sent.status, 202, JSON.stringify(sent.body));

  const answers: Array<[string, Answer]> = [];
  answers.push(["never sent", await receipt(app, f.token, { externalEventId: "build-10" })]);
  answers.push(["case differs", await receipt(app, f.token, { externalEventId: "BUILD-9" })]);

  // Another App of the same Server, for the same agent, asking the same id.
  const otherAppToken = await agentToken(app, f.other, f.server, f.agent.id);
  answers.push(["another App", await receipt(app, otherAppToken, { externalEventId: "build-9" })]);
  // The same App, for another agent.
  const otherAgentToken = await agentToken(app, f.stamp, f.server, f.otherAgent.id);
  answers.push(["another agent", await receipt(app, otherAgentToken, { externalEventId: "build-9" })]);

  for (const [label, answer] of answers) {
    assert.equal(answer.status, 404, `${label}: ${JSON.stringify(answer.body)}`);
    assert.deepEqual(answer.body, NOT_FOUND, label);
    assert.equal(answer.cacheControl, "no-store", label);
  }

  // The other App's own event with the same id is its own receipt, never Stamp's.
  const theirs = await post(app, otherAppToken, { summary: "Their build 9", externalEventId: "build-9" });
  assert.equal(theirs.status, 202, "a different App: a new event, not a repeat");
  const theirReceipt = await receipt(app, otherAppToken, { externalEventId: "build-9" });
  assert.equal(theirReceipt.body.id, theirs.body.id);
  assert.notEqual(theirReceipt.body.id, sent.body.id);
  assert.equal((await receipt(app, f.token, { externalEventId: "build-9" })).body.id, sent.body.id);

  // A row of another Server under the same key (the lookup also binds the token's Server).
  const elsewhere = await seedServer(f.owner, "b");
  await getDb().update(thirdPartyAgentEvents).set({ serverId: elsewhere.id }).where(eq(thirdPartyAgentEvents.id, sent.body.id));
  const otherServer = await receipt(app, f.token, { externalEventId: "build-9" });
  assert.equal(otherServer.status, 404);
  assert.deepEqual(otherServer.body, NOT_FOUND);
  await getDb().update(thirdPartyAgentEvents).set({ serverId: f.server.id }).where(eq(thirdPartyAgentEvents.id, sent.body.id));

  // Expired but kept (the dedupe still holds, so a repeat would not deliver): shown.
  const past = new Date(Date.now() - 60_000);
  await getDb().update(thirdPartyAgentEvents).set({ expiresAt: past }).where(eq(thirdPartyAgentEvents.id, sent.body.id));
  const expired = await receipt(app, f.token, { externalEventId: "build-9" });
  assert.equal(expired.status, 200);
  assert.equal(expired.body.expiresAt, past.toISOString());

  // Pruned: gone, and the 404 is the same.
  await getDb().delete(thirdPartyAgentEvents).where(eq(thirdPartyAgentEvents.id, sent.body.id));
  const pruned = await receipt(app, f.token, { externalEventId: "build-9" });
  assert.equal(pruned.status, 404);
  assert.deepEqual(pruned.body, NOT_FOUND);
});

test("reading a receipt changes nothing: the row, its delivery claim and the agent's wakes stay as they were", async ({ app }) => {
  const f = await seed(app);
  const sent = await post(app, f.token, { summary: "Deploy 5 is done", externalEventId: "deploy-5" });
  assert.equal(sent.status, 202, JSON.stringify(sent.body));
  // As if the POST had died after its insert, before its delivery claim: a
  // queued event never pushed, which a repeat POST would deliver now.
  await getDb().update(thirdPartyAgentEvents).set({ status: "queued", deliveredAt: null, wakeCoalescedAt: null })
    .where(eq(thirdPartyAgentEvents.id, sent.body.id));
  const [before] = await storedByExternalId("deploy-5");
  const deliveredBefore = f.delivered.length;

  for (let i = 0; i < 3; i += 1) {
    const got = await receipt(app, f.token, { externalEventId: "deploy-5" });
    assert.equal(got.status, 200, JSON.stringify(got.body));
  }
  assert.equal((await receipt(app, f.token, { externalEventId: "deploy-6" })).status, 404);

  const rows = await storedByExternalId("deploy-5");
  assert.equal(rows.length, 1);
  assert.deepEqual(rows[0], before, "the row is unchanged: status, updatedAt, deliveredAt, claim, read state");
  assert.equal(f.delivered.length, deliveredBefore, "no delivery");
  assert.equal((await storedByExternalId("deploy-6")).length, 0, "a 404 writes nothing");
});

test("the POST's refusals, in its order, before the id is looked at", async ({ app }) => {
  const f = await seed(app);
  const sent = await post(app, f.token, { summary: "Ticket 4 assigned", externalEventId: "ticket-4" });
  assert.equal(sent.status, 202, JSON.stringify(sent.body));
  const query = { externalEventId: "ticket-4" };

  // No token, an unknown one.
  const noToken = await fetch(`${app.baseUrl}/api/oauth/agent-events?externalEventId=ticket-4`);
  assert.equal(noToken.status, 401);
  assert.deepEqual(await noToken.json(), { error: "Missing bearer token" });
  const unknown = await receipt(app, "slock_at_not-a-token", query);
  assert.equal(unknown.status, 401);
  assert.deepEqual(unknown.body, { error: "Invalid or expired access token" });

  // A person's token: the POST's answer, byte for byte.
  const personToken = await humanToken(app, f.stamp, f.owner.id, f.server.id);
  const personGet = await receipt(app, personToken, query);
  const personPost = await post(app, personToken, { summary: "x" });
  assert.equal(personGet.status, 403);
  assert.deepEqual(personGet.body, { error: "agent token required", code: "forbidden", errorCode: "forbidden" });
  assert.deepEqual(personGet.body, personPost.body);

  // An agent token not bound to the agent-inbound resource: the POST's answer.
  // Write scopes need the resource, so an unbound token holds only openid and profile (as oauth.api.test.ts).
  const unbound = await agentToken(app, f.stamp, f.server, f.agent.id, { scopes: ["openid", "profile"], bound: false });
  const unboundGet = await receipt(app, unbound, query);
  const unboundPost = await post(app, unbound, { summary: "x" });
  assert.equal(unboundGet.status, 403);
  assert.deepEqual(unboundGet.body, { error: "resource-bound token required", resource: `urn:raft:server:${f.server.id}:agent-inbound` });
  assert.deepEqual(unboundGet.body, unboundPost.body);

  // Bound, but no scope that sends an event: insufficient_scope.
  const noWrite = await agentToken(app, f.stamp, f.server, f.agent.id, { scopes: ["openid", "profile"] });
  const noWriteGet = await receipt(app, noWrite, query);
  assert.equal(noWriteGet.status, 403);
  assert.deepEqual(noWriteGet.body, { error: "insufficient_scope", required_scope: "agent:notification:write" });

  // Only the other kind's scope: either one reads the receipt.
  const eventScope = await agentToken(app, f.stamp, f.server, f.agent.id, { scopes: ["openid", "profile", "agent:event:write"] });
  assert.equal((await receipt(app, eventScope, query)).body.id, sent.body.id);

  // Two faults: the earlier check answers (the resource before the agent, the agent before the id).
  const unboundOther = await receipt(app, unbound, { agentId: f.otherAgent.id });
  assert.deepEqual(unboundOther.body, unboundGet.body);
  const otherNoId = await receipt(app, f.token, { agentId: f.otherAgent.id, externalEventId: "" });
  assert.equal(otherNoId.status, 403);
  assert.equal(otherNoId.body.error, "token cannot target a different agent");

  // Naming another agent: the POST's answer, even for that agent's own event.
  const otherAgentToken = await agentToken(app, f.stamp, f.server, f.otherAgent.id);
  assert.equal((await post(app, otherAgentToken, { summary: "theirs", externalEventId: "ticket-4" })).status, 202);
  for (const name of ["agentId", "agent_id"]) {
    const mismatch = await receipt(app, f.token, { ...query, [name]: f.otherAgent.id });
    const postMismatch = await post(app, f.token, { summary: "x", [name]: f.otherAgent.id });
    assert.equal(mismatch.status, 403, name);
    assert.deepEqual(mismatch.body, { error: "token cannot target a different agent", code: "forbidden", errorCode: "forbidden" }, name);
    assert.deepEqual(mismatch.body, postMismatch.body, name);
  }
  assert.equal((await receipt(app, f.token, { ...query, agentId: [f.agent.id, f.otherAgent.id] })).status, 403, "a repeated agentId is no agent");

  // The id: required, a string, at most 200 characters (the POST's rule).
  for (const [label, q, error] of [
    ["none", {}, "externalEventId is required"],
    ["empty", { externalEventId: "" }, "externalEventId is required"],
    ["blank", { externalEventId: "   " }, "externalEventId is required"],
    ["too long", { externalEventId: "x".repeat(201) }, "externalEventId is too long"],
    ["repeated", { externalEventId: ["ticket-4", "ticket-5"] }, "externalEventId must be a string"],
  ] as const) {
    const answer = await receipt(app, f.token, q as Record<string, string | string[]>);
    assert.equal(answer.status, 400, label);
    assert.deepEqual(answer.body, { error, code: "invalid_input", errorCode: "invalid_input" }, label);
  }
  assert.equal((await receipt(app, f.token, { externalEventId: "x".repeat(200) })).status, 404, "200 characters is a valid id");
});

test("a disabled App reads no receipt: the POST's one Server-access refusal, before the id", async ({ app }) => {
  const f = await seed(app);
  const sent = await post(app, f.token, { summary: "Job 3 done", externalEventId: "job-3" });
  assert.equal(sent.status, 202, JSON.stringify(sent.body));
  await getDb().update(oauthClients).set({ enabled: false }).where(eq(oauthClients.id, f.stamp.client.id));
  const refusal = { error: "server_access_denied", error_description: "This token cannot be used for this request on that Server." };
  const queries: Array<Record<string, string>> = [{ externalEventId: "job-3" }, { externalEventId: "job-4" }, {}];
  for (const query of queries) {
    const answer = await receipt(app, f.token, query);
    assert.equal(answer.status, 403, JSON.stringify(query));
    assert.deepEqual(answer.body, refusal, JSON.stringify(query));
    assert.equal(answer.cacheControl, "no-store");
  }
  const posted = await post(app, f.token, { summary: "x" });
  assert.deepEqual([posted.status, posted.body], [403, refusal], "the POST's answer");
  await getDb().update(oauthClients).set({ enabled: true }).where(eq(oauthClients.id, f.stamp.client.id));
  assert.equal((await receipt(app, f.token, { externalEventId: "job-3" })).body.id, sent.body.id, "enabled again: the receipt");
});

test("the Server-scoped issuer does not serve it", async ({ app }) => {
  const f = await seed(app);
  const res = await fetch(`${app.baseUrl}/oidc/${f.server.slug}/api/oauth/agent-events?externalEventId=x`, { headers: { Authorization: `Bearer ${f.token}` } });
  assert.equal(res.status, 404);
});
