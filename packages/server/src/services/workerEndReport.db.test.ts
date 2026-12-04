// docs/contracts/worker-events.md, the end report: an `ended` keeps its
// report (counts only under privacy mode), people's reads never show it, an
// agent's untaken reports are what its next start carries, and after a move
// the old Computer may still send its Workers' `ended`, and nothing else: only
// for a launch it started before the move, once per launch, within an hour.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { and, eq, sql } from "drizzle-orm";
import { WORKER_EVENT_END_REPORT_TAKEN_SEQ } from "@botiverse/raft-shared";

import { dbTest } from "../test/integration/dbTest";
import type { Database } from "../db";
import { agentMigrations, agentWorkerEvents, agents, machines } from "../db/schema";
import { addAgent, getOrCreateThread } from "./channelService";
import { createMessage } from "./messageService";
import {
  ingestWorkerEvents,
  listUntakenWorkerEndReports,
  loadWorkerMovedOffAgents,
  readWorkerTimeline,
  WORKER_EVENT_RETENTION_MS,
  WORKER_MOVED_OFF_ENDED_WINDOW_MS,
  type WorkerMovedOffAgent,
} from "./workerEventsService";
import type { createSeed } from "../test/integration/seed";

type Fixture = { db: Database; seed: ReturnType<typeof createSeed> };
const launch = (n: number) => `worker-w${n}-5f0c1d2e-0000-4000-8000-00000000000${n}`;

async function world({ db, seed }: Fixture) {
  const owner = await seed.human();
  const server = await seed.server({ owner });
  const machine = async (name: string) => (await db.insert(machines).values({ serverId: server.id, userId: owner.id, name, apiKeyHash: `unused-${randomUUID()}`, runtimes: ["claude"] }).returning())[0]!;
  const source = await machine("source");
  const target = await machine("target");
  const [agent] = await db.insert(agents).values({
    serverId: server.id, name: `bot${randomUUID().slice(0, 6)}`, status: "inactive", runtime: "claude", model: "sonnet",
    executionMode: "byoc", machineId: source.id, creatorType: "user", creatorId: owner.id,
  }).returning();
  const channel = await seed.channel({ server, members: [owner] });
  await addAgent(channel.id, agent!.id);
  const root = await createMessage(channel.id, "user", owner.id, "Fix the retry");
  await getOrCreateThread(root.id, owner.id, "user");
  return { db, owner, server, source, target, agent: agent!, object: `#${channel.name}:${root.id.slice(0, 8)}` };
}

const event = (agentId: string, launchId: string, seq: number, kind: string, data: Record<string, unknown>) => ({
  agentId, launchId, worker: `w${launchId.slice(8, 9)}`, seq, at: "2026-11-26T10:00:00.000Z", ageMs: 0, kind, data,
});
const handedOut = (agentId: string, launchId: string, object: string) => event(agentId, launchId, 1, "handed_out", { object, objectKind: "thread", runtime: "claude" });
const REPORT = {
  head: "w1 (#eng:abcd1234) ended: you moved to another Computer. #eng:abcd1234 is yours again.",
  tail: "Its files moved with you.\nIt left work in 1 repo:\n  repos/slock, branch agent/retry-fix: 3 commits not pushed (a1b2c3d, 9f8e7d6, 0c1d2e3)\nNext: cd repos/slock && git status, then push agent/retry-fix, or finish it yourself.",
  summary: "ended: you moved to another Computer",
  counts: { repos: 1, reposWithWork: 1, unpushed: 3, changed: 0, untracked: 0, kept: false, incomplete: false },
};
const ended = (agentId: string, launchId: string, seq: number, report: Record<string, unknown> | null = REPORT) =>
  event(agentId, launchId, seq, "ended", { reason: "stopped", handedBack: 0, durationMs: 60_000, ...(report ? { report } : {}) });
const frame = (events: unknown[]) => ({ protocolVersion: 1, events });
const taken = (agentId: string, launchId: string) => event(agentId, launchId, WORKER_EVENT_END_REPORT_TAKEN_SEQ, "end_report_taken", {});

dbTest("an ended keeps its end report (counts only under privacy mode); a timeline never shows it nor end_report_taken; untaken reports are listed once per launch, newest first, for 7 days", async ({ db, seed }) => {
  const w = await world({ db, seed });
  const allowed = new Map([[w.agent.id, { id: w.agent.id, serverId: w.server.id }]]);
  const now = Date.now();
  const stored = await ingestWorkerEvents(frame([
    handedOut(w.agent.id, launch(1), w.object), ended(w.agent.id, launch(1), 2),
    handedOut(w.agent.id, launch(2), w.object), ended(w.agent.id, launch(2), 2),
    handedOut(w.agent.id, launch(3), w.object), ended(w.agent.id, launch(3), 2, null),
  ]), allowed, now, { privacy: false });
  assert.equal(stored!.stored, 6);
  // Under privacy mode only the counts stay, whatever the daemon sent.
  await ingestWorkerEvents(frame([handedOut(w.agent.id, launch(4), w.object), ended(w.agent.id, launch(4), 2)]), allowed, now, { privacy: true });
  const [private4] = await db.select({ data: agentWorkerEvents.data }).from(agentWorkerEvents).where(and(eq(agentWorkerEvents.launchId, launch(4)), eq(agentWorkerEvents.kind, "ended")));
  assert.deepEqual((private4!.data as { report?: unknown }).report, { counts: REPORT.counts });

  // Launch 2's item was taken; launch 3 has no report.
  await ingestWorkerEvents(frame([taken(w.agent.id, launch(2))]), allowed, now, { privacy: false });
  const reports = await listUntakenWorkerEndReports(w.agent.id, Date.now());
  assert.deepEqual(reports.map((each) => each.launchId).sort(), [launch(1), launch(4)]);
  const one = reports.find((each) => each.launchId === launch(1))!;
  assert.deepEqual({ ...one, endedAt: "" }, { launchId: launch(1), worker: "w1", object: w.object, endedAt: "", reason: "stopped", report: REPORT });

  // People's reads: no report, no end_report_taken.
  const timeline = await readWorkerTimeline(w.agent.id, launch(2));
  assert.deepEqual(timeline!.events.map((each) => each.kind), ["handed_out", "ended"]);
  assert.equal("report" in (timeline!.events[1]!.data as object), false);

  // Past 7 days: not listed.
  await db.update(agentWorkerEvents).set({ createdAt: new Date(Date.now() - WORKER_EVENT_RETENTION_MS - 60_000) }).where(eq(agentWorkerEvents.launchId, launch(1)));
  assert.deepEqual((await listUntakenWorkerEndReports(w.agent.id, Date.now())).map((each) => each.launchId), [launch(4)]);
});

dbTest("after a move the old Computer's ended is taken only for a launch it started before the move, once, within the hour; nothing else of it is", async ({ db, seed }) => {
  const w = await world({ db, seed });
  const here = new Map([[w.agent.id, { id: w.agent.id, serverId: w.server.id }]]);
  // On the old Computer: a launch from before it came here, one it started, then the move.
  await ingestWorkerEvents(frame([handedOut(w.agent.id, launch(5), w.object)]), here, Date.now());
  await new Promise((resolve) => setTimeout(resolve, 20));
  const onSince = new Date();
  await new Promise((resolve) => setTimeout(resolve, 20));
  await ingestWorkerEvents(frame([handedOut(w.agent.id, launch(1), w.object)]), here, Date.now());
  await new Promise((resolve) => setTimeout(resolve, 20));
  const flippedAt = new Date();
  await new Promise((resolve) => setTimeout(resolve, 20));
  // Started after the move (on the new Computer, say): its handed_out is stored after the flip.
  await ingestWorkerEvents(frame([handedOut(w.agent.id, launch(2), w.object)]), here, Date.now());
  const moved = new Map<string, WorkerMovedOffAgent>([[w.agent.id, { id: w.agent.id, serverId: w.server.id, flippedAt, onSince }]]);
  const asked: string[][] = [];
  const movedOff = async (ids: readonly string[]) => { asked.push([...ids]); return moved; };
  const none = new Map();
  const inWindow = flippedAt.getTime() + 60_000;

  const first = await ingestWorkerEvents(frame([
    // Not an ended: refused.
    event(w.agent.id, launch(1), 2, "delivered", { messageId: "m-1", sender: "human", via: "queued" }),
    taken(w.agent.id, launch(1)),
    // Its ended: taken, once.
    ended(w.agent.id, launch(1), 4),
    ended(w.agent.id, launch(1), 5),
    // A launch started after the move, one from before the agent was here, one never handed out: refused.
    ended(w.agent.id, launch(2), 2),
    ended(w.agent.id, launch(5), 2),
    ended(w.agent.id, launch(6), 2),
  ]), none, inWindow, { movedOff, privacy: false });
  assert.deepEqual(asked, [[w.agent.id]], "asked once, only for agents not here with an ended");
  assert.equal(first!.movedAccepted, 1);
  assert.equal(first!.skipped.notAllowed, 6);
  assert.deepEqual(new Map(first!.acks.map((ack) => [ack.launchId, ack.upToSeq])).get(launch(1)), WORKER_EVENT_END_REPORT_TAKEN_SEQ, "refused ones are acked too");
  const kinds = async (launchId: string) => (await db.select({ kind: agentWorkerEvents.kind, seq: agentWorkerEvents.seq }).from(agentWorkerEvents).where(eq(agentWorkerEvents.launchId, launchId)).orderBy(agentWorkerEvents.seq)).map((row) => `${row.seq}:${row.kind}`);
  assert.deepEqual(await kinds(launch(1)), ["1:handed_out", "4:ended"]);
  assert.deepEqual(await kinds(launch(2)), ["1:handed_out"]);
  assert.deepEqual(await kinds(launch(5)), ["1:handed_out"]);

  // Once per launch: a later ended of it is refused.
  const again = await ingestWorkerEvents(frame([ended(w.agent.id, launch(1), 6)]), none, inWindow, { movedOff, privacy: false });
  assert.deepEqual([again!.movedAccepted ?? 0, again!.skipped.notAllowed], [0, 1]);

  // Past the hour: refused.
  await ingestWorkerEvents(frame([handedOut(w.agent.id, launch(7), w.object)]), here, Date.now());
  const late = new Map<string, WorkerMovedOffAgent>([[w.agent.id, { id: w.agent.id, serverId: w.server.id, flippedAt: new Date(Date.now() + 10), onSince: null }]]);
  await new Promise((resolve) => setTimeout(resolve, 20));
  const pastHour = await ingestWorkerEvents(frame([ended(w.agent.id, launch(7), 2)]), none, late.get(w.agent.id)!.flippedAt.getTime() + WORKER_MOVED_OFF_ENDED_WINDOW_MS + 1, { movedOff: async () => late, privacy: false });
  assert.deepEqual([pastHour!.movedAccepted ?? 0, pastHour!.skipped.notAllowed], [0, 1]);
  // Without the seam (a caller that knows of no move): refused as before.
  const plain = await ingestWorkerEvents(frame([ended(w.agent.id, launch(7), 3)]), none, Date.now(), { privacy: false });
  assert.equal(plain!.skipped.notAllowed, 1);
  assert.deepEqual(await kinds(launch(7)), ["1:handed_out"]);
});

dbTest("the agents a Computer moved away within the hour, with the flip that brought each there; none back on it, none older", async ({ db, seed }) => {
  const w = await world({ db, seed });
  const now = Date.now();
  // States past the flip that need no landing receipt (a completed move needs one).
  const migration = async (from: string, to: string, flippedAt: Date, state: "arriving" | "aborted") => db.insert(agentMigrations).values({
    serverId: w.server.id, agentId: w.agent.id, sourceMachineId: from, targetMachineId: to, state, flippedAt,
    contractVersion: 2, grantKey: `end-report-test:${randomUUID()}`, prepDeadlineAt: flippedAt, transferDeadlineAt: flippedAt,
    arrivalDeadlineAt: flippedAt, sourceMachineNameSnapshot: "Source", targetMachineNameSnapshot: "Target", initiatedByUserId: w.owner.id,
  } as typeof agentMigrations.$inferInsert);
  const arrived = new Date(now - 3 * 60 * 60_000);
  await migration(w.target.id, w.source.id, arrived, "aborted");
  const flipped = new Date(now - 10 * 60_000);
  await migration(w.source.id, w.target.id, flipped, "arriving");
  await db.update(agents).set({ machineId: w.target.id }).where(eq(agents.id, w.agent.id));
  const moved = await loadWorkerMovedOffAgents(w.source.id, [w.agent.id, randomUUID()], now);
  assert.deepEqual([...moved.values()].map((each) => ({ id: each.id, flippedAt: each.flippedAt.toISOString(), onSince: each.onSince?.toISOString() ?? null })), [
    { id: w.agent.id, flippedAt: flipped.toISOString(), onSince: arrived.toISOString() },
  ]);
  assert.equal((await loadWorkerMovedOffAgents(w.target.id, [w.agent.id], now)).size, 0, "not the Computer it moved to");
  assert.equal((await loadWorkerMovedOffAgents(w.source.id, [w.agent.id], now + WORKER_MOVED_OFF_ENDED_WINDOW_MS)).size, 0, "past the hour");
  await db.update(agents).set({ machineId: w.source.id }).where(eq(agents.id, w.agent.id));
  assert.equal((await loadWorkerMovedOffAgents(w.source.id, [w.agent.id], now)).size, 0, "back on it: its events are its own again");
  assert.equal((await db.select({ n: sql<number>`count(*)` }).from(agentMigrations).where(eq(agentMigrations.agentId, w.agent.id)))[0]!.n, 2);
});

dbTest("an end_report (a daemon start's item after its ended went, or never): kept (counts only under privacy), listed as the launch's report with its ended's reason, never shown in the timeline", async ({ db, seed }) => {
  const w = await world({ db, seed });
  const allowed = new Map([[w.agent.id, { id: w.agent.id, serverId: w.server.id }]]);
  const restarted = { ...REPORT, head: "w1 (#eng:abcd1234) ended: this Computer's daemon restarted. #eng:abcd1234 is yours again.", summary: "ended: daemon restarted" };
  // A shutdown: its ended (no report) went first; the next start's end_report follows, past a seq gap.
  await ingestWorkerEvents(frame([handedOut(w.agent.id, launch(1), w.object), event(w.agent.id, launch(1), 2, "ended", { reason: "daemon_shutdown", handedBack: 0, durationMs: 1 })]), allowed, Date.now(), { privacy: false });
  await new Promise((resolve) => setTimeout(resolve, 5));
  await ingestWorkerEvents(frame([event(w.agent.id, launch(1), 19, "end_report", { report: restarted })]), allowed, Date.now(), { privacy: false });
  // A crash: no ended at all.
  await ingestWorkerEvents(frame([handedOut(w.agent.id, launch(2), w.object), event(w.agent.id, launch(2), 18, "end_report", { report: restarted })]), allowed, Date.now(), { privacy: true });
  const reports = await listUntakenWorkerEndReports(w.agent.id, Date.now());
  const byLaunch = new Map(reports.map((each) => [each.launchId, each]));
  assert.deepEqual([byLaunch.get(launch(1))?.reason, byLaunch.get(launch(1))?.report], ["daemon_shutdown", restarted]);
  assert.deepEqual([byLaunch.get(launch(2))?.reason, byLaunch.get(launch(2))?.report], [null, { counts: REPORT.counts }], "privacy mode: counts only");
  assert.deepEqual((await readWorkerTimeline(w.agent.id, launch(1)))!.events.map((each) => each.kind), ["handed_out", "ended"]);
  // Taken: not listed any more.
  await ingestWorkerEvents(frame([taken(w.agent.id, launch(1))]), allowed, Date.now(), { privacy: false });
  assert.deepEqual((await listUntakenWorkerEndReports(w.agent.id, Date.now())).map((each) => each.launchId), [launch(2)]);
});

dbTest("end_report_taken has its own seq: the new Computer's taken and the old Computer's late ended of the launch are both kept, in either order; a second taken and a taken at any other seq are not", async ({ db, seed }) => {
  const w = await world({ db, seed });
  const here = new Map([[w.agent.id, { id: w.agent.id, serverId: w.server.id }]]);
  // On the old Computer, before the move: two launches, each with a daemon start's end_report (seq 18), its ended still queued there.
  await ingestWorkerEvents(frame([
    handedOut(w.agent.id, launch(1), w.object), event(w.agent.id, launch(1), 18, "end_report", { report: REPORT }),
    handedOut(w.agent.id, launch(2), w.object), event(w.agent.id, launch(2), 18, "end_report", { report: REPORT }),
  ]), here, Date.now(), { privacy: false });
  await new Promise((resolve) => setTimeout(resolve, 20));
  const flippedAt = new Date();
  const movedOff = async () => new Map<string, WorkerMovedOffAgent>([[w.agent.id, { id: w.agent.id, serverId: w.server.id, flippedAt, onSince: null }]]);
  const lateEnded = (launchId: string) => ingestWorkerEvents(frame([ended(w.agent.id, launchId, 19)]), new Map(), flippedAt.getTime() + 60_000, { movedOff, privacy: false });
  // The new Computer's start lists both; the parent takes them there.
  assert.deepEqual((await listUntakenWorkerEndReports(w.agent.id, Date.now())).map((each) => each.launchId).sort(), [launch(1), launch(2)]);
  // Launch 1: the taken first, then the old Computer's ended at the seq after the server's (19).
  assert.equal((await ingestWorkerEvents(frame([taken(w.agent.id, launch(1))]), here, Date.now(), { privacy: false }))!.stored, 1);
  const late1 = await lateEnded(launch(1));
  assert.deepEqual([late1!.stored, late1!.skipped.duplicate], [1, 0], "the late ended is kept, not a duplicate of the taken");
  // Launch 2: the ended first, then the taken.
  assert.equal((await lateEnded(launch(2)))!.stored, 1);
  assert.equal((await ingestWorkerEvents(frame([taken(w.agent.id, launch(2))]), here, Date.now(), { privacy: false }))!.stored, 1);
  const kinds = async (launchId: string) => (await db.select({ kind: agentWorkerEvents.kind, seq: agentWorkerEvents.seq }).from(agentWorkerEvents).where(eq(agentWorkerEvents.launchId, launchId)).orderBy(agentWorkerEvents.seq)).map((row) => `${row.seq}:${row.kind}`);
  for (const launchId of [launch(1), launch(2)]) assert.deepEqual(await kinds(launchId), ["1:handed_out", "18:end_report", "19:ended", `${WORKER_EVENT_END_REPORT_TAKEN_SEQ}:end_report_taken`]);
  assert.deepEqual(await listUntakenWorkerEndReports(w.agent.id, Date.now()), []);
  // Taken again (another Computer, a resend): a duplicate. At any other seq: malformed.
  const again = await ingestWorkerEvents(frame([taken(w.agent.id, launch(1)), event(w.agent.id, launch(1), 20, "end_report_taken", {})]), here, Date.now(), { privacy: false });
  assert.deepEqual([again!.stored, again!.skipped.duplicate, again!.skipped.malformed], [0, 1, 1]);
});

dbTest("#22 B.3: a Worker started with no conversation: its report reaches a daemon that reads holdings (objects [], no object), not an older one; objects follow its events", async ({ db, seed }) => {
  const w = await world({ db, seed });
  const allowed = new Map([[w.agent.id, { id: w.agent.id, serverId: w.server.id }]]);
  await ingestWorkerEvents(frame([
    event(w.agent.id, launch(6), 1, "handed_out", { conversations: [] }), ended(w.agent.id, launch(6), 2),
    handedOut(w.agent.id, launch(7), w.object),
    event(w.agent.id, launch(7), 2, "delegated", { mode: "full", object: "#eng:#8", objectKind: "task" }),
    ended(w.agent.id, launch(7), 3),
  ]), allowed, Date.now(), { privacy: false });
  const older = await listUntakenWorkerEndReports(w.agent.id, Date.now());
  assert.deepEqual(older.map((each) => [each.launchId, each.object, "objects" in each]), [[launch(7), w.object, false]]);
  const capable = await listUntakenWorkerEndReports(w.agent.id, Date.now(), undefined, { record: async () => null });
  const byLaunch = new Map(capable.map((each) => [each.launchId, each]));
  assert.deepEqual([byLaunch.get(launch(6))!.object, byLaunch.get(launch(6))!.objects], [undefined, []]);
  assert.deepEqual([byLaunch.get(launch(7))!.object, byLaunch.get(launch(7))!.objects], [w.object, [w.object, "#eng:#8"]]);
});
