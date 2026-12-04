// Notifications noise cut, step 1a: `history-only` system notices behind
// system_messages_history_only. Flag on for the server: the row is written
// counts_unread=false, it is nobody's unread, wakes and holds nobody, except
// its subject (the added agent), who gets it as a personal mention. Flag off
// (no allow rule, the default): exactly the born-read behaviour of before.
import { dbTest as test } from "../test/integration/dbTest";
import assert from "node:assert/strict";
import { and, eq, sql } from "drizzle-orm";
import { SYSTEM_MESSAGES_HISTORY_ONLY_FEATURE_FLAG_KEY } from "@botiverse/raft-shared";

import { getDb } from "../db/index";
import {
  agents,
  channelAgents,
  channelHumans,
  channels,
  featureFlagRules,
  inboxNotificationFacts,
  messages,
  serverMembers,
  servers,
  users,
} from "../db/schema";
import { withChannelDelivery } from "../test/orchestratorStub";
import { countAgentAttentionMessagesAfterSeq, countMessagesAfterSeq } from "./attestedSendService";
import { getOrCreateThread } from "./channelService";
import { isMessageUnreadEligibleForReceiver, messageUnreadEligibleForReceiverSql } from "./inboxUnreadEligibility";
import {
  __resetMessageServiceDepsForTests,
  __setMessageServiceDepsForTests,
  addAgentWithMembershipSystemMessage,
  broadcastSystemMessage,
  createMessage,
  systemNoticeHistoryOnlyEnabled,
} from "./messageService";

function createIoStub() {
  const roomChain = { in() { return roomChain; }, socketsJoin() {} };
  return { to() { return { emit() {} }; }, in() { return roomChain; } } as any;
}

function recordingOrchestrator() {
  const delivered: Array<{ agentId: string; personalMention: boolean }> = [];
  const orchestrator = withChannelDelivery({
    deliverMessage: async (agentId: string, message: { personal_mention?: boolean }) => {
      delivered.push({ agentId, personalMention: message.personal_mention === true });
      return { status: "queued" };
    },
  }) as any;
  return { orchestrator, delivered };
}

async function seed(suffix: string) {
  const db = getDb();
  const [owner] = await db.insert(users).values({
    email: `history-only-owner-${suffix}@slock.test`, name: `ho-owner-${suffix}`, passwordHash: "x", emailVerified: true,
  }).returning();
  const [member] = await db.insert(users).values({
    email: `history-only-member-${suffix}@slock.test`, name: `ho-member-${suffix}`, passwordHash: "x", emailVerified: true,
  }).returning();
  const [server] = await db.insert(servers).values({ name: "History Only", slug: `history-only-${suffix}`, ownerId: owner!.id }).returning();
  await db.insert(serverMembers).values([
    { serverId: server!.id, userId: owner!.id, role: "owner" },
    { serverId: server!.id, userId: member!.id, role: "member" },
  ]);
  const [bystander] = await db.insert(agents).values({ serverId: server!.id, name: `ho-bystander-${suffix}`, runtime: "codex" }).returning();
  const [added] = await db.insert(agents).values({ serverId: server!.id, name: `ho-added-${suffix}`, runtime: "codex" }).returning();
  const [channel] = await db.insert(channels).values({ serverId: server!.id, name: `ho-channel-${suffix}`, type: "channel" }).returning();
  await db.insert(channelHumans).values([
    { channelId: channel!.id, userId: owner!.id },
    { channelId: channel!.id, userId: member!.id },
  ]);
  await db.insert(channelAgents).values({ channelId: channel!.id, agentId: bystander!.id });
  return { owner: owner!, member: member!, server: server!, bystander: bystander!, added: added!, channel: channel! };
}

/** The flag on for one server, the way Feature Flag Admin does (the migration seeds it default off). */
async function historyOnlyOn(serverId: string) {
  await getDb().insert(featureFlagRules).values({
    flagKey: SYSTEM_MESSAGES_HISTORY_ONLY_FEATURE_FLAG_KEY,
    stage: "server",
    priority: 0,
    decision: "allow",
    values: [serverId],
  });
}

async function factsOf(messageId: string) {
  return getDb().select().from(inboxNotificationFacts).where(eq(inboxNotificationFacts.messageId, messageId));
}

async function unreadForReceiverInPostgres(messageId: string, receiver: { type: "user" | "agent"; id: string }) {
  const rows = await getDb().select({ id: messages.id }).from(messages)
    .where(and(eq(messages.id, messageId), messageUnreadEligibleForReceiverSql(receiver)));
  return rows.length === 1;
}

/** Adds `added` to the channel the way the routes do: the persisted notice, then its broadcast. */
async function addAgentAsOwner(f: Awaited<ReturnType<typeof seed>>, orchestrator: unknown) {
  const persisted = await addAgentWithMembershipSystemMessage({
    channel: f.channel,
    agentId: f.added.id,
    agentName: f.added.name,
    causalActor: { type: "user", id: f.owner.id },
  });
  assert.ok(persisted.added && persisted.message);
  await broadcastSystemMessage(createIoStub(), orchestrator as never, f.channel.id, persisted.message.content, {
    inboxFactPolicy: {
      mode: "record",
      producer: "channel.agent_membership",
      reason: "agent membership changes are shared channel activity",
      causalActor: { type: "user", id: f.owner.id },
    },
    historyOnlySubjects: [{ type: "agent", id: f.added.id, name: f.added.name }],
    persistedMessage: persisted.message,
  });
  return persisted.message;
}

test("flag on: a member-added notice is history only, except as a mention of the added agent", async ({ db: _db }) => {
  const f = await seed("on");
  await historyOnlyOn(f.server.id);
  const { orchestrator, delivered } = recordingOrchestrator();

  const message = await addAgentAsOwner(f, orchestrator);
  await new Promise((resolve) => setImmediate(resolve));

  assert.equal(message.countsUnread, false, "counts_unread=false written");
  const facts = await factsOf(message.id);
  assert.deepEqual(facts.map((fact) => `${fact.receiverType}:${fact.receiverId}:${fact.personalMention}`), [`agent:${f.added.id}:true`],
    "only the subject has a fact, as a personal mention");
  // Not unread for a human member (the per-row rule and its Postgres form).
  assert.equal(isMessageUnreadEligibleForReceiver(message, { type: "user", id: f.member.id }), false);
  assert.equal(await unreadForReceiverInPostgres(message.id, { type: "user", id: f.member.id }), false);
  assert.equal(await unreadForReceiverInPostgres(message.id, { type: "agent", id: f.added.id }), true, "the subject's mention overrides");
  // Wakes the added agent (as a personal mention), not the bystander.
  assert.deepEqual(delivered, [{ agentId: f.added.id, personalMention: true }]);
  // Does not hold the bystander's send in the channel (the fact path).
  assert.equal(await countAgentAttentionMessagesAfterSeq(f.bystander.id, f.channel.id, 0), 0);
});

test("flag off: a member-added notice is born-read for the actor and unread for everyone else, as before", async ({ db: _db }) => {
  const f = await seed("off");
  const { orchestrator, delivered } = recordingOrchestrator();

  const message = await addAgentAsOwner(f, orchestrator);
  await new Promise((resolve) => setImmediate(resolve));

  assert.equal(message.countsUnread, true);
  const facts = await factsOf(message.id);
  const byReceiver = new Map(facts.map((fact) => [`${fact.receiverType}:${fact.receiverId}`, fact]));
  assert.equal(byReceiver.get(`user:${f.owner.id}`)?.unreadEligible, false, "born-read for the actor");
  assert.equal(byReceiver.get(`user:${f.member.id}`)?.unreadEligible, true);
  assert.equal(byReceiver.get(`agent:${f.bystander.id}`)?.unreadEligible, true);
  assert.equal(byReceiver.get(`agent:${f.added.id}`)?.personalMention, false, "no mention of the added agent");
  assert.equal(await unreadForReceiverInPostgres(message.id, { type: "user", id: f.member.id }), true);
  assert.deepEqual(
    delivered.map((delivery) => delivery.agentId).sort(),
    [f.added.id, f.bystander.id].sort(),
    "wakes every agent but the actor",
  );
  assert.ok(delivered.every((delivery) => !delivery.personalMention));
  assert.equal(await countAgentAttentionMessagesAfterSeq(f.bystander.id, f.channel.id, 0), 1);
});

test("flag on: an assistant's delegated receipt is not unread for its owner; off: it is", async ({ db: _db }) => {
  for (const flagOn of [true, false]) {
    const f = await seed(flagOn ? "receipt-on" : "receipt-off");
    if (flagOn) await historyOnlyOn(f.server.id);
    const { orchestrator } = recordingOrchestrator();
    const receipt = await broadcastSystemMessage(createIoStub(), orchestrator, f.channel.id, "Sent for you: \"hi\"", {
      inboxFactPolicy: {
        mode: "record",
        producer: "assistant.delegated_receipt",
        reason: "the receipt of a message an assistant sent as its owner",
        causalActor: { type: "agent", id: f.bystander.id },
      },
      targetAgentIds: [],
    });
    assert.equal(receipt.countsUnread, !flagOn);
    const ownerFacts = (await factsOf(receipt.id)).filter((fact) => fact.receiverType === "user" && fact.receiverId === f.owner.id);
    assert.equal(ownerFacts.length, flagOn ? 0 : 1);
    assert.equal(await unreadForReceiverInPostgres(receipt.id, { type: "user", id: f.owner.id }), !flagOn);
  }
});

test("the thread send-hold (raw messages) skips a system row that does not count as unread", async ({ db: _db }) => {
  const f = await seed("thread");
  const parent = await createMessage(f.channel.id, "user", f.owner.id, "parent");
  const thread = await getOrCreateThread(parent.id, f.owner.id, "user");
  const historyOnly = await createMessage(thread.id, "user", "system", "@x was added to this channel.", "system", undefined, {
    systemSubtype: "channel.agent_membership",
    countsUnread: false,
  });
  await createMessage(thread.id, "user", "system", "@y was added to this channel.", "system", undefined, {
    systemSubtype: "channel.agent_membership",
  });
  // A skip row (also counts_unread=false) holds as it did before the column.
  await createMessage(thread.id, "user", "system", "unfollowed", "system", undefined, {
    systemSubtype: "channel.self_unfollow_thread",
    countsUnread: false,
  });
  await createMessage(thread.id, "user", f.member.id, "a reply");
  assert.equal(historyOnly.countsUnread, false);
  // The history-only row is skipped; the counting system row, the skip row and the reply are not.
  assert.equal(await countMessagesAfterSeq(thread.id, 0), 3);
  const [{ total }] = (await getDb().execute(sql`SELECT count(*)::int AS total FROM messages WHERE channel_id = ${thread.id}::uuid`)).rows as Array<{ total: number }>;
  assert.equal(total, 4);
});

test("a skip broadcast writes counts_unread=false (and no facts), flag on or off", async ({ db: _db }) => {
  const f = await seed("skip");
  const { orchestrator } = recordingOrchestrator();
  const message = await broadcastSystemMessage(createIoStub(), orchestrator, f.channel.id, "unfollowed", {
    inboxFactPolicy: { mode: "skip", producer: "channel.self_unfollow_thread", reason: "zero-audience notice" },
  });
  assert.equal(message.countsUnread, false);
  assert.equal((await factsOf(message.id)).length, 0);
});

test("channel.rename is history-only: flag on, no facts and no wake; off, facts for everyone else and it wakes", async ({ db: _db }) => {
  for (const flagOn of [true, false]) {
    const f = await seed(flagOn ? "rename-on" : "rename-off");
    if (flagOn) await historyOnlyOn(f.server.id);
    const { orchestrator, delivered } = recordingOrchestrator();
    const message = await broadcastSystemMessage(createIoStub(), orchestrator, f.channel.id, "renamed the channel", {
      inboxFactPolicy: {
        mode: "record",
        producer: "channel.rename",
        reason: "channel rename is shared channel activity",
        causalActor: { type: "user", id: f.owner.id },
      },
    });
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(message.countsUnread, !flagOn);
    const facts = new Map((await factsOf(message.id)).map((fact) => [`${fact.receiverType}:${fact.receiverId}`, fact]));
    assert.equal(facts.get(`user:${f.member.id}`)?.unreadEligible, flagOn ? undefined : true);
    assert.equal(facts.get(`agent:${f.bystander.id}`)?.unreadEligible, flagOn ? undefined : true);
    assert.deepEqual(delivered.map((delivery) => delivery.agentId), flagOn ? [] : [f.bystander.id]);
    assert.equal(await countAgentAttentionMessagesAfterSeq(f.bystander.id, f.channel.id, 0), flagOn ? 0 : 1);
  }
});

test("a joint channel's notice reads the flag on canonical storage's server, not the local one", async ({ db: _db }) => {
  const local = await seed("joint-local");
  const canonical = await seed("joint-canonical");
  const localJoint = { ...local.channel, type: "joint" as const };
  __setMessageServiceDepsForTests({
    getChannel: async (channelId: string) => (channelId === localJoint.id ? localJoint : channelId === canonical.channel.id ? canonical.channel : null) as never,
    getActiveJointChannelProjectionsByLocalChannel: async () => [{ canonicalChannelId: canonical.channel.id }] as never,
  });
  try {
    await historyOnlyOn(local.server.id);
    assert.equal(await systemNoticeHistoryOnlyEnabled(localJoint.id), false, "allowed only for the acting (local) server");
    await historyOnlyOn(canonical.server.id);
    assert.equal(await systemNoticeHistoryOnlyEnabled(localJoint.id), true, "allowed for canonical storage's server");
  } finally {
    __resetMessageServiceDepsForTests();
  }
});
