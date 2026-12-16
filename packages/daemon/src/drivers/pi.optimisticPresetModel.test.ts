import assert from "node:assert/strict";
import { InMemoryCredentialStore, type Api, type Model } from "@earendil-works/pi-ai";
import { ModelRegistry, ModelRuntime } from "@earendil-works/pi-coding-agent";
import { BUILTIN_MIXED_TRANSPORT_PROVIDER_IDS, RUNTIME_CONFIG_VERSION, type RuntimeConfig } from "@botiverse/raft-shared";
import {
  configureBuiltInOptimisticPresetModel,
  createPiSdkEventMappingState,
  formatUpstreamModelNotFoundError,
  isUpstreamModelNotFoundErrorText,
  mapPiSdkEventToParsedEvents,
  resolvePiModelFromRegistry,
} from "./pi";
import { buildPiTokenUsageEvent } from "./piEventNormalizer";

async function freshRegistry(): Promise<ModelRegistry> {
  const runtime = await ModelRuntime.create({
    credentials: new InMemoryCredentialStore(),
    modelsPath: null,
    allowModelNetwork: false,
  });
  return new ModelRegistry(runtime);
}

function presetConfig(providerId: string, modelId: string): RuntimeConfig {
  return {
    version: RUNTIME_CONFIG_VERSION,
    runtime: "builtin",
    provider: { kind: "preset", providerId, apiKey: "test-key" },
    mode: { kind: "default" },
    hostUserState: "forbidden",
    model: { kind: "preset", id: modelId },
  } as unknown as RuntimeConfig;
}

test("configureBuiltInOptimisticPresetModel leaves exact local catalog matches untouched", async () => {
  const registry = await freshRegistry();
  const existing = registry.getAll().find((m) => m.provider === "openai");
  assert.ok(existing);
  const config = presetConfig("openai", `openai/${existing.id}`);
  const result = configureBuiltInOptimisticPresetModel(registry, config, {
    contextWindow: 999_999,
    maxTokens: 123_456,
    reasoning: false,
    input: ["text"],
  });
  assert.equal(result.registered, false);
  assert.equal(result.modelCostUnknown, false);
  assert.equal(registry.find("openai", existing.id)?.contextWindow, existing.contextWindow);
});

test("configureBuiltInOptimisticPresetModel registers unlisted preset model using local transport + server hints", async () => {
  const registry = await freshRegistry();
  const providerTemplate = registry.getAll().find((m) => m.provider === "openai");
  assert.ok(providerTemplate);

  const config = presetConfig("openai", "openai/gpt-future-99");
  const result = configureBuiltInOptimisticPresetModel(registry, config, {
    contextWindow: 512_000,
    maxTokens: 128_000,
    reasoning: true,
    input: ["text", "image"],
  });
  assert.equal(result.registered, true);
  assert.equal(result.modelCostUnknown, true);
  assert.deepEqual(result.modelLimits, {
    contextWindow: { value: 512_000, source: "catalog" },
    maxTokens: { value: 128_000, source: "catalog" },
  });

  const resolved = resolvePiModelFromRegistry("openai/gpt-future-99", registry, config) as Model<Api> | undefined;
  assert.ok(resolved);
  assert.equal(resolved.provider, "openai");
  assert.equal(resolved.id, "gpt-future-99");
  assert.equal(resolved.api, providerTemplate.api);
  assert.equal(resolved.baseUrl, providerTemplate.baseUrl);
  assert.equal(resolved.contextWindow, 512_000);
  assert.equal(resolved.maxTokens, 128_000);
  assert.equal(resolved.reasoning, true);
  assert.deepEqual(resolved.input, ["text", "image"]);
});

test("configureBuiltInOptimisticPresetModel falls back to provider's known models (including largest maxTokens) when hint is absent", async () => {
  const registry = await freshRegistry();
  const deepseekModels = registry.getAll().filter((m) => m.provider === "deepseek");
  assert.ok(deepseekModels.length > 0);
  const expectedLargestMaxTokens = Math.max(...deepseekModels.map((m) => m.maxTokens));
  assert.ok(expectedLargestMaxTokens > 8192);

  const config = presetConfig("deepseek", "deepseek/deepseek-v9-unlisted");
  const result = configureBuiltInOptimisticPresetModel(registry, config, null);
  assert.equal(result.registered, true);
  assert.equal(result.modelCostUnknown, true);

  const resolved = resolvePiModelFromRegistry("deepseek/deepseek-v9-unlisted", registry, config) as Model<Api> | undefined;
  assert.ok(resolved);
  assert.equal(resolved.maxTokens, Math.min(expectedLargestMaxTokens, resolved.contextWindow));
  assert.equal(resolved.reasoning, true);
});

test("configureBuiltInOptimisticPresetModel registers unlisted OpenRouter preset models and refuses mixed-transport providers", async () => {
  const registry = await freshRegistry();
  const orConfig = presetConfig("openrouter", "openrouter/acme/brand-new-free");
  const orResult = configureBuiltInOptimisticPresetModel(registry, orConfig, null);
  assert.equal(orResult.registered, true);
  assert.equal(orResult.modelCostUnknown, true);
  assert.ok(resolvePiModelFromRegistry("openrouter/acme/brand-new-free", registry, orConfig));

  for (const mixedProvider of BUILTIN_MIXED_TRANSPORT_PROVIDER_IDS) {
    const mixedConfig = presetConfig(mixedProvider, `${mixedProvider}/brand-new-unlisted`);
    const mixedResult = configureBuiltInOptimisticPresetModel(registry, mixedConfig, {
      contextWindow: 200_000,
      maxTokens: 32_000,
      reasoning: true,
      input: ["text"],
    });
    assert.equal(mixedResult.registered, false, `expected ${mixedProvider} not to guess transport`);
    assert.equal(resolvePiModelFromRegistry(`${mixedProvider}/brand-new-unlisted`, registry, mixedConfig), undefined);
  }

  // Unprefixed or mismatched provider/model preset IDs must never register under the wrong provider.
  assert.equal(configureBuiltInOptimisticPresetModel(registry, presetConfig("openai", "definitely-missing-model"), null).registered, false);
  assert.equal(configureBuiltInOptimisticPresetModel(registry, presetConfig("openai", "anthropic/claude-future-99"), null).registered, false);
});

test("synthetic unpriced model omits cost attributes in token_usage telemetry (cost is unknown, not $0)", () => {
  const sampleMessage = {
    role: "assistant",
    stopReason: "stop",
    content: [{ type: "text", text: "ok" }],
    usage: {
      input: 1200,
      output: 340,
      cacheRead: 0,
      cacheWrite: 0,
      totalTokens: 1540,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    },
  };

  const unknownCostEvent = buildPiTokenUsageEvent(sampleMessage, "sess-1", { omitCost: true });
  assert.ok(unknownCostEvent);
  assert.equal(unknownCostEvent.attrs.input_tokens, 1200);
  assert.equal(unknownCostEvent.attrs.output_tokens, 340);
  assert.equal(unknownCostEvent.attrs.total_tokens, 1540);
  assert.equal("totalCostUsd" in unknownCostEvent.attrs, false);
  assert.equal("cost_input_usd" in unknownCostEvent.attrs, false);
  assert.equal("cost_output_usd" in unknownCostEvent.attrs, false);

  const state = createPiSdkEventMappingState("sess-1");
  state.modelCostUnknown = true;
  const mapped = mapPiSdkEventToParsedEvents(
    { type: "message_end", message: sampleMessage } as Parameters<typeof mapPiSdkEventToParsedEvents>[0],
    state,
  );
  const telemetry = mapped.find((event) => event.kind === "telemetry" && event.name === "token_usage");
  assert.ok(telemetry && telemetry.kind === "telemetry");
  assert.equal(telemetry.attrs.total_tokens, 1540);
  assert.equal("totalCostUsd" in telemetry.attrs, false);
});

test("upstream model-not-found errors format clearly naming provider and model without misclassifying auth/plan/billing", () => {
  const cases = [
    "404 The model `gpt-future-99` does not exist or you do not have access to it (model_not_found)",
    "404 {\"type\":\"error\",\"error\":{\"type\":\"not_found_error\",\"message\":\"model: claude-99\"}}",
    "404 No endpoints found for acme/brand-new-free.",
    "400 acme/missing is not a valid model ID",
    "404 Requested entity was not found.",
    "Model Not Exist",
  ];
  for (const raw of cases) {
    assert.equal(isUpstreamModelNotFoundErrorText(raw), true, `expected match for: ${raw}`);
    const formatted = formatUpstreamModelNotFoundError(raw, { providerId: "openrouter", modelId: "acme/missing" });
    assert.ok(formatted);
    assert.match(formatted, /acme\/missing/);
    assert.match(formatted, /openrouter/);
    assert.match(formatted, /not supported/i);
  }

  // Must NOT misclassify auth, billing, plan-access, or parameter-not-supported errors.
  assert.equal(isUpstreamModelNotFoundErrorText("401 Invalid API key"), false);
  assert.equal(isUpstreamModelNotFoundErrorText("402 Credit balance is too low"), false);
  assert.equal(isUpstreamModelNotFoundErrorText("Fable 5.2 requires usage credits. Switch to another model."), false);
  assert.equal(isUpstreamModelNotFoundErrorText("Your plan does not include access to this model."), false);
  assert.equal(isUpstreamModelNotFoundErrorText("model gpt-future-99: parameter 'temperature' is not supported"), false);

  // Listed models (optimisticModelIdentity = null) must NOT have their errors rewritten.
  assert.equal(formatUpstreamModelNotFoundError("404 model_not_found", null), null);
  const listedState = createPiSdkEventMappingState("sess-listed");
  mapPiSdkEventToParsedEvents(
    {
      type: "message_end",
      message: {
        role: "assistant",
        stopReason: "error",
        errorMessage: "404 Requested entity was not found.",
        content: [],
      },
    } as unknown as Parameters<typeof mapPiSdkEventToParsedEvents>[0],
    listedState,
  );
  const listedEnded = mapPiSdkEventToParsedEvents(
    { type: "agent_settled", aborted: false } as unknown as Parameters<typeof mapPiSdkEventToParsedEvents>[0],
    listedState,
  );
  const listedErr = listedEnded.find((event) => event.kind === "error");
  assert.ok(listedErr && listedErr.kind === "error");
  assert.equal(listedErr.message, "404 Requested entity was not found.");

  // Synthetic optimistic preset models rewrite upstream model-not-found clearly naming provider + model:
  const state = createPiSdkEventMappingState("sess-2");
  state.optimisticModelIdentity = { providerId: "openai", modelId: "gpt-future-99" };
  mapPiSdkEventToParsedEvents(
    {
      type: "message_end",
      message: {
        role: "assistant",
        stopReason: "error",
        errorMessage: "404 The model `gpt-future-99` does not exist (model_not_found)",
        content: [],
      },
    } as unknown as Parameters<typeof mapPiSdkEventToParsedEvents>[0],
    state,
  );
  const ended = mapPiSdkEventToParsedEvents(
    { type: "agent_settled", aborted: false } as unknown as Parameters<typeof mapPiSdkEventToParsedEvents>[0],
    state,
  );
  const errEvent = ended.find((event) => event.kind === "error");
  assert.ok(errEvent && errEvent.kind === "error");
  assert.match(errEvent.message, /Model "gpt-future-99" is not supported or was not found by provider "openai"/);
});
