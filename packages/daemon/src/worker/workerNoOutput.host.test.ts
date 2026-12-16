// Worker observability §2, through a WorkerHost: the no-output notice is a
// `worker:<name>` item in the parent's inbox (its summary `no output for …`),
// `--no-output-after` goes through the API (said back; under 5 min refused)
// and is kept on the Worker's record, and an ending Worker is never told of.
import assert from "node:assert/strict";
import { until } from "../testing/oarAgentHostHarness";
import { eventsHost, fixture, proxyCall, tableOf, task7 } from "../testing/workerHost.fixture";
import { parseWorkerName } from "./workerIdentity";
import { SERVER_CAPABILITY_WORKER_EVENTS_V1, SERVER_CAPABILITY_WORKER_OBSERVED_V1 } from "@botiverse/raft-shared";

test("a running turn without output past its threshold: one worker:<name> item that wakes the parent, with the facts and the commands", async () => {
  const f = await fixture();
  const woken: string[] = [];
  const { workers, traces } = eventsHost(f, { onParentItem: (agentId) => woken.push(agentId) });
  try {
    await workers.startWorker({ parentAgentId: "agent-1", brief: "HOLD", object: task7, noOutputAfterMs: 300 });
    assert.equal(tableOf(workers).workerOf("agent-1", parseWorkerName("w1")!)?.noOutputAfterMs, 300, "kept on its record");
    workers.report(workers.listWorkers("agent-1")[0]!.key, "progress", "running the optional benchmark");
    await until(() => workers.parentInbox.rows("agent-1").length === 1, "the notice");
    assert.deepEqual(workers.parentInbox.rows("agent-1"), [{ target: "worker:w1", unread: 1, object: "#general:#7", summary: "no output for 1m" }]);
    assert.deepEqual(woken, ["agent-1"]);
    const trace = traces.find((each) => each.name === "daemon.worker.no_output_notice");
    assert.ok(trace);
    assert.equal(trace.attrs.waited, "no");
    const [item] = workers.parentInbox.read("agent-1", "worker:w1")!.items.filter((each) => each.summary.startsWith("no output"));
    assert.match(item!.head, /^w1 \(#general:#7\) has made no output for \d+s \(no commit, file change, post or task status change\), and its turn is still running\.$/u);
    const tail = item!.tail!.split("\n");
    assert.match(tail[0]!, /^Last output: none since it started \d+s ago\.$/u);
    assert.match(tail[1]!, /^Last action: \d+s ago\. This turn started \d+s ago\.$|^This turn started \d+s ago\.$/u);
    // Its own line, behind the gutter, right under Raft's label.
    const label = tail.findIndex((line) => /^Its own latest progress line \(\d+s ago\):$/u.test(line));
    assert.equal(tail[label + 1], "  │ running the optional benchmark");
    assert.deepEqual(tail.slice(-4), [
      "Nothing was stopped.",
      "To stop it: raft worker stop w1",
      "To redirect it: raft worker send w1 (text on stdin)",
      "If it is fine, do nothing: you will not be told again until it makes output and then goes without output again.",
    ]);
    // Once per stretch: no second item while it goes on without output.
    await new Promise((resolve) => setTimeout(resolve, 900));
    assert.equal(traces.filter((each) => each.name === "daemon.worker.no_output_notice").length, 1);
    // Nothing was stopped.
    assert.equal(workers.listWorkers("agent-1").length, 1);
  } finally {
    f.release();
    await workers.stopAll();
    await f.cleanup();
  }
});

test("`off` tells nothing; a stopped Worker is never told of", async () => {
  const f = await fixture();
  const { workers, traces } = eventsHost(f);
  try {
    await workers.startWorker({ parentAgentId: "agent-1", brief: "HOLD", object: task7, noOutputAfterMs: 0 });
    await new Promise((resolve) => setTimeout(resolve, 600));
    assert.equal(traces.filter((each) => each.name === "daemon.worker.no_output_notice").length, 0);
    assert.equal(workers.parentInbox.rows("agent-1").length, 0);
  } finally {
    f.release();
    await workers.stopAll();
    await f.cleanup();
  }
  const g = await fixture();
  const { workers: other, traces: otherTraces } = eventsHost(g);
  try {
    await other.startWorker({ parentAgentId: "agent-1", brief: "HOLD", object: task7, noOutputAfterMs: 400 });
    await other.stopWorker("agent-1", parseWorkerName("w1")!);
    await new Promise((resolve) => setTimeout(resolve, 800));
    assert.equal(otherTraces.filter((each) => each.name === "daemon.worker.no_output_notice").length, 0);
  } finally {
    g.release();
    await other.stopAll();
    await g.cleanup();
  }
});

test("--no-output-after through the API: said back as kept; under 5 min refused with the minimum, `off` and the start to run", async () => {
  const f = await fixture();
  try {
    const parent = f.parentLaunch.token;
    const short = await proxyCall(f, parent, "POST", "/internal/agent-api/worker/start", { target: "#general:#7", brief: "HOLD", taskSourceMessageId: null, noOutputAfterMs: 4 * 60_000 });
    assert.equal(short.status, 400);
    assert.equal((short.json as { error: string }).error, [
      "--no-output-after \"4m\" is under the minimum, 5m. Give minutes or hours from 5m to 24h (e.g. 30m or 1h), or off for no notice.",
      "Next: raft worker start --target \"#general:#7\" --no-output-after 5m, with the brief again on stdin or --brief-file",
    ].join("\n"));
    const started = await proxyCall(f, parent, "POST", "/internal/agent-api/worker/start", { target: "#general:#7", brief: "HOLD", taskSourceMessageId: null, noOutputAfterMs: 0 });
    assert.equal(started.status, 200);
    assert.equal((started.json as { noOutputAfterMs?: number }).noOutputAfterMs, 0);
  } finally {
    f.release();
    await f.cleanup();
  }
});

test("the notice puts `no_output` on the timeline for a server that reads it: when the stretch began and the last action, no text, no target; an older server gets none", async () => {
  const f = await fixture();
  const { workers, of } = eventsHost(f, { serverCapabilities: () => [SERVER_CAPABILITY_WORKER_EVENTS_V1, SERVER_CAPABILITY_WORKER_OBSERVED_V1] });
  workers.events.setServerObserved(true);
  try {
    const before = Date.now();
    await workers.startWorker({ parentAgentId: "agent-1", brief: "HOLD", object: task7, noOutputAfterMs: 300 });
    workers.report(workers.listWorkers("agent-1")[0]!.key, "progress", "running the optional benchmark");
    await until(() => of("no_output").length === 1, "the event");
    const [event] = of("no_output");
    assert.deepEqual(Object.keys(event!.data).sort(), ["doing", "lastActionAt", "sinceAt"]);
    assert.equal(event!.data.doing, "model");
    assert.ok(Date.parse(event!.data.sinceAt) >= before - 1_000 && Date.parse(event!.data.sinceAt) <= Date.now(), event!.data.sinceAt);
    assert.ok(!JSON.stringify(event).includes("benchmark"), "never the Worker's own words");
    await new Promise((resolve) => setTimeout(resolve, 600));
    assert.equal(of("no_output").length, 1, "once per stretch, as the notice");
  } finally {
    f.release();
    await workers.stopAll();
    await f.cleanup();
  }
  const g = await fixture();
  const older = eventsHost(g, { serverCapabilities: () => [SERVER_CAPABILITY_WORKER_EVENTS_V1] });
  try {
    await older.workers.startWorker({ parentAgentId: "agent-1", brief: "HOLD", object: task7, noOutputAfterMs: 300 });
    await until(() => older.workers.parentInbox.rows("agent-1").length === 1, "the notice itself still goes to the parent");
    await new Promise((resolve) => setTimeout(resolve, 100));
    assert.equal(older.of("no_output").length, 0);
    assert.equal(older.traces.filter((each) => each.name === "daemon.worker.no_output_event_skipped").length, 1);
  } finally {
    g.release();
    await older.workers.stopAll();
    await g.cleanup();
  }
});
