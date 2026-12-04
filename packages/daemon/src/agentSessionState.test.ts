// The per-agent session state both agent hosts share (agentSessionState.ts).
//
// RED proof: let the lifecycle records keep their own client sequence or
// stalled-replacement streaks and the shared-state assertions below fail; read
// Date.now instead of the bound clock and the TTL and timestamp assertions fail.
// Read the in-process count once at bind time (or not from the host) and the
// later count is not seen; skip the bound server URL, credential or env
// defaults in the spawn config and its assertions fail; keep the handbacks'
// default deadline or report and the deadline assertions fail.
// The legacy host's wiring: agentProcessManager.sessionState.test.ts.

import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { AgentLifecycleRecords } from "./agentLifecycleRecord";
import { AgentSessionState, type AgentSessionHost } from "./agentSessionState";
import { ExitStreaks } from "./planExit";
import { promptConfig } from "./testing/promptFixture";
import { DEFAULT_WAKE_RECYCLE_FAILURE_TTL_MS } from "./wakeSessionRecycle";

async function withDataDir(fn: (dataDir: string) => Promise<void> | void): Promise<void> {
  const dataDir = await mkdtemp(path.join(os.tmpdir(), "slock-agent-session-state-"));
  try {
    await fn(dataDir);
  } finally {
    await rm(dataDir, { recursive: true, force: true });
  }
}

test("the client sequence counts per agent from 1", async () => {
  await withDataDir((dataDir) => {
    const state = new AgentSessionState({ dataDir });
    assert.equal(state.nextClientSeq("a"), 1);
    assert.equal(state.nextClientSeq("a"), 2);
    assert.equal(state.nextClientSeq("b"), 1);
    assert.deepEqual([...state.activityClientSeqs.entries()], [["a", 2], ["b", 1]]);
  });
});

test("the exit streaks are the ones handed in, else its own", async () => {
  await withDataDir((dataDir) => {
    const streaks = new ExitStreaks();
    assert.equal(new AgentSessionState({ dataDir, exitStreaks: streaks }).exitStreaks, streaks);
    assert.ok(new AgentSessionState({ dataDir }).exitStreaks instanceof ExitStreaks);
  });
});

test("the time-bound stores read the clock bound last", async () => {
  await withDataDir((dataDir) => {
    let now = 1_000;
    const state = new AgentSessionState({ dataDir, now: () => now });
    state.lastSessions.write("a", "claude", "s-1");
    assert.deepEqual(state.lastSessions.read("a"), { runtime: "claude", sessionId: "s-1", updatedAtMs: 1_000 });

    let hostNow = 50_000;
    state.useClock(() => hostNow);
    state.lastSessions.write("a", "claude", "s-2");
    assert.equal(state.lastSessions.read("a")?.updatedAtMs, 50_000);

    state.wakeRecycleFailures.recordFailedRecycle("a", "s-1");
    assert.equal(state.wakeRecycleFailures.hasFailed("a", "s-1"), true);
    now = hostNow + DEFAULT_WAKE_RECYCLE_FAILURE_TTL_MS;
    assert.equal(state.wakeRecycleFailures.hasFailed("a", "s-1"), true, "the unbound clock is no longer read");
    hostNow += DEFAULT_WAKE_RECYCLE_FAILURE_TTL_MS;
    assert.equal(state.wakeRecycleFailures.hasFailed("a", "s-1"), false, "the TTL runs on the bound clock");

    state.interruptedTurns.write("a", ["model"]);
    assert.notEqual(state.interruptedTurns.read("a"), null);
  });
});

test("lifecycle records keep their client sequence and stalled-replacement streaks in the shared state", async () => {
  await withDataDir((dataDir) => {
    const state = new AgentSessionState({ dataDir });
    const records = new AgentLifecycleRecords(undefined, state.exitStreaks, {
      stalledReplacementStreaks: state.stalledReplacementStreaks,
      activityClientSeqs: state.activityClientSeqs,
    });
    assert.equal(records.exitStreaks, state.exitStreaks);
    assert.equal(records.stalledReplacementStreaks, state.stalledReplacementStreaks);
    assert.equal(state.nextClientSeq("a"), 1);
    assert.equal(records.nextActivityClientSeq("a"), 2, "one counter for both");
    assert.equal(state.nextClientSeq("a"), 3);
  });
});

function host(overrides: Partial<AgentSessionHost> = {}): AgentSessionHost {
  return {
    serverUrl: () => "https://daemon.example.com",
    defaultAgentEnvVars: null,
    ensureRunnerCredential: async (_agentId, config) => config,
    recordEvent: () => {},
    inProcessAgentCount: () => 0,
    reportSpecHandbackDeadline: () => {},
    ...overrides,
  };
}

test("the in-process agent count is 0 until a host binds, then the bound host's count, read each time", async () => {
  await withDataDir((dataDir) => {
    const state = new AgentSessionState({ dataDir });
    assert.equal(state.inProcessAgentCount(), 0, "no legacy host: nothing runs in process");
    let running = 2;
    state.bindHost(host({ inProcessAgentCount: () => running }));
    assert.equal(state.inProcessAgentCount(), 2);
    running = 0;
    assert.equal(state.inProcessAgentCount(), 0);
  });
});

test("the spawn config needs a bound host", async () => {
  await withDataDir(async (dataDir) => {
    await assert.rejects(new AgentSessionState({ dataDir }).buildSpawnConfig("a", promptConfig()), /no agent host is bound/);
  });
});

test("the spawn config: the bound host's server URL, credential and env defaults, the agent's env vars first", async () => {
  await withDataDir(async (dataDir) => {
    const state = new AgentSessionState({ dataDir });
    const credentialAsks: Array<{ agentId: string; serverUrl: string }> = [];
    state.bindHost(host({
      serverUrl: () => "https://bound.example.com",
      ensureRunnerCredential: async (agentId, config) => {
        credentialAsks.push({ agentId, serverUrl: config.serverUrl });
        return { ...config, agentCredentialKey: "sk_agent_bound", agentCredentialId: "cred-bound" };
      },
      defaultAgentEnvVars: async () => ({ MACHINE_DEFAULT: "1", SHARED: "machine" }),
    }));
    const built = await state.buildSpawnConfig("a", promptConfig({ envVars: { SHARED: "agent" } }));
    assert.deepEqual(credentialAsks, [{ agentId: "a", serverUrl: "https://bound.example.com" }], "the credential is asked for on the bound server URL");
    assert.equal(built.serverUrl, "https://bound.example.com");
    assert.equal(built.agentCredentialKey, "sk_agent_bound");
    assert.deepEqual(built.envVars, { MACHINE_DEFAULT: "1", SHARED: "agent" });

    // Env defaults that fail to resolve: the launch goes on without them.
    state.bindHost(host({ defaultAgentEnvVars: async () => { throw new Error("unreadable"); } }));
    const withoutDefaults = await state.buildSpawnConfig("a", promptConfig({ envVars: { SHARED: "agent" } }));
    assert.deepEqual(withoutDefaults.envVars, { SHARED: "agent" });
  });
});

test("the spawn config records risky env vars on the bound host, by name, and still builds", async () => {
  await withDataDir(async (dataDir) => {
    const state = new AgentSessionState({ dataDir });
    const events: Array<{ name: string; attrs: Record<string, unknown>; status: string }> = [];
    state.bindHost(host({ recordEvent: (name, attrs, status) => { events.push({ name, attrs, status }); } }));
    const built = await state.buildSpawnConfig("a", promptConfig({ envVars: { LD_PRELOAD: "/tmp/x.so" } }));
    assert.equal(built.envVars?.LD_PRELOAD, "/tmp/x.so");
    assert.deepEqual(events, [{
      name: "daemon.agent.spawn.risky_variables",
      attrs: { agentId: "a", runtime: "codex", risky_variable_names: "LD_PRELOAD", invalid_variable_name_count: 0 },
      status: "ok",
    }]);
  });
});

test("the spec handbacks run on the bound clock, with the bound host's deadline and report", async () => {
  await withDataDir(async (dataDir) => {
    let now = 0;
    const state = new AgentSessionState({ dataDir, now: () => now });
    const reported: string[] = [];
    state.bindHost(host({ specHandbackDeadlineMs: 5, reportSpecHandbackDeadline: (agentId) => { reported.push(agentId); } }));
    state.specHandbacks.mark("a");
    now = 4;
    assert.equal(state.specHandbacks.awaitingStart("a"), "handback");
    state.specHandbacks.armDeadline("a");
    now = 10;
    for (let waited = 0; reported.length === 0 && waited < 2_000; waited += 5) {
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    assert.deepEqual(reported, ["a"]);
    assert.equal(state.specHandbacks.has("a"), false);
  });
});
