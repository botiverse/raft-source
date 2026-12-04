// #triage:#591: the send hold asks what is new since the agent last took part,
// not which messages it never read (Tenny, #wg-ax msg=c4cca967). Its own last
// message in the conversation is a baseline in every context; a top-level
// message it answered in its thread doesn't count; with neither, the hold is
// the first touch it was before. One baseline per conversation.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";

import { afterEach, beforeEach, vi } from "vitest";

import { createApiTest } from "../test/integration/apiTest";
import { fixturePasswordHash } from "../test/integration/credentials";
import { getDb } from "../db/index";
import { eq } from "drizzle-orm";
import { workerLaunchId } from "@botiverse/raft-shared";

import { attestedSendEvents, messageMentions, messages, users } from "../db/schema";
import { createServer } from "../services/serverService";
import { createAgent } from "../services/agentService";
import { addAgent, addHuman, createChannel, getOrCreateThread } from "../services/channelService";
import { __resetMessageServiceDepsForTests, createMessage } from "../services/messageService";
import { mintAgentCredential } from "../services/agentCredentialService";
import { recordInboxNotificationFacts } from "../services/inboxNotificationService";
import * as attestedSendService from "../services/attestedSendService";
import * as tracing from "../tracing/semanticTrace";
import { AGENT_CONTEXT_RETURNED_EVENT } from "../tracing/agentContextReturnTrace";

const test = createApiTest();

type Fixture = {
  serverId: string;
  channelId: string;
  channelName: string;
  agentId: string;
  agentName: string;
  ownerId: string;
  agentApiKey: string;
};

const originalAttestedSendMode = process.env.SLOCK_ATTESTED_SEND_MODE;

beforeEach(() => {
  process.env.SLOCK_ATTESTED_SEND_MODE = "force";
});

afterEach(() => {
  attestedSendService.__resetAttestedSendStateForTest();
  __resetMessageServiceDepsForTests();
  if (originalAttestedSendMode === undefined) delete process.env.SLOCK_ATTESTED_SEND_MODE;
  else process.env.SLOCK_ATTESTED_SEND_MODE = originalAttestedSendMode;
});

async function seedFixture(): Promise<Fixture> {
  const db = getDb();
  const suffix = randomUUID();
  const [owner] = await db.insert(users).values({
    email: `own-post-baseline-${suffix}@slock.test`,
    name: `own-post-baseline-${suffix}`,
    displayName: "Own Post Baseline Owner",
    passwordHash: await fixturePasswordHash("password123"),
    emailVerified: true,
  }).returning();
  const server = await createServer("Own Post Baseline Test", `own-post-baseline-${suffix}`, owner.id);
  const agent = await createAgent(server.id, "OwnPostBaselineBot", { runtime: "claude", model: "sonnet" });
  const channel = await createChannel(server.id, "own-post-baseline-room");
  await addHuman(channel.id, owner.id);
  await addAgent(channel.id, agent.id);
  const minted = await mintAgentCredential({
    agentId: agent.id,
    scopes: ["send", "read"],
    name: "own-post-baseline-test",
    issuedVia: "computer",
    createdByUserId: null,
  });
  return {
    serverId: server.id,
    channelId: channel.id,
    channelName: channel.name,
    agentId: agent.id,
    agentName: agent.name,
    ownerId: owner.id,
    agentApiKey: minted.apiKey,
  };
}

/** A top-level message from the owner, with the attention fact a channel hold counts. */
async function sendHumanMessage(fixture: Fixture, content: string, opts: { mention?: boolean } = {}) {
  const message = await createMessage(fixture.channelId, "user", fixture.ownerId, content);
  await recordInboxNotificationFacts([{
    receiverType: "agent",
    receiverId: fixture.agentId,
    serverId: fixture.serverId,
    kind: "channel",
    sourceChannelId: fixture.channelId,
    messageId: message.id,
    messageSeq: message.seq,
    activityAt: message.createdAt,
    personalMention: opts.mention === true,
    unreadEligible: true,
  }]);
  if (opts.mention) {
    await getDb().insert(messageMentions).values({
      messageId: message.id,
      messageSeq: message.seq,
      serverId: fixture.serverId,
      channelId: fixture.channelId,
      targetType: "agent",
      targetId: fixture.agentId,
      handleAtSendTime: fixture.agentName,
      notifiableAtSend: true,
    });
  }
  return message;
}

async function sendViaAgentApi(baseUrl: string, fixture: Fixture, body: Record<string, unknown>, launchId?: string) {
  const res = await fetch(`${baseUrl}/internal/agent-api/send`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${fixture.agentApiKey}`,
      "Content-Type": "application/json",
      ...(launchId ? { "X-Agent-Launch-Id": launchId } : {}),
    },
    body: JSON.stringify(body),
  });
  return { status: res.status, body: await res.json() as any };
}

const heldIds = (body: any) => (body.heldMessages ?? []).map((message: { id: string }) => message.id);

function lastGateBoundarySource(): Promise<unknown> {
  return getDb().select().from(attestedSendEvents).then((events) => {
    const gates = events.filter((event) => event.eventType === "gate_triggered");
    return (gates.at(-1)?.metadata as Record<string, unknown> | undefined)?.boundary_source;
  });
}

test("a message before the agent's own last post doesn't hold a new context; one after it does, counted from the post", async ({ app, onTestFinished }) => {
  const trace = vi.spyOn(tracing, "recordTraceEvent");
  onTestFinished(() => trace.mockRestore());
  const fixture = await seedFixture();
  await sendHumanMessage(fixture, "question from days ago");
  await createMessage(fixture.channelId, "agent", fixture.agentId, "answered back then");

  // A new context attests nothing at all.
  const sent = await sendViaAgentApi(app.baseUrl, fixture, { target: `#${fixture.channelName}`, content: "a new topic" });
  assert.equal(sent.status, 200);
  assert.equal(sent.body.state, "sent", JSON.stringify(sent.body));

  const fresh = await sendHumanMessage(fixture, "new since the agent's post");
  const held = await sendViaAgentApi(app.baseUrl, fixture, { target: `#${fixture.channelName}`, content: "another draft" });
  assert.equal(held.body.state, "held");
  assert.equal(held.body.newMessageCount, 1);
  assert.deepEqual(heldIds(held.body), [fresh.id]);
  assert.equal(held.body.holdReasons, undefined, "the own post is a real baseline, not a first touch");
  assert.equal(await lastGateBoundarySource(), "own_post");
  const returned = trace.mock.calls
    .filter(([name, attrs]) => name === AGENT_CONTEXT_RETURNED_EVENT && (attrs as Record<string, unknown>).source === "hold")
    .map(([, attrs]) => attrs as Record<string, unknown>);
  assert.equal(returned.at(-1)?.boundary_source, "own_post");
});

test("an older attested boundary is raised to the own post; a newer one still wins", async ({ app }) => {
  const fixture = await seedFixture();
  const early = await sendHumanMessage(fixture, "early");
  const before = await sendHumanMessage(fixture, "before the post");
  const post = await createMessage(fixture.channelId, "agent", fixture.agentId, "my reply");
  const after = await sendHumanMessage(fixture, "after the post");

  const fromOld = await sendViaAgentApi(app.baseUrl, fixture, {
    target: `#${fixture.channelName}`,
    content: "draft",
    seenUpToSeq: early.seq,
  });
  assert.equal(fromOld.body.state, "held");
  assert.deepEqual(heldIds(fromOld.body), [after.id], "only what came after the post");
  assert.ok(before.seq < post.seq);

  const fromNewer = await sendViaAgentApi(app.baseUrl, fixture, {
    target: `#${fixture.channelName}`,
    content: "draft after reading",
    seenUpToSeq: after.seq,
  });
  assert.equal(fromNewer.body.state, "sent", JSON.stringify(fromNewer.body));
});

test("with no own post and nothing attested, the hold is a first touch as before", async ({ app }) => {
  const fixture = await seedFixture();
  for (let index = 0; index < 5; index += 1) await sendHumanMessage(fixture, `old ${index}`);
  const held = await sendViaAgentApi(app.baseUrl, fixture, { target: `#${fixture.channelName}`, content: "first words here" });
  assert.equal(held.body.state, "held");
  assert.deepEqual(held.body.holdReasons, ["unread_messages", "context_first_touch"]);
  assert.equal(held.body.newMessageCount, held.body.heldMessages.length, "counts what it shows, not the whole history");
});

test("an own post further back than the scan limit is not looked for: the hold is a first touch, as before", async ({ app }) => {
  const fixture = await seedFixture();
  await createMessage(fixture.channelId, "agent", fixture.agentId, "long ago");
  for (let index = 0; index < attestedSendService.OWN_POST_BASELINE_SCAN_LIMIT; index += 1) {
    await sendHumanMessage(fixture, `later ${index}`);
  }
  const held = await sendViaAgentApi(app.baseUrl, fixture, { target: `#${fixture.channelName}`, content: "draft" });
  assert.equal(held.body.state, "held");
  assert.deepEqual(held.body.holdReasons, ["unread_messages", "context_first_touch"]);
});

test("a Worker's send, posted with the parent's credential, is no baseline for the parent", async ({ app }) => {
  const fixture = await seedFixture();
  const baseline = await sendHumanMessage(fixture, "baseline");
  const unseen = await sendHumanMessage(fixture, "the parent never saw this");
  const workerLaunch = workerLaunchId("w1", randomUUID());
  const fromWorker = await sendViaAgentApi(app.baseUrl, fixture, {
    target: `#${fixture.channelName}`,
    content: "the Worker's post",
    seenUpToSeq: unseen.seq,
  }, workerLaunch);
  assert.equal(fromWorker.body.state, "sent", JSON.stringify(fromWorker.body));
  const [stored] = await getDb().select().from(messages).where(eq(messages.id, fromWorker.body.message?.id ?? fromWorker.body.messageId));
  assert.equal(stored?.sentByWorkerLaunchId, workerLaunch);

  const parent = await sendViaAgentApi(app.baseUrl, fixture, {
    target: `#${fixture.channelName}`,
    content: "the parent's draft",
    seenUpToSeq: baseline.seq,
  }, "parent-launch-0001");
  assert.equal(parent.body.state, "held");
  assert.deepEqual(heldIds(parent.body), [unseen.id]);
  assert.equal(await lastGateBoundarySource(), "client_seen");
});

test("a message a voice call posted in the agent's name is no baseline", async ({ app }) => {
  const fixture = await seedFixture();
  const baseline = await sendHumanMessage(fixture, "baseline");
  const unseen = await sendHumanMessage(fixture, "the agent never saw this");
  await createMessage(fixture.channelId, "agent", fixture.agentId, "said on the call", "chat", undefined, { voiceCallId: randomUUID() });

  const held = await sendViaAgentApi(app.baseUrl, fixture, {
    target: `#${fixture.channelName}`,
    content: "draft",
    seenUpToSeq: baseline.seq,
  });
  assert.equal(held.body.state, "held");
  assert.deepEqual(heldIds(held.body), [unseen.id]);
  assert.equal(await lastGateBoundarySource(), "client_seen");
});

test("a thread reply exempts only the root it answers (and its @mention), and doesn't move the channel's baseline", async ({ app }) => {
  const fixture = await seedFixture();
  const baseline = await sendHumanMessage(fixture, "baseline");
  const unreadTop = await sendHumanMessage(fixture, "top-level message the agent never read");
  const root = await sendHumanMessage(fixture, "@bot can you look at this?", { mention: true });
  const thread = await getOrCreateThread(root.id, fixture.ownerId, "user");
  await createMessage(thread.id, "agent", fixture.agentId, "on it");

  const held = await sendViaAgentApi(app.baseUrl, fixture, {
    target: `#${fixture.channelName}`,
    content: "top-level draft",
    seenUpToSeq: baseline.seq,
  });
  assert.equal(held.body.state, "held");
  assert.equal(held.body.newMessageCount, 1);
  assert.deepEqual(heldIds(held.body), [unreadTop.id]);
  assert.equal(held.body.mentionAnnotation.formalMentionCount, 0);
});

test("a top-level post doesn't move a thread's baseline: each conversation has its own", async ({ app }) => {
  const fixture = await seedFixture();
  const root = await sendHumanMessage(fixture, "root");
  const thread = await getOrCreateThread(root.id, fixture.ownerId, "user");
  await createMessage(thread.id, "agent", fixture.agentId, "first reply in the thread");
  const threadReply = await createMessage(thread.id, "user", fixture.ownerId, "a reply the agent hasn't seen");
  await createMessage(fixture.channelId, "agent", fixture.agentId, "unrelated top-level post");

  const held = await sendViaAgentApi(app.baseUrl, fixture, {
    target: `#${fixture.channelName}:${root.id.slice(0, 8)}`,
    content: "thread draft",
  });
  assert.equal(held.body.state, "held", JSON.stringify(held.body));
  assert.deepEqual(heldIds(held.body), [threadReply.id]);
});
