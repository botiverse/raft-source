// #proj-runtime:#107 delivery trials on the legacy host (docs/contracts/agent-delivery-hold.md,
// "Hold frames and ack on take"): a stated hold carries its sign-in's
// `nextTrialAtMs` (one DeliveryTrialBreaker per sign-in, as on the OAR host);
// the delivery the server sends then goes through alone, its ack waiting for
// the verdict: model output acks it and releases every agent on the sign-in,
// a failure states a later time first and hands it back held. After an invalid
// record ran out (6 h), the next delivery is such a trial.
import { EventEmitter } from "node:events";
import type { ChildProcess } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { AGENT_DELIVERY_PENDING_RENEW_MS, asAxSurfaceText, type AgentConfig, type AgentMessage, type MachineToServerMessage } from "@botiverse/raft-shared";
import { AgentProcessManager } from "./agentProcessManager";
import { providerLimitsOf } from "./testing/providerLimitLedgerService";
import { setDaemonFetchImplForTests } from "./daemonFetch";
import type { ParsedEvent, RuntimeDriver } from "./drivers/index";
import { promptConfig } from "./testing/promptFixture";
import { drainAgentManagerForTests } from "./testing/agentManagerTeardown";

const A = "agent-a";
const B = "agent-b";
const SHARED = "shared:codex";
const MINUTE_MS = 60_000;
const BILLING_TEXT = "Your credit balance is too low to access the API";
const CODEX_PLAN_TEXT = "unexpected status 403 Forbidden: Usage not included in your plan";
const QUOTA_TEXT = "You've hit your usage limit. Try again later.";
/** Scaled trial waits (the real ones: 5 min doubling to 30 min; a quota 30 min doubling to 4 h). */
const TIMINGS = { trialFirstDelayMs: MINUTE_MS, trialMaxDelayMs: 8 * MINUTE_MS, quotaTrialFirstDelayMs: 2 * MINUTE_MS, quotaTrialMaxDelayMs: 16 * MINUTE_MS, trialWindowMs: 30_000 };

class FakeChild extends EventEmitter {
  exitCode: number | null = null;
  readonly signalCode = null;
  readonly stdout = new EventEmitter();
  readonly stderr = new EventEmitter();
  readonly writes: string[] = [];
  readonly stdin = { write: (chunk: string) => { this.writes.push(String(chunk)); return true; } };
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

type Frame = { type: string; agentId?: string; seq?: number; deliveryId?: string; reason?: string; state?: string; untilMs?: number; nextTrialAtMs?: number; releaseCause?: string };

type Harness = {
  manager: AgentProcessManager;
  children: Map<string, FakeChild[]>;
  events: Array<{ name: string; attrs: Record<string, unknown> }>;
  frames: Frame[];
  emit: (agentId: string, events: ParsedEvent[]) => Promise<void>;
};

let seq = 0;
function message(content: string): AgentMessage {
  seq += 1;
  return {
    channel_id: "channel-1", channel_name: "general", channel_type: "channel",
    sender_id: "user-1", sender_name: "xxchan", sender_type: "human",
    content, timestamp: "2026-11-05T00:00:00.000Z",
    message_id: `m-${seq}`, seq,
  };
}

async function withManager(run: (h: Harness) => Promise<void>, options: { driver?: Partial<RuntimeDriver> } = {}): Promise<void> {
  const dataDir = await mkdtemp(path.join(os.tmpdir(), "raft-legacy-trial-test-"));
  const children = new Map<string, FakeChild[]>();
  const parsed = new Map<string, ParsedEvent[]>();
  const driver: RuntimeDriver = {
    id: "prompt-test",
    lifecycle: { kind: "persistent", stdin: "direct", inFlightWake: "steer" },
    communication: { chat: "slock_cli", runtimeControl: "none" },
    session: { recovery: "resume_or_fresh", compaction: "reported", compactionFailure: "does_not_stick" } as const,
    model: { detectedModelsVerifiedAs: "suggestion_only" },
    supportsStdinNotification: true,
    busyDeliveryMode: "none",
    supportsNativeStandingPrompt: true,
    buildSystemPrompt: () => asAxSurfaceText("standing"),
    spawn: (ctx) => {
      const child = new FakeChild();
      children.set(ctx.agentId, [...(children.get(ctx.agentId) ?? []), child]);
      return { process: child as unknown as ChildProcess };
    },
    parseLine: (line) => parsed.get(line) ?? [],
    encodeStdinMessage: (text) => text,
    ...options.driver,
  } as RuntimeDriver;
  const fetch = vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
    const url = String(input instanceof Request ? input.url : input);
    const method = init?.method ?? (input instanceof Request ? input.method : "GET");
    if (url.includes("/internal/computer/runners/") && method === "POST") {
      return Response.json({ apiKey: "sk_agent_prompt_test", credentialId: "prompt-test" }, { status: 201 });
    }
    if (url.includes("/internal/computer/runners/") && method === "DELETE") {
      return new Response(null, { status: 204 });
    }
    throw new Error(`Unexpected request: ${method} ${url}`);
  });
  setDaemonFetchImplForTests(fetch as never);
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval", "Date"] });
  const frames: Frame[] = [];
  const manager = new AgentProcessManager((frame: MachineToServerMessage) => { frames.push(frame as Frame); }, "sk_machine_test", {
    dataDir, slockHome: dataDir, runtimeSessionHomeDir: dataDir,
    daemonVersion: "1.0.1-test", computerVersion: "2.0.1-test",
    serverUrl: "https://raft.example.test", driverResolver: () => driver,
    runtimeErrorDeliveryBackoff: { jitterRatio: 0 },
    runtimeStartScheduler: { minStartIntervalMs: 0 },
    deliveryCustody: TIMINGS,
  });
  manager.setServerDeliveryHoldCapable(true);
  const events: Array<{ name: string; attrs: Record<string, unknown> }> = [];
  const m = manager as unknown as { recordDaemonEvent: (name: string, attrs: Record<string, unknown>, ...rest: unknown[]) => void };
  const recordDaemonEvent = m.recordDaemonEvent.bind(manager);
  m.recordDaemonEvent = (name, attrs, ...rest) => {
    events.push({ name, attrs });
    recordDaemonEvent(name, attrs, ...rest);
  };
  let line = 0;
  const emit = async (agentId: string, parsedEvents: ParsedEvent[]) => {
    const key = `line-${line++}`;
    parsed.set(key, parsedEvents);
    children.get(agentId)!.at(-1)!.stdout.emit("data", Buffer.from(`${key}\n`));
    await settle();
  };
  try {
    await run({ manager, children, events, frames, emit });
  } finally {
    vi.useRealTimers();
    await drainAgentManagerForTests(manager);
    try {
      await manager.stopAll();
    } finally {
      fetch.mockRestore();
      setDaemonFetchImplForTests(undefined);
      await rm(dataDir, { recursive: true, force: true });
    }
  }
}

async function settle(until: () => boolean = () => false, realMs = 100): Promise<void> {
  const deadline = performance.now() + realMs;
  while (!until() && performance.now() < deadline) {
    await new Promise((resolve) => setImmediate(resolve));
    await vi.advanceTimersByTimeAsync(0);
  }
}

function config(agentId: string, overrides: Partial<AgentConfig> = {}): AgentConfig {
  return promptConfig({ name: agentId, displayName: agentId, sessionId: `session-${agentId}`, ...overrides });
}

/** A live agent on the shared Codex sign-in, idle after its first turn. */
async function startIdle(h: Harness, agentId: string, overrides: Partial<AgentConfig> = {}): Promise<void> {
  await h.manager.startAgent(agentId, config(agentId, overrides), undefined, undefined, undefined, `launch-${agentId}`);
  await h.emit(agentId, [{ kind: "turn_end", sessionId: `session-${agentId}` }]);
}

async function hitError(h: Harness, agentId: string, text: string): Promise<void> {
  await h.emit(agentId, [{ kind: "error", message: text }, { kind: "turn_end", sessionId: `session-${agentId}` }]);
}

/** The trial's turn answers: model output, then its end. */
async function answer(h: Harness, agentId: string): Promise<void> {
  await h.emit(agentId, [{ kind: "text", text: "answering" }, { kind: "turn_end", sessionId: `session-${agentId}` }]);
}

type Delivered = { message: AgentMessage; result: boolean | null; settled: Promise<boolean> };
/** `agent:deliver` as core hands it over for a capable server: the core's answers land in `h.frames`. */
function deliver(h: Harness, agentId: string, content: string, { msg }: { msg?: AgentMessage } = {}): Delivered {
  const delivered = msg ?? message(content);
  const deliveryId = `d-${delivered.message_id}`;
  const push = (frame: Frame) => { h.frames.push(frame); };
  const sent = delivered.seq;
  const outcome = h.manager.deliverMessage(agentId, delivered, {
    deliveryId,
    ackOnTake: true,
    onPending: () => push({ type: "agent:delivery:pending", agentId, seq: sent, deliveryId }),
    onRejectedHeld: () => push({ type: "agent:delivery:rejected", agentId, seq: sent, deliveryId, reason: "held" }),
    onRejectedNoProcess: () => push({ type: "agent:delivery:rejected", agentId, seq: sent, deliveryId, reason: "no_process" }),
  });
  const result: Delivered = { message: delivered, result: null, settled: Promise.resolve(outcome) };
  void result.settled.then((accepted) => {
    result.result = accepted;
    if (accepted) push({ type: "agent:deliver:ack", agentId, seq: sent, deliveryId });
  });
  return result;
}

/**
 * A tracked mention (`agent:deliver` with `mentionDelivery`) as core hands it over: its
 * transitions, ack and terminal error land in `h.frames` (`mention:<stage>`, `agent:deliver:ack`).
 */
function deliverMention(h: Harness, agentId: string, content: string, { msg }: { msg?: AgentMessage } = {}): Delivered {
  const delivered = msg ?? message(content);
  const occurrenceId = `occ-${delivered.message_id}`;
  const push = (frame: Frame) => { h.frames.push(frame); };
  const sent = delivered.seq;
  const outcome = h.manager.deliverMessage(agentId, delivered, {
    deliveryId: occurrenceId,
    mentionDelivery: { occurrenceId, messageId: delivered.message_id!, machineId: "machine-1", launchId: `launch-${agentId}`, sessionId: `session-${agentId}` },
    ackOnTake: true,
    onMentionTransition: (stage: string) => push({ type: `mention:${stage}`, agentId, seq: sent }),
    onMentionAck: () => push({ type: "agent:deliver:ack", agentId, seq: sent }),
    onMentionTerminalError: (code: string) => push({ type: "mention:terminal_error", agentId, seq: sent, reason: code }),
    onPending: () => push({ type: "agent:delivery:pending", agentId, seq: sent }),
    onRejectedHeld: () => push({ type: "agent:delivery:rejected", agentId, seq: sent, reason: "held" }),
  } as never);
  const result: Delivered = { message: delivered, result: null, settled: Promise.resolve(outcome) };
  void result.settled.then((accepted) => { result.result = accepted; });
  return result;
}
const mentionFrames = (h: Harness, seqOf: number) => h.frames.filter((frame) => frame.seq === seqOf && (frame.type.startsWith("mention:") || frame.type === "agent:deliver:ack")).map((frame) => frame.type);

const writes = (h: Harness, agentId: string) => h.children.get(agentId)!.at(-1)!.writes;
const toldCount = (h: Harness, agentId: string, content: string) => writes(h, agentId).filter((write) => write.includes(content)).length;
const acks = (h: Harness, seqOf: number) => h.frames.filter((frame) => frame.type === "agent:deliver:ack" && frame.seq === seqOf);
const heldBack = (h: Harness) => h.frames.filter((frame) => frame.type === "agent:delivery:rejected" && frame.reason === "held").map((frame) => frame.seq);
const holds = (h: Harness, agentId: string) => h.frames.filter((frame) => frame.type === "agent:delivery:hold" && frame.agentId === agentId);
const inbox = (h: Harness, agentId: string) => (h.manager as unknown as { agents: Map<string, { inbox: AgentMessage[] }> }).agents.get(agentId)!.inbox;
const trialEvents = (h: Harness, outcome: string) => h.events.filter((event) => event.name === "daemon.agent.delivery_hold.trial" && event.attrs.outcome === outcome);

/** Advances the fake clock to `atMs` (timers included). */
async function advanceTo(atMs: number): Promise<void> {
  await vi.advanceTimersByTimeAsync(Math.max(0, atMs - Date.now()));
  await settle();
}

for (const kind of [
  { name: "billing", text: BILLING_TEXT, model: "test-model" },
  { name: "user_model_access", text: CODEX_PLAN_TEXT, model: "gpt-x" },
] as const) {
  test(`#107 a ${kind.name} hold states nextTrialAtMs; the server's trial then reaches the runtime; model output acks it once and releases every agent on the sign-in`, async () => {
    await withManager(async (h) => {
      await startIdle(h, A, { model: kind.model });
      await startIdle(h, B, { model: kind.model });
      const heldAt = Date.now();
      await hitError(h, A, kind.text);
      expect(providerLimitsOf(h.manager).ledger.invalidFor(SHARED, kind.model)).toMatchObject({ invalidReason: kind.name });
      const nextTrialAtMs = heldAt + TIMINGS.trialFirstDelayMs;
      for (const agentId of [A, B]) {
        expect(holds(h, agentId).at(-1), agentId).toMatchObject({ state: "held", reason: "credential_invalid", nextTrialAtMs });
        expect(holds(h, agentId).at(-1)!.untilMs).toBeUndefined();
      }

      // Before the time: handed back as before.
      const early = deliver(h, A, "too early");
      await settle(() => early.result !== null);
      expect(early.result).toBe(false);
      expect(toldCount(h, A, "too early")).toBe(0);

      await advanceTo(nextTrialAtMs);
      const trial = deliver(h, A, "the trial");
      await settle(() => toldCount(h, A, "the trial") > 0);
      expect(toldCount(h, A, "the trial"), "written past the hold").toBe(1);
      expect(trial.result, "its ack waits for the verdict").toBeNull();
      expect(trialEvents(h, "started").at(-1)?.attrs).toMatchObject({ agentId: A, host: "legacy" });
      // The trial's start closes the gate for every agent on the sign-in.
      for (const agentId of [A, B]) expect(holds(h, agentId).at(-1)!.nextTrialAtMs).toBe(Date.now() + TIMINGS.trialFirstDelayMs);

      await answer(h, A);
      await settle(() => trial.result !== null);
      expect(trial.result).toBe(true);
      expect(acks(h, trial.message.seq!)).toHaveLength(1);
      for (const agentId of [A, B]) {
        expect(holds(h, agentId).at(-1), agentId).toMatchObject({ state: "released", reason: "credential_invalid" });
        expect(["ledger", "trial_passed"]).toContain(holds(h, agentId).at(-1)!.releaseCause);
      }
      expect(providerLimitsOf(h.manager).ledger.hasAnyInvalid()).toBe(false);
      expect(trialEvents(h, "passed")).toHaveLength(1);
      await settle();
      expect(acks(h, trial.message.seq!), "acked once").toHaveLength(1);
    });
  }, 20_000);
}

test("#107 a failed trial: the doubled nextTrialAtMs is stated before the hand-back; the delivery goes back held, unacked, out of the inbox, written once; nothing new for the owner", async () => {
  await withManager(async (h) => {
    await startIdle(h, A);
    await startIdle(h, B);
    const beforeHold = h.frames.length;
    await hitError(h, A, BILLING_TEXT);
    const refusal = h.frames.slice(beforeHold);
    await advanceTo(holds(h, A).at(-1)!.nextTrialAtMs!);
    const trial = deliver(h, A, "the trial");
    await settle(() => toldCount(h, A, "the trial") > 0);
    const before = h.frames.length;

    // The runtime refuses again.
    const failedAt = Date.now();
    await hitError(h, A, BILLING_TEXT);
    await settle(() => trial.result !== null);
    expect(trial.result, "handed back, not acked").toBe(false);
    expect(acks(h, trial.message.seq!)).toHaveLength(0);
    expect(heldBack(h)).toEqual([trial.message.seq]);
    expect(inbox(h, A).some((queued) => queued.message_id === trial.message.message_id), "not kept in the inbox").toBe(false);
    expect(toldCount(h, A, "the trial"), "written once").toBe(1);
    const next = failedAt + 2 * TIMINGS.trialFirstDelayMs;
    for (const agentId of [A, B]) expect(holds(h, agentId).at(-1), agentId).toMatchObject({ state: "held", nextTrialAtMs: next });
    const rejectedAt = h.frames.findIndex((frame) => frame.type === "agent:delivery:rejected" && frame.seq === trial.message.seq);
    expect(h.frames.findIndex((frame) => frame.type === "agent:delivery:hold" && frame.agentId === A && frame.nextTrialAtMs === next)).toBeLessThan(rejectedAt);
    expect(trialEvents(h, "failed").at(-1)?.attrs).toMatchObject({ agentId: A, failures: 1, host: "legacy" });

    // What the failure sent: what the refusal that began the hold sent (the turn's frames, the same
    // error activity), the hold's restatement and the held rejection. No release, no restored
    // credential, nothing else the server could post or notify about.
    const sent = h.frames.slice(before);
    const refusalTypes = new Set([...refusal.map((frame) => frame.type), "agent:delivery:rejected"]);
    expect(sent.map((frame) => frame.type).filter((type) => !refusalTypes.has(type))).toEqual([]);
    expect(sent.filter((frame) => frame.type === "agent:delivery:hold").every((frame) => frame.state === "held")).toBe(true);
    const errorDetails = (frames: Frame[]) => [...new Set(frames
      .filter((frame) => frame.type === "agent:activity" && (frame as { detailKind?: string }).detailKind === "runtime_error")
      .map((frame) => `${frame.agentId}: ${(frame as { detail?: string }).detail}`))];
    expect(errorDetails(refusal)).toHaveLength(1);
    expect(errorDetails(sent)).toEqual(errorDetails(refusal));

    // Later deliveries before the next time go back; the next trial passes.
    await advanceTo(next);
    const again = deliver(h, A, "the trial", { msg: trial.message });
    await settle(() => toldCount(h, A, "the trial") > 1);
    await answer(h, A);
    await settle(() => again.result !== null);
    expect(again.result).toBe(true);
    expect(acks(h, trial.message.seq!)).toHaveLength(1);
    expect(holds(h, B).at(-1)).toMatchObject({ state: "released" });
  });
}, 20_000);

test("#107 a quota with its reset days away is tried at the quota's first wait, not at the reset; a passing trial releases the agents on the sign-in", async () => {
  await withManager(async (h) => {
    await startIdle(h, A);
    await startIdle(h, B);
    const resetsAtMs = Date.now() + 3 * 24 * 60 * MINUTE_MS;
    const hitAt = Date.now();
    await h.emit(A, [
      { kind: "error", message: QUOTA_TEXT, providerLimit: { kind: "quota_exhausted", resetsAt: new Date(resetsAtMs).toISOString() } },
      { kind: "turn_end", sessionId: `session-${A}` },
    ]);
    await settle(() => holds(h, B).length > 0);
    for (const agentId of [A, B]) {
      expect(holds(h, agentId).at(-1), agentId).toMatchObject({ state: "held", reason: "provider_limit", untilMs: resetsAtMs, nextTrialAtMs: hitAt + TIMINGS.quotaTrialFirstDelayMs });
    }

    await advanceTo(hitAt + TIMINGS.quotaTrialFirstDelayMs);
    const trial = deliver(h, B, "quota trial");
    await settle(() => toldCount(h, B, "quota trial") > 0);
    expect(toldCount(h, B, "quota trial"), "past the backoff's queue").toBe(1);
    expect(trial.result).toBeNull();

    await answer(h, B);
    await settle(() => trial.result !== null);
    expect(trial.result).toBe(true);
    expect(acks(h, trial.message.seq!)).toHaveLength(1);
    for (const agentId of [A, B]) {
      expect(holds(h, agentId).at(-1), agentId).toMatchObject({ state: "released", reason: "provider_limit" });
      expect(["ledger", "trial_passed"]).toContain(holds(h, agentId).at(-1)!.releaseCause);
    }
  });
}, 20_000);

test("#107 post-expiry: the expired billing record releases wait_ended; the next delivery that fails is handed back held and the hold stated again; a later trial passes and is acked once", async () => {
  await withManager(async (h) => {
    await startIdle(h, A);
    await hitError(h, A, BILLING_TEXT);
    expect(holds(h, A).at(-1)).toMatchObject({ state: "held", reason: "credential_invalid" });

    // Six hours on (the expiry, called directly: the trial timers in between are not the point).
    expect(providerLimitsOf(h.manager).ledger.expireInvalid(Date.now() + 7 * 60 * MINUTE_MS)).toHaveLength(1);
    await settle(() => holds(h, A).at(-1)?.state === "released");
    expect(holds(h, A).at(-1)).toMatchObject({ state: "released", reason: "credential_invalid", releaseCause: "wait_ended" });

    // The first real request after it is a trial: held, written, not acked yet.
    const first = deliver(h, A, "after the expiry");
    await settle(() => toldCount(h, A, "after the expiry") > 0);
    expect(toldCount(h, A, "after the expiry")).toBe(1);
    expect(first.result).toBeNull();
    expect(holds(h, A).at(-1)).toMatchObject({ state: "held", reason: "credential_invalid", nextTrialAtMs: Date.now() + TIMINGS.trialFirstDelayMs });

    // It fails: held again, not dropped and not acked.
    const failedAt = Date.now();
    await hitError(h, A, BILLING_TEXT);
    await settle(() => first.result !== null);
    expect(first.result).toBe(false);
    expect(acks(h, first.message.seq!)).toHaveLength(0);
    expect(heldBack(h)).toEqual([first.message.seq]);
    expect(inbox(h, A).some((queued) => queued.message_id === first.message.message_id)).toBe(false);
    expect(holds(h, A).at(-1)).toMatchObject({ state: "held", reason: "credential_invalid", nextTrialAtMs: failedAt + 2 * TIMINGS.trialFirstDelayMs });
    expect(providerLimitsOf(h.manager).ledger.invalidFor(SHARED, "test-model")).toMatchObject({ invalidReason: "billing" });

    // The server's next trial passes.
    await advanceTo(failedAt + 2 * TIMINGS.trialFirstDelayMs);
    const again = deliver(h, A, "after the expiry", { msg: first.message });
    await settle(() => toldCount(h, A, "after the expiry") > 1);
    await answer(h, A);
    await settle(() => again.result !== null);
    expect(again.result).toBe(true);
    expect(acks(h, first.message.seq!)).toHaveLength(1);
    expect(holds(h, A).at(-1)).toMatchObject({ state: "released" });
  });
}, 20_000);

test("#107 post-expiry: a trial that passes releases its own hold trial_passed; the next delivery is ordinary", async () => {
  await withManager(async (h) => {
    await startIdle(h, A);
    await hitError(h, A, BILLING_TEXT);
    providerLimitsOf(h.manager).ledger.expireInvalid(Date.now() + 7 * 60 * MINUTE_MS);
    await settle(() => holds(h, A).at(-1)?.state === "released");
    await vi.advanceTimersByTimeAsync(1_000);
    const first = deliver(h, A, "first after the expiry");
    await settle(() => toldCount(h, A, "first after the expiry") > 0);
    await answer(h, A);
    await settle(() => first.result !== null);
    expect(first.result).toBe(true);
    expect(holds(h, A).at(-1)).toMatchObject({ state: "released", releaseCause: "trial_passed" });
    const later = deliver(h, A, "an ordinary one");
    await settle(() => later.result !== null);
    expect(later.result, "acked at its write").toBe(true);
    expect(holds(h, A).filter((frame) => frame.state === "held")).toHaveLength(2);
  });
}, 20_000);

test("#107 a tracked mention is the trial too: received and pending, not drained while it runs; it fails (handed back held, not drained, not acked, out of the inbox), then the next trial passes (drained, acked once)", async () => {
  await withManager(async (h) => {
    await startIdle(h, A);
    await startIdle(h, B);
    await hitError(h, A, BILLING_TEXT);
    await advanceTo(holds(h, A).at(-1)!.nextTrialAtMs!);
    const trial = deliverMention(h, A, "mention trial");
    await settle(() => toldCount(h, A, "mention trial") > 0);
    expect(toldCount(h, A, "mention trial")).toBe(1);
    expect(mentionFrames(h, trial.message.seq!)).toEqual(["mention:daemon_received", "mention:daemon_pending"]);
    expect(trialEvents(h, "started").at(-1)?.attrs).toMatchObject({ agentId: A });

    // A trial waiting for its verdict is renewed pending as any waiting delivery is.
    await vi.advanceTimersByTimeAsync(AGENT_DELIVERY_PENDING_RENEW_MS - 1);
    await settle();
    const renewalsBefore = h.frames.filter((frame) => frame.type === "agent:delivery:pending" && frame.seq === trial.message.seq).length;
    await vi.advanceTimersByTimeAsync(2);
    await settle();
    expect(h.frames.filter((frame) => frame.type === "agent:delivery:pending" && frame.seq === trial.message.seq).length).toBe(renewalsBefore + 1);

    const failedAt = Date.now();
    await hitError(h, A, BILLING_TEXT);
    await settle(() => heldBack(h).includes(trial.message.seq));
    expect(heldBack(h)).toEqual([trial.message.seq]);
    expect(mentionFrames(h, trial.message.seq!), "not drained, not acked, no terminal error").toEqual(["mention:daemon_received", "mention:daemon_pending"]);
    expect(inbox(h, A).some((queued) => queued.message_id === trial.message.message_id)).toBe(false);
    const next = failedAt + 2 * TIMINGS.trialFirstDelayMs;
    for (const agentId of [A, B]) expect(holds(h, agentId).at(-1), agentId).toMatchObject({ state: "held", nextTrialAtMs: next });

    await advanceTo(next);
    const again = deliverMention(h, A, "mention trial", { msg: trial.message });
    await settle(() => toldCount(h, A, "mention trial") > 1);
    await answer(h, A);
    await settle(() => acks(h, trial.message.seq!).length > 0);
    expect(mentionFrames(h, trial.message.seq!).slice(2)).toEqual(["mention:daemon_received", "mention:daemon_pending", "mention:daemon_drained", "agent:deliver:ack"]);
    expect(again.result).toBe(true);
    for (const agentId of [A, B]) expect(holds(h, agentId).at(-1), agentId).toMatchObject({ state: "released" });
  });
}, 20_000);

test("#107 a tracked mention as the trial passes on the first try: drained and acked once, the sign-in released", async () => {
  await withManager(async (h) => {
    await startIdle(h, A);
    await startIdle(h, B);
    await hitError(h, A, CODEX_PLAN_TEXT);
    await advanceTo(holds(h, A).at(-1)!.nextTrialAtMs!);
    const trial = deliverMention(h, B, "mention to B");
    await settle(() => toldCount(h, B, "mention to B") > 0);
    expect(mentionFrames(h, trial.message.seq!)).toEqual(["mention:daemon_received", "mention:daemon_pending"]);
    await answer(h, B);
    await settle(() => acks(h, trial.message.seq!).length > 0);
    await settle();
    expect(mentionFrames(h, trial.message.seq!)).toEqual(["mention:daemon_received", "mention:daemon_pending", "mention:daemon_drained", "agent:deliver:ack"]);
    expect(heldBack(h)).toEqual([]);
    for (const agentId of [A, B]) expect(holds(h, agentId).at(-1), agentId).toMatchObject({ state: "released" });
  });
}, 20_000);

test("#107 a crash with the trial written: handed back held once and not carried into the held start's buffer, so nothing after the release tells it again", async () => {
  await withManager(async (h) => {
    await startIdle(h, A);
    await hitError(h, A, BILLING_TEXT);
    await advanceTo(holds(h, A).at(-1)!.nextTrialAtMs!);
    const trial = deliver(h, A, "trial before the crash");
    await settle(() => toldCount(h, A, "trial before the crash") > 0);

    h.children.get(A)!.at(-1)!.end(1);
    await settle(() => trial.result !== null);
    expect(trial.result).toBe(false);
    expect(heldBack(h)).toEqual([trial.message.seq]);
    expect(acks(h, trial.message.seq!)).toHaveLength(0);
    const buffered = (h.manager as unknown as { startingInboxes: { values: (agentId: string) => AgentMessage[] } }).startingInboxes.values(A);
    expect(buffered.some((queued) => queued.message_id === trial.message.message_id), "not in the held start's buffer").toBe(false);

    // The release finds nothing of it to start the agent with (the server sends it again).
    providerLimitsOf(h.manager).ledger.releaseInvalid(SHARED, "credentials_changed", { host: "oar", agentId: "oar-agent" });
    await settle();
    for (const child of h.children.get(A)!.slice(1)) expect(child.writes.some((write) => write.includes("trial before the crash"))).toBe(false);
    expect(heldBack(h)).toEqual([trial.message.seq]);
  });
}, 20_000);

// #107 review fixes.
test("#107 review: a post-expiry trial that ends without output records the expired record again with its own readiness code, so the readiness file tracks the hold again", async () => {
  await withManager(async (h) => {
    await startIdle(h, A);
    providerLimitsOf(h.manager).ledger.recordInvalid(SHARED, { invalidReason: "user_reauth", recordedAtMs: Date.now(), code: "verification_required" }, { host: "legacy" });
    await settle(() => holds(h, A).at(-1)?.state === "held");
    providerLimitsOf(h.manager).ledger.expireInvalid(Date.now() + 7 * 60 * MINUTE_MS);
    await settle(() => holds(h, A).at(-1)?.state === "released");
    const first = deliver(h, A, "after the expiry");
    await settle(() => toldCount(h, A, "after the expiry") > 0);
    // The turn ends with no output and no refusal.
    await h.emit(A, [{ kind: "turn_end", sessionId: `session-${A}` }]);
    await settle(() => first.result !== null);
    expect(first.result).toBe(false);
    expect(providerLimitsOf(h.manager).ledger.invalidFor(SHARED, null)).toMatchObject({ invalidReason: "user_reauth", code: "verification_required" });
    expect(holds(h, A).at(-1)).toMatchObject({ state: "held", reason: "credential_invalid" });
  });
}, 20_000);

test("#107 review: a runtime that cannot take a trial on this host (no stdin notification) states its hold without a trial time, so the server offers none", async () => {
  await withManager(async (h) => {
    await startIdle(h, A);
    await hitError(h, A, BILLING_TEXT);
    const held = holds(h, A).at(-1)!;
    expect(held).toMatchObject({ state: "held", reason: "credential_invalid" });
    expect(held.nextTrialAtMs).toBeUndefined();
  }, { driver: { supportsStdinNotification: false } });
}, 20_000);
