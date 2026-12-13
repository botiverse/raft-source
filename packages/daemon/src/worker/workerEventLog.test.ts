// Worker observability: the timeline's queue (seq per launch, the cap, acks,
// resends, privacy, a bad event dropped) and the waiting list (the 2-minute
// mark, hand-backs, settling, 24 h), both on disk across a daemon restart.
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, test, vi } from "vitest";
import { WORKER_EVENT_END_REPORT_TAKEN_SEQ, type WorkerEventsFrame } from "@botiverse/raft-shared";
import { WORKER_EVENTS_FILE, WorkerEventLog, type WorkerEventLogDeps } from "./workerEventLog";
import { agentStateFile } from "../agentStateFiles";

const LAUNCH = "worker-w1-5f0c1d2e-0000-4000-8000-000000000001";
const LAUNCH2 = "worker-w2-5f0c1d2e-0000-4000-8000-000000000002";
let dir: string;
let traces: Array<{ name: string; attrs: Record<string, unknown> }>;

beforeEach(() => {
  dir = mkdtempSync(path.join(os.tmpdir(), "worker-events-"));
  traces = [];
});
afterEach(() => {
  vi.useRealTimers();
  rmSync(dir, { recursive: true, force: true });
});

function log(extra: Partial<WorkerEventLogDeps> = {}) {
  const frames: WorkerEventsFrame[] = [];
  let connected = true;
  let privacy = false;
  const events = new WorkerEventLog({ dataDir: dir, sendDelayMs: 0, recordEvent: (name, attrs) => { traces.push({ name, attrs }); }, ...extra });
  events.setTransport({ send: (frame) => { if (!connected) return false; frames.push(frame); return true; }, privacy: () => privacy });
  return {
    events,
    frames,
    setConnected: (value: boolean) => { connected = value; },
    setPrivacy: (value: boolean) => { privacy = value; },
  };
}

const delivered = (n: number, launchId = LAUNCH, worker = "w1") => ({
  agentId: "agent-1", launchId, worker, kind: "delivered" as const, data: { messageId: `m-${n}`, sender: "human" as const, via: "queued" as const },
});

test("seq runs 1, 2, 3 per launch; nothing goes to a server that does not read events", () => {
  const { events, frames } = log();
  events.append(delivered(1));
  events.append(delivered(2));
  events.append(delivered(3, LAUNCH2, "w2"));
  assert.deepEqual(events.queued("agent-1").map((event) => [event.launchId, event.seq]), [[LAUNCH, 1], [LAUNCH, 2], [LAUNCH2, 1]]);
  assert.equal(frames.length, 0, "no capability, no frame");
});

test("at most 5,000 wait per agent: the oldest go, and the drop is traced", () => {
  const { events } = log({ maxQueuedPerAgent: 3 });
  for (let n = 1; n <= 5; n += 1) events.append(delivered(n));
  assert.deepEqual(events.queued("agent-1").map((event) => event.seq), [3, 4, 5]);
  events.flush();
  const dropped = traces.find((trace) => trace.name === "daemon.worker.events_dropped");
  assert.deepEqual([dropped?.attrs.dropped_count, dropped?.attrs.reason], [2, "queue_full"]);
});

test("frames: one at a time, at most 200, ageMs by send time; an ack forgets up to its seq and sends the next", () => {
  let now = 1_000_000;
  const { events, frames } = log({ now: () => now });
  for (let n = 1; n <= 250; n += 1) events.append(delivered(n));
  now += 5_000;
  events.setServerReads(true);
  assert.equal(frames.length, 1);
  assert.equal(frames[0]!.events.length, 200);
  assert.deepEqual([frames[0]!.events[0]!.seq, frames[0]!.events[199]!.seq], [1, 200]);
  assert.equal(frames[0]!.events[0]!.ageMs, 5_000);
  events.append(delivered(251));
  assert.equal(frames.length, 1, "nothing more while one is out");
  events.onAck([{ launchId: LAUNCH, upToSeq: 200 }]);
  assert.equal(frames.length, 2);
  assert.deepEqual(frames[1]!.events.map((event) => event.seq), Array.from({ length: 51 }, (_, index) => 201 + index));
  events.onAck([{ launchId: LAUNCH, upToSeq: 251 }]);
  assert.deepEqual(events.queued("agent-1"), []);
  assert.equal(frames.length, 2, "nothing left to send");
});

test("no ack: the same again after the wait; a reconnect sends everything unacked again", () => {
  vi.useFakeTimers();
  const { events, frames, setConnected } = log({ ackWaitMs: 30_000 });
  events.append(delivered(1));
  events.append(delivered(2));
  events.setServerReads(true);
  assert.equal(frames.length, 1);
  vi.advanceTimersByTime(30_000);
  assert.equal(frames.length, 2);
  assert.deepEqual(frames[1]!.events.map((event) => event.seq), [1, 2], "resent");
  events.onAck([{ launchId: LAUNCH, upToSeq: 1 }]);
  assert.deepEqual(frames[2]!.events.map((event) => event.seq), [2], "the rest at once");
  // Disconnected before its ack: nothing goes; the next connection's context sends what is left.
  setConnected(false);
  events.setServerReads(false);
  events.append(delivered(3));
  vi.advanceTimersByTime(60_000);
  assert.equal(frames.length, 3);
  setConnected(true);
  events.setServerReads(true);
  assert.deepEqual(frames[3]!.events.map((event) => event.seq), [2, 3]);
});

test("a bad event is dropped and traced; the rest of the frame goes", () => {
  const { events, frames } = log();
  events.append(delivered(1));
  events.append({ ...delivered(2), data: { messageId: "not an id", sender: "human", via: "queued" } });
  events.append(delivered(3));
  events.setServerReads(true);
  assert.deepEqual(frames[0]!.events.map((event) => event.seq), [1, 3]);
  assert.deepEqual(events.queued("agent-1").map((event) => event.seq), [1, 3], "never sent again");
  const dropped = traces.find((trace) => trace.name === "daemon.worker.event_dropped");
  assert.deepEqual([dropped?.attrs.seq, dropped?.attrs.reason, dropped?.attrs.kind], [2, "malformed", "delivered"]);
});

test("privacy mode: the frame carries no rule, reported text, tool or ending note", () => {
  const { events, frames, setPrivacy } = log();
  setPrivacy(true);
  events.append({ agentId: "agent-1", launchId: LAUNCH, worker: "w1", kind: "handed_out", data: { object: "#eng:#7", objectKind: "task", rule: "secret rule" } });
  events.append({ agentId: "agent-1", launchId: LAUNCH, worker: "w1", kind: "reported", data: { reportKind: "progress", text: "secret progress" } });
  events.append({ agentId: "agent-1", launchId: LAUNCH, worker: "w1", kind: "ended", data: { reason: "done", note: "secret note", handedBack: 0, durationMs: 10 } });
  events.setServerReads(true);
  assert.ok(!JSON.stringify(frames[0]).includes("secret"));
  assert.deepEqual(frames[0]!.events.map((event) => event.data), [{ object: "#eng:#7", objectKind: "task" }, { reportKind: "progress" }, { reason: "done", handedBack: 0, durationMs: 10 }]);
});

test("a daemon restart: unacked events, seq counters and the waiting list come back from disk; held messages are the parent's now", () => {
  let now = 1_000_000;
  const first = log({ now: () => now });
  first.events.append(delivered(1));
  first.events.append(delivered(2));
  first.events.waitStart({ agentId: "agent-1", object: "#eng:#7", messageId: "m-1", sinceMs: now, holder: "w1", launchId: LAUNCH, worker: "w1" });
  first.events.stop();
  now += 30_000;
  const second = log({ now: () => now });
  assert.deepEqual(second.events.queued("agent-1").map((event) => event.seq), [1, 2]);
  assert.deepEqual(second.events.waitingOf("agent-1").map((entry) => [entry.messageId, entry.holder]), [["m-1", "w1"]]);
  second.events.workersGone();
  assert.deepEqual(second.events.waitingOf("agent-1").map((entry) => entry.holder), ["parent"]);
  const handed = second.events.queued("agent-1").at(-1)!;
  assert.deepEqual([handed.kind, handed.seq, handed.data], ["handed_to_parent", 3, { messageId: "m-1", reason: "ended", waitedMs: 30_000 }], "the same timeline, its next seq");
  second.events.stop();
});

test("a record that is not JSON reads as nothing", () => {
  writeFileSync(agentStateFile(dir, "agent-1", WORKER_EVENTS_FILE), "{nope");
  const { events } = log();
  assert.deepEqual(events.queued("agent-1"), []);
});

test("the waiting list: human_waiting at the 2-minute mark once, settled by a reply, or expired after 24 h (also after a restart)", () => {
  vi.useFakeTimers({ now: 1_000_000 });
  const first = log({ now: () => Date.now() });
  first.events.waitStart({ agentId: "agent-1", object: "#eng:#7", messageId: "m-1", sinceMs: Date.now(), holder: "w1", launchId: LAUNCH, worker: "w1" });
  first.events.waitStart({ agentId: "agent-1", object: "#eng:#8", messageId: "m-2", sinceMs: Date.now(), holder: "w1", launchId: LAUNCH, worker: "w1" });
  vi.advanceTimersByTime(2 * 60_000);
  const kinds = () => first.events.queued("agent-1").map((event) => `${event.kind}:${String(event.data.messageId)}`);
  assert.deepEqual(kinds(), ["human_waiting:m-1", "human_waiting:m-2"]);
  first.events.noteWaiting("agent-1", "m-1");
  assert.equal(kinds().length, 2, "once");
  first.events.settle("agent-1", (entry) => entry.object === "#eng:#7", "parent", "replied");
  assert.deepEqual(first.events.queued("agent-1").at(-1)!.data, { messageId: "m-1", by: "parent", how: "replied", waitedMs: 120_000 });
  first.events.stop();
  // A restart: the 24 h end still comes.
  const second = log({ now: () => Date.now() });
  vi.advanceTimersByTime(24 * 60 * 60_000);
  assert.deepEqual(second.events.waitingOf("agent-1"), []);
  const expired = second.events.queued("agent-1").at(-1)!;
  assert.deepEqual([expired.kind, expired.data], ["human_settled", { messageId: "m-2", by: null, how: "expired_24h", waitedMs: 24 * 60 * 60_000 }]);
  second.events.stop();
});

test("within a launch events go in seq order even when the clock stepped back; an ack never forgets one not sent", () => {
  let now = 1_000;
  const { events, frames } = log({ now: () => now, maxPerFrame: 1 });
  events.append(delivered(1));
  now = 500; // the wall clock stepped back
  events.append(delivered(2));
  events.append(delivered(3, LAUNCH2, "w2"));
  events.setServerReads(true);
  assert.deepEqual(frames.map((frame) => frame.events.map((event) => [event.launchId, event.seq])), [[[LAUNCH, 1]]], "seq 1 before seq 2");
  // An ack past what was sent (a confused server) forgets only what was sent.
  events.onAck([{ launchId: LAUNCH, upToSeq: 2 }]);
  assert.deepEqual(events.queued("agent-1").map((event) => [event.launchId, event.seq]), [[LAUNCH, 2], [LAUNCH2, 1]]);
  assert.deepEqual(frames[1]!.events.map((event) => [event.launchId, event.seq]), [[LAUNCH, 2]], "then its seq 2: the launch whose oldest event is oldest first");
});

test("an event sent 5 times without an ack is dropped and traced, so it cannot hold back the rest", () => {
  vi.useFakeTimers();
  const { events, frames } = log({ ackWaitMs: 30_000 });
  events.append(delivered(1));
  events.setServerReads(true);
  for (let attempt = 1; attempt < 5; attempt += 1) vi.advanceTimersByTime(30_000);
  assert.equal(frames.length, 5);
  vi.advanceTimersByTime(30_000);
  assert.equal(frames.length, 5, "not a sixth time");
  assert.deepEqual(events.queued("agent-1"), []);
  const dropped = traces.find((trace) => trace.name === "daemon.worker.event_dropped");
  assert.deepEqual([dropped?.attrs.reason, dropped?.attrs.attempts, dropped?.attrs.seq], ["unacked", 5, 1]);
  // Another agent's events go again.
  events.append({ ...delivered(2), agentId: "agent-2" });
  vi.advanceTimersByTime(1);
  assert.deepEqual(frames.at(-1)!.events.map((event) => [event.agentId, event.seq]), [["agent-2", 1]]);
});

test("a record with numbers no Date holds is not read; an event whose time is out of range is dropped at send, never thrown", () => {
  const LAUNCH3 = "worker-w3-5f0c1d2e-0000-4000-8000-000000000003";
  writeFileSync(agentStateFile(dir, "agent-1", WORKER_EVENTS_FILE), JSON.stringify({
    v: 1,
    seqs: { [LAUNCH]: { next: 2, atMs: 1e300 } },
    events: [{ agentId: "agent-1", launchId: LAUNCH, worker: "w1", seq: 1, atMs: 1e300, kind: "delivered", data: { messageId: "m-1", sender: "human", via: "queued" } }],
    waiting: [{ agentId: "agent-1", object: "#eng:#7", messageId: "m-1", sinceMs: Number.MAX_VALUE, holder: "w1", launchId: LAUNCH, worker: "w1", waitingNoted: false }],
  }));
  const { events, frames } = log();
  assert.deepEqual(events.queued("agent-1"), []);
  assert.deepEqual(events.waitingOf("agent-1"), []);
  events.append({ ...delivered(5, LAUNCH3, "w3"), atMs: 9e15 });
  assert.doesNotThrow(() => events.setServerReads(true));
  assert.equal(frames.length, 0);
  const dropped = traces.find((trace) => trace.name === "daemon.worker.event_dropped");
  assert.deepEqual([dropped?.attrs.reason, dropped?.attrs.field], ["malformed", "at"]);
});

test("a reconnect's resend is not counted as an unacked attempt; only a wait that ran out is", () => {
  vi.useFakeTimers();
  const { events, frames } = log({ ackWaitMs: 30_000 });
  events.append(delivered(1));
  for (let reconnect = 0; reconnect < 8; reconnect += 1) {
    events.setServerReads(false);
    events.setServerReads(true);
  }
  assert.equal(frames.length, 8, "sent again on every reconnect");
  assert.equal(events.queued("agent-1")[0]!.attempts ?? 0, 0, "none counted");
  for (let wait = 0; wait < 5; wait += 1) vi.advanceTimersByTime(30_000);
  assert.deepEqual(events.queued("agent-1"), [], "dropped after 5 waits ran out");
  assert.equal(frames.length, 12);
});

test("a server whose machine:context lacks the capability gets nothing queued; the waiting list goes on; one that has it again queues again", () => {
  const { events } = log();
  events.setServerAdvertises(false);
  events.append(delivered(1));
  events.waitStart({ agentId: "agent-1", object: "#eng:#7", messageId: "m-1", sinceMs: Date.now(), holder: "w1", launchId: LAUNCH, worker: "w1" });
  events.handToParent("agent-1", "m-1", "overdue");
  assert.deepEqual(events.queued("agent-1"), []);
  assert.deepEqual(events.waitingOf("agent-1").map((entry) => [entry.messageId, entry.holder]), [["m-1", "parent"]]);
  events.setServerAdvertises(true);
  events.append(delivered(2));
  assert.deepEqual(events.queued("agent-1").map((event) => event.data.messageId), ["m-2"]);
});

test("the server's signals end waits: a deleted message by id, the agent out of a channel by the message's channel or its parent", () => {
  const { events } = log();
  const wait = (messageId: string, channelId: string, parentChannelId?: string) => events.waitStart({
    agentId: "agent-1", object: "#eng:#7", messageId, sinceMs: Date.now(), holder: "w1", launchId: LAUNCH, worker: "w1", channelId, ...(parentChannelId ? { parentChannelId } : {}),
  });
  wait("m-1", "ch-thread", "ch-root");
  wait("m-2", "ch-other");
  wait("m-3", "ch-other");
  assert.deepEqual(events.settleFromServer("agent-1", { messageIds: ["m-2"] }, "deleted").map((entry) => entry.messageId), ["m-2"]);
  assert.deepEqual(events.settleFromServer("agent-1", { channelIds: ["ch-root"] }, "agent_left").map((entry) => entry.messageId), ["m-1"], "a thread's parent channel");
  assert.deepEqual(events.settleFromServer("agent-2", { channelIds: ["ch-other"] }, "agent_left"), [], "another agent's");
  assert.deepEqual(events.waitingOf("agent-1").map((entry) => entry.messageId), ["m-3"]);
  const settled = events.queued("agent-1").filter((event) => event.kind === "human_settled").map((event) => event.data);
  assert.deepEqual(settled.map((data) => [data.messageId, data.by, data.how]), [["m-2", null, "deleted"], ["m-1", null, "agent_left"]]);
});

const REPORT = {
  head: "w1 (#eng:#7) ended: its turn failed. #eng:#7 is yours again.",
  tail: "It left work in 1 repo:\n  repo repos/slock, branch main: 1 commit not pushed (a1b2c3d)\nNext: cd repos/slock && git status, then push main, or finish it yourself.",
  summary: "ended: turn failed",
  counts: { repos: 1, reposWithWork: 1, unpushed: 1, changed: 0, untracked: 0, kept: false, incomplete: false },
};
const endedWithReport = (launchId = LAUNCH) => ({ agentId: "agent-1", launchId, worker: "w1", kind: "ended" as const, data: { reason: "turn_failed" as const, handedBack: 0, durationMs: 1_000, report: REPORT } });
const taken = (launchId = LAUNCH) => ({ agentId: "agent-1", launchId, worker: "w1", kind: "end_report_taken" as const, data: {} });

const tick = () => new Promise((resolve) => setTimeout(resolve, 5));

test("an end report and end_report_taken go only to a server that keeps them; to another the ended goes without it and the taken is forgotten", async () => {
  const older = log();
  older.events.setServerReads(true);
  older.events.append(endedWithReport());
  older.events.append(taken());
  older.events.append({ agentId: "agent-1", launchId: LAUNCH, worker: "w1", kind: "end_report" as const, data: { report: REPORT } });
  await tick();
  assert.equal(older.frames.length, 1);
  assert.deepEqual(older.frames[0]!.events.map((event) => event.kind), ["ended"]);
  assert.equal("report" in older.frames[0]!.events[0]!.data, false);
  assert.deepEqual(older.events.queued("agent-1").map((event) => event.kind), ["ended"], "the taken is gone unsent; the ended waits for its ack");

  const keeps = log();
  keeps.events.setServerEndReports(true);
  keeps.events.setServerReads(true);
  keeps.events.append(endedWithReport());
  keeps.events.append(taken());
  await tick();
  const sent = keeps.frames.flatMap((frame) => frame.events);
  assert.deepEqual(sent.map((event) => event.kind), ["ended", "end_report_taken"]);
  assert.deepEqual((sent[0]!.data as { report?: unknown }).report, REPORT);
});

const noOutput = (launchId = LAUNCH) => ({ agentId: "agent-1", launchId, worker: "w1", kind: "no_output" as const, data: { sinceAt: "2026-12-04T08:00:00.000Z", lastActionAt: "2026-12-04T08:23:20.000Z", doing: "tool" as const, tool: "Bash" } });

test("no_output goes only to a server that reads what the daemon saw (machine:worker-observed-v1); to another it is forgotten unsent", async () => {
  const older = log();
  older.events.setServerReads(true);
  older.events.append(delivered(1));
  older.events.append(noOutput());
  await tick();
  assert.deepEqual(older.frames.flatMap((frame) => frame.events).map((event) => event.kind), ["delivered"]);
  assert.deepEqual(older.events.queued("agent-1").map((event) => event.kind), ["delivered"], "the no_output is gone unsent; the delivered waits for its ack");

  const reads = log();
  reads.events.setServerObserved(true);
  reads.events.setServerReads(true);
  reads.events.append(noOutput());
  await tick();
  assert.deepEqual(reads.frames.flatMap((frame) => frame.events).map((event) => [event.kind, event.data]), [["no_output", noOutput().data]]);
});

test("privacy mode: a no_output goes without its tool, as quiet does", async () => {
  const { events, frames, setPrivacy } = log();
  setPrivacy(true);
  events.setServerObserved(true);
  events.setServerReads(true);
  events.append(noOutput());
  await tick();
  assert.deepEqual(frames[0]!.events[0]!.data, { sinceAt: "2026-12-04T08:00:00.000Z", lastActionAt: "2026-12-04T08:23:20.000Z", doing: "tool" });
});

test("privacy mode: an end report goes as its counts only", async () => {
  const { events, frames, setPrivacy } = log();
  setPrivacy(true);
  events.setServerEndReports(true);
  events.setServerReads(true);
  events.append(endedWithReport());
  await tick();
  assert.deepEqual((frames[0]!.events[0]!.data as { report?: unknown }).report, { counts: REPORT.counts });
});

test("end_report_taken has its own seq, on a launch this daemon numbers or not; the launch's counter stays, across a restart too; a seed raises the counter only", () => {
  let now = 1_000_000;
  const first = log({ now: () => now });
  first.events.append(taken(LAUNCH2));
  first.events.append(delivered(1));
  first.events.append(taken(LAUNCH));
  first.events.seedSeq("agent-1", LAUNCH2, 7);
  first.events.seedSeq("agent-1", LAUNCH2, 3);
  first.events.append(delivered(2, LAUNCH2, "w2"));
  assert.deepEqual(first.events.queued("agent-1").map((event) => [event.launchId, event.kind, event.seq]), [
    [LAUNCH2, "end_report_taken", WORKER_EVENT_END_REPORT_TAKEN_SEQ],
    [LAUNCH, "delivered", 1],
    [LAUNCH, "end_report_taken", WORKER_EVENT_END_REPORT_TAKEN_SEQ],
    [LAUNCH2, "delivered", 7],
  ], "a lower seed changes nothing");
  first.events.stop();
  now += 1_000;
  const second = log({ now: () => now });
  second.events.append(delivered(3));
  assert.equal(second.events.queued("agent-1").at(-1)!.seq, 2, "its counter is not past the taken's seq");
  second.events.stop();
});

// #185: the connection holds the frame until its ready; the 30 s ack wait starts when the frame leaves the hold.
test("a frame the connection holds until ready starts its ack wait when it leaves the hold, not when it was handed over", () => {
  vi.useFakeTimers();
  const frames: WorkerEventsFrame[] = [];
  const leaves: Array<() => void> = [];
  const events = new WorkerEventLog({ dataDir: dir, sendDelayMs: 0, ackWaitMs: 30_000 });
  events.setTransport({ send: (frame, onLeave) => { frames.push(frame); leaves.push(onLeave!); return "held"; }, privacy: () => false });
  events.append(delivered(1));
  events.setServerReads(true);
  assert.equal(frames.length, 1);
  vi.advanceTimersByTime(120_000);
  assert.equal(frames.length, 1, "no resend while it is held: the wait has not started");
  events.append(delivered(2));
  vi.advanceTimersByTime(1_000);
  assert.equal(frames.length, 1, "still one in flight");
  leaves[0]!();
  vi.advanceTimersByTime(29_999);
  assert.equal(frames.length, 1, "the wait counts from the flush");
  vi.advanceTimersByTime(1);
  assert.equal(frames.length, 2, "resent once the wait from the flush is over");
  assert.deepEqual(frames[1]!.events.map((event) => event.seq), [1, 2]);
});

test("a held frame's late leave after a disconnect starts nothing; the next connection sends it again", () => {
  vi.useFakeTimers();
  const frames: WorkerEventsFrame[] = [];
  const leaves: Array<() => void> = [];
  const events = new WorkerEventLog({ dataDir: dir, sendDelayMs: 0, ackWaitMs: 30_000 });
  events.setTransport({ send: (frame, onLeave) => { frames.push(frame); leaves.push(onLeave!); return "held"; }, privacy: () => false });
  events.append(delivered(1));
  events.setServerReads(true);
  events.setServerReads(false);
  leaves[0]!();
  vi.advanceTimersByTime(60_000);
  assert.equal(frames.length, 1, "no timer for a frame no longer in flight");
  events.setServerReads(true);
  assert.equal(frames.length, 2, "the next connection's context sends it again");
});
