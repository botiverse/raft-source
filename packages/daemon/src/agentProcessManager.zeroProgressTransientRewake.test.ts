import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import type { ChildProcess } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { asAxSurfaceText, type AgentMessage } from "@botiverse/raft-shared";
import { AgentProcessManager } from "./agentProcessManager";
import { setDaemonFetchImplForTests } from "./daemonFetch";
import type { ParsedEvent, RuntimeDriver } from "./drivers/index";
import {
  buildZeroProgressTransientRewakePrompt,
  ZERO_PROGRESS_TRANSIENT_REWAKE_MAX_ORIGINAL_CHARS,
  zeroProgressTransientRewakeReason,
} from "./runtimeErrorDeliveryPolicy";
import { promptConfig } from "./testing/promptFixture";
import { drainAgentManagerForTests } from "./testing/agentManagerTeardown";

const AGENT = "agent-rewake-test";

class FakeChild extends EventEmitter {
  exitCode: number | null = null;
  readonly signalCode = null;
  readonly stdout = new EventEmitter();
  readonly stderr = new EventEmitter();
  readonly writes: string[] = [];
  readonly stdin = { write: (chunk: unknown) => { this.writes.push(String(chunk)); return true; } };
  kill(): boolean {
    queueMicrotask(() => this.end(0));
    return true;
  }
  end(code: number): void {
    if (this.exitCode !== null) return;
    this.exitCode = code;
    this.emit("exit", code, null);
    this.emit("close", code, null);
  }
}

let seq = 0;
function msg(content: string): AgentMessage {
  seq += 1;
  return {
    channel_id: "channel-1",
    channel_name: "general",
    channel_type: "channel",
    sender_id: "user-1",
    sender_name: "alice",
    sender_type: "human",
    content,
    timestamp: "2026-12-02T00:00:00.000Z",
    message_id: `m-rewake-${seq}`,
    seq,
  };
}

async function settle(): Promise<void> {
  await Promise.resolve();
  await Promise.resolve();
  await Promise.resolve();
}

type Harness = {
  manager: AgentProcessManager;
  children: FakeChild[];
  events: Array<{ name: string; attrs: Record<string, unknown> }>;
  emit: (events: ParsedEvent[]) => Promise<void>;
};

async function withManager(run: (h: Harness) => Promise<void>): Promise<void> {
  const dataDir = await mkdtemp(path.join(os.tmpdir(), "raft-rewake-test-"));
  const children: FakeChild[] = [];
  const parsed = new Map<string, ParsedEvent[]>();
  const driver: RuntimeDriver = {
    id: "prompt-test",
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
    parseLine: (line) => parsed.get(line) ?? [],
    encodeStdinMessage: (text) => text,
  };
  const fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
    const url = String(input instanceof Request ? input.url : input);
    const method = init?.method ?? (input instanceof Request ? input.method : "GET");
    if (url.includes("/internal/computer/runners/") && method === "POST") {
      return Response.json({ apiKey: "sk_agent_rewake_test", credentialId: "rewake-test" }, { status: 201 });
    }
    if (url.includes("/internal/computer/runners/") && method === "DELETE") {
      return new Response(null, { status: 204 });
    }
    throw new Error(`Unexpected request: ${method} ${url}`);
  });
  setDaemonFetchImplForTests(fetchSpy as never);
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval", "Date"] });
  const manager = new AgentProcessManager(() => {}, "sk_machine_test", {
    dataDir,
    slockHome: dataDir,
    runtimeSessionHomeDir: dataDir,
    daemonVersion: "1.0.1-test",
    computerVersion: "2.0.1-test",
    serverUrl: "https://raft.example.test",
    driverResolver: () => driver,
    runtimeErrorDeliveryBackoff: { baseMs: 1_000, jitterRatio: 0 },
    zeroProgressTransientRewake: { baseMs: 1_000, jitterRatio: 0 },
    runtimeStartScheduler: { minStartIntervalMs: 0 },
  });
  const events: Array<{ name: string; attrs: Record<string, unknown> }> = [];
  const internal = manager as unknown as {
    recordDaemonEvent: (name: string, attrs: Record<string, unknown>, ...rest: unknown[]) => void;
  };
  const recordDaemonEvent = internal.recordDaemonEvent.bind(manager);
  internal.recordDaemonEvent = (name, attrs, ...rest) => {
    events.push({ name, attrs });
    recordDaemonEvent(name, attrs, ...rest);
  };
  let line = 0;
  const emit = async (parsedEvents: ParsedEvent[]) => {
    const key = `line-${line++}`;
    parsed.set(key, parsedEvents);
    children.at(-1)!.stdout.emit("data", Buffer.from(`${key}\n`));
    await settle();
  };
  try {
    await run({ manager, children, events, emit });
  } finally {
    vi.useRealTimers();
    await drainAgentManagerForTests(manager);
    try {
      await manager.stopAll();
    } finally {
      fetchSpy.mockRestore();
      setDaemonFetchImplForTests(undefined);
      await rm(dataDir, { recursive: true, force: true });
    }
  }
}

test("#triage:#744 zeroProgressTransientRewakeReason enforces strict transient-only and zero-progress rules", () => {
  const base = { turnHadProgress: false, alreadyAutoRewoken: false };

  // Strictly transient classes qualify.
  assert.equal(zeroProgressTransientRewakeReason({ ...base, errorClass: "ProviderConnectionError" }), "provider_connection_error");
  assert.equal(zeroProgressTransientRewakeReason({ ...base, errorClass: "ProviderStreamError" }), "provider_stream_error");
  assert.equal(zeroProgressTransientRewakeReason({ ...base, errorClass: "ProviderServerError" }), "provider_server_error");
  assert.equal(zeroProgressTransientRewakeReason({ ...base, errorClass: "TimeoutError" }), "provider_timeout");
  assert.equal(zeroProgressTransientRewakeReason({ ...base, errorClass: "RateLimitError" }), "transient_rate_limit");
  assert.equal(zeroProgressTransientRewakeReason({ ...base, errorClass: "RuntimeError", oarFailure: "rate_limited" }), "transient_rate_limit");
  assert.equal(zeroProgressTransientRewakeReason({ ...base, errorClass: "RuntimeError", oarFailure: "overloaded" }), "transient_rate_limit");
  assert.equal(zeroProgressTransientRewakeReason({ ...base, errorClass: "RuntimeError", oarFailure: "provider" }), "provider_server_error");
  assert.equal(zeroProgressTransientRewakeReason({ ...base, errorClass: "TimeoutError", oarFailure: "unknown" }), "provider_timeout");

  // Non-transient classes, auth, billing, quota, refusal, progress, and second attempt are rejected.
  for (const errorClass of [
    "AuthError",
    "BillingError",
    "ModelConfigError",
    "InputTooLargeError",
    "MessageTooLargeError",
    "OperationAbortedError",
    "NotFoundError",
    "LauncherError",
    "ProviderApiError",
    "RuntimeError",
  ]) {
    assert.equal(zeroProgressTransientRewakeReason({ ...base, errorClass }), null, errorClass);
  }
  for (const oarFailure of [
    "auth",
    "quota",
    "billing",
    "model_unavailable",
    "input_too_large",
    "model_refused",
    "invalid_request",
    "runtime_exited",
    "limit_reached",
    "output_schema",
  ]) {
    assert.equal(zeroProgressTransientRewakeReason({ ...base, errorClass: "ProviderServerError", oarFailure }), null, oarFailure);
  }
  assert.equal(zeroProgressTransientRewakeReason({ ...base, errorClass: "RateLimitError", providerLimit: { kind: "quota_exhausted" } }), null);
  assert.equal(zeroProgressTransientRewakeReason({ ...base, errorClass: "RateLimitError", rawMessage: "API usage limit reached" }), null);
  assert.equal(zeroProgressTransientRewakeReason({ ...base, errorClass: "TimeoutError", turnHadProgress: true }), null);
  assert.equal(zeroProgressTransientRewakeReason({ ...base, errorClass: "TimeoutError", alreadyAutoRewoken: true }), null);
  assert.equal(zeroProgressTransientRewakeReason({ ...base, errorClass: "TimeoutError", modelRefusal: true }), null);
  assert.equal(zeroProgressTransientRewakeReason({ ...base, errorClass: "TimeoutError", credentialInvalid: true }), null);
  assert.equal(zeroProgressTransientRewakeReason({ ...base, errorClass: "TimeoutError", stickyOrTerminal: true }), null);
  assert.equal(zeroProgressTransientRewakeReason({ ...base, errorClass: "TimeoutError", interruptedOrExited: true }), null);

  // Prompt builder keeps bounded original input and falls back on empty, oversized, or already-prefixed input.
  assert.match(buildZeroProgressTransientRewakePrompt("hello world"), /Retrying that input once:\n\nhello world$/);
  assert.match(buildZeroProgressTransientRewakePrompt(null), /raft inbox check/);
  assert.match(
    buildZeroProgressTransientRewakePrompt("x".repeat(ZERO_PROGRESS_TRANSIENT_REWAKE_MAX_ORIGINAL_CHARS + 1)),
    /raft inbox check/,
  );
  assert.match(
    buildZeroProgressTransientRewakePrompt("[Raft runtime recovery] already prefixed"),
    /raft inbox check/,
  );
});

test("#triage:#744 APM re-wakes once after backoff on zero-progress transient failure and stops if the retry also fails", async () => {
  await withManager(async ({ manager, children, events, emit }) => {
    await manager.startAgent(AGENT, promptConfig({ transientFailureAutoRewake: true }));
    await emit([{ kind: "session_init", sessionId: "sess-1" }, { kind: "text", text: "ready" }, { kind: "turn_end" }]);
    const child = children[0]!;
    const beforeWrites = child.writes.length;

    manager.deliverMessage(AGENT, msg("please check status"), {});
    await settle();
    assert.equal(child.writes.length, beforeWrites + 1);

    // First turn fails with zero output and zero tool calls (TimeoutError).
    await emit([{ kind: "error", message: "Request timed out after 30000ms" }, { kind: "turn_end" }]);
    assert.equal(child.writes.length, beforeWrites + 1, "must wait for backoff before re-waking");
    assert.equal(events.filter((e) => e.name === "daemon.agent.zero_progress_transient_rewake.scheduled").length, 1);

    await vi.advanceTimersByTimeAsync(1_000);
    await settle();
    assert.equal(child.writes.length, beforeWrites + 2, "must auto-rewake once after backoff");
    assert.match(child.writes.at(-1)!, /\[Raft runtime recovery\]/);
    assert.match(child.writes.at(-1)!, /please check status/);

    // Retried turn also fails with a transient error -> must STOP (max 1 auto-rewake).
    await emit([{ kind: "error", message: "API Error: 503 Service Unavailable" }, { kind: "turn_end" }]);
    await vi.advanceTimersByTimeAsync(10_000);
    await settle();
    assert.equal(child.writes.length, beforeWrites + 2, "must not re-wake a second time for the same failed turn");
    assert.equal(events.filter((e) => e.name === "daemon.agent.zero_progress_transient_rewake.scheduled").length, 1);
  });
});

test("#triage:#744 APM does not auto-rewake when turn produced text or tool calls, or on auth/quota/unclassified errors", async () => {
  await withManager(async ({ manager, children, events, emit }) => {
    await manager.startAgent(AGENT, promptConfig({ transientFailureAutoRewake: true }));
    await emit([{ kind: "session_init", sessionId: "sess-1" }, { kind: "text", text: "ready" }, { kind: "turn_end" }]);
    const child = children[0]!;

    // Partial text output before transient error -> NO auto-rewake.
    let before = child.writes.length;
    manager.deliverMessage(AGENT, msg("partial text"), {});
    await settle();
    await emit([{ kind: "text", text: "halfway" }, { kind: "error", message: "Request timed out" }, { kind: "turn_end" }]);
    await vi.advanceTimersByTimeAsync(5_000);
    await settle();
    assert.equal(child.writes.length, before + 1, "no re-wake after partial text");

    // Tool call before transient error -> NO auto-rewake.
    before = child.writes.length;
    manager.deliverMessage(AGENT, msg("ran tool"), {});
    await settle();
    await emit([{ kind: "tool_call", name: "bash", input: "echo hi" }, { kind: "error", message: "API Error: 503 Service Unavailable" }, { kind: "turn_end" }]);
    await vi.advanceTimersByTimeAsync(5_000);
    await settle();
    assert.equal(child.writes.length, before + 1, "no re-wake after tool call");

    // Plain unclassified RuntimeError -> NO auto-rewake.
    before = child.writes.length;
    manager.deliverMessage(AGENT, msg("unknown fail"), {});
    await settle();
    await emit([{ kind: "error", message: "something weird happened" }, { kind: "turn_end" }]);
    await vi.advanceTimersByTimeAsync(5_000);
    await settle();
    assert.equal(child.writes.length, before + 1, "no re-wake on unclassified RuntimeError");

    // Quota exhausted -> NO auto-rewake.
    before = child.writes.length;
    manager.deliverMessage(AGENT, msg("quota fail"), {});
    await settle();
    await emit([
      {
        kind: "error",
        message: "Usage limit reached",
        providerLimit: { kind: "quota_exhausted", resetsAt: new Date(Date.now() + 60 * 60_000).toISOString() },
      },
      { kind: "turn_end" },
    ]);
    await vi.advanceTimersByTimeAsync(5_000);
    await settle();
    assert.equal(child.writes.length, before + 1, "no re-wake on quota_exhausted");
    assert.equal(events.filter((e) => e.name === "daemon.agent.zero_progress_transient_rewake.scheduled").length, 0);
  });
});

test("#triage:#744 APM cancels pending auto-rewake if a new message arrives during backoff, and allows thinking-only transient recovery", async () => {
  await withManager(async ({ manager, children, events, emit }) => {
    await manager.startAgent(AGENT, promptConfig({ transientFailureAutoRewake: true }));
    await emit([{ kind: "session_init", sessionId: "sess-1" }, { kind: "text", text: "ready" }, { kind: "turn_end" }]);
    const child = children[0]!;

    // Thinking-only (zero text, zero tool calls) + stream error -> eligible for single re-wake,
    // then cancelled cleanly when a new human message arrives before backoff elapses.
    const before = child.writes.length;
    manager.deliverMessage(AGENT, msg("first ask"), {});
    await settle();
    await emit([
      { kind: "thinking", text: "reasoning..." },
      { kind: "error", message: "stream closed before response.completed" },
      { kind: "turn_end" },
    ]);
    assert.equal(events.filter((e) => e.name === "daemon.agent.zero_progress_transient_rewake.scheduled").length, 1);

    await vi.advanceTimersByTimeAsync(300);
    manager.deliverMessage(AGENT, msg("follow up"), {});
    await settle();
    assert.equal(
      events.filter((e) => e.name === "daemon.agent.zero_progress_transient_rewake.cancelled" && e.attrs.cancel_reason === "incoming_message").length,
      1,
    );

    // Advance past both backoff and rewake timer: only the new message wakes the agent, no duplicate recovery prompt.
    await vi.advanceTimersByTimeAsync(5_000);
    await settle();
    const recoveryWrites = child.writes.slice(before).filter((w) => w.includes("[Raft runtime recovery]"));
    assert.equal(recoveryWrites.length, 0, "cancelled auto-rewake must never fire after incoming message");
  });
});

test("#triage:#744 APM interruptTurn cancels pending auto-rewake while idle, and structured auth providerError blocks rewake", async () => {
  await withManager(async ({ manager, children, events, emit }) => {
    await manager.startAgent(AGENT, promptConfig({ transientFailureAutoRewake: true }));
    await emit([{ kind: "session_init", sessionId: "sess-1" }, { kind: "text", text: "ready" }, { kind: "turn_end" }]);
    const child = children[0]!;

    // Schedule auto-rewake, then interrupt while idle during backoff -> must cancel.
    let before = child.writes.length;
    manager.deliverMessage(AGENT, msg("ask before interrupt"), {});
    await settle();
    await emit([{ kind: "error", message: "Request timed out" }, { kind: "turn_end" }]);
    assert.equal(events.filter((e) => e.name === "daemon.agent.zero_progress_transient_rewake.scheduled").length, 1);

    await manager.interruptTurn(AGENT);
    await vi.advanceTimersByTimeAsync(5_000);
    await settle();
    assert.equal(child.writes.length, before + 1, "interruptTurn during backoff must cancel pending auto-rewake");
    assert.equal(
      events.filter((e) => e.name === "daemon.agent.zero_progress_transient_rewake.cancelled" && e.attrs.cancel_reason === "interrupted").length,
      1,
    );

    // Structured auth providerError whose message text mentions "timeout" must NOT auto-rewake.
    before = child.writes.length;
    manager.deliverMessage(AGENT, msg("structured auth"), {});
    await settle();
    await emit([
      {
        kind: "error",
        message: "upstream request timeout while checking token",
        providerError: { codes: ["authentication_error"] },
      },
      { kind: "turn_end" },
    ]);
    await vi.advanceTimersByTimeAsync(5_000);
    await settle();
    assert.equal(child.writes.length, before + 1, "structured auth providerError must not trigger auto-rewake");
  });
});

test("#triage:#744 APM transient_failure_auto_rewake flag is default off and toggles live via applyServerFeatures without restarting", async () => {
  await withManager(async ({ manager, children, events, emit }) => {
    await manager.startAgent(AGENT, promptConfig());
    await emit([{ kind: "session_init", sessionId: "sess-1" }, { kind: "text", text: "ready" }, { kind: "turn_end" }]);
    const child = children[0]!;

    // Default off -> transient zero-progress error does NOT schedule auto-rewake.
    let before = child.writes.length;
    manager.deliverMessage(AGENT, msg("flag off ask"), {});
    await settle();
    await emit([{ kind: "error", message: "Request timed out after 30000ms" }, { kind: "turn_end" }]);
    await vi.advanceTimersByTimeAsync(5_000);
    await settle();
    assert.equal(child.writes.length, before + 1, "flag off must not schedule auto-rewake");
    assert.equal(events.filter((e) => e.name === "daemon.agent.zero_progress_transient_rewake.scheduled").length, 0);

    // Enable live via server features -> no process restart, next transient failure schedules and fires once.
    manager.applyServerFeatures({ transientFailureAutoRewake: true });
    await settle();
    assert.equal(children.length, 1, "toggling transientFailureAutoRewake must not restart the running session");

    before = child.writes.length;
    manager.deliverMessage(AGENT, msg("flag on ask"), {});
    await settle();
    await emit([{ kind: "error", message: "Request timed out after 30000ms" }, { kind: "turn_end" }]);
    assert.equal(events.filter((e) => e.name === "daemon.agent.zero_progress_transient_rewake.scheduled").length, 1);

    // Disable live during backoff -> cancels pending timer cleanly with no restart.
    manager.applyServerFeatures({});
    await settle();
    assert.equal(children.length, 1, "disabling transientFailureAutoRewake must not restart the running session");
    assert.equal(
      events.filter((e) => e.name === "daemon.agent.zero_progress_transient_rewake.cancelled" && e.attrs.cancel_reason === "flag_disabled").length,
      1,
    );
    await vi.advanceTimersByTimeAsync(5_000);
    await settle();
    assert.equal(child.writes.length, before + 1, "cancelled auto-rewake must not fire after flag disabled");
  });
});

test("#triage:#744 APM reschedules auto-rewake once when backoff extends past scheduled fire time and still stops if the retry fails", async () => {
  await withManager(async ({ manager, children, events, emit }) => {
    await manager.startAgent(AGENT, promptConfig({ transientFailureAutoRewake: true }));
    await emit([{ kind: "session_init", sessionId: "sess-1" }, { kind: "text", text: "ready" }, { kind: "turn_end" }]);
    const child = children[0]!;
    const before = child.writes.length;

    manager.deliverMessage(AGENT, msg("rate limited ask"), {});
    await settle();
    await emit([{ kind: "error", message: "Request timed out after 30000ms" }, { kind: "turn_end" }]);
    assert.equal(events.filter((e) => e.name === "daemon.agent.zero_progress_transient_rewake.scheduled").length, 1);

    // Simulate a shared provider transient rate limit whose wait extends 2_500ms past the scheduled fire time.
    const internal = manager as unknown as {
      agents: Map<string, { runtimeErrorDeliveryBackoff: { kind: string; untilMs: number; attempts: number; reason: string; timer: null } }>;
    };
    const ap = internal.agents.get(AGENT)!;
    ap.runtimeErrorDeliveryBackoff = {
      kind: "backing_off",
      attempts: 1,
      reason: "rate_limited",
      untilMs: Date.now() + 3_500,
      timer: null,
    };

    // Original 1_000ms timer fires -> sees extended backoff (2_500ms left > 500ms), reschedules ONCE instead of dropping.
    await vi.advanceTimersByTimeAsync(1_000);
    await settle();
    assert.equal(child.writes.length, before + 1, "must wait for extended backoff instead of firing early");
    assert.equal(events.filter((e) => e.name === "daemon.agent.zero_progress_transient_rewake.rescheduled").length, 1);
    assert.equal(events.filter((e) => e.name === "daemon.agent.zero_progress_transient_rewake.scheduled").length, 1);

    // Extended wait finishes -> fires the single recovery wake.
    await vi.advanceTimersByTimeAsync(2_500);
    await settle();
    assert.equal(child.writes.length, before + 2, "rescheduled auto-rewake must fire once when extended backoff ends");
    assert.match(child.writes.at(-1)!, /\[Raft runtime recovery\]/);
    assert.match(child.writes.at(-1)!, /rate limited ask/);

    // Retried turn also fails -> still counts as the same single re-wake and stops.
    await emit([{ kind: "error", message: "API Error: 503 Service Unavailable" }, { kind: "turn_end" }]);
    await vi.advanceTimersByTimeAsync(10_000);
    await settle();
    assert.equal(child.writes.length, before + 2, "must not re-wake a second time after rescheduled retry fails");
  });
});
