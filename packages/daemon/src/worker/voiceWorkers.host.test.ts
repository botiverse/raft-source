// #proj-raft-computer:#180: voice calls through the agent's one voice Worker
// (voiceWorkers.ts) on a real WorkerHost over the shared fixture: a call
// starts it or is handed to it, refusals map to the voice outcomes, and a
// call's end gets its thread back (given or taken) while the Worker runs on.
import assert from "node:assert/strict";
import { SERVER_CAPABILITY_WORKER_HOLDINGS_V1, WORKER_HOLDINGS_FULL_MAX, type AgentVoiceWorkerStartRequest } from "@botiverse/raft-shared";
import { setAgentProxyWorkerScope } from "../agentCredentialProxy";
import { until } from "../testing/oarAgentHostHarness";
import { fixture, type Fixture } from "../testing/workerHost.fixture";
import { voiceCallEndedText, VoiceWorkers, VOICE_WORKER_RULE, type VoiceWorkersDeps } from "./voiceWorkers";
import { WorkerHost } from "./workerHost";
import { WorkerStartRefused } from "./workerStartChecks";
import { workerProxyScopeProvider } from "./workerProxyScopeProvider";

const call = (n: number, extra: Partial<AgentVoiceWorkerStartRequest> = {}): AgentVoiceWorkerStartRequest => ({
  type: "agent:voice-worker:start",
  agentId: "agent-1",
  requestId: `req-${n}`,
  callId: `call-${n}`,
  target: `dm:@caller${n}:cafe${String(n).padStart(4, "0")}`,
  caller: { userId: `user-${n}`, displayName: `Caller ${n}` },
  ...extra,
});

type Trace = { name: string; attrs: Record<string, unknown> };

/** A Worker host wired to a VoiceWorkers as core.ts wires it; its server reads holdings unless `capable: false`. */
function voiceOf(f: Fixture, { capable = true, extra = {} }: { capable?: boolean; extra?: Partial<VoiceWorkersDeps> } = {}) {
  const traces: Trace[] = [];
  let voice!: VoiceWorkers;
  const workers = new WorkerHost({
    ...f.deps,
    serverCapabilities: () => (capable ? [SERVER_CAPABILITY_WORKER_HOLDINGS_V1] : []),
    recordEvent: (name, attrs) => { traces.push({ name, attrs }); },
    onDelegationEnded: (agentId, worker, target) => voice.onDelegationEnded(agentId, worker, target),
    onWorkerEnded: (ended) => { f.ended.push(ended); voice.onWorkerEnded(ended); },
  });
  setAgentProxyWorkerScope(workerProxyScopeProvider(workers));
  voice = new VoiceWorkers({
    workers,
    agentOf: (agentId) => (agentId === "agent-1" ? { handle: "otter", runtime: "grok" } : null),
    computerVersion: "9.9.9",
    recordEvent: (name, attrs) => { traces.push({ name, attrs }); },
    ...extra,
  });
  const of = (name: string) => traces.filter((trace) => trace.name === name).map((trace) => trace.attrs);
  const voiceWorkers = () => workers.listWorkers("agent-1").filter((worker) => worker.rule === VOICE_WORKER_RULE);
  return { voice, workers, traces, of, voiceWorkers };
}

const handed = (f: Fixture) => f.workerInputs.join("\n");

test("the first call starts the agent's voice Worker on its thread (worker_v1 off too); the next call is handed to that same Worker", async () => {
  const f = await fixture({ workerV1: false });
  const { voice, workers, of, voiceWorkers } = voiceOf(f);
  try {
    // Its server has worker_v1 off: an ordinary start is refused, the call's is not.
    await assert.rejects(workers.startWorker({ parentAgentId: "agent-1", brief: "go", object: { target: "#general:00000001" } }), (error) => error instanceof WorkerStartRefused && error.code === "worker_v1_off");
    assert.deepEqual(await voice.start(call(1)), { outcome: "ready", workerMode: "started" });
    assert.equal(voiceWorkers().length, 1);
    assert.deepEqual(voiceWorkers()[0]!.holdings.map((held) => held.mode === "full" && held.object.target), ["dm:@caller1:cafe0001"]);
    await until(() => f.workerInputs.length > 0, "its brief");
    assert.match(handed(f), /You answer live voice calls for @otter/);
    assert.match(handed(f), /Your first call: dm:@caller1:cafe0001, from Caller 1\./);
    // The server pairs each question with the next reply (#18055): one message per answer.
    assert.match(handed(f), /Answer each question in exactly one message: no progress notes/);
    const [started] = of("daemon.agent.voice_worker.start");
    assert.equal(started!.outcome, "ready");
    assert.equal(started!.worker_mode, "started");
    assert.equal(started!.start_reason, "first_call");
    assert.equal(started!.runtime, "grok");
    assert.equal(started!.computer_version, "9.9.9");
    assert.equal(started!.call_id, "call-1");
    assert.ok(typeof started!.received_at === "string" && typeof started!.ready_at === "string");

    assert.deepEqual(await voice.start(call(2)), { outcome: "ready", workerMode: "reused" });
    assert.equal(voiceWorkers().length, 1, "the same Worker");
    assert.deepEqual(voiceWorkers()[0]!.holdings.map((held) => held.mode === "full" && held.object.target), ["dm:@caller1:cafe0001", "dm:@caller2:cafe0002"]);
    const reused = of("daemon.agent.voice_worker.start")[1]!;
    assert.equal(reused.worker_mode, "reused");
    assert.equal(reused.start_reason, undefined);
    await until(() => handed(f).includes("A voice call from Caller 2 starts in this thread"), "the call's note");
  } finally {
    await f.cleanup();
  }
});

test("refusals map to the voice outcomes: not running, Workers unavailable, usage limit, and busy at the holdings cap", async () => {
  const f = await fixture();
  let limited = false;
  const { voice, of, voiceWorkers } = voiceOf(f, { extra: { usageLimited: () => limited } });
  try {
    assert.deepEqual(await voice.start(call(1, { agentId: "agent-2" })), { outcome: "agent_not_running" });
    limited = true;
    assert.deepEqual(await voice.start(call(1)), { outcome: "usage_limited" });
    limited = false;
    for (let n = 1; n <= WORKER_HOLDINGS_FULL_MAX; n += 1) assert.equal((await voice.start(call(n))).outcome, "ready");
    assert.deepEqual(await voice.start(call(WORKER_HOLDINGS_FULL_MAX + 1)), { outcome: "busy" });
    assert.equal(voiceWorkers().length, 1, "no second Worker at the cap");
    const busy = of("daemon.agent.voice_worker.start").at(-1)!;
    assert.equal(busy.outcome, "busy");
    assert.equal(busy.refusal, "limit");
    assert.equal(of("daemon.agent.voice_worker.start")[0]!.refusal, "parent_not_running");
  } finally {
    await f.cleanup();
  }
  const legacy = await fixture({ onLegacyHost: true });
  try {
    const { voice } = voiceOf(legacy);
    assert.deepEqual(await voice.start(call(1, { agentId: "agent-2" })), { outcome: "unavailable" });
  } finally {
    await legacy.cleanup();
  }
});

test("a call's end tells the Worker; it gives the thread back with its summary and runs on for the next call", async () => {
  const f = await fixture();
  const { voice, workers, of, voiceWorkers } = voiceOf(f, { extra: { endGraceMs: 60_000 } });
  try {
    await voice.start(call(1));
    await voice.start(call(2));
    voice.end({ type: "agent:voice-worker:end", agentId: "agent-1", callId: "call-1" });
    // It is told (the text goes into its running turn or its next one).
    await until(() => of("daemon.worker.parent_sent").length === 1, "told it ended");
    assert.equal(of("daemon.worker.parent_sent")[0]!.bytes, Buffer.byteLength(voiceCallEndedText("dm:@caller1:cafe0001")));
    const key = voiceWorkers()[0]!.key;
    assert.deepEqual(workers.endObjectFromWorker(key, "dm:@caller1:cafe0001", { how: "done", text: "Told Caller 1 the build is green." }), { ok: true, object: "dm:@caller1:cafe0001", keeps: ["dm:@caller2:cafe0002"] });
    const [ended] = of("daemon.agent.voice_worker.end");
    assert.equal(ended!.how, "given_back");
    assert.equal(ended!.call_id, "call-1");
    assert.equal(voiceWorkers().length, 1, "it runs on");
    assert.equal(f.ended.length, 0);
  } finally {
    await f.cleanup();
  }
});

test("past the grace the thread is taken back; idle, the Worker is stopped, and the next call starts a new one as idle_stopped", async () => {
  const f = await fixture();
  const { voice, of, voiceWorkers } = voiceOf(f, { extra: { endGraceMs: 20, idleMs: 50 } });
  try {
    await voice.start(call(1));
    voice.end({ type: "agent:voice-worker:end", agentId: "agent-1", callId: "call-1" });
    await until(() => of("daemon.agent.voice_worker.end").length === 1, "the call's end");
    assert.equal(of("daemon.agent.voice_worker.end")[0]!.how, "taken_back");
    await until(() => f.ended.length === 1, "the idle stop");
    assert.equal(of("daemon.agent.voice_worker.idle_stop").length, 1);
    assert.equal(voiceWorkers().length, 0);
    assert.deepEqual(await voice.start(call(2)), { outcome: "ready", workerMode: "started" });
    assert.equal(of("daemon.agent.voice_worker.start").at(-1)!.start_reason, "idle_stopped");
  } finally {
    await f.cleanup();
  }
});

test("an end before the Worker is ready waits for it; a last thread a server cannot take back alone stops the Worker", async () => {
  const f = await fixture();
  const { voice, of } = voiceOf(f, { capable: false, extra: { endGraceMs: 20 } });
  try {
    const starting = voice.start(call(1));
    voice.end({ type: "agent:voice-worker:end", agentId: "agent-1", callId: "call-1" });
    assert.deepEqual(await starting, { outcome: "ready", workerMode: "started" });
    await until(() => of("daemon.agent.voice_worker.end").length === 1, "the call's end");
    assert.equal(of("daemon.agent.voice_worker.end")[0]!.how, "stopped");
    await until(() => f.ended.length === 1, "the Worker's end");
    // The next call says why its Worker is new.
    await voice.start(call(2));
    assert.equal(of("daemon.agent.voice_worker.start").at(-1)!.start_reason, "ended_other");
  } finally {
    await f.cleanup();
  }
});

test("a repeated start of a call still starting gets the same answer and starts nothing more; a Worker the agent gave the rule `voice` is not the voice Worker", async () => {
  const f = await fixture();
  const { voice, workers, of, voiceWorkers } = voiceOf(f);
  try {
    // The agent's own Worker with the same rule and a voice-looking id (as `raft worker start` may send): never handed a call.
    await workers.startWorker({ parentAgentId: "agent-1", brief: "go", object: { target: "#general:00000001" }, rule: VOICE_WORKER_RULE, workerId: "voice-planted" });
    const first = voice.start(call(1));
    const repeat = voice.start(call(1, { requestId: "req-1-again" }));
    assert.deepEqual(await first, { outcome: "ready", workerMode: "started" });
    assert.deepEqual(await repeat, { outcome: "ready", workerMode: "started" });
    assert.equal(of("daemon.agent.voice_worker.start").length, 1, "one start");
    assert.equal(voiceWorkers().length, 2, "the agent's Worker and the voice Worker");
    // The same call id under another agent is not that call.
    assert.deepEqual(await voice.start(call(1, { agentId: "agent-2" })), { outcome: "failed" });
    assert.equal(of("daemon.agent.voice_worker.start").at(-1)!.refusal, "call_id_in_use");
    const own = workers.listWorkers("agent-1").find((worker) => worker.workerId === "voice-planted")!;
    assert.equal(own.entry, null);
    assert.deepEqual(own.holdings.map((held) => held.mode === "full" && held.object.target), ["#general:00000001"], "the call went to the voice Worker");
  } finally {
    await f.cleanup();
  }
});

test("a call whose end never comes ends at the longest call length, as if the server ended it", async () => {
  const f = await fixture();
  const { voice, of } = voiceOf(f, { extra: { maxCallMs: 30, endGraceMs: 20 } });
  try {
    await voice.start(call(1));
    await until(() => of("daemon.agent.voice_worker.end").length === 1, "the call's end");
    const [ended] = of("daemon.agent.voice_worker.end");
    assert.equal(ended!.ended_by, "max_call_length");
    assert.equal(ended!.how, "taken_back");
    assert.equal(of("daemon.worker.parent_sent").length, 1, "told it ended");
  } finally {
    await f.cleanup();
  }
});
