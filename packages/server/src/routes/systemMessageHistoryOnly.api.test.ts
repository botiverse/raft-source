// Notifications noise cut, step 1a, through the membership routes, with
// system_messages_history_only on for the server (and, for a control, off):
// the subject agent is the only agent woken, on add and on every removal route.
// A removed agent that isn't running has its notice kept for its next start
// (services/removedAgentNotice.ts).
import { createApiTest } from "../test/integration/apiTest";
import { tokenForHuman } from "../test/integration/credentials";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { and, eq } from "drizzle-orm";
import { SYSTEM_MESSAGES_HISTORY_ONLY_FEATURE_FLAG_KEY } from "@botiverse/raft-shared";

import { getDb } from "../db/index";
import { agents, featureFlagRules, inboxNotificationFacts, machines, messages, serverAgentMembers, thirdPartyAgentEvents } from "../db/schema";
import { createAgent } from "../services/agentService";
import { addAgent, addHuman, createChannel, isChannelAgent } from "../services/channelService";
import { deliverJointDepartureNotice, MEMBERSHIP_SYSTEM_APP, REMOVAL_NOTICE_DONT_REJOIN } from "../services/removedAgentNotice";
import { redeliverPendingThirdPartyAgentEvents } from "../services/thirdPartyAgentEventRedelivery";
import { removeChannelMemberForAgent } from "./agentChannelMembers";
import { createServer, headers, seedUser } from "./channels.api.fixtures";

const test = createApiTest();

type Delivery = { agentId: string; content: string; seq?: number; afterPurge: boolean; systemApp?: string; channelId?: string };
type DeliveredMessage = { content: string; seq?: number; channel_id?: string; third_party_event?: { system_app?: string } };

/** `notRunning`: these agents' deliveries are dropped, as for an agent that isn't running. */
function recordDeliveries(app: { app: { get(key: string): unknown } }, notRunning: readonly string[] = []): Delivery[] {
  const deliveries: Delivery[] = [];
  let purged = false;
  const orchestrator = app.app.get("agentOrchestrator") as {
    deliverMessage: (agentId: string, message: DeliveredMessage) => Promise<unknown>;
    purgeAgentInboxForChannelTree?: (...args: unknown[]) => Promise<unknown>;
  };
  orchestrator.deliverMessage = async (agentId, message) => {
    deliveries.push({
      agentId, content: message.content, seq: message.seq, afterPurge: purged,
      systemApp: message.third_party_event?.system_app, channelId: message.channel_id,
    });
    return notRunning.includes(agentId) ? { status: "dropped", reason: "wake_suppressed" } : { status: "queued" };
  };
  // A removal off a public channel purges the removed agent's inbox for the channel tree.
  orchestrator.purgeAgentInboxForChannelTree = async () => {
    purged = true;
    return { localRemovedCount: 0, machineSent: false };
  };
  return deliveries;
}

async function historyOnlyOn(serverId: string) {
  await getDb().insert(featureFlagRules).values({
    flagKey: SYSTEM_MESSAGES_HISTORY_ONLY_FEATURE_FLAG_KEY,
    stage: "server",
    priority: 0,
    decision: "allow",
    values: [serverId],
  });
}

async function seed(label: string, type: "channel" | "private" = "channel") {
  const owner = await seedUser(`ho-${label}-owner@slock.test`, `ho-${label}-owner`);
  const server = await createServer(`HO ${label}`, `ho-${label}`, owner.id);
  const channel = await createChannel(server.id, `ho-${label}`, undefined, type);
  await addHuman(channel.id, owner.id);
  const bystander = await createAgent(server.id, `ho-${label}-bystander`, { runtime: "codex" });
  await addAgent(channel.id, bystander.id);
  const subject = await createAgent(server.id, `ho-${label}-subject`, { runtime: "codex" });
  return { owner, server, channel, bystander, subject, token: await tokenForHuman(owner.email) };
}

async function settle() {
  await new Promise((resolve) => setTimeout(resolve, 50));
}

async function systemRow(channelId: string, content: string) {
  const [row] = await getDb().select().from(messages)
    .where(and(eq(messages.channelId, channelId), eq(messages.content, content)));
  assert.ok(row, `system row "${content}"`);
  return row;
}

test("POST /:id/members with an agent, flag on: only the added agent is woken", async ({ app }) => {
  const f = await seed("add");
  await historyOnlyOn(f.server.id);
  const deliveries = recordDeliveries(app);

  const res = await fetch(`${app.baseUrl}/api/channels/${f.channel.id}/members`, {
    method: "POST", headers: headers(f.token, f.server.id), body: JSON.stringify({ agentId: f.subject.id }),
  });
  assert.equal(res.status, 200);
  await settle();

  const content = `@${f.subject.name} was added to this channel.`;
  const row = await systemRow(f.channel.id, content);
  assert.equal(row.countsUnread, false);
  assert.deepEqual(deliveries.filter((d) => d.content === content).map((d) => d.agentId), [f.subject.id]);
  const facts = await getDb().select().from(inboxNotificationFacts).where(eq(inboxNotificationFacts.messageId, row.id));
  assert.deepEqual(facts.map((fact) => fact.receiverId), [f.subject.id]);
});

test("DELETE an agent from a private channel (human route), flag on: the removed agent alone is told", async ({ app }) => {
  const f = await seed("rm-human", "private");
  await addAgent(f.channel.id, f.subject.id);
  await historyOnlyOn(f.server.id);
  const deliveries = recordDeliveries(app);

  const res = await fetch(`${app.baseUrl}/api/channels/${f.channel.id}/members/agent/${f.subject.id}`, {
    method: "DELETE", headers: headers(f.token, f.server.id),
  });
  assert.equal(res.status, 200, await res.text());
  await settle();

  const content = `@${f.subject.name} was removed from this channel.`;
  assert.equal((await systemRow(f.channel.id, content)).countsUnread, false);
  const told = deliveries.filter((d) => d.content.startsWith(content));
  assert.deepEqual(told.map((d) => d.agentId), [f.subject.id], "only the removed agent");
  assert.equal(told[0]!.content, `${content} ${REMOVAL_NOTICE_DONT_REJOIN}`, "the live notice ends with the don't-rejoin line");
  assert.equal(told[0]!.afterPurge, true, "after its inbox purge, so the purge does not drop it");
  assert.equal(told[0]!.seq, undefined, "an intrinsic personal notice, not a replayable channel message");
});

test("an agent removes an agent (agent route), flag on: the removed agent is told after its removal; flag off as before", async ({ app }) => {
  for (const flagOn of [true, false]) {
    const f = await seed(flagOn ? "rm-agent-on" : "rm-agent-off");
    await addAgent(f.channel.id, f.subject.id);
    const admin = await createAgent(f.server.id, `ho-${flagOn ? "on" : "off"}-admin`, { runtime: "codex" });
    await getDb().update(serverAgentMembers).set({ role: "admin" })
      .where(and(eq(serverAgentMembers.serverId, f.server.id), eq(serverAgentMembers.agentId, admin.id)));
    if (flagOn) await historyOnlyOn(f.server.id);
    const deliveries = recordDeliveries(app);

    const removed = await removeChannelMemberForAgent({
      actor: { id: admin.id, name: admin.name, serverId: f.server.id },
      serverId: f.server.id,
      channelId: f.channel.id,
      body: { agentId: f.subject.id },
      io: app.app.get("io") as never,
      agentOrchestrator: app.app.get("agentOrchestrator") as never,
    });
    assert.equal(removed.status, 200);
    await settle();

    const content = `@${f.subject.name} was removed from this channel.`;
    assert.equal((await systemRow(f.channel.id, content)).countsUnread, !flagOn);
    const told = deliveries.filter((d) => d.content.startsWith(content)).map((d) => d.agentId).sort();
    // Flag off: posted after the removal, the notice reaches the remaining agents, as today.
    assert.deepEqual(told, flagOn ? [f.subject.id] : [f.bystander.id], flagOn ? "flag on" : "flag off");
  }
});

/** A Computer recent enough for inbox items, hosting `agentId`. */
async function onComputer(serverId: string, ownerId: string, agentId: string, computerVersion = "1.39.0") {
  const [machine] = await getDb().insert(machines).values({
    serverId, userId: ownerId, name: `m-${randomUUID().slice(0, 8)}`, apiKeyHash: randomUUID(), computerVersion,
  }).returning();
  await getDb().update(agents).set({ machineId: machine!.id }).where(eq(agents.id, agentId));
}

async function keptNotices(agentId: string) {
  return getDb().select().from(thirdPartyAgentEvents)
    .where(and(eq(thirdPartyAgentEvents.agentId, agentId), eq(thirdPartyAgentEvents.systemApp, MEMBERSHIP_SYSTEM_APP)));
}

test("DELETE an agent that isn't running from a private channel, flag on: its notice is kept past the purge and arrives once on its next start", async ({ app }) => {
  const f = await seed("rm-stopped", "private");
  await addAgent(f.channel.id, f.subject.id);
  await onComputer(f.server.id, f.owner.id, f.subject.id);
  await historyOnlyOn(f.server.id);
  const deliveries = recordDeliveries(app, [f.subject.id]);

  const res = await fetch(`${app.baseUrl}/api/channels/${f.channel.id}/members/agent/${f.subject.id}`, {
    method: "DELETE", headers: headers(f.token, f.server.id),
  });
  assert.equal(res.status, 200, await res.text());
  await settle();

  const content = `@${f.subject.name} was removed from this channel.`;
  const notice = await systemRow(f.channel.id, content);
  const [kept, ...more] = await keptNotices(f.subject.id);
  assert.ok(kept, "kept as a personal item");
  assert.equal(more.length, 0, "one item");
  assert.equal(kept.summary, `#${f.channel.name}: you were removed from this channel. ${REMOVAL_NOTICE_DONT_REJOIN}`);
  assert.equal(kept.objectRef, `removed:${notice.id}`);
  assert.equal(kept.relatedChannelId, null, "no link to a channel it can no longer read");
  assert.equal(kept.status, "queued", "its dropped push released the claim");
  assert.ok(kept.updatedAt > kept.createdAt, "claimed once: the next-start pass takes it");
  assert.equal(await isChannelAgent(f.channel.id, f.subject.id), false, "still removed: no access back");
  const pushes = deliveries.filter((d) => d.agentId === f.subject.id && d.systemApp === MEMBERSHIP_SYSTEM_APP);
  assert.equal(pushes.length, 1);
  assert.equal(pushes[0]!.afterPurge, true, "written after the purge");
  assert.equal(pushes[0]!.channelId, `third-party-agent-events:${f.subject.id}`, "the agent's own target, not the channel the purge clears");

  // Its next runtime start: sent once.
  const sent: string[] = [];
  const deliverer = { deliverMessage: async (_agentId: string, message: { content: string }) => { sent.push(message.content); return { status: "queued" as const, reason: "direct_dispatch" as const }; } };
  const first = await redeliverPendingThirdPartyAgentEvents({ trigger: "runtime_ready", agentIds: [f.subject.id], deliverer, env: {} });
  assert.equal(first.redelivered, 1);
  assert.ok(sent[0]!.startsWith("You weren't running when this happened, so it was kept for you (created at "), sent[0]);
  assert.ok(sent[0]!.includes(kept.summary), sent[0]);
  const second = await redeliverPendingThirdPartyAgentEvents({ trigger: "runtime_ready", agentIds: [f.subject.id], deliverer, env: {} });
  assert.equal(second.redelivered, 0, "not again on a later start");
});

test("DELETE a running agent, flag on: told once, live, and nothing is kept", async ({ app }) => {
  const f = await seed("rm-running", "private");
  await addAgent(f.channel.id, f.subject.id);
  await onComputer(f.server.id, f.owner.id, f.subject.id);
  await historyOnlyOn(f.server.id);
  const deliveries = recordDeliveries(app);

  const res = await fetch(`${app.baseUrl}/api/channels/${f.channel.id}/members/agent/${f.subject.id}`, {
    method: "DELETE", headers: headers(f.token, f.server.id),
  });
  assert.equal(res.status, 200, await res.text());
  await settle();

  const content = `@${f.subject.name} was removed from this channel.`;
  assert.equal(deliveries.filter((d) => d.agentId === f.subject.id).length, 1, "exactly one delivery");
  assert.equal(deliveries.find((d) => d.agentId === f.subject.id)!.content, `${content} ${REMOVAL_NOTICE_DONT_REJOIN}`);
  assert.deepEqual(await keptNotices(f.subject.id), []);
});

test("a stopped agent on a Computer too old for inbox items keeps today's live notice only", async ({ app }) => {
  const f = await seed("rm-old-computer", "private");
  await addAgent(f.channel.id, f.subject.id);
  await onComputer(f.server.id, f.owner.id, f.subject.id, "1.0.60");
  await historyOnlyOn(f.server.id);
  recordDeliveries(app, [f.subject.id]);

  const res = await fetch(`${app.baseUrl}/api/channels/${f.channel.id}/members/agent/${f.subject.id}`, {
    method: "DELETE", headers: headers(f.token, f.server.id),
  });
  assert.equal(res.status, 200, await res.text());
  await settle();
  assert.deepEqual(await keptNotices(f.subject.id), []);
});

test("an agent removed by an agent while stopped, flag off: nothing kept, as before", async ({ app }) => {
  const f = await seed("rm-off-stop");
  await addAgent(f.channel.id, f.subject.id);
  await onComputer(f.server.id, f.owner.id, f.subject.id);
  const admin = await createAgent(f.server.id, "ho-off-stop-admin", { runtime: "codex" });
  await getDb().update(serverAgentMembers).set({ role: "admin" })
    .where(and(eq(serverAgentMembers.serverId, f.server.id), eq(serverAgentMembers.agentId, admin.id)));
  recordDeliveries(app, [f.subject.id]);

  const removed = await removeChannelMemberForAgent({
    actor: { id: admin.id, name: admin.name, serverId: f.server.id },
    serverId: f.server.id,
    channelId: f.channel.id,
    body: { agentId: f.subject.id },
    io: app.app.get("io") as never,
    agentOrchestrator: app.app.get("agentOrchestrator") as never,
  });
  assert.equal(removed.status, 200);
  await settle();
  assert.deepEqual(await keptNotices(f.subject.id), []);
});

test("a joint departure's removed agent: kept when it isn't running (once per departure), told live once when it is", async ({ app }) => {
  const f = await seed("joint-departure");
  await onComputer(f.server.id, f.owner.id, f.subject.id);
  await onComputer(f.server.id, f.owner.id, f.bystander.id);
  const orchestrator = app.app.get("agentOrchestrator") as never;
  const deliveries = recordDeliveries(app, [f.subject.id]);
  const departureId = randomUUID();
  const content = "Your server left the joint channel #shared.";
  const own = { id: f.channel.id, name: "all", type: "channel" as const };

  assert.equal(await deliverJointDepartureNotice(orchestrator, { serverId: f.server.id, agentId: f.subject.id, departureId, channel: own, content }), "kept");
  assert.equal(await deliverJointDepartureNotice(orchestrator, { serverId: f.server.id, agentId: f.subject.id, departureId, channel: own, content }), "kept");
  const kept = await keptNotices(f.subject.id);
  assert.equal(kept.length, 1, "one item per departure");
  assert.equal(kept[0]!.objectRef, `joint-departure:${departureId}`);
  assert.equal(kept[0]!.summary, `#all: ${content}`);

  assert.equal(await deliverJointDepartureNotice(orchestrator, { serverId: f.server.id, agentId: f.bystander.id, departureId, channel: own, content }), "delivered");
  assert.equal(deliveries.filter((d) => d.agentId === f.bystander.id).length, 1);
  assert.deepEqual(await keptNotices(f.bystander.id), []);
});
