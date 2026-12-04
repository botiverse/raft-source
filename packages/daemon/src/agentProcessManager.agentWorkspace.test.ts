// The legacy host's side of the agent workspaces every agent host shares
// (agentWorkspaceService.ts): handed one (core.ts), it binds what it holds of
// each agent and its trace to it; on its own, it makes one on its data
// directory.
//
// RED proof: make the legacy host build its own service when handed one and
// the identity assertion fails; skip `bindHost` and the workspace of the
// agent it holds a session of is deleted, and the refused reset reaches no
// trace; read no config from it and the skills request runs as `claude`
// without the agent's env.

import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, stat } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { AgentProcessManager } from "./agentProcessManager";
import { AgentSessionState } from "./agentSessionState";
import { AgentWorkspaceService } from "./agentWorkspaceService";
import type { OarSkillCatalog, OarSkillsRequest } from "./runtimeSkills/oarSkills";
import { releaseAgentManagerForTests } from "./testing/agentManagerTeardown";

const AGENT = "7c2d3e4f-5a6b-4c7d-8e9f-0a1b2c3d4e5f";

async function withDataDir(fn: (dataDir: string) => Promise<void> | void): Promise<void> {
  const dataDir = await mkdtemp(path.join(os.tmpdir(), "slock-apm-agent-workspace-"));
  try {
    await fn(dataDir);
  } finally {
    await rm(dataDir, { recursive: true, force: true });
  }
}

type Internal = {
  agentWorkspaceService: AgentWorkspaceService;
  recordDaemonEvent: (name: string, attrs?: Record<string, unknown>, status?: string) => void;
};

test("a legacy host handed the service binds the agents it holds and its trace to it", async () => {
  await withDataDir(async (dataDir) => {
    const sessionState = new AgentSessionState({ dataDir });
    const service = new AgentWorkspaceService({ dataDir, slockHome: dataDir, connectedServerId: () => null, oarSkills: null, sessionState });
    const manager = new AgentProcessManager(() => {}, "sk_machine_test", {
      dataDir,
      serverUrl: "https://daemon.example.com",
      sessionState,
      agentWorkspaceService: service,
    });
    try {
      const internal = manager as unknown as Internal;
      assert.equal(internal.agentWorkspaceService, service);
      const events: string[] = [];
      internal.recordDaemonEvent = (name) => { events.push(name); };

      // RFC 060: a session of the OAR host this host holds keeps its workspace.
      await mkdir(path.join(dataDir, AGENT), { recursive: true });
      manager.setHostedSessions({ get: (agentId: string) => (agentId === AGENT ? {} : null), agentIds: () => [AGENT] } as never);
      assert.equal(await service.deleteWorkspaceDirectory(AGENT), false);
      await stat(path.join(dataDir, AGENT));
      manager.setHostedSessions(null);
      assert.equal(await service.deleteWorkspaceDirectory(AGENT), true);

      assert.equal(await service.resetWorkspace("not-an-agent"), false);
      assert.deepEqual(events, ["daemon.agent.workspace_reset.refused"], "reported through the host's trace");
    } finally {
      await releaseAgentManagerForTests(manager);
    }
  });
});

test("a legacy host constructed on its own makes its own service on its data directory", async () => {
  await withDataDir(async (dataDir) => {
    const manager = new AgentProcessManager(() => {}, "sk_machine_test", { dataDir, serverUrl: "https://daemon.example.com" });
    try {
      const service = (manager as unknown as Internal).agentWorkspaceService;
      assert.ok(service instanceof AgentWorkspaceService);
      await mkdir(path.join(dataDir, AGENT), { recursive: true });
      assert.deepEqual((await service.scanAllWorkspaces()).map((dir) => dir.directoryName), [AGENT]);
    } finally {
      await releaseAgentManagerForTests(manager);
    }
  });
});

test("a legacy host gives its own service the config it holds: skills are asked for its runtime and env", async () => {
  await withDataDir(async (dataDir) => {
    const requests: OarSkillsRequest[] = [];
    const oarSkills = {
      list: async (request: OarSkillsRequest) => {
        requests.push(request);
        return { kind: "ok", lists: { global: [], workspace: [] } };
      },
    } as unknown as OarSkillCatalog;
    const manager = new AgentProcessManager(() => {}, "sk_machine_test", { dataDir, serverUrl: "https://daemon.example.com", oarSkills });
    try {
      (manager as unknown as { lifecycleRecords: { setRestartSnapshot(agentId: string, snapshot: unknown): boolean } }).lifecycleRecords
        .setRestartSnapshot(AGENT, { config: { name: "a", displayName: "A", runtime: "codex", model: "gpt-5", envVars: { RAFT_SKILLS_TEST: "1" } }, sessionId: null });
      await (manager as unknown as Internal).agentWorkspaceService.listSkills(AGENT);
      assert.equal(requests[0]?.runtime, "codex", "the restart snapshot's runtime");
      assert.equal(requests[0]?.env?.RAFT_SKILLS_TEST, "1", "and its env");
      assert.equal(requests[0]?.workspaceDir, path.join(dataDir, AGENT));
    } finally {
      await releaseAgentManagerForTests(manager);
    }
  });
});
