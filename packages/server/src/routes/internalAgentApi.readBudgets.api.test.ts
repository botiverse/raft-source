// The agent API's read budgets (services/agentApiReadLimits.ts, #triage:#707):
// per agent and route, a minute. Past one the read is traced and still
// answered while AGENT_API_READ_BUDGETS_ENFORCE_FEATURE_FLAG_KEY is off; with it
// on, 429 RATE_LIMITED with Retry-After (the write budgets' body). Another
// agent and another route keep their own budgets; unbudgeted routes are never counted.
import { createApiTest } from "../test/integration/apiTest";
import { fixturePasswordHash } from "../test/integration/credentials";
import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { request as httpRequest, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import express, { type RequestHandler } from "express";
import { afterEach, vi } from "vitest";
import { eq } from "drizzle-orm";
import { AGENT_API_RATE_LIMITED_CODE, AGENT_API_READ_BUDGETS_ENFORCE_FEATURE_FLAG_KEY, asServerId, parseAgentApiRateLimitedBody } from "@botiverse/raft-shared";

import { getDb } from "../db/index";
import { featureFlags, users } from "../db/schema";
import { createServer } from "../services/serverService";
import { createAgent } from "../services/agentService";
import { addAgent, addHuman, createChannel } from "../services/channelService";
import { mintAgentCredential } from "../services/agentCredentialService";
import { createMessage } from "../services/messageService";
import { agentHistoryAfterReadInterval } from "./internalAgentApi";
import { __setAgentApiHistoryAfterIntervalForTests, checkAgentApiHistoryAfterCredentialRead, __setAgentApiReadBudgetsForTests, AGENT_API_HISTORY_AFTER_CREDENTIAL_LIMIT, AGENT_API_HISTORY_AFTER_LIMIT, AGENT_API_HISTORY_AFTER_WINDOW_SECONDS, AGENT_API_READ_BUDGET_OVERRIDES, AGENT_API_READ_BUDGET_PER_ROUTE, AGENT_API_UNBUDGETED_READ_ROUTES, AGENT_API_READ_WINDOW_SECONDS } from "../services/agentApiReadLimits";
import { clearFlagReadCache } from "../services/featureFlagReadCache";

/** Every trace event any module adds while these tests run (the real one still runs). */
const tracedEvents = vi.hoisted(() => [] as Array<{ name: string; attrs: any }>);
vi.mock("../tracing/semanticTrace", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../tracing/semanticTrace")>();
  return {
    ...actual,
    addTraceEvent: (name: string, attrs?: Parameters<typeof actual.addTraceEvent>[1]) => {
      tracedEvents.push({ name, attrs });
      actual.addTraceEvent(name, attrs);
    },
  };
});

const test = createApiTest();

afterEach(async () => {
  __setAgentApiReadBudgetsForTests(null);
  __setAgentApiHistoryAfterIntervalForTests(null);
  await getDb().delete(featureFlags).where(eq(featureFlags.key, AGENT_API_READ_BUDGETS_ENFORCE_FEATURE_FLAG_KEY));
  clearFlagReadCache();
});

async function enforce(): Promise<void> {
  await getDb().insert(featureFlags).values({ key: AGENT_API_READ_BUDGETS_ENFORCE_FEATURE_FLAG_KEY, randomizationUnit: "server", salt: "read-budgets-test", defaultEnabled: true, enabled: true });
  clearFlagReadCache();
}

async function seed() {
  const suffix = randomUUID().slice(0, 8);
  const [owner] = await getDb().insert(users).values({
    email: `reads-${suffix}@slock.test`,
    name: `reads${suffix}`,
    displayName: "reads",
    passwordHash: await fixturePasswordHash("password123"),
    emailVerified: true,
    profileSetupCompletedAt: new Date(),
  }).returning();
  const server = await createServer("Read Budgets", `read-budgets-${suffix}`, owner!.id);
  const channel = await createChannel(server.id, `reads-${suffix}`);
  await addHuman(channel.id, owner!.id);
  const agent = async (name: string) => {
    const row = await createAgent(server.id, `${name}${suffix}`, { runtime: "claude", model: "sonnet" });
    await addAgent(channel.id, row.id);
    const base = { agentId: row.id, scopes: ["send", "read", "mentions", "tasks", "reactions", "channels"] as const, name: "read-budgets-test" };
    const { apiKey } = await mintAgentCredential({ ...base, issuedVia: "computer", createdByUserId: null });
    // A second key, as a person would issue one for the same agent.
    const { apiKey: secondKey } = await mintAgentCredential({ ...base, issuedVia: "human", createdByUserId: owner!.id });
    return { apiKey, secondKey, agentId: row.id };
  };
  const a = await agent("ReadA");
  return { server, ownerId: owner!.id, channel, a: a.apiKey, aAgentId: a.agentId, aSecondKey: a.secondKey, b: (await agent("ReadB")).apiKey };
}

async function get(baseUrl: string, apiKey: string, path: string, headers: Record<string, string> = {}) {
  const res = await fetch(`${baseUrl}/internal/agent-api${path}`, { headers: { Authorization: `Bearer ${apiKey}`, ...headers } });
  return { status: res.status, retryAfter: res.headers.get("retry-after"), body: await res.json() as any };
}

test("the read budgets are per route, at least twice the busiest managed agent, and leave artifact file reads and app-source acks out", async ({ app }) => {
  assert.ok(app.baseUrl);
  assert.equal(AGENT_API_READ_BUDGET_PER_ROUTE, 1_200);
  assert.equal(AGENT_API_READ_BUDGET_OVERRIDES.channelMembers, 100);
  assert.equal(AGENT_API_READ_BUDGET_OVERRIDES.inboxRevalidate, 120);
  for (const route of ["artifactFile", "artifactFileContent", "appSourceAck"] as const) assert.ok(AGENT_API_UNBUDGETED_READ_ROUTES.has(route), route);
});

test("a read past its budget is traced and still answered while enforcement is off", async ({ app }) => {
  const baseUrl = app.baseUrl;
  const s = await seed();
  __setAgentApiReadBudgetsForTests({ channelMembers: 2 });
  const path = `/channel-members?channel=${encodeURIComponent(`#${s.channel.name}`)}`;
  assert.equal((await get(baseUrl, s.a, path)).status, 200);
  assert.equal((await get(baseUrl, s.a, path)).status, 200);
  tracedEvents.length = 0;
  const result = await get(baseUrl, s.a, path, { "X-Raft-Daemon-Version": "1.25.19" });
  assert.equal(result.status, 200, "count only: still answered");
  const over = tracedEvents.find((event) => event.name === "agent_api.read_budget.over");
  assert.ok(over, "the would-be refusal is traced");
  assert.equal(over.attrs?.operation, "channelMembers");
  assert.equal(over.attrs?.limit, 2);
  assert.equal(over.attrs?.managed, true);
  assert.equal(over.attrs?.enforced, false);
});

test("with enforcement on, a read past its budget answers 429 RATE_LIMITED with Retry-After; another agent and another route keep theirs", async ({ app }) => {
  const baseUrl = app.baseUrl;
  const s = await seed();
  await enforce();
  __setAgentApiReadBudgetsForTests({ channelMembers: 2 });
  const path = `/channel-members?channel=${encodeURIComponent(`#${s.channel.name}`)}`;
  assert.equal((await get(baseUrl, s.a, path)).status, 200);
  assert.equal((await get(baseUrl, s.a, path)).status, 200);
  const refused = await get(baseUrl, s.a, path);
  assert.equal(refused.status, 429);
  assert.equal(refused.body.code, AGENT_API_RATE_LIMITED_CODE);
  const parsed = parseAgentApiRateLimitedBody(refused.body);
  assert.ok(parsed, "the shared 429 body");
  assert.equal(parsed.details.operation, "channelMembers");
  assert.equal(parsed.details.limit, 2);
  assert.equal(parsed.details.windowSeconds, AGENT_API_READ_WINDOW_SECONDS);
  assert.equal(refused.retryAfter, String(parsed.details.retryAfterSeconds));
  // No route key in the sentence (it stays in details.operation), and the wait as a step.
  assert.match(parsed.error, /^This agent read this too many times in a minute \(limit 2\)\. Wait \d+ seconds?, then read again\.$/);

  assert.equal((await get(baseUrl, s.b, path)).status, 200, "another agent has its own budget");
});

test("POST /internal/agent-api/inbox/revalidate enforces the per-agent read budget (trace-only when flag off, 429 when enforced)", async ({ app }) => {
  const baseUrl = app.baseUrl;
  const s = await seed();
  const postRevalidate = async (apiKey: string, headers: Record<string, string> = {}) => {
    const res = await fetch(`${baseUrl}/internal/agent-api/inbox/revalidate`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${apiKey}`,
        "Content-Type": "application/json",
        ...headers,
      },
      body: JSON.stringify({ items: [{ messageId: randomUUID(), channelId: s.channel.id }] }),
    });
    return { status: res.status, retryAfter: res.headers.get("retry-after"), body: await res.json() as Record<string, unknown> };
  };

  // Count-only while enforcement flag is off.
  __setAgentApiReadBudgetsForTests({ inboxRevalidate: 2 });
  assert.equal((await postRevalidate(s.a)).status, 200);
  assert.equal((await postRevalidate(s.a)).status, 200);
  tracedEvents.length = 0;
  const overOff = await postRevalidate(s.a, { "X-Raft-Daemon-Version": "1.51.0" });
  assert.equal(overOff.status, 200, "count-only when flag off");
  const traced = tracedEvents.find((event) => event.name === "agent_api.read_budget.over" && event.attrs?.operation === "inboxRevalidate");
  assert.ok(traced, "over-budget inboxRevalidate is traced");
  assert.equal(traced.attrs?.limit, 2);
  assert.equal(traced.attrs?.managed, true);
  assert.equal(traced.attrs?.enforced, false);

  // Enforced when flag is on: 429 RATE_LIMITED with Retry-After; another agent unaffected.
  await enforce();
  __setAgentApiReadBudgetsForTests({ inboxRevalidate: 2 });
  assert.equal((await postRevalidate(s.a)).status, 200);
  assert.equal((await postRevalidate(s.a)).status, 200);
  const refused = await postRevalidate(s.a);
  assert.equal(refused.status, 429);
  assert.equal(refused.body.code, AGENT_API_RATE_LIMITED_CODE);
  const parsed = parseAgentApiRateLimitedBody(refused.body);
  assert.ok(parsed);
  assert.equal(parsed.details.operation, "inboxRevalidate");
  assert.equal(parsed.details.limit, 2);
  assert.equal(parsed.details.windowSeconds, AGENT_API_READ_WINDOW_SECONDS);
  assert.equal(refused.retryAfter, String(parsed.details.retryAfterSeconds));

  assert.equal((await postRevalidate(s.b)).status, 200, "another agent keeps its own inboxRevalidate budget");
});

test("a sixth history read with `after` within 10 s, same credential and conversation: traced and answered while enforcement is off", async ({ app }) => {
  const baseUrl = app.baseUrl;
  const s = await seed();
  __setAgentApiHistoryAfterIntervalForTests(true);
  const path = `/history?channel=${encodeURIComponent(`#${s.channel.name}`)}&after=0`;
  for (let i = 0; i < AGENT_API_HISTORY_AFTER_LIMIT; i += 1) assert.equal((await get(baseUrl, s.a, path)).status, 200);
  tracedEvents.length = 0;
  assert.equal((await get(baseUrl, s.a, path)).status, 200, "count only: still answered");
  const over = tracedEvents.find((event) => event.name === "agent_api.read_budget.over");
  assert.ok(over, "the would-be refusal is traced");
  assert.equal(over.attrs?.operation, "historyAfter");
  assert.equal(over.attrs?.limit, AGENT_API_HISTORY_AFTER_LIMIT);
  assert.equal(over.attrs?.window_seconds, AGENT_API_HISTORY_AFTER_WINDOW_SECONDS);
  assert.equal(over.attrs?.enforced, false);
  // The read's own event names the route and the conversation by hash only.
  const ready = tracedEvents.find((event) => event.name === "server.agent_api.history_read.ready");
  assert.ok(ready);
  assert.equal(ready.attrs?.route, "historyRead");
  assert.equal(ready.attrs?.conversation_hash, createHash("sha256").update(`#${s.channel.name}`).digest("hex").slice(0, 16));
  assert.ok(!JSON.stringify(ready.attrs).includes(s.channel.name), "no channel name on the event");
});

test("empty `after` reads spread over conversations: past ten per credential in 10 s, traced as historyAfterCredential, and 429 with enforcement on", async ({ app }) => {
  const baseUrl = app.baseUrl;
  const s = await seed();
  __setAgentApiHistoryAfterIntervalForTests(true);
  // Checked right after auth, before the conversation is resolved; a name that
  // resolves to nothing (404) found no messages and counts as empty, like the
  // real channel read past its last message: the prod script's rotation.
  const conversations = [`#${s.channel.name}`, "#rotate-1", "#rotate-2", "#rotate-3"];
  const path = (i: number) => `/history?channel=${encodeURIComponent(conversations[i % conversations.length]!)}&after=${1_000_000 + i}`;
  tracedEvents.length = 0;
  for (let i = 0; i < AGENT_API_HISTORY_AFTER_CREDENTIAL_LIMIT; i += 1) assert.notEqual((await get(baseUrl, s.a, path(i))).status, 429, `empty read ${i + 1}`);
  assert.equal(tracedEvents.filter((event) => event.name === "agent_api.read_budget.over").length, 0, "no conversation and not the credential over yet");
  const eleventh = await get(baseUrl, s.a, path(8));
  assert.equal(eleventh.status, 200, "the eleventh read, of the real channel (its fourth): with enforcement off, still answered");
  assert.deepEqual(eleventh.body.messages, []);
  const over = tracedEvents.filter((event) => event.name === "agent_api.read_budget.over");
  assert.deepEqual(over.map((event) => event.attrs?.operation), ["historyAfterCredential"]);
  assert.equal(over[0]!.attrs?.limit, AGENT_API_HISTORY_AFTER_CREDENTIAL_LIMIT);
  assert.equal(over[0]!.attrs?.window_seconds, AGENT_API_HISTORY_AFTER_WINDOW_SECONDS);
  assert.equal(over[0]!.attrs?.empty_reads, AGENT_API_HISTORY_AFTER_CREDENTIAL_LIMIT);
  assert.equal(over[0]!.attrs?.enforced, false);

  await enforce();
  const refused = await get(baseUrl, s.a, path(11));
  assert.equal(refused.status, 429);
  const parsed = parseAgentApiRateLimitedBody(refused.body);
  assert.ok(parsed, "the shared 429 body");
  assert.equal(parsed.details.limit, AGENT_API_HISTORY_AFTER_CREDENTIAL_LIMIT);
  assert.equal(refused.retryAfter, String(parsed.details.retryAfterSeconds));
  // One sentence for what was refused, one for what to do instead; the command itself in `next`.
  assert.match(parsed.error, /^Repeated history reads with an after cursor that found nothing new were refused \(at most 10 every 10 seconds\)\. Wait \d+ seconds?\. /);
  assert.match(parsed.error, /\. Don't poll conversations: a background job should make one inbox check every 30 seconds or more instead and read only the conversations it lists\.$/, "says what to do instead");
  assert.deepEqual(refused.body.next?.cli, ["inbox", "check"], "the step as a command");
  assert.equal(refused.body.suggestedNextAction, "raft inbox check");
  assert.ok(parsed.error.length <= 300, "the CLI shows it as sent (core/apiFailure.ts READ_RATE_LIMITED_SENTENCE_MAX_CHARS)");
  assert.equal((await get(baseUrl, s.aSecondKey, path(0))).status, 200, "the agent's other credential keeps its own count");
});

test("with enforcement on, continuous `after` reads across many conversations that each return messages are never refused by the credential budget", async ({ app }) => {
  const baseUrl = app.baseUrl;
  const s = await seed();
  await enforce();
  __setAgentApiHistoryAfterIntervalForTests(true);
  // An agent catching up on a dozen threads: each read finds a message.
  const conversations: string[] = [];
  for (let i = 0; i < 12; i += 1) {
    const channel = await createChannel(s.server.id, `catchup-${i}-${randomUUID().slice(0, 6)}`);
    await addHuman(channel.id, s.ownerId);
    await addAgent(channel.id, s.aAgentId);
    await createMessage(channel.id, "user", s.ownerId, `news ${i}`);
    conversations.push(`#${channel.name}`);
  }
  tracedEvents.length = 0;
  // Two rounds: 24 reads in well under 10 s, at most two per conversation.
  for (let round = 0; round < 2; round += 1) {
    for (const conversation of conversations) {
      const read = await get(baseUrl, s.a, `/history?channel=${encodeURIComponent(conversation)}&after=0`);
      assert.equal(read.status, 200, `${conversation}, round ${round + 1}: ${JSON.stringify(read.body).slice(0, 200)}`);
      assert.ok(read.body.messages.length > 0, `${conversation} returned its message`);
    }
  }
  assert.equal(tracedEvents.filter((event) => event.name === "agent_api.read_budget.over").length, 0, "no budget over");
});

test("with enforcement on, paging five `after` reads goes through and a sixth within the window answers 429 RATE_LIMITED with Retry-After; other reads, conversations and credentials are not held", async ({ app }) => {
  const baseUrl = app.baseUrl;
  const s = await seed();
  await enforce();
  __setAgentApiHistoryAfterIntervalForTests(true);
  const target = encodeURIComponent(`#${s.channel.name}`);
  const path = `/history?channel=${target}&after=0`;
  for (let i = 0; i < AGENT_API_HISTORY_AFTER_LIMIT; i += 1) {
    assert.equal((await get(baseUrl, s.a, `/history?channel=${target}&after=${i}`)).status, 200, `page ${i + 1}`);
  }
  const refused = await get(baseUrl, s.a, `/history?channel=${target}&after=5`);
  assert.equal(refused.status, 429, "any after value: the count is per conversation");
  const parsed = parseAgentApiRateLimitedBody(refused.body);
  assert.ok(parsed, "the shared 429 body");
  assert.equal(parsed.details.operation, "historyRead");
  assert.equal(parsed.details.limit, AGENT_API_HISTORY_AFTER_LIMIT);
  assert.equal(parsed.details.windowSeconds, AGENT_API_HISTORY_AFTER_WINDOW_SECONDS);
  assert.ok(parsed.details.retryAfterSeconds >= 1 && parsed.details.retryAfterSeconds <= AGENT_API_HISTORY_AFTER_WINDOW_SECONDS);
  assert.equal(refused.retryAfter, String(parsed.details.retryAfterSeconds));
  assert.match(parsed.error, /^Reading one conversation with an after cursor is limited to 5 reads every 10 seconds: don't poll it on a timer\. Wait \d+ seconds?, then read again\./);

  assert.equal((await get(baseUrl, s.a, `/history?channel=${target}`)).status, 200, "a read without after is not held");
  assert.equal((await get(baseUrl, s.aSecondKey, path)).status, 200, "the agent's other credential keeps its own interval");
  assert.equal((await get(baseUrl, s.b, path)).status, 200, "another agent keeps its own interval");

  // The window's end is covered on the clock in agentApiReadLimits.historyAfter.test.ts; here the count is forgotten.
  __setAgentApiHistoryAfterIntervalForTests(true);
  assert.equal((await get(baseUrl, s.a, path)).status, 200, "a fresh window admits the read again");
});

/**
 * The interval middleware alone, in front of a stand-in route: `route` answers
 * (or never does), so a client that goes away mid-read is deterministic.
 */
async function withIntervalOnly(credentialId: string, route: RequestHandler, run: (port: number) => Promise<void>): Promise<void> {
  const mini = express();
  mini.use((req, _res, next) => {
    req.agentCredentialId = credentialId;
    req.serverId = asServerId("read-budgets-close-test");
    next();
  });
  mini.use(agentHistoryAfterReadInterval);
  mini.get("/history", route);
  const server: Server = await new Promise((resolve) => {
    const listening = mini.listen(0, "127.0.0.1", () => resolve(listening));
  });
  try {
    await run((server.address() as AddressInfo).port);
  } finally {
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  }
}

async function emptyReadsOf(credentialId: string): Promise<number> {
  return (await checkAgentApiHistoryAfterCredentialRead(credentialId)).emptyReads;
}

async function settle(): Promise<void> {
  for (let i = 0; i < 5; i += 1) await new Promise((resolve) => setTimeout(resolve, 10));
}

test("an `after` read the client cuts off before the response finishes spends one empty read, once", async ({ app: _app }) => {
  __setAgentApiHistoryAfterIntervalForTests(true);
  const credentialId = `close-${randomUUID()}`;
  let reached!: () => void;
  const routeReached = new Promise<void>((resolve) => { reached = resolve; });
  let closed!: () => void;
  const routeClosed = new Promise<void>((resolve) => { closed = resolve; });
  // The query runs and never answers; the client gives up meanwhile.
  await withIntervalOnly(credentialId, (_req, res) => {
    res.once("close", () => closed());
    reached();
  }, async (port) => {
    const req = httpRequest({ host: "127.0.0.1", port, path: "/history?channel=%23ops&after=7" });
    req.on("error", () => {});
    req.end();
    await routeReached;
    req.destroy();
    await routeClosed;
    await settle();
  });
  assert.equal(await emptyReadsOf(credentialId), 1, "the cut-off read counts as one empty read");
});

test("an empty `after` read that finishes spends one empty read: `finish` and the `close` after it count once", async ({ app: _app }) => {
  __setAgentApiHistoryAfterIntervalForTests(true);
  const credentialId = `finish-${randomUUID()}`;
  let closes = 0;
  await withIntervalOnly(credentialId, (_req, res) => {
    res.once("close", () => { closes += 1; });
    res.json({ messages: [] });
  }, async (port) => {
    for (let i = 0; i < 3; i += 1) {
      const answered = await fetch(`http://127.0.0.1:${port}/history?channel=%23ops&after=${i}`);
      assert.equal(answered.status, 200);
      await answered.json();
    }
    await settle();
  });
  assert.equal(closes, 3, "each response also closed");
  assert.equal(await emptyReadsOf(credentialId), 3, "three empty reads, one each");
});
