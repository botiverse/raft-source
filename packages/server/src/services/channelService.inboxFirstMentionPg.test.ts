// firstMentionMessageId on the canonical Postgres Activity read (#triage:#739).
// The has_mention lateral reads a row's personal mentions filed under the row's
// own channel or any active sibling projection of the active joint it projects
// (mm.channel_id = ANY(inboxMentionChannelIdsSql)). These cases pin which
// mention is chosen: the lowest message_seq among exactly that channel set.
// Decoy mentions with a lower seq sit under an unrelated channel and under a
// disconnected projection, so a filter that is too wide picks a decoy and one
// that is too narrow (own channel only) picks the later own-channel mention.
import { dbTest as test } from "../test/integration/dbTest";
import assert from "node:assert/strict";
import {
  channelHumans,
  channels,
  jointChannels,
  jointChannelServers,
  messageMentions,
  messages,
  serverMembers,
  servers,
  threadFollows,
  users,
} from "../db/schema";
import type { Database } from "../db/index";
import { getInboxItems } from "./channelService";
import { fillJointMembersFromChannelHumans } from "../test/jointMemberFill";

async function fixture(db: Database) {
  const [sender, receiver, owner] = await db.insert(users).values(
    ["sender", "receiver", "owner"].map((name) => ({
      email: `inbox-first-mention-pg-${name}@test.com`, name: `ifmpg${name}`, passwordHash: "x", emailVerified: true,
    })),
  ).returning();
  const [senderServer, receiverServer, goneServer, storage] = await db.insert(servers).values([
    { name: "IFM Sender", slug: "ifm-sender", ownerId: owner.id },
    { name: "IFM Receiver", slug: "ifm-receiver", ownerId: owner.id },
    { name: "IFM Gone", slug: "ifm-gone", ownerId: owner.id },
    { name: "IFM Storage", slug: "__ifm_storage__", ownerId: owner.id, kind: "joint_storage" },
  ]).returning();
  const [canonical, senderLocal, receiverLocal, goneLocal, unrelated] = await db.insert(channels).values([
    { serverId: storage.id, name: "ifm-canonical", type: "joint" },
    { serverId: senderServer.id, name: "ifm-sender-local", type: "joint" },
    { serverId: receiverServer.id, name: "ifm-receiver-local", type: "joint" },
    { serverId: goneServer.id, name: "ifm-gone-local", type: "joint" },
    { serverId: receiverServer.id, name: "ifm-unrelated", type: "channel" },
  ]).returning();
  const [joint] = await db.insert(jointChannels).values({
    canonicalChannelId: canonical.id, createdByServerId: senderServer.id, createdByUserId: owner.id,
  }).returning();
  await db.insert(jointChannelServers).values([
    { jointChannelId: joint.id, serverId: senderServer.id, localChannelId: senderLocal.id, role: "host", status: "active", joinedByUserId: owner.id },
    { jointChannelId: joint.id, serverId: receiverServer.id, localChannelId: receiverLocal.id, role: "participant", status: "active", joinedByUserId: owner.id },
    { jointChannelId: joint.id, serverId: goneServer.id, localChannelId: goneLocal.id, role: "participant", status: "disconnected", joinedByUserId: owner.id },
  ]);
  await db.insert(channelHumans).values([
    { channelId: senderLocal.id, userId: sender.id },
    { channelId: receiverLocal.id, userId: receiver.id },
  ]);
  await db.insert(serverMembers).values([
    { serverId: senderServer.id, userId: sender.id },
    { serverId: receiverServer.id, userId: receiver.id },
  ]);
  await fillJointMembersFromChannelHumans([joint.id], db);
  return { owner, sender, receiver, senderServer, receiverServer, goneServer, storage, canonical, senderLocal, receiverLocal, goneLocal, unrelated };
}

/** A message stored in `storageChannelId` mentioning `receiverId`, its mention row filed under `mentionChannelId`. */
async function send(
  db: Database,
  input: { storageChannelId: string; mentionChannelId?: string; serverId: string; senderId: string; receiverId: string; messageSeq?: number },
) {
  const [message] = await db.insert(messages).values({
    channelId: input.storageChannelId, senderType: "user", senderId: input.senderId, content: "hey @you",
  }).returning();
  if (input.mentionChannelId) {
    await db.insert(messageMentions).values({
      messageId: message.id,
      messageSeq: input.messageSeq ?? message.seq,
      serverId: input.serverId,
      channelId: input.mentionChannelId,
      targetType: "user",
      targetId: input.receiverId,
      handleAtSendTime: "you",
      notifiableAtSend: true,
    });
  }
  return message;
}

async function seedMentions(db: Database) {
  const f = await fixture(db);
  const base = { serverId: f.senderServer.id, senderId: f.sender.id, receiverId: f.receiver.id };
  // Two plain messages first, so the joint's mentions sit at seq 3 and 4.
  await send(db, { ...base, storageChannelId: f.canonical.id });
  await send(db, { ...base, storageChannelId: f.canonical.id });
  const viaSibling = await send(db, { ...base, storageChannelId: f.canonical.id, mentionChannelId: f.senderLocal.id });
  const viaOwn = await send(db, { ...base, storageChannelId: f.canonical.id, mentionChannelId: f.receiverLocal.id });
  // Decoys at seq 1: not in the row's channel set.
  const unrelated = await send(db, { ...base, storageChannelId: f.unrelated.id, mentionChannelId: f.unrelated.id, serverId: f.receiverServer.id, messageSeq: 1 });
  const disconnected = await send(db, { ...base, storageChannelId: f.goneLocal.id, mentionChannelId: f.goneLocal.id, serverId: f.goneServer.id, messageSeq: 1 });
  assert.ok(viaSibling.seq < viaOwn.seq);
  return { f, viaSibling, viaOwn, unrelated, disconnected };
}

for (const filter of ["all", "unread"] as const) {
  test(`Postgres Activity (${filter}): the first mention is the lowest seq across the row's channel and its active sibling projections`, async ({ db }) => {
    const { f, viaSibling, viaOwn, unrelated, disconnected } = await seedMentions(db);
    const result = await getInboxItems(f.receiverServer.id, f.receiver.id, { filter });
    const row = result.items.find((item) => item.kind === "channel" && item.channelId === f.receiverLocal.id);
    assert.ok(row, "the receiver's projection is an Activity row");
    assert.equal(row.hasMention, true);
    assert.notEqual(row.firstMentionMessageId, unrelated.id, "a mention under an unrelated channel is not this row's");
    assert.notEqual(row.firstMentionMessageId, disconnected.id, "a mention under a disconnected projection is not this row's");
    assert.notEqual(row.firstMentionMessageId, viaOwn.id, "the earlier mention filed under the sender's projection counts");
    assert.equal(row.firstMentionMessageId, viaSibling.id);
  });
}

// A joint thread: its replies live in the canonical thread, each server has its
// own thread projection, and a mention is filed under the sender's projection.
// The row's channel set is the receiver's thread projection (t.source_channel_id)
// and its active siblings; the parent channel, the canonical thread and the
// disconnected projection are decoys at a lower seq.
async function seedThreadMentions(db: Database) {
  const f = await fixture(db);
  const base = { serverId: f.senderServer.id, senderId: f.sender.id, receiverId: f.receiver.id };
  const parent = await send(db, { ...base, storageChannelId: f.canonical.id });
  const [canonicalThread, senderThread, receiverThread, goneThread] = await db.insert(channels).values([
    { serverId: f.storage.id, name: "ifm-thread-canonical", type: "thread", parentMessageId: parent.id },
    { serverId: f.senderServer.id, name: "ifm-thread-sender", type: "thread" },
    { serverId: f.receiverServer.id, name: "ifm-thread-receiver", type: "thread" },
    { serverId: f.goneServer.id, name: "ifm-thread-gone", type: "thread" },
  ]).returning();
  const [threadJoint] = await db.insert(jointChannels).values({
    canonicalChannelId: canonicalThread.id, createdByServerId: f.senderServer.id, createdByUserId: f.owner.id,
  }).returning();
  await db.insert(jointChannelServers).values([
    { jointChannelId: threadJoint.id, serverId: f.senderServer.id, localChannelId: senderThread.id, role: "host", status: "active", joinedByUserId: f.owner.id },
    { jointChannelId: threadJoint.id, serverId: f.receiverServer.id, localChannelId: receiverThread.id, role: "participant", status: "active", joinedByUserId: f.owner.id },
    { jointChannelId: threadJoint.id, serverId: f.goneServer.id, localChannelId: goneThread.id, role: "participant", status: "disconnected", joinedByUserId: f.owner.id },
  ]);
  await db.insert(threadFollows).values({
    threadChannelId: receiverThread.id, followerType: "user", followerId: f.receiver.id, parentMessageId: parent.id, reason: "manual",
  });
  await send(db, { ...base, storageChannelId: canonicalThread.id });
  await send(db, { ...base, storageChannelId: canonicalThread.id });
  const viaSibling = await send(db, { ...base, storageChannelId: canonicalThread.id, mentionChannelId: senderThread.id });
  const viaOwn = await send(db, { ...base, storageChannelId: canonicalThread.id, mentionChannelId: receiverThread.id });
  const decoys = [
    await send(db, { ...base, storageChannelId: f.unrelated.id, mentionChannelId: f.receiverLocal.id, messageSeq: 1 }),
    await send(db, { ...base, storageChannelId: f.unrelated.id, mentionChannelId: canonicalThread.id, messageSeq: 1 }),
    await send(db, { ...base, storageChannelId: f.unrelated.id, mentionChannelId: goneThread.id, serverId: f.goneServer.id, messageSeq: 1 }),
  ];
  assert.ok(viaSibling.seq < viaOwn.seq);
  return { f, receiverThread, viaSibling, viaOwn, decoys };
}

for (const filter of ["all", "unread"] as const) {
  test(`Postgres Activity (${filter}): a joint thread row's first mention is the lowest seq across its projection and active siblings`, async ({ db }) => {
    const { f, receiverThread, viaSibling, viaOwn, decoys } = await seedThreadMentions(db);
    const result = await getInboxItems(f.receiverServer.id, f.receiver.id, { filter });
    const row = result.items.find((item) => item.kind === "thread" && item.threadChannelId === receiverThread.id);
    assert.ok(row, "the receiver's thread projection is an Activity row");
    assert.equal(row.hasMention, true);
    for (const decoy of decoys) assert.notEqual(row.firstMentionMessageId, decoy.id, "a mention outside the row's channel set is not this row's");
    assert.notEqual(row.firstMentionMessageId, viaOwn.id, "the earlier mention filed under the sender's thread projection counts");
    assert.equal(row.firstMentionMessageId, viaSibling.id);
  });
}
