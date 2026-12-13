import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import type { ChildProcess } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import {
  asAxSurfaceText,
  type AgentMessage,
  type AgentRetryTurnStartedFrame,
  type AgentTurnFailedFrame,
  type MachineToServerMessage,
} from "@botiverse/raft-shared";
import { AgentProcessManager } from "./agentProcessManager";
import { samePendingDelivery } from "./agentInboxDeliveryDebt";
import { DeliveryConsumptionWatch } from "./deliveryConsumptionWatch";
import { setDaemonFetchImplForTests } from "./daemonFetch";
import type { ParsedEvent, RuntimeDriver } from "./drivers/index";
import { promptConfig } from "./testing/promptFixture";
import { drainAgentManagerForTests } from "./testing/agentManagerTeardown";

const AGENT = "11111111-1111-4111-8111-111111111111";
const CH1 = "22222222-2222-4222-8222-222222222222";
const CH2 = "33333333-3333-4333-8333-333333333333";
const M1 = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const M2 = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
const TURN_RETRY = "cccccccc-cccc-4ccc-8ccc-cccccccccccc";
const TURN_RETRY_2 = "dddddddd-dddd-4ddd-8ddd-dddddddddddd";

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
function chatMsg(content: string, messageId = M1, channelId = CH1, channelName = "general"): AgentMessage {
  seq += 1;
  return {
    channel_id: channelId,
    channel_name: channelName,
    channel_type: "channel",
    sender_id: "user-1",
    sender_name: "alice",
    sender_type: "human",
    content,
    timestamp: "2026-12-02T00:00:00.000Z",
    message_id: messageId,
    seq,
  };
}

async function settle(): Promise<void> {
  await Promise.resolve();
  await Promise.resolve();
  await Promise.resolve();
}

async function waitForChildSpawn(h: Harness, expectedCount: number, timeoutMs = 5_000): Promise<void> {
  const deadlineNs = process.hrtime.bigint() + BigInt(timeoutMs) * 1_000_000n;
  let advancedFakeMs = 0;
  while (h.children.length < expectedCount && process.hrtime.bigint() < deadlineNs) {
    if (advancedFakeMs < 200) {
      await vi.advanceTimersByTimeAsync(10);
      advancedFakeMs += 10;
    }
    await new Promise<void>((r) => setImmediate(r));
  }
}

type Harness = {
  manager: AgentProcessManager;
  children: FakeChild[];
  spawnedPrompts: string[];
  sent: MachineToServerMessage[];
  turnFailedFrames: () => AgentTurnFailedFrame[];
  retryStartedFrames: () => AgentRetryTurnStartedFrame[];
  emit: (events: ParsedEvent[]) => Promise<void>;
};

async function withManager(
  run: (h: Harness) => Promise<void>,
  driverOverrides: Partial<RuntimeDriver> = {},
): Promise<void> {
  const dataDir = await mkdtemp(path.join(os.tmpdir(), "raft-ftn-legacy-"));
  const children: FakeChild[] = [];
  const spawnedPrompts: string[] = [];
  const sent: MachineToServerMessage[] = [];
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
    spawn: (ctx) => {
      spawnedPrompts.push(ctx.prompt);
      const child = new FakeChild();
      children.push(child);
      return { process: child as unknown as ChildProcess };
    },
    parseLine: (line) => parsed.get(line) ?? [],
    encodeStdinMessage: (text) => text,
    ...driverOverrides,
  };
  const fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
    const url = String(input instanceof Request ? input.url : input);
    const method = init?.method ?? (input instanceof Request ? input.method : "GET");
    if (url.includes("/internal/computer/runners/") && method === "POST") {
      return Response.json({ apiKey: "sk_agent_ftn_test", credentialId: "ftn-test" }, { status: 201 });
    }
    if (url.includes("/internal/computer/runners/") && method === "DELETE") {
      return new Response(null, { status: 204 });
    }
    throw new Error(`Unexpected request: ${method} ${url}`);
  });
  setDaemonFetchImplForTests(fetchSpy as never);
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval", "Date"] });
  const manager = new AgentProcessManager((frame) => { sent.push(frame); }, "sk_machine_test", {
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
  let line = 0;
  const emit = async (parsedEvents: ParsedEvent[]) => {
    const key = `line-${line++}`;
    parsed.set(key, parsedEvents);
    children.at(-1)!.stdout.emit("data", Buffer.from(`${key}\n`));
    await settle();
  };
  try {
    await run({
      manager,
      children,
      spawnedPrompts,
      sent,
      turnFailedFrames: () => sent.filter((f): f is AgentTurnFailedFrame => f.type === "agent:turn_failed"),
      retryStartedFrames: () => sent.filter((f): f is AgentRetryTurnStartedFrame => f.type === "agent:retry_turn_started"),
      emit,
    });
  } finally {
    await drainAgentManagerForTests(manager);
    vi.useRealTimers();
    setDaemonFetchImplForTests(undefined);
    fetchSpy.mockRestore();
    await rm(dataDir, { recursive: true, force: true });
  }
}

test("#proj-runtime:#139 legacy host emits agent:turn_failed only when failedTurnNotice is true, carries targets + partialOutput, and suppresses OperationAbortedError", async () => {
  await withManager(async (h) => {
    await h.manager.startAgent(AGENT, promptConfig({ failedTurnNotice: false }));
    await h.emit([{ kind: "session_init", sessionId: "sess-1" }, { kind: "turn_end" }]);

    // Flag off: error does NOT emit agent:turn_failed.
    h.manager.deliverMessage(AGENT, chatMsg("hello while flag off", M1));
    await settle();
    await h.emit([{ kind: "error", message: "HTTP 503 Service Unavailable" }, { kind: "turn_end" }]);
    assert.equal(h.turnFailedFrames().length, 0);

    // Enable live without restarting session and advance past the 1s error backoff from turn 1.
    h.manager.applyServerFeatures({ failedTurnNotice: true });
    assert.equal(h.children.length, 1);
    await vi.advanceTimersByTimeAsync(1_100);
    await settle();

    // Zero-progress failure emits partialOutput: false and target UUIDs only.
    h.manager.deliverMessage(AGENT, chatMsg("secret prompt text", M1));
    await settle();
    await h.emit([
      { kind: "error", message: "HTTP 503 Service Unavailable Authorization: Bearer sk-secret-9999999999" },
      { kind: "turn_end" },
    ]);
    assert.equal(h.turnFailedFrames().length, 1);
    const f1 = h.turnFailedFrames()[0]!;
    assert.equal(f1.failureClass, "ProviderServerError");
    assert.equal(f1.partialOutput, false);
    assert.deepEqual(f1.targets, [{ channelId: CH1, parentMessageId: null, triggerMessageIds: [M1] }]);
    assert.equal(JSON.stringify(f1).includes("secret prompt text"), false);
    assert.equal(f1.rawDetail?.includes("sk-secret-9999999999"), false);

    // Partial-output failure emits partialOutput: true (advance past 2s backoff first).
    await vi.advanceTimersByTimeAsync(5_000);
    await settle();
    h.manager.deliverMessage(AGENT, chatMsg("second turn", M2));
    await settle();
    await h.emit([
      { kind: "text", text: "working on it" },
      { kind: "error", message: "Mistral stream ended without a finish reason" },
      { kind: "turn_end" },
    ]);
    assert.equal(h.turnFailedFrames().length, 2);
    assert.equal(h.turnFailedFrames()[1]!.failureClass, "ProviderStreamError");
    assert.equal(h.turnFailedFrames()[1]!.partialOutput, true);

    // OperationAbortedError / interrupted never emits a failed-turn notice.
    await vi.advanceTimersByTimeAsync(10_000);
    await settle();
    h.manager.deliverMessage(AGENT, chatMsg("aborted turn", M2));
    await settle();
    await h.emit([
      { kind: "error", message: "OperationAbortedError: Operation was aborted" },
      { kind: "turn_end", interrupted: true },
    ]);
    assert.equal(h.turnFailedFrames().length, 2);
  });
});

test("#proj-runtime:#139 legacy host defers agent:turn_failed until single auto-rewake fails, and retryFailedTurn starts idle retry or acks already-running without double turn", async () => {
  await withManager(async (h) => {
    await h.manager.startAgent(AGENT, promptConfig({ failedTurnNotice: true, transientFailureAutoRewake: true }));
    await h.emit([{ kind: "session_init", sessionId: "sess-2" }, { kind: "turn_end" }]);

    // First zero-progress transient failure arms auto-rewake -> NO notice yet.
    h.manager.deliverMessage(AGENT, chatMsg("check status", M1));
    await settle();
    await h.emit([{ kind: "error", message: "503 Service Unavailable" }, { kind: "turn_end" }]);
    assert.equal(h.turnFailedFrames().length, 0, "must wait for pending auto-rewake before notifying");

    // Auto-rewake fires after backoff and also fails -> NOW emits agent:turn_failed with original target M1.
    await vi.advanceTimersByTimeAsync(1_100);
    await settle();
    await h.emit([{ kind: "error", message: "503 Service Unavailable" }, { kind: "turn_end" }]);
    assert.equal(h.turnFailedFrames().length, 1);
    assert.deepEqual(h.turnFailedFrames()[0]!.targets, [{ channelId: CH1, parentMessageId: null, triggerMessageIds: [M1] }]);

    // Manual Retry while idle: bypasses backoff, writes prompt with targetRef + partial-output warning, and emits agent:retry_turn_started.
    const writesBefore = h.children[0]!.writes.length;
    const outcome1 = await h.manager.retryFailedTurn(AGENT, {
      type: "agent:retry_turn",
      agentId: AGENT,
      turnId: TURN_RETRY,
      targets: [{ channelId: CH1, parentMessageId: null, triggerMessageIds: [M1] }],
      targetRefs: ["#general"],
      partialOutput: true,
    });
    assert.equal(outcome1, "started");
    assert.equal(h.children[0]!.writes.length, writesBefore + 1);
    assert.match(h.children[0]!.writes.at(-1)!, /target: #general/);
    assert.match(h.children[0]!.writes.at(-1)!, /partial output/);
    assert.equal(h.retryStartedFrames().length, 1);
    assert.equal(h.retryStartedFrames()[0]!.turnId, TURN_RETRY);

    // Retry while busy (targeting another conversation CH2): steers into running turn, merges CH2 into targets, and acks.
    const outcome2 = await h.manager.retryFailedTurn(AGENT, {
      type: "agent:retry_turn",
      agentId: AGENT,
      turnId: TURN_RETRY_2,
      targets: [{ channelId: CH2, parentMessageId: null, triggerMessageIds: [M2] }],
      targetRefs: ["#random"],
      partialOutput: false,
    });
    assert.equal(outcome2, "steered");
    assert.equal(h.children[0]!.writes.length, writesBefore + 2, "busy retry must steer prompt into running turn");
    assert.match(h.children[0]!.writes.at(-1)!, /target: #random/);
    assert.equal(h.retryStartedFrames().length, 2);
    assert.equal(h.retryStartedFrames()[1]!.turnId, TURN_RETRY_2);

    // If the running turn then fails (partial output so it doesn't arm another auto-rewake),
    // agent:turn_failed must include BOTH CH1 and the steered retry target CH2.
    await h.emit([
      { kind: "text", text: "partial retry output" },
      { kind: "error", message: "503 Service Unavailable" },
      { kind: "turn_end" },
    ]);
    assert.equal(h.turnFailedFrames().length, 2);
    assert.deepEqual(h.turnFailedFrames()[1]!.targets, [
      { channelId: CH1, parentMessageId: null, triggerMessageIds: [M1] },
      { channelId: CH2, parentMessageId: null, triggerMessageIds: [M2] },
    ]);
  });
});

test("#proj-runtime:#139 legacy host busy retry does NOT ack when runtime cannot steer (busyDeliveryMode: none)", async () => {
  await withManager(async (h) => {
    await h.manager.startAgent(AGENT, promptConfig({ failedTurnNotice: true, transientFailureAutoRewake: false }));
    await h.emit([{ kind: "session_init", sessionId: "sess-defer" }, { kind: "turn_end" }]);

    // Start a turn on CH2 so the agent is busy.
    h.manager.deliverMessage(AGENT, chatMsg("busy turn", M2, CH2, "random"));
    await settle();

    const writesBefore = h.children[0]!.writes.length;
    const outcome = await h.manager.retryFailedTurn(AGENT, {
      type: "agent:retry_turn",
      agentId: AGENT,
      turnId: TURN_RETRY,
      targets: [{ channelId: CH1, parentMessageId: null, triggerMessageIds: [M1] }],
      partialOutput: false,
    });
    assert.equal(outcome, "unsupported");
    assert.equal(h.children[0]!.writes.length, writesBefore);
    assert.equal(h.retryStartedFrames().length, 0, "must NOT ack when steer could not be delivered");
  }, { busyDeliveryMode: "none" });
});

test("#proj-runtime:#139 legacy host carries original targets when pending auto-rewake is superseded by another conversation", async () => {
  await withManager(async (h) => {
    await h.manager.startAgent(AGENT, promptConfig({ failedTurnNotice: true, transientFailureAutoRewake: true }));
    await h.emit([{ kind: "session_init", sessionId: "sess-sup" }, { kind: "turn_end" }]);

    // Turn on CH1 fails transiently -> auto-rewake armed, notice held.
    h.manager.deliverMessage(AGENT, chatMsg("first ask", M1, CH1, "general"));
    await settle();
    await h.emit([{ kind: "error", message: "503 Service Unavailable" }, { kind: "turn_end" }]);
    assert.equal(h.turnFailedFrames().length, 0);

    // Before auto-rewake fires, a new message arrives on CH2 (after error backoff clears) -> supersedes auto-rewake.
    await vi.advanceTimersByTimeAsync(500);
    h.manager.deliverMessage(AGENT, chatMsg("second ask", M2, CH2, "random"));
    await vi.advanceTimersByTimeAsync(600);
    await settle();

    // Superseding turn fails (partial output so no second auto-rewake) -> agent:turn_failed must include BOTH CH1 and CH2.
    await h.emit([
      { kind: "text", text: "partial" },
      { kind: "error", message: "503 Service Unavailable" },
      { kind: "turn_end" },
    ]);
    assert.equal(h.turnFailedFrames().length, 1);
    assert.deepEqual(h.turnFailedFrames()[0]!.targets, [
      { channelId: CH1, parentMessageId: null, triggerMessageIds: [M1] },
      { channelId: CH2, parentMessageId: null, triggerMessageIds: [M2] },
    ]);
  });
});

test("#proj-runtime:#139 legacy host flushes queued retry at session_init even when busy, and does not emit premature turn_failed on auto-restarting crash", async () => {
  await withManager(async (h) => {
    await h.manager.startAgent(
      AGENT,
      promptConfig({ failedTurnNotice: true, transientFailureAutoRewake: false }),
      chatMsg("initial wake", M2, CH2, "random"),
    );
    // Before session_init arrives, queue a manual retry targeting CH1.
    const queued = await h.manager.retryFailedTurn(AGENT, {
      type: "agent:retry_turn",
      agentId: AGENT,
      turnId: TURN_RETRY,
      targets: [{ channelId: CH1, parentMessageId: null, triggerMessageIds: [M1] }],
      partialOutput: false,
    });
    assert.equal(queued, "queued_until_ready");
    assert.equal(h.retryStartedFrames().length, 0);

    // session_init arrives while the startup turn is STILL busy (no turn_end yet):
    // queued retry must immediately steer + ack instead of staying stale for a later session_init.
    await h.emit([{ kind: "session_init", sessionId: "sess-init-busy" }]);
    assert.equal(h.retryStartedFrames().length, 1);
    assert.equal(h.retryStartedFrames()[0]!.turnId, TURN_RETRY);

    // Mid-turn non-zero crash with no automatic restart (plan.start === "next_wake") DOES emit agent:turn_failed
    // carrying both the startup target CH2 and the steered retry target CH1.
    h.children[0]!.end(1);
    await settle();
    assert.equal(h.turnFailedFrames().length, 1);
    assert.deepEqual(h.turnFailedFrames()[0]!.targets, [
      { channelId: CH2, parentMessageId: null, triggerMessageIds: [M2] },
      { channelId: CH1, parentMessageId: null, triggerMessageIds: [M1] },
    ]);
  }, { requiresSessionInitForDelivery: true });
});

test("#proj-runtime:#139 legacy host suppresses premature agent:turn_failed when mid-turn crash plans an automatic restart", async () => {
  await withManager(async (h) => {
    await h.manager.startAgent(
      AGENT,
      promptConfig({ failedTurnNotice: true, transientFailureAutoRewake: false }),
      chatMsg("initial wake", M1, CH1, "general"),
    );
    await h.emit([{ kind: "session_init", sessionId: "sess-recover" }]);
    // Queue another message while busy (busyDeliveryMode: "none" holds it in inbox so planExit sees inbox.wakes)
    // and report a recoverable provider error before crashing -> planExit schedules { afterMs } auto-restart.
    h.manager.deliverMessage(AGENT, chatMsg("queued while busy", M2, CH2, "random"));
    await h.emit([{ kind: "error", message: "503 Service Unavailable" }]);
    h.children[0]!.end(1);
    await settle();
    assert.equal(h.turnFailedFrames().length, 0, "auto-restarting crash must not emit premature agent:turn_failed");
  }, { busyDeliveryMode: "none" });
});

test("#proj-runtime:#139 legacy host STILL emits agent:turn_failed when a manual-retry turn crashes mid-turn and auto-restarts", async () => {
  await withManager(async (h) => {
    await h.manager.startAgent(AGENT, promptConfig({ failedTurnNotice: true, transientFailureAutoRewake: false }));
    await h.emit([{ kind: "session_init", sessionId: "sess-retry-crash" }, { kind: "turn_end" }]);

    // Start a manual retry targeting CH1 (acks agent:retry_turn_started -> server clears old failed row).
    const outcome = await h.manager.retryFailedTurn(AGENT, {
      type: "agent:retry_turn",
      agentId: AGENT,
      turnId: TURN_RETRY,
      targets: [{ channelId: CH1, parentMessageId: null, triggerMessageIds: [M1] }],
      partialOutput: false,
    });
    assert.equal(outcome, "started");
    assert.equal(h.retryStartedFrames().length, 1);

    // Queue a new message (held in inbox -> planExit plans an automatic restart) and report a recoverable error, then crash mid-turn.
    h.manager.deliverMessage(AGENT, chatMsg("queued while retrying", M2, CH2, "random"));
    await h.emit([{ kind: "error", message: "503 Service Unavailable" }]);
    h.children[0]!.end(1);
    await settle();

    assert.equal(h.turnFailedFrames().length, 1, "manual-retry crash must still emit agent:turn_failed even when host auto-restarts");
    assert.deepEqual(h.turnFailedFrames()[0]!.targets, [
      { channelId: CH1, parentMessageId: null, triggerMessageIds: [M1] },
    ]);
  }, { busyDeliveryMode: "none" });
});

test("#proj-runtime:#139 round-2 QA: fingerprint fence emits agent:turn_failed (incl. after Retry), credential_invalid hold emits immediately, custom API key edit lifts hold, and temporary error keeps online status", async () => {
  await withManager(async (h) => {
    const customConfig = (apiKey: string) => promptConfig({
      failedTurnNotice: true,
      transientFailureAutoRewake: false,
      runtimeConfig: {
        version: 1,
        runtime: "claude",
        provider: {
          kind: "custom",
          apiUrl: "http://127.0.0.1:9999",
          apiKey,
        },
      } as never,
    });

    await h.manager.startAgent(AGENT, customConfig("sk-bad-key-1"));
    await h.emit([{ kind: "session_init", sessionId: "sess-r2" }, { kind: "turn_end" }]);

    // 1. Temporary error while runtime stays alive: emits agent:turn_failed AND keeps status dot "online" (not orange "error").
    const activityBefore = h.sent.length;
    h.manager.deliverMessage(AGENT, chatMsg("msg 1", M1));
    await settle();
    await h.emit([{ kind: "error", message: "API Error: 500 Internal Server Error" }, { kind: "turn_end" }]);
    assert.equal(h.turnFailedFrames().length, 1);
    assert.equal(h.turnFailedFrames()[0]!.failureClass, "ProviderServerError");
    const tempActivities = h.sent
      .slice(activityBefore)
      .filter((f): f is Extract<typeof f, { type: "agent:activity" }> => f.type === "agent:activity");
    assert.equal(tempActivities.some((f) => f.activity === "error"), false, "temporary error must not turn status dot orange");
    assert.equal(
      tempActivities.some((f) => f.detailKind === "runtime_error" || f.runtimeError !== undefined),
      false,
      "temporary error must not emit detailKind=runtime_error or runtimeError diagnostic (server reducer maps those to orange error presence)",
    );
    assert.equal(
      tempActivities.some((f) => f.entries?.some((e) => e.kind === "text" && e.text.includes("500 Internal Server Error"))),
      true,
      "temporary error must still append diagnostic text to the Activity Log",
    );

    // 2. Two more identical errors (3rd via manual Retry) trip the 3/3 fingerprint fence -> MUST emit agent:turn_failed before stopping.
    await vi.advanceTimersByTimeAsync(2_100);
    h.manager.deliverMessage(AGENT, chatMsg("msg 2", M2));
    await settle();
    await h.emit([{ kind: "error", message: "API Error: 500 Internal Server Error" }, { kind: "turn_end" }]);
    assert.equal(h.turnFailedFrames().length, 2);

    const retryOutcome = await h.manager.retryFailedTurn(AGENT, {
      type: "agent:retry_turn",
      agentId: AGENT,
      turnId: TURN_RETRY,
      targets: [{ channelId: CH1, parentMessageId: null, triggerMessageIds: [M2] }],
      partialOutput: false,
    });
    assert.equal(retryOutcome, "started");
    await h.emit([{ kind: "error", message: "API Error: 500 Internal Server Error" }]);
    assert.equal(h.turnFailedFrames().length, 3, "fingerprint fence trip on manual Retry must emit agent:turn_failed");
    assert.equal(h.turnFailedFrames()[2]!.failureClass, "ProviderServerError");
    assert.deepEqual(h.turnFailedFrames()[2]!.targets, [{ channelId: CH1, parentMessageId: null, triggerMessageIds: [M2] }]);
  });

  // 3. Credential-invalid hold emits AuthError immediately on held delivery, and changing custom API key releases the hold.
  await withManager(async (h) => {
    const customConfig = (apiKey: string) => promptConfig({
      failedTurnNotice: true,
      transientFailureAutoRewake: false,
      runtimeConfig: {
        version: 1,
        runtime: "claude",
        provider: {
          kind: "custom",
          apiUrl: "http://127.0.0.1:9999",
          apiKey,
        },
      } as never,
    });

    await h.manager.startAgent(AGENT, customConfig("sk-bad-key-1"));
    await h.emit([{ kind: "session_init", sessionId: "sess-auth" }, { kind: "turn_end" }]);

    // First 401 records agent:<id> credential_invalid hold (with fingerprint of sk-bad-key-1).
    h.manager.deliverMessage(AGENT, chatMsg("first auth fail", M1));
    await settle();
    await h.emit([{ kind: "error", message: "HTTP 401 invalid api key" }, { kind: "turn_end" }]);
    assert.equal(h.turnFailedFrames().length, 1);
    assert.equal(h.turnFailedFrames()[0]!.failureClass, "AuthError");

    // Second message while held emits AuthError IMMEDIATELY without waiting for any hold/trial timer.
    h.manager.deliverMessage(AGENT, chatMsg("held while invalid", M2, CH2, "random"));
    await settle();
    assert.equal(h.turnFailedFrames().length, 2, "held message under credential_invalid must emit agent:turn_failed immediately");
    assert.equal(h.turnFailedFrames()[1]!.failureClass, "AuthError");
    assert.deepEqual(h.turnFailedFrames()[1]!.targets, [{ channelId: CH2, parentMessageId: null, triggerMessageIds: [M2] }]);

    // Saving a new custom API key via applyConfig lifts the agent:<id> invalid-credential hold AND restarts the live process instead of flushing held deliveries into the stale key's process.
    const writesBeforeEdit = h.children[0]!.writes.length;
    h.manager.applyConfig(AGENT, customConfig("sk-fixed-key-2"), 2);
    await waitForChildSpawn(h, 2);
    const restoredFrames = h.sent.filter((f) => f.type === "agent:credential:restored");
    assert.equal(restoredFrames.length, 1, "changing custom provider API key must release agent:<id> invalid hold");
    assert.equal(
      h.children[0]!.writes.length,
      writesBeforeEdit,
      "held delivery must NOT be flushed into the stale process running the old API key",
    );
    assert.equal(h.children[0]!.exitCode, 0, "stale process must be stopped for credential_account restart");
    assert.equal(h.children.length, 2, "a fresh process must spawn on the new API key to drain held deliveries");
  });

  // 4. Sticky model_unsupported failure emits agent:turn_failed with ModelConfigError before releasing the process.
  await withManager(async (h) => {
    await h.manager.startAgent(AGENT, promptConfig({
      failedTurnNotice: true,
      transientFailureAutoRewake: false,
      model: "nonexistent-model-xyz",
    }));
    await h.emit([{ kind: "session_init", sessionId: "sess-sticky" }, { kind: "turn_end" }]);
    h.manager.deliverMessage(AGENT, chatMsg("bad model prompt", M1));
    await settle();
    await h.emit([{
      kind: "error",
      message: "The requested model is not supported for this account.",
    }]);
    await settle();
    assert.equal(h.turnFailedFrames().length, 1, "sticky model_unsupported must emit exactly one agent:turn_failed");
    assert.equal(h.turnFailedFrames()[0]!.failureClass, "ModelConfigError");
    assert.deepEqual(h.turnFailedFrames()[0]!.targets, [{ channelId: CH1, parentMessageId: null, triggerMessageIds: [M1] }]);
  });

  // 5. Switching a live held agent between custom API key (agent:<id>) and shared login (shared:claude)
  // restarts the live process instead of flushing held deliveries into the stale process and poisoning shared:claude.
  await withManager(async (h) => {
    const customConfig = promptConfig({
      failedTurnNotice: true,
      transientFailureAutoRewake: false,
      runtime: "claude",
      model: "sonnet",
      runtimeConfig: {
        version: 1,
        runtime: "claude",
        provider: {
          kind: "custom",
          apiUrl: "http://127.0.0.1:9999",
          apiKey: "sk-bad-key-1",
        },
      } as never,
    });
    const sharedConfig = promptConfig({
      failedTurnNotice: true,
      transientFailureAutoRewake: false,
      runtime: "claude",
      model: "sonnet",
      runtimeConfig: {
        version: 1,
        runtime: "claude",
        provider: { kind: "default" },
      } as never,
    });

    await h.manager.startAgent(AGENT, customConfig);
    await h.emit([{ kind: "session_init", sessionId: "sess-switch" }, { kind: "turn_end" }]);

    // 401 holds agent:<id>; second message is held in inbox.
    h.manager.deliverMessage(AGENT, chatMsg("auth fail", M1));
    await settle();
    await h.emit([{ kind: "error", message: "HTTP 401 invalid api key" }, { kind: "turn_end" }]);
    h.manager.deliverMessage(AGENT, chatMsg("held before switch", M2, CH2, "random"));
    await settle();
    const writesBeforeSwitch = h.children[0]!.writes.length;

    // Switch live agent from custom provider to default shared login (same runtime & model).
    h.manager.applyConfig(AGENT, sharedConfig, 2);
    await waitForChildSpawn(h, 2);
    assert.equal(
      h.children[0]!.writes.length,
      writesBeforeSwitch,
      "held delivery must NOT be flushed into stale custom-key process when switching to shared login",
    );
    assert.equal(h.children[0]!.exitCode, 0, "stale process must stop on custom->shared credential switch");
    assert.equal(h.children.length, 2, "fresh process must spawn under shared login to drain held delivery");
  });
});

test("#proj-runtime:#139 round-2 QA RED 2 & RED 3: custody hold defers release until old process exits, shared->custom clears stale custody hold, and transient/duplicate custody deliveries never leak trackedMentionDeliveries", async () => {
  // 1. RED 3 (custody race): saving a fixed custom API key while custody hold is stated keeps custody held
  // until the old dying process exits AND refuses to write any re-delivered message into the old process.
  await withManager(async (h) => {
    h.manager.setServerDeliveryHoldCapable(true);
    const customConfig = (apiKey: string) => promptConfig({
      failedTurnNotice: true,
      transientFailureAutoRewake: false,
      runtime: "claude",
      model: "sonnet",
      runtimeConfig: {
        version: 1,
        runtime: "claude",
        provider: {
          kind: "custom",
          apiUrl: "http://127.0.0.1:9999",
          apiKey,
        },
      } as never,
    });

    await h.manager.startAgent(AGENT, customConfig("sk-bad-key-1"));
    await h.emit([{ kind: "session_init", sessionId: "sess-red3" }, { kind: "turn_end" }]);

    // Hold kill() so the old process stays alive while we check custody release & incoming delivery race.
    let finishKill!: () => void;
    const oldChild = h.children[0]!;
    oldChild.kill = () => {
      finishKill = () => oldChild.end(0);
      return true;
    };

    h.manager.deliverMessage(AGENT, chatMsg("trigger 401", M1));
    await settle();
    await h.emit([{ kind: "error", message: "HTTP 401 invalid api key" }, { kind: "turn_end" }]);
    const holds = () => h.sent.filter((f): f is Extract<typeof f, { type: "agent:delivery:hold" }> => f.type === "agent:delivery:hold");
    assert.equal(holds().at(-1)?.state, "held", "custody hold must be stated after 401");

    const writesBeforeFix = oldChild.writes.length;
    h.manager.applyConfig(AGENT, customConfig("sk-fixed-key-2"), 2);
    await settle();

    // While old process is still exiting, custody hold MUST NOT have been released yet.
    assert.equal(holds().at(-1)?.state, "held", "custody release must defer until the old dying process exits");

    // Even if a delivery arrives while the old process is still alive (or before stop completes),
    // routeDelivery MUST NOT write it into the old process.
    h.manager.deliverMessage(AGENT, chatMsg("arrived during restart race", M2, CH2, "random"));
    await settle();
    assert.equal(oldChild.writes.length, writesBeforeFix, "must never write deliveries into a process pending credential_account restart");

    // Once the old process exits, custody is released and a fresh process spawns on the new key.
    assert.ok(finishKill, "kill() must have been called on the old process");
    finishKill();
    await waitForChildSpawn(h, 2);
    assert.equal(holds().at(-1)?.state, "released", "custody hold must release once the old process exits");
    assert.equal(h.children.length, 2, "fresh process must spawn after old process exits");
  });

  // 2. RED 2 (shared -> custom key): switching off an invalid shared:claude login onto a custom API key
  // stops the idle process and releases the stale custody hold even after a transient custody delivery.
  await withManager(async (h) => {
    h.manager.setServerDeliveryHoldCapable(true);
    const sharedConfig = promptConfig({
      failedTurnNotice: true,
      transientFailureAutoRewake: false,
      runtime: "claude",
      model: "sonnet",
      runtimeConfig: { version: 1, runtime: "claude", provider: { kind: "default" } } as never,
    });
    const customConfig = promptConfig({
      failedTurnNotice: true,
      transientFailureAutoRewake: false,
      runtime: "claude",
      model: "sonnet",
      runtimeConfig: {
        version: 1,
        runtime: "claude",
        provider: { kind: "custom", apiUrl: "http://127.0.0.1:9999", apiKey: "sk-good-custom" },
      } as never,
    });

    await h.manager.startAgent(AGENT, sharedConfig);
    await h.emit([{ kind: "session_init", sessionId: "sess-red2" }, { kind: "turn_end" }]);

    // Deliver a transient ack-on-take message (previously leaked trackedMentionDeliveries in state "received").
    const transientAck = await h.manager.deliverMessage(
      AGENT,
      chatMsg("transient check", M1),
      { deliveryId: "deliv-transient-1", ackOnTake: true, transient: true },
    );
    assert.equal(transientAck, true, "transient custody delivery must settle instead of hanging");
    await h.emit([{ kind: "turn_end" }]);

    // Hit shared:claude user_reauth -> custody hold stated on shared:claude.
    h.manager.deliverMessage(AGENT, chatMsg("trigger shared reauth", M2));
    await settle();
    await h.emit([{ kind: "error", message: "Not logged in · Please run /login" }, { kind: "turn_end" }]);
    const holds = () => h.sent.filter((f): f is Extract<typeof f, { type: "agent:delivery:hold" }> => f.type === "agent:delivery:hold");
    assert.equal(holds().at(-1)?.state, "held", "shared:claude reauth must state custody hold");

    // Switch from invalid shared:claude to valid custom API key -> old process stops AND custody hold releases.
    h.manager.applyConfig(AGENT, customConfig, 2);
    await settle();
    assert.equal(h.children[0]!.exitCode, 0, "idle process must stop on shared->custom switch");
    assert.equal(holds().at(-1)?.state, "released", "stale shared:claude custody hold must release after switching to custom key");
  });

  // 3. Healthy provider switch (custom -> default) with untold inbox work stops the idle process immediately.
  await withManager(async (h) => {
    const customConfig = promptConfig({
      failedTurnNotice: true,
      runtime: "claude",
      model: "sonnet",
      runtimeConfig: {
        version: 1,
        runtime: "claude",
        model: { kind: "preset", id: "sonnet" },
        mode: { kind: "default" },
        envVars: {},
        provider: { kind: "custom", apiUrl: "http://127.0.0.1:9999", apiKey: "sk-good-custom" },
      } as never,
    });
    const sharedConfig = promptConfig({
      failedTurnNotice: true,
      runtime: "claude",
      model: "sonnet",
      runtimeConfig: {
        version: 1,
        runtime: "claude",
        model: { kind: "preset", id: "sonnet" },
        mode: { kind: "default" },
        envVars: {},
        provider: { kind: "default" },
      } as never,
    });

    await h.manager.startAgent(AGENT, customConfig);
    await h.emit([{ kind: "session_init", sessionId: "sess-prov" }, { kind: "turn_end" }]);

    // Push a seq=0 message without message_id into inbox (e.g. untold app event) to verify provider drift ignores untold inbox.
    const ap = (h.manager as unknown as { agents: Map<string, { inbox: AgentMessage[] }> }).agents.get(AGENT)!;
    ap.inbox.push({
      channel_id: `third-party-agent-events:${AGENT}`,
      channel_name: `third-party-agent-events:${AGENT}`,
      channel_type: "dm",
      sender_id: "system.onboarding",
      sender_name: "system.onboarding",
      sender_type: "third_party_app",
      content: "onboarding",
      timestamp: "2026-12-02T00:00:00.000Z",
      seq: 0,
    });

    h.manager.applyConfig(AGENT, sharedConfig, 2);
    await waitForChildSpawn(h, 2);
    assert.equal(h.children[0]!.exitCode, 0, "healthy custom->default provider drift must stop idle process even with untold inbox work");
    assert.equal(h.children.length, 2, "fresh process must spawn under default provider to take untold inbox work");
  });

  // 4. Unit checks: DeliveryConsumptionWatch.recordRuntimeError clears queuedForNextTurnState/midTurnWrites,
  // and samePendingDelivery matches seq=0 messages without message_id while distinguishing third_party_event.id.
  const watch = new DeliveryConsumptionWatch();
  watch.recordWrite("k1", "busy_stdin_notification", 1_000, true);
  watch.recordConsumption("turn_end", 1_100);
  assert.equal(watch.queuedInputPending(1_200), true);
  watch.recordRuntimeError("AuthError", 1_300);
  assert.equal(watch.queuedInputPending(1_400), false, "recordRuntimeError must clear queuedForNextTurnState");
  watch.recordWrite("k2", "busy_stdin_notification", 1_500, true);
  watch.recordRuntimeError("AuthError", 1_600);
  watch.recordConsumption("turn_end", 1_700);
  assert.equal(watch.queuedInputPending(1_800), false, "recordRuntimeError must reset midTurnWrites");

  const onboardingBase: AgentMessage = {
    channel_id: `third-party-agent-events:${AGENT}`,
    channel_name: `third-party-agent-events:${AGENT}`,
    channel_type: "dm",
    sender_id: "system.onboarding",
    sender_name: "system.onboarding",
    sender_type: "third_party_app",
    content: "onboarding",
    timestamp: "2026-12-02T00:00:00.000Z",
    seq: 0,
  };
  assert.equal(samePendingDelivery(onboardingBase, onboardingBase), true);
  assert.equal(samePendingDelivery(onboardingBase, { ...onboardingBase }), true);
  assert.equal(
    samePendingDelivery(
      { ...onboardingBase, third_party_event: { id: "ev-1", kind: "notification", client_id: "c", client_name: "c", payload_hash: "0", payload: {}, expires_at: "2026-12-03T00:00:00Z", source: { client_id: "c", client_name: "c", oauth_client_id: "o", resource: "r" } } },
      { ...onboardingBase, third_party_event: { id: "ev-2", kind: "notification", client_id: "c", client_name: "c", payload_hash: "0", payload: {}, expires_at: "2026-12-03T00:00:00Z", source: { client_id: "c", client_name: "c", oauth_client_id: "o", resource: "r" } } },
    ),
    false,
    "distinct third_party_event.id values must not coalesce",
  );
});

test("#proj-runtime:#139 round-3 QA: closed-agent key switch lifts credential_invalid cooldown, Retry starts closed/spec-stopping agents, and AuthError turn un-tells failed message for immediate restart", async () => {
  const sharedConfig = () => promptConfig({
    failedTurnNotice: true,
    transientFailureAutoRewake: false,
    runtime: "claude",
    model: "sonnet",
    runtimeConfig: {
      version: 1,
      runtime: "claude",
      model: { kind: "preset", id: "sonnet" },
      mode: { kind: "default" },
      envVars: {},
      provider: { kind: "default" },
    } as never,
  });
  const customConfig = (apiKey: string) => promptConfig({
    failedTurnNotice: true,
    transientFailureAutoRewake: false,
    runtime: "claude",
    model: "sonnet",
    runtimeConfig: {
      version: 1,
      runtime: "claude",
      model: { kind: "preset", id: "sonnet" },
      mode: { kind: "default" },
      envVars: {},
      provider: { kind: "custom", apiUrl: "http://127.0.0.1:9999", apiKey },
    } as never,
  });

  // 1. Live AuthError turn with a single message (no second held message):
  // untellFailedTurn forgets the failed turn's message so switching key restarts immediately.
  await withManager(async (h) => {
    await h.manager.startAgent(AGENT, customConfig("sk-bad-1"));
    await h.emit([{ kind: "session_init", sessionId: "sess-r3-1" }, { kind: "turn_end" }]);

    h.manager.deliverMessage(AGENT, chatMsg("only message that hit 401", M1));
    await settle();
    await h.emit([{ kind: "error", message: "HTTP 401 invalid api key" }, { kind: "turn_end" }]);
    assert.equal(h.turnFailedFrames().length, 1);

    const writesBeforeFix = h.children[0]!.writes.length;
    h.manager.applyConfig(AGENT, customConfig("sk-good-2"), 2);
    await waitForChildSpawn(h, 2);
    assert.equal(h.children[0]!.writes.length, writesBeforeFix, "must not flush into stale key process");
    assert.equal(h.children.length, 2, "must immediately spawn fresh process on fixed key with the failed turn's message");
  });

  // 2. Closed agent in credential_invalid cooldown on invalid shared:claude:
  // mentions buffer in startingInboxes -> saving custom key IMMEDIATELY clears cooldown and spawns with buffered messages.
  await withManager(async (h) => {
    await h.manager.startAgent(AGENT, sharedConfig());
    await h.emit([{ kind: "session_init", sessionId: "sess-r3-2" }, { kind: "turn_end" }]);

    // Record shared:claude as invalid via a turn error, then switch to custom (clean restart), then back to default (exits into closed cooldown).
    h.manager.deliverMessage(AGENT, chatMsg("shared fail", M1));
    await settle();
    await h.emit([{ kind: "error", message: "Not logged in · Please run /login" }, { kind: "turn_end" }]);
    h.manager.applyConfig(AGENT, customConfig("sk-good-1"), 2);
    await waitForChildSpawn(h, 2);
    await h.emit([{ kind: "session_init", sessionId: "sess-r3-2" }, { kind: "turn_end" }]);
    // Consume M1 so switching back to default leaves 0 inbox messages and exits cleanly into closed credential_invalid cooldown.
    const ap2 = (h.manager as unknown as { agents: Map<string, { inbox: AgentMessage[] }> }).agents.get(AGENT)!;
    ap2.inbox.splice(0);

    h.manager.applyConfig(AGENT, sharedConfig(), 3);
    await settle();
    assert.equal(h.children[1]!.exitCode, 0, "custom->default spec stop must close idle process");
    assert.equal(h.children.length, 2, "no new process while default shared:claude is invalid");

    // New mention while closed buffers in cooldown and emits AuthError without spawning.
    await h.manager.deliverMessage(AGENT, chatMsg("held while closed on shared", M2));
    await settle();
    assert.equal(h.children.length, 2, "must stay closed in credential_invalid cooldown while on shared:claude");
    assert.equal(h.turnFailedFrames().at(-1)?.failureClass, "AuthError");

    // Save valid custom key while closed -> MUST immediately clear cooldown and spawn on custom key!
    h.manager.applyConfig(AGENT, customConfig("sk-good-2"), 4);
    await waitForChildSpawn(h, 3);
    assert.equal(h.children.length, 3, "saving custom key while closed in shared:claude cooldown must immediately start on buffered messages");
  });

  // 3. Closed agent in credential_invalid cooldown with 0 buffered messages:
  // saving custom key clears cooldown so a later mention starts immediately instead of trapping in cooldown.
  await withManager(async (h) => {
    await h.manager.startAgent(AGENT, sharedConfig());
    await h.emit([{ kind: "session_init", sessionId: "sess-r3-3" }, { kind: "turn_end" }]);
    h.manager.deliverMessage(AGENT, chatMsg("shared fail", M1));
    await settle();
    await h.emit([{ kind: "error", message: "Not logged in · Please run /login" }, { kind: "turn_end" }]);
    h.manager.applyConfig(AGENT, customConfig("sk-good-1"), 2);
    await waitForChildSpawn(h, 2);
    await h.emit([{ kind: "session_init", sessionId: "sess-r3-3" }, { kind: "turn_end" }]);
    (h.manager as unknown as { agents: Map<string, { inbox: AgentMessage[] }> }).agents.get(AGENT)!.inbox.splice(0);

    h.manager.applyConfig(AGENT, sharedConfig(), 3);
    await settle();
    assert.equal(h.children.length, 2);

    // Switch back to custom with 0 buffered messages -> cooldown clears cleanly without spurious spawn.
    h.manager.applyConfig(AGENT, customConfig("sk-good-2"), 4);
    await settle();
    assert.equal(h.children.length, 2, "no buffered messages means no eager spawn on config save");

    // Later mention MUST start immediately on custom key (not stuck in stale cooldown).
    await h.manager.deliverMessage(AGENT, chatMsg("mention after switch", M2));
    await waitForChildSpawn(h, 3);
    assert.equal(h.children.length, 3, "mention after closed shared->custom switch must spawn immediately");
  });

  // 4. Manual Retry on a closed idle/cooldown agent starts the agent directly with the retry prompt and emits retry_turn_started ack.
  await withManager(async (h) => {
    await h.manager.startAgent(AGENT, customConfig("sk-good-1"));
    await h.emit([{ kind: "session_init", sessionId: "sess-r3-4" }, { kind: "turn_end" }]);

    // Stop idle process via provider drift with empty inbox -> closed idle (restartSnapshot present, no live process).
    h.manager.applyConfig(AGENT, customConfig("sk-good-2"), 2);
    await settle();
    assert.equal(h.children[0]!.exitCode, 0);
    assert.equal(h.children.length, 1);

    const outcome = await h.manager.retryFailedTurn(AGENT, {
      type: "agent:retry_turn",
      agentId: AGENT,
      turnId: TURN_RETRY,
      targets: [{ channelId: CH1, parentMessageId: null, triggerMessageIds: [M1] }],
      partialOutput: false,
    });
    assert.equal(outcome, "started", "Retry on closed idle agent must start the process");
    assert.equal(h.children.length, 2, "Retry must spawn a fresh process");
    assert.equal(h.retryStartedFrames().length, 1, "Retry on closed agent must emit agent:retry_turn_started once spawn succeeds");
    assert.equal(h.retryStartedFrames()[0]!.turnId, TURN_RETRY);
  });

  // 5. Manual Retry arriving while a process is mid-spec-restart stop queues and starts once the old process exits.
  await withManager(async (h) => {
    await h.manager.startAgent(AGENT, customConfig("sk-good-1"));
    await h.emit([{ kind: "session_init", sessionId: "sess-r3-5" }, { kind: "turn_end" }]);

    let finishKill!: () => void;
    const oldChild = h.children[0]!;
    oldChild.kill = () => {
      finishKill = () => oldChild.end(0);
      return true;
    };

    h.manager.applyConfig(AGENT, customConfig("sk-good-2"), 2);
    await settle();
    assert.ok(finishKill, "spec restart must have signalled old process");

    const outcome = await h.manager.retryFailedTurn(AGENT, {
      type: "agent:retry_turn",
      agentId: AGENT,
      turnId: TURN_RETRY,
      targets: [{ channelId: CH1, parentMessageId: null, triggerMessageIds: [M1] }],
      partialOutput: false,
    });
    assert.equal(outcome, "queued_until_ready", "Retry during spec-restart stop must queue until old process exits");
    assert.equal(h.retryStartedFrames().length, 0, "must not ack before replacement spawns");

    finishKill();
    await waitForChildSpawn(h, 2);
    await settle();
    assert.equal(h.children.length, 2, "replacement must spawn for queued Retry once old process exits");
    assert.equal(h.retryStartedFrames().length, 1, "must ack once replacement spawns");
    assert.equal(h.retryStartedFrames()[0]!.turnId, TURN_RETRY);
  });

  // 6. Manual Retry on a closed SESSIONLESS agent (sessionId === null) still delivers the retry prompt and acks.
  await withManager(async (h) => {
    await h.manager.startAgent(AGENT, customConfig("sk-bad-1"));
    // Never emit session_init; fail turn_end directly on a fresh session, then exit cleanly via provider drift.
    await h.emit([{ kind: "error", message: "HTTP 401 invalid api key" }, { kind: "turn_end" }]);
    h.manager.applyConfig(AGENT, customConfig("sk-good-2"), 2);
    await settle();
    assert.equal(h.children[0]!.exitCode, 0);
    assert.equal(h.children.length, 1);

    const outcome = await h.manager.retryFailedTurn(AGENT, {
      type: "agent:retry_turn",
      agentId: AGENT,
      turnId: TURN_RETRY,
      targets: [{ channelId: CH1, parentMessageId: null, triggerMessageIds: [M1] }],
      partialOutput: false,
    });
    assert.equal(outcome, "started", "Retry on closed sessionless agent must start with retry prompt");
    assert.equal(h.children.length, 2);
    assert.equal(h.retryStartedFrames().length, 1, "sessionless closed-agent Retry must ack after spawn");
    assert.equal(h.retryStartedFrames()[0]!.turnId, TURN_RETRY);
    assert.equal(
      h.spawnedPrompts.at(-1)?.includes("Your previous turn ended in an error"),
      true,
      "sessionless closed-agent Retry must actually send the retry prompt at spawn",
    );
  });

  // 7. Closed agent in credential_invalid cooldown with buffered messages switching runtime (snapshot dropped for server start)
  // clears both cooldown and buffered startingInboxes cleanly (no Invariant I4 orphan).
  await withManager(async (h) => {
    await h.manager.startAgent(AGENT, sharedConfig());
    await h.emit([{ kind: "session_init", sessionId: "sess-r3-7" }, { kind: "turn_end" }]);
    h.manager.deliverMessage(AGENT, chatMsg("shared fail", M1));
    await settle();
    await h.emit([{ kind: "error", message: "Not logged in · Please run /login" }, { kind: "turn_end" }]);
    h.manager.applyConfig(AGENT, customConfig("sk-good-1"), 2);
    await waitForChildSpawn(h, 2);
    await h.emit([{ kind: "session_init", sessionId: "sess-r3-7" }, { kind: "turn_end" }]);
    (h.manager as unknown as { agents: Map<string, { inbox: AgentMessage[] }> }).agents.get(AGENT)!.inbox.splice(0);

    h.manager.applyConfig(AGENT, sharedConfig(), 3);
    await settle();
    await h.manager.deliverMessage(AGENT, chatMsg("buffered while closed", M2));
    await settle();
    assert.equal(h.children.length, 2);

    // Switch runtime to codex -> applyConfigToRestartSnapshot drops snapshot & hands to server; cooldown & buffer must both clear.
    h.manager.applyConfig(AGENT, promptConfig({
      failedTurnNotice: true,
      runtime: "codex",
      model: "gpt-5.4",
    }), 4);
    await settle();
    assert.equal(h.children.length, 2, "runtime switch hands next start to server without spawning locally");
    const startingInboxes = (h.manager as unknown as { startingInboxes: { has: (id: string) => boolean } }).startingInboxes;
    assert.equal(startingInboxes.has(AGENT), false, "buffered startingInboxes must be cleared when snapshot is dropped for server start");
  });
});
