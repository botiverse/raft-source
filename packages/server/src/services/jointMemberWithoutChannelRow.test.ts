/**
 * A joint channel's people are its J members (joint_channel_members), and a
 * member may have no channel_humans (CH) row on the copy they use: here the
 * peer, in J from creation, opens B's copy (jointHumanReadFixture). Saved,
 * mention actions, filterUsersWithChannelAccess and the to-answer realtime
 * audience used to read CH there; each now asks J, through
 * humanChannelMembership / isChannelHuman. A CH row without J (stale) admits
 * nothing on a joint, and a pending removal excludes.
 */
import { dbTest as test } from "../test/integration/dbTest";
import assert from "node:assert/strict";
import { and, asc, eq } from "drizzle-orm";
import { PRIVATE_MENTION_ADD_FEATURE_FLAG_KEY, TO_ANSWER_CHANGED_SOCKET_EVENT, TO_ANSWER_LIST_FEATURE_FLAG_KEY, asServerId } from "@botiverse/raft-shared";
import type { Server as SocketServer } from "socket.io";
import type { Database } from "../db";
import {
  channels,
  featureFlagRules,
  featureFlags,
  jointChannelAdmissions,
  jointChannelMembers,
  jointChannelServers,
  jointChannels,
  jointMembershipDepartures,
  jointMembershipRemovals,
  messageMentions,
  messages,
  serverMembers,
  tasks,
  threadFollows,
  userSaved,
} from "../db/schema";
import { seedJointMemberWithoutChannelRow as seedJoint } from "../test/jointMemberWithoutChannelRowFixture";
import { socketUserServerRoom } from "../socket/platformScope";
import { canSaveMessage, countSaved, getSavedMessageIds, listSaved } from "./savedService";
import { filterUsersWithChannelAccess, isChannelHuman } from "./channelService";
import { executeMentionActionId } from "./mentionActionService";
import { emitToAnswerChanged } from "./toAnswerRealtime";

test("saved: a J member without a CH row saves, lists and counts joint, joint-thread and joint-task messages; a stale CH holder cannot", async ({ db, seed }) => {
  const j = await seedJoint(db, seed);
  const ids = [j.top.id, j.threadMessage.id, j.taskMessage.id];
  for (const id of ids) {
    assert.equal(await canSaveMessage(j.peer.id, j.b.id, id), true, `peer may save ${id}`);
    assert.equal(await canSaveMessage(j.stale.id, j.b.id, id), false, `a CH row without J saves nothing (${id})`);
    assert.equal(await canSaveMessage(j.outsider.id, j.b.id, id), false, `a server member outside J saves nothing (${id})`);
  }
  await db.insert(userSaved).values(ids.map((messageId) => ({ userId: j.peer.id, messageId, serverId: j.b.id })));
  await db.insert(userSaved).values(ids.map((messageId) => ({ userId: j.stale.id, messageId, serverId: j.b.id })));

  const listed = await listSaved(j.peer.id, j.b.id);
  assert.deepEqual(listed.map((entry) => entry.messageId).sort(), [...ids].sort());
  const top = listed.find((entry) => entry.messageId === j.top.id)!;
  assert.equal(top.channelId, j.target.id, "shown on B's copy");
  for (const id of [j.threadMessage.id, j.taskMessage.id]) {
    assert.equal(listed.find((entry) => entry.messageId === id)!.parentChannelId, j.target.id, "a joint thread/task hangs off B's copy");
  }
  assert.equal((await listSaved(j.peer.id, j.b.id, { channelId: j.target.id })).length, 3);
  assert.equal(await countSaved(j.peer.id, j.b.id), 3);
  assert.equal(await countSaved(j.peer.id, j.b.id, { channelId: j.target.id }), 3);
  assert.deepEqual([...await getSavedMessageIds(j.peer.id, j.b.id, ids)].sort(), [...ids].sort());

  assert.deepEqual(await listSaved(j.stale.id, j.b.id), []);
  assert.equal(await countSaved(j.stale.id, j.b.id), 0);
  assert.equal((await getSavedMessageIds(j.stale.id, j.b.id, ids)).size, 0);
});

async function mention(db: Database, input: { channelId: string; storageChannelId: string; serverId: string; senderId: string; target: { id: string; name: string }; seq: number }) {
  const [message] = await db.insert(messages).values({
    channelId: input.storageChannelId, senderType: "user", senderId: input.senderId, content: `@${input.target.name}`, seq: input.seq,
  }).returning();
  const [row] = await db.insert(messageMentions).values({
    messageId: message!.id, messageSeq: message!.seq, serverId: input.serverId, channelId: input.channelId,
    targetType: "user", targetId: input.target.id, handleAtSendTime: input.target.name, notifiableAtSend: false,
  }).returning();
  return row!.id;
}

async function mentionAddFlagOn(db: Database) {
  await db.insert(featureFlags).values({ key: PRIVATE_MENTION_ADD_FEATURE_FLAG_KEY, randomizationUnit: "server", salt: "t735", defaultEnabled: true })
    .onConflictDoUpdate({ target: featureFlags.key, set: { defaultEnabled: true } });
}

test("mention actions: a J member without a CH row may Add and Notify; a J member is already a member; a stale CH holder may not act", async ({ db, seed }) => {
  const j = await seedJoint(db, seed);
  await mentionAddFlagOn(db);
  const canonical = j.joint.jointChannel.canonicalChannelId;

  // Add on B's copy, by the peer (no CH row there).
  const add = await mention(db, { channelId: j.target.id, storageChannelId: canonical, serverId: j.b.id, senderId: j.peer.id, target: j.outsider, seq: 100 });
  const added = await executeMentionActionId(add, j.b.id, "user", j.peer.id, "add");
  assert.equal(added.status, "delivered", JSON.stringify(added));
  assert.equal(await isChannelHuman(j.target.id, j.outsider.id), true, "the outsider joined the joint");

  // Notify in a joint thread, by the peer: the thread hangs off B's copy.
  const thread = j.children[0]!;
  const notify = await mention(db, { channelId: thread.local.id, storageChannelId: thread.storage.id, serverId: j.b.id, senderId: j.peer.id, target: j.owner, seq: 101 });
  const notified = await executeMentionActionId(notify, j.b.id, "user", j.peer.id, "notify");
  assert.equal(notified.status, "queued", JSON.stringify(notified));

  // Already a member: the peer, through J alone.
  const already = await mention(db, { channelId: j.target.id, storageChannelId: canonical, serverId: j.b.id, senderId: j.owner.id, target: j.peer, seq: 102 });
  const stale = await executeMentionActionId(already, j.b.id, "user", j.owner.id, "add");
  assert.equal(stale.status, "stale", JSON.stringify(stale));
  assert.equal(stale.reason, "target_already_member");

  // A CH row on the copy without J is no standing to act.
  const other = await seed.human();
  await db.insert(serverMembers).values({ serverId: j.b.id, userId: other.id, role: "member" });
  const byStale = await mention(db, { channelId: j.target.id, storageChannelId: canonical, serverId: j.b.id, senderId: j.stale.id, target: other, seq: 103 });
  const refused = await executeMentionActionId(byStale, j.b.id, "user", j.stale.id, "add");
  assert.equal(refused.status, "no_permission", JSON.stringify(refused));
  assert.equal(refused.reason, "sender_lacks_channel_access");
});

async function mentionAddFlagOff(db: Database) {
  await db.insert(featureFlags).values({ key: PRIVATE_MENTION_ADD_FEATURE_FLAG_KEY, randomizationUnit: "server", salt: "t735", defaultEnabled: false })
    .onConflictDoUpdate({ target: featureFlags.key, set: { defaultEnabled: false } });
}

test("mention Add in a joint thread: a J member without a CH row admits a same-server non-member into J, admitted by them, following the thread under its canonical parent", async ({ db, seed }) => {
  const j = await seedJoint(db, seed);
  // Add from a thread is not gated by private_mention_add_v0 (only a private
  // or joint channel itself is): the authority check decides.
  await mentionAddFlagOff(db);
  const thread = j.children[0]!;
  assert.equal(thread.local.parentMessageId, null, "the local face has no parent message of its own");
  const jointId = j.joint.jointChannel.id;
  const memberOf = async (userId: string) => (await db.select().from(jointChannelMembers)
    .where(and(eq(jointChannelMembers.jointChannelId, jointId), eq(jointChannelMembers.userId, userId))));
  assert.deepEqual(await memberOf(j.outsider.id), [], "control: the outsider is not in J");

  const add = await mention(db, { channelId: thread.local.id, storageChannelId: thread.storage.id, serverId: j.b.id, senderId: j.peer.id, target: j.outsider, seq: 100 });
  const added = await executeMentionActionId(add, j.b.id, "user", j.peer.id, "add");
  assert.equal(added.status, "delivered", JSON.stringify(added));

  assert.equal((await memberOf(j.outsider.id)).length, 1, "the outsider is a J member");
  const admissions = await db.select().from(jointChannelAdmissions)
    .where(and(eq(jointChannelAdmissions.jointChannelId, jointId), eq(jointChannelAdmissions.userId, j.outsider.id)));
  assert.equal(admissions.length, 1, JSON.stringify(admissions));
  assert.equal(admissions[0]!.serverId, j.b.id, "admitted through B");
  assert.equal(admissions[0]!.admittedBy, j.peer.id, "admitted by the person who acted");
  assert.equal(admissions[0]!.endedAt, null);
  assert.equal(await isChannelHuman(j.target.id, j.outsider.id), true, "a member of B's copy through J");

  const [follow] = await db.select().from(threadFollows)
    .where(and(eq(threadFollows.threadChannelId, thread.local.id), eq(threadFollows.followerType, "user"), eq(threadFollows.followerId, j.outsider.id)));
  assert.ok(follow, "the added person follows the thread's local face");
  assert.equal(follow.parentMessageId, j.top.id, "under the canonical parent message");
  assert.equal(follow.reason, "mentioned");
});

test("mention Add in a joint thread: a J member without addChannelMembers (a host Guest) is refused and nobody is admitted", async ({ db, seed }) => {
  const j = await seedJoint(db, seed);
  await mentionAddFlagOn(db);
  const jointId = j.joint.jointChannel.id;
  const thread = j.children[0]!;
  const [hostCopy] = await db.select().from(jointChannelServers)
    .where(and(eq(jointChannelServers.jointChannelId, jointId), eq(jointChannelServers.serverId, j.a.id)));
  assert.equal(hostCopy?.role, "host");
  // The host's face of the joint thread (as B's: no parent ids of its own).
  const [threadJoint] = await db.select().from(jointChannels).where(eq(jointChannels.canonicalChannelId, thread.storage.id));
  const [hostFace] = await db.insert(channels).values({ serverId: j.a.id, name: "thread-host-entry", type: "thread" }).returning();
  await db.insert(jointChannelServers).values({ jointChannelId: threadJoint!.id, serverId: j.a.id, localChannelId: hostFace!.id, role: "host", status: "active" });

  // A Guest of the host bound to the host's copy: a J member there (the Guest
  // rule), who manages nothing in a joint channel.
  const guest = await seed.human();
  await db.insert(serverMembers).values({ serverId: j.a.id, userId: guest.id, role: "guest", guestChannelId: hostCopy!.localChannelId });
  await db.insert(jointChannelMembers).values({ jointChannelId: jointId, userId: guest.id });
  await db.insert(jointChannelAdmissions).values({ jointChannelId: jointId, userId: guest.id, serverId: j.a.id, admittedBy: j.owner.id });
  assert.equal(await isChannelHuman(hostCopy!.localChannelId, guest.id), true, "control: the Guest is a member of the host's copy");
  const newcomer = await seed.human();
  await db.insert(serverMembers).values({ serverId: j.a.id, userId: newcomer.id, role: "member" });

  const add = await mention(db, { channelId: hostFace!.id, storageChannelId: thread.storage.id, serverId: j.a.id, senderId: guest.id, target: newcomer, seq: 100 });
  const refused = await executeMentionActionId(add, j.a.id, "user", guest.id, "add");
  assert.equal(refused.status, "no_permission", JSON.stringify(refused));
  assert.equal(refused.reason, "add_requires_member_management_authority");
  assert.deepEqual(await db.select().from(jointChannelMembers)
    .where(and(eq(jointChannelMembers.jointChannelId, jointId), eq(jointChannelMembers.userId, newcomer.id))), [], "nobody admitted");
  assert.deepEqual(await db.select().from(threadFollows)
    .where(and(eq(threadFollows.threadChannelId, hostFace!.id), eq(threadFollows.followerId, newcomer.id))), [], "no follow written");
});

test("filterUsersWithChannelAccess on a joint copy: J members (with or without a CH row), never a stale CH holder or a pending removal", async ({ db, seed }) => {
  const j = await seedJoint(db, seed);
  const serverId = asServerId(j.b.id);
  const candidates = [j.peer.id, j.owner.id, j.stale.id, j.outsider.id];
  assert.deepEqual([...await filterUsersWithChannelAccess(j.target.id, candidates, serverId)].sort(), [j.peer.id, j.owner.id].sort());

  const [departure] = await db.insert(jointMembershipDepartures).values({
    jointChannelId: j.joint.jointChannel.id, serverId: j.b.id, localChannelId: j.target.id,
  }).returning();
  await db.insert(jointMembershipRemovals).values({ departureId: departure!.id, userId: j.peer.id });
  assert.deepEqual([...await filterUsersWithChannelAccess(j.target.id, candidates, serverId)], [j.owner.id], "a pending removal is out");
});

test("to-answer realtime: an anyone-question in a joint thread reaches every J member on that server, through the thread's local parent", async ({ db, seed }) => {
  const j = await seedJoint(db, seed);
  await db.insert(featureFlags).values({ key: TO_ANSWER_LIST_FEATURE_FLAG_KEY, randomizationUnit: "server", salt: "t735", defaultEnabled: false }).onConflictDoNothing();
  await db.insert(featureFlagRules).values({ flagKey: TO_ANSWER_LIST_FEATURE_FLAG_KEY, stage: "server", priority: 0, decision: "allow", values: [j.b.id] });
  const thread = j.children[0]!;
  // As the send path creates it: a joint thread's local face has no parent ids.
  await db.update(channels).set({ parentChannelId: null }).where(eq(channels.id, thread.local.id));

  const action = { type: "question:ask", to: "anyone", ref: "t735", questions: [{ id: "q", kind: "text", text: "?" }], addressee: { kind: "anyone" }, expiresAt: new Date(Date.now() + 86_400_000).toISOString() };
  const carrier = {
    id: thread.storage.id, // any id: the event names it, nothing reads it back
    createdAt: new Date(),
    actionMetadata: { kind: "action-card", sourceServerId: j.a.id, action, state: "prepared", executedAt: null, executedByUserId: null, executedByUserName: null, result: null },
  };
  const rooms: string[] = [];
  const io = { to: (room: string) => ({ emit: (event: string) => { if (event === TO_ANSWER_CHANGED_SOCKET_EVENT) rooms.push(room); } }) } as unknown as SocketServer;
  await emitToAnswerChanged(io, carrier, [{ channelId: thread.local.id, serverId: j.b.id }], "message:new");
  assert.ok(rooms.includes(socketUserServerRoom(j.peer.id, j.b.id)), `the peer is told: ${rooms.join(",")}`);
  assert.ok(rooms.includes(socketUserServerRoom(j.owner.id, j.b.id)));
  assert.ok(!rooms.includes(socketUserServerRoom(j.stale.id, j.b.id)), "a stale CH holder is not");
  assert.ok(!rooms.includes(socketUserServerRoom(j.outsider.id, j.b.id)));
  // and nobody outside this Server's room
  assert.ok(rooms.every((room) => room.endsWith(j.b.id)));
});
