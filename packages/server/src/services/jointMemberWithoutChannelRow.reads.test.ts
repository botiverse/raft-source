/**
 * The Activity, followed-thread, sidebar and admin reads of a joint copy ask J
 * membership (humanChannelMembership), not a channel_humans (CH) row: the
 * peer, in J from creation, has no CH row on B's copy and sees the joint, its
 * thread and its task conversation; `stale`, with a CH row on B's copy but
 * not in J, sees none of them (seedJointMemberWithoutChannelRow).
 */
import { dbTest as test } from "../test/integration/dbTest";
import assert from "node:assert/strict";
import { and, eq } from "drizzle-orm";
import type { Database } from "../db";
import { channelHumans, serverMembers, threadFollows, userChannelInboxStates, userChannelReadCursors } from "../db/schema";
import { seedJointMemberWithoutChannelRow as seedJoint } from "../test/jointMemberWithoutChannelRowFixture";
import { installRisingWaveReadReferences, uninstallRisingWaveReadReferences } from "../test/risingWaveReadReference";
import { __testUnifiedChainTransition } from "../db/risingwave";
import {
  __testRisingWaveInbox,
  getActivityUnreadTotalsBatch,
  getDoneInboxItems,
  getFollowedThreads,
  getInboxItems,
  getUnreadSummary,
  listServerJointConnections,
  loadFollowedThreads,
} from "./channelService";
import { getSanitizedMemberSidebarOrder } from "./serverService";
import type { DbQueryTracer } from "../tracing/dbQueryTrace";

type Joint = Awaited<ReturnType<typeof seedJoint>>;

/** `stale` follows the joint thread and task conversation too, as the peer does. */
async function staleFollows(db: Database, j: Joint) {
  const [thread, task] = j.children;
  await db.insert(threadFollows).values([
    { threadChannelId: thread!.local.id, followerType: "user", followerId: j.stale.id, reason: "manual", parentMessageId: j.top.id },
    { threadChannelId: task!.local.id, followerType: "user", followerId: j.stale.id, reason: "manual", parentTaskId: task!.storage.taskId! },
  ]);
}

/** A stand-in RisingWave for one test, the reference views back afterwards. */
async function withRisingWave<T>(query: (text: string, values: unknown[]) => unknown, work: () => Promise<T>): Promise<T> {
  uninstallRisingWaveReadReferences();
  __testUnifiedChainTransition.reset();
  __testRisingWaveInbox.set({
    getPool: () => ({} as never),
    query: (async (_pool: unknown, text: string, values?: unknown[]) => ({ result: { rows: query(text, values ?? []) } })) as never,
  });
  try {
    return await work();
  } finally {
    __testRisingWaveInbox.reset();
    installRisingWaveReadReferences();
  }
}

test("Activity on RisingWave: a joint thread's parent (B's copy) is visible to a J member without a CH row, not to a stale CH holder (#3)", async ({ db, seed }) => {
  const j = await seedJoint(db, seed);
  const page = {
    kind: null, totalCount: 0, totalUnreadCount: 0, activeUnreadCount: 0,
    groupChannelIds: [], groupChannelNames: [], groupChannelTypes: [], groupCounts: [], groupLastActivityAts: [],
  };
  const excludedFor = async (userId: string) => {
    const calls: unknown[][] = [];
    await withRisingWave((_text, values) => {
      calls.push(values);
      return [{ ...page, threadParentChannelIds: calls.length === 1 ? [j.target.id] : null }];
    }, () => getInboxItems(j.b.id, userId, { filter: "all" }));
    return calls.length === 1 ? [] : (calls[1]![7] as string[]);
  };
  assert.deepEqual(await excludedFor(j.peer.id), [], "the peer's joint thread parent stays");
  assert.deepEqual(await excludedFor(j.stale.id), [j.target.id], "a CH row without J is no membership");

  const badgeFor = (userId: string) => withRisingWave(() => [
    { arm: "total", serverId: j.b.id, parentChannelId: null, unreadCount: 20, readSeq: null },
    { arm: "parent", serverId: j.b.id, parentChannelId: j.target.id, unreadCount: 5, readSeq: null },
  ], async () => (await getActivityUnreadTotalsBatch([{ serverId: j.b.id }], userId)).get(j.b.id));
  assert.deepEqual(await badgeFor(j.peer.id), { totalUnreadCount: 20, activeUnreadCount: 20 }, "the joint thread's unread counts for the peer");
  assert.deepEqual(await badgeFor(j.stale.id), { totalUnreadCount: 15, activeUnreadCount: 15 });
});

test("followed threads and task conversations: listed for a J member without a CH row, on the RW and legacy paths; never for a stale CH holder (#4)", async ({ db, seed }) => {
  const j = await seedJoint(db, seed);
  await staleFollows(db, j);
  const [thread, task] = j.children;
  const ids = (threads: Array<{ threadChannelId: string }>) => threads.map((t) => t.threadChannelId).sort();

  assert.deepEqual(ids(await getFollowedThreads(j.b.id, j.peer.id)), [thread!.local.id], "RW path");
  assert.deepEqual(ids(await getFollowedThreads(j.b.id, j.peer.id, undefined, { forceLegacyPath: true })), [thread!.local.id], "legacy joint query");
  const withTasks = await loadFollowedThreads(j.b.id, j.peer.id, undefined, { includeTaskConversations: true });
  assert.deepEqual(ids(withTasks.threads), [thread!.local.id, task!.local.id].sort(), "the joint task conversation too");

  assert.deepEqual(await getFollowedThreads(j.b.id, j.stale.id), []);
  assert.deepEqual(await getFollowedThreads(j.b.id, j.stale.id, undefined, { forceLegacyPath: true }), []);
  assert.deepEqual((await loadFollowedThreads(j.b.id, j.stale.id, undefined, { includeTaskConversations: true })).threads, []);
});

test("Activity on Postgres (search, guests, authority reads): the joint chat, its thread and its task for a J member without a CH row; nothing for a stale CH holder (#5)", async ({ db, seed }) => {
  const j = await seedJoint(db, seed);
  await staleFollows(db, j);
  const [thread, task] = j.children;
  const rows = async (userId: string, filter: "all" | "unread") =>
    (await getInboxItems(j.b.id, userId, { filter, forcePostgres: true })).items
      .map((item) => (item.kind === "thread" || item.kind === "task" ? `${item.kind}:${item.threadChannelId}` : `${item.kind}:${item.channelId}`))
      .sort();
  const expected = [`channel:${j.target.id}`, `thread:${thread!.local.id}`, `task:${task!.local.id}`].sort();
  assert.deepEqual(await rows(j.peer.id, "all"), expected);
  assert.deepEqual(await rows(j.peer.id, "unread"), expected);
  assert.deepEqual(await rows(j.stale.id, "all"), []);
  assert.deepEqual(await rows(j.stale.id, "unread"), []);
});

test("marked unread: a joint copy a J member without a CH row marked unread shows; a stale CH holder's does not (#6)", async ({ db, seed }) => {
  const j = await seedJoint(db, seed);
  for (const userId of [j.peer.id, j.stale.id]) {
    // Read up to the latest message, then Mark as Unread with nothing countable.
    await db.insert(userChannelReadCursors).values({ userId, channelId: j.target.id, lastReadSeq: 1000, markedUnread: true });
  }
  // A private channel of B the outsider marked unread: the common case, no joint.
  const room = await seed.channel({ server: j.b, members: [j.outsider, j.peer], visibility: "private" });
  await seed.message({ channel: room, author: j.peer, content: "private" });
  await db.insert(userChannelReadCursors).values({ userId: j.outsider.id, channelId: room.id, lastReadSeq: 1000, markedUnread: true });
  const marked = async (userId: string, channelId: string) => {
    const steps: string[] = [];
    const traceQuery: DbQueryTracer = (name, work) => { steps.push(name); return work(); };
    const readState = (await getUnreadSummary(j.b.id, userId, { traceQuery }))[channelId]?.readState;
    return {
      marked: readState?.kind === "present" && readState.markedUnread === true,
      steps: steps.filter((name) => name.startsWith("channels.marked_unread")),
    };
  };
  // A marked joint copy costs a second step, which asks J for that id only.
  assert.deepEqual(await marked(j.peer.id, j.target.id), {
    marked: true, steps: ["channels.marked_unread_scopes", "channels.marked_unread_joint_scopes"],
  });
  assert.deepEqual(await marked(j.stale.id, j.target.id), {
    marked: false, steps: ["channels.marked_unread_scopes", "channels.marked_unread_joint_scopes"],
  });
  // No marked joint copy: the one marked-rows query, no joint resolution.
  assert.deepEqual(await marked(j.outsider.id, room.id), { marked: true, steps: ["channels.marked_unread_scopes"] });
});

test("Done: a joint copy a J member without a CH row marked done is listed; a stale CH holder's is not (#7)", async ({ db, seed }) => {
  const j = await seedJoint(db, seed);
  for (const userId of [j.peer.id, j.stale.id]) {
    await db.insert(userChannelInboxStates).values({ userId, channelId: j.target.id, doneAt: new Date() });
  }
  assert.deepEqual((await getDoneInboxItems(j.b.id, j.peer.id)).items.map((item) => ("channelId" in item ? item.channelId : item.threadChannelId)), [j.target.id]);
  assert.deepEqual((await getDoneInboxItems(j.b.id, j.stale.id)).items, []);
});

test("sidebar order and legacy pins keep a joint copy for a J member without a CH row, drop it for a stale CH holder (#10)", async ({ db, seed }) => {
  const j = await seedJoint(db, seed);
  for (const userId of [j.peer.id, j.stale.id]) {
    await db.update(serverMembers).set({ sidebarChannelOrder: [j.target.id], pinnedChannelIds: [j.target.id] })
      .where(and(eq(serverMembers.serverId, j.b.id), eq(serverMembers.userId, userId)));
  }
  const peer = await getSanitizedMemberSidebarOrder(j.b.id, j.peer.id);
  assert.deepEqual(peer?.channelOrder, [j.target.id]);
  assert.deepEqual(peer?.pinnedChannelIds, [j.target.id]);
  const stale = await getSanitizedMemberSidebarOrder(j.b.id, j.stale.id);
  assert.deepEqual(stale?.channelOrder, []);
  assert.deepEqual(stale?.pinnedChannelIds, []);
});

test("joint connections: a copy's memberCount and isMember count J members entering there, not CH rows (#11)", async ({ db, seed }) => {
  const j = await seedJoint(db, seed);
  // The owner keeps J without a row here; the stale holder keeps a row without J.
  await db.delete(channelHumans).where(and(eq(channelHumans.channelId, j.target.id), eq(channelHumans.userId, j.owner.id)));
  const row = async (userId: string) => (await listServerJointConnections(j.b.id, userId)).find((c) => c.channelId === j.target.id);
  const peerView = await row(j.peer.id);
  assert.equal(peerView?.memberCount, 2, "owner and peer, neither with a row here");
  assert.equal(peerView?.isMember, true);
  assert.equal((await row(j.stale.id))?.isMember, false);
});
