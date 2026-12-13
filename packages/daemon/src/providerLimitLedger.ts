// The provider limits the daemon knows of, per provider credential
// (#proj-raft-computer:#46, reconciler step 3b), and which credentials are
// invalid (step 4a: a rejected sign-in, a plan without the model, an
// exhausted billing balance). One ledger serves both agent
// hosts (RFC 060): the legacy host (AgentProcessManager) owns it and lends it
// to the OAR host, so an agent on either host hitting a limit on a shared
// sign-in holds the agents of both hosts on that sign-in, and a release on
// either host ends the wait on both.
//
// The ledger holds only the limits and invalid credentials and announces their
// changes; each host keeps its own waits (the legacy host's delivery backoffs
// and cooldowns, the OAR host's held deliveries) and applies a change
// announced by the other.

import { createHash } from "node:crypto";
import { readFileSync, statSync } from "node:fs";
import path from "node:path";
import {
  KIMI_CODE_HOME_ENV,
  RUNTIME_ACCOUNT_USAGE_DIRECT_CREDENTIAL_ENV,
  hydrateRuntimeConfig,
  runtimeConfigToLaunchFields,
  sharedCredentialsAuthRuntime,
  type AgentConfig,
  type AgentDeliveryHoldReleaseCause,
  type CredentialInvalidReason as SharedCredentialInvalidReason,
  type DeliveryHoldActivityDiagnostic,
  type ReadinessCode,
  type RuntimeAccountUsageProvider,
  type RuntimeAuthRuntime,
  type RuntimeConfigHydrationInput,
} from "@botiverse/raft-shared";
import { claudeAgentModel, claudeModelQuotaPool, claudeModelWindowName, claudeUnknownModelPool } from "./claudeModelQuota";
import type { CredentialAccount } from "./credentialSource";
import { resolveKimiHome } from "./drivers/index";
import type { ProviderQuotaRateLimitType } from "./drivers/types";
import { logger } from "./logger";
import { ambientProcessEnv } from "./processEnvPatch";

/**
 * The provider credential a usage or rate limit belongs to: limits are the
 * provider account's, not one agent's.
 * - `shared:<runtime>`: the runtime's machine-shared sign-in
 *   (`sharedCredentialsAuthRuntime`). Every agent on that sign-in shares one
 *   limit: one agent hitting it holds the others' deliveries too, and a web
 *   login or provider connect for the runtime ends it for all of them.
 * - `agent:<agentId>`: the agent's own credentials (own HOME / credential home,
 *   own API key, custom provider ...). The limit is that agent's alone.
 * Never put the key itself in a trace; report `providerLimitCredentialKeyKind`
 * and the runtime.
 */
export type ProviderLimitCredentialKey = `shared:${RuntimeAuthRuntime}` | `agent:${string}`;

/** Why a credential's provider limit was ended early (trace attr `release_cause`). */
export type ProviderLimitReleaseCause =
  | "credentials_changed"
  | "model_output"
  | "explicit_stop"
  | "account_usage_available"
  | "limit_reset_redeemed";

/**
 * Why the current version of a credential is invalid (trace attr
 * `credential_invalid_reason`), from the runtime's own error:
 * - `user_reauth`: the provider rejected the sign-in or key (Codex "access
 *   token could not be refreshed", "invalid api key" ...).
 * - `user_model_access`: the plan does not include the model (only for that
 *   model: an agent on the same credential with another model is not held).
 * - `billing`: the billing or credit balance is exhausted.
 * The runtime process is not broken: it is kept, and deliveries wait.
 */
export type CredentialInvalidReason = SharedCredentialInvalidReason;

/**
 * Why a credential stopped counting as invalid (trace attr `release_cause`):
 * the credentials changed (web login, provider connect), a turn on it
 * produced model output, a person stopped the agent (Retry), or the agent's
 * model changed (`user_model_access` on the agent's own credential), or a
 * trial of the sign-in read it working (credentialTrials.ts). The server is
 * told it (`agent:credential:restored`, `CredentialRestoredReleaseCause`).
 */
export type CredentialInvalidReleaseCause = "credentials_changed" | "model_output" | "explicit_stop" | "model_changed" | "trial_passed" | "expired";

/**
 * #proj-runtime:#107: how long an invalid record holds without fresh
 * evidence. Every hold has an end: a record not recorded again within this
 * time (a failed real request, a failed usage read) is released `expired`,
 * and the next real request decides (a refusal records it again). While
 * deliveries wait, the hosts' trials (5 -> 30 min) try it much sooner; this
 * bounds a hold nobody tries. Also the age past which a persisted finding is
 * not restored (runtimeReadinessStore.ts).
 */
export const CREDENTIAL_INVALID_HOLD_MAX_MS = 6 * 60 * 60_000;

/**
 * Reconciler step 4b: an agent that showed an invalid record, as its own
 * runtime error (`own_error`: the agent the runtime rejected; the server may
 * have blocked its automatic wakes for it) or as the held notice (`notice`).
 * Kept with the record (and moved to the record that supersedes it); when the
 * record is released, the host of each such agent tells the server
 * (`agent:credential:restored`) with the reason the agent showed.
 */
export interface CredentialInvalidShown {
  agentId: string;
  host: "legacy" | "oar";
  reason: CredentialInvalidReason;
  shownAs: "own_error" | "notice";
}

export interface CredentialInvalidRecord {
  invalidReason: CredentialInvalidReason;
  /** `user_model_access` only: the model the plan does not include (none: the runtime's default). */
  model?: string;
  /**
   * Model output proves the credential works only from a turn started after
   * this. The record expires at `recordedAtMs + CREDENTIAL_INVALID_HOLD_MAX_MS`
   * (#107): recording it again moves the end.
   */
  recordedAtMs: number;
  /**
   * #proj-raft-computer:#68: the readiness code of the finding, when the
   * readiness model tracks it (`verification_required`): persisted and
   * reported by RuntimeReadinessStore.
   */
  code?: ReadinessCode;
  /**
   * #proj-runtime:#139: SHA-256 fingerprint of an agent-owned credential config
   * (`agent:<id>` keys only: runtime, provider settings, env vars). When a new
   * config push or start changes this fingerprint, the stale `agent:<id>` hold
   * is released (`credentials_changed`) so a fixed custom API key works immediately.
   */
  credentialFingerprint?: string;
}

function canonicalJsonValue(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonicalJsonValue);
  if (value && typeof value === "object") {
    const sorted: Record<string, unknown> = {};
    for (const key of Object.keys(value as Record<string, unknown>).sort()) {
      const entry = (value as Record<string, unknown>)[key];
      if (entry !== undefined) sorted[key] = canonicalJsonValue(entry);
    }
    return sorted;
  }
  return value ?? null;
}

/**
 * Deterministic non-secret SHA-256 fingerprint of an agent's credential-bearing
 * config fields (runtime, hydrated provider config, and envVars). Used only
 * in-memory to detect when an agent's own API key/provider/env changed so its
 * `agent:<id>` invalid-credential hold is lifted immediately (#proj-runtime:#139).
 */
export function agentCredentialFingerprint(config: RuntimeConfigHydrationInput): string {
  const hydrated = hydrateRuntimeConfig(config);
  const launch = runtimeConfigToLaunchFields(hydrated);
  const payload = canonicalJsonValue({
    runtime: (config.runtime || "claude").trim().toLowerCase(),
    provider: hydrated.provider ?? null,
    envVars: launch.envVars ?? null,
  });
  return createHash("sha256").update(JSON.stringify(payload)).digest("hex").slice(0, 32);
}

/**
 * What a live agent shows of the invalid record holding it (each host keeps
 * one per agent):
 * - `own_error`: the agent saw the rejection itself and shows that error
 *   (with its `runtimeError.requiredAction`);
 * - `notice`: the agent is held for a record it did not see itself and shows
 *   the held notice (`formatCredentialInvalidHeldNotice`) as its idle status:
 *   no runtime error, so the server neither stores it as the agent's runtime
 *   error nor blocks the agent's wakes for it. `noticeKey`
 *   (`credentialInvalidNoticeKey`) is the record it was shown for: shown once
 *   per agent per record, not again when the same rejection is recorded again.
 */
export type CredentialInvalidVisibility = { kind: "own_error" } | { kind: "notice"; noticeKey: string };

/** Which record a held notice is about: the reason, and for `user_model_access` the model. */
export function credentialInvalidNoticeKey(record: CredentialInvalidRecord): string {
  return record.invalidReason === "user_model_access" ? `user_model_access:${invalidModelKey(record.model)}` : record.invalidReason;
}

/** The model a `user_model_access` record is about: none and empty are the runtime's default. */
function invalidModelKey(model: string | null | undefined): string {
  return typeof model === "string" ? model.trim() : "";
}

/** Whether an invalid record holds an agent of `model` on its credential. */
export function credentialInvalidAppliesToModel(record: CredentialInvalidRecord, model: string | null | undefined): boolean {
  return record.invalidReason !== "user_model_access" || invalidModelKey(record.model) === invalidModelKey(model);
}

export function providerLimitCredentialKey(agentId: string, config: AgentConfig): ProviderLimitCredentialKey {
  const sharedRuntime = sharedCredentialsAuthRuntime(config);
  return sharedRuntime ? `shared:${sharedRuntime}` : `agent:${agentId}`;
}

/**
 * Worker v1 step 2: the key a Worker's hit on `config` is recorded and read
 * under. `crossRuntime` is the Worker host's own fact (it built the Worker
 * from another runtime's defaults), never inferred from the config's runtime.
 * A Worker on its parent's runtime: the parent's key, as always
 * (providerLimitCredentialKey). One on another runtime runs on this
 * Computer's sign-in for it: that runtime's shared key when it has one, else
 * a key of the Worker's own (`agent:<id>:worker:<runtime>`, e.g. a runtime
 * with no sign-in mapping, or an env that sets its credential home), never
 * the agent's own `agent:<id>`, so the agent is never held by it.
 */
export function workerProviderLimitCredentialKey(agentId: string, config: AgentConfig, crossRuntime: boolean): ProviderLimitCredentialKey {
  if (!crossRuntime) return providerLimitCredentialKey(agentId, config);
  // Its launch's own env counts too: one that sets its credential home is not the shared sign-in.
  const sharedRuntime = sharedCredentialsAuthRuntime(config);
  const envShared = sharedCredentialsAuthRuntime({ runtime: config.runtime, model: config.model, envVars: config.envVars });
  return sharedRuntime && envShared === sharedRuntime ? `shared:${sharedRuntime}` : `agent:${agentId}:worker:${config.runtime}`;
}

export function sharedProviderLimitCredentialKey(runtime: RuntimeAuthRuntime): ProviderLimitCredentialKey {
  return `shared:${runtime}`;
}

export function ownProviderLimitCredentialKey(agentId: string): ProviderLimitCredentialKey {
  return `agent:${agentId}`;
}

/**
 * What a key is, for traces and for readers that treat a machine login apart:
 * `shared` (this Computer's own sign-in), `worker` (a Worker's own on another
 * runtime, `agent:<id>:worker:<runtime>`), or `agent` (an agent's own).
 */
export function providerLimitCredentialKeyKind(key: ProviderLimitCredentialKey): "shared" | "agent" | "worker" {
  if (key.startsWith("shared:")) return "shared";
  return key.includes(":worker:") ? "worker" : "agent";
}

/**
 * #proj-runtime:#88: quota pool within a multi-provider / multi-pool shared
 * credential, or `undefined` when the whole runtime credential shares one
 * quota pool.
 *
 * - `antigravity`: one Google sign-in serves separate quota pools by model
 *   family (Gemini vs Claude/GPT; `agy -p /usage` reports separate groups).
 *   Splitting `"claude"` and `"gpt"` separately is intentionally permissive
 *   (safe if Google splits them further; at worst one probe on GPT when both
 *   share a bucket), while keeping Claude/GPT quota holds from blocking Gemini
 *   agents on the same Computer.
 * - `pi`, `opencode`, `dsh`, `bottega`: models carry `<provider>/<model>` prefixes across
 *   independent upstream providers; a limit on one provider must not hold
 *   agents running another provider.
 *
 * - `claude` (#proj-runtime:#102): one sign-in, one quota, except Claude's
 *   per-model weekly windows (Fable, Opus, Sonnet): the agent's model's
 *   window (`model:fable`). Only a hit on that window is recorded in the pool
 *   (`providerLimitRecordPool`); every other Claude limit is the sign-in's.
 *   An unknown model (`default`, `opusplan`, an unmatched name;
 *   #proj-runtime:#107) reads only its own pool (`claudeUnknownModelPool`,
 *   given `agentId`; none without it): no other agent's model window holds
 *   it, only the sign-in's limits and a limit it hit itself.
 *
 * `"default"` or empty returns `undefined` (unknown model -> whole credential
 * when recording; not held by a specific pool's limit when reading).
 */
const CLAUDE_GATEWAY_PROVIDER_PREFIX = /^([a-z0-9][a-z0-9._-]*)\/./;

export function providerLimitPoolForModel(runtime: string | null | undefined, model: string | null | undefined, agentId?: string): string | undefined {
  const rt = (runtime || "claude").trim().toLowerCase();
  const raw = (model ?? "").trim().toLowerCase();
  if (rt === "claude") {
    const window = claudeModelWindowName(raw);
    if (window) return claudeModelQuotaPool(window);
    // #proj-runtime:#152: slash-prefixed non-Anthropic gateway models (e.g.
    // `zcode/GLM-5.4` routed through host `~/.claude/settings.json`) belong to
    // their own provider pool, never official Claude's whole-account pool.
    const gatewayPrefix = CLAUDE_GATEWAY_PROVIDER_PREFIX.exec(raw)?.[1];
    if (gatewayPrefix) return `provider:${gatewayPrefix}`;
    return agentId ? claudeUnknownModelPool(agentId) : undefined;
  }
  if (!raw || raw === "default") return undefined;
  if (rt === "antigravity") {
    const slash = raw.lastIndexOf("/");
    const leaf = slash >= 0 ? raw.slice(slash + 1).trim() : raw;
    if (!leaf || leaf === "default") return undefined;
    if (leaf.startsWith("gemini")) return "gemini";
    if (leaf.startsWith("claude")) return "claude";
    if (leaf.startsWith("gpt") || /^o[1-9](?:$|[-._])/.test(leaf)) return "gpt";
    return `model:${leaf}`;
  }
  if (rt === "pi" || rt === "pi-sdk" || rt === "opencode" || rt === "dsh" || rt === "bottega" || rt === "kimi-sdk" || rt === "kimi") {
    const slash = raw.indexOf("/");
    if (slash <= 0) return undefined;
    const provider = raw.slice(0, slash).trim();
    return provider ? `provider:${provider}` : undefined;
  }
  return undefined;
}

const KIMI_TOML_CACHE_MAX = 16;
const kimiConfigTomlCache = new Map<string, { mtimeMs: number; ctimeMs: number; size: number; ino: number; raw: string }>();

function readKimiConfigTomlCached(kimiHome: string): string | null {
  const configPath = path.join(kimiHome, "config.toml");
  try {
    const stat = statSync(configPath);
    if (!stat.isFile()) return null;
    const cached = kimiConfigTomlCache.get(configPath);
    if (
      cached
      && cached.mtimeMs === stat.mtimeMs
      && cached.ctimeMs === stat.ctimeMs
      && cached.size === stat.size
      && cached.ino === stat.ino
    ) {
      return cached.raw;
    }
    const raw = readFileSync(configPath, "utf8");
    if (kimiConfigTomlCache.size >= KIMI_TOML_CACHE_MAX) {
      const oldest = kimiConfigTomlCache.keys().next().value;
      if (oldest !== undefined) kimiConfigTomlCache.delete(oldest);
    }
    kimiConfigTomlCache.set(configPath, {
      mtimeMs: stat.mtimeMs,
      ctimeMs: stat.ctimeMs,
      size: stat.size,
      ino: stat.ino,
      raw,
    });
    return raw;
  } catch {
    kimiConfigTomlCache.delete(configPath);
    return null;
  }
}

function unescapeTomlBasicString(value: string): string {
  return value.replace(/\\(["\\])/gu, "$1");
}

/**
 * #proj-runtime:#95: resolve a Kimi Code model's `[providers."<name>"]` quota
 * pool from `<kimiHome>/config.toml`.
 *
 * Multiple `[models."<id>"]` entries pointing to the same `provider` (e.g.
 * `managed:kimi-code`) share one pool; entries pointing to distinct providers
 * or accounts (e.g. `kimi-code-ccs-928addb1` vs `managed:kimi-code`) get
 * separate pools so one account hitting quota does not hold agents on another.
 */
export function resolveKimiModelProviderFromToml(
  model: string | null | undefined,
  configToml: string,
): string | undefined {
  let targetModel = (model ?? "").trim();
  if (!targetModel || targetModel.toLowerCase() === "default") {
    const beforeSections = configToml.split(/^\s*\[/m, 1)[0] ?? "";
    const defaultMatch = beforeSections.match(/^\s*default_model\s*=\s*(?:"((?:[^"\\]|\\.)*)"|'([^']*)')/m);
    const rawDefault = defaultMatch?.[1] !== undefined
      ? unescapeTomlBasicString(defaultMatch[1])
      : (defaultMatch?.[2] ?? "");
    targetModel = rawDefault.trim();
  }
  if (!targetModel) return undefined;
  const targetLower = targetModel.toLowerCase();

  // Matches `[models."id"]`, `[models.'id']`, `[models.id]`, tolerating TOML
  // whitespace around brackets/dots and trailing `# comments`.
  const sectionRe = /^\s*\[\s*models\s*\.\s*(?:"((?:[^"\\]|\\.)*)"|'([^']*)'|([^\]\s#]+))\s*\]\s*(?:#[^\r\n]*)?$/gm;
  let match: RegExpExecArray | null;
  let ciFallback: string | undefined;
  while ((match = sectionRe.exec(configToml)) !== null) {
    const id = (
      match[1] !== undefined
        ? unescapeTomlBasicString(match[1])
        : (match[2] ?? match[3] ?? "")
    ).trim();
    if (!id) continue;
    const exact = id === targetModel;
    const ci = !exact && id.toLowerCase() === targetLower;
    if (!exact && !ci) continue;

    const sectionStart = match.index + match[0].length;
    const nextSection = configToml.slice(sectionStart).search(/^\s*\[/m);
    const body = nextSection === -1 ? configToml.slice(sectionStart) : configToml.slice(sectionStart, sectionStart + nextSection);
    const providerMatch = body.match(/^\s*provider\s*=\s*(?:"((?:[^"\\]|\\.)*)"|'([^']*)')/m);
    const rawProvider = providerMatch?.[1] !== undefined
      ? unescapeTomlBasicString(providerMatch[1])
      : (providerMatch?.[2] ?? "");
    const provider = rawProvider.trim().toLowerCase();
    if (!provider) continue;
    if (exact) return `provider:${provider}`;
    if (ciFallback === undefined) ciFallback = `provider:${provider}`;
  }
  return ciFallback;
}

/**
 * #proj-runtime:#95: whether a Kimi quota pool belongs to the default managed
 * Kimi Code OAuth account whose quota `KimiAuthFacade.getManagedUsage()` /
 * OAR's Kimi account-usage reader inspects. Non-managed / custom provider
 * pools (e.g. `provider:kimi-code-ccs-928addb1`) must not borrow the managed
 * account's reset window. Note: when `config.toml` is absent, `undefined` and
 * prefix-derived `provider:kimi-code` stay eligible as the standard managed path.
 */
export function isKimiManagedQuotaPool(pool: string | undefined): boolean {
  return !pool || pool === "provider:managed:kimi-code" || pool === "provider:kimi-code";
}

/** Env vars that bypass the provider's on-disk OAuth sign-in (so on-disk OAuth usage does not belong to this agent). */
const NON_OAUTH_ACCOUNT_USAGE_ENV: Readonly<Record<RuntimeAccountUsageProvider, readonly string[]>> = {
  claude: [...RUNTIME_ACCOUNT_USAGE_DIRECT_CREDENTIAL_ENV.claude, "ANTHROPIC_API_KEY"],
  codex: [...RUNTIME_ACCOUNT_USAGE_DIRECT_CREDENTIAL_ENV.codex],
  grok: ["XAI_API_KEY"],
  antigravity: [],
  kimi: ["KIMI_API_KEY", "KIMI_MODEL_NAME", "KIMI_MODEL_API_KEY", "KIMI_CODE_BASE_URL", "KIMI_CODE_OAUTH_HOST", "KIMI_OAUTH_HOST"],
};

/**
 * #proj-runtime:#95: whether reading on-disk OAuth account usage for `provider`
 * reflects `config`'s actual quota bucket. Custom providers, API-key overrides,
 * Kimi OAuth-host overrides, and non-managed Kimi pools return `false` so they
 * never borrow the host's OAuth reset window; own-folder overrides (e.g.
 * `KIMI_CODE_HOME`, `GROK_HOME`, `CODEX_HOME`) remain eligible.
 */
export function isAccountUsageQuotaLookupEligible(
  provider: RuntimeAccountUsageProvider,
  config: RuntimeConfigHydrationInput,
  pool: string | undefined,
): boolean {
  const hydrated = hydrateRuntimeConfig(config);
  if (hydrated.provider && hydrated.provider.kind !== "default") return false;
  const agentEnv = runtimeConfigToLaunchFields(hydrated).envVars ?? {};
  for (const name of NON_OAUTH_ACCOUNT_USAGE_ENV[provider]) {
    const value = agentEnv[name];
    if (typeof value === "string" && value.trim().length > 0) return false;
  }
  if (provider === "kimi" && !isKimiManagedQuotaPool(pool)) return false;
  // #proj-runtime:#152: a Claude agent running a slash-prefixed gateway model
  // (`provider:zcode`, etc.) is not metered by official Claude OAuth `/usage`.
  if (provider === "claude" && pool?.startsWith("provider:")) return false;
  return true;
}

export function providerLimitPoolForConfig(
  config: RuntimeConfigHydrationInput,
  options?: {
    readKimiConfigToml?: (kimiHome: string) => string | null;
    baseEnv?: Record<string, string | undefined>;
    /** #107: the agent, for a Claude agent of unknown model (its own pool). */
    agentId?: string;
  },
): string | undefined {
  const rt = (config.runtime || "claude").trim().toLowerCase();
  if (rt === "kimi-sdk" || rt === "kimi") {
    const launchFields = runtimeConfigToLaunchFields(hydrateRuntimeConfig(config));
    const env = { ...(options?.baseEnv ?? ambientProcessEnv()), ...(launchFields.envVars ?? {}) };
    // Match `kimi-sdk` driver (`resolveKimiHome(env)`); legacy CLI `kimi` also honors `env.HOME` when `KIMI_CODE_HOME` is unset.
    const kimiHome = rt === "kimi" && !env[KIMI_CODE_HOME_ENV] && env.HOME?.trim()
      ? path.join(env.HOME.trim(), ".kimi-code")
      : resolveKimiHome(env);
    const toml = (options?.readKimiConfigToml ?? readKimiConfigTomlCached)(kimiHome);
    if (toml) {
      const fromConfig = resolveKimiModelProviderFromToml(launchFields.model ?? config.model, toml);
      if (fromConfig) return fromConfig;
    }
    return providerLimitPoolForModel(config.runtime, launchFields.model ?? config.model);
  }
  // #proj-runtime:#102: the model the Claude agent runs (its preset or custom model, if any).
  if (rt === "claude") return providerLimitPoolForModel(config.runtime, claudeAgentModel(config), options?.agentId);
  return providerLimitPoolForModel(config.runtime, config.model);
}

/** #107: the pool an agent reads its provider limits in (`providerLimitPoolForConfig` with its id). */
export function providerLimitPoolForAgent(agentId: string, config: RuntimeConfigHydrationInput): string | undefined {
  return providerLimitPoolForConfig(config, { agentId });
}

/**
 * The pool a provider limit hit by `agentId` on `config` is recorded in. As
 * `providerLimitPoolForAgent`, except Claude (#proj-runtime:#102): its quota
 * is the sign-in's, so a hit is recorded for the whole credential unless the
 * refusal named the per-model window the agent's model draws on
 * (`limit.modelWindow`, claudeQuotaHitModelWindow): then only that model's
 * agents wait for it. An agent of unknown model (#107) records a named window
 * in its own pool: only it waits (`providerLimitEvidencePool` adds the
 * window's pool).
 */
export function providerLimitRecordPool(
  agentId: string,
  config: RuntimeConfigHydrationInput,
  limit: { modelWindow?: string } | undefined,
): string | undefined {
  const pool = providerLimitPoolForAgent(agentId, config);
  if ((config.runtime || "claude").trim().toLowerCase() !== "claude") return pool;
  if (pool?.startsWith("provider:")) return pool;
  if (!limit?.modelWindow) return undefined;
  const named = claudeModelQuotaPool(limit.modelWindow);
  if (pool === named) return named;
  return pool === claudeUnknownModelPool(agentId) ? pool : undefined;
}

/**
 * #107: a Claude agent of unknown model hit a per-model window the refusal
 * itself named (its `rateLimitType` `seven_day_<x>` or Claude's own text,
 * `claudeQuotaHitModelWindow`; never a window inferred from a usage read):
 * that is evidence the window is used up, so it is also recorded in the
 * window's pool and that model's agents wait. Undefined otherwise.
 */
export function providerLimitEvidencePool(
  agentId: string,
  config: RuntimeConfigHydrationInput,
  limit: { modelWindow?: string } | undefined,
): string | undefined {
  if ((config.runtime || "claude").trim().toLowerCase() !== "claude" || !limit?.modelWindow) return undefined;
  return providerLimitRecordPool(agentId, config, limit) === claudeUnknownModelPool(agentId) ? claudeModelQuotaPool(limit.modelWindow) : undefined;
}

/**
 * #proj-runtime:#106: the `deliveryHold` both hosts state for a provider
 * limit record: its kind, wait, and, when known, the model whose own window
 * is used up, the limiting window and the reported reset. Never error text.
 */
export function providerLimitDeliveryHold(
  record: Pick<ProviderLimitBackoffRecord, "providerLimitKind" | "untilMs" | "recordedAtMs" | "modelWindow" | "rateLimitType" | "resetsAt">,
): Extract<DeliveryHoldActivityDiagnostic, { reason: "provider_limit" }> {
  const resetsAtMs = record.resetsAt ? Date.parse(record.resetsAt) : Number.NaN;
  return {
    reason: "provider_limit",
    detail: record.providerLimitKind,
    untilMs: record.untilMs,
    since: record.recordedAtMs,
    ...(record.modelWindow ? { model: record.modelWindow } : {}),
    ...(record.rateLimitType ? { window: record.rateLimitType } : {}),
    ...(Number.isFinite(resetsAtMs) && resetsAtMs >= 0 ? { resetsAtMs } : {}),
  };
}

/**
 * #proj-runtime:#106: the `releaseCause` of a stated hold the ledger ended.
 * A person's stop is no evidence the limit is over; every other ledger
 * release is (model output, a sign-in change, a usage read with room, a
 * redeemed reset, a passed sign-in trial, a model change).
 */
export function ledgerReleaseCause(cause: ProviderLimitReleaseCause | CredentialInvalidReleaseCause): AgentDeliveryHoldReleaseCause {
  if (cause === "explicit_stop") return "stopped";
  // #107: the record ran out, no evidence the credential works.
  if (cause === "expired") return "wait_ended";
  return "ledger";
}

/** Whether a provider limit record holds an agent running in `pool`. */
export function providerLimitAppliesToPool(record: Pick<ProviderLimitBackoffRecord, "pool">, pool: string | undefined): boolean {
  return !record.pool || record.pool === pool;
}

/**
 * #proj-runtime:#152: whether real model output from `input.agentId` (in
 * `input.pool`, from a turn started at `input.turnStartedAtMs`) proves `record`
 * has cleared and may release it.
 *
 * - `quota_exhausted`: output from any agent sharing the pool on a turn started
 *   at or after `record.recordedAtMs` proves the quota window is open again.
 * - `transient_rate_limit` on a shared credential: short 429 RPM/TPM throttles
 *   are bursty; another agent succeeding intermittently must NOT wipe the
 *   throttled agent's exponential backoff back to attempt 1 and stampede it.
 *   Only the agent that hit the throttle itself (or expiry/stop/login change)
 *   clears its shared `transient_rate_limit` record.
 */
export function providerLimitModelOutputReleasesRecord(
  record: Pick<ProviderLimitBackoffRecord, "pool" | "recordedAtMs" | "providerLimitKind" | "sourceAgentId">,
  input: {
    agentId: string;
    pool: string | undefined;
    turnStartedAtMs: number;
    keyKind: "shared" | "agent" | "worker";
  },
): boolean {
  if (!providerLimitAppliesToPool(record, input.pool)) return false;
  if (input.turnStartedAtMs < record.recordedAtMs) return false;
  if (input.keyKind === "shared" && record.providerLimitKind === "transient_rate_limit") {
    return record.sourceAgentId === input.agentId;
  }
  return true;
}

/**
 * How long a provider limit whose wait is over is remembered for its attempts:
 * the longest single wait without a reported reset, so the store stays
 * bounded and a limit quiet for that long starts fresh.
 */
export const PROVIDER_LIMIT_ATTEMPT_MEMORY_MS = 60 * 60_000;

export interface ProviderLimitBackoffRecord {
  attempts: number;
  reason: string;
  untilMs: number;
  providerLimitKind: "quota_exhausted" | "transient_rate_limit";
  resetsAt?: string;
  /** #proj-runtime:#66: the limiting window the runtime named (e.g. `seven_day`), for the held status. */
  rateLimitType?: ProviderQuotaRateLimitType;
  /**
   * #proj-runtime:#102: the Claude per-model (weekly) window that is used up
   * ("Fable"), when the limit is that model's alone (recorded in its `pool`),
   * for the held status.
   */
  modelWindow?: string;
  /**
   * #proj-runtime:#66: the account the limit was hit on, when read. A sign-in
   * to another account on this Computer ends the wait (Tenny's condition for
   * waiting until a reported reset). In memory only, never traced.
   */
  account?: CredentialAccount;
  /**
   * #proj-runtime:#88: quota pool within a multi-provider / multi-pool
   * credential (e.g. `claude` vs `gemini` on Antigravity, or
   * `provider:anthropic` vs `provider:openai` on Pi/OpenCode/DSH).
   * Absent means the limit covers the whole credential.
   */
  pool?: string;
  /**
   * When the limit was recorded. Model output clears a shared credential's
   * limit only from a turn that started at or after this: output streamed by
   * a turn already running when another agent hit the limit is no proof the
   * account has quota again.
   */
  recordedAtMs: number;
  /** The agent that recorded this limit (used to keep peer `model_output` from resetting another agent's `transient_rate_limit`). */
  sourceAgentId?: string;
}

/** The host (and agent) a ledger change came from; `"daemon"` reaches both hosts. */
export interface ProviderLimitChangeSource {
  host: "legacy" | "oar" | "daemon";
  agentId?: string;
}

export type ProviderLimitChange =
  | { kind: "recorded"; key: ProviderLimitCredentialKey; record: ProviderLimitBackoffRecord; source: ProviderLimitChangeSource }
  | { kind: "shortened"; key: ProviderLimitCredentialKey; record: ProviderLimitBackoffRecord; previousUntilMs: number; source: ProviderLimitChangeSource }
  | { kind: "released"; key: ProviderLimitCredentialKey; record: ProviderLimitBackoffRecord; cause: ProviderLimitReleaseCause; source: ProviderLimitChangeSource }
  | {
    kind: "invalid_recorded";
    key: ProviderLimitCredentialKey;
    record: CredentialInvalidRecord;
    source: ProviderLimitChangeSource;
    /**
     * Reconciler step 15: the config of the agent the runtime rejected, when
     * the host knows it: where its credential lives (credentialDiskWatch.ts).
     * In memory only, never traced or sent.
     */
    recorderConfig?: AgentConfig;
  }
  | {
    kind: "invalid_released";
    key: ProviderLimitCredentialKey;
    record: CredentialInvalidRecord;
    cause: CredentialInvalidReleaseCause;
    source: ProviderLimitChangeSource;
    /** The agents that showed the record (its own error or the held notice), one entry per agent and reason. */
    shown: readonly CredentialInvalidShown[];
    /** See `releaseInvalid`'s `evidenceAtMs`. */
    evidenceAtMs?: number;
  };

export type ProviderLimitListener = (change: ProviderLimitChange) => void;

export interface SharedCredentialsChangedEvent {
  key: ProviderLimitCredentialKey;
  runtime: RuntimeAuthRuntime;
  reason: "login" | "connect_provider";
}

export type SharedCredentialsChangedListener = (event: SharedCredentialsChangedEvent) => void;

/** `entries` added to `current`, one per agent and reason; an agent's own error wins over a notice. */
function mergeShown(current: readonly CredentialInvalidShown[], entries: readonly CredentialInvalidShown[]): CredentialInvalidShown[] {
  const byAgentReason = new Map<string, CredentialInvalidShown>();
  for (const entry of [...current, ...entries]) {
    const id = `${entry.agentId}\u0000${entry.reason}`;
    const previous = byAgentReason.get(id);
    byAgentReason.set(id, previous?.shownAs === "own_error" ? { ...entry, shownAs: "own_error" } : entry);
  }
  return [...byAgentReason.values()];
}

export class ProviderLimitLedger {
  /** Per credential key, limits indexed by quota pool (`""` for whole-credential limits). */
  private readonly records = new Map<ProviderLimitCredentialKey, Map<string, ProviderLimitBackoffRecord>>();
  /**
   * Invalid credentials: per key, at most one record for the whole credential
   * (`user_reauth` or `billing`; the latest wins) and one `user_model_access`
   * record per model. Each lasts until it is released or, at the latest,
   * CREDENTIAL_INVALID_HOLD_MAX_MS after its `recordedAtMs` (#107, `expireInvalid`).
   */
  private readonly invalid = new Map<ProviderLimitCredentialKey, CredentialInvalidRecord[]>();
  /** Per stored invalid record (by identity): the agents that showed it (`CredentialInvalidShown`). */
  private readonly shown = new Map<CredentialInvalidRecord, CredentialInvalidShown[]>();
  private readonly listeners = new Set<ProviderLimitListener>();
  private readonly credentialsChangedListeners = new Set<SharedCredentialsChangedListener>();
  private readonly now: () => number;
  private readonly invalidHoldMaxMs: number;
  private expiryTimer: ReturnType<typeof setTimeout> | null = null;
  private expiryAtMs: number | null = null;

  /** `now` and `invalidHoldMaxMs` are for tests. */
  constructor(options: { now?: () => number; invalidHoldMaxMs?: number } = {}) {
    this.now = options.now ?? Date.now;
    this.invalidHoldMaxMs = options.invalidHoldMaxMs ?? CREDENTIAL_INVALID_HOLD_MAX_MS;
  }

  /** #107: when `record` stops holding (released `expired`). */
  invalidExpiresAtMs(record: Pick<CredentialInvalidRecord, "recordedAtMs">): number {
    return record.recordedAtMs + this.invalidHoldMaxMs;
  }

  /**
   * #107: every invalid record past its end is released `expired`, announced
   * to both hosts like any release (no evidence: the hosts state `wait_ended`).
   * Runs from its own timer; returns the records released.
   */
  expireInvalid(nowMs = this.now()): CredentialInvalidRecord[] {
    const expired: CredentialInvalidRecord[] = [];
    for (const key of [...this.invalid.keys()]) {
      expired.push(...this.releaseInvalid(key, "expired", { host: "daemon" }, (record) => this.invalidExpiresAtMs(record) <= nowMs));
    }
    this.armExpiry();
    return expired;
  }

  /** Shutdown: the expiry timer stops (records stay). */
  close(): void {
    if (this.expiryTimer) clearTimeout(this.expiryTimer);
    this.expiryTimer = null;
    this.expiryAtMs = null;
  }

  /** One timer, at the earliest end of a stored invalid record. */
  private armExpiry(): void {
    let earliest: number | null = null;
    for (const records of this.invalid.values()) {
      for (const record of records) {
        const at = this.invalidExpiresAtMs(record);
        if (earliest === null || at < earliest) earliest = at;
      }
    }
    if (earliest === this.expiryAtMs) return;
    if (this.expiryTimer) clearTimeout(this.expiryTimer);
    this.expiryTimer = null;
    this.expiryAtMs = earliest;
    if (earliest === null) return;
    const timer = setTimeout(() => {
      if (this.expiryTimer !== timer) return;
      this.expiryTimer = null;
      this.expiryAtMs = null;
      // A timer may fire a millisecond early: what is not due yet re-arms.
      this.expireInvalid();
    }, Math.max(0, earliest - this.now()));
    timer.unref?.();
    this.expiryTimer = timer;
  }

  private prune(key: ProviderLimitCredentialKey, nowMs: number): Map<string, ProviderLimitBackoffRecord> | undefined {
    const buckets = this.records.get(key);
    if (!buckets) return undefined;
    for (const [bucket, record] of buckets) {
      if (record.untilMs + PROVIDER_LIMIT_ATTEMPT_MEMORY_MS <= nowMs) {
        buckets.delete(bucket);
      }
    }
    if (buckets.size === 0) {
      this.records.delete(key);
      return undefined;
    }
    return buckets;
  }

  /**
   * The credential's provider limit applying to `pool` (whole-credential limit,
   * or the pool's own limit; when both exist, the active one with the later
   * end wins). It holds deliveries only while `untilMs > nowMs`; after that it
   * is kept, elapsed, for PROVIDER_LIMIT_ATTEMPT_MEMORY_MS so the next wait
   * restores its attempts and the next hit keeps growing the wait (task #379).
   * Records past that window are removed by this read.
   */
  get(key: ProviderLimitCredentialKey, nowMs: number, pool?: string): ProviderLimitBackoffRecord | undefined {
    const buckets = this.prune(key, nowMs);
    if (!buckets) return undefined;
    const whole = buckets.get("");
    const scoped = pool ? buckets.get(pool) : undefined;
    if (!whole) return scoped;
    if (!scoped) return whole;
    const wholeActive = whole.untilMs > nowMs;
    const scopedActive = scoped.untilMs > nowMs;
    if (wholeActive !== scopedActive) return scopedActive ? scoped : whole;
    return whole.untilMs > scoped.untilMs ? whole : scoped;
  }

  /** All non-expired provider limits on `key` across every quota pool. */
  getAll(key: ProviderLimitCredentialKey, nowMs: number): ProviderLimitBackoffRecord[] {
    const buckets = this.prune(key, nowMs);
    return buckets ? [...buckets.values()] : [];
  }

  /** Whether any limit is stored (elapsed ones included). */
  hasAny(): boolean {
    return this.records.size > 0;
  }

  /** Whether a limit is stored for `key` (or for `pool` on `key`), without the pruning read. */
  has(key: ProviderLimitCredentialKey, pool?: string): boolean {
    const buckets = this.records.get(key);
    if (!buckets) return false;
    return pool !== undefined ? buckets.has(pool) : buckets.size > 0;
  }

  /** Store a limit as is, announcing nothing. */
  set(key: ProviderLimitCredentialKey, record: ProviderLimitBackoffRecord): void {
    let buckets = this.records.get(key);
    if (!buckets) {
      buckets = new Map();
      this.records.set(key, buckets);
    }
    buckets.set(record.pool ?? "", record);
  }

  /** Forget a limit (for `pool` or all pools on `key`), announcing nothing (an own credential's limit cleared by its only agent). */
  delete(key: ProviderLimitCredentialKey, pool?: string): boolean {
    if (pool === undefined) return this.records.delete(key);
    const buckets = this.records.get(key);
    if (!buckets) return false;
    const deleted = buckets.delete(pool);
    if (buckets.size === 0) this.records.delete(key);
    return deleted;
  }

  /**
   * A host recorded a limit on `key` (and `record.pool`, if scoped): stored,
   * and announced to both hosts. A shorter limit never cuts a longer one still
   * running on the same `(key, pool)` bucket (a transient throttle hit while
   * the account's quota waits for its reset): the later end stays, with its
   * kind, reset and reason; the attempts are the larger of both, and
   * `recordedAtMs` is the new hit's (only a turn started after it proves the
   * account serves again). Returns the limit now stored, which is what is
   * announced.
   */
  record(key: ProviderLimitCredentialKey, record: ProviderLimitBackoffRecord, source: ProviderLimitChangeSource): ProviderLimitBackoffRecord {
    const bucket = record.pool ?? "";
    let buckets = this.records.get(key);
    if (!buckets) {
      buckets = new Map();
      this.records.set(key, buckets);
    }
    const current = buckets.get(bucket);
    const sourceAgentId = record.sourceAgentId ?? source.agentId;
    let stored: ProviderLimitBackoffRecord = sourceAgentId ? { ...record, sourceAgentId } : record;
    if (current) {
      const attempts = Math.max(current.attempts, record.attempts);
      const keepsCurrentEnd = current.untilMs > record.recordedAtMs && current.untilMs > record.untilMs;
      const keptSourceAgentId = keepsCurrentEnd ? (current.sourceAgentId ?? sourceAgentId) : sourceAgentId;
      stored = keepsCurrentEnd
        ? {
          attempts,
          reason: current.reason,
          untilMs: current.untilMs,
          providerLimitKind: current.providerLimitKind,
          ...(current.resetsAt ? { resetsAt: current.resetsAt } : {}),
          ...(current.rateLimitType ? { rateLimitType: current.rateLimitType } : {}),
          ...(current.modelWindow ? { modelWindow: current.modelWindow } : {}),
          ...(current.account ?? record.account ? { account: current.account ?? record.account } : {}),
          ...(current.pool ? { pool: current.pool } : {}),
          recordedAtMs: record.recordedAtMs,
          ...(keptSourceAgentId ? { sourceAgentId: keptSourceAgentId } : {}),
        }
        : { ...stored, attempts };
    }
    buckets.set(bucket, stored);
    this.announce({ kind: "recorded", key, record: stored, source });
    return stored;
  }

  /**
   * #proj-runtime:#98: shorten active `quota_exhausted` holds on `key` matching
   * `only` when a fresh account-usage check reports an earlier reset deadline.
   * Never lengthens an existing hold, never touches non-quota limits, never
   * shortens records recorded after `maxRecordedAtMs`, and requires at least
   * `minShortenMs` reduction to avoid jitter churn.
   */
  shortenMatchingQuotaResets(
    key: ProviderLimitCredentialKey,
    update: { untilMs: number; resetsAt: string; nowMs: number; maxRecordedAtMs?: number; minShortenMs?: number },
    source: ProviderLimitChangeSource,
    only: (record: ProviderLimitBackoffRecord) => boolean = () => true,
  ): Array<{ record: ProviderLimitBackoffRecord; previousUntilMs: number }> {
    const buckets = this.prune(key, update.nowMs);
    if (!buckets || update.untilMs <= update.nowMs) return [];
    const minShortenMs = update.minShortenMs ?? 0;
    const shortened: Array<{ record: ProviderLimitBackoffRecord; previousUntilMs: number }> = [];
    for (const [bucket, current] of [...buckets]) {
      if (current.providerLimitKind !== "quota_exhausted") continue;
      if (update.maxRecordedAtMs !== undefined && current.recordedAtMs > update.maxRecordedAtMs) continue;
      if (!only(current)) continue;
      if (update.untilMs >= current.untilMs - minShortenMs) continue;
      const previousUntilMs = current.untilMs;
      const updated: ProviderLimitBackoffRecord = {
        ...current,
        untilMs: update.untilMs,
        resetsAt: update.resetsAt,
      };
      buckets.set(bucket, updated);
      shortened.push({ record: updated, previousUntilMs });
    }
    for (const entry of shortened) {
      this.announce({ kind: "shortened", key, record: entry.record, previousUntilMs: entry.previousUntilMs, source });
    }
    return shortened;
  }

  /**
   * End the limit on `(key, pool ?? "")` early (`cause`): deleted, and
   * announced to both hosts with the record it ended. Returns that record, or
   * undefined when none was stored (nothing is announced then).
   */
  release(key: ProviderLimitCredentialKey, cause: ProviderLimitReleaseCause, source: ProviderLimitChangeSource, pool?: string): ProviderLimitBackoffRecord | undefined {
    const buckets = this.records.get(key);
    const bucket = pool ?? "";
    const record = buckets?.get(bucket);
    if (!buckets || !record) return undefined;
    buckets.delete(bucket);
    if (buckets.size === 0) this.records.delete(key);
    this.announce({ kind: "released", key, record, cause, source });
    return record;
  }

  /**
   * End every limit on `key` matching `only` early (`cause`): deleted and
   * announced to both hosts. Defaults to releasing every pool on `key` (e.g.,
   * a web login or credential change on a shared sign-in). When `nowMs` is
   * provided, expired records past `PROVIDER_LIMIT_ATTEMPT_MEMORY_MS` are
   * pruned first so they never emit spurious releases.
   */
  releaseMatching(
    key: ProviderLimitCredentialKey,
    cause: ProviderLimitReleaseCause,
    source: ProviderLimitChangeSource,
    only: (record: ProviderLimitBackoffRecord) => boolean = () => true,
    nowMs?: number,
  ): ProviderLimitBackoffRecord[] {
    const buckets = nowMs !== undefined ? this.prune(key, nowMs) : this.records.get(key);
    if (!buckets) return [];
    const released: ProviderLimitBackoffRecord[] = [];
    for (const [bucket, record] of [...buckets]) {
      if (!only(record)) continue;
      buckets.delete(bucket);
      released.push(record);
    }
    if (buckets.size === 0) this.records.delete(key);
    for (const record of released) {
      this.announce({ kind: "released", key, record, cause, source });
    }
    return released;
  }

  /**
   * The invalid record that holds an agent of `model` on `key`: one for the
   * whole credential first, else the `user_model_access` one for that model.
   */
  invalidFor(key: ProviderLimitCredentialKey, model: string | null | undefined): CredentialInvalidRecord | undefined {
    const records = this.invalid.get(key);
    if (!records) return undefined;
    return records.find((record) => record.invalidReason !== "user_model_access")
      ?? records.find((record) => credentialInvalidAppliesToModel(record, model));
  }

  /** Whether any credential is invalid. */
  hasAnyInvalid(): boolean {
    return this.invalid.size > 0;
  }

  /**
   * Worker v1 step 2: the keys of the agent's Workers on other runtimes that
   * hold anything (`agent:<id>:worker:<runtime>`, workerProviderLimitCredentialKey).
   */
  workerKeysOf(agentId: string): ProviderLimitCredentialKey[] {
    const prefix = `agent:${agentId}:worker:`;
    return [...new Set([...this.records.keys(), ...this.invalid.keys()])].filter((key) => key.startsWith(prefix));
  }

  /** The credentials that have an invalid record. */
  invalidKeys(): ProviderLimitCredentialKey[] {
    return [...this.invalid.keys()];
  }

  /** Whether the credential `key` has any invalid record. */
  hasInvalid(key: ProviderLimitCredentialKey): boolean {
    return this.invalid.has(key);
  }

  /**
   * A host saw the credential `key` rejected: stored (replacing the record it
   * supersedes: the credential's own, or the same model's) and announced to
   * both hosts. Returns the stored record. `recorderConfig`: the rejected
   * agent's config, announced with the change (where its credential lives).
   */
  recordInvalid(
    key: ProviderLimitCredentialKey,
    record: CredentialInvalidRecord,
    source: { host: "legacy" | "oar"; agentId?: string },
    recorderConfig?: AgentConfig,
  ): CredentialInvalidRecord {
    const credentialFingerprint = providerLimitCredentialKeyKind(key) === "agent"
      ? (record.credentialFingerprint ?? (recorderConfig ? agentCredentialFingerprint(recorderConfig) : undefined))
      : undefined;
    const stored: CredentialInvalidRecord = record.invalidReason === "user_model_access"
      ? {
        invalidReason: "user_model_access",
        model: invalidModelKey(record.model),
        recordedAtMs: record.recordedAtMs,
        ...(record.code ? { code: record.code } : {}),
        ...(credentialFingerprint ? { credentialFingerprint } : {}),
      }
      : {
        invalidReason: record.invalidReason,
        recordedAtMs: record.recordedAtMs,
        ...(record.code ? { code: record.code } : {}),
        ...(credentialFingerprint ? { credentialFingerprint } : {}),
      };
    const current = this.invalid.get(key) ?? [];
    const kept = current.filter((each) => stored.invalidReason === "user_model_access"
      ? !(each.invalidReason === "user_model_access" && invalidModelKey(each.model) === stored.model)
      : each.invalidReason === "user_model_access");
    this.invalid.set(key, [...kept, stored]);
    // Who showed a superseded record still shows it (and the server may still
    // block them for it): they are told when the record replacing it ends.
    const carried = current.filter((each) => !kept.includes(each)).flatMap((each) => {
      const entries = this.shown.get(each) ?? [];
      this.shown.delete(each);
      return entries;
    });
    this.shown.set(stored, mergeShown(carried, source.agentId
      ? [{ agentId: source.agentId, host: source.host, reason: stored.invalidReason, shownAs: "own_error" }]
      : []));
    this.armExpiry();
    this.announce({ kind: "invalid_recorded", key, record: stored, source, ...(recorderConfig ? { recorderConfig } : {}) });
    return stored;
  }

  /**
   * Reconciler step 4b: an agent now shows the held notice for `record` (the
   * record `invalidFor` returned): it is told when the record is released.
   */
  noteInvalidShown(key: ProviderLimitCredentialKey, record: CredentialInvalidRecord, shown: CredentialInvalidShown): void {
    const stored = this.invalid.get(key)?.find((each) => each === record)
      ?? this.invalid.get(key)?.find((each) => credentialInvalidNoticeKey(each) === credentialInvalidNoticeKey(record));
    if (!stored) return;
    this.shown.set(stored, mergeShown(this.shown.get(stored) ?? [], [shown]));
  }

  /**
   * The credential `key` counts as valid again (`cause`): its records are
   * deleted and each is announced to both hosts. `only` narrows the release
   * to the records it accepts (model output proves only the credential and
   * the model it came from; a model change ends only that model's record).
   * Returns the records released. `evidenceAtMs` (#proj-raft-computer:#69):
   * when the evidence behind the release was produced, if not now: for model
   * output, the start of the turn that produced it. RuntimeReadinessStore
   * keeps it as the end's time, so another runner's finding recorded after
   * that turn started is not taken as ended.
   */
  releaseInvalid(
    key: ProviderLimitCredentialKey,
    cause: CredentialInvalidReleaseCause,
    source: ProviderLimitChangeSource,
    only: (record: CredentialInvalidRecord) => boolean = () => true,
    evidenceAtMs?: number,
  ): CredentialInvalidRecord[] {
    const records = this.invalid.get(key);
    if (!records) return [];
    const released = records.filter(only);
    if (released.length === 0) return [];
    const kept = records.filter((record) => !released.includes(record));
    if (kept.length > 0) this.invalid.set(key, kept);
    else this.invalid.delete(key);
    this.armExpiry();
    for (const record of released) {
      const shown = this.shown.get(record) ?? [];
      this.shown.delete(record);
      this.announce({ kind: "invalid_released", key, record, cause, source, shown, ...(evidenceAtMs !== undefined ? { evidenceAtMs } : {}) });
    }
    return released;
  }

  subscribe(listener: ProviderLimitListener): () => void {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  }

  /** #triage:#699: fires after a web login / provider connect on a shared runtime credential, even if no ledger hold existed. */
  subscribeCredentialsChanged(listener: SharedCredentialsChangedListener): () => void {
    this.credentialsChangedListeners.add(listener);
    return () => { this.credentialsChangedListeners.delete(listener); };
  }

  notifyCredentialsChanged(event: SharedCredentialsChangedEvent): void {
    for (const listener of [...this.credentialsChangedListeners]) {
      try {
        listener(event);
      } catch (error) {
        logger.error(`[Daemon] shared credentials changed listener failed`, error);
      }
    }
  }

  private announce(change: ProviderLimitChange): void {
    for (const listener of [...this.listeners]) {
      try {
        listener(change);
      } catch (error) {
        // One host failing to apply a change never keeps it from the other.
        logger.error(`[Daemon] provider limit ${change.kind} listener failed`, error);
      }
    }
  }
}
