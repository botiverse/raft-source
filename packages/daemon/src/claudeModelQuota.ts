// #proj-runtime:#102: Claude's per-model usage windows. One Claude sign-in has
// account-level windows (`five_hour`, `seven_day`) that every model draws on,
// and per-model weekly windows ("Current week (Fable)", `seven_day_opus`,
// `seven_day_sonnet`) that limit only that model. A full per-model window
// holds only the agents running that model on the sign-in; an account-level
// one still holds them all.

import { hydrateRuntimeConfig, runtimeConfigToLaunchFields, type RuntimeConfigHydrationInput } from "@botiverse/raft-shared";
import type { ProviderLimitBackoffRecord, ProviderLimitChangeSource, ProviderLimitCredentialKey, ProviderLimitLedger } from "./providerLimitLedger";
import { QUOTA_RESET_BACKOFF_MAX_MS, providerLimitBackoffDelayMs } from "./runtimeErrorDeliveryPolicy";

/** The model families Claude names its per-model windows by (OAR's `scope.name`, Claude Code's limit text). */
const CLAUDE_MODEL_WINDOW_NAMES = { fable: "Fable", opus: "Opus", sonnet: "Sonnet", haiku: "Haiku" } as const;

const CLAUDE_MODEL_FAMILY = /(?:^|[^a-z])(fable|opus|sonnet|haiku)(?:$|[^a-z])/;

/**
 * The name of the per-model usage window a Claude model draws on, as Claude
 * names it ("Fable", "Opus", "Sonnet", "Haiku"), from an agent's configured
 * model (`fable`, `opus[1m]`, `claude-opus-4-8`, `us.anthropic.claude-sonnet-…`)
 * or a window's own name ("Fable", "Current week (Opus)"). Undefined when the
 * model is unknown, the runtime default, or not one family (`opusplan` runs
 * Opus and Sonnet): such an agent reads its own pool (`claudeUnknownModelPool`).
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
 * reading and `fable` from `seven_day_fable` are one pool.
 */
export function claudeModelQuotaPool(windowName: string): string {
  return `model:${windowName.trim().toLowerCase()}`;
}

/**
 * A per-model window's name from a structured source (a usage window's
 * `scope.name`, the `<x>` of `rateLimitType` `seven_day_<x>`): a known family
 * by Claude's spelling (`claudeModelWindowName`: "Opus 4.6" is "Opus"), else
 * the name as given, so a model Claude adds later ("Mythos") is scoped too.
 * Undefined when empty or not a usable pool key.
 */
export function claudeStructuredWindowName(name: string | null | undefined): string | undefined {
  const trimmed = typeof name === "string" ? name.trim() : "";
  if (!trimmed || trimmed.length > 80 || trimmed === "*" || /[\u0000-\u001f\u007f]/.test(trimmed)) return undefined;
  return claudeModelWindowName(trimmed) ?? trimmed;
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
 * (`default`, `opusplan`, an unrecognised id) reads besides the sign-in's
 * limits: its own. It may run any model, but another agent's model window is
 * no evidence about it (Tenny, #102): only a limit it hit itself holds it.
 */
export function claudeUnknownModelPool(agentId: string): string {
  return `self:${agentId}`;
}

/**
 * Claude Code's `rateLimitType` for a per-model weekly window (`seven_day_opus`);
 * any `seven_day_<model>` (one word) is read the same way. Longer types
 * (`seven_day_overage_included`, `seven_day_oauth_apps`) are not a model's.
 */
const CLAUDE_MODEL_RATE_LIMIT_TYPE = /^seven_day_([a-z0-9]+)$/;
/** `seven_day_<x>` windows that are not a model's. */
const CLAUDE_NON_MODEL_WEEKLY_WINDOWS: ReadonlySet<string> = new Set(["cowork", "overage", "extra", "all", "oauth"]);
/** Claude Code's refusal text for a used-up per-model window: "You've reached your Fable limit.", "You've hit your Opus weekly limit". */
const CLAUDE_MODEL_LIMIT_TEXT = /\b(?:reached|hit) your (?:weekly )?([A-Za-z]+)(?: (?:weekly|usage))? limit\b/i;

/**
 * Which model's window a used-up Claude quota is, when the refusal says so:
 * its `rateLimitType` `seven_day_<x>` (`<x>` as given: `opus`, `sonnet`, a
 * model Claude adds later), else its text ("You've reached your Fable limit",
 * known families only, so "weekly" is never a model). Undefined: an
 * account-level window (`five_hour`, `seven_day`, `seven_day_overage_included`,
 * "your weekly limit") or one the refusal does not name, which holds the
 * whole sign-in.
 */
export function claudeQuotaHitModelWindow(hit: { rateLimitType?: string | null; text?: string | null }): string | undefined {
  const type = typeof hit.rateLimitType === "string" && hit.rateLimitType.length > 0 ? hit.rateLimitType : undefined;
  if (type !== undefined) {
    // The type alone decides: a window type that is not a model's holds the whole sign-in.
    if (CLAUDE_ACCOUNT_RATE_LIMIT_TYPES.has(type)) return undefined;
    const x = CLAUDE_MODEL_RATE_LIMIT_TYPE.exec(type)?.[1];
    return x && !CLAUDE_NON_MODEL_WEEKLY_WINDOWS.has(x) ? claudeStructuredWindowName(x) : undefined;
  }
  const textMatch = typeof hit.text === "string" ? CLAUDE_MODEL_LIMIT_TEXT.exec(hit.text) : null;
  return textMatch ? claudeModelWindowName(textMatch[1]) : undefined;
}

/** Whether a usage window limits an agent whose model draws on Claude's `modelWindow` (account-level windows limit every agent). */
export function claudeWindowAppliesToModel(window: { scope?: { kind: string; name?: string } }, modelWindow: string): boolean {
  if (!window.scope || window.scope.kind === "account") return true;
  if (window.scope.kind !== "model") return false;
  const name = claudeStructuredWindowName(window.scope.name);
  return name !== undefined && claudeModelQuotaPool(name) === claudeModelQuotaPool(modelWindow);
}

/** Claude Code's `rateLimitType`s for the sign-in's own windows (every model draws on them). */
const CLAUDE_ACCOUNT_RATE_LIMIT_TYPES: ReadonlySet<string> = new Set(["five_hour", "seven_day", "seven_day_overage_included", "overage"]);

/** A per-model window at 100% while the sign-in's account-level windows still have room. */
export interface ClaudeFullModelWindow {
  /** Claude's name for the model ("Fable"). */
  name: string;
  /** Its ledger quota pool (`claudeModelQuotaPool`). */
  pool: string;
  /** Its reported reset, when usable (`providerLimitReportedResetInMs`). */
  resetsAt?: string;
}

/**
 * The Claude per-model window an agent's model draws on, for classifying a
 * usage reading for it (`accountUsageQuotaStatus`'s scope): empty for another
 * runtime or an unknown model.
 */
export function claudeQuotaScopeFor(config: RuntimeConfigHydrationInput): { modelWindow?: string } {
  if ((config.runtime || "claude").trim().toLowerCase() !== "claude") return {};
  const modelWindow = claudeModelWindowName(claudeAgentModel(config));
  return modelWindow ? { modelWindow } : {};
}

/**
 * The scope for reading usage against one held agent's limit: its model's
 * window; for a model this host does not know (pool `self:<agentId>`), the
 * window its refusal named, when it named one (`modelWindow` on the record),
 * so that window's reset ends the hold even while another model's is full.
 */
export function claudeQuotaScopeForHold(config: RuntimeConfigHydrationInput, limit: { modelWindow?: string } | undefined): { modelWindow?: string } {
  const own = claudeQuotaScopeFor(config);
  if (own.modelWindow || (config.runtime || "claude").trim().toLowerCase() !== "claude") return own;
  return limit?.modelWindow ? { modelWindow: limit.modelWindow } : {};
}

/**
 * #proj-runtime:#102: a usage reading says the sign-in's account-level
 * windows have room (`claudeModelScopedReading`), so a used-up quota recorded
 * for the whole sign-in (read before `readStartedAtMs`) was a model's window,
 * not the account's. Each full per-model window is recorded in its model's
 * pool (until its reported reset, else at most QUOTA_RESET_BACKOFF_MAX_MS), so
 * that model's agents keep waiting; then the whole-sign-in limit is released
 * (`account_usage_available`) and the other models' agents run. Recorded
 * before the release, so no agent of a full model is let through in between.
 * Nothing happens without a whole-sign-in quota limit or without a full
 * per-model window (a reading with no full window at all is the hold
 * re-check's ordinary `clear`, not this). Returns what was
 * recorded and released (announced to both hosts by the ledger).
 */
export function rescopeClaudeQuotaToModelWindows(
  ledger: ProviderLimitLedger,
  key: ProviderLimitCredentialKey,
  fullModelWindows: readonly ClaudeFullModelWindow[],
  options: { readStartedAtMs: number; nowMs: number; source: ProviderLimitChangeSource },
): { recorded: ProviderLimitBackoffRecord[]; released: ProviderLimitBackoffRecord[] } {
  const { readStartedAtMs, nowMs, source } = options;
  if (fullModelWindows.length === 0) return { recorded: [], released: [] };
  const whole = ledger.getAll(key, nowMs).filter((record) => !record.pool
    && record.providerLimitKind === "quota_exhausted"
    // The refusal itself named an account-level window: the reading does not overrule it.
    && !(record.rateLimitType && CLAUDE_ACCOUNT_RATE_LIMIT_TYPES.has(record.rateLimitType))
    && record.recordedAtMs <= readStartedAtMs
    && record.untilMs > nowMs);
  if (whole.length === 0) return { recorded: [], released: [] };
  const evidence = whole.reduce((latest, record) => (record.untilMs > latest.untilMs ? record : latest));
  const attempts = Math.max(...whole.map((record) => record.attempts));
  const recorded = fullModelWindows.map((window) => {
    // A newer hit already recorded in the pool keeps its own time (model output proves only a turn started after it).
    const existing = ledger.getAll(key, nowMs).find((record) => record.pool === window.pool);
    return ledger.record(key, {
    attempts,
    reason: evidence.reason,
    untilMs: nowMs + providerLimitBackoffDelayMs({
      providerLimit: { kind: "quota_exhausted", ...(window.resetsAt ? { resetsAt: window.resetsAt } : {}) },
      exponentialDelayMs: QUOTA_RESET_BACKOFF_MAX_MS,
      nowMs,
    }),
    providerLimitKind: "quota_exhausted",
    ...(window.resetsAt ? { resetsAt: window.resetsAt } : {}),
    modelWindow: window.name,
    ...(evidence.account ? { account: evidence.account } : {}),
    pool: window.pool,
    recordedAtMs: Math.max(evidence.recordedAtMs, existing?.recordedAtMs ?? 0),
  }, source);
  });
  const released = ledger.releaseMatching(key, "account_usage_available", source, (record) => whole.includes(record), nowMs);
  return { recorded, released };
}
