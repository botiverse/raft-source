// DMs without threads, a Lab (#proj-chat:#49, flag dm_main_timeline_lab_v0,
// services/dmMainTimelineLab.ts): with the flag on for a DM's person, an
// agent's send that would start a thread in that DM is refused with the
// main-timeline command, a thread the person wrote in still takes replies, a
// task conversation is untouched, and the person's main-timeline messages
// reach the agent with the Lab's line. Flag off: as before. On through the
// server's Lab enrollment, as it rolls out.
import { createApiTest } from "../test/integration/apiTest";

import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { and, desc, eq, isNull } from "drizzle-orm";
import { DM_MAIN_TIMELINE_LAB_FEATURE_FLAG_KEY, type AgentMessage } from "@botiverse/raft-shared";
import { getDb } from "../db/index";
import { channels, featureFlagRules, featureFlags, labDefinitions, messages, serverLabAccess, serverLabEnrollments, users } from "../db/schema";
import { fixturePasswordHash } from "../test/integration/credentials";
import { withChannelDelivery } from "../test/orchestratorStub";
import { mintAgentCredential } from "../services/agentCredentialService";
import { createAgent } from "../services/agentService";
import { findOrCreateDM, getOrCreateThread } from "../services/channelService";
import { DM_MAIN_TIMELINE_DELIVERY_NOTE } from "../services/dmMainTimelineLab";
import { broadcastAndDeliver, createMessage } from "../services/messageService";
import { createServer } from "../services/serverService";
import * as taskService from "../services/taskService";

const test = createApiTest();

const REFUSAL_ERROR = "This DM is answered on its main timeline: a new thread can't be started here.";

async function setup(slug: string) {
  const [human] = await getDb().insert(users).values({
    email: `${slug}-${randomUUID()}@slock.test`,
    name: `${slug}-${randomUUID().slice(0, 8)}`,
    displayName: `${slug} human`,
    passwordHash: await fixturePasswordHash("password123"),
    emailVerified: true,
    profileSetupCompletedAt: new Date("2026-01-01T00:00:00.000Z"),
  }).returning();
  const server = await createServer(`DmLab ${slug}`, `${slug}-${randomUUID()}`, human!.id);
  const agent = await createAgent(server.id, `${slug}-bot-${randomUUID().slice(0, 6)}`, { runtime: "claude" });
  const { apiKey } = await mintAgentCredential({
    agentId: agent.id,
    scopes: ["send", "read", "tasks", "channels"],
    name: `dm-lab-${randomUUID().slice(0, 6)}`,
    issuedVia: "computer", createdByUserId: null,
  });
  const dm = await findOrCreateDM(server.id, human!.id, agent.id);
  assert.ok(dm);
  return { human: human!, server, agent, key: apiKey, dm };
}

/** The Lab FFA defines for this flag (Tenny creates it with create-lab; the flag's Lab rule names it). */
const LAB_KEY = "dm_main_timeline";

/** The flag row, the Lab, the server's enrollment in it, and the flag's Lab rule: the rollout as FFA and Settings › Labs make it. */
async function enableLab(serverId: string, ownerId: string) {
  const db = getDb();
  await db.insert(featureFlags)
    .values({ key: DM_MAIN_TIMELINE_LAB_FEATURE_FLAG_KEY, randomizationUnit: "server", salt: "dm-main-timeline-lab-test", defaultEnabled: false, enabled: true })
    .onConflictDoUpdate({ target: featureFlags.key, set: { enabled: true, defaultEnabled: false, killSwitch: false } });
  await db.insert(labDefinitions).values({ key: LAB_KEY, name: "DMs without threads", description: "Agents answer on the DM's main timeline.", state: "open" }).onConflictDoNothing();
  await db.insert(serverLabAccess).values({ serverId, enabled: true, version: 1, updatedByActorType: "human", updatedByActorId: ownerId });
  await db.insert(serverLabEnrollments).values({ serverId, labKey: LAB_KEY, enabled: true, version: 1, updatedByActorType: "human", updatedByActorId: ownerId });
  const [rule] = await db.select({ id: featureFlagRules.id }).from(featureFlagRules)
    .where(and(eq(featureFlagRules.flagKey, DM_MAIN_TIMELINE_LAB_FEATURE_FLAG_KEY), eq(featureFlagRules.stage, "lab"))).limit(1);
  if (!rule) await db.insert(featureFlagRules).values({ id: randomUUID(), flagKey: DM_MAIN_TIMELINE_LAB_FEATURE_FLAG_KEY, stage: "lab", priority: 0, decision: "allow", values: [LAB_KEY] });
}

async function agentSend(baseUrl: string, apiKey: string, target: string, content: string, seenUpToSeq: number) {
  const res = await fetch(`${baseUrl}/internal/agent-api/send`, {
    method: "POST",
    headers: { Authorization: `Bearer ${apiKey}`, "Content-Type": "application/json" },
    body: JSON.stringify({ target, content, seenUpToSeq }),
  });
  return { status: res.status, body: await res.json() as Record<string, unknown> };
}

async function latestSeq(channelId: string) {
  const [row] = await getDb().select({ seq: messages.seq }).from(messages).where(eq(messages.channelId, channelId)).orderBy(desc(messages.seq)).limit(1);
  return row?.seq ?? 0;
}

async function threadUnder(parentMessageId: string) {
  const [row] = await getDb().select({ id: channels.id }).from(channels).where(and(
    eq(channels.parentMessageId, parentMessageId),
    eq(channels.type, "thread"),
    isNull(channels.deletedAt),
  ));
  return row ?? null;
}

test("Lab on for the server: a new thread under the person's DM message is refused with the main-timeline command, and nothing is created", async ({ app }) => {
  const { human, server, agent, key, dm } = await setup("dml-refuse");
  await enableLab(server.id, human.id);
  const root = await createMessage(dm.id, "user", human.id, "two things: the venue, and the budget");

  const refused = await agentSend(app.baseUrl, key, `dm:@${human.name}:${root.id.slice(0, 8)}`, "venue is booked", root.seq);
  assert.equal(refused.status, 403, JSON.stringify(refused.body));
  assert.equal(refused.body.code, "DM_MAIN_TIMELINE_ONLY");
  assert.equal(refused.body.error, REFUSAL_ERROR);
  assert.equal(
    refused.body.suggestedNextAction,
    `Send it to the main timeline instead: raft message send --target dm:@${human.name}. If more than one thing is being discussed, start it with a ">" line quoting the message you answer.`,
  );
  assert.equal(await threadUnder(root.id), null, "the refused send opens no thread");

  // The command it names works.
  const main = await agentSend(app.baseUrl, key, `dm:@${human.name}`, "> the venue\nvenue is booked", root.seq);
  assert.equal(main.status, 200, JSON.stringify(main.body));
  assert.equal(main.body.state, "sent");
  void agent;
});

test("Lab on: the agent's own message, and a thread only the agent wrote in, are refused; a thread the person wrote in takes the reply", async ({ app }) => {
  const { human, server, agent, key, dm } = await setup("dml-threads");
  await enableLab(server.id, human.id);

  const own = await createMessage(dm.id, "agent", agent.id, "here is my plan");
  const ownReply = await agentSend(app.baseUrl, key, `dm:@${human.name}:${own.id.slice(0, 8)}`, "step one done", own.seq);
  assert.equal(ownReply.status, 403, JSON.stringify(ownReply.body));
  assert.equal(ownReply.body.code, "DM_MAIN_TIMELINE_ONLY");

  // A thread from before the Lab, with only the agent's messages in it.
  const agentOnlyRoot = await createMessage(dm.id, "user", human.id, "can you check the logs");
  const agentOnlyThread = await getOrCreateThread(agentOnlyRoot.id, agent.id, "agent");
  const agentOnlyMsg = await createMessage(agentOnlyThread.id, "agent", agent.id, "checking");
  const agentOnly = await agentSend(app.baseUrl, key, `dm:@${human.name}:${agentOnlyRoot.id.slice(0, 8)}`, "logs are clean", agentOnlyMsg.seq);
  assert.equal(agentOnly.status, 403, JSON.stringify(agentOnly.body));
  assert.equal(agentOnly.body.code, "DM_MAIN_TIMELINE_ONLY");

  // A thread the person wrote in.
  const spokenRoot = await createMessage(dm.id, "user", human.id, "the report");
  const spokenThread = await getOrCreateThread(spokenRoot.id, human.id, "user");
  const spoken = await createMessage(spokenThread.id, "user", human.id, "also add the totals");
  const allowed = await agentSend(app.baseUrl, key, `dm:@${human.name}:${spokenRoot.id.slice(0, 8)}`, "totals added", spoken.seq);
  assert.equal(allowed.status, 200, JSON.stringify(allowed.body));
  assert.equal(allowed.body.state, "sent");
});

test("Lab on for the server: a reply in the DM's task conversation is not a thread here", async ({ app }) => {
  const { human, server, key, dm } = await setup("dml-task");
  await enableLab(server.id, human.id);
  const { tasks: [task] } = await taskService.createTasks(dm.id, "user", human.id, [{ title: "book the venue" }]);
  assert.ok(task);

  const reply = await agentSend(app.baseUrl, key, `dm:@${human.name}:#${task.taskNumber}`, "on it", await latestSeq(dm.id));
  assert.equal(reply.status, 200, JSON.stringify(reply.body));
  assert.equal(reply.body.state, "sent");
});

test("flag off: a new thread in the DM is sent as before", async ({ app }) => {
  const { human, key, dm } = await setup("dml-off");
  const root = await createMessage(dm.id, "user", human.id, "the venue");

  const sent = await agentSend(app.baseUrl, key, `dm:@${human.name}:${root.id.slice(0, 8)}`, "venue is booked", root.seq);
  assert.equal(sent.status, 200, JSON.stringify(sent.body));
  assert.equal(sent.body.state, "sent");
  assert.ok(await threadUnder(root.id));
});

function noopIo() {
  const chain = { in: () => chain, to: () => chain, socketsJoin() {}, emit() {} };
  return chain as any;
}

async function deliveredContent(input: { channelId: string; senderId: string; senderName: string; content: string }) {
  const delivered: AgentMessage[] = [];
  const orchestrator = withChannelDelivery({
    deliverMessage: async (_agentId: string, message: AgentMessage) => { delivered.push(message); },
  }) as any;
  await broadcastAndDeliver(noopIo(), orchestrator, { ...input, senderType: "user" });
  await new Promise((resolve) => setImmediate(resolve));
  return delivered.map((message) => message.content);
}

test("delivery: the person's main-timeline DM message carries the Lab's line only while the flag is on; their thread messages don't", async ({ app }) => {
  void app;
  const { human, server, dm } = await setup("dml-deliver");

  const off = await deliveredContent({ channelId: dm.id, senderId: human.id, senderName: human.name, content: "the venue?" });
  assert.deepEqual(off, ["the venue?"], "flag off: delivered as sent");

  await enableLab(server.id, human.id);
  const on = await deliveredContent({ channelId: dm.id, senderId: human.id, senderName: human.name, content: "the venue?" });
  assert.deepEqual(on, [`[${DM_MAIN_TIMELINE_DELIVERY_NOTE}]\nthe venue?`]);

  const root = await createMessage(dm.id, "user", human.id, "the report");
  const thread = await getOrCreateThread(root.id, human.id, "user");
  const inThread = await deliveredContent({ channelId: thread.id, senderId: human.id, senderName: human.name, content: "also the totals" });
  assert.deepEqual(inThread, ["also the totals"], "a thread message is answered in its thread: no line");
});

test("Lab on: a question card's thread, where the answer is a system reply, is not one the person wrote in (intended, Tenny)", async ({ app }) => {
  const { human, server, agent, key, dm } = await setup("dml-card");
  await enableLab(server.id, human.id);
  const card = await createMessage(dm.id, "agent", agent.id, "Which venue? (question card)");
  const thread = await getOrCreateThread(card.id, agent.id, "agent");
  // The answer reaches the card's thread as a system reply, even attributed to the person.
  const answer = await createMessage(thread.id, "user", human.id, "Answered: the hall near the station", "system");

  const followUp = await agentSend(app.baseUrl, key, `dm:@${human.name}:${card.id.slice(0, 8)}`, "booking the hall", answer.seq);
  assert.equal(followUp.status, 403, JSON.stringify(followUp.body));
  assert.equal(followUp.body.code, "DM_MAIN_TIMELINE_ONLY");
  const main = await agentSend(app.baseUrl, key, `dm:@${human.name}`, "> the hall near the station\nbooking it now", answer.seq);
  assert.equal(main.status, 200, JSON.stringify(main.body));
});
