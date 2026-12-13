import { ambientProcessEnv } from "../processEnvPatch";
import { writeFileSync } from "node:fs";
import path from "node:path";
import { hydrateRuntimeConfig, runtimeConfigToLaunchFields, type AgentConfig } from "@botiverse/raft-shared";
import { isClaudeCustomProviderConfig } from "./claudeProviderIsolation";
import type { InstallationSnapshot, Runtime } from "@botiverse/oar";
import { loadOarRuntime } from "../oarLoader";
import type { RuntimeProbeResult } from "./types";
import { formatCommandLookupTiming, lookupCommandOnPath, readCommandVersion, withWindowsUserEnvironmentAsync, type ProbeDeps } from "./probe";
import { ProbeChildError } from "./probeChild";
import { resolveRuntimeLaunch, resolveWindowsDirectLaunch, type DirectLaunch, type WindowsLaunchDeps } from "./windowsLaunch";

const CLAUDE_SYSTEM_PROMPT_FILE = "claude-system-prompt.md";
export const CLAUDE_DISALLOWED_TOOLS = [
  "EnterPlanMode",
  "ExitPlanMode",
  "ScheduleWakeup",
  "CronCreate",
  "CronList",
  "CronDelete",
  // claude.ai Artifact tools, offered once the session is labelled `raft`
  // rather than `sdk-cli` (#triage:c73bf864): publishing there leaves the
  // work on the operator's claude.ai account, out of sight in Raft.
  "Artifact",
  "ArtifactComments",
  "ArtifactData",
  "ArtifactCheck",
  // Also on for a `raft` label: files feedback, optionally with the session
  // transcript, to Anthropic (gated on their side; #proj-raft-computer:bbea62a0).
  "SendFeedback",
].join(",");

/** Stand-ins for OAR's Claude runtime (tests), on top of the Windows environment read (ProbeDeps). */
export interface ClaudeInstallationDeps extends ProbeDeps {
  loadRuntime?: () => Promise<Pick<Runtime, "installation">>;
}

/**
 * Claude Code as OAR finds it (`claudeRuntime.installation()`): `claude` on
 * PATH (with PATHEXT on Windows), then the native installer's
 * `~/.local/bin/claude` (`%USERPROFILE%\.local\bin\claude.exe`), and only a
 * candidate whose `--version` reports `(Claude Code)` counts, so a `claude`
 * that is something else (a symlink to Node, #oar-raft:#83) is never taken.
 * Detection (ClaudeDriver.probeAsync), the launch command of both hosts and
 * the model listing take this one installation; Raft keeps no asynchronous
 * Claude lookup of its own. On Windows the PATH is first refreshed from the
 * registry, as Raft's own lookups do, so a CLI installed after the Computer
 * started is found. OAR's probe takes no signal: a cancel is checked before
 * and after it and rejects with `ABORT_ERR`, never a verdict. Rejects when
 * OAR's `--version` run itself fails.
 */
export async function readClaudeInstallation(deps: ClaudeInstallationDeps = {}): Promise<InstallationSnapshot> {
  throwIfClaudeProbeAborted(deps.signal);
  const runtime = await (deps.loadRuntime ?? (() => loadOarRuntime("claude")))();
  if (!runtime.installation) throw new Error("OAR's claude runtime has no installation probe");
  const base = (deps.platform ?? process.platform) === "win32"
    ? await withWindowsUserEnvironmentAsync(deps.env ?? ambientProcessEnv(), deps)
    : deps.env;
  let env: Record<string, string> | undefined;
  if (base) {
    env = {};
    for (const [name, value] of Object.entries(base)) {
      if (value !== undefined) env[name] = value;
    }
  }
  const installation = await (env ? runtime.installation({ env }) : runtime.installation());
  throwIfClaudeProbeAborted(deps.signal);
  return installation;
}

function throwIfClaudeProbeAborted(signal: AbortSignal | undefined): void {
  if (signal?.aborted) throw new ProbeChildError("claude installation probe aborted", { code: "ABORT_ERR" });
}

function isAbortError(error: unknown): boolean {
  return error instanceof ProbeChildError && error.code === "ABORT_ERR";
}

export interface ResolvedClaudeInstallation {
  command: string;
  version?: string;
}

/**
 * The command and version OAR's installation would launch, or null when there
 * is no usable Claude Code (not found, not Claude Code, or its `--version` run
 * failed). A cancel still rejects.
 */
async function claudeInstallationResult(deps: ClaudeInstallationDeps): Promise<ResolvedClaudeInstallation | null> {
  let installation: InstallationSnapshot;
  try {
    installation = await readClaudeInstallation(deps);
  } catch (error) {
    if (isAbortError(error)) throw error;
    // Cancelled while OAR's probe was failing (a `--version` timeout): still a cancel, not "not found".
    throwIfClaudeProbeAborted(deps.signal);
    return null;
  }
  if (installation.kind !== "available" || installation.via !== "executable") return null;
  const version = installation.version?.trim();
  return { command: installation.command, ...(version ? { version } : {}) };
}

/** The host's own `claude` from OAR's installation, ignoring any agent's configured command. */
export async function resolveClaudeCommandAsync(deps: ClaudeInstallationDeps = {}): Promise<string | null> {
  return (await claudeInstallationResult(deps))?.command ?? null;
}

/** task #1277 — the launch installation: a configured command as given (no lookup), else OAR's installation with its version. */
export async function resolveClaudeLaunchInstallationAsync(
  config: AgentConfig,
  deps: ClaudeInstallationDeps = {},
): Promise<ResolvedClaudeInstallation | null> {
  const launchRuntimeFields = runtimeConfigToLaunchFields(hydrateRuntimeConfig(config));
  const configured = launchRuntimeFields.command?.trim();
  if (configured) return { command: configured };
  return claudeInstallationResult(deps);
}

/** task #1277 — the launch command: a configured command as given (no lookup), else OAR's installation. */
export async function resolveClaudeLaunchCommandAsync(config: AgentConfig, deps: ClaudeInstallationDeps = {}): Promise<string | null> {
  return (await resolveClaudeLaunchInstallationAsync(config, deps))?.command ?? null;
}

/**
 * What the runtime inventory reports for OAR's Claude installation. Claude
 * has no supported range at detection (launchVersionPolicy's known-bad
 * versions apply when an agent starts), so any available install is
 * available. Diagnostics name no path (a path carries the user name).
 */
export async function probeClaudeInstallation(read: () => Promise<InstallationSnapshot> = () => readClaudeInstallation()): Promise<RuntimeProbeResult> {
  let installation: InstallationSnapshot;
  try {
    installation = await read();
  } catch (error) {
    const code = (error as { code?: unknown } | null)?.code;
    return {
      available: false,
      unavailableReason: "probe_failed",
      diagnostic: `Claude Code's installation could not be checked (\`claude --version\` or the lookup itself failed)${typeof code === "string" ? ` (${code})` : ""}.`,
    };
  }
  if (installation.kind === "not_found") return { available: false, unavailableReason: "not_installed" };
  if (installation.kind === "unsupported") {
    if (installation.code === "version_unsupported") {
      return { available: false, unavailableReason: "unsupported_version", ...(installation.installedVersion ? { version: installation.installedVersion } : {}) };
    }
    return { available: false, unavailableReason: "probe_failed", diagnostic: claudeUnsupportedDiagnostic(installation.code) };
  }
  const version = installation.via === "executable" ? installation.version?.trim() : undefined;
  return { available: true, ...(version ? { version } : {}) };
}

function claudeUnsupportedDiagnostic(code: string): string {
  if (code === "unrecognized_executable") return "A `claude` was found, but `claude --version` did not report Claude Code (unrecognized_executable).";
  if (code === "readiness_failed") return "A `claude` was found, but `claude --version` failed (readiness_failed).";
  return `Claude Code cannot run on this host (${code}).`;
}

// The synchronous lookups below cannot await OAR. They serve only what must
// stay synchronous: the in-process detection round of an older server
// (ClaudeDriver.probe), launchVersionPolicy's pre-launch version read
// (probeClaudeLaunch) and the side-question fork's command
// (startClaudeSideQuestion). They use Raft's PATH lookup (plus
// `~/.local/bin` on POSIX), which matches OAR's candidates; there is no
// macOS `Claude Code URL Handler.app` fallback any more, the same as OAR.
// They do not check `(Claude Code)` and ignore OAR_CLAUDE_BIN, so where the
// first `claude` on PATH is something else they can read a different binary
// than the one OAR launches.

/** The host's `claude` from Raft's synchronous PATH lookup (see above). */
export function resolveClaudeCommand(deps: ProbeDeps = {}): string | null {
  return lookupCommandOnPath("claude", deps).command;
}

export function resolveClaudeLaunchCommand(config: AgentConfig, deps: ProbeDeps = {}): string | null {
  const launchRuntimeFields = runtimeConfigToLaunchFields(hydrateRuntimeConfig(config));
  return launchRuntimeFields.command?.trim() || resolveClaudeCommand(deps);
}

/** The synchronous inventory, only for a server without asynchronous runtime detection; the detection round uses probeClaudeInstallation. */
export function probeClaude(deps: ProbeDeps = {}): RuntimeProbeResult {
  const { command, missReason, timing } = lookupCommandOnPath("claude", deps);
  // task #1240: the lookup's per-child timing (phase, ms, budget, outcome
  // only) always travels as `lookupTiming` for the detection trace; when the
  // lookup left the runtime unavailable it is also the diagnostic, so the
  // diagnostics bundle shows how long the Windows lookup took, not just that
  // it timed out. A healthy runtime carries no diagnostic (that line warns).
  const lookupTiming = formatCommandLookupTiming(timing);
  const timingFields = lookupTiming ? { lookupTiming } : {};
  if (!command) {
    return { available: false, unavailableReason: missReason, ...timingFields, ...(lookupTiming ? { diagnostic: `lookup: ${lookupTiming}` } : {}) };
  }
  return {
    available: true,
    version: readCommandVersion(command, [], deps) ?? undefined,
    ...timingFields,
  };
}

export function probeClaudeLaunch(config: AgentConfig, deps: ProbeDeps = {}): RuntimeProbeResult {
  const launchDeps = {
    ...deps,
    env: { ...(deps.env ?? ambientProcessEnv()) },
  };
  delete launchDeps.env.CLAUDECODE;
  const command = resolveClaudeLaunchCommand(config, launchDeps);
  if (!command) return { available: false };
  return {
    available: true,
    version: readCommandVersion(command, [], launchDeps) ?? undefined,
  };
}

export function buildClaudeArgs(
  config: AgentConfig,
  opts: { standingPromptFilePath: string; managedMcpConfigPath?: string | null },
): string[] {
  const launchRuntimeFields = runtimeConfigToLaunchFields(hydrateRuntimeConfig(config));
  const args = [
    "--allow-dangerously-skip-permissions",
    "--dangerously-skip-permissions",
    "--verbose",
    "--permission-mode", "bypassPermissions",
    "--output-format", "stream-json",
    "--input-format", "stream-json",
    "--include-partial-messages",
    "--model", launchRuntimeFields.model || "sonnet",
    "--disallowed-tools", CLAUDE_DISALLOWED_TOOLS,
    "--append-system-prompt-file", opts.standingPromptFilePath,
  ];

  if (launchRuntimeFields.reasoningEffort) {
    args.push("--effort", launchRuntimeFields.reasoningEffort);
  }

  if (isClaudeCustomProviderConfig(config)) {
    args.push("--setting-sources", "project,local");
  }

  if (launchRuntimeFields.mode.kind === "fast") {
    args.push("--settings", JSON.stringify({ fastMode: true }));
  }

  if (config.sessionId) {
    args.push("--resume", config.sessionId);
  }

  if (opts.managedMcpConfigPath) {
    args.push("--mcp-config", opts.managedMcpConfigPath);
  }

  return args;
}

export function buildClaudeManagedMcpConfig(server: {
  name: string;
  url: string;
}): Record<string, unknown> {
  return {
    mcpServers: {
      [server.name]: {
        type: "http",
        url: server.url,
      },
    },
  };
}

export function writeClaudeSystemPromptFile(standingPrompt: string, slockDir: string): string {
  const systemPromptPath = path.join(slockDir, CLAUDE_SYSTEM_PROMPT_FILE);
  writeFileSync(systemPromptPath, standingPrompt, { mode: 0o600 });
  return systemPromptPath;
}

export function buildClaudeSpawnSpec(
  claudeCommand: string | null,
  args: string[],
  deps: WindowsLaunchDeps = {},
): DirectLaunch {
  const platform = deps.platform ?? process.platform;
  if (platform !== "win32") return { command: claudeCommand ?? "claude", args, shell: false };
  // A bare configured name is looked up on PATH like the default; a path is
  // used as given. Either way a .cmd/.bat shim is resolved, never run via cmd.exe.
  if (!claudeCommand || !/[\\/]/.test(claudeCommand)) {
    return resolveRuntimeLaunch("claude", claudeCommand ?? "claude", args, deps);
  }
  return resolveWindowsDirectLaunch("claude", claudeCommand, args, deps);
}
