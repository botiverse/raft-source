// Start timeouts (2026-10, opencode free models queued or rate-limited): a
// runtime that spawns but never produces output was SIGTERMed every 2 minutes
// for hours. The spawn succeeded, so neither the daemon's spawn-fail backoff
// nor the server's failed-start breaker ever saw a failure.
//   - the timeout is reported as a typed `runtime_start_timeout` start failure;
//   - consecutive timeouts escalate the local backoff, which a successful spawn
//     (the spawn-time `active`) does not reset;
//   - the runtime's first output event (startup readiness) resets it and is
//     sent to the server as `agent:runtime:ready`;
//   - the turn span says why the start failed, without recording stderr.
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import type { ChildProcess } from "node:child_process";
import { readdirSync } from "node:fs";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { asAxSurfaceText, BasicTracer, type MachineToServerMessage, type Tracer } from "@botiverse/raft-shared";
import { LocalRotatingTraceSink } from "@botiverse/raft-trace-client";
import type { Event as KimiSdkEvent, KimiHarness, Session as KimiSession } from "@botiverse/kimi-code-sdk";
import { AgentProcessManager, runtimeStartTimeoutMs } from "./agentProcessManager";
import { setDaemonFetchImplForTests } from "./daemonFetch";
import type { ParsedEvent, RuntimeDriver, RuntimeSession, SpawnContext } from "./drivers/index";
import { KimiSdkDriver, KimiSdkRuntimeSession, type KimiSessionFactory } from "./drivers/kimi-sdk";
import {
  LAUNCH_RUNTIME_READINESS_TRANSITION_SPAN,
  assertLaunchReadinessPairing,
  type LaunchTransitionRow,
} from "./launchPhaseTransition";
import { promptConfig } from "./testing/promptFixture";
import type { AgentLifecycleRecords } from "./agentLifecycleRecord";
import { drainAgentManagerForTests } from "./testing/agentManagerTeardown";

const START_TIMEOUT_MS = 40;
const AGENT = "agent-timeout";
const MODEL = "opencode/mimo-v2.6-flash-free";

class FakeChild extends EventEmitter {
  exitCode: number | null = null;
  readonly signalCode = null;
  readonly stdout = new EventEmitter();
  readonly stderr = new EventEmitter();
  readonly stdin = { write: () => true };
  kill(): boolean {
    queueMicrotask(() => {
      this.exitCode = 0;
      this.emit("exit", 0, null);
      this.emit("close", 0, null);
    });
    return true;
  }
}

type BackoffState = { attempts: number; untilMs: number; reason: string | null };
type ManagerInternals = {
  agents: Map<string, unknown>;
  lifecycleRecords: AgentLifecycleRecords<BackoffState>;
  startTimeoutStreaks: Map<string, number>;
};
const internals = (manager: AgentProcessManager) => manager as unknown as ManagerInternals;

type Harness = {
  manager: AgentProcessManager;
  sent: MachineToServerMessage[];
  children: FakeChild[];
  driver: { launchedCliVersion?: string | null };
  events: Map<string, ParsedEvent[]>;
};

async function withManager(run: (h: Harness) => Promise<void>, options: { tracer?: Tracer } = {}): Promise<void> {
  const dataDir = await mkdtemp(path.join(os.tmpdir(), "raft-start-timeout-test-"));
  const previousTimeout = process.env.SLOCK_DAEMON_RUNTIME_START_TIMEOUT_MS;
  process.env.SLOCK_DAEMON_RUNTIME_START_TIMEOUT_MS = String(START_TIMEOUT_MS);
  const sent: MachineToServerMessage[] = [];
  const children: FakeChild[] = [];
  const events = new Map<string, ParsedEvent[]>();
  const driver: RuntimeDriver & { launchedCliVersion?: string | null } = {
    id: "opencode",
    lifecycle: { kind: "persistent", stdin: "direct", inFlightWake: "steer" },
    communication: { chat: "slock_cli", runtimeControl: "none" },
    session: { recovery: "resume_or_fresh", compaction: "reported", compactionFailure: "does_not_stick" } as const,
    model: { detectedModelsVerifiedAs: "suggestion_only" },
    supportsStdinNotification: true,
    busyDeliveryMode: "direct",
    supportsNativeStandingPrompt: true,
    buildSystemPrompt: () => asAxSurfaceText("standing"),
    spawn: () => {
      const child = new FakeChild();
      children.push(child);
      return { process: child as unknown as ChildProcess };
    },
    parseLine: (line) => events.get(line.trim()) ?? [],
    encodeStdinMessage: (text) => text,
  };
  const fetch = vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
    const url = String(input instanceof Request ? input.url : input);
    const method = init?.method ?? (input instanceof Request ? input.method : "GET");
    if (url.includes("/internal/computer/runners/") && method === "POST") {
      return Response.json({ apiKey: "sk_agent_start_timeout", credentialId: "start-timeout" }, { status: 201 });
    }
    if (url.includes("/internal/computer/runners/") && method === "DELETE") return new Response(null, { status: 204 });
    throw new Error(`Unexpected request: ${method} ${url}`);
  });
  setDaemonFetchImplForTests(fetch as never);
  const manager = new AgentProcessManager((msg) => sent.push(msg), "sk_machine_test", {
    dataDir, slockHome: dataDir, runtimeSessionHomeDir: dataDir,
    daemonVersion: "1.0.1-test", computerVersion: "2.0.1-test",
    serverUrl: "https://raft.example.test", driverResolver: () => driver,
    detectedRuntimeCliVersion: (runtimeId) => (runtimeId === "opencode" ? "1.14.0-detected" : undefined),
    ...(options.tracer ? { tracer: options.tracer } : {}),
  });
  try {
    await run({ manager, sent, children, driver, events });
  } finally {
    await drainAgentManagerForTests(manager);
    try {
      await manager.stopAll();
    } finally {
      fetch.mockRestore();
      setDaemonFetchImplForTests(undefined);
      if (previousTimeout === undefined) delete process.env.SLOCK_DAEMON_RUNTIME_START_TIMEOUT_MS;
      else process.env.SLOCK_DAEMON_RUNTIME_START_TIMEOUT_MS = previousTimeout;
      await rm(dataDir, { recursive: true, force: true });
    }
  }
}

const config = () => promptConfig({ name: AGENT, displayName: AGENT, runtime: "opencode", model: MODEL });

async function waitUntil(predicate: () => boolean, what: string, timeoutMs = 3_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

/** A server start (launch `launchId`) whose runtime never produces output: it times out and its process exits. */
async function startAndTimeOut(h: Harness, launchId: string): Promise<void> {
  const m = internals(h.manager);
  const before = m.startTimeoutStreaks.get(AGENT) ?? 0;
  await h.manager.startAgent(AGENT, config(), undefined, undefined, undefined, launchId);
  await waitUntil(() => !m.agents.has(AGENT) && (m.startTimeoutStreaks.get(AGENT) ?? 0) > before, `${launchId} to time out and exit`);
}

const statusFrames = (sent: MachineToServerMessage[], launchId: string) =>
  sent.filter((m): m is Extract<MachineToServerMessage, { type: "agent:status" }> => m.type === "agent:status" && m.launchId === launchId).map((m) => m.status);
const readyFrames = (sent: MachineToServerMessage[]) => sent.filter((m) => m.type === "agent:runtime:ready");

test("runtimes whose first event waits for the model's first token get 10 minutes to start; others keep 2; the env overrides both", () => {
  const previous = process.env.SLOCK_DAEMON_RUNTIME_START_TIMEOUT_MS;
  try {
    delete process.env.SLOCK_DAEMON_RUNTIME_START_TIMEOUT_MS;
    assert.equal(runtimeStartTimeoutMs("opencode"), 10 * 60_000);
    assert.equal(runtimeStartTimeoutMs("grok"), 10 * 60_000);
    assert.equal(runtimeStartTimeoutMs("antigravity"), 10 * 60_000);
    assert.equal(runtimeStartTimeoutMs("kimi-sdk"), 10 * 60_000);
    assert.equal(runtimeStartTimeoutMs("claude"), 2 * 60_000);
    assert.equal(runtimeStartTimeoutMs("gemini"), 2 * 60_000);
    process.env.SLOCK_DAEMON_RUNTIME_START_TIMEOUT_MS = "45000";
    assert.equal(runtimeStartTimeoutMs("opencode"), 45_000);
    assert.equal(runtimeStartTimeoutMs("kimi-sdk"), 45_000);
    assert.equal(runtimeStartTimeoutMs("claude"), 45_000);
  } finally {
    if (previous === undefined) delete process.env.SLOCK_DAEMON_RUNTIME_START_TIMEOUT_MS;
    else process.env.SLOCK_DAEMON_RUNTIME_START_TIMEOUT_MS = previous;
  }
});

test("an OpenCode start arms its start timer with OpenCode's own 10 minutes when the env sets none", async () => {
  await withManager(async (h) => {
    delete process.env.SLOCK_DAEMON_RUNTIME_START_TIMEOUT_MS;
    const timers = vi.spyOn(globalThis, "setTimeout");
    try {
      await h.manager.startAgent(AGENT, config(), undefined, undefined, undefined, "launch-default");
      const delays = timers.mock.calls.map(([, ms]) => ms);
      assert.ok(delays.includes(10 * 60_000), `start timer armed for 10 minutes; armed: ${delays.filter((ms) => typeof ms === "number" && ms >= 1_000).join(", ")}`);
      assert.ok(!delays.includes(2 * 60_000), "not the 2-minute default");
    } finally {
      timers.mockRestore();
    }
  });
});

test("a start timeout is reported as a typed runtime_start_timeout start failure, naming the model", async () => {
  await withManager(async (h) => {
    await startAndTimeOut(h, "launch-1");
    assert.deepEqual(statusFrames(h.sent, "launch-1"), ["active", "inactive"]);
    const failure = h.sent.find((m): m is Extract<MachineToServerMessage, { type: "agent:activity" }> =>
      m.type === "agent:activity" && m.detailKind === "runtime_unavailable" && m.launchId === "launch-1");
    assert.ok(failure, "a typed start-failure activity");
    assert.deepEqual(failure.spawnFailure, { reason: "runtime_start_timeout", model: MODEL, message: failure.detail });
    assert.equal(
      failure.detail,
      `OpenCode did not finish starting within 1 second. The selected model (${MODEL}, free tier) may be slow to respond, queued or rate-limited by its provider. Try again later, or switch to another model.`,
    );
    assert.equal(readyFrames(h.sent).length, 0, "no output, no readiness");
  });
});

test("consecutive start timeouts escalate the local backoff; the spawn-time active does not reset the count", async () => {
  await withManager(async (h) => {
    const m = internals(h.manager);
    const delays: number[] = [];
    for (let n = 1; n <= 3; n += 1) {
      await startAndTimeOut(h, `launch-${n}`);
      assert.equal(m.startTimeoutStreaks.get(AGENT), n);
      const backoff = m.lifecycleRecords.getSpawnFailBackoff(AGENT);
      assert.ok(backoff, `timeout ${n} enters the spawn-fail backoff`);
      assert.equal(backoff.attempts, n);
      assert.equal(backoff.reason, "runtime_start_timeout");
      delays.push(backoff.untilMs - Date.now());
      // The next server start spawns during the cooldown: its `active` is not
      // progress, so the count survives it.
    }
    assert.ok(delays[0] <= 1_000 && delays[1] > 1_000 && delays[1] <= 2_000 && delays[2] > 2_000 && delays[2] <= 4_000, `delays doubled: ${delays.join(", ")}`);
    assert.deepEqual(statusFrames(h.sent, "launch-3"), ["active", "inactive"], "each start did report active");
    assert.equal(readyFrames(h.sent).length, 0);
  });
}, 15_000);

test("after five start timeouts in a row the daemon stops restarting locally and leaves it to the server", async () => {
  await withManager(async (h) => {
    const m = internals(h.manager);
    for (let n = 1; n <= 5; n += 1) await startAndTimeOut(h, `launch-${n}`);
    assert.equal(m.startTimeoutStreaks.get(AGENT), 5);
    assert.equal(m.lifecycleRecords.getRestartSnapshot(AGENT), undefined, "no local restart config: the next start is the server's");
    assert.equal(m.lifecycleRecords.getSpawnFailBackoff(AGENT), undefined);
  });
}, 15_000);

test("the runtime's first output event resets the count and tells the server the launch is ready", async () => {
  await withManager(async (h) => {
    const m = internals(h.manager);
    await startAndTimeOut(h, "launch-1");
    await startAndTimeOut(h, "launch-2");
    assert.equal(m.startTimeoutStreaks.get(AGENT), 2);

    h.events.set("hello", [{ kind: "text", text: "hello" }]);
    await h.manager.startAgent(AGENT, config(), undefined, undefined, undefined, "launch-3");
    assert.equal(m.startTimeoutStreaks.get(AGENT), 2, "spawned and active, but no output yet");
    h.children.at(-1)!.stdout.emit("data", Buffer.from("hello\n"));
    await waitUntil(() => readyFrames(h.sent).length > 0, "agent:runtime:ready");
    assert.deepEqual(readyFrames(h.sent), [{ type: "agent:runtime:ready", agentId: AGENT, launchId: "launch-3" }]);
    assert.equal(m.startTimeoutStreaks.has(AGENT), false, "readiness ends the streak");
    // Still running past the timeout: readiness cleared it.
    await new Promise((resolve) => setTimeout(resolve, START_TIMEOUT_MS * 3));
    assert.ok(m.agents.has(AGENT));

    await h.manager.stopAgent(AGENT, { wait: true });
    await startAndTimeOut(h, "launch-4");
    assert.equal(m.startTimeoutStreaks.get(AGENT), 1, "counting starts over");
    assert.equal(m.lifecycleRecords.getSpawnFailBackoff(AGENT)?.attempts, 1);
  });
}, 15_000);

test("the turn span of a timed-out start carries the CLI version and why it failed, and the local sink keeps them", async () => {
  const machineDir = await mkdtemp(path.join(os.tmpdir(), "raft-start-timeout-trace-"));
  const sink = new LocalRotatingTraceSink({ machineDir, maxFileBytes: 4 * 1024 * 1024, maxFiles: 4 });
  try {
    await withManager(async (h) => {
      // Runtime output the classifier recognises; the stderr text itself is never recorded.
      h.driver.launchedCliVersion = "1.14.2";
      await h.manager.startAgent(AGENT, config(), undefined, undefined, undefined, "launch-rl");
      h.children.at(-1)!.stderr.emit("data", Buffer.from("Error: 429 Too Many Requests: rate limit exceeded for model\n"));
      await waitUntil(() => internals(h.manager).startTimeoutStreaks.get(AGENT) === 1, "the rate-limited start to time out");
      // No output at all: the timeout's own value, and the daemon's detected version.
      h.driver.launchedCliVersion = undefined;
      await startAndTimeOut(h, "launch-quiet");
    }, { tracer: new BasicTracer({ sink }) });

    const turns: Array<Record<string, unknown>> = [];
    const dir = path.join(machineDir, "traces");
    for (const name of readdirSync(dir)) {
      for (const line of (await readFile(path.join(dir, name), "utf8")).split("\n").filter(Boolean)) {
        const record = JSON.parse(line) as { name?: string; attrs?: Record<string, unknown> };
        if (record.name === "daemon.runtime.turn" && record.attrs?.outcome === "runtime-start-failed") turns.push(record.attrs);
      }
    }
    const byLaunch = (launchId: string) => turns.find((attrs) => attrs.launch_id === launchId);
    const rateLimited = byLaunch("launch-rl");
    const quiet = byLaunch("launch-quiet");
    assert.ok(rateLimited && quiet, `both turn spans on disk (${turns.length})`);
    assert.equal(rateLimited.runtime_cli_version, "1.14.2");
    assert.equal(rateLimited.runtime_exit_reason, "RateLimitError");
    assert.equal(rateLimited.stderr_present, true);
    assert.equal(rateLimited.stderr_lines_count, 1);
    assert.equal(quiet.runtime_cli_version, "1.14.0-detected");
    assert.equal(quiet.runtime_exit_reason, "runtime_start_timeout");
    assert.equal(quiet.stderr_present, false);
    assert.equal(quiet.stderr_lines_count, 0);
    assert.ok(!JSON.stringify(turns).includes("Too Many Requests"), "stderr text never reaches the trace");
  } finally {
    await rm(machineDir, { recursive: true, force: true });
  }
}, 15_000);

function makeInProcessSessionDriver(options: {
  id: string;
  startupReadiness?: "first_event" | "initial_turn";
  onStart?: (emit: (event: ParsedEvent) => void) => void;
}) {
  const sessions: Array<{ emit: (event: ParsedEvent) => void; stopped: boolean }> = [];
  const driver: RuntimeDriver = {
    id: options.id,
    lifecycle: { kind: "persistent", stdin: "direct", inFlightWake: "steer" },
    communication: { chat: "slock_cli", runtimeControl: "none" },
    session: { recovery: "resume_or_fresh", compaction: "reported", compactionFailure: "does_not_stick" } as const,
    model: { detectedModelsVerifiedAs: "suggestion_only" },
    ...(options.startupReadiness ? { startupReadiness: options.startupReadiness } : {}),
    supportsStdinNotification: true,
    busyDeliveryMode: "direct",
    supportsNativeStandingPrompt: true,
    buildSystemPrompt: () => asAxSurfaceText("standing"),
    createSession: () => {
      const ee = new EventEmitter();
      const handle = {
        emit: (event: ParsedEvent) => { ee.emit("runtime_event", event); },
        stopped: false,
      };
      sessions.push(handle);
      let closed = false;
      const runtimeSession: RuntimeSession = {
        descriptor: {
          transport: "sdk",
          lifecycle: "sdk_session",
          stdout: { channel: "diagnostic" },
          input: { initial: "start", idle: "sdk_prompt", busy: "sdk_steer" },
          readiness: "sdk_ready",
          turnBoundary: "sdk_event",
          startPolicy: "immediate",
          inFlightWake: "steer",
          busyDelivery: "direct",
          postTurn: "keep_alive",
        },
        pid: undefined,
        currentSessionId: "sess-inproc-1",
        exitCode: null,
        signalCode: null,
        get closed() { return closed; },
        isAlive: () => undefined,
        on: (event, cb) => { ee.on(event, cb as (...args: unknown[]) => void); },
        start: async () => {
          options.onStart?.(handle.emit);
          return { ok: true, acceptedAs: "prompt" };
        },
        send: () => ({ ok: true, acceptedAs: "steer" }),
        stop: async () => {
          handle.stopped = true;
          if (!closed) {
            closed = true;
            ee.emit("exit", { code: 0, signal: "SIGTERM" });
            ee.emit("close", { code: 0, signal: "SIGTERM" });
          }
        },
      };
      return runtimeSession;
    },
    spawn: async () => { throw new Error("in-process session only"); },
    parseLine: () => [],
    encodeStdinMessage: () => null,
  };
  return { driver, sessions };
}

test("#proj-runtime:#132: KimiSdkDriver + KimiSdkRuntimeSession use 10m initial_turn readiness so synchronous session_init and dropped turn lifecycle events do not bypass startup timeout", async () => {
  const previousTimeout = process.env.SLOCK_DAEMON_RUNTIME_START_TIMEOUT_MS;
  let machineDir: string | undefined;
  let dataDir: string | undefined;
  let manager: AgentProcessManager | undefined;
  const fetch = vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
    const url = String(input instanceof Request ? input.url : input);
    const method = init?.method ?? (input instanceof Request ? input.method : "GET");
    if (url.includes("/internal/computer/runners/") && method === "POST") {
      return Response.json({ apiKey: "sk_agent_kimi_timeout", credentialId: "kimi-timeout" }, { status: 201 });
    }
    if (url.includes("/internal/computer/runners/") && method === "DELETE") return new Response(null, { status: 204 });
    throw new Error(`Unexpected request: ${method} ${url}`);
  });
  setDaemonFetchImplForTests(fetch as never);

  try {
    machineDir = await mkdtemp(path.join(os.tmpdir(), "raft-kimi-timeout-"));
    dataDir = await mkdtemp(path.join(os.tmpdir(), "raft-kimi-timeout-data-"));
    const sink = new LocalRotatingTraceSink({ machineDir, maxFileBytes: 4 * 1024 * 1024, maxFiles: 4 });
    const sent: MachineToServerMessage[] = [];

    type FakeKimiHandle = {
      emit: (event: KimiSdkEvent) => void;
      cancelled: boolean;
      disposed: boolean;
    };
    const handles: FakeKimiHandle[] = [];
    const sessionFactory: KimiSessionFactory = async (_ctx, sessionId) => {
      const listeners = new Set<(event: KimiSdkEvent) => void>();
      const handle: FakeKimiHandle = {
        emit: (event) => {
          for (const listener of listeners) listener(event);
        },
        cancelled: false,
        disposed: false,
      };
      handles.push(handle);
      const fakeSession = {
        id: sessionId,
        setApprovalHandler() {},
        onEvent(listener: (event: KimiSdkEvent) => void) {
          listeners.add(listener);
          return () => listeners.delete(listener);
        },
        // Never resolves on its own, mirroring a hung Moonshot upstream request.
        prompt() {
          return new Promise<void>(() => {});
        },
        steer() {
          return Promise.resolve();
        },
        cancel() {
          handle.cancelled = true;
          return Promise.resolve();
        },
        dispose() {
          handle.disposed = true;
          return Promise.resolve();
        },
      } as unknown as KimiSession;
      return {
        harness: { close: () => Promise.resolve() } as unknown as KimiHarness,
        session: fakeSession,
        wrapperPath: path.join(dataDir!, "fake-raft-wrapper"),
      };
    };

    class TestKimiSdkDriver extends KimiSdkDriver {
      override createSession(ctx: SpawnContext): RuntimeSession {
        return new KimiSdkRuntimeSession(ctx, () => {}, sessionFactory);
      }
    }
    const driver = new TestKimiSdkDriver();
    assert.equal(driver.startupReadiness, "initial_turn");

    manager = new AgentProcessManager((msg) => sent.push(msg), "sk_machine_test", {
      dataDir,
      slockHome: dataDir,
      runtimeSessionHomeDir: dataDir,
      daemonVersion: "1.0.1-test",
      computerVersion: "2.0.1-test",
      serverUrl: "https://raft.example.test",
      driverResolver: () => driver,
      tracer: new BasicTracer({ sink }),
    });

    // 0. Default timeout when env is unset: Kimi SDK arms 10 minutes (model-first-token), not 2.
    delete process.env.SLOCK_DAEMON_RUNTIME_START_TIMEOUT_MS;
    const timers = vi.spyOn(globalThis, "setTimeout");
    try {
      await manager.startAgent(
        AGENT,
        promptConfig({ name: "Jony", runtime: "kimi-sdk", model: "kimi-code/k3.1-pro-highspeed", sessionId: "sess-kimi-0" }),
        undefined,
        undefined,
        undefined,
        "launch-kimi-default-10m",
      );
      const delays = timers.mock.calls.map(([, ms]) => ms);
      assert.ok(delays.includes(10 * 60_000), `kimi-sdk start timer armed for 10m; armed: ${delays.filter((ms) => typeof ms === "number" && ms >= 1_000).join(", ")}`);
      assert.ok(!delays.includes(2 * 60_000), "kimi-sdk must not use the 2-minute default");
    } finally {
      timers.mockRestore();
    }
    await manager.stopAgent(AGENT);

    // 1. Hung start: KimiSdkRuntimeSession.start() emits session_init synchronously, then dropped
    //    turn lifecycle events arrive while prompt() hangs -> must NOT mark ready and must time out.
    process.env.SLOCK_DAEMON_RUNTIME_START_TIMEOUT_MS = String(START_TIMEOUT_MS);
    await manager.startAgent(
      AGENT,
      promptConfig({ name: "Jony", runtime: "kimi-sdk", model: "kimi-code/k3.1-pro-highspeed", sessionId: "sess-kimi-1" }),
      undefined,
      undefined,
      undefined,
      "launch-kimi-hang",
    );
    const hangHandle = handles[1]!;
    hangHandle.emit({ type: "turn.started", agentId: "main", sessionId: "sess-kimi-1", turnId: 1 } as unknown as KimiSdkEvent);
    hangHandle.emit({ type: "turn.step.started", agentId: "main", sessionId: "sess-kimi-1", turnId: 1, step: 1 } as unknown as KimiSdkEvent);
    hangHandle.emit({ type: "turn.step.retrying", agentId: "main", sessionId: "sess-kimi-1", turnId: 1, step: 1 } as unknown as KimiSdkEvent);

    await waitUntil(
      () => sent.some((m) => m.type === "agent:activity" && m.detailKind === "runtime_unavailable" && m.launchId === "launch-kimi-hang"),
      "kimi-sdk startup timeout",
    );
    const failed = sent.find(
      (m): m is Extract<MachineToServerMessage, { type: "agent:activity" }> =>
        m.type === "agent:activity" && m.detailKind === "runtime_unavailable" && m.launchId === "launch-kimi-hang",
    )!;
    assert.equal(failed.spawnFailure?.reason, "runtime_start_timeout");
    assert.equal(hangHandle.cancelled, true, "hung KimiSdkRuntimeSession was cancelled by startup timeout");
    assert.equal(readyFrames(sent).length, 0, "session_init + dropped turn events never emitted agent:runtime:ready");

    // 2. Healthy start: real model thinking.delta arrives after session_init -> ready and stays alive.
    await manager.startAgent(
      AGENT,
      promptConfig({ name: "Jony", runtime: "kimi-sdk", model: "kimi-code/k3.1-pro-highspeed", sessionId: "sess-kimi-1" }),
      undefined,
      undefined,
      undefined,
      "launch-kimi-ok",
    );
    const okHandle = handles[2]!;
    okHandle.emit({ type: "thinking.delta", agentId: "main", sessionId: "sess-kimi-1", delta: "checking" } as unknown as KimiSdkEvent);
    await waitUntil(() => readyFrames(sent).some((f) => f.launchId === "launch-kimi-ok"), "kimi-sdk runtime ready");
    await new Promise((resolve) => setTimeout(resolve, START_TIMEOUT_MS * 3));
    assert.equal(okHandle.cancelled, false, "healthy KimiSdkRuntimeSession stays running past timeout");

    const rows: LaunchTransitionRow[] = [];
    for (const name of readdirSync(path.join(machineDir, "traces"))) {
      for (const line of (await readFile(path.join(machineDir, "traces", name), "utf8")).split("\n").filter(Boolean)) {
        const record = JSON.parse(line) as { name?: string; attrs?: Record<string, unknown> };
        if (record.name === LAUNCH_RUNTIME_READINESS_TRANSITION_SPAN) {
          rows.push({ name: record.name, attrs: record.attrs ?? {} });
        }
      }
    }
    assertLaunchReadinessPairing("kimi-sdk-startup-readiness", rows);
    const stopClose = rows.find((r) => r.attrs.agent_launch_id === "launch-kimi-default-10m" && r.attrs.transition_kind === "close");
    const hangClose = rows.find((r) => r.attrs.agent_launch_id === "launch-kimi-hang" && r.attrs.transition_kind === "close");
    const okClose = rows.find((r) => r.attrs.agent_launch_id === "launch-kimi-ok" && r.attrs.transition_kind === "close");
    assert.equal(stopClose?.attrs.close_result, "terminal");
    assert.equal(hangClose?.attrs.close_result, "timeout");
    assert.equal(okClose?.attrs.close_result, "advanced");
  } finally {
    try {
      if (manager) {
        await drainAgentManagerForTests(manager);
        await manager.stopAll();
      }
    } finally {
      fetch.mockRestore();
      setDaemonFetchImplForTests(undefined);
      if (previousTimeout === undefined) delete process.env.SLOCK_DAEMON_RUNTIME_START_TIMEOUT_MS;
      else process.env.SLOCK_DAEMON_RUNTIME_START_TIMEOUT_MS = previousTimeout;
      if (dataDir) await rm(dataDir, { recursive: true, force: true });
      if (machineDir) await rm(machineDir, { recursive: true, force: true });
    }
  }
}, 15_000);

test("#proj-runtime:#132: first_event driver that satisfies readiness synchronously in start() does not open an orphaned readiness transition", async () => {
  const previousTimeout = process.env.SLOCK_DAEMON_RUNTIME_START_TIMEOUT_MS;
  let machineDir: string | undefined;
  let dataDir: string | undefined;
  let manager: AgentProcessManager | undefined;
  const fetch = vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
    const url = String(input instanceof Request ? input.url : input);
    const method = init?.method ?? (input instanceof Request ? input.method : "GET");
    if (url.includes("/internal/computer/runners/") && method === "POST") {
      return Response.json({ apiKey: "sk_agent_sync_ready", credentialId: "sync-ready" }, { status: 201 });
    }
    if (url.includes("/internal/computer/runners/") && method === "DELETE") return new Response(null, { status: 204 });
    throw new Error(`Unexpected request: ${method} ${url}`);
  });
  setDaemonFetchImplForTests(fetch as never);

  try {
    machineDir = await mkdtemp(path.join(os.tmpdir(), "raft-sync-ready-trace-"));
    dataDir = await mkdtemp(path.join(os.tmpdir(), "raft-sync-ready-data-"));
    const sink = new LocalRotatingTraceSink({ machineDir, maxFileBytes: 4 * 1024 * 1024, maxFiles: 4 });
    process.env.SLOCK_DAEMON_RUNTIME_START_TIMEOUT_MS = String(START_TIMEOUT_MS);
    const sent: MachineToServerMessage[] = [];

    const { driver } = makeInProcessSessionDriver({
      id: "pi-sdk",
      startupReadiness: "first_event",
      onStart: (emit) => {
        emit({ kind: "session_init", sessionId: "sess-inproc-1" });
      },
    });
    manager = new AgentProcessManager((msg) => sent.push(msg), "sk_machine_test", {
      dataDir,
      slockHome: dataDir,
      runtimeSessionHomeDir: dataDir,
      daemonVersion: "1.0.1-test",
      computerVersion: "2.0.1-test",
      serverUrl: "https://raft.example.test",
      driverResolver: () => driver,
      tracer: new BasicTracer({ sink }),
    });

    await manager.startAgent(
      AGENT,
      promptConfig({ name: "PiAgent", runtime: "pi-sdk", model: "openai/gpt-5", sessionId: "sess-inproc-1" }),
      undefined,
      undefined,
      undefined,
      "launch-sync-ready",
    );
    assert.equal(readyFrames(sent).length, 1);

    const rows: LaunchTransitionRow[] = [];
    for (const name of readdirSync(path.join(machineDir, "traces"))) {
      for (const line of (await readFile(path.join(machineDir, "traces", name), "utf8")).split("\n").filter(Boolean)) {
        const record = JSON.parse(line) as { name?: string; attrs?: Record<string, unknown> };
        if (record.name === LAUNCH_RUNTIME_READINESS_TRANSITION_SPAN) {
          rows.push({ name: record.name, attrs: record.attrs ?? {} });
        }
      }
    }
    assert.equal(rows.length, 0, "no orphaned readiness wait enter emitted when already ready");
  } finally {
    try {
      if (manager) {
        await drainAgentManagerForTests(manager);
        await manager.stopAll();
      }
    } finally {
      fetch.mockRestore();
      setDaemonFetchImplForTests(undefined);
      if (previousTimeout === undefined) delete process.env.SLOCK_DAEMON_RUNTIME_START_TIMEOUT_MS;
      else process.env.SLOCK_DAEMON_RUNTIME_START_TIMEOUT_MS = previousTimeout;
      if (dataDir) await rm(dataDir, { recursive: true, force: true });
      if (machineDir) await rm(machineDir, { recursive: true, force: true });
    }
  }
}, 15_000);
