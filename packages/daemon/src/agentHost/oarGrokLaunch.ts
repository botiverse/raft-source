// Grok Build on OAR (RFC 060, the first runtime the OAR host runs).
//
// OAR runs `grok agent --always-approve --no-leader stdio`, the command the
// legacy driver runs (flags in another order). Raft supplies what the driver
// supplied around it, from the same preparation (`prepareGrokLaunchEnvironment`):
// the executable, the launch environment (Raft's CLI transport added, daemon
// credentials removed), model, effort and the native session to resume, plus
// the standing prompt as `systemPrompt`, which OAR sends as grok's
// `systemPromptOverride` like the driver does.
//
// Windows (#proj-raft-computer:#152): resolve the executable with OAR's own
// `installation()` probe first using the agent's launch environment. Keep any
// user-installed native `grok.exe` verbatim so probed and launched versions
// always match. Only when OAR resolves an npm/pnpm `.cmd`/`.bat` wrapper for
// `@xai-official/grok` do we check the agent's own `GROK_HOME\bin\grok.exe`
// (never the daemon's `GROK_HOME` or `os.homedir()`): if already unpacked,
// spawn that `grok.exe` directly to bypass `grok-bootstrap.js`; if not yet
// unpacked (cold home), keep OAR's original wrapper path under OAR's 60-second
// `initialize` budget and surface the user-facing unpack timeout guidance if
// `initialize` exceeds 60s.
//
// Managed MCP (#oar-raft:#8; the driver attaches none): when the agent has
// managed MCP tools, the launch's proxy goes as `SessionOptions.mcpServers`,
// an HTTP entry with the token as a bearer header, which OAR sends as ACP
// `mcpServers` on `session/new` / `session/resume` (oarManagedMcp.ts).
//
// Resume: OAR's `resume` is grok's own session id (ACP `session/resume` or
// `session/load` with the same `sessionId` and `cwd` the driver sends to
// `session/load`), in grok's own store under the same environment and cwd, so
// a session the legacy driver started is the session OAR resumes (and turning
// off `agent_runtime_oar_grok_windows` lets the legacy driver resume OAR's
// session back). On Windows, permanently unresumable stored sessions
// (`SessionNotFoundError` or `ResumeCwdError` with `other_cwd` / `not_listed`)
// open a fresh Grok session instead of stalling, while transient/unconfirmed
// directory reads (`cwd_unreported` / `listing_unavailable`) keep the session;
// Linux/macOS keep their existing fallback behavior unchanged.

import type { InstallationSnapshot } from "@botiverse/oar";
import { getRuntimeDisplayName } from "@botiverse/raft-shared";
import {
  isGrokNpmWindowsWrapper,
  lookupGrokCommandOnPathAsync,
  prepareGrokLaunch,
  prepareGrokLaunchEnvironment,
  readEnvCaseInsensitive,
  resolveUnpackedGrokNpmExe,
  resolveWindowsGrokHomeFromEnv,
  type GrokLaunchPlan,
} from "../drivers/index";
import type { SpawnContext } from "../drivers/types";
import type { ManagedMcpRuntimeEndpoint } from "../managedMcpRuntimeProxy";
import { loadOarRuntime } from "../oarLoader";
import { RuntimeInstallationSetupError } from "../spawnFailureErrors";
import { OarLaunchDeclined, type OarLaunch } from "./oarLaunch";
import { managedMcpSessionOptions, prepareOarManagedMcp } from "./oarManagedMcp";
import { launchSessionCwd } from "../launchSessionCwd";

export { isGrokNpmWindowsWrapper, resolveWindowsGrokHomeFromEnv };

function nonEmptyTrimmed(value: string | undefined): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
}

function isPinnedPath(entry: string): boolean {
  return entry.includes("/") || entry.includes("\\");
}

/**
 * Whether `error` is an OAR `runExecutable` / `assertRan` operational timeout:
 * OAR's `processFailure` attaches `ProcessDiagnostics` as `error.cause` with a
 * numeric `timeoutMs` field (`diagnostics.ts`). Also accepts Node `ETIMEDOUT`.
 */
export function isOarProbeTimeoutError(error: unknown): boolean {
  if (!(error instanceof Error)) return false;
  const cause = (error as { cause?: unknown }).cause;
  if (cause && typeof cause === "object" && typeof (cause as { timeoutMs?: unknown }).timeoutMs === "number") {
    return true;
  }
  return (error as { code?: unknown }).code === "ETIMEDOUT";
}

/**
 * The launch environment as OAR's overlay on the daemon's environment (which
 * OAR inherits): every launch variable, and `null` for each daemon variable
 * the launch does not carry (credentials, profile pointers; see
 * `prepareCliTransport`), so the runtime gets exactly the launch environment.
 * On Windows names match in any case: the daemon's `Path` is the launch's
 * `PATH`, and a `null` for it would make OAR (which drops every spelling of a
 * name it sets or removes there) remove PATH altogether. When `launchEnv`
 * carries case-variant spellings (e.g. daemon `GROK_HOME` then agent
 * `grok_home`), the last spelling wins.
 */
export function launchEnvOverlay(
  launchEnv: NodeJS.ProcessEnv,
  inherited: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
): Record<string, string | null> {
  const key = platform === "win32" ? (name: string) => name.toUpperCase() : (name: string) => name;
  const overlay: Record<string, string | null> = {};
  const carried = new Map<string, string>();
  for (const [name, value] of Object.entries(launchEnv)) {
    if (value === undefined) continue;
    const normalized = key(name);
    const prior = carried.get(normalized);
    if (prior !== undefined && prior !== name) delete overlay[prior];
    overlay[name] = value;
    carried.set(normalized, name);
  }
  for (const [name, value] of Object.entries(inherited)) {
    if (value !== undefined && !carried.has(key(name))) overlay[name] = null;
  }
  return overlay;
}

export interface GrokOarInstallationResolution {
  command: string;
  version?: string;
  /** True when launching Windows npm `grok.cmd` with no unpacked `grok.exe` yet. */
  windowsColdUnpack?: boolean;
}

export interface ResolveGrokOarInstallationDeps {
  platform?: NodeJS.Platform;
  inheritedEnv?: NodeJS.ProcessEnv;
  readInstallation?: (env: NodeJS.ProcessEnv) => Promise<InstallationSnapshot | null>;
  lookupOnPath?: (env: NodeJS.ProcessEnv, commandName?: string) => Promise<string | null>;
  fallbackResolve?: () => Promise<string>;
  existsSyncFn?: (filePath: string) => boolean;
  readFileSyncFn?: (filePath: string, encoding: "utf8") => string;
}

/**
 * Resolves the `grok` executable for OAR on Windows (#proj-raft-computer:#152):
 * 1. Probe via OAR's `installation()` with the agent's launch env first.
 * 2. If OAR resolves an npm/pnpm `.cmd`/`.bat` wrapper for `@xai-official/grok`:
 *    - If `<agent GROK_HOME>\bin\grok.exe` exists, launch that `grok.exe`
 *      directly (same binary `grok-bootstrap.js` would spawn, bypassing the
 *      wrapper).
 *    - Otherwise keep OAR's wrapper path (`windowsColdUnpack: true`) so OAR's
 *      60-second `initialize` budget handles the first unpack and cleanup.
 * 3. If OAR resolves a native `grok.exe` (e.g. on user PATH) or any non-npm
 *    command, launch it verbatim.
 * 4. If OAR's 15-second `installation()` probe itself times out while the npm
 *    wrapper is unpacking into a cold `GROK_HOME`, pass the npm wrapper through
 *    to OAR (`windowsColdUnpack: true`) so it gets the full 60-second budget.
 */
export async function resolveGrokOarInstallation(
  env: NodeJS.ProcessEnv,
  cwd: string,
  deps: ResolveGrokOarInstallationDeps = {},
): Promise<GrokOarInstallationResolution> {
  const platform = deps.platform ?? process.platform;
  const inheritedEnv = deps.inheritedEnv ?? process.env;

  let installation: InstallationSnapshot | null = null;
  let probeTimedOut = false;
  try {
    installation = deps.readInstallation
      ? await deps.readInstallation(env)
      : await (await loadOarRuntime("grok")).installation?.({ env: launchEnvOverlay(env, inheritedEnv, platform) }) ?? null;
  } catch (error) {
    installation = null;
    probeTimedOut = isOarProbeTimeoutError(error);
  }

  if (installation?.kind === "available" && installation.via === "executable") {
    const version = installation.version?.trim();
    if (platform === "win32" && isGrokNpmWindowsWrapper(installation.command, deps.readFileSyncFn)) {
      const unpackedExe = resolveUnpackedGrokNpmExe(installation.command, env, cwd, {
        existsSyncFn: deps.existsSyncFn,
        readFileSyncFn: deps.readFileSyncFn,
      });
      if (unpackedExe) {
        return { command: unpackedExe, ...(version ? { version } : {}), windowsColdUnpack: false };
      }
      return { command: installation.command, ...(version ? { version } : {}), windowsColdUnpack: true };
    }
    return { command: installation.command, ...(version ? { version } : {}), windowsColdUnpack: false };
  }

  if (installation?.kind === "unsupported" && installation.code !== "version_unsupported") {
    throw new RuntimeInstallationSetupError({
      runtimeId: "grok",
      displayName: getRuntimeDisplayName("grok"),
      setupCode: installation.code,
      setupReason: installation.reason,
      ...("command" in installation ? { command: installation.command } : {}),
    });
  }
  if (installation?.kind === "unsupported") {
    throw new OarLaunchDeclined(`grok_installation_unsupported:${installation.code}`);
  }

  // OAR's `runExecutable` probe uses a 15-second default timeout; on a cold
  // Windows GROK_HOME where npm `grok.cmd` is unpacking 176 MB `grok.exe`,
  // hand the wrapper straight to OAR so `initialize` gets the 60-second budget.
  if (platform === "win32" && probeTimedOut) {
    const pinned = nonEmptyTrimmed(readEnvCaseInsensitive(env, "OAR_GROK_BIN"));
    const lookup = deps.lookupOnPath ?? ((lookupEnv, cmd) => lookupGrokCommandOnPathAsync(lookupEnv, undefined, cmd));
    const candidate = pinned
      ? (isPinnedPath(pinned) ? pinned : await lookup(env, pinned))
      : await lookup(env, "grok");
    if (candidate && isGrokNpmWindowsWrapper(candidate, deps.readFileSyncFn)) {
      return { command: candidate, windowsColdUnpack: true };
    }
  }

  if (deps.fallbackResolve) {
    return { command: await deps.fallbackResolve() };
  }
  throw new OarLaunchDeclined("grok_installation_missing", "Grok Build CLI was not found on PATH.");
}

/** A prepared grok launch as an OAR launch. */
export function grokOarLaunch(
  ctx: SpawnContext,
  plan: GrokLaunchPlan & { managedMcp?: ManagedMcpRuntimeEndpoint | null; version?: string; windowsColdUnpack?: boolean },
  inherited: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
): OarLaunch {
  const version = plan.version?.trim();
  return {
    runtimeId: "grok",
    installation: {
      kind: "available",
      via: "executable",
      command: plan.command,
      ...(version ? { version } : {}),
    },
    options: {
      cwd: launchSessionCwd(ctx),
      env: launchEnvOverlay(plan.env, inherited, platform),
      systemPrompt: ctx.standingPrompt,
      ...(plan.model ? { model: plan.model } : {}),
      ...(plan.reasoningEffort ? { effort: plan.reasoningEffort } : {}),
      ...(plan.resumeSessionId ? { resume: plan.resumeSessionId } : {}),
      // Given on every open: grok remembers none across a resume.
      ...managedMcpSessionOptions(plan.managedMcp),
      // A Stop ends what the turn started (OAR 0.99, #733): once grok ends the
      // aborted turn, OAR stops the ACP terminals that turn created and answers
      // the abort request with a `cleanup` response, the stop's only
      // completion evidence (as Codex's). Terminals from before the prompt
      // are kept. OAR does not record it: given again on resume.
      endTurnProcessesOnAbort: true,
    },
    // OAR 0.96 (#716) steers grok with `_x.ai/interject`, as the driver does:
    // the input joins the running turn at its next safe point and cancels
    // nothing (accepted once grok answers `queued`). With no turn running OAR
    // answers `no_active_turn` and the host holds it for the turn end.
    busyDelivery: "now",
    // #proj-raft-computer:#152: Windows Grok opens a fresh session only when a
    // stored session is confirmed permanently unresumable (not found, other_cwd,
    // or not_listed). Linux/macOS Grok keeps its existing fallback behavior.
    ...(platform === "win32"
      ? { newSessionOnResumeNotFound: true, newSessionOnResumeConfirmedElsewhere: true }
      : {}),
    ...(plan.windowsColdUnpack ? { windowsGrokColdUnpack: true } : {}),
  };
}

export async function prepareGrokOarLaunch(
  ctx: SpawnContext,
  deps: { platform?: NodeJS.Platform } = {},
): Promise<OarLaunch> {
  const platform = deps.platform ?? process.platform;
  const managedMcp = await prepareOarManagedMcp(ctx);
  if (platform !== "win32") {
    const plan = await prepareGrokLaunch(ctx);
    return grokOarLaunch(ctx, { ...plan, managedMcp }, process.env, platform);
  }
  const base = await prepareGrokLaunchEnvironment(ctx);
  const resolved = await resolveGrokOarInstallation(base.env, launchSessionCwd(ctx), {
    platform,
    lookupOnPath: (env, cmd) => lookupGrokCommandOnPathAsync(env, ctx.launchSignal, cmd),
  });
  return grokOarLaunch(ctx, {
    ...base,
    command: resolved.command,
    ...(resolved.version ? { version: resolved.version } : {}),
    ...(resolved.windowsColdUnpack ? { windowsColdUnpack: true } : {}),
    managedMcp,
  }, process.env, platform);
}
