// Pi external CLI driver (#proj-runtime:#124).
//
// Runs exclusively on the OAR host (`agentHost/oarGenericLaunch.ts`) against
// the user-installed `pi` CLI (`@earendil-works/pi-coding-agent >= 1.4.0`) via
// OAR subprocess RPC. Legacy in-process Pi SDK agents stay on `PiSdkDriver`
// (`pi-sdk`), and Quick Start stays on `BuiltInDriver` (`builtin`).

import type { InstallationSnapshot, ModelEntry, ModelLister, Runtime } from "@botiverse/oar";
import {
  getRuntimeProviderDisplayName,
  type AgentConfig,
  type AxSurfaceText,
  type RuntimeModelSourceOutcome,
} from "@botiverse/raft-shared";
import { loadOarRuntime } from "../oarLoader";
import { ambientProcessEnv } from "../processEnvPatch";
import { detectModelSourceViaOar } from "../runtimeModels/oarListModels";
import { buildCliTransportSystemPrompt } from "./cliTransport";
import { lookupCommandOnPath, readCommandVersion, withWindowsUserEnvironmentAsync, type ProbeDeps } from "./probe";
import type { ParsedEvent, RuntimeDriver, RuntimeProbeResult, SpawnContext, SpawnResult } from "./types";

/** Minimum external `pi` CLI version required by OAR's Pi RPC adapter (`PI_RPC_MINIMUM_VERSION`). */
export const PI_CLI_MIN_VERSION = "1.4.0";

/** Under the server's 20 s per-detection budget; leaves headroom for external `pi --mode rpc` cold startup. */
const PI_CLI_MODEL_DETECTION_DEADLINE_MS = 18_000;

export interface PiCliInstallationDeps extends ProbeDeps {
  /** Stand-in for OAR's Pi runtime (tests). */
  loadRuntime?: () => Promise<Pick<Runtime, "installation">>;
}

export interface PiCliDriverOptions {
  /** Stand-in for OAR's Pi installation behind `probeAsync` and `detectModels` (tests). */
  readInstallation?: () => Promise<InstallationSnapshot>;
  /** Stand-in for OAR's Pi model lister (tests). */
  listModels?: ModelLister;
  /** Probe seams for the synchronous `probe()` fallback (tests). */
  probeDeps?: ProbeDeps;
}

function parseStableSemverTriple(value: string | null | undefined): [number, number, number] | null {
  if (!value) return null;
  // Match OAR's `assertPiRpcVersion` (`stableOnly: true`): reject prerelease tags
  // like `1.4.0-rc.1` and unparseable version output.
  const match = value.match(/(?:^|\s)v?(\d+)\.(\d+)\.(\d+)(?:\+[0-9A-Za-z.-]+)?(?=$|\s)/);
  if (!match) return null;
  return [Number(match[1]), Number(match[2]), Number(match[3])];
}

function isPiCliVersionSupported(version: string | null | undefined): boolean {
  const actual = parseStableSemverTriple(version);
  const min = parseStableSemverTriple(PI_CLI_MIN_VERSION);
  if (!actual || !min) return false;
  for (let i = 0; i < 3; i += 1) {
    if (actual[i]! > min[i]!) return true;
    if (actual[i]! < min[i]!) return false;
  }
  return true;
}

/**
 * Formats an OAR Pi `ModelEntry` into Raft's canonical `"Model Name · Provider"`
 * label (matching `detectPiModelsFromRegistry`), so models from different
 * providers stay distinguishable in the picker.
 */
export function formatPiOarModelLabel(entry: ModelEntry): string {
  const slash = entry.id.indexOf("/");
  const providerId = entry.provider?.id ?? (slash > 0 ? entry.id.slice(0, slash) : "");
  const providerLabel = entry.provider?.displayName?.trim()
    || (providerId ? getRuntimeProviderDisplayName(providerId) : "");
  const name = entry.displayName?.trim() || (slash > 0 ? entry.id.slice(slash + 1) : entry.id);
  return providerLabel ? `${name} · ${providerLabel}` : name;
}

/**
 * External `pi` CLI as OAR finds it: `pi` on PATH plus OAR's off-PATH install
 * fallbacks (`~/.local/bin/pi`, `<agentDir>/install`, `npm prefix -g`) and
 * `>= 1.4.0` RPC version floor. On Windows, refreshes PATH from the registry
 * first so a CLI installed after the Computer started is found.
 */
export async function readPiCliInstallation(deps: PiCliInstallationDeps = {}): Promise<InstallationSnapshot> {
  const runtime = await (deps.loadRuntime ?? (() => loadOarRuntime("pi")))();
  if (!runtime.installation) throw new Error("OAR's pi runtime has no installation probe");
  const base = (deps.platform ?? process.platform) === "win32"
    ? await withWindowsUserEnvironmentAsync(deps.env ?? ambientProcessEnv(), deps)
    : deps.env;
  if (!base) return runtime.installation();
  const env: Record<string, string> = {};
  for (const [name, value] of Object.entries(base)) {
    if (value !== undefined) env[name] = value;
  }
  return runtime.installation({ env });
}

/** What the runtime inventory reports for OAR's external `pi` CLI installation. */
export async function probePiCliInstallation(
  read: () => Promise<InstallationSnapshot> = readPiCliInstallation,
): Promise<RuntimeProbeResult> {
  let installation: InstallationSnapshot;
  try {
    installation = await read();
  } catch (error) {
    const code = (error as { code?: unknown } | null)?.code;
    return {
      available: false,
      unavailableReason: "probe_failed",
      diagnostic: `Pi's installation could not be checked (\`pi --version\` or the lookup itself failed)${typeof code === "string" ? ` (${code})` : ""}.`,
    };
  }
  if (installation.kind === "not_found") return { available: false, unavailableReason: "not_installed" };
  if (installation.kind === "unsupported") {
    if (installation.code === "version_unsupported") {
      const required = installation.requiredVersion ?? PI_CLI_MIN_VERSION;
      return {
        available: false,
        unavailableReason: "unsupported_version",
        ...(installation.installedVersion ? { version: `${installation.installedVersion} (requires >= ${required})` } : {}),
      };
    }
    return {
      available: false,
      unavailableReason: "probe_failed",
      diagnostic: `Pi CLI installation is unusable (${installation.code}).`,
    };
  }
  const version = installation.via === "executable" ? installation.version ?? undefined : undefined;
  return { available: true, ...(version ? { version } : {}) };
}

async function piCliModelLister(): Promise<ModelLister> {
  const { listModels } = await loadOarRuntime("pi");
  if (!listModels) throw new Error("OAR's pi runtime has no model listing");
  return listModels;
}

/**
 * Lists models available to the user-installed `pi` CLI through OAR's RPC
 * `listModels()`, forwarding per-model thinking efforts and saved defaults.
 */
export async function detectPiCliModelSourceViaOar(
  lister?: ModelLister,
  deadlineMs: number = PI_CLI_MODEL_DETECTION_DEADLINE_MS,
  readInstallation: () => Promise<InstallationSnapshot> = readPiCliInstallation,
): Promise<RuntimeModelSourceOutcome> {
  const startedAt = Date.now();
  let installation: InstallationSnapshot;
  try {
    installation = await readInstallation();
  } catch {
    return { kind: "error", retryable: true, code: "detect_failed" };
  }
  if (installation.kind === "not_found") return { kind: "error", retryable: true, code: "runtime_not_found" };
  if (installation.kind === "unsupported" && installation.code !== "version_unsupported") {
    return { kind: "error", retryable: true, code: "detect_failed" };
  }
  if (installation.kind !== "available") return { kind: "error", retryable: true, code: "protocol_unsupported" };
  return detectModelSourceViaOar({
    lister: lister ?? await piCliModelLister(),
    installation,
    deadlineMs: Math.max(1_000, deadlineMs - (Date.now() - startedAt)),
    label: formatPiOarModelLabel,
    keepReasoningEfforts: true,
    reportDefault: true,
    onUnsupported: () => ({ kind: "error", retryable: true, code: "detect_failed" }),
  });
}

/**
 * External Pi CLI driver (`pi`). Runs exclusively on the OAR host via
 * `createPiRuntime({ execution: "subprocess", command: "pi" })`; `oarOnly = true`
 * ensures the router never sends a `pi` start to the legacy in-process SDK host.
 */
export class PiCliDriver implements RuntimeDriver {
  readonly oarOnly = true as const;
  readonly id = "pi";
  readonly supportsNativeStandingPrompt = true;
  readonly standingPromptRefreshesOnResume = true;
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
    compactionFailure: "sticks_to_session",
  } as const;
  readonly model = {
    detectedModelsVerifiedAs: "launchable" as const,
    toLaunchSpec: (modelId: string) => ({ params: { model: modelId } }),
  };
  readonly startupReadiness = "initial_turn" as const;
  readonly supportsStdinNotification = false;
  readonly busyDeliveryMode = "none" as const;

  private readonly readInstallation: () => Promise<InstallationSnapshot>;
  private readonly listModelsOverride?: ModelLister;
  private readonly probeDeps: ProbeDeps;

  constructor(options: PiCliDriverOptions = {}) {
    this.readInstallation = options.readInstallation ?? (() => readPiCliInstallation());
    this.listModelsOverride = options.listModels;
    this.probeDeps = options.probeDeps ?? {};
  }

  /**
   * Synchronous fallback probe (for callers without `detectRuntimesAsync`).
   * The primary detection round calls `probeAsync()`, which uses OAR's full
   * installation probe including off-PATH fallbacks.
   */
  probe(deps: ProbeDeps = this.probeDeps): RuntimeProbeResult {
    const { command, missReason } = lookupCommandOnPath("pi", deps);
    if (!command) {
      return { available: false, unavailableReason: missReason, diagnostic: "No Pi CLI (pi) was found on PATH." };
    }
    const version = readCommandVersion(command, [], deps);
    if (version && !isPiCliVersionSupported(version)) {
      return {
        available: false,
        unavailableReason: "unsupported_version",
        version: `${version} (requires >= ${PI_CLI_MIN_VERSION})`,
      };
    }
    return { available: true, ...(version ? { version } : {}) };
  }

  probeAsync(): Promise<RuntimeProbeResult> {
    return probePiCliInstallation(this.readInstallation);
  }

  async detectModels(): Promise<RuntimeModelSourceOutcome> {
    return detectPiCliModelSourceViaOar(this.listModelsOverride, PI_CLI_MODEL_DETECTION_DEADLINE_MS, this.readInstallation);
  }

  spawn(_ctx: SpawnContext): SpawnResult {
    throw new Error("Pi runs only on the OAR host; the legacy host must never start it");
  }

  parseLine(_line: string): ParsedEvent[] {
    return [];
  }

  encodeStdinMessage(_message: string): string | null {
    return null;
  }

  buildSystemPrompt(config: AgentConfig, _agentId: string): AxSurfaceText {
    const windowsPowerShell = process.platform === "win32";
    return buildCliTransportSystemPrompt(config, {
      extraCriticalRules: windowsPowerShell
        ? ["- Pi's `bash` tool is a compatibility name on Windows: it executes native Windows PowerShell 5.1. Use PowerShell syntax and never Bash heredocs or Unix-only commands."]
        : [],
      commandShell: windowsPowerShell ? "powershell" : "posix",
    });
  }
}
