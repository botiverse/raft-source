// #proj-runtime:#102, #proj-runtime:#161: Claude per-model quota pools.
// One Claude sign-in may carry both account-level windows (`five_hour`,
// `seven_day`) and per-model weekly caps (e.g. Fable, Opus, Sonnet, or future
// models) whose upstream `rateLimitType` and error wording are not reliable
// indicators of scope (e.g. `seven_day_overage_included` emitted on a
// Fable-only cap).
//
// First-principles isolation: a quota hit on model M only proves model M is
// currently unavailable on this credential — never broadcast it across
// different models. Same-model peers share `model:<name>`, gateway models share
// `provider:<gateway>`, and unknown/default models stay in `self:<agentId>`.
// If an account-wide window is genuinely full, each other active model makes at
// most one short refusal probe and then holds its own pool.

import { hydrateRuntimeConfig, runtimeConfigToLaunchFields, type RuntimeConfigHydrationInput } from "@botiverse/raft-shared";

/** The model families Claude names its per-model windows by (OAR's `scope.name`, structured `seven_day_<x>`). */
const CLAUDE_MODEL_WINDOW_NAMES = { fable: "Fable", opus: "Opus", sonnet: "Sonnet", haiku: "Haiku" } as const;

const CLAUDE_MODEL_FAMILY = /(?:^|[^a-z])(fable|opus|sonnet|haiku)(?:$|[^a-z])/;

/**
 * The canonical family name of a known Claude model ("Fable", "Opus", "Sonnet",
 * "Haiku"), from an agent's configured model (`fable`, `opus[1m]`,
 * `claude-opus-4-8`, `us.anthropic.claude-sonnet-…`) or a window's own name
 * ("Fable", "Current week (Opus)"). Undefined for unknown/unrecognized models,
 * the runtime default, or multi-family aliases (`opusplan`).
 */
export function claudeModelWindowName(model: string | null | undefined): string | undefined {
  const raw = (model ?? "").trim().toLowerCase();
  if (!raw || raw === "default" || raw.startsWith("opusplan")) return undefined;
  const family = CLAUDE_MODEL_FAMILY.exec(raw)?.[1] as keyof typeof CLAUDE_MODEL_WINDOW_NAMES | undefined;
  return family ? CLAUDE_MODEL_WINDOW_NAMES[family] : undefined;
}

/**
 * The ledger quota pool of a Claude per-model window (`providerLimitPoolForModel`'s
 * value for that model): `model:<name>`, lower-cased, so "Fable" from a usage
 * reading and `fable` from `seven_day_fable` or config are one pool.
 */
export function claudeModelQuotaPool(windowName: string): string {
  return `model:${windowName.trim().toLowerCase()}`;
}

/**
 * A per-model window's name from a structured source (a usage window's
 * `scope.name`, the `<x>` of `rateLimitType` `seven_day_<x>`, or an explicit
 * configured model id): a known family by Claude's spelling (`claudeModelWindowName`:
 * "Opus 4.6" is "Opus"), else the trimmed name as given, so a model Claude adds
 * later ("Mythos") gets its own isolated pool too. Undefined when empty or not
 * a usable pool key.
 */
export function claudeStructuredWindowName(name: string | null | undefined): string | undefined {
  const trimmed = typeof name === "string" ? name.trim() : "";
  if (!trimmed || trimmed.length > 80 || trimmed === "*" || /[\u0000-\u001f\u007f]/.test(trimmed)) return undefined;
  return claudeModelWindowName(trimmed) ?? trimmed;
}

/**
 * The model window name for a Claude agent's configured model: known family
 * ("Fable", "Opus", "Sonnet", "Haiku") when recognized, else the explicit model
 * id (e.g. a future model like "mythos") so same-model peers share one pool
 * without cross-locking other models. Undefined for empty/`default`/`opusplan`
 * or slash-prefixed non-Anthropic gateway models (handled as `provider:<prefix>`).
 */
export function claudeAgentModelWindowName(model: string | null | undefined): string | undefined {
  const raw = (model ?? "").trim().toLowerCase();
  if (!raw || raw === "default" || raw.startsWith("opusplan") || raw.includes("/")) return undefined;
  return claudeStructuredWindowName(raw);
}

/**
 * The model a Claude agent runs: its hydrated runtime config's (a preset or
 * custom model can differ from the legacy `config.model`), as the launch uses it.
 */
export function claudeAgentModel(config: RuntimeConfigHydrationInput): string | null | undefined {
  return runtimeConfigToLaunchFields(hydrateRuntimeConfig(config)).model ?? config.model;
}

/**
 * #proj-runtime:#107: the ledger quota pool a Claude agent of unknown model
 * (`default`, `opusplan`, empty) reads and records in: its own (`self:<agentId>`).
 * It never holds another agent, and another model's pool never holds it.
 */
export function claudeUnknownModelPool(agentId: string): string {
  return `self:${agentId}`;
}

/**
 * Claude Code's structured `rateLimitType` for a per-model weekly window
 * (`seven_day_opus`, `seven_day_sonnet`, `seven_day_fable`, or a future
 * `seven_day_<model>`). Longer types (`seven_day_overage_included`,
 * `seven_day_oauth_apps`) are not a single model's structured type.
 */
const CLAUDE_MODEL_RATE_LIMIT_TYPE = /^seven_day_([a-z0-9]+)$/;
/** `seven_day_<x>` windows that are not a model's. */
const CLAUDE_NON_MODEL_WEEKLY_WINDOWS: ReadonlySet<string> = new Set(["cowork", "overage", "extra", "all", "oauth"]);

/**
 * Structured per-model window name from Claude Code's `rateLimitType`
 * (`seven_day_<model>`), used for display labels and unknown-model `/usage`
 * scope hints. Never parses refusal prose and never governs cross-model
 * isolation (which is enforced unconditionally by `(credential, model)` pools).
 */
export function claudeQuotaHitModelWindow(hit: { rateLimitType?: string | null }): string | undefined {
  const type = typeof hit.rateLimitType === "string" && hit.rateLimitType.length > 0 ? hit.rateLimitType : undefined;
  if (!type) return undefined;
  const x = CLAUDE_MODEL_RATE_LIMIT_TYPE.exec(type)?.[1];
  return x && !CLAUDE_NON_MODEL_WEEKLY_WINDOWS.has(x) ? claudeStructuredWindowName(x) : undefined;
}

/** Whether a usage window limits an agent whose model draws on Claude's `modelWindow` (account-level windows limit every agent). */
export function claudeWindowAppliesToModel(window: { scope?: { kind: string; name?: string } }, modelWindow: string): boolean {
  if (!window.scope || window.scope.kind === "account") return true;
  if (window.scope.kind !== "model") return false;
  const name = claudeStructuredWindowName(window.scope.name);
  return name !== undefined && claudeModelQuotaPool(name) === claudeModelQuotaPool(modelWindow);
}

/**
 * The Claude per-model window an agent's model draws on, for classifying a
 * usage reading for it (`accountUsageQuotaStatus`'s scope): empty for another
 * runtime, a gateway model, or an unknown/default model.
 */
export function claudeQuotaScopeFor(config: RuntimeConfigHydrationInput): { modelWindow?: string } {
  if ((config.runtime || "claude").trim().toLowerCase() !== "claude") return {};
  const modelWindow = claudeAgentModelWindowName(claudeAgentModel(config));
  return modelWindow ? { modelWindow } : {};
}

/**
 * The scope for reading usage against one held agent's limit: its model's
 * window; for a model this host does not know (pool `self:<agentId>`), the
 * structured window its refusal named (`modelWindow` on the record), when
 * present, so that window's reset ends the hold even while another model's is full.
 */
export function claudeQuotaScopeForHold(config: RuntimeConfigHydrationInput, limit: { modelWindow?: string } | undefined): { modelWindow?: string } {
  const own = claudeQuotaScopeFor(config);
  if (own.modelWindow || (config.runtime || "claude").trim().toLowerCase() !== "claude") return own;
  return limit?.modelWindow ? { modelWindow: limit.modelWindow } : {};
}
