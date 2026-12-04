// docs/contracts/worker-events.md, step 3b: a conversation's Worker state
// from a Computer's snapshot: handling / stalled / waiting / handed_back,
// times by the server's clock, pushed only on a change (times move nothing),
// `none` once a conversation is gone; the joint version for everyone has no
// worker, doing or tool; privacy mode none of doing or tool; a wait past 24 h
// is left out.
import assert from "node:assert/strict";
import { test } from "vitest";
import type { WorkersSnapshot } from "@botiverse/raft-shared";

import { deriveConversationStates, diffConversationStates, type WorkerConversationTarget } from "./workerConversationState";

const LAUNCH = "worker-w1-5f0c1d2e-0000-4000-8000-000000000001";
const NOW = Date.parse("2026-11-25T12:00:00.000Z");
// The Computer's clock is an hour behind: its times are shifted by the snapshot's offset.
const SKEW = 60 * 60_000;
const daemon = (serverMs: number) => new Date(serverMs - SKEW).toISOString();

const row = (extra: Record<string, unknown> = {}) => ({
  agentId: "agent-1", worker: "w1", object: "#eng:#7", objectKind: "task" as const, since: daemon(NOW - 20 * 60_000), state: "running" as const,
  launchId: LAUNCH, doing: "tool" as const, tool: "Bash", lastEventAt: daemon(NOW - 5_000), queued: 0, ...extra,
});
const waiting = (extra: Record<string, unknown> = {}) => ({ agentId: "agent-1", object: "#eng:#7", messageId: "m-1", sinceAt: daemon(NOW - 5 * 60_000), holder: "w1", launchId: LAUNCH, ...extra });
const snapshot = (workers: unknown[], waitingList: unknown[] = []): WorkersSnapshot => ({ protocolVersion: 1, reportedAt: daemon(NOW - 1_000), workers, waiting: waitingList } as WorkersSnapshot);

function derive(s: WorkersSnapshot, options: { joint?: boolean; privacy?: boolean; resolvable?: boolean } = {}) {
  const target: WorkerConversationTarget = { channelId: "ch-1", parentMessageId: null, taskId: "task-7", joint: options.joint === true };
  return deriveConversationStates({
    snapshot: s,
    receivedAt: new Date(NOW - 1_000).toISOString(),
    nowMs: NOW,
    privacy: options.privacy === true,
    agents: new Map([["agent-1", { serverId: "server-1" }]]),
    resolve: async () => (options.resolvable === false ? null : target),
  });
}

test("handling with what it does, by the server's clock; waiting when a message it holds waits; stalled after 10 silent minutes in the model", async () => {
  const [handling] = await derive(snapshot([row()]));
  assert.deepEqual(handling!.payload, { channelId: "ch-1", taskId: "task-7", agentId: "agent-1", worker: "w1", state: "handling", sinceAt: new Date(NOW - 20 * 60_000).toISOString(), doing: "tool", tool: "Bash", quietSinceAt: new Date(NOW - 5_000).toISOString() });
  const [held] = await derive(snapshot([row()], [waiting()]));
  assert.deepEqual([held!.payload.state, held!.payload.waitingSinceAt], ["waiting", new Date(NOW - 5 * 60_000).toISOString()]);
  const [stalled] = await derive(snapshot([row({ doing: "model", tool: undefined, lastEventAt: daemon(NOW - 11 * 60_000) })]));
  assert.equal(stalled!.payload.state, "stalled");
  const [longTool] = await derive(snapshot([row({ lastEventAt: daemon(NOW - 30 * 60_000) })]));
  assert.equal(longTool!.payload.state, "handling", "a long tool call is no stall");
});

test("handed back: the Worker gone, a message it handed back still waiting; past 24 h it no longer counts", async () => {
  const [back] = await derive(snapshot([], [waiting({ holder: "parent" })]));
  assert.deepEqual([back!.payload.state, back!.payload.worker, back!.payload.waitingSinceAt], ["handed_back", undefined, new Date(NOW - 5 * 60_000).toISOString()]);
  assert.deepEqual(await derive(snapshot([], [waiting({ holder: "parent", sinceAt: daemon(NOW - 25 * 60 * 60_000) })])), []);
});

test("a joint channel's version for everyone has no worker, doing or tool; privacy mode no doing or tool; an unresolvable conversation is left out", async () => {
  const [joint] = await derive(snapshot([row()]), { joint: true });
  assert.deepEqual(Object.keys(joint!.payload).sort(), ["agentId", "channelId", "quietSinceAt", "sinceAt", "state", "taskId"], "the silence stays: the stalled warning works there too");
  const [privacy] = await derive(snapshot([row()]), { privacy: true });
  assert.deepEqual([privacy!.payload.worker, privacy!.payload.doing, privacy!.payload.tool], ["w1", undefined, undefined]);
  assert.deepEqual(await derive(snapshot([row()]), { resolvable: false }), []);
});

test("pushed only on a change: a heartbeat with new times pushes nothing; a new tool, a new waiting message or the end does", async () => {
  const first = diffConversationStates(undefined, await derive(snapshot([row()])), NOW);
  assert.equal(first.pushes.length, 1);
  const heartbeat = diffConversationStates(first.current, await derive(snapshot([row({ lastEventAt: daemon(NOW - 2_000), queued: 1 })])), NOW);
  assert.deepEqual(heartbeat.pushes, [], "times and counts move nothing");
  const tool = diffConversationStates(heartbeat.current, await derive(snapshot([row({ tool: "Edit" })])), NOW);
  assert.deepEqual(tool.pushes.map((each) => each.tool), ["Edit"]);
  const waits = diffConversationStates(tool.current, await derive(snapshot([row({ tool: "Edit" })], [waiting()])), NOW);
  assert.deepEqual(waits.pushes.map((each) => each.state), ["waiting"]);
  const gone = diffConversationStates(waits.current, await derive(snapshot([])), NOW);
  assert.deepEqual(gone.pushes.map((each) => [each.state, each.channelId, each.taskId, each.worker]), [["none", "ch-1", "task-7", undefined]]);
  assert.equal(gone.current.size, 0);
});

test("the line names the oldest waiting message's sender, under privacy mode too; not in a joint channel (its senders' origins are not in the snapshot); an older daemon's entry names no one", async () => {
  const [named] = await derive(snapshot([row()], [waiting({ from: "alice" }), waiting({ messageId: "m-2", from: "bob", sinceAt: daemon(NOW - 60_000) })]));
  assert.equal(named!.payload.waitingFrom, "alice", "the oldest");
  const [privacy] = await derive(snapshot([row()], [waiting({ from: "alice" })]), { privacy: true });
  assert.equal(privacy!.payload.waitingFrom, "alice");
  const [joint] = await derive(snapshot([], [waiting({ holder: "parent", from: "alice" })]), { joint: true });
  assert.deepEqual([joint!.payload.state, "waitingFrom" in joint!.payload], ["handed_back", false]);
  const [older] = await derive(snapshot([row()], [waiting()]));
  assert.equal("waitingFrom" in older!.payload, false);
});

test("quietSinceAt: the running turn's last runtime event by the server's clock, in the reduced version too; pushed when a silence of a minute starts and when it ends, never on each event", async () => {
  const [idle] = await derive(snapshot([row({ doing: "idle", tool: undefined })]));
  assert.equal("quietSinceAt" in idle!.payload, false, "no running turn");
  const [inTool] = await derive(snapshot([row({ lastEventAt: daemon(NOW - 12 * 60_000) })]), { joint: true, privacy: true });
  assert.deepEqual([inTool!.payload.state, inTool!.payload.quietSinceAt, inTool!.payload.tool], ["handling", new Date(NOW - 12 * 60_000).toISOString(), undefined], "a long tool is handling, its silence shown, its tool not");
  const active = diffConversationStates(undefined, await derive(snapshot([row({ lastEventAt: daemon(NOW - 5_000) })])), NOW);
  const busy = diffConversationStates(active.current, await derive(snapshot([row({ lastEventAt: daemon(NOW - 1_000) })])), NOW);
  assert.deepEqual(busy.pushes, [], "events while active push nothing");
  const quiet = diffConversationStates(busy.current, await derive(snapshot([row({ lastEventAt: daemon(NOW - 90_000) })])), NOW);
  assert.deepEqual(quiet.pushes.map((each) => each.quietSinceAt), [new Date(NOW - 90_000).toISOString()], "a silence of a minute: once");
  const still = diffConversationStates(quiet.current, await derive(snapshot([row({ lastEventAt: daemon(NOW - 90_000) })])), NOW);
  assert.deepEqual(still.pushes, []);
  const back = diffConversationStates(still.current, await derive(snapshot([row({ lastEventAt: daemon(NOW - 2_000) })])), NOW);
  assert.equal(back.pushes.length, 1, "it ends: once");
});
