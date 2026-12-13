// #oar-raft:#79: Bottega's v2 form is the Built-in Pi form without loadLocalPlugins.
import assert from "node:assert/strict";
import { parseRuntimeFormV2, runtimeFormV2Choices } from "@botiverse/raft-runtime-form";
import { buildLaunchPlan, parseRuntimeConfig, PI_BUILTIN_PROVIDER_DEFAULT_MODELS, piBuiltinModelContextWindow, type RuntimeConfig } from "@botiverse/raft-shared";
import {
  buildRuntimeConfigFromFormValues,
  buildRuntimeFormV2,
  redactWriteOnlyRuntimeConfig,
  runtimeFormV2Entry,
  runtimeFormValuesFromRuntimeConfig,
  type RuntimeFormOptionSourceContext,
} from "./runtimeFormV2Registry";
import { resolveRuntimeFormV3OptionSource, toRuntimeFormV3 } from "./runtimeFormV3";

const PRESET_MODEL = PI_BUILTIN_PROVIDER_DEFAULT_MODELS.deepseek!;
const gateway = { providerId: "openai-compatible", apiKey: "sk-bottega-form-key", baseUrl: "https://gateway.example.test/v1", model: "gw-model" };

const source = async (sourceId: string) => {
  const resolved = await runtimeFormV2Entry("bottega")!.resolveOptionSource({ sourceId } as RuntimeFormOptionSourceContext);
  assert.equal(resolved.kind, "source");
  return resolved.kind === "source" ? resolved.source : null;
};

test("Bottega's form is Built-in's fields (provider, key, gateway URL, model, reasoning, limits) without loadLocalPlugins, as runtime bottega", () => {
  const builtIn = parseRuntimeFormV2(buildRuntimeFormV2("builtin"))!;
  const raw = buildRuntimeFormV2("bottega");
  const form = parseRuntimeFormV2(raw)!;
  assert.equal(raw.runtimeId, "bottega");
  assert.doesNotMatch(JSON.stringify(raw), /loadLocalPlugins|Pi extensions|Built-in Pi/);
  const builtInKeys = builtIn.fields.map((field) => field.key).filter((key) => key !== "loadLocalPlugins");
  builtInKeys.splice(builtInKeys.indexOf("model") + 1, 0, "context");
  assert.deepEqual(form.fields.map((field) => field.key), builtInKeys);
  assert.equal(raw.dataSchema.properties.apiKey?.writeOnly, true);
  // The limits show for gateways only: a preset model comes from the catalog as it is.
  for (const key of ["contextWindow", "maxOutputTokens"]) {
    assert.deepEqual(form.fields.find((field) => field.key === key)?.visibleWhen, [{ key: "providerId", in: ["openai-compatible", "anthropic-compatible"] }], key);
  }
});

test("Bottega's model source is the bundled Built-in catalog: a preset provider's models listed only, a gateway's typed", async () => {
  const model = await source("model");
  assert.ok(model && model.kind === "dependent_select");
  assert.equal(model.runtimeId, "bottega");
  assert.ok(model.optionsByValue.deepseek?.some((option) => option.value === PRESET_MODEL));
  assert.equal(model.customValueAllowedByValue["openai-compatible"], true);
  assert.equal(model.customValueAllowedByValue["anthropic-compatible"], true);
  assert.equal(model.customValueAllowedByValue.openrouter, false, "no typed id on a preset provider");
  const provider = await source("provider");
  assert.ok(provider && provider.kind === "select" && provider.options.some((option) => option.value === "deepseek"));
  assert.ok(await source("reasoningEffort"));
});

test("a Bottega submit stores the Built-in provider under runtime bottega, which parses, edits back and is redacted on read", () => {
  const built = buildRuntimeConfigFromFormValues("bottega", { ...gateway, contextWindow: "64000" });
  assert.ok(built.ok);
  if (!built.ok) return;
  assert.equal(built.runtimeConfig.runtime, "bottega");
  assert.equal("loadLocalPlugins" in built.runtimeConfig, false);
  assert.equal("hostUserState" in built.runtimeConfig, false);
  assert.deepEqual(built.runtimeConfig.provider, { kind: "gateway", providerId: "openai-compatible", baseUrl: gateway.baseUrl, apiKey: gateway.apiKey, supportsImageInput: false });
  const parsed = parseRuntimeConfig({ runtimeConfig: built.runtimeConfig });
  assert.ok(parsed.ok);
  if (!parsed.ok) return;
  assert.deepEqual(parsed.config.model, { kind: "custom", name: "gw-model", contextWindow: 64000 });
  // The key is never a launch env var: the daemon puts it in bottega's environment itself.
  assert.doesNotMatch(JSON.stringify(buildLaunchPlan(parsed.config).envVars ?? {}), /sk-bottega-form-key/);
  assert.equal((redactWriteOnlyRuntimeConfig(parsed.config) as { provider?: { apiKey?: string } }).provider?.apiKey, "");
  const values = runtimeFormValuesFromRuntimeConfig(parsed.config)!;
  assert.equal(values.providerId, "openai-compatible");
  assert.equal("loadLocalPlugins" in values, false);
  assert.equal("apiKey" in values, false);

  const preset = buildRuntimeConfigFromFormValues("bottega", { providerId: "deepseek", apiKey: "sk-deepseek", model: PRESET_MODEL, reasoningEffort: "high" });
  assert.ok(preset.ok);
  if (!preset.ok) return;
  const presetParsed = parseRuntimeConfig({ runtimeConfig: preset.runtimeConfig });
  assert.ok(presetParsed.ok);
  if (presetParsed.ok) {
    assert.deepEqual(presetParsed.config.model, { kind: "preset", id: PRESET_MODEL });
    assert.equal(presetParsed.config.reasoningEffort, "high");
  }
});

test("Bottega takes no typed model on a preset provider and no saved connection; an agent saved without a provider still parses", () => {
  const base = { version: 1, runtime: "bottega", mode: { kind: "default" }, reasoningEffort: null, envVars: null };
  const typed = parseRuntimeConfig({ runtimeConfig: { ...base, provider: { kind: "preset", providerId: "openrouter", apiKey: "k" }, model: { kind: "custom", name: "x/y" } } });
  assert.equal(typed.ok, false);
  const connection = parseRuntimeConfig({ runtimeConfig: { ...base, provider: { kind: "connection", connectionId: "c" }, model: { kind: "preset", id: PRESET_MODEL } } });
  assert.equal(connection.ok, false);
  const plugins = parseRuntimeConfig({ runtimeConfig: { ...base, loadLocalPlugins: true, model: { kind: "preset", id: "openai/gpt-5.5" } } });
  assert.equal(plugins.ok, false);
  const legacy = parseRuntimeConfig({ runtimeConfig: { ...base, model: { kind: "preset", id: "openai/gpt-5.5" } } });
  assert.ok(legacy.ok);
  if (legacy.ok) assert.equal((legacy.config as RuntimeConfig & { provider?: unknown }).provider, undefined);
});

// Context size (bottega 0.3.5 `defaults.context`): a preset model's sizes from its catalog window.
const KIMI_256K = "moonshotai/kimi-k2.6";
const KIMI_1M = "moonshotai/kimi-k3";
const GLM_200K = "zai/glm-5-turbo";
const kimi = { providerId: "moonshotai", apiKey: "sk-kimi" };

test("Bottega's context field follows the model (x-optionsFrom contextWindows), preset providers only, labelled 32K..1M", () => {
  const raw = buildRuntimeFormV2("bottega");
  assert.deepEqual(raw.dataSchema.properties.context?.["x-optionsFrom"], { field: "model", attribute: "contextWindows" });
  const form = parseRuntimeFormV2(raw)!;
  const field = form.fields.find((candidate) => candidate.key === "context")!;
  assert.equal(field.kind, "derived_select");
  assert.equal(field.required, false);
  assert.equal(field.label, "Context window");
  assert.equal(field.hint, "Default lets Bottega choose the size.");
  const shownFor = field.visibleWhen[0]?.in ?? [];
  assert.ok(shownFor.includes("moonshotai") && shownFor.includes("deepseek"));
  assert.ok(!shownFor.includes("openai-compatible") && !shownFor.includes("anthropic-compatible"), "a gateway keeps its endpoint's context");
  const labels = Object.fromEntries(Object.entries(field.choices ?? {}).map(([value, copy]) => [value, copy.label]));
  assert.equal(labels["32768"], "32K");
  assert.equal(labels["65536"], "64K");
  assert.equal(labels["131072"], "128K");
  assert.equal(labels["200000"], "200K");
  assert.equal(labels["1048576"], "1M");
  assert.equal(labels["1000000"], "1M");
});

test("each catalog model option carries its context sizes; a gateway has none", async () => {
  const model = await source("model");
  assert.ok(model && model.kind === "dependent_select");
  const option = (providerId: string, id: string) => model.optionsByValue[providerId]?.find((candidate) => candidate.value === id) as { contextWindows?: string[] } | undefined;
  assert.deepEqual(option("moonshotai", KIMI_256K)?.contextWindows, ["32768", "65536", "131072", "262144"]);
  assert.deepEqual(option("zai", GLM_200K)?.contextWindows, ["32768", "65536", "131072", "202752"]);
  assert.deepEqual(option("moonshotai", KIMI_1M)?.contextWindows, ["32768", "65536", "131072", "262144", "524288", "1048576"]);
  assert.deepEqual(model.optionsByValue["openai-compatible"], []);
  // As a client renders it: Default plus the model's sizes, labelled.
  const form = parseRuntimeFormV2(buildRuntimeFormV2("bottega"))!;
  const field = form.fields.find((candidate) => candidate.key === "context")!;
  const choices = runtimeFormV2Choices(field, { model } as never, { providerId: "moonshotai", model: KIMI_256K });
  assert.ok(choices && choices.kind === "select");
  if (choices?.kind !== "select") return;
  assert.equal(choices.allowEmpty, true, "empty is the default");
  assert.deepEqual(choices.options.map((choice) => choice.label), ["32K", "64K", "128K", "256K"]);
});

test("a v3 client gets the context sizes as a dependent_select on the model", async () => {
  const v2 = buildRuntimeFormV2("bottega");
  const v3 = toRuntimeFormV3(v2, { revision: "r" });
  assert.equal(v3.dataSchema.properties.context?.["x-optionSource"], "context");
  // Resolved from the v2 definition, as the v3 route does.
  const resolved = await resolveRuntimeFormV3OptionSource(v2, { sourceId: "context" } as RuntimeFormOptionSourceContext);
  assert.ok(resolved.kind === "source" && resolved.source && resolved.source.kind === "dependent_select");
  if (resolved.kind !== "source" || resolved.source?.kind !== "dependent_select") return;
  assert.deepEqual(resolved.source.optionsByValue[KIMI_256K]?.map((option) => option.value), ["", "32768", "65536", "131072", "262144"]);
});

test("a Bottega submit stores a chosen context size; Default stores none; edit shows it back", () => {
  const unset = buildRuntimeConfigFromFormValues("bottega", { ...kimi, model: KIMI_256K, context: "" });
  assert.ok(unset.ok);
  if (unset.ok) assert.equal("context" in unset.runtimeConfig, false, "Default writes no context");
  const omitted = buildRuntimeConfigFromFormValues("bottega", { ...kimi, model: KIMI_256K });
  assert.ok(omitted.ok);
  if (omitted.ok) assert.equal("context" in omitted.runtimeConfig, false);

  for (const size of ["32768", "65536", "262144"]) {
    const built = buildRuntimeConfigFromFormValues("bottega", { ...kimi, model: KIMI_256K, context: size });
    assert.ok(built.ok, size);
    if (!built.ok) continue;
    assert.equal(built.runtimeConfig.context, Number(size));
    const parsed = parseRuntimeConfig({ runtimeConfig: built.runtimeConfig });
    assert.ok(parsed.ok, size);
    if (!parsed.ok || parsed.config.runtime !== "bottega") continue;
    assert.equal(parsed.config.context, Number(size));
    assert.equal(runtimeFormValuesFromRuntimeConfig(parsed.config)!.context, size);
  }
  const noContext = parseRuntimeConfig({ runtimeConfig: (unset as { runtimeConfig: Record<string, unknown> }).runtimeConfig });
  assert.ok(noContext.ok);
  if (noContext.ok) assert.equal(runtimeFormValuesFromRuntimeConfig(noContext.config)!.context, "");
});

test("a Bottega context size must fit the catalog model: invalid_context, and none for a gateway (unsupported_field)", () => {
  const issue = (values: Record<string, unknown>) => {
    const built = buildRuntimeConfigFromFormValues("bottega", values);
    return built.ok ? null : built.issue;
  };
  const window = piBuiltinModelContextWindow("moonshotai", KIMI_256K)!;
  assert.equal(window, 262_144);
  for (const bad of [String(window + 1), "1048576", "32767", "1000", "0", "-65536", "65536.5", "64K", "abc"]) {
    assert.deepEqual(issue({ ...kimi, model: KIMI_256K, context: bad }), { code: "invalid_context", pointer: "/formValues/context" }, bad);
  }
  // A size under the window that is not a power of two is still within bounds.
  assert.equal(issue({ ...kimi, model: KIMI_256K, context: "100000" }), null);
  assert.deepEqual(issue({ ...gateway, context: "65536" }), { code: "unsupported_field", pointer: "/formValues/context" });
  assert.deepEqual(issue({ ...gateway, context: "" }), null, "a gateway with Default is fine");
});
