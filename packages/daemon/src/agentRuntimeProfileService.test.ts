// The runtime profile every agent host shares (agentRuntimeProfileService.ts):
// how one is built for an agent, and its pushes. The host is faked: the legacy
// host's wiring is agentProcessManager.runtimeProfile.test.ts, core's (both
// hosts) core.test.ts.
//
// RED proof: answer an unbound report with null and the refusal assertion
// fails; send an unbound push anyway (or throw) and the drop assertions fail;
// read the runtime session home, the running process instance or the tracer
// once at bind time instead of per profile and the matching assertion fails;
// build a hosted or stopped profile from the held session instead of the
// one passed and the content assertions fail.

import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { noopTracer, type AgentConfig, type MachineToServerMessage, type Tracer } from "@botiverse/raft-shared";
import { AgentRuntimeProfileService, type AgentRuntimeProfileHost, type HeldRuntimeProfile } from "./agentRuntimeProfileService";

const DATA_DIR = path.join(path.sep, "data", "agents");
const RAFT_HOME = path.join(path.sep, "data");

function config(runtime: string, model: string): AgentConfig {
  return { name: "a", runtime, model, reasoningEffort: "high" } as unknown as AgentConfig;
}

type Frame = Extract<MachineToServerMessage, { type: "agent:runtime_profile" }>;

function host(overrides: Partial<AgentRuntimeProfileHost> = {}) {
  const frames: Frame[] = [];
  const bound: AgentRuntimeProfileHost = {
    heldProfile: () => null,
    runningProcessInstanceId: () => undefined,
    runtimeSessionHomeDir: () => path.join(path.sep, "home", "u"),
    sendToServer: (frame) => { frames.push(frame as Frame); },
    tracer: () => noopTracer,
    ...overrides,
  };
  return { bound, frames };
}

function service(): AgentRuntimeProfileService {
  return new AgentRuntimeProfileService({ dataDir: DATA_DIR, slockHome: RAFT_HOME });
}

test("unbound, a report refuses and every push is dropped", () => {
  const s = service();
  assert.throws(() => s.report("a"), /no agent host bound/);
  assert.doesNotThrow(() => s.send("a", "session_init"));
  assert.doesNotThrow(() => s.sendFor("a", config("claude", "sonnet"), "s", "l", "stop"));
  assert.doesNotThrow(() => s.sendHosted("a", { config: config("claude", "sonnet"), sessionId: "s", launchId: "l", processInstanceId: "p" }, "session_init"));
});

test("report: what the host holds, with the workspace and the launch; null when it holds none", () => {
  const s = service();
  const held: HeldRuntimeProfile = { config: config("codex", "gpt-5"), sessionId: null, launchId: "launch-1", runtimeHomeDir: null, processInstanceId: undefined };
  const { bound } = host({ heldProfile: (agentId) => (agentId === "a" ? held : null) });
  s.bindHost(bound);
  assert.equal(s.report("none"), null);
  assert.deepEqual(s.report("a"), {
    agentId: "a",
    launchId: "launch-1",
    facts: {
      runtime: "codex",
      model: "gpt-5",
      reasoningEffort: "high",
      executionMode: "byoc",
      workspacePathRef: { label: "workspace", path: path.join(DATA_DIR, "a"), reachable: true },
      sessionRef: null,
    },
  });
});

test("send: the held profile as an agent:runtime_profile frame with its source; nothing when none is held", () => {
  const s = service();
  const { bound, frames } = host({
    heldProfile: (agentId) => (agentId === "a" ? { config: config("claude", "sonnet"), sessionId: null, launchId: "launch-a", runtimeHomeDir: null, processInstanceId: undefined } : null),
  });
  s.bindHost(bound);
  s.send("none", "turn_end");
  assert.equal(frames.length, 0);
  s.send("a", "turn_end");
  assert.equal(frames.length, 1);
  const frame = frames[0]!;
  assert.equal(frame.type, "agent:runtime_profile");
  assert.equal(frame.agentId, "a");
  assert.equal(frame.launchId, "launch-a");
  assert.equal(frame.source, "turn_end");
  assert.equal(frame.facts.model, "sonnet");
  assert.equal(typeof frame.traceparent, "string");
});

test("sendFor and sendHosted build from what is passed, not what is held; a missing launch is left out", () => {
  const s = service();
  const { bound, frames } = host({
    heldProfile: () => ({ config: config("claude", "held"), sessionId: null, launchId: "held", runtimeHomeDir: null, processInstanceId: undefined }),
  });
  s.bindHost(bound);
  s.sendFor("a", config("codex", "stopped"), null, null, "stop");
  s.sendHosted("b", { config: config("claude", "oar"), sessionId: null, launchId: "launch-oar", processInstanceId: "pi-oar" }, "session_init");
  assert.deepEqual(frames.map((f) => [f.agentId, f.facts.model, f.launchId, f.source]), [
    ["a", "stopped", undefined, "stop"],
    ["b", "oar", "launch-oar", "session_init"],
  ]);
});

test("the session ref takes the passed process instance, else the running process's; settings and tracer are read per profile", async () => {
  const dataDir = await mkdtemp(path.join(os.tmpdir(), "slock-runtime-profile-service-"));
  try {
    const s = new AgentRuntimeProfileService({ dataDir, slockHome: dataDir });
    let home = path.join(dataDir, "home-first");
    let running: string | undefined = "pi-running";
    let passed: string | undefined;
    const spans: string[] = [];
    const tracerNamed = (name: string): Tracer => ({
      ...noopTracer,
      startSpan: (...args: Parameters<Tracer["startSpan"]>) => {
        spans.push(`${name}:${args[0]}`);
        return noopTracer.startSpan(...args);
      },
    }) as Tracer;
    let tracer = tracerNamed("t1");
    const sessionId = "11111111-2222-4333-8444-555555555555";
    const { bound } = host({
      heldProfile: () => ({ config: config("claude", "sonnet"), sessionId, launchId: "l", runtimeHomeDir: null, processInstanceId: passed }),
      runningProcessInstanceId: () => running,
      runtimeSessionHomeDir: () => home,
      tracer: () => tracer,
    });
    s.bindHost(bound);
    // No native transcript: the ref is the daemon's handoff file, which records the join keys and the searched home.
    const handoff = async () => {
      const ref = s.report("a")!.facts.sessionRef as { path: string };
      const lines = (await readFile(ref.path, "utf8")).trim().split("\n");
      return JSON.parse(lines[lines.length - 1]!) as { processInstanceId: string | null; launchId: string | null; searchedPaths: string[] };
    };
    let line = await handoff();
    assert.equal(line.processInstanceId, "pi-running", "no instance passed: the running process's");
    assert.equal(line.launchId, "l");
    assert.ok(line.searchedPaths.some((p) => p.startsWith(path.join(dataDir, "home-first"))));
    passed = "pi-passed";
    assert.equal((await handoff()).processInstanceId, "pi-passed", "the passed instance wins");
    passed = undefined;
    running = undefined;
    home = path.join(dataDir, "home-second");
    line = await handoff();
    assert.equal(line.processInstanceId, null);
    assert.ok(line.searchedPaths.some((p) => p.startsWith(path.join(dataDir, "home-second"))), "the runtime session home is read per profile");
    s.send("a", "session_init");
    tracer = tracerNamed("t2");
    s.send("a", "session_init");
    assert.deepEqual(spans, ["t1:daemon.runtime_profile.report.sent", "t2:daemon.runtime_profile.report.sent"]);
  } finally {
    await rm(dataDir, { recursive: true, force: true });
  }
});
