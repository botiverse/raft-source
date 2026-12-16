// Closed-server purge and joints no other server keeps alive
// (closedServerKeptChannels.ts jointKeptAliveSql, closedServerPurgeDelete.ts
// purgeOrphanedJoints; Tenny, #proj-raft-computer:#55 64111140): a joint is
// kept by another server that is open with an ACTIVE projection, or closed
// less than 30 days ago with a projection of any status; the purge that finds
// none deletes the joint whole, wherever its channels are, and only an open
// server's live copy blocks it. A closed server is never reopened
// (close_server is the only writer of servers.deleted_at; manual
// agent-knowledge/server-management.md:162 "No undelete / restore"): its 30
// days are the window for disputes and manual fixes, after which it keeps
// nothing, purged or not.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { eq, inArray, sql } from "drizzle-orm";
import { BasicTracer, MemoryTraceSink, type ServerId } from "@botiverse/raft-shared";
import { getDb } from "../db/index";
import {
  attachmentObjectHolds,
  attachmentObjects,
  attachments,
  channelExternalInvites,
  channels,
  jointChannelInvites,
  jointChannels,
  jointChannelServers,
  messages,
  servers,
  tasks,
} from "../db/schema";
import type { AppPurgeServerOptions, FirstPartyApp } from "../platform/apps";
import { close, DAY_MS, daysAgo, deleteFor, insertMessage, NOW, run } from "../test/closedServerPurgeFixture";
import { setDefaultTraceTracer } from "../tracing/semanticTrace";
import { CLOSED_SERVER_PURGE_HELD_EVENT, CLOSED_SERVER_PURGE_JOINT_BLOCKED_EVENT, CLOSED_SERVER_PURGE_RUN_EVENT, countServer } from "./closedServerPurge";
import { dbTest as test } from "../test/integration/dbTest";
import type { createSeed } from "../test/integration/seed";
import { jointKeptAliveSql, keptChannelsOf, orphanedJointsOf } from "./closedServerKeptChannels";
import { deleteServer } from "./serverService";

type Seed = ReturnType<typeof createSeed>;
type Status = "active" | "disconnected";

/**
 * A joint as the product builds it: its canonical channel on a storage server
 * (with messages, an attachment held on its object, a thread with its own
 * joint row), created by the first member; each member's copy of the joint
 * (a message in it) and of the thread, with the given status (a disconnected
 * copy soft-deleted, as a disconnect leaves it).
 */
async function seedJoint(seed: Seed, members: ReadonlyArray<{ status: Status }>, options: { storageKind?: "joint_storage" | "normal" } = {}) {
  const db = getDb();
  const owner = await seed.human();
  const storage = await seed.server({ owner });
  // The joint storage namespace server (servers.kind), as the product's; `normal`: an old-model joint whose canonical sits on an ordinary server.
  await db.update(servers).set({ kind: options.storageKind ?? "joint_storage" }).where(eq(servers.id, storage.id));
  const memberServers = [];
  while (memberServers.length < members.length) memberServers.push(await seed.server({ owner }));
  const [canonical] = await db.insert(channels).values({ serverId: storage.id, name: `joint-${randomUUID().slice(0, 8)}`, type: "joint" }).returning();
  const [joint] = await db.insert(jointChannels).values({ canonicalChannelId: canonical!.id, createdByServerId: memberServers[0]!.id, createdByUserId: owner.id }).returning();
  const root = await insertMessage(canonical!.id, owner.id, "root");
  await insertMessage(canonical!.id, owner.id, "second");
  const [object] = await db.insert(attachmentObjects).values({ originServerId: memberServers[0]!.id, uploaderId: owner.id, uploaderType: "user", storageKey: `k/${randomUUID()}`, mimeType: "text/plain", sizeBytes: 5 }).returning();
  const [attachment] = await db.insert(attachments).values({ objectId: object!.id, messageId: root.id, channelId: canonical!.id, uploaderId: owner.id, uploaderType: "user", filename: "a.txt" }).returning();
  await db.insert(attachmentObjectHolds).values({ holderType: "attachment", holderId: attachment!.id, objectId: object!.id });
  // A joint thread: its canonical under the canonical channel (parent_channel_id by trigger), its own joint row.
  const [thread] = await db.insert(channels).values({ serverId: storage.id, name: `thread-${randomUUID().slice(0, 8)}`, type: "thread", parentMessageId: root.id }).returning();
  await insertMessage(thread!.id, owner.id, "in thread");
  const [threadJoint] = await db.insert(jointChannels).values({ canonicalChannelId: thread!.id, createdByServerId: memberServers[0]!.id }).returning();

  const copies: string[] = [];
  for (const [index, member] of members.entries()) {
    const server = memberServers[index]!;
    const deletedAt = member.status === "disconnected" ? daysAgo(50) : null;
    const [copy] = await db.insert(channels).values({ serverId: server.id, name: `joint-${randomUUID().slice(0, 8)}`, type: "joint", deletedAt }).returning();
    await db.insert(jointChannelServers).values({ jointChannelId: joint!.id, serverId: server.id, localChannelId: copy!.id, role: index === 0 ? "host" : "participant", status: member.status });
    await insertMessage(copy!.id, owner.id, "in copy");
    const [threadCopy] = await db.insert(channels).values({ serverId: server.id, name: `thread-${randomUUID().slice(0, 8)}`, type: "thread", deletedAt }).returning();
    await db.insert(jointChannelServers).values({ jointChannelId: threadJoint!.id, serverId: server.id, localChannelId: threadCopy!.id, role: index === 0 ? "host" : "participant", status: member.status });
    copies.push(copy!.id, threadCopy!.id);
  }
  return {
    owner,
    servers: memberServers.map((server) => server.id as ServerId),
    storage,
    jointId: joint!.id,
    threadJointId: threadJoint!.id,
    canonicalId: canonical!.id,
    threadId: thread!.id,
    copies,
    objectId: object!.id,
    all: [canonical!.id, thread!.id, ...copies],
  };
}

type Joint = Awaited<ReturnType<typeof seedJoint>>;

/** What is left of the joint: its channels, their messages and attachments, its joint rows, the object's holds and state. */
async function jointLeft(joint: Joint) {
  const db = getDb();
  const n = sql<number>`count(*)::int`;
  const [object] = await db.select({ state: attachmentObjects.lifecycleState }).from(attachmentObjects).where(eq(attachmentObjects.id, joint.objectId));
  return {
    channels: (await db.select({ id: channels.id }).from(channels).where(inArray(channels.id, joint.all))).length,
    messages: Number((await db.select({ n }).from(messages).where(inArray(messages.channelId, joint.all)))[0]!.n),
    attachments: Number((await db.select({ n }).from(attachments).where(inArray(attachments.channelId, joint.all)))[0]!.n),
    jointRows: (await db.select({ id: jointChannels.id }).from(jointChannels).where(inArray(jointChannels.id, [joint.jointId, joint.threadJointId]))).length,
    projections: (await db.select({ id: jointChannelServers.localChannelId }).from(jointChannelServers).where(inArray(jointChannelServers.jointChannelId, [joint.jointId, joint.threadJointId]))).length,
    holds: (await db.select({ id: attachmentObjectHolds.objectId }).from(attachmentObjectHolds).where(eq(attachmentObjectHolds.objectId, joint.objectId))).length,
    objectState: object?.state,
  };
}

const intact = (members: number) => ({
  channels: 2 + 2 * members,
  messages: 3 + members,
  attachments: 1,
  jointRows: 2,
  projections: 2 * members,
  holds: 1,
  objectState: "active",
});

const gone = { channels: 0, messages: 0, attachments: 0, jointRows: 0, projections: 0, holds: 0, objectState: "gc_pending" };

async function purge(serverId: ServerId, deps: Parameters<typeof run>[0] = {}, at: Date = NOW) {
  await deleteFor(serverId);
  const result = await run(deps, at);
  return result.purged.find((entry) => entry.serverId === serverId)!;
}

const purgedAt = async (serverId: string) => (await getDb().select({ at: servers.purgedAt }).from(servers).where(eq(servers.id, serverId)))[0]!.at;

/**
 * A closed member already purged (purged_at set), as its own purge leaves it: it neither keeps the joint nor
 * holds it (JointDeletion.closedPeers is the members not yet purged). For the cases about one member's purge
 * alone; a closed member not purged and not given `delete` holds the joint (v1.64.0 static review L7).
 */
const markPurged = (serverId: string) => getDb().update(servers).set({ purgedAt: daysAgo(1), purgeState: "done" }).where(eq(servers.id, serverId));

test("the rule, in one place: an open server with an active projection, or one closed under 30 days with any, keeps a joint; nothing else does", async ({ seed }) => {
  const db = getDb();
  const keeps = async (joint: Joint, purging: ServerId) => {
    const [row] = (await db.execute<{ kept: boolean }>(sql`SELECT ${jointKeptAliveSql(sql`${joint.jointId}::uuid`, purging, NOW)} AS kept`)).rows;
    return row!.kept;
  };
  const live = await seedJoint(seed, [{ status: "active" }, { status: "active" }]);
  assert.equal(await keeps(live, live.servers[0]!), true, "an active open peer keeps it");
  const left = await seedJoint(seed, [{ status: "active" }, { status: "disconnected" }]);
  assert.equal(await keeps(left, left.servers[0]!), false, "a disconnected open peer keeps nothing");
  assert.equal(await keeps(left, left.servers[1]!), true, "the active member keeps it for the disconnected one");
  // Closed under 30 days: whatever its projection says (closing disconnects them).
  const recent = await seedJoint(seed, [{ status: "active" }, { status: "disconnected" }]);
  await close(recent.servers[1]!, daysAgo(5));
  assert.equal(await keeps(recent, recent.servers[0]!), true, "a peer closed 5 days ago keeps it, its projection disconnected");
  // Closed 30 days or more: nothing, active projection or not, purged or not.
  const closed = await seedJoint(seed, [{ status: "active" }, { status: "active" }]);
  await close(closed.servers[1]!, daysAgo(29));
  assert.equal(await keeps(closed, closed.servers[0]!), true, "29 days closed: kept");
  await close(closed.servers[1]!, daysAgo(31));
  assert.equal(await keeps(closed, closed.servers[0]!), false, "31 days closed, its projection active, not purged: nothing");
  await db.update(servers).set({ purgedAt: NOW }).where(eq(servers.id, closed.servers[1]!));
  assert.equal(await keeps(closed, closed.servers[0]!), false, "purged: nothing");
  // The cutoff is the run's clock: 29 days at NOW is 31 days two days later.
  await close(recent.servers[1]!, daysAgo(29));
  const [later] = (await db.execute<{ kept: boolean }>(sql`SELECT ${jointKeptAliveSql(sql`${recent.jointId}::uuid`, recent.servers[0]!, new Date(NOW.getTime() + 2 * DAY_MS))} AS kept`)).rows;
  assert.equal(later!.kept, false, "evaluated at the clock it is given");
  const alone = await seedJoint(seed, [{ status: "active" }]);
  assert.equal(await keeps(alone, alone.servers[0]!), false, "the server itself is never its own keeper");

  // orphanedJointsOf: only top-level joints the server is a member of; keptChannelsOf's `apps` (the visibility readers') leave them out.
  assert.deepEqual(await orphanedJointsOf(db, live.servers[0]!, NOW), []);
  assert.deepEqual(await orphanedJointsOf(db, left.servers[0]!, NOW), [{ jointId: left.jointId, canonicalChannelId: left.canonicalId }]);
  assert.deepEqual(await orphanedJointsOf(db, left.servers[1]!, NOW), [], "a member whose peer is active: kept");
  const kept = await keptChannelsOf(db, left.servers[0]!, NOW);
  assert.deepEqual(kept.orphanedJoints.map((joint) => joint.jointId), [left.jointId]);
  for (const id of left.all) assert.ok(!kept.apps.includes(id), "none of an orphaned joint's channels is kept for the apps");
  const keptLive = await keptChannelsOf(db, live.servers[0]!, NOW);
  assert.ok(keptLive.apps.includes(live.canonicalId), "a joint kept alive: its storage channel kept for the apps, as before");
});

test("host closed 40 days, participant 10: the host's purge keeps the joint, the participant's after its 30 days deletes it whole, the host's Artifacts there with it", async ({ seed }) => {
  const joint = await seedJoint(seed, [{ status: "active" }, { status: "active" }]);
  const [a, b] = joint.servers as [ServerId, ServerId];
  await close(a, daysAgo(40));
  await close(b, daysAgo(10));
  const calls: Array<{ serverId: ServerId; keep: readonly string[] }> = [];
  const app = {
    id: "fake-app",
    purgeServer: async (serverId: ServerId, options: AppPurgeServerOptions) => {
      // The run's count pass asks too (`count`): only the deletes here.
      if (options.mode === "delete") calls.push({ serverId, keep: options.keepChannelIds ?? [] });
      return { remaining: false, counts: {} };
    },
  } as unknown as FirstPartyApp;

  const first = await purge(a, { apps: [app] });
  assert.equal(first.outcome, "done");
  assert.deepEqual(await jointLeft(joint), intact(2), "B, closed under 30 days, keeps the joint");
  assert.ok(calls.every((call) => call.serverId === a && call.keep.includes(joint.canonicalId)), "A's apps keep the joint's storage channel");

  calls.length = 0;
  // 25 days later B is 35 days closed.
  const second = await purge(b, { apps: [app] }, new Date(NOW.getTime() + 25 * DAY_MS));
  assert.equal(second.outcome, "done");
  assert.equal(second.counts.joints_deleted, 1);
  assert.deepEqual(await jointLeft(joint), gone, "canonical, its thread, every copy, messages, holds, joint rows: gone; the object queued");
  assert.ok(await purgedAt(b));
  const forB = calls.filter((call) => call.serverId === b);
  const forA = calls.filter((call) => call.serverId === a);
  assert.ok(forB.length > 0 && forB.every((call) => joint.all.every((id) => !call.keep.includes(id))), "B's apps keep none of the joint");
  assert.ok(forA.length > 0 && forA.every((call) => joint.all.every((id) => !call.keep.includes(id))), "A, already purged, loses its Artifacts homed in the joint through its apps");
});

test("A purged while B is closed under 30 days: nothing in the joint is touched; B purged once eligible deletes it", async ({ seed }) => {
  const joint = await seedJoint(seed, [{ status: "active" }, { status: "active" }]);
  const [a, b] = joint.servers as [ServerId, ServerId];
  await close(a, daysAgo(40));
  await close(b, daysAgo(10));
  await deleteFor(a, b);
  const first = await run();
  assert.equal(first.purged.find((entry) => entry.serverId === a)?.outcome, "done");
  assert.ok(!first.purged.some((entry) => entry.serverId === b), "B, 10 days closed, is not claimed");
  assert.deepEqual(await jointLeft(joint), intact(2));

  // 25 days later B is 35 days closed.
  const later = new Date(NOW.getTime() + 25 * DAY_MS);
  const second = await run({}, later);
  assert.equal(second.purged.find((entry) => entry.serverId === b)?.outcome, "done");
  assert.deepEqual(await jointLeft(joint), gone);
});

test("a live active peer: purging the other touches nothing in the joint (its own copy kept, as before)", async ({ seed }) => {
  const joint = await seedJoint(seed, [{ status: "active" }, { status: "active" }]);
  const [a] = joint.servers as [ServerId, ServerId];
  await close(a, daysAgo(40));
  const result = await purge(a);
  assert.equal(result.outcome, "done");
  assert.equal(result.counts.joints_deleted, undefined);
  assert.deepEqual(await jointLeft(joint), intact(2));
});

test("disconnected members keep nothing: a live disconnected peer, or a joint with no active projection at all, goes with the first member's purge", async ({ seed }) => {
  // The creator active, the peer disconnected and live.
  const leftByPeer = await seedJoint(seed, [{ status: "active" }, { status: "disconnected" }]);
  await close(leftByPeer.servers[0]!, daysAgo(40));
  assert.equal((await purge(leftByPeer.servers[0]!)).outcome, "done");
  assert.deepEqual(await jointLeft(leftByPeer), gone, "a live disconnected peer doesn't keep it");

  // Every member disconnected (the creator too), both closed over 30 days: the first purge deletes it.
  const nobody = await seedJoint(seed, [{ status: "disconnected" }, { status: "disconnected" }]);
  const [a, b] = nobody.servers as [ServerId, ServerId];
  await close(a, daysAgo(40));
  await close(b, daysAgo(40));
  // Both given `delete`: one run purges both, the joint deleted once, by whichever comes first; no deadlock.
  await deleteFor(a, b);
  const both = await run();
  const [forA, forB] = [a, b].map((id) => both.purged.find((entry) => entry.serverId === id)!);
  assert.equal(forA.outcome, "done");
  assert.equal(forB.outcome, "done");
  assert.equal((forA.counts.joints_deleted ?? 0) + (forB.counts.joints_deleted ?? 0), 1);
  assert.deepEqual(await jointLeft(nobody), gone);

  // Every member disconnected, the other live: the creator's purge deletes it all the same.
  const nobodyLive = await seedJoint(seed, [{ status: "disconnected" }, { status: "disconnected" }]);
  await close(nobodyLive.servers[0]!, daysAgo(40));
  assert.equal((await purge(nobodyLive.servers[0]!)).outcome, "done");
  assert.deepEqual(await jointLeft(nobodyLive), gone);

  // A disconnected member's purge while an active member is closed under 30 days: kept.
  const keptByClosed = await seedJoint(seed, [{ status: "active" }, { status: "disconnected" }]);
  await close(keptByClosed.servers[0]!, daysAgo(10));
  await close(keptByClosed.servers[1]!, daysAgo(40));
  assert.equal((await purge(keptByClosed.servers[1]!)).outcome, "done");
  assert.deepEqual(await jointLeft(keptByClosed), intact(2));
});

test("resumable: a run stopped by its message cap mid-joint, the next finishes it; every message once", async ({ seed }) => {
  const joint = await seedJoint(seed, [{ status: "active" }, { status: "disconnected" }]);
  const [a] = joint.servers as [ServerId, ServerId];
  await close(a, daysAgo(40));
  const before = await jointLeft(joint);
  await deleteFor(a);
  const first = await run({ messageCap: 2, messageBatch: 1 });
  const partial = first.purged.find((entry) => entry.serverId === a)!;
  assert.equal(partial.outcome, "stopped");
  const middle = await jointLeft(joint);
  assert.equal(middle.messages, before.messages - 2);
  assert.equal(middle.jointRows, 1, "the thread's joint went with its canonical; the joint itself is still there");
  assert.ok(middle.projections >= 1, "the server's own projection is still there: the next run finds the joint");

  const second = await run();
  const done = second.purged.find((entry) => entry.serverId === a)!;
  assert.equal(done.outcome, "done");
  assert.equal((partial.counts.messages_deleted ?? 0) + (done.counts.messages_deleted ?? 0), before.messages);
  assert.deepEqual(await jointLeft(joint), gone);
});

function withTracer<T>(work: (sink: MemoryTraceSink) => Promise<T>): Promise<T> {
  const sink = new MemoryTraceSink();
  setDefaultTraceTracer(new BasicTracer({ sink }));
  return work(sink).finally(() => setDefaultTraceTracer(null));
}

const eventsNamed = (sink: MemoryTraceSink, name: string) => sink.getAllLogEvents().filter((event) => event.name === name);

/** Purge `serverId` under a tracer: its result, its blocked-joint events, and the run's finished event. */
async function purgeTraced(serverId: ServerId) {
  return withTracer(async (sink) => {
    const result = await purge(serverId);
    return {
      result,
      blocked: eventsNamed(sink, CLOSED_SERVER_PURGE_JOINT_BLOCKED_EVENT).map((event) => event.attrs),
      held: eventsNamed(sink, CLOSED_SERVER_PURGE_HELD_EVENT).map((event) => event.attrs),
      finished: eventsNamed(sink, CLOSED_SERVER_PURGE_RUN_EVENT)[0]?.attrs,
    };
  });
}

/** The live-copy guard's answer: the server blocked, the joint untouched, the joint and its blocking server reported. */
async function assertBlockedBy(joint: Joint, purging: ServerId, blocker: string, liveChannels: number) {
  const before = await jointLeft(joint);
  const { result, blocked, held, finished } = await purgeTraced(purging);
  assert.equal(result.outcome, "blocked");
  assert.equal(result.counts.joints_blocked_live_copy, 1);
  assert.equal(result.counts.joint_live_copies, liveChannels);
  assert.equal(result.counts.joints_deleted, undefined);
  assert.deepEqual(result.blockedJoints, [{ jointId: joint.jointId, reason: "live_copy", servers: [{ serverId: blocker, channels: liveChannels }] }]);
  assert.deepEqual(blocked, [{ server_id: purging, joint_id: joint.jointId, blocking_server_id: blocker, reason: "live_copy", live_channels: liveChannels }]);
  assert.equal(finished?.joints_blocked_live_copy, 1);
  // The server held: its whole purge waits (retried daily); closed 40 days ago, 10 past its 30-day cutoff.
  assert.equal(result.heldDaysPastCutoff, 10);
  assert.deepEqual(held, [{ server_id: purging, joints: 1, blocking_joint_ids: joint.jointId, blocking_server_ids: blocker, days_past_cutoff: 10 }]);
  assert.equal(finished?.servers_held_by_joint, 1);
  assert.equal(finished?.servers_blocked, 1);
  assert.deepEqual(await jointLeft(joint), before, "nothing of a blocked joint is deleted");
  assert.equal(await purgedAt(purging), null);
}

test("a disconnected live peer's task-conversation copy still active: the joint is blocked, nothing of it deleted", async ({ seed }) => {
  const db = getDb();
  const joint = await seedJoint(seed, [{ status: "active" }, { status: "disconnected" }]);
  const [a, b] = joint.servers as [ServerId, ServerId];
  // The peer's copy soft-deleted by its disconnect; its task conversation under it left active (#wg-rbac:#115).
  const [task] = await db.insert(tasks).values({ channelId: joint.canonicalId, taskNumber: 1, title: "joint task", createdByType: "user", createdById: joint.owner.id }).returning();
  const peerCopy = joint.copies[2]!;
  const [taskCopy] = await db.insert(channels).values({ serverId: b, name: `task-${randomUUID().slice(0, 8)}`, type: "task", taskId: task!.id, parentChannelId: peerCopy }).returning();
  await insertMessage(taskCopy!.id, joint.owner.id, "in task");
  await close(a, daysAgo(40));
  await assertBlockedBy(joint, a, b, 1);
  assert.equal((await db.select({ id: channels.id }).from(channels).where(eq(channels.id, taskCopy!.id))).length, 1);

  // Soft-deleted as a disconnect does now: the next try deletes the joint, the task copy with it.
  await db.update(channels).set({ deletedAt: daysAgo(1) }).where(eq(channels.id, taskCopy!.id));
  await db.update(servers).set({ purgeLeaseUntil: null }).where(eq(servers.id, a));
  const retried = await purge(a);
  assert.equal(retried.outcome, "done");
  assert.equal(retried.counts.joints_deleted, 1);
  assert.deepEqual(await jointLeft(joint), gone);
  assert.equal((await db.select({ id: channels.id }).from(channels).where(eq(channels.id, taskCopy!.id))).length, 0);
});

test("a disconnected live peer's thread copy whose own projection stayed active: blocked (Ray, #55 5c85ed73)", async ({ seed }) => {
  const db = getDb();
  const joint = await seedJoint(seed, [{ status: "active" }, { status: "disconnected" }]);
  const [a, b] = joint.servers as [ServerId, ServerId];
  // The peer's top-level copy soft-deleted and disconnected; its thread copy and the thread's projection still active.
  const threadCopy = joint.copies[3]!;
  await db.update(channels).set({ deletedAt: null }).where(eq(channels.id, threadCopy));
  await db.update(jointChannelServers).set({ status: "active" }).where(eq(jointChannelServers.localChannelId, threadCopy));
  await close(a, daysAgo(40));
  await assertBlockedBy(joint, a, b, 1);
});

test("a peer closed under 30 days keeps the joint whatever its projection; closed longer, none of its copies blocks, an active thread projection included", async ({ seed }) => {
  const db = getDb();
  // Disconnected, not soft-deleted (marked-only), on a server closed 10 days ago: it keeps the joint (Tenny, #55 64111140).
  const joint = await seedJoint(seed, [{ status: "active" }, { status: "disconnected" }]);
  const [a, b] = joint.servers as [ServerId, ServerId];
  await db.update(channels).set({ deletedAt: null }).where(inArray(channels.id, [joint.copies[2]!, joint.copies[3]!]));
  await close(b, daysAgo(10));
  await close(a, daysAgo(40));
  const result = await purge(a);
  assert.equal(result.outcome, "done");
  assert.equal(result.counts.joints_deleted, undefined);
  assert.deepEqual(await jointLeft(joint), intact(2));

  // The peer closed 31 days ago, its thread copy live under an active projection: blocks nothing, the joint goes whole.
  const threadActive = await seedJoint(seed, [{ status: "active" }, { status: "disconnected" }]);
  const [c, d] = threadActive.servers as [ServerId, ServerId];
  await db.update(channels).set({ deletedAt: null }).where(eq(channels.id, threadActive.copies[3]!));
  await db.update(jointChannelServers).set({ status: "active" }).where(eq(jointChannelServers.localChannelId, threadActive.copies[3]!));
  await close(d, daysAgo(31));
  await close(c, daysAgo(40));
  await markPurged(d);
  const second = await purge(c);
  assert.equal(second.outcome, "done");
  assert.equal(second.counts.joints_deleted, 1);
  assert.deepEqual(await jointLeft(threadActive), gone);
});

test("an old-model joint, its canonical on an ordinary server: blocked while the canonical or a thread of it is live there", async ({ seed }) => {
  const db = getDb();
  const joint = await seedJoint(seed, [{ status: "active" }, { status: "disconnected" }], { storageKind: "normal" });
  const [a] = joint.servers as [ServerId, ServerId];
  await close(a, daysAgo(40));
  await assertBlockedBy(joint, a, joint.storage.id, 2);
  // The canonical soft-deleted, its thread still active (the replica's case): still blocked.
  await db.update(channels).set({ deletedAt: daysAgo(1) }).where(eq(channels.id, joint.canonicalId));
  await db.update(servers).set({ purgeLeaseUntil: null }).where(eq(servers.id, a));
  await assertBlockedBy(joint, a, joint.storage.id, 1);
  await db.update(channels).set({ deletedAt: daysAgo(1) }).where(eq(channels.id, joint.threadId));
  await db.update(servers).set({ purgeLeaseUntil: null }).where(eq(servers.id, a));
  assert.equal((await purge(a)).counts.joints_deleted, 1);
  assert.deepEqual(await jointLeft(joint), gone);
});

test("the plan step ends the joint's open invites before anything is drained; a blocked joint's stay open", async ({ seed }) => {
  const db = getDb();
  const invitesOf = async (joint: Joint, live: { id: string }) => {
    const [jointInvite] = await db.insert(jointChannelInvites).values({
      jointChannelId: joint.jointId, fromServerId: joint.servers[0]!, toServerId: live.id, invitedUserId: joint.owner.id, invitedByUserId: joint.owner.id,
      expiresAt: new Date(NOW.getTime() + 7 * DAY_MS),
    }).returning();
    const [external] = await db.insert(channelExternalInvites).values({
      channelId: joint.copies[0]!, hostServerId: joint.servers[0]!, email: `${randomUUID().slice(0, 8)}@example.com`, tokenHash: randomUUID(),
      invitedByUserId: joint.owner.id, origin: "external_invite", expiresAt: new Date(NOW.getTime() + 7 * DAY_MS),
    }).returning();
    return async () => ({
      joint: (await db.select({ status: jointChannelInvites.status }).from(jointChannelInvites).where(eq(jointChannelInvites.id, jointInvite!.id)))[0]?.status,
      external: (await db.select({ status: channelExternalInvites.status }).from(channelExternalInvites).where(eq(channelExternalInvites.id, external!.id)))[0]?.status,
    });
  };

  // Stopped by the message cap mid-joint: the invites already revoked, the joint not yet gone.
  const joint = await seedJoint(seed, [{ status: "active" }, { status: "disconnected" }]);
  const live = await seed.server({ owner: joint.owner });
  const statuses = await invitesOf(joint, live);
  await close(joint.servers[0]!, daysAgo(40));
  await deleteFor(joint.servers[0]!);
  const first = (await run({ messageCap: 2, messageBatch: 1 })).purged.find((entry) => entry.serverId === joint.servers[0])!;
  assert.equal(first.outcome, "stopped");
  assert.equal((await jointLeft(joint)).jointRows, 1, "the joint is still there");
  assert.deepEqual(await statuses(), { joint: "revoked", external: "revoked" });
  assert.equal(first.counts.joint_invites_revoked, 1);
  assert.equal(first.counts.joint_external_invites_revoked, 1);

  // Blocked by a live copy: its invites untouched.
  const blocked = await seedJoint(seed, [{ status: "active" }, { status: "disconnected" }]);
  await db.update(channels).set({ deletedAt: null }).where(eq(channels.id, blocked.copies[2]!));
  const blockedStatuses = await invitesOf(blocked, live);
  await close(blocked.servers[0]!, daysAgo(40));
  assert.equal((await purge(blocked.servers[0]!)).outcome, "blocked");
  assert.deepEqual(await blockedStatuses(), { joint: "pending", external: "pending" });
});

test("keptChannelsOf: the orphaned joints' channels in a constant number of queries, however many joints", async ({ seed }) => {
  const db = getDb();
  const queriesFor = async (serverId: ServerId) => {
    let n = 0;
    await db.transaction(async (tx) => {
      const counting = new Proxy(tx, {
        get(target, key, receiver) {
          const value = Reflect.get(target, key, receiver);
          if (key === "execute" || key === "select" || key === "selectDistinct") return (...args: unknown[]) => { n += 1; return (value as (...a: unknown[]) => unknown).apply(target, args); };
          return typeof value === "function" ? value.bind(target) : value;
        },
      });
      await keptChannelsOf(counting as typeof tx, serverId, NOW);
    });
    return n;
  };
  const one = await seedJoint(seed, [{ status: "active" }, { status: "disconnected" }]);
  const server = one.servers[0]!;
  const withOne = await queriesFor(server);
  // Two more orphaned joints the same server is in.
  for (let i = 0; i < 2; i++) {
    const more = await seedJoint(seed, [{ status: "active" }, { status: "disconnected" }]);
    await db.update(jointChannelServers).set({ serverId: server }).where(eq(jointChannelServers.serverId, more.servers[0]!));
  }
  assert.equal((await orphanedJointsOf(db, server, NOW)).length, 3);
  assert.equal(await queriesFor(server), withOne, "no query per joint");
});

test("two closed members, both copies marked-only (disconnected, not soft-deleted): the first purge removes the joint whole", async ({ seed }) => {
  const db = getDb();
  const joint = await seedJoint(seed, [{ status: "disconnected" }, { status: "disconnected" }]);
  const [a, b] = joint.servers as [ServerId, ServerId];
  // Marked-only: the projections disconnected, every copy (top-level and thread) left live.
  await db.update(channels).set({ deletedAt: null }).where(inArray(channels.id, joint.copies));
  await close(a, daysAgo(40));
  await close(b, daysAgo(40));
  // B's copies are a closed server's, disconnected: they keep nothing and block nothing (B given `delete` too, so
  // the flag holds nothing either). The first purge removes the joint whole, the other finds nothing left.
  await deleteFor(a, b);
  const both = await run();
  const [forA, forB] = [a, b].map((id) => both.purged.find((entry) => entry.serverId === id)!);
  assert.equal(forA.outcome, "done");
  assert.equal(forB.outcome, "done");
  assert.equal((forA.counts.joints_deleted ?? 0) + (forB.counts.joints_deleted ?? 0), 1);
  assert.equal((forA.counts.joints_blocked ?? 0) + (forB.counts.joints_blocked ?? 0), 0);
  assert.deepEqual(await jointLeft(joint), gone);
});

/**
 * Close A and B as the product does: DELETE /servers/:id (routes/servers.ts) calls deleteServer, whose
 * close_server stamps deleted_at with the database clock and whose mirror `retire` disconnects each server's
 * projections, the joint thread's with them since #18900 (joint thread copies are part of the joint's family).
 * Data closed before #18900 still holds active thread projections: `legacyActiveThreads` puts them back. The one adjustment, after the real close: both deleted_at are moved back (the test's superuser;
 * as the runtime only close_server writes them) to `aDays` and `bDays` before the fixture's run clock NOW, which is
 * itself in the past: the purge's finish checks the 30 days again on the database clock, so a run clock ahead of
 * the database's cannot finish a server.
 */
async function closeThroughProduct(joint: Joint, aDays: number, bDays: number, opts: { legacyActiveThreads?: boolean } = {}): Promise<void> {
  const db = getDb();
  const [a, b] = joint.servers as [ServerId, ServerId];
  assert.equal((await deleteServer(a, { deletedByUserId: joint.owner.id }))?.newlyDeleted, true);
  assert.equal((await deleteServer(b, { deletedByUserId: joint.owner.id }))?.newlyDeleted, true);
  const statusOf = async (jointId: string) => (await db.select({ status: jointChannelServers.status }).from(jointChannelServers)
    .where(eq(jointChannelServers.jointChannelId, jointId))).map((row) => row.status).sort();
  assert.deepEqual(await statusOf(joint.jointId), ["disconnected", "disconnected"], "closing disconnected both top-level projections");
  assert.deepEqual(await statusOf(joint.threadJointId), ["disconnected", "disconnected"], "closing disconnected both thread projections too (#18900)");
  if (opts.legacyActiveThreads) {
    // Data closed before #18900 (244 on production until #wg-rbac:#149's repair runs): the thread projections stayed active.
    await db.update(jointChannelServers).set({ status: "active" }).where(eq(jointChannelServers.jointChannelId, joint.threadJointId));
    assert.deepEqual(await statusOf(joint.threadJointId), ["active", "active"]);
  }
  await close(a, daysAgo(aDays));
  await close(b, daysAgo(bDays));
}

test("closed through the product (deleteServer): A 40 days, B 5 days; A's purge leaves the joint alone, B's after its 30 days deletes it whole, A's copies with it", async ({ seed }) => {
  const joint = await seedJoint(seed, [{ status: "active" }, { status: "active" }]);
  const [a, b] = joint.servers as [ServerId, ServerId];
  await closeThroughProduct(joint, 40, 5);

  const first = await purge(a);
  assert.equal(first.outcome, "done", "A's own purge proceeds");
  assert.equal(first.counts.joints_deleted, undefined);
  assert.deepEqual(await jointLeft(joint), intact(2), "B, closed under 30 days (its projections disconnected by the close), keeps the joint, A's copies included");
  assert.ok(await purgedAt(a));

  // 26 days later B is 31 days closed: B's purge deletes the joint.
  const second = await purge(b, {}, new Date(NOW.getTime() + 26 * DAY_MS));
  assert.equal(second.outcome, "done");
  assert.equal(second.counts.joints_deleted, 1);
  assert.deepEqual(await jointLeft(joint), gone, "canonical history, its thread, A's and B's copies: gone; the object queued");
});

test("closed through the product (deleteServer), thread projections left active as before #18900: A and B both over 30 days; the first purge deletes the joint whole, no deadlock", async ({ seed }) => {
  const joint = await seedJoint(seed, [{ status: "active" }, { status: "active" }]);
  const [a, b] = joint.servers as [ServerId, ServerId];
  await closeThroughProduct(joint, 40, 31, { legacyActiveThreads: true });

  // Both given `delete` (a closed member the flag holds would hold the joint, L7): one run purges both.
  await deleteFor(a, b);
  const both = await run();
  const [forA, forB] = [a, b].map((id) => both.purged.find((entry) => entry.serverId === id)!);
  assert.equal(forA.outcome, "done");
  assert.equal(forB.outcome, "done");
  assert.equal((forA.counts.joints_deleted ?? 0) + (forB.counts.joints_deleted ?? 0), 1);
  assert.deepEqual(await jointLeft(joint), gone, "canonical history, its thread, A's and B's copies: gone; the object queued");
});

/** Count mode (countServer, read-only) for one server at NOW: every count, and the joint_* ones apart. */
async function countJoints(serverId: ServerId) {
  const counts: Record<string, number> = {};
  await countServer(getDb(), serverId, [], counts, undefined, undefined, NOW);
  const joints = Object.fromEntries(Object.entries(counts).filter(([key]) => key.startsWith("joint_") || key.startsWith("joints_")));
  return { counts, joints };
}

const noJoints = {
  joints_orphaned: 0, joints_would_block: 0, joints_would_block_closed_peer: 0, joint_live_copies: 0,
  joint_channels: 0, joint_messages: 0, joint_tasks: 0, joint_attachments: 0, joint_attachment_objects: 0, joint_attachment_bytes: 0,
};

test("count mode: an orphaned joint's channels, messages, tasks and attachments, wherever they are; nothing deleted; the delete then removes exactly that", async ({ seed }) => {
  const db = getDb();
  const joint = await seedJoint(seed, [{ status: "active" }, { status: "active" }]);
  const [a, b] = joint.servers as [ServerId, ServerId];
  await db.insert(tasks).values({ channelId: joint.canonicalId, taskNumber: 1, title: "joint task", createdByType: "user", createdById: joint.owner.id });
  await close(a, daysAgo(40));
  await close(b, daysAgo(40));
  const before = await jointLeft(joint);

  // B closed 40 days, not purged, not given `delete`: it holds the joint (L7), counted as blocking, none of its content.
  assert.deepEqual((await countJoints(a)).joints, { ...noJoints, joints_orphaned: 1, joints_would_block: 1, joints_would_block_closed_peer: 1 });
  await markPurged(b);

  const { counts, joints } = await countJoints(a);
  assert.deepEqual(joints, {
    ...noJoints,
    joints_orphaned: 1,
    // Canonical, its thread, A's and B's copies of both.
    joint_channels: 6,
    // Canonical 2, thread 1, one in each member's copy.
    joint_messages: 5,
    joint_tasks: 1,
    joint_attachments: 1,
    joint_attachment_objects: 1,
    joint_attachment_bytes: 5,
  });
  assert.deepEqual(await jointLeft(joint), before, "count mode deletes nothing");

  // The delete removes what the count said: the server's own counts plus the joint's.
  const purged = await purge(a);
  assert.equal(purged.outcome, "done");
  assert.equal(purged.counts.joints_deleted, 1);
  assert.deepEqual(await jointLeft(joint), gone);
  assert.equal(purged.counts.messages_deleted ?? 0, counts.messages! + counts.joint_messages!);
  assert.equal(purged.counts.attachments_deleted ?? 0, counts.attachments! + counts.joint_attachments!);
  assert.equal(purged.counts.tasks_deleted ?? 0, counts.tasks! + counts.joint_tasks!);
  assert.equal(purged.counts.channels_deleted ?? 0, counts.channels! + counts.joint_channels!);
});

test("count mode: a joint an open server still sees is counted as blocking (the server would be held), none of its content", async ({ seed }) => {
  const db = getDb();
  const joint = await seedJoint(seed, [{ status: "active" }, { status: "disconnected" }]);
  const [a] = joint.servers as [ServerId, ServerId];
  // B, open, disconnected, its top-level copy still live: keeps nothing, blocks the delete.
  await db.update(channels).set({ deletedAt: null }).where(eq(channels.id, joint.copies[2]!));
  await close(a, daysAgo(40));
  const before = await jointLeft(joint);
  const { joints } = await countJoints(a);
  assert.deepEqual(joints, { ...noJoints, joints_orphaned: 1, joints_would_block: 1, joint_live_copies: 1 });
  assert.deepEqual(await jointLeft(joint), before);
});

test("count mode: a peer closed under 30 days keeps the joint: no orphaned joint, every joint count zero", async ({ seed }) => {
  const joint = await seedJoint(seed, [{ status: "active" }, { status: "active" }]);
  const [a, b] = joint.servers as [ServerId, ServerId];
  await close(a, daysAgo(40));
  await close(b, daysAgo(10));
  const { joints } = await countJoints(a);
  assert.deepEqual(joints, noJoints);
});

test("a closed member not purged and not given `delete` holds the joint (L7): nothing of it touched, the server's objects homed in it included; once the flag gives it `delete`, the joint goes whole, those objects with it", async ({ seed }) => {
  const db = getDb();
  const joint = await seedJoint(seed, [{ status: "active" }, { status: "active" }]);
  const [a, b] = joint.servers as [ServerId, ServerId];
  await close(a, daysAgo(40));
  await close(b, daysAgo(40));
  const before = await jointLeft(joint);
  const calls: Array<{ serverId: ServerId; keep: readonly string[] }> = [];
  const app = {
    id: "fake-app",
    purgeServer: async (serverId: ServerId, options: AppPurgeServerOptions) => {
      if (options.mode === "delete") calls.push({ serverId, keep: options.keepChannelIds ?? [] });
      return { remaining: false, counts: {} };
    },
  } as unknown as FirstPartyApp;
  // Where A's Artifacts in the joint can be homed: the joint's storage channels and A's copies.
  const homes = [joint.canonicalId, joint.threadId, joint.copies[0]!, joint.copies[1]!];

  const { result, blocked, held } = await withTracer(async (sink) => {
    const purged = await purge(a, { apps: [app] });
    return {
      result: purged,
      blocked: eventsNamed(sink, CLOSED_SERVER_PURGE_JOINT_BLOCKED_EVENT).map((event) => event.attrs),
      held: eventsNamed(sink, CLOSED_SERVER_PURGE_HELD_EVENT).map((event) => event.attrs),
    };
  });
  assert.equal(result.outcome, "blocked");
  assert.equal(result.counts.joints_blocked_closed_peer, 1);
  assert.equal(result.counts.joints_deleted, undefined);
  assert.deepEqual(result.blockedJoints, [{ jointId: joint.jointId, reason: "closed_peer_held", servers: [{ serverId: b, channels: 0 }] }]);
  assert.deepEqual(blocked, [{ server_id: a, joint_id: joint.jointId, blocking_server_id: b, reason: "closed_peer_held", live_channels: 0 }]);
  assert.equal(held.length, 1);
  assert.ok(calls.length > 0 && calls.every((call) => call.serverId === a && homes.every((id) => call.keep.includes(id))), "A's Artifacts in the held joint kept by the apps step");
  assert.deepEqual(await jointLeft(joint), before, "a held member's share of the joint stays");
  assert.equal(await purgedAt(a), null);
  assert.equal(await purgedAt(b), null);

  // The count says the same: the joint would block, and its channels are kept for the apps.
  const countKeeps: Array<readonly string[]> = [];
  const countApp = {
    id: "fake-app",
    purgeServer: async (_serverId: ServerId, options: AppPurgeServerOptions) => {
      if (options.mode === "count") countKeeps.push(options.keepChannelIds ?? []);
      return { remaining: false, counts: {} };
    },
  } as unknown as FirstPartyApp;
  const counts: Record<string, number> = {};
  await countServer(db, a, [countApp], counts, undefined, undefined, NOW);
  assert.equal(counts.joints_would_block_closed_peer, 1);
  assert.ok(countKeeps.length === 1 && homes.every((id) => countKeeps[0]!.includes(id)), "the count keeps them for the apps too");

  // The flag gives B `delete` too: the next run purges both, the joint deleted once, and A (blocked: it starts again
  // from the apps step) loses its objects homed in the joint, whichever of the two deletes the joint.
  await db.update(servers).set({ purgeLeaseUntil: null }).where(eq(servers.id, a));
  await deleteFor(a, b);
  calls.length = 0;
  const both = await run({ apps: [app] });
  const [forA, forB] = [a, b].map((id) => both.purged.find((entry) => entry.serverId === id)!);
  assert.equal(forA.claimedState, "apps", "a blocked server starts again from the apps step");
  assert.equal(forA.outcome, "done");
  assert.equal(forB.outcome, "done");
  assert.equal((forA.counts.joints_deleted ?? 0) + (forB.counts.joints_deleted ?? 0), 1);
  assert.ok(calls.some((call) => call.serverId === a && homes.every((id) => !call.keep.includes(id))), "A's objects homed in the joint deleted");
  assert.deepEqual(await jointLeft(joint), gone);
});

test("a joint an open server still sees (L6): the apps step keeps the server's objects homed in it; the joint step deletes them only with the joint", async ({ seed }) => {
  const db = getDb();
  const joint = await seedJoint(seed, [{ status: "active" }, { status: "disconnected" }]);
  const [a, b] = joint.servers as [ServerId, ServerId];
  // The peer (open) still sees its thread copy under an active projection: the joint blocks.
  const threadCopy = joint.copies[3]!;
  await db.update(channels).set({ deletedAt: null }).where(eq(channels.id, threadCopy));
  await db.update(jointChannelServers).set({ status: "active" }).where(eq(jointChannelServers.localChannelId, threadCopy));
  await close(a, daysAgo(40));
  const calls: Array<{ serverId: ServerId; keep: readonly string[] }> = [];
  const app = {
    id: "fake-app",
    purgeServer: async (serverId: ServerId, options: AppPurgeServerOptions) => {
      if (options.mode === "delete") calls.push({ serverId, keep: options.keepChannelIds ?? [] });
      return { remaining: false, counts: {} };
    },
  } as unknown as FirstPartyApp;

  // What the visibility readers and the apps step are told: the blocked joint's storage channels (canonical, its
  // thread) and A's copies are kept, as for a joint A is still in.
  const homes = [joint.canonicalId, joint.threadId, joint.copies[0]!, joint.copies[1]!];
  const kept = await keptChannelsOf(db, a, NOW);
  assert.deepEqual(kept.orphanedJoints.map((orphaned) => orphaned.jointId), [joint.jointId]);
  assert.deepEqual(homes.filter((id) => !kept.apps.includes(id)), [], "a blocked joint's channels stay in apps");

  const first = await purge(a, { apps: [app] });
  assert.equal(first.outcome, "blocked");
  assert.equal(first.counts.joints_blocked_live_copy, 1);
  assert.ok(calls.length > 0 && calls.every((call) => call.serverId === a && homes.every((id) => call.keep.includes(id))), "A's Artifacts in the blocked joint kept");

  // The peer's copy gone: the retry (from the channels step) deletes A's objects homed in the joint, then the joint.
  await db.update(channels).set({ deletedAt: daysAgo(1) }).where(eq(channels.id, threadCopy));
  await db.update(servers).set({ purgeLeaseUntil: null }).where(eq(servers.id, a));
  calls.length = 0;
  const retried = await purge(a, { apps: [app] });
  assert.equal(retried.outcome, "done");
  assert.equal(retried.counts.joints_deleted, 1);
  assert.ok(calls.some((call) => call.serverId === a && joint.all.every((id) => !call.keep.includes(id))), "the joint step purges A's own objects homed in it");
  assert.deepEqual(await jointLeft(joint), gone);
  void b;
});

test("two orphaned joints, one deletable and one a held closed member blocks: deleting the first keeps what of the server is homed in the second (Tenny, #55 f6b428d6)", async ({ seed }) => {
  const db = getDb();
  // J1: A and a live disconnected peer: nothing keeps or blocks it.
  const j1 = await seedJoint(seed, [{ status: "active" }, { status: "disconnected" }]);
  const a = j1.servers[0]!;
  // J2: A (moved in as J2's first member) and C, closed 40 days, not given `delete`: it holds J2.
  const j2 = await seedJoint(seed, [{ status: "active" }, { status: "active" }]);
  const c = j2.servers[1]!;
  await db.update(jointChannelServers).set({ serverId: a }).where(eq(jointChannelServers.serverId, j2.servers[0]!));
  await db.update(jointChannels).set({ createdByServerId: a }).where(inArray(jointChannels.id, [j2.jointId, j2.threadJointId]));
  // The server J2 was seeded on (its copies' channels stay there) closed and purged long ago: no member, no live copy.
  await close(j2.servers[0]!, daysAgo(90));
  await markPurged(j2.servers[0]!);
  await close(a, daysAgo(40));
  await close(c, daysAgo(40));
  const calls: Array<{ serverId: ServerId; keep: readonly string[] }> = [];
  const app = {
    id: "fake-app",
    purgeServer: async (serverId: ServerId, options: AppPurgeServerOptions) => {
      if (options.mode === "delete") calls.push({ serverId, keep: options.keepChannelIds ?? [] });
      return { remaining: false, counts: {} };
    },
  } as unknown as FirstPartyApp;
  const j2Homes = [j2.canonicalId, j2.threadId];

  const result = await purge(a, { apps: [app] });
  assert.equal(result.outcome, "blocked");
  assert.equal(result.counts.joints_deleted, 1, "J1 deleted");
  assert.equal(result.counts.joints_blocked_closed_peer, 1, "J2 held");
  assert.deepEqual(await jointLeft(j1), gone);
  const forA = calls.filter((call) => call.serverId === a);
  assert.ok(forA.some((call) => j1.all.every((id) => !call.keep.includes(id))), "the joint step purged A's objects in J1");
  assert.ok(forA.length >= 2 && forA.every((call) => j2Homes.every((id) => call.keep.includes(id))), "every pass, the apps step's and J1's, keeps J2");
});
