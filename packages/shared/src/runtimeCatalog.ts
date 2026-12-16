// Runtime catalog: the runtime ids Raft knows, their display names, and the
// external-agent runtime. Kept dependency-light on purpose: the CLI and the SDK
// render runtime labels in agent-facing text (profile cards), and the SDK must
// not pull the whole shared root index into its bundle to do so. The root
// index re-exports everything here, so existing imports are unchanged.

export const EXTERNAL_AGENT_RUNTIME_ID = "external" as const;
export const EXTERNAL_AGENT_RUNTIME_MODEL = "external" as const;
export const EXTERNAL_AGENT_RUNTIME_DISPLAY_NAME = "External agent" as const;

export function isExternalAgentRuntime(runtime: string | null | undefined): boolean {
  return runtime === EXTERNAL_AGENT_RUNTIME_ID;
}

export interface RuntimeInfo {
  /** Short ID used in DB, protocol, and config (e.g. "claude") */
  id: string;
  /** Human-readable name (e.g. "Claude Code") */
  displayName: string;
  /** Stable, designed short label for compact runtime icons (e.g. "CC") */
  abbreviation: string;
  /** CLI binary name to detect on PATH (e.g. "claude") */
  binary: string;
  /** Whether this runtime is currently supported */
  supported: boolean;
  /** Deprecated runtimes are hidden from selectors + detection display, but kept for backward compat with existing agents on that runtime. */
  deprecated?: boolean;
  /**
   * Admitted only behind a default-off server feature flag (`agent_runtime_oar_<id>`).
   * Excluded from the bundled fallback list (`getMachineRuntimeDisplayOptions`) while
   * the server runtime catalog loads so flag-gated runtimes never flash on the Computer
   * page before server admission resolves.
   */
  flagGated?: boolean;
  /**
   * Experimental runtimes can be used but are labelled "Experimental" wherever a
   * runtime is named, until they have enough users and few problems (as traces
   * and feedback show). The server decides: its catalog
   * (`GET /api/servers/:id/runtimes`, docs/contracts/server-runtime-catalog.md)
   * is what clients display, so dropping the label is a server release, not an
   * app release. Clients fall back to this bundled copy only while the catalog
   * loads, for a server too old to serve it, or for a runtime it does not list.
   */
  experimental?: boolean;
  /**
   * True when this runtime enforces a strict closed model catalog reported by
   * the Computer (no arbitrary custom model IDs or unvalidated aliases). When
   * set, the server can flag an agent whose configured model left the
   * Computer's fresh reported catalog (`model_unavailable` readiness,
   * #proj-runtime:#121) and the daemon refreshes that runtime's catalog
   * periodically.
   */
  closedModelCatalog?: boolean;
}

export const RUNTIMES: RuntimeInfo[] = [
  { id: "claude", displayName: "Claude Code", abbreviation: "CC", binary: "claude", supported: true },
  { id: "codex", displayName: "Codex CLI", abbreviation: "CX", binary: "codex", supported: true },
  { id: "grok", displayName: "Grok Build", abbreviation: "GK", binary: "grok", supported: true },
  { id: "builtin", displayName: "Built-in Pi", abbreviation: "BP", binary: "", supported: true },
  { id: "antigravity", displayName: "Antigravity CLI", abbreviation: "AG", binary: "agy", supported: true, experimental: true, closedModelCatalog: true },
  // Kimi: prefer the in-process SDK (`kimi-sdk` → "Kimi Code") for new agents.
  // The legacy `kimi` (kimi-cli child-process) entry stays for backward compat
  // with existing `runtime=kimi` agents but is labelled deprecated.
  { id: "kimi-sdk", displayName: "Kimi Code", abbreviation: "KC", binary: "", supported: true },
  { id: "kimi", displayName: "Kimi CLI", abbreviation: "KL", binary: "kimi", supported: true, deprecated: true },
  // Copilot CLI: deprecated for new agents. Kept for backward compat with
  // existing `runtime=copilot` agents (they keep launching and stay editable)
  // but hidden from create/switch/setup selectors and detection display.
  { id: "copilot", displayName: "Copilot CLI", abbreviation: "CP", binary: "copilot", supported: true, deprecated: true },
  { id: "cursor", displayName: "Cursor", abbreviation: "CU", binary: "cursor-agent", supported: true },
  // Gemini CLI: deprecated — no longer maintained upstream, replaced by
  // Antigravity CLI (`antigravity` → "Antigravity CLI"). Kept for backward
  // compat with existing `runtime=gemini` agents but hidden from selectors.
  { id: "gemini", displayName: "Gemini CLI", abbreviation: "GM", binary: "gemini", supported: true, deprecated: true },
  { id: "opencode", displayName: "OpenCode", abbreviation: "OC", binary: "opencode", supported: true },
  { id: "pi", displayName: "Pi", abbreviation: "PI", binary: "pi", supported: true },
  // #proj-runtime:#124: deprecated in-process Pi SDK runtime carrying legacy
  // `runtime=pi` agents while `pi` transitions to the user-installed `pi` CLI.
  // Hidden from new/switch selectors; kept editable and launchable.
  { id: "pi-sdk", displayName: "Pi (Legacy SDK)", abbreviation: "PS", binary: "", supported: true, deprecated: true },
  // Run only on the Computer's OAR host (daemon drivers/oarOnly.ts). Creating or
  // switching an agent to them needs a Computer that reports the runtime (no
  // server flag: server runtimeAdmissionService.ts).
  { id: "qwen", displayName: "Qwen Code", abbreviation: "QW", binary: "qwen", supported: true, experimental: true },
  { id: "qoder", displayName: "Qoder", abbreviation: "QD", binary: "qodercli", supported: true, experimental: true },
  // DeepSeek Harness (OAR's `dsh`, 0.2.1-rc.5 or later): DeepSeek credentials
  // are configured in dsh itself, not signed in from Raft.
  { id: "dsh", displayName: "DeepSeek Harness", abbreviation: "DS", binary: "dsh", supported: true, experimental: true },
  // Bottega (OAR's `bottega`, 0.3.0 or later; #oar-raft:#79): unlike the three
  // above it is admitted only behind the server flag `agent_runtime_oar_bottega`
  // (default off, server featureFlagService.ts). Its provider keys are
  // bottega's own (its home's .env/settings, provider env vars, a Codex login).
  { id: "bottega", displayName: "Bottega", abbreviation: "BG", binary: "bottega", supported: true, experimental: true, flagGated: true },
  // Meta Muse Code (OAR's `muse`, native MSP `muse serve`; #oar-raft:#102):
  // admitted only behind server flag `agent_runtime_oar_muse` (default off)
  // until real Meta account E2E verifies turns, device-code login, and usage.
  { id: "muse", displayName: "Muse Code", abbreviation: "MS", binary: "muse", supported: true, experimental: true, flagGated: true },
  // Devin CLI (OAR's `devin`, `devin acp`; #oar-raft:#105): admitted only behind
  // server flag `agent_runtime_oar_devin` (default off). Signs in natively on
  // the Computer (`devin auth login` or `WINDSURF_API_KEY`).
  { id: "devin", displayName: "Devin CLI", abbreviation: "DV", binary: "devin", supported: true, experimental: true, flagGated: true },
  // MiniMax Code (OAR's community `minimax-code`, `mcode acp`; #oar-raft:#116):
  // admitted only behind server flag `agent_runtime_oar_minimax_code` (default
  // off). Signs in from the web (device code) or with `mcode login` locally.
  { id: "minimax-code", displayName: "MiniMax Code", abbreviation: "MM", binary: "mcode", supported: true, experimental: true, flagGated: true },
];

/** Runtimes that run only on the Computer's OAR host: there is no legacy driver to fall back to. */
export const OAR_ONLY_RUNTIME_IDS: readonly string[] = ["qwen", "qoder", "dsh", "bottega", "muse", "devin", "minimax-code"];

/**
 * True when `runtime` declares a strict closed model catalog (`RuntimeInfo.closedModelCatalog`).
 * Declared beside the runtime definition so adding the next runtime never touches readiness or daemon refresh logic.
 */
export function runtimeHasClosedModelCatalog(runtime: string | null | undefined): boolean {
  if (typeof runtime !== "string" || !runtime) return false;
  return RUNTIMES.some((entry) => entry.id === runtime && entry.closedModelCatalog === true);
}

/**
 * Match a configured agent model against a Computer's reported catalog entry IDs.
 * Effort-suffixed IDs (e.g. `gemini-4-hydrogen-xhigh`) match their base catalog entry (`gemini-4-hydrogen`),
 * mirroring OAR's `modelConfirmationFailure` rule.
 */
export function isModelOfferedInClosedCatalog(model: string, offeredIds: readonly string[]): boolean {
  return offeredIds.some((id) => model === id || model.startsWith(`${id}-`));
}

/**
 * Runtimes whose own telemetry the daemon folds into per-turn token counts:
 * the `token_usage` sources in packages/daemon/src/runtimeTurnTokens.ts
 * (`noteTurnTokenUsage`'s fold branches, mapped to runtimes in
 * `TURN_TOKEN_USAGE_SOURCE_RUNTIMES`). A daemon test keeps the two equal.
 */
export const RUNTIMES_REPORTING_TURN_TOKENS_FROM_TELEMETRY: readonly string[] = ["claude", "codex", "pi-sdk", "builtin", "kimi-sdk"];

/**
 * Runtimes whose turn tokens come from the OAR host's `usage` events
 * (`trace.noteUsage` in packages/daemon/src/agentHost/oarAgentHost.ts) because
 * they run only on the OAR host and emit `usage`.
 */
export const RUNTIMES_REPORTING_TURN_TOKENS_FROM_OAR_USAGE: readonly string[] = ["pi", "qwen", "qoder", "dsh", "bottega", "muse"];

/**
 * Runtimes whose finished turns carry token counts, counted by the host the
 * runtime actually runs on; for any other runtime a turn summary carries at
 * most `tokens.model`, so "no usage yet" never resolves. Not reporting:
 * antigravity, grok, opencode, cursor (its OAR flag is off by default and the
 * legacy driver does not fold its tokens; add it here if Cursor moves fully to
 * the OAR host), and the deprecated kimi, gemini and copilot. Grok can also
 * run on OAR behind a per-server flag (off by default); grok's OAR session may
 * emit `usage`, so revisit grok here if its OAR route becomes the default.
 * OpenCode stays off on the OAR host too (`agent_runtime_oar_opencode`): its
 * context use shows from OAR's `usage` context events, as for the other OAR
 * runtimes, but per-turn token totals are not offered for it (agreed with the
 * OAR maintainer for the move); do not add it here without revisiting that.
 * Antigravity runs on OAR for every server (`agent_runtime_oar_antigravity`
 * has been on everywhere since 2026-11-13), but its OAR session does not emit
 * `usage` yet; add it here once it does.
 */
export const RUNTIMES_REPORTING_TURN_TOKENS: readonly string[] = [
  ...RUNTIMES_REPORTING_TURN_TOKENS_FROM_TELEMETRY,
  ...RUNTIMES_REPORTING_TURN_TOKENS_FROM_OAR_USAGE,
];

export function runtimeReportsTurnTokens(runtime: string | null | undefined): boolean {
  return typeof runtime === "string" && RUNTIMES_REPORTING_TURN_TOKENS.includes(runtime);
}

/**
 * What a runtime can do in Raft on the host it runs on by default, as the
 * daemon declares it. The runtime pickers say what a missing one costs (more
 * time, more tokens, harder to correct; web runtimeCapabilityHint.ts). The
 * daemon test drivers/runtimeCapabilities.test.ts fails when these and the
 * daemon's declarations disagree.
 */
export interface RuntimeRaftCapabilities {
  /**
   * A message sent while the agent works reaches it in the same turn (the
   * driver's `busyDeliveryMode` is not "none"; on the OAR host, the launch's
   * `busyDelivery` is "now"). Without it, it waits for the turn to end.
   */
  midTurnSteering: boolean;
  /** It can split work into sub-agents that run in parallel, and Activity lists them. */
  subagents: boolean;
  /**
   * It tells Raft when it compacts its context (`session.compaction:
   * "reported"`), so Raft can plan around it; without it, a long session
   * tends to use more tokens.
   */
  compactionReported: boolean;
}

/** Which daemon host route a runtime's capabilities belong to. */
export type RuntimeCapabilityHostRoute = "legacy" | "oar";

/** Whether resolved capabilities came from the Computer's own report or the server default table. */
export type RuntimeCapabilitySource = "machine" | "default";

/** How Raft knows a capability fact (rendered in the generated Manual support matrix). */
export type RuntimeCapabilityProvenance = "runtime_reported" | "probed" | "manual";

export type RuntimeQuotaDetectionLevel = "structured" | "text_fallback" | "none";
export type RuntimeQuotaResetTimeSupport = "reported" | "account_usage_lookup" | "provider_dependent" | "none";
export type RuntimeAuthExpiryDetection = "structured" | "text_fallback" | "none";
export type RuntimeModelListSyncMode = "live" | "static";

/**
 * Internal operational capabilities carried in the same capability record as
 * the 3 user-facing picker flags (`RuntimeRaftCapabilities`), for Server ops,
 * debugging, and the generated Manual runtime support matrix. Never shown as
 * picker limitation hints.
 */
export interface RuntimeInternalCapabilities {
  /** Per-turn / per-agent token totals reported in turn summaries and the Usage tab. */
  turnTokensReported: boolean;
  /** Computer can read subscription-level remaining account quota windows. */
  accountUsageReadable: boolean;
  /** How Raft distinguishes an exhausted usage quota from a transient 429. */
  quotaDetection: RuntimeQuotaDetectionLevel;
  /** How Raft obtains an authoritative quota reset timestamp (`resetsAt`). */
  quotaResetTime: RuntimeQuotaResetTimeSupport;
  /** How Raft detects an expired sign-in or rejected credential. */
  authExpiryDetection: RuntimeAuthExpiryDetection;
  /** Whether the Computer dynamically detects installed models or uses a static list. */
  modelListSync: RuntimeModelListSyncMode;
}

/** Unified runtime capability record: the 3 picker flags plus optional internal capabilities. */
export interface RuntimeCapabilityRecord extends RuntimeRaftCapabilities {
  internal?: RuntimeInternalCapabilities;
}

/** Per-host capability entries reported by a Computer in its `ready.runtimeCapabilities` frame. */
export interface ReportedRuntimeHostCapabilities {
  legacy?: RuntimeCapabilityRecord;
  oar?: RuntimeCapabilityRecord;
}

/** Resolved capabilities returned by Server in `/runtime-options` and `/servers/:id/runtimes`. */
export interface ResolvedRuntimeRaftCapabilities extends RuntimeCapabilityRecord {
  source: RuntimeCapabilitySource;
}

/**
 * Default host route for each runtime when no server-level OAR rollout switch
 * overrides it. Mirrors `OAR_DEFAULT_RUNTIME_IDS` in the daemon lockstep test.
 */
export const RUNTIME_DEFAULT_CAPABILITY_HOST: Readonly<Record<string, RuntimeCapabilityHostRoute>> = {
  claude: "legacy",
  codex: "oar",
  grok: "legacy",
  builtin: "legacy",
  antigravity: "oar",
  "kimi-sdk": "legacy",
  kimi: "legacy",
  copilot: "legacy",
  cursor: "legacy",
  gemini: "legacy",
  opencode: "legacy",
  pi: "oar",
  "pi-sdk": "legacy",
  qwen: "oar",
  qoder: "oar",
  dsh: "oar",
  bottega: "oar",
  muse: "oar",
  devin: "oar",
  "minimax-code": "oar",
};

/**
 * Authoritative default capabilities by runtime and host route (`legacy` vs
 * `oar`). Every runtime in `RUNTIMES` has an entry for its default host;
 * dual-route runtimes also list their alternate host so the Server can merge
 * server-level OAR route switches accurately and fall back cleanly for older
 * Computers without over-claiming OAR capabilities.
 */
export const RUNTIME_RAFT_CAPABILITIES_BY_HOST: Readonly<Record<string, Partial<Record<RuntimeCapabilityHostRoute, RuntimeCapabilityRecord>>>> = {
  claude: {
    legacy: {
      midTurnSteering: true,
      subagents: true,
      compactionReported: true,
      internal: {
        turnTokensReported: true,
        accountUsageReadable: true,
        quotaDetection: "structured",
        quotaResetTime: "reported",
        authExpiryDetection: "structured",
        modelListSync: "static",
      },
    },
    oar: {
      midTurnSteering: true,
      subagents: true,
      compactionReported: true,
      internal: {
        turnTokensReported: true,
        accountUsageReadable: true,
        quotaDetection: "structured",
        quotaResetTime: "reported",
        authExpiryDetection: "structured",
        modelListSync: "static",
      },
    },
  },
  codex: {
    oar: {
      midTurnSteering: true,
      subagents: true,
      compactionReported: true,
      internal: {
        turnTokensReported: true,
        accountUsageReadable: true,
        quotaDetection: "structured",
        quotaResetTime: "account_usage_lookup",
        authExpiryDetection: "structured",
        modelListSync: "live",
      },
    },
    legacy: {
      midTurnSteering: true,
      subagents: true,
      compactionReported: true,
      internal: {
        turnTokensReported: true,
        accountUsageReadable: true,
        quotaDetection: "text_fallback",
        quotaResetTime: "none",
        authExpiryDetection: "text_fallback",
        modelListSync: "live",
      },
    },
  },
  grok: {
    legacy: {
      midTurnSteering: true,
      subagents: false,
      compactionReported: false,
      internal: {
        turnTokensReported: false,
        accountUsageReadable: true,
        quotaDetection: "text_fallback",
        quotaResetTime: "none",
        authExpiryDetection: "text_fallback",
        modelListSync: "live",
      },
    },
    oar: {
      midTurnSteering: true,
      subagents: true,
      compactionReported: false,
      internal: {
        turnTokensReported: true,
        accountUsageReadable: true,
        quotaDetection: "structured",
        quotaResetTime: "account_usage_lookup",
        authExpiryDetection: "structured",
        modelListSync: "live",
      },
    },
  },
  builtin: {
    legacy: {
      midTurnSteering: true,
      subagents: false,
      compactionReported: true,
      internal: {
        turnTokensReported: true,
        accountUsageReadable: false,
        quotaDetection: "text_fallback",
        quotaResetTime: "none",
        authExpiryDetection: "text_fallback",
        modelListSync: "live",
      },
    },
  },
  antigravity: {
    oar: {
      midTurnSteering: true,
      subagents: false,
      compactionReported: false,
      internal: {
        turnTokensReported: false,
        accountUsageReadable: true,
        quotaDetection: "structured",
        quotaResetTime: "reported",
        authExpiryDetection: "structured",
        modelListSync: "live",
      },
    },
    legacy: {
      midTurnSteering: true,
      subagents: false,
      compactionReported: false,
      internal: {
        turnTokensReported: false,
        accountUsageReadable: true,
        quotaDetection: "text_fallback",
        quotaResetTime: "none",
        authExpiryDetection: "text_fallback",
        modelListSync: "live",
      },
    },
  },
  "kimi-sdk": {
    legacy: {
      midTurnSteering: true,
      subagents: true,
      compactionReported: true,
      internal: {
        turnTokensReported: true,
        accountUsageReadable: true,
        quotaDetection: "text_fallback",
        quotaResetTime: "none",
        authExpiryDetection: "structured",
        modelListSync: "live",
      },
    },
    oar: {
      midTurnSteering: true,
      subagents: true,
      compactionReported: true,
      internal: {
        turnTokensReported: true,
        accountUsageReadable: true,
        quotaDetection: "text_fallback",
        quotaResetTime: "none",
        authExpiryDetection: "structured",
        modelListSync: "live",
      },
    },
  },
  kimi: {
    legacy: {
      midTurnSteering: true,
      subagents: false,
      compactionReported: true,
      internal: {
        turnTokensReported: false,
        accountUsageReadable: true,
        quotaDetection: "text_fallback",
        quotaResetTime: "none",
        authExpiryDetection: "text_fallback",
        modelListSync: "live",
      },
    },
  },
  copilot: {
    legacy: {
      midTurnSteering: false,
      subagents: false,
      compactionReported: false,
      internal: {
        turnTokensReported: false,
        accountUsageReadable: false,
        quotaDetection: "text_fallback",
        quotaResetTime: "none",
        authExpiryDetection: "text_fallback",
        modelListSync: "static",
      },
    },
  },
  cursor: {
    legacy: {
      midTurnSteering: false,
      subagents: false,
      compactionReported: true,
      internal: {
        turnTokensReported: false,
        accountUsageReadable: false,
        quotaDetection: "text_fallback",
        quotaResetTime: "none",
        authExpiryDetection: "text_fallback",
        modelListSync: "live",
      },
    },
    oar: {
      midTurnSteering: true,
      subagents: false,
      compactionReported: true,
      internal: {
        turnTokensReported: true,
        accountUsageReadable: false,
        quotaDetection: "structured",
        quotaResetTime: "provider_dependent",
        authExpiryDetection: "structured",
        modelListSync: "live",
      },
    },
  },
  gemini: {
    legacy: {
      midTurnSteering: false,
      subagents: false,
      compactionReported: false,
      internal: {
        turnTokensReported: false,
        accountUsageReadable: false,
        quotaDetection: "text_fallback",
        quotaResetTime: "none",
        authExpiryDetection: "text_fallback",
        modelListSync: "static",
      },
    },
  },
  opencode: {
    legacy: {
      midTurnSteering: false,
      subagents: false,
      compactionReported: false,
      internal: {
        turnTokensReported: false,
        accountUsageReadable: false,
        quotaDetection: "text_fallback",
        quotaResetTime: "none",
        authExpiryDetection: "text_fallback",
        modelListSync: "live",
      },
    },
    oar: {
      midTurnSteering: true,
      subagents: false,
      compactionReported: false,
      internal: {
        turnTokensReported: false,
        accountUsageReadable: false,
        quotaDetection: "structured",
        quotaResetTime: "provider_dependent",
        authExpiryDetection: "structured",
        modelListSync: "live",
      },
    },
  },
  pi: {
    legacy: {
      midTurnSteering: true,
      subagents: false,
      compactionReported: true,
      internal: {
        turnTokensReported: true,
        accountUsageReadable: false,
        quotaDetection: "text_fallback",
        quotaResetTime: "none",
        authExpiryDetection: "text_fallback",
        modelListSync: "live",
      },
    },
    oar: {
      midTurnSteering: true,
      subagents: false,
      compactionReported: true,
      internal: {
        turnTokensReported: true,
        accountUsageReadable: false,
        quotaDetection: "structured",
        quotaResetTime: "provider_dependent",
        authExpiryDetection: "structured",
        modelListSync: "live",
      },
    },
  },
  "pi-sdk": {
    legacy: {
      midTurnSteering: true,
      subagents: false,
      compactionReported: true,
      internal: {
        turnTokensReported: true,
        accountUsageReadable: false,
        quotaDetection: "text_fallback",
        quotaResetTime: "none",
        authExpiryDetection: "text_fallback",
        modelListSync: "live",
      },
    },
  },
  qwen: {
    oar: {
      midTurnSteering: false,
      subagents: true,
      compactionReported: false,
      internal: {
        turnTokensReported: true,
        accountUsageReadable: false,
        quotaDetection: "structured",
        quotaResetTime: "provider_dependent",
        authExpiryDetection: "structured",
        modelListSync: "live",
      },
    },
  },
  qoder: {
    oar: {
      midTurnSteering: true,
      subagents: true,
      compactionReported: false,
      internal: {
        turnTokensReported: true,
        accountUsageReadable: false,
        quotaDetection: "structured",
        quotaResetTime: "provider_dependent",
        authExpiryDetection: "structured",
        modelListSync: "live",
      },
    },
  },
  dsh: {
    oar: {
      midTurnSteering: true,
      subagents: true,
      compactionReported: true,
      internal: {
        turnTokensReported: true,
        accountUsageReadable: false,
        quotaDetection: "structured",
        quotaResetTime: "provider_dependent",
        authExpiryDetection: "structured",
        modelListSync: "live",
      },
    },
  },  // OAR bottegaRuntime: `steer`, no task events (no subagents), no
  // compaction events (bottega repaints its own screen; manualCompaction
  // unsupported), no account usage (each step's tokens come as `usage`).
  bottega: {
    oar: {
      midTurnSteering: true,
      subagents: false,
      compactionReported: false,
      internal: {
        turnTokensReported: true,
        accountUsageReadable: false,
        // OAR projects a failed bottega turn as `unknown` with prose (only its
        // step cap is typed), so quota and auth read only from the text.
        quotaDetection: "text_fallback",
        quotaResetTime: "none",
        authExpiryDetection: "text_fallback",
        modelListSync: "live",
      },
    },
  },
  // OAR museRuntime (`muse serve` native MSP; #oar-raft:#102): steer, nested
  // subagent tasks + stopTask, live models & effort levels; manualCompaction
  // and account usage windows remain undeclared until verified on a real Meta account.
  muse: {
    oar: {
      midTurnSteering: true,
      subagents: true,
      compactionReported: false,
      internal: {
        turnTokensReported: true,
        accountUsageReadable: false,
        quotaDetection: "structured",
        quotaResetTime: "provider_dependent",
        authExpiryDetection: "structured",
        modelListSync: "live",
      },
    },
  },
  // OAR devinRuntime (`devin acp`; #oar-raft:#105): native mid-turn steering
  // when `cognition.ai/midTurnPrompts` is advertised, live models & optional
  // thought_level effort, structured ACP auth failures; no subagent task events,
  // no manual/reported compaction, no per-turn token totals or account usage yet.
  devin: {
    oar: {
      midTurnSteering: true,
      subagents: false,
      compactionReported: false,
      internal: {
        turnTokensReported: false,
        accountUsageReadable: false,
        quotaDetection: "none",
        quotaResetTime: "none",
        authExpiryDetection: "structured",
        modelListSync: "live",
      },
    },
  },
  // OAR createMiniMaxCodeRuntime (`mcode acp`; #oar-raft:#116): no steer
  // (OAR declares `steer: false`; input waits for the turn to end), no
  // subagent task events, no manual/reported compaction, structured ACP auth
  // failures. Models are asked of the Computer (not a static source), but OAR
  // 0.150 has no `listModels` for it: the Computer answers `unsupported` and
  // the form offers the bundled "default" plus a typed model id.
  "minimax-code": {
    oar: {
      midTurnSteering: false,
      subagents: false,
      compactionReported: false,
      internal: {
        turnTokensReported: false,
        accountUsageReadable: false,
        quotaDetection: "none",
        quotaResetTime: "none",
        authExpiryDetection: "structured",
        modelListSync: "live",
      },
    },
  },
};

/**
 * How Raft knows each user-facing picker capability dimension across host routes,
 * used when generating the internal runtime support matrix
 * (`docs/runtime/support-matrix-internal.md`). Internal capability
 * provenance is derived per value (e.g., statically unsupported capabilities are
 * labeled `manual` rather than `runtime-reported`/`probed`).
 */
export const RUNTIME_CAPABILITY_PROVENANCE_BY_FIELD: Readonly<
  Record<keyof RuntimeRaftCapabilities, { legacy: RuntimeCapabilityProvenance; oar: RuntimeCapabilityProvenance }>
> = {
  midTurnSteering: { legacy: "manual", oar: "runtime_reported" },
  subagents: { legacy: "manual", oar: "manual" },
  compactionReported: { legacy: "manual", oar: "runtime_reported" },
};

/** Default host route for a runtime (`"legacy"` if unknown). */
export function getRuntimeDefaultCapabilityHost(runtime: string | null | undefined): RuntimeCapabilityHostRoute {
  if (typeof runtime === "string" && Object.hasOwn(RUNTIME_DEFAULT_CAPABILITY_HOST, runtime)) {
    return RUNTIME_DEFAULT_CAPABILITY_HOST[runtime]!;
  }
  return "legacy";
}

/**
 * Full capability record (3 picker flags + internal operational capabilities)
 * for `runtime` on `host` (defaulting to the runtime's default host). Falls
 * back to the runtime's default host if the requested host has no entry.
 */
export function getRuntimeCapabilityRecord(
  runtime: string | null | undefined,
  host?: RuntimeCapabilityHostRoute,
): RuntimeCapabilityRecord | undefined {
  if (typeof runtime !== "string" || !Object.hasOwn(RUNTIME_RAFT_CAPABILITIES_BY_HOST, runtime)) return undefined;
  const byHost = RUNTIME_RAFT_CAPABILITIES_BY_HOST[runtime]!;
  const preferredHost = host ?? getRuntimeDefaultCapabilityHost(runtime);
  const record = byHost[preferredHost] ?? byHost[getRuntimeDefaultCapabilityHost(runtime)];
  return record;
}

/**
 * Keyed by runtime id; every id in RUNTIMES has an entry. Derived directly from
 * `RUNTIME_RAFT_CAPABILITIES_BY_HOST` on each runtime's default host so the
 * picker-facing 3-boolean table and the unified capability matrix cannot drift.
 */
export const RUNTIME_RAFT_CAPABILITIES: Readonly<Record<string, RuntimeRaftCapabilities>> = Object.fromEntries(
  RUNTIMES.map((runtime) => {
    const record = getRuntimeCapabilityRecord(runtime.id)!;
    return [
      runtime.id,
      {
        midTurnSteering: record.midTurnSteering,
        subagents: record.subagents,
        compactionReported: record.compactionReported,
      },
    ];
  }),
);

export function getRuntimeRaftCapabilities(runtime: string | null | undefined): RuntimeRaftCapabilities | undefined {
  return typeof runtime === "string" && Object.hasOwn(RUNTIME_RAFT_CAPABILITIES, runtime) ? RUNTIME_RAFT_CAPABILITIES[runtime] : undefined;
}

/**
 * The runtimes Raft recommends: Claude Code and Codex, the best-tested with
 * Raft. Server setup lists them first under Recommended; the runtime pickers
 * mark them Recommended.
 */
export const RECOMMENDED_RUNTIME_IDS: readonly string[] = ["claude", "codex"];

export function isRecommendedRuntime(runtime: string | null | undefined): boolean {
  return typeof runtime === "string" && RECOMMENDED_RUNTIME_IDS.includes(runtime);
}

/**
 * Runtimes whose agents can start sub-agents that Activity lists
 * (RUNTIME_RAFT_CAPABILITIES' `subagents`): Claude Code, Codex and Kimi Code
 * report them from their own events (daemon claudeEventNormalizer,
 * codexEventNormalizer, drivers/kimi-sdk), Qwen Code, Qoder and DeepSeek
 * Harness as OAR tasks of type `agent` (agentHost/oarTaskActivity). Grok
 * reports them only on its OAR route, behind a per-server flag that is off by
 * default: mark it there when that route is the default. An agent of one of
 * these shows the Sub-agents view at all times, with 0 when it has none
 * (stdrc, 2026-11-14).
 */
export const RUNTIMES_WITH_SUBAGENTS: readonly string[] = RUNTIMES
  .filter((runtime) => getRuntimeRaftCapabilities(runtime.id)?.subagents === true)
  .map((runtime) => runtime.id);

export function runtimeHasSubagents(runtime: string | null | undefined): boolean {
  return typeof runtime === "string" && RUNTIMES_WITH_SUBAGENTS.includes(runtime);
}

export function isOarOnlyRuntime(runtime: string | null | undefined): boolean {
  return typeof runtime === "string" && OAR_ONLY_RUNTIME_IDS.includes(runtime);
}

/**
 * Label suffix for a runtime in a machine's runtime picker. A runtime is offered
 * only when the daemon reports it in `machineRuntimeIds` (its capability list) —
 * that gating is intentional: a runtime the daemon can't run must not be
 * selectable. This helper only chooses the *wording* for an unavailable one:
 *
 * - unsupported → " (coming soon)"
 * - in-process runtime (`binary === ""`, e.g. Built-in, Kimi Code) that the
 *   daemon doesn't report → " (update Raft Computer)": there is nothing to install
 *   locally; the daemon/computer simply predates the runtime, so "(not
 *   installed)" would be misleading.
 * - local CLI runtime (`binary !== ""`) the daemon didn't detect → " (not installed)"
 * - available → "" (no suffix)
 */
export type RuntimeAvailabilitySuffix =
  | { kind: "none" }
  | { kind: "comingSoon" }
  | { kind: "updateComputer" }
  | { kind: "notInstalled" };

/**
 * Locale-free runtime availability classifier (the machineRunLabel pattern):
 * returns a KIND, never display text. Web consumers map the kind to a catalog
 * id so the zh UI renders （未安装）/（需更新计算机）instead of the old hardcoded
 * English suffixes (" (not installed)" etc.).
 */
export function runtimeAvailabilitySuffix(r: RuntimeInfo, machineRuntimeIds: readonly string[]): RuntimeAvailabilitySuffix {
  if (!r.supported) return { kind: "comingSoon" };
  if (machineRuntimeIds.includes(r.id)) return { kind: "none" };
  return r.binary === "" ? { kind: "updateComputer" } : { kind: "notInstalled" };
}

/**
 * Retired runtimes: deprecated, and existing agents on them no longer start.
 * The server refuses every start (human or automatic) before dispatch with
 * `runtime_retired`; what is sent to the agent waits unread until its owner
 * switches its runtime in the agent's settings and it starts. The daemon still
 * has their drivers. Every id here is also `deprecated` (catalog test).
 */
export const RETIRED_RUNTIME_IDS = ["kimi", "gemini", "copilot"] as const;
export type RetiredRuntimeId = (typeof RETIRED_RUNTIME_IDS)[number];

export function isRuntimeRetired(runtimeId: string | null | undefined): runtimeId is RetiredRuntimeId {
  return typeof runtimeId === "string" && (RETIRED_RUNTIME_IDS as readonly string[]).includes(runtimeId);
}

/** The runtime each retired one's words suggest switching to; null: any other runtime. */
export const RETIRED_RUNTIME_REPLACEMENTS: Readonly<Record<RetiredRuntimeId, string | null>> = {
  kimi: "kimi-sdk",
  gemini: "antigravity",
  copilot: null,
};

/**
 * Whether the agent's Computer is too old to offer the retired runtime's
 * suggested replacement, so updating the Computer has to come first. The same
 * rule as the runtime pickers' "(update computer)" (`runtimeAvailabilitySuffix`):
 * an in-process replacement (Kimi Code) the Computer does not report means a
 * Computer that predates it. A CLI replacement it does not report (Antigravity)
 * may just not be installed, so it never says update first. No Computer, or
 * one that never reported its runtimes: not decided, so false.
 */
export function retiredRuntimeNeedsComputerUpdate(runtime: RetiredRuntimeId, machineRuntimeIds: readonly string[] | null | undefined): boolean {
  const replacement = RETIRED_RUNTIME_REPLACEMENTS[runtime];
  const info = replacement ? RUNTIMES.find((candidate) => candidate.id === replacement) : undefined;
  if (!info || !machineRuntimeIds) return false;
  return runtimeAvailabilitySuffix(info, machineRuntimeIds).kind === "updateComputer";
}

export function isRuntimeDeprecated(runtimeId: string): boolean {
  return RUNTIMES.some((runtime) => runtime.id === runtimeId && Boolean(runtime.deprecated));
}

/** The bundled answer; clients display the server catalog's `experimental` and use this only as its fallback. */
export function isRuntimeExperimental(runtimeId: string): boolean {
  return RUNTIMES.some((runtime) => runtime.id === runtimeId && Boolean(runtime.experimental));
}

export function isRuntimeSelectableForNewAgent(runtime: RuntimeInfo): boolean {
  return runtime.supported && !runtime.deprecated;
}

export function getCreatableRuntimeOptions(): RuntimeInfo[] {
  return RUNTIMES.filter(isRuntimeSelectableForNewAgent);
}

export function isRuntimeVisibleForExistingAgent(runtime: RuntimeInfo, currentRuntime: string): boolean {
  return !runtime.deprecated || runtime.id === currentRuntime;
}

export function getExistingAgentRuntimeOptions(currentRuntime: string): RuntimeInfo[] {
  return RUNTIMES.filter((runtime) => isRuntimeVisibleForExistingAgent(runtime, currentRuntime));
}

/** Server setup offers neither Built-in nor the per-server preview runtimes (OAR-only). */
export function isRuntimeSetupCandidate(runtime: RuntimeInfo): boolean {
  return runtime.supported && !runtime.deprecated && runtime.id !== "builtin" && !isOarOnlyRuntime(runtime.id);
}

export function getSetupRuntimeOptions(): RuntimeInfo[] {
  return RUNTIMES.filter(isRuntimeSetupCandidate);
}

export function getMachineRuntimeDisplayOptions(): RuntimeInfo[] {
  return RUNTIMES.filter((runtime) => runtime.supported && !runtime.deprecated && !runtime.flagGated);
}

/**
 * The bundled entry for a runtime id, to name a runtime a server already
 * listed (its runtime-options rows, its catalog). Whether a runtime is offered
 * on a server is that server's answer, never this catalog's `deprecated`.
 */
export function getRuntimeInfo(id: string): RuntimeInfo | undefined {
  return RUNTIMES.find((runtime) => runtime.id === id);
}

/** Map runtime ID → display name. Falls back to the ID itself. */
export function getRuntimeDisplayName(id: string): string {
  if (isExternalAgentRuntime(id)) return EXTERNAL_AGENT_RUNTIME_DISPLAY_NAME;
  return RUNTIMES.find((r) => r.id === id)?.displayName ?? id;
}
