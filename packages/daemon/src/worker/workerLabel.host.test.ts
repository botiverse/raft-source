// #40 `raft worker start --name <label>`: the daemon keeps a name of the
// parent's next to the Worker's id (Tenny 789de012, Sage c94cc828/8cb5aa5e):
// checked and folded, free among the parent's live Workers, a way to name the
// Worker to stop / delegate / list, shown in the parent's inbox heads, sent to
// a server only when it reads it (snapshot and `handed_out`), never in privacy
// mode, and never shown to any Worker.
import assert from "node:assert/strict";
import { SERVER_CAPABILITY_WORKER_EVENTS_V1, SERVER_CAPABILITY_WORKER_LABEL_V1 } from "@botiverse/raft-shared";
import { until } from "../testing/oarAgentHostHarness";
import { eventsHost, fixture, tableOf, task7, thread } from "../testing/workerHost.fixture";
import { handleWorkerApiRequest } from "./workerApi";
import { WorkerHost } from "./workerHost";

const api = (workers: WorkerHost, verb: string, body: Record<string, unknown>) =>
  handleWorkerApiRequest(workers, { owner: "agent-1", agentId: "agent-1", method: verb === "list" ? "GET" : "POST", verb, query: new URLSearchParams(), body });

test("start --name: folded and said back, on the list row and its record, a way to name it, in the parent's item heads, never in the Worker's frame; a taken name is refused", async () => {
  const f = await fixture();
  try {
    const answer = await api(f.workers, "start", { brief: "go", ...thread(1), label: " Reviewer " });
    assert.equal(answer.status, 200, JSON.stringify(answer.body));
    assert.equal(answer.body.label, "reviewer");
    const [info] = f.workers.listWorkers("agent-1");
    assert.equal(info!.label, "reviewer");
    assert.equal(tableOf(f.workers).of("agent-1", "w1" as never)?.label, "reviewer");
    // Its name finds it (as its id does); a conversation still does.
    assert.equal(f.workers.findWorker("agent-1", "REVIEWER")?.name, "w1");
    assert.equal(f.workers.findWorker("agent-1", "w1")?.name, "w1");
    // Never shown to the Worker.
    await until(() => f.workerInputs.length > 0, "the Worker's first input");
    assert.ok(!f.workerInputs[0]!.includes("reviewer"), f.workerInputs[0]);
    // The parent's items name it after its id.
    f.workers.report(info!.key, "needs_decision", "Which branch?");
    await until(() => f.workers.parentInbox.unreadItems("agent-1").length > 0, "the item");
    const [item] = f.workers.parentInbox.unreadItems("agent-1");
    assert.ok(item!.head.startsWith("w1 reviewer "), item!.head);
    // Taken among its live Workers: refused, nothing more started.
    const taken = await api(f.workers, "start", { brief: "go", ...thread(2), label: "reviewer" });
    assert.equal(taken.status, 400);
    assert.equal(taken.body.error, "w1 already has that name. No Worker was started.\nNext: give another name, or stop that Worker first: raft worker stop w1");
    // Outside the charset or reserved: refused here too (the CLI checks first).
    for (const label of ["w2", "all", "two words"]) {
      const refused = await api(f.workers, "start", { brief: "go", ...thread(3), label });
      assert.equal(refused.status, 400, label);
    }
    assert.equal(f.workers.listWorkers("agent-1").length, 1);
    // Without --name: no label anywhere.
    const plain = await api(f.workers, "start", { brief: "go", ...thread(4) });
    assert.equal("label" in plain.body, false);
    // Stopped by its name.
    const stopped = await api(f.workers, "stop", { to: "reviewer" });
    assert.equal(stopped.status, 200, JSON.stringify(stopped.body));
    assert.equal(stopped.body.worker, "w1");
    // Once ended, its name is free again.
    const again = await api(f.workers, "start", { brief: "go", ...thread(5), label: "reviewer" });
    assert.equal(again.status, 200, JSON.stringify(again.body));
  } finally {
    await f.cleanup();
  }
});

test("the label goes to a server only when it reads it: snapshot rows and handed_out; never in privacy mode", async () => {
  const f = await fixture();
  const { workers, of } = eventsHost(f, { serverCapabilities: () => [SERVER_CAPABILITY_WORKER_EVENTS_V1] });
  try {
    await workers.startWorker({ parentAgentId: "agent-1", brief: "HOLD", object: task7, label: "reviewer" });
    assert.equal(workers.snapshotRows(false, false, [SERVER_CAPABILITY_WORKER_LABEL_V1])[0]!.label, "reviewer");
    assert.equal("label" in workers.snapshotRows(false, false, [])[0]!, false, "an older server's strict parse");
    assert.equal("label" in workers.snapshotRows(true, false, [SERVER_CAPABILITY_WORKER_LABEL_V1])[0]!, false, "privacy mode");
    // An older server: handed_out without it.
    await until(() => of("handed_out").length === 1, "the event");
    assert.equal("label" in of("handed_out")[0]!.data, false);
  } finally {
    f.release();
    await workers.stopAll();
    await f.cleanup();
  }
  const g = await fixture();
  const reads = eventsHost(g, { serverCapabilities: () => [SERVER_CAPABILITY_WORKER_EVENTS_V1, SERVER_CAPABILITY_WORKER_LABEL_V1] });
  reads.workers.events.setServerLabels(true);
  try {
    await reads.workers.startWorker({ parentAgentId: "agent-1", brief: "HOLD", object: task7, label: "reviewer" });
    await until(() => reads.of("handed_out").length === 1, "the event");
    assert.equal(reads.of("handed_out")[0]!.data.label, "reviewer");
  } finally {
    g.release();
    await reads.workers.stopAll();
    await g.cleanup();
  }
});

test("a daemon restart's end item still names it: the label is read from its record (Tenny b5e7e338)", async () => {
  const f = await fixture();
  try {
    await f.workers.startWorker({ parentAgentId: "agent-1", brief: "HOLD", object: task7, label: "reviewer" });
    await f.workers.startWorker({ parentAgentId: "agent-1", brief: "HOLD", object: { target: "#general:#8", taskSourceMessageId: task7.taskSourceMessageId }, label: "tester" });
    assert.deepEqual(f.workers.listWorkers("agent-1").map((each) => each.label), ["reviewer", "tester"]);
    const restarted = new WorkerHost(f.deps);
    await restarted.leftoversHandled;
    const headOf = (worker: string) => restarted.parentInbox.unreadItems("agent-1").find((item) => item.worker === worker)?.head ?? JSON.stringify(restarted.parentInbox.unreadItems("agent-1"));
    assert.ok(headOf("w1").startsWith("w1 reviewer ("), headOf("w1"));
    assert.ok(headOf("w1").includes("daemon restarted"), headOf("w1"));
    assert.ok(headOf("w2").startsWith("w2 tester ("), headOf("w2"));
  } finally {
    f.release();
    await f.cleanup();
  }
});
