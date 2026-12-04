// The legacy host's side of the runtime profile every agent host shares
// (agentRuntimeProfileService.ts): handed one (core.ts), it binds the
// sessions it holds, its runtime session home, its server connection and its
// tracer; on its own, it makes one.
//
// RED proof: make the legacy host build its own service when handed one and
// the identity assertion fails; skip `bindHost` and the report refuses and the
// pushes never reach the server; report the running process's config without
// what it started on and the running assertions fail (its observed runtime
// home and instance only feed the session ref, covered by the session-ref
// tests, since this fixture has no session id); change the running / snapshot / hosted order and
// the precedence assertions fail; read the tracer once at bind time and the
// setTracer assertion fails.

import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { noopTracer, type MachineToServerMessage, type Tracer } from "@botiverse/raft-shared";
import { AgentProcessManager } from "./agentProcessManager";
import { AgentRuntimeProfileService } from "./agentRuntimeProfileService";
import { releaseAgentManagerForTests } from "./testing/agentManagerTeardown";

const AGENT = "7c2d3e4f-5a6b-4c7d-8e9f-0a1b2c3d4e5f";
const IDLE_AGENT = "6b1c2d3e-4f5a-4b6c-7d8e-9f0a1b2c3d4e";
const OAR_AGENT = "8d3e4f5a-6b7c-4d8e-9f0a-1b2c3d4e5f6a";

async function withDataDir(fn: (dataDir: string) => Promise<void> | void): Promise<void> {
  const dataDir = await mkdtemp(path.join(os.tmpdir(), "slock-apm-runtime-profile-"));
  try {
    await fn(dataDir);
  } finally {
    await rm(dataDir, { recursive: true, force: true });
  }
}

type Internal = {
  agentRuntimeProfileService: AgentRuntimeProfileService;
  agents: Map<string, unknown>;
  lifecycleRecords: { setRestartSnapshot(agentId: string, snapshot: unknown): boolean };
};

type ProfileFrame = Extract<MachineToServerMessage, { type: "agent:runtime_profile" }>;

test("a legacy host handed the service binds its sessions (running, then restart snapshot, then the OAR host's), its server connection and its tracer", async () => {
  await withDataDir(async (dataDir) => {
    const sent: MachineToServerMessage[] = [];
    const service = new AgentRuntimeProfileService({ dataDir, slockHome: dataDir });
    const manager = new AgentProcessManager((msg) => { sent.push(msg); }, "sk_machine_test", {
      dataDir,
      slockHome: dataDir,
      serverUrl: "https://daemon.example.com",
      agentRuntimeProfileService: service,
    });
    try {
      const internal = manager as unknown as Internal;
      assert.equal(internal.agentRuntimeProfileService, service);

      // RFC 060: a session of the OAR host it holds, for all three agents (the lowest precedence).
      manager.setHostedSessions({
        get: () => ({ config: { name: "o", runtime: "claude", model: "opus" }, sessionId: null, launchId: "launch-oar", processInstanceId: "pi-oar" }),
        agentIds: () => [OAR_AGENT],
      } as never);
      // Restart snapshots for the running agent and the idle one.
      internal.lifecycleRecords.setRestartSnapshot(AGENT, { config: { name: "a", runtime: "claude", model: "snap" }, sessionId: null, launchId: "launch-snap" });
      internal.lifecycleRecords.setRestartSnapshot(IDLE_AGENT, { config: { name: "i", runtime: "codex", model: "gpt-5" }, sessionId: null, launchId: "launch-idle" });
      // A running process, started on another model than its config now names (a rebind not yet applied).
      internal.agents.set(AGENT, {
        config: { name: "a", runtime: "claude", model: "asked", reasoningEffort: "low" },
        startedSpec: { reported: { model: "running" } },
        sessionId: null,
        runtime: { currentRuntimeHomeDir: path.join(dataDir, "runtime-home") },
        launchId: "launch-running",
        processInstanceId: "pi-running",
      });
      try {
        const running = service.report(AGENT)!;
        assert.equal(running.launchId, "launch-running");
        assert.equal(running.facts.model, "running", "what is running, not what a rebind asked for");
        assert.equal(running.facts.reasoningEffort, "low");
        assert.equal((running.facts.workspacePathRef as { path?: string } | undefined)?.path, path.join(dataDir, AGENT));
        const idle = service.report(IDLE_AGENT)!;
        assert.deepEqual([idle.launchId, idle.facts.runtime, idle.facts.model], ["launch-idle", "codex", "gpt-5"]);
        const oar = service.report(OAR_AGENT)!;
        assert.deepEqual([oar.launchId, oar.facts.model], ["launch-oar", "opus"]);

        // A push goes out on the legacy host's server connection, through its current tracer.
        const spans: string[] = [];
        manager.setTracer({
          ...noopTracer,
          startSpan: (...args: Parameters<Tracer["startSpan"]>) => {
            spans.push(args[0]);
            return noopTracer.startSpan(...args);
          },
        } as Tracer);
        service.send(AGENT, "turn_end");
        service.sendHosted(OAR_AGENT, { config: { name: "o", runtime: "claude", model: "opus" } as never, sessionId: null, launchId: "launch-oar", processInstanceId: "pi-oar" }, "session_init");
        const frames = sent.filter((msg): msg is ProfileFrame => msg.type === "agent:runtime_profile");
        assert.deepEqual(frames.map((f) => [f.agentId, f.launchId, f.facts.model, f.source]), [
          [AGENT, "launch-running", "running", "turn_end"],
          [OAR_AGENT, "launch-oar", "opus", "session_init"],
        ]);
        assert.deepEqual(spans, ["daemon.runtime_profile.report.sent", "daemon.runtime_profile.report.sent"]);
      } finally {
        internal.agents.delete(AGENT);
      }
      // Stopped: its restart snapshot is reported.
      assert.equal(service.report(AGENT)!.facts.model, "snap");
    } finally {
      await releaseAgentManagerForTests(manager);
    }
  });
});

test("a legacy host constructed on its own makes its own service, bound to it", async () => {
  await withDataDir(async (dataDir) => {
    const manager = new AgentProcessManager(() => {}, "sk_machine_test", { dataDir, serverUrl: "https://daemon.example.com" });
    try {
      const service = (manager as unknown as Internal).agentRuntimeProfileService;
      assert.ok(service instanceof AgentRuntimeProfileService);
      assert.equal(service.report(AGENT), null);
    } finally {
      await releaseAgentManagerForTests(manager);
    }
  });
});
