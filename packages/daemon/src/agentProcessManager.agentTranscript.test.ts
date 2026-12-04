// The legacy host's side of the reads of an agent's session every agent host
// shares (agentTranscriptService.ts): handed one (core.ts), it binds the
// sessions it holds, its settings and its context view to it; on its own, it
// makes one.
//
// RED proof: make the legacy host build its own service when handed one and
// the identity assertion fails; skip `bindHost` and every read refuses; bind
// no hosted sessions, restart snapshots, machine directory, runtime session
// home, upload target (or a tracer set later) or context view, or drop a
// running process's runtime home, launch or process instance, and the
// matching assertion fails.

import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { noopTracer } from "@botiverse/raft-shared";
import { AgentProcessManager } from "./agentProcessManager";
import { AgentTranscriptService, type AgentTranscriptHost } from "./agentTranscriptService";
import { releaseAgentManagerForTests } from "./testing/agentManagerTeardown";
import { feedbackUploadsOf } from "./testing/feedbackUploadService";

const AGENT = "7c2d3e4f-5a6b-4c7d-8e9f-0a1b2c3d4e5f";
const OAR_AGENT = "8d3e4f5a-6b7c-4d8e-9f0a-1b2c3d4e5f6a";

async function withDataDir(fn: (dataDir: string) => Promise<void> | void): Promise<void> {
  const dataDir = await mkdtemp(path.join(os.tmpdir(), "slock-apm-agent-transcript-"));
  try {
    await fn(dataDir);
  } finally {
    await rm(dataDir, { recursive: true, force: true });
  }
}

type Internal = {
  agentTranscriptService: AgentTranscriptService;
  agents: Map<string, unknown>;
  contextView: { handleRequest: (frame: unknown) => Promise<void> };
  lifecycleRecords: { setRestartSnapshot(agentId: string, snapshot: unknown): boolean };
};

const hostOf = (service: AgentTranscriptService) => (service as unknown as { host: AgentTranscriptHost | null }).host;

test("a legacy host handed the service binds its sessions, the OAR host's it holds, its settings and its context view", async () => {
  await withDataDir(async (dataDir) => {
    const service = new AgentTranscriptService({ dataDir, slockHome: dataDir });
    const fetchImpl = async () => new Response(null, { status: 204 });
    const manager = new AgentProcessManager(() => {}, "sk_machine_test", {
      dataDir,
      serverUrl: "https://daemon.example.com",
      workerUrl: "https://worker.example.com",
      fetchImpl,
      runtimeSessionHomeDir: path.join(dataDir, "home"),
      agentTranscriptService: service,
    });
    try {
      const internal = manager as unknown as Internal;
      assert.equal(internal.agentTranscriptService, service);
      const host = hostOf(service);
      assert.ok(host, "bound");

      // Its restart snapshot.
      internal.lifecycleRecords.setRestartSnapshot(AGENT, { config: { name: "a", runtime: "codex", model: "gpt-5" }, sessionId: "legacy-session" });
      assert.deepEqual(host.heldSession(AGENT), {
        config: { name: "a", runtime: "codex", model: "gpt-5" },
        sessionId: "legacy-session",
        runtimeHomeDir: null,
        launchId: null,
        processInstanceId: null,
      });
      // RFC 060: a session of the OAR host it holds.
      manager.setHostedSessions({
        get: (agentId: string) => (agentId === OAR_AGENT ? { config: { runtime: "claude" }, sessionId: "oar-session", launchId: "launch-1", processInstanceId: "pi-1" } : null),
        agentIds: () => [OAR_AGENT],
      } as never);
      const oar = host.heldSession(OAR_AGENT);
      assert.equal(oar?.sessionId, "oar-session");
      assert.equal(oar?.config?.runtime, "claude");
      assert.equal(oar?.launchId, null, "only a running process of this host names its launch");
      assert.equal(host.heldSession("nobody"), null);
      // A running process: its own runtime home, launch and process instance, ahead of its restart snapshot.
      internal.agents.set(AGENT, {
        config: { name: "a", runtime: "claude", model: "sonnet" },
        sessionId: "running-session",
        runtime: { currentRuntimeHomeDir: path.join(dataDir, "runtime-home") },
        launchId: "launch-running",
        processInstanceId: "pi-running",
      });
      try {
        assert.deepEqual(host.heldSession(AGENT), {
          config: { name: "a", runtime: "claude", model: "sonnet" },
          sessionId: "running-session",
          runtimeHomeDir: path.join(dataDir, "runtime-home"),
          launchId: "launch-running",
          processInstanceId: "pi-running",
        });
      } finally {
        internal.agents.delete(AGENT);
      }
      assert.equal((await service.getSessionTranscript(OAR_AGENT)).sessionId, "oar-session", "read through the service");

      assert.equal(host.runtimeSessionHomeDir(), path.join(dataDir, "home"));
      assert.equal(host.machineDir(), null);
      manager.setMachineDir(path.join(dataDir, "machine"));
      assert.equal(host.machineDir(), path.join(dataDir, "machine"));
      const target = host.uploadTarget();
      assert.equal(target.workerUrl, "https://worker.example.com");
      assert.equal(target.fetchImpl, fetchImpl);
      assert.deepEqual(target, feedbackUploadsOf(manager).target());
      // A tracer set later is the one the reads report to (read per request, not at bindHost).
      const tracer = { ...noopTracer };
      manager.setTracer(tracer);
      assert.equal(host.uploadTarget().tracer, tracer);

      const frames: unknown[] = [];
      internal.contextView.handleRequest = async (frame) => { frames.push(frame); };
      await service.handleAgentContextViewRequest({ type: "agent:context_view_request", agentId: AGENT });
      assert.deepEqual(frames, [{ type: "agent:context_view_request", agentId: AGENT }]);
    } finally {
      await releaseAgentManagerForTests(manager);
    }
  });
});

test("a legacy host constructed on its own makes its own service, bound to it", async () => {
  await withDataDir(async (dataDir) => {
    const manager = new AgentProcessManager(() => {}, "sk_machine_test", { dataDir, serverUrl: "https://daemon.example.com" });
    try {
      const service = (manager as unknown as Internal).agentTranscriptService;
      assert.ok(service instanceof AgentTranscriptService);
      assert.equal((await service.getSessionTranscript(AGENT)).reasonCode, "no_config_in_memory");
    } finally {
      await releaseAgentManagerForTests(manager);
    }
  });
});
