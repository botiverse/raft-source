// Worker v1: one Worker's activity (workerActivity.ts) from its session's
// events, against a fake timeline port: a turn's events with its inputs, tool
// calls, what it sent and spent; `doing` from its text and tool calls; and
// the quiet watch's `quiet` / `active` (never once it is ending).
import assert from "node:assert/strict";
import type { AgentMessage, WorkerEventKind } from "@botiverse/raft-shared";
import { WorkerActivity } from "./workerActivity";
import { WorkerDeliveryQueue } from "./workerDeliveryQueue";
import type { WorkerInfo } from "./workerHost";
import { parseWorkerName } from "./workerIdentity";

function fixture() {
  let now = 1_000;
  let ending = false;
  const emitted: Array<{ kind: WorkerEventKind; data: unknown }> = [];
  const traces: Array<{ name: string; attrs: Record<string, unknown> }> = [];
  let changed = 0;
  const info = { state: "running", doing: "starting" } as unknown as WorkerInfo;
  const deliveries = new WorkerDeliveryQueue(parseWorkerName("w1")!, () => {});
  const activity = new WorkerActivity({
    emit: (kind, data) => void emitted.push({ kind, data }),
    trace: (name, attrs) => void traces.push({ name, attrs }),
    changed: () => void (changed += 1),
    now: () => now,
    ending: () => ending,
    info: () => info,
    deliveries: () => deliveries,
  });
  return {
    activity, info, deliveries, emitted, traces,
    changed: () => changed,
    tick: (ms: number) => { now += ms; },
    end: () => { ending = true; },
  };
}

const message = (id: string) => ({ message_id: id, sender_type: "human" } as unknown as AgentMessage);

test("a turn: `turn_started` with the inputs it carried (not the parent's), then `turn_ended` with its duration, tool calls, what it sent and the tokens it spent", () => {
  const f = fixture();
  f.deliveries.inTurn.push({ message: message("m-1"), context: {} }, { message: message("m-1"), context: {} }, { message: message("p-1"), context: {}, fromParent: true });
  f.deliveries.inFlight.push({ message: message("not an id!"), context: {} });
  f.activity.noteActivity({ kind: "usage", usage: { total: { input: 100, output: 10 } } });
  f.activity.noteActivity({ kind: "turn_started" });
  assert.deepEqual(f.emitted, [{ kind: "turn_started", data: { turn: 1, inputs: ["m-1"] } }]);
  assert.equal(f.activity.turnStartedAt, 1_000);
  assert.equal(f.activity.doingOf(), "model");
  f.activity.noteActivity({ kind: "tool_call_started", callId: "c1", tool: "Bash", input: "git status --short and more words" });
  assert.deepEqual([f.activity.doingOf(), f.activity.toolOf(), f.info.doing], ["tool", "Bash", "running git status --short and"]);
  f.activity.noteActivity({ kind: "tool_call_ended", callId: "c1" });
  f.activity.noteActivity({ kind: "text_delta", text: "Looking at it.\nNow writing the fix: step one two three four" });
  assert.equal(f.info.doing, "Now writing the fix: step one");
  f.activity.turn!.sent.push("s-1");
  // A root-only total never replaces the session's.
  f.activity.noteActivity({ kind: "usage", usage: { tokens: { input: 1, output: 1 } } });
  f.activity.noteActivity({ kind: "usage", usage: { total: { input: 150, output: 30, cacheRead: 5 } } });
  f.tick(2_500);
  f.activity.noteActivity({ kind: "turn_ended", outcome: { kind: "aborted" } });
  assert.deepEqual(f.emitted[1], { kind: "turn_ended", data: { turn: 1, outcome: "interrupted", durationMs: 2_500, toolCalls: 1, sent: ["s-1"], tokens: { input: 50, output: 20, cacheRead: 5 } } });
  assert.deepEqual([f.activity.turn, f.activity.doingOf(), f.changed()], [null, "idle", 2]);
  // A turn's end without its start says nothing.
  f.activity.noteActivity({ kind: "turn_ended", outcome: { kind: "completed" } });
  assert.equal(f.emitted.length, 2);
  f.info.state = "starting";
  assert.equal(f.activity.doingOf(), "starting");
});

test("the quiet watch: a quiet open turn says `quiet` with what it was doing, its next event `active`; nothing once it is ending", async () => {
  const f = fixture();
  f.activity.watchQuiet(20);
  f.activity.noteActivity({ kind: "turn_started" });
  f.activity.noteActivity({ kind: "tool_call_started", callId: "c1", tool: "Bash" });
  f.activity.quietWatch!.event();
  // Its clock passes the quiet threshold; the watch's timer reads it.
  f.tick(30);
  await new Promise((resolve) => setTimeout(resolve, 60));
  assert.deepEqual(f.emitted.slice(1).map((event) => event.kind), ["quiet"]);
  assert.deepEqual(f.activity.quietState, { doing: "tool", tool: "Bash" });
  f.activity.quietWatch!.event();
  assert.deepEqual(f.emitted.slice(1).map((event) => [event.kind, (event.data as { doing: string }).doing]), [["quiet", "tool"], ["active", "tool"]]);
  assert.deepEqual([f.activity.quietState, f.traces.map((trace) => trace.name)], [null, ["daemon.worker.quiet", "daemon.worker.active"]]);
  f.end();
  f.tick(30);
  await new Promise((resolve) => setTimeout(resolve, 60));
  f.activity.quietWatch!.event();
  assert.equal(f.emitted.length, 3, "ending: no quiet, no active");
  f.activity.quietWatch!.stop();
});
