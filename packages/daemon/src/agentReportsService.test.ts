// The reports about the agents every agent host shares (agentReportsService.ts):
// idle sessions, runtime profiles, the limits re-send and live CLI versions.
// The host is faked: the legacy host's wiring is
// agentProcessManager.agentReports.test.ts, core's (both hosts) core.test.ts.
//
// RED proof: answer an unbound idle-session or runtime-profile read with []
// and the refusal assertions fail; list a running agent's snapshot as idle,
// report an agent twice or change the running / snapshot / hosted order and
// the profile assertions fail; count a per-turn process or a process with no
// version, or drop a limits report's current launch, and the matching
// assertion fails.

import assert from "node:assert/strict";
import { AgentReportsService, type AgentReportsHost, type AgentRuntimeProfileWireReport, type HeldModelLimitsReport, type ReportedAgentProcess } from "./agentReportsService";

function process(agentId: string, overrides: Partial<ReportedAgentProcess> = {}): ReportedAgentProcess {
  return { agentId, runtime: "claude", perTurn: false, cliVersion: null, launchId: null, modelLimitsReport: undefined, ...overrides };
}

function report(agentId: string, launchId: string | null): AgentRuntimeProfileWireReport {
  return { agentId, launchId, facts: {} } as unknown as AgentRuntimeProfileWireReport;
}

function host(overrides: Partial<AgentReportsHost> = {}): AgentReportsHost {
  return {
    processes: () => [],
    isRunning: () => false,
    restartSnapshots: () => [],
    hostedAgentIds: () => [],
    runtimeProfileReport: () => null,
    ...overrides,
  };
}

test("unbound, the idle sessions and runtime profiles refuse; the limits re-send and CLI versions answer none", () => {
  const service = new AgentReportsService();
  assert.throws(() => service.getIdleAgentSessionIds(), /no agent host bound/);
  assert.throws(() => service.getAgentRuntimeProfileReports(), /no agent host bound/);
  assert.deepEqual(service.getModelLimitsReports(), []);
  assert.deepEqual(service.liveRuntimeCliVersions(), []);
});

test("idle sessions: restart snapshots with a session, of agents with no running process, in snapshot order", () => {
  const service = new AgentReportsService();
  service.bindHost(host({
    restartSnapshots: () => [
      ["b", { sessionId: "s-b", launchId: "l-b" }],
      ["running", { sessionId: "s-r", launchId: null }],
      ["no-session", { sessionId: null, launchId: "l-n" }],
      ["a", { sessionId: "s-a", launchId: null }],
    ],
    isRunning: (agentId) => agentId === "running",
  }));
  assert.deepEqual(service.getIdleAgentSessionIds(), [
    { agentId: "b", sessionId: "s-b", launchId: "l-b" },
    { agentId: "a", sessionId: "s-a", launchId: null },
  ]);
});

test("runtime profiles: running processes, then restart snapshots, then the other host's sessions, each agent once", () => {
  const service = new AgentReportsService();
  const asked: string[] = [];
  service.bindHost(host({
    processes: () => [process("run-1"), process("run-2")],
    restartSnapshots: () => [["run-1", { sessionId: "s", launchId: null }], ["idle-1", { sessionId: null, launchId: null }]],
    hostedAgentIds: () => ["idle-1", "oar-1", "gone"],
    runtimeProfileReport: (agentId) => {
      asked.push(agentId);
      return agentId === "gone" ? null : report(agentId, `launch-${agentId}`);
    },
  }));
  assert.deepEqual(service.getAgentRuntimeProfileReports().map((r) => r.agentId), ["run-1", "run-2", "idle-1", "oar-1"]);
  assert.deepEqual(asked, ["run-1", "run-2", "idle-1", "oar-1", "gone"]);
});

test("limits re-send: each running process's kept report, with the launch it carries now", () => {
  const kept = (agentId: string): HeldModelLimitsReport => ({ type: "agent:model_limits", v: 1, agentId, seq: 3 } as unknown as HeldModelLimitsReport);
  const service = new AgentReportsService();
  service.bindHost(host({
    processes: () => [
      process("a", { modelLimitsReport: kept("a"), launchId: "launch-now" }),
      process("b"),
      process("c", { modelLimitsReport: kept("c"), launchId: null }),
    ],
  }));
  assert.deepEqual(service.getModelLimitsReports(), [
    { ...kept("a"), launchId: "launch-now" },
    kept("c"),
  ]);
});

test("live CLI versions: long-lived processes with a known version (no runtime: claude)", () => {
  const service = new AgentReportsService();
  service.bindHost(host({
    processes: () => [
      process("a", { cliVersion: "2.1.100" }),
      process("per-turn", { runtime: "cursor", perTurn: true, cliVersion: "2026.01.01" }),
      process("unknown", { cliVersion: null }),
      process("b", { runtime: undefined, cliVersion: "2.1.90" }),
      process("c", { runtime: "codex", cliVersion: "0.50.0" }),
    ],
  }));
  assert.deepEqual(service.liveRuntimeCliVersions(), [
    { runtime: "claude", version: "2.1.100" },
    { runtime: "claude", version: "2.1.90" },
    { runtime: "codex", version: "0.50.0" },
  ]);
});
