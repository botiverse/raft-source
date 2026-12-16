import assert from "node:assert/strict";
import { RAFT_CLIENT_CAPABILITIES_HEADER, RUNTIMES, RUNTIME_OPTIONS_CAPABILITIES_CLIENT_CAPABILITY } from "@botiverse/raft-shared";
import {
  projectExistingAgentRuntimeOptions as projectExistingAgentRuntimeOptionsFor,
  projectNewAgentRuntimeOptions as projectNewAgentRuntimeOptionsFor,
  projectSetupRuntimeOptions,
  DEFAULT_RUNTIME_ADMISSION_POLICY,
  newAgentAdmittedRuntimeIds,
  resolveOptionRaftCapabilities,
  resolveRuntimeAdmissionPolicy,
  runtimeAdmissionFlagKeys,
  runtimeAdmissionPolicyFrom,
  runtimeOptionProjectionFromHeaders,
} from "./runtimeAdmissionService";
import { KIMI_SDK_FORM_DEFINITION_REF } from "./runtimeFormDefinitionService";
import { removeRuntimeFormV2EntryForTests } from "./runtimeFormV2Registry";

// Most tests here describe the web projection, which opts into the v2 marker;
// the default (no opt-in) projection is pinned separately below.
const WEB = { includeRuntimeFormV2Marker: true };
const projectNewAgentRuntimeOptions = (installed: readonly string[]) =>
  projectNewAgentRuntimeOptionsFor(installed, WEB);
const projectExistingAgentRuntimeOptions = (installed: readonly string[], current: string) =>
  projectExistingAgentRuntimeOptionsFor(installed, current, WEB);

test("new-agent runtime options keep capability separate from admission", () => {
  const options = projectNewAgentRuntimeOptions(["codex", "grok"]);
  assert.deepEqual(options.find((option) => option.runtimeId === "codex"), {
    runtimeId: "codex",
    capabilityStatus: "available",
    admissionStatus: "available_for_new",
    admissionReason: null,
    current: false,
    availableForNew: true,
    manageableForCurrentAgent: false,
    canSelectInThisContext: true,
    // Additive (batch 3a): Codex has a v2 form.
    runtimeFormV2: { protocolVersion: 2 },
  });

  // Grok is admitted like any other runtime (the grok_runtime_v0 gate is retired).
  assert.deepEqual(options.find((option) => option.runtimeId === "grok"), {
    runtimeId: "grok",
    capabilityStatus: "available",
    admissionStatus: "available_for_new",
    admissionReason: null,
    current: false,
    availableForNew: true,
    manageableForCurrentAgent: false,
    canSelectInThisContext: true,
    // Additive (batch 3a): Grok has a v2 form.
    runtimeFormV2: { protocolVersion: 2 },
  });
});

test("new-agent runtime options distinguish local install from computer update", () => {
  const options = projectNewAgentRuntimeOptions([]);
  assert.equal(options.find((option) => option.runtimeId === "claude")?.capabilityStatus, "not_installed");
  assert.equal(options.find((option) => option.runtimeId === "builtin")?.capabilityStatus, "update_required");
  assert.equal(options.find((option) => option.runtimeId === "claude")?.canSelectInThisContext, false);
  assert.equal(options.find((option) => option.runtimeId === "builtin")?.canSelectInThisContext, false);
});

test("Kimi runtime options advertise the versioned schema form for create and edit", () => {
  const createOption = projectNewAgentRuntimeOptions(["kimi-sdk"]).find((option) => option.runtimeId === "kimi-sdk");
  assert.deepEqual(createOption?.formDefinitionRef, KIMI_SDK_FORM_DEFINITION_REF);

  const editOption = projectExistingAgentRuntimeOptions(["kimi-sdk"], "kimi-sdk").find((option) => option.runtimeId === "kimi-sdk");
  assert.deepEqual(editOption?.formDefinitionRef, KIMI_SDK_FORM_DEFINITION_REF);
});

test("current-only Kimi keeps the registered schema ref for resume/edit", () => {
  const kimiRuntime = RUNTIMES.find((runtime) => runtime.id === "kimi-sdk");
  assert.ok(kimiRuntime);
  const wasDeprecated = kimiRuntime.deprecated;
  kimiRuntime.deprecated = true;
  try {
    const currentOnlyOption = projectExistingAgentRuntimeOptions(["kimi-sdk"], "kimi-sdk").find((option) => option.runtimeId === "kimi-sdk");

    assert.equal(currentOnlyOption?.availableForNew, false);
    assert.equal(currentOnlyOption?.manageableForCurrentAgent, true);
    assert.deepEqual(currentOnlyOption?.formDefinitionRef, KIMI_SDK_FORM_DEFINITION_REF);
  } finally {
    kimiRuntime.deprecated = wasDeprecated;
  }
});

test("an existing Grok agent is current and admitted, and other agents can switch into Grok", () => {
  const existingGrok = projectExistingAgentRuntimeOptions(["codex", "grok"], "grok");
  assert.deepEqual(existingGrok.find((option) => option.runtimeId === "grok"), {
    runtimeId: "grok",
    capabilityStatus: "available",
    admissionStatus: "available_for_new",
    admissionReason: null,
    current: true,
    availableForNew: true,
    manageableForCurrentAgent: true,
    canSelectInThisContext: true,
    runtimeFormV2: { protocolVersion: 2 },
  });

  const existingCodex = projectExistingAgentRuntimeOptions(["codex", "grok"], "codex");
  assert.equal(existingCodex.find((option) => option.runtimeId === "grok")?.canSelectInThisContext, true);
});

test("deprecated current runtimes use the same explicit grandfathered contract", () => {
  for (const runtime of ["kimi", "gemini", "copilot"]) {
    const options = projectExistingAgentRuntimeOptions([runtime], runtime);
    assert.deepEqual(options.find((option) => option.runtimeId === runtime), {
      runtimeId: runtime,
      capabilityStatus: "available",
      admissionStatus: "grandfathered_current",
      admissionReason: "deprecated",
      current: true,
      availableForNew: false,
      manageableForCurrentAgent: true,
      canSelectInThisContext: true,
      // Additive (batch 2): the current deprecated runtime is editable with its v2 form.
      runtimeFormV2: { protocolVersion: 2 },
    });
    assert.equal(projectNewAgentRuntimeOptions([runtime]).some((option) => option.runtimeId === runtime), false);
  }
});

test("setup options exclude built-in and admit Grok", () => {
  const options = projectSetupRuntimeOptions(["grok"]);
  assert.equal(options.some((option) => option.runtimeId === "builtin"), false);
  assert.equal(options.find((option) => option.runtimeId === "grok")?.canSelectInThisContext, true);
});

test("the runtimeFormV2 marker is on exactly the runtimes with a v2 form, independent of the v1 ref", () => {
  const everyRuntime = RUNTIMES.map((runtime) => runtime.id);
  const withMarker = (options: ReturnType<typeof projectNewAgentRuntimeOptions>) =>
    options.filter((option) => option.runtimeFormV2 !== undefined).map((option) => option.runtimeId).sort();
  const created = projectNewAgentRuntimeOptions(everyRuntime);
  // Deprecated runtimes with a v2 form (kimi, gemini, copilot) are not offered for new agents.
  assert.deepEqual(withMarker(created), ["antigravity", "builtin", "claude", "codex", "cursor", "dsh", "grok", "kimi-sdk", "opencode", "pi", "qoder", "qwen"]);
  for (const option of created.filter((candidate) => candidate.runtimeFormV2)) {
    assert.deepEqual(option.runtimeFormV2, { protocolVersion: 2 });
  }
  // Server setup state never carries the marker (no client opens a v2 form from it).
  assert.deepEqual(withMarker(projectSetupRuntimeOptions(everyRuntime)), []);
  assert.deepEqual(
    withMarker(projectExistingAgentRuntimeOptions(everyRuntime, "kimi-sdk")),
    ["antigravity", "builtin", "claude", "codex", "cursor", "dsh", "grok", "kimi-sdk", "opencode", "pi", "qoder", "qwen"],
  );
  // ...and appear, with the marker, only as an edited agent's current runtime.
  for (const deprecated of ["kimi", "gemini", "copilot"]) {
    const options = projectExistingAgentRuntimeOptions(everyRuntime, deprecated);
    assert.deepEqual(withMarker(options), ["antigravity", "builtin", "claude", "codex", "cursor", deprecated, "dsh", "grok", "kimi-sdk", "opencode", "pi", "qoder", "qwen"].sort(), deprecated);
    const current = options.find((option) => option.runtimeId === deprecated);
    assert.equal(current?.current, true, deprecated);
    assert.equal(current?.admissionReason, "deprecated", deprecated);
    assert.equal(current && "formDefinitionRef" in current, false, `${deprecated} has no v1 form`);
  }
  for (const runtimeId of ["opencode", "codex", "grok", "claude", "cursor", "pi"]) {
    const option = created.find((candidate) => candidate.runtimeId === runtimeId);
    assert.equal(option && "formDefinitionRef" in option, false, `${runtimeId} has no v1 form`);
  }

  // Pi (batch 4) has only a v2 form: the marker, and no v1 ref for v1 clients.
  const pi = projectNewAgentRuntimeOptions(["pi"])
    .find((option) => option.runtimeId === "pi");
  assert.deepEqual(pi?.runtimeFormV2, { protocolVersion: 2 });
  assert.equal(pi && "formDefinitionRef" in pi, false);
  // The marker follows the registry: every catalog runtime has a v2 form now,
  // so take Pi out of the registry to see a runtime without one.
  const restore = removeRuntimeFormV2EntryForTests("pi");
  try {
    const piWithout = projectNewAgentRuntimeOptions(["pi"])
      .find((option) => option.runtimeId === "pi");
    assert.ok(piWithout, "the runtime is still offered");
    assert.equal("runtimeFormV2" in piWithout, false);
  } finally {
    restore();
  }
  assert.deepEqual(
    projectNewAgentRuntimeOptions(["pi"]).find((option) => option.runtimeId === "pi")?.runtimeFormV2,
    { protocolVersion: 2 },
  );
});

// Released mobile apps (1.12, 1.13: ComputersApi.kt `runtimeFormApiJson`,
// ignoreUnknownKeys = false) fail the WHOLE runtime catalog on any key they do
// not know. Without the opt-in header every row must carry exactly the keys
// those apps decode.
const RELEASED_MOBILE_OPTION_KEYS = new Set([
  "runtimeId",
  "capabilityStatus",
  "admissionStatus",
  "admissionReason",
  "current",
  "availableForNew",
  "manageableForCurrentAgent",
  "canSelectInThisContext",
  "formDefinitionRef",
]);

test("without the opt-in, runtime options carry only the keys released mobile apps decode", () => {
  const everyRuntime = RUNTIMES.map((runtime) => runtime.id);
  const noOptIn = runtimeOptionProjectionFromHeaders({});
  const catalogs = [
    projectNewAgentRuntimeOptionsFor(everyRuntime),
    projectNewAgentRuntimeOptionsFor(everyRuntime, noOptIn),
    projectSetupRuntimeOptions(everyRuntime),
    ...everyRuntime.map((current) => projectExistingAgentRuntimeOptionsFor(everyRuntime, current)),
    ...everyRuntime.map((current) => projectExistingAgentRuntimeOptionsFor(everyRuntime, current, noOptIn)),
  ];
  for (const options of catalogs) {
    assert.ok(options.length > 0);
    for (const option of options) {
      const extra = Object.keys(option).filter((key) => !RELEASED_MOBILE_OPTION_KEYS.has(key));
      assert.deepEqual(extra, [], option.runtimeId);
    }
  }
});

test("the opt-in header is exact: only `1` turns the marker on", () => {
  assert.equal(runtimeOptionProjectionFromHeaders({ "x-raft-runtime-form-v2": "1" }).includeRuntimeFormV2Marker, true);
  for (const value of [undefined, "", "0", "true", "2", ["1"]]) {
    assert.equal(runtimeOptionProjectionFromHeaders({ "x-raft-runtime-form-v2": value }).includeRuntimeFormV2Marker, false, String(value));
  }
});

// OAR-only runtimes (Qwen Code, Qoder) have no server flag: the Computer's
// report decides (xxchan, #proj-runtime:a5762001).
test("an OAR-only runtime is offered whenever the Computer reports it, with no server flag", () => {
  const reported = projectNewAgentRuntimeOptionsFor(["qwen", "qoder", "dsh", "codex"], WEB);
  for (const runtimeId of ["qwen", "qoder", "dsh"]) {
    const option = reported.find((candidate) => candidate.runtimeId === runtimeId);
    assert.equal(option?.capabilityStatus, "available", runtimeId);
    assert.equal(option?.canSelectInThisContext, true, runtimeId);
    assert.equal(option?.admissionReason, null, runtimeId);
  }
  // A Computer that does not report it (not installed, or too old to know it): offered, not selectable.
  const notReported = projectNewAgentRuntimeOptionsFor([], WEB).find((option) => option.runtimeId === "qwen");
  assert.equal(notReported?.capabilityStatus, "not_installed");
  assert.equal(notReported?.canSelectInThisContext, false);
});

test("an agent can switch into an OAR-only runtime its Computer reports", () => {
  const options = projectExistingAgentRuntimeOptionsFor(["qwen", "codex"], "codex", WEB);
  assert.equal(options.find((option) => option.runtimeId === "qwen")?.canSelectInThisContext, true);
});

test("server setup never offers an OAR-only runtime", () => {
  assert.equal(projectSetupRuntimeOptions(["qwen", "qoder", "dsh", "bottega", "codex"]).some((option) => ["qwen", "qoder", "dsh", "bottega"].includes(option.runtimeId)), false);
});

test("a failing flag store disables exactly the flag-gated runtimes (Bottega, Muse Code, Devin CLI, MiniMax Code): fail closed", async () => {
  const policy = await resolveRuntimeAdmissionPolicy({ serverId: "s", userId: "u" }, async () => { throw new Error("db down"); });
  assert.deepEqual([...policy.disabledRuntimeIds], ["bottega", "muse", "devin", "minimax-code"]);
});

// #oar-raft:#79, #oar-raft:#102, #oar-raft:#105, #oar-raft:#116: Bottega, Muse Code, Devin CLI and MiniMax Code
// are OAR-only like Qwen Code, Qoder and DeepSeek Harness, but admitted only behind their default-off flags.
test("the flag-gated runtimes are Bottega, Muse Code, Devin CLI and MiniMax Code, behind agent_runtime_oar_bottega, agent_runtime_oar_muse, agent_runtime_oar_devin and agent_runtime_oar_minimax_code", () => {
  assert.deepEqual(runtimeAdmissionFlagKeys(), ["agent_runtime_oar_bottega", "agent_runtime_oar_muse", "agent_runtime_oar_devin", "agent_runtime_oar_minimax_code"]);
  assert.deepEqual([...DEFAULT_RUNTIME_ADMISSION_POLICY.disabledRuntimeIds], ["bottega", "muse", "devin", "minimax-code"]);
  assert.deepEqual(
    RUNTIMES.filter((runtime) => runtime.flagGated).map((runtime) => runtime.id),
    [...DEFAULT_RUNTIME_ADMISSION_POLICY.disabledRuntimeIds],
  );
});

for (const flag of [true, false]) {
  test(`Bottega with agent_runtime_oar_bottega ${flag ? "on" : "off"}: ${flag ? "offered where the Computer reports it" : "never offered for a new agent or a switch; an agent on it keeps it"}`, async () => {
    const asked: string[] = [];
    const policy = await resolveRuntimeAdmissionPolicy({ serverId: "s", userId: "u" }, (async (requests: Array<{ key: string }>) => {
      asked.push(...requests.map((request) => request.key));
      return requests.map((request) => ({ key: request.key, enabled: flag && request.key === "agent_runtime_oar_bottega" }));
    }) as never);
    assert.deepEqual(asked, ["agent_runtime_oar_bottega", "agent_runtime_oar_muse", "agent_runtime_oar_devin", "agent_runtime_oar_minimax_code"]);
    assert.deepEqual([...policy.disabledRuntimeIds], flag ? ["muse", "devin", "minimax-code"] : ["bottega", "muse", "devin", "minimax-code"]);
    assert.deepEqual(runtimeAdmissionPolicyFrom((key) => flag && key === "agent_runtime_oar_bottega"), policy);

    const created = projectNewAgentRuntimeOptionsFor(["bottega", "codex"], WEB, policy).find((option) => option.runtimeId === "bottega");
    if (flag) {
      assert.equal(created?.canSelectInThisContext, true);
      assert.deepEqual(created?.runtimeFormV2, { protocolVersion: 2 });
      // Not reported by the Computer: offered, not selectable.
      assert.equal(projectNewAgentRuntimeOptionsFor([], WEB, policy).find((option) => option.runtimeId === "bottega")?.canSelectInThisContext, false);
    } else {
      assert.equal(created, undefined);
    }
    assert.equal(newAgentAdmittedRuntimeIds(policy).includes("bottega"), flag);
    const switchable = projectExistingAgentRuntimeOptionsFor(["bottega", "codex"], "codex", WEB, policy);
    assert.equal(switchable.some((option) => option.runtimeId === "bottega"), flag);
    // An agent already on it keeps it (its row, its form), flag or not.
    const current = projectExistingAgentRuntimeOptionsFor(["bottega"], "bottega", WEB, policy).find((option) => option.runtimeId === "bottega");
    assert.equal(current?.current, true);
    assert.equal(current?.canSelectInThisContext, true);
    assert.equal(current?.admissionReason, flag ? null : "feature_flag_off");
  });
}

for (const flag of [true, false]) {
  test(`Muse Code with agent_runtime_oar_muse ${flag ? "on" : "off"}: ${flag ? "offered where the Computer reports it" : "never offered for a new agent or a switch; an agent on it keeps it"}`, async () => {
    const policy = await resolveRuntimeAdmissionPolicy({ serverId: "s", userId: "u" }, (async (requests: Array<{ key: string }>) => {
      return requests.map((request) => ({ key: request.key, enabled: flag && request.key === "agent_runtime_oar_muse" }));
    }) as never);
    assert.deepEqual([...policy.disabledRuntimeIds], flag ? ["bottega", "devin", "minimax-code"] : ["bottega", "muse", "devin", "minimax-code"]);
    const created = projectNewAgentRuntimeOptionsFor(["muse", "codex"], WEB, policy).find((option) => option.runtimeId === "muse");
    if (flag) {
      assert.equal(created?.canSelectInThisContext, true);
      assert.deepEqual(created?.runtimeFormV2, { protocolVersion: 2 });
      assert.equal(projectNewAgentRuntimeOptionsFor([], WEB, policy).find((option) => option.runtimeId === "muse")?.canSelectInThisContext, false);
    } else {
      assert.equal(created, undefined);
    }
    assert.equal(newAgentAdmittedRuntimeIds(policy).includes("muse"), flag);
    const switchable = projectExistingAgentRuntimeOptionsFor(["muse", "codex"], "codex", WEB, policy);
    assert.equal(switchable.some((option) => option.runtimeId === "muse"), flag);
    const current = projectExistingAgentRuntimeOptionsFor(["muse"], "muse", WEB, policy).find((option) => option.runtimeId === "muse");
    assert.equal(current?.current, true);
    assert.equal(current?.canSelectInThisContext, true);
    assert.equal(current?.admissionReason, flag ? null : "feature_flag_off");
  });
}

for (const flag of [true, false]) {
  test(`Devin CLI with agent_runtime_oar_devin ${flag ? "on" : "off"}: ${flag ? "offered where the Computer reports it" : "never offered for a new agent or a switch; an agent on it keeps it"}`, async () => {
    const policy = await resolveRuntimeAdmissionPolicy({ serverId: "s", userId: "u" }, (async (requests: Array<{ key: string }>) => {
      return requests.map((request) => ({ key: request.key, enabled: flag && request.key === "agent_runtime_oar_devin" }));
    }) as never);
    assert.deepEqual([...policy.disabledRuntimeIds], flag ? ["bottega", "muse", "minimax-code"] : ["bottega", "muse", "devin", "minimax-code"]);
    const created = projectNewAgentRuntimeOptionsFor(["devin", "codex"], WEB, policy).find((option) => option.runtimeId === "devin");
    if (flag) {
      assert.equal(created?.canSelectInThisContext, true);
      assert.deepEqual(created?.runtimeFormV2, { protocolVersion: 2 });
      assert.equal(projectNewAgentRuntimeOptionsFor([], WEB, policy).find((option) => option.runtimeId === "devin")?.canSelectInThisContext, false);
    } else {
      assert.equal(created, undefined);
    }
    assert.equal(newAgentAdmittedRuntimeIds(policy).includes("devin"), flag);
    const switchable = projectExistingAgentRuntimeOptionsFor(["devin", "codex"], "codex", WEB, policy);
    assert.equal(switchable.some((option) => option.runtimeId === "devin"), flag);
    const current = projectExistingAgentRuntimeOptionsFor(["devin"], "devin", WEB, policy).find((option) => option.runtimeId === "devin");
    assert.equal(current?.current, true);
    assert.equal(current?.canSelectInThisContext, true);
    assert.equal(current?.admissionReason, flag ? null : "feature_flag_off");
  });
}

for (const flag of [true, false]) {
  test(`MiniMax Code with agent_runtime_oar_minimax_code ${flag ? "on" : "off"}: ${flag ? "offered where the Computer reports it" : "never offered for a new agent or a switch; an agent on it keeps it"}`, async () => {
    const policy = await resolveRuntimeAdmissionPolicy({ serverId: "s", userId: "u" }, (async (requests: Array<{ key: string }>) => {
      return requests.map((request) => ({ key: request.key, enabled: flag && request.key === "agent_runtime_oar_minimax_code" }));
    }) as never);
    assert.deepEqual([...policy.disabledRuntimeIds], flag ? ["bottega", "muse", "devin"] : ["bottega", "muse", "devin", "minimax-code"]);
    const created = projectNewAgentRuntimeOptionsFor(["minimax-code", "codex"], WEB, policy).find((option) => option.runtimeId === "minimax-code");
    if (flag) {
      assert.equal(created?.canSelectInThisContext, true);
      assert.deepEqual(created?.runtimeFormV2, { protocolVersion: 2 });
      assert.equal(projectNewAgentRuntimeOptionsFor([], WEB, policy).find((option) => option.runtimeId === "minimax-code")?.canSelectInThisContext, false);
    } else {
      assert.equal(created, undefined);
    }
    assert.equal(newAgentAdmittedRuntimeIds(policy).includes("minimax-code"), flag);
    const switchable = projectExistingAgentRuntimeOptionsFor(["minimax-code", "codex"], "codex", WEB, policy);
    assert.equal(switchable.some((option) => option.runtimeId === "minimax-code"), flag);
    const current = projectExistingAgentRuntimeOptionsFor(["minimax-code"], "minimax-code", WEB, policy).find((option) => option.runtimeId === "minimax-code");
    assert.equal(current?.current, true);
    assert.equal(current?.canSelectInThisContext, true);
    assert.equal(current?.admissionReason, flag ? null : "feature_flag_off");
  });
}

const evaluateAntigravity = (enabled: boolean) => async (requests: Array<{ key: string }>) =>
  requests.map((request) => ({ key: request.key, enabled: enabled && request.key === "agent_runtime_oar_antigravity" }));

// Antigravity is no longer deprecated (tygg): offered for new agents and
// switches whether its OAR host flag is on or off; the flag only routes it.
for (const flag of [true, false]) {
  test(`Antigravity is offered for new agents and switches with agent_runtime_oar_antigravity ${flag ? "on" : "off"}`, async () => {
    const policy = await resolveRuntimeAdmissionPolicy({ serverId: "s", userId: "u" }, evaluateAntigravity(flag) as never);
    // Only the default-off flag-gated runtimes (off here) are disabled.
    assert.deepEqual([...policy.disabledRuntimeIds], ["bottega", "muse", "devin", "minimax-code"]);

    const created = projectNewAgentRuntimeOptionsFor(["antigravity"], WEB, policy).find((option) => option.runtimeId === "antigravity");
    assert.equal(created?.availableForNew, true);
    assert.equal(created?.canSelectInThisContext, true);
    assert.equal(created?.admissionReason, null);
    // Other deprecated runtimes stay hidden for new agents.
    assert.equal(projectNewAgentRuntimeOptionsFor(["gemini"], WEB, policy).some((option) => option.runtimeId === "gemini"), false);

    const current = projectExistingAgentRuntimeOptionsFor(["antigravity"], "antigravity", WEB, policy).find((option) => option.runtimeId === "antigravity");
    assert.equal(current?.admissionReason, null);
    assert.equal(current?.availableForNew, true);
    const switchable = projectExistingAgentRuntimeOptionsFor(["antigravity", "claude"], "claude", WEB, policy);
    assert.equal(switchable.find((option) => option.runtimeId === "antigravity")?.canSelectInThisContext, true);
    const order = switchable.map((option) => option.runtimeId);
    assert.deepEqual(order, RUNTIMES.filter((runtime) => order.includes(runtime.id)).map((runtime) => runtime.id));
  });
}

test("#proj-runtime:#94: raftCapabilities on /runtime-options is opt-in via X-Raft-Client-Capabilities (protects strict mobile decoders)", () => {
  const withoutOptIn = runtimeOptionProjectionFromHeaders({ "x-raft-runtime-form-v2": "1" });
  assert.equal(withoutOptIn.includeRaftCapabilities, false);
  const plainOptions = projectNewAgentRuntimeOptionsFor(["claude", "opencode"], withoutOptIn);
  assert.equal(plainOptions.some((option) => "raftCapabilities" in option), false);

  // Version/format edge cases for X-Raft-Client-Capabilities opt-in parsing.
  assert.equal(
    runtimeOptionProjectionFromHeaders({ [RAFT_CLIENT_CAPABILITIES_HEADER.toLowerCase()]: "runtime-options-capabilities@0" }).includeRaftCapabilities,
    false,
  );
  assert.equal(
    runtimeOptionProjectionFromHeaders({ [RAFT_CLIENT_CAPABILITIES_HEADER.toLowerCase()]: "other@1, runtime-options-capabilities@2" }).includeRaftCapabilities,
    true,
  );
  assert.equal(
    runtimeOptionProjectionFromHeaders({ [RAFT_CLIENT_CAPABILITIES_HEADER.toLowerCase()]: ["foo@1", RUNTIME_OPTIONS_CAPABILITIES_CLIENT_CAPABILITY] }).includeRaftCapabilities,
    true,
  );

  const withOptIn = runtimeOptionProjectionFromHeaders({
    "x-raft-runtime-form-v2": "1",
    [RAFT_CLIENT_CAPABILITIES_HEADER.toLowerCase()]: RUNTIME_OPTIONS_CAPABILITIES_CLIENT_CAPABILITY,
  });
  assert.equal(withOptIn.includeRaftCapabilities, true);
  const capabilityContext = {
    hostRoutes: new Map<string, "legacy" | "oar">([["opencode", "oar"]]),
    reportedCapabilities: {
      opencode: {
        legacy: { midTurnSteering: false, subagents: false, compactionReported: false },
        oar: { midTurnSteering: true, subagents: false, compactionReported: false },
      },
    },
  };
  const richOptions = projectNewAgentRuntimeOptionsFor(["claude", "opencode"], withOptIn, undefined, capabilityContext);
  const opencode = richOptions.find((option) => option.runtimeId === "opencode");
  assert.equal(opencode?.raftCapabilities?.source, "machine");
  assert.equal(opencode?.raftCapabilities?.midTurnSteering, true);
  // Unreported runtime falls back to shared defaults with source: "default".
  const claude = richOptions.find((option) => option.runtimeId === "claude");
  assert.equal(claude?.raftCapabilities?.source, "default");
  assert.equal(claude?.raftCapabilities?.midTurnSteering, true);

  // Existing-agent projection applies the same opt-in and capabilityContext.
  const existingPlain = projectExistingAgentRuntimeOptionsFor(["claude", "opencode"], "opencode", withoutOptIn, undefined, capabilityContext);
  assert.equal(existingPlain.some((option) => "raftCapabilities" in option), false);
  const existingRich = projectExistingAgentRuntimeOptionsFor(["claude", "opencode"], "opencode", withOptIn, undefined, capabilityContext);
  assert.equal(existingRich.find((option) => option.runtimeId === "opencode")?.raftCapabilities?.source, "machine");
  assert.equal(existingRich.find((option) => option.runtimeId === "opencode")?.raftCapabilities?.midTurnSteering, true);
});

test("#proj-runtime:#94: resolveOptionRaftCapabilities merges host routes, sole-route CLI fallback, and conservative old-Computer fallback", () => {
  // 1. Machine reports only legacy (e.g. older OpenCode CLI below OAR version threshold) even when server prefers OAR.
  const oldCli = resolveOptionRaftCapabilities("opencode", {
    hostRoutes: new Map([["opencode", "oar"]]),
    reportedCapabilities: {
      opencode: {
        legacy: { midTurnSteering: false, subagents: false, compactionReported: false },
      },
    },
  });
  assert.deepEqual(oldCli, {
    midTurnSteering: false,
    subagents: false,
    compactionReported: false,
    source: "machine",
  });

  // 2. Old/offline Computer (hostRoutes selects legacy because runtime-host:oar:grok is absent) never over-claims OAR subagents.
  const oldComputerGrok = resolveOptionRaftCapabilities("grok", {
    hostRoutes: new Map([["grok", "legacy"]]),
    reportedCapabilities: {},
  });
  assert.equal(oldComputerGrok?.source, "default");
  assert.equal(oldComputerGrok?.subagents, false);

  // 3. Computer advertising runtime-host:oar:grok with flag on (hostRoutes selects oar, predates ready.runtimeCapabilities) gets OAR default.
  const oarDefaultGrok = resolveOptionRaftCapabilities("grok", {
    hostRoutes: new Map([["grok", "oar"]]),
    reportedCapabilities: {},
  });
  assert.equal(oarDefaultGrok?.source, "default");
  assert.equal(oarDefaultGrok?.subagents, true);
});

test("#proj-runtime:#116: an agent's current runtime stays selectable when absent from reported runtimes, while switching another agent into it stays unavailable", () => {
  // Existing Cursor agent on an offline SDK-only Computer (or CLI uninstalled):
  // current row stays selectable so model/env var edits remain possible.
  const existingCursor = projectExistingAgentRuntimeOptions(["claude"], "cursor");
  const cursorSelf = existingCursor.find((option) => option.runtimeId === "cursor");
  assert.equal(cursorSelf?.current, true);
  assert.equal(cursorSelf?.capabilityStatus, "not_installed");
  assert.equal(cursorSelf?.manageableForCurrentAgent, true);
  assert.equal(cursorSelf?.canSelectInThisContext, true);

  // Built-in runtime missing (update_required) also stays selectable for an existing agent.
  const existingBuiltin = projectExistingAgentRuntimeOptions([], "builtin");
  const builtinSelf = existingBuiltin.find((option) => option.runtimeId === "builtin");
  assert.equal(builtinSelf?.current, true);
  assert.equal(builtinSelf?.capabilityStatus, "update_required");
  assert.equal(builtinSelf?.manageableForCurrentAgent, true);
  assert.equal(builtinSelf?.canSelectInThisContext, true);

  // Switching a different agent (Claude) into Cursor on that Computer stays unavailable.
  const existingClaude = projectExistingAgentRuntimeOptions(["claude"], "claude");
  const cursorSwitch = existingClaude.find((option) => option.runtimeId === "cursor");
  assert.equal(cursorSwitch?.current, false);
  assert.equal(cursorSwitch?.capabilityStatus, "not_installed");
  assert.equal(cursorSwitch?.manageableForCurrentAgent, false);
  assert.equal(cursorSwitch?.canSelectInThisContext, false);
});
