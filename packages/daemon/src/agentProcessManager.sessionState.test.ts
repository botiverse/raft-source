// The legacy host's side of the per-agent session state both agent hosts
// share (agentSessionState.ts): handed one (core.ts), it uses it and gives it
// its clock; on its own, it makes one under its data dir.
//
// RED proof: make the legacy host build its own state when handed one and the
// identity and shared-counter assertions fail; skip `useClock` and the
// timestamp assertion reads the state's own clock instead. Bind another
// server URL or count, or no handback deadline report, and the binding test
// fails.

import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type { AgentLifecycleRecords } from "./agentLifecycleRecord";
import { AgentProcessManager } from "./agentProcessManager";
import { AgentSessionState } from "./agentSessionState";
import { releaseAgentManagerForTests } from "./testing/agentManagerTeardown";
import { promptConfig } from "./testing/promptFixture";

async function withDataDir(fn: (dataDir: string) => Promise<void> | void): Promise<void> {
  const dataDir = await mkdtemp(path.join(os.tmpdir(), "slock-apm-session-state-"));
  try {
    await fn(dataDir);
  } finally {
    await rm(dataDir, { recursive: true, force: true });
  }
}

test("a legacy host handed the state uses it and gives it its clock", async () => {
  await withDataDir(async (dataDir) => {
    const state = new AgentSessionState({ dataDir, now: () => 1 });
    const manager = new AgentProcessManager(() => {}, "sk_machine_test", { dataDir, serverUrl: "https://daemon.example.com", sessionState: state });
    try {
      const internal = manager as unknown as {
        sessionState: AgentSessionState;
        readWallClock: () => number;
        lifecycleRecords: AgentLifecycleRecords;
        activitySink: { nextClientSeq(agentId: string): number };
      };
      assert.equal(internal.sessionState, state);
      assert.equal(internal.lifecycleRecords.exitStreaks, state.exitStreaks);
      assert.equal(internal.lifecycleRecords.stalledReplacementStreaks, state.stalledReplacementStreaks);
      assert.equal(state.nextClientSeq("a"), 1);
      assert.equal(internal.activitySink.nextClientSeq("a"), 2, "the legacy host draws from the shared counter");

      internal.readWallClock = () => 77_000;
      state.lastSessions.write("a", "claude", "s-1");
      assert.equal(state.lastSessions.read("a")?.updatedAtMs, 77_000, "the legacy host's clock");
    } finally {
      await releaseAgentManagerForTests(manager);
    }
  });
});

test("a legacy host constructed on its own makes its own state under its data dir", async () => {
  await withDataDir(async (dataDir) => {
    const manager = new AgentProcessManager(() => {}, "sk_machine_test", { dataDir, serverUrl: "https://daemon.example.com" });
    try {
      const own = (manager as unknown as { sessionState: AgentSessionState }).sessionState;
      assert.ok(own instanceof AgentSessionState);
      own.lastSessions.write("a", "claude", "s-1");
      assert.equal(new AgentSessionState({ dataDir }).lastSessions.read("a")?.sessionId, "s-1");
    } finally {
      await releaseAgentManagerForTests(manager);
    }
  });
});

test("a legacy host handed the state binds its server URL, its in-process count and its handback deadline report", async () => {
  await withDataDir(async (dataDir) => {
    const state = new AgentSessionState({ dataDir });
    const manager = new AgentProcessManager(() => {}, "sk_machine_test", { dataDir, serverUrl: "https://legacy.example.com", sessionState: state, specHandbackDeadlineMs: 5 });
    try {
      const built = await state.buildSpawnConfig("a", promptConfig({ serverUrl: "https://elsewhere.example.com", agentCredentialKey: "sk_agent_held" }));
      assert.equal(built.serverUrl, "https://legacy.example.com");
      assert.equal(built.agentCredentialKey, "sk_agent_held", "a held credential is kept (no mint)");

      assert.equal(state.inProcessAgentCount(), 0);
      const agents = (manager as unknown as { agents: Map<string, unknown> }).agents;
      agents.set("sdk-agent", { runtime: { descriptor: { transport: "sdk" } } });
      try {
        assert.equal(state.inProcessAgentCount(), 1, "the legacy host's count");
      } finally {
        agents.delete("sdk-agent");
      }

      const reported: string[] = [];
      (manager as unknown as { reportSpecHandbackDeadline: (agentId: string) => void }).reportSpecHandbackDeadline = (agentId) => { reported.push(agentId); };
      state.specHandbacks.mark("h");
      state.specHandbacks.armDeadline("h");
      for (let waited = 0; reported.length === 0 && waited < 2_000; waited += 5) {
        await new Promise((resolve) => setTimeout(resolve, 5));
      }
      assert.deepEqual(reported, ["h"], "the legacy host's deadline (5 ms) and report");
    } finally {
      await releaseAgentManagerForTests(manager);
    }
  });
});
