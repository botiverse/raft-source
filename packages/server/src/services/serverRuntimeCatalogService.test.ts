import assert from "node:assert/strict";
import { RUNTIMES, RUNTIME_MODELS, SERVER_RUNTIME_CATALOG_VERSION, getRuntimeCapabilityRecord } from "@botiverse/raft-shared";
import { DEFAULT_RUNTIME_ADMISSION_POLICY, resolveRuntimeAdmissionPolicy } from "./runtimeAdmissionService";
import { KIMI_SDK_FORM_DEFINITION_REF } from "./runtimeFormDefinitionService";
import { projectServerRuntimeCatalog } from "./serverRuntimeCatalogService";

const ALL_ON = { disabledRuntimeIds: new Set<string>() };

test("lists every shared runtime with its catalog fields, external agents excluded", () => {
  const catalog = projectServerRuntimeCatalog(ALL_ON);
  assert.equal(catalog.catalogVersion, SERVER_RUNTIME_CATALOG_VERSION);
  assert.deepEqual(catalog.runtimes.map((runtime) => runtime.id), RUNTIMES.map((runtime) => runtime.id));
  assert.equal(catalog.runtimes.some((runtime) => runtime.id === "external"), false);

  const claude = catalog.runtimes.find((runtime) => runtime.id === "claude");
  assert.deepEqual({ ...claude, models: undefined }, {
    id: "claude",
    displayName: "Claude Code",
    abbreviation: "CC",
    binary: "claude",
    supported: true,
    experimental: false,
    deprecated: false,
    oarOnly: false,
    models: undefined,
    modelsSource: "static",
    forms: [{ kind: "generic" }, { kind: "v2" }],
    raftCapabilities: { ...getRuntimeCapabilityRecord("claude")!, source: "default" },
  });
  assert.deepEqual(claude?.models, RUNTIME_MODELS.claude);
});

test("catalog raftCapabilities reflects server hostRoutes switches (#proj-runtime:#94)", () => {
  const defaultCatalog = projectServerRuntimeCatalog(ALL_ON);
  const oarCatalog = projectServerRuntimeCatalog(ALL_ON, new Map([
    ["grok", "oar"],
    ["cursor", "oar"],
    ["opencode", "oar"],
  ]));
  const defaultGrok = defaultCatalog.runtimes.find((runtime) => runtime.id === "grok")?.raftCapabilities;
  const oarGrok = oarCatalog.runtimes.find((runtime) => runtime.id === "grok")?.raftCapabilities;
  assert.equal(defaultGrok?.subagents, false);
  assert.equal(oarGrok?.subagents, true);
  assert.equal(oarGrok?.source, "default");

  const defaultCursor = defaultCatalog.runtimes.find((runtime) => runtime.id === "cursor")?.raftCapabilities;
  const oarCursor = oarCatalog.runtimes.find((runtime) => runtime.id === "cursor")?.raftCapabilities;
  assert.equal(defaultCursor?.midTurnSteering, false);
  assert.equal(oarCursor?.midTurnSteering, true);

  const defaultOpencode = defaultCatalog.runtimes.find((runtime) => runtime.id === "opencode")?.raftCapabilities;
  const oarOpencode = oarCatalog.runtimes.find((runtime) => runtime.id === "opencode")?.raftCapabilities;
  assert.equal(defaultOpencode?.midTurnSteering, false);
  assert.equal(oarOpencode?.midTurnSteering, true);
});

test("deprecated, experimental and OAR-only runtimes are flagged, not dropped", () => {
  const byId = new Map(projectServerRuntimeCatalog(ALL_ON).runtimes.map((runtime) => [runtime.id, runtime]));
  assert.equal(byId.get("copilot")?.deprecated, true);
  assert.equal(byId.get("qwen")?.experimental, true);
  assert.equal(byId.get("qwen")?.oarOnly, true);
  assert.equal(byId.get("qoder")?.oarOnly, true);
  // Live detection decides these; the bundled list is the fallback.
  assert.equal(byId.get("codex")?.modelsSource, "fallback");
  assert.deepEqual(byId.get("qwen")?.models, []);
});

test("DeepSeek Harness is listed (experimental, OAR-only, live models, v2 form), with no server switch", () => {
  const byId = new Map(projectServerRuntimeCatalog(ALL_ON).runtimes.map((runtime) => [runtime.id, runtime]));
  const dsh = byId.get("dsh");
  assert.equal(dsh?.displayName, "DeepSeek Harness");
  assert.equal(dsh?.binary, "dsh");
  assert.equal(dsh?.experimental, true);
  assert.equal(dsh?.oarOnly, true);
  assert.equal(dsh?.modelsSource, "fallback");
  assert.deepEqual(dsh?.models, RUNTIME_MODELS.dsh);
  assert.deepEqual(dsh?.forms, [{ kind: "generic" }, { kind: "v2" }]);
  // No switch: the fail-closed default (a flag store error) still lists it.
  assert.equal(projectServerRuntimeCatalog(DEFAULT_RUNTIME_ADMISSION_POLICY).runtimes.some((runtime) => runtime.id === "dsh"), true);
});

test("Bottega is listed only where agent_runtime_oar_bottega admits it (experimental, OAR-only, v2 form)", () => {
  const byId = new Map(projectServerRuntimeCatalog(ALL_ON).runtimes.map((runtime) => [runtime.id, runtime]));
  const bottega = byId.get("bottega");
  assert.equal(bottega?.displayName, "Bottega");
  assert.equal(bottega?.binary, "bottega");
  assert.equal(bottega?.experimental, true);
  assert.equal(bottega?.oarOnly, true);
  assert.deepEqual(bottega?.models, RUNTIME_MODELS.bottega);
  assert.deepEqual(bottega?.forms, [{ kind: "generic" }, { kind: "v2" }]);
  // Its flag off (or unreadable): not listed.
  assert.equal(projectServerRuntimeCatalog(DEFAULT_RUNTIME_ADMISSION_POLICY).runtimes.some((runtime) => runtime.id === "bottega"), false);
});

test("Muse Code is listed only where agent_runtime_oar_muse admits it (experimental, OAR-only, v2 form)", () => {
  const byId = new Map(projectServerRuntimeCatalog(ALL_ON).runtimes.map((runtime) => [runtime.id, runtime]));
  const muse = byId.get("muse");
  assert.equal(muse?.displayName, "Muse Code");
  assert.equal(muse?.binary, "muse");
  assert.equal(muse?.experimental, true);
  assert.equal(muse?.oarOnly, true);
  assert.deepEqual(muse?.models, RUNTIME_MODELS.muse);
  assert.deepEqual(muse?.forms, [{ kind: "generic" }, { kind: "v2" }]);
  // Its flag off (or unreadable): not listed.
  assert.equal(projectServerRuntimeCatalog(DEFAULT_RUNTIME_ADMISSION_POLICY).runtimes.some((runtime) => runtime.id === "muse"), false);
});

test("Devin CLI is listed only where agent_runtime_oar_devin admits it (experimental, OAR-only, v2 form)", () => {
  const byId = new Map(projectServerRuntimeCatalog(ALL_ON).runtimes.map((runtime) => [runtime.id, runtime]));
  const devin = byId.get("devin");
  assert.equal(devin?.displayName, "Devin CLI");
  assert.equal(devin?.binary, "devin");
  assert.equal(devin?.experimental, true);
  assert.equal(devin?.oarOnly, true);
  assert.deepEqual(devin?.models, RUNTIME_MODELS.devin);
  assert.deepEqual(devin?.forms, [{ kind: "generic" }, { kind: "v2" }]);
  // Its flag off (or unreadable): not listed.
  assert.equal(projectServerRuntimeCatalog(DEFAULT_RUNTIME_ADMISSION_POLICY).runtimes.some((runtime) => runtime.id === "devin"), false);
});

test("MiniMax Code is listed only where agent_runtime_oar_minimax_code admits it (experimental, OAR-only, v2 form)", () => {
  const byId = new Map(projectServerRuntimeCatalog(ALL_ON).runtimes.map((runtime) => [runtime.id, runtime]));
  const minimax = byId.get("minimax-code");
  assert.equal(minimax?.displayName, "MiniMax Code");
  assert.equal(minimax?.binary, "mcode");
  assert.equal(minimax?.experimental, true);
  assert.equal(minimax?.oarOnly, true);
  assert.deepEqual(minimax?.models, RUNTIME_MODELS["minimax-code"]);
  assert.deepEqual(minimax?.forms, [{ kind: "generic" }, { kind: "v2" }]);
  // Its flag off (or unreadable): not listed.
  assert.equal(projectServerRuntimeCatalog(DEFAULT_RUNTIME_ADMISSION_POLICY).runtimes.some((runtime) => runtime.id === "minimax-code"), false);
});

test("a runtime with a v1 form lists that form instead of the generic one", () => {
  const byId = new Map(projectServerRuntimeCatalog(ALL_ON).runtimes.map((runtime) => [runtime.id, runtime]));
  assert.deepEqual(byId.get("kimi-sdk")?.forms, [
    { kind: "v1", schemaVersion: KIMI_SDK_FORM_DEFINITION_REF.schemaVersion },
    { kind: "v2" },
  ]);
  assert.deepEqual(byId.get("builtin")?.forms[0], { kind: "v1", schemaVersion: "builtin-pi.create.v3" });
  for (const runtime of byId.values()) assert.ok(runtime.forms.length > 0, runtime.id);
});

test("a runtime this server's switch keeps off is not listed", () => {
  const catalog = projectServerRuntimeCatalog({ disabledRuntimeIds: new Set(["qwen"]) });
  assert.equal(catalog.runtimes.some((runtime) => runtime.id === "qwen"), false);
  assert.equal(catalog.runtimes.some((runtime) => runtime.id === "qoder"), true);
});

test("single source: the ids and their order are shared RUNTIMES after the switches", () => {
  // docs/contracts/server-runtime-catalog.md "Single source": no server-side copy.
  const disabled = new Set(["qwen", "codex"]);
  assert.deepEqual(
    projectServerRuntimeCatalog({ disabledRuntimeIds: disabled }).runtimes.map((runtime) => runtime.id),
    RUNTIMES.filter((runtime) => !disabled.has(runtime.id)).map((runtime) => runtime.id),
  );
});

test("a failing flag store leaves the runtimes without a switch listed", async () => {
  const policy = await resolveRuntimeAdmissionPolicy(
    { serverId: "server-a", userId: "user-a" },
    async () => { throw new Error("flag store down"); },
  );
  assert.deepEqual(policy, DEFAULT_RUNTIME_ADMISSION_POLICY);
  const ids = projectServerRuntimeCatalog(policy).runtimes.map((runtime) => runtime.id);
  for (const runtime of RUNTIMES) {
    if (!DEFAULT_RUNTIME_ADMISSION_POLICY.disabledRuntimeIds.has(runtime.id)) assert.ok(ids.includes(runtime.id), runtime.id);
  }
  assert.ok(ids.includes("claude"));
});

for (const flag of [true, false]) {
  test(`Antigravity is listed as not deprecated, still experimental, with agent_runtime_oar_antigravity ${flag ? "on" : "off"}`, async () => {
    const policy = await resolveRuntimeAdmissionPolicy(
      { serverId: "server-a", userId: "user-a" },
      (async (requests: Array<{ key: string }>) =>
        requests.map((request) => ({ key: request.key, enabled: flag && request.key === "agent_runtime_oar_antigravity" }))) as never,
    );
    const byId = new Map(projectServerRuntimeCatalog(policy).runtimes.map((runtime) => [runtime.id, runtime]));
    assert.equal(byId.get("antigravity")?.deprecated, false);
    // Labelled Experimental until it has enough users and few problems.
    assert.equal(byId.get("antigravity")?.experimental, true);
    assert.equal(byId.get("gemini")?.deprecated, true);
  });
}
