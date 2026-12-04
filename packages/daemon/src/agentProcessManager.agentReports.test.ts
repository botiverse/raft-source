// The legacy host's side of the reports about the agents every agent host
// shares (agentReportsService.ts): handed one (core.ts), it binds its
// processes, restart snapshots and the OAR host's sessions it holds; on its
// own, it makes one.
//
// RED proof: make the legacy host build its own service when handed one and
// the identity assertion fails; skip `bindHost` and the reads refuse; bind no
// hosted sessions and the OAR host's agent is missing from the runtime
// profiles; read a process's CLI version, per-turn kind, launch or limits
// report from anywhere else and the matching assertion fails.

import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { AgentProcessManager } from "./agentProcessManager";
import { AgentReportsService } from "./agentReportsService";
import { releaseAgentManagerForTests } from "./testing/agentManagerTeardown";
import { runtimeProfilesOf } from "./testing/agentRuntimeProfileService";

const AGENT = "7c2d3e4f-5a6b-4c7d-8e9f-0a1b2c3d4e5f";
const IDLE_AGENT = "6b1c2d3e-4f5a-4b6c-7d8e-9f0a1b2c3d4e";
const OAR_AGENT = "8d3e4f5a-6b7c-4d8e-9f0a-1b2c3d4e5f6a";

async function withDataDir(fn: (dataDir: string) => Promise<void> | void): Promise<void> {
  const dataDir = await mkdtemp(path.join(os.tmpdir(), "slock-apm-agent-reports-"));
  try {
    await fn(dataDir);
  } finally {
    await rm(dataDir, { recursive: true, force: true });
  }
}

type Internal = {
  agentReportsService: AgentReportsService;
  agents: Map<string, unknown>;
  lifecycleRecords: { setRestartSnapshot(agentId: string, snapshot: unknown): boolean };
};

test("a legacy host handed the service binds its processes, restart snapshots and the OAR host's sessions it holds", async () => {
  await withDataDir(async (dataDir) => {
    const service = new AgentReportsService();
    const manager = new AgentProcessManager(() => {}, "sk_machine_test", {
      dataDir,
      serverUrl: "https://daemon.example.com",
      agentReportsService: service,
    });
    try {
      const internal = manager as unknown as Internal;
      assert.equal(internal.agentReportsService, service);

      // Its restart snapshots: one of a running agent (not idle), one idle.
      internal.lifecycleRecords.setRestartSnapshot(AGENT, { config: { name: "a", runtime: "claude", model: "sonnet" }, sessionId: "snap-session", launchId: "launch-snap" });
      internal.lifecycleRecords.setRestartSnapshot(IDLE_AGENT, { config: { name: "i", runtime: "codex", model: "gpt-5" }, sessionId: "idle-session", launchId: "launch-idle" });
      // RFC 060: a session of the OAR host it holds.
      manager.setHostedSessions({
        get: (agentId: string) => (agentId === OAR_AGENT
          ? { config: { name: "o", runtime: "claude", model: "opus" }, sessionId: "oar-session", launchId: "launch-oar", processInstanceId: "pi-oar" }
          : null),
        agentIds: () => [OAR_AGENT],
      } as never);
      // A running process.
      internal.agents.set(AGENT, {
        config: { name: "a", runtime: "claude", model: "sonnet" },
        startedSpec: { reported: {} },
        sessionId: "running-session",
        runtime: { currentRuntimeHomeDir: path.join(dataDir, "runtime-home") },
        driver: { lifecycle: { kind: "persistent" }, launchedCliVersion: "2.1.90" },
        runtimeCliVersion: "2.1.100",
        launchId: "launch-running",
        processInstanceId: "pi-running",
        modelLimitsReport: { type: "agent:model_limits", v: 1, agentId: AGENT, seq: 7 },
      });
      try {
        assert.deepEqual(service.getIdleAgentSessionIds(), [{ agentId: IDLE_AGENT, sessionId: "idle-session", launchId: "launch-idle" }]);
        const profiles = service.getAgentRuntimeProfileReports();
        assert.deepEqual(profiles.map((r) => [r.agentId, r.launchId, r.facts.model]), [
          [AGENT, "launch-running", "sonnet"],
          [IDLE_AGENT, "launch-idle", "gpt-5"],
          [OAR_AGENT, "launch-oar", "opus"],
        ], "the legacy host's own agents, then the OAR host's session it holds");
        assert.deepEqual(profiles, [AGENT, IDLE_AGENT, OAR_AGENT].map((agentId) => runtimeProfilesOf(manager).report(agentId)));
        assert.deepEqual(service.getModelLimitsReports(), [{ type: "agent:model_limits", v: 1, agentId: AGENT, seq: 7, launchId: "launch-running" }]);
        assert.deepEqual(service.liveRuntimeCliVersions(), [{ runtime: "claude", version: "2.1.100" }], "the version latched at its first turn");
        (internal.agents.get(AGENT) as { runtimeCliVersion: string | null }).runtimeCliVersion = null;
        assert.deepEqual(service.liveRuntimeCliVersions(), [{ runtime: "claude", version: "2.1.90" }], "else its driver's launch");
        (internal.agents.get(AGENT) as { driver: { lifecycle: { kind: string } } }).driver.lifecycle.kind = "per_turn";
        assert.deepEqual(service.liveRuntimeCliVersions(), [], "a per-turn process has no live session");
      } finally {
        internal.agents.delete(AGENT);
      }
      // Stopped: its snapshot is idle again.
      assert.deepEqual(service.getIdleAgentSessionIds().map((s) => s.agentId), [AGENT, IDLE_AGENT]);
      assert.deepEqual(service.getModelLimitsReports(), []);
    } finally {
      await releaseAgentManagerForTests(manager);
    }
  });
});

test("a legacy host constructed on its own makes its own service, bound to it", async () => {
  await withDataDir(async (dataDir) => {
    const manager = new AgentProcessManager(() => {}, "sk_machine_test", { dataDir, serverUrl: "https://daemon.example.com" });
    try {
      const service = (manager as unknown as Internal).agentReportsService;
      assert.ok(service instanceof AgentReportsService);
      assert.deepEqual(service.getIdleAgentSessionIds(), []);
      assert.deepEqual(service.getAgentRuntimeProfileReports(), []);
    } finally {
      await releaseAgentManagerForTests(manager);
    }
  });
});
