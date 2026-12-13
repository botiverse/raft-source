// docs/contracts/worker-events.md, the server's store: a frame's events are
// written only for agents allowed on this Computer, each launch's conversation
// is resolved by the server from its handed_out and kept only when the agent
// can view it, a resend writes nothing twice, every launch is acked (refused
// and malformed ones too), occurred_at is the server's receive time less the
// event's age, and rows go after 7 days (server time).
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { and, eq, sql } from "drizzle-orm";

import { dbTest } from "../test/integration/dbTest";
import type { Database } from "../db";
import { agentWorkerEvents, agents, channels, machines } from "../db/schema";
import { addAgent, getOrCreateThread } from "./channelService";
import { createMessage } from "./messageService";
import { ingestWorkerEvents, listRecentWorkerLaunches, pruneAgentWorkerEvents, readWorkerTimeline, recentLaunchRowsQuery, WORKER_EVENT_RETENTION_MS } from "./workerEventsService";
import type { createSeed } from "../test/integration/seed";

type Fixture = { db: Database; seed: ReturnType<typeof createSeed> };
const LAUNCH = "worker-w1-5f0c1d2e-0000-4000-8000-000000000001";
const LAUNCH2 = "worker-w2-5f0c1d2e-0000-4000-8000-000000000002";

async function world({ db, seed }: Fixture) {
  const owner = await seed.human();
  const server = await seed.server({ owner });
  const [machine] = await db.insert(machines).values({ serverId: server.id, userId: owner.id, name: "c", apiKeyHash: `unused-${randomUUID()}`, runtimes: ["claude"] }).returning();
  const [agent] = await db.insert(agents).values({
    serverId: server.id, name: `bot${randomUUID().slice(0, 6)}`, status: "inactive", runtime: "claude", model: "sonnet",
    executionMode: "byoc", machineId: machine!.id, creatorType: "user", creatorId: owner.id,
  }).returning();
  // A thread the agent is in, and one in a private channel it is not in.
  const seen = await seed.channel({ server, members: [owner] });
  await addAgent(seen.id, agent!.id);
  const root = await createMessage(seen.id, "user", owner.id, "Plan the window");
  const thread = await getOrCreateThread(root.id, owner.id, "user");
  const hidden = await seed.channel({ server, members: [owner], visibility: "private" });
  const hiddenRoot = await createMessage(hidden.id, "user", owner.id, "Secret plan");
  await getOrCreateThread(hiddenRoot.id, owner.id, "user");
  return {
    server, agent: agent!, rootId: root.id, threadId: thread.id, hiddenChannelId: hidden.id,
    seenTarget: `#${seen.name}:${root.id.slice(0, 8)}`,
    hiddenTarget: `#${hidden.name}:${hiddenRoot.id.slice(0, 8)}`,
  };
}

const event = (agentId: string, launchId: string, seq: number, kind: string, data: Record<string, unknown>, ageMs = 0) => ({
  agentId, launchId, worker: launchId === LAUNCH ? "w1" : "w2", seq, at: "2026-11-25T10:00:00.000Z", ageMs, kind, data,
});
const handedOut = (agentId: string, launchId: string, object: string) => event(agentId, launchId, 1, "handed_out", { object, objectKind: "thread", runtime: "claude" });
const delivered = (agentId: string, launchId: string, seq: number, ageMs = 0) => event(agentId, launchId, seq, "delivered", { messageId: `m-${seq}`, sender: "human", via: "queued" }, ageMs);
const frame = (events: unknown[]) => ({ protocolVersion: 1, events });

dbTest("a frame's events are stored with the conversation the server resolved; every launch is acked, refused and malformed ones too; a resend writes nothing twice", async ({ db, seed }) => {
  const w = await world({ db, seed });
  const allowed = new Map([[w.agent.id, { id: w.agent.id, serverId: w.server.id }]]);
  const stranger = randomUUID();
  const receivedAtMs = Date.parse("2026-11-25T12:00:00.000Z");
  const result = await ingestWorkerEvents(frame([
    handedOut(w.agent.id, LAUNCH, w.seenTarget),
    delivered(w.agent.id, LAUNCH, 2, 5_000),
    // Of an agent not assigned here (or worker_v1 off): skipped, still acked.
    handedOut(stranger, LAUNCH2, w.seenTarget),
    // Fails its schema (a message body): skipped, still acked by what it names.
    { ...delivered(w.agent.id, LAUNCH, 3), data: { messageId: "m-3", sender: "human", via: "queued", content: "hi" } },
  ]), allowed, receivedAtMs);
  assert.ok(result);
  assert.deepEqual(new Map(result.acks.map((ack) => [ack.launchId, ack.upToSeq])), new Map([[LAUNCH, 3], [LAUNCH2, 1]]));
  assert.deepEqual([result.stored, result.skipped], [2, { malformed: 1, notAllowed: 1, duplicate: 0, unstorable: 0 }]);
  const rows = await db.select().from(agentWorkerEvents).where(eq(agentWorkerEvents.agentId, w.agent.id)).orderBy(agentWorkerEvents.seq);
  assert.deepEqual(rows.map((row) => [row.seq, row.kind, row.channelId, row.parentMessageId, row.taskId, row.serverId]), [
    [1, "handed_out", w.threadId, w.rootId, null, w.server.id],
    [2, "delivered", w.threadId, w.rootId, null, w.server.id],
  ]);
  assert.equal(rows[1]!.occurredAt.toISOString(), new Date(receivedAtMs - 5_000).toISOString(), "the server's receive time less the event's age");
  assert.equal((await db.select().from(agentWorkerEvents).where(eq(agentWorkerEvents.agentId, stranger))).length, 0);

  // A resend, and the launch's next events in a later frame (the conversation from its stored handed_out).
  const again = await ingestWorkerEvents(frame([delivered(w.agent.id, LAUNCH, 2), delivered(w.agent.id, LAUNCH, 4)]), allowed, receivedAtMs);
  assert.deepEqual([again!.stored, again!.skipped.duplicate, again!.acks], [1, 1, [{ launchId: LAUNCH, upToSeq: 4 }]]);
  const [fourth] = await db.select().from(agentWorkerEvents).where(and(eq(agentWorkerEvents.agentId, w.agent.id), eq(agentWorkerEvents.seq, 4)));
  assert.equal(fourth!.channelId, w.threadId);
  assert.equal(await ingestWorkerEvents({ protocolVersion: 2, events: [] }, allowed, receivedAtMs), null, "not a frame: nothing to ack");
});

dbTest("a conversation the agent cannot view is not believed: its launch is stored with no channel, and no one reads it", async ({ db, seed }) => {
  const w = await world({ db, seed });
  const allowed = new Map([[w.agent.id, { id: w.agent.id, serverId: w.server.id }]]);
  await ingestWorkerEvents(frame([handedOut(w.agent.id, LAUNCH2, w.hiddenTarget), delivered(w.agent.id, LAUNCH2, 2)]), allowed, Date.now());
  await ingestWorkerEvents(frame([handedOut(w.agent.id, LAUNCH, "#nowhere:deadbeef")]), allowed, Date.now());
  const rows = await db.select({ launchId: agentWorkerEvents.launchId, channelId: agentWorkerEvents.channelId }).from(agentWorkerEvents).where(eq(agentWorkerEvents.agentId, w.agent.id));
  assert.equal(rows.length, 3);
  assert.ok(rows.every((row) => row.channelId === null));
  assert.equal((await readWorkerTimeline(w.agent.id, LAUNCH2))!.channelId, null);
  // Resolved to a channel (a daemon's word, or a stale name): the agent's own visibility decides.
  const launch3 = "worker-w3-5f0c1d2e-0000-4000-8000-000000000003";
  const resolveConversation = async () => ({ channelId: w.hiddenChannelId, parentMessageId: null, taskId: null });
  await ingestWorkerEvents(frame([handedOut(w.agent.id, launch3, w.hiddenTarget)]), allowed, Date.now(), { resolveConversation });
  assert.equal((await readWorkerTimeline(w.agent.id, launch3))!.channelId, null, "the agent is not in that private channel");
  const launch4 = "worker-w4-5f0c1d2e-0000-4000-8000-000000000004";
  await ingestWorkerEvents(frame([handedOut(w.agent.id, launch4, w.seenTarget)]), allowed, Date.now(), { resolveConversation: async () => ({ channelId: w.threadId, parentMessageId: w.rootId, taskId: null }) });
  assert.equal((await readWorkerTimeline(w.agent.id, launch4))!.channelId, w.threadId, "one it can view is kept");
});

dbTest("recent: one row per launch with its start and end; timeline: by seq", async ({ db, seed }) => {
  const w = await world({ db, seed });
  const allowed = new Map([[w.agent.id, { id: w.agent.id, serverId: w.server.id }]]);
  await ingestWorkerEvents(frame([
    handedOut(w.agent.id, LAUNCH, w.seenTarget),
    delivered(w.agent.id, LAUNCH, 2),
    event(w.agent.id, LAUNCH, 3, "ended", { reason: "done", note: "\nPR opened.\nWaiting on review.", handedBack: 1, durationMs: 60_000 }),
    handedOut(w.agent.id, LAUNCH2, w.seenTarget),
  ]), allowed, Date.now(), { endingNote: true });
  const recent = await listRecentWorkerLaunches(w.agent.id, Date.now());
  const done = recent.find((launch) => launch.launchId === LAUNCH)!;
  assert.deepEqual([done.worker, done.object, done.reason, done.handedBack, done.channelId], ["w1", w.seenTarget, "done", 1, w.threadId]);
  assert.equal(done.noteFirstLine, "PR opened.", "a daemon whose Workers are told the note is public");
  assert.ok(done.endedAt);
  const running = recent.find((launch) => launch.launchId === LAUNCH2)!;
  assert.deepEqual([running.endedAt, running.reason], [null, null]);
  const timeline = await readWorkerTimeline(w.agent.id, LAUNCH);
  assert.deepEqual(timeline!.events.map((each) => [each.seq, each.kind]), [[1, "handed_out"], [2, "delivered"], [3, "ended"]]);
  assert.deepEqual(timeline!.events[2]!.data, { reason: "done", note: "\nPR opened.\nWaiting on review.", handedBack: 1, durationMs: 60_000 });
  // A daemon without the capability: its Workers were not told, so its note is not even stored.
  await ingestWorkerEvents(frame([event(w.agent.id, LAUNCH2, 2, "ended", { reason: "done", note: "Not public", handedBack: 0, durationMs: 1 })]), allowed, Date.now());
  const [older] = await db.select({ data: agentWorkerEvents.data }).from(agentWorkerEvents).where(and(eq(agentWorkerEvents.agentId, w.agent.id), eq(agentWorkerEvents.launchId, LAUNCH2), eq(agentWorkerEvents.seq, 2)));
  assert.equal("note" in (older!.data as Record<string, unknown>), false);
  assert.equal(await readWorkerTimeline(w.agent.id, "worker-w9-none"), null);
});

dbTest("retention: rows created more than 7 days ago (server time) go, in bounded batches; newer ones stay", async ({ db, seed }) => {
  const w = await world({ db, seed });
  const allowed = new Map([[w.agent.id, { id: w.agent.id, serverId: w.server.id }]]);
  await ingestWorkerEvents(frame([handedOut(w.agent.id, LAUNCH, w.seenTarget), delivered(w.agent.id, LAUNCH, 2), delivered(w.agent.id, LAUNCH, 3)]), allowed, Date.now());
  const old = new Date(Date.now() - WORKER_EVENT_RETENTION_MS - 60_000);
  await db.update(agentWorkerEvents).set({ createdAt: old }).where(and(eq(agentWorkerEvents.agentId, w.agent.id), sql`${agentWorkerEvents.seq} <= 2`));
  assert.equal(await pruneAgentWorkerEvents({ batchSize: 1, maxBatches: 1 }), 1, "bounded");
  assert.equal(await pruneAgentWorkerEvents(), 1);
  const left = await db.select({ seq: agentWorkerEvents.seq }).from(agentWorkerEvents).where(eq(agentWorkerEvents.agentId, w.agent.id));
  assert.deepEqual(left.map((row) => row.seq), [3]);
});

dbTest("a server leaving a joint channel takes its agents' timeline rows of that joint with it; the host's rows and its other channels' stay", async ({ db, seed }) => {
  const { acceptJointChannelInvite, createJointChannel, disconnectJointChannel } = await import("./channelService");
  const { jointChannels } = await import("../db/schema");
  const hostOwner = await seed.human();
  const peerOwner = await seed.human();
  const a = await seed.server({ owner: hostOwner });
  const b = await seed.server({ owner: peerOwner });
  const created = await createJointChannel({
    hostServerId: a.id, createdByUserId: hostOwner.id, name: "worker-timelines", targetServerSlug: b.slug, invitedPeople: [`@${peerOwner.name}`],
  });
  const target = await acceptJointChannelInvite({ inviteId: created.invites[0]!.id, targetServerId: b.id, acceptedByUserId: peerOwner.id });
  const [joint] = await db.select({ canonical: jointChannels.canonicalChannelId }).from(jointChannels).limit(1).where(eq(jointChannels.createdByServerId, a.id));
  const agentOf = async (serverId: string, owner: { id: string }) => {
    const [machine] = await db.insert(machines).values({ serverId, userId: owner.id, name: "c", apiKeyHash: `unused-${randomUUID()}`, runtimes: ["claude"] }).returning();
    const [agent] = await db.insert(agents).values({
      serverId, name: `bot${randomUUID().slice(0, 6)}`, status: "inactive", runtime: "claude", model: "sonnet", executionMode: "byoc", machineId: machine!.id, creatorType: "user", creatorId: owner.id,
    }).returning();
    return agent!;
  };
  const peerAgent = await agentOf(b.id, peerOwner);
  const hostAgent = await agentOf(a.id, hostOwner);
  const other = await seed.channel({ server: b, members: [peerOwner] });
  const rowOf = (agentId: string, serverId: string, launchId: string, channelId: string) => ({
    serverId, agentId, launchId, worker: "w1", seq: 1, channelId, parentMessageId: null, taskId: null, kind: "handed_out" as const,
    data: { object: "#x:#1", objectKind: "task" as const }, occurredAt: new Date(),
  });
  await db.insert(agentWorkerEvents).values([
    rowOf(peerAgent.id, b.id, "worker-w1-local", target.id),
    rowOf(peerAgent.id, b.id, "worker-w1-canonical", joint!.canonical),
    rowOf(peerAgent.id, b.id, "worker-w1-other", other.id),
    rowOf(hostAgent.id, a.id, "worker-w1-host", joint!.canonical),
  ]);
  await disconnectJointChannel(target.id, peerOwner.id);
  const left = await db.select({ launchId: agentWorkerEvents.launchId }).from(agentWorkerEvents)
    .where(sql`${agentWorkerEvents.agentId} IN (${peerAgent.id}::uuid, ${hostAgent.id}::uuid)`);
  assert.deepEqual(left.map((row) => row.launchId).sort(), ["worker-w1-host", "worker-w1-other"]);
});

dbTest("text jsonb cannot keep never costs the frame: a note cut mid-emoji or a NUL is malformed (acked), and an event Postgres refuses is skipped while the rest are kept", async ({ db, seed }) => {
  const w = await world({ db, seed });
  const allowed = new Map([[w.agent.id, { id: w.agent.id, serverId: w.server.id }]]);
  const LAUNCH3 = "worker-w3-5f0c1d2e-0000-4000-8000-000000000003";
  const cutMidEmoji = `${"x".repeat(10)}😀`.slice(0, 11);
  // LAUNCH2's conversation resolves to a value Postgres refuses (not a uuid): its rows fail as data, alone.
  const resolveConversation = async (_serverId: string, _agentId: string, object: string) =>
    (object === "#broken:00000000" ? { channelId: "not-a-uuid", parentMessageId: null, taskId: null } : { channelId: w.threadId, parentMessageId: w.rootId, taskId: null });
  const result = await ingestWorkerEvents(frame([
    handedOut(w.agent.id, LAUNCH, w.seenTarget),
    event(w.agent.id, LAUNCH, 2, "ended", { reason: "done", note: cutMidEmoji, handedBack: 0, durationMs: 1 }),
    event(w.agent.id, LAUNCH, 3, "reported", { reportKind: "needs_decision", text: "a\u0000b" }),
    event(w.agent.id, LAUNCH, 4, "ended", { reason: "done", note: "PR opened 😀", handedBack: 0, durationMs: 1 }),
    handedOut(w.agent.id, LAUNCH2, "#broken:00000000"),
    handedOut(w.agent.id, LAUNCH3, w.seenTarget),
  ]), allowed, Date.now(), { resolveConversation, agentCanView: async () => true });
  assert.ok(result);
  assert.deepEqual(new Map(result.acks.map((ack) => [ack.launchId, ack.upToSeq])), new Map([[LAUNCH, 4], [LAUNCH2, 1], [LAUNCH3, 1]]), "every launch acked");
  assert.deepEqual([result.stored, result.skipped], [3, { malformed: 2, notAllowed: 0, duplicate: 0, unstorable: 1 }]);
  const rows = await db.select({ launchId: agentWorkerEvents.launchId, seq: agentWorkerEvents.seq }).from(agentWorkerEvents).where(eq(agentWorkerEvents.agentId, w.agent.id));
  assert.deepEqual(rows.map((row) => `${row.launchId === LAUNCH ? "A" : row.launchId === LAUNCH3 ? "C" : "B"}${row.seq}`).sort(), ["A1", "A4", "C1"]);
});

dbTest("two handed_out for one launch: the first (lowest seq) is the launch's, whatever order they came in", async ({ db, seed }) => {
  const w = await world({ db, seed });
  const allowed = new Map([[w.agent.id, { id: w.agent.id, serverId: w.server.id }]]);
  const second = { ...handedOut(w.agent.id, LAUNCH, w.hiddenTarget), seq: 2 };
  // In one frame, the later one first.
  await ingestWorkerEvents(frame([second, handedOut(w.agent.id, LAUNCH, w.seenTarget)]), allowed, Date.now());
  // And again in a later frame: the stored first one decides.
  await ingestWorkerEvents(frame([{ ...handedOut(w.agent.id, LAUNCH, w.hiddenTarget), seq: 3 }]), allowed, Date.now());
  const rows = await db.select({ seq: agentWorkerEvents.seq, channelId: agentWorkerEvents.channelId }).from(agentWorkerEvents).where(eq(agentWorkerEvents.agentId, w.agent.id));
  assert.deepEqual(rows.map((row) => row.channelId), [w.threadId, w.threadId, w.threadId]);
  const [launch] = await listRecentWorkerLaunches(w.agent.id, Date.now());
  assert.equal(launch!.object, w.seenTarget, "the first one's label");
});

dbTest("the recent read and the joint exit's delete use their partial indexes", async ({ db }) => {
  await db.execute(sql`SET enable_seqscan = off`);
  try {
    // As the driver runs it: bound parameters, under a generic plan (what a repeated prepared statement gets),
    // so only a predicate written as literals can match the partial index.
    const query = recentLaunchRowsQuery(randomUUID(), Date.now(), db).toSQL();
    const literal = (value: unknown) => (typeof value === "number" ? String(value) : `'${String(value instanceof Date ? value.toISOString() : value).replace(/'/g, "''")}'`);
    await db.execute(sql`SET plan_cache_mode = force_generic_plan`);
    await db.execute(sql.raw(`PREPARE worker_recent_plan AS ${query.sql}`));
    const plan = (await db.execute(sql.raw(`EXPLAIN EXECUTE worker_recent_plan(${query.params.map(literal).join(", ")})`))).rows
      .map((row) => Object.values(row as Record<string, string>)[0]).join("\n");
    await db.execute(sql`DEALLOCATE worker_recent_plan`);
    await db.execute(sql`RESET plan_cache_mode`);
    assert.match(plan, /idx_agent_worker_events_agent_bounds/, plan);
    const deletePlan = (await db.execute(sql`EXPLAIN DELETE FROM agent_worker_events WHERE server_id = ${randomUUID()}::uuid AND channel_id IN (${randomUUID()}::uuid, ${randomUUID()}::uuid)`)).rows
      .map((row) => Object.values(row as Record<string, string>)[0]).join("\n");
    assert.match(deletePlan, /idx_agent_worker_events_channel/, deletePlan);
  } finally {
    await db.execute(sql`RESET enable_seqscan`);
  }
});

dbTest("an ageMs past 30 days or a seq past a Postgres integer is malformed: skipped, the rest of the frame kept, the launch acked where it can be", async ({ db, seed }) => {
  const w = await world({ db, seed });
  const allowed = new Map([[w.agent.id, { id: w.agent.id, serverId: w.server.id }]]);
  const result = await ingestWorkerEvents(frame([
    handedOut(w.agent.id, LAUNCH, w.seenTarget),
    delivered(w.agent.id, LAUNCH, 2, Number.MAX_SAFE_INTEGER),
    { ...delivered(w.agent.id, LAUNCH2, 1), seq: 2_147_483_648 },
    delivered(w.agent.id, LAUNCH, 3),
  ]), allowed, Date.now());
  assert.ok(result);
  assert.deepEqual([result.stored, result.skipped.malformed], [2, 2]);
  // LAUNCH acked to 3 (its malformed seq 2 too); LAUNCH2's seq cannot be acked (the daemon's ack schema refuses it).
  assert.deepEqual(result.acks, [{ launchId: LAUNCH, upToSeq: 3 }]);
});

dbTest("timeline: a report's text only for a progress line; the last 7 days by the server's clock, whatever the prune reached", async ({ db, seed }) => {
  const w = await world({ db, seed });
  const allowed = new Map([[w.agent.id, { id: w.agent.id, serverId: w.server.id }]]);
  await ingestWorkerEvents(frame([
    handedOut(w.agent.id, LAUNCH, w.seenTarget),
    event(w.agent.id, LAUNCH, 2, "reported", { reportKind: "progress", text: "Reading the plan" }),
    event(w.agent.id, LAUNCH, 3, "reported", { reportKind: "needs_decision", text: "Which window?" }),
    event(w.agent.id, LAUNCH, 4, "reported", { reportKind: "needs_parent", text: "Only for you" }),
    event(w.agent.id, LAUNCH, 5, "reported", { reportKind: "out_of_scope", text: "Not mine" }),
    // #31: accepted (the enum it shares with the daemon), its text hidden as the others'.
    event(w.agent.id, LAUNCH, 6, "reported", { reportKind: "delivered", text: "agent/private @ 3f9c2ab ready" }),
    event(w.agent.id, LAUNCH, 7, "reported", { reportKind: "out_of_scope", text: "becomes a kind this server does not know" }),
    // #39: accepted the same way (appended to the enum), its text hidden: an allow-list, progress only.
    event(w.agent.id, LAUNCH, 8, "reported", { reportKind: "heads_up", text: "main broken at 9e1f2a0 on agent/private" }),
  ]), allowed, Date.now());
  // #31 (Tenny): a kind this server does not name (a row a newer server stored before a rollback) is hidden too: text shown only for the kinds named.
  await db.update(agentWorkerEvents).set({ data: { reportKind: "handed_over", text: "a newer kind" } as never }).where(and(eq(agentWorkerEvents.agentId, w.agent.id), eq(agentWorkerEvents.seq, 7)));
  const timeline = await readWorkerTimeline(w.agent.id, LAUNCH);
  assert.deepEqual(timeline!.events.filter((each) => each.kind === "reported").map((each) => each.data), [
    { reportKind: "progress", text: "Reading the plan" },
    { reportKind: "needs_decision" },
    { reportKind: "needs_parent" },
    { reportKind: "out_of_scope" },
    { reportKind: "delivered" },
    { reportKind: "handed_over" },
    { reportKind: "heads_up" },
  ]);
  const [stored] = await db.select({ data: agentWorkerEvents.data }).from(agentWorkerEvents).where(and(eq(agentWorkerEvents.agentId, w.agent.id), eq(agentWorkerEvents.seq, 4)));
  assert.equal((stored!.data as { text?: string }).text, "Only for you", "stored as it came");
  // Rows created more than 7 days ago are not read, pruned or not.
  await db.update(agentWorkerEvents).set({ createdAt: new Date(Date.now() - WORKER_EVENT_RETENTION_MS - 60_000) }).where(and(eq(agentWorkerEvents.agentId, w.agent.id), sql`${agentWorkerEvents.seq} >= 4`));
  assert.deepEqual((await readWorkerTimeline(w.agent.id, LAUNCH))!.events.map((each) => each.seq), [1, 2, 3]);
  await db.update(agentWorkerEvents).set({ createdAt: new Date(Date.now() - WORKER_EVENT_RETENTION_MS - 60_000) }).where(eq(agentWorkerEvents.agentId, w.agent.id));
  assert.equal(await readWorkerTimeline(w.agent.id, LAUNCH), null);
});

dbTest("the agents that may wait in a channel: its members and the agents following its threads without being members", async ({ db, seed }) => {
  const { agentsOfChannelTree } = await import("./workerEventsService");
  const { threadFollows } = await import("../db/schema");
  const w = await world({ db, seed });
  const [follower] = await db.insert(agents).values({
    serverId: w.server.id, name: `bot${randomUUID().slice(0, 6)}`, status: "inactive", runtime: "claude", model: "sonnet",
    executionMode: "byoc", creatorType: "user", creatorId: (await seed.human()).id,
  }).returning();
  await db.insert(threadFollows).values({ threadChannelId: w.threadId, followerType: "agent", followerId: follower!.id, parentMessageId: w.rootId, reason: "mentioned" });
  const [thread] = await db.select({ parent: channels.parentChannelId }).from(channels).where(eq(channels.id, w.threadId));
  assert.deepEqual((await agentsOfChannelTree(thread!.parent!)).sort(), [w.agent.id, follower!.id].sort());
});

dbTest("a deleted message's possible waiters: the agents of its conversation and of that conversation's parent, in one query", async ({ db, seed }) => {
  const { agentsOfMessageConversation } = await import("./workerEventsService");
  const w = await world({ db, seed });
  const reply = await createMessage(w.threadId, "user", (await seed.human()).id, "Any news?");
  assert.deepEqual(await agentsOfMessageConversation(reply.id), [w.agent.id], "the thread's parent channel's agent");
  assert.deepEqual(await agentsOfMessageConversation(w.rootId), [w.agent.id]);
  assert.deepEqual(await agentsOfMessageConversation(randomUUID()), []);
});

dbTest("recent: who stopped a Worker, and whom it waits on, as its end named them", async ({ db, seed }) => {
  const w = await world({ db, seed });
  const allowed = new Map([[w.agent.id, { id: w.agent.id, serverId: w.server.id }]]);
  await ingestWorkerEvents(frame([
    handedOut(w.agent.id, LAUNCH, w.seenTarget),
    event(w.agent.id, LAUNCH, 2, "ended", { reason: "stopped_by_person", stoppedBy: "alice", handedBack: 0, durationMs: 1 }),
    handedOut(w.agent.id, LAUNCH2, w.seenTarget),
    event(w.agent.id, LAUNCH2, 2, "ended", { reason: "waiting_on", waitingOn: "bob", handedBack: 0, durationMs: 1 }),
  ]), allowed, Date.now());
  const recent = await listRecentWorkerLaunches(w.agent.id, Date.now());
  const by = new Map(recent.map((launch) => [launch.launchId, launch]));
  assert.deepEqual([by.get(LAUNCH)!.stoppedBy, by.get(LAUNCH)!.waitingOn], ["alice", undefined]);
  assert.deepEqual([by.get(LAUNCH2)!.stoppedBy, by.get(LAUNCH2)!.waitingOn], [undefined, "bob"]);
});
