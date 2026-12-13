// #22 part 6: delegate and undelegate (docs/contracts/worker-holdings.md).
// What the API refuses before the Worker host is reached, and what it hands
// the host: a start without a target goes to the host's gate (part 4
// refused it here), a blank one is refused as before.
import assert from "node:assert/strict";
import { WORKER_TARGET_MISSING, WORKER_SCOPE_REFUSED_CODE } from "@botiverse/raft-shared";
import { handleWorkerApiRequest } from "./workerApi";
import type { WorkerHost } from "./workerHost";

/** A host any use of which fails the test: these answers come before it. */
const untouched = new Proxy({}, { get: (_target, key) => { throw new Error(`the host was used: ${String(key)}`); } }) as WorkerHost;
const parent = (verb: string, body: Record<string, unknown>, host: WorkerHost = untouched) => handleWorkerApiRequest(host, { owner: "agent-1", agentId: "agent-1", method: "POST", verb, query: new URLSearchParams(), body });

test("the parent's delegate and undelegate: no targets, or more than 16, are refused before the host; an unknown Worker is 404", async () => {
  const refused = { status: 400, body: { error: "Give 1 to 16 conversations to hand over or take back.", code: WORKER_SCOPE_REFUSED_CODE } };
  assert.deepEqual(await parent("delegate", { worker: "w1", targets: [] }), refused);
  assert.deepEqual(await parent("undelegate", { worker: "w1", targets: Array.from({ length: 17 }, (_, n) => `#eng:#${n}`) }), refused);
  assert.deepEqual(await parent("delegate", { worker: "w1", targets: [" "] }), refused);
  // Something that cannot name a Worker: as `send` answers it, without asking the host.
  assert.equal((await parent("delegate", { worker: "not a worker", targets: ["#eng:#7"] })).status, 404);
  // #40: a name no live Worker has: the host's list is read (a Worker may have that name), then 404.
  const noneNamed = { listWorkers: () => [] } as unknown as WorkerHost;
  assert.equal((await parent("delegate", { worker: "not-a-worker", targets: ["#eng:#7"] }, noneNamed)).status, 404);
  // A Worker's own delegate is refused (it is the parent's verb).
  const own = await handleWorkerApiRequest(untouched, { owner: "agent-1#worker:w1", agentId: "agent-1", method: "POST", verb: "delegate", query: new URLSearchParams(), body: { worker: "w2", targets: ["#eng:#7"] } });
  assert.equal(own.status, 403);
});

test("a start: a blank target is refused as before; none at all goes to the host (its gate decides), whose Worker is answered with `objects: []`", async () => {
  assert.deepEqual(await parent("start", { brief: "Do it.", target: " " }), { status: 400, body: { error: WORKER_TARGET_MISSING, code: WORKER_SCOPE_REFUSED_CODE } });
  const asked: unknown[] = [];
  const host = {
    startWorker: async (request: unknown) => { asked.push(request); return "w1"; },
    listWorkers: () => [{ name: "w1", holdings: [], also: [], runtimeId: "claude", model: null, reasoningEffort: null, sameAsParent: true }],
    sharingSourceWith: () => [],
  } as unknown as WorkerHost;
  const answer = await parent("start", { brief: "Do it." }, host);
  assert.equal(answer.status, 200);
  assert.equal((asked[0] as { object?: unknown }).object, undefined, "no object asked for");
  assert.deepEqual([answer.body.worker, answer.body.object, answer.body.objects], ["w1", undefined, []]);
});
