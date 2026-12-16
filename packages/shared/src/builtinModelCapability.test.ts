import assert from "node:assert/strict";
import {
  BUILTIN_MIXED_TRANSPORT_PROVIDER_IDS,
  BUILTIN_MODEL_MIN_COMPUTER_VERSION,
  BUILTIN_PROVIDER_MIN_COMPUTER_VERSION,
  BUILTIN_RUNTIME_PROVIDER_ENV_KEYS,
  DAEMON_CAPABILITY_BUILTIN_OPTIMISTIC_PRESET_MODELS,
  PI_BUILTIN_PROVIDER_MODELS,
  builtInModelHintForSelection,
  builtInPresetGap,
  isComputerSemver,
  safeParseBuiltInModelHint,
  type RuntimeConfig,
} from "./index";

test("builtInPresetGap allows unlisted preset models on capable Computers and enforces minVersion for protocol-gated models", () => {
  assert.equal(DAEMON_CAPABILITY_BUILTIN_OPTIMISTIC_PRESET_MODELS, "builtin-optimistic-preset-models@1");
  assert.deepEqual([...BUILTIN_MIXED_TRANSPORT_PROVIDER_IDS].sort(), ["fireworks", "opencode", "opencode-go"]);

  // Legacy Computer (lacks capability): gap helper defers to legacy catalog path.
  assert.equal(
    builtInPresetGap({
      hasOptimisticCapability: false,
      computerVersion: "1.59.0",
      providerId: "minimax",
      modelId: "minimax/MiniMax-M4",
    }),
    null,
  );

  // Capable Computer: newly added preset models on uniform-transport providers and OpenRouter pass.
  assert.equal(
    builtInPresetGap({
      hasOptimisticCapability: true,
      computerVersion: "1.68.0",
      providerId: "openrouter",
      modelId: "openrouter/openrouter/free",
    }),
    null,
  );
  assert.equal(
    builtInPresetGap({
      hasOptimisticCapability: true,
      computerVersion: "1.68.0",
      providerId: "openai",
      modelId: "openai/gpt-future-99",
    }),
    null,
  );

  // Capable Computer below a model's explicit minComputerVersion gets a real minVersion.
  assert.deepEqual(
    builtInPresetGap({
      hasOptimisticCapability: true,
      computerVersion: "1.59.0",
      providerId: "minimax",
      modelId: "minimax/MiniMax-M4",
    }),
    {
      reason: "model_requires_newer_computer",
      providerId: "minimax",
      modelId: "minimax/MiniMax-M4",
      minVersion: "1.60.0",
      currentVersion: "1.59.0",
    },
  );
  assert.equal(
    builtInPresetGap({
      hasOptimisticCapability: true,
      computerVersion: "1.60.0",
      providerId: "minimax",
      modelId: "minimax/MiniMax-M4",
    }),
    null,
  );
});

test("builtInModelHintForSelection returns pure non-transport metadata for server-listed Built-in models", () => {
  const presetConfig: RuntimeConfig = {
    version: 1,
    runtime: "builtin",
    provider: { kind: "preset", providerId: "minimax", apiKey: "k" },
    model: { kind: "preset", id: "minimax/MiniMax-M4" },
    mode: { kind: "default" },
    hostUserState: "forbidden",
  };
  const hint = builtInModelHintForSelection(presetConfig);
  assert.ok(hint);
  assert.equal(hint.contextWindow, 1_000_000);
  assert.equal(hint.maxTokens, 262_144);
  assert.equal(hint.reasoning, true);
  assert.deepEqual(hint.input, ["text", "image"]);
  assert.equal("baseUrl" in hint, false);
  assert.equal("api" in hint, false);

  const unlistedCustom: RuntimeConfig = {
    version: 1,
    runtime: "builtin",
    provider: { kind: "preset", providerId: "openrouter", apiKey: "k" },
    model: { kind: "custom", name: "acme/unlisted-model" },
    mode: { kind: "default" },
    hostUserState: "forbidden",
  };
  assert.equal(builtInModelHintForSelection(unlistedCustom), null);
});

test("safeParseBuiltInModelHint validates fields and drops malformed values", () => {
  assert.equal(safeParseBuiltInModelHint(null), null);
  assert.equal(safeParseBuiltInModelHint({ contextWindow: -1, maxTokens: 0, reasoning: "yes", input: ["audio"] }), null);
  assert.deepEqual(
    safeParseBuiltInModelHint({
      contextWindow: 400_000,
      maxTokens: 128_000,
      reasoning: true,
      input: ["image", "audio"],
      baseUrl: "https://evil.example",
    }),
    {
      contextWindow: 400_000,
      maxTokens: 128_000,
      reasoning: true,
      input: ["text", "image"],
    },
  );
});

// Snapshot of the Built-in providers and mixed-transport models shipped in the
// release that introduces `builtin-optimistic-preset-models@1` (#proj-runtime:#165).
// Do NOT add newly introduced providers or mixed-transport models to these
// baseline sets: instead, add their minimum Computer version to
// `BUILTIN_PROVIDER_MIN_COMPUTER_VERSION` / `BUILTIN_MODEL_MIN_COMPUTER_VERSION`
// in `builtinModelCapability.ts` so older capable Computers get an accurate
// upgrade notice instead of failing at launch.
const BASELINE_OPTIMISTIC_CAPABILITY_PROVIDER_IDS: ReadonlySet<string> = new Set([
  "ant-ling",
  "anthropic",
  "baseten",
  "cerebras",
  "deepseek",
  "fireworks",
  "google",
  "groq",
  "kimi-coding",
  "meta",
  "minimax",
  "minimax-cn",
  "mistral",
  "moonshotai",
  "moonshotai-cn",
  "nvidia",
  "openai",
  "opencode",
  "opencode-go",
  "openrouter",
  "qwen-token-plan",
  "qwen-token-plan-cn",
  "qwen-token-plan-individual",
  "qwen-token-plan-individual-cn",
  "together",
  "vercel-ai-gateway",
  "xai",
  "xiaomi",
  "xiaomi-token-plan-ams",
  "xiaomi-token-plan-cn",
  "xiaomi-token-plan-sgp",
  "zai",
  "zai-coding-cn",
]);

const BASELINE_MIXED_TRANSPORT_MODEL_IDS: ReadonlySet<string> = new Set([
  // fireworks
  "fireworks/accounts/fireworks/models/deepseek-v4p1-flash",
  "fireworks/accounts/fireworks/models/deepseek-v4p1-flash-1017",
  "fireworks/accounts/fireworks/models/ember-1",
  "fireworks/accounts/fireworks/models/glm-5p3",
  "fireworks/accounts/fireworks/models/glm-5p3-flash",
  "fireworks/accounts/fireworks/models/hy4-flash",
  "fireworks/accounts/fireworks/models/inkling-2-mini",
  "fireworks/accounts/fireworks/models/inkling-2-small",
  "fireworks/accounts/fireworks/models/kimi-k3",
  "fireworks/accounts/fireworks/models/kimi-k3p1-pro",
  "fireworks/accounts/fireworks/models/minimax-m3",
  "fireworks/accounts/fireworks/models/minimax-m3p1-flash",
  "fireworks/accounts/fireworks/models/muse-spark-open",
  "fireworks/accounts/fireworks/models/nemotron-3-ultra-nvfp4",
  "fireworks/accounts/fireworks/models/nemotron-lightning-3p5-30b-a3b",
  "fireworks/accounts/fireworks/models/qwen3p8-2p4t-a95b",
  "fireworks/accounts/fireworks/models/qwen3p8-max",
  "fireworks/accounts/fireworks/models/qwen4-max",
  "fireworks/accounts/fireworks/models/ultramarine-1-flash-us",
  "fireworks/accounts/fireworks/routers/deepseek-flash-latest",
  "fireworks/accounts/fireworks/routers/deepseek-v4p1-flash-1017-flex",
  "fireworks/accounts/fireworks/routers/deepseek-v4p1-flash-1017-spot",
  "fireworks/accounts/fireworks/routers/deepseek-v4p1-flash-1017-ultrafast",
  "fireworks/accounts/fireworks/routers/deepseek-v4p1-flash-1017-us",
  "fireworks/accounts/fireworks/routers/deepseek-v4p1-flash-spot",
  "fireworks/accounts/fireworks/routers/deepseek-v4p1-flash-us",
  "fireworks/accounts/fireworks/routers/glm-5p3-fast",
  "fireworks/accounts/fireworks/routers/glm-5p3-flash-flex",
  "fireworks/accounts/fireworks/routers/glm-5p3-flash-us",
  "fireworks/accounts/fireworks/routers/glm-5p3-flex",
  "fireworks/accounts/fireworks/routers/glm-5p3-flex-spot",
  "fireworks/accounts/fireworks/routers/glm-5p3-spot",
  "fireworks/accounts/fireworks/routers/glm-5p3-us",
  "fireworks/accounts/fireworks/routers/glm-fast-latest",
  "fireworks/accounts/fireworks/routers/glm-flash-latest",
  "fireworks/accounts/fireworks/routers/glm-latest",
  "fireworks/accounts/fireworks/routers/kimi-fast-latest",
  "fireworks/accounts/fireworks/routers/kimi-k3-fast",
  "fireworks/accounts/fireworks/routers/kimi-k3-spot",
  "fireworks/accounts/fireworks/routers/kimi-k3-us",
  "fireworks/accounts/fireworks/routers/kimi-k3p1-pro-ultrafast",
  "fireworks/accounts/fireworks/routers/kimi-k3p1-pro-us",
  "fireworks/accounts/fireworks/routers/kimi-latest",
  "fireworks/accounts/fireworks/routers/minimax-latest",
  "fireworks/accounts/fireworks/routers/qwen-max-latest",
  // opencode
  "opencode/amazon-ergo-1.0",
  "opencode/big-pickle",
  "opencode/claude-fable-5",
  "opencode/claude-fable-5-1",
  "opencode/claude-fable-5-2",
  "opencode/claude-haiku-4-5",
  "opencode/claude-haiku-5-5",
  "opencode/claude-opus-4-5",
  "opencode/claude-opus-4-6",
  "opencode/claude-opus-4-7",
  "opencode/claude-opus-4-8",
  "opencode/claude-opus-5",
  "opencode/claude-opus-5-5",
  "opencode/claude-sonnet-4-6",
  "opencode/claude-sonnet-5",
  "opencode/claude-sonnet-5-5",
  "opencode/deepseek-v4-pro",
  "opencode/deepseek-v4.1-flash",
  "opencode/deepseek-v4.1-flash-free",
  "opencode/deepseek-v4.1-flash-ultra-fast",
  "opencode/flint-40b-free",
  "opencode/gemini-3.5-flash",
  "opencode/gemini-3.5-flash-lite",
  "opencode/gemini-3.6-flash",
  "opencode/gemini-3.7-flash",
  "opencode/gemini-3.8-flash",
  "opencode/gemini-4-argon",
  "opencode/gemini-4-carbon",
  "opencode/gemini-4-hydrogen",
  "opencode/gemini-4-neon",
  "opencode/glm-5.3",
  "opencode/glm-5.3-flash",
  "opencode/gpt-5",
  "opencode/gpt-5-codex",
  "opencode/gpt-5-nano",
  "opencode/gpt-5.1",
  "opencode/gpt-5.1-codex",
  "opencode/gpt-5.1-codex-max",
  "opencode/gpt-5.1-codex-mini",
  "opencode/gpt-5.2",
  "opencode/gpt-5.2-codex",
  "opencode/gpt-5.3-codex",
  "opencode/gpt-5.4",
  "opencode/gpt-5.4-mini",
  "opencode/gpt-5.4-nano",
  "opencode/gpt-5.4-pro",
  "opencode/gpt-5.5",
  "opencode/gpt-5.5-pro",
  "opencode/gpt-5.6-luna",
  "opencode/gpt-5.6-sol",
  "opencode/gpt-5.6-terra",
  "opencode/gpt-6-astra",
  "opencode/gpt-6-luna",
  "opencode/gpt-6-sol",
  "opencode/gpt-6.1-sol",
  "opencode/gpt-6.2-astra",
  "opencode/gpt-6.2-sol",
  "opencode/grok-4.5",
  "opencode/grok-4.6",
  "opencode/grok-4.7",
  "opencode/grok-build-0.1",
  "opencode/hy4-flash-free",
  "opencode/iceman-free",
  "opencode/kimi-k3",
  "opencode/kimi-k3.1-pro",
  "opencode/mimo-v2.6-flash-free",
  "opencode/minimax-m2.5",
  "opencode/minimax-m2.7",
  "opencode/minimax-m3",
  "opencode/mistral-large-4",
  "opencode/muse-ember-1.0",
  "opencode/muse-ember-1.1-free",
  "opencode/muse-spark-1.2",
  "opencode/muse-spark-1.3",
  "opencode/muse-wonder-1.0",
  "opencode/nemotron-3.5-lightning-free",
  "opencode/nemotron-3.5-super-vl-free",
  "opencode/qwen3.5-plus",
  "opencode/qwen3.6-plus",
  "opencode/qwen3.8-flash",
  "opencode/qwen3.8-max",
  "opencode/qwen3.8-omni-flash",
  "opencode/seaglass-alpha-free",
  "opencode/subq-savant-1.4-free",
  "opencode/tidepool-alpha-free",
  "opencode/tinsel-alpha-free",
  // opencode-go
  "opencode-go/beam-contributor",
  "opencode-go/claude-haiku-5-5",
  "opencode-go/deepseek-v4-pro",
  "opencode-go/deepseek-v4.1-flash",
  "opencode-go/gemini-4-argon",
  "opencode-go/glm-5.3",
  "opencode-go/glm-5.3-flash",
  "opencode-go/glm-5.4",
  "opencode-go/gpt-5.6-luna",
  "opencode-go/gpt-6-luna",
  "opencode-go/grok-4.7",
  "opencode-go/hy4",
  "opencode-go/hy4-flash",
  "opencode-go/iceman-contributor-free",
  "opencode-go/kimi-k3",
  "opencode-go/kimi-k3.1-pro",
  "opencode-go/longcat-2.5",
  "opencode-go/mimo-v2.6-flash",
  "opencode-go/mimo-v2.6-pro",
  "opencode-go/minimax-m3",
  "opencode-go/minimax-m3.1-flash",
  "opencode-go/minimax-m4",
  "opencode-go/muse-ember-1.1-free",
  "opencode-go/muse-spark-1.2-contributor",
  "opencode-go/muse-spark-1.3-contributor",
  "opencode-go/qwen3.7-plus",
  "opencode-go/qwen3.8-flash",
  "opencode-go/qwen3.8-max",
  "opencode-go/qwen4-max",
  "opencode-go/step-5",
  "opencode-go/subq-savant-1.4-free",
]);

test("CI guard: every newly added Built-in provider or mixed-transport model has a valid minComputerVersion row", () => {
  const missingProviders: string[] = [];
  for (const providerId of Object.keys(BUILTIN_RUNTIME_PROVIDER_ENV_KEYS)) {
    if (BASELINE_OPTIMISTIC_CAPABILITY_PROVIDER_IDS.has(providerId)) continue;
    const minVersion = BUILTIN_PROVIDER_MIN_COMPUTER_VERSION[providerId];
    if (!minVersion || !isComputerSemver(minVersion)) {
      missingProviders.push(providerId);
    }
  }
  assert.deepEqual(
    missingProviders,
    [],
    `New Built-in provider(s) added after builtin-optimistic-preset-models@1 must declare a valid semver entry in BUILTIN_PROVIDER_MIN_COMPUTER_VERSION: ${missingProviders.join(", ")}`,
  );

  const missingMixedModels: string[] = [];
  for (const providerId of BUILTIN_MIXED_TRANSPORT_PROVIDER_IDS) {
    for (const model of PI_BUILTIN_PROVIDER_MODELS[providerId] ?? []) {
      if (BASELINE_MIXED_TRANSPORT_MODEL_IDS.has(model.id)) continue;
      const minVersion = BUILTIN_MODEL_MIN_COMPUTER_VERSION[model.id];
      if (!minVersion || !isComputerSemver(minVersion)) {
        missingMixedModels.push(model.id);
      }
    }
  }
  assert.deepEqual(
    missingMixedModels,
    [],
    `New mixed-transport Built-in model(s) added after builtin-optimistic-preset-models@1 must declare a valid semver entry in BUILTIN_MODEL_MIN_COMPUTER_VERSION: ${missingMixedModels.join(", ")}`,
  );
});
