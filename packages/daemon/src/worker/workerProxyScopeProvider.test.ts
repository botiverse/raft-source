// Worker v1: the proxy's scope provider (workerProxyScopeProvider.ts) forwards
// each of the proxy's calls to the one WorkerHost it was built from, as core.ts
// wired them by hand, and reads the parent's Focus only when it is touched.
import assert from "node:assert/strict";
import type { WorkerHost } from "./workerHost";
import { workerProxyScopeProvider } from "./workerProxyScopeProvider";

function fakeHost() {
  const calls: Array<[string, ...unknown[]]> = [];
  const record = (name: string, answer: unknown = undefined) => (...args: unknown[]) => { calls.push([name, ...args]); return answer; };
  const host = {
    scopeFor: record("scopeFor", { worker: null }),
    endedWorker: record("endedWorker", { object: "#general:#7", parentHandle: "oar-agent" }),
    noteWorkerSent: record("noteWorkerSent"),
    noteWorkerReacted: record("noteWorkerReacted"),
    noteParentSent: record("noteParentSent"),
    noteParentReacted: record("noteParentReacted"),
    parentInbox: {
      noteFor: record("noteFor", null),
      noteSeen: record("noteSeen"),
      rows: record("rows", []),
      read: record("read", null),
    },
  } as unknown as WorkerHost;
  return { host, calls };
}

test("each proxy call goes to the host it was built from, with its arguments and its answer", () => {
  const { host, calls } = fakeHost();
  const provider = workerProxyScopeProvider(host);
  assert.deepEqual(provider.scopeFor("w-key", "agent-1"), { worker: null });
  assert.deepEqual(provider.endedWorker!("w-key"), { object: "#general:#7", parentHandle: "oar-agent" });
  provider.workerSent!("w-key", { target: "#general:#7", messageId: "m-1", content: "hi" });
  provider.workerReacted!("w-key", "m-2");
  provider.parentSent!("agent-1", { target: "#general", messageId: "m-3" });
  provider.parentReacted!("agent-1", "m-4");
  assert.equal(provider.workerNote!("agent-1").noteFor("#general:#7"), null);
  provider.workerNote!("agent-1").seen("#general:#7");
  assert.deepEqual(provider.workerInbox!("agent-1").rows(), []);
  assert.equal(provider.workerInbox!("agent-1").read("worker:w1"), null);
  assert.deepEqual(calls, [
    ["scopeFor", "w-key", "agent-1"],
    ["endedWorker", "w-key"],
    ["noteWorkerSent", "w-key", { target: "#general:#7", messageId: "m-1", content: "hi" }],
    ["noteWorkerReacted", "w-key", "m-2"],
    ["noteParentSent", "agent-1", { target: "#general", messageId: "m-3" }],
    ["noteParentReacted", "agent-1", "m-4"],
    ["noteFor", "agent-1", "#general:#7"],
    ["noteSeen", "agent-1", "#general:#7"],
    ["rows", "agent-1"],
    ["read", "agent-1", "worker:w1"],
  ]);
  assert.equal(typeof provider.workerApi, "function", "raft worker is answered (workerApi.ts)");
});

test("the parent's Focus is read when it is touched: none is a no-op, one set later is told", () => {
  const { host } = fakeHost();
  let focus: { parentTouched(agentId: string, targets: readonly string[]): Promise<void> } | null = null;
  const touched: Array<[string, readonly string[]]> = [];
  const provider = workerProxyScopeProvider(host, () => focus);
  provider.workerFocusTouched!("agent-1", ["#general:#7"]);
  focus = { parentTouched: async (agentId, targets) => { touched.push([agentId, targets]); } };
  provider.workerFocusTouched!("agent-1", ["#general:#7", "#general:abcd1234"]);
  assert.deepEqual(touched, [["agent-1", ["#general:#7", "#general:abcd1234"]]]);
  // Without a Focus getter: nothing to tell.
  workerProxyScopeProvider(host).workerFocusTouched!("agent-1", ["#x"]);
});
