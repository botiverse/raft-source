/**
 * Sync (socket resume, GET /sync) decides a thread or task under a joint copy
 * by the person's joint entries, resolved before the statement into a list of
 * copy ids (`pc.id = ANY(ids)`, or `false` for none) rather than inlining the
 * joint-entry EXISTS in every arm, which cost more to plan than to run. These
 * cases run the former inline rule (kept here only) and the new one on the
 * same rows and require the same answer, row for row and in order, for every
 * person, with and without a since-horizon, through each joint state that
 * changes the answer.
 */
import { dbTest as test } from "../test/integration/dbTest";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { and, eq, sql, type SQL } from "drizzle-orm";
import type { Database, DatabaseExecutor } from "../db";
import {
  channels,
  jointChannelAdmissions,
  jointChannelServers,
  jointMembershipDepartures,
  jointMembershipRemovals,
  messages,
  serverMembers,
  channelHumans,
  tasks,
  threadFollows,
} from "../db/schema";
import { connected } from "../test/jointHumanMembershipScenarios";
import { setJointFlags } from "../test/jointSourceExitScenario";
import { findOrCreateUserDM } from "./channelService";
import { resolveJointHumanEntryChannelIds, resolveJointHumanEntrySql } from "./jointHumanMembershipAccess";
import { __setSyncJointParentVisibleForTests, syncMessagesWithHorizon, type SyncMessagesTrace } from "./messageService";
import { readSyncHorizon, type SyncHorizon } from "./syncHorizon";

/** The rule before the change: the joint-entry predicate inlined on the parent. */
const inlineJointParent = async (serverId: string, userId: string, db: DatabaseExecutor) => {
  const jointEntry = await resolveJointHumanEntrySql({ serverId }, db);
  return (parentChannelId: SQL) => jointEntry(parentChannelId, sql`${userId}::uuid`);
};

type Read = { sinceSeq: number; limit: number; sinceHorizon: SyncHorizon | null };

async function syncWith(rule: "inline" | "ids", serverId: string, userId: string, read: Read) {
  __setSyncJointParentVisibleForTests(rule === "inline" ? inlineJointParent : null);
  try {
    const trace: SyncMessagesTrace = {};
    const result = await syncMessagesWithHorizon(
      read.sinceSeq, undefined, read.limit, serverId, undefined, userId, serverId, { sinceHorizon: read.sinceHorizon, trace },
    );
    // Resume's telemetry: a read that reached the main statement (a non-member
    // returns before it) reports its time, and under the ids rule how many
    // joint ids the pre-query returned.
    if (trace.statementMs !== undefined && rule === "ids") {
      assert.equal(trace.jointIdsCount, (await resolveJointHumanEntryChannelIds({ serverId }, userId)).length);
    }
    // ... and the global max seq read just before the statement: the
    // sequence's last value, at least every seq the statement can return.
    if (trace.statementMs !== undefined) {
      assert.equal(typeof trace.maxSeqAtStart, "number");
      for (const message of result.messages) assert.ok(message.seq <= trace.maxSeqAtStart!, `seq ${message.seq}`);
    }
    // The horizon is the snapshot's xmin at each call; the rows are what must match.
    const { horizon: _horizon, snapshotXidSpan: _span, ...rest } = result;
    return rest;
  } finally {
    __setSyncJointParentVisibleForTests(null);
  }
}

async function seedSyncFixture(db: Database, seed: Parameters<typeof connected>[0]["seed"]) {
  const x = await connected({ db, seed });
  const { owner, peer, b, target } = x;
  const stale = await seed.human();
  const outsider = await seed.human();
  await db.insert(serverMembers).values([
    { serverId: b.id, userId: stale.id, role: "member" },
    { serverId: b.id, userId: outsider.id, role: "member" },
  ]);
  // A CH row on B's joint copy without J membership counts for nothing.
  await db.insert(channelHumans).values({ channelId: target.id, userId: stale.id });
  // C: a server with no joint at all (the constant `false` path for everyone).
  const c = await seed.server({ owner, members: [peer, outsider] });
  const people = [owner, peer, stale, outsider];
  const nameOf = new Map([[owner.id, "owner"], [peer.id, "peer"], [stale.id, "stale"], [outsider.id, "outsider"]]);

  const say = async (channelId: string, content: string) =>
    (await db.insert(messages).values({ channelId, senderType: "user", senderId: owner.id, content }).returning())[0]!;
  const follow = (threadChannelId: string, parent: { parentMessageId?: string; parentTaskId?: string }) =>
    db.insert(threadFollows).values(people.map((person) => ({
      threadChannelId, followerType: "user" as const, followerId: person.id, reason: "manual" as const, ...parent,
    })));
  const thread = async (serverId: string, parentMessage: { id: string }) => {
    const [row] = await db.insert(channels).values({
      serverId, name: `thread-${randomUUID().slice(0, 8)}`, type: "thread", parentMessageId: parentMessage.id,
    }).returning();
    await follow(row!.id, { parentMessageId: parentMessage.id });
    return row!;
  };
  const taskConversation = async (serverId: string, parentChannelId: string, taskNumber: number) => {
    const [task] = await db.insert(tasks).values({
      channelId: parentChannelId, taskNumber, title: `task ${taskNumber}`, createdByType: "user", createdById: owner.id,
    }).returning();
    const [row] = await db.insert(channels).values({
      serverId, name: `task-${randomUUID().slice(0, 8)}`, type: "task", taskId: task!.id, parentChannelId,
    }).returning();
    await follow(row!.id, { parentTaskId: task!.id });
    return row!;
  };

  // B: public, private with and without the peer, a DM, the joint copy, and
  // threads and task conversations under visible and invisible parents.
  const pub = await seed.channel({ server: b, members: [owner, peer] });
  const privWithPeer = await seed.channel({ server: b, members: [owner, peer], visibility: "private" });
  const privWithoutPeer = await seed.channel({ server: b, members: [owner], visibility: "private" });
  const dm = (await findOrCreateUserDM(b.id, owner.id, peer.id))!;
  const cPub = await seed.channel({ server: c, members: [owner, peer] });
  const cPriv = await seed.channel({ server: c, members: [owner], visibility: "private" });

  const tops = [pub, privWithPeer, privWithoutPeer, dm, target, cPub, cPriv];
  const parents = new Map<string, { id: string }>();
  for (const channel of tops) parents.set(channel.id, await say(channel.id, `top ${channel.name}`));
  const subs = [
    await thread(b.id, parents.get(pub.id)!),
    await thread(b.id, parents.get(privWithoutPeer.id)!),
    await thread(b.id, parents.get(dm.id)!),
    await thread(b.id, parents.get(target.id)!),
    await taskConversation(b.id, target.id, 1),
    await taskConversation(b.id, privWithoutPeer.id, 2),
    await taskConversation(b.id, pub.id, 3),
    await thread(c.id, parents.get(cPub.id)!),
    await taskConversation(c.id, cPriv.id, 1),
  ];
  const conversations = [...tops, ...subs];
  // Two rounds of messages, the second after a horizon: with sinceSeq in the
  // middle of the second, its head is late and its tail is the page.
  for (const channel of conversations) await say(channel.id, `before ${channel.name}`);
  const { horizon } = await readSyncHorizon();
  const after = [];
  for (const channel of conversations) after.push(await say(channel.id, `after ${channel.name}`));
  const middleSeq = after[Math.floor(after.length / 2)]!.seq;
  const jointThread = subs[3]!;
  const jointTask = subs[4]!;
  return { ...x, c, stale, outsider, people, nameOf, horizon, middleSeq, jointThread, jointTask };
}

type Fixture = Awaited<ReturnType<typeof seedSyncFixture>>;

/** Old and new rule agree for every person on B and C, horizon on and off; returns the peer's B rows (no horizon). */
async function assertParity(f: Fixture, state: string) {
  const reads: Array<[string, Read]> = [
    ["no horizon, everything", { sinceSeq: 0, limit: 500, sinceHorizon: null }],
    ["no horizon, a short page", { sinceSeq: 0, limit: 7, sinceHorizon: null }],
    ["horizon: page and late", { sinceSeq: f.middleSeq, limit: 500, sinceHorizon: f.horizon }],
    ["horizon: short page and late", { sinceSeq: f.middleSeq, limit: 3, sinceHorizon: f.horizon }],
  ];
  let peerOnB: Awaited<ReturnType<typeof syncWith>> | null = null;
  for (const server of [f.b, f.c]) {
    for (const person of f.people) {
      for (const [label, read] of reads) {
        const before = await syncWith("inline", server.id, person.id, read);
        const now = await syncWith("ids", server.id, person.id, read);
        assert.deepEqual(now, before, `${state}: ${f.nameOf.get(person.id)} on ${server.id === f.b.id ? "B" : "C"}, ${label}`);
        if (read.sinceHorizon) assert.ok(before.lateCount > 0 || before.messages.length === 0, `${state}: ${label} exercises the late arm`);
        if (server.id === f.b.id && person.id === f.peer.id && read.limit === 500 && !read.sinceHorizon) peerOnB = now;
      }
    }
  }
  return peerOnB!;
}

const jointRows = (f: Fixture, rows: { messages: Array<{ channelId: string }> }) =>
  rows.messages.filter((m) => m.channelId === f.jointThread.id || m.channelId === f.jointTask.id).length;

test("sync: joint parents resolved to ids return the same rows as the inline joint-entry predicate, through each joint state", async ({ db, seed }) => {
  const f = await seedSyncFixture(db, seed);
  const peerEntries = () => resolveJointHumanEntryChannelIds({ serverId: f.b.id }, f.peer.id, db);

  assert.deepEqual(await peerEntries(), [f.target.id], "the peer enters B's copy through J");
  assert.deepEqual(await resolveJointHumanEntryChannelIds({ serverId: f.b.id }, f.stale.id, db), [], "a CH row is no entry");
  assert.deepEqual(await resolveJointHumanEntryChannelIds({ serverId: f.c.id }, f.peer.id, db), [], "C has no joint");
  assert.equal(jointRows(f, await assertParity(f, "baseline")), 4, "the peer syncs the joint thread and task");

  await setJointFlags(db, true);
  assert.equal(jointRows(f, await assertParity(f, "source exit on, live source")), 4);

  await db.update(jointChannelAdmissions).set({ endedAt: new Date() })
    .where(and(eq(jointChannelAdmissions.jointChannelId, f.joint.jointChannel.id), eq(jointChannelAdmissions.userId, f.peer.id)));
  assert.deepEqual(await peerEntries(), []);
  assert.equal(jointRows(f, await assertParity(f, "source exit on, no live source")), 0);

  await setJointFlags(db, false);
  assert.equal(jointRows(f, await assertParity(f, "source exit off, ended source")), 4, "without the gate the source does not matter");

  const [departure] = await db.insert(jointMembershipDepartures).values({
    jointChannelId: f.joint.jointChannel.id, serverId: f.b.id, localChannelId: f.target.id, actorUserId: f.owner.id,
  }).returning();
  await db.insert(jointMembershipRemovals).values({ departureId: departure!.id, userId: f.peer.id });
  assert.deepEqual(await peerEntries(), []);
  assert.equal(jointRows(f, await assertParity(f, "pending removal")), 0);
  await db.update(jointMembershipDepartures).set({ completedAt: new Date() }).where(eq(jointMembershipDepartures.id, departure!.id));
  assert.equal(jointRows(f, await assertParity(f, "completed removal")), 4, "a completed departure denies nothing");

  await db.update(jointChannelServers).set({ status: "disconnected", disconnectedAt: new Date() })
    .where(eq(jointChannelServers.localChannelId, f.target.id));
  assert.equal(jointRows(f, await assertParity(f, "disconnected projection")), 0);
  await db.update(jointChannelServers).set({ status: "active", disconnectedAt: null })
    .where(eq(jointChannelServers.localChannelId, f.target.id));

  await db.update(channels).set({ deletedAt: new Date() }).where(eq(channels.id, f.target.id));
  assert.equal(jointRows(f, await assertParity(f, "deleted local copy")), 0);
});
