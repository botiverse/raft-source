/**
 * Add from a mention in a joint channel (private_mention_add_v0, #triage:#626
 * PR 2; design approved by Tenny). Two servers A (host) and B share a joint
 * channel. A sender on A who may add members resolves A's people and agents
 * outside the joint (Add only, never notified); no person of B outside the
 * joint is ever a candidate; everyone else is unchanged. Add writes A's copy,
 * the admission (admitted_by the sender) and the notice in canonical
 * storage. Nothing reaches the outsider before the add, on either server.
 */
import { dbTest as test } from "../test/integration/dbTest";
import assert from "node:assert/strict";
import { and, eq, isNotNull } from "drizzle-orm";
import { PRIVATE_MENTION_ADD_FEATURE_FLAG_KEY } from "@botiverse/raft-shared";
import {
  agents,
  channelAgents,
  channelHumans,
  featureFlags,
  inboxNotificationFacts,
  jointChannelAdmissions,
  messageMentions,
  messages,
  notificationOutbox,
  serverMembers,
  servers,
} from "../db/schema";
import type { Database } from "../db";
import {
  broadcastAndDeliver,
  drainSenderReadReceiptsForTests,
  getSenderPendingMentionActions,
  getSenderUnresolvedMentionHandles,
  __resetMessageServiceDepsForTests,
  __setMessageServiceDepsForTests,
} from "./messageService";
import { executeMentionActionId } from "./mentionActionService";
import { getActiveJointChannelProjectionsByLocalChannel, getChannelMembers, getInboxItems, getOrCreateThreadForChannel } from "./channelService";
import { withChannelDelivery } from "../test/orchestratorStub";
import { connected } from "../test/jointHumanMembershipScenarios";
import { actorHasChannelCapability } from "../lib/channelActorPermissions";
import type { createSeed } from "../test/integration/seed";

afterEach(async () => {
  __resetMessageServiceDepsForTests();
  await drainSenderReadReceiptsForTests();
});

function createIo() {
  return {
    to() {
      return { emit() {} };
    },
    in() {
      return { in() { return { socketsJoin() {} }; }, socketsJoin() {} };
    },
  } as any;
}

async function setFlag(db: Database, on: boolean) {
  const [existing] = await db.select({ key: featureFlags.key }).from(featureFlags).where(eq(featureFlags.key, PRIVATE_MENTION_ADD_FEATURE_FLAG_KEY));
  if (existing) await db.update(featureFlags).set({ defaultEnabled: on }).where(eq(featureFlags.key, PRIVATE_MENTION_ADD_FEATURE_FLAG_KEY));
  else await db.insert(featureFlags).values({ key: PRIVATE_MENTION_ADD_FEATURE_FLAG_KEY, randomizationUnit: "server", salt: "t626j", defaultEnabled: on });
}

/**
 * The joint of `connected` (owner and peer, both members of A and B), plus:
 * `outsider`, a member of A and B in no channel of the joint; `onlyB`, a
 * member of B alone; `agentA` and `agentB`, agents of A and of B outside it.
 */
async function seedJoint(db: Database, seeds: ReturnType<typeof createSeed>) {
  const x = await connected({ db, seed: seeds });
  const outsider = await seeds.human();
  const onlyB = await seeds.human();
  await db.insert(serverMembers).values([
    { serverId: x.a.id, userId: outsider.id, role: "member" },
    { serverId: x.b.id, userId: outsider.id, role: "member" },
    { serverId: x.b.id, userId: onlyB.id, role: "member" },
  ]);
  const agent = async (serverId: string, name: string) => (await db.insert(agents).values({
    serverId, name, status: "active", model: "sonnet", runtime: "claude", executionMode: "byoc",
  }).returning())[0]!;
  const agentA = await agent(x.a.id, `agent-a-${outsider.id.slice(0, 6)}`);
  const agentB = await agent(x.b.id, `agent-b-${outsider.id.slice(0, 6)}`);
  const roster = await getChannelMembers(x.joint.channel.id);
  assert.ok(roster.humans.some((human) => human.id === x.owner.id), "the owner is in the joint");
  return { ...x, db, outsider, onlyB, agentA, agentB, hostCopyId: x.joint.channel.id, peerCopyId: x.target.id };
}

type Joint = Awaited<ReturnType<typeof seedJoint>>;

async function send(j: Joint, channelId: string, sender: { id: string; name: string }, content: string, orchestrator?: unknown) {
  const sent = await broadcastAndDeliver(createIo(), (orchestrator ?? withChannelDelivery({ deliverMessage: async () => undefined })) as any, {
    channelId,
    senderType: "user",
    senderId: sender.id,
    senderName: sender.name,
    content,
  });
  const rows = await j.db.select().from(messageMentions).where(eq(messageMentions.messageId, sent.id));
  const pending = getSenderPendingMentionActions(sent);
  return {
    sent,
    rows,
    pending,
    snapshot: {
      rows: rows.map((row) => ({ type: row.targetType, id: row.targetId, notifiable: row.notifiableAtSend })).sort((a, b) => a.id.localeCompare(b.id)),
      pending: pending.map(({ resolutionId: _r, messageId: _m, expiresAt: _e, ...rest }) => rest),
      unresolved: getSenderUnresolvedMentionHandles(sent),
    },
  };
}

function everyone(j: Joint) {
  return `hey @${j.peer.name} @${j.outsider.name} @${j.onlyB.name} @${j.agentA.name} @${j.agentB.name}`;
}

test("joint: flag on, a sender who may add resolves only their own server's outsiders, Add only", async ({ db, seed: seeds }) => {
  const j = await seedJoint(db, seeds);
  await setFlag(db, true);
  const result = await send(j, j.hostCopyId, j.owner, everyone(j));
  const outsiders = result.rows.filter((row) => !row.notifiableAtSend).map((row) => row.targetId).sort();
  assert.deepEqual(outsiders, [j.outsider.id, j.agentA.id].sort(), "A's outsider and A's agent; never B's");
  assert.ok(!result.rows.some((row) => row.targetId === j.onlyB.id || row.targetId === j.agentB.id));
  assert.ok(result.rows.some((row) => row.targetId === j.peer.id && row.notifiableAtSend), "a joint member resolves as before");
  for (const action of result.pending) assert.deepEqual(action.availableActions, ["add"]);
  assert.equal(result.pending.length, 2);

  // Tenny (design review): the outsider's row is this server's, on this server's copy, never in canonical storage.
  for (const row of result.rows.filter((r) => !r.notifiableAtSend)) {
    assert.equal(row.serverId, j.a.id);
    assert.equal(row.channelId, j.hostCopyId);
  }
  // What anyone else reading the message gets: the mention facts name members only.
  const mentioned = (result.sent as { mentions?: { id: string }[] }).mentions ?? [];
  assert.ok(!mentioned.some((mention) => mention.id === j.outsider.id || mention.id === j.agentA.id));

  // From B's copy, the same sender's outsiders are B's.
  const fromB = await send(j, j.peerCopyId, j.owner, everyone(j));
  const outsidersB = fromB.rows.filter((row) => !row.notifiableAtSend).map((row) => row.targetId).sort();
  assert.deepEqual(outsidersB, [j.outsider.id, j.onlyB.id, j.agentB.id].sort());
});

test("joint: flag off, or a sender who may not add, gets exactly today's result", async ({ db, seed: seeds }) => {
  const j = await seedJoint(db, seeds);
  for (const hidden of [false, true]) {
    await db.update(servers).set({ hideHumansFromMembers: hidden }).where(eq(servers.id, j.a.id));
    await setFlag(db, false);
    const off = await send(j, j.hostCopyId, j.owner, everyone(j));
    assert.equal(off.pending.length, 0);
    assert.ok(off.rows.every((row) => row.notifiableAtSend), "flag off: members only");

    // The peer may add (a joint member); without the capability it is today's result.
    __setMessageServiceDepsForTests({
      actorHasChannelCapability: async (serverId, channelId, actorType, actorId, capability, executor) => (
        actorId === j.peer.id && capability === "addChannelMembers"
          ? false
          : actorHasChannelCapability(serverId, channelId, actorType, actorId, capability, executor)
      ),
    });
    await setFlag(db, false);
    const peerOff = await send(j, j.hostCopyId, j.peer, everyone(j));
    await setFlag(db, true);
    const peerOn = await send(j, j.hostCopyId, j.peer, everyone(j));
    assert.deepEqual(peerOn.snapshot, peerOff.snapshot, `hidden=${hidden}: no capability, no change`);
    __resetMessageServiceDepsForTests();
  }
});

test("joint: the hidden directory of the sender's server still filters its outsiders", async ({ db, seed: seeds }) => {
  const j = await seedJoint(db, seeds);
  await setFlag(db, true);
  await db.update(servers).set({ hideHumansFromMembers: true }).where(eq(servers.id, j.a.id));
  // The peer is a plain member of A: the outsider shares no channel with them.
  const hidden = await send(j, j.hostCopyId, j.peer, everyone(j));
  assert.ok(!hidden.rows.some((row) => row.targetId === j.outsider.id), "hidden: unresolved, no existence oracle");
  // Agents are not in the human directory: A's outside agent still resolves, Add only.
  assert.ok(hidden.rows.some((row) => row.targetId === j.agentA.id && !row.notifiableAtSend));
  await db.update(servers).set({ hideHumansFromMembers: false }).where(eq(servers.id, j.a.id));
  const open = await send(j, j.hostCopyId, j.peer, everyone(j));
  assert.ok(open.rows.some((row) => row.targetId === j.outsider.id && !row.notifiableAtSend));
});

test("joint: nothing reaches the outsider, person or agent, on either server before the add", async ({ db, seed: seeds }) => {
  const j = await seedJoint(db, seeds);
  await setFlag(db, true);
  const delivered: string[] = [];
  const orchestrator = withChannelDelivery({
    deliverMessage: async (agentId: string) => { delivered.push(agentId); return undefined; },
  });
  const result = await send(j, j.hostCopyId, j.owner, `hey @${j.peer.name} @${j.outsider.name} @${j.agentA.name}`, orchestrator);
  assert.equal(result.pending.length, 2);
  await drainSenderReadReceiptsForTests();

  // Control: the mentioned joint member is reached.
  assert.ok((await db.select().from(inboxNotificationFacts).where(eq(inboxNotificationFacts.receiverId, j.peer.id))).length > 0);

  assert.deepEqual(await db.select().from(inboxNotificationFacts).where(eq(inboxNotificationFacts.receiverId, j.outsider.id)), []);
  assert.deepEqual(await db.select().from(inboxNotificationFacts).where(eq(inboxNotificationFacts.receiverId, j.agentA.id)), []);
  assert.ok(!delivered.includes(j.agentA.id), "the outside agent is never delivered to");
  assert.deepEqual(await db.select().from(notificationOutbox).where(eq(notificationOutbox.receiverId, j.outsider.id)), []);
  for (const serverId of [j.a.id, j.b.id]) {
    for (const filter of [undefined, "mentions"] as const) {
      const inbox = await getInboxItems(serverId, j.outsider.id, filter ? { filter } : {});
      assert.equal(inbox.items.length, 0, `server ${serverId === j.a.id ? "A" : "B"} (${filter ?? "all"})`);
      assert.equal(inbox.totalUnreadCount, 0);
    }
  }
});

test("joint: Add joins this server's copy, records the admission, and stores the notice canonically", async ({ db, seed: seeds }) => {
  const j = await seedJoint(db, seeds);
  await setFlag(db, true);
  const result = await send(j, j.hostCopyId, j.owner, `hey @${j.outsider.name} @${j.agentA.name}`);
  const person = result.pending.find((action) => action.targetType === "user")!;
  const agent = result.pending.find((action) => action.targetType === "agent")!;

  const notify = await executeMentionActionId(person.resolutionId, j.a.id, "user", j.owner.id, "notify");
  assert.equal(notify.status, "no_permission");

  const notices: string[] = [];
  const added = await executeMentionActionId(person.resolutionId, j.a.id, "user", j.owner.id, "add", {
    onMembershipNotice: (notice) => notices.push(notice.message.channelId),
  });
  assert.equal(added.status, "delivered");
  const [member] = await db.select().from(channelHumans)
    .where(and(eq(channelHumans.channelId, j.hostCopyId), eq(channelHumans.userId, j.outsider.id)));
  assert.ok(member, "joined A's copy");
  const roster = await getChannelMembers(j.peerCopyId);
  assert.ok(roster.humans.some((human) => human.id === j.outsider.id), "B's copy shows them too");
  const [admission] = await db.select().from(jointChannelAdmissions)
    .where(and(eq(jointChannelAdmissions.userId, j.outsider.id), eq(jointChannelAdmissions.serverId, j.a.id)));
  assert.equal(admission?.admittedBy, j.owner.id);

  const [projection] = await getActiveJointChannelProjectionsByLocalChannel(j.hostCopyId);
  const canonicalId = projection!.canonicalChannelId;
  assert.deepEqual(notices, [canonicalId], "the notice is stored in canonical storage");
  const canonicalNotices = await db.select({ content: messages.content }).from(messages)
    .where(and(eq(messages.channelId, canonicalId), isNotNull(messages.systemSubtype)));
  assert.ok(canonicalNotices.some((row) => row.content === `@${j.outsider.name} was added to this channel.`));
  const localNotices = await db.select().from(messages)
    .where(and(eq(messages.channelId, j.hostCopyId), isNotNull(messages.systemSubtype)));
  assert.deepEqual(localNotices, [], "nothing is stored on the local copy");

  const agentAdded = await executeMentionActionId(agent.resolutionId, j.a.id, "user", j.owner.id, "add");
  assert.equal(agentAdded.status, "delivered");
  const [agentMember] = await db.select().from(channelAgents)
    .where(and(eq(channelAgents.channelId, j.hostCopyId), eq(channelAgents.agentId, j.agentA.id)));
  assert.ok(agentMember);
});

test("joint: with the flag turned off an outsider's row refuses Add", async ({ db, seed: seeds }) => {
  const j = await seedJoint(db, seeds);
  await setFlag(db, true);
  const result = await send(j, j.hostCopyId, j.owner, `hey @${j.outsider.name}`);
  await setFlag(db, false);
  const refused = await executeMentionActionId(result.pending[0]!.resolutionId, j.a.id, "user", j.owner.id, "add");
  assert.equal(refused.status, "no_permission");
  assert.equal(refused.reason, "add_not_allowed_for_surface");
});

test("joint: a thread of a joint channel keeps resolving among members only", async ({ db, seed: seeds }) => {
  const j = await seedJoint(db, seeds);
  await setFlag(db, true);
  const root = await send(j, j.hostCopyId, j.owner, "root");
  const thread = await getOrCreateThreadForChannel(j.hostCopyId, root.sent.id, j.owner.id, "user");
  const reply = await send(j, thread.id, j.owner, `hey @${j.peer.name} @${j.outsider.name} @${j.agentA.name}`);
  assert.equal(reply.pending.length, 0);
  assert.ok(reply.rows.every((row) => row.notifiableAtSend), "members only, as before");
  assert.ok(!reply.rows.some((row) => row.targetId === j.outsider.id || row.targetId === j.agentA.id));
});
