// Server features stop window (#proj-deploy:#68): an agent that is idle when
// a server features answer drifts its session is stopped a random 0..10
// minutes later (SERVER_FEATURES_IDLE_STOP_MAX_DELAY_MS), not at once, so one
// flag change does not stop (and revoke the runner credential of) every idle
// agent of every Computer within the same 30 s. A wake inside the window
// starts the agent directly on the new config: it is stopped before the wake
// reaches it, and the wake restarts it, never a turn on the old prompt.
//
// RED proof: drop the window's wake hook in routeDelivery
// (endServerFeaturesStopWindow) and the wake test's message is written into
// the old process; drop openServerFeaturesStopWindow and the idle agent is
// stopped at once; drop the hold in reconcileSpec and the sweep stops it
// inside its window.
// Helpers are slimmed copies per this repo's APM test convention (see
// agentProcessManager.serverFeatures.test.ts).

import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type { ChildProcess } from "node:child_process";
import { asAxSurfaceText, type AgentConfig, type AgentMessage, type AxSurfaceText, type MachineToServerMessage } from "@botiverse/raft-shared";
import { AgentProcessManager } from "./agentProcessManager";
import type { RuntimeDriver, SpawnContext, SpawnResult, ParsedEvent } from "./drivers/index";
import { releaseAgentManagerForTests } from "./testing/agentManagerTeardown";

class FakeChildProcess extends EventEmitter {
  stdout = new EventEmitter();
  stderr = new EventEmitter();
  readonly stdinWrites: string[] = [];
  stdin = { write: (chunk: string) => { this.stdinWrites.push(chunk); return true; } };
  kills = 0;

  constructor(private readonly deferExit: boolean) {
    super();
  }

  get killed(): boolean {
    return this.kills > 0;
  }

  kill(): boolean {
    this.kills += 1;
    if (!this.deferExit) this.exitNow();
    return true;
  }

  /** SIGTERM, as the daemon sends: node reports code 143 with the signal. */
  exitNow(): void {
    this.emit("exit", 143, "SIGTERM");
    this.emit("close", 143, "SIGTERM");
  }
}

interface FakeDriverOptions {
  /** A per-turn runtime (gemini, cursor, copilot, opencode): a process per turn, ended at its end. */
  perTurn?: boolean;
  supportsSubagents?: boolean;
  supportsNativeStandingPrompt?: boolean;
  /** kill() leaves the process running until the test calls exitNow(). */
  deferExit?: boolean;
}

class FakeClaudeDriver implements RuntimeDriver {
  readonly acceptsStdinDuringCompaction = true;
  readonly id = "claude";
  readonly lifecycle: RuntimeDriver["lifecycle"];
  readonly communication = { chat: "slock_cli", runtimeControl: "none" } as const;
  readonly session = { recovery: "resume_or_fresh", compaction: "reported", compactionFailure: "does_not_stick" } as const;
  readonly model = { detectedModelsVerifiedAs: "launchable" } as const;
  readonly supportsStdinNotification = true;
  readonly busyDeliveryMode = "direct" as const;
  readonly liveSessionReadyAt = "turn_end" as const;
  readonly supportsNativeStandingPrompt: boolean;
  readonly terminateProcessOnTurnEnd: boolean;
  readonly supportsSubagents: boolean;
  readonly spawnCalls: SpawnContext[] = [];
  readonly processes: FakeChildProcess[] = [];
  readonly parsedLines = new Map<string, ParsedEvent[]>();
  failNextSpawn = false;
  /** Called while the manager is starting the process: it is registered, the start has not committed. */
  onSpawn: ((ctx: SpawnContext) => void) | null = null;

  constructor(private readonly options: FakeDriverOptions = {}) {
    this.terminateProcessOnTurnEnd = options.perTurn === true;
    this.lifecycle = options.perTurn
      ? { kind: "per_turn", start: "immediate", exit: "terminate_on_turn_end", inFlightWake: "spawn_new" }
      : { kind: "persistent", stdin: "direct", inFlightWake: "steer" };
    this.supportsSubagents = options.supportsSubagents === true;
    this.supportsNativeStandingPrompt = options.supportsNativeStandingPrompt ?? true;
  }

  spawn(ctx: SpawnContext): SpawnResult {
    const onSpawn = this.onSpawn;
    this.onSpawn = null;
    onSpawn?.(ctx);
    if (this.failNextSpawn) {
      this.failNextSpawn = false;
      throw new Error("spawn failed (test)");
    }
    this.spawnCalls.push(ctx);
    const child = new FakeChildProcess(this.options.deferExit === true);
    this.processes.push(child);
    return { process: child as unknown as ChildProcess };
  }

  parseLine(line: string): ParsedEvent[] {
    return this.parsedLines.get(line) ?? [];
  }

  encodeStdinMessage(text?: string): string | null {
    return text ? JSON.stringify({ text }) : null;
  }

  buildSystemPrompt(): AxSurfaceText {
    return asAxSurfaceText("claude standing prompt");
  }
}

function makeConfig(overrides: Partial<AgentConfig> = {}): AgentConfig {
  return {
    name: "claude-agent",
    displayName: "Claude Agent",
    description: "test agent",
    model: "sonnet",
    runtime: "claude",
    reasoningEffort: null,
    envVars: null,
    sessionId: null,
    serverUrl: "http://localhost:3001",
    authToken: "sk_machine_test",
    agentCredentialKey: "sk_agent_test",
    // No credential id: a stop would revoke it over the network.
    agentCredentialId: null,
    ...overrides,
  };
}

type Ctx = { driver: FakeClaudeDriver; manager: AgentProcessManager; events: Array<{ name: string; attrs: Record<string, unknown> }>; sent: MachineToServerMessage[]; homeDir: string; windows: WindowClock };

/** The stop window's randomness and timers, in the test's hands: `random` picks each length; `fire` ends the open window. */
interface WindowClock {
  options: { random: () => number; setTimeout: (callback: () => void, ms: number) => unknown; clearTimeout: (handle: unknown) => void };
  /** Windows opened and not yet ended or cancelled. */
  pending: Map<number, { callback: () => void; ms: number }>;
  opened: number[];
  fire(): void;
}

function windowClock(random: () => number): WindowClock {
  let next = 0;
  const pending: WindowClock["pending"] = new Map();
  const opened: number[] = [];
  return {
    pending,
    opened,
    options: {
      random,
      setTimeout: (callback, ms) => { next += 1; pending.set(next, { callback, ms }); opened.push(ms); return next; },
      clearTimeout: (handle) => { pending.delete(handle as number); },
    },
    fire() {
      assert.equal(pending.size, 1, "one window open");
      const [handle, timer] = [...pending.entries()][0]!;
      pending.delete(handle);
      timer.callback();
    },
  };
}

async function withManager(
  fn: (ctx: Ctx) => Promise<void>,
  driver = new FakeClaudeDriver(),
  extra: {
    runtimeStartScheduler?: { maxConcurrentStarts?: number; minStartIntervalMs?: number };
    slockHome?: string;
    fetchImpl?: (input: string, init?: RequestInit) => Promise<Response>;
    connectedServerId?: () => string | null;
    queuedInputSettleMs?: number;
  } = {},
): Promise<void> {
  const dataDir = await mkdtemp(path.join(os.tmpdir(), "slock-server-features-window-test-"));
  // Half the window by default: 5 minutes.
  const windowClockRef = windowClock(() => 0.5);
  const sent: MachineToServerMessage[] = [];
  const manager = new AgentProcessManager(
    (msg) => sent.push(msg),
    "sk_machine_test",
    { dataDir, serverUrl: "https://daemon.example.com", driverResolver: () => driver, runtimeSessionHomeDir: dataDir, serverFeaturesStopWindow: windowClockRef.options, ...extra },
  );
  const events: Ctx["events"] = [];
  const recordDaemonEvent = (manager as any).recordDaemonEvent.bind(manager);
  (manager as any).recordDaemonEvent = (name: string, attrs: Record<string, unknown> = {}, ...rest: unknown[]) => {
    events.push({ name, attrs });
    return recordDaemonEvent(name, attrs, ...rest);
  };
  try {
    await fn({ driver, manager, events, sent, homeDir: dataDir, windows: windowClockRef });
  } finally {
    await releaseAgentManagerForTests(manager);
    await rm(dataDir, { recursive: true, force: true });
  }
}


const flush = () => new Promise((resolve) => setImmediate(resolve));
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** A Claude session transcript where the sweep's background gates read it. */
async function writeTranscript(ctx: Ctx, sessionId: string, body = ""): Promise<string> {
  const dir = path.join(ctx.homeDir, ".claude", "projects", "-workspace-agent");
  await mkdir(dir, { recursive: true });
  const file = path.join(dir, `${sessionId}.jsonl`);
  await writeFile(file, `${JSON.stringify({ type: "assistant", timestamp: new Date().toISOString() })}\n${body}`);
  return file;
}

async function startIdle(ctx: Ctx, agentId: string, config: Partial<AgentConfig>, transcript = true) {
  if (transcript) await writeTranscript(ctx, `session-${agentId}`);
  await ctx.manager.startAgent(agentId, makeConfig({ sessionId: `session-${agentId}`, ...config }));
  const ap = (ctx.manager as any).agents.get(agentId);
  ap.sessionId = `session-${agentId}`;
  (ctx.manager as any).commitApmIdleState(agentId, ap, true);
  return ap;
}

function restartSnapshot(manager: AgentProcessManager, agentId: string) {
  return (manager as any).lifecycleRecords.getRestartSnapshot(agentId) as { config: AgentConfig; sessionId: string | null } | undefined;
}

function message(seq: number): AgentMessage {
  return {
    seq,
    message_id: `msg-${seq}`,
    channel_id: "channel-general",
    channel_name: "general",
    channel_type: "channel",
    sender_name: "someone",
    sender_type: "human",
    content: `hello ${seq}`,
    timestamp: new Date().toISOString(),
  } as AgentMessage;
}

const featuresStops = (ctx: Ctx) => ctx.events.filter((event) => event.name === "daemon.agent.spec_restart_stop").map((event) => event.attrs);

/** The runtime ends a turn (a parsed `turn_end` on the agent's live process). */
function emitTurnEnd(ctx: Ctx, agentId: string, child = ctx.driver.processes.at(-1)!): void {
  const line = `turn-end-${agentId}-${ctx.driver.parsedLines.size}`;
  ctx.driver.parsedLines.set(line, [{ kind: "turn_end", sessionId: `session-${agentId}` }]);
  child.stdout.emit("data", Buffer.from(`${line}\n`));
}

const STOP_WINDOW_MAX_MS = 10 * 60_000;

test("the window is 10 minutes long, next to the refresh delay", async () => {
  const { SERVER_FEATURES_IDLE_STOP_MAX_DELAY_MS, SERVER_FEATURES_REFRESH_MAX_DELAY_MS } = await import("./serverFeaturesRefresh");
  assert.equal(SERVER_FEATURES_IDLE_STOP_MAX_DELAY_MS, STOP_WINDOW_MAX_MS);
  assert.equal(SERVER_FEATURES_REFRESH_MAX_DELAY_MS, 30_000);
});

test("an idle agent is not stopped at the answer: its stop waits a random part of the window, then stops it the cold-idle way", async () => {
  await withManager(async (ctx) => {
    const ap = await startIdle(ctx, "agent-idle", { enabledApps: [] });
    const child = ctx.driver.processes[0]!;
    ctx.manager.applyServerFeatures({ enabledApps: ["artifacts"] });
    assert.deepEqual(ctx.windows.opened, [STOP_WINDOW_MAX_MS / 2], "random 0.5 of 10 minutes");
    assert.deepEqual(ap.config.enabledApps, ["artifacts"], "the live config takes the values at once");
    // Neither the sweep nor a later identical answer stops it, or opens a second window.
    await (ctx.manager as any).sweepColdIdleRuntimes();
    ctx.manager.applyServerFeatures({ enabledApps: ["artifacts"] });
    await sleep(20);
    assert.equal(child.killed, false, "held in its window");
    assert.equal(ctx.windows.opened.length, 1, "a later answer joins the window");
    assert.deepEqual(featuresStops(ctx), []);

    ctx.windows.fire();
    assert.equal(child.kills, 1, "stopped when its window ends");
    assert.equal(ap.gatedSteering.expectedTerminationReason, "cold_idle_recycle");
    assert.deepEqual(featuresStops(ctx).map((stop) => [stop.drift, stop.trigger]), [["features", "server_features_window"]]);
    await flush();
    assert.deepEqual(restartSnapshot(ctx.manager, "agent-idle")?.config.enabledApps, ["artifacts"]);
  });
});

test("a message inside the window: the old process is stopped before it is told, and the agent starts on the new config with it", async () => {
  await withManager(async (ctx) => {
    const ap = await startIdle(ctx, "agent-woken", { enabledApps: [] });
    ap.sessionReadyForDelivery = true;
    const starts: Array<{ config: AgentConfig; wake: AgentMessage | undefined }> = [];
    // Record the restart without running it (it would mint a runner credential).
    (ctx.manager as any).startAgent = async (_agentId: string, config: AgentConfig, wake?: AgentMessage) => { starts.push({ config, wake }); };
    const child = ctx.driver.processes[0]!;
    ctx.manager.applyServerFeatures({ enabledApps: ["artifacts"] });
    assert.equal(ctx.windows.pending.size, 1, "precondition: the stop waits in its window");
    assert.equal(child.killed, false);
    const writesBefore = child.stdinWrites.length;

    assert.equal(await ctx.manager.deliverMessage("agent-woken", message(1)), true);
    assert.equal(child.stdinWrites.length, writesBefore, "nothing written to the old process: no turn on the old prompt");
    assert.equal(child.kills, 1, "stopped by the wake");
    assert.equal(ctx.windows.pending.size, 0, "the wake ended the window");
    assert.deepEqual(featuresStops(ctx).map((stop) => [stop.drift, stop.trigger]), [["features", "delivery_arrived"]]);

    child.exitNow();
    await flush();
    assert.equal(starts.length, 1, "the message starts the agent at the old process's close");
    assert.equal(starts[0]!.wake?.seq, 1, "with that message");
    assert.deepEqual(starts[0]!.config.enabledApps, ["artifacts"], "on the new config");
    assert.equal(starts[0]!.config.sessionId, "session-agent-woken", "the session is kept");
  }, new FakeClaudeDriver({ deferExit: true }));
});

test("a busy agent opens no window: it is stopped at its turn end, as before", async () => {
  await withManager(async (ctx) => {
    await writeTranscript(ctx, "session-busy");
    await ctx.manager.startAgent("agent-busy", makeConfig({ sessionId: "session-busy", enabledApps: [] }));
    const child = ctx.driver.processes[0]!;
    ctx.manager.applyServerFeatures({ enabledApps: ["artifacts"] });
    assert.equal(ctx.windows.opened.length, 0);
    assert.equal(child.killed, false, "not under a running turn");
    emitTurnEnd(ctx, "agent-busy");
    assert.equal(child.kills, 1);
    assert.deepEqual(featuresStops(ctx).map((stop) => stop.trigger), ["turn_end"]);
  });
});

test("a change undone inside the window ends it: nothing is stopped", async () => {
  await withManager(async (ctx) => {
    await startIdle(ctx, "agent-undone", { enabledApps: [] });
    const child = ctx.driver.processes[0]!;
    ctx.manager.applyServerFeatures({ enabledApps: ["artifacts"] });
    assert.equal(ctx.windows.pending.size, 1);
    ctx.manager.applyServerFeatures({ enabledApps: [] });
    assert.equal(ctx.windows.pending.size, 0, "cancelled");
    await (ctx.manager as any).sweepColdIdleRuntimes();
    await sleep(20);
    assert.equal(child.killed, false);
    assert.deepEqual(featuresStops(ctx), []);
  });
});

test("another drift inside the window stops the agent as before; the window ends with the process", async () => {
  await withManager(async (ctx) => {
    const ap = await startIdle(ctx, "agent-other", { enabledApps: [] });
    const child = ctx.driver.processes[0]!;
    ctx.manager.applyServerFeatures({ enabledApps: ["artifacts"] });
    assert.equal(ctx.windows.pending.size, 1);
    // A model change pushed for the agent (a desired-spec signal): not held by the window.
    ap.config = { ...ap.config, model: "opus" };
    (ctx.manager as any).reconcile("agent-other", ap, "signal");
    assert.equal(child.kills, 1, "stopped at once for the other drift");
    await flush();
    assert.equal(ctx.windows.pending.size, 0, "the window ended with the process");
  });
});

test("an explicit stop and the daemon's shutdown end the window", async () => {
  await withManager(async (ctx) => {
    await startIdle(ctx, "agent-a", { enabledApps: [] });
    await startIdle(ctx, "agent-b", { enabledApps: [] });
    ctx.manager.applyServerFeatures({ enabledApps: ["artifacts"] });
    assert.equal(ctx.windows.pending.size, 2);
    await ctx.manager.stopAgent("agent-a");
    assert.equal(ctx.windows.pending.size, 1, "agent-a's window went with its stop");
    await ctx.manager.stopAll();
    assert.equal(ctx.windows.pending.size, 0, "none outlives the shutdown");
  });
});

test("an idle task reminder inside the window is not written to the old process", async () => {
  await withManager(async (ctx) => {
    const ap = await startIdle(ctx, "agent-reminded", { enabledApps: [] });
    ap.sessionReadyForDelivery = true;
    const child = ctx.driver.processes[0]!;
    ctx.manager.applyServerFeatures({ enabledApps: ["artifacts"] });
    const writes = child.stdinWrites.length;
    assert.equal(await ctx.manager.deliverIdleNotice("agent-reminded", "a reminder"), "busy");
    assert.equal(child.stdinWrites.length, writes);
    assert.equal(ctx.windows.pending.size, 1, "a reminder is no wake: the window runs on");
  });
});

test("a runtime notice inside the window is not written to the old process: it waits for the start on the new config", async () => {
  await withManager(async (ctx) => {
    const ap = await startIdle(ctx, "agent-noticed", { enabledApps: [] });
    ap.sessionReadyForDelivery = true;
    const starts: Array<{ config: AgentConfig; wake: AgentMessage | undefined }> = [];
    (ctx.manager as any).startAgent = async (_agentId: string, config: AgentConfig, wake?: AgentMessage) => { starts.push({ config, wake }); };
    const child = ctx.driver.processes[0]!;
    ctx.manager.applyServerFeatures({ enabledApps: ["artifacts"] });
    const writes = child.stdinWrites.length;
    assert.equal(await ctx.manager.deliverRuntimeProfileNotification("agent-noticed", "key-1", "daemon_release_notice", "release notice"), true);
    await sleep(20);
    assert.equal(child.stdinWrites.length, writes, "nothing written to the old process");
    assert.equal(child.kills, 1, "stopped by the notice");
    assert.equal(ctx.windows.pending.size, 0);

    child.exitNow();
    await flush();
    assert.equal(starts.length, 1, "the queued notice starts the agent at the close");
    assert.deepEqual(starts[0]!.config.enabledApps, ["artifacts"], "on the new config");
    assert.equal(starts[0]!.wake?.content, "release notice");
  }, new FakeClaudeDriver({ deferExit: true }));
});

test("a Retry inside the window is not run in the old process: it waits for the start its stop makes", async () => {
  await withManager(async (ctx) => {
    const ap = await startIdle(ctx, "agent-retried", { enabledApps: [] });
    ap.sessionReadyForDelivery = true;
    const child = ctx.driver.processes[0]!;
    ctx.manager.applyServerFeatures({ enabledApps: ["artifacts"] });
    const writes = child.stdinWrites.length;
    const outcome = await ctx.manager.retryFailedTurn("agent-retried", { type: "agent:retry-turn", agentId: "agent-retried", turnId: "turn-1", targets: [] } as any);
    assert.equal(outcome, "queued_until_ready");
    assert.equal(child.stdinWrites.length, writes, "nothing written to the old process");
    assert.equal(child.kills, 1, "stopped by the Retry");
    assert.equal((ctx.manager as any).pendingClosedFailedTurnRetries.get("agent-retried")?.turnId, "turn-1", "kept for the next start");
  }, new FakeClaudeDriver({ deferExit: true }));
});
