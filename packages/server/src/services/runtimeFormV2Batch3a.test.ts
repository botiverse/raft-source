/**
 * Runtime form v2 batch 3a: Codex and Grok, the first forms that need client
 * capabilities (`select.custom_value`; `choice.labels` and `option_source.status`
 * are always on and never listed).
 *
 * Oracles:
 * - the legacy web form: its runtimeConfig builder
 *   (packages/web/src/utils/runtimeConfigForm.ts buildRuntimeConfig), its effort
 *   picker (utils/reasoningEffortOptions.ts) and its English copy (i18n en.ts);
 * - the contract's probe outcome → reason/retryable table
 *   (runtimeFormV2SourceStatus.ts).
 */
import assert from "node:assert/strict";
import {
  parseRuntimeFormV2,
  RUNTIME_FORM_V2_OPTION_SOURCE_REASONS,
  worseRuntimeFormV2OptionSourceStatus,
  type RuntimeFormV2OptionSourceStatus,
} from "@botiverse/raft-runtime-form";
import {
  BASE_REASONING_EFFORTS,
  parseRuntimeConfig,
  REASONING_EFFORTS,
  RUNTIME_CONFIG_VERSION,
  RUNTIME_MODELS,
  type ReasoningEffort,
  type RuntimeConfig,
  type RuntimeModelInfo,
  type RuntimeModelSourceOutcome,
} from "@botiverse/raft-shared";

import { en } from "../../../web/src/i18n/messages/en";
import { reasoningEffortOptionsForModel } from "../../../web/src/utils/reasoningEffortOptions";
import { buildRuntimeConfig } from "../../../web/src/utils/runtimeConfigForm";
import { RouteFailureError } from "../tracing/routeFailure";
import { runtimeFormV1Entry } from "./runtimeFormDefinitionService";
import {
  buildRuntimeConfigFromFormValues,
  buildRuntimeFormV2,
  buildRuntimeFormV2EditBody,
  reasoningEffortChoices,
  reasoningModelOptionSource,
  reconcileRuntimeFormV2SubmissionWithLiveModels,
  runtimeFormV2Entry,
  runtimeFormV2RuntimeIds,
  runtimeFormValuesFromRuntimeConfig,
  speedOptionSource,
  withCodexSpeedVisibility,
  withoutUncheckedServiceTier,
  withPassthroughReasoningEffortCopy,
  type RuntimeFormOptionSourceContext,
} from "./runtimeFormV2Registry";
import { resolveRuntimeFormV3OptionSource } from "./runtimeFormV3";
import {
  optionSourceReasonForOutcome,
  optionSourceReasonForProbeError,
  RUNTIME_FORM_V2_REASON_RETRYABLE,
} from "./runtimeFormV2SourceStatus";

const wire = (value: unknown) => JSON.parse(JSON.stringify(value)) as Record<string, unknown>;

// ── Forms ──

test("codex and grok forms: fields by kind, capabilities, effort labels", () => {
  const expectations = {
    codex: {
      fields: [
        ["model", "select", true, false],
        ["reasoningEffort", "derived_select", false, false],
        ["fastMode", "boolean", false, false],
        // #wg-runtime-form:#31: mutually exclusive with fastMode per model (withCodexSpeedVisibility).
        ["speed", "dependent_select", false, false],
        // Task #113: static select, All Access ("full") by default.
        ["codexAccess", "select", false, false],
        ["envVars", "string_map", false, true],
      ],
      capabilities: ["select.custom_value"],
    },
    grok: {
      fields: [
        ["model", "select", true, false],
        ["reasoningEffort", "derived_select", false, false],
        ["envVars", "string_map", false, true],
      ],
      capabilities: [],
    },
  } as const;
  for (const [runtime, expected] of Object.entries(expectations)) {
    const form = buildRuntimeFormV2(runtime);
    const parsed = parseRuntimeFormV2(wire(form));
    assert.ok(parsed, runtime);
    assert.deepEqual(parsed.fields.map((field) => [field.key, field.kind, field.required, field.advanced]), expected.fields, runtime);
    assert.deepEqual(parsed.requiredClientCapabilities, expected.capabilities, runtime);
    assert.deepEqual(parsed.blockingFieldKeys, [], runtime);
    assert.deepEqual(parsed.fields.find((field) => field.key === "reasoningEffort")?.derivedFrom, {
      key: "model", attribute: "supportedReasoningEfforts", defaultAttribute: "defaultReasoningEffort",
    }, runtime);
    assert.deepEqual(parsed.fields.find((field) => field.key === "reasoningEffort")?.choices, reasoningEffortChoices(), runtime);
    assert.deepEqual(runtimeFormV2Entry(runtime)!.validateProjection(), [], runtime);
    // A v2-only form: the v1 routes and the admission row's v1 ref never see it.
    assert.equal(runtimeFormV1Entry(runtime), null, runtime);
  }
});

test("effort choices carry exactly the legacy web picker's English labels and descriptions", () => {
  const messages = en as Record<string, string>;
  const choices = reasoningEffortChoices();
  assert.deepEqual(Object.keys(choices), REASONING_EFFORTS.map((effort) => effort.id));
  for (const effort of REASONING_EFFORTS) {
    assert.deepEqual(choices[effort.id], {
      label: messages[`agent.reasoningEffort.${effort.id}`],
      description: messages[`agent.reasoningEffort.${effort.id}Description`],
    }, effort.id);
  }
});

// ── Option sources: status per the probe outcome ──

function sourceContext(detect: () => Promise<RuntimeModelSourceOutcome>, routing: "confirmed_local" | "handled" | "not_routed" = "confirmed_local", sourceId = "model") {
  const calls: string[] = [];
  const context = {
    sourceId,
    machineId: "machine-1",
    machine: {},
    agentOrchestrator: {
      detectMachineRuntimeModels: async (_machineId: string, runtime: string) => {
        calls.push(runtime);
        return detect();
      },
      detectMachineRuntimeModelsWithAuthority: async () => { throw new Error("not used"); },
    },
    routeToComputer: async () => routing,
  } as unknown as RuntimeFormOptionSourceContext;
  return { context, calls };
}

async function resolvedSource(runtime: string, detect: () => Promise<RuntimeModelSourceOutcome>, routing?: "confirmed_local" | "handled" | "not_routed") {
  const resolution = await runtimeFormV2Entry(runtime)!.resolveOptionSource(sourceContext(detect, routing).context);
  assert.equal(resolution.kind, "source");
  return wire((resolution as { source: unknown }).source);
}

const LIVE: RuntimeModelInfo[] = [
  { id: "gpt-live-a", label: "Live A", supportedReasoningEfforts: ["low", "medium", "max"], defaultReasoningEffort: "medium" },
  { id: "gpt-5.5", label: "GPT-5.5 (live)" },
];

/** Every probe outcome, with the reason and retryable the contract table assigns. */
const NON_LIVE_CASES: Array<[string, () => Promise<RuntimeModelSourceOutcome>, string, boolean, ("not_routed" | undefined)?]> = [
  ["missing_config", async () => ({ kind: "missing_config" }), "missing_config", false],
  ["no_models", async () => ({ kind: "no_models" }), "no_models", true],
  ["live but empty", async () => ({ kind: "live", value: { models: [] } }), "no_models", true],
  ["unsupported", async () => ({ kind: "unsupported" }), "unsupported", false],
  ["error detect_timeout", async () => ({ kind: "error", retryable: true, code: "detect_timeout" }), "probe_timeout", true],
  ["error computer_offline", async () => ({ kind: "error", retryable: true, code: "computer_offline" }), "machine_offline", true],
  ["error detect_failed", async () => ({ kind: "error", retryable: false, code: "detect_failed" }), "probe_failed", true],
  ["error runtime_not_found", async () => ({ kind: "error", retryable: true, code: "runtime_not_found" }), "probe_failed", true],
  ["error without code", async () => ({ kind: "error", retryable: true }), "probe_failed", true],
  ["server wait timed out", async () => { throw new RouteFailureError("daemon_timeout", "timed out"); }, "probe_timeout", true],
  ["machine socket not ready", async () => { throw new RouteFailureError("daemon_offline", "offline"); }, "machine_offline", true],
  ["probe threw", async () => { throw new Error("boom"); }, "probe_failed", true],
  ["not routed to this replica", async () => { throw new Error("must not probe"); }, "machine_offline", true, "not_routed"],
];

test("status per probe outcome: live has no reason; every non-live outcome falls back to the bundled list with the table's reason and retryable", async () => {
  for (const runtime of ["codex", "grok"]) {
    const live = await resolvedSource(runtime, async () => ({ kind: "live", value: { models: LIVE, default: "gpt-5.5" } }));
    assert.equal(live.status, "live", runtime);
    assert.equal("reason" in live, false, runtime);
    assert.equal("retryable" in live, false, runtime);
    assert.equal(live.defaultValue, "gpt-5.5");
    assert.deepEqual((live.options as Array<{ value: string }>).map((option) => option.value), ["gpt-live-a", "gpt-5.5"]);
    assert.equal(live.customValueAllowed, runtime === "codex" ? true : undefined, runtime);

    for (const [label, detect, reason, retryable, routing] of NON_LIVE_CASES) {
      const source = await resolvedSource(runtime, detect, routing);
      assert.equal(source.status, "fallback", `${runtime} ${label}`);
      assert.equal(source.reason, reason, `${runtime} ${label}`);
      assert.equal(source.retryable, retryable, `${runtime} ${label}`);
      assert.deepEqual(
        (source.options as Array<{ value: string }>).map((option) => option.value),
        (RUNTIME_MODELS[runtime] ?? []).map((model) => model.id),
        `${runtime} ${label}: the bundled list, as legacy offers`,
      );
      // With no live list the Computer's Codex version is unknown: preselect the
      // no-model default (GPT-6.2 Sol), not the first entry (GPT-6.3 Astra needs
      // Codex >= 0.177.3, #oar-raft:#112). Other runtimes: the first entry.
      assert.equal(source.defaultValue, runtime === "codex" ? "gpt-6.2-sol" : RUNTIME_MODELS[runtime]![0]!.id, `${runtime} ${label}`);
      if (runtime === "codex") assert.equal(RUNTIME_MODELS.codex![0]!.id, "gpt-6.3-astra", "6.3 stays first in the list");
    }
    const replayed = await runtimeFormV2Entry(runtime)!.resolveOptionSource(sourceContext(async () => { throw new Error("no"); }, "handled").context);
    assert.deepEqual(replayed, { kind: "handled" });
    const unknown = await runtimeFormV2Entry(runtime)!.resolveOptionSource(sourceContext(async () => { throw new Error("no"); }, "confirmed_local", "provider").context);
    assert.deepEqual(unknown, { kind: "source", source: null });
  }
});

test("the reason table covers every contract reason, and each mapping helper follows it", () => {
  assert.deepEqual(Object.keys(RUNTIME_FORM_V2_REASON_RETRYABLE).sort(), [...RUNTIME_FORM_V2_OPTION_SOURCE_REASONS].sort());
  assert.equal(optionSourceReasonForOutcome({ kind: "live", value: { models: LIVE } }), null);
  // #oar-raft:#20: a signed-out or too-old CLI is said as such, not "could not list".
  assert.equal(optionSourceReasonForOutcome({ kind: "error", retryable: true, code: "runtime_not_authenticated" }), "not_signed_in");
  assert.equal(optionSourceReasonForOutcome({ kind: "error", retryable: true, code: "protocol_unsupported" }), "runtime_outdated");
  assert.equal(optionSourceReasonForOutcome({ kind: "error", retryable: true, code: "detect_failed" }), "probe_failed");
  assert.equal(optionSourceReasonForOutcome({ kind: "error", retryable: true }), "probe_failed");
  assert.equal(optionSourceReasonForProbeError(new RouteFailureError("daemon_timeout", "t")), "probe_timeout");
  assert.equal(optionSourceReasonForProbeError(new RouteFailureError("daemon_offline", "o")), "machine_offline");
  assert.equal(optionSourceReasonForProbeError(new Error("x")), "probe_failed");
  assert.equal(optionSourceReasonForProbeError(undefined), "probe_failed");
});

test("no bundled list to fall back on: unavailable with no options", () => {
  for (const reason of RUNTIME_FORM_V2_OPTION_SOURCE_REASONS) {
    const source = wire(reasoningModelOptionSource("codex", [], undefined, reason, { customModel: true }));
    assert.equal(source.status, "unavailable", reason);
    assert.deepEqual(source.options, [], reason);
    assert.equal(source.defaultValue, "", reason);
    assert.equal(source.reason, reason);
    assert.equal(source.retryable, RUNTIME_FORM_V2_REASON_RETRYABLE[reason], reason);
  }
});

test("per source, the worst status wins: unavailable > fallback > live", () => {
  const statuses: RuntimeFormV2OptionSourceStatus[] = ["live", "fallback", "unavailable"];
  for (const a of statuses) {
    for (const b of statuses) {
      const expected = statuses[Math.max(statuses.indexOf(a), statuses.indexOf(b))];
      assert.equal(worseRuntimeFormV2OptionSourceStatus(a, b), expected, `${a} vs ${b}`);
    }
  }
});

test("every model option carries its efforts, resolved exactly like the legacy web picker", async () => {
  for (const runtime of ["codex", "grok"]) {
    const liveModels: RuntimeModelInfo[] = [
      ...LIVE,
      // A live entry without efforts for a bundled model: the bundled declaration applies.
      { id: RUNTIME_MODELS[runtime]![0]!.id, label: "Bundled first, live" },
      // Unknown effort ids: only Codex passes a well-formed one through (#oar-raft:#117); an
      // id outside the bound is never offered.
      { id: "odd", label: "Odd", supportedReasoningEfforts: ["turbo", "Turbo Mode", "high"], defaultReasoningEffort: "turbo" },
    ];
    const lists = [
      await resolvedSource(runtime, async () => ({ kind: "live", value: { models: liveModels } })),
      await resolvedSource(runtime, async () => ({ kind: "missing_config" })),
    ];
    for (const source of lists) {
      const models = source.status === "live" ? liveModels : RUNTIME_MODELS[runtime]!;
      for (const option of source.options as Array<{ value: string; supportedReasoningEfforts?: string[]; defaultReasoningEffort?: string }>) {
        const legacy = reasoningEffortOptionsForModel(runtime, option.value, models).map((effort) => effort.value);
        assert.ok(option.supportedReasoningEfforts && option.supportedReasoningEfforts.length > 0, `${runtime} ${option.value} carries efforts`);
        assert.deepEqual(option.supportedReasoningEfforts, legacy, `${runtime} ${option.value}`);
      }
    }
    const liveOptions = lists[0]!.options as Array<{ value: string; supportedReasoningEfforts: string[]; defaultReasoningEffort?: string }>;
    assert.deepEqual(liveOptions.find((option) => option.value === "gpt-live-a"), {
      value: "gpt-live-a", label: "Live A", supportedReasoningEfforts: ["low", "medium", "max"], defaultReasoningEffort: "medium",
    });
    // No declared set: the BASE efforts and no default (the runtime's own default applies).
    const undeclared = liveOptions.find((option) => option.value === "gpt-5.5");
    assert.deepEqual(undeclared?.supportedReasoningEfforts, [...BASE_REASONING_EFFORTS], runtime);
    assert.equal(undeclared && "defaultReasoningEffort" in undeclared, false, runtime);
    const odd = liveOptions.find((option) => option.value === "odd");
    if (runtime === "codex") {
      assert.deepEqual(odd?.supportedReasoningEfforts, ["turbo", "high"], "codex: the live list's declared order, the unknown level under its id");
      assert.equal(odd?.defaultReasoningEffort, "turbo");
    } else {
      assert.deepEqual(odd?.supportedReasoningEfforts, ["high"], runtime);
      assert.equal(odd?.defaultReasoningEffort, undefined, "a default outside the set is dropped");
    }
  }
  // Codex GPT-5.6 Luna declares no ultra; Sol does.
  const codexFallback = (await resolvedSource("codex", async () => ({ kind: "unsupported" }))).options as Array<{ value: string; supportedReasoningEfforts: string[]; defaultReasoningEffort?: string }>;
  assert.deepEqual(codexFallback.find((option) => option.value === "gpt-5.6-luna")?.supportedReasoningEfforts, ["low", "medium", "high", "xhigh", "max"]);
  assert.equal(codexFallback.find((option) => option.value === "gpt-5.6-sol")?.defaultReasoningEffort, "medium");
  assert.deepEqual(codexFallback.find((option) => option.value === "gpt-5.5")?.supportedReasoningEfforts, [...BASE_REASONING_EFFORTS]);
});

// ── Forms without the capability keep their option-source behaviour ──

// Runtimes whose model source keeps the pre-status body (no probe status);
// every other model source says whether it is live (`option_source.status`,
// always on, never listed).
const UNPROBED_MODEL_RUNTIMES = new Set(["opencode", "kimi", "gemini"]);

test("no form lists choice.labels or option_source.status; status follows the probe, customValueAllowed the listed capability", async () => {
  const outcomes: Array<[() => Promise<RuntimeModelSourceOutcome>, ("not_routed" | undefined)?]> = [
    [async () => ({ kind: "live", value: { models: LIVE } })],
    ...NON_LIVE_CASES.map(([, detect, , , routing]) => [detect, routing] as [() => Promise<RuntimeModelSourceOutcome>, ("not_routed" | undefined)?]),
  ];
  for (const runtime of runtimeFormV2RuntimeIds()) {
    const entry = runtimeFormV2Entry(runtime)!;
    const form = buildRuntimeFormV2(runtime);
    const capabilities = new Set(form.requiredClientCapabilities ?? []);
    const localization = form.uiSchema?.localization ?? {};
    assert.equal(capabilities.has("choice.labels"), false, `${runtime}: choice.labels is never required`);
    assert.equal(capabilities.has("option_source.status"), false, `${runtime}: option_source.status is never required`);
    for (const copy of Object.values(localization)) {
      if (copy && "choices" in copy) assert.equal(typeof copy.choices, "object", `${runtime}: choices`);
    }
    for (const sourceId of Object.keys(form.optionSources ?? {})) {
      for (const [detect, routing] of outcomes) {
        const context = sourceContext(detect, routing, sourceId).context;
        (context.agentOrchestrator as unknown as Record<string, unknown>).detectMachineRuntimeModelsWithAuthority = async () => {
          throw new RouteFailureError("daemon_offline", "offline");
        };
        let resolution;
        try {
          resolution = await entry.resolveOptionSource(context);
        } catch {
          continue; // builtin's catalog error stays a typed 409, as before
        }
        if (resolution.kind !== "source" || !resolution.source) continue;
        const source = resolution.source as unknown as Record<string, unknown>;
        for (const key of ["status", "reason", "retryable"]) {
          if (UNPROBED_MODEL_RUNTIMES.has(runtime)) assert.equal(key in source, false, `${runtime}/${sourceId}: ${key}`);
        }
        if (!capabilities.has("select.custom_value")) assert.equal("customValueAllowed" in source, false, `${runtime}/${sourceId}: customValueAllowed`);
        // A probed model source always carries status; customValueAllowed
        // whenever the form lists select.custom_value. A
        // static source (Claude's provider select) has no probe to report on and
        // never allows a typed value (status omitted, customValueAllowed false).
        if (sourceId === "speed") {
          // #wg-runtime-form:#27: Codex's speed follows the model probe.
          assert.ok(typeof source.status === "string", `${runtime}/${sourceId}: status`);
        } else if (sourceId === "model") {
          if (!UNPROBED_MODEL_RUNTIMES.has(runtime)) assert.ok(typeof source.status === "string", `${runtime}/${sourceId}: status`);
          assert.equal(source.customValueAllowed === true, capabilities.has("select.custom_value"), `${runtime}/${sourceId}: customValueAllowed`);
        } else {
          assert.equal("status" in source, false, `${runtime}/${sourceId}: a static source has no status`);
          assert.notEqual(source.customValueAllowed, true, `${runtime}/${sourceId}: no typed value`);
        }
      }
    }
  }
});

// ── Submit: the legacy runtimeConfig ──

function legacy(runtime: string, input: { model: string; custom?: boolean; fast?: boolean; effort?: ReasoningEffort | null; envVars?: Record<string, string> | null }) {
  return buildRuntimeConfig({
    runtime,
    model: input.model,
    customModelMode: input.custom === true,
    customModelName: input.custom ? input.model : undefined,
    providerMode: "default",
    providerApiUrl: "",
    providerApiKey: "",
    fastMode: input.fast === true,
    reasoningEffort: input.effort ?? null,
    envVars: input.envVars ?? null,
    command: "",
  });
}

function submitted(runtime: string, values: Record<string, unknown>, options: Parameters<typeof buildRuntimeConfigFromFormValues>[2] = {}) {
  const built = buildRuntimeConfigFromFormValues(runtime, values, options);
  assert.ok(built.ok, JSON.stringify(built));
  return built.runtimeConfig;
}

function assertSameAsLegacy(v2: Record<string, unknown>, expected: RuntimeConfig, message: string) {
  const parsed = parseRuntimeConfig({ runtimeConfig: v2 });
  assert.ok(parsed.ok, message);
  assert.equal(JSON.stringify(parsed.config), JSON.stringify(expected), message);
}

test("codex and grok: v2 values assemble exactly the legacy runtimeConfig, create and edit", () => {
  const cases: Array<[string, Record<string, unknown>, Parameters<typeof legacy>[1]]> = [
    ["codex", { model: "gpt-5.6-sol", reasoningEffort: "ultra", fastMode: true, envVars: { K: "v" } }, { model: "gpt-5.6-sol", effort: "ultra", fast: true, envVars: { K: "v" } }],
    ["codex", { model: "gpt-5.6-luna", reasoningEffort: "max", fastMode: false, envVars: {} }, { model: "gpt-5.6-luna", effort: "max" }],
    ["codex", { model: "gpt-5.5", reasoningEffort: null, fastMode: false }, { model: "gpt-5.5" }],
    ["codex", { model: "gpt-5.5", reasoningEffort: "", fastMode: true }, { model: "gpt-5.5", fast: true }],
    // Custom model: a typed value that is not listed.
    ["codex", { model: "my-org/codex-custom", reasoningEffort: "high", fastMode: false }, { model: "my-org/codex-custom", custom: true, effort: "high" }],
    ["codex", { model: "  my-org/padded  ", reasoningEffort: null, fastMode: true }, { model: "my-org/padded", custom: true, fast: true }],
    ["grok", { model: "grok-4.5", reasoningEffort: "high", envVars: { G: "1" } }, { model: "grok-4.5", effort: "high", envVars: { G: "1" } }],
    ["grok", { model: "grok-composer-2.5-fast", reasoningEffort: "" }, { model: "grok-composer-2.5-fast" }],
    // Grok has no custom model: an unlisted value is still a preset, as legacy sends it.
    ["grok", { model: "grok-live-only", reasoningEffort: "low" }, { model: "grok-live-only", effort: "low" }],
  ];
  for (const [runtime, values, legacyInput] of cases) {
    for (const editing of [false, true]) {
      assertSameAsLegacy(submitted(runtime, values, { editing }), legacy(runtime, legacyInput), `${runtime} ${JSON.stringify(values)} editing=${editing}`);
    }
  }
  // Grok has no fast mode field: a stray value is ignored like legacy (fast mode is Codex/Claude only).
  assertSameAsLegacy(submitted("grok", { model: "grok-4.5", fastMode: true }), legacy("grok", { model: "grok-4.5" }), "grok fastMode ignored");
  assert.deepEqual(submitted("codex", { model: "gpt-5.5", fastMode: true, envVars: { K: "v" } }), {
    version: RUNTIME_CONFIG_VERSION,
    runtime: "codex",
    model: { kind: "preset", id: "gpt-5.5" },
    mode: { kind: "fast" },
    reasoningEffort: null,
    envVars: { K: "v" },
  });
});

test("edit values round-trip the stored config: preset, custom model, fast mode, effort", () => {
  const stored: RuntimeConfig[] = [
    legacy("codex", { model: "gpt-5.6-sol", effort: "xhigh", fast: true, envVars: { KEEP: "1" } }),
    legacy("codex", { model: "my-org/custom", custom: true, effort: "low" }),
    legacy("codex", { model: "gpt-5.5" }),
    legacy("grok", { model: "grok-4.5", effort: "medium", envVars: { G: "1" } }),
  ];
  for (const config of stored) {
    const values = runtimeFormValuesFromRuntimeConfig(config);
    assert.ok(values, config.runtime);
    assert.equal("fastMode" in values, config.runtime === "codex", config.runtime);
    assertSameAsLegacy(submitted(config.runtime, values, { editing: true, existing: config }), config, JSON.stringify(config));
  }
  assert.deepEqual(runtimeFormValuesFromRuntimeConfig(stored[1]!), { model: "my-org/custom", reasoningEffort: "low", fastMode: false, speed: "", codexAccess: "full", envVars: {} });
});

test("task #113: the Codex access select maps to runtimeConfig.codexAccess; All Access stores nothing; an edit without the field keeps the stored choice", () => {
  assert.equal("codexAccess" in submitted("codex", { model: "gpt-5.5" }), false);
  assert.equal("codexAccess" in submitted("codex", { model: "gpt-5.5", codexAccess: "full" }), false);
  assert.equal(submitted("codex", { model: "gpt-5.5", codexAccess: "auto" }).codexAccess, "auto");
  assert.equal(submitted("codex", { model: "gpt-5.5", codexAccess: "inherit" }).codexAccess, "inherit");
  assert.deepEqual(buildRuntimeConfigFromFormValues("codex", { model: "m", codexAccess: "danger-full-access" }), { ok: false, issue: { code: "invalid_codex_access", pointer: "/formValues/codexAccess" } });
  const auto = normalized("codex", { model: "gpt-5.5", codexAccess: "auto" });
  assert.equal(runtimeFormValuesFromRuntimeConfig(auto)?.codexAccess, "auto");
  // An edit that sends no codexAccess keeps the stored one; an explicit "full" clears it.
  assert.equal(submitted("codex", { model: "gpt-5.5" }, { editing: true, existing: auto }).codexAccess, "auto");
  assert.equal("codexAccess" in submitted("codex", { model: "gpt-5.5", codexAccess: "full" }, { editing: true, existing: auto }), false);
  // Other runtimes have no such field and never produce one.
  assert.equal("codexAccess" in submitted("grok", { model: "grok-4.5", codexAccess: "auto" }), false);
});

test("codex/grok submit errors point at the field", () => {
  for (const runtime of ["codex", "grok"]) {
    assert.deepEqual(buildRuntimeConfigFromFormValues(runtime, { model: " " }), { ok: false, issue: { code: "model_required", pointer: "/formValues/model" } });
    assert.deepEqual(buildRuntimeConfigFromFormValues(runtime, { model: "m", reasoningEffort: 3 }), { ok: false, issue: { code: "invalid_reasoning_effort", pointer: "/formValues/reasoningEffort" } });
  }
  assert.deepEqual(buildRuntimeConfigFromFormValues("codex", { model: "m", fastMode: "yes" }), { ok: false, issue: { code: "invalid_boolean", pointer: "/formValues/fastMode" } });
  // An effort outside the vocabulary (and, for Codex, outside the pass-through bound) fails the ordinary validation (a 400 the route points at /formValues/reasoningEffort).
  const parsed = parseRuntimeConfig({ runtimeConfig: submitted("codex", { model: "gpt-5.5", reasoningEffort: "Turbo Mode" }) });
  assert.equal(parsed.ok, false);
});

// ── Submit: the live model list decides what the bundled one cannot ──

function normalized(runtime: string, values: Record<string, unknown>): RuntimeConfig {
  const parsed = parseRuntimeConfig({ runtimeConfig: submitted(runtime, values) });
  assert.ok(parsed.ok);
  return parsed.config;
}

async function reconcile(runtime: string, values: Record<string, unknown>, detect: () => Promise<RuntimeModelSourceOutcome>, machineId: string | null = "machine-1") {
  const probes: string[] = [];
  const result = await reconcileRuntimeFormV2SubmissionWithLiveModels({
    runtimeConfig: normalized(runtime, values),
    submittedReasoningEffort: submitted(runtime, values).reasoningEffort,
    machineId,
    detect: async (_machineId, probed) => {
      probes.push(probed);
      return detect();
    },
  });
  return { result, probes };
}

const liveList = (models: RuntimeModelInfo[]) => async (): Promise<RuntimeModelSourceOutcome> => ({ kind: "live", value: { models } });

test("an effort the live list offers for a live-only model is kept (the static rule alone would drop it)", async () => {
  // Grok: a model the bundled list does not know gets the BASE efforts from the
  // static rule, so `max` is normalized away before the live check.
  const grokValues = { model: "grok-live-only", reasoningEffort: "max" };
  assert.equal(normalized("grok", grokValues).reasoningEffort, null, "static rule: dropped");
  const grok = await reconcile("grok", grokValues, liveList([{ id: "grok-live-only", label: "Live", supportedReasoningEfforts: ["low", "max"] }]));
  assert.equal(grok.result.kind, "updated");
  const grokConfig = (grok.result as { runtimeConfig: RuntimeConfig }).runtimeConfig;
  assert.equal(grokConfig.reasoningEffort, "max");
  assert.deepEqual(grokConfig.model, { kind: "preset", id: "grok-live-only" });
  assert.deepEqual(grok.probes, ["grok"]);

  // Codex: a model only the live list names is stored as a preset (legacy
  // picks it from the live list), with the live-offered effort.
  const codex = await reconcile("codex", { model: "gpt-7-live", reasoningEffort: "ultra" }, liveList([
    { id: "gpt-7-live", label: "GPT-7", supportedReasoningEfforts: ["medium", "ultra"], defaultReasoningEffort: "medium" },
  ]));
  assert.equal(codex.result.kind, "updated");
  const codexConfig = (codex.result as { runtimeConfig: RuntimeConfig }).runtimeConfig;
  assert.deepEqual(codexConfig.model, { kind: "preset", id: "gpt-7-live" });
  assert.equal(codexConfig.reasoningEffort, "ultra");
  assert.ok(parseRuntimeConfig({ runtimeConfig: codexConfig }).ok, "the reconciled config is still a valid config");
});

test("Codex `persistent` is offered after ultra where the live list declares it, stored in runtimeConfig only (#oar-raft:#114)", async () => {
  // Codex 0.177.3 lists it for GPT-6.3 Astra only, after ultra.
  const liveModels: RuntimeModelInfo[] = [
    { id: "gpt-6.3-astra", label: "GPT-6.3 Astra", supportedReasoningEfforts: ["low", "medium", "high", "xhigh", "max", "ultra", "persistent"], defaultReasoningEffort: "low" },
    { id: "gpt-6.2-sol", label: "GPT-6.2 Sol", supportedReasoningEfforts: ["low", "medium", "high", "xhigh", "max", "ultra"], defaultReasoningEffort: "low" },
  ];
  assert.equal(reasoningEffortOptionsForModel("codex", "gpt-6.3-astra", liveModels).at(-1)?.value, "persistent");
  assert.equal(reasoningEffortOptionsForModel("codex", "gpt-6.2-sol", liveModels).some((effort) => effort.value === "persistent"), false);

  const astra = await reconcile("codex", { model: "gpt-6.3-astra", reasoningEffort: "persistent" }, liveList(liveModels));
  assert.equal(astra.result.kind, "updated");
  const astraConfig = (astra.result as { runtimeConfig: RuntimeConfig }).runtimeConfig;
  assert.equal(astraConfig.reasoningEffort, "persistent");
  assert.ok(parseRuntimeConfig({ runtimeConfig: astraConfig }).ok, "the reconciled config is still a valid config");

  const sol = await reconcile("codex", { model: "gpt-6.2-sol", reasoningEffort: "persistent" }, liveList(liveModels));
  assert.deepEqual(sol.result, { kind: "rejected", issue: { code: "reasoning_effort_not_supported", pointer: "/formValues/reasoningEffort" } });
});

test("Codex passes through a level the live list declares that Raft has no copy for, under its own id (#oar-raft:#117)", async () => {
  const liveModels: RuntimeModelInfo[] = [{
    id: "gpt-6.3-astra",
    label: "GPT-6.3 Astra",
    // `turbo` is new to Raft; the rest are not ids a Computer may hand the form.
    supportedReasoningEfforts: ["low", "high", "turbo", "Turbo", "<b>x</b>", "a".repeat(33), "turbo"],
    defaultReasoningEffort: "turbo",
  }];
  const source = await resolvedSource("codex", liveList(liveModels));
  const option = (source.options as Array<Record<string, unknown>>).find((candidate) => candidate.value === "gpt-6.3-astra")!;
  // Known levels in catalog order, then the unknown one once, bounded like a live applied effort.
  assert.deepEqual(option.supportedReasoningEfforts, ["low", "high", "turbo"]);
  assert.equal(option.defaultReasoningEffort, "turbo");
  // The web's bulk picker shows it under its own id.
  assert.deepEqual(reasoningEffortOptionsForModel("codex", "gpt-6.3-astra", liveModels).at(-1), { value: "turbo", label: "turbo" });

  const chosen = await reconcile("codex", { model: "gpt-6.3-astra", reasoningEffort: "turbo" }, liveList(liveModels));
  assert.equal(chosen.result.kind, "updated");
  const config = (chosen.result as { runtimeConfig: RuntimeConfig }).runtimeConfig;
  assert.equal(config.reasoningEffort, "turbo");
  assert.ok(parseRuntimeConfig({ runtimeConfig: config }).ok, "the reconciled config is still a valid config");

  // Declared for another model only: refused for this one.
  const other = await reconcile("codex", { model: "gpt-6.2-sol", reasoningEffort: "turbo" }, liveList([
    ...liveModels,
    { id: "gpt-6.2-sol", label: "GPT-6.2 Sol", supportedReasoningEfforts: ["low", "high"] },
  ]));
  assert.deepEqual(other.result, { kind: "rejected", issue: { code: "reasoning_effort_not_supported", pointer: "/formValues/reasoningEffort" } });

  // Only Codex passes levels through; an id outside the bound never parses.
  assert.equal(parseRuntimeConfig({ runtimeConfig: submitted("grok", { model: "grok-live-only", reasoningEffort: "turbo" }) }).ok, false);
  assert.equal(parseRuntimeConfig({ runtimeConfig: submitted("codex", { model: "gpt-6.3-astra", reasoningEffort: "Turbo" }) }).ok, false);
});

test("Codex offers a live model's levels in its declared order, with the runtime's copy for the ones Raft has none for (#oar-raft:#117)", async () => {
  const liveModels: RuntimeModelInfo[] = [{
    id: "gpt-6.3-astra",
    label: "GPT-6.3 Astra",
    supportedReasoningEfforts: ["high", "persistent", "turbo", "low", "zoom", "calm"],
    defaultReasoningEffort: "low",
    reasoningEffortDetails: [
      // A known level keeps Raft's copy whatever the runtime says.
      { id: "high", label: "Codex High", description: "Codex's own high" },
      { id: "turbo", label: "Turbo", description: "Fast and shallow" },
      // No name: the id is the label.
      { id: "zoom", description: `Zooms ${"z".repeat(400)}` },
      // Untrusted wire: a malformed id and a level the model does not declare are ignored.
      { id: "Bad Id", label: "Bad" },
      { id: "warp", label: "Warp" },
    ],
  }, {
    id: "gpt-6.2-sol",
    label: "GPT-6.2 Sol",
    supportedReasoningEfforts: ["warp", "turbo"],
    // Per field, so the first model's copy for turbo wins; warp comes from this one.
    reasoningEffortDetails: [{ id: "turbo", label: "Second turbo", description: "second" }, { id: "warp", label: "Warp" }],
  }, {
    // A well-formed id that names an Object.prototype member is just a level.
    id: "gpt-odd",
    label: "Odd",
    supportedReasoningEfforts: ["constructor"],
    reasoningEffortDetails: [{ id: "constructor", label: "Build" }],
  }];

  const source = await resolvedSource("codex", liveList(liveModels));
  const astra = (source.options as Array<Record<string, unknown>>).find((option) => option.value === "gpt-6.3-astra")!;
  assert.deepEqual(astra.supportedReasoningEfforts, ["high", "persistent", "turbo", "low", "zoom", "calm"], "declared order, known and unknown alike");
  assert.equal(astra.defaultReasoningEffort, "low");

  // v3 (what clients read): the dependent effort source follows the same order.
  const form = buildRuntimeFormV2("codex");
  const v3 = await resolveRuntimeFormV3OptionSource(form, { ...sourceContext(liveList(liveModels)).context, sourceId: "reasoningEffort" });
  const v3Options = (v3 as { source: { optionsByValue: Record<string, Array<{ value: string }>> } }).source.optionsByValue["gpt-6.3-astra"]!;
  assert.deepEqual(v3Options.map((option) => option.value), ["", "high", "persistent", "turbo", "low", "zoom", "calm"]);

  // The served definition's copy: Raft's for known levels, the runtime's for the others.
  const served = withPassthroughReasoningEffortCopy(form, "codex", liveModels);
  const choices = served.uiSchema!.localization!.reasoningEffort!.choices!;
  assert.deepEqual(choices.high, reasoningEffortChoices().high);
  assert.deepEqual(choices.persistent, reasoningEffortChoices().persistent);
  assert.deepEqual(choices.turbo, { label: "Turbo", description: "Fast and shallow" });
  assert.equal(choices.zoom!.label, "zoom");
  assert.ok(choices.zoom!.description!.startsWith("Zooms z") && choices.zoom!.description!.length <= 200);
  assert.deepEqual(choices.warp, { label: "Warp" });
  assert.deepEqual(Object.getOwnPropertyDescriptor(choices, "constructor")?.value, { label: "Build" });
  // No copy from the runtime: no key, so the client shows the option's own label (the id).
  assert.equal(Object.hasOwn(choices, "calm"), false);
  assert.equal(Object.hasOwn(choices, "Bad Id"), false);
  // A client parses it and reads the runtime's copy (choice.labels: the label wins over the option's own).
  assert.deepEqual(parseRuntimeFormV2(wire(served))?.fields.find((field) => field.key === "reasoningEffort")?.choices?.turbo, choices.turbo);
  // The input form is untouched; other runtimes and no live list leave it as it is.
  assert.equal(Object.hasOwn(form.uiSchema!.localization!.reasoningEffort!.choices!, "turbo"), false);
  assert.equal(withPassthroughReasoningEffortCopy(form, "codex", []), form);
  const grok = buildRuntimeFormV2("grok");
  assert.equal(withPassthroughReasoningEffortCopy(grok, "grok", liveModels), grok);

  // The web's bulk picker: the same order, Raft's copy for known levels, the runtime's name else the id.
  assert.deepEqual(reasoningEffortOptionsForModel("codex", "gpt-6.3-astra", liveModels), [
    { value: "high", labelId: "agent.reasoningEffort.high", descriptionId: "agent.reasoningEffort.highDescription" },
    { value: "persistent", labelId: "agent.reasoningEffort.persistent", descriptionId: "agent.reasoningEffort.persistentDescription" },
    { value: "turbo", label: "Turbo" },
    { value: "low", labelId: "agent.reasoningEffort.low", descriptionId: "agent.reasoningEffort.lowDescription" },
    { value: "zoom", label: "zoom" },
    { value: "calm", label: "calm" },
  ]);

  // The bundled fallback keeps catalog order.
  const fallback = await resolvedSource("codex", async () => ({ kind: "unsupported" }));
  const catalog = REASONING_EFFORTS.map((effort) => effort.id as string);
  for (const option of fallback.options as Array<{ value: string; supportedReasoningEfforts: string[] }>) {
    const sorted = [...option.supportedReasoningEfforts].sort((a, b) => catalog.indexOf(a) - catalog.indexOf(b));
    assert.deepEqual(option.supportedReasoningEfforts, sorted, option.value);
  }
});

test("a pass-through level comes only from the Computer's live list: an older daemon or Codex is unaffected (#oar-raft:#117)", async () => {
  // The bundled catalog lists known levels only, so the fallback list never offers one.
  const known = new Set<string>(REASONING_EFFORTS.map((effort) => effort.id));
  for (const model of RUNTIME_MODELS.codex ?? []) {
    for (const effort of model.supportedReasoningEfforts ?? []) assert.ok(known.has(effort), `${model.id}: bundled ${effort}`);
  }
  // A Computer whose list does not declare it (an older Codex) never offers it.
  const older = await resolvedSource("codex", liveList([{ id: "gpt-6.3-astra", label: "GPT-6.3 Astra", supportedReasoningEfforts: ["low", "ultra"] }]));
  for (const option of older.options as Array<{ supportedReasoningEfforts?: string[] }>) {
    assert.equal(option.supportedReasoningEfforts?.includes("turbo") ?? false, false);
  }
  // Nothing to check it against (an older daemon's failed probe, no Computer):
  // newly chosen is refused, a resent saved one stays.
  const values = { model: "gpt-6.3-astra", reasoningEffort: "turbo" };
  const failed = async (): Promise<RuntimeModelSourceOutcome> => { throw new Error("probe failed"); };
  for (const machineId of ["machine-1", null]) {
    const fresh = await reconcile("codex", values, failed, machineId);
    assert.deepEqual(fresh.result, { kind: "rejected", issue: { code: "reasoning_effort_not_supported", pointer: "/formValues/reasoningEffort" } }, String(machineId));
  }
  const saved = normalized("codex", values);
  const kept = await reconcileRuntimeFormV2SubmissionWithLiveModels({
    runtimeConfig: saved,
    submittedReasoningEffort: "turbo",
    existing: saved,
    machineId: "machine-1",
    detect: failed,
  });
  assert.equal(kept.kind === "rejected", false);
  // A live list that does not name the selected model cannot vouch for it either.
  const unlisted = await reconcile("codex", values, liveList([{ id: "gpt-6.2-sol", label: "GPT-6.2 Sol", supportedReasoningEfforts: ["low", "turbo"] }]));
  assert.deepEqual(unlisted.result, { kind: "rejected", issue: { code: "reasoning_effort_not_supported", pointer: "/formValues/reasoningEffort" } });
});

test("an effort the live list does not offer for the selected model is refused at /formValues/reasoningEffort", async () => {
  const cases: Array<[string, Record<string, unknown>, RuntimeModelInfo[]]> = [
    ["codex", { model: "gpt-5.6-sol", reasoningEffort: "ultra" }, [{ id: "gpt-5.6-sol", label: "Sol", supportedReasoningEfforts: ["low", "medium"] }]],
    // A live model without declared efforts, unknown to the bundle: BASE only.
    ["grok", { model: "grok-live-only", reasoningEffort: "max" }, [{ id: "grok-live-only", label: "Live" }]],
  ];
  for (const [runtime, values, models] of cases) {
    const { result } = await reconcile(runtime, values, liveList(models));
    assert.deepEqual(result, { kind: "rejected", issue: { code: "reasoning_effort_not_supported", pointer: "/formValues/reasoningEffort" } }, runtime);
  }
});

test("a live model that declares no efforts offers none, over the bundled set, like the legacy web picker", async () => {
  // gpt-5.6-sol is bundled with all six levels; this Computer says it takes none.
  const liveModels: RuntimeModelInfo[] = [{ id: "gpt-5.6-sol", label: "Sol (live)", supportedReasoningEfforts: [], defaultReasoningEffort: "medium" }];
  const source = await resolvedSource("codex", async () => ({ kind: "live", value: { models: liveModels } }));
  // reasoningEffortNone: the form says the model takes none instead of hiding the field (triage #492).
  assert.deepEqual(source.options, [{ value: "gpt-5.6-sol", label: "Sol (live)", supportedReasoningEfforts: [], reasoningEffortNone: true }]);
  assert.deepEqual(reasoningEffortOptionsForModel("codex", "gpt-5.6-sol", liveModels), []);

  const { result } = await reconcile("codex", { model: "gpt-5.6-sol", reasoningEffort: "ultra" }, liveList(liveModels));
  assert.deepEqual(result, { kind: "rejected", issue: { code: "reasoning_effort_not_supported", pointer: "/formValues/reasoningEffort" } });
});

test("without a live list naming the model the static rule stands; nothing to decide means no probe", async () => {
  const values = { model: "grok-live-only", reasoningEffort: "max" };
  for (const detect of [
    async (): Promise<RuntimeModelSourceOutcome> => ({ kind: "missing_config" }),
    async (): Promise<RuntimeModelSourceOutcome> => ({ kind: "error", retryable: true, code: "detect_timeout" }),
    async (): Promise<RuntimeModelSourceOutcome> => { throw new RouteFailureError("daemon_offline", "offline"); },
    liveList([]),
    liveList([{ id: "someone-else", label: "Other", supportedReasoningEfforts: ["max"] }]),
  ]) {
    const { result } = await reconcile("grok", values, detect);
    assert.deepEqual(result, { kind: "unchanged" });
  }
  // A custom Codex model the live list does not name stays custom, with its effort (custom models are not gated).
  const custom = await reconcile("codex", { model: "my-org/custom", reasoningEffort: "high" }, liveList(LIVE));
  assert.deepEqual(custom.result, { kind: "unchanged" });
  assert.equal(normalized("codex", { model: "my-org/custom", reasoningEffort: "high" }).reasoningEffort, "high");

  const noEffort = await reconcile("codex", { model: "gpt-5.5", reasoningEffort: null }, liveList(LIVE));
  assert.deepEqual(noEffort, { result: { kind: "unchanged" }, probes: [] });
  const noMachine = await reconcile("codex", { model: "gpt-5.5", reasoningEffort: "low" }, liveList(LIVE), null);
  assert.deepEqual(noMachine, { result: { kind: "unchanged" }, probes: [] });
  // Runtimes without a live-model hook are never probed here.
  const opencode = await reconcileRuntimeFormV2SubmissionWithLiveModels({
    runtimeConfig: normalized("opencode", { model: "default" }),
    submittedReasoningEffort: "high",
    machineId: "machine-1",
    detect: async () => { throw new Error("must not probe"); },
  });
  assert.deepEqual(opencode, { kind: "unchanged" });
});

test("antigravity model options say why an effort list is empty; an older Computer's unexplained one stays bare", () => {
  const models: RuntimeModelInfo[] = [
    { id: "agy-levels", label: "Levels", supportedReasoningEfforts: ["low", "high"], defaultReasoningEffort: "high" },
    { id: "agy-none", label: "None", supportedReasoningEfforts: [] },
    { id: "agy-unread", label: "Unread", reasoningEffortUnavailableReason: "Native catalog did not expose this model's effort menu." },
    // OAR 0.107 (an older Computer): no effort information at all.
    { id: "agy-old", label: "Old" },
  ];
  const source = wire(reasoningModelOptionSource("antigravity", models, undefined, null, { customModel: false }));
  assert.deepEqual(source.options, [
    { value: "agy-levels", label: "Levels", supportedReasoningEfforts: ["low", "high"], defaultReasoningEffort: "high" },
    { value: "agy-none", label: "None", supportedReasoningEfforts: [], reasoningEffortNone: true },
    { value: "agy-unread", label: "Unread", supportedReasoningEfforts: [], reasoningEffortUnavailableReason: "Native catalog did not expose this model's effort menu." },
    { value: "agy-old", label: "Old", supportedReasoningEfforts: [] },
  ]);
});

// ── #wg-runtime-form:#27/#31: Codex speed (mutually exclusive fastMode checkbox / speed menu) ──

const ASTRA_TIERS: RuntimeModelInfo = {
  id: "gpt-6.2-astra",
  label: "GPT-6.2-Astra",
  serviceTierChoices: [{ id: "priority", name: "Fast" }, { id: "ultrafast", name: "Ultrafast" }],
};
const SOL_ONE_TIER: RuntimeModelInfo = { id: "gpt-6.2-sol", label: "GPT-6.2-Sol", serviceTierChoices: [{ id: "priority", name: "Fast" }] };
const MINI_NO_FAST: RuntimeModelInfo = { id: "gpt-5-mini", label: "GPT-5 Mini", serviceTierChoices: [] };

test("speed: speed dropdown maps '' -> default, 'priority' -> primary fast, other id -> named tier; fastMode maps boolean when speed absent", () => {
  // Multi-tier speed dropdown (fastMode omitted by HIDE rule):
  assert.deepEqual(submitted("codex", { model: "gpt-6.2-astra", speed: "" }).mode, { kind: "default" });
  assert.deepEqual(submitted("codex", { model: "gpt-6.2-astra", speed: "priority" }).mode, { kind: "fast" });
  assert.deepEqual(submitted("codex", { model: "gpt-6.2-astra", speed: "ultrafast" }).mode, { kind: "fast", serviceTier: "ultrafast" });
  // Single-tier fastMode checkbox (speed omitted by SHOW rule):
  assert.deepEqual(submitted("codex", { model: "gpt-6.2-sol", fastMode: true }).mode, { kind: "fast" });
  assert.deepEqual(submitted("codex", { model: "gpt-6.2-sol", fastMode: false }).mode, { kind: "default" });
  // Zero-fast-tier model (neither field submitted):
  assert.deepEqual(submitted("codex", { model: "gpt-5-mini" }).mode, { kind: "default" });
  assert.deepEqual(buildRuntimeConfigFromFormValues("codex", { model: "m", speed: "Ultra Fast" }), {
    ok: false, issue: { code: "invalid_service_tier", pointer: "/formValues/speed" },
  });
  // Grok has no speed field: a stray value is ignored.
  assert.equal("serviceTier" in (submitted("grok", { model: "grok-4.5", speed: "ultrafast" }) as unknown as RuntimeConfig).mode, false);
  // Edit values populate both fields consistently for the stored mode.
  const storedUltra = submitted("codex", { model: "gpt-6.2-astra", speed: "ultrafast" }) as unknown as RuntimeConfig;
  assert.equal(runtimeFormValuesFromRuntimeConfig(storedUltra)!.speed, "ultrafast");
  assert.equal(runtimeFormValuesFromRuntimeConfig(storedUltra)!.fastMode, true);
  const storedFast = submitted("codex", { model: "gpt-6.2-astra", speed: "priority" }) as unknown as RuntimeConfig;
  assert.equal(runtimeFormValuesFromRuntimeConfig(storedFast)!.speed, "priority");
  assert.equal(runtimeFormValuesFromRuntimeConfig(storedFast)!.fastMode, true);
  const storedDefault = submitted("codex", { model: "gpt-6.2-astra", speed: "" }) as unknown as RuntimeConfig;
  assert.equal(runtimeFormValuesFromRuntimeConfig(storedDefault)!.speed, "");
  assert.equal(runtimeFormValuesFromRuntimeConfig(storedDefault)!.fastMode, false);
});

test("speed: offline edit (speed absent) keeps saved named tier while model and fastMode stay on, clears on fastMode=false or model switch", () => {
  const existing = submitted("codex", { model: "gpt-6.2-astra", speed: "ultrafast" }) as unknown as RuntimeConfig;
  const edit = { editing: true, existing };
  assert.deepEqual(submitted("codex", { model: "gpt-6.2-astra", fastMode: true }, edit).mode, { kind: "fast", serviceTier: "ultrafast" });
  assert.deepEqual(submitted("codex", { model: "gpt-6.2-sol", fastMode: true }, edit).mode, { kind: "fast" }, "another model: the primary tier");
  assert.deepEqual(submitted("codex", { model: "gpt-6.2-astra", fastMode: false }, edit).mode, { kind: "default" });
  assert.deepEqual(submitted("codex", { model: "gpt-6.2-astra", speed: "" }, edit).mode, { kind: "default" }, "Standard clears fast mode");
  assert.deepEqual(submitted("codex", { model: "gpt-6.2-astra", speed: "priority" }, edit).mode, { kind: "fast" }, "Fast clears named tier");
});

test("speed: the tier must be one the Computer lists for the model; zero-tier model drops fast mode; removed tier falls back", async () => {
  const offered = await reconcile("codex", { model: "gpt-6.2-astra", speed: "ultrafast" }, liveList([ASTRA_TIERS]));
  assert.equal(offered.result.kind, "updated");
  assert.deepEqual((offered.result as { runtimeConfig: RuntimeConfig }).runtimeConfig.mode, { kind: "fast", serviceTier: "ultrafast" });
  assert.deepEqual(offered.probes, ["codex"], "a tier alone is enough to ask the Computer");

  const notListed = await reconcile("codex", { model: "gpt-6.2-sol", speed: "ultrafast" }, liveList([SOL_ONE_TIER]));
  assert.deepEqual(notListed.result, { kind: "rejected", issue: { code: "service_tier_not_supported", pointer: "/formValues/speed" } });
  const olderComputer = await reconcile("codex", { model: "gpt-6.2-astra", speed: "ultrafast" }, liveList([{ id: "gpt-6.2-astra", label: "A", serviceTiers: ["priority", "ultrafast"] }]));
  assert.equal(olderComputer.result.kind, "rejected", "ids without serviceTierChoices: a Computer that would launch the primary tier");

  // Model explicitly declaring zero fast tiers drops fast mode to default (both custom and bundled preset models).
  const noFast = await reconcile("codex", { model: "gpt-5-mini", fastMode: true }, liveList([MINI_NO_FAST]));
  assert.equal(noFast.result.kind, "updated");
  assert.deepEqual((noFast.result as { runtimeConfig: RuntimeConfig }).runtimeConfig.mode, { kind: "default" });
  const presetNoFast = await reconcile("codex", { model: "gpt-6.2-sol", fastMode: true }, liveList([{ id: "gpt-6.2-sol", label: "GPT-6.2-Sol", serviceTierChoices: [] }]));
  assert.equal(presetNoFast.result.kind, "updated");
  assert.deepEqual((presetNoFast.result as { runtimeConfig: RuntimeConfig }).runtimeConfig.mode, { kind: "default" });

  const existing = normalized("codex", { model: "gpt-6.2-astra", speed: "ultrafast" });
  const fallback = await reconcileRuntimeFormV2SubmissionWithLiveModels({
    runtimeConfig: existing,
    submittedReasoningEffort: null,
    existing,
    machineId: "machine-1",
    detect: liveList([{ ...ASTRA_TIERS, serviceTierChoices: [{ id: "priority" }] }]),
  });
  assert.equal(fallback.kind, "updated");
  assert.deepEqual((fallback as { runtimeConfig: RuntimeConfig }).runtimeConfig.mode, { kind: "fast" });
});

test("speed: the source has a key only for a model with two or more named tiers, Standard '' first then tier ids", () => {
  const source = speedOptionSource("codex", [ASTRA_TIERS, SOL_ONE_TIER, MINI_NO_FAST, { id: "gpt-5.5", label: "GPT-5.5" }], null) as unknown as {
    optionsByValue: Record<string, Array<{ value: string; label: string }>>; defaultValueByValue: Record<string, string>; status: string;
  };
  assert.deepEqual(Object.keys(source.optionsByValue), ["gpt-6.2-astra"]);
  assert.deepEqual(source.optionsByValue["gpt-6.2-astra"]!.map((option) => option.value), ["", "priority", "ultrafast"]);
  assert.equal(source.optionsByValue["gpt-6.2-astra"]![0]!.label, "Standard · Default speed");
  assert.equal(source.defaultValueByValue["gpt-6.2-astra"], "");
  assert.equal(source.status, "live");
  const offline = speedOptionSource("codex", [], "machine_offline") as unknown as { optionsByValue: object; status: string };
  assert.deepEqual(offline.optionsByValue, {});
  assert.equal(offline.status, "unavailable");
});

test("speed: withCodexSpeedVisibility sets mutually-exclusive SHOW/HIDE rules and omits speed when no model has multiple fast tiers", () => {
  // No multi-tier models (older Computer / offline): speed is omitted; fastMode stays visible.
  const single = withCodexSpeedVisibility(buildRuntimeFormV2("codex"), [SOL_ONE_TIER]);
  assert.equal("speed" in single.dataSchema.properties, false);
  assert.equal(single.uiSchema?.order?.includes("speed"), false);
  assert.equal("speed" in (single.uiSchema?.localization ?? {}), false);
  assert.equal("speed" in (single.optionSources ?? {}), false);
  assert.equal(single.uiSchema?.rules, undefined);
  assert.ok(parseRuntimeFormV2(wire(single)), "valid form without speed");
  const editSingle = withCodexSpeedVisibility(
    buildRuntimeFormV2EditBody("codex", { runtime: "codex", model: { kind: "preset", id: "gpt-6.2-astra" }, mode: { kind: "fast", serviceTier: "ultrafast" } })!,
    [],
  );
  assert.equal("speed" in ((editSingle as { values?: object }).values ?? {}), false);

  // Mixed probe: multi-tier shows speed & hides fastMode; zero-tier hides both; single-tier shows fastMode & hides speed.
  const tiered = withCodexSpeedVisibility(buildRuntimeFormV2("codex"), [ASTRA_TIERS, SOL_ONE_TIER, MINI_NO_FAST]);
  assert.equal("speed" in tiered.dataSchema.properties, true);
  assert.deepEqual(tiered.uiSchema?.rules, [
    { scope: "#/properties/fastMode", effect: "HIDE", condition: { scope: "#/properties/model", schema: { enum: ["gpt-6.2-astra", "gpt-5-mini"] } } },
    { scope: "#/properties/speed", effect: "SHOW", condition: { scope: "#/properties/model", schema: { enum: ["gpt-6.2-astra"] } } },
  ]);
});

test("speed: a newly chosen tier nothing could check is refused; a saved one stays only on the same model", async () => {
  const ultra = normalized("codex", { model: "gpt-6.2-astra", speed: "ultrafast" });
  // No Computer to ask, or its list unreadable: a newly chosen tier is refused, so the person hears it did not take.
  const refused = { kind: "rejected", issue: { code: "service_tier_unchecked", pointer: "/formValues/speed" } };
  const noMachine = await reconcile("codex", { model: "gpt-6.2-astra", speed: "ultrafast" }, liveList([ASTRA_TIERS]), null);
  assert.deepEqual(noMachine.result, refused);
  const offline = await reconcile("codex", { model: "gpt-6.2-astra", speed: "ultrafast" }, async () => ({ kind: "error", retryable: true }));
  assert.deepEqual(offline.result, refused);
  // The primary tier needs no check.
  const primary = await reconcile("codex", { model: "gpt-6.2-astra", fastMode: true }, async () => ({ kind: "error", retryable: true }));
  assert.equal(primary.result.kind, "unchanged");
  // The saved tier resent on the same model, unchecked: kept as it is.
  const resent = await reconcileRuntimeFormV2SubmissionWithLiveModels({
    runtimeConfig: ultra,
    submittedReasoningEffort: undefined,
    existing: ultra,
    machineId: "machine-1",
    detect: async () => ({ kind: "error", retryable: true }),
  });
  assert.equal(resent.kind, "unchanged");
  // The saved one on the same model is kept; on another model it is not (a hidden field resent it).
  assert.equal(withoutUncheckedServiceTier(ultra, ultra), ultra);
  const otherModel = { ...ultra, model: { kind: "preset", id: "gpt-6.2-sol" } } as RuntimeConfig;
  assert.deepEqual(withoutUncheckedServiceTier(otherModel, ultra).mode, { kind: "fast" });
  assert.deepEqual(withoutUncheckedServiceTier(ultra, null).mode, { kind: "fast" });
  const plain = normalized("codex", { model: "gpt-6.2-astra", fastMode: true });
  assert.equal(withoutUncheckedServiceTier(plain, null), plain, "nothing to drop: same object");
});

test("speed: flex is never offered as a fast tier", () => {
  const source = speedOptionSource("codex", [{ ...ASTRA_TIERS, serviceTierChoices: [{ id: "priority" }, { id: "flex" }] }], null) as unknown as {
    optionsByValue: Record<string, unknown>;
  };
  assert.deepEqual(source.optionsByValue, {});
});
