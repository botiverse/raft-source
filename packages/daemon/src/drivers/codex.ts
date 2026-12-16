import { ambientProcessEnv } from "../processEnvPatch";
import { RuntimeExecutableNotFoundError } from "../spawnFailureErrors";
import { spawn, execFileSync } from "node:child_process";
import { codexInstalledExecutableCandidates } from "@botiverse/oar/runtimes/codex/installation-candidates";
import { existsSync, readFileSync, statSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { CODEX_NON_FAST_SERVICE_TIERS, CODEX_PRIMARY_FAST_SERVICE_TIER, RAFT_ENABLED_APPS_ENV, hydrateRuntimeConfig, isRuntimeServiceTierId, runtimeServiceTierText, runtimeConfigToLaunchFields, sanitizeRuntimeReasoningEffortDetails, type RuntimeReasoningEffortDetail, type RuntimeServiceTierChoice, runtimeModelSourceOutcomeFromSet, type AgentConfig, type RuntimeModelInfo, type RuntimeModelSet, type RuntimeModelSourceOutcome, type AxSurfaceText } from "@botiverse/raft-shared";
import type { RuntimeDriver, SpawnContext, SpawnResult, ParsedEvent, RuntimeProbeResult, RuntimeProbeUnavailableReason } from "./types";
import { buildCliTransportSystemPrompt, prepareCliTransport, RAFT_CURRENT_RUNTIME_ENV, SLOCK_AGENT_LAUNCH_DIR_ENV, SLOCK_CLI_TRANSPORT_DIR_ENV } from "./cliTransport";
import { SLOCK_HOME_ENV } from "../raftHome";
import { codexStateRootCandidates, resolveCodexHomeRootFromEnv } from "./codexHome";
import { NodeHostUnavailableError, resolveNodeHostLaunch } from "./nodeHostLaunch";
import {
  firstExistingPath,
  formatCommandLookupTiming,
  lookupCommandOnPath,
  lookupCommandOnPathAsync,
  resolveCommandOnPath,
  resolveCommandOnPathAsync,
  withMemoizedWindowsEnvironment,
  withMemoizedWindowsEnvironmentAsync,
  withWindowsUserEnvironment,
  withWindowsUserEnvironmentAsync,
  type ProbeDeps,
} from "./probe";
import { killProbeTreeAndSettle, ProbeChildError, runProbeChild } from "./probeChild";
import { isWindowsBatchFile, resolveWindowsDirectLaunch, resolveWindowsDirectLaunchAsync } from "./windowsLaunch";
import { parseCodexJsonRpcLine, type JsonRpcId, type JsonRpcMessage } from "./codexEventNormalizer";
import { prepareManagedMcpRuntimeProxy, type ManagedMcpRuntimeEndpoint } from "../managedMcpRuntimeProxy";
import { launchSessionCwd } from "../launchSessionCwd";
import { scrubRuntimeErrorDiagnosticText } from "../runtimeErrorDiagnostics";

export { codexBlankFinalAnswerDiagnostic, codexMcpToolName, codexNotificationDiagnostics, parseCodexJsonRpcLine } from "./codexEventNormalizer";
export { parseCodexTelemetryEvent } from "./codexTelemetrySidecar";
export { buildCodexInstructionShapeAttrs, buildCodexInstructionShapeStaticAttrs, type CodexInstructionObservationPhase, type CodexThreadRequestMethod } from "./codexInstructionShape";

/**
 * macOS desktop-bundled Codex CLI locations that are still real install surfaces.
 * `Codex.app` is intentionally NOT listed: shipping installs put the CLI under
 * ChatGPT.app; re-introducing the dead Codex.app path would re-select a missing
 * fallback and mask PATH/override failures. Use CODEX_BIN for one-off paths.
 */
const CODEX_DESKTOP_BUNDLE_PATHS = [
  "/Applications/ChatGPT.app/Contents/Resources/codex",
] as const;
const CODEX_APP_SERVER_PROBE_ARGS = ["app-server", "--help"] as const;

/** Escape hatch: absolute path or PATH name. Checked before PATH discovery. */
const CODEX_BIN_ENV = "CODEX_BIN";
/**
 * Budget for the `npm root -g` child that locates a global npm Codex install on
 * Windows (task #1263). It ran unbounded before: a hung npm (corrupt cache,
 * slow network-backed profile) stalled the whole synchronous runtime detection
 * round, which runs before the daemon's `ready`. Same value as the other probe
 * children (`readCommandVersion`, the app-server probe, the PATH lookup steps).
 */
export const CODEX_NPM_ROOT_TIMEOUT_MS = 5000;

/** Budget for each probe child (`app-server --help`, `--version`). */
const CODEX_PROBE_CHILD_TIMEOUT_MS = 5000;
/**
 * A candidate whose app-server check timed out gets one longer check before a
 * start settles for another candidate (#oar-raft:#7): right after a Computer
 * restart a busy Windows machine timed out the PATH Codex 0.165 and started
 * agents on Codex Desktop's 0.130, which cannot read the newer config.
 */
const CODEX_PROBE_RETRY_TIMEOUT_MS = 15_000;

/**
 * task #1358 — how long a failed probe result (or a success whose version read
 * failed) may be reused for an unchanged file. A failure is not proof about the
 * file: a timeout or a signal is about this moment, and a non-zero exit or
 * EACCES/EPERM can clear without the mtime or size changing (chmod, a config
 * or environment fix). Long enough that the detection probe and the launch
 * that follows it do not each wait out the same slow child; short enough that
 * a manual retry soon after re-probes. Only a full success (app-server check
 * passed and the version read) is reused until the file's mtime or size
 * changes.
 */
export const CODEX_PROBE_FAILURE_TTL_MS = 10_000;

type CodexProbeCacheEntry = {
  mtimeMs: number;
  size: number;
  appServerOk: boolean;
  version: string | null;
  failure: string | null;
  /** True when the app-server failure was a timeout (the typed `probe_timeout` outcome). */
  timedOut: boolean;
  /** The app-server check's time budget; a timeout under a shorter budget than a caller asks for is not reused. */
  probeTimeoutMs: number;
  /** True when the entry expires after {@link CODEX_PROBE_FAILURE_TTL_MS}: every result except a full success. */
  transient: boolean;
  /** Monotonic time ({@link probeNow}) the result was recorded. */
  storedAt: number;
};

const codexProbeCache = new Map<string, CodexProbeCacheEntry>();

type CodexProbeOutcome = {
  failure: string | null;
  version: string | null;
  timedOut: boolean;
  /** Present when the result came from the cache: its age and whether it expires. */
  cached?: { ageMs: number; transient: boolean };
};

function probeNow(deps: ProbeDeps): number {
  return deps.nowFn ? deps.nowFn() : performance.now();
}

/**
 * task #1358 — a timeout is checked before the signal: execFileSync reports a
 * child killed at its budget as `code: ETIMEDOUT, signal: SIGTERM`, and the
 * async runner as `code: ETIMEDOUT`; both are the same "timed out".
 */
function classifyCodexProbeError(error: unknown): { failure: string; timedOut: boolean } {
  if ((error as { code?: unknown } | null)?.code === "ETIMEDOUT") return { failure: "ETIMEDOUT", timedOut: true };
  return { failure: describeCodexProbeFailure(error), timedOut: false };
}

function readCodexProbeCache(
  cacheKey: string,
  stat: { mtimeMs: number; size: number } | null,
  deps: ProbeDeps,
  probeTimeoutMs: number = CODEX_PROBE_CHILD_TIMEOUT_MS,
): CodexProbeOutcome | null {
  if (!stat) return null;
  const cached = codexProbeCache.get(cacheKey);
  if (!cached || cached.mtimeMs !== stat.mtimeMs || cached.size !== stat.size) return null;
  if (cached.timedOut && cached.probeTimeoutMs < probeTimeoutMs) return null;
  const ageMs = probeNow(deps) - cached.storedAt;
  if (cached.transient && (ageMs < 0 || ageMs >= CODEX_PROBE_FAILURE_TTL_MS)) {
    codexProbeCache.delete(cacheKey);
    return null;
  }
  return {
    failure: cached.failure,
    version: cached.version,
    timedOut: cached.timedOut,
    cached: { ageMs: Math.max(0, ageMs), transient: cached.transient },
  };
}

function writeCodexProbeCache(
  cacheKey: string,
  stat: { mtimeMs: number; size: number } | null,
  deps: ProbeDeps,
  result: { failure: string | null; version: string | null; timedOut: boolean; transient: boolean; probeTimeoutMs?: number },
): void {
  if (!stat) return;
  codexProbeCache.set(cacheKey, {
    mtimeMs: stat.mtimeMs,
    size: stat.size,
    appServerOk: result.failure === null,
    version: result.version,
    failure: result.failure,
    timedOut: result.timedOut,
    probeTimeoutMs: result.probeTimeoutMs ?? CODEX_PROBE_CHILD_TIMEOUT_MS,
    transient: result.transient,
    storedAt: probeNow(deps),
  });
}

/** Path- and environment-free note on a rejection whose result came from the cache. */
function codexCachedRejectionNote(outcome: CodexProbeOutcome): string {
  if (!outcome.cached) return "";
  const ageS = Math.round(outcome.cached.ageMs / 1000);
  return ` (cached result from ${ageS} s ago; checked again after ${CODEX_PROBE_FAILURE_TTL_MS / 1000} s)`;
}

function codexRejection(prefix: string, outcome: CodexProbeOutcome): string {
  return `${prefix} rejected: app-server probe ${outcome.failure}${codexCachedRejectionNote(outcome)}`;
}

/**
 * task #1358 — every candidate was found but its app-server check timed out.
 * The message is shown to the user (classifySpawnFailure), so it names no
 * path and no environment.
 */
function codexProbeTimeoutError(explicitOverride: boolean): RuntimeExecutableNotFoundError {
  const subject = explicitOverride ? `The Codex CLI named by ${CODEX_BIN_ENV}` : "Codex";
  return new RuntimeExecutableNotFoundError({
    runtimeId: "codex",
    reason: "probe_timeout",
    message:
      `${subject} was found on this Computer, but its \`app-server\` check did not finish within ${CODEX_PROBE_CHILD_TIMEOUT_MS} ms. ` +
      `This is not evidence that Codex is missing; Raft checks it again on a start after ${CODEX_PROBE_FAILURE_TTL_MS / 1000} seconds. ` +
      "If it keeps happening, check that `codex app-server --help` runs in a new terminal, then restart Raft Computer.",
  });
}

type UndecidedCodexLookupReason = "probe_timeout" | "permission_denied" | "probe_failed";

function isUndecidedCodexLookupReason(reason: RuntimeProbeUnavailableReason | undefined): reason is UndecidedCodexLookupReason {
  return reason === "probe_timeout" || reason === "permission_denied" || reason === "probe_failed";
}

/**
 * #proj-runtime:#149 — no candidate was discovered, and the discovery lookup
 * itself did not finish cleanly (PATH lookup timed out / was denied / failed,
 * or Windows `npm root -g` timed out). The message is shown directly to the
 * user via `classifySpawnFailure` (never replaced by OarOnlyStartError's
 * "not installed" copy), so it names no path and no environment and never
 * tells the user to install Codex.
 */
function codexLookupUndecidedError(
  reason: UndecidedCodexLookupReason,
  options: { npmTimedOut?: boolean; pathTimedOut?: boolean } = {},
): RuntimeExecutableNotFoundError {
  let message: string;
  if (reason === "probe_timeout") {
    if (options.pathTimedOut && options.npmTimedOut) {
      message =
        `Could not finish looking up Codex: the PATH lookup for \`codex\` did not finish within its budget, ` +
        `and \`npm root -g\` did not finish within ${CODEX_NPM_ROOT_TIMEOUT_MS} ms. ` +
        "This is not evidence that Codex is missing; retry, or check that `codex` runs in a new terminal.";
    } else if (options.npmTimedOut) {
      message =
        `Could not finish looking up Codex on Windows: \`npm root -g\` did not finish within ${CODEX_NPM_ROOT_TIMEOUT_MS} ms, ` +
        "so global npm installs were not searched. " +
        "This is not evidence that Codex is missing; retry, or check that `codex` runs in a new terminal.";
    } else {
      message =
        "Could not finish looking up Codex: the PATH lookup for `codex` did not finish within its budget. " +
        "This is not evidence that Codex is missing; retry, or check that `codex` runs in a new terminal.";
    }
  } else if (reason === "permission_denied") {
    message =
      "Could not look up Codex: the PATH lookup for `codex` was denied permission to run. " +
      "This is not evidence that Codex is missing.";
  } else {
    message =
      "Could not look up Codex: the PATH lookup for `codex` did not produce a usable result. " +
      "This is not evidence that Codex is missing; retry.";
  }
  return new RuntimeExecutableNotFoundError({ runtimeId: "codex", reason, message });
}

type UndecidedWrapperLookupReason = "lookup_timed_out" | "lookup_permission_denied" | "lookup_failed";

function isUndecidedWrapperLookupReason(reason: string | undefined): reason is UndecidedWrapperLookupReason {
  return reason === "lookup_timed_out" || reason === "lookup_permission_denied" || reason === "lookup_failed";
}

/**
 * #proj-runtime:#149 — a Windows `.cmd` shim was found on PATH, but looking up
 * its interpreter (`node`) timed out / was denied / failed. Keep the message
 * path-free and neutral because `classifySpawnFailure` shows it directly as
 * `userMessage` for undecided lookup reasons.
 */
function codexShimLookupUndecidedError(reason: UndecidedWrapperLookupReason): RuntimeExecutableNotFoundError {
  const detail = reason === "lookup_timed_out"
    ? "the PATH lookup for `node` behind the Windows `codex` wrapper did not finish within its budget"
    : reason === "lookup_permission_denied"
      ? "the PATH lookup for `node` behind the Windows `codex` wrapper was denied permission to run"
      : "the PATH lookup for `node` behind the Windows `codex` wrapper did not produce a usable result";
  const tail = reason === "lookup_permission_denied"
    ? "This is not evidence that Codex is missing."
    : "This is not evidence that Codex is missing; retry, or check that `codex` runs in a new terminal.";
  return new RuntimeExecutableNotFoundError({
    runtimeId: "codex",
    reason,
    message: `Could not finish starting Codex on Windows: ${detail}. ${tail}`,
  });
}

interface CodexSpawnCandidate {
  source: "explicit_bin" | "npm_global" | "path" | "desktop_bundle" | "desktop_install";
  command: string;
  argsPrefix: string[];
  /** Runtimes are never started through a shell; see windowsLaunch.ts. */
  shell: false;
  env?: NodeJS.ProcessEnv;
  /**
   * Windows: the npm/pnpm `.cmd` shim this launch was resolved from, only
   * when OAR runs that shim's target itself without cmd.exe
   * (oarRunnableShim), for the OAR host.
   */
  windowsShim?: string;
}

interface CodexSpawnCandidateDiscovery {
  candidates: CodexSpawnCandidate[];
  /** Credential-free reasons a discovered surface could not become a candidate. */
  rejected: string[];
  /** Why the `codex` PATH lookup resolved nothing; absent when it resolved a command. */
  pathMissReason?: RuntimeProbeUnavailableReason;
  /** Windows: `npm root -g` hit CODEX_NPM_ROOT_TIMEOUT_MS so global npm installs were not searched. */
  npmTimedOut?: true;
  /** Path-free timing of the `codex` PATH lookup, for runtime-detection traces (`lookup_timing`). */
  lookupTiming?: string;
  /** Path-free observations that reject nothing and never change probeCodex classification (e.g. a timed-out discovery step). */
  notes: string[];
}

type ExplicitCodexBinResolution =
  | { status: "unset" }
  | { status: "resolved"; candidate: CodexSpawnCandidate }
  | { status: "invalid"; raw: string; reason: string };

/**
 * Codex's Windows sandbox helpers: `codex-command-runner*`, and anything under
 * a `.sandbox-bin` directory (#oar-raft:#7), where a helper can carry a
 * `codex.exe`-like name and an old version (0.130.0-alpha.5).
 */
/** Path-free: the first `codex` on PATH is a sandbox helper, so PATH gives no candidate. */
const CODEX_PATH_SANDBOX_HELPER_REJECTION = "path codex rejected: the first codex on PATH is a Codex sandbox helper (codex-command-runner or .sandbox-bin); put the Codex CLI ahead of it on PATH";

function isWindowsSandboxRunner(commandPath: string): boolean {
  const segments = commandPath.split(/[\\/]+/).map((segment) => segment.toLowerCase());
  return (segments.at(-1) ?? "").startsWith("codex-command-runner") || segments.slice(0, -1).includes(".sandbox-bin");
}

/**
 * `shim` when OAR runs it without cmd.exe, else undefined (the OAR host then
 * hands the start back to the driver). OAR's `parseWindowsShim`
 * (windows-shim.ts, OAR 0.101.1; not exported) takes a shim that forwards
 * `%*` to exactly one shim-relative (`%dp0%` / `%~dp0`) Node script or native
 * program, as npm and pnpm write them; anything else it runs through cmd.exe.
 */
function oarRunnableShim(shim: string, deps: ProbeDeps): string | undefined {
  const readFileSyncFn = deps.readFileSyncFn ?? ((filePath: string) => readFileSync(filePath, "utf8"));
  let text: string;
  try {
    text = String(readFileSyncFn(shim, "utf8"));
  } catch {
    return undefined;
  }
  if (!text.includes("%*")) return undefined;
  const dir = path.win32.dirname(shim);
  const targets = [...new Set([...text.matchAll(/"([^"]*)"/g)]
    .map((match) => match[1] ?? "")
    .filter((token) => /%(?:~)?dp0%?/i.test(token))
    .map((token) => path.win32.normalize(token.replaceAll(/%dp0%|%~dp0/gi, `${dir}\\`))))];
  const scripts = targets.filter((target) => /\.(?:c|m)?js$/i.test(target)).length;
  const natives = targets.filter((target) => /\.(?:exe|com)$/i.test(target) && !/(?:^|[\\/])node\.exe$/i.test(target)).length;
  return (scripts === 1 && natives === 0) || (natives === 1 && scripts === 0) ? shim : undefined;
}

function resolveWindowsNpmRootCodexEntry(deps: ProbeDeps = {}): { entry: string | null; shim?: string; note?: string; timedOut?: true } {
  const existsSyncFn = deps.existsSyncFn ?? existsSync;
  const execFileSyncFn = deps.execFileSyncFn ?? execFileSync;
  const env = deps.env ?? ambientProcessEnv();
  const winPath = path.win32;

  try {
    const globalRoot = String(execFileSyncFn("npm", ["root", "-g"], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
      env,
      timeout: CODEX_NPM_ROOT_TIMEOUT_MS,
      windowsHide: true,
    })).trim();
    const candidate = winPath.join(globalRoot, "@openai", "codex", "bin", "codex.js");
    // npm's global shims sit in the prefix, one level above `npm root -g`.
    const shim = winPath.join(winPath.dirname(globalRoot), "codex.cmd");
    if (existsSyncFn(candidate)) return { entry: candidate, shim: existsSyncFn(shim) ? oarRunnableShim(shim, deps) : undefined };
  } catch (error) {
    // A missing or failing npm is an expected state and stays silent; only a
    // child killed at the budget is worth a (path-free) note, because the global
    // npm install was then not searched at all rather than found empty.
    if ((error as { code?: unknown }).code === "ETIMEDOUT") {
      return {
        entry: null,
        timedOut: true,
        note: `npm_global discovery: \`npm root -g\` did not finish within ${CODEX_NPM_ROOT_TIMEOUT_MS} ms, so the global npm install was not searched and a Codex installed only there is not ruled out`,
      };
    }
  }

  return { entry: null };
}

function resolveWindowsPathSiblingNpmCodexEntry(
  cmdPath: string | null,
  deps: ProbeDeps,
): { entry: string | null; shim?: string } {
  if (!cmdPath) return { entry: null };
  const existsSyncFn = deps.existsSyncFn ?? existsSync;
  const winPath = path.win32;
  const candidate = winPath.join(winPath.dirname(cmdPath), "node_modules", "@openai", "codex", "bin", "codex.js");
  if (!existsSyncFn(candidate)) return { entry: null };
  return { entry: candidate, shim: isWindowsBatchFile(cmdPath) ? oarRunnableShim(cmdPath, deps) : undefined };
}

/**
 * The Codex Desktop CLIs on this machine, as OAR lists them
 * (`codexInstalledExecutableCandidates`, OAR 0.101.1): per Desktop `bin`
 * folder, the fixed `bin\codex.exe`, then the newest three
 * `bin\<build hash>\codex.exe` builds (#proj-raft-computer:#66), most
 * recently written first, sandbox helpers' dot folders excluded. Each that
 * exists is its own discovery candidate, so the normal probe and version
 * arbitration choose among them and a half-installed or broken build falls
 * through to the next. OAR's list also names npm's `%APPDATA%\npm\codex.cmd`
 * shim; Raft finds npm installs through `npm root -g` and PATH instead
 * (resolveWindowsNpmCodexEntry), so only the Desktop `codex.exe` entries are
 * taken. PATH and `CODEX_BIN` stay Raft's own, as OAR leaves them out too.
 */
function windowsCodexDesktopEntries(deps: ProbeDeps = {}): string[] {
  const existsSyncFn = deps.existsSyncFn ?? existsSync;
  const env = deps.env ?? ambientProcessEnv();
  // OAR searches LOCALAPPDATA, then USERPROFILE and `<home>` AppData\Local, deduplicated.
  const home = deps.homeDir ?? env.USERPROFILE ?? os.homedir();
  const listed = codexInstalledExecutableCandidates("win32", home, env, deps.codexDesktopBuildsFn);
  return [...new Set(listed.filter((candidate) => path.win32.basename(candidate).toLowerCase() === "codex.exe"
    && !isWindowsSandboxRunner(candidate)
    && existsSyncFn(candidate)))];
}

function resolveWindowsCodexDesktopEntry(deps: ProbeDeps = {}): string | null {
  return windowsCodexDesktopEntries(deps)[0] ?? null;
}

/**
 * Automatic discovery candidates only. Explicit `CODEX_BIN` is never mixed into
 * this list — it is a separate authoritative decision before version arbitration.
 */
function codexSpawnCandidates(deps: ProbeDeps = {}): CodexSpawnCandidateDiscovery {
  const platform = deps.platform ?? process.platform;
  if (platform === "win32") {
    const candidates: CodexSpawnCandidate[] = [];
    const rejected: string[] = [];

    // Run `npm root -g` first, then one PATH lookup shared between the
    // sibling-`node_modules` npm fallback and the direct `path` candidate
    // (#proj-runtime:#149: avoids running `powershell.exe` twice per start).
    const npmRoot = resolveWindowsNpmRootCodexEntry(deps);
    const notes = npmRoot.note ? [npmRoot.note] : [];
    const pathLookup = lookupCommandOnPath("codex", deps);
    const lookupTiming = formatCommandLookupTiming(pathLookup.timing);
    const siblingNpm = npmRoot.entry ? null : resolveWindowsPathSiblingNpmCodexEntry(pathLookup.command, deps);
    const npmEntry = npmRoot.entry ?? siblingNpm?.entry ?? null;
    const npmShim = npmRoot.entry ? npmRoot.shim : siblingNpm?.shim;
    if (npmEntry) {
      try {
        const nodeHost = resolveNodeHostLaunch({
          env: deps.env ?? ambientProcessEnv(),
          execPath: deps.execPath,
          execIsElectron: deps.execIsElectron,
          execIsSea: deps.execIsSea,
          hasNodeRuntime: deps.hasNodeRuntime,
        });
        candidates.push({
          source: "npm_global",
          command: nodeHost.command,
          argsPrefix: [...nodeHost.execArgv, npmEntry],
          shell: false,
          env: nodeHost.env,
          ...(npmShim ? { windowsShim: npmShim } : {}),
        });
      } catch (error) {
        if (!(error instanceof NodeHostUnavailableError)) throw error;
        // The npm package exists, but this host cannot execute its JavaScript
        // entry. That rejects only this candidate: a cmd shim or native Codex
        // executable may still be usable. Keep the reason path-free because it
        // is emitted through runtime inventory diagnostics.
        rejected.push(
          `npm_global JavaScript entry rejected: ${error.kind} (host_kind=${error.hostKind})`,
        );
      }
    }

    const { command, missReason: pathMissReason } = pathLookup;
    if (command && isWindowsSandboxRunner(command)) rejected.push(CODEX_PATH_SANDBOX_HELPER_REJECTION);
    if (command && !isWindowsSandboxRunner(command)) {
      const direct = windowsDirectCodexCandidate("path", command, deps);
      if (typeof direct === "string") rejected.push(direct);
      else candidates.push(direct);
    }

    for (const desktopEntry of windowsCodexDesktopEntries(deps)) {
      if (candidates.some((candidate) => candidate.command === desktopEntry)) continue;
      candidates.push({
        source: "desktop_install",
        command: desktopEntry,
        argsPrefix: [],
        shell: false,
      });
    }

    return {
      candidates,
      rejected,
      notes,
      ...(npmRoot.timedOut ? { npmTimedOut: true as const } : {}),
      ...(pathMissReason ? { pathMissReason } : {}),
      ...(lookupTiming ? { lookupTiming } : {}),
    };
  }

  const candidates: CodexSpawnCandidate[] = [];

  const pathLookup = lookupCommandOnPath("codex", deps);
  const { command: pathCommand, missReason: pathMissReason } = pathLookup;
  const lookupTiming = formatCommandLookupTiming(pathLookup.timing);
  if (pathCommand) {
    candidates.push({
      source: "path",
      command: pathCommand,
      argsPrefix: [],
      shell: false,
    });
  }

  if (platform === "darwin") {
    const existsSyncFn = deps.existsSyncFn ?? existsSync;
    for (const bundlePath of darwinDesktopCodexPaths(deps)) {
      if (!existsSyncFn(bundlePath)) continue;
      if (candidates.some((candidate) => candidate.command === bundlePath)) continue;
      candidates.push({
        source: "desktop_bundle",
        command: bundlePath,
        argsPrefix: [],
        shell: false,
      });
    }
  }

  return {
    candidates,
    rejected: [],
    notes: [],
    ...(pathMissReason ? { pathMissReason } : {}),
    ...(lookupTiming ? { lookupTiming } : {}),
  };
}

export function resolveCodexCommand(deps: ProbeDeps = {}): string | null {
  const scopedDeps = withMemoizedWindowsEnvironment(deps);
  const explicit = resolveExplicitCodexBin(scopedDeps);
  if (explicit.status === "resolved") return explicit.candidate.command;
  if (explicit.status === "invalid") return null;

  const platform = scopedDeps.platform ?? process.platform;
  if (platform === "win32") {
    const npmRoot = resolveWindowsNpmRootCodexEntry(scopedDeps);
    if (npmRoot.entry) return npmRoot.entry;

    const command = resolveCommandOnPath("codex", scopedDeps);
    const siblingNpm = resolveWindowsPathSiblingNpmCodexEntry(command, scopedDeps).entry;
    if (siblingNpm) return siblingNpm;
    if (command && !isWindowsSandboxRunner(command)) return command;

    return resolveWindowsCodexDesktopEntry(scopedDeps);
  }

  const pathCommand = resolveCommandOnPath("codex", scopedDeps);
  if (pathCommand) return pathCommand;

  if (platform === "darwin") {
    return firstExistingPath(darwinDesktopCodexPaths(scopedDeps), scopedDeps);
  }

  return null;
}

function formatCodexCandidate(candidate: CodexSpawnCandidate): string {
  return [candidate.command, ...candidate.argsPrefix].join(" ");
}

function codexCandidateCacheKey(candidate: CodexSpawnCandidate): string {
  return `${candidate.shell ? "shell" : "exec"}\0${candidate.command}\0${candidate.argsPrefix.join("\0")}`;
}

function readCandidateStat(candidate: CodexSpawnCandidate, deps: ProbeDeps): { mtimeMs: number; size: number } | null {
  const existsSyncFn = deps.existsSyncFn ?? existsSync;
  const statSyncFn = deps.statSyncFn ?? ((filePath: string) => {
    const st = statSync(filePath);
    return { mtimeMs: st.mtimeMs, size: st.size };
  });
  // A JS entry is the last prefix element; Node options may come before it.
  const entry = candidate.argsPrefix.at(-1);
  const statPath = entry && candidate.command !== entry ? entry : candidate.command;
  if (!existsSyncFn(statPath)) return null;
  try {
    return statSyncFn(statPath);
  } catch {
    return null;
  }
}

/** Parsed Codex CLI version for ordering (core triple + optional prerelease numeric trail). */
type ParsedCodexVersion = {
  core: [number, number, number];
  /** null = release build (ranks above any prerelease with the same core). */
  pre: number[] | null;
};

/**
 * Parse real Codex version strings, including:
 * - `codex-cli 0.144.6`
 * - `0.147.0-alpha.6.5` / `codex-cli 0.147.0-alpha.1`
 */
export function parseCodexVersion(raw: string | null | undefined): ParsedCodexVersion | null {
  if (!raw) return null;
  const m = raw.match(/(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?/);
  if (!m) return null;
  const core: [number, number, number] = [Number(m[1]), Number(m[2]), Number(m[3])];
  if (!m[4]) return { core, pre: null };
  // Keep only numeric segments from the prerelease trail (alpha.6.5 → [6, 5]).
  const pre = m[4]
    .split(/[.-]/)
    .map((part) => {
      const n = Number(part);
      return Number.isFinite(n) ? n : null;
    })
    .filter((n): n is number => n !== null);
  // Non-numeric-only labels (e.g. bare "alpha") still rank below release via empty pre [].
  return { core, pre };
}

/** Compare Codex versions; returns >0 if a newer than b. Unparseable → null. */
export function compareCodexVersions(a: string | null | undefined, b: string | null | undefined): number | null {
  const pa = parseCodexVersion(a);
  const pb = parseCodexVersion(b);
  if (!pa || !pb) return null;
  for (let i = 0; i < 3; i += 1) {
    if (pa.core[i]! > pb.core[i]!) return 1;
    if (pa.core[i]! < pb.core[i]!) return -1;
  }
  // Release (pre=null) > any prerelease with the same core.
  if (pa.pre === null && pb.pre === null) return 0;
  if (pa.pre === null) return 1;
  if (pb.pre === null) return -1;
  const len = Math.max(pa.pre.length, pb.pre.length);
  for (let i = 0; i < len; i += 1) {
    const av = pa.pre[i] ?? 0;
    const bv = pb.pre[i] ?? 0;
    if (av > bv) return 1;
    if (av < bv) return -1;
  }
  return 0;
}

/** Test hook: empty the process-local app-server/version probe cache. */
export function clearCodexProbeCacheForTests(): void {
  codexProbeCache.clear();
}

function describeSearchPath(deps: ProbeDeps): string {
  const env = deps.env ?? ambientProcessEnv();
  const pathValue = env.PATH ?? env.Path ?? "(unset)";
  if ((deps.platform ?? process.platform) === "win32") {
    return pathValue === "(unset)" || pathValue.trim().length === 0
      ? "PATH=(unset)"
      : "PATH=present";
  }
  const preview = pathValue.length > 240 ? `${pathValue.slice(0, 240)}…` : pathValue;
  return `PATH=${preview}`;
}

function darwinDesktopCodexPaths(deps: ProbeDeps): string[] {
  const env = deps.env ?? ambientProcessEnv();
  const home = deps.homeDir ?? env.HOME ?? os.homedir();
  return [
    ...CODEX_DESKTOP_BUNDLE_PATHS,
    path.join(home, ".codex", "plugins", ".plugin-appserver", "codex"),
  ];
}

/**
 * Authoritative override from `CODEX_BIN`. Distinct from automatic discovery:
 * when set, resolution either uses this binary (after probe) or fails closed —
 * it never competes in multi-candidate version arbitration.
 */
function resolveExplicitCodexBin(deps: ProbeDeps): ExplicitCodexBinResolution {
  const env = deps.env ?? ambientProcessEnv();
  const raw = env[CODEX_BIN_ENV]?.trim();
  if (!raw) return { status: "unset" };

  const platform = deps.platform ?? process.platform;
  const existsSyncFn = deps.existsSyncFn ?? existsSync;

  let command: string | null = null;
  if (path.isAbsolute(raw) || /^[A-Za-z]:[\\/]/.test(raw) || raw.startsWith("\\\\")) {
    command = existsSyncFn(raw) ? raw : null;
    if (!command) {
      return { status: "invalid", raw, reason: "path does not exist" };
    }
  } else {
    command = resolveCommandOnPath(raw, deps);
    if (!command) {
      return { status: "invalid", raw, reason: "not found on PATH" };
    }
  }

  if (platform === "win32" && isWindowsSandboxRunner(command)) {
    return {
      status: "invalid",
      raw,
      reason: "points at a Codex sandbox helper (codex-command-runner or .sandbox-bin), not the Codex CLI",
    };
  }

  if (platform === "win32") {
    const direct = windowsDirectCodexCandidate("explicit_bin", command, deps);
    if (typeof direct === "string") return { status: "invalid", raw, reason: direct };
    return { status: "resolved", candidate: direct };
  }

  return {
    status: "resolved",
    candidate: {
      source: "explicit_bin",
      command,
      argsPrefix: [],
      shell: false,
    },
  };
}

/**
 * A Windows command as a direct launch: a .cmd/.bat shim is resolved to the
 * program it runs, never started through cmd.exe. Returns a path-free
 * rejection reason when the shim cannot be resolved.
 */
function windowsDirectCodexCandidate(
  source: CodexSpawnCandidate["source"],
  command: string,
  deps: ProbeDeps,
): CodexSpawnCandidate | string {
  try {
    const launch = resolveWindowsDirectLaunch("codex", command, [], deps);
    return {
      source,
      command: launch.command,
      argsPrefix: launch.args,
      shell: false,
      ...(launch.env ? { env: launch.env } : {}),
      ...(isWindowsBatchFile(command) && oarRunnableShim(command, deps) ? { windowsShim: command } : {}),
    };
  } catch (error) {
    if (!(error instanceof RuntimeExecutableNotFoundError)) throw error;
    return `${source} batch wrapper rejected: ${error.reason ?? "unresolved"}`;
  }
}

function describeCodexProbeFailure(error: unknown): string {
  if (error && typeof error === "object") {
    const candidate = error as {
      status?: unknown;
      signal?: unknown;
      code?: unknown;
    };
    if (typeof candidate.status === "number") return `exit status ${candidate.status}`;
    if (typeof candidate.signal === "string") return `terminated by ${candidate.signal}`;
    if (typeof candidate.code === "string") return candidate.code;
  }
  return "probe failed";
}

function probeCodexCandidate(
  candidate: CodexSpawnCandidate,
  deps: ProbeDeps = {},
): CodexProbeOutcome {
  const execFileSyncFn = deps.execFileSyncFn ?? execFileSync;
  const env = withWindowsUserEnvironment(candidate.env ?? deps.env ?? ambientProcessEnv(), deps);
  const stat = readCandidateStat(candidate, deps);
  const cacheKey = codexCandidateCacheKey(candidate);
  const cached = readCodexProbeCache(cacheKey, stat, deps);
  if (cached) return cached;

  let failure: string | null = null;
  let versionFailed = false;
  let timedOut = false;
  try {
    execFileSyncFn(candidate.command, [...candidate.argsPrefix, ...CODEX_APP_SERVER_PROBE_ARGS], {
      stdio: ["ignore", "pipe", "pipe"],
      env,
      timeout: CODEX_PROBE_CHILD_TIMEOUT_MS,
      shell: candidate.shell,
      windowsHide: true,
    });
  } catch (error) {
    ({ failure, timedOut } = classifyCodexProbeError(error));
  }

  let version: string | null = null;
  if (!failure) {
    try {
      const output = execFileSyncFn(candidate.command, [...candidate.argsPrefix, "--version"], {
        stdio: ["ignore", "pipe", "pipe"],
        env,
        timeout: CODEX_PROBE_CHILD_TIMEOUT_MS,
        shell: candidate.shell,
        windowsHide: true,
      });
      version = (Buffer.isBuffer(output) ? output.toString("utf8") : String(output ?? "")).trim().split(/\r?\n/)[0] || null;
    } catch {
      version = null;
      // A failed version read must not pin "unknown" (it ranks this candidate
      // in version arbitration).
      versionFailed = true;
    }
  }

  writeCodexProbeCache(cacheKey, stat, deps, { failure, version, timedOut, transient: failure !== null || versionFailed });
  return { failure, version, timedOut };
}

function validateCodexAppServer(candidate: CodexSpawnCandidate, deps: ProbeDeps = {}): string | null {
  return probeCodexCandidate(candidate, deps).failure;
}

function readCodexCandidateVersion(candidate: CodexSpawnCandidate, deps: ProbeDeps = {}): string | null {
  return probeCodexCandidate(candidate, deps).version;
}

function resolveCompatibleCodexCandidate(deps: ProbeDeps = {}): {
  candidate: CodexSpawnCandidate | null;
  rejected: string[];
  version: string | null;
  notes: string[];
  /** When CODEX_BIN was set but unusable — callers must fail closed, not fall through. */
  explicitOverrideFailed: boolean;
  /** Automatic discovery only: why the `codex` PATH lookup resolved nothing. */
  pathMissReason?: RuntimeProbeUnavailableReason;
  /** Windows: `npm root -g` hit CODEX_NPM_ROOT_TIMEOUT_MS so global npm installs were not searched. */
  npmTimedOut?: true;
  /** Path-free timing of the `codex` PATH lookup, for runtime-detection traces. */
  lookupTiming?: string;
  /** task #1358 — no candidate, and every rejection was an app-server check that timed out. */
  allRejectionsTimedOut?: true;
} {
  const scopedDeps = withMemoizedWindowsEnvironment(deps);
  const rejected: string[] = [];
  const notes: string[] = [];

  // 1) Explicit override is an authoritative, cross-platform decision.
  const explicit = resolveExplicitCodexBin(scopedDeps);
  if (explicit.status === "invalid") {
    return {
      candidate: null,
      rejected: [`${CODEX_BIN_ENV}=${explicit.raw} rejected: ${explicit.reason}`],
      version: null,
      notes: [],
      explicitOverrideFailed: true,
    };
  }
  if (explicit.status === "resolved") {
    const outcome = probeCodexCandidate(explicit.candidate, scopedDeps);
    const { failure, version } = outcome;
    if (failure) {
      return {
        candidate: null,
        rejected: [codexRejection(`${CODEX_BIN_ENV}=${formatCodexCandidate(explicit.candidate)}`, outcome)],
        version: null,
        notes: [],
        explicitOverrideFailed: true,
        ...(outcome.timedOut ? { allRejectionsTimedOut: true as const } : {}),
      };
    }
    notes.push(
      `using ${CODEX_BIN_ENV} override ${formatCodexCandidate(explicit.candidate)}` +
      (version ? ` (${version})` : "") +
      "; automatic PATH/desktop discovery skipped",
    );
    return {
      candidate: explicit.candidate,
      rejected: [],
      version,
      notes,
      explicitOverrideFailed: false,
    };
  }

  // 2) Automatic discovery only — version-arbitrate among app-server-capable candidates.
  let best: { candidate: CodexSpawnCandidate; version: string | null } | null = null;

  const discovery = codexSpawnCandidates(scopedDeps);
  rejected.push(...discovery.rejected);
  notes.push(...discovery.notes);
  let timedOutRejections = 0;
  for (const candidate of discovery.candidates) {
    const outcome = probeCodexCandidate(candidate, scopedDeps);
    const { failure, version } = outcome;
    if (failure) {
      rejected.push(codexRejection(`${candidate.source} ${formatCodexCandidate(candidate)}`, outcome));
      if (outcome.timedOut) timedOutRejections += 1;
      continue;
    }
    if (!best) {
      best = { candidate, version };
      continue;
    }
    const cmp = compareCodexVersions(version, best.version);
    if (cmp !== null && cmp > 0) {
      notes.push(
        `selected ${formatCodexCandidate(candidate)} (${version ?? "unknown"}) over ` +
        `${formatCodexCandidate(best.candidate)} (${best.version ?? "unknown"}) by version`,
      );
      best = { candidate, version };
    }
  }

  return {
    candidate: best?.candidate ?? null,
    rejected,
    version: best?.version ?? null,
    notes,
    explicitOverrideFailed: false,
    ...(discovery.pathMissReason ? { pathMissReason: discovery.pathMissReason } : {}),
    ...(discovery.npmTimedOut ? { npmTimedOut: true as const } : {}),
    ...(discovery.lookupTiming ? { lookupTiming: discovery.lookupTiming } : {}),
    ...(!best && rejected.length > 0 && timedOutRejections === rejected.length ? { allRejectionsTimedOut: true as const } : {}),
  };
}

export function probeCodex(deps: ProbeDeps = {}): RuntimeProbeResult {
  const { candidate, rejected, version, notes, explicitOverrideFailed, pathMissReason, lookupTiming, allRejectionsTimedOut } = resolveCompatibleCodexCandidate(deps);
  const parts = [
    ...rejected,
    ...notes,
  ];
  const timingFields = lookupTiming ? { lookupTiming } : {};
  if (!candidate) {
    parts.push(describeSearchPath(deps));
    parts.push("Restart the Raft daemon after changing PATH or installing Codex so the new environment is picked up.");
    // Nothing discovered at all (no CODEX_BIN override, no candidate found and
    // none rejected) carries the PATH lookup's own verdict, so an undecided
    // lookup (e.g. a timeout) is not "not installed". On SEA hosts, rejecting
    // `npm_global` only for `node_host_unavailable` still leaves PATH as the
    // runnable path, so an undecided PATH lookup stays `probe_timeout` etc.
    const nothingDiscovered = !explicitOverrideFailed && rejected.length === 0;
    const onlyHostIncapableRejections = !explicitOverrideFailed
      && rejected.length > 0
      && rejected.every((note) => codexRejectionKind(note) === "node_host");
    const undecidedPathReason = isUndecidedCodexLookupReason(pathMissReason) ? pathMissReason : undefined;
    return {
      available: false,
      unavailableReason: (nothingDiscovered ? pathMissReason : undefined) ??
        (onlyHostIncapableRejections ? undecidedPathReason : undefined) ??
        (allRejectionsTimedOut ? "probe_timeout" : "probe_failed"),
      ...timingFields,
      diagnostic: parts.length > 0
        ? parts.join("; ")
        : "No Codex CLI app-server candidate was found.",
    };
  }
  return {
    available: true,
    version: version ?? undefined,
    ...timingFields,
    ...(parts.length > 0 ? { diagnostic: parts.join("; ") } : {}),
  };
}

/**
 * Path-free category of one candidate rejection, for telemetry
 * (`node_host_launch` `rejection_kind`, #oar-raft:#7).
 */
export function codexRejectionKind(rejection: string): "timeout" | "node_host" | "batch_wrapper" | "probe_failed" | "other" {
  if (/app-server probe ETIMEDOUT/.test(rejection)) return "timeout";
  if (/JavaScript entry rejected/.test(rejection)) return "node_host";
  if (/batch wrapper rejected/.test(rejection)) return "batch_wrapper";
  if (/app-server probe /.test(rejection)) return "probe_failed";
  return "other";
}

/** The rejections of a resolution that still picked a candidate: count and sorted kinds joined by `+`. */
function codexRejectionSummary(rejected: readonly string[]): { rejectedCandidateCount: number; rejectionKind?: string } {
  const kinds = [...new Set(rejected.map(codexRejectionKind))].sort();
  return { rejectedCandidateCount: rejected.length, ...(kinds.length > 0 ? { rejectionKind: kinds.join("+") } : {}) };
}

function throwUnresolvedCodexSpawn(
  resolved: ReturnType<typeof resolveCompatibleCodexCandidate>,
  deps: ProbeDeps,
): never {
  const { rejected, notes, explicitOverrideFailed, pathMissReason, npmTimedOut, allRejectionsTimedOut } = resolved;

  // task #1358: found, but the check timed out — a typed timeout, not "not found".
  if (allRejectionsTimedOut) throw codexProbeTimeoutError(explicitOverrideFailed);

  const search = describeSearchPath(deps);
  const rejectedNote = rejected.length > 0 ? ` Rejected candidates: ${rejected.join("; ")}.` : "";
  const discoveryNote = notes.length > 0 ? ` Discovery notes: ${notes.join("; ")}.` : "";
  const restartNote = " Restart the Raft daemon after changing PATH or installing Codex so the new environment is picked up.";

  if (explicitOverrideFailed) {
    throw new Error(
      `${CODEX_BIN_ENV} is set but does not resolve to a usable Codex CLI app-server entry point.` +
      rejectedNote +
      ` (${search}).` +
      " Fix or unset CODEX_BIN; automatic PATH/desktop discovery is not used while the override is set." +
      restartNote,
    );
  }

  // #proj-runtime:#149: the PATH lookup itself did not finish cleanly (timed
  // out / denied / failed — including on Windows SEA hosts where `npm_global`
  // is always rejected for `node_host_unavailable` before PATH runs), or
  // nothing was discovered and Windows `npm root -g` timed out. Carry the
  // undecided reason so agentHostRouter and isRuntimeAbsentStartFailure do not
  // treat a transient lookup timeout as "Codex is not installed".
  if (isUndecidedCodexLookupReason(pathMissReason)) {
    throw codexLookupUndecidedError(pathMissReason, {
      pathTimedOut: pathMissReason === "probe_timeout",
      npmTimedOut,
    });
  }
  if (rejected.length === 0 && npmTimedOut) {
    throw codexLookupUndecidedError("probe_timeout", { npmTimedOut: true });
  }

  if ((deps.platform ?? process.platform) === "win32") {
    // Surface why a found .cmd wrapper was turned away (launch_unresolved event).
    const wrapperReason = rejected.map((note) => /batch wrapper rejected: (\w+)/.exec(note)?.[1]).find(Boolean);
    if (isUndecidedWrapperLookupReason(wrapperReason)) {
      throw codexShimLookupUndecidedError(wrapperReason);
    }
    throw new RuntimeExecutableNotFoundError({ runtimeId: "codex", reason: wrapperReason, message:
      "Cannot resolve a compatible Codex CLI app-server entry point on Windows. " +
      "Install Codex Desktop or install @openai/codex globally via npm (npm i -g @openai/codex). " +
      "Ignoring .codex/.sandbox-bin/codex-command-runner because it is a sandbox helper, not the Codex CLI." +
      ` (${search}).` +
      rejectedNote +
      discoveryNote +
      restartNote });
  }

  throw new RuntimeExecutableNotFoundError({ runtimeId: "codex", message:
    `Cannot resolve a compatible Codex CLI app-server entry point (${search}).` +
    rejectedNote +
    discoveryNote +
    restartNote });
}

export function resolveCodexSpawn(commandArgs: string[], deps: ProbeDeps = {}): {
  command: string;
  args: string[];
  shell: false;
  source: CodexSpawnCandidate["source"];
  env?: NodeJS.ProcessEnv;
  /** Windows: the `.cmd` shim the launch was resolved from (CodexSpawnCandidate.windowsShim). */
  windowsShim?: string;
  /** Candidates rejected before this one was picked (automatic discovery). */
  rejectedCandidateCount?: number;
  rejectionKind?: string;
  /** The picked candidate's `--version` output (first line, e.g. `codex-cli 0.166.0`), when it read. */
  version?: string;
} {
  const resolved = resolveCompatibleCodexCandidate(deps);
  const { candidate, rejected, version } = resolved;
  if (candidate) {
    return {
      command: candidate.command,
      args: [...candidate.argsPrefix, ...commandArgs],
      shell: candidate.shell,
      source: candidate.source,
      ...(candidate.env ? { env: candidate.env } : {}),
      ...(candidate.windowsShim ? { windowsShim: candidate.windowsShim } : {}),
      ...codexRejectionSummary(rejected),
      ...(version ? { version } : {}),
    };
  }

  throwUnresolvedCodexSpawn(resolved, deps);
}

/** Holds the managed MCP token for Codex, so it is not in the app-server's arguments (#proj-runtime:#40). */
export const CODEX_MANAGED_MCP_TOKEN_ENV = "RAFT_MANAGED_MCP_TOKEN";

/**
 * Non-secret Raft CLI transport and launch-context variables pinned through
 * Codex's `shell_environment_policy.set` (`-c` CLI overrides, #proj-runtime:#111).
 *
 * When a user configures `shell_environment_policy.inherit = "core"` (or `"none"`
 * or excludes `SLOCK_*`), Codex strips `SLOCK_*` / `RAFT_*` before spawning shell
 * tools while keeping its default login shell (`-lc` or login snapshot). On macOS,
 * login startup (`/etc/zprofile` `path_helper`, Homebrew, fnm/nvm) can move a
 * host-global `raft` ahead of the per-launch wrapper directory; the global CLI's
 * managed-transport handoff (`forwardManagedTransportIfNeeded`) recovers only when
 * `SLOCK_HOME`, `SLOCK_AGENT_ID`, `SLOCK_AGENT_LAUNCH_DIR`, and
 * `SLOCK_CLI_TRANSPORT_DIR` remain set. Pinning the remaining non-secret CLI
 * metadata vars keeps non-default home, trace correlation, and enabled-apps
 * gating working under `inherit = "core"` as well.
 *
 * Never add credentials, proxy URLs/token paths, or user-configured agent
 * `envVars` here: process arguments are visible to other OS users.
 */
export const CODEX_SHELL_ENV_POLICY_SET_KEYS = [
  SLOCK_HOME_ENV,
  "SLOCK_AGENT_ID",
  SLOCK_AGENT_LAUNCH_DIR_ENV,
  SLOCK_CLI_TRANSPORT_DIR_ENV,
  "SLOCK_AGENT_LAUNCH_ID",
  "SLOCK_CLI_TRANSPORT_TRACE_DIR",
  RAFT_CURRENT_RUNTIME_ENV,
  RAFT_ENABLED_APPS_ENV,
] as const;

function tomlBasicString(value: string): string {
  // JSON string encoding matches TOML 1.0 basic-string escapes (\, ", control
  // chars U+0000..U+001F), except U+007F (DEL) which TOML forbids unescaped.
  return JSON.stringify(value).replaceAll("\x7f", "\\u007f");
}

/**
 * Builds `-c shell_environment_policy.set.<KEY>=<TOML string>` overrides for
 * the non-secret managed-transport variables present in `env`.
 *
 * Codex merges dotted `-c` keys into `[shell_environment_policy.set]` without
 * touching user-defined `inherit`, `exclude`, `filters`, or other `set` keys,
 * and replays `set` overrides after shell-snapshot sourcing.
 */
export function codexShellEnvPolicyLaunchArgs(env: Readonly<Record<string, string | undefined>>): string[] {
  const args: string[] = [];
  for (const key of CODEX_SHELL_ENV_POLICY_SET_KEYS) {
    const value = env[key];
    if (typeof value !== "string") continue;
    // `RAFT_ENABLED_APPS=""` is a meaningful sentinel ("no apps enabled", distinct
    // from unset = unknown; shared/enabledAppsEnv.ts). Other transport keys are non-empty.
    if (value.length === 0 && key !== RAFT_ENABLED_APPS_ENV) continue;
    args.push("-c", `shell_environment_policy.set.${key}=${tomlBasicString(value)}`);
  }
  return args;
}

export function withCodexManagedMcpToken(
  env: NodeJS.ProcessEnv,
  managedMcp: { token: string } | null | undefined,
): NodeJS.ProcessEnv {
  return managedMcp ? { ...env, [CODEX_MANAGED_MCP_TOKEN_ENV]: managedMcp.token } : env;
}

/** The app-server's `-c` overrides that attach the managed MCP endpoint (both hosts pass these). */
export function codexManagedMcpConfigArgs(managedMcp?: { name: string; endpointUrl: string } | null): string[] {
  if (!managedMcp) return [];
  // Other OS users can read a process's arguments; only its owner can read its environment.
  return [
    "-c", `mcp_servers.${managedMcp.name}.url=${JSON.stringify(managedMcp.endpointUrl)}`,
    "-c", `mcp_servers.${managedMcp.name}.bearer_token_env_var=${JSON.stringify(CODEX_MANAGED_MCP_TOKEN_ENV)}`,
  ];
}

export function buildCodexAppServerArgs(managedMcp?: { name: string; endpointUrl: string } | null): string[] {
  return ["app-server", ...codexManagedMcpConfigArgs(managedMcp), "--listen", "stdio://"];
}


function hasJsonRpcField(message: JsonRpcMessage, field: "result" | "error"): boolean {
  return Object.prototype.hasOwnProperty.call(message, field);
}

function isJsonRpcResponse(message: JsonRpcMessage): boolean {
  return message.id !== undefined && (hasJsonRpcField(message, "result") || hasJsonRpcField(message, "error"));
}

function isCompatibleInitializeResult(result: unknown): boolean {
  if (!result || typeof result !== "object" || Array.isArray(result)) return false;
  const userAgent = (result as { userAgent?: unknown }).userAgent;
  return typeof userAgent === "string" && userAgent.trim().length > 0;
}

/**
 * What a Codex app-server launch needs before its child exists: the CLI
 * transport env, the managed MCP endpoint (its URL in argv, its token in the
 * env only), the resolved command, and the env the app-server itself gets.
 * Prepared for the OAR host's Codex launch (`agentHost/oarCodexLaunch.ts`).
 */
export interface CodexLaunchPreparation {
  /** The CLI transport env (discovery probes run with it, without the MCP token). */
  spawnEnv: NodeJS.ProcessEnv;
  managedMcp: ManagedMcpRuntimeEndpoint | null;
  /** `app-server …` before candidate resolution. */
  appServerArgs: string[];
  command: string;
  args: string[];
  shell: ReturnType<typeof resolveCodexSpawn>["shell"];
  source: ReturnType<typeof resolveCodexSpawn>["source"];
  /** #oar-raft:#7: candidates rejected before this one, and their path-free kinds (`timeout+probe_failed`). */
  rejectedCandidateCount: number;
  rejectionKind: string | undefined;
  /** The env the candidate resolution chose for the child, if any (a Windows npm node host); else undefined. */
  candidateEnv: NodeJS.ProcessEnv | undefined;
  /** Windows: the `.cmd` shim the command was resolved from, if any (the OAR host launches it). */
  windowsShim: string | undefined;
  /** The picked Codex's `--version` output, when it read: the OAR installation's version (its capability answer depends on it). */
  version?: string;
  /** The env the app-server child gets: the candidate's (or the transport's) plus the managed MCP token. */
  appServerEnv: NodeJS.ProcessEnv;
  codexHomeRoot: string | null;
}

/**
 * Which Codex install a launch picked, path-free (#14189, #oar-raft:#7): the
 * chosen candidate's source, how many candidates were rejected before it, and
 * their kinds. Both hosts record it on `daemon.runtime.node_host_launch`.
 */
export function codexCandidateTraceAttrs(
  prep: Pick<CodexLaunchPreparation, "source" | "rejectedCandidateCount" | "rejectionKind">,
): { candidate_source: CodexLaunchPreparation["source"]; rejected_candidate_count: number; rejection_kind?: string } {
  return {
    candidate_source: prep.source,
    rejected_candidate_count: prep.rejectedCandidateCount,
    ...(prep.rejectionKind ? { rejection_kind: prep.rejectionKind } : {}),
  };
}

export async function prepareCodexLaunch(ctx: SpawnContext): Promise<CodexLaunchPreparation> {
  const { spawnEnv } = await prepareCliTransport(ctx, { NO_COLOR: "1" });
  const managedMcp = await prepareManagedMcpRuntimeProxy({
    agentId: ctx.agentId,
    launchId: ctx.launchId,
    processInstanceId: ctx.processInstanceId,
    readTurnOrigin: ctx.readTurnOrigin,
    serverUrl: ctx.config.serverUrl,
    agentCredentialKey: ctx.config.agentCredentialKey,
  });
  const codexHomeRoot = resolveCodexHomeRootFromEnv(spawnEnv, {
    defaultHomeDir: os.homedir(),
    cwd: launchSessionCwd(ctx),
  });
  const appServerArgs = buildCodexAppServerArgs(managedMcp);
  // task #1277: candidate discovery and the app-server probes run as bounded
  // probe children under this start attempt's signal; a cancelled lookup is
  // rethrown, never a verdict, and nothing is written to the probe cache.
  const { command, args, shell, source, env, windowsShim, rejectedCandidateCount, rejectionKind, version } = await resolveCodexSpawnAsync(appServerArgs, { env: spawnEnv, signal: ctx.launchSignal });
  return {
    spawnEnv,
    managedMcp,
    appServerArgs,
    command,
    args,
    shell,
    source,
    rejectedCandidateCount: rejectedCandidateCount ?? 0,
    rejectionKind,
    candidateEnv: env,
    windowsShim,
    ...(version ? { version } : {}),
    // Only the app-server itself needs the token, not the discovery probes.
    appServerEnv: withCodexManagedMcpToken(env ?? spawnEnv, managedMcp),
    codexHomeRoot,
  };
}

/**
 * What Raft decides about a Codex thread, before any wire shape: the OAR
 * host's Codex launch (`agentHost/oarCodexLaunch.ts`) maps these to OAR's session options.
 */
export interface CodexThreadFields {
  cwd: string;
  /** The standing prompt, sent as `developerInstructions` (additive, not `baseInstructions`). */
  developerInstructions: string;
  model?: string;
  reasoningEffort?: string;
  /** Raft's mode decides the tier on start and resume alike (#11175). */
  fast: boolean;
  /**
   * #wg-runtime-form:#27: the fast tier the person chose when the model lists
   * more than one (`ultrafast`); absent for the primary fast tier.
   */
  serviceTier?: string;
  /** The thread to resume; absent for a fresh thread. */
  resumeThreadId?: string;
}

export function codexThreadFields(ctx: Pick<SpawnContext, "workingDirectory" | "sessionCwd" | "standingPrompt" | "config">): CodexThreadFields {
  const launchRuntimeFields = runtimeConfigToLaunchFields(hydrateRuntimeConfig(ctx.config));
  return {
    cwd: launchSessionCwd(ctx),
    developerInstructions: ctx.standingPrompt,
    ...(launchRuntimeFields.model ? { model: launchRuntimeFields.model } : {}),
    ...(launchRuntimeFields.reasoningEffort ? { reasoningEffort: launchRuntimeFields.reasoningEffort } : {}),
    fast: launchRuntimeFields.mode.kind === "fast",
    ...(launchRuntimeFields.mode.kind === "fast" && launchRuntimeFields.mode.serviceTier
      ? { serviceTier: launchRuntimeFields.mode.serviceTier }
      : {}),
    ...(ctx.config.sessionId ? { resumeThreadId: ctx.config.sessionId } : {}),
  };
}


/**
 * Codex runs exclusively on the OAR host (`agentHost/oarCodexLaunch.ts`).
 * This driver shell provides installation probing, model detection, and the
 * standing prompt while `oarOnly = true` ensures the router never sends a
 * Codex start to the legacy host.
 */
export class CodexDriver implements RuntimeDriver {
  readonly oarOnly = true as const;
  readonly id = "codex";
  readonly lifecycle = {
    kind: "persistent",
    stdin: "direct",
    inFlightWake: "steer",
  } as const;
  readonly communication = {
    chat: "slock_cli",
    runtimeControl: "none",
  } as const;
  readonly stdoutChannel = "structured_protocol" as const;
  readonly session = {
    recovery: "resume_or_fresh",
    compaction: "reported",
    compactionFailure: "does_not_stick",
  } as const;
  readonly model = {
    detectedModelsVerifiedAs: "launchable",
  } as const;
  readonly startupReadiness = "initial_turn" as const;
  readonly supportsStdinNotification = false;
  readonly busyDeliveryMode = "none" as const;
  readonly supportsNativeStandingPrompt = true;
  // A sub-agent that finishes after the turn ended is queued for the next turn, never woken.
  readonly needsWakeAfterSubagents = true;
  // Codex's `spawn_agent` (`multi_agent`, on by default) tells the model not to
  // spawn unless the user or AGENTS.md explicitly asks for sub-agents; the
  // delegation section is that ask (#proj-raft-computer:#41).
  readonly supportsSubagents = true;

  probe(): RuntimeProbeResult {
    return probeCodex();
  }

  spawn(_ctx: SpawnContext): SpawnResult {
    throw new Error("Codex runs only on the OAR host; the legacy host must never start it");
  }

  parseLine(_line: string): ParsedEvent[] {
    return [];
  }

  encodeStdinMessage(_message: string): string | null {
    return null;
  }

  buildSystemPrompt(config: AgentConfig, _agentId: string): AxSurfaceText {
    return buildCliTransportSystemPrompt(config, {
      extraCriticalRules: [],
      supportsSubagents: this.supportsSubagents,
    });
  }

  async detectModels(): Promise<RuntimeModelSourceOutcome> {
    return runtimeModelSourceOutcomeFromSet(
      await detectCodexModelsFromAppServer() ?? detectCodexModels(resolveCodexHomeRootFromEnv()),
    );
  }
}

interface CodexModelListDetectionOptions {
  env?: NodeJS.ProcessEnv;
  cwd?: string;
  timeoutMs?: number;
  /** task #1277 — probe seams and the operation-scoped cancel (`signal`) for the candidate search. */
  deps?: ProbeDeps;
}

function asNonEmptyString(value: unknown): string | null {
  return typeof value === "string" && value.trim().length > 0 ? value.trim() : null;
}

function modelListPage(result: unknown): { entries: unknown[]; nextCursor: string | null } | null {
  if (!result || typeof result !== "object") return null;
  const object = result as { data?: unknown; models?: unknown; nextCursor?: unknown };
  const entries = Array.isArray(object.data)
    ? object.data
    : Array.isArray(object.models)
      ? object.models
      : null;
  if (!entries) return null;
  return {
    entries,
    nextCursor: asNonEmptyString(object.nextCursor),
  };
}

function modelListRequestParams(cursor: string | null): Record<string, unknown> {
  return cursor ? { cursor } : {};
}

function stringArray(values: unknown[], read: (value: unknown) => string | null): string[] {
  const result: string[] = [];
  const seen = new Set<string>();
  for (const value of values) {
    const item = read(value);
    if (!item || seen.has(item)) continue;
    seen.add(item);
    result.push(item);
  }
  return result;
}

function codexReasoningEfforts(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return stringArray(value, (entry) => {
    if (typeof entry === "string") return asNonEmptyString(entry);
    if (!entry || typeof entry !== "object") return null;
    const object = entry as { reasoningEffort?: unknown; id?: unknown };
    return asNonEmptyString(object.reasoningEffort) ?? asNonEmptyString(object.id);
  });
}

/**
 * Codex's own copy for the levels it lists (`supportedReasoningEfforts`
 * objects carry `{ reasoningEffort, description }`, no name), for the levels
 * kept in `efforts`. Runtime text everyone who opens the form reads: scrubbed
 * like a start failure, then bounded (#oar-raft:#117).
 */
function codexReasoningEffortDetails(value: unknown, efforts: readonly string[]): RuntimeReasoningEffortDetail[] | undefined {
  if (!Array.isArray(value) || efforts.length === 0) return undefined;
  return sanitizeRuntimeReasoningEffortDetails(value.map((entry) => {
    if (!entry || typeof entry !== "object") return null;
    const object = entry as { reasoningEffort?: unknown; id?: unknown; description?: unknown };
    return {
      id: asNonEmptyString(object.reasoningEffort) ?? asNonEmptyString(object.id),
      description: typeof object.description === "string" ? scrubRuntimeErrorDiagnosticText(object.description) : undefined,
    };
  }), efforts);
}

function codexServiceTierIds(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return stringArray(value, (entry) => {
    if (typeof entry === "string") return asNonEmptyString(entry);
    if (!entry || typeof entry !== "object") return null;
    const object = entry as { id?: unknown; serviceTier?: unknown };
    return asNonEmptyString(object.id) ?? asNonEmptyString(object.serviceTier);
  });
}

/**
 * #wg-runtime-form:#27: the fast tiers this model offers, by name, from
 * Codex's `serviceTiers` objects (`{ id, name, description }`; the `default`
 * opt-out and the slower `flex` are not fast tiers). Reported because this Computer launches the
 * chosen one (`mode.serviceTier`); the primary tier (`priority`) first.
 */
function codexServiceTierChoices(value: unknown): RuntimeServiceTierChoice[] {
  if (!Array.isArray(value)) return [];
  const choices: RuntimeServiceTierChoice[] = [];
  for (const entry of value) {
    const object = typeof entry === "string" ? { id: entry } : entry && typeof entry === "object" ? entry as Record<string, unknown> : null;
    const id = object?.id;
    if (!isRuntimeServiceTierId(id) || CODEX_NON_FAST_SERVICE_TIERS.has(id) || choices.some((choice) => choice.id === id)) continue;
    // Codex's own copy: everyone who opens the form reads it.
    const name = runtimeServiceTierText(object!.name, 40);
    const description = runtimeServiceTierText(object!.description, 120);
    choices.push({ id, ...(name ? { name } : {}), ...(description ? { description } : {}) });
  }
  return choices.sort((a, b) => Number(b.id === CODEX_PRIMARY_FAST_SERVICE_TIER) - Number(a.id === CODEX_PRIMARY_FAST_SERVICE_TIER));
}

function codexModelInfoFromAppServer(entry: unknown): RuntimeModelInfo | null {
  if (!entry || typeof entry !== "object" || Array.isArray(entry)) return null;
  const object = entry as Record<string, unknown>;
  if (object.hidden === true) return null;

  const id = asNonEmptyString(object.id)
    ?? asNonEmptyString(object.model)
    ?? asNonEmptyString(object.slug);
  if (!id) return null;

  const label = asNonEmptyString(object.displayName)
    ?? asNonEmptyString(object.display_name)
    ?? asNonEmptyString(object.label)
    ?? id;
  const supportedReasoningEfforts = codexReasoningEfforts(object.supportedReasoningEfforts);
  // An explicit `[]` is the model saying it takes no effort, and is reported as such (the form then
  // offers none instead of falling back to the static catalog). A non-empty list none of whose
  // entries parse is malformed, not empty: it stays unreported, as an absent one does.
  const reasoningEffortsDeclared = Array.isArray(object.supportedReasoningEfforts)
    && (object.supportedReasoningEfforts.length === 0 || supportedReasoningEfforts.length > 0);
  const reasoningEffortDetails = reasoningEffortsDeclared
    ? codexReasoningEffortDetails(object.supportedReasoningEfforts, supportedReasoningEfforts)
    : undefined;
  const serviceTiers = codexServiceTierIds(object.serviceTiers);
  const additionalSpeedTiers = codexServiceTierIds(object.additionalSpeedTiers);
  const runtimeServiceTiers = serviceTiers.length > 0 ? serviceTiers : additionalSpeedTiers;
  const serviceTierChoices = codexServiceTierChoices(object.serviceTiers);
  // An explicit `[]` (or only valid non-fast tiers like `default` / `flex`) means
  // the model declares zero fast tiers, distinct from older Codex omitting the field
  // or a malformed list with no valid tier ids.
  const serviceTiersDeclared = Array.isArray(object.serviceTiers)
    && (object.serviceTiers.length === 0 || serviceTiers.some((id) => isRuntimeServiceTierId(id)));
  const reportedDefaultReasoningEffort = asNonEmptyString(object.defaultReasoningEffort);
  // A default outside the declared set would be launched as an effort the model does not take.
  const defaultReasoningEffort = reasoningEffortsDeclared
    && !supportedReasoningEfforts.includes(reportedDefaultReasoningEffort ?? "")
    ? null
    : reportedDefaultReasoningEffort;
  const defaultServiceTier = asNonEmptyString(object.defaultServiceTier);

  return {
    id,
    label,
    verified: "launchable",
    ...(reasoningEffortsDeclared ? { supportedReasoningEfforts } : {}),
    ...(reasoningEffortDetails ? { reasoningEffortDetails } : {}),
    ...(defaultReasoningEffort ? { defaultReasoningEffort } : {}),
    ...(runtimeServiceTiers.length > 0 ? { serviceTiers: runtimeServiceTiers } : {}),
    ...(serviceTiersDeclared ? { serviceTierChoices } : {}),
    ...(defaultServiceTier ? { defaultServiceTier } : {}),
  };
}

function codexModelSetFromAppServerEntries(entries: unknown[]): RuntimeModelSet | null {
  const models: RuntimeModelInfo[] = [];
  let defaultModel: string | undefined;

  for (const entry of entries) {
    const model = codexModelInfoFromAppServer(entry);
    if (!model) continue;
    models.push(model);
    if (!defaultModel && typeof entry === "object" && entry && (entry as { isDefault?: unknown }).isDefault === true) {
      defaultModel = model.id;
    }
  }

  return models.length > 0 ? { models, default: defaultModel } : null;
}

// ── task #1277: asynchronous twins of the candidate discovery above ─────────
//
// Used by the form's model detection (detectCodexModelsFromAppServer): the
// same candidates, arbitration, probe cache and rejection texts as the
// synchronous resolver, with every child (`npm root -g`, the PATH lookups,
// the app-server probe, the --version read) run through runProbeChild instead
// of execFileSync. The synchronous resolver stays for the launch path and the
// detection child until their own PRs.

async function resolveWindowsNpmRootCodexEntryAsync(deps: ProbeDeps = {}): Promise<{ entry: string | null; shim?: string; note?: string; timedOut?: true }> {
  const existsSyncFn = deps.existsSyncFn ?? existsSync;
  const runChild = deps.runProbeChildFn ?? runProbeChild;
  const env = deps.env ?? ambientProcessEnv();
  const winPath = path.win32;

  try {
    const globalRoot = (await runChild("npm", ["root", "-g"], {
      env,
      timeoutMs: CODEX_NPM_ROOT_TIMEOUT_MS,
      stderr: "ignore",
      platform: deps.platform ?? process.platform,
      signal: deps.signal,
    })).stdout.trim();
    const candidate = winPath.join(globalRoot, "@openai", "codex", "bin", "codex.js");
    // npm's global shims sit in the prefix, one level above `npm root -g`.
    const shim = winPath.join(winPath.dirname(globalRoot), "codex.cmd");
    if (existsSyncFn(candidate)) return { entry: candidate, shim: existsSyncFn(shim) ? oarRunnableShim(shim, deps) : undefined };
  } catch (error) {
    // A cancelled discovery stops here, with the runner's cleanup evidence
    // intact (an unconfirmed cleanup must not be replaced by a later, cleaner
    // error); nothing below runs on its behalf.
    if (error instanceof ProbeChildError && error.code === "ABORT_ERR") throw error;
    if ((error as { code?: unknown }).code === "ETIMEDOUT") {
      return {
        entry: null,
        timedOut: true,
        note: `npm_global discovery: \`npm root -g\` did not finish within ${CODEX_NPM_ROOT_TIMEOUT_MS} ms, so the global npm install was not searched and a Codex installed only there is not ruled out`,
      };
    }
  }

  return { entry: null };
}

async function windowsDirectCodexCandidateAsync(
  source: CodexSpawnCandidate["source"],
  command: string,
  deps: ProbeDeps,
): Promise<CodexSpawnCandidate | string> {
  try {
    const launch = await resolveWindowsDirectLaunchAsync("codex", command, [], deps);
    return {
      source,
      command: launch.command,
      argsPrefix: launch.args,
      shell: false,
      ...(launch.env ? { env: launch.env } : {}),
      ...(isWindowsBatchFile(command) && oarRunnableShim(command, deps) ? { windowsShim: command } : {}),
    };
  } catch (error) {
    if (!(error instanceof RuntimeExecutableNotFoundError)) throw error;
    return `${source} batch wrapper rejected: ${error.reason ?? "unresolved"}`;
  }
}

async function resolveExplicitCodexBinAsync(deps: ProbeDeps): Promise<ExplicitCodexBinResolution> {
  const env = deps.env ?? ambientProcessEnv();
  const raw = env[CODEX_BIN_ENV]?.trim();
  if (!raw) return { status: "unset" };

  const platform = deps.platform ?? process.platform;
  const existsSyncFn = deps.existsSyncFn ?? existsSync;

  let command: string | null = null;
  if (path.isAbsolute(raw) || /^[A-Za-z]:[\\/]/.test(raw) || raw.startsWith("\\\\")) {
    command = existsSyncFn(raw) ? raw : null;
    if (!command) return { status: "invalid", raw, reason: "path does not exist" };
  } else {
    command = await resolveCommandOnPathAsync(raw, deps);
    if (!command) return { status: "invalid", raw, reason: "not found on PATH" };
  }

  if (platform === "win32" && isWindowsSandboxRunner(command)) {
    return { status: "invalid", raw, reason: "points at a Codex sandbox helper (codex-command-runner or .sandbox-bin), not the Codex CLI" };
  }

  if (platform === "win32") {
    const direct = await windowsDirectCodexCandidateAsync("explicit_bin", command, deps);
    if (typeof direct === "string") return { status: "invalid", raw, reason: direct };
    return { status: "resolved", candidate: direct };
  }

  return { status: "resolved", candidate: { source: "explicit_bin", command, argsPrefix: [], shell: false } };
}

async function codexSpawnCandidatesAsync(deps: ProbeDeps = {}): Promise<CodexSpawnCandidateDiscovery> {
  const platform = deps.platform ?? process.platform;
  if (platform === "win32") {
    const candidates: CodexSpawnCandidate[] = [];
    const rejected: string[] = [];

    // Run `npm root -g` first, then one PATH lookup shared between the
    // sibling-`node_modules` npm fallback and the direct `path` candidate
    // (#proj-runtime:#149: avoids running `powershell.exe` twice per start).
    const npmRoot = await resolveWindowsNpmRootCodexEntryAsync(deps);
    const notes = npmRoot.note ? [npmRoot.note] : [];
    const pathLookup = await lookupCommandOnPathAsync("codex", deps);
    const lookupTiming = formatCommandLookupTiming(pathLookup.timing);
    const siblingNpm = npmRoot.entry ? null : resolveWindowsPathSiblingNpmCodexEntry(pathLookup.command, deps);
    const npmEntry = npmRoot.entry ?? siblingNpm?.entry ?? null;
    const npmShim = npmRoot.entry ? npmRoot.shim : siblingNpm?.shim;
    if (npmEntry) {
      try {
        const nodeHost = resolveNodeHostLaunch({
          env: deps.env ?? ambientProcessEnv(),
          execPath: deps.execPath,
          execIsElectron: deps.execIsElectron,
          execIsSea: deps.execIsSea,
          hasNodeRuntime: deps.hasNodeRuntime,
        });
        candidates.push({ source: "npm_global", command: nodeHost.command, argsPrefix: [...nodeHost.execArgv, npmEntry], shell: false, env: nodeHost.env, ...(npmShim ? { windowsShim: npmShim } : {}) });
      } catch (error) {
        if (!(error instanceof NodeHostUnavailableError)) throw error;
        rejected.push(`npm_global JavaScript entry rejected: ${error.kind} (host_kind=${error.hostKind})`);
      }
    }

    const { command, missReason: pathMissReason } = pathLookup;
    if (command && isWindowsSandboxRunner(command)) rejected.push(CODEX_PATH_SANDBOX_HELPER_REJECTION);
    if (command && !isWindowsSandboxRunner(command)) {
      const direct = await windowsDirectCodexCandidateAsync("path", command, deps);
      if (typeof direct === "string") rejected.push(direct);
      else candidates.push(direct);
    }

    for (const desktopEntry of windowsCodexDesktopEntries(deps)) {
      if (candidates.some((candidate) => candidate.command === desktopEntry)) continue;
      candidates.push({ source: "desktop_install", command: desktopEntry, argsPrefix: [], shell: false });
    }

    return {
      candidates,
      rejected,
      notes,
      ...(npmRoot.timedOut ? { npmTimedOut: true as const } : {}),
      ...(pathMissReason ? { pathMissReason } : {}),
      ...(lookupTiming ? { lookupTiming } : {}),
    };
  }

  const candidates: CodexSpawnCandidate[] = [];
  const pathLookup = await lookupCommandOnPathAsync("codex", deps);
  const { command: pathCommand, missReason: pathMissReason } = pathLookup;
  const lookupTiming = formatCommandLookupTiming(pathLookup.timing);
  if (pathCommand) candidates.push({ source: "path", command: pathCommand, argsPrefix: [], shell: false });

  if (platform === "darwin") {
    const existsSyncFn = deps.existsSyncFn ?? existsSync;
    for (const bundlePath of darwinDesktopCodexPaths(deps)) {
      if (!existsSyncFn(bundlePath)) continue;
      if (candidates.some((candidate) => candidate.command === bundlePath)) continue;
      candidates.push({ source: "desktop_bundle", command: bundlePath, argsPrefix: [], shell: false });
    }
  }

  return {
    candidates,
    rejected: [],
    notes: [],
    ...(pathMissReason ? { pathMissReason } : {}),
    ...(lookupTiming ? { lookupTiming } : {}),
  };
}

/** Shares `codexProbeCache` with the synchronous probe: the two can never disagree on a cached verdict. */
async function probeCodexCandidateAsync(
  candidate: CodexSpawnCandidate,
  deps: ProbeDeps = {},
  probeTimeoutMs: number = CODEX_PROBE_CHILD_TIMEOUT_MS,
): Promise<CodexProbeOutcome> {
  const runChild = deps.runProbeChildFn ?? runProbeChild;
  const platform = deps.platform ?? process.platform;
  const env = await withWindowsUserEnvironmentAsync(candidate.env ?? deps.env ?? ambientProcessEnv(), deps);
  const stat = readCandidateStat(candidate, deps);
  const cacheKey = codexCandidateCacheKey(candidate);
  const cached = readCodexProbeCache(cacheKey, stat, deps, probeTimeoutMs);
  if (cached) return cached;

  let failure: string | null = null;
  let versionFailed = false;
  let timedOut = false;
  try {
    await runChild(candidate.command, [...candidate.argsPrefix, ...CODEX_APP_SERVER_PROBE_ARGS], {
      env,
      timeoutMs: probeTimeoutMs,
      shell: candidate.shell,
      platform,
      signal: deps.signal,
    });
  } catch (error) {
    // A cancelled probe is not a verdict about the candidate: it must not be
    // classified, and above all not written to the shared cache, where it
    // would reject this candidate for every later resolution.
    if (error instanceof ProbeChildError && error.code === "ABORT_ERR") throw error;
    ({ failure, timedOut } = classifyCodexProbeError(error));
  }

  let version: string | null = null;
  if (!failure) {
    try {
      const { stdout } = await runChild(candidate.command, [...candidate.argsPrefix, "--version"], {
        env,
        // The same budget as the app-server check: a slow machine's retry must not lose its version.
        timeoutMs: probeTimeoutMs,
        shell: candidate.shell,
        platform,
        signal: deps.signal,
      });
      version = stdout.trim().split(/\r?\n/)[0] || null;
    } catch (error) {
      // Same rule for the version read: a cancel is not "unknown version".
      if (error instanceof ProbeChildError && error.code === "ABORT_ERR") throw error;
      version = null;
      versionFailed = true;
    }
  }

  writeCodexProbeCache(cacheKey, stat, deps, { failure, version, timedOut, transient: failure !== null || versionFailed, probeTimeoutMs });
  return { failure, version, timedOut };
}

async function resolveCompatibleCodexCandidateAsync(deps: ProbeDeps = {}): Promise<ReturnType<typeof resolveCompatibleCodexCandidate>> {
  const scopedDeps = withMemoizedWindowsEnvironmentAsync(deps);
  const rejected: string[] = [];
  const notes: string[] = [];

  const explicit = await resolveExplicitCodexBinAsync(scopedDeps);
  if (explicit.status === "invalid") {
    return { candidate: null, rejected: [`${CODEX_BIN_ENV}=${explicit.raw} rejected: ${explicit.reason}`], version: null, notes: [], explicitOverrideFailed: true };
  }
  if (explicit.status === "resolved") {
    const outcome = await probeCodexCandidateAsync(explicit.candidate, scopedDeps);
    const { failure, version } = outcome;
    if (failure) {
      return {
        candidate: null,
        rejected: [codexRejection(`${CODEX_BIN_ENV}=${formatCodexCandidate(explicit.candidate)}`, outcome)],
        version: null,
        notes: [],
        explicitOverrideFailed: true,
        ...(outcome.timedOut ? { allRejectionsTimedOut: true as const } : {}),
      };
    }
    notes.push(
      `using ${CODEX_BIN_ENV} override ${formatCodexCandidate(explicit.candidate)}` +
      (version ? ` (${version})` : "") +
      "; automatic PATH/desktop discovery skipped",
    );
    return { candidate: explicit.candidate, rejected: [], version, notes, explicitOverrideFailed: false };
  }

  const discovery = await codexSpawnCandidatesAsync(scopedDeps);
  rejected.push(...discovery.rejected);
  notes.push(...discovery.notes);
  let timedOutRejections = 0;
  /** Discovery order; `version` is set for a candidate whose check passed. */
  const results: Array<{ candidate: CodexSpawnCandidate; passed: boolean; version: string | null; rejection?: string }> = [];
  // Candidates are probed one after another, as the synchronous resolver does,
  // so version arbitration sees them in the same order.
  for (const candidate of discovery.candidates) {
    const outcome = await probeCodexCandidateAsync(candidate, scopedDeps);
    if (outcome.failure) {
      const rejection = codexRejection(`${candidate.source} ${formatCodexCandidate(candidate)}`, outcome);
      rejected.push(rejection);
      if (outcome.timedOut) {
        timedOutRejections += 1;
        results.push({ candidate, passed: false, version: null, rejection });
      }
      continue;
    }
    results.push({ candidate, passed: true, version: outcome.version });
  }

  // #oar-raft:#7: a timed-out candidate does not simply lose to whatever else
  // passed. One longer check each (cached, so once per failure TTL); one that
  // passes competes by version in its discovery place, as if it had passed first time.
  for (const entry of results) {
    if (entry.passed || entry.rejection === undefined) continue;
    const retry = await probeCodexCandidateAsync(entry.candidate, scopedDeps, CODEX_PROBE_RETRY_TIMEOUT_MS);
    const label = `${entry.candidate.source} ${formatCodexCandidate(entry.candidate)}`;
    const index = rejected.indexOf(entry.rejection);
    if (retry.failure) {
      if (index >= 0) rejected[index] = codexRejection(label, retry);
      if (!retry.timedOut) timedOutRejections -= 1;
      continue;
    }
    if (index >= 0) rejected.splice(index, 1);
    timedOutRejections -= 1;
    notes.push(`${label} (${retry.version ?? "unknown"}) passed a longer app-server check after timing out`);
    entry.passed = true;
    entry.version = retry.version;
  }

  let best: { candidate: CodexSpawnCandidate; version: string | null } | null = null;
  for (const { candidate, passed, version } of results) {
    if (!passed) continue;
    if (!best) {
      best = { candidate, version };
      continue;
    }
    const cmp = compareCodexVersions(version, best.version);
    if (cmp !== null && cmp > 0) {
      notes.push(
        `selected ${formatCodexCandidate(candidate)} (${version ?? "unknown"}) over ` +
        `${formatCodexCandidate(best.candidate)} (${best.version ?? "unknown"}) by version`,
      );
      best = { candidate, version };
    }
  }

  return {
    candidate: best?.candidate ?? null,
    rejected,
    version: best?.version ?? null,
    notes,
    explicitOverrideFailed: false,
    ...(discovery.pathMissReason ? { pathMissReason: discovery.pathMissReason } : {}),
    ...(discovery.npmTimedOut ? { npmTimedOut: true as const } : {}),
    ...(discovery.lookupTiming ? { lookupTiming: discovery.lookupTiming } : {}),
    ...(!best && rejected.length > 0 && timedOutRejections === rejected.length ? { allRejectionsTimedOut: true as const } : {}),
  };
}

/** task #1277 — {@link resolveCodexSpawn} off the event loop; same selection and the same error texts. */
export async function resolveCodexSpawnAsync(commandArgs: string[], deps: ProbeDeps = {}): Promise<ReturnType<typeof resolveCodexSpawn>> {
  const resolved = await resolveCompatibleCodexCandidateAsync(deps);
  const { candidate, rejected, version } = resolved;
  if (candidate) {
    return {
      command: candidate.command,
      args: [...candidate.argsPrefix, ...commandArgs],
      shell: candidate.shell,
      source: candidate.source,
      ...(candidate.env ? { env: candidate.env } : {}),
      ...(candidate.windowsShim ? { windowsShim: candidate.windowsShim } : {}),
      ...codexRejectionSummary(rejected),
      ...(version ? { version } : {}),
    };
  }

  throwUnresolvedCodexSpawn(resolved, deps);
}

export async function detectCodexModelsFromAppServer(
  options: CodexModelListDetectionOptions = {},
): Promise<RuntimeModelSet | null> {
  const env = options.env ?? ambientProcessEnv();
  const signal = options.deps?.signal;
  let launch: { command: string; args: string[]; shell: boolean; env?: NodeJS.ProcessEnv };
  try {
    // task #1277: the candidate search and probes run as bounded probe
    // children, so a form request no longer blocks the daemon on them.
    launch = await resolveCodexSpawnAsync(["app-server", "--listen", "stdio://"], { ...options.deps, env });
  } catch (error) {
    // A cancelled detection is not a verdict: the abort travels up unchanged.
    if (error instanceof ProbeChildError && error.code === "ABORT_ERR") throw error;
    return null;
  }
  if (signal?.aborted) throw new ProbeChildError("codex model detection aborted before the app-server started", { code: "ABORT_ERR" });

  return await new Promise<RuntimeModelSet | null>((resolve, reject) => {
    const timeoutMs = options.timeoutMs ?? 5000;
    const proc = spawn(launch.command, launch.args, {
      cwd: options.cwd ?? process.cwd(),
      stdio: ["pipe", "pipe", "ignore"],
      env: launch.env ?? env,
      shell: launch.shell,
      // task #1277: its own process group, so a cancel can end the whole
      // app-server tree, not only the direct child.
      detached: process.platform !== "win32",
      windowsHide: true,
    });
    let settled = false;
    const onAbort = () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      // Cancel holds the operation until the bounded tree cleanup settles; the
      // rejection says whether the exit was observed.
      void killProbeTreeAndSettle(proc).then((cleanup) => {
        reject(new ProbeChildError("codex model detection aborted", { code: "ABORT_ERR", cleanup }));
      });
    };
    signal?.addEventListener("abort", onAbort, { once: true });
    let buffer = "";
    let requestId = 0;
    let initializeRequestId: JsonRpcId | null = null;
    let modelListRequestId: JsonRpcId | null = null;
    let pageCount = 0;
    const entries: unknown[] = [];

    const finish = (result: RuntimeModelSet | null) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
      proc.kill();
      resolve(result);
    };
    const timer = setTimeout(() => finish(null), timeoutMs);

    const sendRequest = (method: string, params: Record<string, unknown>): JsonRpcId => {
      requestId += 1;
      const id = requestId;
      proc.stdin?.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n");
      return id;
    };
    const sendNotification = (method: string, params: Record<string, unknown>) => {
      proc.stdin?.write(JSON.stringify({ jsonrpc: "2.0", method, params }) + "\n");
    };
    const requestModelPage = (cursor: string | null) => {
      pageCount += 1;
      modelListRequestId = sendRequest("model/list", modelListRequestParams(cursor));
    };

    proc.once("error", () => finish(null));
    proc.once("exit", () => finish(null));
    proc.stdout?.on("data", (chunk: Buffer | string) => {
      if (settled) return;
      buffer += chunk.toString();
      for (;;) {
        const newline = buffer.indexOf("\n");
        if (newline === -1) break;
        const line = buffer.slice(0, newline).trim();
        buffer = buffer.slice(newline + 1);
        if (!line) continue;

        const message = parseCodexJsonRpcLine(line);
        if (!message || !isJsonRpcResponse(message)) continue;
        if (message.id === initializeRequestId) {
          if (!hasJsonRpcField(message, "result") || !isCompatibleInitializeResult(message.result)) {
            finish(null);
            return;
          }
          sendNotification("initialized", {});
          requestModelPage(null);
          continue;
        }

        if (message.id === modelListRequestId) {
          if (!hasJsonRpcField(message, "result")) {
            finish(null);
            return;
          }
          const page = modelListPage(message.result);
          if (!page) {
            finish(null);
            return;
          }
          entries.push(...page.entries);
          if (page.nextCursor && pageCount < 5) {
            requestModelPage(page.nextCursor);
            continue;
          }
          finish(codexModelSetFromAppServerEntries(entries));
          return;
        }
      }
    });

    initializeRequestId = sendRequest("initialize", {
      clientInfo: { name: "slock-daemon", version: "1.0.0" },
      capabilities: { experimentalApi: true },
    });
  });
}

/**
 * Codex caches its model catalog at `<CODEX_HOME>/models_cache.json` and
 * persists the selected default in `<CODEX_HOME>/config.toml`; without
 * CODEX_HOME the root is `~/.codex`. Legacy callers may still pass the OS home
 * and we fall back to `<home>/.codex`.
 */
export function detectCodexModels(home: string = resolveCodexHomeRootFromEnv()): RuntimeModelSet | null {
  let cachePath: string | null = null;
  let configPath: string | null = null;
  for (const root of codexStateRootCandidates(home)) {
    const candidate = path.join(root, "models_cache.json");
    if (existsSync(candidate)) {
      cachePath = candidate;
      configPath = path.join(root, "config.toml");
      break;
    }
  }

  if (!cachePath || !configPath) return null;

  let models: RuntimeModelInfo[] = [];
  try {
    const raw = readFileSync(cachePath, "utf8");
    const parsed = JSON.parse(raw);
    const entries = Array.isArray(parsed?.models) ? parsed.models : [];
    for (const entry of entries) {
      const slug = typeof entry?.slug === "string" ? entry.slug : null;
      if (!slug) continue;
      if (entry?.visibility && entry.visibility !== "public" && entry.visibility !== "list") continue;
      if (entry?.supported_in_api === false) continue;
      const label = typeof entry?.display_name === "string" && entry.display_name.length > 0
        ? entry.display_name
        : slug;
      models.push({ id: slug, label, verified: "launchable" });
    }
  } catch {
    return null;
  }

  if (models.length === 0) return null;

  let defaultModel: string | undefined;
  try {
    const raw = readFileSync(configPath, "utf8");
    // Minimal TOML lookup — `model = "..."` at top level (not inside a table).
    const match = raw.match(/^\s*model\s*=\s*"([^"]+)"/m);
    if (match) defaultModel = match[1];
  } catch {
    // Missing config.toml is fine; we just skip the default hint.
  }

  return { models, default: defaultModel };
}
