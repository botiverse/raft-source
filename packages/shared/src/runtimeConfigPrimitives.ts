// Pure leaf constants, types, and runtime-config helpers shared by
// `staticRuntimeModels.ts`, `runtimeConfigEngine.ts`, and `index.ts` without
// creating circular runtime imports or pulling in `piBuiltinModels.generated.ts`.

export const RUNTIME_CONFIG_VERSION = 1 as const;

export const CODEX_ACCESS_VALUES = ["auto", "inherit"] as const;
export type CodexAccess = typeof CODEX_ACCESS_VALUES[number];
export function isCodexAccess(value: unknown): value is CodexAccess {
  return typeof value === "string" && (CODEX_ACCESS_VALUES as readonly string[]).includes(value);
}
/** The Codex access choice a config launches with; undefined is All Access. */
export function runtimeConfigCodexAccess(config: { runtime?: string; codexAccess?: unknown } | null | undefined): CodexAccess | undefined {
  return config?.runtime === "codex" && isCodexAccess(config.codexAccess) ? config.codexAccess : undefined;
}


export type ClaudeCustomProviderAuthType = "api_key" | "auth_token";

export function claudeCustomProviderAuthEnvKey(
  authType: ClaudeCustomProviderAuthType | undefined,
): "ANTHROPIC_API_KEY" | "ANTHROPIC_AUTH_TOKEN" {
  return authType === "auth_token" ? "ANTHROPIC_AUTH_TOKEN" : "ANTHROPIC_API_KEY";
}

/** #proj-runtime:#50: bounds for a custom model's declared limits, in tokens. */
export const CUSTOM_MODEL_CONTEXT_WINDOW_MAX = 10_000_000;
export const CUSTOM_MODEL_MAX_OUTPUT_TOKENS_MAX = 1_000_000;

/**
 * Bottega's context size (`runtimeConfig.context`, bottega `defaults.context`):
 * how many tokens of context the agent works within. Absent leaves it to
 * bottega (its own default). The smallest choice is 32K.
 */
export const BOTTEGA_CONTEXT_MIN = 32_768;
export function isBottegaContext(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= BOTTEGA_CONTEXT_MIN && value <= CUSTOM_MODEL_CONTEXT_WINDOW_MAX;
}

/** The Bottega context size a config launches with; undefined leaves it to bottega. */
export function runtimeConfigBottegaContext(config: { runtime?: string; context?: unknown } | null | undefined): number | undefined {
  return config?.runtime === "bottega" && isBottegaContext(config.context) ? config.context : undefined;
}

/**
 * The context sizes offered for a model with this context window: 32K,
 * doubling while below the window, then the window itself (262,144 -> 32K,
 * 64K, 128K, 256K; 200,000 -> 32K, 64K, 128K, 200,000). Empty for a window
 * under 32K; a window over CUSTOM_MODEL_CONTEXT_WINDOW_MAX ends at that max.
 */
export function bottegaContextSizes(window: number): number[] {
  if (!Number.isFinite(window)) return [];
  const top = Math.min(Math.floor(window), CUSTOM_MODEL_CONTEXT_WINDOW_MAX);
  if (top < BOTTEGA_CONTEXT_MIN) return [];
  const sizes: number[] = [];
  for (let size = BOTTEGA_CONTEXT_MIN; size < top; size *= 2) sizes.push(size);
  sizes.push(top);
  return sizes;
}

/**
 * A context size as the form labels it. Exact multiples read as such, decimal
 * first (200,000 -> 200K, 1,000,000 -> 1M), then binary (32,768 -> 32K,
 * 204,800 -> 200K, 1,048,576 -> 1M); any other size rounds, to whole K under
 * a million (261,795 -> 262K) and to at most two decimals of M above
 * (1,050,000 -> 1.05M).
 */
export function bottegaContextLabel(size: number): string {
  const M = 1_000_000;
  const MI = 1_048_576;
  if (size >= M) {
    if (size % M === 0) return `${size / M}M`;
    if (size % MI === 0) return `${size / MI}M`;
    return `${Number((size / M).toFixed(2))}M`;
  }
  if (size % 1000 === 0) return `${size / 1000}K`;
  if (size % 1024 === 0) return `${size / 1024}K`;
  return `${Math.round(size / 1000)}K`;
}

// ── Reasoning Effort ──

export type KnownReasoningEffort = "off" | "minimal" | "low" | "medium" | "high" | "xhigh" | "max" | "ultra" | "persistent";
/**
 * Persisted agent-row reasoning values remain the closed, database-backed
 * vocabulary. Runtime-owned vocabularies live inside RuntimeConfig instead.
 */
export type ReasoningEffort = KnownReasoningEffort;
export type RuntimeReasoningEffort = ReasoningEffort | (string & {});

export const REASONING_EFFORTS: { id: KnownReasoningEffort; label: string }[] = [
  { id: "off", label: "No reasoning" },
  { id: "minimal", label: "Minimal" },
  { id: "low", label: "Low" },
  { id: "medium", label: "Medium" },
  { id: "high", label: "High" },
  { id: "xhigh", label: "Extra high" },
  { id: "max", label: "Max" },
  { id: "ultra", label: "Ultra" },
  // Codex's long-running mode (GPT-6.3 Astra, Codex CLI 0.177.3+): a level of
  // the same effort picker there, passed through as the model declares it
  // (xxchan, #oar-raft:#114). Outside REASONING_EFFORT_ORDER on purpose: it is
  // not "more reasoning" than ultra, so no lower-than-requested check ranks it.
  // Only in runtimeConfig: the agent row's column keeps low..ultra (null here).
  { id: "persistent", label: "Persistent" },
];

/**
 * The reasoning efforts available to any reasoning-capable model that does NOT
 * declare an explicit `supportedReasoningEfforts` gate. `max`/`ultra` are opt-in
 * only — a model must declare them (Codex GPT-5.6+ declares both; Claude models
 * declare `max`, never `ultra`); they must never leak to models that inherit this
 * base set (e.g. a custom model id). tygg/stdrc 2026-07-10 task #496.
 */
export const BASE_REASONING_EFFORTS: readonly ReasoningEffort[] = ["low", "medium", "high", "xhigh"];

/**
 * Pi and Built-in Pi offer every Pi thinking level for every model; Pi maps a
 * level a model does not take to one it does (`clampThinkingLevel`), so no
 * per-model list is kept (xxchan, #proj-runtime:980f40ee).
 */
export const PI_REASONING_EFFORTS: readonly ReasoningEffort[] = ["off", "minimal", "low", "medium", "high", "xhigh", "max"];
const PI_REASONING_EFFORT_RUNTIMES: ReadonlySet<string> = new Set(["pi", "pi-sdk", "builtin"]);

/**
 * Runtimes that take Pi's `off` and `minimal` levels: Pi's own, and Bottega,
 * which reaches models through pi-ai and spells its levels as Pi does
 * (OAR `BOTTEGA_THINKING_LEVELS`, off to max). Bottega offers a level only for
 * a model whose levels its Computer lists (runtimeOffersUndeclaredReasoningEfforts).
 */
const OFF_MINIMAL_REASONING_EFFORT_RUNTIMES: ReadonlySet<string> = new Set([...PI_REASONING_EFFORT_RUNTIMES, "bottega"]);

/**
 * `off` and `minimal` are Pi thinking levels: in the shared vocabulary they
 * are offered and accepted on Pi runtimes (and Bottega) only, whatever a model
 * list declares. Kimi Code is outside this rule: it owns its own effort strings.
 */
export function isReasoningEffortOfferedOnRuntime(runtime: string, effort: string): boolean {
  return (effort !== "off" && effort !== "minimal") || OFF_MINIMAL_REASONING_EFFORT_RUNTIMES.has(runtime);
}

/** The efforts a model that declares none offers: Pi's full set on Pi runtimes, else BASE. */
export function defaultReasoningEffortsForRuntime(runtime: string): readonly ReasoningEffort[] {
  return PI_REASONING_EFFORT_RUNTIMES.has(runtime) ? PI_REASONING_EFFORTS : BASE_REASONING_EFFORTS;
}

/**
 * Whether a model that declares no efforts still offers the runtime's base set
 * in the pickers (the v2 form, the bulk change). Antigravity does not: agy's
 * thought levels are per model and it can only apply a level the Computer
 * listed for that model (OAR `listModels` reads them for the current model only).
 * Nor does DeepSeek Harness: OAR lists each model's own efforts (none for a
 * model without reasoning), and dsh refuses one it does not support. Nor
 * Bottega: `bottega models --json` gives each model's levels, and bottega
 * refuses one the model cannot run (`unsupported_thinking`).
 */
export function runtimeOffersUndeclaredReasoningEfforts(runtime: string): boolean {
  return runtime !== "antigravity" && runtime !== "dsh" && runtime !== "bottega";
}

/**
 * Efforts the agents.reasoning_effort column and the agent API carry. `off` and
 * `minimal` (Pi only) and Codex's `persistent` live in runtimeConfig alone, so agent-facing responses
 * never show older CLIs a value their schema rejects.
 */
export type LegacyColumnReasoningEffort = Exclude<KnownReasoningEffort, "off" | "minimal" | "persistent">;
export const LEGACY_COLUMN_REASONING_EFFORTS: readonly LegacyColumnReasoningEffort[] = ["low", "medium", "high", "xhigh", "max", "ultra"];

/**
 * Runtimes that support configurable reasoning effort. Antigravity's is agy's
 * thought level, and DeepSeek Harness's its model's reasoning effort, each
 * offered only for a model whose levels the Computer lists (OAR `listModels`)
 * and passed as the OAR session's `effort`; so is Bottega's thinking level.
 */
export const REASONING_EFFORT_RUNTIMES = new Set(["builtin", "claude", "codex", "grok", "antigravity", "copilot", "pi", "pi-sdk", "kimi-sdk", "dsh", "bottega", "muse", "devin"]);

/** Runtimes that support the shared fast-mode launch variant. */
export const RUNTIME_FAST_MODE_RUNTIMES = new Set(["claude", "codex"]);

/**
 * #wg-runtime-form:#27: fast-mode runtimes whose fast mode can name a tier
 * (`mode.serviceTier`), chosen from the model's `serviceTierChoices`.
 */
export const RUNTIME_SERVICE_TIER_RUNTIMES = new Set(["codex"]);

/** Codex's primary fast tier: what fast mode launches when no tier is named. */
export const CODEX_PRIMARY_FAST_SERVICE_TIER = "priority";

/** A runtime-native service tier id as Raft stores and forwards it (Codex: `priority`, `ultrafast`). */
export const RUNTIME_SERVICE_TIER_ID_PATTERN = /^[a-z][a-z0-9_-]{0,31}$/;

export function isRuntimeServiceTierId(value: unknown): value is string {
  return typeof value === "string" && RUNTIME_SERVICE_TIER_ID_PATTERN.test(value);
}

/**
 * Parse an untrusted live `serviceTier` carried on `agent:activity` or
 * `agent:activity_state`. Keeps only a valid runtime-native tier id
 * (`default`, `priority`, `fast`, `ultrafast`, `flex`); anything else is dropped.
 */
export function parseActivityServiceTier(value: unknown): string | undefined {
  return isRuntimeServiceTierId(value) ? value : undefined;
}

/** A runtime-native reasoning effort id carried on live activity frames (e.g. `low`, `medium`, `high`, `xhigh`, `max`). */
const ACTIVITY_REASONING_EFFORT_PATTERN = /^[a-z0-9][a-z0-9._-]{0,31}$/;

/** Ordered canonical reasoning effort scale (lowest to highest). */
const REASONING_EFFORT_ORDER: readonly string[] = ["off", "minimal", "low", "medium", "high", "xhigh", "max", "ultra"];

/**
 * Parse an untrusted live `appliedReasoningEffort` carried on `agent:activity`
 * or `agent:activity_state`. Keeps only a valid runtime-native effort id;
 * anything else is dropped.
 */
export function parseActivityReasoningEffort(value: unknown): string | undefined {
  return typeof value === "string" && ACTIVITY_REASONING_EFFORT_PATTERN.test(value) ? value : undefined;
}

/**
 * Runtimes whose reasoning levels pass through as the Computer's live model
 * list declares them (#oar-raft:#117): a level Raft has no copy for is offered
 * under its own id, so a new runtime level needs no Raft release. Only from a
 * live list: the bundled catalog lists known levels only.
 */
export const PASSTHROUGH_REASONING_EFFORT_RUNTIMES: ReadonlySet<string> = new Set(["codex"]);

const KNOWN_REASONING_EFFORT_ID_SET: ReadonlySet<string> = new Set(REASONING_EFFORTS.map((effort) => effort.id));

/**
 * A level outside the shared vocabulary that `runtime` may still take as the
 * runtime names it: bounded like a live applied effort (lowercase id, at most
 * 32 characters), since it comes from the Computer.
 */
export function isPassthroughReasoningEffort(runtime: string, value: unknown): value is string {
  return PASSTHROUGH_REASONING_EFFORT_RUNTIMES.has(runtime)
    && typeof value === "string"
    && !KNOWN_REASONING_EFFORT_ID_SET.has(value)
    && ACTIVITY_REASONING_EFFORT_PATTERN.test(value);
}

/** The declared levels Raft has no copy for, in declared order, once each; none on other runtimes. */
export function passthroughReasoningEfforts(runtime: string, declared: readonly unknown[]): string[] {
  const out: string[] = [];
  for (const value of declared) {
    if (isPassthroughReasoningEffort(runtime, value) && !out.includes(value)) out.push(value);
  }
  return out;
}

/**
 * A live model's levels on a pass-through runtime in the order its list
 * declares them (#oar-raft:#117): the known levels the runtime takes and the
 * pass-through ids alike, once each. For a live list only: a bundled entry
 * keeps Raft's catalog order.
 */
export function declaredOrderReasoningEfforts(runtime: string, declared: readonly unknown[]): string[] {
  const out: string[] = [];
  for (const value of declared) {
    if (typeof value !== "string" || out.includes(value)) continue;
    const known = KNOWN_REASONING_EFFORT_ID_SET.has(value) && isReasoningEffortOfferedOnRuntime(runtime, value);
    if (known || isPassthroughReasoningEffort(runtime, value)) out.push(value);
  }
  return out;
}

/**
 * True when both `requested` and `actual` are known canonical effort levels and
 * `actual` is strictly lower than `requested`.
 */
export function isLowerReasoningEffort(requested: string, actual: string): boolean {
  const requestedRank = REASONING_EFFORT_ORDER.indexOf(requested);
  const actualRank = REASONING_EFFORT_ORDER.indexOf(actual);
  return requestedRank > 0 && actualRank !== -1 && actualRank < requestedRank;
}

/**
 * Codex tiers that are not a faster speed: the explicit `default` opt-out and
 * the slower, cheaper `flex`. Never offered as a fast-mode choice.
 */
export const CODEX_NON_FAST_SERVICE_TIERS: ReadonlySet<string> = new Set(["default", "flex"]);

/**
 * A runtime-written tier name or description as every form viewer reads it:
 * one line, no control, bidi or zero-width characters, at most `max` chars.
 */
export function runtimeServiceTierText(value: unknown, max: number): string | undefined {
  if (typeof value !== "string") return undefined;
  const text = value
    .replace(/[\u0000-\u001f\u007f-\u009f\u200b-\u200f\u202a-\u202e\u2060-\u2069\ufeff]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  return text ? (text.length > max ? `${text.slice(0, max - 1)}…` : text) : undefined;
}

/**
 * Models a fast-mode runtime does not run fast. Claude Code 2.1.316: fast mode
 * for Opus 4.8 is deprecated (2026-10-30) and removed on 2026-11-30, after
 * which a fast request for it fails instead of falling back to the standard
 * speed. Matched on the configured model id: the `opus` alias resolves to a
 * current model.
 */
const RUNTIME_FAST_MODE_UNSUPPORTED_MODELS: Partial<Record<string, ReadonlySet<string>>> = {
  claude: new Set(["claude-opus-4-8"]),
};

/**
 * Whether `runtime` runs `modelId` in fast mode; an empty id is the runtime's
 * default model. A trailing variant tag (Claude Code's `[1m]` context window)
 * names the same model.
 */
export function runtimeModelSupportsFastMode(runtime: string, modelId: string): boolean {
  const baseId = modelId.trim().replace(/\[[^\]]*\]$/, "");
  return RUNTIME_FAST_MODE_RUNTIMES.has(runtime) && !RUNTIME_FAST_MODE_UNSUPPORTED_MODELS[runtime]?.has(baseId);
}
