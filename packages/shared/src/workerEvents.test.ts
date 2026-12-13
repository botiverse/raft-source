// Worker observability (docs/contracts/worker-events.md): the timeline's
// strict schemas, their caps, privacy mode, the ack, and the snapshot's new
// fields.
import assert from "node:assert/strict";
import { test } from "vitest";

import {
  safeParseWorkerEvent,
  WORKER_EVENT_END_REPORT_TAKEN_SEQ,
  safeParseWorkerEventsAck,
  WORKER_EVENT_IDS_MAX,
  WORKER_EVENT_NOTE_MAX_CHARS,
  WORKER_EVENT_TEXT_MAX_CHARS,
  WORKER_EVENTS_MAX_PER_FRAME,
  workerEventForPrivacy,
  workerEventNote,
  workerEventsFrameSchema,
  type WorkerEvent,
} from "./workerEvents";
import { SERVER_CAPABILITY_WORKER_EVENTS_V1, SERVER_CAPABILITY_WORKER_OBSERVED_V1 } from "./workerEvents";
import { capWorkersSnapshotWaiting, safeParseWorkersSnapshot, serverReadsWorkerObserved, WORKERS_SNAPSHOT_WAITING_MAX_PER_AGENT, type WorkersSnapshotWaiting } from "./workersSnapshot";

const LAUNCH = "worker-w1-5f0c1d2e-0000-4000-8000-000000000001";
const event = (kind: string, data: Record<string, unknown>, overrides: Record<string, unknown> = {}) => ({
  agentId: "agent-1",
  launchId: LAUNCH,
  worker: "w1",
  seq: 1,
  at: "2026-11-25T10:00:00.000Z",
  ageMs: 1500,
  kind,
  data,
  ...overrides,
});

const EVERY_KIND: Array<[string, Record<string, unknown>]> = [
  ["handed_out", { object: "#eng:#7", objectKind: "task", runtime: "claude", model: "claude-opus-5-5", rule: "reviews go to a Worker" }],
  ["delivered", { messageId: "m-1", sender: "human", via: "steered" }],
  ["turn_started", { turn: 1, inputs: ["m-1"] }],
  ["turn_ended", { turn: 1, outcome: "completed", durationMs: 4200, toolCalls: 3, sent: ["m-2"], tokens: { input: 10, output: 5, cacheRead: 2 } }],
  ["reported", { reportKind: "progress", text: "Running the tests" }],
  ["quiet", { doing: "tool", tool: "Bash", quietSinceAt: "2026-11-25T09:50:00.000Z" }],
  ["active", { doing: "model", quietSinceAt: "2026-11-25T09:50:00.000Z" }],
  ["human_waiting", { messageId: "m-1", sinceAt: "2026-11-25T09:58:00.000Z" }],
  ["handed_to_parent", { messageId: "m-1", reason: "overdue", waitedMs: 120000 }],
  ["human_settled", { messageId: "m-1", by: "parent", how: "replied", waitedMs: 300000 }],
  ["human_settled", { messageId: "m-1", by: null, how: "expired_24h", waitedMs: 86400000 }],
  ["ended", { reason: "done", note: "PR opened.\nWaiting on @Warden.", handedBack: 0, durationMs: 60000, tokens: { input: 100, output: 50 } }],
  ["ended", { reason: "stopped_by_person", stoppedBy: "alice", handedBack: 2, durationMs: 1 }],
  ["no_output", { sinceAt: "2026-11-25T09:36:00.000Z", lastActionAt: "2026-11-25T09:59:20.000Z", doing: "tool", tool: "Bash" }],
  ["no_output", { sinceAt: "2026-11-25T09:36:00.000Z" }],
];

test("every kind's event reads with its data", () => {
  for (const [kind, data] of EVERY_KIND) {
    const parsed = safeParseWorkerEvent(event(kind, data));
    assert.ok(parsed.success, `${kind}: ${JSON.stringify(parsed.error?.issues)}`);
  }
});

test("strict: an unknown field on the event or in its data, or another kind's data, fails", () => {
  assert.equal(safeParseWorkerEvent(event("delivered", { messageId: "m-1", sender: "human", via: "queued", content: "hi" })).success, false, "no message body");
  assert.equal(safeParseWorkerEvent(event("handed_out", { object: "#eng:#7", objectKind: "task", brief: "do it" })).success, false, "no brief");
  assert.equal(safeParseWorkerEvent(event("turn_ended", { turn: 1, outcome: "completed", durationMs: 1, toolCalls: 0, sent: [], toolArgs: "rm -rf" })).success, false, "no tool arguments");
  assert.equal(safeParseWorkerEvent({ ...event("delivered", { messageId: "m-1", sender: "human", via: "queued" }), cwd: "/home/x" }).success, false, "no extra top-level field");
  assert.equal(safeParseWorkerEvent(event("delivered", { messageId: "m-1", sinceAt: "2026-11-25T09:58:00.000Z" })).success, false, "another kind's data");
  assert.equal(safeParseWorkerEvent(event("nonsense", {})).success, false, "an unknown kind");
  assert.equal(safeParseWorkerEvent(event("delivered", { messageId: "m-1", sender: "human", via: "queued" }, { launchId: "launch-1" })).success, false, "a launch id that is not a Worker's");
  assert.equal(safeParseWorkerEvent(event("delivered", { messageId: "m 1", sender: "human", via: "queued" })).success, false, "a message id is a token");
  assert.equal(safeParseWorkerEvent(event("delivered", { messageId: "m-1", sender: "human", via: "queued" }, { seq: 0 })).success, false, "seq starts at 1");
});

test("caps: a reported line is one line of at most 200; the note keeps lines up to 2,000; id lists at most 50", () => {
  const reported = (text: string) => safeParseWorkerEvent(event("reported", { reportKind: "needs_decision", text })).success;
  assert.equal(reported("x".repeat(WORKER_EVENT_TEXT_MAX_CHARS)), true);
  assert.equal(reported("x".repeat(WORKER_EVENT_TEXT_MAX_CHARS + 1)), false);
  assert.equal(reported("two\nlines"), false);
  const ended = (note: string) => safeParseWorkerEvent(event("ended", { reason: "done", note, handedBack: 0, durationMs: 0 })).success;
  assert.equal(ended("x".repeat(WORKER_EVENT_NOTE_MAX_CHARS)), true);
  assert.equal(ended("x".repeat(WORKER_EVENT_NOTE_MAX_CHARS + 1)), false);
  assert.equal(workerEventNote("x".repeat(5000))!.length, WORKER_EVENT_NOTE_MAX_CHARS, "the daemon cuts it to fit");
  assert.equal(workerEventNote("  line one\nline two  "), "line one\nline two", "lines kept, ends trimmed");
  assert.equal(workerEventNote("   "), null);
  const ids = (count: number) => safeParseWorkerEvent(event("turn_started", { turn: 1, inputs: Array.from({ length: count }, (_, index) => `m-${index}`) })).success;
  assert.equal(ids(WORKER_EVENT_IDS_MAX), true);
  assert.equal(ids(WORKER_EVENT_IDS_MAX + 1), false);
});

test("a frame carries at most 200 events; the ack is [{ launchId, upToSeq }]", () => {
  const one = event("delivered", { messageId: "m-1", sender: "human", via: "queued" });
  assert.equal(workerEventsFrameSchema.safeParse({ protocolVersion: 1, events: Array(WORKER_EVENTS_MAX_PER_FRAME).fill(one) }).success, true);
  assert.equal(workerEventsFrameSchema.safeParse({ protocolVersion: 1, events: Array(WORKER_EVENTS_MAX_PER_FRAME + 1).fill(one) }).success, false);
  assert.equal(workerEventsFrameSchema.safeParse({ protocolVersion: 2, events: [] }).success, false);
  assert.deepEqual(safeParseWorkerEventsAck([{ launchId: LAUNCH, upToSeq: 7 }]).data, [{ launchId: LAUNCH, upToSeq: 7 }]);
  assert.equal(safeParseWorkerEventsAck([{ launchId: LAUNCH, upToSeq: 7, agentId: "agent-1" }]).success, false);
  assert.equal(safeParseWorkerEventsAck([{ launchId: LAUNCH, upToSeq: 0 }]).success, false);
});

test("privacy mode: no rule, no reported text, no tool, no ending note", () => {
  const strip = (kind: string, data: Record<string, unknown>) => workerEventForPrivacy(safeParseWorkerEvent(event(kind, data)).data as WorkerEvent).data;
  assert.deepEqual(strip("handed_out", { object: "#eng:#7", objectKind: "task", runtime: "claude", rule: "secret" }), { object: "#eng:#7", objectKind: "task", runtime: "claude" });
  assert.deepEqual(strip("reported", { reportKind: "progress", text: "secret" }), { reportKind: "progress" });
  assert.deepEqual(strip("reported", { reportKind: "needs_decision", text: "secret" }), { reportKind: "needs_decision" });
  assert.deepEqual(strip("quiet", { doing: "tool", tool: "Bash", quietSinceAt: "2026-11-25T09:50:00.000Z" }), { doing: "tool", quietSinceAt: "2026-11-25T09:50:00.000Z" });
  assert.deepEqual(strip("active", { doing: "tool", tool: "Bash", quietSinceAt: "2026-11-25T09:50:00.000Z" }), { doing: "tool", quietSinceAt: "2026-11-25T09:50:00.000Z" });
  assert.deepEqual(strip("no_output", { sinceAt: "2026-11-25T09:36:00.000Z", doing: "tool", tool: "Bash" }), { sinceAt: "2026-11-25T09:36:00.000Z", doing: "tool" });
  // The note is free text for the parent (the Worker is not told it may be public): dropped until the ending-note capability ships.
  assert.deepEqual(strip("ended", { reason: "stopped_by", stoppedBy: "alice", note: "secret note", handedBack: 1, durationMs: 5 }), { reason: "stopped_by", stoppedBy: "alice", handedBack: 1, durationMs: 5 });
});

const row = {
  agentId: "agent-1",
  worker: "w1",
  object: "#eng:#7",
  objectKind: "task",
  since: "2026-11-25T10:00:00.000Z",
  state: "running",
};
const waiting = (overrides: Partial<WorkersSnapshotWaiting> = {}): WorkersSnapshotWaiting => ({
  agentId: "agent-1",
  object: "#eng:#7",
  messageId: "m-1",
  sinceAt: "2026-11-25T10:01:00.000Z",
  holder: "w1",
  launchId: LAUNCH,
  ...overrides,
});
const snapshot = (workers: unknown[], extra: Record<string, unknown> = {}) => ({ protocolVersion: 1, reportedAt: "2026-11-25T10:05:00.000Z", workers, ...extra });

test("the snapshot's observability fields and its waiting list read; without them it reads as before", () => {
  const observed = { ...row, launchId: LAUNCH, turnStartedAt: "2026-11-25T10:02:00.000Z", lastEventAt: "2026-11-25T10:04:00.000Z", doing: "tool", tool: "Bash", queued: 2, oldestWaitingAt: "2026-11-25T10:01:00.000Z" };
  assert.ok(safeParseWorkersSnapshot(snapshot([observed], { waiting: [waiting(), waiting({ messageId: "m-2", holder: "parent" })] })).success);
  assert.ok(safeParseWorkersSnapshot(snapshot([row])).success, "an older daemon's snapshot");
  assert.equal(safeParseWorkersSnapshot(snapshot([{ ...row, doing: "thinking" }])).success, false);
  assert.equal(safeParseWorkersSnapshot(snapshot([{ ...row, tool: "Bash ls -la" }])).success, false, "a tool's name, never its arguments");
  assert.equal(safeParseWorkersSnapshot(snapshot([{ ...row, queued: -1 }])).success, false);
  assert.equal(safeParseWorkersSnapshot(snapshot([row], { waiting: [waiting({ holder: "bob" })] })).success, false, "a holder is a Worker or the parent");
  assert.equal(safeParseWorkersSnapshot(snapshot([row], { waiting: [{ ...waiting(), content: "hi" }] })).success, false, "strict");
});

test("the waiting list a server keeps: allowed agents only, one per message, the oldest 10 per agent", () => {
  const many = Array.from({ length: WORKERS_SNAPSHOT_WAITING_MAX_PER_AGENT + 3 }, (_, index) => waiting({ messageId: `m-${index}`, sinceAt: new Date(Date.parse("2026-11-25T10:00:00.000Z") + (20 - index) * 1000).toISOString() }));
  const kept = capWorkersSnapshotWaiting([...many, waiting({ messageId: "m-0" }), waiting({ agentId: "agent-2" })], new Set(["agent-1"]));
  assert.equal(kept.length, WORKERS_SNAPSHOT_WAITING_MAX_PER_AGENT);
  assert.ok(kept.every((entry) => entry.agentId === "agent-1"));
  assert.equal(kept[0]!.messageId, `m-${WORKERS_SNAPSHOT_WAITING_MAX_PER_AGENT + 2}`, "oldest first");
  assert.ok(!kept.some((entry) => entry.messageId === "m-0"), "m-0 is the newest of agent-1's, past the cap");
});

test("text jsonb cannot keep is refused (NUL, a lone surrogate); the daemon's cuts never split an emoji and drop both", async () => {
  const { cutWhole, storableText } = await import("./workerEvents");
  const { workersSnapshotText, WORKERS_SNAPSHOT_TEXT_MAX_CHARS } = await import("./workersSnapshot");
  const ended = (note: string) => safeParseWorkerEvent(event("ended", { reason: "done", note, handedBack: 0, durationMs: 0 })).success;
  assert.equal(ended("done 😀"), true);
  assert.equal(ended("done \u0000"), false);
  assert.equal(ended("done \uD83D"), false, "half of an emoji");
  assert.equal(safeParseWorkerEvent(event("reported", { reportKind: "needs_decision", text: "x\u0000" })).success, false);
  assert.equal(safeParseWorkerEvent(event("handed_out", { object: "#eng:\uDE00", objectKind: "task" })).success, false);
  // A note whose cut falls inside an emoji: the emoji goes whole, and the result is storable.
  const note = workerEventNote(`${"x".repeat(WORKER_EVENT_NOTE_MAX_CHARS - 2)}😀😀`)!;
  assert.equal(ended(note), true);
  assert.ok(note.length <= WORKER_EVENT_NOTE_MAX_CHARS && note.endsWith("x…"), note.slice(-4));
  assert.equal(workerEventNote("a\u0000b\uD83D"), "ab");
  const line = workersSnapshotText(`${"y".repeat(WORKERS_SNAPSHOT_TEXT_MAX_CHARS - 2)}😀😀`)!;
  assert.ok(!/[\uD800-\uDBFF]…$/.test(line) && line.length <= WORKERS_SNAPSHOT_TEXT_MAX_CHARS);
  assert.equal(safeParseWorkerEvent(event("reported", { reportKind: "progress", text: line })).success, true);
  assert.equal(cutWhole("ab😀", 3), "ab");
  assert.equal(storableText("ok😀"), "ok😀");
});

test("ageMs is at most 30 days and seq at most a Postgres integer: past either, the event is malformed", async () => {
  const { WORKER_EVENT_AGE_MAX_MS, WORKER_EVENT_SEQ_MAX } = await import("./workerEvents");
  const one = (overrides: Record<string, unknown>) => safeParseWorkerEvent(event("delivered", { messageId: "m-1", sender: "human", via: "queued" }, overrides)).success;
  assert.equal(one({ ageMs: WORKER_EVENT_AGE_MAX_MS }), true);
  assert.equal(one({ ageMs: WORKER_EVENT_AGE_MAX_MS + 1 }), false);
  assert.equal(one({ ageMs: Number.MAX_SAFE_INTEGER }), false);
  assert.equal(one({ seq: WORKER_EVENT_SEQ_MAX }), true);
  assert.equal(one({ seq: WORKER_EVENT_SEQ_MAX + 1 }), false);
  assert.equal(safeParseWorkerEventsAck([{ launchId: LAUNCH, upToSeq: WORKER_EVENT_SEQ_MAX + 1 }]).success, false);
});

test("the ended record's text, word for word (Sage): finished or stopped with its reason, the note cut at 500 at a word, the hand-back", async () => {
  const { formatWorkerEndedRecord, workerEndedRecordReason } = await import("./workerEvents");
  const { formatWorkerDuration } = await import("./agentText/workerCli");
  const record = (input: Partial<Parameters<typeof formatWorkerEndedRecord>[0]>) => formatWorkerEndedRecord({
    worker: "w3", parentHandle: "Sage", reason: "done", stoppedBy: null, durationMs: 47 * 60_000, note: null, handedBack: 0, formatDuration: formatWorkerDuration, ...input,
  }).content;
  assert.equal(record({ note: "PR opened, waiting on @Warden." }), "Worker w3 of @Sage finished (ran 47m): PR opened, waiting on @Warden.");
  assert.equal(record({ reason: "expired", handedBack: 1 }), "Worker w3 of @Sage stopped (expired) after 47m: no note · 1 message handed back to @Sage");
  assert.equal(record({ reason: "stopped_by_person", stoppedBy: "alice", note: "Half done.", handedBack: 2, durationMs: 65 * 60_000 }), "Worker w3 of @Sage stopped (stopped by @alice) after 1h5m: Half done. · 2 messages handed back to @Sage");
  assert.equal(record({ reason: "turn_failed" }), "Worker w3 of @Sage stopped (it hit an error) after 47m: no note");
  assert.equal(record({ reason: "start_failed", durationMs: 1_000 }), "Worker w3 of @Sage stopped (it couldn't start) after 1m: no note");
  assert.equal(record({ reason: "waiting_on", waitingOn: "alice", note: "Asked about the window.", handedBack: 1 }), "Worker w3 of @Sage paused, waiting on @alice (ran 47m): Asked about the window. · 1 message handed back to @Sage");
  assert.equal(record({ reason: "waiting_on" }), "Worker w3 of @Sage paused, waiting on someone else (ran 47m): no note");
  const long = record({ note: `${"word ".repeat(150)}end` });
  const note = long.slice("Worker w3 of @Sage finished (ran 47m): ".length);
  assert.ok(note.endsWith("word… (cut at 500 characters; the full note went to @Sage)"), note.slice(-80));
  assert.ok(note.indexOf("…") <= 500);
  assert.deepEqual(
    (["expired", "stopped_by_person", "stopped_by", "stopped", "parent_restarted", "daemon_shutdown", "exited", "start_failed", "turn_failed"] as const).map((reason) => workerEndedRecordReason(reason, reason.startsWith("stopped_by") ? "alice" : null, "Sage")),
    ["expired", "stopped by @alice", "stopped by @alice", "stopped by @Sage", "@Sage restarted", "the Computer shut down", "it hit an error", "it couldn't start", "it hit an error"],
  );
});

test("the record's note: 500 characters as people count them (an emoji is one), and a word the cut ends exactly before a space is kept", async () => {
  const { workerEndedRecordNote } = await import("./workerEvents");
  const suffix = "… (cut at 500 characters; the full note went to @Sage)";
  // 500 code points of emoji fit (1,000 UTF-16 units): not cut.
  const emoji = "😀".repeat(500);
  assert.equal(workerEndedRecordNote(emoji, "Sage").content, emoji);
  // Exactly 500 characters of whole words, then a space: the last word stays.
  const words = `${"abcd ".repeat(99)}wxyz`;
  assert.equal(Array.from(words).length, 499);
  const cutBeforeSpace = workerEndedRecordNote(`${words}! more words here`, "Sage").content;
  assert.equal(cutBeforeSpace, `${words}!${suffix}`);
  // A cut through a word drops it.
  const cutInWord = workerEndedRecordNote(`${words}!longer tail`, "Sage").content;
  assert.equal(cutInWord, `${"abcd ".repeat(99).trimEnd()}${suffix}`);
});

test("an ended event may name whom a waiting_on end waits on (a handle, never free text)", () => {
  const ended = (data: Record<string, unknown>) => safeParseWorkerEvent(event("ended", { reason: "waiting_on", handedBack: 0, durationMs: 1, ...data })).success;
  assert.equal(ended({ waitingOn: "alice" }), true);
  assert.equal(ended({ waitingOn: "@alice" }), false);
  assert.equal(ended({ waitingOn: "alice and bob" }), false);
});

test("a snapshot's waiting message may name its sender by handle (older daemons omit it)", () => {
  const entry = (extra: Record<string, unknown>) => ({ agentId: "agent-1", object: "#eng:#7", messageId: "m-1", sinceAt: "2026-11-25T10:01:00.000Z", holder: "w1", launchId: LAUNCH, ...extra });
  assert.ok(safeParseWorkersSnapshot(snapshot([], { waiting: [entry({ from: "alice" }), entry({ messageId: "m-2" })] })).success);
  assert.equal(safeParseWorkersSnapshot(snapshot([], { waiting: [entry({ from: "@alice" })] })).success, false);
  assert.equal(safeParseWorkersSnapshot(snapshot([], { waiting: [entry({ from: "alice <script>" })] })).success, false);
});

test("an ended's end report: strict, text capped, counts only under privacy mode; end_report_taken carries nothing, at its one seq", async () => {
  const { workerEventForPrivacy, WORKER_END_REPORT_TEXT_MAX_CHARS } = await import("./workerEvents");
  const { formatWorkerEndReportFromCounts, workerEndItemSummaryFromReason } = await import("./agentText/workers");
  const base = { agentId: "agent-1", launchId: "worker-w1-a", worker: "w1", seq: 2, at: "2026-11-26T10:00:00.000Z", ageMs: 0 };
  const counts = { repos: 1, reposWithWork: 1, unpushed: 2, changed: 0, untracked: 0, kept: false, incomplete: false };
  const ended = (report: unknown) => safeParseWorkerEvent({ ...base, kind: "ended", data: { reason: "turn_failed", handedBack: 0, durationMs: 1, report } });
  const ok = ended({ head: "w1 (#eng:#7) ended.", tail: "Next: cd repos/x && git status", summary: "ended: turn failed", counts });
  assert.equal(ok.success, true);
  assert.equal(ended({ counts }).success, true);
  assert.equal(ended({ counts: { ...counts, paths: ["repos/x"] } }).success, false, "strict: nothing but counts");
  assert.equal(ended({ head: "x".repeat(WORKER_END_REPORT_TEXT_MAX_CHARS + 1), counts }).success, false);
  assert.equal(ended({ head: "w1", counts, branch: "main" }).success, false);
  assert.deepEqual((workerEventForPrivacy(ok.success ? ok.data : (null as never)).data as { report?: unknown }).report, { counts });
  const takenSeq = { ...base, seq: WORKER_EVENT_END_REPORT_TAKEN_SEQ };
  assert.equal(safeParseWorkerEvent({ ...takenSeq, kind: "end_report_taken", data: {} }).success, true);
  assert.equal(safeParseWorkerEvent({ ...takenSeq, kind: "end_report_taken", data: { by: "parent" } }).success, false);
  assert.equal(safeParseWorkerEvent({ ...base, kind: "end_report_taken", data: {} }).success, false, "only at its own seq, past any a daemon numbers");
  // A counts-only report in words, without work.
  assert.deepEqual(formatWorkerEndReportFromCounts({ worker: "w1", object: "#eng:#7", reason: "expired", counts: { ...counts, reposWithWork: 0, unpushed: 0 } }), {
    head: "w1 (#eng:#7) ended: it ran out of time. #eng:#7 is yours again.",
    tail: "Its repos are committed and pushed.\nNext: read what it posted: raft task read \"#eng:#7\"",
  });
  assert.equal(workerEndItemSummaryFromReason("turn_failed"), "ended: turn failed");
  assert.equal(workerEndItemSummaryFromReason(null), "ended");
});

test("end_report: a report alone (a daemon start's item after its ended went), strict, counts only under privacy mode", async () => {
  const { workerEventForPrivacy } = await import("./workerEvents");
  const base = { agentId: "agent-1", launchId: "worker-w1-a", worker: "w1", seq: 20, at: "2026-11-26T10:00:00.000Z", ageMs: 0 };
  const counts = { repos: 1, reposWithWork: 1, unpushed: 1, changed: 0, untracked: 0, kept: true, incomplete: false };
  const parsed = safeParseWorkerEvent({ ...base, kind: "end_report", data: { report: { head: "w1 (#eng:#7) ended: this Computer's daemon restarted.", counts } } });
  assert.equal(parsed.success, true);
  assert.equal(safeParseWorkerEvent({ ...base, kind: "end_report", data: { report: { counts }, reason: "exited" } }).success, false);
  assert.deepEqual(workerEventForPrivacy(parsed.success ? parsed.data : (null as never)).data, { report: { counts } });
});

// ── What the daemon saw (machine:worker-observed-v1) ──

test("no_output: strict, no target, no Worker text, no duration; `doing` is model or tool only (as quiet's)", () => {
  const base = { sinceAt: "2026-11-25T09:36:00.000Z", lastActionAt: "2026-11-25T09:59:20.000Z" };
  assert.equal(safeParseWorkerEvent(event("no_output", { ...base, target: "src/bench.ts" })).success, false, "no target");
  assert.equal(safeParseWorkerEvent(event("no_output", { ...base, doing: "running npm test" })).success, false, "no Worker text in doing");
  assert.equal(safeParseWorkerEvent(event("no_output", { ...base, progress: "benchmark" })).success, false, "no progress line");
  assert.equal(safeParseWorkerEvent(event("no_output", { ...base, noOutputMs: 1_440_000 })).success, false, "no duration: the server dates it");
  assert.equal(safeParseWorkerEvent(event("no_output", { ...base, tool: "Bash npm test" })).success, false, "a tool's name, never its arguments");
  assert.equal(safeParseWorkerEvent(event("no_output", { lastActionAt: base.lastActionAt })).success, false, "sinceAt is required");
});

test("the capability: one name for the rows' new fields, computer and no_output; only a server that says it reads them", () => {
  assert.equal(SERVER_CAPABILITY_WORKER_OBSERVED_V1, "machine:worker-observed-v1");
  assert.equal(serverReadsWorkerObserved([SERVER_CAPABILITY_WORKER_EVENTS_V1, SERVER_CAPABILITY_WORKER_OBSERVED_V1]), true);
  assert.equal(serverReadsWorkerObserved([SERVER_CAPABILITY_WORKER_EVENTS_V1]), false, "an older server");
  assert.equal(serverReadsWorkerObserved(null), false, "not known yet");
});

test("the snapshot's observed fields read, every one optional; steps carry a tool's name and a time only, never a target", () => {
  const observed = {
    ...row,
    lastOutputAt: "2026-11-25T10:03:00.000Z",
    outputKind: "files",
    cpuPct: 195,
    rssBytes: 1_400_000_000,
    steps: [{ tool: "Bash", at: "2026-11-25T10:04:30.000Z" }, { tool: "mcp__raft__send", at: "2026-11-25T10:04:00.000Z" }],
  };
  const parsed = safeParseWorkersSnapshot(snapshot([observed], { computer: { cores: 4, load1: 7.8 } }));
  assert.ok(parsed.success, JSON.stringify(parsed.error?.issues));
  assert.deepEqual(parsed.data.workers[0], observed, "kept as sent");
  assert.deepEqual(parsed.data.computer, { cores: 4, load1: 7.8 });
  // Each alone, and none: an older daemon's row, or a fact not observed.
  for (const field of ["lastOutputAt", "outputKind", "cpuPct", "rssBytes", "steps"] as const) {
    assert.ok(safeParseWorkersSnapshot(snapshot([{ ...row, [field]: observed[field] }])).success, field);
  }
  assert.ok(safeParseWorkersSnapshot(snapshot([row])).success, "the old row shape");
  assert.ok(safeParseWorkersSnapshot(snapshot([row], { computer: { cores: 8 } })).success, "no load (Windows)");
  for (const kind of ["commit", "message", "task"]) assert.ok(safeParseWorkersSnapshot(snapshot([{ ...row, outputKind: kind }])).success, kind);
  // Strict: a step's target (a path, a command) drops the snapshot whole; so does anything else not named.
  assert.equal(safeParseWorkersSnapshot(snapshot([{ ...row, steps: [{ tool: "Edit", at: "2026-11-25T10:04:30.000Z", target: "src/bench.ts" }] }])).success, false, "steps[].target");
  assert.equal(safeParseWorkersSnapshot(snapshot([{ ...row, steps: [{ tool: "Bash npm test", at: "2026-11-25T10:04:30.000Z" }] }])).success, false, "a step's tool is a name");
  assert.equal(safeParseWorkersSnapshot(snapshot([{ ...row, steps: Array.from({ length: 6 }, () => ({ tool: "Bash", at: "2026-11-25T10:04:30.000Z" })) }])).success, false, "at most 5 steps");
  assert.equal(safeParseWorkersSnapshot(snapshot([{ ...row, outputKind: "progress" }])).success, false, "a progress report is not output");
  assert.equal(safeParseWorkersSnapshot(snapshot([{ ...row, noOutputForMs: 60_000 }])).success, false, "no duration from the daemon: the server works it out");
  assert.equal(safeParseWorkersSnapshot(snapshot([{ ...row, cpuPct: -1 }])).success, false);
  assert.equal(safeParseWorkersSnapshot(snapshot([{ ...row, rssBytes: 1.5 }])).success, false);
  assert.equal(safeParseWorkersSnapshot(snapshot([row], { computer: { cores: 4, load1: 7.8, workers: 5 } })).success, false, "computer is strict");
  assert.equal(safeParseWorkersSnapshot(snapshot([row], { computer: { cores: 0 } })).success, false);
});

test("a row's noOutputAfterMs: the notice's threshold, optional, 0 is off, a whole number of ms up to 24 h", () => {
  for (const ms of [20 * 60_000, 0, 24 * 3_600_000]) {
    const parsed = safeParseWorkersSnapshot(snapshot([{ ...row, noOutputAfterMs: ms }]));
    assert.ok(parsed.success, String(ms));
    assert.equal(parsed.data.workers[0]?.noOutputAfterMs, ms, "kept as sent");
  }
  assert.equal(safeParseWorkersSnapshot(snapshot([row])).data?.workers[0]?.noOutputAfterMs, undefined, "absent: not known");
  for (const bad of [-1, 1.5, 24 * 3_600_000 + 1, "20m", null]) {
    assert.equal(safeParseWorkersSnapshot(snapshot([{ ...row, noOutputAfterMs: bad }])).success, false, String(bad));
  }
});

test("#40 handed_out's label: a name the CLI and the daemon take; reserved names and id-lookalikes are refused on the wire too (Tenny b5e7e338)", () => {
  const handedOut = (label: string) => safeParseWorkerEvent(event("handed_out", { object: "#eng:#7", objectKind: "task", label }));
  assert.ok(handedOut("reviewer").success);
  for (const label of ["w9", "w1234", "all", "parent", "Reviewer", "two words", "#eng"]) assert.equal(handedOut(label).success, false, label);
});
