// Worker v1: the pure launch-config helpers of a Worker (moved verbatim from
// workerHost.ts): the model, effort and mode a start chose and the parent's
// env pins over them (`workerChoicePin`), the launch config of a Worker on
// its parent's runtime (`workerLaunchConfig`) or another one
// (`workerCrossRuntimeLaunchConfig`), and the end item, hand-back, waiting
// and token helpers the host uses. Nothing here reads or changes WorkerHost
// state.

import type { FailedTurn } from "@botiverse/oar";
import {
  CODEX_PRIMARY_FAST_SERVICE_TIER,
  extractRaftMentionHandles,
  hydrateRuntimeConfig,
  runtimeConfigToLaunchFields,
  runtimeModelSupportsFastMode,
  type AgentConfig,
  type AgentMessage,
  type RuntimeConfig,
  type RuntimeModeConfig,
  type RuntimeModelInfo,
  type WorkerEndItemReason,
  type WorkerEventTokens,
  type WorkerHandBackRead,
} from "@botiverse/raft-shared";
import { formatAgentMessageVisibleTarget } from "../agentVisibleDeliveryLedger";
import type { WorkerEndReason } from "./workerHost";

/** Claude Code's model aliases whose target an env var routes (`ANTHROPIC_DEFAULT_<ALIAS>_MODEL`); a `[1m]` tag names the same alias. */
const CLAUDE_ROUTED_ALIASES = new Set(["opus", "sonnet", "haiku", "fable"]);

/**
 * The env var of the parent's own (as its launch materializes them) that
 * would win over a chosen model or effort, with the option it overrides; null:
 * none. Per runtime, from what the launch passes and what overrides it:
 * - claude: `ANTHROPIC_DEFAULT_<ALIAS>_MODEL` (and `ANTHROPIC_DEFAULT_MODEL`)
 *   decide what an alias (`--model sonnet`) runs; a full model id is not
 *   routed. `CLAUDE_CODE_EFFORT_LEVEL` wins over the `--effort` flag (OAR
 *   refuses the open on the mismatch: refused here first, with its name).
 * - kimi, kimi-sdk: `KIMI_MODEL_NAME` (the SDK's own model from the env).
 * - opencode: `OPENCODE_CONFIG_CONTENT`'s `agent.slock.model`, the agent
 *   Raft runs (a top-level `model` loses to the session's model).
 * - codex, grok, pi, cursor, antigravity: none (the launch passes model and
 *   effort explicitly, and OAR confirms them where it can).
 */
export function workerChoicePin(parent: AgentConfig, chosen: { model: string | null; effort: boolean }, baseEnv: Readonly<Record<string, string | undefined>> = {}): { variable: string; flag: "--model" | "--effort" } | null {
  const runtimeConfig = hydrateRuntimeConfig(parent);
  const env = workerPinEnv(parent, baseEnv);
  const set = (name: string) => (env[name] ?? "").trim() !== "";
  const modelPin = (variable: string | undefined) => (variable ? { variable, flag: "--model" as const } : null);
  switch (runtimeConfig.runtime) {
    case "claude": {
      if (chosen.model !== null) {
        const alias = chosen.model.trim().toLowerCase().replace(/\[[^\]]*\]$/u, "");
        if (CLAUDE_ROUTED_ALIASES.has(alias)) {
          const pinned = modelPin([`ANTHROPIC_DEFAULT_${alias.toUpperCase()}_MODEL`, "ANTHROPIC_DEFAULT_MODEL"].find(set));
          if (pinned) return pinned;
        }
      }
      return chosen.effort && set("CLAUDE_CODE_EFFORT_LEVEL") ? { variable: "CLAUDE_CODE_EFFORT_LEVEL", flag: "--effort" } : null;
    }
    case "kimi":
    case "kimi-sdk":
      return chosen.model !== null ? modelPin(["KIMI_MODEL_NAME"].find(set)) : null;
    case "opencode":
      return chosen.model !== null && openCodeSlockAgentModel(env.OPENCODE_CONFIG_CONTENT) ? modelPin("OPENCODE_CONFIG_CONTENT") : null;
    default:
      return null;
  }
}

/** Whether OpenCode config text names a model for Raft's own agent (`agent.slock.model`). */
function openCodeSlockAgentModel(content: string | undefined): boolean {
  return openCodeSlockAgentModelOf(content) !== null;
}

function openCodeSlockAgentModelOf(content: string | undefined): string | null {
  if (!content?.trim()) return null;
  try {
    const model = (JSON.parse(content) as { agent?: { slock?: { model?: unknown } } } | null)?.agent?.slock?.model;
    return typeof model === "string" && model.trim() !== "" ? model.trim() : null;
  } catch {
    return null;
  }
}

/** The env a pin is read from: `baseEnv` (the Computer's, for a Worker on another runtime) under the launch's own. */
function workerPinEnv(config: AgentConfig, baseEnv: Readonly<Record<string, string | undefined>>): Record<string, string> {
  const own = runtimeConfigToLaunchFields(hydrateRuntimeConfig(config)).envVars ?? {};
  const base = Object.fromEntries(Object.entries(baseEnv).filter((entry): entry is [string, string] => typeof entry[1] === "string"));
  return { ...base, ...own };
}

/** What a pinning variable fixes the model or effort to (OpenCode: its `slock` agent's model). */
export function workerChoicePinValue(config: AgentConfig, variable: string, baseEnv: Readonly<Record<string, string | undefined>> = {}): string {
  const value = workerPinEnv(config, baseEnv)[variable] ?? "";
  return (variable === "OPENCODE_CONFIG_CONTENT" ? openCodeSlockAgentModelOf(value) : value.trim()) ?? "";
}

/**
 * Worker v1 step 2: the launch config of a Worker on another runtime than
 * its parent's. The parent's Raft fields stay (its name, its agent
 * credential and expiry, the server URL, its server features, its runtime
 * context): the Worker acts as the parent. Everything of the parent's
 * runtime goes: its runtime config (provider, keys, model, effort, fast mode
 * and tier), its env vars (account homes, keys), its session, its managed
 * MCP fingerprint and runtime profile control. In their place: the target
 * runtime's own defaults (`hydrateRuntimeConfig` of the bare runtime: its
 * default provider and model, the standard mode) and no env vars of its own:
 * it runs in the daemon's environment, on this Computer's own sign-in.
 */
export function workerCrossRuntimeLaunchConfig(parent: AgentConfig, runtime: string): AgentConfig {
  // Only the fields classed `raft` (WORKER_CROSS_RUNTIME_FIELDS) are the parent's; every other is the target's or none.
  // The required ones among them (name, serverUrl, authToken, ...) always come from the parent's config.
  const raft = Object.fromEntries(Object.entries(parent).filter(([key]) => WORKER_CROSS_RUNTIME_FIELDS[key as keyof AgentConfig] === "raft")) as Pick<AgentConfig, "name" | "displayName" | "description" | "serverUrl" | "authToken"> & Partial<AgentConfig>;
  const runtimeConfig = hydrateRuntimeConfig({ runtime });
  const fields = runtimeConfigToLaunchFields(runtimeConfig);
  return {
    ...raft,
    runtime,
    model: fields.model,
    reasoningEffort: null,
    envVars: {},
    sessionId: null,
    runtimeConfig,
  };
}

/**
 * Every `AgentConfig` field, classed for a Worker on another runtime
 * (workerCrossRuntimeLaunchConfig): `raft` is the parent's and goes with it
 * (who it is, its credential, the server, its features, its workspace);
 * `runtime` is the parent runtime's and never goes (the target's own or none).
 * A Record over `keyof AgentConfig`: a field added to AgentConfig fails the
 * type check here until it is classed.
 */
export const WORKER_CROSS_RUNTIME_FIELDS: Readonly<Record<keyof AgentConfig, "raft" | "runtime">> = {
  name: "raft",
  displayName: "raft",
  description: "raft",
  executionMode: "raft",
  serverUrl: "raft",
  authToken: "raft",
  agentCredentialKey: "raft",
  agentCredentialId: "raft",
  agentCredentialExpiresAt: "raft",
  runtimeContext: "raft",
  configRevision: "raft",
  runtimeHost: "raft",
  migrationReadiness: "raft",
  installedApps: "raft",
  constructedWakeContext: "raft",
  subagentDelegation: "raft",
  agentContextView: "raft",
  inboxItems: "raft",
  inboxItemsLaunchAt: "raft",
  passiveAx: "raft",
  piSessionRotation: "raft",
  wakeRecycleOar: "raft",
  wakeRecycleTierGate: "raft",
  turnEndCompaction: "raft",
  silentTurnEnd: "raft",
  transientFailureAutoRewake: "raft",
  failedTurnNotice: "raft",
  wakeRecycleWarm: "raft",
  wakeRecycleActivityEntry: "raft",
  reminderApp: "raft",
  vaultApp: "raft",
  taskConversations: "raft",
  dmReplyPlacement: "raft",
  continuationTool: "raft",
  agentFocus: "raft",
  genUi: "raft",
  inboxNoticeServerRows: "raft",
  heldCutPreviewUnseen: "raft",
  oarTaskWriteFreshness: "raft",
  oarAntigravityListTimeoutTrial: "raft",
  openToolCap: "raft",
  workerV1: "raft",
  bottegaScreen: "raft",
  workerRuntimes: "raft",
  enabledApps: "raft",
  model: "runtime",
  runtime: "runtime",
  runtimeConfig: "runtime",
  builtinModelHint: "runtime",
  reasoningEffort: "runtime",
  envVars: "runtime",
  sessionId: "runtime",
  managedMcpFingerprint: "runtime",
  runtimeProfileControl: "runtime",
};

/** A start's model and effort: null / undefined keep the parent's. */
export interface WorkerChoice {
  model: string | null;
  /** undefined: the parent's; null: the runtime's default. */
  reasoningEffort: string | null | undefined;
  /** Absent: the parent's `runtimeConfig.mode`; set when the chosen model does not run the parent's fast mode or tier (`workerModeFor`). */
  mode?: RuntimeModeConfig;
}

/**
 * The mode a Worker on `model` launches with, when the parent's does not fit
 * it (undefined: the parent's as it is). Fast mode is the parent's model's
 * setting: a model the runtime does not run fast (`runtimeModelSupportsFastMode`,
 * or on Claude a listed model whose tiers lack `fast`) runs at the standard speed; on Codex, a tier the model's listed tiers lack
 * falls back to the primary fast tier when it lists that, else to the
 * standard speed. Unlisted tiers (an older list): the parent's, as given.
 */
export function workerModeFor(parent: AgentConfig, model: string, entry: RuntimeModelInfo | undefined): RuntimeModeConfig | undefined {
  const runtimeConfig = parent.runtimeConfig;
  if (runtimeConfig?.mode.kind !== "fast") return undefined;
  if (!runtimeModelSupportsFastMode(runtimeConfig.runtime, model)) return { kind: "default" };
  // Claude: a listed model runs fast only when its tiers say `fast` (OAR lists it so; it refuses a fast open otherwise).
  if (runtimeConfig.runtime === "claude") return entry && !entry.serviceTiers?.includes("fast") ? { kind: "default" } : undefined;
  const tiers = entry?.serviceTierChoices?.map((choice) => choice.id) ?? entry?.serviceTiers;
  if (runtimeConfig.runtime !== "codex" || !tiers) return undefined;
  if (tiers.includes(runtimeConfig.mode.serviceTier ?? CODEX_PRIMARY_FAST_SERVICE_TIER)) return undefined;
  if (runtimeConfig.mode.serviceTier !== undefined && tiers.includes(CODEX_PRIMARY_FAST_SERVICE_TIER)) return { kind: "fast" };
  return { kind: "default" };
}

/**
 * The Server's `third_party_event.related_target`: a conversation as the
 * agent's `raft` targets name it (`#...`, `dm:@...`, at most 200 characters,
 * no whitespace or control characters); null for anything else.
 */
export function thirdPartyEventRelatedTarget(message: Pick<AgentMessage, "third_party_event">): string | null {
  const raw: unknown = message.third_party_event?.related_target;
  if (typeof raw !== "string" || raw.length > 200 || !/^(#|dm:@)/u.test(raw) || /[\s\p{Cc}]/u.test(raw)) return null;
  return raw;
}

/**
 * The Worker's launch config: its parent's, with the chosen model and effort
 * in both the legacy fields and `runtimeConfig` (the launch preparers rebuild
 * the config from `runtimeConfig` with `hydrateRuntimeConfig`, so the legacy
 * `model` alone would not change what runs). Provider, credentials and env
 * stay the parent's: the same runtime and sign-in.
 */
export function workerLaunchConfig(parent: AgentConfig, choice: WorkerChoice): AgentConfig {
  const { model, reasoningEffort, mode } = choice;
  if (model === null && reasoningEffort === undefined) return parent;
  const runtimeConfig = parent.runtimeConfig;
  return {
    ...parent,
    ...(model !== null ? { model } : {}),
    ...(reasoningEffort !== undefined ? { reasoningEffort } : {}),
    ...(runtimeConfig
      ? {
          runtimeConfig: {
            ...runtimeConfig,
            // A custom model (a custom provider's, a gateway's) stays custom; its limits (`contextWindow`, `maxOutputTokens`) were the parent model's and are dropped.
            ...(model !== null ? { model: runtimeConfig.model.kind === "custom" ? { kind: "custom" as const, name: model } : { kind: "preset" as const, id: model } } : {}),
            ...(reasoningEffort !== undefined ? { reasoningEffort } : {}),
            ...(mode ? { mode } : {}),
          } as RuntimeConfig,
        }
      : {}),
  };
}

/** The reasoning effort a launch config runs with (its `runtimeConfig`'s first, as hydration reads it). */
export function launchEffortOf(config: AgentConfig): string | null {
  return (config.runtimeConfig?.reasoningEffort ?? config.reasoningEffort ?? null) || null;
}

/** The model a Worker's row shows: its launch's model, but none for Raft's `default` placeholder (any case) or a blank one. */
export function workerModelOf(model: string | null | undefined): string | null {
  const id = model?.trim();
  return id && id.toLowerCase() !== "default" ? id : null;
}

/** The end item a reason writes: none for a stop (it prints its own result), a failed start (nothing was handed out), or the daemon's shutdown (its next start writes `daemon_restarted`). */
export function endItemReasonOf(reason: WorkerEndReason, exitCode: number | null | undefined, signal: string | null, cwd: string | null = null, cwdMovedTo: string | null = null): WorkerEndItemReason | null {
  switch (reason) {
    case "exited":
      // A signal the runtime reported is named; the shell's 128+n exit code says only that it was killed.
      if (signal) return { kind: "killed", signal };
      if (typeof exitCode === "number" && exitCode > 128 && exitCode < 160) return { kind: "killed", signal: null, exitCode };
      return exitCode === null ? { kind: "killed", signal: null } : { kind: "exited", code: exitCode ?? null };
    case "parent_restarted": return { kind: "parent_restarted" };
    case "parent_moved": return { kind: "parent_moved" };
    case "codex_access_changed": return { kind: "codex_access_changed" };
    case "cwd_gone": return { kind: "cwd_gone", path: cwd ?? "" };
    case "cwd_moved": return { kind: "cwd_moved", path: cwd ?? "", now: cwdMovedTo ?? "" };
    case "stopped":
    case "start_failed":
    case "daemon_shutdown":
    // Its own ends and the expiry write theirs in `end` (they need its text or lifetime).
    case "done":
    case "waiting_on":
    case "stopped_by":
    case "stopped_by_person":
    case "expired":
    case "turn_failed":
      return null;
  }
}

/** The end item of a failed turn: its failure class, and when a usage limit resets where the runtime said. */
export function turnFailedItemReasonOf(outcome: FailedTurn): Extract<WorkerEndItemReason, { kind: "turn_failed" }> {
  return {
    kind: "turn_failed",
    failure: outcome.failure,
    ...(outcome.reason ? { reason: outcome.reason } : {}),
    ...(outcome.failure === "quota" && resetsAtIso(outcome.resetsAt) ? { resetsAt: resetsAtIso(outcome.resetsAt)! } : {}),
  };
}

/**
 * OAR types `resetsAt` as an ISO instant; a runtime's raw epoch (Claude reports
 * seconds, e.g. 1795899600) passed through is read as seconds, or as ms when
 * that large. Null when neither gives a date.
 */
export function resetsAtIso(value: unknown): string | null {
  if (value === undefined || value === null || value === "") return null;
  const numeric = typeof value === "number" ? value : typeof value === "string" && /^\d+(\.\d+)?$/.test(value) ? Number(value) : null;
  const date = numeric !== null ? new Date(numeric < 1e12 ? numeric * 1000 : numeric) : new Date(String(value));
  return Number.isNaN(date.getTime()) ? null : date.toISOString();
}

/** For each conversation of the handed-back messages (in order of first appearance): read from just before its first one. */
export function handBackReadsOf(messages: readonly AgentMessage[]): WorkerHandBackRead[] {
  const reads = new Map<string, WorkerHandBackRead>();
  for (const message of messages) {
    const target = formatAgentMessageVisibleTarget(message);
    if (reads.has(target) || typeof message.seq !== "number" || message.seq <= 0) continue;
    reads.set(target, { target, kind: message.task_conversation_number ? "task" : "thread", afterSeq: message.seq - 1 });
  }
  return [...reads.values()];
}

/**
 * The signal that ended a runtime process, only when the runtime reported it
 * (OAR's exit reason names it: `SIGKILL`); null otherwise. A 128+n exit code
 * is not a reported signal: the end item names the code instead.
 */
export function exitSignalOf(_code: number | null | undefined, reason: string | undefined): string | null {
  return (reason ? /\b(SIG[A-Z0-9]+)\b/.exec(reason)?.[1] : undefined) ?? null;
}

/**
 * Whether a Worker's message asked a named person something (`raft worker
 * list` "waiting for @x"): the message has a question mark and @mentions
 * someone other than its parent; the first such person is the one asked.
 * Deliberately simple: no language understanding.
 */
export function askedPerson(content: string, parentHandle: string): string | null {
  // A `?` inside a link (a query string) is no question.
  const prose = content.replace(/\b[a-z][a-z0-9+.-]*:\/\/\S+/giu, " ");
  if (!prose.includes("?") && !prose.includes("？")) return null;
  for (const handle of extractRaftMentionHandles(content)) {
    if (handle.toLowerCase() !== parentHandle.toLowerCase()) return `@${handle}`;
  }
  return null;
}

/** Token totals as an event carries them (whole, non-negative numbers); null when none was reported. */
export function tokenTotals(tokens: { input: number; output: number; cacheRead?: number; cacheWrite?: number } | null): WorkerEventTokens | null {
  if (!tokens) return null;
  const whole = (value: number) => Math.max(0, Math.round(value));
  return {
    input: whole(tokens.input),
    output: whole(tokens.output),
    ...(tokens.cacheRead !== undefined ? { cacheRead: whole(tokens.cacheRead) } : {}),
    ...(tokens.cacheWrite !== undefined ? { cacheWrite: whole(tokens.cacheWrite) } : {}),
  };
}

/**
 * What one turn spent: the totals at its end less those at its start (the
 * same scope: the session's, or its root path's); its totals when none came
 * before it. Null when nothing was reported, or the scope changed between.
 */
export function turnTokens(
  start: { scope: "session" | "root"; input: number; output: number; cacheRead?: number; cacheWrite?: number } | null,
  end: { scope: "session" | "root"; input: number; output: number; cacheRead?: number; cacheWrite?: number } | null,
): WorkerEventTokens | null {
  if (!end) return null;
  if (!start) return tokenTotals(end);
  if (start.scope !== end.scope) return null;
  const less = (a: number | undefined, b: number | undefined) => (a === undefined ? undefined : Math.max(0, a - (b ?? 0)));
  return tokenTotals({
    input: end.input - start.input,
    output: end.output - start.output,
    ...(less(end.cacheRead, start.cacheRead) !== undefined ? { cacheRead: less(end.cacheRead, start.cacheRead)! } : {}),
    ...(less(end.cacheWrite, start.cacheWrite) !== undefined ? { cacheWrite: less(end.cacheWrite, start.cacheWrite)! } : {}),
  });
}
