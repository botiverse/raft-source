import assert from "node:assert/strict";
import { test } from "vitest";
import { STATIC_RUNTIME_MODEL_SOURCE_IDS, type RuntimeModelSourceOutcome } from "@botiverse/raft-shared";

import { createBoundedRuntimeFormProbe } from "./boundedRuntimeFormProbe";
import { ComputerProbeCacheService, createLocalComputerProbeCacheBackend } from "./computerProbeCacheService";
import { serverWideRuntimeChoices } from "./createAgentChoices";
import { DEFAULT_RUNTIME_ADMISSION_POLICY, newAgentAdmittedRuntimeIds } from "./runtimeAdmissionService";

const CACHED: RuntimeModelSourceOutcome = { kind: "live", value: { models: [{ id: "cached-model", label: "Cached" }] } };

function probeWith(cacheOnly: boolean) {
  const probes = new ComputerProbeCacheService(createLocalComputerProbeCacheBackend(Date.now, new Map()), { waitMs: 20 });
  const calls = { route: 0, detect: 0 };
  const probe = createBoundedRuntimeFormProbe({
    machine: { daemonVersion: "1.0.0", computerVersion: null },
    probes,
    orchestrator: {
      detectMachineRuntimeModels: async () => { calls.detect += 1; return CACHED; },
      detectMachineRuntimeModelsWithAuthority: async () => { throw new Error("not used here"); },
    },
    route: async () => { calls.route += 1; return "confirmed_local"; },
    cacheOnly,
  });
  return { probes, probe, calls };
}

test("cacheOnly: the Computer is never routed to or asked; the answer is the shared cache, or unavailable when nothing is cached", async () => {
  const { probes, probe, calls } = probeWith(true);
  assert.equal(await probe.routeToComputer(), "confirmed_local");
  await assert.rejects(probe.probe.detectMachineRuntimeModels("m-1", "codex"), /did not answer the model probe/);
  assert.deepEqual(probe.freshness(), { state: "unavailable" });

  await probes.probeModels("m-1", "codex", async () => CACHED);
  assert.deepEqual(await probe.probe.detectMachineRuntimeModels("m-1", "codex"), CACHED);
  assert.equal(probe.freshness()?.state, "stale");
  assert.deepEqual(calls, { route: 0, detect: 0 });
  assert.equal(probe.replayFailure(), null, "not a failed replay");
});

test("without cacheOnly the same probe routes and asks the Computer (the dialog's behaviour)", async () => {
  const { probe, calls } = probeWith(false);
  assert.equal(await probe.routeToComputer(), "confirmed_local");
  assert.deepEqual(await probe.probe.detectMachineRuntimeModels("m-1", "codex"), CACHED);
  assert.deepEqual(calls, { route: 1, detect: 1 });
  assert.deepEqual(probe.freshness(), { state: "ok" });
});

test("member tier: the admitted runtimes, a compiled model list only for a static source, the same answer every time", () => {
  const first = serverWideRuntimeChoices(DEFAULT_RUNTIME_ADMISSION_POLICY);
  assert.deepEqual(first.map((runtime) => runtime.id), newAgentAdmittedRuntimeIds(DEFAULT_RUNTIME_ADMISSION_POLICY));
  assert.equal(JSON.stringify(serverWideRuntimeChoices(DEFAULT_RUNTIME_ADMISSION_POLICY)), JSON.stringify(first));
  const staticIds = new Set<string>(STATIC_RUNTIME_MODEL_SOURCE_IDS);
  for (const runtime of first) {
    assert.equal(runtime.staticModels !== null, staticIds.has(runtime.id), runtime.id);
    for (const model of runtime.staticModels ?? []) {
      assert.deepEqual(Object.keys(model).filter((key) => !["id", "label", "efforts", "defaultEffort"].includes(key)), []);
    }
  }
  const claude = first.find((runtime) => runtime.id === "claude");
  assert.ok(claude?.staticModels?.find((model) => model.id === "opus")?.efforts?.includes("max"));
});
