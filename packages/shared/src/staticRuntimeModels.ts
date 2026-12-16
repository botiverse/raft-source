// Lightweight static runtime model catalog for non-Built-in runtimes.
// Kept separate from `piBuiltinModels.generated.ts` (~102 KB) so first-screen
// surfaces (`agentModelLabel`, `formatCredentialInvalidText`) resolve labels
// synchronously without pulling the full Pi Built-in catalog into startup.

import {
  EXTERNAL_AGENT_RUNTIME_DISPLAY_NAME,
  EXTERNAL_AGENT_RUNTIME_ID,
  EXTERNAL_AGENT_RUNTIME_MODEL,
} from "./runtimeCatalog";
import { formatRuntimeProviderModelLabel } from "./runtimeProviderDisplay";
import type { ReasoningEffort } from "./runtimeConfigPrimitives";
import type { RuntimeModelInfo } from "./index";

export const STATIC_RUNTIME_MODEL_SOURCE_IDS = [
  "claude",
  "copilot",
  "gemini",
] as const;

/**
 * Verification applied by each declared static source when the daemon stamps
 * its catalog. The server also uses this contract when adapting an old daemon
 * that can only report `error: "unsupported"` for these runtimes.
 */
export const STATIC_RUNTIME_MODEL_SOURCE_VERIFICATION = {
  claude: "launchable",
  copilot: "launchable",
  gemini: "suggestion_only",
} as const satisfies Record<
  (typeof STATIC_RUNTIME_MODEL_SOURCE_IDS)[number],
  NonNullable<RuntimeModelInfo["verified"]>
>;

export function hasStaticRuntimeModelSource(runtimeId: string): boolean {
  return (STATIC_RUNTIME_MODEL_SOURCE_IDS as readonly string[]).includes(runtimeId);
}

/** Effort levels every listed Claude Code model accepts (`claude --effort`); never `ultra`. */
const CLAUDE_REASONING_EFFORTS: ReasoningEffort[] = ["low", "medium", "high", "xhigh", "max"];

/**
 * The model an agent created with runtime `codex` and no model is stored with
 * (getDefaultModel: API, CLI and the legacy create route, which know nothing
 * of the target Computer's Codex version). Not the catalog's first entry
 * (GPT-6.3 Astra), which only Codex CLI >= 0.177.3 runs: keep this at GPT-6.2
 * Sol until most Computers run Codex >= 0.177.3 (Tenny, #oar-raft:#112).
 */
export const CODEX_NO_MODEL_DEFAULT_MODEL = "gpt-6.2-sol";

export const NON_BUILTIN_RUNTIME_MODELS: Record<string, RuntimeModelInfo[]> = {
  [EXTERNAL_AGENT_RUNTIME_ID]: [
    { id: EXTERNAL_AGENT_RUNTIME_MODEL, label: EXTERNAL_AGENT_RUNTIME_DISPLAY_NAME },
  ],
  claude: [
    // Claude Code takes `--effort low|medium|high|xhigh|max`, and every current
    // Claude model accepts `max`. Haiku 4.5 takes no effort at all, and the `haiku`
    // alias may still resolve to it, so both keep the base set; Claude Code drops an
    // effort a model does not take, and Opus/Sonnet 4.6 run `xhigh` as `high`
    // (OAR probe, #oar-raft 2026-10-14). Per-model levels should come from Claude
    // Code's own model list (`supportedEffortLevels`) rather than this table.
    { id: "opus", label: "Claude Opus", supportedReasoningEfforts: CLAUDE_REASONING_EFFORTS },
    { id: "fable", label: "Claude Fable", supportedReasoningEfforts: CLAUDE_REASONING_EFFORTS },
    { id: "sonnet", label: "Claude Sonnet", supportedReasoningEfforts: CLAUDE_REASONING_EFFORTS },
    { id: "haiku", label: "Claude Haiku" },
    { id: "claude-opus-5-5", label: "Claude Opus 5.5", supportedReasoningEfforts: CLAUDE_REASONING_EFFORTS },
    { id: "claude-opus-5", label: "Claude Opus 5", supportedReasoningEfforts: CLAUDE_REASONING_EFFORTS },
    { id: "claude-opus-4-8", label: "Claude Opus 4.8", supportedReasoningEfforts: CLAUDE_REASONING_EFFORTS },
    { id: "claude-opus-4-7", label: "Claude Opus 4.7", supportedReasoningEfforts: CLAUDE_REASONING_EFFORTS },
    { id: "claude-opus-4-6", label: "Claude Opus 4.6", supportedReasoningEfforts: CLAUDE_REASONING_EFFORTS },
    { id: "claude-fable-5-2", label: "Claude Fable 5.2", supportedReasoningEfforts: CLAUDE_REASONING_EFFORTS },
    { id: "claude-fable-5-1", label: "Claude Fable 5.1", supportedReasoningEfforts: CLAUDE_REASONING_EFFORTS },
    { id: "claude-fable-5", label: "Claude Fable 5", supportedReasoningEfforts: CLAUDE_REASONING_EFFORTS },
    { id: "claude-sonnet-5-5", label: "Claude Sonnet 5.5", supportedReasoningEfforts: CLAUDE_REASONING_EFFORTS },
    { id: "claude-sonnet-5", label: "Claude Sonnet 5", supportedReasoningEfforts: CLAUDE_REASONING_EFFORTS },
    { id: "claude-sonnet-4-6", label: "Claude Sonnet 4.6", supportedReasoningEfforts: CLAUDE_REASONING_EFFORTS },
    { id: "claude-haiku-5-5", label: "Claude Haiku 5.5", supportedReasoningEfforts: CLAUDE_REASONING_EFFORTS },
    { id: "claude-haiku-4-5", label: "Claude Haiku 4.5" },
  ],
  codex: [
    // Order and per-model reasoning metadata follow upstream Codex's bundled
    // catalog (codex-rs/models-manager/models.json, rust-v0.177.3): picker
    // priority, `default_reasoning_level`, `supported_reasoning_levels`.
    // GPT-6.3 Astra is first, as upstream: only Codex CLI >= 0.177.3 lists it
    // (the 0.177.0/0.177.1 catalogs lack it), and the suggested Codex version
    // in @botiverse/oar/suggested-versions is 0.177.3 from OAR 0.149.0, so a
    // Computer with an older Codex gets the upgrade hint for it. Pickers offer
    // it first only where the Computer's live list has it; an agent created
    // with no model gets CODEX_NO_MODEL_DEFAULT_MODEL instead (below). Its
    // `persistent` level (Codex's long-running mode) is offered as upstream
    // lists it (xxchan, #oar-raft:#114).
    {
      id: "gpt-6.3-astra",
      label: "GPT-6.3 Astra",
      supportedReasoningEfforts: ["low", "medium", "high", "xhigh", "max", "ultra", "persistent"],
      defaultReasoningEffort: "low",
      verified: "launchable",
    },
    {
      id: "gpt-6.2-sol",
      label: "GPT-6.2 Sol",
      supportedReasoningEfforts: ["low", "medium", "high", "xhigh", "max", "ultra"],
      defaultReasoningEffort: "low",
      verified: "launchable",
    },
    {
      id: "gpt-6.2-astra",
      label: "GPT-6.2 Astra",
      supportedReasoningEfforts: ["low", "medium", "high", "xhigh", "max", "ultra"],
      defaultReasoningEffort: "low",
      verified: "launchable",
    },
    {
      id: "gpt-6.1-terra",
      label: "GPT-6.1 Terra",
      supportedReasoningEfforts: ["low", "medium", "high", "xhigh", "max", "ultra"],
      defaultReasoningEffort: "low",
      verified: "launchable",
    },
    {
      id: "gpt-6.1-sol",
      label: "GPT-6.1 Sol",
      supportedReasoningEfforts: ["low", "medium", "high", "xhigh", "max", "ultra"],
      defaultReasoningEffort: "low",
      verified: "launchable",
    },
    {
      id: "gpt-6-astra",
      label: "GPT-6-Astra",
      supportedReasoningEfforts: ["low", "medium", "high", "xhigh", "max", "ultra"],
      defaultReasoningEffort: "low",
      verified: "launchable",
    },
    {
      id: "gpt-6-sol",
      label: "GPT-6 Sol",
      supportedReasoningEfforts: ["low", "medium", "high", "xhigh", "max", "ultra"],
      defaultReasoningEffort: "medium",
      verified: "launchable",
    },
    {
      id: "gpt-6-luna",
      label: "GPT-6 Luna",
      supportedReasoningEfforts: ["low", "medium", "high", "xhigh", "max"],
      defaultReasoningEffort: "medium",
      verified: "launchable",
    },
    {
      id: "gpt-5.6-sol",
      label: "GPT-5.6 Sol",
      supportedReasoningEfforts: ["low", "medium", "high", "xhigh", "max", "ultra"],
      defaultReasoningEffort: "medium",
      verified: "launchable",
    },
    {
      id: "gpt-5.6-terra",
      label: "GPT-5.6 Terra",
      supportedReasoningEfforts: ["low", "medium", "high", "xhigh", "max", "ultra"],
      defaultReasoningEffort: "medium",
      verified: "launchable",
    },
    {
      id: "gpt-5.6-luna",
      label: "GPT-5.6 Luna",
      supportedReasoningEfforts: ["low", "medium", "high", "xhigh", "max"],
      defaultReasoningEffort: "medium",
      verified: "launchable",
    },
    { id: "gpt-5.5", label: "GPT-5.5" },
    { id: "gpt-5.4", label: "GPT-5.4" },
    { id: "gpt-5.3-codex", label: "GPT-5.3 Codex" },
    { id: "gpt-5.3-codex-spark", label: "GPT-5.3 Codex Spark" },
    { id: "gpt-5.2-codex", label: "GPT-5.2 Codex" },
    { id: "gpt-5.2", label: "GPT-5.2" },
    { id: "gpt-5.1-codex-max", label: "GPT-5.1 Codex Max" },
    { id: "gpt-5.1-codex", label: "GPT-5.1 Codex" },
    { id: "gpt-5-codex", label: "GPT-5 Codex" },
    { id: "gpt-5", label: "GPT-5" },
  ],
  grok: [
    {
      id: "grok-4.5",
      label: "Grok 4.5",
      supportedReasoningEfforts: ["high", "medium", "low"],
      defaultReasoningEffort: "high",
      verified: "launchable",
    },
    // New choice without changing the bundled default; live detection owns availability.
    { id: "grok-4.6", label: "Grok 4.6", verified: "suggestion_only" },
    {
      id: "grok-composer-2.5-fast",
      label: "Composer 2.5",
      verified: "launchable",
    },
  ],
  // No bundled list: the models are the Computer's `agy` login's (OAR
  // listModels), and one must be chosen (#oar-raft:#25). The old "AGY
  // configured default" (`default`, no model passed) is gone from pickers;
  // agents that stored it keep running (getDefaultModel, the daemon's launch).
  antigravity: [],
  copilot: [
    { id: "gpt-5.4", label: "GPT-5.4" },
    { id: "gpt-5.2", label: "GPT-5.2" },
    { id: "claude-4-sonnet", label: "Claude 4 Sonnet" },
    { id: "claude-4.5-sonnet", label: "Claude 4.5 Sonnet" },
  ],
  // Cursor CLI and @cursor/sdk both accept `composer-2` and `auto` (SDK
  // `default` alias). On the OAR SDK path (`oarCursorLaunch.ts`), every named
  // model passes `serviceTier: "default"` (`params.fast = "false"` when fast is
  // offered, no-op otherwise), and trailing `-fast` ids (e.g. `composer-2-fast`)
  // map to `{ model: base, serviceTier: "fast" }`.
  cursor: [
    { id: "composer-2", label: "Composer 2" },
    { id: "auto", label: "Auto" },
  ],
  gemini: [
    { id: "default", label: "Configured Default / Auto", verified: "suggestion_only" },
    { id: "gemini-3.1-pro-preview", label: "Gemini 3.1 Pro (Preview)" },
    { id: "gemini-3-flash-preview", label: "Gemini 3 Flash (Preview)" },
    { id: "gemini-2.5-pro", label: "Gemini 2.5 Pro" },
    { id: "gemini-2.5-flash", label: "Gemini 2.5 Flash" },
  ],
  opencode: [
    { id: "default", label: "Configured Default / Auto", verified: "suggestion_only" },
    { id: "deepseek/deepseek-v4-pro", label: formatRuntimeProviderModelLabel("deepseek/deepseek-v4-pro"), verified: "suggestion_only" },
    { id: "openrouter/anthropic/claude-opus-4.5", label: formatRuntimeProviderModelLabel("openrouter/anthropic/claude-opus-4.5"), verified: "suggestion_only" },
    { id: "fusecode/opus[1m]", label: formatRuntimeProviderModelLabel("fusecode/opus[1m]"), verified: "suggestion_only" },
  ],
  pi: [
    { id: "default", label: "Configured Default / Auto", verified: "suggestion_only" },
  ],
  "pi-sdk": [
    { id: "default", label: "Configured Default / Auto", verified: "suggestion_only" },
  ],
  // Kimi CLI resolves model keys from each user's local config, so the safest
  // built-in option is to defer to whatever default model the CLI already uses.
  kimi: [
    { id: "default", label: "Configured Default" },
  ],
  // kimi-sdk runs the Kimi Code SDK in-process. The daemon's
  // `detectKimiSdkModels()` reads the live model list from the user's
  // `<kimiHome>/config.toml` (populated by `kimi login` from Moonshot's
  // `/models` endpoint) and reports it to the server, so the picker reflects
  // whatever the user has actually provisioned — including new rollouts
  // (e.g. K2.7) without a daemon bump.
  //
  // This static entry is explanatory/default-seeding metadata plus ONE bounded
  // exception: the create-form option source may offer it as the managed
  // default when the machine reports missing_config (the normal first-install
  // shape — nothing provisioned yet). An empty grant (no_models) or a detector
  // error remains a typed non-live source and must never make this entry
  // selectable. Keeping one entry prevents getDefaultModel("kimi-sdk") from
  // falling through to Claude's "sonnet".
  "kimi-sdk": [
    { id: "kimi-code/kimi-for-coding", label: "Kimi for Coding (default)", verified: "launchable" },
  ],
  // DeepSeek Harness (OAR-only): live models come from the Computer's `dsh`
  // when a DeepSeek key/account is configured there (OAR `listModels`). When
  // the Computer has no global credential (for example DEEPSEEK_API_KEY is
  // passed in the agent's Environment Variables) or the probe is not live,
  // this fallback keeps the form usable: "default" defers to DSH's own
  // `agent-default-model` (built-in `deepseek-official/deepseek-flash`), and
  // the two official models match `@deepseek-ai/dsh-llm-deepseek`'s built-in
  // `DEFAULT_MODELS` (efforts filtered to what Raft offers on non-Pi runtimes).
  dsh: [
    { id: "default", label: "Configured Default / Auto", verified: "suggestion_only" },
    {
      id: "deepseek-official/deepseek-flash",
      label: "DeepSeek-V4.1-Flash",
      supportedReasoningEfforts: ["low", "high", "max"],
      defaultReasoningEffort: "high",
      verified: "suggestion_only",
    },
    {
      id: "deepseek-official/deepseek-v4-pro",
      label: "DeepSeek-V4-Pro",
      supportedReasoningEfforts: ["low", "high", "max"],
      defaultReasoningEffort: "high",
      verified: "suggestion_only",
    },
  ],
  // Bottega (OAR-only, flag-gated): live models come from the Computer's
  // `bottega models --json` (OAR listModels, `provider/model`, each with its
  // own levels). "default" passes no model, so bottega starts on its own
  // configured route; no bundled models, as for Pi.
  bottega: [
    { id: "default", label: "Configured Default / Auto", verified: "suggestion_only" },
  ],
  // Meta Muse Code (OAR-only, flag-gated behind agent_runtime_oar_muse): live
  // models and effort levels come from the Computer's `muse serve` (`model/list`).
  // "default" passes no model so Muse starts on its own configured default.
  muse: [
    { id: "default", label: "Configured Default / Auto", verified: "suggestion_only" },
  ],
  // Devin CLI (OAR-only, flag-gated behind agent_runtime_oar_devin): live
  // models and optional effort levels come from the Computer's `devin acp`.
  // "default" passes no model so Devin starts on its own configured default.
  devin: [
    { id: "default", label: "Configured Default / Auto", verified: "suggestion_only" },
  ],
  // MiniMax Code (OAR-only, flag-gated behind agent_runtime_oar_minimax_code):
  // OAR 0.150 lists no models for it, so this is the whole list; "default"
  // passes no model so mcode starts on its own configured model.
  "minimax-code": [
    { id: "default", label: "Configured Default / Auto", verified: "suggestion_only" },
  ],
};

/** Static display label for a non-Built-in runtime model, or null when not listed. */
export function getStaticNonBuiltinModelLabel(runtimeId: string, modelId: string): string | null {
  const models = NON_BUILTIN_RUNTIME_MODELS[runtimeId];
  return models?.find((m) => m.id === modelId)?.label ?? null;
}
