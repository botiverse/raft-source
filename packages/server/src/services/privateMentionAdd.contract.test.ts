/**
 * Add from a mention in a private channel (private_mention_add_v0, #triage:#626).
 *
 * Resolution matrix: {owner, admin, member with Add members, member without
 * it, guest, agent} x {hidden human directory off, on}. Whoever may not add
 * members gets byte-for-byte the result of the flag off; whoever may gets the
 * channel's outsiders resolved (never notified) with Add only, the hidden
 * directory still filtering people outside the channel. Then the action:
 * Add writes the membership and its notice, Notify stays refused, a revoked
 * authority or the flag turned off refuses Add.
 */
import { dbTest as test } from "../test/integration/dbTest";
import assert from "node:assert/strict";
import { and, eq, isNotNull } from "drizzle-orm";
import { PRIVATE_MENTION_ADD_FEATURE_FLAG_KEY } from "@botiverse/raft-shared";
import { getDb } from "../db/index";
import {
  agents,
  channelAgents,
  channelHumans,
  channels,
  featureFlags,
  inboxNotificationFacts,
  messageMentions,
  messages,
  notificationOutbox,
  serverMembers,
  servers,
  users,
} from "../db/schema";
import {
  broadcastAndDeliver,
  drainSenderReadReceiptsForTests,
  getSenderPendingMentionActions,
  getSenderUnresolvedMentionHandles,
  __resetMessageServiceDepsForTests,
  __setMessageServiceDepsForTests,
} from "./messageService";
import { executeMentionActionId, type MentionAddMembershipNotice } from "./mentionActionService";
import { withChannelDelivery } from "../test/orchestratorStub";
import { getInboxItems } from "./channelService";
import { actorHasChannelCapability } from "../lib/channelActorPermissions";
import { __setChannelWriterFenceTransactionTestAdapterForTests, ChannelConversionInProgressError } from "./channelConversionFenceService";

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

const noopOrchestrator = withChannelDelivery({ deliverMessage: async () => undefined }) as any;

async function user(name: string) {
  const [row] = await getDb().insert(users).values({
    email: `${name.toLowerCase()}@test.com`, name, passwordHash: "x", emailVerified: true,
  }).returning();
  return row!;
}

/**
 * #secret (private): Owner, Adam (admin), Bob (member), Gail (Guest bound to
 * #secret), Bot (agent). Outside it: Carol (member, shares no channel with
 * Bob), Erin (member, shares #general with Bob), Gus (Guest of #general),
 * Outbot (agent).
 */
async function seed() {
  const db = getDb();
  const owner = await user("Owner");
  const adam = await user("Adam");
  const bob = await user("Bob");
  const carol = await user("Carol");
  const erin = await user("Erin");
  const gail = await user("Gail");
  const gus = await user("Gus");
  const [server] = await db.insert(servers).values({ name: "S", slug: "s", ownerId: owner.id }).returning();
  const [general] = await db.insert(channels).values({ serverId: server!.id, name: "general", type: "channel" }).returning();
  const [secret] = await db.insert(channels).values({ serverId: server!.id, name: "secret", type: "private" }).returning();
  await db.insert(serverMembers).values([
    { serverId: server!.id, userId: owner.id, role: "owner" },
    { serverId: server!.id, userId: adam.id, role: "admin" },
    { serverId: server!.id, userId: bob.id, role: "member" },
    { serverId: server!.id, userId: carol.id, role: "member" },
    { serverId: server!.id, userId: erin.id, role: "member" },
    { serverId: server!.id, userId: gail.id, role: "guest", guestChannelId: secret!.id },
    { serverId: server!.id, userId: gus.id, role: "guest", guestChannelId: general!.id },
  ]);
  const [bot] = await db.insert(agents).values({
    serverId: server!.id, name: "Bot", status: "active", model: "sonnet", runtime: "claude", executionMode: "byoc",
  }).returning();
  const [outbot] = await db.insert(agents).values({
    serverId: server!.id, name: "Outbot", status: "active", model: "sonnet", runtime: "claude", executionMode: "byoc",
  }).returning();
  await db.insert(channelHumans).values([
    { channelId: secret!.id, userId: owner.id },
    { channelId: secret!.id, userId: adam.id },
    { channelId: secret!.id, userId: bob.id },
    { channelId: secret!.id, userId: gail.id },
    { channelId: general!.id, userId: bob.id },
    { channelId: general!.id, userId: erin.id },
    { channelId: general!.id, userId: gus.id },
  ]);
  await db.insert(channelAgents).values({ channelId: secret!.id, agentId: bot!.id });
  return { db, server: server!, general: general!, secret: secret!, owner, adam, bob, carol, erin, gail, gus, bot: bot!, outbot: outbot! };
}

type Seed = Awaited<ReturnType<typeof seed>>;

async function setFlag(on: boolean) {
  const db = getDb();
  const [existing] = await db.select({ key: featureFlags.key }).from(featureFlags).where(eq(featureFlags.key, PRIVATE_MENTION_ADD_FEATURE_FLAG_KEY));
  if (existing) {
    await db.update(featureFlags).set({ defaultEnabled: on }).where(eq(featureFlags.key, PRIVATE_MENTION_ADD_FEATURE_FLAG_KEY));
  } else {
    await db.insert(featureFlags).values({ key: PRIVATE_MENTION_ADD_FEATURE_FLAG_KEY, randomizationUnit: "server", salt: "t626", defaultEnabled: on });
  }
}

const CONTENT = "hey @Bob @Carol @Erin @Gus @Outbot @Bot";

/** What a sender learns from one send: its mention rows and its sender-only fields, without ids. */
async function send(s: Seed, channelId: string, sender: { type: "user" | "agent"; id: string; name: string }, content = CONTENT) {
  const sent = await broadcastAndDeliver(createIo(), noopOrchestrator, {
    channelId,
    senderType: sender.type,
    senderId: sender.id,
    senderName: sender.name,
    content,
  });
  const rows = await s.db.select().from(messageMentions).where(eq(messageMentions.messageId, sent.id));
  const pending = getSenderPendingMentionActions(sent);
  return {
    sent,
    pending,
    snapshot: {
      rows: rows
        .map((row) => ({ type: row.targetType, id: row.targetId, handle: row.handleAtSendTime, notifiable: row.notifiableAtSend }))
        .sort((a, b) => a.handle.localeCompare(b.handle)),
      pending: pending.map(({ resolutionId: _r, messageId: _m, expiresAt: _e, ...rest }) => rest),
      unresolved: getSenderUnresolvedMentionHandles(sent),
      content: sent.content,
    },
  };
}

async function hideDirectory(s: Seed, hidden: boolean) {
  await s.db.update(servers).set({ hideHumansFromMembers: hidden }).where(eq(servers.id, s.server.id));
}

function senders(s: Seed) {
  return {
    owner: { type: "user" as const, id: s.owner.id, name: "Owner" },
    admin: { type: "user" as const, id: s.adam.id, name: "Adam" },
    member: { type: "user" as const, id: s.bob.id, name: "Bob" },
    guest: { type: "user" as const, id: s.gail.id, name: "Gail" },
    agent: { type: "agent" as const, id: s.bot.id, name: "Bot" },
  };
}

/** A member whose Add members authority is withdrawn (the capability read answers no for Bob). */
function withoutBobsAuthority(s: Seed) {
  __setMessageServiceDepsForTests({
    actorHasChannelCapability: async (serverId, channelId, actorType, actorId, capability, executor) => (
      actorId === s.bob.id && capability === "addChannelMembers"
        ? false
        : actorHasChannelCapability(serverId, channelId, actorType, actorId, capability, executor)
    ),
  });
}

for (const hidden of [false, true]) {
  const label = hidden ? "hidden directory" : "open directory";

  test(`${label}: senders who may not add members get exactly the flag-off result`, async ({ db: _database }) => {
    const s = await seed();
    await hideDirectory(s, hidden);
    const who = senders(s);
    for (const [name, sender] of [["guest", who.guest], ["agent", who.agent], ["member without Add members", who.member]] as const) {
      if (name === "member without Add members") withoutBobsAuthority(s);
      await setFlag(false);
      const off = await send(s, s.secret.id, sender);
      await setFlag(true);
      const on = await send(s, s.secret.id, sender);
      assert.deepEqual(on.snapshot, off.snapshot, `${name}: flag on must not change the result`);
      assert.equal(on.pending.length, 0, `${name}: no pending action in a private channel`);
      assert.ok(on.snapshot.rows.every((row) => row.notifiable), `${name}: members only, as today`);
      __resetMessageServiceDepsForTests();
    }
  });

  test(`${label}: flag off, owners and members resolve among members only (as today)`, async ({ db: _database }) => {
    const s = await seed();
    await hideDirectory(s, hidden);
    await setFlag(false);
    for (const sender of [senders(s).owner, senders(s).member]) {
      const result = await send(s, s.secret.id, sender);
      assert.equal(result.pending.length, 0);
      assert.ok(result.snapshot.rows.every((row) => row.notifiable));
      assert.ok(!result.snapshot.rows.some((row) => row.handle === "Carol" || row.handle === "Outbot"));
    }
  });

  test(`${label}: flag on, owner and admin resolve outsiders with Add only`, async ({ db: _database }) => {
    const s = await seed();
    await hideDirectory(s, hidden);
    await setFlag(true);
    for (const sender of [senders(s).owner, senders(s).admin]) {
      const result = await send(s, s.secret.id, sender);
      const outsiders = result.snapshot.rows.filter((row) => !row.notifiable).map((row) => row.handle).sort();
      // Owners and admins see the whole directory; a Guest of another channel is never offered.
      assert.deepEqual(outsiders, ["Carol", "Erin", "Outbot"]);
      assert.ok(result.snapshot.rows.some((row) => row.handle === "Bob" && row.notifiable));
      assert.ok(result.snapshot.rows.some((row) => row.handle === "Bot" && row.notifiable));
      assert.ok(!result.snapshot.rows.some((row) => row.handle === "Gus"));
      assert.deepEqual(result.pending.map((action) => action.targetHandle).sort(), ["Carol", "Erin", "Outbot"]);
      for (const action of result.pending) assert.deepEqual(action.availableActions, ["add"]);
    }
  });

  test(`${label}: flag on, a member with Add members resolves outsiders the directory shows`, async ({ db: _database }) => {
    const s = await seed();
    await hideDirectory(s, hidden);
    await setFlag(true);
    const result = await send(s, s.secret.id, senders(s).member, "hey @Owner @Gail @Carol @Erin @Gus @Outbot");
    const outsiders = result.snapshot.rows.filter((row) => !row.notifiable).map((row) => row.handle).sort();
    // Hidden: Carol shares no channel with Bob, so she stays unresolved (no existence oracle);
    // Erin shares #general. Members of #secret resolve either way.
    assert.deepEqual(outsiders, hidden ? ["Erin", "Outbot"] : ["Carol", "Erin", "Outbot"]);
    assert.ok(result.snapshot.rows.some((row) => row.handle === "Owner" && row.notifiable));
    assert.ok(result.snapshot.rows.some((row) => row.handle === "Gail" && row.notifiable));
    assert.ok(!result.snapshot.rows.some((row) => row.handle === "Gus"));
    for (const action of result.pending) assert.deepEqual(action.availableActions, ["add"]);
  });
}

test("public channel: flag on changes nothing about resolution (Notify and Add)", async ({ db: _database }) => {
  const s = await seed();
  await setFlag(false);
  const off = await send(s, s.general.id, senders(s).owner, "hey @Carol @Outbot");
  await setFlag(true);
  const on = await send(s, s.general.id, senders(s).owner, "hey @Carol @Outbot");
  assert.deepEqual(on.snapshot, off.snapshot);
  for (const action of on.pending) assert.deepEqual(action.availableActions, ["notify", "add"]);
});

async function membershipNotices(s: Seed, channelId: string) {
  return s.db.select({ content: messages.content, systemSubtype: messages.systemSubtype }).from(messages)
    .where(and(eq(messages.channelId, channelId), isNotNull(messages.systemSubtype)));
}

test("Add from a private-channel mention joins the person and posts the membership notice; Notify is refused", async ({ db: _database }) => {
  const s = await seed();
  await setFlag(true);
  const { pending } = await send(s, s.secret.id, senders(s).owner, "hey @Carol and @Outbot");
  const carol = pending.find((action) => action.targetHandle === "Carol")!;
  const outbot = pending.find((action) => action.targetHandle === "Outbot")!;

  const notify = await executeMentionActionId(carol.resolutionId, s.server.id, "user", s.owner.id, "notify");
  assert.equal(notify.status, "no_permission");

  const notices: MentionAddMembershipNotice[] = [];
  const added = await executeMentionActionId(carol.resolutionId, s.server.id, "user", s.owner.id, "add", {
    onMembershipNotice: (notice) => notices.push(notice),
  });
  assert.equal(added.status, "delivered");
  const [member] = await s.db.select().from(channelHumans)
    .where(and(eq(channelHumans.channelId, s.secret.id), eq(channelHumans.userId, s.carol.id)));
  assert.ok(member, "Carol joined #secret");
  assert.equal(notices.length, 1);
  assert.equal(notices[0]!.message.content, "@Carol was added to this channel.");
  assert.deepEqual(await membershipNotices(s, s.secret.id), [
    { content: "@Carol was added to this channel.", systemSubtype: "channel.human_membership" },
  ]);

  const agentAdded = await executeMentionActionId(outbot.resolutionId, s.server.id, "user", s.owner.id, "add");
  assert.equal(agentAdded.status, "delivered");
  const [agentMember] = await s.db.select().from(channelAgents)
    .where(and(eq(channelAgents.channelId, s.secret.id), eq(channelAgents.agentId, s.outbot.id)));
  assert.ok(agentMember, "Outbot joined #secret");
  assert.equal((await membershipNotices(s, s.secret.id)).length, 2);
});

test("Add from a private-channel mention is refused once the sender's authority or the flag is gone", async ({ db: _database }) => {
  const s = await seed();
  await setFlag(true);
  const { pending } = await send(s, s.secret.id, senders(s).member, "hey @Erin and @Outbot");
  const erin = pending.find((action) => action.targetHandle === "Erin")!;
  const outbot = pending.find((action) => action.targetHandle === "Outbot")!;

  // Bob becomes a Guest (bound to #secret): no Add members authority any more.
  await s.db.update(serverMembers).set({ role: "guest", guestChannelId: s.secret.id })
    .where(and(eq(serverMembers.serverId, s.server.id), eq(serverMembers.userId, s.bob.id)));
  const revoked = await executeMentionActionId(erin.resolutionId, s.server.id, "user", s.bob.id, "add");
  assert.equal(revoked.status, "no_permission");

  await s.db.update(serverMembers).set({ role: "member", guestChannelId: null })
    .where(and(eq(serverMembers.serverId, s.server.id), eq(serverMembers.userId, s.bob.id)));
  await setFlag(false);
  const flagOff = await executeMentionActionId(outbot.resolutionId, s.server.id, "user", s.bob.id, "add");
  assert.equal(flagOff.status, "no_permission");
  assert.equal(flagOff.reason, "add_not_allowed_for_surface");

  const [erinMember] = await s.db.select().from(channelHumans)
    .where(and(eq(channelHumans.channelId, s.secret.id), eq(channelHumans.userId, s.erin.id)));
  assert.equal(erinMember, undefined);
  assert.equal((await membershipNotices(s, s.secret.id)).length, 0);
});

test("Add from a public-channel mention posts the membership notice only with the flag on", async ({ db: _database }) => {
  const s = await seed();
  await setFlag(false);
  // Bob is a member of #general (the owner is not, and may only act on mentions where it is).
  const first = await send(s, s.general.id, senders(s).member, "hey @Carol");
  const off = await executeMentionActionId(first.pending[0]!.resolutionId, s.server.id, "user", s.bob.id, "add");
  assert.equal(off.status, "delivered");
  assert.equal((await membershipNotices(s, s.general.id)).length, 0, "flag off: as before, no notice");

  await setFlag(true);
  const second = await send(s, s.general.id, senders(s).member, "hey @Outbot");
  const notices: MentionAddMembershipNotice[] = [];
  const on = await executeMentionActionId(second.pending[0]!.resolutionId, s.server.id, "user", s.bob.id, "add", {
    onMembershipNotice: (notice) => notices.push(notice),
  });
  assert.equal(on.status, "delivered");
  assert.equal(notices.length, 1);
  assert.deepEqual(await membershipNotices(s, s.general.id), [
    { content: "@Outbot was added to this channel.", systemSubtype: "channel.agent_membership" },
  ]);
});

test("a thread under a private channel: Add only, the add joins the parent and the notice lands there", async ({ db: _database }) => {
  const s = await seed();
  await setFlag(true);
  const parent = await send(s, s.secret.id, senders(s).owner, "thread root");
  const [thread] = await s.db.insert(channels).values({
    serverId: s.server.id, name: `thread-${parent.sent.id.slice(0, 8)}`, type: "thread", parentMessageId: parent.sent.id,
  }).returning();
  const { pending } = await send(s, thread!.id, senders(s).owner, "hey @Carol");
  assert.equal(pending.length, 1);
  assert.deepEqual(pending[0]!.availableActions, ["add"]);
  const added = await executeMentionActionId(pending[0]!.resolutionId, s.server.id, "user", s.owner.id, "add");
  assert.equal(added.status, "delivered");
  const [member] = await s.db.select().from(channelHumans)
    .where(and(eq(channelHumans.channelId, s.secret.id), eq(channelHumans.userId, s.carol.id)));
  assert.ok(member, "Carol joined the parent #secret");
  assert.deepEqual(await membershipNotices(s, s.secret.id), [
    { content: "@Carol was added to this channel.", systemSubtype: "channel.human_membership" },
  ]);
});

test("on a handle a member and an outsider share, the member alone resolves (as before)", async ({ db: _database }) => {
  const s = await seed();
  await setFlag(true);
  // An outsider agent named like Bob, a member of #secret.
  await s.db.insert(agents).values({
    serverId: s.server.id, name: "Bob", status: "active", model: "sonnet", runtime: "claude", executionMode: "byoc",
  });
  const result = await send(s, s.secret.id, senders(s).owner, "hey @Bob");
  assert.deepEqual(result.snapshot.rows, [{ type: "user", id: s.bob.id, handle: "Bob", notifiable: true }]);
  assert.equal(result.pending.length, 0);
});

test("an add refused by a channel switching to joint is that row's stale result, nothing written", async ({ db: _database }) => {
  const s = await seed();
  await setFlag(true);
  const { pending } = await send(s, s.secret.id, senders(s).owner, "hey @Carol");
  __setChannelWriterFenceTransactionTestAdapterForTests((_tx, channelId) => {
    if (channelId === s.secret.id) throw new ChannelConversionInProgressError(s.secret.id, "epoch-1");
  });
  try {
    const result = await executeMentionActionId(pending[0]!.resolutionId, s.server.id, "user", s.owner.id, "add");
    assert.equal(result.status, "stale");
    assert.equal(result.reason, "channel_conversion_in_progress");
  } finally {
    __setChannelWriterFenceTransactionTestAdapterForTests(null);
  }
  const [member] = await s.db.select().from(channelHumans)
    .where(and(eq(channelHumans.channelId, s.secret.id), eq(channelHumans.userId, s.carol.id)));
  assert.equal(member, undefined);
});

/**
 * Nothing from the private channel reaches an outsider before they are added
 * (Tenny, #626): no inbox fact, no unread or mention, no agent delivery, no
 * push or email row. A mentioned member is the control that each check sees.
 */
test("nothing from the private channel reaches a mentioned outsider, person or agent, before the add", async ({ db: _database }) => {
  const s = await seed();
  await setFlag(true);
  const delivered: string[] = [];
  const recordingOrchestrator = withChannelDelivery({
    deliverMessage: async (agentId: string) => { delivered.push(agentId); return undefined; },
  }) as any;
  const sent = await broadcastAndDeliver(createIo(), recordingOrchestrator, {
    channelId: s.secret.id,
    senderType: "user",
    senderId: s.owner.id,
    senderName: "Owner",
    content: "hey @Bob @Bot @Carol @Outbot",
  });
  assert.deepEqual(getSenderPendingMentionActions(sent).map((action) => action.targetHandle).sort(), ["Carol", "Outbot"]);
  await drainSenderReadReceiptsForTests();

  const factsFor = async (receiverId: string) => s.db.select().from(inboxNotificationFacts)
    .where(eq(inboxNotificationFacts.receiverId, receiverId));
  const outboxFor = async (receiverId: string) => s.db.select().from(notificationOutbox)
    .where(eq(notificationOutbox.receiverId, receiverId));

  // Control: the mentioned member and agent are reached.
  assert.ok((await factsFor(s.bob.id)).length > 0, "Bob (member) has a fact");
  assert.ok(delivered.includes(s.bot.id), "Bot (member) is delivered to");

  // The outsiders: nothing.
  assert.deepEqual(await factsFor(s.carol.id), []);
  assert.deepEqual(await factsFor(s.outbot.id), []);
  assert.ok(!delivered.includes(s.outbot.id), "Outbot is never delivered to");
  assert.deepEqual(await outboxFor(s.carol.id), [], "no push or email row for Carol");
  for (const filter of [undefined, "mentions"] as const) {
    const inbox = await getInboxItems(s.server.id, s.carol.id, filter ? { filter } : {});
    assert.equal(inbox.items.length, 0, `Carol's inbox (${filter ?? "all"}) is empty`);
    assert.equal(inbox.totalUnreadCount, 0);
  }
});

test("a former member who wrote a private thread's root gets nothing from a mention there before the add", async ({ db: _database }) => {
  const s = await seed();
  await setFlag(true);
  // Erin writes the root in #secret, then leaves it.
  await s.db.insert(channelHumans).values({ channelId: s.secret.id, userId: s.erin.id });
  const root = await send(s, s.secret.id, { type: "user", id: s.erin.id, name: "Erin" }, "root");
  await s.db.delete(channelHumans).where(and(eq(channelHumans.channelId, s.secret.id), eq(channelHumans.userId, s.erin.id)));
  const [thread] = await s.db.insert(channels).values({
    serverId: s.server.id, name: `thread-${root.sent.id.slice(0, 8)}`, type: "thread", parentMessageId: root.sent.id,
  }).returning();
  const reply = await send(s, thread!.id, senders(s).owner, "hey @Erin");
  assert.deepEqual(reply.pending.map((action) => [action.targetHandle, action.availableActions]), [["Erin", ["add"]]]);
  await drainSenderReadReceiptsForTests();

  const [row] = await s.db.select().from(messageMentions).where(eq(messageMentions.messageId, reply.sent.id));
  assert.equal(row!.notifiedAt, null, "the outsider's mention is never stamped as notified");
  const facts = await s.db.select().from(inboxNotificationFacts)
    .where(and(eq(inboxNotificationFacts.receiverId, s.erin.id), eq(inboxNotificationFacts.messageId, reply.sent.id)));
  assert.deepEqual(facts, []);
  assert.deepEqual(await s.db.select().from(notificationOutbox).where(eq(notificationOutbox.receiverId, s.erin.id)), []);
  const inbox = await getInboxItems(s.server.id, s.erin.id, { filter: "mentions" });
  assert.equal(inbox.items.length, 0);
});
