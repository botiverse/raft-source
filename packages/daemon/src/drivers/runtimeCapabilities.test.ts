import assert from "node:assert/strict";
import {
  getRuntimeDefaultCapabilityHost,
  getRuntimeRaftCapabilities,
  RUNTIME_DEFAULT_CAPABILITY_HOST,
  RUNTIME_RAFT_CAPABILITIES_BY_HOST,
  RUNTIMES,
  RUNTIMES_WITH_SUBAGENTS,
} from "@botiverse/raft-shared";
import type { RuntimeRaftCapabilities } from "@botiverse/raft-shared";
import type { OarLaunch } from "../agentHost/oarLaunch";
import { antigravityOarLaunch } from "../agentHost/oarAntigravityLaunch";
import { codexOarLaunch } from "../agentHost/oarCodexLaunch";
import { genericOarLaunch } from "../agentHost/oarGenericLaunch";
import { OAR_HOSTED_RUNTIMES, oarSessionCompactionReporting } from "../agentHost/oarAgentHost";
import { oarOnlyLaunch } from "../agentHost/oarOnlyLaunch";
import { oarInstalledSessionCapabilities } from "../oarLoader";
import { runtimeRouteCapabilities, SUBAGENTS_FROM_EVENTS } from "../runtimeCapabilityReport";
import type { Runtime } from "@botiverse/oar";
import { createMiniMaxCodeRuntime } from "@botiverse/oar/community/minimax-code";
import { bottegaRuntime } from "@botiverse/oar/runtimes/bottega";
import { devinRuntime } from "@botiverse/oar/runtimes/devin";
import { dshRuntime } from "@botiverse/oar/runtimes/dsh";
import { museRuntime } from "@botiverse/oar/runtimes/muse";
import { createPiRuntime } from "@botiverse/oar/runtimes/pi";
import { qoderRuntime } from "@botiverse/oar/runtimes/qoder";
import { qwenRuntime } from "@botiverse/oar/runtimes/qwen";
import { getDriver, isOarOnlyRuntimeId, registeredRuntimeIds, type OarOnlyRuntimeId } from "./index";
import type { SpawnContext } from "./types";

// The runtime pickers tell people what a runtime lacks in Raft from the shared
// catalog's RUNTIME_RAFT_CAPABILITIES (web runtimeCapabilityHint.ts). This
// keeps that catalog equal to what the daemon declares for the host each
// runtime runs on by default, so a driver change cannot leave the hint wrong.

/**
 * Runtimes whose default host is the OAR host rather than their legacy driver:
 * the OAR-only ones (including Codex after its legacy driver was retired), and
 * Antigravity (`agent_runtime_oar_antigravity` has been on for every server
 * since 2026-11-13).
 */
const OAR_DEFAULT_RUNTIME_IDS = new Set(["antigravity", "codex", "pi", "qwen", "qoder", "dsh", "bottega", "muse", "devin", "minimax-code"]);

const ctx = (runtime: string): SpawnContext => ({
  agentId: "agent-1",
  config: {
    name: "a", displayName: null, description: null, model: "default", runtime, reasoningEffort: null,
    envVars: null, sessionId: null, serverUrl: "http://localhost:3001", authToken: "",
  },
  standingPrompt: "standing instructions",
  prompt: "first input",
  workingDirectory: "/work/agent-1",
} as SpawnContext);

function defaultOarLaunch(runtimeId: string): OarLaunch {
  if (runtimeId === "antigravity") return antigravityOarLaunch(ctx(runtimeId), { command: "/bin/agy", env: {} }, {});
  if (runtimeId === "codex") {
    return codexOarLaunch(ctx(runtimeId), {
      command: "/bin/codex",
      args: ["app-server", "--listen", "stdio://"],
      appServerArgs: ["app-server", "--listen", "stdio://"],
      spawnEnv: {},
      appServerEnv: {},
      windowsShim: undefined,
      managedMcp: null,
    }, {});
  }
  if (runtimeId === "pi") {
    const piRuntime = createPiRuntime({ execution: "subprocess", command: "pi", projectTrusted: false, allowProjectPackageInstall: false });
    return genericOarLaunch("pi", piRuntime, { kind: "available", via: "executable", command: "/bin/pi", version: "1.6.1" }, ctx(runtimeId), {}, {});
  }
  if (isOarOnlyRuntimeId(runtimeId)) {
    const installation = { kind: "available", via: "executable", command: `/bin/${runtimeId}` } as const;
    // OAR's real capability answer decides busy delivery (oarOnlyLaunchPolicy).
    const caps = oarInstalledSessionCapabilities({ qwen: qwenRuntime, qoder: qoderRuntime, dsh: dshRuntime, bottega: bottegaRuntime, muse: museRuntime, devin: devinRuntime, "minimax-code": createMiniMaxCodeRuntime() }[runtimeId], installation);
    return oarOnlyLaunch(runtimeId, ctx(runtimeId), {}, installation, caps, {});
  }
  throw new Error(`No default OAR launch for ${runtimeId}`);
}

/** The 3 picker booleans of a capability record (no `internal`). */
function pickers(record: RuntimeRaftCapabilities | undefined): RuntimeRaftCapabilities | undefined {
  if (!record) return undefined;
  return { midTurnSteering: record.midTurnSteering, subagents: record.subagents, compactionReported: record.compactionReported };
}

/** What the daemon declares for a runtime on its default host (`runtimeCapabilityReport.ts`). */
function declaredCapabilities(runtimeId: string): RuntimeRaftCapabilities {
  return pickers(runtimeRouteCapabilities(runtimeId, getRuntimeDefaultCapabilityHost(runtimeId)))!;
}

test("every runtime the daemon runs, and every runtime in the shared catalog, has Raft capabilities", () => {
  for (const runtimeId of registeredRuntimeIds()) {
    assert.ok(getRuntimeRaftCapabilities(runtimeId), runtimeId);
  }
  for (const runtime of RUNTIMES) {
    assert.ok(getRuntimeRaftCapabilities(runtime.id), runtime.id);
  }
});

test("the shared catalog's Raft capabilities are what the daemon declares for each runtime's default host", () => {
  for (const runtimeId of registeredRuntimeIds()) {
    assert.deepEqual(getRuntimeRaftCapabilities(runtimeId), declaredCapabilities(runtimeId), runtimeId);
  }
});

test("the reported record for each runtime's default host route equals the shared table's (ignoring internal)", () => {
  for (const runtimeId of registeredRuntimeIds()) {
    const route = RUNTIME_DEFAULT_CAPABILITY_HOST[runtimeId];
    assert.ok(route, `${runtimeId} has a default host route`);
    assert.deepEqual(
      pickers(runtimeRouteCapabilities(runtimeId, route)),
      pickers(RUNTIME_RAFT_CAPABILITIES_BY_HOST[runtimeId]?.[route]),
      `${runtimeId} on ${route}`,
    );
  }
});

test("mid-turn steering on a default OAR host is what that OAR launch delivers while busy", () => {
  // The report takes OAR's steering from the shared table (a ready's detection
  // carries no installation for OAR's per-installation answer); this keeps the
  // table equal to the launches.
  for (const runtimeId of OAR_DEFAULT_RUNTIME_IDS) {
    assert.equal(RUNTIME_RAFT_CAPABILITIES_BY_HOST[runtimeId]?.oar?.midTurnSteering, defaultOarLaunch(runtimeId).busyDelivery === "now", runtimeId);
  }
});

test("every runtime the OAR host runs has an OAR record in the shared table", () => {
  for (const runtimeId of OAR_HOSTED_RUNTIMES) assert.ok(RUNTIME_RAFT_CAPABILITIES_BY_HOST[runtimeId]?.oar, runtimeId);
});

test("the runtimes whose default host is OAR are hosted there, and the sub-agent sources are real", () => {
  for (const runtimeId of OAR_DEFAULT_RUNTIME_IDS) assert.ok(OAR_HOSTED_RUNTIMES.has(runtimeId), runtimeId);
  assert.deepEqual(
    [...OAR_DEFAULT_RUNTIME_IDS].sort(),
    Object.entries(RUNTIME_DEFAULT_CAPABILITY_HOST).filter(([, route]) => route === "oar").map(([id]) => id).sort(),
  );
  // An OAR-only runtime has no other host: missing here, it would be checked against its placeholder driver.
  for (const { id } of RUNTIMES) if (isOarOnlyRuntimeId(id)) assert.ok(OAR_DEFAULT_RUNTIME_IDS.has(id), `${id} is OAR-only`);
  for (const runtimeId of SUBAGENTS_FROM_EVENTS.legacy) assert.ok(!getDriver(runtimeId).oarOnly, `${runtimeId} has a legacy driver`);
  for (const runtimeId of SUBAGENTS_FROM_EVENTS.oar) assert.ok(OAR_HOSTED_RUNTIMES.has(runtimeId), `${runtimeId} runs on the OAR host`);
  // Activity's Sub-agents view reads the same flag.
  assert.deepEqual(
    [...RUNTIMES_WITH_SUBAGENTS].sort(),
    registeredRuntimeIds().filter((runtimeId) => declaredCapabilities(runtimeId).subagents).sort(),
  );
});

test("OAR-only runtimes' compactionReported stays in lockstep with OAR installedSessionCapabilities().compactionEvents", () => {
  const runtimes: Record<OarOnlyRuntimeId, Runtime> = { qwen: qwenRuntime, qoder: qoderRuntime, dsh: dshRuntime, bottega: bottegaRuntime, muse: museRuntime, devin: devinRuntime, "minimax-code": createMiniMaxCodeRuntime() };
  for (const [runtimeId, runtime] of Object.entries(runtimes)) {
    const caps = oarInstalledSessionCapabilities(runtime, { kind: "available", via: "executable", command: `/bin/${runtimeId}` });
    const oarCompaction = oarSessionCompactionReporting(caps, "unreported");
    assert.equal(getDriver(runtimeId).session.compaction, oarCompaction, `${runtimeId} driver.session.compaction matches OAR`);
    assert.equal(getRuntimeRaftCapabilities(runtimeId)?.compactionReported, oarCompaction === "reported", `${runtimeId} catalog compactionReported matches OAR`);
  }
});
