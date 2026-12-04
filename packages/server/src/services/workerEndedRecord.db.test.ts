// docs/contracts/worker-events.md, step 3b: a Worker's ended record. One
// system message in the task conversation it handled, written with the
// `ended` row in one transaction (a resend writes none), never for an end the
// server receives over an hour late, never where the agent can no longer
// post, threads only behind their flag; plain text, no metadata, nobody's
// unread, no inbox fact, no mention; the note only from a daemon whose
// Workers are told it is public.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { and, eq } from "drizzle-orm";

import { dbTest } from "../test/integration/dbTest";
import type { Database } from "../db";
import { agentWorkerEvents, agents, inboxNotificationFacts, machines, messageMentions, messages } from "../db/schema";
import { addAgent, getOrCreateThread } from "./channelService";
import { createMessage } from "./messageService";
import { ensureTaskConversation } from "./taskConversationService";
import * as taskService from "./taskService";
import { ingestWorkerEvents, type WorkerConversation } from "./workerEventsService";
import { planWorkerEndedRecord, WORKER_ENDED_RECORD_MAX_AGE_MS, WORKER_ENDED_RECORD_SUBTYPE, writeWorkerEndedRecord } from "./workerEndedRecord";
import type { createSeed } from "../test/integration/seed";

type Fixture = { db: Database; seed: ReturnType<typeof createSeed> };
const LAUNCH = "worker-w3-5f0c1d2e-0000-4000-8000-000000000003";

async function world({ db, seed }: Fixture) {
  const owner = await seed.human();
  const alice = await seed.human();
  const server = await seed.server({ owner, members: [alice] });
  const [machine] = await db.insert(machines).values({ serverId: server.id, userId: owner.id, name: "c", apiKeyHash: `unused-${randomUUID()}`, runtimes: ["claude"] }).returning();
  const [agent] = await db.insert(agents).values({
    serverId: server.id, name: `Sage${randomUUID().slice(0, 4)}`, status: "inactive", runtime: "claude", model: "sonnet",
    executionMode: "byoc", machineId: machine!.id, creatorType: "user", creatorId: owner.id,
  }).returning();
  const channel = await seed.channel({ server, members: [owner, alice] });
  await addAgent(channel.id, agent!.id);
  const taskIn = async (channelId: string) => {
    const { tasks: [task] } = await taskService.createTasks(channelId, "user", owner.id, [{ title: "Plan the window" }]);
    const ensured = await ensureTaskConversation(task!.id);
    assert.ok(ensured);
    return { channelId: ensured.conversation.canonicalChannelId, parentMessageId: null, taskId: task!.id } satisfies WorkerConversation;
  };
  const root = await createMessage(channel.id, "user", owner.id, "Plan it");
  const thread = await getOrCreateThread(root.id, owner.id, "user");
  // A channel the agent is not in: it may not post there.
  const other = await seed.channel({ server, members: [owner] });
  return { server, agent: agent!, alice, task: await taskIn(channel.id), foreignTask: await taskIn(other.id), thread: { channelId: thread.id, parentMessageId: root.id, taskId: null } satisfies WorkerConversation };
}

const frame = (events: unknown[]) => ({ protocolVersion: 1, events });
const handedOut = (agentId: string, seq = 1) => ({ agentId, launchId: LAUNCH, worker: "w3", seq, at: "2026-11-25T10:00:00.000Z", ageMs: 0, kind: "handed_out", data: { object: "#eng:#7", objectKind: "task" } });
const ended = (agentId: string, data: Record<string, unknown>, ageMs = 0) => ({ agentId, launchId: LAUNCH, worker: "w3", seq: 2, at: "2026-11-25T10:47:00.000Z", ageMs, kind: "ended", data: { handedBack: 0, durationMs: 47 * 60_000, ...data } });

function ingest(w: Awaited<ReturnType<typeof world>>, conversation: WorkerConversation, events: unknown[], options: { endingNote?: boolean; workerV1On?: boolean; privacy?: boolean; write?: typeof writeWorkerEndedRecord } = {}) {
  const published: string[] = [];
  return {
    published,
    result: ingestWorkerEvents(frame(events), new Map([[w.agent.id, { id: w.agent.id, serverId: w.server.id }]]), Date.now(), {
      resolveConversation: async () => conversation,
      agentCanView: async () => true,
      endingNote: options.endingNote ?? true,
      privacy: options.privacy ?? false,
      endedRecord: {
        plan: (input) => planWorkerEndedRecord(input, { workerV1On: async () => options.workerV1On === true }),
        write: (tx, plan) => (options.write ?? writeWorkerEndedRecord)(tx, plan),
        publish: async (_plan, message) => { published.push(message.id); },
      },
    }),
  };
}

async function records(db: Database, channelId: string) {
  return db.select().from(messages).where(and(eq(messages.channelId, channelId), eq(messages.systemSubtype, WORKER_ENDED_RECORD_SUBTYPE)));
}

dbTest("a task conversation gets one record: Sage's text, plain, no metadata, nobody's unread, no mention or inbox fact; a resend writes none", async ({ db, seed }) => {
  const w = await world({ db, seed });
  const events = [handedOut(w.agent.id), ended(w.agent.id, { reason: "done", note: `PR opened. @${w.alice.name} please review.`, handedBack: 1 })];
  const first = ingest(w, w.task, events);
  assert.equal((await first.result)!.records, 1);
  const [record] = await records(db, w.task.channelId);
  assert.ok(record);
  assert.equal(record.content, `Worker w3 of @${w.agent.name} finished (ran 47m): PR opened. @${w.alice.name} please review. · 1 message handed back to @${w.agent.name}`);
  assert.deepEqual([record.messageType, record.countsUnread, record.actionMetadata ?? null], ["system", false, null]);
  assert.deepEqual(first.published, [record.id]);
  // @alice in the text is only text: no mention row, no inbox fact for anyone.
  assert.deepEqual(await db.select().from(messageMentions).where(eq(messageMentions.messageId, record.id)), []);
  assert.deepEqual(await db.select().from(inboxNotificationFacts).where(eq(inboxNotificationFacts.messageId, record.id)), []);
  // The same frame again (an ack that was lost): the ended row exists, so no second record.
  const again = ingest(w, w.task, events);
  assert.equal((await again.result)!.records, 0);
  assert.equal((await records(db, w.task.channelId)).length, 1);
  assert.deepEqual(again.published, []);
});

dbTest("no record for an end received over an hour late, where the agent cannot post, or in a thread with the flag off; the end is on the timeline all the same", async ({ db, seed }) => {
  const w = await world({ db, seed });
  const late = ingest(w, w.task, [handedOut(w.agent.id), ended(w.agent.id, { reason: "done" }, WORKER_ENDED_RECORD_MAX_AGE_MS + 1)]);
  assert.deepEqual((await late.result)!.recordSkips, ["too_old"]);
  assert.equal((await records(db, w.task.channelId)).length, 0);
  assert.equal((await db.select().from(agentWorkerEvents).where(and(eq(agentWorkerEvents.agentId, w.agent.id), eq(agentWorkerEvents.kind, "ended")))).length, 1, "on the timeline");
  await db.delete(agentWorkerEvents).where(eq(agentWorkerEvents.agentId, w.agent.id));
  const foreign = ingest(w, w.foreignTask, [handedOut(w.agent.id), ended(w.agent.id, { reason: "expired" })]);
  assert.deepEqual((await foreign.result)!.recordSkips, ["cannot_post"]);
  assert.equal((await records(db, w.foreignTask.channelId)).length, 0);
  await db.delete(agentWorkerEvents).where(eq(agentWorkerEvents.agentId, w.agent.id));
  const thread = ingest(w, w.thread, [handedOut(w.agent.id), ended(w.agent.id, { reason: "done", note: "Done." })]);
  assert.deepEqual((await thread.result)!.recordSkips, ["worker_v1_off"]);
  assert.equal((await records(db, w.thread.channelId)).length, 0);
});

dbTest("threads get a record with their flag on; a daemon that does not tell its Workers the note is public posts and stores no note", async ({ db, seed }) => {
  const w = await world({ db, seed });
  const thread = ingest(w, w.thread, [handedOut(w.agent.id), ended(w.agent.id, { reason: "stopped_by_person", stoppedBy: w.alice.name, note: "Half done." })], { workerV1On: true, endingNote: false });
  assert.equal((await thread.result)!.records, 1);
  const stored = await db.select().from(messages).where(eq(messages.systemSubtype, WORKER_ENDED_RECORD_SUBTYPE));
  assert.deepEqual(stored.map((each) => each.content), [`Worker w3 of @${w.agent.name} stopped (stopped by @${w.alice.name}) after 47m: no note`]);
  const [row] = await db.select({ data: agentWorkerEvents.data }).from(agentWorkerEvents).where(and(eq(agentWorkerEvents.agentId, w.agent.id), eq(agentWorkerEvents.kind, "ended")));
  assert.equal("note" in (row!.data as Record<string, unknown>), false, "not stored either");
});

dbTest("the server's privacy mode drops the note at ingest, whatever the daemon sent: no note posted or stored", async ({ db, seed }) => {
  const w = await world({ db, seed });
  const run = ingest(w, w.task, [handedOut(w.agent.id), ended(w.agent.id, { reason: "done", note: "Secret detail." })], { privacy: true });
  assert.equal((await run.result)!.records, 1);
  const [record] = await records(db, w.task.channelId);
  assert.equal(record!.content, `Worker w3 of @${w.agent.name} finished (ran 47m): no note`);
  const [row] = await db.select({ data: agentWorkerEvents.data }).from(agentWorkerEvents).where(and(eq(agentWorkerEvents.agentId, w.agent.id), eq(agentWorkerEvents.kind, "ended")));
  assert.equal("note" in (row!.data as Record<string, unknown>), false);
});

dbTest("a record Postgres refuses as data: the ended row is stored without it, and acked", async ({ db, seed }) => {
  const w = await world({ db, seed });
  const refuse = async () => { throw Object.assign(new Error("invalid byte sequence"), { code: "22021" }); };
  const run = ingest(w, w.task, [handedOut(w.agent.id), ended(w.agent.id, { reason: "done" })], { write: refuse });
  const result = (await run.result)!;
  assert.deepEqual([result.records, result.recordSkips, result.acks], [0, ["unstorable"], [{ launchId: LAUNCH, upToSeq: 2 }]]);
  assert.equal((await records(db, w.task.channelId)).length, 0);
  assert.equal((await db.select().from(agentWorkerEvents).where(and(eq(agentWorkerEvents.agentId, w.agent.id), eq(agentWorkerEvents.kind, "ended")))).length, 1, "on the timeline");
});

dbTest("an end waiting on someone is paused, naming them (or someone else); the Computer's shutdown and a failed start say so", async ({ db, seed }) => {
  const w = await world({ db, seed });
  const run = ingest(w, w.task, [handedOut(w.agent.id), ended(w.agent.id, { reason: "waiting_on", waitingOn: w.alice.name, note: "Asked about the window." })]);
  assert.equal((await run.result)!.records, 1);
  const [record] = await records(db, w.task.channelId);
  assert.equal(record!.content, `Worker w3 of @${w.agent.name} paused, waiting on @${w.alice.name} (ran 47m): Asked about the window.`);
});
