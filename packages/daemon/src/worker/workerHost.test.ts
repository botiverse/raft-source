// Worker v1, phase 1a: a parent agent's Workers start beside it on the OAR
// launch path with their own key, directories, CLI ledger and `sap_` proxy
// token, and leave the parent's hosted state, proxy registration and Server
// reports as they were.
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import os from "node:os";
import { formatConcreteMessagesRuntimeInput } from "../agentRuntimeInput";
import { getDriver } from "../drivers/index";
import path from "node:path";
import { scriptedRuntime } from "@botiverse/oar/testing";
import { unregisterAgentCredentialProxiesForAgent } from "../agentCredentialProxy";
import { prepareCliTransport } from "../drivers/cliTransport";
import { cursorOarLaunch } from "../agentHost/oarCursorLaunch";
import { makeConfig, message, request, until } from "../testing/oarAgentHostHarness";
import { DelegationTable, MAX_ALSO_POSTS, parseDelegationObject } from "./delegationTable";
import { workerAlsoPostsText } from "./workerText";
import { WorkerHost, type WorkerEnded } from "./workerHost";
import { WorkerStartFailed, WorkerStartRefused } from "./workerStartChecks";
import { workerModelOf } from "./workerLaunchConfig";
import { parseWorkerName } from "./workerIdentity";
import { formatWorkerFrame, formatWorkerStarted, isWorkerLaunchId, WORKERS_SNAPSHOT_PROTOCOL_VERSION, workerEventForPrivacy, workersSnapshotSchema } from "@botiverse/raft-shared";
import { handleWorkerApiRequest } from "./workerApi";
import { appNotice, endItemOf, eventsHost, fixture, type Fixture, inSource, inTask, inThread, parseName, type Prepared, proxyCall, relatedNotice, routedTo, SOURCE, STAMP_ITEM, task7, thread, worker } from "../testing/workerHost.fixture";

const isIdleActivityEvent = (event: { name: string; attrs: Record<string, unknown> }) => event.attrs.detailKind === "idle" || event.attrs.detail_kind === "idle";

/** The parent's hosted state and what it reported, for a before/after comparison. */
function parentSnapshot(f: Fixture) {
  return {
    owns: f.h.host.owns("agent-1"),
    running: f.h.host.getRunningAgentIds(),
    sessionId: f.h.host.getAgentSessionId("agent-1"),
    launchId: f.h.host.getAgentLaunchId("agent-1"),
    gateCalls: [...f.h.gateCalls],
    // Its idle status line naming its Workers is said again as they start and end (2a); nothing else.
    frames: f.h.frames.filter((frame) => !(frame.type === "agent:activity" && frame.detailKind === "idle")).length,
    events: f.h.events.filter((event) => event.attrs.agentId === "agent-1" && !isIdleActivityEvent(event)).length,
  };
}

test("a Worker starts and stops beside its running parent, leaving the parent's process, proxy registration and reports as they were", async () => {
  const f = await fixture();
  try {
    const before = parentSnapshot(f);
    const name = await f.workers.startWorker({ parentAgentId: "agent-1", brief: "Summarize thread X.", object: { target: "#general:aaaa1111" } });
    assert.equal(name, "w1");
    await until(() => f.workerInputs.length > 0, "the Worker's first input");
    assert.equal(f.workerInputs[0], formatWorkerFrame({ parentHandle: "oar-agent", object: "#general:aaaa1111", kind: "thread", brief: "Summarize thread X." }), "the frame and the brief are the Worker's first input");

    // Same OAR launch path, as the parent: its runtime, model and runner credential; its own key, cwd and ledger.
    const [launch] = f.workerLaunches;
    assert.ok(launch);
    assert.equal(launch.ctx.agentId, "agent-1");
    assert.equal(launch.ctx.worker?.key, "agent-1#worker:w1");
    assert.equal(launch.ctx.config.runtime, f.parentLaunch.ctx.config.runtime);
    assert.equal(launch.ctx.config.model, f.parentLaunch.ctx.config.model);
    assert.equal(launch.ctx.config.agentCredentialKey, f.parentLaunch.ctx.config.agentCredentialKey);
    assert.equal(launch.ctx.config.sessionId, null, "never the parent's session");
    assert.equal(launch.ctx.workingDirectory, path.join(f.h.dataDir, "agent-1", "workers", "w1"));
    assert.ok(existsSync(launch.ctx.workingDirectory));
    const cliStateDir = path.join(f.h.dataDir, ".agent-state", "agent-1", "workers", "w1", "cli-state");
    assert.equal(launch.env.SLOCK_CLI_STATE_DIR, cliStateDir);
    assert.equal(f.parentLaunch.env.SLOCK_CLI_STATE_DIR, undefined, "the parent's ledger stays agent-state/<id>");
    assert.match(readFileSync(path.join(launch.slockDir, "raft"), "utf8"), new RegExp(`SLOCK_CLI_STATE_DIR='${cliStateDir.replace(/[/.]/g, "\\$&")}'`));
    assert.equal(launch.env.SLOCK_AGENT_ID, "agent-1", "towards the Server the Worker is its parent");
    assert.notEqual(launch.slockDir, f.parentLaunch.slockDir);
    assert.ok(!launch.slockDir.startsWith(path.dirname(f.parentLaunch.slockDir) + path.sep), "not under the parent's transport root");
    assert.notEqual(launch.token, f.parentLaunch.token);
    assert.match(launch.token, /^sap_/);
    assert.deepEqual(f.workers.listWorkers("agent-1").map((worker) => [worker.name, worker.state, worker.object.target]), [["w1", "running", "#general:aaaa1111"]]);

    // The parent's stable entry is still served by the parent's own launch, not the newer Worker registration.
    assert.equal(await f.call(f.parentLaunch.token, { stable: true }), 200);
    assert.deepEqual(f.server.seen.at(-1), { authorization: "Bearer sk_agent_x", launchId: "launch-1", agentId: "agent-1" });
    // The Worker's own token speaks as the parent, on its own launch id.
    assert.equal(await f.call(launch.token, { stable: true }), 200);
    assert.equal(f.server.seen.at(-1)?.agentId, "agent-1");
    assert.equal(f.server.seen.at(-1)?.launchId, launch.ctx.launchId);
    assert.notEqual(launch.ctx.launchId, "launch-1");
    // The Server tells a Worker's send from the parent's own by this prefix
    // (#raft-airwing-1:#5), so every request on the Worker's token carries it,
    // and the Worker holds no credential that could reach the Server without the proxy.
    assert.ok(isWorkerLaunchId(f.server.seen.at(-1)?.launchId), "the Worker's requests carry a worker- launch id");
    assert.ok(!isWorkerLaunchId("launch-1"), "the parent's own launch id is not a Worker's");
    assert.ok(!Object.values(launch.env).some((value) => typeof value === "string" && value.includes("sk_agent_x")), "no parent credential in the Worker's environment");

    await f.workers.stopWorker("agent-1", name, "stopped");
    assert.deepEqual(f.ended.map(({ name, reason, unfinished }) => ({ name, reason, unfinished })), [{ name: "w1", reason: "stopped", unfinished: [] }]);
    assert.deepEqual(f.workers.listWorkers("agent-1"), []);
    // The Worker's token is retired; the parent's keeps working.
    assert.equal(await f.call(launch.token), 403);
    assert.equal(await f.call(f.parentLaunch.token), 200);

    // Nothing of the Worker reached the parent's hosted state or its Server reports.
    assert.deepEqual(parentSnapshot(f), before);
  } finally {
    await f.cleanup();
  }
});

test("two Workers of one parent get distinct keys, directories, launches and proxy tokens", async () => {
  const f = await fixture();
  try {
    const first = await f.workers.startWorker({ parentAgentId: "agent-1", brief: "one", object: thread(1) });
    const second = await f.workers.startWorker({ parentAgentId: "agent-1", brief: "two", object: thread(2) });
    assert.deepEqual([first, second], ["w1", "w2"]);
    const [a, b] = f.workerLaunches;
    assert.ok(a && b);
    assert.notEqual(a.ctx.worker?.key, b.ctx.worker?.key);
    assert.notEqual(a.ctx.workingDirectory, b.ctx.workingDirectory);
    assert.notEqual(a.ctx.worker?.cliStateDir, b.ctx.worker?.cliStateDir);
    assert.notEqual(a.ctx.launchId, b.ctx.launchId);
    assert.notEqual(a.slockDir, b.slockDir);
    assert.equal(new Set([a.token, b.token, f.parentLaunch.token]).size, 3);
    // Stopping one leaves the other's registration.
    await f.workers.stopWorker("agent-1", first);
    assert.equal(await f.call(a.token), 403);
    assert.equal(await f.call(b.token), 200);
    // A start naming a live Worker's workerId returns it.
    const third = await f.workers.startWorker({ parentAgentId: "agent-1", workerId: "delegation-9", brief: "three", object: thread(3) });
    assert.equal(await f.workers.startWorker({ parentAgentId: "agent-1", workerId: "delegation-9", brief: "again", object: thread(3) }), third);
    assert.deepEqual(f.workers.listWorkers("agent-1").map((worker) => worker.name), ["w2", "w3"]);
  } finally {
    await f.cleanup();
  }
});

test("Worker names are never reused: a new WorkerHost on the same data dir continues the count", async () => {
  const f = await fixture();
  try {
    await f.workers.startWorker({ parentAgentId: "agent-1", brief: "one", object: thread(1) });
    await f.workers.startWorker({ parentAgentId: "agent-1", brief: "two", object: thread(2) });
    await f.workers.stopAll();
    // The daemon restarts: no Worker is restored, and the next one is w3.
    const restarted = f.newWorkerHost();
    assert.deepEqual(restarted.listWorkers("agent-1"), []);
    assert.equal(await restarted.startWorker({ parentAgentId: "agent-1", brief: "three", object: thread(3) }), "w3");
    await restarted.stopAll();
  } finally {
    await f.cleanup();
  }
});

test("a Worker is refused while the Server has worker_v1 off, or while its parent has no running session", async () => {
  const f = await fixture({ workerV1: false });
  try {
    await assert.rejects(
      f.workers.startWorker({ parentAgentId: "agent-1", brief: "go", object: thread(1) }),
      (error: unknown) => error instanceof WorkerStartRefused && error.code === "worker_v1_off",
    );
    await assert.rejects(
      f.workers.startWorker({ parentAgentId: "agent-unknown", brief: "go", object: thread(1) }),
      (error: unknown) => error instanceof WorkerStartRefused && error.code === "parent_not_running",
    );
    assert.deepEqual(f.workerLaunches, [], "nothing was launched");
    // The flag turned on later (server:features) applies to the next start, and never ends the parent's own session.
    const sessionId = f.h.host.getAgentSessionId("agent-1");
    f.h.host.applyServerFeatures({ workerV1: true });
    assert.equal(await f.workers.startWorker({ parentAgentId: "agent-1", brief: "go", object: thread(1) }), "w1");
    assert.equal(f.h.host.getAgentSessionId("agent-1"), sessionId);
  } finally {
    await f.cleanup();
  }
});

test("a Worker whose process exits is reported as exited, with its exit code", async () => {
  const f = await fixture();
  try {
    await f.workers.startWorker({ parentAgentId: "agent-1", brief: "EXIT 7", object: thread(1) });
    await until(() => f.ended.length > 0, "the Worker's end");
    assert.deepEqual(f.ended.map(({ parentAgentId, name, reason, exitCode }) => ({ parentAgentId, name, reason, exitCode })), [{ parentAgentId: "agent-1", name: "w1", reason: "exited", exitCode: 7 }]);
    assert.deepEqual(f.workers.listWorkers("agent-1"), []);
    assert.equal(await f.call(f.workerLaunches[0]!.token), 403, "its proxy registration went with it");
    assert.equal(f.h.host.owns("agent-1"), true, "the parent runs on");
  } finally {
    await f.cleanup();
  }
});

test("a parent's stop ends its Workers; the daemon's shutdown ends them as daemon_shutdown", async () => {
  const f = await fixture();
  try {
    await f.workers.startWorker({ parentAgentId: "agent-1", brief: "one", object: thread(1) });
    await f.workers.startWorker({ parentAgentId: "agent-1", brief: "two", object: thread(2) });
    await f.h.host.stopAgent("agent-1", { wait: true });
    await until(() => f.ended.length === 2, "both Workers' ends");
    assert.deepEqual(f.ended.map((end) => [end.name, end.reason]).sort(), [["w1", "stopped"], ["w2", "stopped"]]);
    for (const launch of f.workerLaunches) assert.equal(await f.call(launch.token), 403);

    // Started again, its new Worker ends with the daemon.
    f.ended.length = 0;
    assert.deepEqual(await f.h.host.start(request({ launchId: "launch-2", config: makeConfig({ serverUrl: f.server.url, workerV1: true }) })), { kind: "started" });
    await f.workers.startWorker({ parentAgentId: "agent-1", brief: "three", object: thread(3) });
    await f.workers.stopAll();
    assert.deepEqual(f.ended.map((end) => [end.name, end.reason]), [["w3", "daemon_shutdown"]]);
    await assert.rejects(
      f.workers.startWorker({ parentAgentId: "agent-1", brief: "four", object: thread(4) }),
      (error: unknown) => error instanceof WorkerStartRefused && error.code === "daemon_shutting_down",
    );
  } finally {
    await f.cleanup();
  }
});

async function refusal(f: Fixture, object: Parameters<WorkerHost["startWorker"]>[0]["object"]): Promise<WorkerStartRefused> {
  return f.workers.startWorker({ parentAgentId: "agent-1", brief: "go", object }).then(
    () => assert.fail("the start must be refused"),
    (error: unknown) => { assert.ok(error instanceof WorkerStartRefused, String(error)); return error; },
  );
}

// ── Phase 1b: delegations and routing ──

test("a delegated task conversation goes to the Worker, in order; its source thread and the rest of the parent's conversations do not", async () => {
  const f = await fixture();
  try {
    await f.workers.startWorker({ parentAgentId: "agent-1", brief: "Take task #7.", object: task7 });
    for (const delivered of [inTask("t-1"), inTask("t-2")]) {
      assert.equal(routedTo(f.workers.deliverDelegated("agent-1", delivered)), "w1");
    }
    // The source thread is where the task was asked: its messages stay the parent's, with a line naming the Worker.
    assert.equal(routedTo(f.workers.deliverDelegated("agent-1", inSource("s-1"))), null);
    assert.equal(f.workers.isDelegated("agent-1", inSource("s-1")), false);
    const sourced = f.workers.withSourceLine("agent-1", inSource("s-1"));
    assert.deepEqual([sourced.worker_source?.worker, sourced.worker_source?.task, typeof sourced.worker_source?.since], ["w1", "#general:#7", "string"]);
    // The runtime input the parent is pushed: the line under the message.
    const rendered = formatConcreteMessagesRuntimeInput([sourced], getDriver("grok"));
    assert.match(rendered, /\n {2}\(#general:aaaa1111 is where #general:#7 was asked; w1 has had #general:#7 since \d{4}-\d\d-\d\d \d\d:\d\dZ\. Answer here yourself, or pass this message to w1: raft worker send "#general:#7"\)/);
    assert.equal(f.workers.withSourceLine("agent-1", inTask("t-9")).worker_source, undefined);
    assert.equal(f.workers.withSourceLine("agent-1", message("c-9")).worker_source, undefined);
    // Not part of it: the channel itself (where the source message is), another thread, a DM, another task.
    assert.equal(routedTo(f.workers.deliverDelegated("agent-1", message("c-1"))), null);
    assert.equal(routedTo(f.workers.deliverDelegated("agent-1", inThread("o-1", "bbbb2222"))), null);
    assert.equal(routedTo(f.workers.deliverDelegated("agent-1", message("d-1", { channel_type: "dm", channel_name: "richard" }))), null);
    assert.equal(routedTo(f.workers.deliverDelegated("agent-1", inThread("t8-1", "8b000000", { task_conversation_number: 8 }))), null);
    // Another parent's same-named conversation is not this delegation.
    assert.equal(routedTo(f.workers.deliverDelegated("agent-2", inTask("t-3"))), null);

    await until(() => ["t-1", "t-2"].every((id) => f.workerInputs.join("\n").includes(id)), "the Worker's deliveries");
    const handed = f.workerInputs.slice(1).join("\n");
    assert.ok(!handed.includes("s-1"), "the source thread's message never reaches the Worker");
    const order = ["t-1", "t-2"].map((id) => handed.indexOf(id));
    assert.ok(order.every((at) => at >= 0), handed);
    assert.deepEqual([...order].sort((a, b) => a - b), order, "in arrival order");
  } finally {
    await f.cleanup();
  }
});

test("while a Worker runs, its idle parent's status line names it; it says plain Idle again once the Worker ends", async () => {
  const f = await fixture();
  try {
    const lastDetail = () => f.h.framesOf("agent:activity").filter((frame) => frame.agentId === "agent-1").at(-1)?.detail;
    assert.equal(lastDetail(), "Idle");
    await f.workers.startWorker({ parentAgentId: "agent-1", brief: "HOLD", object: task7 });
    await until(() => /^Idle · w1 working on #general:#7 since \d\d:\d\dZ$/.test(lastDetail() ?? ""), "the line naming w1");
    await f.workers.startWorker({ parentAgentId: "agent-1", brief: "HOLD", object: thread(3) });
    await until(() => lastDetail() === "Idle · 2 Workers working: #general:#7, #general:00000003", "the line naming both");
    await f.workers.stopWorker("agent-1", parseName("w1"));
    await f.workers.stopWorker("agent-1", parseName("w2"));
    await until(() => lastDetail() === "Idle", "plain Idle again");
  } finally {
    f.release();
    await f.cleanup();
  }
});

test("the idle task reminder's facts name the parent's Workers and what each holds, a starting one too", async () => {
  const f = await fixture();
  try {
    assert.deepEqual(f.h.host.idleNoticeFacts("agent-1")?.runningWorkers, []);
    const started = f.workers.startWorker({ parentAgentId: "agent-1", brief: "HOLD", object: task7 });
    // Starting: it holds the object already.
    await until(() => f.workers.listWorkers("agent-1")[0] !== undefined, "its record");
    assert.equal(f.workers.listWorkers("agent-1")[0]?.state, "starting");
    assert.deepEqual(f.h.host.idleNoticeFacts("agent-1")?.runningWorkers?.map(({ name, object }) => ({ name, object })), [{ name: "w1", object: "#general:#7" }]);
    await started;
    await until(() => f.workers.listWorkers("agent-1")[0]?.state === "running", "it runs");
    assert.deepEqual(f.h.host.idleNoticeFacts("agent-1")?.runningWorkers?.map(({ name, object }) => ({ name, object })), [{ name: "w1", object: "#general:#7" }]);
  } finally {
    f.release();
    await f.cleanup();
  }
});

test("one object is with one Worker: a second delegation is refused naming the holder, including through a task's source thread", async () => {
  const f = await fixture();
  try {
    assert.equal(await f.workers.startWorker({ parentAgentId: "agent-1", brief: "task", object: task7 }), "w1");
    // Its time is UTC and says so (since 09:40Z).
    assert.match((await refusal(f, task7)).message, /^#general:#7 is already with w1 \(since \d\d:\d\dZ, on grok \/ its default model\)\.\nNext: see what it is doing: raft worker list "#general:#7"; take it back first: raft worker stop "#general:#7"$/);
    const sourceThread = await refusal(f, { target: `#general:${SOURCE.slice(0, 8)}` });
    assert.equal(sourceThread.code, "object_delegated");
    assert.equal(sourceThread.message, `#general:${SOURCE.slice(0, 8)} is part of #general:#7, which is with w1.\nNext: tell w1: raft worker send "#general:#7"; or take it back: raft worker stop "#general:#7"`);
    // (Another task from the same source message is not refused: they share its thread, below.)

    // A delegated thread blocks a task whose source it is.
    assert.equal(await f.workers.startWorker({ parentAgentId: "agent-1", brief: "thread", object: { target: "#general:CCCC3333" } }), "w2");
    assert.match((await refusal(f, { target: "#general:#4", taskSourceMessageId: "cccc3333-0000-4000-8000-000000000003" })).message, /^#general:cccc3333 is already with w2 \(since \d\d:\d\dZ, on grok \/ its default model\)\./, "its source thread is the delegated thread itself");
    // Refusals start nothing and spend no name.
    assert.deepEqual(f.workers.listWorkers("agent-1").map((worker) => worker.name), ["w1", "w2"]);
    assert.equal(f.workerLaunches.length, 2);
    assert.equal(await f.workers.startWorker({ parentAgentId: "agent-1", brief: "dm thread", object: { target: "dm:@richard:dddd4444" } }), "w3");
  } finally {
    await f.cleanup();
  }
});

test("two tasks from one message can both be with Workers: each start names the others sharing its source thread, which stays the parent's", async () => {
  const f = await fixture();
  try {
    const parent = f.parentLaunch.token;
    const short = SOURCE.slice(0, 8);
    const first = await proxyCall(f, parent, "POST", "/internal/agent-api/worker/start", { target: "#general:#7", brief: "go", taskSourceMessageId: SOURCE });
    assert.equal(first.status, 200);
    assert.equal(first.json.sharesSourceWith, undefined, "nothing shared yet");
    await until(() => f.workerInputs.length >= 1, "w1's first input");
    const second = await proxyCall(f, parent, "POST", "/internal/agent-api/worker/start", { target: "#general:#9", brief: "go", taskSourceMessageId: SOURCE });
    assert.deepEqual([second.status, second.json.worker, second.json.sourceThread, second.json.sharesSourceWith], [200, "w2", `#general:${short}`, [{ worker: "w1", object: "#general:#7" }]]);
    // What the CLI prints from it.
    assert.equal(
      formatWorkerStarted("#general:#9", "w2", `#general:${short}`, null, second.json.sharesSourceWith as Array<{ worker: string; object: string }>),
      `#general:#9 is with w2 now. Its messages go to w2, not to you, until w2 ends or you stop it. #general:${short}, where it was asked, stays with you: its new messages come to you. w1 (#general:#7) may post there too, on a task from the same message.`,
    );
    // w2's frame says so (#22 part 7: its standing prompt names no conversation); w1 hears it from its parent's line.
    const frames = () => f.workerInputs.filter((input) => input.startsWith("You are working for"));
    await until(() => frames().length >= 2, "w2's frame");
    assert.ok(frames()[1]!.includes(` It is shared with w1 (#general:#7), on a task from the same message: read it before you post there.\n`), frames()[1]);
    assert.doesNotMatch(frames()[0]!, /It is shared with/);
    assert.doesNotMatch(f.workerLaunches[1]!.ctx.standingPrompt, /It is shared with|#general/);
    const note = `w2 now has #general:#9, a task from the same message, so it may post in your source thread #general:${short} too. Read it before you post there: raft message read --target "#general:${short}"`;
    await until(() => f.workerInputs.some((input) => input.includes(note)), "w1's note");

    // A third: its start names both, oldest first; both earlier Workers hear of it.
    const third = await proxyCall(f, parent, "POST", "/internal/agent-api/worker/start", { target: "#general:#10", brief: "go", taskSourceMessageId: SOURCE });
    assert.deepEqual(third.json.sharesSourceWith, [{ worker: "w1", object: "#general:#7" }, { worker: "w2", object: "#general:#9" }]);
    await until(() => frames().length >= 3, "w3's frame");
    assert.ok(frames()[2]!.includes(" It is shared with w1 (#general:#7) and w2 (#general:#9), on a task"));
    await until(() => f.workerInputs.filter((input) => input.includes("w3 now has #general:#10, a task from the same message, so it may post in your source thread")).length === 2, "w1's and w2's notes");

    // The thread stays the parent's; each task conversation stays its own Worker's.
    assert.equal(routedTo(f.workers.deliverDelegated("agent-1", inSource("s-1"))), null);
    assert.equal(routedTo(f.workers.deliverDelegated("agent-1", inThread("t9-1", "9b000000", { task_conversation_number: 9 }))), "w2");
    // Listed by the thread, every Worker sharing it.
    const listed = (await proxyCall(f, parent, "GET", `/internal/agent-api/worker/list?filter=${encodeURIComponent(`#general:${short}`)}`)).json.workers as Array<{ worker: string }>;
    assert.deepEqual(listed.map((row) => row.worker), ["w1", "w2", "w3"]);
    // A thread Worker never takes that thread as its object while a task asked there is with a Worker.
    assert.match((await refusal(f, { target: `#general:${short}` })).message, new RegExp(`^#general:${short} is part of #general:#7, which is with w1\\.`));
    // Still one Worker per task conversation.
    assert.match((await refusal(f, { target: "#general:#9", taskSourceMessageId: SOURCE })).message, /^#general:#9 is already with w2 /);
  } finally {
    f.release();
    await f.cleanup();
  }
});

test("a channel's or a DM's top level, a non-conversation, or a task without its source is never delegated", async () => {
  const f = await fixture();
  try {
    for (const target of ["#general", "dm:@richard"]) {
      const refused = await refusal(f, { target });
      assert.equal(refused.code, "object_not_delegable", target);
    }
    // The page's texts (v16), word for word.
    assert.equal((await refusal(f, { target: "#General" })).message, "#General is a channel. A Worker can hold a thread or a task conversation, not a whole channel or DM.\nNext: hand out one thread in it (raft worker start --target \"#General:<shortid>\"), or answer there yourself.");
    assert.equal((await refusal(f, { target: "dm:@richard~human" })).message, "dm:@richard is a DM. A Worker can hold a thread or a task conversation, not a whole channel or DM.\nNext: hand out one thread in it (raft worker start --target \"dm:@richard:<shortid>\"), or answer there yourself.");
    for (const target of ["@richard", "task #7", "#general msg=aaaa1111", "nonsense"]) {
      assert.equal((await refusal(f, { target })).detail.reason, "not_a_conversation", target);
    }
    assert.equal((await refusal(f, { target: "#general:#7" })).detail.reason, "task_source_unknown");
    assert.deepEqual(f.workerLaunches, []);
    // A task with no recorded source is its own conversation only.
    await f.workers.startWorker({ parentAgentId: "agent-1", brief: "go", object: { target: "#general:#7", taskSourceMessageId: null } });
    assert.equal(routedTo(f.workers.deliverDelegated("agent-1", inTask("t-1"))), "w1");
    assert.equal(routedTo(f.workers.deliverDelegated("agent-1", inSource("s-1"))), null);
  } finally {
    await f.cleanup();
  }
});

test("a Worker's end removes its routing and reports what it took but did not finish", async () => {
  const f = await fixture();
  try {
    await f.workers.startWorker({ parentAgentId: "agent-1", brief: "HOLD", object: task7 });
    // Its first turn stays open: both wait in its queue.
    assert.equal(routedTo(f.workers.deliverDelegated("agent-1", inTask("t-1"))), "w1");
    // Its source thread stays the parent's.
    assert.equal(routedTo(f.workers.deliverDelegated("agent-1", inSource("s-1"))), null);
    // A Server re-send of a queued one is not taken twice.
    assert.equal(routedTo(f.workers.deliverDelegated("agent-1", inTask("t-1"))), "w1");
    await f.workers.stopWorker("agent-1", parseName("w1"));
    assert.deepEqual(f.ended[0]!.unfinished.map((each) => each.message_id), ["t-1"]);
    assert.equal(f.ended[0]!.object.target, "#general:#7");
    // The next message of the object is the parent's again, and the object can be delegated again.
    assert.equal(routedTo(f.workers.deliverDelegated("agent-1", inTask("t-2"))), null);
    assert.equal(routedTo(f.workers.deliverDelegated("agent-1", inSource("s-2"))), null);
    assert.equal(await f.workers.startWorker({ parentAgentId: "agent-1", brief: "again", object: task7 }), "w2");
  } finally {
    f.release();
    await f.cleanup();
  }
});

test("delegations are on disk while their Workers run, and a daemon start ends every one", async () => {
  const f = await fixture();
  try {
    await f.workers.startWorker({ parentAgentId: "agent-1", brief: "go", object: task7 });
    const file = path.join(f.h.dataDir, ".agent-state", "agent-1", "delegations.json");
    const onDisk = JSON.parse(readFileSync(file, "utf8")).delegations as Array<{ since?: string }>;
    assert.ok(onDisk.every((row) => typeof row.since === "string" && !Number.isNaN(Date.parse(row.since))), "with when it was taken");
    assert.deepEqual(onDisk.map(({ since: _since, ...row }) => row), [
      { worker: "w1", object: { kind: "task", target: "#general:#7", sourceThread: `#general:${SOURCE.slice(0, 8)}` }, launchId: (onDisk[0] as { launchId?: string }).launchId },
    ]);
    assert.ok(isWorkerLaunchId(String((onDisk[0] as { launchId?: string }).launchId)), "with its Worker's launch id");
    // Its progress line is on disk too; a crash leaves it there.
    f.workers.parentInbox.setProgress("agent-1", { target: "worker:w1", worker: "w1", object: "#general:#7", text: "Drafting." });
    // The daemon restarts with the record a crash would leave.
    const events: string[] = [];
    const restarted = new WorkerHost({ ...f.deps, recordEvent: (name) => { events.push(name); } });
    await restarted.leftoversHandled;
    assert.equal(existsSync(file), false, "ended, not restored");
    assert.deepEqual(events.filter((name) => name.startsWith("daemon.worker.delegations")), ["daemon.worker.delegations_ended_at_start"]);
    assert.ok(events.includes("daemon.worker.leftover_removed"), "and the crashed Worker's directories go");
    assert.equal(routedTo(restarted.deliverDelegated("agent-1", inTask("t-1"))), null);
    assert.deepEqual(restarted.listWorkers("agent-1"), []);
    assert.equal(restarted.parentInbox.progressOf("agent-1", "worker:w1"), null, "its progress line ended with it");
  } finally {
    await f.cleanup();
  }
});

const named = (f: Fixture, name: string) => f.h.events.filter((event) => event.name === name);

// ── Follow-ups (Tenny) ──

test("a parent's crash and restart takes its Workers back as parent_restarted; a person's stop stops them", async () => {
  const f = await fixture();
  try {
    await f.workers.startWorker({ parentAgentId: "agent-1", brief: "one", object: thread(1) });
    await f.workers.startWorker({ parentAgentId: "agent-1", brief: "two", object: thread(2) });
    f.h.host.deliverMessage("agent-1", message("m-crash", { content: "CRASH" }));
    await until(() => f.ended.length === 2, "both Workers' ends");
    assert.deepEqual(f.ended.map((end) => [end.name, end.reason]).sort(), [["w1", "parent_restarted"], ["w2", "parent_restarted"]]);
    assert.deepEqual(f.workers.listWorkers("agent-1"), []);
  } finally {
    await f.cleanup();
  }
});

test("a parent with a live Worker is not idle: its warm recycle waits until the last Worker ends", async () => {
  const f = await fixture({
    parentConfig: {
      sessionId: "sess-warm",
      wakeRecycleWarm: true,
      wakeRecycleOar: true,
      envVars: { RAFT_WAKE_RECYCLE_WARM_MIN_CONTEXT_TOKENS: "50", RAFT_WAKE_RECYCLE_WARM_MIN_WINDOW_TOKENS: "100000", RAFT_WAKE_RECYCLE_WARM_QUIET_MS: "50" },
    },
  });
  try {
    // Started after the parent's first turn end marked it: the mark's quiet stop finds a Worker and is called off.
    await f.workers.startWorker({ parentAgentId: "agent-1", brief: "one", object: thread(1) });
    // Another turn end with the Worker live: no mark, no stop.
    const marksBefore = named(f, "daemon.agent.wake_recycle.warm_marked").length;
    f.h.host.deliverMessage("agent-1", message("m-2"));
    await until(() => f.h.inputs.some((input) => input.includes("m-2")) && f.h.sessions[0]!.status().value.kind === "idle", "the parent's second turn end");
    await new Promise((resolve) => setTimeout(resolve, 150));
    assert.equal(named(f, "daemon.agent.wake_recycle.warm_marked").length, marksBefore, "no mark while a Worker lives");
    assert.deepEqual(named(f, "daemon.agent.wake_recycle.warm_stopped"), []);
    assert.equal(f.h.host.owns("agent-1"), true);
    assert.equal(f.workers.listWorkers("agent-1").length, 1, "the Worker runs on");

    // Its last Worker ends: the recycle is decided again, and goes ahead.
    await f.workers.stopWorker("agent-1", parseWorkerName("w1")!);
    await until(() => named(f, "daemon.agent.wake_recycle.warm_stopped").length > 0, "the postponed recycle");
    assert.equal(f.h.host.owns("agent-1"), false);
    assert.deepEqual(f.ended.map((end) => end.reason), ["stopped"], "the recycle took no Worker back");
  } finally {
    await f.cleanup();
  }
});

// A config change restarts the parent's session, which takes its Workers back:
// it waits for them (not for background tasks), up to its cap.
test("a config change waits for the parent's running Worker: no restart while it runs, the restart once it ends", async () => {
  const f = await fixture({ hostDeps: { featuresSweepMs: 20 } });
  try {
    await f.workers.startWorker({ parentAgentId: "agent-1", brief: "HOLD", object: thread(1) });
    await until(() => f.workerInputs.some((input) => input.includes("HOLD")), "the Worker's turn running");
    f.h.host.applyConfig("agent-1", makeConfig({ serverUrl: f.server.url, workerV1: true, model: "grok-other" }), 2);
    await new Promise((resolve) => setTimeout(resolve, 150));
    assert.deepEqual(named(f, "daemon.agent.spec_restart_stop"), [], "no restart while the Worker runs");
    assert.equal(f.h.host.owns("agent-1"), true);
    assert.equal(f.workers.listWorkers("agent-1").length, 1, "the Worker runs on");
    assert.equal(f.ended.length, 0, "no Worker ended");
    assert.deepEqual(named(f, "daemon.agent.spec_restart_workers_cap"), []);

    // Its last Worker ends: the restart is decided again, and goes ahead.
    await f.workers.stopWorker("agent-1", parseWorkerName("w1")!);
    await until(() => named(f, "daemon.agent.spec_restart_stop").length > 0, "the postponed restart");
    assert.equal(named(f, "daemon.agent.spec_restart_stop")[0]!.attrs.drift, "model");
    assert.equal(f.h.host.owns("agent-1"), false);
    assert.deepEqual(f.ended.map((end) => end.reason), ["stopped"], "the restart took no Worker back");
    assert.deepEqual(named(f, "daemon.agent.spec_restart_workers_cap"), []);
  } finally {
    f.release();
    await f.cleanup();
  }
});

test("a config change held by a running Worker past its cap restarts the parent anyway, taking the Worker back as parent_restarted", async () => {
  const f = await fixture({ hostDeps: { featuresSweepMs: 20, specRestartWorkersCapMs: 200 } });
  try {
    await f.workers.startWorker({ parentAgentId: "agent-1", brief: "HOLD", object: thread(1) });
    await until(() => f.workerInputs.some((input) => input.includes("HOLD")), "the Worker's turn running");
    const pushedAt = Date.now();
    f.h.host.applyConfig("agent-1", makeConfig({ serverUrl: f.server.url, workerV1: true, model: "grok-other" }), 2);
    await until(() => named(f, "daemon.agent.spec_restart_stop").length > 0, "the restart at the cap");
    assert.ok(Date.now() - pushedAt >= 200, "not before the cap");
    const [cap] = named(f, "daemon.agent.spec_restart_workers_cap");
    assert.ok(cap, "the cap is traced");
    assert.equal(cap.attrs.workers, 1);
    assert.equal(cap.attrs.drift, "model");
    assert.ok(Number(cap.attrs.waited_ms) >= 200);
    await until(() => f.ended.length === 1, "the Worker's end");
    assert.deepEqual(f.ended.map((end) => [end.name, end.reason]), [["w1", "parent_restarted"]]);
    assert.equal(f.h.host.owns("agent-1"), false);
  } finally {
    f.release();
    await f.cleanup();
  }
});

test("a parent on the legacy host is refused with its next step", async () => {
  const f = await fixture({ onLegacyHost: true });
  try {
    await assert.rejects(
      f.workers.startWorker({ parentAgentId: "agent-on-legacy", brief: "go", object: thread(1) }),
      (error: unknown) => error instanceof WorkerStartRefused
        && error.code === "parent_on_legacy_host"
        && error.message === "Workers are not available to you: you run on an older runtime host.\nNext: handle #general:00000001 yourself.",
    );
  } finally {
    await f.cleanup();
  }
});

test("a refused raft worker start is recorded with its code (daemon.worker.start_refused)", async () => {
  const f = await fixture({ onLegacyHost: true });
  const events: Array<{ name: string; attrs: Record<string, unknown> }> = [];
  const workers = new WorkerHost({ ...f.deps, recordEvent: (name, attrs) => { events.push({ name, attrs }); } });
  try {
    const answer = await handleWorkerApiRequest(workers, { owner: "agent-on-legacy", agentId: "agent-on-legacy", method: "POST", verb: "start", query: new URLSearchParams(), body: { target: "#general:00000001", brief: "go" } });
    assert.equal(answer.status, 403);
    assert.deepEqual(events.filter((event) => event.name === "daemon.worker.start_refused").map((event) => event.attrs), [{ agentId: "agent-on-legacy", code: "parent_on_legacy_host", object_kind: "thread" }]);
  } finally {
    await workers.stopAll();
    await f.cleanup();
  }
});

test("a Worker's runtime is in the orphan sweep under its own key, and its directories go with it", async () => {
  const f = await fixture();
  try {
    await f.workers.startWorker({ parentAgentId: "agent-1", brief: "one", object: thread(1) });
    const [launch] = f.workerLaunches;
    assert.ok(launch);
    assert.deepEqual(f.runtimeProcesses, [`opened:agent-1#worker:w1:${launch.ctx.launchId}`]);
    const stateDir = path.join(f.h.dataDir, ".agent-state", "agent-1", "workers", "w1");
    // Under the Raft home, keyed by the Worker key (never the parent's): its stable entry and proxy token file.
    const stableEntry = path.join(f.h.dataDir, "cli-transport", "agent-1_worker_w1", "current", "raft");
    const tokenFile = /SLOCK_AGENT_PROXY_TOKEN_FILE='([^']+)'/.exec(readFileSync(path.join(launch.slockDir, "raft"), "utf8"))![1]!;
    assert.ok(tokenFile.startsWith(path.join(f.h.dataDir, "agent-proxy-tokens", "agent-1_worker_w1") + path.sep), tokenFile);
    assert.ok(existsSync(launch.ctx.workingDirectory) && existsSync(stateDir) && existsSync(stableEntry) && existsSync(tokenFile));
    await f.workers.stopWorker("agent-1", parseWorkerName("w1")!);
    assert.deepEqual(f.runtimeProcesses.slice(1), ["closed:agent-1#worker:w1"]);
    assert.equal(existsSync(launch.ctx.workingDirectory), false, "its working dir is gone");
    assert.equal(existsSync(stateDir), false, "its state dir (CLI ledger) is gone");
    assert.equal(existsSync(path.dirname(launch.slockDir)), false, "its cli-transport/<key> (stable entry included) is gone");
    assert.equal(existsSync(stableEntry), false, "its stable entry is gone");
    assert.equal(existsSync(tokenFile), false, "its proxy token file is gone");
    assert.equal(existsSync(path.join(f.h.dataDir, "agent-proxy-tokens", "agent-1_worker_w1")), false, "its proxy tokens are gone");
    assert.ok(existsSync(f.parentLaunch.slockDir), "the parent's transport stays");
    // So does an exited one's, and a taken-back one's.
    await f.workers.startWorker({ parentAgentId: "agent-1", brief: "EXIT 3", object: thread(2) });
    await until(() => f.ended.length === 2, "the exit");
    assert.equal(existsSync(f.workerLaunches[1]!.ctx.workingDirectory), false);
    await f.workers.startWorker({ parentAgentId: "agent-1", brief: "three", object: thread(3) });
    f.h.host.deliverMessage("agent-1", message("m-crash", { content: "CRASH" }));
    await until(() => f.ended.length === 3, "the take-back");
    assert.equal(existsSync(f.workerLaunches[2]!.ctx.workingDirectory), false);
    assert.equal(existsSync(path.join(f.h.dataDir, ".agent-state", "agent-1", "workers", "w3")), false);
  } finally {
    await f.cleanup();
  }
});

test("a daemon start removes what a crashed daemon's Workers left, and never a parent's own workers/<name>", async () => {
  const f = await fixture();
  try {
    await f.workers.startWorker({ parentAgentId: "agent-1", brief: "one", object: thread(1) });
    const crashed = f.workerLaunches[0]!.ctx.workingDirectory;
    const crashedTransport = path.dirname(f.workerLaunches[0]!.slockDir);
    const crashedTokens = path.join(f.h.dataDir, "agent-proxy-tokens", "agent-1_worker_w1");
    assert.ok(existsSync(crashedTransport) && existsSync(crashedTokens));
    // The parent's own folder of the next name, made by the parent: not a Worker's.
    const own = path.join(f.h.dataDir, "agent-1", "workers", "w2");
    mkdirSync(own, { recursive: true });
    // The daemon "crashes": no stop; the next one starts on the same data dir.
    const events: string[] = [];
    const restarted = new WorkerHost({ ...f.deps, recordEvent: (name, attrs) => { events.push(`${name}:${attrs.worker}`); } });
    await restarted.leftoversHandled;
    assert.equal(existsSync(crashed), false);
    assert.equal(existsSync(crashedTransport), false);
    assert.equal(existsSync(crashedTokens), false);
    assert.equal(existsSync(path.join(f.h.dataDir, ".agent-state", "agent-1", "workers", "w1")), false);
    assert.deepEqual(events.filter((event) => event.startsWith("daemon.worker.leftover_removed")), ["daemon.worker.leftover_removed:w1"]);
    assert.ok(existsSync(own), "a parent's own folder is left alone");
    // Nor is it ever taken as a Worker's: that start fails, and the folder stays.
    await assert.rejects(restarted.startWorker({ parentAgentId: "agent-1", brief: "two", object: thread(2) }), /EEXIST/);
    assert.ok(existsSync(own));
    assert.equal(await restarted.startWorker({ parentAgentId: "agent-1", brief: "three", object: thread(3) }), "w3");
    await restarted.stopAll();
  } finally {
    await f.cleanup();
  }
});

test("a `workers` the parent replaced with a link out of its workspace is refused before anything is made through it", async () => {
  const f = await fixture();
  try {
    const outside = path.join(f.h.dataDir, "outside");
    mkdirSync(outside);
    symlinkSync(outside, path.join(f.h.dataDir, "agent-1", "workers"));
    await assert.rejects(f.workers.startWorker({ parentAgentId: "agent-1", brief: "go", object: thread(1) }), /is not a directory \(a link is never followed\)/);
    assert.deepEqual(readdirSync(outside), [], "nothing created through the link");
    assert.equal(existsSync(path.join(f.h.dataDir, ".agent-state", "agent-1", "workers", "w1")), false, "and no record left");
    assert.deepEqual(f.workerLaunches, []);
  } finally {
    await f.cleanup();
  }
});

test("the name counter refuses a record it cannot read instead of guessing", async () => {
  const f = await fixture();
  try {
    writeFileSync(path.join(f.h.dataDir, ".agent-state", "agent-1", "worker-names.json"), "{not json");
    await assert.rejects(f.workers.startWorker({ parentAgentId: "agent-1", brief: "go", object: thread(1) }));
    assert.deepEqual(f.workerLaunches, []);
  } finally {
    await f.cleanup();
  }
});

test("a Worker's end traces its parent's release reason", async () => {
  const events: Array<Record<string, unknown>> = [];
  const f = await fixture();
  try {
    const workers = new WorkerHost({ ...f.deps, recordEvent: (name, attrs) => { if (name === "daemon.worker.ended") events.push(attrs); } });
    await workers.startWorker({ parentAgentId: "agent-1", brief: "go", object: thread(1) });
    workers.parentReleased("agent-1", { reason: "runtime_exited", cause: "restarted" });
    await until(() => events.length === 1, "the end");
    assert.deepEqual([events[0]!.reason, events[0]!.parent_release_reason], ["parent_restarted", "runtime_exited"]);
  } finally {
    await f.cleanup();
  }
});

test("a take-back on the parent's crash reports what the Worker had not finished and gives the conversation back to the parent", async () => {
  const f = await fixture();
  try {
    await f.workers.startWorker({ parentAgentId: "agent-1", brief: "HOLD", object: task7 });
    assert.equal(routedTo(f.workers.deliverDelegated("agent-1", inTask("t-1"))), "w1");
    f.h.host.deliverMessage("agent-1", message("m-crash", { content: "CRASH" }));
    await until(() => f.ended.length === 1, "the take-back");
    assert.equal(f.ended[0]!.reason, "parent_restarted");
    assert.deepEqual(f.ended[0]!.unfinished.map((each) => each.message_id), ["t-1"]);
    assert.equal(routedTo(f.workers.deliverDelegated("agent-1", inTask("t-2"))), null, "the parent's again");
  } finally {
    f.release();
    await f.cleanup();
  }
});

// ── The Worker's own ledger (behind its proxy registration's inbox coordinator) ──

test("a Worker's CLI reads its own queue and books it to its own ledger; its parent's reads and sends see none of it", async () => {
  const f = await fixture();
  try {
    // Its first turn stays open: the deliveries wait in its queue.
    await f.workers.startWorker({ parentAgentId: "agent-1", brief: "HOLD", object: task7 });
    const workerToken = f.workerLaunches[0]!.token;
    f.workers.deliverDelegated("agent-1", { ...inTask("t-1"), seq: 501 });
    f.workers.deliverDelegated("agent-1", { ...inTask("s-1"), seq: 502 });

    // The Worker's `raft message check`: its own queue, answered locally.
    const events = await proxyCall(f, workerToken, "GET", "/internal/agent-api/events");
    assert.equal(events.status, 200);
    const served = JSON.stringify(events.json);
    assert.ok(served.includes("t-1") && served.includes("s-1"), served);
    assert.ok(!f.server.requests.some((request) => request.path.startsWith("/internal/agent-api/events")), "not forwarded while it has local messages");

    // Read through its CLI: never handed to its session again, and not "unfinished".
    f.release();
    await new Promise((resolve) => setTimeout(resolve, 100));
    assert.ok(!f.workerInputs.slice(1).join("\n").includes("t-1"), "read messages are not handed over again");
    // The parent's own check never sees them: its registration has no such queue, the read goes to the Server.
    await proxyCall(f, f.parentLaunch.token, "GET", "/internal/agent-api/events");
    assert.ok(f.server.requests.some((request) => request.path.startsWith("/internal/agent-api/events") && request.launchId === "launch-1"));

    // A message handed to the Worker's session rides its sends as seen; never its parent's.
    f.workers.deliverDelegated("agent-1", { ...inTask("t-2"), seq: 600 });
    await until(() => f.workerInputs.join("\n").includes("t-2"), "t-2 handed to the Worker");
    const workerSend = await proxyCall(f, workerToken, "POST", "/internal/agent-api/send", { target: "#general:#7", content: "done" });
    assert.equal(workerSend.status, 200, JSON.stringify(workerSend.json));
    const forwarded = f.server.requests.filter((request) => request.path.startsWith("/internal/agent-api/send"));
    // t-1, s-1 (501, 502) its CLI read, t-2 (600) its session was handed: all in its own ledger.
    assert.deepEqual((JSON.parse(forwarded.at(-1)!.body) as { seenExactSeqs?: number[] }).seenExactSeqs, [501, 502, 600]);
    // The parent cannot write there at all (phase 1c); where it may, its sends carry nothing the Worker was shown.
    const refused = await proxyCall(f, f.parentLaunch.token, "POST", "/internal/agent-api/send", { target: "#general:#7", content: "parent" });
    assert.equal(refused.status, 403);
    await proxyCall(f, f.parentLaunch.token, "POST", "/internal/agent-api/send", { target: "#general", content: "parent" });
    const parentSend = f.server.requests.filter((request) => request.path.startsWith("/internal/agent-api/send")).at(-1)!;
    assert.equal(parentSend.launchId, "launch-1");
    assert.equal((JSON.parse(parentSend.body) as { target?: string }).target, "#general");
    assert.equal((JSON.parse(parentSend.body) as { seenExactSeqs?: number[] }).seenExactSeqs, undefined, "the parent was never shown it");
  } finally {
    f.release();
    await f.cleanup();
  }
});

// ── 1b review ──

test("a DM target's ~agent / ~human kind and any case match the delivery's target", async () => {
  assert.deepEqual(parseDelegationObject({ target: "dm:@Richard~human:ABCD1234" }), { ok: true, object: { kind: "thread", target: "dm:@richard:abcd1234", name: "dm:@Richard:abcd1234" } }, "keyed without case or kind; the peer's name as given");
  assert.deepEqual(parseDelegationObject({ target: "dm:@richard~agent:#3", taskSourceMessageId: "EEEE5555-0000-4000-8000-000000000005" }), {
    ok: true,
    object: { kind: "task", target: "dm:@richard:#3", sourceThread: "dm:@richard:eeee5555" },
  });
  const f = await fixture();
  try {
    await f.workers.startWorker({ parentAgentId: "agent-1", brief: "dm", object: { target: "dm:@richard~human:ABCD1234" } });
    const dmReply = message("dm-1", { channel_type: "thread", channel_name: "thread-abcd1234", parent_channel_name: "richard", parent_channel_type: "dm" });
    assert.equal(routedTo(f.workers.deliverDelegated("agent-1", dmReply)), "w1");
    // Upper-case thread id and channel name on the delegation, lower-case in the delivery; and the reverse.
    await f.workers.startWorker({ parentAgentId: "agent-1", brief: "thread", object: { target: "#General:AAAA2222" } });
    assert.equal(routedTo(f.workers.deliverDelegated("agent-1", inThread("g-1", "aaaa2222"))), "w2");
    assert.equal(routedTo(f.workers.deliverDelegated("agent-1", inThread("g-2", "AAAA2222", { parent_channel_name: "GENERAL" }))), "w2");
    // One conversation whatever the spelling: a second delegation of it is refused, naming it as its holder was given it.
    assert.match((await refusal(f, { target: "#general:aaaa2222" })).message, /^#General:aaaa2222 is already with w2 \(since \d\d:\d\dZ, on grok \/ its default model\)\./);
  } finally {
    await f.cleanup();
  }
});

test("a delegation whose Worker is gone is ended on the spot and its delivery held back (not acked); the next one is the parent's", async () => {
  const f = await fixture();
  try {
    await f.workers.startWorker({ parentAgentId: "agent-1", brief: "go", object: task7 });
    (f.workers as unknown as { workers: Map<string, unknown> }).workers.clear();
    let acked = 0;
    assert.equal(routedTo(f.workers.deliverDelegated("agent-1", inTask("t-1"), { onMentionAck: () => { acked += 1; } })), "held_back:worker_missing");
    assert.equal(acked, 0);
    assert.equal(f.workers.isDelegated("agent-1", inTask("t-1")), false);
    assert.equal(routedTo(f.workers.deliverDelegated("agent-1", inTask("t-1"))), null, "the Server's re-send is the parent's");
  } finally {
    await f.cleanup();
  }
});

test("nothing is handed to a Worker before it took its brief: deliveries meanwhile are held back for the Server to send again", async () => {
  const f = await fixture();
  let open!: () => void;
  const gate = new Promise<void>((resolve) => { open = resolve; });
  const workers = new WorkerHost({ ...f.deps, openSession: async (launch) => { await gate; return f.deps.openSession!(launch); } });
  try {
    const started = workers.startWorker({ parentAgentId: "agent-1", brief: "go", object: task7 });
    await until(() => workers.listWorkers("agent-1").length === 1, "the starting Worker");
    assert.equal(routedTo(workers.deliverDelegated("agent-1", inTask("t-1"))), "held_back:worker_starting");
    open();
    assert.equal(await started, "w1");
    assert.equal(routedTo(workers.deliverDelegated("agent-1", inTask("t-1"))), "w1", "the re-send, once it runs");
  } finally {
    await workers.stopAll();
    await f.cleanup();
  }
});

test("a Worker that does not start fails its caller with the two lines to print, ends as start_failed, and hands out nothing", async () => {
  const f = await fixture();
  const ended: WorkerEnded[] = [];
  const workers = new WorkerHost({
    ...f.deps,
    onWorkerEnded: (end) => { ended.push(end); },
    openSession: async () => { throw new Error("grok could not start: no such model\nstack line"); },
  });
  try {
    const framesBefore = f.h.frames.length;
    const failed = await workers.startWorker({ parentAgentId: "agent-1", brief: "go", object: { target: "#eng:#7", taskSourceMessageId: SOURCE } }).then(
      () => assert.fail("the start must fail"),
      (error: unknown) => error,
    );
    assert.ok(failed instanceof WorkerStartFailed);
    assert.equal(failed.message, "The Worker for #eng:#7 did not start (grok could not start: no such model). Nothing was handed out.\n"
      + "Next: handle #eng:#7 yourself, or try again: raft worker start --target \"#eng:#7\"");
    assert.deepEqual(ended.map((end) => [end.reason, end.unfinished.length, end.redelivered.length]), [["start_failed", 0, 0]]);
    assert.equal(workers.isDelegated("agent-1", inThread("e-1", "7a5c0000", { parent_channel_name: "eng", task_conversation_number: 7 })), false, "its delegation is gone");
    assert.equal(f.h.frames.length, framesBefore, "nothing reported for the parent: no inbox item");
  } finally {
    await workers.stopAll();
    await f.cleanup();
  }
});

// ── Phase 2a: hand-back, end items, the travelling note ──

test("the Workers snapshot leaves out a row that does not fit its wire schema, with a trace; the other rows go", async () => {
  const f = await fixture();
  const events: Array<{ name: string; attrs: Record<string, unknown>; status?: string }> = [];
  const workers = new WorkerHost({ ...f.deps, recordEvent: (name, attrs, status) => { events.push({ name, attrs, status }); } });
  try {
    await workers.startWorker({ parentAgentId: "agent-1", brief: "HOLD", object: task7 });
    await workers.startWorker({ parentAgentId: "agent-1", brief: "HOLD", object: thread(3) });
    assert.deepEqual(workers.snapshotRows(false, true).map((row) => row.worker), ["w1", "w2"]);
    // w2's object no longer reads as one (a space): its row would fail the server's strict parse of the whole snapshot.
    const hosted = (workers as unknown as { workers: Map<string, { info: { name: string; object: { target: string } } }> }).workers;
    [...hosted.values()].find((each) => each.info.name === "w2")!.info.object.target = "#general:not one";
    events.length = 0;
    const rows = workers.snapshotRows(false, true);
    assert.deepEqual(rows.map((row) => row.worker), ["w1"]);
    assert.ok(workersSnapshotSchema.safeParse({ protocolVersion: WORKERS_SNAPSHOT_PROTOCOL_VERSION, reportedAt: new Date().toISOString(), workers: rows }).success);
    const dropped = events.filter((event) => event.name === "daemon.worker.snapshot_row_dropped");
    assert.deepEqual(dropped.map((event) => [event.attrs.worker, event.attrs.fields, event.status]), [["w2", "object", "error"]]);
  } finally {
    f.release();
    await workers.stopAll();
    await f.cleanup();
  }
});

test("the Workers panel's rows: one per live Worker with its runtime, model, rule and latest progress line (one line); privacy mode leaves the text out; each change is signalled; a Stop of an unknown or ended Worker is not_found", async () => {
  const f = await fixture();
  let changes = 0;
  const workers = new WorkerHost({ ...f.deps, onWorkersChanged: () => { changes += 1; } });
  try {
    await workers.startWorker({ parentAgentId: "agent-1", brief: "HOLD", object: task7, rule: "task conversations\n always go out", taskTitle: "Plan the DB migration" });
    assert.ok(changes >= 2, "its start and its first input taken");
    workers.report(workers.listWorkers("agent-1")[0]!.key, "progress", `@bob moved the window\nto Sunday; ${"x".repeat(300)}`);
    assert.ok(changes >= 3, "the progress line");
    const [row] = workers.snapshotRows(false);
    const { since, progress, ...rest } = row!;
    assert.deepEqual(rest, {
      agentId: "agent-1", worker: "w1", object: "#general:#7", objectKind: "task", runtime: f.parentLaunch.ctx.config.runtime,
      ...(workerModelOf(f.parentLaunch.ctx.config.model) ? { model: workerModelOf(f.parentLaunch.ctx.config.model) } : {}),
      taskTitle: "Plan the DB migration", rule: "task conversations always go out", state: "running",
    });
    assert.ok(!Number.isNaN(Date.parse(since)));
    assert.equal(progress!.text.length, 200);
    assert.ok(progress!.text.startsWith("@bob moved the window to Sunday; ") && progress!.text.endsWith("…"));
    // Privacy mode: no rule, progress line or task title.
    assert.deepEqual(Object.keys(workers.snapshotRows(true)[0]!).sort(), ["agentId", "object", "objectKind", "runtime", "since", "state", "worker", ...(workerModelOf(f.parentLaunch.ctx.config.model) ? ["model"] : [])].sort());
    assert.equal(workers.hasLiveWorkers(), true);
    assert.equal(await workers.stopByPerson("agent-1", "w9", "alice"), "not_found");
    assert.equal(await workers.stopByPerson("agent-1", "w1", "alice"), "stopped");
    assert.equal(await workers.stopByPerson("agent-1", "w1", "alice"), "not_found", "idempotent");
    assert.deepEqual(workers.snapshotRows(false), []);
    assert.equal(workers.hasLiveWorkers(), false);
    // Its end item names who stopped it, and its row says so.
    assert.deepEqual(workers.parentInbox.rows("agent-1"), [{ target: "worker:w1", unread: 1, object: "#general:#7", summary: "ended: @alice stopped it in Raft" }]);
    const item = workers.parentInbox.read("agent-1", "worker:w1")!.items[0]!;
    assert.equal(item.head, "w1 (#general:#7) ended: @alice stopped it in Raft.");
    assert.match(item.tail!, /^It made no output in its last turn\.\n#general:#7 is back with you[:;] .+\nDo not hand #general:#7 to a new Worker unless @alice asks you to\.$/);
  } finally {
    f.release();
    await workers.stopAll();
    await f.cleanup();
  }
});

/** One microtask after its brief is taken: past the launch's last check, before the start goes on (it fails without the fix). */
const STOP_AFTER_TICKS = 1;

test("a Worker stopped while it starts never flips back to running: no change is signalled after its end", async () => {
  const f = await fixture();
  const order: string[] = [];
  let workers!: WorkerHost;
  let stopNow = false;
  workers = new WorkerHost({
    ...f.deps,
    onWorkersChanged: () => { order.push("changed"); },
    onDelegationEnded: () => { order.push("delegation-ended"); },
    // Its brief is taken; a few microtasks later (after the launch's last check, before the start goes on) someone stops it.
    openSession: (launch) => {
      const session = f.deps.openSession!(launch);
      return Promise.resolve(session).then((opened) => {
        const prompt = opened.prompt.bind(opened);
        opened.prompt = (async (...args: Parameters<typeof prompt>) => {
          const outcome = await prompt(...args);
          if (stopNow) {
            let chain = Promise.resolve();
            for (let tick = 0; tick < STOP_AFTER_TICKS; tick += 1) chain = chain.then(() => undefined);
            void chain.then(() => workers.stopWorker("agent-1", parseName("w1")));
          }
          return outcome;
        }) as typeof opened.prompt;
        return opened;
      });
    },
  });
  try {
    stopNow = true;
    await workers.startWorker({ parentAgentId: "agent-1", brief: "HOLD", object: task7 }).catch(() => null);
    await until(() => order.includes("delegation-ended"), "its end");
    await new Promise((resolve) => setTimeout(resolve, 20));
    assert.deepEqual(order.slice(order.indexOf("delegation-ended")), ["delegation-ended", "changed"], order.join(","));
    assert.deepEqual(workers.snapshotRows(false), []);
  } finally {
    f.release();
    await workers.stopAll();
    await f.cleanup();
  }
});

// ── A person's message whose turn ended without an answer ──

test("a Cursor Worker's first input carries the worker standing prompt ahead of its brief; native runtimes do not duplicate it", async () => {
  const f = await fixture();
  const cursorInputs: string[] = [];
  const cursorLaunches: Prepared[] = [];
  const cursorRuntime = scriptedRuntime({ turn: (turn) => { cursorInputs.push(turn.input); turn.say("ok"); } });
  const cursorWorkers = new WorkerHost({
    ...f.deps,
    prepareLaunch: async (ctx) => {
      const transport = await prepareCliTransport(ctx, {}, "linux");
      const tokenFile = /SLOCK_AGENT_PROXY_TOKEN_FILE='([^']+)'/.exec(readFileSync(path.join(transport.slockDir, "raft"), "utf8"))?.[1];
      assert.ok(tokenFile && transport.agentCredentialProxyUrl);
      cursorLaunches.push({ ctx, slockDir: transport.slockDir, token: readFileSync(tokenFile, "utf8"), proxyUrl: transport.agentCredentialProxyUrl, env: transport.spawnEnv });
      return cursorOarLaunch(ctx, { env: { HOME: "/home/me", PATH: "/usr/bin", SHELL: "/bin/sh" } });
    },
    openSession: async (launch) => cursorRuntime.session(launch.installation, launch.options),
  });
  try {
    // Native runtime (grok): standingPrompt rides options.systemPrompt, not the first input.
    await f.workers.startWorker({ parentAgentId: "agent-1", brief: "native-brief", object: task7 });
    await until(() => f.workerInputs.length === 1, "native first input");
    assert.equal(f.workerInputs[0]!.includes(f.workerLaunches[0]!.ctx.standingPrompt), false);
    assert.ok(f.workerInputs[0]!.includes("native-brief"));

    // Cursor runtime: OAR refuses systemPrompt/appendSystemPrompt, so standingPrompt is prepended ahead of the brief.
    await cursorWorkers.startWorker({ parentAgentId: "agent-1", brief: "cursor-brief", object: thread(1) });
    await until(() => cursorInputs.length === 1, "cursor first input");
    const standing = cursorLaunches[0]!.ctx.standingPrompt;
    assert.ok(standing.startsWith("You are a Worker of @oar-agent in Raft"));
    assert.ok(cursorInputs[0]!.startsWith(`${standing}\n\n`), "standing prompt goes ahead of the Worker frame and brief");
    assert.ok(cursorInputs[0]!.includes("cursor-brief"));
  } finally {
    await cursorWorkers.stopAll();
    f.release();
    await f.cleanup();
  }
});

// ── raft worker follow: an app item's notices go to the Worker that follows it ──

test("raft worker follow: the item's notices go to that Worker (reported delivered), it may read them, the parent's inbox shows 'with w1', and they are the parent's again once it ends", async () => {
  const f = await fixture();
  const reported: Array<{ agentId: string; ids: readonly string[] }> = [];
  f.deps.reportThirdPartyEventsDelivered = (agentId, ids) => { reported.push({ agentId, ids }); };
  try {
    await f.workers.startWorker({ parentAgentId: "agent-1", brief: "HOLD", object: thread(1) });
    await f.workers.startWorker({ parentAgentId: "agent-1", brief: "go", object: thread(2) });
    await until(() => f.workers.listWorkers("agent-1").every((info) => info.state === "running"), "both run");
    const w1 = worker(f, 0);
    const w2 = worker(f, 1);

    // Before it follows anything, Stamp's notice is the parent's.
    assert.equal(routedTo(f.workers.deliverDelegated("agent-1", appNotice("eeeeeeee-0000-4000-8000-000000000001"))), null);

    const followed = await proxyCall(f, w1, "POST", "/internal/agent-api/worker/follow", { target: STAMP_ITEM });
    assert.deepEqual([followed.status, followed.json], [200, { target: STAMP_ITEM, object: "#general:00000001", already: false }]);
    assert.deepEqual((await proxyCall(f, w1, "POST", "/internal/agent-api/worker/follow", { target: ` ${STAMP_ITEM} ` })).json, { target: STAMP_ITEM, object: "#general:00000001", already: true });
    // Refusals: another Worker of the parent holds it; not one app item; the parent itself.
    const held = await proxyCall(f, w2, "POST", "/internal/agent-api/worker/follow", { target: STAMP_ITEM });
    assert.deepEqual([held.status, held.json.error], [409, `${STAMP_ITEM} is followed by w1 (#general:00000001): its notices go there.\nNext: if you need them, tell @oar-agent: raft worker report --kind needs_parent.`]);
    const catchAll = await proxyCall(f, w1, "POST", "/internal/agent-api/worker/follow", { target: "app:stamp" });
    assert.deepEqual([catchAll.status, catchAll.json.error], [400, `"app:stamp" is not an app item. Follow one item of an app, app:<app>/<ref>, as your inbox lists it.\nNext: raft worker follow "app:<app>/<ref>" (e.g. app:stamp/github/<owner>/<repo>#<number>)`]);
    const missing = await proxyCall(f, w1, "POST", "/internal/agent-api/worker/follow", {});
    assert.deepEqual([missing.status, missing.json.error], [400, `Name the app item to follow, as your inbox lists it.\nNext: raft worker follow "app:<app>/<ref>" (e.g. app:stamp/github/<owner>/<repo>#<number>)`]);
    const byParent = await proxyCall(f, f.parentLaunch.token, "POST", "/internal/agent-api/worker/follow", { target: STAMP_ITEM });
    assert.deepEqual([byParent.status, byParent.json.error], [403, "raft worker follow is for a Worker, not for you: an app item's notices come to you unless one of your Workers follows it.\nNext: to see them, raft inbox check."]);
    // `raft worker list` says what each follows.
    const listed = await proxyCall(f, f.parentLaunch.token, "GET", "/internal/agent-api/worker/list");
    assert.deepEqual((listed.json.workers as Array<{ worker: string; follows?: string[] }>).map((row) => [row.worker, row.follows]), [["w1", [STAMP_ITEM]], ["w2", []]]);
    // On disk with its delegation.
    const onDisk = JSON.parse(readFileSync(path.join(f.h.dataDir, ".agent-state", "agent-1", "delegations.json"), "utf8")).delegations as Array<{ worker: string; appItems?: string[] }>;
    assert.deepEqual(onDisk.map((row) => [row.worker, row.appItems ?? []]), [["w1", [STAMP_ITEM]], ["w2", []]]);

    // Its notices go to w1 and are reported delivered under the parent's id; another item's and the catch-all's stay the parent's.
    const EVENT = "eeeeeeee-0000-4000-8000-000000000002";
    assert.equal(routedTo(f.workers.deliverDelegated("agent-1", appNotice(EVENT))), "w1");
    assert.deepEqual(reported, [{ agentId: "agent-1", ids: [EVENT] }]);
    assert.equal(routedTo(f.workers.deliverDelegated("agent-1", appNotice("eeeeeeee-0000-4000-8000-000000000003", "app:stamp/github/botiverse/slock#17000"))), null);
    assert.equal(routedTo(f.workers.deliverDelegated("agent-1", appNotice("eeeeeeee-0000-4000-8000-000000000004", "app:stamp"))), null);
    // A Server re-send of the same one is not taken (or reported) twice.
    assert.equal(routedTo(f.workers.deliverDelegated("agent-1", appNotice(EVENT))), "w1");
    assert.equal(reported.length, 1);

    // w1 reads and dismisses its item and reads the event it was handed; w2 does not.
    f.server.respond.set("/internal/agent-api/inbox/read", { ok: true, kind: "app", target: STAMP_ITEM, entries: [], remaining: 0, consumed: true });
    assert.equal((await proxyCall(f, w1, "POST", "/internal/agent-api/inbox/read", { target: STAMP_ITEM })).status, 200);
    assert.equal((await proxyCall(f, w1, "GET", `/internal/agent-api/history?channel=${encodeURIComponent("agent-event:eeeeeeee")}`)).status, 200);
    assert.equal((await proxyCall(f, w1, "POST", "/internal/agent-api/inbox/dismiss", { target: STAMP_ITEM })).status, 200);
    assert.equal((await proxyCall(f, w2, "POST", "/internal/agent-api/inbox/read", { target: STAMP_ITEM })).status, 403);
    assert.equal((await proxyCall(f, w2, "GET", `/internal/agent-api/history?channel=${encodeURIComponent("agent-event:eeeeeeee")}`)).status, 403);

    // The parent's inbox: the item is w1's 'with' row, not unread.
    f.server.respond.set("/internal/agent-api/inbox/conversations", {
      view: "unread", items: [], rows: [{ target: STAMP_ITEM, kind: "app", unread: 2 }], hasMore: false, nextBeforeSeq: null, totals: { conversations: 0, dms: 0, mentions: 0 },
    });
    const page = await proxyCall(f, f.parentLaunch.token, "GET", "/internal/agent-api/inbox/conversations?items=true");
    assert.deepEqual((page.json.rows as unknown[])[0], { target: STAMP_ITEM, kind: "app", unread: 0, delegated: { worker: "w1", object: "#general:00000001", newCount: 2 } });

    // w1 ends: its end item says the notices are the parent's again, and the next one is.
    f.release();
    const ended = await proxyCall(f, w1, "POST", "/internal/agent-api/worker/end", { how: "done", text: "Opened the PR.\nWorth remembering: nothing" });
    assert.equal(ended.status, 200);
    const endItem = f.workers.parentInbox.read("agent-1", "worker:w1")!.items[0]!;
    // With the last notice it got on the item (no pushed row: the content's first line).
    assert.ok((endItem.tail ?? "").endsWith(`\nw1 opened or followed this app item; its notices come to you again.\nLeft open:\n  ${STAMP_ITEM}: checks failed on 9ed73d5 (08:00Z). See: raft message read --target "agent-event:eeeeeeee"`), endItem.tail ?? "");
    assert.equal(routedTo(f.workers.deliverDelegated("agent-1", appNotice("eeeeeeee-0000-4000-8000-000000000005"))), null);
    // w2 may follow it now.
    assert.equal((await proxyCall(f, w2, "POST", "/internal/agent-api/worker/follow", { target: STAMP_ITEM })).status, 200);
  } finally {
    f.release();
    await f.cleanup();
  }
});

test("a Worker follows at most 20 app items; a daemon start hands its followed items back with the 'daemon restarted' item", async () => {
  const f = await fixture();
  try {
    await f.workers.startWorker({ parentAgentId: "agent-1", brief: "go", object: thread(1) });
    await until(() => f.workers.listWorkers("agent-1")[0]?.state === "running", "it runs");
    for (let n = 1; n <= 20; n += 1) {
      assert.equal((await proxyCall(f, worker(f), "POST", "/internal/agent-api/worker/follow", { target: `app:stamp/github/botiverse/slock#${n}` })).status, 200);
    }
    const capped = await proxyCall(f, worker(f), "POST", "/internal/agent-api/worker/follow", { target: "app:stamp/github/botiverse/slock#21" });
    assert.deepEqual([capped.status, capped.json.error], [409, "You follow 20 app items already, the most a Worker may.\nNext: if you need another one, tell @oar-agent: raft worker report --kind needs_parent."]);
    // A daemon restart with the record a crash would leave: the items are named on the end item.
    const restarted = new WorkerHost({ ...f.deps });
    // The line is the item's last, under its end report (amended once its repos are read).
    await restarted.leftoversHandled;
    const item = restarted.parentInbox.read("agent-1", "worker:w1")!.items[0]!;
    assert.match(item.tail ?? "", /\nw1 followed app:stamp\/github\/botiverse\/slock#1, .*#20: their notices come to you again\.$/);
    assert.ok(item.tail!.startsWith("It ran git in no repo Raft could see.\nNext: read what it posted: raft message read --target \"#general:00000001\"\nw1 followed "), "the end report first");
    assert.equal(routedTo(restarted.deliverDelegated("agent-1", appNotice("eeeeeeee-0000-4000-8000-000000000009", "app:stamp/github/botiverse/slock#1"))), null);
  } finally {
    await f.cleanup();
  }
});

test("a Worker's followed PRs: the last notice of each (title, PR name, closed) is on the end item of an end it did not choose and in the report the Server keeps (counts only under privacy mode)", async () => {
  const f = await fixture();
  f.deps.reportThirdPartyEventsDelivered = () => {};
  const { workers, of } = eventsHost(f, { onWorkerEnded: (end) => { f.ended.push(end); } });
  workers.events.setServerEndReports(true);
  const pushed = (id: string, item: string, row: Record<string, unknown>, timestamp: string) => {
    const notice = relatedNotice(id, "#general:00000001", item);
    return { ...notice, timestamp, third_party_event: { ...notice.third_party_event!, inbox_item_row: row as never } };
  };
  try {
    await workers.startWorker({ parentAgentId: "agent-1", brief: "HOLD", object: thread(1) });
    await until(() => workers.listWorkers("agent-1")[0]?.state === "running", "it runs");
    const PR_123 = "app:stamp/github/botiverse/slock#123";
    const PR_124 = "app:stamp/github/botiverse/slock#124";
    const PR_125 = "app:stamp/github/botiverse/slock#125";
    const deliver = (n: number, item: string, row: Record<string, unknown>, at: string) =>
      routedTo(workers.deliverDelegated("agent-1", pushed(`aaaa00${n}-0000-4000-8000-0000000000${n}`, item, { title_truncated: false, ...row }, `2026-11-27T${at}:00.000Z`)));
    // Three PRs it opened (followed through RAFT_CONVERSATION): one whose checks ran, then failed; one merged; one still running.
    assert.equal(deliver(40, PR_123, { title: "checks running", object_title: "fix login redirect" }, "10:20"), "w1");
    assert.equal(deliver(41, PR_124, { title: "merged", object_title: "PR-124 docs", object_state: "closed" }, "10:31"), "w1");
    assert.equal(deliver(42, PR_125, { title: "checks running", object_title: "retry the upload" }, "10:31"), "w1");
    assert.equal(deliver(43, PR_123, { title: "checks failed: unit-fast", object_title: "fix login redirect" }, "10:40"), "w1");
    assert.equal(deliver(44, PR_125, { title: "checks running", object_title: "retry the upload" }, "10:38"), "w1");
    // An older notice arriving late does not replace the newer one.
    assert.equal(deliver(45, PR_123, { title: "checks running" }, "10:21"), "w1");
    const lines = [
      "w1 opened or followed these app items; their notices come to you again.",
      "Left open:",
      // Each with the notice it sums up, as the parent reads it again.
      `  ${PR_123} "fix login redirect": checks failed: unit-fast (10:40Z). See: raft message read --target "agent-event:aaaa0043"`,
      `  ${PR_125} "retry the upload": checks running since 10:31Z. See: raft message read --target "agent-event:aaaa0044"`,
      `Done: ${PR_124}`,
    ].join("\n");
    // On disk with its delegation, for a daemon start after a crash (the next test).
    const onDisk = JSON.parse(readFileSync(path.join(f.h.dataDir, ".agent-state", "agent-1", "delegations.json"), "utf8")).delegations as Array<{ appItemLast?: Record<string, { title: string; event?: string; since?: string }> }>;
    assert.deepEqual(Object.entries(onDisk[0]!.appItemLast ?? {}).map(([item, last]) => [item, last.title, last.event, last.since]), [
      [PR_123, "checks failed: unit-fast", "aaaa0043", undefined],
      [PR_124, "merged", "aaaa0041", undefined],
      [PR_125, "checks running", "aaaa0044", "2026-11-27T10:31:00.000Z"],
    ]);

    // Its process exits (an end it did not choose): the end item and the report the Server keeps say them.
    f.exitHeld(1);
    await until(() => of("ended").length === 1, "its end on the timeline");
    const [item] = workers.parentInbox.unreadItems("agent-1");
    assert.match(item!.head, /^w1 \(#general:00000001\) ended: its process exited \(code 1\)\./u);
    assert.ok((item!.tail ?? "").endsWith(`\n${lines}`), item!.tail ?? "");
    const ended = of("ended")[0]!;
    assert.equal(ended.data.report!.tail, item!.tail);
    // Under privacy mode the Server gets the counts only: no PR, title or state.
    const privateReport = (workerEventForPrivacy(ended) as typeof ended).data.report!;
    assert.deepEqual(Object.keys(privateReport), ["counts"]);
  } finally {
    f.release();
    await f.cleanup();
  }
});

test("a Worker's followed PRs, from Stamp's real notice texts (no pushed title: the state is the notice's first line): failed checks and a merge conflict are left open, a merge is done", async () => {
  const f = await fixture();
  f.deps.reportThirdPartyEventsDelivered = () => {};
  try {
    await f.workers.startWorker({ parentAgentId: "agent-1", brief: "HOLD", object: thread(1) });
    await until(() => f.workers.listWorkers("agent-1")[0]?.state === "running", "it runs");
    const item = (n: number) => `app:stamp/github/botiverse/slock#${n}`;
    const deliver = (id: string, n: number, text: string, at: string) => {
      const notice = relatedNotice(id, "#general:00000001", item(n));
      return routedTo(f.workers.deliverDelegated("agent-1", { ...notice, timestamp: `2026-11-27T${at}:00.000Z`, content: `Third-party notification: ${text}\n\nevent_id: ${id}` }));
    };
    assert.equal(deliver("bbbb0001-0000-4000-8000-000000000001", 17220, "Auto-merge merged botiverse/slock PR 17220 as 4f74e16ed267. Clean up what you made for it: ...", "10:10"), "w1");
    assert.equal(deliver("bbbb0002-0000-4000-8000-000000000002", 17128, "GitHub botiverse/slock PR 17128: all 46 checks finished on e9d9f1179eca: 17 passed, 2 failed, 27 skipped. Failed: unit-daemon, unit-daemon-gate. Details: ...", "10:20"), "w1");
    assert.equal(deliver("bbbb0003-0000-4000-8000-000000000003", 17118, "botiverse/slock PR 17118 no longer merges into staging: GitHub reports a merge conflict at head 2a50ba1899a6. Rebase it: ...", "10:15"), "w1");
    f.exitHeld(1);
    await until(() => f.ended.length === 1, "it ended");
    const tail = endItemOf(f.workers)[0]!.tail!;
    assert.ok(tail.endsWith([
      "w1 opened or followed these app items; their notices come to you again.",
      "Left open:",
      `  ${item(17128)}: all 46 checks finished on e9d9f1179eca: 17 passed, 2 failed, 27 skipped. Failed: unit-daemon, unit-daemon-gate. Details… (10:20Z). See: raft message read --target "agent-event:bbbb0002"`,
      `  ${item(17118)}: no longer merges into staging: GitHub reports a merge conflict at head 2a50ba1899a6. Rebase it: ... (10:15Z). See: raft message read --target "agent-event:bbbb0003"`,
      `Done: ${item(17220)}`,
    ].join("\n")), tail);
  } finally {
    f.release();
    await f.cleanup();
  }
});

test("a Worker's followed PRs after a crash: the daemon start's item names each with its last notice, read from the record on disk", async () => {
  const f = await fixture();
  f.deps.reportThirdPartyEventsDelivered = () => {};
  try {
    await f.workers.startWorker({ parentAgentId: "agent-1", brief: "go", object: thread(1) });
    await until(() => f.workers.listWorkers("agent-1")[0]?.state === "running", "it runs");
    const notice = relatedNotice("eeeeeeee-0000-4000-8000-000000000044", "#general:00000001");
    const row = { title: "checks running", title_truncated: false, object_title: "PR-16909 retry" };
    assert.equal(routedTo(f.workers.deliverDelegated("agent-1", { ...notice, timestamp: "2026-11-27T11:05:00.000Z", third_party_event: { ...notice.third_party_event!, inbox_item_row: row as never } })), "w1");
    // A daemon start with the record a crash would leave.
    const restarted = new WorkerHost({ ...f.deps });
    await restarted.leftoversHandled;
    const item = restarted.parentInbox.read("agent-1", "worker:w1")!.items[0]!;
    assert.ok((item.tail ?? "").endsWith(`\nw1 opened or followed this app item; its notices come to you again.\nLeft open:\n  ${STAMP_ITEM} "PR-16909 retry": checks running since 11:05Z. See: raft message read --target "agent-event:eeeeeeee"`), item.tail ?? "");
  } finally {
    await f.cleanup();
  }
});

test("raft worker follow: two notices on the item, no read in between: each is handed to the Worker and read on the Server as the parent, though the parent has no launch", async () => {
  const f = await fixture();
  try {
    await f.workers.startWorker({ parentAgentId: "agent-1", brief: "go", object: thread(1) });
    await until(() => f.workers.listWorkers("agent-1")[0]?.state === "running" && f.workerInputs.length === 1, "it runs its brief");
    assert.equal((await proxyCall(f, worker(f), "POST", "/internal/agent-api/worker/follow", { target: STAMP_ITEM })).status, 200);
    // The parent is asleep: no launch of its own, only its Worker's registration (which carries its credential).
    assert.ok(unregisterAgentCredentialProxiesForAgent("agent-1") > 0);
    const reads = () => f.server.requests.filter((request) => request.method === "POST" && request.path === "/internal/agent-api/third-party-events/delivered");

    // The first notice ("checks failed"): the Worker gets it, and the Server is told it is read, before any other comes.
    const FIRST = "aaaaaaaa-0000-4000-8000-00000000000a";
    assert.equal(routedTo(f.workers.deliverDelegated("agent-1", appNotice(FIRST))), "w1");
    await until(() => reads().length === 1, "the first notice is read on the Server");
    assert.deepEqual(JSON.parse(reads()[0]!.body), { eventIds: [FIRST] });
    const firstRead = f.server.seen[f.server.requests.indexOf(reads()[0]!)]!;
    // As the parent: its id and its credential (the fixture's `sk_agent_x`), carried by the Worker's registration.
    assert.deepEqual([firstRead.agentId, firstRead.authorization], ["agent-1", "Bearer sk_agent_x"]);
    await until(() => f.workerInputs.length === 2, "the Worker's turn for it");
    // What the Worker gets: the notice as its parent would, named by its event (`agent-event:<id>`, which it may read).
    assert.equal(f.workerInputs[1], [
      "New message received:",
      "",
      "[target=agent-event:aaaaaaaa msg=aaaaaaaa time=2026-08-31 08:00:00Z type=third_party_app] @stamp: Third-party notification: checks failed on 9ed73d5",
      "",
      "Respond as appropriate. Complete all your work before stopping.",
      "Reply in the channel or create/reply in a thread as appropriate; use each message's `target` and `msg` fields to choose the exact target.",
    ].join("\n"));

    // The second, with no `raft inbox read` in between: the Server pushes it (the item has nothing unread), and it reaches the Worker too.
    const SECOND = "bbbbbbbb-0000-4000-8000-00000000000b";
    assert.equal(routedTo(f.workers.deliverDelegated("agent-1", appNotice(SECOND))), "w1");
    await until(() => reads().length === 2, "the second notice is read on the Server");
    assert.deepEqual(JSON.parse(reads()[1]!.body), { eventIds: [SECOND] });
    await until(() => f.workerInputs.length === 3, "the Worker's turn for the second");
    assert.match(f.workerInputs[2]!, /^\[target=agent-event:bbbbbbbb msg=bbbbbbbb .* @stamp: Third-party notification: /m);
  } finally {
    await f.cleanup();
  }
});

// ── A PR a Worker opened: its notices come back to that Worker (`related_target`) ──

test("a PR a Worker opened: the Worker launches with its conversation as RAFT_CONVERSATION; the PR's notices naming that conversation go to it, which follows the item from then on; anything else stays the parent's", async () => {
  const f = await fixture();
  const reported: Array<{ agentId: string; ids: readonly string[] }> = [];
  f.deps.reportThirdPartyEventsDelivered = (agentId, ids) => { reported.push({ agentId, ids }); };
  try {
    await f.workers.startWorker({ parentAgentId: "agent-1", brief: "HOLD", object: thread(1) });
    await f.workers.startWorker({ parentAgentId: "agent-1", brief: "go", object: { target: "#general:#7", taskSourceMessageId: null } });
    await until(() => f.workers.listWorkers("agent-1").length === 2 && f.workers.listWorkers("agent-1").every((info) => info.state === "running"), "both run");
    // What `stamp pr create` sends as the PR's conversation.
    assert.deepEqual(f.workerLaunches.map((launch) => launch.env.RAFT_CONVERSATION), ["#general:00000001", "#general:#7"]);
    assert.equal(f.parentLaunch.env.RAFT_CONVERSATION, undefined);
    const w1 = worker(f, 0);

    // Not one Worker's conversation: the parent's. Another agent's conversation shape, a top-level channel, a lookalike,
    // malformed values, a notice that is no inbox item: none routes.
    for (const related of ["#general", "#general:00000009", "#general:#8", "dm:@otter", "#general:00000001 ", "#general:0000000\n1", 7, null, "x".repeat(201)]) {
      assert.equal(routedTo(f.workers.deliverDelegated("agent-1", relatedNotice("eeeeeeee-0000-4000-8000-000000000020", related))), null, JSON.stringify(related));
    }
    assert.equal(routedTo(f.workers.deliverDelegated("agent-1", relatedNotice("eeeeeeee-0000-4000-8000-000000000021", "#general:00000001", null))), null, "no item");
    assert.equal(routedTo(f.workers.deliverDelegated("agent-1", relatedNotice("eeeeeeee-0000-4000-8000-000000000022", "#general:00000001", "app:stamp"))), null, "the app's catch-all item");
    // Another parent's notice naming the same conversation shape never reaches agent-1's Worker.
    assert.equal(routedTo(f.workers.deliverDelegated("agent-2", relatedNotice("eeeeeeee-0000-4000-8000-000000000023", "#general:00000001"))), null);
    assert.deepEqual(reported, []);
    assert.deepEqual(f.workers.followsOf("agent-1", parseWorkerName("w1")!), []);

    // The PR's notice names w1's thread (case as the Server renders it): w1's, read on the Server, and w1 follows the item now.
    const EVENT = "eeeeeeee-0000-4000-8000-000000000024";
    assert.equal(routedTo(f.workers.deliverDelegated("agent-1", relatedNotice(EVENT, "#General:00000001"))), "w1");
    assert.deepEqual(reported, [{ agentId: "agent-1", ids: [EVENT] }]);
    assert.deepEqual(f.workers.followsOf("agent-1", parseWorkerName("w1")!), [STAMP_ITEM]);
    // Its next notice, without a related target: still w1's (it follows the item). It may read its item and the event.
    assert.equal(routedTo(f.workers.deliverDelegated("agent-1", appNotice("eeeeeeee-0000-4000-8000-000000000025"))), "w1");
    f.server.respond.set("/internal/agent-api/inbox/read", { ok: true, kind: "app", target: STAMP_ITEM, entries: [], remaining: 0, consumed: true });
    assert.equal((await proxyCall(f, w1, "POST", "/internal/agent-api/inbox/read", { target: STAMP_ITEM })).status, 200);
    assert.equal((await proxyCall(f, w1, "GET", `/internal/agent-api/history?channel=${encodeURIComponent("agent-event:eeeeeeee")}`)).status, 200);
    // A notice on another item naming the task Worker's conversation: that Worker's (exactly the one holding it).
    assert.equal(routedTo(f.workers.deliverDelegated("agent-1", relatedNotice("eeeeeeee-0000-4000-8000-000000000026", "#general:#7", "app:stamp/github/botiverse/slock#17000"))), "w2");

    // w1 ends: the item is named on its end item and its notices are the parent's again, related target or not.
    f.release();
    assert.equal((await proxyCall(f, w1, "POST", "/internal/agent-api/worker/end", { how: "done", text: "Opened the PR.\nWorth remembering: nothing" })).status, 200);
    const endItem = f.workers.parentInbox.read("agent-1", "worker:w1")!.items[0]!;
    assert.ok((endItem.tail ?? "").endsWith(`\nw1 opened or followed this app item; its notices come to you again.\nLeft open:\n  ${STAMP_ITEM}: checks failed on 9ed73d5 (08:00Z). See: raft message read --target "agent-event:eeeeeeee"`), endItem.tail ?? "");
    assert.equal(routedTo(f.workers.deliverDelegated("agent-1", relatedNotice("eeeeeeee-0000-4000-8000-000000000027", "#general:00000001"))), null);
  } finally {
    f.release();
    await f.cleanup();
  }
});

test("a PR a Worker opened: an item another Worker follows stays that Worker's", async () => {
  const f = await fixture();
  f.deps.reportThirdPartyEventsDelivered = () => {};
  try {
    await f.workers.startWorker({ parentAgentId: "agent-1", brief: "go", object: thread(1) });
    await f.workers.startWorker({ parentAgentId: "agent-1", brief: "go", object: thread(2) });
    await until(() => f.workers.listWorkers("agent-1").length === 2 && f.workers.listWorkers("agent-1").every((info) => info.state === "running"), "both run");
    assert.equal((await proxyCall(f, worker(f, 1), "POST", "/internal/agent-api/worker/follow", { target: STAMP_ITEM })).status, 200);
    assert.equal(routedTo(f.workers.deliverDelegated("agent-1", relatedNotice("eeeeeeee-0000-4000-8000-000000000030", "#general:00000001"))), "w2");
    assert.deepEqual(f.workers.followsOf("agent-1", parseWorkerName("w1")!), []);
  } finally {
    await f.cleanup();
  }
});

test("--also: checked at start; the Worker may post there (never read); it stays the parent's; each post is listed in its end item, after a daemon restart too", async () => {
  const f = await fixture();
  try {
    const refusedWith = (also: string[]) => f.workers.startWorker({ parentAgentId: "agent-1", brief: "go", object: thread(1), also }).then(
      () => assert.fail("started"),
      (error: unknown) => { assert.ok(error instanceof WorkerStartRefused); return error.message; },
    );
    assert.equal(await refusedWith(["@alice"]), "--also \"@alice\" is not a conversation. Give a channel, a thread, a task or a DM: #eng, #eng:abcd1234, #eng:#7, dm:@alice.\nNext: run raft worker start again with that --also fixed.");
    assert.equal(await refusedWith(["#a", "#b", "#c", "#d", "#e", "#f"]), "--also takes at most 5 conversations; you gave 6.\nNext: run raft worker start again with only the ones it must post in.");
    await f.workers.startWorker({ parentAgentId: "agent-1", brief: "go", object: thread(2) });
    assert.equal(await refusedWith([thread(2).target]), `--also ${thread(2).target} is delegated to w1, so only w1 can post there now.\nNext: start the Worker again without that --also, or after w1 ends.`);
    // Its own thread given again, and a repeat, are left out.
    await f.workers.startWorker({ parentAgentId: "agent-1", brief: "go", object: thread(1), also: ["#announcements", "#ANNOUNCEMENTS", thread(1).target] });
    const info = f.workers.listWorkers("agent-1").find((each) => each.object.target === thread(1).target)!;
    assert.deepEqual(info.also, ["#announcements"]);
    // #22 part 7: in its frame, not its standing prompt (which names no conversation).
    await until(() => f.workerInputs.filter((input) => input.startsWith("You are working for")).length >= 2, "its frame");
    assert.ok(f.workerInputs.filter((input) => input.startsWith("You are working for"))[1]!.includes("\n@oar-agent also lets you post in #announcements: raft message send --target <it> (raft task reply for a task). Posting only: you cannot read there, its new messages go to @oar-agent, and each post is listed for @oar-agent when you end.\n"));
    assert.doesNotMatch(f.workerLaunches[1]!.ctx.standingPrompt ?? "", /#announcements/);
    const file = path.join(f.h.dataDir, ".agent-state", "agent-1", "delegations.json");
    assert.deepEqual((JSON.parse(readFileSync(file, "utf8")).delegations as Array<{ worker: string; also?: string[] }>).map((row) => [row.worker, row.also]), [["w1", undefined], ["w2", ["#announcements"]]]);
    const token = f.workerLaunches[1]!.token;
    // A post there goes through; reading it does not, nor posting anywhere else.
    assert.equal((await proxyCall(f, token, "POST", "/internal/agent-api/v2/send", { target: "#announcements", content: "the plan is up" })).status, 200);
    assert.equal((await proxyCall(f, token, "GET", "/internal/agent-api/history?channel=%23announcements")).status, 403);
    const elsewhere = await proxyCall(f, token, "POST", "/internal/agent-api/v2/send", { target: "#random", content: "x" });
    assert.equal(elsewhere.json.error, `You can post only in ${thread(1).target} and, from --also, in #announcements. #random is outside them.\n`
      + "Next: ask @oar-agent: raft worker report --kind needs_parent, saying what you would post in #random and why (text on stdin).");
    // Not delegated: its messages are the parent's, and the parent still posts there.
    assert.equal(routedTo(f.workers.deliverDelegated("agent-1", message("a-1", { channel_type: "channel", channel_name: "announcements" }))), null);
    assert.equal((await proxyCall(f, f.parentLaunch.token, "POST", "/internal/agent-api/v2/send", { target: "#announcements", content: "and mine" })).status, 200);
    // A daemon restart (a crash) hands it back with the posts listed, under its end report (once its repos are read).
    const restarted = new WorkerHost(f.deps);
    await restarted.leftoversHandled;
    const items = restarted.parentInbox.read("agent-1", "worker:w2")!.items;
    assert.equal(items.at(-1)!.tail, [
      "It ran git in no repo Raft could see.",
      `Next: read what it posted: raft message read --target "${thread(1).target}"`,
      "It posted under --also: #announcements msg=sent-1.",
    ].join("\n"));
  } finally {
    await f.cleanup();
  }
});

test("--also: a start on a conversation a running Worker may post in from its --also is refused, naming that Worker", async () => {
  const f = await fixture();
  try {
    await f.workers.startWorker({ parentAgentId: "agent-1", brief: "go", object: thread(1), also: [thread(2).target] });
    await assert.rejects(f.workers.startWorker({ parentAgentId: "agent-1", brief: "go", object: thread(2) }), (error: unknown) => {
      assert.ok(error instanceof WorkerStartRefused);
      // Sage's wording (T25, #22 part 7), for a Worker that holds a full conversation too.
      assert.equal(error.message, `${thread(2).target} is with w1 (post-only), and only one Worker posts in a conversation.\n`
        + `Next: take it back there first: raft worker undelegate w1 "${thread(2).target}"`);
      return true;
    });
    assert.equal(f.workers.listWorkers("agent-1").length, 1);
    // Its Next: works: undelegate takes back a start's --also (a post-only holding), even on a server without holdings; then the start goes through.
    const back = f.workers.undelegate("agent-1", parseName("w1"), [thread(2).target]);
    assert.deepEqual(back?.results, [{ target: thread(2).target, outcome: "undelegated", object: thread(2).target, mode: "post" }]);
    assert.deepEqual(f.workers.listWorkers("agent-1")[0]!.also, []);
    await f.workers.startWorker({ parentAgentId: "agent-1", brief: "go", object: thread(2) });
    assert.equal(f.workers.listWorkers("agent-1").length, 2);
  } finally {
    await f.cleanup();
  }
});

test("--also: two Workers may both name one conversation (posting only, it stays the parent's); a start on it is still refused while either does", async () => {
  const f = await fixture();
  try {
    const x = thread(3).target;
    await f.workers.startWorker({ parentAgentId: "agent-1", brief: "go", object: thread(1), also: [x] });
    await f.workers.startWorker({ parentAgentId: "agent-1", brief: "go", object: thread(2), also: [x] });
    assert.deepEqual(f.workers.listWorkers("agent-1").map((info) => [info.name, info.also]), [["w1", [x]], ["w2", [x]]]);
    // Both post there; neither reads it, and its messages stay the parent's.
    for (const launch of f.workerLaunches) {
      assert.equal((await proxyCall(f, launch.token, "POST", "/internal/agent-api/v2/send", { target: x, content: "status" })).status, 200);
      assert.equal((await proxyCall(f, launch.token, "GET", `/internal/agent-api/history?channel=${encodeURIComponent(x)}`)).status, 403);
    }
    assert.equal(routedTo(f.workers.deliverDelegated("agent-1", inThread("x-1", "00000003"))), null);
    // A Worker of its own is refused while it is in a running Worker's --also (the first one named).
    await assert.rejects(f.workers.startWorker({ parentAgentId: "agent-1", brief: "go", object: thread(3) }), (error: unknown) => {
      assert.ok(error instanceof WorkerStartRefused);
      assert.equal(error.message, `${x} is with w1 (post-only), and only one Worker posts in a conversation.\nNext: take it back there first: raft worker undelegate w1 "${x}"`);
      return true;
    });
    assert.equal(f.workers.listWorkers("agent-1").length, 2);
  } finally {
    await f.cleanup();
  }
});

test("--also: past the cap the newest posts are kept and the dropped ones counted, on disk too; the end item says how many", () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "also-cap-"));
  try {
    const table = new DelegationTable(dir);
    const w1 = parseWorkerName("w1")!;
    table.add("agent-1", { worker: w1, object: { kind: "thread", target: "#ops:5be3e1aa" as never }, also: ["#announcements"] });
    for (let i = 1; i <= MAX_ALSO_POSTS + 3; i++) table.addAlsoPost("agent-1", w1, { target: "#announcements", messageId: String(i).padStart(8, "0") });
    const live = table.of("agent-1", w1)!;
    assert.deepEqual([live.alsoPosts!.length, live.alsoPosts![0]!.messageId, live.alsoPostsDropped], [MAX_ALSO_POSTS, "00000004", 3]);
    const [left] = new DelegationTable(dir).leftovers();
    const record = left!.delegations[0]!;
    assert.deepEqual([record.alsoPosts!.length, record.alsoPostsDropped], [MAX_ALSO_POSTS, 3]);
    assert.match(workerAlsoPostsText(record.also!, record.alsoPosts!, record.alsoPostsDropped), /^It posted under --also: #announcements msg=00000004, .*#announcements msg=00000103, and 3 earlier ones not listed\.$/);
    assert.equal(workerAlsoPostsText(["#a"], [{ target: "#a", messageId: "abcdef1234" }], 1), "It posted under --also: #a msg=abcdef12, and 1 earlier one not listed.");
    assert.equal(workerAlsoPostsText(["#a"], [{ target: "#a", messageId: "abcdef1234" }]), "It posted under --also: #a msg=abcdef12.");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("--also: a Worker's own end lists what it posted there; nothing posted says so", async () => {
  const f = await fixture();
  try {
    await f.workers.startWorker({ parentAgentId: "agent-1", brief: "go", object: thread(1), also: ["#announcements", "#general:#9"] });
    const token = f.workerLaunches[0]!.token;
    f.server.respond.set("/internal/agent-api/tasks/reply", { ok: true, state: "sent", messageId: "reply-1" });
    assert.equal((await proxyCall(f, token, "POST", "/internal/agent-api/tasks/reply", { channel: "#general", task_number: 9, content: "done here" })).status, 200);
    assert.equal((await proxyCall(f, token, "POST", "/internal/agent-api/worker/end", { how: "done", text: "Posted.\nWorth remembering:\n- nothing" })).status, 200);
    await until(() => f.ended.length === 1, "its end");
    const item = f.workers.parentInbox.read("agent-1", "worker:w1")!.items.at(-1)!;
    assert.equal(item.tail, `It made no output in its last turn.\n${thread(1).target} is yours again.\nIt posted under --also: #general:#9 msg=reply-1.`);
    await f.workers.startWorker({ parentAgentId: "agent-1", brief: "go", object: thread(3), also: ["#announcements"] });
    assert.equal((await proxyCall(f, f.workerLaunches[1]!.token, "POST", "/internal/agent-api/worker/end", { how: "done", text: "x\nWorth remembering:\n- nothing" })).status, 200);
    await until(() => f.ended.length === 2, "its end");
    assert.match(f.workers.parentInbox.read("agent-1", "worker:w2")!.items.at(-1)!.tail ?? "", /\nIt posted nothing under --also \(#announcements\)\.$/);
  } finally {
    await f.cleanup();
  }
});

test("--also and raft worker follow: its end item lists the posts, then the followed items last", async () => {
  const f = await fixture();
  try {
    await f.workers.startWorker({ parentAgentId: "agent-1", brief: "go", object: thread(1), also: ["#general:#9"] });
    const token = f.workerLaunches[0]!.token;
    f.server.respond.set("/internal/agent-api/tasks/reply", { ok: true, state: "sent", messageId: "reply-1" });
    assert.equal((await proxyCall(f, token, "POST", "/internal/agent-api/tasks/reply", { channel: "#general", task_number: 9, content: "done here" })).status, 200);
    assert.equal((await proxyCall(f, token, "POST", "/internal/agent-api/worker/follow", { target: STAMP_ITEM })).status, 200);
    assert.equal((await proxyCall(f, token, "POST", "/internal/agent-api/worker/end", { how: "done", text: "Posted.\nWorth remembering:\n- nothing" })).status, 200);
    await until(() => f.ended.length === 1, "its end");
    const item = f.workers.parentInbox.read("agent-1", "worker:w1")!.items.at(-1)!;
    assert.equal(item.tail, `It made no output in its last turn.\n${thread(1).target} is yours again.\nIt posted under --also: #general:#9 msg=reply-1.\nw1 followed ${STAMP_ITEM}: its notices come to you again.`);
  } finally {
    await f.cleanup();
  }
});

test("a Grok Worker retries OAR open once without effort on UnsupportedOptionError(effort)", async () => {
  const f = await fixture({ parentConfig: { runtime: "grok", reasoningEffort: "high" } });
  try {
    const openEfforts: Array<string | undefined> = [];
    const runtime = scriptedRuntime({ turn: (turn) => { turn.say("ok"); } });
    const workerHost = new WorkerHost({
      dataDir: f.h.dataDir,
      slockHome: f.h.dataDir,
      slockCliPath: process.execPath,
      daemonApiKey: "sk_machine_test",
      parent: (agentId) => f.h.host.workerParent(agentId),
      parentOnLegacyHost: () => false,
      onParentWorkersEnded: () => {},
      onParentWorkersChanged: () => {},
      prepareLaunch: async (ctx) => ({
        runtimeId: "grok",
        installation: { kind: "available", via: "executable", command: "/fake/grok" },
        options: { cwd: ctx.workingDirectory, effort: ctx.config.reasoningEffort ?? undefined },
        busyDelivery: "now",
      }),
      openSession: async (launch) => {
        openEfforts.push(launch.options.effort);
        if (openEfforts.length === 1) {
          throw Object.assign(new Error("session/new advertises no thought_level config option, so effort high cannot be applied"), {
            name: "UnsupportedOptionError",
            option: "effort",
          });
        }
        return runtime.session(launch.installation, launch.options);
      },
      platform: "linux",
    });
    try {
      const name = await workerHost.startWorker({ parentAgentId: "agent-1", brief: "check grok effort", object: thread(1) });
      assert.equal(name, "w1");
      assert.deepEqual(openEfforts, ["high", undefined]);
    } finally {
      await workerHost.stopAll();
    }
  } finally {
    await f.cleanup();
  }
});
