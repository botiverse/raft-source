// #proj-raft-computer:#46 (reconciler, step 2): usage and rate limits belong
// to the provider account, not to one agent. Agents on the same machine-shared
// sign-in share one provider-limit backoff, keyed `shared:<runtime>`: when one
// of them hits the limit, the others hold their deliveries until the same
// deadline instead of each running into it, an agent started later restores
// it, and a web login for that runtime ends it for all of them. An agent on
// its own credentials (own CODEX_HOME ...) keeps a limit of its own
// (`agent:<id>`), exactly as before.
import { EventEmitter } from "node:events";
import type { ChildProcess } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { utcInstantFromDate, type AccountUsageSnapshot } from "@botiverse/oar";
import { asAxSurfaceText, type AgentConfig, type AgentMessage, type CredentialHoldReason, type MachineToServerMessage, type RuntimeAccountUsageProvider } from "@botiverse/raft-shared";
import { AgentProcessManager } from "./agentProcessManager";
import { providerLimitsOf } from "./testing/providerLimitLedgerService";
import { setDaemonFetchImplForTests } from "./daemonFetch";
import { ClaudeEventNormalizer } from "./drivers/claudeEventNormalizer";
import { formatProviderLimitHeldDetail } from "./runtimeErrorDeliveryPolicy";
import type { ParsedEvent, RuntimeDriver } from "./drivers/index";
import { promptConfig } from "./testing/promptFixture";
import { drainAgentManagerForTests } from "./testing/agentManagerTeardown";
import { codexShared, limitEvents, limitHarness, message as oarMessage, sleep, startRequest, until } from "./testing/oarAgentHostHarness";

const A = "agent-a";
const B = "agent-b";
const C = "agent-c-own-home";
const D = "agent-d";
const SHARED = "shared:codex";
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

type LiveProcess = { inbox: AgentMessage[]; runtimeErrorDeliveryBackoff: { kind: string; attempts: number; untilMs: number; reason: string } };
type ProviderLimitRecord = { attempts: number; untilMs: number; reason: string; providerLimitKind: string; resetsAt?: string; recordedAtMs: number };
type Internals = {
  agents: Map<string, LiveProcess>;
  lifecycleRecords: {
    /** Without `nowMs` nothing counts as expired: a read that prunes nothing. */
    getProviderLimit(key: string, nowMs?: number): ProviderLimitRecord | undefined;
    /** The store itself, to see whether a record is still there without reading it. */
    providerLimits: Map<string, ProviderLimitRecord>;
  };
};

type Harness = {
  manager: AgentProcessManager;
  m: Internals;
  children: Map<string, FakeChild[]>;
  events: Array<{ name: string; attrs: Record<string, unknown> }>;
  /** Every frame sent to the server. */
  frames: MachineToServerMessage[];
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

async function withManager(
  run: (h: Harness) => Promise<void>,
  opts: {
    readAccountUsageForQuotaReset?: (input: {
      provider: RuntimeAccountUsageProvider;
      config: AgentConfig;
    }) => Promise<AccountUsageSnapshot>;
  } = {},
): Promise<void> {
  const dataDir = await mkdtemp(path.join(os.tmpdir(), "raft-shared-credential-limit-test-"));
  const children = new Map<string, FakeChild[]>();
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
  const frames: MachineToServerMessage[] = [];
  const manager = new AgentProcessManager((frame) => { frames.push(frame); }, "sk_machine_test", {
    dataDir, slockHome: dataDir, runtimeSessionHomeDir: dataDir,
    daemonVersion: "1.0.1-test", computerVersion: "2.0.1-test",
    serverUrl: "https://raft.example.test", driverResolver: () => driver,
    runtimeErrorDeliveryBackoff: { jitterRatio: 0 },
    runtimeStartScheduler: { minStartIntervalMs: 0 },
    ...(opts.readAccountUsageForQuotaReset ? { readAccountUsageForQuotaReset: opts.readAccountUsageForQuotaReset } : {}),
  });
  const events: Array<{ name: string; attrs: Record<string, unknown> }> = [];
  const m = manager as unknown as Internals & { recordDaemonEvent: (name: string, attrs: Record<string, unknown>, ...rest: unknown[]) => void };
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
    await run({ manager, m, children, events, frames, emit });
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

/** Own credential home: `sharedCredentialsAuthRuntime` is null, so the limit is keyed `agent:<id>`. */
const ownHome = { envVars: { CODEX_HOME: "/srv/codex-agent-c" } };

/** A live agent whose first turn has ended: idle, with a session, so a delivery goes straight to stdin. */
async function startIdle(h: Harness, agentId: string, overrides: Partial<AgentConfig> = {}): Promise<void> {
  await h.manager.startAgent(agentId, config(agentId, overrides));
  await h.emit(agentId, [{ kind: "turn_end", sessionId: `session-${agentId}` }]);
}

/** A quota that resets in 30 minutes (under the 60-minute cap, so the wait is exactly until then). */
async function hitQuota(h: Harness, agentId: string): Promise<number> {
  const resetsAtMs = Date.now() + 30 * MINUTE_MS;
  await h.emit(agentId, [
    { kind: "error", message: QUOTA_TEXT, providerLimit: { kind: "quota_exhausted", resetsAt: new Date(resetsAtMs).toISOString() } },
    { kind: "turn_end", sessionId: `session-${agentId}` },
  ]);
  return resetsAtMs;
}

const writes = (h: Harness, agentId: string) => h.children.get(agentId)!.at(-1)!.writes.length;

/** Whether a fresh delivery reaches the agent's runtime now (rather than being held in its inbox). */
async function deliveryReachesRuntime(h: Harness, agentId: string, content: string): Promise<boolean> {
  const before = writes(h, agentId);
  expect(await h.manager.deliverMessage(agentId, message(content))).toBe(true);
  await settle();
  return writes(h, agentId) > before;
}

const restoredEvents = (h: Harness, agentId: string) => h.events
  .filter((event) => event.name === "daemon.agent.runtime_error_delivery_backoff.restored" && event.attrs.agentId === agentId);

test("one agent hitting the shared sign-in's quota holds the other live agents on it until the same reset; an agent with its own CODEX_HOME is unaffected", async () => {
  await withManager(async (h) => {
    await startIdle(h, A);
    await startIdle(h, B);
    await startIdle(h, C, ownHome);

    const untilMs = await hitQuota(h, A);

    expect(h.m.lifecycleRecords.getProviderLimit(SHARED)).toMatchObject({ untilMs, reason: "rate_limited", providerLimitKind: "quota_exhausted" });
    expect(h.m.lifecycleRecords.getProviderLimit(`agent:${A}`), "keyed by the credential, not the agent").toBeUndefined();
    expect(h.events.find((event) => event.name === "daemon.agent.runtime_error_delivery_backoff" && event.attrs.agentId === A)?.attrs)
      .toMatchObject({ provider_limit_kind: "quota_exhausted", credential_key_kind: "shared" });
    expect(h.m.agents.get(B)?.runtimeErrorDeliveryBackoff, "B never hit the limit itself").toMatchObject({ kind: "backing_off", untilMs, reason: "rate_limited" });
    expect(restoredEvents(h, B).at(-1)?.attrs).toMatchObject({ restore_point: "shared_credential_limit", credential_key_kind: "shared" });
    expect(h.m.agents.get(C)?.runtimeErrorDeliveryBackoff.kind).toBe("idle");
    // Delivery hold: B's idle status is re-stated with the hold at once, so the server shows it can't respond.
    expect(activities(h, B).at(-1)?.deliveryHold).toEqual({ reason: "provider_limit", detail: "quota_exhausted", untilMs, since: expect.any(Number), resetsAtMs: expect.any(Number) });
    expect(activities(h, C).some((frame) => frame.deliveryHold), "own credential: never held").toBe(false);

    expect(await deliveryReachesRuntime(h, B, "for B during the quota wait")).toBe(false);
    expect(h.m.agents.get(B)?.inbox.map((entry) => entry.content)).toEqual(["for B during the quota wait"]);
    expect(await deliveryReachesRuntime(h, C, "for C, on its own account")).toBe(true);
    expect(h.children.get(B), "no process is stopped or restarted").toHaveLength(1);

    const bWrites = writes(h, B);
    await vi.advanceTimersByTimeAsync(untilMs - Date.now() - 1_000);
    await settle();
    expect(writes(h, B), "still held a second before the reset").toBe(bWrites);
    await vi.advanceTimersByTimeAsync(1_000);
    await settle(() => writes(h, B) > bWrites);
    expect(writes(h, B), "the backoff timer flushes the held delivery at the reset").toBeGreaterThan(bWrites);
  });
}, 20_000);

test("an agent on the shared sign-in started after the limit restores the same backoff at process start", async () => {
  await withManager(async (h) => {
    await startIdle(h, A);
    const untilMs = await hitQuota(h, A);
    await vi.advanceTimersByTimeAsync(5 * MINUTE_MS);

    await startIdle(h, B);

    expect(h.m.agents.get(B)?.runtimeErrorDeliveryBackoff).toMatchObject({ kind: "backing_off", untilMs, reason: "rate_limited" });
    expect(restoredEvents(h, B).at(-1)?.attrs).toMatchObject({ restore_point: "process_start", credential_key_kind: "shared", remaining_ms_bucket: expect.any(String) });
    expect(await deliveryReachesRuntime(h, B, "for B")).toBe(false);

    await startIdle(h, C, ownHome);
    expect(h.m.agents.get(C)?.runtimeErrorDeliveryBackoff.kind, "own credentials restore only their own limit").toBe("idle");
  });
}, 20_000);

test("a Codex login releases every agent on the shared sign-in at once and leaves an own-credential agent's limit alone", async () => {
  await withManager(async (h) => {
    await startIdle(h, A);
    await startIdle(h, B);
    await startIdle(h, C, ownHome);
    const sharedUntilMs = await hitQuota(h, A);
    await vi.advanceTimersByTimeAsync(MINUTE_MS);
    const cUntilMs = await hitQuota(h, C);
    expect(h.m.lifecycleRecords.getProviderLimit(`agent:${C}`)?.untilMs).toBe(cUntilMs);
    expect(h.m.lifecycleRecords.getProviderLimit(SHARED)?.untilMs, "C's own limit does not touch the shared one").toBe(sharedUntilMs);
    expect(h.m.agents.get(B)?.runtimeErrorDeliveryBackoff.untilMs).toBe(sharedUntilMs);
    for (const agentId of [A, B, C]) {
      expect(await deliveryReachesRuntime(h, agentId, `for ${agentId}`)).toBe(false);
    }
    const before = { a: writes(h, A), b: writes(h, B), c: writes(h, C) };

    providerLimitsOf(h.manager).noteRuntimeCredentialsChanged("codex", "login");
    await settle(() => writes(h, A) > before.a && writes(h, B) > before.b);

    expect(writes(h, A), "A's held delivery is flushed").toBeGreaterThan(before.a);
    expect(writes(h, B), "B's held delivery is flushed").toBeGreaterThan(before.b);
    expect(writes(h, C)).toBe(before.c);
    expect(h.m.lifecycleRecords.getProviderLimit(SHARED)).toBeUndefined();
    expect(h.m.lifecycleRecords.getProviderLimit(`agent:${C}`)?.untilMs).toBe(cUntilMs);
    expect(h.m.agents.get(C)?.runtimeErrorDeliveryBackoff).toMatchObject({ kind: "backing_off", untilMs: cUntilMs });
    expect(h.events.filter((event) => event.name === "daemon.agent.runtime_credentials_changed.cleared").at(-1)?.attrs)
      .toMatchObject({ provider_limit_backoffs_cleared: 1, live_backoffs_ended: 2, cooldowns_ended: 0 });
    expect(h.children.get(A)).toHaveLength(1);
    expect(h.children.get(B)).toHaveLength(1);
  });
}, 20_000);

// task #379: an explicit stop, and so a manual restart (the Server's stop then
// start), is a human "try again". The limit is the credential's, so on a shared
// sign-in it ends for every agent on it; if the account is still limited, the
// next request records it again for all of them.
test("an explicit stop (manual restart) releases the agent's credential limit: every agent on the shared sign-in, or just its own", async () => {
  await withManager(async (h) => {
    await startIdle(h, A);
    await startIdle(h, B);
    await startIdle(h, C, ownHome);
    await hitQuota(h, A);
    const cUntilMs = await hitQuota(h, C);
    expect(await deliveryReachesRuntime(h, B, "for B")).toBe(false);
    const bWrites = writes(h, B);

    await h.manager.stopAgent(A);
    await settle(() => writes(h, B) > bWrites);

    expect(h.m.lifecycleRecords.getProviderLimit(SHARED)).toBeUndefined();
    expect(h.m.agents.get(B)?.runtimeErrorDeliveryBackoff.kind).toBe("idle");
    expect(writes(h, B), "B's held delivery is flushed").toBeGreaterThan(bWrites);
    expect(h.events.filter((event) => event.name === "daemon.agent.runtime_error_delivery_backoff.reset" && event.attrs.agentId === B).at(-1)?.attrs)
      .toMatchObject({ reset_source: "provider_limit_released", release_cause: "explicit_stop", released: "live_backoff", credential_key_kind: "shared" });
    expect(h.events.filter((event) => event.name === "daemon.agent.runtime_error_delivery_backoff.reset" && event.attrs.agentId === A).at(-1)?.attrs)
      .toMatchObject({ release_cause: "explicit_stop", credential_key_kind: "shared", shared_live_backoffs_ended: 1 });
    expect(h.m.lifecycleRecords.getProviderLimit(`agent:${C}`)?.untilMs, "another credential's limit stays").toBe(cUntilMs);

    await startIdle(h, A);
    expect(h.m.agents.get(A)?.runtimeErrorDeliveryBackoff.kind, "A restarted starts with no backoff").toBe("idle");

    await h.manager.stopAgent(C);
    expect(h.m.lifecycleRecords.getProviderLimit(`agent:${C}`)).toBeUndefined();
    await startIdle(h, C, ownHome);
    expect(h.m.agents.get(C)?.runtimeErrorDeliveryBackoff.kind).toBe("idle");
  });
}, 20_000);

test("a silent stop (the router's hand-over, a spec hand-back) ends the agent's own credential's limit, never the machine login's; a shutdown keeps the hold", async () => {
  await withManager(async (h) => {
    await startIdle(h, A);
    await startIdle(h, B);
    await startIdle(h, C, ownHome);
    await hitQuota(h, A);
    await hitQuota(h, C);
    expect(await deliveryReachesRuntime(h, B, "for B")).toBe(false);

    await h.manager.stopAgent(A, { silent: true });
    expect(h.m.lifecycleRecords.getProviderLimit(SHARED), "the machine login's limit stays").toBeDefined();
    expect(h.m.agents.get(B)?.runtimeErrorDeliveryBackoff.kind, "B still waits").toBe("backing_off");

    await h.manager.stopAgent(C, { silent: true });
    expect(h.m.lifecycleRecords.getProviderLimit(`agent:${C}`), "its own credential's limit ends").toBeUndefined();
    expect(h.events.filter((event) => event.name === "daemon.agent.runtime_error_delivery_backoff.reset" && event.attrs.agentId === C).at(-1)?.attrs)
      .toMatchObject({ reset_source: "silent_stop", release_cause: "explicit_stop", credential_key_kind: "agent" });

    await hitError(h, B, AUTH_TEXT);
    expect(providerLimitsOf(h.manager).ledger.hasAnyInvalid()).toBe(true);
    await h.manager.stopAgent(B, { silent: true, reason: "shutdown" });
    expect(providerLimitsOf(h.manager).ledger.hasAnyInvalid(), "a shutdown keeps the hold for the next start").toBe(true);
  });
}, 20_000);

test("another agent's unrelated error neither erases nor shortens the shared limit; model output from a turn started after the limit ends it, for every agent", async () => {
  await withManager(async (h) => {
    await startIdle(h, A);
    await startIdle(h, B);
    await vi.advanceTimersByTimeAsync(1_000);
    const untilMs = await hitQuota(h, A);
    expect(await deliveryReachesRuntime(h, A, "for A")).toBe(false);

    // Output of a turn that was already running when A hit the limit proves nothing about the account.
    await h.emit(B, [{ kind: "text", text: "late output of a turn started before the limit" }]);
    expect(h.m.lifecycleRecords.getProviderLimit(SHARED)?.untilMs).toBe(untilMs);
    expect(h.m.agents.get(A)?.runtimeErrorDeliveryBackoff).toMatchObject({ kind: "backing_off", untilMs });

    // An unclassified runtime error, then its turn's end: for an own-credential
    // agent the first drops the record and the second ends the wait; the
    // account's limit is not B's to drop, and B keeps waiting for it.
    await h.emit(B, [{ kind: "error", message: "Error: something unrelated broke" }, { kind: "turn_end", sessionId: `session-${B}` }]);
    expect(h.m.lifecycleRecords.getProviderLimit(SHARED)?.untilMs).toBe(untilMs);
    expect(h.m.agents.get(B)?.runtimeErrorDeliveryBackoff, "not shortened to the error's own 10 s").toMatchObject({ kind: "backing_off", untilMs, reason: "rate_limited" });
    expect(h.events.filter((event) => event.name === "daemon.agent.runtime_error_delivery_backoff" && event.attrs.agentId === B).at(-1)?.attrs)
      .toMatchObject({ reason: "runtime_error", held_by_shared_limit: true, until_ms: untilMs });
    await vi.advanceTimersByTimeAsync(5 * MINUTE_MS);
    expect(await deliveryReachesRuntime(h, B, "for B, still inside the account's wait")).toBe(false);

    // An agent started now runs its first turn on the spawn; its answer proves the account serves again.
    await startIdle(h, D);
    expect(h.m.agents.get(D)?.runtimeErrorDeliveryBackoff).toMatchObject({ kind: "backing_off", untilMs });
    const before = { a: writes(h, A), b: writes(h, B) };
    await h.emit(D, [{ kind: "text", text: "answering" }]);
    await settle(() => writes(h, A) > before.a && writes(h, B) > before.b);

    expect(h.m.lifecycleRecords.getProviderLimit(SHARED)).toBeUndefined();
    expect(h.m.agents.get(A)?.runtimeErrorDeliveryBackoff.kind).toBe("idle");
    expect(writes(h, A), "A's held delivery is flushed without waiting out the reset").toBeGreaterThan(before.a);
    expect(writes(h, B), "B's held deliveries too").toBeGreaterThan(before.b);
    expect(h.events.filter((event) => event.name === "daemon.agent.runtime_error_delivery_backoff.reset" && event.attrs.agentId === D).at(-1)?.attrs)
      .toMatchObject({ credential_key_kind: "shared", provider_limit_cleared: true, release_cause: "model_output", shared_live_backoffs_ended: 2 });
  });
}, 20_000);

test("own credentials, unchanged: a later non-limit error drops the agent's limit and waits only its own delay", async () => {
  await withManager(async (h) => {
    await startIdle(h, C, ownHome);
    await hitQuota(h, C);
    await h.emit(C, [{ kind: "error", message: "Error: something unrelated broke" }]);
    expect(h.m.lifecycleRecords.getProviderLimit(`agent:${C}`)).toBeUndefined();
    expect(h.m.agents.get(C)?.runtimeErrorDeliveryBackoff).toMatchObject({ kind: "backing_off", reason: "runtime_error", untilMs: Date.now() + 20_000 });
  });
}, 20_000);

// #proj-raft-computer:#46, C5: a runtime that reports no structured limit
// (Codex) says only "You've hit your usage limit". That is the same used-up
// quota with no reported reset, so it must derive exactly what a structured
// `quota_exhausted` without `resetsAt` derives. It used to take the plain
// terminal-error backoff instead (`recoverable_terminal_runtime_error`, no
// credential record): the other agents on the sign-in kept running into it.
const CODEX_USAGE_LIMIT_TEXT = "You've hit your usage limit. Upgrade your plan or try again later.";

async function deriveLimitState(error: ParsedEvent): Promise<unknown> {
  let derived: unknown;
  await withManager(async (h) => {
    await startIdle(h, A);
    await startIdle(h, B);
    await h.emit(A, [error, { kind: "turn_end", sessionId: `session-${A}` }]);
    const now = Date.now();
    const record = h.m.lifecycleRecords.getProviderLimit(SHARED);
    const own = (agentId: string) => {
      const backoff = h.m.agents.get(agentId)!.runtimeErrorDeliveryBackoff;
      return { kind: backoff.kind, reason: backoff.reason, attempts: backoff.attempts, remainingMs: backoff.untilMs - now };
    };
    const armed = h.events.find((event) => event.name === "daemon.agent.runtime_error_delivery_backoff" && event.attrs.agentId === A)!.attrs;
    derived = {
      record: record && { ...record, untilMs: record.untilMs - now, recordedAtMs: record.recordedAtMs - now },
      ownRecordForA: h.m.lifecycleRecords.getProviderLimit(`agent:${A}`),
      a: own(A),
      b: own(B),
      bHeld: !(await deliveryReachesRuntime(h, B, "for B during the limit")),
      armed: { ...armed, agentId: undefined, launchId: undefined, provider_limit_source: undefined, until_ms: Number(armed.until_ms) - now },
      bRestore: restoredEvents(h, B).at(-1)?.attrs.restore_point,
    };
  });
  return derived;
}

test("C5: a usage limit known only from its wording derives the same shared state as a structured quota_exhausted with no reset", async () => {
  const fromText = await deriveLimitState({ kind: "error", message: CODEX_USAGE_LIMIT_TEXT });
  const fromStructured = await deriveLimitState({ kind: "error", message: CODEX_USAGE_LIMIT_TEXT, providerLimit: { kind: "quota_exhausted" } });

  expect(fromText).toEqual(fromStructured);
  expect(fromText).toMatchObject({
    record: { reason: "rate_limited", providerLimitKind: "quota_exhausted", attempts: 1, untilMs: 10_000, recordedAtMs: 0 },
    ownRecordForA: undefined,
    a: { kind: "backing_off", reason: "rate_limited", remainingMs: 10_000 },
    b: { kind: "backing_off", reason: "rate_limited", remainingMs: 10_000 },
    bHeld: true,
    bRestore: "shared_credential_limit",
    armed: { reason: "rate_limited", provider_limit_kind: "quota_exhausted", credential_key_kind: "shared", waits_for_reported_reset: false, delay_ms: 10_000, until_ms: 10_000 },
  });
}, 40_000);

test("C5: every usage-limit wording the classifier knows records the limit on the credential, tagged as text; other errors do not", async () => {
  await withManager(async (h) => {
    await startIdle(h, A);
    await startIdle(h, C, ownHome);
    for (const text of ["Budget limit exceeded", "Error: quota exceeded for this account", "usage limit reached", "API quota limit hit"]) {
      await h.emit(C, [{ kind: "error", message: text }, { kind: "turn_end", sessionId: `session-${C}` }]);
      expect(h.m.lifecycleRecords.getProviderLimit(`agent:${C}`), text).toMatchObject({ reason: "rate_limited", providerLimitKind: "quota_exhausted" });
      expect(h.events.filter((event) => event.name === "daemon.agent.runtime_error_delivery_backoff" && event.attrs.agentId === C).at(-1)?.attrs, text)
        .toMatchObject({ reason: "rate_limited", provider_limit_kind: "quota_exhausted", provider_limit_source: "text", credential_key_kind: "agent" });
    }

    await h.emit(A, [{ kind: "error", message: "Error: something unrelated broke" }, { kind: "turn_end", sessionId: `session-${A}` }]);
    expect(h.m.lifecycleRecords.getProviderLimit(SHARED)).toBeUndefined();

    await hitQuota(h, A);
    expect(h.events.filter((event) => event.name === "daemon.agent.runtime_error_delivery_backoff" && event.attrs.agentId === A).at(-1)?.attrs)
      .toMatchObject({ provider_limit_source: "structured" });
  });
}, 20_000);

// #proj-runtime:#66: Q3 capped every wait at 1 hour, so a weekly limit was
// retried every hour into the same refusal. A usable reported reset is now
// waited for; only a wait without one keeps the cap.
test("a reported reset 2 hours away holds the sign-in's agents until that reset, past the 1-hour cap of a wait without one", async () => {
  await withManager(async (h) => {
    await startIdle(h, A);
    await startIdle(h, B);
    const resetsAtMs = Date.now() + 2 * 60 * MINUTE_MS;
    const resetsAt = new Date(resetsAtMs).toISOString();
    await h.emit(A, [
      { kind: "error", message: QUOTA_TEXT, providerLimit: { kind: "quota_exhausted", resetsAt } },
      { kind: "turn_end", sessionId: `session-${A}` },
    ]);
    expect(h.m.lifecycleRecords.getProviderLimit(SHARED)).toMatchObject({ resetsAt, untilMs: resetsAtMs });
    expect(h.m.agents.get(B)?.runtimeErrorDeliveryBackoff.untilMs).toBe(resetsAtMs);
    expect(await deliveryReachesRuntime(h, B, "for B")).toBe(false);
    const bWrites = writes(h, B);
    await vi.advanceTimersByTimeAsync(61 * MINUTE_MS);
    await settle();
    expect(writes(h, B), "still held past 1 hour").toBe(bWrites);
    await vi.advanceTimersByTimeAsync(resetsAtMs - Date.now());
    await settle(() => writes(h, B) > bWrites);
    expect(writes(h, B), "B's held delivery goes out at the reset").toBeGreaterThan(bWrites);
  });
}, 20_000);

// A limit whose wait is over holds nothing, but is kept for an hour so the
// next process restores its attempts and the next hit waits longer (task #379:
// otherwise a new process per wake restarts at 10 s each time). Quiet for an
// hour, it is dropped on the next read and the credential starts fresh.
test("an elapsed limit holds nothing but carries its attempts for an hour; after that it is removed when next read", async () => {
  await withManager(async (h) => {
    await startIdle(h, A);
    await h.emit(A, [{ kind: "error", message: CODEX_USAGE_LIMIT_TEXT }, { kind: "turn_end", sessionId: `session-${A}` }]);
    const firstUntilMs = h.m.lifecycleRecords.getProviderLimit(SHARED)!.untilMs;
    await vi.advanceTimersByTimeAsync(firstUntilMs - Date.now() + 1_000);

    await startIdle(h, B);
    expect(h.m.lifecycleRecords.providerLimits.has(SHARED), "elapsed under an hour ago: kept").toBe(true);
    expect(h.m.agents.get(B)?.runtimeErrorDeliveryBackoff).toMatchObject({ kind: "backing_off", attempts: 1, untilMs: firstUntilMs });
    expect(restoredEvents(h, B).at(-1)?.attrs).toMatchObject({ restore_point: "process_start", remaining_ms_bucket: "elapsed", attempts: 1 });
    expect(await deliveryReachesRuntime(h, B, "for B after the wait"), "an elapsed limit holds nothing").toBe(true);

    await h.emit(B, [{ kind: "error", message: CODEX_USAGE_LIMIT_TEXT }, { kind: "turn_end", sessionId: `session-${B}` }]);
    expect(h.m.lifecycleRecords.getProviderLimit(SHARED), "the next hit keeps growing the wait").toMatchObject({ attempts: 2, untilMs: Date.now() + 20_000 });

    const secondUntilMs = h.m.lifecycleRecords.getProviderLimit(SHARED)!.untilMs;
    await vi.advanceTimersByTimeAsync(secondUntilMs - Date.now() + 60 * MINUTE_MS);
    expect(h.m.lifecycleRecords.providerLimits.has(SHARED), "nothing has read it since").toBe(true);

    await startIdle(h, D);
    expect(h.m.lifecycleRecords.providerLimits.has(SHARED), "elapsed an hour ago: the read at D's start dropped it").toBe(false);
    expect(h.m.agents.get(D)?.runtimeErrorDeliveryBackoff.kind).toBe("idle");
    expect(restoredEvents(h, D)).toEqual([]);

    // The window boundary, read directly with the clock.
    const record = (untilMs: number) => ({ attempts: 3, untilMs, reason: "rate_limited", providerLimitKind: "quota_exhausted", recordedAtMs: 0 });
    h.m.lifecycleRecords.providerLimits.set(SHARED, record(Date.now() - 60 * MINUTE_MS + 1));
    expect(h.m.lifecycleRecords.getProviderLimit(SHARED, Date.now())?.attempts).toBe(3);
    h.m.lifecycleRecords.providerLimits.set(SHARED, record(Date.now() - 60 * MINUTE_MS));
    expect(h.m.lifecycleRecords.getProviderLimit(SHARED, Date.now())).toBeUndefined();
    expect(h.m.lifecycleRecords.providerLimits.has(SHARED)).toBe(false);
  });
}, 20_000);

// Step 3b: the ledger is shared with the OAR host (`ProviderLimitLedgerService.ledger`).
// What the OAR host records there holds this host's agents on the sign-in,
// what it releases ends their waits, and this host's own limits and releases
// are announced to it.

const oarLimit = (untilMs: number) => ({ attempts: 1, reason: "rate_limited", untilMs, providerLimitKind: "quota_exhausted" as const, recordedAtMs: Date.now() });

test("a limit an OAR agent records on the shared sign-in holds the live legacy agents on it until the OAR host releases it; an own-credential agent is unaffected", async () => {
  await withManager(async (h) => {
    await startIdle(h, A);
    await startIdle(h, C, ownHome);
    const untilMs = Date.now() + 30 * MINUTE_MS;

    providerLimitsOf(h.manager).ledger.record(SHARED, oarLimit(untilMs), { host: "oar", agentId: "oar-agent" });

    expect(h.m.agents.get(A)?.runtimeErrorDeliveryBackoff).toMatchObject({ kind: "backing_off", untilMs, reason: "rate_limited" });
    expect(restoredEvents(h, A).at(-1)?.attrs).toMatchObject({ restore_point: "shared_credential_limit", credential_key_kind: "shared" });
    expect(await deliveryReachesRuntime(h, A, "for A during the OAR agent's limit")).toBe(false);
    expect(await deliveryReachesRuntime(h, C, "for C, on its own account")).toBe(true);
    const aWrites = writes(h, A);

    providerLimitsOf(h.manager).ledger.release(SHARED, "model_output", { host: "oar", agentId: "oar-agent" });
    await settle(() => writes(h, A) > aWrites);

    expect(writes(h, A), "the held delivery goes at the OAR host's release").toBeGreaterThan(aWrites);
    expect(h.m.agents.get(A)?.runtimeErrorDeliveryBackoff.kind).toBe("idle");
    expect(h.events.find((event) => event.name === "daemon.agent.runtime_error_delivery_backoff.reset" && event.attrs.agentId === A)?.attrs)
      .toMatchObject({ reset_source: "provider_limit_released", release_cause: "model_output", released: "live_backoff" });
  });
}, 20_000);

test("a legacy agent's limit on the shared sign-in, and its release by a login, are announced to the OAR host", async () => {
  await withManager(async (h) => {
    const changes: string[] = [];
    providerLimitsOf(h.manager).ledger.subscribe((change) => {
      changes.push(`${change.kind}:${change.key}:${change.source.host}${change.kind === "released" ? `:${change.cause}` : ""}`);
    });
    await startIdle(h, A);
    await hitQuota(h, A);
    expect(changes).toEqual([`recorded:${SHARED}:legacy`]);

    providerLimitsOf(h.manager).noteRuntimeCredentialsChanged("codex", "login");
    expect(changes).toEqual([`recorded:${SHARED}:legacy`, `released:${SHARED}:legacy:credentials_changed`]);
  });
}, 20_000);

test("C6: a credentials change for the runtime (through the legacy host) releases the OAR agent's held deliveries", async () => {
  const dataDir = await mkdtemp(path.join(os.tmpdir(), "oar-host-credentials-"));
  const manager = new AgentProcessManager(() => {}, "sk_machine_test", { dataDir, slockHome: dataDir, serverUrl: "http://localhost:3001" });
  const resetsAt = new Date(Date.now() + 30 * MINUTE_MS).toISOString();
  const { h, ledger, turnInputs } = await limitHarness("quota", { failing: ["agent-1"], extra: { resetsAt }, ledger: providerLimitsOf(manager).ledger });
  try {
    await h.host.start(startRequest("agent-1", codexShared()));
    await until(() => limitEvents(h, "agent-1").length > 0, "the shared limit");
    await h.host.deliverMessage("agent-1", oarMessage("m-held"));
    await sleep(50);
    expect(turnInputs.get("agent-1")?.length, "held").toBe(1);

    providerLimitsOf(manager).noteRuntimeCredentialsChanged("codex", "login");

    expect(ledger.has(SHARED)).toBe(false);
    await until(() => (turnInputs.get("agent-1")?.length ?? 0) === 2, "the held delivery after the login");
    const reset = h.events.find((event) => event.name === "daemon.agent.runtime_error_delivery_backoff.reset" && event.attrs.release_cause === "credentials_changed");
    expect(reset?.attrs.agentId).toBe("agent-1");
    expect(reset?.attrs.host).toBe("oar");
  } finally {
    await h.cleanup();
    await drainAgentManagerForTests(manager);
    await manager.stopAll();
    await rm(dataDir, { recursive: true, force: true });
  }
});

test("a transient rate limit another agent hits during the shared quota wait never shortens it: the record and every held agent keep the quota reset", async () => {
  await withManager(async (h) => {
    await startIdle(h, A);
    await startIdle(h, B);
    const untilMs = await hitQuota(h, A);

    await h.emit(B, [
      { kind: "error", message: "429 Too Many Requests", providerLimit: { kind: "transient_rate_limit" } },
      { kind: "turn_end", sessionId: `session-${B}` },
    ]);

    expect(h.m.lifecycleRecords.getProviderLimit(SHARED)).toMatchObject({ untilMs, providerLimitKind: "quota_exhausted" });
    expect(h.m.agents.get(A)?.runtimeErrorDeliveryBackoff.untilMs).toBe(untilMs);
    expect(h.m.agents.get(B)?.runtimeErrorDeliveryBackoff.untilMs, "the throttled agent waits for the quota too").toBe(untilMs);
    expect(h.events.filter((event) => event.name === "daemon.agent.runtime_error_delivery_backoff" && event.attrs.agentId === B).at(-1)?.attrs)
      .toMatchObject({ provider_limit_kind: "transient_rate_limit", kept_longer_limit: true, until_ms: untilMs });
    await vi.advanceTimersByTimeAsync(5 * MINUTE_MS);
    expect(await deliveryReachesRuntime(h, A, "for A after the throttle")).toBe(false);
    expect(await deliveryReachesRuntime(h, B, "for B after the throttle")).toBe(false);
  });
}, 20_000);

// #proj-raft-computer:#46, reconciler step 4a: a rejected sign-in, a plan
// without the model, an exhausted billing balance make the credential's
// current version invalid. The process is not broken: nothing is stopped, and
// the deliveries of every agent the record applies to, on either host, are
// held until the credential changes, a turn on it produces model output, or a
// person stops an agent on it (the Retry).
const AUTH_TEXT = "Your access token could not be refreshed because you have since logged out or signed in to another account. Please sign in again.";
const CODEX_PLAN_TEXT = "unexpected status 403 Forbidden: Usage not included in your plan";

async function hitError(h: Harness, agentId: string, text: string): Promise<void> {
  await h.emit(agentId, [{ kind: "error", message: text }, { kind: "turn_end", sessionId: `session-${agentId}` }]);
}

const invalidEvents = (h: Harness, name: string, agentId?: string) => h.events
  .filter((event) => event.name === `daemon.agent.credential_invalid.${name}` && (agentId === undefined || event.attrs.agentId === agentId));

test("4a: an auth error on agent A holds agent B on the same sign-in; an agent with its own CODEX_HOME is unaffected; a login releases both", async () => {
  await withManager(async (h) => {
    await startIdle(h, A);
    await startIdle(h, B);
    await startIdle(h, C, ownHome);

    await hitError(h, A, AUTH_TEXT);

    expect(providerLimitsOf(h.manager).ledger.invalidFor(SHARED, config(A).model)).toMatchObject({ invalidReason: "user_reauth" });
    expect(invalidEvents(h, "held", B).at(-1)?.attrs).toMatchObject({ credential_invalid_reason: "user_reauth", credential_key_kind: "shared", restore_point: "shared_credential_invalid" });
    expect(await deliveryReachesRuntime(h, A, "for A")).toBe(false);
    expect(await deliveryReachesRuntime(h, B, "for B, on the same sign-in")).toBe(false);
    expect(await deliveryReachesRuntime(h, C, "for C, on its own account")).toBe(true);
    for (const agentId of [A, B, C]) expect(h.children.get(agentId), `${agentId}: nothing stopped or restarted`).toHaveLength(1);
    expect(h.children.get(A)!.at(-1)!.exitCode).toBeNull();

    const before = { a: writes(h, A), b: writes(h, B) };
    providerLimitsOf(h.manager).noteRuntimeCredentialsChanged("codex", "login");
    await settle(() => writes(h, A) > before.a && writes(h, B) > before.b);
    expect(writes(h, A)).toBeGreaterThan(before.a);
    expect(writes(h, B)).toBeGreaterThan(before.b);
    expect(invalidEvents(h, "released").map((event) => event.attrs.agentId).sort()).toEqual([A, B]);
  });
}, 20_000);

test("4a: Codex 'usage not included in your plan' makes the credential invalid for that model only: same-model agents are held, another model is not, and a model change releases", async () => {
  await withManager(async (h) => {
    await startIdle(h, A, { model: "gpt-x" });
    await startIdle(h, B, { model: "gpt-x" });
    await startIdle(h, D, { model: "gpt-y" });
    await startIdle(h, C, { ...ownHome, model: "gpt-x" });

    await hitError(h, A, CODEX_PLAN_TEXT);

    expect(providerLimitsOf(h.manager).ledger.invalidFor(SHARED, "gpt-x")).toMatchObject({ invalidReason: "user_model_access", model: "gpt-x" });
    expect(providerLimitsOf(h.manager).ledger.invalidFor(SHARED, "gpt-y")).toBeUndefined();
    expect(h.m.lifecycleRecords.getProviderLimit(SHARED), "the plan, not a limit that waiting ends").toBeUndefined();
    expect(await deliveryReachesRuntime(h, B, "for B on gpt-x")).toBe(false);
    expect(await deliveryReachesRuntime(h, D, "for D on gpt-y")).toBe(true);
    expect(h.children.get(A)).toHaveLength(1);

    // Own credential: the agent restarted on another model is no longer held, and the record for the old model goes.
    await hitError(h, C, CODEX_PLAN_TEXT);
    expect(providerLimitsOf(h.manager).ledger.invalidFor(`agent:${C}`, "gpt-x")).toMatchObject({ invalidReason: "user_model_access" });
    await h.manager.stopAgent(C, { silent: true });
    await startIdle(h, C, { ...ownHome, model: "gpt-y" });
    expect(providerLimitsOf(h.manager).ledger.invalidFor(`agent:${C}`, "gpt-x"), "model_changed").toBeUndefined();
    expect(await deliveryReachesRuntime(h, C, "for C on gpt-y")).toBe(true);
  });
}, 20_000);

test("credential trial: a legacy start on a sign-in held invalid tries it at once with the usage read; a working read releases it", async () => {
  const reads: string[] = [];
  await withManager(async (h) => {
    const released: string[] = [];
    providerLimitsOf(h.manager).ledger.subscribe((change) => { if (change.kind === "invalid_released") released.push(change.cause); });
    providerLimitsOf(h.manager).ledger.recordInvalid(SHARED, { invalidReason: "user_reauth", recordedAtMs: Date.now() - 60_000 }, { host: "oar", agentId: "elsewhere" });
    await startIdle(h, A);
    await settle(() => released.length > 0);
    expect(reads).toEqual(["codex"]);
    expect(released).toEqual(["trial_passed"]);
    expect(providerLimitsOf(h.manager).ledger.hasAnyInvalid()).toBe(false);
    expect(h.events.find((event) => event.name === "daemon.credential.trial")?.attrs).toMatchObject({ trigger: "agent_start", verdict: "valid", outcome: "released", host: "legacy", agentId: A });
    expect(await deliveryReachesRuntime(h, A, "after the trial")).toBe(true);
  }, { readAccountUsageForQuotaReset: async ({ provider }) => { reads.push(provider); return { kind: "available", windows: [] } as unknown as AccountUsageSnapshot; } });
}, 20_000);

test("4a: an explicit stop (manual restart, the Retry) releases the invalid credential for every agent on it", async () => {
  await withManager(async (h) => {
    await startIdle(h, A);
    await startIdle(h, B);
    await hitError(h, A, AUTH_TEXT);
    expect(await deliveryReachesRuntime(h, B, "for B")).toBe(false);
    const bWrites = writes(h, B);

    await h.manager.stopAgent(A);
    await settle(() => writes(h, B) > bWrites);

    expect(providerLimitsOf(h.manager).ledger.hasAnyInvalid()).toBe(false);
    expect(writes(h, B), "B's held delivery is flushed").toBeGreaterThan(bWrites);
    expect(invalidEvents(h, "cleared", A).at(-1)?.attrs).toMatchObject({ release_cause: "explicit_stop", credential_invalid_reason: "user_reauth", credential_key_kind: "shared", host: "legacy" });
    expect(invalidEvents(h, "released", B).at(-1)?.attrs).toMatchObject({ release_cause: "explicit_stop", released: "held_deliveries" });
  });
}, 20_000);

test("4a: model output from a later turn on the credential proves it works and releases it; output of the failed turn does not", async () => {
  await withManager(async (h) => {
    await startIdle(h, A);
    await startIdle(h, B);
    await hitError(h, A, AUTH_TEXT);
    await h.emit(A, [{ kind: "text", text: "late output of the turn that failed" }]);
    expect(providerLimitsOf(h.manager).ledger.hasAnyInvalid()).toBe(true);

    await vi.advanceTimersByTimeAsync(1_000);
    await startIdle(h, D);
    const bWrites = writes(h, B);
    await h.emit(D, [{ kind: "text", text: "answering" }]);
    await settle(() => writes(h, B) > bWrites);

    expect(providerLimitsOf(h.manager).ledger.hasAnyInvalid()).toBe(false);
    expect(invalidEvents(h, "cleared", D).at(-1)?.attrs).toMatchObject({ release_cause: "model_output" });
  });
}, 20_000);

test("4a: an invalid credential the OAR host records holds the live legacy agents on the sign-in until it is released there", async () => {
  await withManager(async (h) => {
    await startIdle(h, A);
    await startIdle(h, C, ownHome);
    providerLimitsOf(h.manager).ledger.recordInvalid(SHARED, { invalidReason: "user_reauth", recordedAtMs: Date.now() }, { host: "oar", agentId: "oar-agent" });
    expect(await deliveryReachesRuntime(h, A, "for A")).toBe(false);
    expect(await deliveryReachesRuntime(h, C, "for C")).toBe(true);
    const aWrites = writes(h, A);

    providerLimitsOf(h.manager).ledger.releaseInvalid(SHARED, "model_output", { host: "oar", agentId: "oar-agent" });
    await settle(() => writes(h, A) > aWrites);
    expect(writes(h, A)).toBeGreaterThan(aWrites);
    expect(invalidEvents(h, "released", A).at(-1)?.attrs).toMatchObject({ source_host: "oar", release_cause: "model_output" });
  });
}, 20_000);

test("4a: an OAR auth failure keeps the session and holds its deliveries; a credentials change through the legacy host releases them", async () => {
  const dataDir = await mkdtemp(path.join(os.tmpdir(), "oar-host-credential-invalid-"));
  const manager = new AgentProcessManager(() => {}, "sk_machine_test", { dataDir, slockHome: dataDir, serverUrl: "http://localhost:3001" });
  const { h, ledger, turnInputs } = await limitHarness("auth", { failing: ["agent-1"], ledger: providerLimitsOf(manager).ledger });
  try {
    await h.host.start(startRequest("agent-1", codexShared()));
    await until(() => h.events.some((event) => event.name === "daemon.agent.credential_invalid.recorded"), "the invalid credential");
    expect(ledger.invalidFor(SHARED, codexShared().model)).toMatchObject({ invalidReason: "user_reauth" });
    expect(h.framesOf("agent:status").some((frame) => frame.status === "inactive"), "the session is not ended").toBe(false);
    expect(h.framesOf("agent:process_exited")).toHaveLength(0);
    expect(h.host.owns("agent-1")).toBe(true);

    await h.host.deliverMessage("agent-1", oarMessage("m-held"));
    await until(() => h.events.some((event) => event.name === "daemon.agent.oar.delivery" && event.attrs.outcome === "held_for_credential_invalid"), "held");
    await sleep(50);
    expect(turnInputs.get("agent-1")?.length, "held").toBe(1);

    providerLimitsOf(manager).noteRuntimeCredentialsChanged("codex", "login");

    expect(ledger.hasAnyInvalid()).toBe(false);
    await until(() => (turnInputs.get("agent-1")?.length ?? 0) === 2, "the held delivery after the login");
    const released = h.events.find((event) => event.name === "daemon.agent.credential_invalid.released");
    expect(released?.attrs).toMatchObject({ agentId: "agent-1", release_cause: "credentials_changed", host: "oar", credential_invalid_reason: "user_reauth" });
  } finally {
    await h.cleanup();
    await drainAgentManagerForTests(manager);
    await manager.stopAll();
    await rm(dataDir, { recursive: true, force: true });
  }
});

// Reconciler step 4a follow-up (Tenny's release condition): an agent held for
// an invalid credential another agent reported must show why. It shows the
// same copy as the reporting agent's error, with where it came from, as its
// idle status: no `runtimeError` (so no `requiredAction` and no AuthError
// class) and not the `runtime_error` detail kind, so the server neither stores
// it as the agent's runtime error nor puts a login-only wake block on it.
type ActivityFrame = Extract<MachineToServerMessage, { type: "agent:activity" }>;
const activities = (h: Harness, agentId: string) => h.frames
  .filter((frame): frame is ActivityFrame => frame.type === "agent:activity" && frame.agentId === agentId);
const HELD_NOTE = "(Reported by another agent on the same sign-in.)";
// Notices shown, not re-stated: a probe reply repeats the current one.
const heldNotices = (h: Harness, agentId: string) => activities(h, agentId).filter((frame) => frame.detail.includes(HELD_NOTE) && !frame.probeId);

function expectHeldNoticeFrame(frame: ActivityFrame | undefined, copy: RegExp, reason: CredentialHoldReason): void {
  expect(frame).toBeDefined();
  expect(frame!.detail).toMatch(copy);
  expect(frame!.detail.endsWith(HELD_NOTE)).toBe(true);
  // The frame names no activity: the server reads "online" from `idle`.
  expect(frame!.detailKind, "not runtime_error: the server would store it as the agent's runtime error").toBe("idle");
  expect(frame!.runtimeError, "no requiredAction (or AuthError class) for the server's wake block").toBeUndefined();
  // Step 4b: the reason rides typed, so the web never reads the text.
  expect(frame!.credentialHold, "the held notice carries its reason typed").toEqual({ reason });
}

test("4a: an agent held for another agent's auth error on its sign-in shows why once, without requiredAction; an own-CODEX_HOME agent shows nothing; a login shows it idle again", async () => {
  await withManager(async (h) => {
    await startIdle(h, A);
    await startIdle(h, B);
    await startIdle(h, C, ownHome);
    const cFrames = activities(h, C).length;

    await hitError(h, A, AUTH_TEXT);

    expect(activities(h, A).at(-1)?.runtimeError?.requiredAction, "the reporting agent keeps its own error").toBe("user_reauth");
    expect(heldNotices(h, A)).toHaveLength(0);
    expect(heldNotices(h, B)).toHaveLength(1);
    expectHeldNoticeFrame(heldNotices(h, B)[0], /not logged in/, "user_reauth");
    expect(heldNotices(h, B)[0]?.deliveryHold).toEqual({ reason: "credential_invalid", detail: "user_reauth", since: expect.any(Number) });
    expect(activities(h, C).length, "C is on its own credential").toBe(cFrames);
    expect(invalidEvents(h, "notice", B).map((event) => event.attrs)).toEqual([expect.objectContaining({
      notice: "shown", visible: true, trigger: "recorded", host: "legacy", credential_key_kind: "shared", credential_invalid_reason: "user_reauth",
    })]);

    // The same rejection recorded again: no second notice.
    await hitError(h, A, AUTH_TEXT);
    expect(heldNotices(h, B)).toHaveLength(1);
    expect(invalidEvents(h, "notice", B)).toHaveLength(1);

    // Step 4b: a probe reply re-states the held notice with its reason.
    h.manager.respondToActivityProbe(B, "probe-held");
    expect(activities(h, B).at(-1)).toMatchObject({ probeId: "probe-held", detailKind: "idle", credentialHold: { reason: "user_reauth" } });

    providerLimitsOf(h.manager).noteRuntimeCredentialsChanged("codex", "login");
    await settle();
    expect(activities(h, B).at(-1)).toMatchObject({ detailKind: "idle", detail: "Process idle" });
    expect(activities(h, B).at(-1)?.credentialHold, "released: the idle frame carries no reason").toBeUndefined();
    expect(activities(h, B).at(-1)?.deliveryHold, "released: nor a delivery hold").toBeUndefined();
    h.manager.respondToActivityProbe(B, "probe-released");
    expect(activities(h, B).at(-1)).toMatchObject({ probeId: "probe-released", detailKind: "idle" });
    expect(activities(h, B).at(-1)?.credentialHold, "released: nor does a probe reply").toBeUndefined();
    expect(activities(h, A).some((frame) => frame.credentialHold), "the reporting agent shows its own error, never the hold").toBe(false);
    expect(invalidEvents(h, "notice", B).at(-1)?.attrs).toMatchObject({ notice: "cleared", visible: false, release_cause: "credentials_changed" });
    expect(heldNotices(h, B)).toHaveLength(1);
    expect(activities(h, C).length).toBe(cFrames);
  });
}, 20_000);

test("4a: the held notice says plan or billing as the reporting agent's error does; an agent on another model is not held and shows nothing", async () => {
  await withManager(async (h) => {
    await startIdle(h, A, { model: "gpt-x" });
    await startIdle(h, B, { model: "gpt-x" });
    await startIdle(h, D, { model: "gpt-y" });

    await hitError(h, A, CODEX_PLAN_TEXT);
    expectHeldNoticeFrame(heldNotices(h, B).at(-1), /does not include access to the configured model \(gpt-x\)/, "user_model_access");
    expect(heldNotices(h, D)).toHaveLength(0);

    await hitError(h, D, "Your credit balance is too low to access the API");
    expect(heldNotices(h, B), "a new record on the sign-in: one notice for it").toHaveLength(2);
    expectHeldNoticeFrame(heldNotices(h, B).at(-1), /billing or credit balance is exhausted/, "billing");
    expect(heldNotices(h, D), "D reported it: its own error").toHaveLength(0);
    expect(heldNotices(h, A)).toHaveLength(0);
  });
}, 20_000);

test("4a: an agent busy when another agent's record holds it, or started while it holds, shows the notice with its next idle status", async () => {
  await withManager(async (h) => {
    await startIdle(h, A);
    await h.manager.startAgent(B, config(B));
    await settle();

    await hitError(h, A, AUTH_TEXT);
    expect(heldNotices(h, B), "busy: nothing over its running turn").toHaveLength(0);
    await h.emit(B, [{ kind: "turn_end", sessionId: `session-${B}` }]);
    expectHeldNoticeFrame(heldNotices(h, B).at(-1), /not logged in/, "user_reauth");
    expect(invalidEvents(h, "notice", B).at(-1)?.attrs).toMatchObject({ trigger: "idle" });

    await startIdle(h, D);
    expect(heldNotices(h, D)).toHaveLength(1);
    expectHeldNoticeFrame(heldNotices(h, D)[0], /not logged in/, "user_reauth");
  });
}, 20_000);

test("4a: an invalid credential the OAR host records shows the held notice on the live legacy agents on the sign-in; its release shows them idle", async () => {
  await withManager(async (h) => {
    await startIdle(h, A);
    await startIdle(h, C, ownHome);
    const cFrames = activities(h, C).length;
    providerLimitsOf(h.manager).ledger.recordInvalid(SHARED, { invalidReason: "user_reauth", recordedAtMs: Date.now() }, { host: "oar", agentId: "oar-agent" });
    expect(heldNotices(h, A)).toHaveLength(1);
    expectHeldNoticeFrame(heldNotices(h, A)[0], /not logged in/, "user_reauth");
    expect(activities(h, C).length).toBe(cFrames);

    providerLimitsOf(h.manager).ledger.releaseInvalid(SHARED, "model_output", { host: "oar", agentId: "oar-agent" });
    await settle();
    expect(activities(h, A).at(-1)).toMatchObject({ detailKind: "idle", detail: "Process idle" });
    expect(activities(h, A).at(-1)?.credentialHold).toBeUndefined();
  });
}, 20_000);

// #proj-raft-computer:#48, reconciler step 4b: the server blocked the
// reporting agent's automatic wakes for its error (`requiredAction`). When the
// daemon releases the record, each agent that showed it (its own error or the
// held notice) is reported to the server with the reason it showed and the
// release cause, so the server lifts that block, and only a block of that
// reason. Agents that never showed it are not reported.
type RestoredFrame = Extract<MachineToServerMessage, { type: "agent:credential:restored" }>;
const restoredFrames = (h: Harness) => h.frames
  .filter((frame): frame is RestoredFrame => frame.type === "agent:credential:restored")
  .map(({ agentId, reason, releaseCause }) => ({ agentId, reason, releaseCause }))
  .sort((left, right) => `${left.agentId}:${left.reason}`.localeCompare(`${right.agentId}:${right.reason}`));

test("4b: a login tells the server for the agent that showed the error and the one shown the notice; an own-CODEX_HOME agent and a busy agent never shown are not reported", async () => {
  await withManager(async (h) => {
    await startIdle(h, A);
    await startIdle(h, B);
    await startIdle(h, C, ownHome);
    await h.manager.startAgent(D, config(D));
    await settle();

    await hitError(h, A, AUTH_TEXT);
    expect(heldNotices(h, D), "busy: not shown the notice yet").toHaveLength(0);
    expect(restoredFrames(h), "nothing before the release").toEqual([]);

    providerLimitsOf(h.manager).noteRuntimeCredentialsChanged("codex", "login");
    await settle();

    expect(restoredFrames(h)).toEqual([
      { agentId: A, reason: "user_reauth", releaseCause: "credentials_changed" },
      { agentId: B, reason: "user_reauth", releaseCause: "credentials_changed" },
    ]);
    expect(invalidEvents(h, "restored_reported").map((event) => event.attrs)).toEqual(expect.arrayContaining([
      expect.objectContaining({ agentId: A, shown_as: "own_error", credential_invalid_reason: "user_reauth", release_cause: "credentials_changed", agent_live: true, host: "legacy" }),
      expect.objectContaining({ agentId: B, shown_as: "notice", credential_invalid_reason: "user_reauth", release_cause: "credentials_changed", host: "legacy" }),
    ]));

    // Released once: a second login reports nothing more.
    providerLimitsOf(h.manager).noteRuntimeCredentialsChanged("codex", "login");
    await settle();
    expect(restoredFrames(h)).toHaveLength(2);
  });
}, 20_000);

test("4b: model output on the sign-in (on either host) reports the plan-access error with its reason; an agent on another model, never held, is not reported", async () => {
  await withManager(async (h) => {
    await startIdle(h, A, { model: "gpt-x" });
    await startIdle(h, B, { model: "gpt-x" });
    await startIdle(h, D, { model: "gpt-y" });
    await hitError(h, A, CODEX_PLAN_TEXT);

    providerLimitsOf(h.manager).ledger.releaseInvalid(SHARED, "model_output", { host: "oar", agentId: "oar-agent" });
    await settle();

    expect(restoredFrames(h)).toEqual([
      { agentId: A, reason: "user_model_access", releaseCause: "model_output" },
      { agentId: B, reason: "user_model_access", releaseCause: "model_output" },
    ]);
  });
}, 20_000);

test("4b: a billing record replacing the sign-in's auth record still reports the auth error the first agent showed when it ends", async () => {
  await withManager(async (h) => {
    await startIdle(h, A);
    await startIdle(h, D);
    await hitError(h, A, AUTH_TEXT);
    await hitError(h, D, "Your credit balance is too low to access the API");
    expect(providerLimitsOf(h.manager).ledger.invalidFor(SHARED, config(A).model)).toMatchObject({ invalidReason: "billing" });

    await h.manager.stopAgent(D);
    await settle();

    expect(restoredFrames(h), "A's server block is for user_reauth; D showed the auth notice, then its own billing error").toEqual([
      { agentId: A, reason: "user_reauth", releaseCause: "explicit_stop" },
      { agentId: D, reason: "billing", releaseCause: "explicit_stop" },
      { agentId: D, reason: "user_reauth", releaseCause: "explicit_stop" },
    ]);
  });
}, 20_000);

test("4b: the Retry (an explicit stop) of the agent that showed the error reports it too; the server lifts that block itself as well", async () => {
  await withManager(async (h) => {
    await startIdle(h, A);
    await startIdle(h, B);
    await hitError(h, A, AUTH_TEXT);

    await h.manager.stopAgent(A);
    await settle();

    expect(restoredFrames(h)).toEqual([
      { agentId: A, reason: "user_reauth", releaseCause: "explicit_stop" },
      { agentId: B, reason: "user_reauth", releaseCause: "explicit_stop" },
    ]);
  });
}, 20_000);

// #proj-runtime:#66 (AndyLok, Claude Code 2.1.325): an agent at its weekly
// limit showed "working: Message received" for days. The server no longer
// writes "Message received" on the ack of a delivery while the agent shows a
// provider-limit error (agentOrchestrator `shouldRecordDeliveryAckTurnActive`);
// the daemon keeps the error the status: at the turn end, in probe replies
// (with its typed diagnostic), and for agents its credential's limit holds
// without an error of their own. A reported reset is waited for; anything a
// person does that could lift the limit ends the wait at once.
describe("#proj-runtime:#66: a used-up quota's error stays the status while it holds deliveries", () => {
  const RESET_ISO = "2026-11-18T09:00:00.000Z";
  const NOW_MS = Date.parse(RESET_ISO) - 3 * 60 * MINUTE_MS;
  const WEEKLY_TEXT = "You've hit your weekly limit · resets Nov 18, 4am (America/Toronto)";
  // The assistant line as live stream-json carries it (snake_case on the line,
  // `rate_limit_info` in the shape `rate_limit_event` carries).
  const weeklyLimitLine = JSON.stringify({
    type: "assistant",
    message: { model: "<synthetic>", role: "assistant", stop_reason: "stop_sequence", type: "message", content: [{ type: "text", text: WEEKLY_TEXT }] },
    parent_tool_use_id: null,
    session_id: "session-weekly",
    error: "rate_limit",
    is_api_error_message: true,
    api_error_status: 429,
    api_error: "usage_limit_reached",
    api_error_params: {
      rate_limit_info: {
        status: "rejected",
        rateLimitType: "seven_day",
        resetsAt: Date.parse(RESET_ISO) / 1000,
        overageStatus: "rejected",
        overageDisabledReason: "org_level_disabled",
        isUsingOverage: false,
      },
    },
  });
  const weeklyLimitEvents = (): ParsedEvent[] => new ClaudeEventNormalizer(() => NOW_MS).normalizeLine(weeklyLimitLine);
  const errorFrames = (h: Harness, agentId: string) => activities(h, agentId).filter((frame) => frame.detailKind === "runtime_error");
  const ownActivity = (h: Harness, agentId: string, from: number) => h.frames.slice(from)
    .filter((frame): frame is ActivityFrame => frame.type === "agent:activity" && frame.agentId === agentId);
  const hitWeeklyLimit = async (h: Harness, agentId: string) => {
    await h.emit(agentId, [...weeklyLimitEvents(), { kind: "turn_end", sessionId: `session-${agentId}` }]);
  };

  test("the error shows the reported reset; a held delivery adds no frame; a probe answers the error with its diagnostic; the wait runs to the reset", async () => {
    await withManager(async (h) => {
      vi.setSystemTime(NOW_MS);
      await startIdle(h, A);
      await hitWeeklyLimit(h, A);

      const shown = errorFrames(h, A)[0];
      expect(shown?.detail).toBe(`${WEEKLY_TEXT} (limit resets at ${RESET_ISO})`);
      expect(shown?.runtimeError).toMatchObject({ errorClass: "RateLimitError" });
      // The turn end re-states it as shown: the reset and diagnostic stay.
      expect(activities(h, A).at(-1)).toMatchObject({ detailKind: "runtime_error", detail: shown!.detail, runtimeError: shown!.runtimeError });
      expect(h.m.agents.get(A)?.runtimeErrorDeliveryBackoff).toMatchObject({ kind: "backing_off", reason: "rate_limited", untilMs: Date.parse(RESET_ISO) });
      expect(h.events.filter((event) => event.name === "daemon.agent.runtime_error_delivery_backoff" && event.attrs.agentId === A).at(-1)?.attrs)
        .toMatchObject({ provider_limit_kind: "quota_exhausted", waits_for_reported_reset: true, provider_limit_rate_limit_type: "seven_day", delay_ms: 3 * 60 * MINUTE_MS });

      const aWrites = writes(h, A);
      const framesBefore = h.frames.length;
      expect(await h.manager.deliverMessage(A, message("while the weekly limit holds"))).toBe(true);
      await settle();
      expect(writes(h, A), "held: nothing reaches the runtime").toBe(aWrites);
      // The server's ack no longer writes "Message received" over the error; the daemon sends nothing for it.
      expect(ownActivity(h, A, framesBefore), "no frame for a held delivery").toHaveLength(0);

      // A probe while held answers the error, typed, not "Message received".
      h.manager.respondToActivityProbe(A, "probe-weekly");
      expect(activities(h, A).at(-1)).toMatchObject({ probeId: "probe-weekly", detailKind: "runtime_error", detail: shown!.detail, runtimeError: shown!.runtimeError });

      // Past the old 1-hour cap: still held, and no turn was started (no "Message received").
      const framesBeforeWait = h.frames.length;
      await vi.advanceTimersByTimeAsync(61 * MINUTE_MS);
      await settle();
      expect(writes(h, A)).toBe(aWrites);
      // broadcastMessageReceivedActivity sends "Message received" with detailKind "model_request_started".
      expect(ownActivity(h, A, framesBeforeWait).some((frame) => frame.detail === "Message received")).toBe(false);

      // At the reset the held message starts a turn, which says "Message received".
      await vi.advanceTimersByTimeAsync(Date.parse(RESET_ISO) - Date.now());
      await settle(() => writes(h, A) > aWrites);
      expect(writes(h, A)).toBeGreaterThan(aWrites);
      expect(ownActivity(h, A, framesBeforeWait).some((frame) => frame.detail === "Message received")).toBe(true);
      h.manager.respondToActivityProbe(A, "probe-after-reset");
      expect(activities(h, A).at(-1)).toMatchObject({ probeId: "probe-after-reset" });
      expect(activities(h, A).at(-1)?.detailKind).not.toBe("runtime_error");
    });
  }, 20_000);

  test("an agent the shared sign-in's limit holds, with a message waiting, answers a probe with the fixed held text, typed; with nothing waiting it keeps its idle status", async () => {
    await withManager(async (h) => {
      vi.setSystemTime(NOW_MS);
      await startIdle(h, A);
      await startIdle(h, B);
      await hitWeeklyLimit(h, A);
      expect(h.m.agents.get(B)?.runtimeErrorDeliveryBackoff).toMatchObject({ kind: "backing_off", untilMs: Date.parse(RESET_ISO) });

      h.manager.respondToActivityProbe(B, "probe-b-nothing-waiting");
      expect(activities(h, B).at(-1)).toMatchObject({ probeId: "probe-b-nothing-waiting" });
      expect(activities(h, B).at(-1)?.detailKind, "nothing waits: no error the server would keep").not.toBe("runtime_error");

      expect(await deliveryReachesRuntime(h, B, "for B")).toBe(false);
      h.manager.respondToActivityProbe(B, "probe-b-held");
      const reply = activities(h, B).at(-1);
      expect(reply).toMatchObject({
        probeId: "probe-b-held",
        detailKind: "runtime_error",
        detail: formatProviderLimitHeldDetail({ resetsAt: RESET_ISO, rateLimitType: "seven_day" }),
      });
      expect(reply?.detail).toContain(`(limit resets at ${RESET_ISO})`);
      expect(reply?.runtimeError).toMatchObject({ errorClass: "RateLimitError", reasonProvenance: "daemon_fallback" });
      expect(reply?.runtimeError?.requiredAction, "nothing for a person to do but wait or switch").toBeUndefined();
    });
  }, 20_000);

  test("model output ends it: a probe no longer answers the error", async () => {
    await withManager(async (h) => {
      vi.setSystemTime(NOW_MS);
      await startIdle(h, A, ownHome);
      await hitWeeklyLimit(h, A);
      expect(h.m.agents.get(A)?.runtimeErrorDeliveryBackoff.kind).toBe("backing_off");
      await h.emit(A, [{ kind: "text", text: "Back to work." }]);
      expect(h.m.agents.get(A)?.runtimeErrorDeliveryBackoff.kind, "model output releases the limit").toBe("idle");
      h.manager.respondToActivityProbe(A, "probe-released");
      expect(activities(h, A).at(-1)).toMatchObject({ probeId: "probe-released" });
      expect(activities(h, A).at(-1)?.detailKind).not.toBe("runtime_error");
    });
  }, 20_000);

  test("no used-up quota, no change: a throttle's held delivery adds no frame, and a probe still reports the pending message", async () => {
    await withManager(async (h) => {
      await startIdle(h, A);
      await h.emit(A, [
        { kind: "error", message: "Slow down a little, then send again.", providerLimit: { kind: "transient_rate_limit" } },
        { kind: "turn_end", sessionId: `session-${A}` },
      ]);
      expect(h.m.agents.get(A)?.runtimeErrorDeliveryBackoff).toMatchObject({ kind: "backing_off", reason: "rate_limited" });
      const before = activities(h, A).length;
      expect(await deliveryReachesRuntime(h, A, "held by a throttle")).toBe(false);
      expect(activities(h, A).length, "nothing re-stated").toBe(before);
      expect(activities(h, A).some((frame) => frame.deliveryHold), "a short throttle is no delivery hold (DELIVERY_HOLD_TRANSIENT_MIN_MS)").toBe(false);
      h.manager.respondToActivityProbe(A, "probe-throttle");
      expect(activities(h, A).at(-1)).toMatchObject({ probeId: "probe-throttle", detailKind: "message_received", detail: "Message received" });
      expect(activities(h, A).at(-1)?.runtimeError).toBeUndefined();
    });
  }, 20_000);

  // Tenny's condition for waiting until the reset: a person's Start or
  // Restart (a stop, then a start), a runtime or model change, and a sign-in
  // (agentProcessManager.runtimeCredentialsChanged.test.ts,
  // agentProcessManager.credentialAccount.test.ts) end the wait at once.
  test("a person's stop and start ends a wait days long, for the agent and the others on the sign-in", async () => {
    await withManager(async (h) => {
      vi.setSystemTime(NOW_MS);
      await startIdle(h, A);
      await startIdle(h, B);
      await hitWeeklyLimit(h, A);
      expect(await deliveryReachesRuntime(h, B, "held for B")).toBe(false);
      const bWrites = writes(h, B);

      await h.manager.stopAgent(A);
      await settle(() => writes(h, B) > bWrites);
      expect(writes(h, B), "B's held message goes at once").toBeGreaterThan(bWrites);
      expect(h.m.lifecycleRecords.getProviderLimit(SHARED)).toBeUndefined();
      await startIdle(h, A);
      expect(h.m.agents.get(A)?.runtimeErrorDeliveryBackoff.kind, "the started agent has no wait").toBe("idle");
      expect(await deliveryReachesRuntime(h, A, "after the restart")).toBe(true);
    });
  }, 20_000);

  test("a model change ends the wait: the agent's held message goes, and the others on the sign-in are released", async () => {
    await withManager(async (h) => {
      vi.setSystemTime(NOW_MS);
      await startIdle(h, A);
      await startIdle(h, B);
      await hitWeeklyLimit(h, A);
      expect(await deliveryReachesRuntime(h, A, "held for A")).toBe(false);
      expect(await deliveryReachesRuntime(h, B, "held for B")).toBe(false);
      const bWrites = writes(h, B);

      h.manager.applyConfig(A, config(A, { model: "another-model" }), 2);
      await settle(() => writes(h, B) > bWrites);
      expect(h.m.lifecycleRecords.getProviderLimit(SHARED)).toBeUndefined();
      expect(h.m.agents.get(A)?.runtimeErrorDeliveryBackoff.kind ?? "idle", "A's own wait ends").toBe("idle");
      expect(writes(h, B), "B's held message goes at once").toBeGreaterThan(bWrites);
      expect(h.events.some((event) => event.name === "daemon.agent.runtime_error_delivery_backoff.reset" && event.attrs.reset_source === "config_changed")).toBe(true);
    });
  }, 20_000);

  test("a config change that keeps the runtime and model does not end the wait", async () => {
    await withManager(async (h) => {
      vi.setSystemTime(NOW_MS);
      await startIdle(h, A);
      await hitWeeklyLimit(h, A);
      h.manager.applyConfig(A, config(A, { description: "another role" }), 2);
      await settle();
      expect(h.m.lifecycleRecords.getProviderLimit(SHARED)).toBeDefined();
      expect(h.m.agents.get(A)?.runtimeErrorDeliveryBackoff.kind).toBe("backing_off");
    });
  }, 20_000);
});

describe("#proj-runtime:#95: legacy host account-usage quota reset lookup and Kimi provider pool isolation", () => {
  const NOW_MS = Date.parse("2026-11-22T12:00:00.000Z");
  const RESET_ISO = "2026-11-22T17:00:00.000Z";
  const RESET_INSTANT = utcInstantFromDate(new Date(RESET_ISO))!;
  const RESET_MS = Date.parse(RESET_ISO);

  async function withIsolatedKimiHome(configToml: string | null, run: () => Promise<void>): Promise<void> {
    const kimiHome = await mkdtemp(path.join(os.tmpdir(), "raft-kimi-pool-test-"));
    if (configToml !== null) {
      await writeFile(path.join(kimiHome, "config.toml"), configToml, "utf8");
    }
    vi.stubEnv("KIMI_CODE_HOME", kimiHome);
    try {
      await run();
    } finally {
      vi.unstubAllEnvs();
      await rm(kimiHome, { recursive: true, force: true });
    }
  }

  test("legacy kimi-sdk quota_exhausted without resetsAt reads account usage, upgrades own + peer backoff, isolates config.toml provider pools, and avoids duplicate trajectory entries", async () => {
    const reads: Array<{ provider: RuntimeAccountUsageProvider; model: string | undefined }> = [];
    const configToml = `
default_model = "kimi-code"

[models."kimi-code"]
provider = "managed:kimi-code"
model = "k3.1-pro"

[models."kimi-code-ccs-928addb1"] # separate account profile (Hands bf60dfa9)
provider = "kimi-code-ccs-928addb1"
model = "k3.1-pro"
`;
    await withIsolatedKimiHome(configToml, () => withManager(
      async (h) => {
        vi.setSystemTime(NOW_MS);
        await startIdle(h, A, { runtime: "kimi-sdk", model: "kimi-code" });
        await startIdle(h, B, { runtime: "kimi-sdk", model: "default" });
        // Agent C on a distinct Kimi provider pool in config.toml (no slash in model id) must stay isolated.
        await startIdle(h, C, { runtime: "kimi-sdk", model: "kimi-code-ccs-928addb1" });

        await h.emit(A, [
          { kind: "error", message: "You've hit your usage limit. Try again later." },
          { kind: "turn_end", sessionId: `session-${A}` },
        ]);
        await settle(() => (h.m.agents.get(A)?.runtimeErrorDeliveryBackoff.untilMs ?? 0) >= RESET_MS);

        expect(reads).toEqual([{ provider: "kimi", model: "kimi-code" }]);
        expect(h.m.agents.get(A)?.runtimeErrorDeliveryBackoff.untilMs).toBe(RESET_MS);
        expect(h.m.agents.get(B)?.runtimeErrorDeliveryBackoff.untilMs, "default_model shares managed:kimi-code pool").toBe(RESET_MS);
        expect(h.m.agents.get(C)?.runtimeErrorDeliveryBackoff.kind, "other Kimi provider pool is not held").toBe("idle");
        expect(await deliveryReachesRuntime(h, C, "for C")).toBe(true);

        const usageEvent = h.events.find((e) => e.name === "daemon.agent.provider_limit.account_usage_read");
        expect(usageEvent?.attrs).toMatchObject({
          agentId: A,
          runtime: "kimi-sdk",
          snapshot_kind: "available",
          reset_found: true,
          host: "legacy",
        });

        const lastErrorActivity = activities(h, A).at(-1);
        expect(lastErrorActivity?.detailKind).toBe("runtime_error");
        expect(lastErrorActivity?.detail).toContain(`(limit resets at ${RESET_ISO})`);
        expect(
          lastErrorActivity?.entries?.some((entry) => entry.kind === "text"),
          "held status refresh must not append a duplicate Error text trajectory entry",
        ).toBe(false);
      },
      {
        readAccountUsageForQuotaReset: async ({ provider, config: cfg }) => {
          reads.push({ provider, model: cfg.model });
          return {
            kind: "available",
            rateLimited: true,
            windows: [{ label: "5h limit", usedRatio: 1, resetsAt: RESET_INSTANT }],
          };
        },
      },
    ));
  }, 20_000);

  test("legacy grok quota_exhausted without resetsAt reads account usage and upgrades to real reset window", async () => {
    let calls = 0;
    await withManager(
      async (h) => {
        vi.setSystemTime(NOW_MS);
        await startIdle(h, A, { runtime: "grok", model: "grok-4.5" });
        await h.emit(A, [
          { kind: "error", message: "You've hit your usage limit. Try again later." },
          { kind: "turn_end", sessionId: `session-${A}` },
        ]);
        await settle(() => (h.m.agents.get(A)?.runtimeErrorDeliveryBackoff.untilMs ?? 0) >= RESET_MS);
        expect(calls).toBe(1);
        expect(h.m.agents.get(A)?.runtimeErrorDeliveryBackoff.untilMs).toBe(RESET_MS);
      },
      {
        readAccountUsageForQuotaReset: async ({ provider }) => {
          calls += 1;
          expect(provider).toBe("grok");
          return {
            kind: "available",
            rateLimited: true,
            windows: [{ label: "Usage limit", usedRatio: 1, resetsAt: RESET_INSTANT }],
          };
        },
      },
    );
  }, 20_000);

  test("non-managed Kimi provider pool and API-key overrides skip managed Kimi account-usage lookup", async () => {
    let calls = 0;
    await withIsolatedKimiHome(null, () => withManager(
      async (h) => {
        vi.setSystemTime(NOW_MS);
        await startIdle(h, A, { runtime: "kimi-sdk", model: "kimi-code-ccs-928addb1/k3.1-pro" });
        await startIdle(h, B, { runtime: "kimi-sdk", model: "kimi-code/k3.1-pro" });
        await startIdle(h, D, { runtime: "kimi-sdk", model: "default", envVars: { KIMI_API_KEY: "sk-kimi-own" } });

        await h.emit(A, [
          { kind: "error", message: "You've hit your usage limit. Try again later." },
          { kind: "turn_end", sessionId: `session-${A}` },
        ]);
        await h.emit(D, [
          { kind: "error", message: "You've hit your usage limit. Try again later." },
          { kind: "turn_end", sessionId: `session-${D}` },
        ]);
        await settle();

        expect(calls, "custom provider pool and KIMI_API_KEY agent must not read managed:kimi-code usage").toBe(0);
        expect(h.m.agents.get(A)?.runtimeErrorDeliveryBackoff.kind).toBe("backing_off");
        expect(h.m.agents.get(D)?.runtimeErrorDeliveryBackoff.kind).toBe("backing_off");
        expect(h.m.agents.get(B)?.runtimeErrorDeliveryBackoff.kind, "managed pool stays unblocked").toBe("idle");
      },
      {
        readAccountUsageForQuotaReset: async () => {
          calls += 1;
          return {
            kind: "available",
            rateLimited: true,
            windows: [{ label: "5h limit", usedRatio: 1, resetsAt: RESET_INSTANT }],
          };
        },
      },
    ));
  }, 20_000);

  test("account-usage reset reading is deduped, releases dedupe on read error, and drops if released or stopped in flight", async () => {
    let calls = 0;
    let mode: "fail" | "hold" = "fail";
    let releaseRead!: (snapshot: AccountUsageSnapshot) => void;
    await withIsolatedKimiHome(null, () => withManager(
      async (h) => {
        vi.setSystemTime(NOW_MS);
        await startIdle(h, A, { runtime: "kimi-sdk", model: "kimi-code/k3.1-pro" });

        // First read rejects: must record read_failed and release the dedupe slot.
        await h.emit(A, [
          { kind: "error", message: "You've hit your usage limit. Try again later." },
          { kind: "turn_end", sessionId: `session-${A}` },
        ]);
        await settle(() => h.events.some((e) => e.name === "daemon.agent.provider_limit.account_usage_read"));
        expect(calls).toBe(1);
        expect(h.events.at(-1)?.attrs).toMatchObject({ snapshot_kind: "read_failed", reset_found: false });

        // Next two hits while a second read is in flight: deduped to a single read (calls === 2).
        mode = "hold";
        await h.emit(A, [
          { kind: "error", message: "You've hit your usage limit. Try again later." },
          { kind: "turn_end", sessionId: `session-${A}` },
        ]);
        await h.emit(A, [
          { kind: "error", message: "You've hit your usage limit. Try again later." },
          { kind: "turn_end", sessionId: `session-${A}` },
        ]);
        expect(calls).toBe(2);

        // Model output clears the limit before the usage read resolves.
        await h.emit(A, [{ kind: "text", text: "Recovered." }]);
        expect(h.m.agents.get(A)?.runtimeErrorDeliveryBackoff.kind).toBe("idle");

        releaseRead({
          kind: "available",
          rateLimited: true,
          windows: [{ label: "5h limit", usedRatio: 1, resetsAt: RESET_INSTANT }],
        });
        await settle(() => h.events.filter((e) => e.name === "daemon.agent.provider_limit.account_usage_read").length === 2);

        expect(h.m.agents.get(A)?.runtimeErrorDeliveryBackoff.kind, "stale reading must not re-arm backoff").toBe("idle");
        const secondRead = h.events.filter((e) => e.name === "daemon.agent.provider_limit.account_usage_read")[1];
        expect(secondRead?.attrs).toMatchObject({
          reset_found: true,
          dropped: "limit_changed",
        });
      },
      {
        readAccountUsageForQuotaReset: () => {
          calls += 1;
          if (mode === "fail") return Promise.reject(new Error("transient usage API outage"));
          return new Promise<AccountUsageSnapshot>((resolve) => {
            releaseRead = resolve;
          });
        },
      },
    ));
  }, 20_000);

  test("#proj-runtime:#98: incoming delivery past cooldown re-checks usage on legacy host and releases stale hold; daemon release also unblocks", async () => {
    let cleared = false;
    let reads = 0;
    await withIsolatedKimiHome(null, () => withManager(
      async (h) => {
        vi.setSystemTime(NOW_MS);
        await startIdle(h, A, { runtime: "kimi-sdk", model: "kimi-code/k3.1-pro" });
        await h.emit(A, [
          { kind: "error", message: "You've hit your usage limit. Try again later." },
          { kind: "turn_end", sessionId: `session-${A}` },
        ]);
        await settle(() => h.events.some((e) => e.name === "daemon.agent.provider_limit.account_usage_read"));
        expect(reads).toBe(1);
        expect(h.m.agents.get(A)?.runtimeErrorDeliveryBackoff.kind).toBe("backing_off");

        // Advance past delivery cooldown and mark account quota clear; arriving message immediately re-checks and releases.
        vi.setSystemTime(NOW_MS + 120_000);
        cleared = true;
        expect(await h.manager.deliverMessage(A, message("m-wake-clear"))).toBe(true);
        await settle(() => h.m.agents.get(A)?.runtimeErrorDeliveryBackoff.kind === "idle");
        expect(reads).toBe(2);
        const recheck = h.events.find(
          (e) => e.name === "daemon.agent.provider_limit.account_usage_read" && e.attrs.trigger === "hold_recheck_delivery",
        );
        expect(recheck?.attrs).toMatchObject({ recheck_outcome: "released", full_window_count: 0 });
      },
      {
        readAccountUsageForQuotaReset: async () => {
          reads += 1;
          return cleared
            ? { kind: "available", rateLimited: false, windows: [{ label: "5h limit", usedRatio: 0.2 }] }
            : { kind: "available", rateLimited: true, windows: [{ label: "5h limit", usedRatio: 1, resetsAt: RESET_INSTANT }] };
        },
      },
    ));
  }, 20_000);
});

// #proj-runtime:#102 (11-24, hetzner-ax42-maple): one Claude sign-in shared by
// several agents. Kirby on Fable used up the Fable weekly window while the
// account's own weekly window was at 77%; the whole sign-in was held, Ray on
// Opus included, for ~12 h. A per-model window holds only that model's agents,
// until that window's reset.
describe("#proj-runtime:#102: a Claude per-model window holds only that model's agents (legacy host)", () => {
  const NOW_MS = Date.parse("2026-11-23T22:04:00.000Z");
  const RESET_ISO = "2026-11-24T18:59:59.000Z";
  const RESET_MS = Date.parse(RESET_ISO);
  const CLAUDE = "shared:claude";
  const KIRBY = "kirby";
  const RAY = "ray";
  const FABLE_PEER = "fable-peer";
  const FABLE_TEXT = "You've reached your Fable limit. Switch to another model, or manage usage credits at claude.ai.";
  const claude = (model: string): Partial<AgentConfig> => ({ runtime: "claude", model });
  /** Claude Code's lines for the hit: the rejected window (no type this daemon knows), then the refusal. */
  const fableHit = (sessionId: string): ParsedEvent[] => {
    const normalizer = new ClaudeEventNormalizer(() => NOW_MS);
    normalizer.normalizeLine(JSON.stringify({ type: "rate_limit_event", session_id: sessionId, rate_limit_info: { status: "rejected", resetsAt: RESET_MS / 1000 } }));
    return normalizer.normalizeLine(JSON.stringify({
      type: "assistant",
      error: "rate_limit",
      is_api_error_message: true,
      session_id: sessionId,
      message: { model: "<synthetic>", content: [{ type: "text", text: FABLE_TEXT }] },
    }));
  };
  const incidentUsage = (): AccountUsageSnapshot => ({
    kind: "available",
    rateLimited: false,
    windows: [
      { label: "Current week (all models)", id: "seven_day", usedRatio: 0.77, resetsAt: utcInstantFromDate(new Date(RESET_ISO))!, scope: { kind: "account" } },
      { label: "Current week (Fable)", id: "model_scoped:Fable", usedRatio: 1, resetsAt: utcInstantFromDate(new Date(RESET_ISO))!, scope: { kind: "model", name: "Fable" } },
    ],
  } as AccountUsageSnapshot);
  const fableHeldDetail = formatProviderLimitHeldDetail({ resetsAt: RESET_ISO, modelWindow: "Fable" });

  test("Kirby's Fable hit holds the Fable agents until the Fable reset and not Ray on Opus; the held status names the weekly Fable window and its reset", async () => {
    await withManager(async (h) => {
      vi.setSystemTime(NOW_MS);
      await startIdle(h, KIRBY, claude("fable"));
      await startIdle(h, RAY, claude("opus"));
      await startIdle(h, FABLE_PEER, claude("claude-fable-5-2"));

      await h.emit(KIRBY, [...fableHit(`session-${KIRBY}`), { kind: "turn_end", sessionId: `session-${KIRBY}` }]);

      const ledger = providerLimitsOf(h.manager).ledger;
      expect(ledger.get(CLAUDE, Date.now(), "model:fable")).toMatchObject({ pool: "model:fable", modelWindow: "Fable", untilMs: RESET_MS, resetsAt: RESET_ISO });
      expect(ledger.get(CLAUDE, Date.now(), "model:opus"), "nothing holds Opus").toBeUndefined();
      expect(h.m.agents.get(KIRBY)?.runtimeErrorDeliveryBackoff).toMatchObject({ kind: "backing_off", untilMs: RESET_MS });
      expect(h.m.agents.get(FABLE_PEER)?.runtimeErrorDeliveryBackoff).toMatchObject({ kind: "backing_off", untilMs: RESET_MS });
      expect(h.m.agents.get(RAY)?.runtimeErrorDeliveryBackoff.kind).toBe("idle");
      expect(activities(h, RAY).some((frame) => frame.deliveryHold), "Ray is never stated held").toBe(false);
      // #proj-runtime:#106: the stated hold names the model and its reset; the first hit's event its pool and model window.
      expect(activities(h, FABLE_PEER).filter((frame) => frame.deliveryHold).at(-1)?.deliveryHold).toMatchObject({ reason: "provider_limit", model: "Fable", resetsAtMs: RESET_MS });
      expect(h.events.find((event) => event.name === "daemon.agent.runtime_error_delivery_backoff" && event.attrs.agentId === KIRBY)?.attrs)
        .toMatchObject({ pool: "model:fable", modelWindow: "Fable" });

      expect(await deliveryReachesRuntime(h, RAY, "for Ray on Opus")).toBe(true);
      expect(await deliveryReachesRuntime(h, FABLE_PEER, "for the other Fable agent")).toBe(false);
      h.manager.respondToActivityProbe(FABLE_PEER, "probe-fable-peer");
      expect(activities(h, FABLE_PEER).at(-1)).toMatchObject({ probeId: "probe-fable-peer", detailKind: "runtime_error", detail: fableHeldDetail });
      expect(fableHeldDetail).toContain("weekly Fable usage limit");
      expect(fableHeldDetail).toContain(`(limit resets at ${RESET_ISO})`);

      // The Fable hold ends at the Fable window's reset.
      const peerWrites = writes(h, FABLE_PEER);
      await vi.advanceTimersByTimeAsync(RESET_MS - Date.now());
      await settle(() => writes(h, FABLE_PEER) > peerWrites);
      expect(writes(h, FABLE_PEER)).toBeGreaterThan(peerWrites);
    });
  }, 20_000);

  test("an agent of unknown model (default) hitting the Fable window records it as Fable's and its own: it and the Fable agents wait; Ray on Opus and another unknown-model agent do not (#107)", async () => {
    await withManager(async (h) => {
      vi.setSystemTime(NOW_MS);
      const DEFAULT_AGENT = "default-model";
      const OTHER_DEFAULT = "default-model-2";
      await startIdle(h, DEFAULT_AGENT, claude("default"));
      await startIdle(h, OTHER_DEFAULT, claude("opusplan"));
      await startIdle(h, RAY, claude("opus"));
      await startIdle(h, FABLE_PEER, claude("fable"));

      await h.emit(DEFAULT_AGENT, [...fableHit(`session-${DEFAULT_AGENT}`), { kind: "turn_end", sessionId: `session-${DEFAULT_AGENT}` }]);

      const ledger = providerLimitsOf(h.manager).ledger;
      expect(ledger.get(CLAUDE, Date.now()), "not the whole sign-in").toBeUndefined();
      expect(ledger.get(CLAUDE, Date.now(), "model:fable")?.pool).toBe("model:fable");
      expect(h.m.agents.get(DEFAULT_AGENT)?.runtimeErrorDeliveryBackoff).toMatchObject({ kind: "backing_off", untilMs: RESET_MS });
      expect(h.m.agents.get(FABLE_PEER)?.runtimeErrorDeliveryBackoff).toMatchObject({ kind: "backing_off", untilMs: RESET_MS });
      expect(h.m.agents.get(RAY)?.runtimeErrorDeliveryBackoff.kind).toBe("idle");
      // #proj-runtime:#107: another agent of unknown model inherits nobody's model window: only its own hit holds it.
      expect(h.m.agents.get(OTHER_DEFAULT)?.runtimeErrorDeliveryBackoff.kind).toBe("idle");
      expect(await deliveryReachesRuntime(h, RAY, "for Ray on Opus")).toBe(true);
      expect(await deliveryReachesRuntime(h, OTHER_DEFAULT, "for the other unknown-model agent")).toBe(true);
      expect(await deliveryReachesRuntime(h, DEFAULT_AGENT, "for the default-model agent")).toBe(false);
    });
  }, 20_000);

  test("the incident's whole-sign-in hold: a re-check with its usage reading releases Ray on Opus and keeps the Fable agents held until the Fable reset", async () => {
    const reads: Array<string | null | undefined> = [];
    await withManager(async (h) => {
      vi.setSystemTime(NOW_MS);
      await startIdle(h, RAY, claude("opus"));
      await startIdle(h, FABLE_PEER, claude("fable"));
      // As 1.25.13 recorded Kirby's hit (on the OAR host): for the whole sign-in, until the Fable reset.
      providerLimitsOf(h.manager).ledger.record(CLAUDE, {
        attempts: 1,
        reason: "rate_limited",
        untilMs: RESET_MS,
        providerLimitKind: "quota_exhausted",
        resetsAt: RESET_ISO,
        recordedAtMs: NOW_MS,
      }, { host: "oar", agentId: KIRBY });
      expect(h.m.agents.get(RAY)?.runtimeErrorDeliveryBackoff).toMatchObject({ kind: "backing_off", untilMs: RESET_MS });
      expect(await deliveryReachesRuntime(h, FABLE_PEER, "for the Fable agent")).toBe(false);

      // Past the re-check's anti-burst cooldown, a message for Ray re-checks the account's usage.
      vi.setSystemTime(NOW_MS + 10 * MINUTE_MS);
      const rayWrites = writes(h, RAY);
      expect(await h.manager.deliverMessage(RAY, message("for Ray on Opus"))).toBe(true);
      await settle(() => writes(h, RAY) > rayWrites);
      expect(writes(h, RAY), "Ray's held message goes").toBeGreaterThan(rayWrites);
      expect(reads).toEqual(["opus"]);

      const ledger = providerLimitsOf(h.manager).ledger;
      expect(ledger.get(CLAUDE, Date.now(), "model:opus")).toBeUndefined();
      expect(ledger.get(CLAUDE, Date.now(), "model:fable")).toMatchObject({ pool: "model:fable", modelWindow: "Fable", untilMs: RESET_MS });
      expect(h.m.agents.get(FABLE_PEER)?.runtimeErrorDeliveryBackoff).toMatchObject({ kind: "backing_off", untilMs: RESET_MS });
      expect(h.events.find((event) => event.name === "daemon.agent.provider_limit.account_usage_read" && event.attrs.agentId === RAY)?.attrs)
        .toMatchObject({ recheck_outcome: "released", rescoped_to_model_windows: true, host: "legacy" });
      h.manager.respondToActivityProbe(FABLE_PEER, "probe-fable-held");
      expect(activities(h, FABLE_PEER).at(-1)).toMatchObject({ probeId: "probe-fable-held", detail: fableHeldDetail });

      const peerWrites = writes(h, FABLE_PEER);
      await vi.advanceTimersByTimeAsync(RESET_MS - Date.now() - MINUTE_MS);
      await settle();
      expect(writes(h, FABLE_PEER), "still held a minute before the Fable reset").toBe(peerWrites);
      await vi.advanceTimersByTimeAsync(MINUTE_MS);
      await settle(() => writes(h, FABLE_PEER) > peerWrites);
      expect(writes(h, FABLE_PEER), "released at the Fable reset").toBeGreaterThan(peerWrites);
    }, {
      readAccountUsageForQuotaReset: async ({ config: cfg }) => {
        reads.push(cfg.model);
        return incidentUsage();
      },
    });
  }, 20_000);
  test("an unseen model's full window (Zephyr) with room on the account: a re-check releases Ray on Opus and re-scopes the whole-sign-in hold to model:zephyr", async () => {
    await withManager(async (h) => {
      vi.setSystemTime(NOW_MS);
      await startIdle(h, RAY, claude("opus"));
      providerLimitsOf(h.manager).ledger.record(CLAUDE, {
        attempts: 1,
        reason: "rate_limited",
        untilMs: RESET_MS,
        providerLimitKind: "quota_exhausted",
        resetsAt: RESET_ISO,
        recordedAtMs: NOW_MS,
      }, { host: "oar", agentId: "zephyr-agent" });
      expect(h.m.agents.get(RAY)?.runtimeErrorDeliveryBackoff).toMatchObject({ kind: "backing_off", untilMs: RESET_MS });

      vi.setSystemTime(NOW_MS + 10 * MINUTE_MS);
      const rayWrites = writes(h, RAY);
      expect(await h.manager.deliverMessage(RAY, message("for Ray on Opus"))).toBe(true);
      await settle(() => writes(h, RAY) > rayWrites);
      expect(writes(h, RAY), "Ray's held message goes").toBeGreaterThan(rayWrites);
      const ledger = providerLimitsOf(h.manager).ledger;
      expect(ledger.get(CLAUDE, Date.now()), "no whole-sign-in hold").toBeUndefined();
      expect(ledger.get(CLAUDE, Date.now(), "model:zephyr")).toMatchObject({ pool: "model:zephyr", modelWindow: "Zephyr", untilMs: RESET_MS });
    }, {
      readAccountUsageForQuotaReset: async () => ({
        kind: "available",
        rateLimited: false,
        windows: [
          { label: "Current week (all models)", id: "seven_day", usedRatio: 0.4, resetsAt: utcInstantFromDate(new Date(RESET_ISO))!, scope: { kind: "account" } },
          { label: "Current week (Zephyr)", id: "model_scoped:Zephyr", usedRatio: 1, resetsAt: utcInstantFromDate(new Date(RESET_ISO))!, scope: { kind: "model", name: "Zephyr" } },
        ],
      } as AccountUsageSnapshot),
    });
  }, 20_000);
});

test("#proj-runtime:#146: a Claude agent with CLAUDE_CODE_OAUTH_TOKEN is isolated from shared:claude quota holds and skips account-usage quota lookups", async () => {
  const SHARED_CLAUDE = "shared:claude" as const;
  const DEFAULT_A = "default-claude-a";
  const DEFAULT_PEER = "default-claude-peer";
  const TOKEN_AGENT = "token-claude-agent";
  const claudeSonnet = (envVars?: Record<string, string>): Partial<AgentConfig> => ({ runtime: "claude", model: "sonnet", ...(envVars ? { envVars } : {}) });

  // Direction 1: default-account Claude agent hits quota -> holds DEFAULT_PEER on shared:claude, leaves TOKEN_AGENT unheld.
  await withManager(async (h) => {
    await startIdle(h, DEFAULT_A, claudeSonnet());
    await startIdle(h, DEFAULT_PEER, claudeSonnet());
    await startIdle(h, TOKEN_AGENT, claudeSonnet({ CLAUDE_CODE_OAUTH_TOKEN: "sk-ant-oat01-test" }));

    await hitQuota(h, DEFAULT_A);
    expect(h.m.lifecycleRecords.getProviderLimit(SHARED_CLAUDE)).toBeDefined();
    expect(h.m.agents.get(DEFAULT_PEER)?.runtimeErrorDeliveryBackoff.kind).toBe("backing_off");
    expect(h.m.agents.get(TOKEN_AGENT)?.runtimeErrorDeliveryBackoff.kind).toBe("idle");
    expect(activities(h, TOKEN_AGENT).some((frame) => frame.deliveryHold)).toBe(false);
    expect(await deliveryReachesRuntime(h, TOKEN_AGENT, "still runs on its own OAuth token")).toBe(true);
  });

  // Direction 2: CLAUDE_CODE_OAUTH_TOKEN agent hits quota without resetsAt -> recorded under agent:<id>,
  // does not query machine account usage, and leaves default-account agents unheld.
  let usageLookupCalls = 0;
  await withManager(async (h) => {
    await startIdle(h, DEFAULT_PEER, claudeSonnet());
    await startIdle(h, TOKEN_AGENT, claudeSonnet({ CLAUDE_CODE_OAUTH_TOKEN: "sk-ant-oat01-test" }));

    await h.emit(TOKEN_AGENT, [
      { kind: "error", message: QUOTA_TEXT, providerLimit: { kind: "quota_exhausted" } },
      { kind: "turn_end", sessionId: `session-${TOKEN_AGENT}` },
    ]);
    expect(usageLookupCalls, "direct OAuth token agent must not borrow on-disk account-usage reset lookup").toBe(0);
    expect(h.m.lifecycleRecords.getProviderLimit(`agent:${TOKEN_AGENT}`)).toBeDefined();
    expect(h.m.lifecycleRecords.getProviderLimit(SHARED_CLAUDE)).toBeUndefined();
    expect(h.m.agents.get(TOKEN_AGENT)?.runtimeErrorDeliveryBackoff.kind).toBe("backing_off");
    expect(h.m.agents.get(DEFAULT_PEER)?.runtimeErrorDeliveryBackoff.kind).toBe("idle");
    expect(activities(h, DEFAULT_PEER).some((frame) => frame.deliveryHold)).toBe(false);
    expect(await deliveryReachesRuntime(h, DEFAULT_PEER, "default account unaffected by token agent")).toBe(true);
  }, {
    readAccountUsageForQuotaReset: async () => {
      usageLookupCalls += 1;
      return { kind: "unsupported" };
    },
  });
}, 20_000);

test("#proj-runtime:#152: Claude Fable requires-usage-credits holds only that model as user_model_access without quota backoff or usage-lookup oscillation", async () => {
  const SHARED_CLAUDE = "shared:claude" as const;
  const FABLE = "agent-fable-credits";
  const SONNET = "agent-sonnet-peer";
  const FABLE_REFUSAL = "Fable 5.2 requires usage credits. Switch to another model, or manage usage credits at https://claude.ai/settings/usage";
  let usageLookupCalls = 0;

  await withManager(async (h) => {
    await startIdle(h, FABLE, { runtime: "claude", model: "fable" });
    await startIdle(h, SONNET, { runtime: "claude", model: "sonnet" });

    // Matches ClaudeEventNormalizer output after #proj-runtime:#152 (no providerLimit).
    await h.emit(FABLE, [
      { kind: "error", message: FABLE_REFUSAL, providerError: { codes: ["rate_limit"], httpStatus: 429 } },
      { kind: "turn_end", sessionId: `session-${FABLE}` },
    ]);

    expect(usageLookupCalls, "must not query OAuth /usage for a model-access refusal").toBe(0);
    expect(h.m.lifecycleRecords.getProviderLimit(SHARED_CLAUDE)).toBeUndefined();
    expect(h.m.agents.get(FABLE)?.runtimeErrorDeliveryBackoff.kind).toBe("idle");
    expect(providerLimitsOf(h.manager).ledger.invalidFor(SHARED_CLAUDE, "fable")).toMatchObject({ invalidReason: "user_model_access", model: "fable" });
    expect(providerLimitsOf(h.manager).ledger.invalidFor(SHARED_CLAUDE, "sonnet")).toBeUndefined();
    expect(await deliveryReachesRuntime(h, FABLE, "held while fable lacks credits")).toBe(false);
    expect(await deliveryReachesRuntime(h, SONNET, "other models keep running")).toBe(true);
  }, {
    readAccountUsageForQuotaReset: async () => {
      usageLookupCalls += 1;
      return { kind: "available", provider: "claude", windows: [] } as unknown as AccountUsageSnapshot;
    },
  });
}, 20_000);

test("#proj-runtime:#152: peer model_output on a shared credential does not reset another agent's transient_rate_limit backoff", async () => {
  await withManager(async (h) => {
    await startIdle(h, A);
    await startIdle(h, B);

    // Agent A hits transient 429 twice -> attempts=2, 20s backoff.
    await h.emit(A, [
      { kind: "error", message: "429 Too Many Requests", providerLimit: { kind: "transient_rate_limit" } },
      { kind: "turn_end", sessionId: `session-${A}` },
    ]);
    await h.emit(A, [
      { kind: "error", message: "429 Too Many Requests", providerLimit: { kind: "transient_rate_limit" } },
      { kind: "turn_end", sessionId: `session-${A}` },
    ]);
    const backoffBeforePeer = { ...h.m.agents.get(A)!.runtimeErrorDeliveryBackoff };
    expect(backoffBeforePeer).toMatchObject({ kind: "backing_off", attempts: 2, reason: "rate_limited" });
    expect(await deliveryReachesRuntime(h, A, "queued for A")).toBe(false);
    const writesBeforePeer = writes(h, A);

    // Peer B starts a fresh turn after A's hit and produces real model output.
    await vi.advanceTimersByTimeAsync(1_000);
    await startIdle(h, D);
    await h.emit(D, [{ kind: "text", text: "peer output" }]);

    // A's transient_rate_limit backoff must NOT be reset or flushed early by D's output.
    expect(h.m.agents.get(A)?.runtimeErrorDeliveryBackoff).toMatchObject({
      kind: "backing_off",
      attempts: 2,
      untilMs: backoffBeforePeer.untilMs,
    });
    expect(writes(h, A)).toBe(writesBeforePeer);
    expect(h.m.lifecycleRecords.getProviderLimit(SHARED)).toMatchObject({
      providerLimitKind: "transient_rate_limit",
      attempts: 2,
    });

    // When A itself later produces model output, A's own backoff and ledger record clear.
    await h.emit(A, [{ kind: "text", text: "A recovered" }]);
    expect(h.m.agents.get(A)?.runtimeErrorDeliveryBackoff.kind).toBe("idle");
    expect(h.m.lifecycleRecords.getProviderLimit(SHARED)).toBeUndefined();
  });
}, 20_000);
