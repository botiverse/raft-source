import { isRuntimeRetired } from "@botiverse/raft-shared";
import { runtimeNotAllowedReason } from "../allowedRuntimes";
import type { RuntimeDriver } from "./types";
import { ClaudeDriver } from "./claude";
import { CodexDriver } from "./codex";
import { GrokDriver } from "./grok";
import { AntigravityDriver } from "./antigravity";
import { CursorDriver } from "./cursor";
import { KimiSdkDriver } from "./kimi-sdk";
import { OpenCodeDriver } from "./opencode";
import { BuiltInDriver, PiSdkDriver } from "./pi";
import { PiCliDriver } from "./piCli";
import { OarOnlyDriver } from "./oarOnly";

export type {
  RuntimeDriver,
  RuntimeBusyDeliveryReadiness,
  ParsedEvent,
  SpawnContext,
  SpawnResult,
  RuntimeSession,
  RuntimeExitInfo,
  RuntimeSendResult,
  RuntimeSessionDescriptor,
  RuntimeSessionRotationHold,
  RuntimeProviderCallSnapshot,
  RuntimeTurnAttribution,
  RuntimeStopOptions,
} from "./types";
export { createChildProcessRuntimeSession, ChildProcessRuntimeSession, RUNTIME_OOM_SCORE_ADJ } from "./runtimeSession";
export {
  allowedTranscriptRootsForRuntime,
  ensureRuntimeHomeDir,
  resolveRuntimeHomeDir,
  resolveRuntimeSessionRef,
  resolveRuntimeSessionRefDetailed,
  runtimeTranscriptHomesForConfig,
  writeRuntimeLifecycleDiagnosticRecord,
  writeRuntimeTerminalCauseRecord,
  type RuntimeLifecycleDiagnosticEvent,
  type ResolveRuntimeSessionRefOptions,
  type RuntimeSessionRefResolution,
  type RuntimeSessionResolution,
  type RuntimeTerminalCausePhase,
  type RuntimeTranscriptHomes,
} from "./runtimeArtifacts";
export {
  projectCompactionInterruptionTraceAttrs,
  projectCompactionInterruption,
  formatCompactionInterruption,
  projectStructuredRuntimeTerminalFailure,
} from "../runtimeCompactionProjection";
export {
  applyClaudeWorkerLaunchEnv,
  assertClaudeStartupPayloadWithinBudget,
  CLAUDE_CODE_ENTRYPOINT,
  CLAUDE_CUSTOM_PROVIDER_HOST_ENV_KEYS,
  CLAUDE_DISALLOWED_TOOLS,
  claudeSideQuestionProviderEnv,
  isClaudeCustomProviderConfig,
  LEGACY_CLAUDE_PROVIDER_CONFIG_DIR,
  prepareClaudeCliTransport,
  resolveClaudeCommand,
  resolveClaudeLaunchCommandAsync,
  resolveClaudeLaunchInstallationAsync,
  type ResolvedClaudeInstallation,
  shouldWarnLegacyClaudeProviderConfigDir,
  startClaudeSideQuestion,
} from "./claude";
export { buildCodexAppServerArgs, buildCodexInstructionShapeAttrs, buildCodexInstructionShapeStaticAttrs, type CodexInstructionObservationPhase, type CodexThreadRequestMethod, codexBlankFinalAnswerDiagnostic, codexCandidateTraceAttrs, codexMcpToolName, codexNotificationDiagnostics, parseCodexTelemetryEvent, CODEX_MANAGED_MCP_TOKEN_ENV, CODEX_SHELL_ENV_POLICY_SET_KEYS, codexShellEnvPolicyLaunchArgs, codexThreadFields, parseCodexJsonRpcLine, prepareCodexLaunch, resolveCodexSpawn, type CodexLaunchPreparation, type CodexThreadFields } from "./codex";
export { ANTIGRAVITY_ENV_OVERRIDES, excludeFromWorkspaceGit, prepareAntigravityEnvironment, resolveAntigravitySpawn } from "./antigravity";
export {
  isGrokNpmWindowsWrapper,
  lookupGrokCommandOnPathAsync,
  prepareGrokLaunch,
  prepareGrokLaunchEnvironment,
  readEnvCaseInsensitive,
  resolveUnpackedGrokNpmExe,
  resolveWindowsGrokHomeFromEnv,
  type GrokLaunchEnvironment,
  type GrokLaunchPlan,
} from "./grok";
export { buildPiSessionDir, buildPiSpawnEnv, detectPiModelsWithDiagnostics, type PiModelDetectionDiagnostics } from "./pi";
export {
  PI_CLI_MIN_VERSION,
  PiCliDriver,
  detectPiCliModelSourceViaOar,
  formatPiOarModelLabel,
  probePiCliInstallation,
  readPiCliInstallation,
  type PiCliDriverOptions,
  type PiCliInstallationDeps,
} from "./piCli";
export {
  decideOpenCodeSessionResume,
  ensureOpenCodeSessionRecordWritable,
  openCodeMajor,
  openCodeWorkspaceProcessEnv,
  openCodeSessionRecordPath,
  prepareOpenCodeOarEnvironment,
  readOpenCodeInstallation,
  readOpenCodeSessionRecord,
  writeOpenCodeSessionRecord,
  type OpenCodeSessionResumeDecision,
} from "./opencode";
export { isOarOnlyRuntimeId, OAR_ONLY_RUNTIMES, isOarInstallationSetupProblem, oarOnlyInstallation, prepareOarOnlyLaunchEnv, type OarOnlyRuntimeId } from "./oarOnly";

const driverFactories: Record<string, () => RuntimeDriver> = {
  builtin: () => new BuiltInDriver(),
  claude: () => new ClaudeDriver(),
  codex: () => new CodexDriver(),
  grok: () => new GrokDriver(),
  antigravity: () => new AntigravityDriver(),
  cursor: () => new CursorDriver(),
  // Kimi Code (`kimi-sdk`) is the supported Kimi runtime. Legacy `kimi`,
  // `gemini`, and `copilot` drivers are retired and refused by the server (#16830).
  "kimi-sdk": () => new KimiSdkDriver(),
  opencode: () => new OpenCodeDriver(),
  // #proj-runtime:#124: user-installed external `pi` CLI via OAR subprocess RPC.
  pi: () => new PiCliDriver(),
  // #proj-runtime:#124: deprecated in-process Pi SDK fallback for migrated legacy `pi` agents.
  "pi-sdk": () => new PiSdkDriver(),
  // Run only on the OAR host (drivers/oarOnly.ts): no legacy driver exists.
  qwen: () => new OarOnlyDriver("qwen"),
  qoder: () => new OarOnlyDriver("qoder"),
  dsh: () => new OarOnlyDriver("dsh"),
  bottega: () => new OarOnlyDriver("bottega"),
  muse: () => new OarOnlyDriver("muse"),
  devin: () => new OarOnlyDriver("devin"),
  "minimax-code": () => new OarOnlyDriver("minimax-code"),
};

/** Every runtime id `getDriver` accepts. */
export function registeredRuntimeIds(): string[] {
  return Object.keys(driverFactories);
}

/** The runtimes that are part of the Computer itself (`RuntimeDriver.shipsWithComputer`). */
export function runtimeIdsShippedWithComputer(): Set<string> {
  return new Set(registeredRuntimeIds().filter((id) => tryGetDriver(id)?.shipsWithComputer === true));
}

/** Get the driver for a runtime ID, or null if unknown or retired. */
export function tryGetDriver(runtimeId: string): RuntimeDriver | null {
  const createDriver = driverFactories[runtimeId];
  return createDriver ? createDriver() : null;
}

/**
 * Get the driver for a runtime ID. Throws if unknown, retired, or left out by
 * `RAFT_DAEMON_ALLOWED_RUNTIMES` (allowedRuntimes.ts); `tryGetDriver` is the
 * lookup that does not apply the allowlist.
 */
export function getDriver(runtimeId: string): RuntimeDriver {
  const notAllowed = runtimeNotAllowedReason(runtimeId);
  if (notAllowed) throw new Error(notAllowed);
  const driver = tryGetDriver(runtimeId);
  if (!driver) {
    if (isRuntimeRetired(runtimeId)) {
      throw new Error(`Runtime "${runtimeId}" is no longer supported. Switch this agent to a supported runtime in its settings.`);
    }
    throw new Error(`Unknown runtime: ${runtimeId}. Available: ${Object.keys(driverFactories).join(", ")}`);
  }
  return driver;
}

// The release smoke loads the kimi SDK the way a launch does (computer native build).
export { loadKimiSdk, verifyBundledKimiSdk } from "./kimi-sdk";
// The web sign-in and OAR launch for Kimi Code share the same SDK home, identity, and CLI transport env.
export { kimiCodeHostIdentity, prepareKimiCliTransport, resolveKimiHome } from "./kimi-sdk";
