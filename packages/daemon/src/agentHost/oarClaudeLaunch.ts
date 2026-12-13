// Claude Code on OAR (#oar-raft:#48, behind `agent_runtime_oar_claude` and
// `runtime-host:oar:claude`), through the generic capability-driven launch
// builder (`genericOarLaunch`, #oar-raft:#39).
//
// Maps Raft's Claude launch invariants onto OAR 0.123+ `SessionOptions`:
// - `appendSystemPrompt`: standing prompt (matches legacy `--append-system-prompt-file`)
// - `model` / `effort` / `serviceTier: "fast"` / `resume` / `disallowedTools`
// - `userConfiguration: { exclude: ["settings"] }` for custom providers
//   (replaces manual `--setting-sources project,local`)
// - `claudeRuntime.credentials.env` (plus legacy keys) stripped for custom
//   providers unless explicitly supplied in `envVars`
// - `CLAUDE_CODE_ENTRYPOINT = "raft"` (avoids `sdk-*` 5h-window burn),
//   `CLAUDE_CODE_DISABLE_AUTO_MEMORY = "1"`, `CLAUDECODE` removed
// - Managed MCP proxy (including `continuations_pilot_v0`) over OAR `mcpServers`
//   (0600 FIFO on POSIX, or private 0600 file deleted right after `initialize`
//   on Windows/non-FIFO platforms, OAR 0.130.0 #1160)

import path from "node:path";
import type { AvailableInstallation, InstallationSnapshot, Runtime } from "@botiverse/oar";
import { hydrateRuntimeConfig, runtimeConfigToLaunchFields } from "@botiverse/raft-shared";
import { CONTINUATION_ANSWER_TOOL_NAME, RAFT_CONTINUATION_TOOL_ENV } from "@botiverse/raft-shared/src/continuations/index";
import { continuationAnswerRunnerForLaunch } from "../continuationAnswerTool";
import {
  applyClaudeWorkerLaunchEnv,
  assertClaudeStartupPayloadWithinBudget,
  CLAUDE_CODE_ENTRYPOINT,
  CLAUDE_CUSTOM_PROVIDER_HOST_ENV_KEYS,
  CLAUDE_DISALLOWED_TOOLS,
  isClaudeCustomProviderConfig,
  LEGACY_CLAUDE_PROVIDER_CONFIG_DIR,
  prepareClaudeCliTransport,
  resolveClaudeLaunchInstallationAsync,
  shouldWarnLegacyClaudeProviderConfigDir,
} from "../drivers/index";
import type { SpawnContext } from "../drivers/types";
import { logger } from "../logger";
import { prepareManagedMcpRuntimeProxy, type ManagedMcpRuntimeEndpoint } from "../managedMcpRuntimeProxy";
import { loadOarSessionRuntime, oarInstalledSessionCapabilities } from "../oarLoader";
import { compareRuntimeCliVersions } from "../runtimeCliVersionTracker";
import { launchEnvOverlay } from "./oarGrokLaunch";
import { genericOarLaunch } from "./oarGenericLaunch";
import { OarLaunchDeclined, type OarLaunch } from "./oarLaunch";
import { launchSessionCwd } from "../launchSessionCwd";

const CLAUDE_DISALLOWED_TOOLS_LIST = CLAUDE_DISALLOWED_TOOLS.split(",").filter(Boolean);

/**
 * Parent-session markers inherited when the daemon itself runs inside another
 * Claude Code session (mirrors OAR `runtimes/claude/environment.js`). Removing
 * them from `spawnEnv` unless explicitly configured lets `launchEnvOverlay`
 * emit `null` so OAR strips them rather than overwriting OAR's removal map.
 */
const CLAUDE_INHERITED_PARENT_SESSION_MARKERS = [
  "CLAUDECODE",
  "CLAUDE_CODE_SESSION_ID",
  "CLAUDE_CODE_CHILD_SESSION",
  "CLAUDE_CODE_SESSION_ATTENDED",
  "CLAUDE_CODE_CHROME_MCP_ORG_DENIED",
  "CLAUDE_CODE_EVAL_INTERVIEW_SESSION",
  "CLAUDE_CODE_BRIDGE_SESSION_ID",
  "CLAUDE_CODE_HOST_WORKTREE",
  "CLAUDE_CODE_HOST_WORKTREE_FENCE",
  "CLAUDE_CODE_MESSAGING_SOCKET",
  "CLAUDE_CODE_MESSAGING_TOKEN",
] as const;

function isClaudeScopedCredentialVar(name: string): boolean {
  return name.startsWith("ANTHROPIC_")
    || name.startsWith("CLAUDE_CODE_")
    || name.startsWith("VERTEX_REGION_CLAUDE_")
    || name === "AWS_BEARER_TOKEN_BEDROCK"
    || name === "CLOUD_ML_REGION";
}

/**
 * Minimum Claude Code CLI version supported by OAR's Claude adapter (#raft-feature-flag:#85).
 * OAR confirms resumed and forked session IDs via the `get_status` control request
 * (`packages/oar/src/runtimes/claude/fork-identity.ts`), which Claude Code introduced
 * in 2.1.280 (verified on real binaries: 2.1.278 rejects `get_status` with
 * `Unsupported control request subtype: get_status`; 2.1.280 answers with `Session ID`).
 */
export const OAR_CLAUDE_MIN_VERSION = "2.1.280";

/**
 * Whether `version` (e.g. `"2.1.280 (Claude Code)"`, `"2.1.326"`) is parseable
 * and at or above `OAR_CLAUDE_MIN_VERSION`. Missing or unparseable versions
 * return false.
 */
export function isOarClaudeVersion(version: string | null | undefined): boolean {
  if (!version) return false;
  const compared = compareRuntimeCliVersions(version, OAR_CLAUDE_MIN_VERSION);
  return compared !== null && compared >= 0;
}

function nonEmpty(value: string | null | undefined): string | null {
  const trimmed = value?.trim();
  return trimmed ? trimmed : null;
}

/**
 * Custom-provider host-env isolation driven by OAR 0.123+'s
 * `claudeRuntime.credentials.env` (filtered to Claude/Anthropic-scoped names
 * so ambient AWS/GCP/Azure CLI credentials stay available to agent Bash tools,
 * matching legacy `ClaudeDriver`) union Raft's legacy list: any host provider
 * variable not explicitly configured in `envVars` is cleared (`undefined`), so
 * `launchEnvOverlay` emits `null` in `SessionOptions.env` to strip it from the
 * child process.
 */
export function buildOarClaudeProviderIsolationEnv(
  ctx: Pick<SpawnContext, "config">,
  runtime: Pick<Runtime, "credentials">,
): Record<string, string | undefined> {
  if (!isClaudeCustomProviderConfig(ctx.config)) return {};
  const launchFields = runtimeConfigToLaunchFields(hydrateRuntimeConfig(ctx.config));
  const explicitEnv = launchFields.envVars ?? {};
  const keys = new Set<string>(CLAUDE_CUSTOM_PROVIDER_HOST_ENV_KEYS);
  for (const variable of runtime.credentials?.env ?? []) {
    if (isClaudeScopedCredentialVar(variable.name)) {
      keys.add(variable.name);
    }
  }
  const env: Record<string, string | undefined> = {};
  for (const key of keys) {
    if (!Object.prototype.hasOwnProperty.call(explicitEnv, key)) {
      env[key] = undefined;
    }
  }
  return env;
}

export interface PrepareClaudeOarLaunchDeps {
  loadRuntime?: () => Promise<Runtime>;
  resolveCommand?: (ctx: SpawnContext) => Promise<string | null>;
  readInstallation?: (env: Record<string, string | null>) => Promise<InstallationSnapshot | null>;
  prepareTransport?: (
    ctx: SpawnContext,
    extraEnv: Record<string, string | undefined>,
  ) => Promise<{ slockDir: string; spawnEnv: Record<string, string | undefined> }>;
  prepareManagedMcp?: (
    ctx: SpawnContext,
    input: { slockDir: string; spawnEnv: Record<string, string | undefined> },
  ) => Promise<{ endpoint: ManagedMcpRuntimeEndpoint | null; hasContinuationRunner: boolean }>;
  inheritedEnv?: NodeJS.ProcessEnv;
  platform?: NodeJS.Platform;
}

/**
 * Prepares a Claude Code launch on OAR (`agent_runtime_oar_claude`,
 * `#oar-raft:#48`, `#oar-raft:#64`) via `genericOarLaunch`.
 */
export async function prepareClaudeOarLaunch(
  ctx: SpawnContext,
  deps: PrepareClaudeOarLaunchDeps = {},
): Promise<OarLaunch> {
  if ((ctx.config.runtime || "claude") !== "claude") {
    throw new OarLaunchDeclined("claude_runtime_mismatch", `Expected runtime "claude", got ${ctx.config.runtime || "claude"}`);
  }

  const hydrated = hydrateRuntimeConfig(ctx.config);
  if (hydrated.runtime !== "claude") {
    throw new OarLaunchDeclined("claude_runtime_mismatch", `Hydrated runtime config is ${hydrated.runtime}, not claude`);
  }

  // Keep the exact startup payload preflight used by ClaudeDriver.
  assertClaudeStartupPayloadWithinBudget(ctx.config, `${ctx.standingPrompt}\n${ctx.prompt}`);

  const platform = deps.platform ?? process.platform;
  const runtime = await (deps.loadRuntime ? deps.loadRuntime() : loadOarSessionRuntime("claude"));
  const launchFields = runtimeConfigToLaunchFields(hydrated);
  const configuredCommand = nonEmpty(launchFields.command);
  let command: string | null = null;
  let version: string | undefined;
  if (deps.resolveCommand) {
    command = await deps.resolveCommand(ctx);
  } else {
    const resolved = await resolveClaudeLaunchInstallationAsync(ctx.config, {
      signal: ctx.launchSignal,
      loadRuntime: async () => runtime,
    });
    if (resolved) {
      command = resolved.command;
      version = resolved.version;
    }
  }
  // When an explicit `command` was configured (and no test `resolveCommand` override),
  // probe its version via OAR's `OAR_CLAUDE_BIN` so an old configured binary is also
  // routed cleanly to legacy without breaking custom wrapper scripts that do not
  // identify as `(Claude Code)`.
  if (!deps.resolveCommand && configuredCommand && (deps.readInstallation || runtime.installation)) {
    if (ctx.launchSignal?.aborted) {
      throw Object.assign(new Error("claude installation probe aborted"), { code: "ABORT_ERR" });
    }
    try {
      const mergedEnv: NodeJS.ProcessEnv = { ...(deps.inheritedEnv ?? process.env), ...(launchFields.envVars ?? {}) };
      for (const key of Object.keys(mergedEnv)) {
        if (key.toUpperCase() === "OAR_CLAUDE_BIN") delete mergedEnv[key];
      }
      mergedEnv.OAR_CLAUDE_BIN = configuredCommand;
      const probeEnv = launchEnvOverlay(mergedEnv, process.env, platform);
      const probed = deps.readInstallation
        ? await deps.readInstallation(probeEnv)
        : await runtime.installation!({ env: probeEnv });
      if (ctx.launchSignal?.aborted) {
        throw Object.assign(new Error("claude installation probe aborted"), { code: "ABORT_ERR" });
      }
      if (probed?.kind === "available" && probed.via === "executable") {
        const trimmedVersion = probed.version?.trim();
        if (trimmedVersion) version = trimmedVersion;
      } else if (probed?.kind === "unsupported" && probed.code === "version_unsupported") {
        const trimmedVersion = probed.installedVersion?.trim();
        if (trimmedVersion) version = trimmedVersion;
      }
    } catch (error) {
      if ((error as { code?: unknown } | null)?.code === "ABORT_ERR") throw error;
      // Custom wrapper scripts may not identify as Claude Code; keep version undefined.
    }
  }
  // The command above is already OAR's installation, probed in the host's
  // environment. When it found none, probe once more in the agent's own
  // environment (its configured `envVars`, e.g. a PATH or HOME of its own),
  // keeping the version. Only fall back when no explicit `command` was
  // configured and either `readInstallation` is injected or real lookup ran.
  if (!command && !configuredCommand && (deps.readInstallation || (!deps.resolveCommand && runtime.installation))) {
    try {
      const probeEnv = launchEnvOverlay(
        { ...(deps.inheritedEnv ?? process.env), ...(launchFields.envVars ?? {}) },
        process.env,
        platform,
      );
      const probed = deps.readInstallation
        ? await deps.readInstallation(probeEnv)
        : await runtime.installation!({ env: probeEnv });
      if (probed?.kind === "available" && probed.via === "executable") {
        command = probed.command;
        const trimmedVersion = probed.version?.trim();
        if (trimmedVersion) version = trimmedVersion;
      }
    } catch {
      // Fall through to claude_not_found decline below.
    }
  }
  if (!command) {
    throw new OarLaunchDeclined("claude_not_found", "Claude Code CLI not found");
  }
  if (version !== undefined && !isOarClaudeVersion(version)) {
    throw new OarLaunchDeclined(
      "claude_version_unsupported",
      `Claude Code CLI ${version} is older than ${OAR_CLAUDE_MIN_VERSION} (required by OAR for get_status session confirmation); routing to legacy ClaudeDriver`,
      { prelaunchRoute: true },
    );
  }

  const installation: AvailableInstallation = {
    kind: "available",
    via: "executable",
    command,
    ...(version ? { version } : {}),
  };
  const refused = oarInstalledSessionCapabilities(runtime, installation).refusedSessionOptions ?? {};
  // Fail-safe until legacy ClaudeDriver is removed: never silently drop managed
  // MCP or continuation tools if a future OAR build or installation refuses them.
  if (refused.mcpServers || refused.mcpServerCredentials) {
    throw new OarLaunchDeclined(
      "claude_managed_mcp_refused",
      `OAR refuses managed MCP for this Claude installation (${refused.mcpServers ?? refused.mcpServerCredentials}); falling back to legacy ClaudeDriver`,
    );
  }

  const customProvider = isClaudeCustomProviderConfig(ctx.config);
  const providerIsolationEnv = buildOarClaudeProviderIsolationEnv(ctx, runtime);
  const { slockDir, spawnEnv } = await (deps.prepareTransport
    ? deps.prepareTransport(ctx, providerIsolationEnv)
    : prepareClaudeCliTransport(ctx, providerIsolationEnv));

  if (customProvider && shouldWarnLegacyClaudeProviderConfigDir(ctx.workingDirectory)) {
    logger.warn(
      `[Agent ${ctx.agentId}] Legacy Claude custom-provider config directory ${LEGACY_CLAUDE_PROVIDER_CONFIG_DIR} is no longer used; custom-provider Claude now uses host Claude state plus explicit provider env.`,
    );
  }

  const explicitEnv = launchFields.envVars ?? {};
  const effort = nonEmpty(launchFields.reasoningEffort);
  for (const marker of CLAUDE_INHERITED_PARENT_SESSION_MARKERS) {
    if (marker === "CLAUDECODE" || !Object.prototype.hasOwnProperty.call(explicitEnv, marker)) {
      delete spawnEnv[marker];
    }
  }
  // #raft-feature-flag:#41: Claude Code gives `CLAUDE_CODE_EFFORT_LEVEL` higher
  // precedence than `--effort`. When the agent explicitly configures
  // `reasoningEffort`, drop an inherited host `CLAUDE_CODE_EFFORT_LEVEL` unless
  // the agent's own `envVars` explicitly set it, so a shell default never
  // overrides `--effort` (and trips OAR's applied-effort read-back).
  if (
    effort
    && !Object.entries(explicitEnv).some(
      ([key, value]) => (platform === "win32" ? key.toUpperCase() : key) === "CLAUDE_CODE_EFFORT_LEVEL"
        && typeof value === "string"
        && value.trim() !== "",
    )
  ) {
    for (const key of Object.keys(spawnEnv)) {
      if ((platform === "win32" ? key.toUpperCase() : key) === "CLAUDE_CODE_EFFORT_LEVEL") {
        delete spawnEnv[key];
      }
    }
  }
  // Name Raft as the client entrypoint (matches legacy ClaudeDriver; avoids
  // headless `sdk-*` 5h-window burn, #triage:c73bf864).
  spawnEnv.CLAUDE_CODE_ENTRYPOINT = CLAUDE_CODE_ENTRYPOINT;
  // Raft keeps agent memory in workspace MEMORY.md; disable Claude auto-memory.
  spawnEnv.CLAUDE_CODE_DISABLE_AUTO_MEMORY = "1";
  // No silent-turn reminder in a Worker (matches legacy ClaudeDriver, #raft-airwing-1:#35).
  applyClaudeWorkerLaunchEnv(ctx, spawnEnv);

  const raftBin = path.join(slockDir, platform === "win32" ? "raft.cmd" : "raft");
  let managedMcp: ManagedMcpRuntimeEndpoint | null = null;
  if (deps.prepareManagedMcp) {
    const prepared = await deps.prepareManagedMcp(ctx, { slockDir, spawnEnv });
    managedMcp = prepared.endpoint;
    if (managedMcp && prepared.hasContinuationRunner) {
      spawnEnv[RAFT_CONTINUATION_TOOL_ENV] = CONTINUATION_ANSWER_TOOL_NAME;
    }
  } else {
    const continuationRunner = continuationAnswerRunnerForLaunch({
      config: ctx.config,
      raftBin,
      env: spawnEnv,
      cwd: launchSessionCwd(ctx),
      platform,
    });
    managedMcp = await prepareManagedMcpRuntimeProxy({
      agentId: ctx.agentId,
      launchId: ctx.launchId,
      processInstanceId: ctx.processInstanceId,
      readTurnOrigin: ctx.readTurnOrigin,
      serverUrl: ctx.config.serverUrl,
      agentCredentialKey: ctx.config.agentCredentialKey,
      continuationRunner,
    });
    if (managedMcp && continuationRunner) {
      spawnEnv[RAFT_CONTINUATION_TOOL_ENV] = CONTINUATION_ANSWER_TOOL_NAME;
    }
  }

  const model = launchFields.model === "default" ? null : (nonEmpty(launchFields.model) ?? "sonnet");
  const serviceTier = launchFields.mode.kind === "fast" ? "fast" : null;

  return genericOarLaunch("claude", runtime, installation, ctx, spawnEnv as NodeJS.ProcessEnv, {
    inherited: deps.inheritedEnv,
    platform,
    managedMcp,
    standingPromptMode: "appendSystemPrompt",
    model,
    effort,
    ...(effort ? { effortFallback: "any" as const } : {}),
    serviceTier,
    ...(serviceTier === "fast" ? { serviceTierFallback: "default" as const } : {}),
    resume: nonEmpty(ctx.config.sessionId),
    disallowedTools: CLAUDE_DISALLOWED_TOOLS_LIST,
    ...(customProvider ? { userConfiguration: { exclude: ["settings"] } } : {}),
  });
}
