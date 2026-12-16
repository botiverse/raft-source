import { computerVersionBelowMin } from "./computerFeatureFloor";
import { normalizeComputerReleaseVersion } from "./computerSemver";
import {
  PI_BUILTIN_MIXED_TRANSPORT_PROVIDER_IDS_GENERATED,
  PI_BUILTIN_PROVIDER_MODELS_GENERATED,
} from "./piBuiltinModels.generated";

/**
 * Capability advertised in `ready.capabilities` when a Computer's Built-in Pi
 * driver optimistically passes unlisted preset models through on known
 * single-transport providers (and OpenRouter) instead of throwing
 * `RuntimeModelNotFoundError` locally (#proj-runtime:#165).
 *
 * Capable Computers stop pushing the static 1,185-entry `builtin` catalog via
 * `machine:runtime_models:catalog`, and the Server evaluates Built-in
 * compatibility from `(capability, computerVersion, static tables below)` via
 * `builtInPresetGap` instead of reading a per-Computer Redis catalog slice.
 */
export const DAEMON_CAPABILITY_BUILTIN_OPTIMISTIC_PRESET_MODELS = "builtin-optimistic-preset-models@1";

/**
 * Pure non-transport metadata hints the Server attaches to `AgentConfig` for a
 * Built-in preset model (#proj-runtime:#165). When a Computer's bundled `pi-ai`
 * does not yet have a local entry for a newly added server preset model, the
 * daemon uses these fields to avoid guessing context window / output cap /
 * reasoning / vision support while keeping transport (`api`, `baseUrl`,
 * `headers`, `apiKeyEnv`) 100% local on the Computer (`assertModelTransport`).
 */
export interface BuiltInModelHint {
  contextWindow?: number;
  maxTokens?: number;
  reasoning?: boolean;
  input?: readonly ("text" | "image")[];
}

/**
 * Built-in providers whose models mix multiple upstream transports (`api` /
 * `baseUrl` / `headers`) and therefore cannot safely guess transport for an
 * unlisted model ID. Derived directly from codegen (`piBuiltinModels.generated.ts`).
 */
export const BUILTIN_MIXED_TRANSPORT_PROVIDER_IDS: ReadonlySet<string> = new Set(
  PI_BUILTIN_MIXED_TRANSPORT_PROVIDER_IDS_GENERATED,
);

/**
 * Minimum Raft Computer version for Built-in preset providers added AFTER
 * `builtin-optimistic-preset-models@1` ships. All 33 providers already in
 * `piBuiltinModels.generated.ts` ship together with this capability, so they
 * need no entry here; whenever a future Pi bump adds a brand-new provider, add
 * `<providerId>: "<computerVersion>"` here so older capable Computers get a
 * clear `minVersion` upgrade notice instead of failing at launch.
 */
export const BUILTIN_PROVIDER_MIN_COMPUTER_VERSION: Readonly<Record<string, string>> = {};

/**
 * Minimum Raft Computer version for specific Built-in preset models that
 * require Computer-side SDK metadata or protocol behavior that optimistic
 * pass-through cannot synthesize:
 * - protocol-breaking models (e.g. `minimax/MiniMax-M4`, which requires
 *   mandatory adaptive thinking / `thinkingLevelMap` shipped in Computer 1.60.0);
 * - any newly added model on a mixed-transport provider
 *   (`BUILTIN_MIXED_TRANSPORT_PROVIDER_IDS`: `fireworks`, `opencode`,
 *   `opencode-go`) added after `builtin-optimistic-preset-models@1`.
 */
export const BUILTIN_MODEL_MIN_COMPUTER_VERSION: Readonly<Record<string, string>> = {
  "minimax/MiniMax-M4": "1.60.0",
  "minimax-cn/MiniMax-M4": "1.60.0",
};

export interface BuiltInPresetGap {
  reason: "provider_requires_newer_computer" | "model_requires_newer_computer";
  providerId: string;
  modelId: string;
  minVersion: string;
  currentVersion: string | null;
}

/**
 * Single source of truth for Built-in preset compatibility on Computers that
 * advertise `DAEMON_CAPABILITY_BUILTIN_OPTIMISTIC_PRESET_MODELS` (#proj-runtime:#165).
 *
 * Used by readiness (`runtimeReadinessService`), agent create/edit/migration
 * validation (`agentOrchestrator` / `builtinModelCatalogCompatibility`), and
 * form option filtering (`runtimeFormV2Registry`). Every decision comes strictly
 * from `(hasOptimisticCapability, computerVersion, static tables above)` — no
 * per-Computer Redis catalog slice and no WS round-trip.
 */
export function builtInPresetGap(input: {
  hasOptimisticCapability: boolean;
  computerVersion: string | null | undefined;
  providerId: string;
  modelId: string;
}): BuiltInPresetGap | null {
  if (!input.hasOptimisticCapability) return null;
  const currentVersion = normalizeComputerReleaseVersion(input.computerVersion);
  const providerMin = BUILTIN_PROVIDER_MIN_COMPUTER_VERSION[input.providerId];
  if (providerMin && computerVersionBelowMin(input.computerVersion, providerMin)) {
    return {
      reason: "provider_requires_newer_computer",
      providerId: input.providerId,
      modelId: input.modelId,
      minVersion: providerMin,
      currentVersion,
    };
  }
  const modelMin = BUILTIN_MODEL_MIN_COMPUTER_VERSION[input.modelId];
  if (modelMin && computerVersionBelowMin(input.computerVersion, modelMin)) {
    return {
      reason: "model_requires_newer_computer",
      providerId: input.providerId,
      modelId: input.modelId,
      minVersion: modelMin,
      currentVersion,
    };
  }
  return null;
}

/** Defensive parser for `AgentConfig.builtinModelHint` on the daemon side. */
export function safeParseBuiltInModelHint(value: unknown): BuiltInModelHint | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const raw = value as Record<string, unknown>;
  const hint: BuiltInModelHint = {};
  if (typeof raw.contextWindow === "number" && Number.isSafeInteger(raw.contextWindow) && raw.contextWindow > 0) {
    hint.contextWindow = raw.contextWindow;
  }
  if (typeof raw.maxTokens === "number" && Number.isSafeInteger(raw.maxTokens) && raw.maxTokens > 0) {
    hint.maxTokens = raw.maxTokens;
  }
  if (typeof raw.reasoning === "boolean") {
    hint.reasoning = raw.reasoning;
  }
  if (Array.isArray(raw.input)) {
    const valid = raw.input.filter((item): item is "text" | "image" => item === "text" || item === "image");
    if (valid.length > 0) {
      hint.input = valid.includes("text") ? [...new Set(valid)] : ["text", ...new Set(valid)];
    }
  }
  return Object.keys(hint).length > 0 ? hint : null;
}

/**
 * Look up the Server's static catalog metadata hint for a Built-in preset
 * selection (or a server-listed model stored as `custom` for custom limits).
 * Returns null for non-Built-in configs, gateways, or unlisted custom IDs.
 */
export function builtInModelHintForSelection(config: {
  runtime: string;
  provider?: { kind: string; providerId?: string } | null;
  model?: { kind: "preset"; id: string } | { kind: "custom"; name: string } | { kind: string } | null;
}): BuiltInModelHint | null {
  if (config.runtime !== "builtin" || config.provider?.kind !== "preset" || typeof config.provider.providerId !== "string") {
    return null;
  }
  const providerId = config.provider.providerId;
  const providerModels = PI_BUILTIN_PROVIDER_MODELS_GENERATED[providerId];
  if (!providerModels || providerModels.length === 0 || !config.model) return null;
  const catalogId = config.model.kind === "preset" && "id" in config.model
    ? config.model.id
    : config.model.kind === "custom" && "name" in config.model
      ? `${providerId}/${config.model.name}`
      : null;
  if (!catalogId) return null;
  const entry = providerModels.find((candidate) => candidate.id === catalogId);
  if (!entry) return null;
  return {
    contextWindow: entry.contextWindow,
    maxTokens: entry.maxTokens,
    reasoning: entry.reasoning,
    input: [...entry.input],
  };
}
