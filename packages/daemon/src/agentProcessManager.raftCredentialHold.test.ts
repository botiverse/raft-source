// #proj-o11y:#47: when the server refuses an agent's Raft credential (runner
// key) and this Computer could not get it a new one, the agent's idle status
// says so typed (`raftCredentialHold`), on every idle frame of that launch
// while it lasts, so the agent page shows it instead of a plain "Online". It
// ends when a request with the key is taken again, or with a new launch.
import { EventEmitter } from "node:events";
import type { ChildProcess } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { asAxSurfaceText, type AgentConfig, type MachineToServerMessage } from "@botiverse/raft-shared";
import { AgentProcessManager } from "./agentProcessManager";
import { setDaemonFetchImplForTests } from "./daemonFetch";
import type { ParsedEvent, RuntimeDriver } from "./drivers/index";
import { promptConfig } from "./testing/promptFixture";
import { drainAgentManagerForTests } from "./testing/agentManagerTeardown";
import {
  AGENT_CREDENTIAL_REFUSED_RECHECK_MS,
  __resetRunnerCredentialRenewalForTest,
  fetchWithRunnerCredential,
  installRunnerCredentialRenewer,
} from "./runnerCredentialRenewal";

const A = "agent-a";
const REVOKED_BODY = { error: "Invalid agent credential", code: "agent_credential_revoked", errorCode: "agent_credential_revoked" };
const LIMITED_BODY = { error: "Too many refused requests", code: "agent_credential_refusals_limited", errorCode: "agent_credential_refusals_limited" };

class FakeChild extends EventEmitter {
  exitCode: number | null = null;
  readonly signalCode = null;
  readonly stdout = new EventEmitter();
  readonly stderr = new EventEmitter();
  readonly stdin = { write: () => true };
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

type ActivityFrame = Extract<MachineToServerMessage, { type: "agent:activity" }>;
type Harness = {
  manager: AgentProcessManager;
  frames: MachineToServerMessage[];
  /** The runner keys minted so far, in order. */
  keys: string[];
  emit: (agentId: string, events: ParsedEvent[]) => Promise<void>;
};

async function settle(realMs = 100): Promise<void> {
  const deadline = performance.now() + realMs;
  while (performance.now() < deadline) {
    await new Promise((resolve) => setImmediate(resolve));
    await vi.advanceTimersByTimeAsync(0);
  }
}

function config(agentId: string): AgentConfig {
  return promptConfig({ name: agentId, displayName: agentId, sessionId: `session-${agentId}` });
}

/** As core's RunnerCredentialMintError for the server's 404 agent_missing (the agent moved to another Computer). */
function mintRefused(): Error {
  return Object.assign(new Error("HTTP 404 agent_missing"), { status: 404, retryable: false, code: "agent_missing" });
}

async function withManager(run: (h: Harness) => Promise<void>): Promise<void> {
  const dataDir = await mkdtemp(path.join(os.tmpdir(), "raft-credential-hold-test-"));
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
  const keys: string[] = [];
  const fetch = vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
    const url = String(input instanceof Request ? input.url : input);
    const method = init?.method ?? (input instanceof Request ? input.method : "GET");
    if (url.includes("/internal/computer/runners/") && method === "POST") {
      const apiKey = `sk_agent_hold_test_${keys.length + 1}`;
      keys.push(apiKey);
      return Response.json({ apiKey, credentialId: `cred-${keys.length}`, expiresAt: new Date(Date.now() + 24 * 3_600_000).toISOString() }, { status: 201 });
    }
    if (url.includes("/internal/computer/runners/") && method === "DELETE") return new Response(null, { status: 204 });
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
  });
  // As core.ts installs it: the re-mint is refused, the notice goes to the manager.
  const uninstall = installRunnerCredentialRenewer({
    serverUrl: "https://raft.example.test",
    computerKey: () => "sk_machine_test",
    fetch: async () => { throw new Error("no renewal expected"); },
    freshMint: async () => { throw mintRefused(); },
    revoke: () => {},
    isHeld: () => true,
    recordEvent: () => {},
    showRefusedNotice: (agentId, launchId, text) => manager.showAgentCredentialRefusedNotice(agentId, launchId, text),
    clearRefusedNotice: (agentId, launchId) => manager.clearAgentCredentialRefusedNotice(agentId, launchId),
  });
  let line = 0;
  const emit = async (agentId: string, parsedEvents: ParsedEvent[]) => {
    const key = `line-${line++}`;
    parsed.set(key, parsedEvents);
    children.get(agentId)!.at(-1)!.stdout.emit("data", Buffer.from(`${key}\n`));
    await settle();
  };
  try {
    await run({ manager, frames, keys, emit });
  } finally {
    uninstall();
    __resetRunnerCredentialRenewalForTest();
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

const activities = (h: Harness, agentId: string) => h.frames
  .filter((frame): frame is ActivityFrame => frame.type === "agent:activity" && frame.agentId === agentId);

async function startIdle(h: Harness, agentId: string): Promise<void> {
  await h.manager.startAgent(agentId, config(agentId));
  await h.emit(agentId, [{ kind: "turn_end", sessionId: `session-${agentId}` }]);
}

/** A request the agent's CLI sends through the daemon with its key, answered by the server with `status`/`body`. */
async function cliRequest(key: string, status: number, body: unknown): Promise<number> {
  const res = await fetchWithRunnerCredential(key, async () => Response.json(body, { status }));
  return res.status;
}

// Teeth: drop the `shownRaftCredentialHold` lines in broadcastActivity /
// respondToActivityProbe -> RED (no `raftCredentialHold` on the frames).
test("a revoked key with no new one: the idle status carries the typed hold, and every later idle frame and probe reply of the launch too", async () => {
  await withManager(async (h) => {
    await startIdle(h, A);
    const key = h.keys[0]!;
    expect(activities(h, A).at(-1)).toMatchObject({ detailKind: "idle" });
    expect(activities(h, A).at(-1)?.raftCredentialHold, "not refused yet").toBeUndefined();

    expect(await cliRequest(key, 401, REVOKED_BODY)).toBe(401);
    await settle();
    const notice = activities(h, A).at(-1)!;
    expect(notice).toMatchObject({ detailKind: "idle", raftCredentialHold: { reason: "raft_credential_refused", code: "revoked" } });
    expect(notice.detail, "an older web still reads the text").toMatch(/Raft credential was revoked, and this Computer could not get it a new one/);
    expect(JSON.stringify(notice)).not.toMatch(/sk_agent_/);

    // A later turn ends: its idle frame still says so (not overwritten by a plain "Process idle").
    await h.manager.deliverMessage(A, { channel_id: "c", channel_name: "general", channel_type: "channel", sender_id: "u", sender_name: "u", sender_type: "human", content: "hi", timestamp: "2026-12-11T00:00:00.000Z", message_id: "m-1", seq: 1 });
    await h.emit(A, [{ kind: "turn_end", sessionId: `session-${A}` }]);
    expect(activities(h, A).at(-1)).toMatchObject({ detailKind: "idle", raftCredentialHold: { reason: "raft_credential_refused", code: "revoked" } });

    h.manager.respondToActivityProbe(A, "probe-1");
    expect(activities(h, A).at(-1)).toMatchObject({ probeId: "probe-1", detailKind: "idle", raftCredentialHold: { code: "revoked" } });
  });
}, 20_000);

// Teeth: drop the `clearRefusedNotice` call in noteRunnerCredentialAccepted -> RED (the last frame still holds it).
test("the hold ends when the key is taken again: the idle status is said again at once, plain, and stays plain", async () => {
  await withManager(async (h) => {
    await startIdle(h, A);
    const key = h.keys[0]!;
    await cliRequest(key, 401, REVOKED_BODY);
    await settle();
    expect(activities(h, A).at(-1)?.raftCredentialHold).toBeDefined();

    // The recheck after 10 minutes is taken by the server, while the agent stays idle.
    await vi.advanceTimersByTimeAsync(AGENT_CREDENTIAL_REFUSED_RECHECK_MS);
    const before = activities(h, A).length;
    expect(await cliRequest(key, 200, { ok: true })).toBe(200);
    expect(activities(h, A).length, "said again without a probe or a new turn").toBeGreaterThan(before);
    const cleared = activities(h, A).at(-1)!;
    expect(cleared).toMatchObject({ detailKind: "idle", detail: "Process idle" });
    expect(cleared.raftCredentialHold).toBeUndefined();

    h.manager.respondToActivityProbe(A, "probe-ok");
    const probed = activities(h, A).at(-1)!;
    expect(probed).toMatchObject({ probeId: "probe-ok", detailKind: "idle", detail: "Process idle" });
    expect(probed.raftCredentialHold).toBeUndefined();

    // Taken again with no notice to clear: nothing more is said.
    const after = activities(h, A).length;
    expect(await cliRequest(key, 200, { ok: true })).toBe(200);
    expect(activities(h, A).length).toBe(after);
  });
}, 20_000);

test("a restart (new launch, new key) shows no hold", async () => {
  await withManager(async (h) => {
    await startIdle(h, A);
    await cliRequest(h.keys[0]!, 401, REVOKED_BODY);
    await settle();
    expect(activities(h, A).at(-1)?.raftCredentialHold).toBeDefined();

    await h.manager.stopAgent(A, { wait: true });
    await settle();
    await startIdle(h, A);
    expect(h.keys).toHaveLength(2);
    const frame = activities(h, A).at(-1)!;
    expect(frame).toMatchObject({ detailKind: "idle" });
    expect(frame.raftCredentialHold).toBeUndefined();
  });
}, 20_000);

test("a 429 refusals_limited is never re-minted and carries its own code", async () => {
  await withManager(async (h) => {
    await startIdle(h, A);
    expect(await cliRequest(h.keys[0]!, 429, LIMITED_BODY)).toBe(429);
    await settle();
    expect(h.keys, "no mint").toHaveLength(1);
    const frame = activities(h, A).at(-1)!;
    expect(frame.raftCredentialHold).toEqual({ reason: "raft_credential_refused", code: "refusals_limited" });
    expect(frame.detail).toMatch(/refused too many times/);
  });
}, 20_000);
