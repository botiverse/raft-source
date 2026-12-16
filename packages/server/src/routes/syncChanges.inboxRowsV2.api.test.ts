import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { eq, sql } from "drizzle-orm";
import {
  SYNC_CAPABILITY_INBOX_ROW,
  SYNC_CAPABILITY_INBOX_ROW_V2,
  type SyncChange,
  type SyncChangesResponse,
  type SyncInboxRowChange,
} from "@botiverse/raft-shared";
import { createApiTest } from "../test/integration/apiTest";
import { type Database } from "../db/index";
import { seedJointChannel } from "../test/integration/jointFixture";
import { featureFlags, tasks, userChannelReadCursors } from "../db/schema";
import { addHuman, archiveChannel, followThreadChannelForUser, getOrCreateThread, releaseSaveFollow, removeHuman, unarchiveChannel, unfollowThread, updateChannel, type InboxItem } from "../services/channelService";
import * as taskService from "../services/taskService";
import { createTaskConversationsInTransaction } from "../services/taskConversationService";
import { createMessage } from "../services/messageService";
import { ACTIVITY_STREAM_ONLY_FEATURE_FLAG_KEY } from "../services/featureFlagService";
import { seedBoundGuest } from "../test/guestFixture";
import { getHistoryCutoff, getServerPlan } from "../services/planService";
import { parseSyncChangesCursor } from "../services/syncChanges";
import { writeReadModelHeartbeat } from "../services/readModelHeartbeat";
import { __setSyncInboxHoldMsForTests, __setSyncInboxTargetLatestForTests, SYNC_INBOX_ROWS_PER_PULL } from "../services/syncInboxRows";

// GET /api/sync/changes?capabilities=inbox_row.v2 (#raft-architecture:#67 §0,
// §3; server step 2, #raft-architecture:#69): `inboxRows` on every answer
// (off / held / ok with excludes), `historyCutoff`, and `not_listed` deletes,
// which a v1 pull never gets. Each answer is checked against the shared
// contract case that consumes it (packages/shared/contract-cases/activity-row,
// rule sync_inbox_pull): the server sends what the case's pull step says.

const test = createApiTest();

type Client = { get(path: string): Promise<Response> };
type Body = SyncChangesResponse & Record<string, unknown>;

/**
 * A v2 pull's log re-reads go only for the rows the read model's heartbeat
 * covers (#70): Postgres (the RisingWave stand-in here) is never behind, so a
 * heartbeat written just before the pull covers every committed change. The
 * heartbeat gate's own tests (`heartbeat` below) pull without one.
 */
async function sync(client: Client, since: string | undefined, version: 1 | 2, options: { heartbeat?: boolean } = {}): Promise<Body> {
  if (version === 2 && options.heartbeat !== false) await writeReadModelHeartbeat({ minGapMs: 0 });
  const query = new URLSearchParams();
  if (since !== undefined) query.set("since", since);
  query.set("capabilities", version === 2 ? SYNC_CAPABILITY_INBOX_ROW_V2 : SYNC_CAPABILITY_INBOX_ROW);
  const res = await client.get(`/api/sync/changes?${query}`);
  assert.equal(res.status, 200, await res.clone().text());
  return await res.json() as Body;
}

async function inboxRow(client: Client, id: string): Promise<InboxItem | undefined> {
  const res = await client.get(`/api/channels/inbox?ids=${id}`);
  assert.equal(res.status, 200, await res.clone().text());
  return (await res.json() as { items: InboxItem[] }).items[0];
}

async function streamOnlyFlag(db: Database, enabled: boolean) {
  await db.insert(featureFlags).values({ key: ACTIVITY_STREAM_ONLY_FEATURE_FLAG_KEY, enabled, defaultEnabled: true, randomizationUnit: "server", salt: "activity-stream-only" })
    .onConflictDoUpdate({ target: featureFlags.key, set: { enabled } });
}

async function setReadCursor(db: Database, userId: string, channelId: string, lastReadSeq: number) {
  await db.insert(userChannelReadCursors).values({ userId, channelId, lastReadSeq })
    .onConflictDoUpdate({ target: [userChannelReadCursors.userId, userChannelReadCursors.channelId], set: { lastReadSeq } });
}

const inboxRows = (body: Body) => body.changes.filter((change): change is SyncInboxRowChange & SyncChange => change.entity === "inbox_row");
const rowsOf = (body: Body, id: string) => inboxRows(body).filter((change) => change.id === id.toLowerCase());
const withoutSeq = (changes: readonly SyncChange[]) => changes.map(({ seq: _seq, ...rest }) => rest);

// The shared contract cases (rule sync_inbox_pull): what a client is checked against.
type CasePullStep = {
  act: string;
  inboxRows?: { version: number; state: string; excludes?: string[] };
  changes: Array<{ op: string; id: string; position?: string | null; reason?: string }>;
  retryAfterMs?: number;
  historyCutoff?: string | null;
};
function casePullStep(caseId: string, index = 0): CasePullStep {
  const file = new URL(`../../../shared/contract-cases/activity-row/cases/${caseId}.json`, import.meta.url);
  const contractCase = JSON.parse(readFileSync(file, "utf8")) as { id: string; steps: CasePullStep[] };
  assert.equal(contractCase.id, caseId);
  const step = contractCase.steps[index];
  assert.ok(step && step.act === "pull", `${caseId} step ${index} is a pull`);
  return step;
}

/** The answer states what the case's pull step states: `inboxRows` (its keys), a `historyCutoff` when it has one, its delete changes' shape. */
function expectServedAsCase(body: Body, caseId: string, index = 0, ids: Record<string, string> = {}) {
  const step = casePullStep(caseId, index);
  if (step.inboxRows) {
    assert.ok(body.inboxRows, `${caseId}: the answer states inboxRows`);
    for (const [key, value] of Object.entries(step.inboxRows)) {
      assert.deepEqual((body.inboxRows as Record<string, unknown>)[key], value, `${caseId}: inboxRows.${key}`);
    }
  }
  if (step.historyCutoff !== undefined) {
    assert.equal(typeof body.historyCutoff, "string", `${caseId}: a historyCutoff`);
    assert.equal(new Date(body.historyCutoff as string).toISOString(), body.historyCutoff, `${caseId}: ISO 8601, as the case's`);
  }
  for (const change of step.changes.filter((c) => c.op === "delete")) {
    const id = ids[change.id];
    assert.ok(id, `${caseId}: the test names the case's row ${change.id}`);
    assert.deepEqual(withoutSeq(rowsOf(body, id)), [{ entity: "inbox_row", id: id.toLowerCase(), op: "delete", position: change.position, reason: change.reason }], `${caseId}: ${JSON.stringify(body.changes)}`);
  }
}

/** A thread under `parent` with a reply, followed by `viewer`, with an unread reply: one Activity row. */
async function followedThread(parent: { id: string }, author: { id: string }, viewer: { id: string }) {
  const root = await createMessage(parent.id, "user", author.id, "a root");
  const thread = await getOrCreateThread(root.id, author.id, "user");
  await createMessage(thread.id, "user", author.id, "a reply");
  assert.equal(await followThreadChannelForUser(viewer.id, thread.id), true, "control: followed");
  await createMessage(thread.id, "user", author.id, "an unread reply");
  return thread;
}

test("inboxRows on every v2 answer: off for a guest (list mode), ok with excludes and the viewer's historyCutoff; a v1 answer has neither", async ({ seed, db, http }) => {
  const owner = await seed.human();
  const peer = await seed.human();
  const guest = await seed.human();
  const server = await seed.server({ owner, members: [peer, guest] });
  const channel = await seed.channel({ server, members: [owner, peer, guest] });
  await seedBoundGuest({ serverId: server.id, userId: guest.id, channelId: channel.id }, db);
  const guestClient = http.as(guest, server);
  const client = http.as(owner, server);

  // A guest's Activity is not served: off, on the first pull and every later one; the cursor goes on for the other entities.
  const first = await sync(guestClient, undefined, 2);
  expectServedAsCase(first, "pull_state_off_list_mode", 0);
  expectServedAsCase(first, "pull_state_ok_after_off_bootstraps", 0);
  assert.deepEqual(first.inboxRows, { version: 2, state: "off", streamOnly: false });
  assert.equal("historyCutoff" in first, false, "off: no history window");
  assert.equal(parseSyncChangesCursor(first.cursor)!.messages, null, "off: the non-capable response");
  await seed.message({ channel, author: peer, content: "news" });
  const later = await sync(guestClient, first.cursor, 2);
  expectServedAsCase(later, "pull_state_off_list_mode", 2);
  assert.deepEqual(inboxRows(later), []);

  // A member: ok, with the rows it says nothing about and the history window.
  const start = await sync(client, undefined, 2);
  await seed.message({ channel, author: peer, content: "more news" });
  const on = await sync(client, start.cursor, 2);
  expectServedAsCase(on, "pull_state_ok_after_off_bootstraps", 1);
  expectServedAsCase(on, "pull_excludes_keeps_joint_and_object_rows", 0);
  expectServedAsCase(on, "pull_history_cutoff_drops_older_rows", 0);
  const cutoff = getHistoryCutoff(await getServerPlan(server.id));
  assert.ok(cutoff, "control: the default plan has a history window");
  assert.ok(Math.abs(Date.parse(on.historyCutoff as string) - cutoff.getTime()) < 60_000, "the viewer's plan's cutoff");
  assert.deepEqual(start.inboxRows, { version: 2, state: "ok", excludes: ["joint", "object"], streamOnly: false }, "a first pull too");

  // v1: exactly as before, no statement.
  const v1 = await sync(client, on.cursor, 1);
  assert.equal("inboxRows" in v1, false);
  assert.equal("historyCutoff" in v1, false);
});

test("inboxRows.streamOnly on every v2 answer (off, held, ok) from activity_stream_only_v0 for the viewer's server; false while it is off; never on a v1 answer", async ({ seed, db, http }) => {
  const owner = await seed.human();
  const peer = await seed.human();
  const server = await seed.server({ owner, members: [peer] });
  const channel = await seed.channel({ server, members: [owner, peer] });
  const guest = await seed.human();
  await seedBoundGuest({ serverId: server.id, userId: guest.id, channelId: channel.id }, db);
  const guestClient = http.as(guest, server);
  const client = http.as(owner, server);

  // Stream-only absent: off for a guest, ok for a member, streamOnly false on both (an absent flag is off).
  const absent = await sync(guestClient, undefined, 2);
  assert.deepEqual(absent.inboxRows, { version: 2, state: "off", streamOnly: false });
  const start = await sync(client, undefined, 2);
  assert.deepEqual(start.inboxRows, { version: 2, state: "ok", excludes: ["joint", "object"], streamOnly: false });

  // Stream-only on: stated on a guest's off answer too (the client stays in list mode).
  await streamOnlyFlag(db, true);
  const offAnswer = await sync(guestClient, absent.cursor, 2);
  expectServedAsCase(offAnswer, "stream_only_off_state_stays_list_mode", 0);
  assert.deepEqual(offAnswer.inboxRows, { version: 2, state: "off", streamOnly: true });

  // A member: ok with streamOnly true.
  const on = await sync(client, start.cursor, 2);
  expectServedAsCase(on, "stream_only_reconnect_pulls_no_list_read", 1);
  assert.deepEqual(on.inboxRows, { version: 2, state: "ok", excludes: ["joint", "object"], streamOnly: true });

  // Held: still stated.
  const latest = await seed.message({ channel, author: peer, content: "news" });
  await setReadCursor(db, owner.id, channel.id, Number(latest.seq) - 1);
  __setSyncInboxTargetLatestForTests(() => { throw new Error("rw down"); });
  try {
    const held = await sync(client, on.cursor, 2);
    expectServedAsCase(held, "stream_only_held_keeps_rows_and_totals_no_list_read", 0);
    assert.deepEqual(held.inboxRows, { version: 2, state: "held", streamOnly: true });
  } finally {
    __setSyncInboxTargetLatestForTests(null);
  }

  // v1 with stream-only on: exactly as before, no statement.
  const v1 = await sync(client, on.cursor, 1);
  assert.equal("inboxRows" in v1, false);

  // Turned off (the kill switch): the next v2 answer says false.
  await streamOnlyFlag(db, false);
  const killed = await sync(client, on.cursor, 2);
  expectServedAsCase(killed, "stream_only_flag_off_returns_to_list_mode", 0);
  assert.equal(killed.inboxRows?.state, "ok");
  assert.equal(killed.inboxRows?.streamOnly, false);
});

test("held: a rows read that fails answers state held with `since` unchanged; then ok", async ({ seed, db, http }) => {
  const owner = await seed.human();
  const peer = await seed.human();
  const server = await seed.server({ owner, members: [peer] });
  const channel = await seed.channel({ server, members: [owner, peer] });
  const client = http.as(owner, server);
  const start = await sync(client, undefined, 2);
  const latest = await seed.message({ channel, author: peer, content: "news" });
  await setReadCursor(db, owner.id, channel.id, Number(latest.seq) - 1);
  __setSyncInboxTargetLatestForTests(() => { throw new Error("rw down"); });
  try {
    const held = await sync(client, start.cursor, 2);
    expectServedAsCase(held, "pull_held_keeps_cursor", 0);
    assert.equal(held.cursor, start.cursor, "since unchanged");
    assert.deepEqual(held.changes, []);
    assert.equal(held.retryAfterMs, casePullStep("pull_held_keeps_cursor", 0).retryAfterMs, "a log change waits: the fast retry");
    assert.equal("historyCutoff" in held, false, "a held answer speaks for no row");
  } finally {
    __setSyncInboxTargetLatestForTests(null);
  }
  const ok = await sync(client, start.cursor, 2);
  expectServedAsCase(ok, "pull_held_keeps_cursor", 2);
  assert.equal(rowsOf(ok, channel.id).at(-1)?.op, "upsert");
});

test("not_listed: a follow that ends (unsaved, its one reason) takes the thread out of the Activity: v2 a not_listed delete, v1 no delete; a plain unfollow keeps the row (Activity All lists it until Done)", async ({ seed, db, http }) => {
  const owner = await seed.human();
  const peer = await seed.human();
  const server = await seed.server({ owner, members: [peer] });
  const channel = await seed.channel({ server, members: [owner, peer] });
  const thread = await followedThread(channel, peer, owner);
  const client = http.as(owner, server);
  assert.ok(await inboxRow(client, thread.id), "control: the followed thread is an Activity row");
  let v2Cursor = (await sync(client, undefined, 2)).cursor;
  const v1Start = await sync(client, undefined, 1);

  // Unfollowed, not Done: still listed, so its row, not a delete.
  await unfollowThread(owner.id, thread.id);
  const listed = await inboxRow(client, thread.id);
  assert.ok(listed, "control: an unfollowed thread stays in Activity All");
  const unfollowed = await sync(client, v2Cursor, 2);
  assert.deepEqual(withoutSeq(rowsOf(unfollowed, thread.id)), [{ entity: "inbox_row", id: thread.id, op: "upsert", row: listed, source: "log" }]);
  v2Cursor = unfollowed.cursor;

  // Followed again for saving only, then unsaved: the follow row goes, and the row with it.
  await followThreadChannelForUser(owner.id, thread.id);
  await db.execute(sql`UPDATE thread_follows SET reason = 'saved' WHERE thread_channel_id = ${thread.id}::uuid AND follower_type = 'user' AND follower_id = ${owner.id}::uuid`);
  v2Cursor = (await sync(client, v2Cursor, 2)).cursor;
  assert.equal(await releaseSaveFollow(db, owner.id, thread.id), true, "control: the follow is released");
  assert.equal(await inboxRow(client, thread.id), undefined, "control: no longer listed");
  const released = await sync(client, v2Cursor, 2);
  expectServedAsCase(released, "pull_not_listed_delete_removes_row", 0, { t: thread.id });

  const v1 = await sync(client, v1Start.cursor, 1);
  assert.equal(inboxRows(v1).some((change) => change.op === "delete" && (change.reason as string) === "not_listed"), false, "v1 never gets not_listed");
  assert.deepEqual(rowsOf(v1, thread.id).filter((change) => change.op === "delete"), [], "v1: no delete for it");
});
test("not_listed: a deleted task's conversation row (its conversation is retired, no task change names it); v1 nothing", async ({ seed, db, http }) => {
  const owner = await seed.human();
  const peer = await seed.human();
  const server = await seed.server({ owner, members: [peer] });
  const channel = await seed.channel({ server, members: [owner, peer] });
  const { tasks: [task] } = await taskService.createTasks(channel.id, "user", peer.id, [{ title: "Delete me" }]);
  assert.ok(task);
  const created = await createTaskConversationsInTransaction(db, { tasks: [{ id: task.id, channelId: channel.id }], storageChannel: { id: channel.id, serverId: server.id, type: "channel" }, initiatingServerId: server.id });
  const conversationId = created.get(task.id)?.canonicalChannelId
    ?? (await db.execute(sql`SELECT id::text AS id FROM channels WHERE task_id = ${task.id}::uuid AND type = 'task'`)).rows.map((row) => (row as { id: string }).id)[0];
  assert.ok(conversationId, "control: the task has a conversation");
  await createMessage(conversationId, "user", peer.id, "on the task");
  assert.equal(await followThreadChannelForUser(owner.id, conversationId), true);
  await createMessage(conversationId, "user", peer.id, "unread on the task");
  const client = http.as(owner, server);
  assert.ok(await inboxRow(client, conversationId), "control: the task conversation is an Activity row");
  const v2Start = await sync(client, undefined, 2);
  const v1Start = await sync(client, undefined, 1);

  const owned = await taskService.resolveTaskById(task.id);
  assert.ok(owned);
  await taskService.deleteTaskByOwner(owned);
  assert.equal(await inboxRow(client, conversationId), undefined, "control: gone from the Activity");

  const v2 = await sync(client, v2Start.cursor, 2);
  expectServedAsCase(v2, "pull_not_listed_delete_removes_row", 0, { t: conversationId });
  const v1 = await sync(client, v1Start.cursor, 1);
  assert.deepEqual(rowsOf(v1, conversationId), [], "v1: no delete it does not know");
});

test("not_listed: a task moved to a channel the viewer cannot read (its delete from the old channel re-reads its conversation)", async ({ seed, db, http }) => {
  const owner = await seed.human();
  const peer = await seed.human();
  const server = await seed.server({ owner, members: [peer] });
  const channel = await seed.channel({ server, members: [owner, peer] });
  const hidden = await seed.channel({ server, members: [peer], visibility: "private" });
  const { tasks: [task] } = await taskService.createTasks(channel.id, "user", peer.id, [{ title: "Move me" }]);
  assert.ok(task);
  const created = await createTaskConversationsInTransaction(db, { tasks: [{ id: task.id, channelId: channel.id }], storageChannel: { id: channel.id, serverId: server.id, type: "channel" }, initiatingServerId: server.id });
  const conversationId = created.get(task.id)?.canonicalChannelId
    ?? (await db.execute(sql`SELECT id::text AS id FROM channels WHERE task_id = ${task.id}::uuid AND type = 'task'`)).rows.map((row) => (row as { id: string }).id)[0];
  assert.ok(conversationId);
  await createMessage(conversationId, "user", peer.id, "on the task");
  assert.equal(await followThreadChannelForUser(owner.id, conversationId), true);
  await createMessage(conversationId, "user", peer.id, "unread on the task");
  const client = http.as(owner, server);
  assert.ok(await inboxRow(client, conversationId), "control: an Activity row");
  const start = await sync(client, undefined, 2);
  const v1Start = await sync(client, undefined, 1);

  await db.update(tasks).set({ channelId: hidden.id }).where(eq(tasks.id, task.id));
  assert.equal(await inboxRow(client, conversationId), undefined, "control: no longer listed for the viewer");
  const v2 = await sync(client, start.cursor, 2);
  expectServedAsCase(v2, "pull_not_listed_delete_removes_row", 0, { t: conversationId });
  const v1 = await sync(client, v1Start.cursor, 1);
  assert.equal(inboxRows(v1).some((change) => change.op === "delete" && (change.reason as string) === "not_listed"), false, "v1 never gets not_listed");
});

test("not_listed: leaving a private channel re-reads the viewer's thread rows under it; v1 only gets the channel's left", async ({ seed, db, http }) => {
  const owner = await seed.human();
  const peer = await seed.human();
  const server = await seed.server({ owner, members: [peer] });
  const room = await seed.channel({ server, members: [owner, peer], visibility: "private" });
  await seed.message({ channel: room, author: peer, content: "in the room" });
  const thread = await followedThread(room, peer, owner);
  const client = http.as(owner, server);
  assert.ok(await inboxRow(client, thread.id), "control: the thread is an Activity row");
  const v2Start = await sync(client, undefined, 2);
  const v1Start = await sync(client, undefined, 1);

  await removeHuman(room.id, owner.id, { self: true });
  assert.equal(await inboxRow(client, thread.id), undefined, "control: the thread left the Activity with the room");
  const v2 = await sync(client, v2Start.cursor, 2);
  assert.deepEqual(withoutSeq(rowsOf(v2, room.id)), [{ entity: "inbox_row", id: room.id, op: "delete", position: null, reason: "left" }]);
  expectServedAsCase(v2, "pull_not_listed_delete_removes_row", 0, { t: thread.id });
  const roomAt = v2.changes.findIndex((change) => change.entity === "inbox_row" && change.id === room.id);
  const threadAt = v2.changes.findIndex((change) => change.entity === "inbox_row" && change.id === thread.id.toLowerCase());
  assert.ok(roomAt >= 0 && threadAt > roomAt, "after the channel's own delete, at its seq");
  assert.equal(v2.changes[threadAt]!.seq, v2.changes[roomAt]!.seq);

  const v1 = await sync(client, v1Start.cursor, 1);
  assert.deepEqual(withoutSeq(rowsOf(v1, room.id)), [{ entity: "inbox_row", id: room.id, op: "delete", position: null, reason: "left" }]);
  assert.deepEqual(rowsOf(v1, thread.id), [], "v1: the rows under it are left as before");
});

test("more rows under a lost channel than one pull re-reads: inboxReset too_many (the snapshot), never rows left behind", async ({ seed, db, http }) => {
  const owner = await seed.human();
  const peer = await seed.human();
  const server = await seed.server({ owner, members: [peer] });
  const room = await seed.channel({ server, members: [owner, peer], visibility: "private" });
  const client = http.as(owner, server);
  for (let i = 0; i < SYNC_INBOX_ROWS_PER_PULL; i += 1) {
    const root = await seed.message({ channel: room, author: peer, content: `root ${i}` });
    const thread = await getOrCreateThread(root.id, peer.id, "user");
    await db.execute(sql`INSERT INTO thread_follows (thread_channel_id, follower_type, follower_id, parent_message_id, reason) VALUES (${thread.id}::uuid, 'user', ${owner.id}::uuid, ${root.id}::uuid, 'manual') ON CONFLICT DO NOTHING`);
  }
  const start = await sync(client, undefined, 2);
  await removeHuman(room.id, owner.id, { self: true });
  const round = await sync(client, start.cursor, 2);
  assert.deepEqual(round.inboxReset, { reason: "too_many", snapshots: ["inbox"] });
  assert.equal(inboxRows(round).length, 0);
  assert.deepEqual(round.inboxRows, { version: 2, state: "ok", excludes: ["joint", "object"], streamOnly: false });
});

/** The one upsert of row `id` in a v2 answer (what the row shows). */
function upsertOf(body: Body, id: string): InboxItem {
  const rows = rowsOf(body, id);
  assert.equal(rows.length, 1, JSON.stringify(body.changes));
  const [change] = rows;
  assert.ok(change && change.op === "upsert", JSON.stringify(change));
  return (change as Extract<SyncInboxRowChange, { op: "upsert" }>).row as InboxItem;
}

test("#triage:#859 rejoin: re-added to a private channel, the viewer's thread rows under it come back (and the channel's own row is read again); v1 unchanged", async ({ seed, db, http }) => {
  const owner = await seed.human();
  const peer = await seed.human();
  const server = await seed.server({ owner, members: [peer] });
  const room = await seed.channel({ server, members: [owner, peer], visibility: "private" });
  await seed.message({ channel: room, author: peer, content: "in the room" });
  const thread = await followedThread(room, peer, owner);
  const client = http.as(owner, server);
  await removeHuman(room.id, owner.id, { self: true });
  assert.equal(await inboxRow(client, thread.id), undefined, "control: gone with the room");
  const v2Start = await sync(client, undefined, 2);
  const v1Start = await sync(client, undefined, 1);

  await addHuman(room.id, owner.id);
  assert.ok(await inboxRow(client, thread.id), "control: listed again once back in the room");
  const v2 = await sync(client, v2Start.cursor, 2);
  assert.equal(upsertOf(v2, thread.id).kind, "thread");
  assert.equal(rowsOf(v2, room.id).length, 1, `the channel's own row is read again: ${JSON.stringify(v2.changes)}`);
  const v1 = await sync(client, v1Start.cursor, 1);
  assert.deepEqual(rowsOf(v1, thread.id), [], "v1: as before");
});

test("#triage:#859 unarchive: the viewer's thread rows under an unarchived channel come back with its change", async ({ seed, db, http }) => {
  const owner = await seed.human();
  const peer = await seed.human();
  const server = await seed.server({ owner, members: [peer] });
  const room = await seed.channel({ server, members: [owner, peer] });
  await seed.message({ channel: room, author: peer, content: "in the room" });
  const thread = await followedThread(room, peer, owner);
  const client = http.as(owner, server);
  await archiveChannel(room.id, owner.id);
  const v2Start = await sync(client, undefined, 2);

  await unarchiveChannel(room.id);
  assert.ok(await inboxRow(client, thread.id), "control: listed after the unarchive");
  const v2 = await sync(client, v2Start.cursor, 2);
  assert.equal(upsertOf(v2, thread.id).kind, "thread");
});

test("#triage:#859 rename: the viewer's thread rows under a renamed channel are read again (parentChannelName)", async ({ seed, db, http }) => {
  const owner = await seed.human();
  const peer = await seed.human();
  const server = await seed.server({ owner, members: [peer] });
  const room = await seed.channel({ server, members: [owner, peer] });
  await seed.message({ channel: room, author: peer, content: "in the room" });
  const thread = await followedThread(room, peer, owner);
  const client = http.as(owner, server);
  const v2Start = await sync(client, undefined, 2);

  await updateChannel(room.id, { name: "renamed-room" });
  const v2 = await sync(client, v2Start.cursor, 2);
  const row = upsertOf(v2, thread.id);
  assert.ok(row.kind === "thread" && row.parentChannelName === "renamed-room", JSON.stringify(row));
});

test("#triage:#859 rename: more thread rows under a renamed channel than one pull re-reads: inboxReset too_many, never rows left stale", async ({ seed, db, http }) => {
  const owner = await seed.human();
  const peer = await seed.human();
  const server = await seed.server({ owner, members: [peer] });
  const room = await seed.channel({ server, members: [owner, peer] });
  const client = http.as(owner, server);
  for (let i = 0; i < SYNC_INBOX_ROWS_PER_PULL; i += 1) {
    const root = await seed.message({ channel: room, author: peer, content: `root ${i}` });
    const thread = await getOrCreateThread(root.id, peer.id, "user");
    await db.execute(sql`INSERT INTO thread_follows (thread_channel_id, follower_type, follower_id, parent_message_id, reason) VALUES (${thread.id}::uuid, 'user', ${owner.id}::uuid, ${root.id}::uuid, 'manual') ON CONFLICT DO NOTHING`);
  }
  const start = await sync(client, undefined, 2);
  await updateChannel(room.id, { name: "renamed-room" });
  const round = await sync(client, start.cursor, 2);
  assert.deepEqual(round.inboxReset, { reason: "too_many", snapshots: ["inbox"] });
  assert.equal(inboxRows(round).length, 0);
});

test("#triage:#859 rename: only rows that can be listed are re-read (a Done follow with nothing newer is not): many Done threads under a renamed channel reset nothing", async ({ seed, db, http }) => {
  const owner = await seed.human();
  const peer = await seed.human();
  const server = await seed.server({ owner, members: [peer] });
  const room = await seed.channel({ server, members: [owner, peer] });
  const client = http.as(owner, server);
  for (let i = 0; i < SYNC_INBOX_ROWS_PER_PULL; i += 1) {
    const root = await seed.message({ channel: room, author: peer, content: `root ${i}` });
    const thread = await getOrCreateThread(root.id, peer.id, "user");
    await db.execute(sql`INSERT INTO thread_follows (thread_channel_id, follower_type, follower_id, parent_message_id, reason, done_at) VALUES (${thread.id}::uuid, 'user', ${owner.id}::uuid, ${root.id}::uuid, 'manual', now()) ON CONFLICT DO NOTHING`);
  }
  const live = await followedThread(room, peer, owner);
  const start = await sync(client, undefined, 2);
  await updateChannel(room.id, { name: "renamed-room" });
  const round = await sync(client, start.cursor, 2);
  assert.equal(round.inboxReset ?? null, null, JSON.stringify(round.inboxReset));
  const row = upsertOf(round, live.id);
  assert.ok(row.kind === "thread" && row.parentChannelName === "renamed-room", JSON.stringify(row));
});

test("#triage:#859 rename: a thread row listed for a mention is re-read even under a follow Done (the list's mention arm counts only a mention Done)", async ({ seed, db, http }) => {
  const owner = await seed.human();
  const peer = await seed.human();
  const server = await seed.server({ owner, members: [peer] });
  const room = await seed.channel({ server, members: [owner, peer] });
  const root = await seed.message({ channel: room, author: peer, content: "a root" });
  const thread = await getOrCreateThread(root.id, peer.id, "user");
  const mention = await createMessage(thread.id, "user", peer.id, "a reply naming the viewer");
  await db.execute(sql`INSERT INTO message_mentions (id, message_id, message_seq, server_id, channel_id, target_type, target_id, handle_at_send_time, notified_at)
    VALUES (gen_random_uuid(), ${mention.id}::uuid, ${mention.seq}, ${server.id}::uuid, ${thread.id}::uuid, 'user', ${owner.id}::uuid, 'owner', now()) ON CONFLICT DO NOTHING`);
  await db.execute(sql`INSERT INTO inbox_suppression_states (receiver_type, receiver_id, server_id, target_kind, target_channel_id, source_channel_id, done_through_seq, write_site)
    VALUES ('user', ${owner.id}::uuid, ${server.id}::uuid, 'followed_thread', ${thread.id}::uuid, ${thread.id}::uuid, ${mention.seq + 100}, 'test')`);
  const client = http.as(owner, server);
  assert.ok(await inboxRow(client, thread.id), "control: listed for the mention");
  const start = await sync(client, undefined, 2);
  await updateChannel(room.id, { name: "renamed-room" });
  const round = await sync(client, start.cursor, 2);
  const row = upsertOf(round, thread.id);
  assert.ok(row.kind === "thread" && row.parentChannelName === "renamed-room", JSON.stringify(row));
});

test("#triage:#859 parent edit: editing a thread's root re-reads the thread's row (parentMessagePreview)", async ({ seed, db, http }) => {
  await db.insert(featureFlags).values({ key: "message_edit_delete_v0", randomizationUnit: "server", salt: "test", defaultEnabled: true })
    .onConflictDoUpdate({ target: featureFlags.key, set: { defaultEnabled: true } });
  const owner = await seed.human();
  const peer = await seed.human();
  const server = await seed.server({ owner, members: [peer] });
  const room = await seed.channel({ server, members: [owner, peer] });
  const thread = await followedThread(room, peer, owner);
  const client = http.as(owner, server);
  const v2Start = await sync(client, undefined, 2);

  const rootId = (await inboxRow(client, thread.id) as Extract<InboxItem, { kind: "thread" }>).parentMessageId;
  const res = await http.as(peer, server).request(`/api/messages/${rootId}`, {
    method: "PATCH", headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ content: "an edited root", expectedRevision: "1", requestId: crypto.randomUUID() }),
  });
  assert.equal(res.status, 200, await res.clone().text());
  const v2 = await sync(client, v2Start.cursor, 2);
  const row = upsertOf(v2, thread.id);
  assert.ok(row.kind === "thread" && row.parentMessagePreview.includes("an edited root"), JSON.stringify(row));
});

test("#triage:#859 hide for me: hiding a message re-reads the viewer's own rows that may show it (the channel's preview, a thread opened on it); nobody else's", async ({ seed, db, http }) => {
  await db.insert(featureFlags).values({ key: "message_edit_delete_v0", randomizationUnit: "server", salt: "test", defaultEnabled: true })
    .onConflictDoUpdate({ target: featureFlags.key, set: { defaultEnabled: true } });
  const owner = await seed.human();
  const peer = await seed.human();
  const server = await seed.server({ owner, members: [peer] });
  const room = await seed.channel({ server, members: [owner, peer] });
  await seed.message({ channel: room, author: peer, content: "an earlier line" });
  const thread = await followedThread(room, peer, owner);
  const rootId = (thread as { parentMessageId?: string | null }).parentMessageId!;
  const latest = await seed.message({ channel: room, author: peer, content: "the line to hide" });
  const client = http.as(owner, server);
  const peerClient = http.as(peer, server);
  const v2Start = await sync(client, undefined, 2);
  const peerStart = await sync(peerClient, undefined, 2);

  for (const id of [latest.id, rootId]) {
    const res = await client.request(`/api/messages/${id}/hidden`, { method: "PUT" });
    assert.equal(res.status, 200, await res.clone().text());
  }
  const v2 = await sync(client, v2Start.cursor, 2);
  const channelRow = upsertOf(v2, room.id);
  assert.ok(channelRow.kind === "channel" && !channelRow.lastMessagePreview.includes("the line to hide"), JSON.stringify(channelRow));
  assert.equal(upsertOf(v2, thread.id).kind, "thread");
  const peerRound = await sync(peerClient, peerStart.cursor, 2);
  assert.deepEqual([...rowsOf(peerRound, room.id), ...rowsOf(peerRound, thread.id)], [], "another member's rows: unchanged");
});

test("excludes joint: a v2 pull names no joint row (a read of a joint channel); v1 still sends its row", async ({ seed, db, http }) => {
  const owner = await seed.human();
  const peer = await seed.human();
  const server = await seed.server({ owner, members: [peer] });
  const joint = await seedJointChannel({ name: "joint-room", serverIds: [server.id], createdByUserId: owner.id });
  const projection = joint.projections[0]!;
  await addHuman(projection.id, owner.id);
  const latest = await createMessage(joint.canonical.id, "user", peer.id, "in the joint");
  const client = http.as(owner, server);
  const v2Start = await sync(client, undefined, 2);
  const v1Start = await sync(client, undefined, 1);

  await setReadCursor(db, owner.id, projection.id, Number(latest.seq));
  const v2 = await sync(client, v2Start.cursor, 2);
  const v1 = await sync(client, v1Start.cursor, 1);
  assert.ok(v1.changes.some((change) => change.entity === "conversation" && change.id === projection.id), "control: the read is a conversation change");
  assert.ok(v2.changes.some((change) => change.entity === "conversation" && change.id === projection.id), "v2: the conversation change still comes (the client's joint trigger)");
  assert.deepEqual(rowsOf(v2, projection.id), [], "v2 says nothing about a joint row");
  assert.deepEqual(rowsOf(v2, joint.canonical.id), []);
  expectServedAsCase(v2, "pull_excludes_keeps_joint_and_object_rows", 0);
});

test("more conversation changes than one pull re-reads: v2 resets too_many (a row left out could miss its not_listed); v1 sends the rows it can", async ({ seed, db, http }) => {
  const owner = await seed.human();
  const server = await seed.server({ owner });
  const client = http.as(owner, server);
  const rooms = [];
  for (let i = 0; i <= SYNC_INBOX_ROWS_PER_PULL; i += 1) rooms.push(await seed.channel({ server, members: [owner] }));
  const v2Start = await sync(client, undefined, 2);
  const v1Start = await sync(client, undefined, 1);
  for (const room of rooms) await setReadCursor(db, owner.id, room.id, 0);
  const v2 = await sync(client, v2Start.cursor, 2);
  assert.deepEqual(v2.inboxReset, { reason: "too_many", snapshots: ["inbox"] });
  assert.deepEqual(inboxRows(v2), []);
  const v1 = await sync(client, v1Start.cursor, 1);
  assert.equal(v1.inboxReset, null, "v1 unchanged: no reset, the conversation changes past the page are re-read by the client");
});

// The heartbeat gate (#raft-architecture:#70; Tenny, #69 msg 28c3e601): a v2
// log-arm re-read goes only for the change_log rows the read model's
// heartbeat (read with the rows) covers. Postgres stands in for RisingWave
// here, so a heartbeat written before a change is the read model "behind" it.

async function heartbeatFloor(db: Database) {
  await db.execute(sql`DELETE FROM read_model_heartbeats`);
}

test("heartbeat gate: a re-read whose change the heartbeat does not cover waits (cursor before it, retryAfterMs), then goes once a heartbeat covers it; v1 is not gated", async ({ seed, db, http }) => {
  const owner = await seed.human();
  const peer = await seed.human();
  const server = await seed.server({ owner, members: [peer] });
  const channel = await seed.channel({ server, members: [owner, peer] });
  const thread = await followedThread(channel, peer, owner);
  const client = http.as(owner, server);
  await followThreadChannelForUser(owner.id, thread.id);
  await db.execute(sql`UPDATE thread_follows SET reason = 'saved' WHERE thread_channel_id = ${thread.id}::uuid AND follower_type = 'user' AND follower_id = ${owner.id}::uuid`);
  const start = await sync(client, undefined, 2);
  const v1Start = await sync(client, undefined, 1);
  // The read model's last heartbeat is from before the release.
  await writeReadModelHeartbeat({ minGapMs: 0 });
  assert.equal(await releaseSaveFollow(db, owner.id, thread.id), true, "control: the follow is released");
  assert.equal(await inboxRow(client, thread.id), undefined, "control: no longer listed");

  const behind = await sync(client, start.cursor, 2, { heartbeat: false });
  assert.deepEqual(rowsOf(behind, thread.id), [], "no not_listed before the read model has the release");
  assert.equal(behind.retryAfterMs, 2_000);
  assert.deepEqual(behind.inboxRows, { version: 2, state: "ok", excludes: ["joint", "object"], streamOnly: false });
  assert.equal(parseSyncChangesCursor(behind.cursor)!.seq, parseSyncChangesCursor(start.cursor)!.seq, "the log part stays before the uncovered row");

  const caught = await sync(client, behind.cursor, 2);
  expectServedAsCase(caught, "pull_not_listed_delete_removes_row", 0, { t: thread.id });
  assert.equal(caught.retryAfterMs, undefined);

  // v1 has no gate (and no not_listed): its pull goes on as before.
  const v1 = await sync(client, v1Start.cursor, 1);
  assert.equal(v1.retryAfterMs, undefined);
  assert.ok(parseSyncChangesCursor(v1.cursor)!.seq > parseSyncChangesCursor(v1Start.cursor)!.seq, "v1: the log moves on");
});

test("heartbeat gate: covered rows before an uncovered one still go; the cut is at the first uncovered row", async ({ seed, db, http }) => {
  const owner = await seed.human();
  const peer = await seed.human();
  const server = await seed.server({ owner, members: [peer] });
  const first = await seed.channel({ server, members: [owner, peer] });
  const second = await seed.channel({ server, members: [owner, peer] });
  const client = http.as(owner, server);
  const start = await sync(client, undefined, 2);
  await setReadCursor(db, owner.id, first.id, 0);
  await writeReadModelHeartbeat({ minGapMs: 0 });
  await setReadCursor(db, owner.id, second.id, 0);

  const pull = await sync(client, start.cursor, 2, { heartbeat: false });
  assert.equal(rowsOf(pull, first.id).length, 1, `the covered change's row goes: ${JSON.stringify(pull.changes)}`);
  assert.deepEqual(rowsOf(pull, second.id), [], "the uncovered one waits");
  assert.equal(pull.retryAfterMs, 2_000);
  const cut = parseSyncChangesCursor(pull.cursor)!;
  assert.ok(cut.seq > parseSyncChangesCursor(start.cursor)!.seq, "the log part moved past the covered change");
  assert.ok(pull.changes.every((change) => BigInt(change.seq) <= cut.seq), "nothing past the cut");

  const next = await sync(client, pull.cursor, 2);
  assert.equal(rowsOf(next, second.id).length, 1, "then the second row goes");
  assert.equal(next.retryAfterMs, undefined);
});

test("heartbeat gate: no heartbeat, or one older than 15 s, covers nothing; past the hold the pull resets held_too_long", async ({ seed, db, http }) => {
  const owner = await seed.human();
  const peer = await seed.human();
  const server = await seed.server({ owner, members: [peer] });
  const channel = await seed.channel({ server, members: [owner, peer] });
  const client = http.as(owner, server);
  const start = await sync(client, undefined, 2);
  await setReadCursor(db, owner.id, channel.id, 0);
  await writeReadModelHeartbeat({ minGapMs: 0 });

  await db.execute(sql`UPDATE read_model_heartbeats SET created_at = now() - interval '16 seconds'`);
  const stale = await sync(client, start.cursor, 2, { heartbeat: false });
  assert.deepEqual(rowsOf(stale, channel.id), [], "a stale heartbeat stands for nothing");
  assert.equal(stale.retryAfterMs, 2_000);
  assert.equal(parseSyncChangesCursor(stale.cursor)!.seq, parseSyncChangesCursor(start.cursor)!.seq, "the log part stays before the uncovered row");

  await heartbeatFloor(db);
  const none = await sync(client, start.cursor, 2, { heartbeat: false });
  assert.deepEqual(rowsOf(none, channel.id), []);
  assert.equal(none.retryAfterMs, 2_000);

  __setSyncInboxHoldMsForTests(0);
  try {
    const reset = await sync(client, start.cursor, 2, { heartbeat: false });
    assert.deepEqual(reset.inboxReset, { reason: "held_too_long", snapshots: ["inbox"] });
  } finally {
    __setSyncInboxHoldMsForTests(null);
  }
});

test("heartbeat gate: a covered change of a row does not vouch for a later, uncovered change of the same row (a read of thread T, then T deleted)", async ({ seed, db, http }) => {
  const owner = await seed.human();
  const peer = await seed.human();
  const server = await seed.server({ owner, members: [peer] });
  const channel = await seed.channel({ server, members: [owner, peer] });
  const thread = await followedThread(channel, peer, owner);
  const client = http.as(owner, server);
  const start = await sync(client, undefined, 2);
  // Covered: the viewer reads T (a conversation change, T's target).
  await setReadCursor(db, owner.id, thread.id, 0);
  await writeReadModelHeartbeat({ minGapMs: 0 });
  // Not covered: T's conversation is deleted (a sub-conversation row of the same row id).
  await db.execute(sql`UPDATE channels SET deleted_at = now() WHERE id = ${thread.id}::uuid`);
  const logged = await db.execute(sql`SELECT min(seq)::text AS seq FROM change_log WHERE entity = 'channel' AND entity_id = ${thread.id} AND seq > ${parseSyncChangesCursor(start.cursor)!.seq.toString()}::bigint`);
  const deleteSeq = BigInt((logged.rows[0] as { seq: string | null }).seq ?? "0");
  assert.ok(deleteSeq > 0n, "control: the delete is logged");

  // T's covered read may go (re-read at the heartbeat: in production a row that
  // still shows T), but the log stops before the delete, so the next pull re-reads T for it.
  const pull = await sync(client, start.cursor, 2, { heartbeat: false });
  assert.equal(pull.retryAfterMs, 2_000);
  assert.ok(parseSyncChangesCursor(pull.cursor)!.seq < deleteSeq, `the cursor stops before T's delete: ${pull.cursor}`);

  const next = await sync(client, pull.cursor, 2);
  assert.deepEqual(withoutSeq(rowsOf(next, thread.id)), [{ entity: "inbox_row", id: thread.id, op: "delete", position: null, reason: "not_listed" }]);
});
