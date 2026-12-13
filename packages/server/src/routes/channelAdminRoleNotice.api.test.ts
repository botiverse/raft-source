// An agent made a channel admin, or removed as one, is told in the channel
// (#wg-ax:#45; services/channelAdminRoleNotice.ts): one system row everyone
// sees, which wakes that agent alone (through its mute), with the commands
// that changed on its live delivery only. Through the web route (a person) and
// the Agent API route (an agent), with system_messages_history_only on and off.
import { createApiTest } from "../test/integration/apiTest";
import { tokenForHuman } from "../test/integration/credentials";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { and, eq } from "drizzle-orm";
import { formatAgentMessageLine, SYSTEM_MESSAGES_HISTORY_ONLY_FEATURE_FLAG_KEY } from "@botiverse/raft-shared";

import { getDb } from "../db/index";
import { featureFlagRules, inboxNotificationFacts, jointChannels, jointChannelServers, messages } from "../db/schema";
import { createAgent } from "../services/agentService";
import { mintAgentCredential } from "../services/agentCredentialService";
import { addMember } from "../services/serverService";
import { addAgent, addHuman, createChannel, setInboxTargetActivityMuteState } from "../services/channelService";
import { fillJointMembersFromChannelHumans } from "../test/jointMemberFill";
import { createServer, headers, seedUser } from "./channels.api.fixtures";

const test = createApiTest();

const PRODUCER = "channel.agent_admin_role";

type Delivery = { agentId: string; content: string; mentioned?: boolean; channelId?: string; systemParts?: unknown };
type DeliveredMessage = { content: string; mentioned?: boolean; channel_id?: string; system_parts?: unknown };

function recordDeliveries(app: { app: { get(key: string): unknown } }): Delivery[] {
  const deliveries: Delivery[] = [];
  const orchestrator = app.app.get("agentOrchestrator") as {
    deliverMessage: (agentId: string, message: DeliveredMessage) => Promise<unknown>;
  };
  orchestrator.deliverMessage = async (agentId, message) => {
    deliveries.push({ agentId, content: message.content, mentioned: message.mentioned, channelId: message.channel_id, systemParts: message.system_parts });
    return { status: "queued", reason: "replayable_inbox" };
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

async function settle() {
  await new Promise((resolve) => setTimeout(resolve, 50));
}

async function seed(label: string, type: "channel" | "private" = "channel") {
  const suffix = randomUUID().slice(0, 6);
  const owner = await seedUser(`car-${label}-${suffix}-owner@slock.test`, `car-${label}-${suffix}-owner`);
  const peer = await seedUser(`car-${label}-${suffix}-peer@slock.test`, `car-${label}-${suffix}-peer`);
  const server = await createServer(`CAR ${label}`, `car-${label}-${suffix}`, owner.id);
  await addMember(server.id, peer.id, "member");
  const channelName = `car-${label}-${suffix}`;
  const channel = await createChannel(server.id, channelName, undefined, type, { type: "user", id: owner.id });
  await addHuman(channel.id, owner.id);
  await addHuman(channel.id, peer.id);
  const subject = await createAgent(server.id, `s-${label.slice(0, 8)}-${suffix}`, { runtime: "codex" });
  await addAgent(channel.id, subject.id);
  const bystander = await createAgent(server.id, `b-${label.slice(0, 8)}-${suffix}`, { runtime: "codex" });
  await addAgent(channel.id, bystander.id);
  return { owner, peer, server, channel, channelName, subject, bystander, token: await tokenForHuman(owner.email) };
}

async function setRoleAsPerson(baseUrl: string, token: string, serverId: string, channelId: string, targetType: "user" | "agent", targetId: string, role: "admin" | "member") {
  const res = await fetch(`${baseUrl}/api/channels/${channelId}/members/${targetType}/${targetId}/role`, {
    method: "PATCH", headers: headers(token, serverId), body: JSON.stringify({ role }),
  });
  const text = await res.text();
  assert.equal(res.status, 200, text);
  return JSON.parse(text) as { changed: boolean };
}

async function setRoleAsAgent(baseUrl: string, actorAgentId: string, body: Record<string, unknown>) {
  const { apiKey } = await mintAgentCredential({
    agentId: actorAgentId, scopes: ["channels"], name: "channel-admin-notice-test", issuedVia: "computer", createdByUserId: null,
  });
  const res = await fetch(`${baseUrl}/internal/agent-api/channels/member-role`, {
    method: "POST",
    headers: { Authorization: `Bearer ${apiKey}`, "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
  const text = await res.text();
  assert.equal(res.status, 200, text);
  return JSON.parse(text) as { changed: boolean };
}

async function noticeRows(channelId: string) {
  return getDb().select().from(messages)
    .where(and(eq(messages.channelId, channelId), eq(messages.systemSubtype, PRODUCER)))
    .orderBy(messages.seq);
}

async function factsFor(messageId: string) {
  return getDb().select({ receiverType: inboxNotificationFacts.receiverType, receiverId: inboxNotificationFacts.receiverId, unreadEligible: inboxNotificationFacts.unreadEligible })
    .from(inboxNotificationFacts).where(eq(inboxNotificationFacts.messageId, messageId));
}

const ALL_COMMANDS = "raft channel update, raft channel archive, raft channel remove-member, raft channel set-role";
const ALL_COMMANDS_AND = "raft channel update, raft channel archive, raft channel remove-member and raft channel set-role";

test("a person makes an agent a channel admin, then removes it: the line for everyone, the hint for the agent alone", async ({ app }) => {
  for (const flagOn of [false, true]) {
    const f = await seed(flagOn ? "person-on" : "person-off");
    if (flagOn) await historyOnlyOn(f.server.id);
    const deliveries = recordDeliveries(app);

    await setRoleAsPerson(app.baseUrl, f.token, f.server.id, f.channel.id, "agent", f.subject.id, "admin");
    await settle();
    const made = `@${f.owner.name} made @${f.subject.name} a channel admin of #${f.channelName}.`;
    const [madeRow] = await noticeRows(f.channel.id);
    assert.equal(madeRow?.content, made, "the line everyone sees has no command hint");
    assert.equal(madeRow?.countsUnread, !flagOn, "history-only where the flag is on");
    assert.equal(madeRow?.causalActorType, "user");
    assert.equal(madeRow?.causalActorId, f.owner.id);

    const told = deliveries.filter((d) => d.content.startsWith(made));
    assert.deepEqual(told.map((d) => d.agentId), [f.subject.id], "only the agent whose role changed; not the bystander agent");
    assert.equal(told[0]!.content, `${made}\nYou can now manage #${f.channelName}: ${ALL_COMMANDS}. This applies now. Check with: raft channel members "#${f.channelName}"`);
    assert.equal(told[0]!.mentioned, true);
    // Regression guard (row 1): the hint is Raft's own line (a text built of its words, the channel's name as a token and the
    // command names), so the agent is sent the row's content as one segment of Raft's and the hint as a flagged line.
    // The row itself stores nothing: the hint is not on it.
    assert.equal(madeRow?.systemParts, null);
    assert.deepEqual(told[0]!.systemParts, [
      { kind: "raft", text: made },
      { kind: "raft", line: true, text: `\nYou can now manage #${f.channelName}: ${ALL_COMMANDS}. This applies now. Check with: raft channel members "#${f.channelName}"` },
    ]);
    assert.equal(formatAgentMessageLine({ channel_type: "channel", channel_name: f.channelName, message_id: madeRow!.id, timestamp: "2026-12-04T10:00:00.000Z", sender_type: "system", sender_name: "system", content: told[0]!.content, system_parts: told[0]!.systemParts }, "cli", { frames: true }).split("\n")[1],
      `  ↳ You can now manage #${f.channelName}: ${ALL_COMMANDS}. This applies now. Check with: raft channel members "#${f.channelName}"`);

    const facts = await factsFor(madeRow!.id);
    const subjectFact = facts.find((fact) => fact.receiverType === "agent" && fact.receiverId === f.subject.id);
    assert.equal(subjectFact?.unreadEligible, true, "unread for the agent");
    const unreadHumans = facts.filter((fact) => fact.receiverType === "user" && fact.unreadEligible).map((fact) => fact.receiverId);
    // Flag off: born-read for the actor, unread for the other people (as the agent-added line).
    // Flag on: history only for people.
    assert.deepEqual(unreadHumans, flagOn ? [] : [f.peer.id]);
    assert.equal(facts.find((fact) => fact.receiverType === "user" && fact.receiverId === f.owner.id)?.unreadEligible ?? false, false, "born-read for the actor");

    await setRoleAsPerson(app.baseUrl, f.token, f.server.id, f.channel.id, "agent", f.subject.id, "member");
    await settle();
    const removed = `@${f.owner.name} removed @${f.subject.name} as a channel admin of #${f.channelName}.`;
    const rows = await noticeRows(f.channel.id);
    assert.equal(rows.length, 2);
    assert.equal(rows[1]!.content, removed);
    const toldRemoved = deliveries.filter((d) => d.content.startsWith(removed));
    assert.deepEqual(toldRemoved.map((d) => d.agentId), [f.subject.id]);
    assert.equal(toldRemoved[0]!.content, `${removed}\nIn #${f.channelName}, ${ALL_COMMANDS_AND} now refuse you. This applies now. Check with: raft channel members "#${f.channelName}"`);
    assert.deepEqual(toldRemoved[0]!.systemParts, [
      { kind: "raft", text: removed },
      { kind: "raft", line: true, text: `\nIn #${f.channelName}, ${ALL_COMMANDS_AND} now refuse you. This applies now. Check with: raft channel members "#${f.channelName}"` },
    ]);
  }
});

test("an agent made a channel admin by another agent: the actor is named, it is born-read for it, and only the subject is woken", async ({ app }) => {
  const f = await seed("agent-actor", "private");
  const actor = await createAgent(f.server.id, `car-actor-${randomUUID().slice(0, 6)}`, { runtime: "codex" });
  await addAgent(f.channel.id, actor.id, { role: "admin" });
  const deliveries = recordDeliveries(app);

  const res = await setRoleAsAgent(app.baseUrl, actor.id, { target: `#${f.channelName}`, agent: `@${f.subject.name}`, role: "admin" });
  assert.equal(res.changed, true);
  await settle();

  const made = `@${actor.name} made @${f.subject.name} a channel admin of #${f.channelName}.`;
  const [row] = await noticeRows(f.channel.id);
  assert.equal(row?.content, made);
  assert.equal(row?.causalActorType, "agent");
  assert.equal(row?.causalActorId, actor.id);
  assert.deepEqual(deliveries.filter((d) => d.content.startsWith(made)).map((d) => d.agentId), [f.subject.id]);
  const facts = await factsFor(row!.id);
  assert.equal(facts.find((fact) => fact.receiverType === "agent" && fact.receiverId === actor.id)?.unreadEligible ?? false, false, "born-read for the acting agent");

  // A no-op (already admin) posts nothing.
  const again = await setRoleAsAgent(app.baseUrl, actor.id, { target: `#${f.channelName}`, agent: f.subject.name, role: "admin" });
  assert.equal(again.changed, false);
  await settle();
  assert.equal((await noticeRows(f.channel.id)).length, 1, "no notice for a role that did not change");
});

test("a person's channel role change posts no notice", async ({ app }) => {
  const f = await seed("human-target");
  const deliveries = recordDeliveries(app);
  await setRoleAsPerson(app.baseUrl, f.token, f.server.id, f.channel.id, "user", f.peer.id, "admin");
  await settle();
  assert.equal((await noticeRows(f.channel.id)).length, 0);
  assert.equal(deliveries.length, 0);
});

test("the notice reaches the agent through its own mute on the channel", async ({ app }) => {
  const f = await seed("muted");
  await setInboxTargetActivityMuteState({
    receiverType: "agent", receiverId: f.subject.id, serverId: f.server.id, sourceChannelId: f.channel.id, activityMuted: true,
  });
  const deliveries = recordDeliveries(app);
  await setRoleAsPerson(app.baseUrl, f.token, f.server.id, f.channel.id, "agent", f.subject.id, "admin");
  await settle();
  const made = `@${f.owner.name} made @${f.subject.name} a channel admin of #${f.channelName}.`;
  assert.deepEqual(deliveries.filter((d) => d.content.startsWith(made)).map((d) => d.agentId), [f.subject.id]);
});

test("a joint channel: the host's appointed admin agent is told without set-role, on its own copy only", async ({ app }) => {
  const db = getDb();
  const suffix = randomUUID().slice(0, 6);
  const hostOwner = await seedUser(`car-joint-${suffix}-host@slock.test`, `car-joint-${suffix}-host`);
  const peerOwner = await seedUser(`car-joint-${suffix}-peer@slock.test`, `car-joint-${suffix}-peer`);
  const hostServer = await createServer(`car joint host ${suffix}`, `car-joint-host-${suffix}`, hostOwner.id);
  const peerServer = await createServer(`car joint peer ${suffix}`, `car-joint-peer-${suffix}`, peerOwner.id);
  const canonical = await createChannel(hostServer.id, `car-joint-${suffix}-storage`);
  const channelName = `car-joint-${suffix}-room`;
  const hostProjection = await createChannel(hostServer.id, channelName, undefined, "joint");
  const peerProjection = await createChannel(peerServer.id, channelName, undefined, "joint");
  await addHuman(hostProjection.id, hostOwner.id);
  await addHuman(peerProjection.id, peerOwner.id);
  const [joint] = await db.insert(jointChannels).values({
    canonicalChannelId: canonical.id, createdByServerId: hostServer.id, createdByUserId: hostOwner.id,
  }).returning();
  await db.insert(jointChannelServers).values([
    { jointChannelId: joint!.id, serverId: hostServer.id, localChannelId: hostProjection.id, role: "host", joinedByUserId: hostOwner.id },
    { jointChannelId: joint!.id, serverId: peerServer.id, localChannelId: peerProjection.id, role: "participant", joinedByUserId: peerOwner.id },
  ]);
  await fillJointMembersFromChannelHumans();
  const subject = await createAgent(hostServer.id, `s-joint-${suffix}`, { runtime: "codex" });
  await addAgent(hostProjection.id, subject.id);
  const peerAgent = await createAgent(peerServer.id, `p-joint-${suffix}`, { runtime: "codex" });
  await addAgent(peerProjection.id, peerAgent.id);
  const deliveries = recordDeliveries(app);

  await setRoleAsPerson(app.baseUrl, await tokenForHuman(hostOwner.email), hostServer.id, hostProjection.id, "agent", subject.id, "admin");
  await settle();
  const made = `@${hostOwner.name} made @${subject.name} a channel admin of #${channelName}.`;
  const told = deliveries.filter((d) => d.content.startsWith(made));
  assert.deepEqual(told.map((d) => [d.agentId, d.channelId]), [[subject.id, hostProjection.id]], "the subject, on the host's copy; no agent of the peer server");
  assert.equal(told[0]!.content, `${made}\nYou can now manage #${channelName}: raft channel update, raft channel archive, raft channel remove-member. This applies now. Check with: raft channel members "#${channelName}"`);
  const [row] = await db.select().from(messages).where(and(eq(messages.channelId, canonical.id), eq(messages.systemSubtype, PRODUCER)));
  assert.equal(row?.content, made, "stored once, in the joint's canonical storage");
});
