import { fixturePasswordHash } from "../test/integration/credentials";
import { createApiTest } from "../test/integration/apiTest";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";

import { and, eq, max } from "drizzle-orm";

import { getDb } from "../db/index";
import { inboxNotificationFacts, messages, users } from "../db/schema";
import { createServer } from "../services/serverService";
import { createAgent } from "../services/agentService";
import { placeAgentOnMachine } from "../test/agentMachineFixture";
import { addAgent, addHuman, createChannel, getOrCreateThread } from "../services/channelService";
import { mintAgentCredential } from "../services/agentCredentialService";
import { registerMachine } from "../services/machineService";
import { broadcastSystemMessage, createMessage, type CausalActor } from "../services/messageService";
import * as attestedSendService from "../services/attestedSendService";

// Send freshness must not hold an agent's send on a system notice the server
// recorded as caused by that same agent (`messages.causal_actor_*`) when the
// notice kind is in SELF_CAUSED_FRESHNESS_EXEMPT_SUBTYPES. Notices caused by
// anyone else, with no recorded causal actor, or of an unlisted kind (the
// agent's own channel.rename included) still hold.

const test = createApiTest({ humanActivityMuteFlagDefaultEnabled: true });

type Fixture = {
  serverId: string;
  channelId: string;
  channelName: string;
  agentId: string;
  ownerId: string;
  ownerToken: string;
  agentApiKey: string;
  machineApiKey: string;
};

type Notice = typeof messages.$inferSelect;
type SendResult = { status: number; body: any };

const originalAttestedSendMode = process.env.SLOCK_ATTESTED_SEND_MODE;

beforeEach(() => {
  process.env.SLOCK_ATTESTED_SEND_MODE = "force";
});

afterEach(() => {
  attestedSendService.__resetAttestedSendStateForTest();
  if (originalAttestedSendMode === undefined) {
    delete process.env.SLOCK_ATTESTED_SEND_MODE;
  } else {
    process.env.SLOCK_ATTESTED_SEND_MODE = originalAttestedSendMode;
  }
});

async function seedFixture(baseUrl: string): Promise<Fixture> {
  const db = getDb();
  const suffix = randomUUID();
  const email = `self-caused-notice-${suffix}@slock.test`;
  const [owner] = await db.insert(users).values({
    email,
    name: `self-caused-notice-${suffix}`,
    displayName: "Self Caused Owner",
    passwordHash: await fixturePasswordHash("password123"),
    emailVerified: true,
    profileSetupCompletedAt: new Date(),
  }).returning();
  const server = await createServer("Self Caused Notice", `self-caused-notice-${suffix}`, owner.id);
  const agent = await createAgent(server.id, "NoticeBot", { runtime: "claude", model: "sonnet" });
  const channel = await createChannel(server.id, "notice-room");
  await addHuman(channel.id, owner.id);
  await addAgent(channel.id, agent.id);
  const { machine, apiKey: machineApiKey } = await registerMachine(server.id, owner.id, "self-caused-notice-daemon");
  await placeAgentOnMachine(agent.id, machine.id);
  const minted = await mintAgentCredential({
    agentId: agent.id,
    scopes: ["send", "read", "tasks"],
    name: "self-caused-notice",
    issuedVia: "computer",
    createdByUserId: null,
  });

  const loginRes = await fetch(`${baseUrl}/api/auth/login`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ email, password: "password123" }),
  });
  assert.equal(loginRes.status, 200, "owner login must succeed");
  const { accessToken } = await loginRes.json() as { accessToken: string };

  return {
    serverId: server.id,
    channelId: channel.id,
    channelName: channel.name,
    agentId: agent.id,
    ownerId: owner.id,
    ownerToken: accessToken,
    agentApiKey: minted.apiKey,
    machineApiKey,
  };
}

/** A second agent in the same channel, acting through its own credential. */
async function seedPeerAgent(f: Fixture): Promise<Fixture> {
  const peer = await createAgent(f.serverId, "PeerBot", { runtime: "claude", model: "sonnet" });
  await addAgent(f.channelId, peer.id);
  const minted = await mintAgentCredential({
    agentId: peer.id,
    scopes: ["send", "read", "tasks"],
    name: "self-caused-notice-peer",
    issuedVia: "computer",
    createdByUserId: null,
  });
  return { ...f, agentId: peer.id, agentApiKey: minted.apiKey };
}

function agentHeaders(apiKey: string) {
  return { Authorization: `Bearer ${apiKey}`, "Content-Type": "application/json" };
}

async function postJson(url: string, headers: Record<string, string>, body: Record<string, unknown>): Promise<SendResult> {
  const res = await fetch(url, { method: "POST", headers, body: JSON.stringify(body) });
  return { status: res.status, body: await res.json() as any };
}

function sendViaAgentApi(baseUrl: string, f: Fixture, body: Record<string, unknown>) {
  return postJson(`${baseUrl}/internal/agent-api/send`, agentHeaders(f.agentApiKey), body);
}

function sendViaAgentApiV2(baseUrl: string, f: Fixture, body: Record<string, unknown>) {
  return postJson(`${baseUrl}/internal/agent-api/v2/send`, agentHeaders(f.agentApiKey), body);
}

function sendViaLegacyRoute(baseUrl: string, f: Fixture, body: Record<string, unknown>) {
  return postJson(`${baseUrl}/internal/agent/${f.agentId}/send`, agentHeaders(f.machineApiKey), body);
}

async function globalMaxSeq(): Promise<number> {
  const [row] = await getDb().select({ m: max(messages.seq) }).from(messages);
  return Number(row?.m ?? 0);
}

function assertSent(result: SendResult) {
  assert.equal(result.status, 200, JSON.stringify(result.body));
  assert.equal(result.body.state, "sent", JSON.stringify(result.body));
}

function assertHeldOnly(result: SendResult, notice: Notice) {
  assert.equal(result.status, 200, JSON.stringify(result.body));
  assert.equal(result.body.state, "held", JSON.stringify(result.body));
  assert.deepEqual(result.body.heldMessages.map((m: { id: string }) => m.id), [notice.id]);
}

function assertCausalActor(notice: Notice, type: "user" | "agent" | null, id: string | null) {
  assert.equal(notice.messageType, "system");
  assert.equal(notice.causalActorType, type);
  assert.equal(notice.causalActorId, id);
}

/** A system notice of the given kind, recorded as caused by `causalActor`. */
async function causedNotice(app: any, channelId: string, producer: string, causalActor: CausalActor): Promise<Notice> {
  return broadcastSystemMessage(
    app.app.get("io"),
    app.app.get("agentOrchestrator"),
    channelId,
    `${causalActor.type}-caused ${producer}`,
    {
      inboxFactPolicy: {
        mode: "record",
        producer: producer as any,
        reason: "self-caused notice freshness regression",
        causalActor,
      },
    },
  );
}

/** A system notice recorded as caused by the fixture agent, of the given kind. */
function selfCausedNotice(app: any, f: Fixture, channelId: string, producer: string): Promise<Notice> {
  return causedNotice(app, channelId, producer, { type: "agent", id: f.agentId });
}

/** A system notice recorded as caused by the fixture's human owner. */
function humanCausedNotice(app: any, f: Fixture, channelId: string, producer: string): Promise<Notice> {
  return causedNotice(app, channelId, producer, { type: "user", id: f.ownerId });
}

/** A thread under a message in the fixture channel, and its send target. */
async function seedThread(f: Fixture) {
  const parent = await createMessage(f.channelId, "user", f.ownerId, "a thread starts here");
  const thread = await getOrCreateThread(parent.id, f.ownerId, "user");
  return { threadId: thread.id, target: `#${f.channelName}:${parent.id.slice(0, 8)}` };
}

async function agentFacts(agentId: string, messageId: string) {
  return getDb().select().from(inboxNotificationFacts).where(and(
    eq(inboxNotificationFacts.receiverType, "agent"),
    eq(inboxNotificationFacts.receiverId, agentId),
    eq(inboxNotificationFacts.messageId, messageId),
  ));
}

// ---- channel target, POST /internal/agent-api/send ----

test("channel: agent has seen the human-caused notice -> sent", async ({ app }) => {
  const f = await seedFixture(app.baseUrl);
  await humanCausedNotice(app, f, f.channelId, "task.created_summary");

  assertSent(await sendViaAgentApi(app.baseUrl, f, {
    target: `#${f.channelName}`, content: "baseline", seenUpToSeq: await globalMaxSeq(),
  }));
});

test("channel: human-caused task.created_summary after boundary -> held", async ({ app }) => {
  const f = await seedFixture(app.baseUrl);
  const boundary = await globalMaxSeq();
  const notice = await humanCausedNotice(app, f, f.channelId, "task.created_summary");
  assertCausalActor(notice, "user", f.ownerId);

  assertHeldOnly(await sendViaAgentApi(app.baseUrl, f, {
    target: `#${f.channelName}`, content: "control", seenUpToSeq: boundary,
  }), notice);
});

test("channel: agent's own task.created_summary after boundary -> sent, and is never unread for it", async ({ app }) => {
  const f = await seedFixture(app.baseUrl);
  const boundary = await globalMaxSeq();
  const notice = await selfCausedNotice(app, f, f.channelId, "task.created_summary");
  assertCausalActor(notice, "agent", f.agentId);
  const facts = await agentFacts(f.agentId, notice.id);
  assert.deepEqual(facts.map((fact) => fact.unreadEligible), [false]);

  assertSent(await sendViaAgentApi(app.baseUrl, f, {
    target: `#${f.channelName}`, content: "own notice", seenUpToSeq: boundary,
  }));
});

test("channel: another agent's self-caused notice after boundary -> held", async ({ app }) => {
  const f = await seedFixture(app.baseUrl);
  const peer = await seedPeerAgent(f);
  const boundary = await globalMaxSeq();
  const notice = await selfCausedNotice(app, peer, f.channelId, "task.created_summary");
  assertCausalActor(notice, "agent", peer.agentId);

  assertHeldOnly(await sendViaAgentApi(app.baseUrl, f, {
    target: `#${f.channelName}`, content: "peer notice", seenUpToSeq: boundary,
  }), notice);
});

test("channel: system notice with no recorded causal actor after boundary -> held", async ({ app }) => {
  const f = await seedFixture(app.baseUrl);
  const boundary = await globalMaxSeq();
  // A notify-exclude producer: persisted with NULL causal_actor_*.
  const notice = await broadcastSystemMessage(
    app.app.get("io"),
    app.app.get("agentOrchestrator"),
    f.channelId,
    "Reminder: check the board.",
    { inboxFactPolicy: { mode: "record", producer: "app.agent_reminder", reason: "source-missing freshness regression" } },
  );
  assertCausalActor(notice, null, null);

  assertHeldOnly(await sendViaAgentApi(app.baseUrl, f, {
    target: `#${f.channelName}`, content: "source missing", seenUpToSeq: boundary,
  }), notice);
});

// ---- thread target, POST /internal/agent-api/send ----

test("thread: agent has seen the human-caused lifecycle notice -> sent", async ({ app }) => {
  const f = await seedFixture(app.baseUrl);
  const thread = await seedThread(f);
  await humanCausedNotice(app, f, thread.threadId, "task.lifecycle_thread");

  assertSent(await sendViaAgentApi(app.baseUrl, f, {
    target: thread.target, content: "baseline", seenUpToSeq: await globalMaxSeq(),
  }));
});

test("thread: human-caused task.lifecycle_thread after boundary -> held", async ({ app }) => {
  const f = await seedFixture(app.baseUrl);
  const thread = await seedThread(f);
  const boundary = await globalMaxSeq();
  const notice = await humanCausedNotice(app, f, thread.threadId, "task.lifecycle_thread");
  assertCausalActor(notice, "user", f.ownerId);

  assertHeldOnly(await sendViaAgentApi(app.baseUrl, f, {
    target: thread.target, content: "control", seenUpToSeq: boundary,
  }), notice);
});

test("thread: agent's own task.lifecycle_thread after boundary -> sent", async ({ app }) => {
  const f = await seedFixture(app.baseUrl);
  const thread = await seedThread(f);
  const boundary = await globalMaxSeq();
  const notice = await selfCausedNotice(app, f, thread.threadId, "task.lifecycle_thread");
  assertCausalActor(notice, "agent", f.agentId);

  assertSent(await sendViaAgentApi(app.baseUrl, f, {
    target: thread.target, content: "own notice", seenUpToSeq: boundary,
  }));
});

test("thread: agent's own exempt-kind notice in the thread after boundary -> sent", async ({ app }) => {
  const f = await seedFixture(app.baseUrl);
  const thread = await seedThread(f);
  // An earlier human-caused notice in the thread, already seen.
  await humanCausedNotice(app, f, thread.threadId, "task.lifecycle_thread");
  const boundary = await globalMaxSeq();
  const notice = await selfCausedNotice(app, f, thread.threadId, "agent.join_channel");
  assertCausalActor(notice, "agent", f.agentId);

  assertSent(await sendViaAgentApi(app.baseUrl, f, {
    target: thread.target, content: "own exempt notice", seenUpToSeq: boundary,
  }));
});

// ---- notice kind allowlist, channel target ----

// Pinned here, not read from the production list: dropping a kind from the
// allowlist must fail its case below instead of silently removing it.
const EXPECTED_EXEMPT_KINDS = [
  "agent.join_channel",
  "channel.agent_membership",
  "channel.agent_admin_role",
  "channel.human_membership",
  "channel.archive",
  "channel.unarchive",
  "task.created_summary",
  "task.assignment_receipt",
  "task.converted_summary",
  "task.lifecycle_thread",
];

test("exempt kind allowlist is exactly the checked kinds", () => {
  assert.deepEqual([...attestedSendService.SELF_CAUSED_FRESHNESS_EXEMPT_SUBTYPES].sort(), [...EXPECTED_EXEMPT_KINDS].sort());
});

for (const producer of EXPECTED_EXEMPT_KINDS) {
  test(`channel: agent's own ${producer} after boundary -> sent`, async ({ app }) => {
    const f = await seedFixture(app.baseUrl);
    const boundary = await globalMaxSeq();
    const notice = await selfCausedNotice(app, f, f.channelId, producer);
    assertCausalActor(notice, "agent", f.agentId);
    assert.equal(notice.systemSubtype, producer);

    assertSent(await sendViaAgentApi(app.baseUrl, f, {
      target: `#${f.channelName}`, content: `own ${producer}`, seenUpToSeq: boundary,
    }));
  });
}

for (const producer of ["channel.rename", "test.self_caused_unlisted_kind"]) {
  test(`channel: agent's own ${producer} after boundary -> held (kind not exempt)`, async ({ app }) => {
    const f = await seedFixture(app.baseUrl);
    const boundary = await globalMaxSeq();
    const notice = await selfCausedNotice(app, f, f.channelId, producer);
    assertCausalActor(notice, "agent", f.agentId);
    assert.equal(notice.systemSubtype, producer);

    assertHeldOnly(await sendViaAgentApi(app.baseUrl, f, {
      target: `#${f.channelName}`, content: `own ${producer}`, seenUpToSeq: boundary,
    }), notice);
  });
}

// ---- other entry points, channel target ----

test("v2 send: human-caused notice holds, agent's own notice does not", async ({ app }) => {
  const f = await seedFixture(app.baseUrl);
  const humanBoundary = await globalMaxSeq();
  const humanNotice = await humanCausedNotice(app, f, f.channelId, "task.created_summary");
  assertHeldOnly(await sendViaAgentApiV2(app.baseUrl, f, {
    target: `#${f.channelName}`, content: "v2 control", seenUpToSeq: humanBoundary,
  }), humanNotice);

  const ownBoundary = await globalMaxSeq();
  const ownNotice = await selfCausedNotice(app, f, f.channelId, "task.created_summary");
  assertCausalActor(ownNotice, "agent", f.agentId);
  assertSent(await sendViaAgentApiV2(app.baseUrl, f, {
    target: `#${f.channelName}`, content: "v2 own notice", seenUpToSeq: ownBoundary,
  }));
});

test("legacy /internal/agent/:id/send: human-caused notice holds, agent's own notice does not", async ({ app }) => {
  const f = await seedFixture(app.baseUrl);
  const humanBoundary = await globalMaxSeq();
  const humanNotice = await humanCausedNotice(app, f, f.channelId, "task.created_summary");
  assertHeldOnly(await sendViaLegacyRoute(app.baseUrl, f, {
    target: `#${f.channelName}`, content: "legacy control", seenUpToSeq: humanBoundary,
  }), humanNotice);

  const ownBoundary = await globalMaxSeq();
  const ownNotice = await selfCausedNotice(app, f, f.channelId, "task.created_summary");
  assertCausalActor(ownNotice, "agent", f.agentId);
  assertSent(await sendViaLegacyRoute(app.baseUrl, f, {
    target: `#${f.channelName}`, content: "legacy own notice", seenUpToSeq: ownBoundary,
  }));
});

