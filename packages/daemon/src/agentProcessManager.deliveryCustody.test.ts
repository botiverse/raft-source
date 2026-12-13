// #136 delivery custody on the legacy host (docs/contracts/agent-delivery-hold.md,
// "Daemon, legacy host"): to a server that reads delivery holds, a plain
// delivery is tracked as a mention is and acked only once the runtime was told
// it, reported pending (and renewed) while it waits, and never kept through a
// stated hold: the hold is stated (`agent:delivery:hold`), the deliveries not
// yet told go back (`held`), and the release says so.
import { EventEmitter } from "node:events";
import type { ChildProcess } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { AGENT_DELIVERY_PENDING_RENEW_MS, asAxSurfaceText, type AgentConfig, type AgentMessage, type MachineToServerMessage } from "@botiverse/raft-shared";
import { AgentProcessManager } from "./agentProcessManager";
import { providerLimitsOf } from "./testing/providerLimitLedgerService";
import { providerLimitCredentialKey } from "./providerLimitLedger";
import { setDaemonFetchImplForTests } from "./daemonFetch";
import type { ParsedEvent, RuntimeDriver } from "./drivers/index";
import { promptConfig } from "./testing/promptFixture";
import { drainAgentManagerForTests } from "./testing/agentManagerTeardown";

const A = "agent-a";
const B = "agent-b";
const QUOTA_TEXT = "You've hit your usage limit. Try again later.";
const MINUTE_MS = 60_000;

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

type Frame = { type: string; agentId?: string; launchId?: string; seq?: number; deliveryId?: string; reason?: string; state?: string; releaseCause?: string; detailKind?: string; untilMs?: number; nextTrialAtMs?: number; runtimeError?: { errorClass?: string }; spawnFailure?: { reason?: string } };

type Harness = {
  manager: AgentProcessManager;
  children: Map<string, FakeChild[]>;
  events: Array<{ name: string; attrs: Record<string, unknown> }>;
  /** Every frame the manager sent to the server, and the core's frames for each delivery (ack, pending, held). */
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

async function withManager(run: (h: Harness) => Promise<void>, opts: { busyDeliveryMode?: RuntimeDriver["busyDeliveryMode"]; capable?: boolean; startupReadiness?: RuntimeDriver["startupReadiness"] } = {}): Promise<void> {
  const dataDir = await mkdtemp(path.join(os.tmpdir(), "raft-legacy-custody-test-"));
  const children = new Map<string, FakeChild[]>();
  const parsed = new Map<string, ParsedEvent[]>();
  const driver: RuntimeDriver = {
    id: "prompt-test",
    lifecycle: { kind: "persistent", stdin: "direct", inFlightWake: "steer" },
    communication: { chat: "slock_cli", runtimeControl: "none" },
    session: { recovery: "resume_or_fresh", compaction: "reported", compactionFailure: "does_not_stick" } as const,
    model: { detectedModelsVerifiedAs: "suggestion_only" },
    ...(opts.startupReadiness ? { startupReadiness: opts.startupReadiness } : {}),
    supportsStdinNotification: true,
    // Nothing reaches a busy runtime: a delivery waits for the turn end.
    busyDeliveryMode: opts.busyDeliveryMode ?? "none",
    supportsNativeStandingPrompt: true,
    buildSystemPrompt: () => asAxSurfaceText("standing"),
    spawn: (ctx) => {
      const child = new FakeChild();
      children.set(ctx.agentId, [...(children.get(ctx.agentId) ?? []), child]);
      return { process: child as unknown as ChildProcess };
    },
    parseLine: (line) => parsed.get(line) ?? [],
    encodeStdinMessage: (text) => text,
  };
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
  });
  manager.setServerDeliveryHoldCapable(opts.capable ?? true);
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

/** A live agent in a turn: its first turn ended, then a message started another. */
async function startBusy(h: Harness, agentId: string): Promise<void> {
  await h.manager.startAgent(agentId, config(agentId));
  await endTurn(h, agentId);
  expect(await h.manager.deliverMessage(agentId, message("start a turn"))).toBe(true);
  await settle();
}

async function endTurn(h: Harness, agentId: string): Promise<void> {
  await h.emit(agentId, [{ kind: "turn_end", sessionId: `session-${agentId}` }]);
}

/** A quota that resets in 30 minutes, hit by the agent's own turn (which ends with it). */
async function hitQuota(h: Harness, agentId: string): Promise<number> {
  const resetsAtMs = Date.now() + 30 * MINUTE_MS;
  await h.emit(agentId, [
    { kind: "error", message: QUOTA_TEXT, providerLimit: { kind: "quota_exhausted", resetsAt: new Date(resetsAtMs).toISOString() } },
    { kind: "turn_end", sessionId: `session-${agentId}` },
  ]);
  return resetsAtMs;
}

/** `agent:deliver` as core hands it over for a capable server: the core's answers land in `h.frames`. */
type Delivered = { message: AgentMessage; result: boolean | null; settled: Promise<boolean> };
function deliver(h: Harness, agentId: string, content: string, { ackOnTake = true, msg }: { ackOnTake?: boolean; msg?: AgentMessage } = {}): Delivered {
  const delivered = msg ?? message(content);
  const deliveryId = `d-${delivered.message_id}`;
  const push = (frame: Frame) => { h.frames.push(frame); };
  const sent = delivered.seq;
  const outcome = h.manager.deliverMessage(agentId, delivered, {
    deliveryId,
    ...(ackOnTake ? {
      ackOnTake: true,
      onPending: () => push({ type: "agent:delivery:pending", agentId, seq: sent, deliveryId }),
      onRejectedHeld: () => push({ type: "agent:delivery:rejected", agentId, seq: sent, deliveryId, reason: "held" }),
    } : {}),
    onRejectedNoProcess: () => push({ type: "agent:delivery:rejected", agentId, seq: sent, deliveryId, reason: "no_process" }),
  });
  const result: Delivered = { message: delivered, result: null, settled: Promise.resolve(outcome) };
  void result.settled.then((accepted) => {
    result.result = accepted;
    if (accepted) push({ type: "agent:deliver:ack", agentId, seq: sent, deliveryId });
  });
  return result;
}

const writes = (h: Harness, agentId: string) => h.children.get(agentId)!.at(-1)!.writes;
const told = (h: Harness, agentId: string, content: string) => writes(h, agentId).some((write) => write.includes(content));
const acks = (h: Harness, seqOf: number) => h.frames.filter((frame) => frame.type === "agent:deliver:ack" && frame.seq === seqOf);
const pendings = (h: Harness, seqOf: number) => h.frames.filter((frame) => frame.type === "agent:delivery:pending" && frame.seq === seqOf);
const heldBack = (h: Harness) => h.frames.filter((frame) => frame.type === "agent:delivery:rejected" && frame.reason === "held").map((frame) => frame.seq);
const holds = (h: Harness, agentId: string) => h.frames.filter((frame) => frame.type === "agent:delivery:hold" && frame.agentId === agentId);

test("ack on take: a delivery to a busy agent is reported pending and acked only once its turn end tells the runtime", async () => {
  await withManager(async (h) => {
    await startBusy(h, A);
    const d = deliver(h, A, "while busy");
    await settle();
    expect(d.result, "not acked while it waits").toBeNull();
    expect(pendings(h, d.message.seq!)).toHaveLength(1);
    expect(told(h, A, "while busy")).toBe(false);
    await endTurn(h, A);
    await settle(() => d.result !== null);
    expect(told(h, A, "while busy")).toBe(true);
    expect(d.result).toBe(true);
    expect(acks(h, d.message.seq!)).toHaveLength(1);
    expect(heldBack(h)).toEqual([]);
  });
}, 20_000);

test("ack on take: a delivery to an idle agent is acked once it is written", async () => {
  await withManager(async (h) => {
    await startBusy(h, A);
    await endTurn(h, A);
    const d = deliver(h, A, "while idle");
    await settle(() => d.result !== null);
    expect(told(h, A, "while idle")).toBe(true);
    expect(d.result).toBe(true);
    expect(pendings(h, d.message.seq!)).toHaveLength(0);
  });
}, 20_000);

test("an older server: a delivery to a busy agent is acked on custody, at once, and nothing is stated", async () => {
  await withManager(async (h) => {
    await startBusy(h, A);
    const d = deliver(h, A, "custody", { ackOnTake: false });
    await settle(() => d.result !== null);
    expect(d.result).toBe(true);
    expect(told(h, A, "custody")).toBe(false);
    await hitQuota(h, A);
    expect(holds(h, A)).toEqual([]);
  }, { capable: false });
}, 20_000);

test("a 25-minute turn: the waiting delivery is renewed pending every 10 minutes, then acked once at the turn end", async () => {
  await withManager(async (h) => {
    await startBusy(h, A);
    const d = deliver(h, A, "long wait");
    await settle();
    expect(pendings(h, d.message.seq!)).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(25 * MINUTE_MS);
    await settle();
    expect(pendings(h, d.message.seq!), "reported, then renewed at 10 and 20 minutes").toHaveLength(3);
    expect(AGENT_DELIVERY_PENDING_RENEW_MS).toBe(10 * MINUTE_MS);
    await endTurn(h, A);
    await settle(() => d.result !== null);
    expect(acks(h, d.message.seq!)).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(20 * MINUTE_MS);
    await settle();
    expect(pendings(h, d.message.seq!), "no renewal once taken").toHaveLength(3);
  });
}, 20_000);

test("a quota hold is stated first, then the deliveries not yet told go back held; a delivery while held goes back at once; the reset releases", async () => {
  await withManager(async (h) => {
    await startBusy(h, A);
    const waiting = deliver(h, A, "queued before the limit");
    await settle();
    // The turn hits the quota and ends: the queued delivery is not told (the backoff holds it).
    const untilMs = await hitQuota(h, A);
    await settle(() => waiting.result !== null);
    const held = holds(h, A);
    expect(held[0]).toMatchObject({ state: "held", reason: "provider_limit", untilMs });
    // #proj-runtime:#107: the sign-in's trial time is stated too (a used-up quota: at its reset, at most 30 minutes out).
    expect(held[0]!.nextTrialAtMs).toBe(untilMs);
    expect(waiting.result, "handed back, not acked").toBe(false);
    expect(heldBack(h)).toEqual([waiting.message.seq]);
    expect(h.frames.indexOf(held[0]!)).toBeLessThan(h.frames.findIndex((frame) => frame.reason === "held"));
    expect(told(h, A, "queued before the limit")).toBe(false);

    const later = deliver(h, A, "while held");
    await settle(() => later.result !== null);
    expect(later.result).toBe(false);
    expect(heldBack(h)).toEqual([waiting.message.seq, later.message.seq]);

    await vi.advanceTimersByTimeAsync(untilMs - Date.now() + 1_000);
    await settle(() => holds(h, A).at(-1)?.state === "released");
    // #proj-runtime:#106: the backoff ran out: no evidence the limit is over.
    expect(holds(h, A).at(-1)).toMatchObject({ state: "released", reason: "provider_limit", releaseCause: "wait_ended" });
    expect(told(h, A, "queued before the limit"), "what went back is the server's to send again").toBe(false);
    expect(acks(h, waiting.message.seq!)).toHaveLength(0);
  });
}, 20_000);

test("a shared sign-in's limit holds the other agent on it: stated and its queued delivery handed back", async () => {
  await withManager(async (h) => {
    await startBusy(h, A);
    await startBusy(h, B);
    const forB = deliver(h, B, "for B");
    await settle();
    await hitQuota(h, A);
    await settle(() => forB.result !== null);
    expect(holds(h, B)[0]).toMatchObject({ state: "held", reason: "provider_limit" });
    expect(forB.result).toBe(false);
    expect(heldBack(h)).toContain(forB.message.seq);
  });
}, 20_000);

test("after a ready every hold is stated again; a release made while disconnected reaches the server after the next ready", async () => {
  await withManager(async (h) => {
    await startBusy(h, A);
    const untilMs = await hitQuota(h, A);
    expect(holds(h, A)).toHaveLength(1);
    h.manager.restateDeliveryHolds();
    expect(holds(h, A).map((frame) => frame.state)).toEqual(["held", "held"]);
    // Disconnected, the reset passes: nothing can be sent.
    h.manager.setServerDeliveryHoldCapable(false);
    await vi.advanceTimersByTimeAsync(untilMs - Date.now() + 1_000);
    await settle();
    expect(holds(h, A)).toHaveLength(2);
    h.manager.setServerDeliveryHoldCapable(true);
    await settle();
    expect(holds(h, A).at(-1)).toMatchObject({ state: "released", releaseCause: "wait_ended" });
  });
}, 20_000);

test("a stop with a delivery waiting acks it as custody did (unread on the server for the next start); no hand-back", async () => {
  await withManager(async (h) => {
    await startBusy(h, A);
    const d = deliver(h, A, "waiting at the stop");
    await settle();
    expect(d.result).toBeNull();
    await h.manager.stopAgent(A);
    await settle(() => d.result !== null);
    expect(d.result).toBe(true);
    expect(heldBack(h)).toEqual([]);
  });
}, 20_000);

test("a re-send of a waiting delivery is reported pending at once and acked once, at the take", async () => {
  await withManager(async (h) => {
    await startBusy(h, A);
    const first = deliver(h, A, "sent twice");
    await settle();
    const again = deliver(h, A, "sent twice", { msg: first.message });
    await settle();
    expect(first.result, "the earlier copy is answered by the re-send").toBe(false);
    expect(pendings(h, first.message.seq!)).toHaveLength(2);
    await endTurn(h, A);
    await settle(() => again.result !== null);
    expect(again.result).toBe(true);
    expect(acks(h, first.message.seq!)).toHaveLength(1);
    expect(writes(h, A).filter((write) => write.includes("sent twice"))).toHaveLength(1);
  });
}, 20_000);

test("an invalid sign-in recorded elsewhere holds the agent: stated without an untilMs, its queued delivery handed back; the ledger release says released", async () => {
  await withManager(async (h) => {
    await startBusy(h, A);
    const d = deliver(h, A, "queued before the sign-in broke");
    await settle();
    providerLimitsOf(h.manager).ledger.recordInvalid("shared:codex", { invalidReason: "user_reauth", recordedAtMs: Date.now() }, { host: "oar", agentId: "oar-agent" });
    await settle(() => d.result !== null);
    expect(holds(h, A)[0]).toMatchObject({ state: "held", reason: "credential_invalid" });
    expect(holds(h, A)[0]!.untilMs).toBeUndefined();
    expect(d.result).toBe(false);
    expect(heldBack(h)).toEqual([d.message.seq]);
    providerLimitsOf(h.manager).ledger.releaseInvalid("shared:codex", "model_output", { host: "oar", agentId: "oar-agent" });
    await settle(() => holds(h, A).at(-1)?.state === "released");
    expect(holds(h, A).at(-1)).toMatchObject({ state: "released", reason: "credential_invalid", releaseCause: "ledger" });
  });
}, 20_000);

test("#106: a ledger release from the other host ends an idle agent's hold as ledger evidence (its flush syncs it first)", async () => {
  await withManager(async (h) => {
    await startBusy(h, A);
    await hitQuota(h, A);
    expect(holds(h, A).at(-1)).toMatchObject({ state: "held" });
    // Idle, nothing queued (the usual held agent: its deliveries went back to the server).
    const key = providerLimitCredentialKey(A, config(A));
    providerLimitsOf(h.manager).ledger.releaseMatching(key, "model_output", { host: "oar", agentId: "oar-agent" }, () => true, Date.now());
    await settle(() => holds(h, A).at(-1)?.state === "released");
    expect(holds(h, A).at(-1)).toMatchObject({ state: "released", reason: "provider_limit", releaseCause: "ledger" });
  });
}, 20_000);

test("#106: a ledger release while disconnected still says ledger once the hold is synced after the next ready", async () => {
  await withManager(async (h) => {
    await startBusy(h, A);
    await hitQuota(h, A);
    h.manager.setServerDeliveryHoldCapable(false);
    const key = providerLimitCredentialKey(A, config(A));
    providerLimitsOf(h.manager).ledger.releaseMatching(key, "account_usage_available", { host: "oar", agentId: "oar-agent" }, () => true, Date.now());
    await settle();
    expect(holds(h, A).at(-1)).toMatchObject({ state: "held" });
    h.manager.setServerDeliveryHoldCapable(true);
    await settle(() => holds(h, A).at(-1)?.state === "released");
    expect(holds(h, A).at(-1)).toMatchObject({ state: "released", releaseCause: "ledger" });
  });
}, 20_000);

test("#106: disconnected, a backoff that ran out is not taken for a ledger release on another sign-in", async () => {
  await withManager(async (h) => {
    await startBusy(h, A);
    const untilMs = await hitQuota(h, A);
    h.manager.setServerDeliveryHoldCapable(false);
    await vi.advanceTimersByTimeAsync(untilMs - Date.now() + 1_000);
    await settle();
    providerLimitsOf(h.manager).ledger.record("agent:unrelated", { attempts: 1, reason: "rate_limited", untilMs: Date.now() + MINUTE_MS * 60, providerLimitKind: "quota_exhausted", recordedAtMs: Date.now() }, { host: "oar", agentId: "unrelated" });
    providerLimitsOf(h.manager).ledger.releaseMatching("agent:unrelated", "model_output", { host: "oar", agentId: "unrelated" }, () => true, Date.now());
    h.manager.setServerDeliveryHoldCapable(true);
    await settle(() => holds(h, A).at(-1)?.state === "released");
    expect(holds(h, A).at(-1)).toMatchObject({ state: "released", releaseCause: "wait_ended" });
  });
}, 20_000);

test("a plain runtime-error backoff (no stated hold) keeps the delivery, reported pending, and acks it once its flush tells the runtime", async () => {
  await withManager(async (h) => {
    await startBusy(h, A);
    await endTurn(h, A);
    // An idle agent in a plain runtime-error backoff (no provider limit: no stated hold).
    const live = (h.manager as unknown as { agents: Map<string, { runtimeErrorDeliveryBackoff: unknown }> }).agents.get(A)!;
    live.runtimeErrorDeliveryBackoff = { kind: "backing_off", attempts: 1, reason: "runtime_error", untilMs: Date.now() + 5 * MINUTE_MS, timer: null, recheckTimer: null };
    const d = deliver(h, A, "during the backoff");
    await settle();
    expect(holds(h, A), "no hold stated for a plain backoff").toEqual([]);
    expect(told(h, A, "during the backoff")).toBe(false);
    expect(d.result, "kept, not acked and not dropped").toBeNull();
    expect(pendings(h, d.message.seq!)).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(6 * MINUTE_MS);
    await settle(() => told(h, A, "during the backoff"));
    expect(told(h, A, "during the backoff"), "the backoff's flush tells it").toBe(true);
    await endTurn(h, A);
    await settle(() => d.result !== null);
    expect(d.result).toBe(true);
    expect(acks(h, d.message.seq!)).toHaveLength(1);
  });
}, 20_000);

test("a silent stop (a move to the other host) releases a stated hold", async () => {
  await withManager(async (h) => {
    await startBusy(h, A);
    await hitQuota(h, A);
    expect(holds(h, A).at(-1)).toMatchObject({ state: "held" });
    await h.manager.stopAgent(A, { silent: true });
    await settle(() => holds(h, A).at(-1)?.state === "released");
    expect(holds(h, A).at(-1)).toMatchObject({ state: "released", reason: "provider_limit", releaseCause: "left" });
  });
}, 20_000);

test("a transient delivery is acked once written; one dropped while the agent is busy is not acked (the server offers it again)", async () => {
  await withManager(async (h) => {
    await startBusy(h, A);
    const busy = { ...message("notice while busy"), seq: 0 };
    const outcome = h.manager.deliverMessage(A, busy, { deliveryId: "d-t1", transient: true, ackOnTake: true });
    expect(await Promise.resolve(outcome)).toBe(false);
    await endTurn(h, A);
    const idle = { ...message("notice while idle"), seq: 0 };
    const written = h.manager.deliverMessage(A, idle, { deliveryId: "d-t2", transient: true, ackOnTake: true });
    expect(await Promise.resolve(written)).toBe(true);
    await settle();
    expect(told(h, A, "notice while idle")).toBe(true);
  });
}, 20_000);

test("#proj-runtime:#133: BillingError then session/prompt Internal error on initial_turn keeps live session held and emits no agent:runtime:ready", async () => {
  await withManager(async (h) => {
    await h.manager.startAgent(A, promptConfig({ name: A, displayName: A, runtime: "grok", model: "grok-4.7" }), message("wake msg"), undefined, undefined, "launch-1");
    await settle();
    const child = h.children.get(A)?.[0];
    expect(child).toBeDefined();

    await h.emit(A, [
      { kind: "session_init", sessionId: "sess-grok-1" },
      { kind: "error", message: "HTTP 402: credit balance is too low" },
      { kind: "error", message: "Internal error", startupRequestMethod: "session/prompt" },
    ]);
    await settle(() => holds(h, A).length > 0);

    expect(h.frames.filter((frame) => frame.type === "agent:runtime:ready"), "error never reports startup readiness").toEqual([]);
    expect(child!.exitCode, "live session stays alive in credential_invalid hold").toBeNull();
    expect(h.frames.filter((frame) => frame.type === "agent:activity" && frame.detailKind === "runtime_unavailable"), "no runtime_spawn_failed emitted").toEqual([]);
    expect(holds(h, A)).toHaveLength(1);
    expect(holds(h, A)[0]).toMatchObject({ state: "held", reason: "credential_invalid" });
    expect(holds(h, A).some((frame) => frame.state === "released" && frame.releaseCause === "left")).toBe(false);

    // Advancing well past the startup timeout does not kill the held process.
    await vi.advanceTimersByTimeAsync(15 * MINUTE_MS);
    await settle();
    expect(child!.exitCode, "startup timeout was disarmed by the error").toBeNull();
    expect(h.frames.filter((frame) => frame.type === "agent:activity" && frame.detailKind === "runtime_unavailable")).toEqual([]);

    // Once billing recovers and a later trial turn produces real model output, startup readiness and hold release both fire.
    const nextTrialAtMs = holds(h, A).at(-1)?.nextTrialAtMs;
    expect(typeof nextTrialAtMs).toBe("number");
    await vi.advanceTimersByTimeAsync(Math.max(0, nextTrialAtMs! - Date.now()));
    const trial = deliver(h, A, "trial after billing top-up");
    await settle(() => told(h, A, "trial after billing top-up"));
    await h.emit(A, [{ kind: "text", text: "back online" }, { kind: "turn_end", sessionId: "sess-grok-1" }]);
    await settle(() => holds(h, A).at(-1)?.state === "released" && trial.result !== null);
    expect(trial.result).toBe(true);
    expect(h.frames.filter((frame) => frame.type === "agent:runtime:ready")).toEqual([
      { type: "agent:runtime:ready", agentId: A, launchId: "launch-1" },
    ]);
    expect(holds(h, A).at(-1)).toMatchObject({ state: "released", reason: "credential_invalid" });
    expect(["ledger", "trial_passed"]).toContain(holds(h, A).at(-1)?.releaseCause);
  }, { startupReadiness: "initial_turn" });
}, 20_000);

test("#proj-runtime:#133: direct BillingError on initial session/prompt keeps live session held and records credential_invalid", async () => {
  await withManager(async (h) => {
    await h.manager.startAgent(A, promptConfig({ name: A, displayName: A, runtime: "grok", model: "grok-4.7" }), message("wake msg"), undefined, undefined, "launch-2");
    await settle();
    const child = h.children.get(A)?.[0];
    expect(child).toBeDefined();

    await h.emit(A, [
      { kind: "session_init", sessionId: "sess-grok-2" },
      { kind: "error", message: "HTTP 402: credit balance is too low", startupRequestMethod: "session/prompt" },
    ]);
    await settle(() => holds(h, A).length > 0);

    expect(h.frames.filter((frame) => frame.type === "agent:runtime:ready")).toEqual([]);
    expect(child!.exitCode, "live session stays alive").toBeNull();
    expect(holds(h, A)).toHaveLength(1);
    expect(holds(h, A)[0]).toMatchObject({ state: "held", reason: "credential_invalid" });
    expect(h.frames.some((frame) => frame.type === "agent:activity" && frame.runtimeError?.errorClass === "BillingError")).toBe(true);
    expect(h.frames.some((frame) => frame.type === "agent:activity" && frame.detailKind === "runtime_unavailable")).toBe(false);
  }, { startupReadiness: "initial_turn" });
}, 20_000);

test("#proj-runtime:#133: error followed by bare turn_end with zero model output does not emit agent:runtime:ready", async () => {
  await withManager(async (h) => {
    await h.manager.startAgent(A, promptConfig({ name: A, displayName: A, runtime: "grok", model: "grok-4.7" }), message("wake msg"), undefined, undefined, "launch-3");
    await settle();

    await h.emit(A, [
      { kind: "session_init", sessionId: "sess-grok-3" },
      { kind: "error", message: "Grok Build turn was cancelled" },
      { kind: "turn_end", sessionId: "sess-grok-3" },
    ]);
    await settle();

    expect(h.frames.filter((frame) => frame.type === "agent:runtime:ready")).toEqual([]);
  }, { startupReadiness: "initial_turn" });
}, 20_000);
