// Full runtime model catalog (including Pi Built-in generated models),
// runtime-config hydration/parsing, launch-plan materialization, and
// per-runtime credential/usage env derivation.
//
// Kept separate from `index.ts` so first-screen web/desktop bundles do not
// pull `piBuiltinModels.generated.ts` (~102 KB) into `app-shell.js`.
// Re-exported verbatim from `packages/shared/src/index.ts`.

import {
  PI_BUILTIN_PROVIDER_API_KEY_ENV_KEYS_GENERATED,
  PI_BUILTIN_PROVIDER_BLOCKED_HOST_ENV_KEYS_GENERATED,
  PI_BUILTIN_PROVIDER_CONNECTION_PROBES_GENERATED,
  PI_BUILTIN_PROVIDER_DEFAULT_MODELS_GENERATED,
  PI_BUILTIN_PROVIDER_MODELS_GENERATED,
  PI_BUILTIN_ALL_REASONING_PROVIDER_IDS_GENERATED,
  PI_BUILTIN_UNIFORM_TRANSPORT_PROVIDER_IDS_GENERATED,
} from "./piBuiltinModels.generated";
import { formatRuntimeProviderModelLabel } from "./runtimeProviderDisplay";
import { hydrateLegacyRuntimeConfigWithTrace } from "./runtimeConfigLegacy";
import {
  RUNTIME_ACCOUNT_USAGE_AGENT_IDS_MAX,
  RUNTIME_ACCOUNT_USAGE_ACCOUNT_HOMES_MAX,
  RUNTIME_ACCOUNT_USAGE_DIRECT_CREDENTIAL_ENV,
  runtimeAccountUsageFolderEnvNames,
  type RuntimeAccountUsageAccountHome,
  type RuntimeAccountUsageFolderProvider,
} from "./runtimeAccountUsage";
import { runtimeAuthRuntimeFor, type RuntimeAuthRuntime } from "./runtimeAuth";
import {
  CODEX_NO_MODEL_DEFAULT_MODEL,
  NON_BUILTIN_RUNTIME_MODELS,
  STATIC_RUNTIME_MODEL_SOURCE_IDS,
  STATIC_RUNTIME_MODEL_SOURCE_VERIFICATION,
  hasStaticRuntimeModelSource,
} from "./staticRuntimeModels";
import {
  BOTTEGA_CONTEXT_MIN,
  CUSTOM_MODEL_CONTEXT_WINDOW_MAX,
  CUSTOM_MODEL_MAX_OUTPUT_TOKENS_MAX,
  REASONING_EFFORT_RUNTIMES,
  RUNTIME_CONFIG_VERSION,
  RUNTIME_FAST_MODE_RUNTIMES,
  RUNTIME_SERVICE_TIER_RUNTIMES,
  claudeCustomProviderAuthEnvKey,
  defaultReasoningEffortsForRuntime,
  isBottegaContext,
  isCodexAccess,
  isReasoningEffortOfferedOnRuntime,
  isRuntimeServiceTierId,
  runtimeModelSupportsFastMode,
  runtimeOffersUndeclaredReasoningEfforts,
  type CodexAccess,
  type KnownReasoningEffort,
  type ReasoningEffort,
  type RuntimeReasoningEffort,
  isPassthroughReasoningEffort,
} from "./runtimeConfigPrimitives";
import type {
  BuiltInRuntimeGatewayBaseUrlHostClass,
  BottegaRuntimeProviderConfig,
  BuiltInRuntimeProviderConfig,
  ClaudeRuntimeProviderConfig,
  LaunchPlan,
  PiRuntimeProviderConfig,
  ProviderlessRuntimeId,
  RuntimeConfig,
  RuntimeConfigHydrationInput,
  RuntimeConfigLaunchFields,
  RuntimeConfigParseReason,
  RuntimeConfigParseResult,
  RuntimeConfigParseTraceAttrs,
  RuntimeConfigSource,
  RuntimeModeConfig,
  RuntimeModelConfig,
  RuntimeModelInfo,
  RuntimeModelSet,
} from "./index";


export const BUILTIN_RUNTIME_PROVIDER_ENV_KEYS = PI_BUILTIN_PROVIDER_API_KEY_ENV_KEYS_GENERATED;
export type BuiltInRuntimeProviderId = keyof typeof BUILTIN_RUNTIME_PROVIDER_ENV_KEYS;

export const BUILTIN_RUNTIME_PROVIDERS = Object.entries(BUILTIN_RUNTIME_PROVIDER_ENV_KEYS).map(([id, envKey]) => ({ id, envKey })) as
  ReadonlyArray<{ id: BuiltInRuntimeProviderId; envKey: typeof BUILTIN_RUNTIME_PROVIDER_ENV_KEYS[BuiltInRuntimeProviderId] }>;

export const PI_BUILTIN_PROVIDER_ENV_KEYS: Record<string, string> = {
  deepseek: BUILTIN_RUNTIME_PROVIDER_ENV_KEYS.deepseek,
};

export const BUILTIN_RUNTIME_PROVIDER_BLOCKED_HOST_ENV_KEYS = Array.from(new Set(
  Object.values(PI_BUILTIN_PROVIDER_BLOCKED_HOST_ENV_KEYS_GENERATED).flat(),
)) as readonly string[];

export const BUILTIN_RUNTIME_GATEWAY_PROVIDERS = [
  { id: "openai-compatible", envKey: "OPENAI_API_KEY", baseUrlEnvKey: "OPENAI_BASE_URL" },
  { id: "anthropic-compatible", envKey: "ANTHROPIC_API_KEY", baseUrlEnvKey: "ANTHROPIC_BASE_URL" },
] as const;

export type BuiltInRuntimeGatewayProviderId = typeof BUILTIN_RUNTIME_GATEWAY_PROVIDERS[number]["id"];
export type BuiltInRuntimeAnyProviderId = BuiltInRuntimeProviderId | BuiltInRuntimeGatewayProviderId;

export const BUILTIN_RUNTIME_GATEWAY_PROVIDER_ENV_KEYS: Record<BuiltInRuntimeGatewayProviderId, string> =
  Object.fromEntries(BUILTIN_RUNTIME_GATEWAY_PROVIDERS.map((provider) => [provider.id, provider.envKey])) as Record<BuiltInRuntimeGatewayProviderId, string>;

export const BUILTIN_RUNTIME_GATEWAY_PROVIDER_BASE_URL_ENV_KEYS: Record<BuiltInRuntimeGatewayProviderId, string> =
  Object.fromEntries(BUILTIN_RUNTIME_GATEWAY_PROVIDERS.map((provider) => [provider.id, provider.baseUrlEnvKey])) as Record<BuiltInRuntimeGatewayProviderId, string>;

export const BUILTIN_RUNTIME_CONTROLLED_ENV_KEYS = Array.from(new Set([
  ...Object.values(BUILTIN_RUNTIME_PROVIDER_ENV_KEYS),
  ...Object.values(BUILTIN_RUNTIME_GATEWAY_PROVIDER_ENV_KEYS),
  ...Object.values(BUILTIN_RUNTIME_GATEWAY_PROVIDER_BASE_URL_ENV_KEYS),
])) as readonly string[];

export const BUILTIN_RUNTIME_HOST_PROVIDER_ENV_SCRUB_KEYS = Array.from(new Set([
  ...BUILTIN_RUNTIME_CONTROLLED_ENV_KEYS,
  ...BUILTIN_RUNTIME_PROVIDER_BLOCKED_HOST_ENV_KEYS,
])) as readonly string[];

/**
 * Per-provider model list shown when the user picks a Pi builtin provider in
 * the create-agent UI. Sourced from `piBuiltinModels.generated.ts` which is
 * auto-generated from `@earendil-works/pi-ai`'s `getModels(provider)` (run
 * `pnpm --filter @botiverse/raft-daemon generate:pi-builtin-models`).
 *
 * Model `id` is the full Pi-style `<provider>/<model>` string so it composes
 * with the existing model-label rendering in detectPiModelsFromRegistry.
 * Entries are sorted by the generator's newer/stronger-first heuristic; the
 * provider default is emitted separately in `PI_BUILTIN_PROVIDER_DEFAULT_MODELS`
 * so display order does not become default authority.
 *
 * The generator is locked in as the source of truth: a CI gate
 * (`pnpm --filter @botiverse/raft-daemon check:pi-builtin-models-fresh`)
 * regenerates and fails on any diff, so we can't drift from the SDK.
 */
export const PI_BUILTIN_PROVIDER_MODELS = PI_BUILTIN_PROVIDER_MODELS_GENERATED;
export const PI_BUILTIN_PROVIDER_DEFAULT_MODELS = PI_BUILTIN_PROVIDER_DEFAULT_MODELS_GENERATED;
export const PI_BUILTIN_PROVIDER_CONNECTION_PROBES = PI_BUILTIN_PROVIDER_CONNECTION_PROBES_GENERATED;

export const RUNTIME_MODELS: Record<string, RuntimeModelInfo[]> = {
  ...NON_BUILTIN_RUNTIME_MODELS,
  builtin: Object.values(PI_BUILTIN_PROVIDER_MODELS)
    .flat()
    .map((model) => ({ id: model.id, label: model.label || formatRuntimeProviderModelLabel(model.id), verified: "launchable" as const })),
};

/** Return a declared static catalog with daemon-equivalent verification. */
export function getStaticRuntimeModelSourceSet(
  runtimeId: string,
): RuntimeModelSet | undefined {
  if (!hasStaticRuntimeModelSource(runtimeId)) return undefined;

  const runtime = runtimeId as (typeof STATIC_RUNTIME_MODEL_SOURCE_IDS)[number];
  const verified = STATIC_RUNTIME_MODEL_SOURCE_VERIFICATION[runtime];
  return {
    models: (RUNTIME_MODELS[runtime] ?? []).map((model) => ({
      ...model,
      verified: model.verified ?? verified,
    })),
  };
}

/**
 * The model id an Antigravity agent stored before a model was required
 * (#oar-raft:#25): agy chooses (the daemon passes no model). Never offered;
 * a form that loads it asks for a model, and a save refuses it.
 */
export const ANTIGRAVITY_AGY_CHOOSES_MODEL = "default";

/** Get the default model ID for a runtime. */
export function getDefaultModel(runtimeId: string): string {
  // An Antigravity agent stored before a model was required ran on agy's own
  // choice (`default`, no model passed); it keeps doing so, never "sonnet".
  if (runtimeId === "antigravity") return ANTIGRAVITY_AGY_CHOOSES_MODEL;
  // Built-in's display list is strength-sorted, while each provider's default
  // lives in PI_BUILTIN_PROVIDER_DEFAULT_MODELS (first provider is the default
  // provider, currently DeepSeek -> deepseek/deepseek-flash, #oar-raft:#53).
  if (runtimeId === "builtin") {
    const defaultProvider = BUILTIN_RUNTIME_PROVIDERS[0]?.id;
    const providerDefault = defaultProvider ? PI_BUILTIN_PROVIDER_DEFAULT_MODELS[defaultProvider] : undefined;
    if (providerDefault) return providerDefault;
  }
  // Not the catalog's first entry: see CODEX_NO_MODEL_DEFAULT_MODEL.
  if (runtimeId === "codex") return CODEX_NO_MODEL_DEFAULT_MODEL;
  const models = RUNTIME_MODELS[runtimeId];
  return models?.[0]?.id ?? "sonnet";
}

/** Get a model's display label. Falls back to the raw model ID. */
export function getModelLabel(runtimeId: string, modelId: string): string {
  const models = RUNTIME_MODELS[runtimeId];
  return models?.find((m) => m.id === modelId)?.label ?? modelId;
}

const CONTROLLED_RUNTIME_ENV_KEYS: Record<string, readonly string[]> = {
  // Built-in owns all provider credential/base-url env keys for its launch
  // plan. Scrub both keys we materialize and host provider keys Pi may read
  // directly, including defensive aliases such as ANTHROPIC_OAUTH_TOKEN.
  builtin: BUILTIN_RUNTIME_HOST_PROVIDER_ENV_SCRUB_KEYS,
  claude: ["ANTHROPIC_BASE_URL", "ANTHROPIC_API_KEY", "ANTHROPIC_CUSTOM_MODEL_OPTION"],
  // Raft sets no Codex endpoint. Current Codex ignores this variable, but
  // older builds point the built-in OpenAI provider at it, where a ChatGPT
  // login on the computer would follow (#proj-raft-computer:38b688ec).
  codex: ["OPENAI_BASE_URL"],
  // Pi-runtime builtin-provider env vars (e.g. DEEPSEEK_API_KEY). Owned by
  // PiRuntimeProviderConfig.pi-builtin → buildLaunchPlan, not by
  // user-supplied envVars: reading from PI_BUILTIN_PROVIDER_ENV_KEYS keeps
  // this list in sync as new providers are added.
  pi: Object.values(PI_BUILTIN_PROVIDER_ENV_KEYS),
  "pi-sdk": Object.values(PI_BUILTIN_PROVIDER_ENV_KEYS),
};

const RUNTIME_CONFIG_FIELDS = [
  "version",
  "runtime",
  "provider",
  "model",
  "mode",
  "reasoningEffort",
  "envVars",
  "command",
  "hostUserState",
  "loadLocalPlugins",
  "codexAccess",
  "context",
] as const;
const MODEL_CONFIG_FIELDS = ["kind", "id", "name", "contextWindow", "maxOutputTokens"] as const;
const MODE_CONFIG_FIELDS = ["kind", "serviceTier"] as const;
const CLAUDE_DEFAULT_PROVIDER_FIELDS = ["kind"] as const;
const CLAUDE_CUSTOM_PROVIDER_FIELDS = ["kind", "apiUrl", "apiKey", "authType"] as const;
const PI_DEFAULT_PROVIDER_FIELDS = ["kind"] as const;
const PI_BUILTIN_PROVIDER_FIELDS = ["kind", "providerId", "apiKey"] as const;
const BUILTIN_PRESET_PROVIDER_FIELDS = ["kind", "providerId", "apiKey"] as const;
const BUILTIN_GATEWAY_PROVIDER_FIELDS = ["kind", "providerId", "baseUrl", "apiKey", "supportsImageInput"] as const;
const BUILTIN_CONNECTION_PROVIDER_FIELDS = ["kind", "connectionId"] as const;
const UNKNOWN_PROVIDER_FIELDS = ["kind"] as const;

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function unknownFieldCount(record: Record<string, unknown>, knownFields: readonly string[]): number {
  const known = new Set(knownFields);
  return Object.keys(record).filter((key) => !known.has(key)).length;
}

function hasUnknownFields(record: Record<string, unknown>, knownFields: readonly string[]): boolean {
  return unknownFieldCount(record, knownFields) > 0;
}

function providerKnownFieldsFor(runtime: string | undefined, provider: Record<string, unknown>): readonly string[] {
  const kind = typeof provider.kind === "string" ? provider.kind : undefined;
  if (runtime === "builtin") {
    if (kind === "preset" || kind === "managed") return BUILTIN_PRESET_PROVIDER_FIELDS;
    if (kind === "gateway") return BUILTIN_GATEWAY_PROVIDER_FIELDS;
    if (kind === "connection") return BUILTIN_CONNECTION_PROVIDER_FIELDS;
  }
  if (runtime === "bottega") {
    if (kind === "preset") return BUILTIN_PRESET_PROVIDER_FIELDS;
    if (kind === "gateway") return BUILTIN_GATEWAY_PROVIDER_FIELDS;
  }
  if (runtime === "claude") {
    if (kind === "default") return CLAUDE_DEFAULT_PROVIDER_FIELDS;
    if (kind === "custom") return CLAUDE_CUSTOM_PROVIDER_FIELDS;
  }
  if (runtime === "pi" || runtime === "pi-sdk") {
    if (kind === "default") return PI_DEFAULT_PROVIDER_FIELDS;
    if (kind === "pi-builtin") return PI_BUILTIN_PROVIDER_FIELDS;
  }
  return UNKNOWN_PROVIDER_FIELDS;
}

function providerKind(config: RuntimeConfig): string {
  return config.provider?.kind ?? "none";
}

function providerKeyPresent(config: RuntimeConfig): boolean {
  if (config.runtime === "builtin") {
    // Hydration may omit provider when private runtimeConfig was stripped.
    return Boolean(config.provider && config.provider.kind !== "connection" && config.provider.apiKey.length > 0);
  }
  if (config.runtime === "claude") return config.provider?.kind === "custom" && config.provider.apiKey.length > 0;
  if (config.runtime === "pi" || config.runtime === "pi-sdk") return config.provider?.kind === "pi-builtin" && config.provider.apiKey.length > 0;
  if (config.runtime === "bottega") return Boolean(config.provider && config.provider.apiKey.length > 0);
  return false;
}

function builtInSelectionTraceAttrs(config: RuntimeConfig): Pick<RuntimeConfigParseTraceAttrs, "provider_id" | "model_id" | "model_kind" | "base_url_present" | "base_url_host_class"> {
  if (config.runtime !== "builtin") return {};
  // Match runtimeConfigLegacy: member projections / agent:created can strip
  // private runtimeConfig, so Built-in may hydrate without provider. Trace
  // attrs must fail soft — never throw on read paths.
  const provider = config.provider;
  return {
    ...(provider && provider.kind !== "connection" ? { provider_id: provider.providerId } : {}),
    model_kind: config.model.kind,
    ...(config.model.kind === "preset" ? { model_id: config.model.id } : {}),
    ...(provider?.kind === "gateway"
      ? {
          base_url_present: true,
          base_url_host_class: classifyBuiltInGatewayBaseUrlHost(provider.baseUrl),
        }
      : {}),
  };
}

export function isBuiltInRuntimeProviderId(value: string): value is BuiltInRuntimeProviderId {
  return Object.prototype.hasOwnProperty.call(BUILTIN_RUNTIME_PROVIDER_ENV_KEYS, value);
}

export function isBuiltInRuntimeGatewayProviderId(value: string): value is BuiltInRuntimeGatewayProviderId {
  return Object.prototype.hasOwnProperty.call(BUILTIN_RUNTIME_GATEWAY_PROVIDER_ENV_KEYS, value);
}

/**
 * Built-in preset providers whose Model field also accepts a typed model id
 * that is not in Pi's catalog, and whose limits are explicit overrides for any
 * model, listed ones included (task #10, #wg-runtime-form): every provider
 * whose catalog models all share one transport (api, base URL, static
 * headers; computed by the generator), which a typed id then runs on, plus
 * OpenRouter, whose catalog mixes its Anthropic and OpenAI endpoints (a typed
 * id keeps the transport of its first catalog entry, as it always has). A stored
 * custom name is the provider's own API id (`moonshotai/kimi-k2.6` on
 * OpenRouter, `qwen4-preview` on Qwen Token Plan), never Raft's `provider/`
 * catalog value (normalizeBuiltInPresetCustomModel). A Computer that runs such
 * a model reports the provider in its Built-in catalog's
 * `customModelProviderIds`; an older Computer's parser rejects the config, so
 * the server checks that first.
 */
export const BUILTIN_RUNTIME_CUSTOM_MODEL_PRESET_PROVIDER_IDS: readonly BuiltInRuntimeProviderId[] = [
  ...new Set<BuiltInRuntimeProviderId>(["openrouter", ...PI_BUILTIN_UNIFORM_TRANSPORT_PROVIDER_IDS_GENERATED]),
];

export function isBuiltInRuntimeCustomModelPresetProviderId(value: string): boolean {
  return (BUILTIN_RUNTIME_CUSTOM_MODEL_PRESET_PROVIDER_IDS as readonly string[]).includes(value);
}

/**
 * Whether a typed model id outside Pi's catalog runs with reasoning on, so a
 * reasoning effort applies to it: on a provider every catalog model of which
 * reasons (computed by the generator), and on OpenRouter, whose typed ids
 * always have. Elsewhere (OpenAI, whose catalog has non-reasoning models)
 * nothing tells, so it runs without, and the form refuses an effort for it.
 */
export function builtInPresetTypedModelReasons(providerId: string): boolean {
  return providerId === "openrouter"
    || (PI_BUILTIN_ALL_REASONING_PROVIDER_IDS_GENERATED as readonly string[]).includes(providerId);
}

function normalizeEnvVars(envVars: unknown): Record<string, string> | null {
  if (!isPlainRecord(envVars)) return null;
  const normalized: Record<string, string> = {};
  for (const [key, value] of Object.entries(envVars)) {
    if (typeof key === "string" && typeof value === "string") {
      normalized[key] = value;
    }
  }
  return Object.keys(normalized).length > 0 ? normalized : null;
}

const RUNTIME_CONFIG_ENV_KEY_REGEX = /^[A-Za-z_][A-Za-z0-9_]*$/;

function parseStrictEnvVars(value: unknown): Record<string, string> | null | string {
  if (value === undefined || value === null) return null;
  if (!isPlainRecord(value)) return "runtimeConfig.envVars must be an object";
  const normalized: Record<string, string> = {};
  for (const [key, envValue] of Object.entries(value)) {
    if (typeof envValue !== "string") return "runtimeConfig.envVars keys and values must be strings";
    if (!RUNTIME_CONFIG_ENV_KEY_REGEX.test(key)) {
      return `Invalid runtimeConfig.envVars key "${key}": must match [A-Za-z_][A-Za-z0-9_]*`;
    }
    if (key.includes("\0") || envValue.includes("\0")) {
      return "runtimeConfig.envVars keys and values must not contain null bytes";
    }
    normalized[key] = envValue;
  }
  return Object.keys(normalized).length > 0 ? normalized : null;
}

export function getControlledRuntimeEnvKeys(runtime: string): readonly string[] {
  return CONTROLLED_RUNTIME_ENV_KEYS[runtime] ?? [];
}

export function stripControlledRuntimeEnvVars(
  runtime: string,
  envVars: Record<string, string> | null | undefined,
): Record<string, string> | null {
  const normalized = normalizeEnvVars(envVars);
  if (!normalized) return null;
  for (const key of Object.keys(normalized)) {
    if (isControlledRuntimeEnvKey(runtime, key)) delete normalized[key];
  }
  return Object.keys(normalized).length > 0 ? normalized : null;
}

/**
 * Whether `key` is one of the runtime's own env keys, in any case: Windows
 * reads env names case-insensitively, so `Anthropic_Base_Url` would still
 * reach the runtime as its base URL.
 */
export function isControlledRuntimeEnvKey(runtime: string, key: string): boolean {
  const upper = key.toUpperCase();
  return getControlledRuntimeEnvKeys(runtime).some((controlled) => controlled.toUpperCase() === upper);
}

/**
 * Whether any runtime's own settings control `key` (in any case): an
 * `agent:create` card's suggestedEnvVars may not propose one, whichever
 * runtime the person ends up picking.
 */
export function isControlledEnvKeyOfAnyRuntime(key: string): boolean {
  return Object.keys(CONTROLLED_RUNTIME_ENV_KEYS).some((runtime) => isControlledRuntimeEnvKey(runtime, key));
}

function isPresetRuntimeModel(runtime: string, model: string): boolean {
  return (RUNTIME_MODELS[runtime] ?? []).some((candidate) => candidate.id === model);
}

/**
 * task #10: the provider's own model id (the "Pi id") for a Built-in catalog id
 * of a preset provider that takes a typed model: the catalog id minus exactly
 * one leading `<provider>/` (Raft's namespace). `openrouter/moonshotai/kimi-k2.6`
 * is `moonshotai/kimi-k2.6`; `openrouter/openrouter/auto` is `openrouter/auto`.
 */
export function builtInPresetProviderModelId(providerId: string, catalogId: string): string {
  const prefix = `${providerId}/`;
  return catalogId.startsWith(prefix) ? catalogId.slice(prefix.length) : catalogId;
}

/**
 * Whether a provider's own API ids can begin with its Raft id, so that an
 * unlisted `<provider>/<x>` may be one of them: true when its catalog lists
 * such an id (OpenRouter's `openrouter/auto`, Raft's
 * `openrouter/openrouter/auto`). Elsewhere (`qwen3.8-max` on Qwen Token Plan)
 * a leading `<provider>/` is only ever Raft's namespace.
 */
function builtInProviderApiIdsMayCarryProviderPrefix(providerId: string): boolean {
  const ownPrefix = `${providerId}/${providerId}/`;
  return (PI_BUILTIN_PROVIDER_MODELS[providerId] ?? []).some((candidate) => candidate.id.startsWith(ownPrefix));
}

/**
 * task #10: how every write path stores a typed model on a preset provider
 * that takes one (BUILTIN_RUNTIME_CUSTOM_MODEL_PRESET_PROVIDER_IDS). Two
 * steps, and the model a name means never depends on its limits:
 *
 * 1. Resolve `custom.name` to the provider's API id (the "Pi id"), ignoring
 *    limits:
 *    - a name that is itself a listed API id (`<provider>/<name>` is a catalog
 *      id) IS that API id, unchanged: `openrouter/auto` (Pi lists
 *      `openrouter/openrouter/auto`), `moonshotai/kimi-k2.6`, `auto`,
 *      `qwen3.8-max`;
 *    - else a name that is a listed catalog id is Raft's form: exactly one
 *      `<provider>/` comes off (`openrouter/openrouter/auto` ->
 *      `openrouter/auto`, `qwen-token-plan/qwen3.8-max` -> `qwen3.8-max`);
 *    - else (unlisted) the name is the API id the user gave, kept as typed.
 *      On OpenRouter an unlisted `openrouter/<x>/<y>` could be an OpenRouter
 *      id or a mistyped Raft id; nothing can tell.
 *    Where the provider's own ids never start with `<provider>/`
 *    (builtInProviderApiIdsMayCarryProviderPrefix: every provider but
 *    OpenRouter) a leading `<provider>/` is only ever Raft's namespace, so
 *    every one comes off first: `qwen-token-plan/qwen4-preview` and
 *    `qwen4-preview` both store `qwen4-preview`, and
 *    `qwen-token-plan/qwen-token-plan/qwen3.8-max` is `qwen3.8-max` at once
 *    (stripping one per read would change it again on the next).
 * 2. Then the limits decide only how it is stored: a listed API id without a
 *    limit is its preset (`<provider>/<API id>`); with a limit (an explicit
 *    override of the catalog's value) it is a custom model named by its API
 *    id; an unlisted id is custom. So the provider only ever sees its own id,
 *    never Raft's namespace, a stored config parses to itself, and clearing
 *    the limits gives the preset of the same model.
 *
 * The parser applies it to a direct preset; a saved preset connection's
 * provider is known only to the server, which applies it once it has
 * resolved the connection.
 */
export function normalizeBuiltInPresetCustomModel(
  providerId: string,
  model: Extract<RuntimeModelConfig, { kind: "custom" }>,
): RuntimeModelConfig {
  const prefix = `${providerId}/`;
  let apiId = model.name;
  if (!builtInProviderApiIdsMayCarryProviderPrefix(providerId)) {
    // A bare prefix is not an id: kept as typed rather than emptied.
    while (apiId.startsWith(prefix) && apiId.length > prefix.length) apiId = apiId.slice(prefix.length);
  } else if (!isBuiltInProviderModel(providerId, `${prefix}${apiId}`) && isBuiltInProviderModel(providerId, apiId)) {
    apiId = builtInPresetProviderModelId(providerId, apiId);
  }
  if (!isBuiltInProviderModel(providerId, `${prefix}${apiId}`)) return apiId === model.name ? model : { ...model, name: apiId };
  const limited = model.contextWindow !== undefined || model.maxOutputTokens !== undefined;
  return limited ? { ...model, name: apiId } : { kind: "preset", id: `${prefix}${apiId}` };
}

function isBuiltInProviderModel(providerId: string, modelId: string): boolean {
  return (PI_BUILTIN_PROVIDER_MODELS[providerId] ?? []).some((candidate) => candidate.id === modelId);
}

/** A catalog model's context window in tokens; undefined for a model the catalog does not list. */
export function piBuiltinModelContextWindow(providerId: string, modelId: string): number | undefined {
  return (PI_BUILTIN_PROVIDER_MODELS[providerId] ?? []).find((candidate) => candidate.id === modelId)?.contextWindow;
}

function customProviderConfigError(provider: { apiUrl: string; apiKey: string }): string | null {
  if (!provider.apiUrl.trim()) return "runtimeConfig.provider.apiUrl is required";
  if (!provider.apiKey.trim()) return "runtimeConfig.provider.apiKey is required";
  let parsed: URL;
  try {
    parsed = new URL(provider.apiUrl);
  } catch {
    return "runtimeConfig.provider.apiUrl must be a valid URL";
  }
  if (parsed.username || parsed.password) {
    return "runtimeConfig.provider.apiUrl must not contain credentials";
  }
  return null;
}

function builtInGatewayProviderConfigError(provider: { baseUrl: string; apiKey: string }): string | null {
  if (!provider.baseUrl.trim()) return "runtimeConfig.provider.baseUrl is required";
  if (!provider.apiKey.trim()) return "runtimeConfig.provider.apiKey is required";
  let parsed: URL;
  try {
    parsed = new URL(provider.baseUrl);
  } catch {
    return "runtimeConfig.provider.baseUrl must be a valid URL";
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    return "runtimeConfig.provider.baseUrl must use http:// or https://";
  }
  if (parsed.username || parsed.password) {
    return "runtimeConfig.provider.baseUrl must not contain credentials";
  }
  return null;
}

function classifyBuiltInGatewayBaseUrlHost(baseUrl: string): BuiltInRuntimeGatewayBaseUrlHostClass {
  let hostname = "";
  try {
    hostname = new URL(baseUrl).hostname.toLowerCase();
  } catch {
    return "public";
  }
  if (hostname === "localhost" || hostname === "::1" || hostname === "[::1]" || hostname.startsWith("127.")) return "localhost";
  const ipv4 = hostname.match(/^(\d+)\.(\d+)\.(\d+)\.(\d+)$/);
  if (ipv4) {
    const octets = ipv4.slice(1).map((part) => Number(part));
    const [a, b] = octets;
    if (a === 10 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) || (a === 169 && b === 254)) return "private";
  }
  if (
    hostname === "0.0.0.0"
    || hostname === "::"
    || hostname.startsWith("fc")
    || hostname.startsWith("fd")
    || hostname.startsWith("fe80:")
  ) {
    return "private";
  }
  return "public";
}

function isKnownReasoningEffort(value: unknown): value is KnownReasoningEffort {
  return (
    value === "off"
    || value === "minimal"
    || value === "low"
    || value === "medium"
    || value === "high"
    || value === "xhigh"
    || value === "max"
    || value === "ultra"
    || value === "persistent"
  );
}

function runtimeConfigError(reason: RuntimeConfigParseReason, error: string, runtime?: string, providerKindValue?: string): RuntimeConfigParseResult {
  return {
    ok: false,
    error,
    trace: {
      outcome: "rejected",
      ...(runtime ? { runtime } : {}),
      ...(providerKindValue ? { provider_kind: providerKindValue } : {}),
      reason,
    },
  };
}

function parseStrictModelConfig(runtime: string, value: unknown): RuntimeModelConfig | string {
  if (!isPlainRecord(value)) return "runtimeConfig.model must be an object";
  if (hasUnknownFields(value, MODEL_CONFIG_FIELDS)) return "runtimeConfig.model contains unknown fields";
  if (value.kind === "custom") {
    if (typeof value.name !== "string" || !value.name.trim()) return "runtimeConfig.model.name is required";
    const limits = parseCustomModelLimits(runtime, value);
    if (typeof limits === "string") return limits;
    return { kind: "custom", name: value.name.trim(), ...limits };
  }
  if (value.contextWindow !== undefined || value.maxOutputTokens !== undefined) {
    return "runtimeConfig.model limits are only for a custom model";
  }
  if (value.kind === "preset") {
    return typeof value.id === "string" && value.id.trim()
      ? { kind: "preset", id: value.id.trim() }
      : "runtimeConfig.model.id is required";
  }
  return "runtimeConfig.model.kind is invalid";
}

/** A custom model's optional declared limits (#proj-runtime:#50); null/absent: not set. */
export function parseCustomModelLimits(
  runtime: string,
  value: Record<string, unknown>,
): { contextWindow?: number; maxOutputTokens?: number } | string {
  const contextWindow = value.contextWindow ?? undefined;
  const maxOutputTokens = value.maxOutputTokens ?? undefined;
  if (contextWindow === undefined && maxOutputTokens === undefined) return {};
  if (runtime !== "builtin" && runtime !== "bottega") return "runtimeConfig.model limits are only for the builtin and bottega runtimes";
  if (contextWindow !== undefined && (!Number.isSafeInteger(contextWindow) || (contextWindow as number) <= 0 || (contextWindow as number) > CUSTOM_MODEL_CONTEXT_WINDOW_MAX)) {
    return `runtimeConfig.model.contextWindow must be a positive integer up to ${CUSTOM_MODEL_CONTEXT_WINDOW_MAX}`;
  }
  if (maxOutputTokens !== undefined && (!Number.isSafeInteger(maxOutputTokens) || (maxOutputTokens as number) <= 0 || (maxOutputTokens as number) > CUSTOM_MODEL_MAX_OUTPUT_TOKENS_MAX)) {
    return `runtimeConfig.model.maxOutputTokens must be a positive integer up to ${CUSTOM_MODEL_MAX_OUTPUT_TOKENS_MAX}`;
  }
  if (contextWindow !== undefined && maxOutputTokens !== undefined && (maxOutputTokens as number) > (contextWindow as number)) {
    return "runtimeConfig.model.maxOutputTokens must not exceed contextWindow";
  }
  return {
    ...(contextWindow !== undefined ? { contextWindow: contextWindow as number } : {}),
    ...(maxOutputTokens !== undefined ? { maxOutputTokens: maxOutputTokens as number } : {}),
  };
}

function parseStrictModeConfig(value: unknown): RuntimeModeConfig | string {
  if (value === undefined || value === null) return { kind: "default" };
  if (!isPlainRecord(value)) return "runtimeConfig.mode must be an object";
  if (hasUnknownFields(value, MODE_CONFIG_FIELDS)) return "runtimeConfig.mode contains unknown fields";
  if (value.kind !== "default" && value.kind !== "fast") return "runtimeConfig.mode.kind is invalid";
  if (value.serviceTier === undefined) return { kind: value.kind };
  if (value.kind !== "fast") return "runtimeConfig.mode.serviceTier is only valid with fast mode";
  if (!isRuntimeServiceTierId(value.serviceTier)) return "runtimeConfig.mode.serviceTier is invalid";
  return { kind: "fast", serviceTier: value.serviceTier };
}

/** The reason a start refuses a Built-in config with no provider (the strict parser's words). */
const BUILTIN_RUNTIME_PROVIDER_REQUIRED_REASON = "runtimeConfig.provider is required for runtime: builtin";

function parseStrictProviderConfig(
  runtime: string,
  value: unknown,
): BuiltInRuntimeProviderConfig | ClaudeRuntimeProviderConfig | PiRuntimeProviderConfig | string | undefined {
  if (value === undefined || value === null) {
    if (runtime === "claude" || runtime === "pi" || runtime === "pi-sdk") return { kind: "default" };
    if (runtime === "builtin") return BUILTIN_RUNTIME_PROVIDER_REQUIRED_REASON;
    return undefined;
  }
  if (!isPlainRecord(value)) return "runtimeConfig.provider must be an object";
  const rawKind = typeof value.kind === "string" ? value.kind : undefined;
  if (runtime === "builtin" || runtime === "bottega") {
    // Saved provider connections are removed: a write can no longer bind one.
    // (Hydration still reads a stored one, so a Computer on an older config
    // keeps parsing it.) Bottega never took one.
    if (rawKind === "connection") return "runtimeConfig.provider.kind connection was removed; choose a provider and its API key";
    if (rawKind === "preset") {
      if (hasUnknownFields(value, providerKnownFieldsFor(runtime, value))) return "runtimeConfig.provider contains unknown fields";
      if (typeof value.providerId !== "string" || !value.providerId.trim()) return "runtimeConfig.provider.providerId is required";
      if (typeof value.apiKey !== "string" || !value.apiKey.trim()) return "runtimeConfig.provider.apiKey is required";
      const providerId = value.providerId.trim();
      if (!isBuiltInRuntimeProviderId(providerId)) {
        return `runtimeConfig.provider.providerId ${providerId} is not a known Built-in provider`;
      }
      return { kind: "preset", providerId, apiKey: value.apiKey.trim() };
    }
    if (rawKind === "gateway") {
      if (hasUnknownFields(value, providerKnownFieldsFor(runtime, value))) return "runtimeConfig.provider contains unknown fields";
      if (typeof value.providerId !== "string" || !value.providerId.trim()) return "runtimeConfig.provider.providerId is required";
      if (typeof value.baseUrl !== "string" || !value.baseUrl.trim()) return "runtimeConfig.provider.baseUrl is required";
      if (typeof value.apiKey !== "string" || !value.apiKey.trim()) return "runtimeConfig.provider.apiKey is required";
      if (value.supportsImageInput !== undefined && typeof value.supportsImageInput !== "boolean") {
        return "runtimeConfig.provider.supportsImageInput must be a boolean";
      }
      const providerId = value.providerId.trim();
      if (!isBuiltInRuntimeGatewayProviderId(providerId)) {
        return `runtimeConfig.provider.providerId ${providerId} is not a known Built-in gateway provider`;
      }
      const provider = {
        kind: "gateway" as const,
        providerId,
        baseUrl: value.baseUrl.trim(),
        apiKey: value.apiKey.trim(),
        ...(value.supportsImageInput === undefined
          ? {}
          : { supportsImageInput: value.supportsImageInput }),
      };
      const error = builtInGatewayProviderConfigError(provider);
      if (error) return error;
      return provider;
    }
    if (rawKind === "default" || rawKind === "custom" || rawKind === "pi-builtin") {
      return `runtimeConfig.provider is not supported for runtime: ${runtime}`;
    }
    return "runtimeConfig.provider.kind is invalid";
  }
  if (runtime === "claude") {
    if (rawKind === "default") {
      return hasUnknownFields(value, providerKnownFieldsFor(runtime, value))
        ? "runtimeConfig.provider contains unknown fields"
        : { kind: "default" };
    }
    if (rawKind === "custom") {
      if (hasUnknownFields(value, providerKnownFieldsFor(runtime, value))) return "runtimeConfig.provider contains unknown fields";
      if (typeof value.apiUrl !== "string" || !value.apiUrl.trim()) return "runtimeConfig.provider.apiUrl is required";
      if (typeof value.apiKey !== "string" || !value.apiKey.trim()) return "runtimeConfig.provider.apiKey is required";
      if (value.authType !== undefined && value.authType !== "api_key" && value.authType !== "auth_token") {
        return "runtimeConfig.provider.authType must be api_key or auth_token";
      }
      const provider = {
        kind: "custom" as const,
        apiUrl: value.apiUrl.trim(),
        apiKey: value.apiKey.trim(),
        ...(value.authType === "auth_token" ? { authType: "auth_token" as const } : {}),
      };
      const error = customProviderConfigError(provider);
      if (error) return error;
      return provider;
    }
    if (rawKind === "pi-builtin") return "runtimeConfig.provider is not supported for runtime: claude";
    return "runtimeConfig.provider.kind is invalid";
  }
  if (runtime === "pi" || runtime === "pi-sdk") {
    if (rawKind === "default") {
      return hasUnknownFields(value, providerKnownFieldsFor(runtime, value))
        ? "runtimeConfig.provider contains unknown fields"
        : { kind: "default" };
    }
    if (rawKind === "pi-builtin") {
      if (hasUnknownFields(value, providerKnownFieldsFor(runtime, value))) return "runtimeConfig.provider contains unknown fields";
      if (typeof value.providerId !== "string" || !value.providerId.trim()) return "runtimeConfig.provider.providerId is required";
      if (typeof value.apiKey !== "string" || !value.apiKey.trim()) return "runtimeConfig.provider.apiKey is required";
      if (!Object.prototype.hasOwnProperty.call(PI_BUILTIN_PROVIDER_ENV_KEYS, value.providerId.trim())) {
        return `runtimeConfig.provider.providerId ${value.providerId.trim()} is not a known Pi builtin provider`;
      }
      return { kind: "pi-builtin", providerId: value.providerId.trim(), apiKey: value.apiKey.trim() };
    }
    if (rawKind === "custom") return `runtimeConfig.provider is not supported for runtime: ${runtime}`;
    return "runtimeConfig.provider.kind is invalid";
  }
  return `runtimeConfig.provider is not supported for runtime: ${runtime}`;
}

type ReasoningEffortParseResult =
  | { ok: true; value: RuntimeReasoningEffort | null }
  | { ok: false; error: string };

function parseStrictReasoningEffortConfig(runtime: string, value: unknown): ReasoningEffortParseResult {
  if (value === undefined || value === null) return { ok: true, value: null };
  if (!REASONING_EFFORT_RUNTIMES.has(runtime)) {
    return { ok: false, error: `runtimeConfig.reasoningEffort is not supported for runtime: ${runtime}` };
  }
  if (
    typeof value !== "string"
    || !value
    || value.trim() !== value
    || value.includes("\0")
    // Kimi Code owns its effort strings (its own "off" among them); every other
    // runtime uses the shared set, where off/minimal are Pi-only.
    || (runtime !== "kimi-sdk"
      && !isPassthroughReasoningEffort(runtime, value)
      && (!isKnownReasoningEffort(value) || !isReasoningEffortOfferedOnRuntime(runtime, value)))
  ) {
    return { ok: false, error: `Invalid reasoning effort: ${value}` };
  }
  return { ok: true, value };
}

function composeRuntimeConfig(input: {
  runtime: string;
  provider?: BuiltInRuntimeProviderConfig | ClaudeRuntimeProviderConfig | PiRuntimeProviderConfig;
  model: RuntimeModelConfig;
  mode: RuntimeModeConfig;
  reasoningEffort?: RuntimeReasoningEffort | null;
  envVars?: Record<string, string> | null;
  command?: string | null;
  loadLocalPlugins?: boolean;
  codexAccess?: CodexAccess;
  context?: number;
}): RuntimeConfig {
  const base = {
    version: RUNTIME_CONFIG_VERSION,
    model: input.model,
    mode: input.mode,
    reasoningEffort: input.reasoningEffort ?? null,
    envVars: input.envVars ?? null,
  };
  if (input.runtime === "builtin") {
    return {
      ...base,
      runtime: "builtin",
      provider: input.provider as BuiltInRuntimeProviderConfig,
      hostUserState: "forbidden",
      ...(input.loadLocalPlugins !== undefined ? { loadLocalPlugins: input.loadLocalPlugins } : {}),
    };
  }
  if (input.runtime === "claude") {
    return {
      ...base,
      runtime: "claude",
      provider: input.provider as ClaudeRuntimeProviderConfig | undefined,
      ...(input.command ? { command: input.command } : {}),
    };
  }
  if (input.runtime === "pi" || input.runtime === "pi-sdk") {
    return {
      ...base,
      runtime: input.runtime,
      provider: input.provider as PiRuntimeProviderConfig | undefined,
    };
  }
  if (input.runtime === "bottega") {
    return {
      ...base,
      runtime: "bottega",
      ...(input.provider ? { provider: input.provider as BottegaRuntimeProviderConfig } : {}),
      ...(input.context !== undefined ? { context: input.context } : {}),
    };
  }
  if (input.runtime === "codex") {
    return {
      ...base,
      runtime: "codex",
      ...(input.codexAccess !== undefined ? { codexAccess: input.codexAccess } : {}),
    };
  }
  return {
    ...base,
    runtime: input.runtime as ProviderlessRuntimeId,
  };
}

export function hydrateRuntimeConfig(input: RuntimeConfigHydrationInput): RuntimeConfig {
  return hydrateRuntimeConfigWithTrace(input).config;
}

/**
 * Reconstruct a complete current RuntimeConfig for read/launch paths from the
 * persisted structured runtimeConfig plus older agent columns
 * (`runtime`/`model`/`reasoningEffort`/`envVars`). "Hydrate" here means filling
 * the canonical object from storage-era shapes; it is not the strict write
 * validator. Current create/update requests must use parseRuntimeConfig.
 */
export function hydrateRuntimeConfigWithTrace(input: RuntimeConfigHydrationInput): { config: RuntimeConfig; trace: RuntimeConfigParseTraceAttrs } {
  return hydrateLegacyRuntimeConfigWithTrace(input, {
    runtimeConfigVersion: RUNTIME_CONFIG_VERSION,
    runtimeModels: RUNTIME_MODELS,
    runtimeConfigFields: RUNTIME_CONFIG_FIELDS,
    modelConfigFields: MODEL_CONFIG_FIELDS,
    modeConfigFields: MODE_CONFIG_FIELDS,
    getDefaultModel,
    builtinProviderEnvKeys: BUILTIN_RUNTIME_PROVIDER_ENV_KEYS,
    builtinGatewayProviderEnvKeys: BUILTIN_RUNTIME_GATEWAY_PROVIDER_ENV_KEYS,
    piBuiltinProviderEnvKeys: PI_BUILTIN_PROVIDER_ENV_KEYS,
    providerKnownFieldsFor,
    stripControlledRuntimeEnvVars,
    composeRuntimeConfig,
  });
}

export function parseRuntimeConfig(input: RuntimeConfigHydrationInput): RuntimeConfigParseResult {
  const raw = input.runtimeConfig;
  if (raw === undefined || raw === null) {
    const config = hydrateRuntimeConfig(input);
    if (config.runtime === "builtin") {
      return runtimeConfigError("invalid_provider", BUILTIN_RUNTIME_PROVIDER_REQUIRED_REASON, config.runtime, providerKind(config));
    }
    const providerError = config.runtime === "claude" && config.provider?.kind === "custom"
      ? customProviderConfigError(config.provider)
      : null;
    if (providerError) return runtimeConfigError(reasonForValidationError(providerError), providerError, config.runtime, providerKind(config));
    const reasoningEffort = parseStrictReasoningEffortConfig(config.runtime, config.reasoningEffort);
    if (!reasoningEffort.ok) {
      return runtimeConfigError(reasonForValidationError(reasoningEffort.error), reasoningEffort.error, config.runtime, providerKind(config));
    }
    return {
      ok: true,
      config,
      trace: { outcome: "accepted", runtime: config.runtime, provider_kind: providerKind(config), ...builtInSelectionTraceAttrs(config) },
    };
  }
  if (!isPlainRecord(raw)) return runtimeConfigError("not_object", "runtimeConfig must be an object");
  if (hasUnknownFields(raw, RUNTIME_CONFIG_FIELDS)) {
    return runtimeConfigError(
      "unknown_field",
      "runtimeConfig contains unknown fields",
      typeof raw.runtime === "string" ? raw.runtime : undefined,
      isPlainRecord(raw.provider) && typeof raw.provider.kind === "string" ? raw.provider.kind : undefined,
    );
  }
  if (raw.version !== RUNTIME_CONFIG_VERSION) {
    return runtimeConfigError("unsupported_version", "runtimeConfig version is unsupported");
  }
  const runtime = typeof raw.runtime === "string" ? raw.runtime.trim() : "";
  if (!runtime) return runtimeConfigError("missing_runtime", "runtimeConfig.runtime is required");
  // Installed mobile clients (kotlinx.serialization with encodeDefaults and
  // explicit nulls) send every optional field, unset ones as `null`. An
  // explicit null means "not set", exactly like an omitted key, so it must not
  // fail validation; any other non-boolean value is still refused, and a null
  // never turns local extensions on.
  const hostUserState = raw.hostUserState === null ? undefined : raw.hostUserState;
  const loadLocalPlugins = raw.loadLocalPlugins === null ? undefined : raw.loadLocalPlugins;
  if (runtime === "builtin" && hostUserState !== undefined && hostUserState !== "forbidden") {
    return runtimeConfigError("unknown_field", "runtimeConfig.hostUserState must be forbidden for runtime: builtin", runtime);
  }

  if (loadLocalPlugins !== undefined && (runtime !== "builtin" || typeof loadLocalPlugins !== "boolean")) {
    return runtimeConfigError("unknown_field", "runtimeConfig.loadLocalPlugins must be a boolean for runtime: builtin", runtime);
  }
  // Task #113: absent (or null, as installed mobile clients send) is All Access.
  const codexAccess = raw.codexAccess === null ? undefined : raw.codexAccess;
  if (codexAccess !== undefined && (runtime !== "codex" || !isCodexAccess(codexAccess))) {
    return runtimeConfigError("unknown_field", "runtimeConfig.codexAccess must be auto or inherit for runtime: codex", runtime);
  }
  // Absent (or null) leaves the context size to bottega.
  const context = raw.context === null ? undefined : raw.context;
  if (context !== undefined && (runtime !== "bottega" || !isBottegaContext(context))) {
    return runtimeConfigError(
      "unknown_field",
      `runtimeConfig.context must be an integer from ${BOTTEGA_CONTEXT_MIN} to ${CUSTOM_MODEL_CONTEXT_WINDOW_MAX} for runtime: bottega`,
      runtime,
    );
  }

  const parsedModel = parseStrictModelConfig(runtime, raw.model);
  if (typeof parsedModel === "string") return runtimeConfigError("invalid_model", parsedModel, runtime);
  let model: RuntimeModelConfig = parsedModel;

  const mode = parseStrictModeConfig(raw.mode);
  if (typeof mode === "string") return runtimeConfigError("invalid_mode", mode, runtime);
  if (mode.kind === "fast" && !RUNTIME_FAST_MODE_RUNTIMES.has(runtime)) {
    return runtimeConfigError("unsupported_fast_mode", `runtimeConfig.mode is not supported for runtime: ${runtime}`, runtime);
  }
  if (mode.kind === "fast" && mode.serviceTier !== undefined && !RUNTIME_SERVICE_TIER_RUNTIMES.has(runtime)) {
    return runtimeConfigError("unsupported_fast_mode", `runtimeConfig.mode.serviceTier is not supported for runtime: ${runtime}`, runtime);
  }

  const rawProviderKind = isPlainRecord(raw.provider) && typeof raw.provider.kind === "string" ? raw.provider.kind : undefined;
  const provider = parseStrictProviderConfig(runtime, raw.provider);
  if (typeof provider === "string") {
    const reason: RuntimeConfigParseReason = provider.includes("not supported")
      ? "cross_runtime_provider"
      : provider.includes("unknown fields")
        ? "unknown_field"
        : "invalid_provider";
    return runtimeConfigError(reason, provider, runtime, rawProviderKind);
  }
  // Bottega selects a preset provider's model from the catalog alone: a typed
  // id (task #10) is Built-in's, registered by its launch, and bottega's
  // catalog would not know it.
  if (runtime === "bottega" && provider?.kind === "preset" && model.kind === "custom") {
    return runtimeConfigError("invalid_model", "runtimeConfig.model.kind custom is not supported for Bottega preset providers", runtime, rawProviderKind);
  }
  if ((runtime === "builtin" || runtime === "bottega") && provider?.kind === "preset") {
    if (model.kind === "custom" && isBuiltInRuntimeCustomModelPresetProviderId(provider.providerId)) {
      model = normalizeBuiltInPresetCustomModel(provider.providerId, model);
    }
    if (model.kind === "custom" && !isBuiltInRuntimeCustomModelPresetProviderId(provider.providerId)) {
      const result = runtimeConfigError("invalid_model", "runtimeConfig.model.kind custom is not supported for runtime: builtin", runtime, rawProviderKind);
      return { ...result, trace: { ...result.trace, provider_id: provider.providerId, model_kind: model.kind } };
    }
    if (model.kind === "preset" && !isBuiltInProviderModel(provider.providerId, model.id)) {
      const result = runtimeConfigError("invalid_model", `runtimeConfig.model.id is not supported for Built-in provider ${provider.providerId}`, runtime, rawProviderKind);
      return { ...result, trace: { ...result.trace, provider_id: provider.providerId, model_kind: model.kind, model_id: model.id } };
    }
  }
  if ((runtime === "builtin" || runtime === "bottega") && provider?.kind === "gateway" && model.kind !== "custom") {
    const result = runtimeConfigError("invalid_model", "runtimeConfig.model.kind preset is not supported for Built-in gateway providers", runtime, rawProviderKind);
    return {
      ...result,
      trace: {
        ...result.trace,
        provider_id: provider.providerId,
        model_kind: model.kind,
        ...(model.kind === "preset" ? { model_id: model.id } : {}),
        base_url_present: true,
        base_url_host_class: classifyBuiltInGatewayBaseUrlHost(provider.baseUrl),
      },
    };
  }

  const envVars = parseStrictEnvVars(raw.envVars);
  if (typeof envVars === "string") {
    return runtimeConfigError("invalid_env_vars", envVars, runtime, rawProviderKind);
  }

  let command: string | undefined;
  if (raw.command !== undefined && raw.command !== null) {
    if (runtime !== "claude") {
      return runtimeConfigError("unsupported_command", `runtimeConfig.command is not supported for runtime: ${runtime}`, runtime, rawProviderKind);
    }
    if (typeof raw.command !== "string" || !raw.command.trim()) {
      return runtimeConfigError("invalid_command", "runtimeConfig.command is required", runtime, rawProviderKind);
    }
    command = raw.command.trim();
    if (command.includes("\0")) {
      return runtimeConfigError("invalid_command", "runtimeConfig.command must not contain null bytes", runtime, rawProviderKind);
    }
  }

  const reasoningEffort = parseStrictReasoningEffortConfig(runtime, raw.reasoningEffort ?? input.reasoningEffort ?? null);
  if (!reasoningEffort.ok) {
    return runtimeConfigError(reasonForValidationError(reasoningEffort.error), reasoningEffort.error, runtime, rawProviderKind);
  }
  // Fail-closed per-model gate (task #496): max/ultra are Codex-GPT-5.6-only
  // (declared via `supportedReasoningEfforts`). Drop an effort a KNOWN preset model
  // doesn't allow, so e.g. Claude + ultra normalizes to null instead of persisting
  // / launching an invalid combo. The UI picker already hides it; this guards the
  // API/daemon path (Jianwei's fail-closed point). Custom models pass through —
  // their capability is unknown, so we don't over-restrict them.
  const gatedReasoningEffort = runtime !== "kimi-sdk" && reasoningEffort.value !== null
    && isKnownReasoningEffort(reasoningEffort.value) && model.kind === "preset"
    && !isReasoningEffortAllowedForModel(runtime, model.id, reasoningEffort.value)
    ? null
    : reasoningEffort.value;

  const config = composeRuntimeConfig({
    runtime,
    provider,
    model,
    mode,
    reasoningEffort: gatedReasoningEffort,
    loadLocalPlugins: loadLocalPlugins as boolean | undefined,
    codexAccess: codexAccess as CodexAccess | undefined,
    context: context as number | undefined,
    envVars: stripControlledRuntimeEnvVars(runtime, envVars),
    command,
  });
  return {
    ok: true,
    config,
    trace: { outcome: "accepted", runtime: config.runtime, provider_kind: providerKind(config), ...builtInSelectionTraceAttrs(config) },
  };
}

export function runtimeConfigModelValue(config: RuntimeConfig): string {
  return config.model.kind === "custom" ? config.model.name : config.model.id;
}

/**
 * The config as it launches: a saved fast mode on a model that no longer runs
 * fast launches at the standard speed rather than failing
 * (RUNTIME_FAST_MODE_UNSUPPORTED_MODELS). The saved config is left as it is.
 */
export function runtimeConfigForLaunch(config: RuntimeConfig): RuntimeConfig {
  if (config.mode.kind !== "fast" || runtimeModelSupportsFastMode(config.runtime, runtimeConfigModelValue(config))) return config;
  return { ...config, mode: { kind: "default" } };
}

/**
 * The config without a named fast tier, for a daemon that predates
 * DAEMON_CAPABILITY_CODEX_SERVICE_TIER_V1: it launches the primary fast tier
 * either way, and its strict parse stays readable. Same object when there is
 * none.
 */
export function runtimeConfigWithoutServiceTier(config: RuntimeConfig): RuntimeConfig {
  if (config.mode.kind !== "fast" || config.mode.serviceTier === undefined) return config;
  return { ...config, mode: { kind: "fast" } };
}

function reasonForValidationError(error: string): RuntimeConfigParseReason {
  if (error.includes("provider is not supported") || error.includes("provider.kind")) return "cross_runtime_provider";
  if (error.includes("mode is not supported")) return "unsupported_fast_mode";
  if (error.includes("mode.kind")) return "invalid_mode";
  if (error.includes("reasoningEffort is not supported")) return "unsupported_reasoning_effort";
  if (error.includes("Invalid reasoning effort")) return "invalid_reasoning_effort";
  if (error.includes("command is not supported")) return "unsupported_command";
  if (error.includes("command")) return "invalid_command";
  if (error.includes("model")) return "invalid_model";
  return "invalid_provider";
}

export function runtimeConfigSource(config: RuntimeConfig): RuntimeConfigSource {
  if (config.runtime === "builtin") return "agent_config";
  if (config.runtime === "claude") {
    return config.provider?.kind === "custom" ? "agent_config" : "host_claude_config";
  }
  if (config.runtime === "pi" || config.runtime === "pi-sdk") {
    return config.provider?.kind === "pi-builtin" ? "agent_config" : "local_pi_config";
  }
  return config.provider ? "agent_config" : "host_runtime_config";
}

/**
 * A Built-in config whose stored row lost its provider. The strict parser
 * refuses it ("runtimeConfig.provider is required for runtime: builtin"), but
 * hydration is lenient and the type's `provider` promise is not kept on the
 * wire (runtimeConfigLegacy.ts), so readers of a hydrated config check here.
 */
export function isBuiltInRuntimeConfigMissingProvider(config: RuntimeConfig): boolean {
  return config.runtime === "builtin" && (config as { provider?: unknown }).provider == null;
}

export function buildLaunchPlan(config: RuntimeConfig): LaunchPlan {
  // Compatibility bridge for existing runtime drivers: RuntimeConfig is the
  // persisted source of truth, while drivers still consume flat launch fields
  // plus env vars. Never infer provider/model/mode semantics back from this
  // LaunchPlan; re-parse or hydrate RuntimeConfig instead.
  const normalized = config;
  const generatedEnvVars: Record<string, string> = {};
  // A provider-less Built-in row emits no provider env; the start refuses it
  // (agentOrchestrator), and cache/config reads must not throw on it.
  if (normalized.runtime === "builtin" && !isBuiltInRuntimeConfigMissingProvider(normalized)) {
    if (normalized.provider.kind === "preset") {
      const envKey = BUILTIN_RUNTIME_PROVIDER_ENV_KEYS[normalized.provider.providerId];
      if (envKey) generatedEnvVars[envKey] = normalized.provider.apiKey;
    }
    if (normalized.provider.kind === "gateway") {
      const apiKeyEnvKey = BUILTIN_RUNTIME_GATEWAY_PROVIDER_ENV_KEYS[normalized.provider.providerId];
      const baseUrlEnvKey = BUILTIN_RUNTIME_GATEWAY_PROVIDER_BASE_URL_ENV_KEYS[normalized.provider.providerId];
      if (apiKeyEnvKey) generatedEnvVars[apiKeyEnvKey] = normalized.provider.apiKey;
      if (baseUrlEnvKey) generatedEnvVars[baseUrlEnvKey] = normalized.provider.baseUrl;
    }
    // A managed connection is resolved server-side for an exact launch. The
    // shared projection deliberately emits no credential or provider env.
  }
  if (normalized.runtime === "claude") {
    if (normalized.provider?.kind === "custom") {
      generatedEnvVars.ANTHROPIC_BASE_URL = normalized.provider.apiUrl;
      generatedEnvVars[claudeCustomProviderAuthEnvKey(normalized.provider.authType)] = normalized.provider.apiKey;
    }
    if (normalized.model.kind === "custom") {
      generatedEnvVars.ANTHROPIC_CUSTOM_MODEL_OPTION = normalized.model.name;
    }
  }
  if ((normalized.runtime === "pi" || normalized.runtime === "pi-sdk") && normalized.provider?.kind === "pi-builtin") {
    const envKey = PI_BUILTIN_PROVIDER_ENV_KEYS[normalized.provider.providerId];
    if (envKey) generatedEnvVars[envKey] = normalized.provider.apiKey;
  }
  const envVars = {
    ...(normalized.envVars ?? {}),
    ...generatedEnvVars,
  };
  return { // Compatibility output for launch paths only; persist/re-parse RuntimeConfig for decisions instead of inferring config semantics back from env vars.
    runtime: normalized.runtime,
    model: runtimeConfigModelValue(normalized),
    mode: runtimeConfigForLaunch(normalized).mode,
    configSource: runtimeConfigSource(normalized),
    reasoningEffort: normalized.reasoningEffort ?? null,
    envVars: Object.keys(envVars).length > 0 ? envVars : null,
    ...(normalized.command ? { command: normalized.command } : {}),
    trace: {
      outcome: "materialized",
      runtime: normalized.runtime,
      provider_kind: providerKind(normalized),
      ...builtInSelectionTraceAttrs(normalized),
      config_source: runtimeConfigSource(normalized),
      provider_key_present: providerKeyPresent(normalized),
      ...(providerKeyPresent(normalized) ? { provider_key_source: "runtime_config_plaintext" as const } : {}),
      env_key_count: Object.keys(envVars).length,
    },
  };
}

export function runtimeConfigToLaunchFields(config: RuntimeConfig): RuntimeConfigLaunchFields {
  const { trace: _, configSource: _configSource, ...launchFields } = buildLaunchPlan(config);
  return launchFields;
}

/**
 * The env vars that move a runtime's credential store away from the one a
 * Computer's web login writes (the daemon runs that login in its own
 * environment, which an agent inherits). `HOME` moves every runtime's default
 * store. Qoder and Qwen Code have no override Raft knows of: only `HOME`
 * counts for them.
 */
/**
 * Env vars that give an agent its own credentials instead of the machine's
 * shared sign-in: a credential home (QWEN_HOME moves ~/.qwen; Qoder's
 * QODER(CN)_CONFIG_DIR_NAME renames ~/.qoder) or a key passed directly.
 * Null: the runtime's agents never run on a machine-shared credential.
 */
const RUNTIME_CREDENTIAL_HOME_ENV: Readonly<Record<RuntimeAuthRuntime, readonly string[] | null>> = {
  // ANTHROPIC_API_KEY is not here: Raft scrubs it from a Claude agent's env
  // (CONTROLLED_RUNTIME_ENV_KEYS); an own key is a custom provider instead.
  claude: ["CLAUDE_CONFIG_DIR", ...RUNTIME_ACCOUNT_USAGE_DIRECT_CREDENTIAL_ENV.claude],
  codex: ["CODEX_HOME", ...RUNTIME_ACCOUNT_USAGE_DIRECT_CREDENTIAL_ENV.codex],
  // Kimi Code keeps OAuth/config under $KIMI_CODE_HOME (~/.kimi-code);
  // KIMI_MODEL_NAME (`applyEnvModelConfig`), API keys, and custom OAuth/API host
  // overrides (which select a separate hashed token slot) bypass the shared sign-in.
  kimi: [
    "KIMI_CODE_HOME",
    "KIMI_API_KEY",
    "KIMI_MODEL_NAME",
    "KIMI_MODEL_API_KEY",
    "KIMI_CODE_BASE_URL",
    "KIMI_CODE_OAUTH_HOST",
    "KIMI_OAUTH_HOST",
  ],
  qoder: ["QODER_CONFIG_DIR_NAME", "QODERCN_CONFIG_DIR_NAME", "QODER_PERSONAL_ACCESS_TOKEN"],
  qwen: ["QWEN_HOME"],
  // agy keeps its sign-in under $GEMINI_HOME/antigravity-cli/ (or a keyring it detects).
  antigravity: ["GEMINI_HOME"],
  // Pi's sign-ins are <agent dir>/auth.json; an agent with its own dir reads its own.
  pi: ["PI_CODING_AGENT_DIR"],
  // Grok keeps its sign-in in $GROK_HOME/auth.json (~/.grok by default). That
  // Grok Build reads XAI_API_KEY as a credential is assumed, not verified: an
  // agent with one is treated as on its own credential to be safe.
  grok: ["GROK_HOME", "XAI_API_KEY"],
  // OpenCode keeps its sign-ins under $XDG_DATA_HOME/opencode (~/.local/share
  // by default); an agent with its own data dir reads its own.
  opencode: ["XDG_DATA_HOME"],
  // DeepSeek Harness resolves its key (the `DEEPSEEK_API_KEY` reference) from
  // $DSH_HOME/.credentials.yaml (~/.dsh by default) first, then the
  // environment. An agent with its own DSH_HOME reads its own store; one with
  // its own DEEPSEEK_API_KEY runs on it unless the Computer's dsh has a key
  // saved, which Raft cannot tell, so it is treated as on its own credential.
  dsh: ["DSH_HOME", "DEEPSEEK_API_KEY"],
  // Bottega: each agent gets its own BOTTEGA_HOME and its provider key from
  // Raft (the daemon's bottegaProviderHome.ts), never the Computer's
  // ~/.bottega, so no agent runs on a shared one.
  bottega: null,
  // Meta Muse Code keeps its OAuth sign-in under $XDG_CONFIG_HOME/muse/auth.json
  // (~/.config/muse by default) and also reads META_API_KEY directly.
  muse: ["XDG_CONFIG_HOME", "META_API_KEY"],
  // Devin CLI keeps its native sign-in under $XDG_DATA_HOME/devin/credentials.toml
  // (~/.local/share/devin by default) and reads WINDSURF_API_KEY directly.
  devin: ["XDG_DATA_HOME", "WINDSURF_API_KEY"],
  // MiniMax Code keeps its sign-in in its data dir, ~/.minimax (or
  // ~/.minimax-<profile> when MINIMAX_PROFILE names another profile).
  "minimax-code": ["MINIMAX_PROFILE"],
};

/**
 * #proj-raft-computer:#46: the runtime whose machine-shared sign-in this agent
 * runs on, or null when it runs on none: a runtime Raft cannot sign in from
 * the web, an agent with its own provider (a Claude custom provider's key),
 * or one whose own env vars point the runtime at another credential home. A
 * web login or provider connect for that runtime on the agent's Computer
 * changes this agent's credentials; for any other agent it changes nothing.
 * The daemon and the server apply this same rule.
 */
export function sharedCredentialsAuthRuntime(input: RuntimeConfigHydrationInput): RuntimeAuthRuntime | null {
  const authRuntime = runtimeAuthRuntimeFor(input.runtime || "claude");
  if (!authRuntime) return null;
  const ownHomeEnv = RUNTIME_CREDENTIAL_HOME_ENV[authRuntime];
  if (!ownHomeEnv) return null;
  const config = hydrateRuntimeConfig(input);
  if (config.provider && config.provider.kind !== "default") return null;
  const agentEnv = runtimeConfigToLaunchFields(config).envVars ?? {};
  for (const name of ["HOME", ...ownHomeEnv]) {
    const value = agentEnv[name];
    if (typeof value === "string" && value.trim().length > 0) return null;
  }
  return authRuntime;
}

/**
 * The env that points an agent's runtime at its own account folder for
 * `provider` (Codex, Claude), for the Computer's per-folder usage read: only
 * `HOME` and the folder key (CODEX_HOME / CLAUDE_CONFIG_DIR), as the agent
 * sets them. Null for an agent on another runtime, on its own (non-default)
 * provider, with a direct credential env (OPENAI_API_KEY / ANTHROPIC_AUTH_TOKEN
 * / CLAUDE_CODE_OAUTH_TOKEN / CLAUDE_CODE_OAUTH_TOKEN_FILE_DESCRIPTOR; no
 * on-disk signed-in account folder), or setting neither: it reads the default account.
 */
export function runtimeAccountUsageAccountHomeEnv(provider: RuntimeAccountUsageFolderProvider, input: RuntimeConfigHydrationInput): Record<string, string> | null {
  if (runtimeAuthRuntimeFor(input.runtime || "claude") !== provider) return null;
  const config = hydrateRuntimeConfig(input);
  if (config.provider && config.provider.kind !== "default") return null;
  const agentEnv = runtimeConfigToLaunchFields(config).envVars ?? {};
  const set = (name: string): string | null => {
    const value = agentEnv[name];
    return typeof value === "string" && value.trim().length > 0 ? value : null;
  };
  if (RUNTIME_ACCOUNT_USAGE_DIRECT_CREDENTIAL_ENV[provider].some((name) => set(name) !== null)) return null;
  const env: Record<string, string> = {};
  for (const name of runtimeAccountUsageFolderEnvNames(provider)) {
    const value = set(name);
    if (value !== null) env[name] = value;
  }
  return Object.keys(env).length > 0 ? env : null;
}

/**
 * A refresh's `accountHomes` for `provider` from the agents on a Computer:
 * every agent with an account folder env (`runtimeAccountUsageAccountHomeEnv`),
 * agents with the same env in one entry. Deterministic (entries by env, ids
 * sorted) and bounded (RUNTIME_ACCOUNT_USAGE_ACCOUNT_HOMES_MAX entries,
 * RUNTIME_ACCOUNT_USAGE_AGENT_IDS_MAX ids each). Empty when none has one.
 */
export function runtimeAccountUsageAccountHomes(
  provider: RuntimeAccountUsageFolderProvider,
  agents: Iterable<RuntimeConfigHydrationInput & { id: string }>,
): RuntimeAccountUsageAccountHome[] {
  const byEnv = new Map<string, RuntimeAccountUsageAccountHome>();
  for (const agent of agents) {
    const env = runtimeAccountUsageAccountHomeEnv(provider, agent);
    if (!env) continue;
    const key = JSON.stringify(Object.entries(env).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)));
    const entry = byEnv.get(key) ?? { agentIds: [], env };
    entry.agentIds.push(agent.id);
    byEnv.set(key, entry);
  }
  return [...byEnv.entries()]
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .slice(0, RUNTIME_ACCOUNT_USAGE_ACCOUNT_HOMES_MAX)
    .map(([, entry]) => ({ agentIds: [...new Set(entry.agentIds)].sort().slice(0, RUNTIME_ACCOUNT_USAGE_AGENT_IDS_MAX), env: entry.env }));
}

/**
 * The reasoning efforts a model actually allows: its declared
 * `supportedReasoningEfforts` when present, else the base set. Single source of
 * truth for the picker (UI) and the persist/launch gate (backend), so `max`/
 * `ultra` cannot appear or be accepted for a model that doesn't declare them.
 */
export function allowedReasoningEffortsForModel(runtime: string, modelId: string): readonly string[] {
  const known = RUNTIME_MODELS[runtime]?.find((m) => m.id === modelId);
  const supported = known?.supportedReasoningEfforts;
  if (runtime === "kimi-sdk") return supported ?? [];
  if (supported && supported.length > 0) return supported;
  // A catalog model that declares none, on a runtime that applies only listed
  // levels, allows none. A model
  // only the Computer lists is not in this static catalog: the v2 submit checks
  // it against the live list (reconcileWithLiveModels).
  if (known && !runtimeOffersUndeclaredReasoningEfforts(runtime)) return [];
  return defaultReasoningEffortsForRuntime(runtime);
}


/** Whether `effort` is allowed for the model — used to gate/normalize backend input. */
export function isReasoningEffortAllowedForModel(runtime: string, modelId: string, effort: ReasoningEffort): boolean {
  return allowedReasoningEffortsForModel(runtime, modelId).includes(effort);
}
