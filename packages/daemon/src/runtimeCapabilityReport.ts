// #proj-runtime:#94: what this Computer reports in `ready.runtimeCapabilities`
// (docs/contracts/runtime-capabilities.md §2): for each runtime detected in the
// same frame, the host routes (`legacy` / `oar`) it can actually run here and
// the picker capabilities each route has.

import {
  DAEMON_CAPABILITY_RUNTIME_HOST_OAR,
  DAEMON_CAPABILITY_RUNTIME_HOST_OAR_CLAUDE,
  DAEMON_CAPABILITY_RUNTIME_HOST_OAR_CODEX,
  DAEMON_CAPABILITY_RUNTIME_HOST_OAR_CURSOR,
  DAEMON_CAPABILITY_RUNTIME_HOST_OAR_GROK,
  DAEMON_CAPABILITY_RUNTIME_HOST_OAR_GROK_WIN32,
  DAEMON_CAPABILITY_RUNTIME_HOST_OAR_KIMI,
  DAEMON_CAPABILITY_RUNTIME_HOST_OAR_OPENCODE,
  DAEMON_CAPABILITY_RUNTIME_HOST_OAR_OPENCODE_WIN32,
  DAEMON_CAPABILITY_RUNTIME_HOST_OAR_PI,
  RUNTIME_RAFT_CAPABILITIES_BY_HOST,
} from "@botiverse/raft-shared";
import type { ReportedRuntimeHostCapabilities, RuntimeCapabilityHostRoute, RuntimeCapabilityRecord } from "@botiverse/raft-shared";
import { isOarRuntimeSupportedOnPlatform, isVerifiedGrokCli, OAR_HOSTED_RUNTIMES } from "./agentHost/oarAgentHost";
import { isOarOpencodeVersion } from "./agentHost/oarOpencodeLaunch";
import { getDriver } from "./drivers/index";

/** What decides which `runtime-host:oar*` capabilities this daemon advertises. */
export interface OarHostFacts {
  oarHostEnabled: boolean;
  platform: NodeJS.Platform;
  /** `cursorSdkAvailable()` (oarLoader.ts): the SDK can run now (on a SEA: the pinned install is verified). Gates Cursor's claims in `ready.runtimeCapabilities`. */
  cursorSdkAvailable: boolean;
  /**
   * `cursorSdkAdvertised()` (oarLoader.ts): gates `runtime-host:oar:cursor`.
   * On a Linux SEA it holds before the SDK is installed, so the server flag
   * can route the first start, which installs it (runtimeNative/cursorSdk.ts).
   * Absent: `cursorSdkAvailable` (older callers).
   */
  cursorSdkAdvertised?: boolean;
  /** `piRpcAvailable({ platform })` (oarLoader.ts). */
  piRpcAvailable: boolean;
  /** `isKimiNativeSupportedTarget()` (runtimeNative/kimiNative.ts): gates `runtime-host:oar:kimi`. */
  kimiNativeSupportedTarget?: boolean;
  /** `isKimiNativeReady()` (runtimeNative/kimiNative.ts): gates Kimi KAP claims in `ready.runtimeCapabilities`. */
  kimiNativeReady?: boolean;
}

/** The per-runtime `runtime-host:oar:<id>` capability, for runtimes that have one. */
const OAR_RUNTIME_HOST_CAPABILITY: Readonly<Record<string, string>> = {
  codex: DAEMON_CAPABILITY_RUNTIME_HOST_OAR_CODEX,
  grok: DAEMON_CAPABILITY_RUNTIME_HOST_OAR_GROK,
  cursor: DAEMON_CAPABILITY_RUNTIME_HOST_OAR_CURSOR,
  opencode: DAEMON_CAPABILITY_RUNTIME_HOST_OAR_OPENCODE,
  pi: DAEMON_CAPABILITY_RUNTIME_HOST_OAR_PI,
  claude: DAEMON_CAPABILITY_RUNTIME_HOST_OAR_CLAUDE,
  "kimi-sdk": DAEMON_CAPABILITY_RUNTIME_HOST_OAR_KIMI,
};

/**
 * The `runtime-host:oar*` capabilities of the ready frame (RFC 060). The ready
 * frame's capability list and `runtimeCapabilityReport` both read this, so a
 * reported `oar` route never disagrees with what the Server routes on.
 */
export function oarRuntimeHostCapabilities(facts: OarHostFacts): string[] {
  if (!facts.oarHostEnabled) return [];
  return [
    DAEMON_CAPABILITY_RUNTIME_HOST_OAR,
    DAEMON_CAPABILITY_RUNTIME_HOST_OAR_CODEX,
    // Grok on the OAR host: Linux/macOS advertise `runtime-host:oar:grok` (`agent_runtime_oar_grok`);
    // Windows advertises `runtime-host:oar:grok:win32` behind `agent_runtime_oar_grok_windows` (#proj-raft-computer:#152).
    facts.platform === "win32"
      ? DAEMON_CAPABILITY_RUNTIME_HOST_OAR_GROK_WIN32
      : DAEMON_CAPABILITY_RUNTIME_HOST_OAR_GROK,
    // #oar-raft:#10: Cursor through the SDK, Linux only: the SDK installed beside the daemon, or on a SEA
    // a supported target even before the pinned SDK is installed (so the flag can trigger the install).
    ...((facts.cursorSdkAdvertised ?? facts.cursorSdkAvailable) ? [DAEMON_CAPABILITY_RUNTIME_HOST_OAR_CURSOR] : []),
    // OpenCode on the OAR host: Linux/macOS run default-on (`runtime-host:oar:opencode`);
    // Windows advertises `runtime-host:oar:opencode:win32` behind `agent_runtime_oar_opencode_windows` (#oar-raft:#64).
    facts.platform === "win32"
      ? DAEMON_CAPABILITY_RUNTIME_HOST_OAR_OPENCODE_WIN32
      : DAEMON_CAPABILITY_RUNTIME_HOST_OAR_OPENCODE,
    // #oar-raft:#48, #oar-raft:#64: Pi via OAR subprocess RPC, Linux/macOS/Windows outside SEA/Electron builds.
    ...(facts.piRpcAvailable ? [DAEMON_CAPABILITY_RUNTIME_HOST_OAR_PI] : []),
    // #oar-raft:#48, #oar-raft:#64: Claude Code via OAR generic launch path (Linux/macOS/Windows).
    DAEMON_CAPABILITY_RUNTIME_HOST_OAR_CLAUDE,
    // #oar-raft:#65, #oar-raft:#66: Kimi Code via OAR KAP on pinned native targets (even before download so flag can trigger install).
    ...(facts.kimiNativeSupportedTarget ? [DAEMON_CAPABILITY_RUNTIME_HOST_OAR_KIMI] : []),
  ];
}

/**
 * Runtimes that start sub-agents without declaring `supportsSubagents` (that
 * flag means "render the delegation section of the standing prompt"), by host
 * route: on the legacy host Kimi Code reports them from its own `subagent.*`
 * events (drivers/kimi-sdk.ts); on the OAR host Grok, Kimi Code (KAP), Qwen Code,
 * Qoder and DeepSeek Harness report them as OAR tasks (agentHost/oarTaskActivity.ts;
 * Grok and DSH through OAR's `nested` attribution). Add a runtime here only
 * with the code that reports its sub-agents.
 */
export const SUBAGENTS_FROM_EVENTS: Readonly<Record<RuntimeCapabilityHostRoute, ReadonlySet<string>>> = {
  legacy: new Set(["kimi-sdk"]),
  oar: new Set(["grok", "kimi-sdk", "qwen", "qoder", "dsh", "muse"]),
};

/** Whether the OAR host can run `runtimeId` on this Computer, at the version this ready detected. */
export function oarRouteAvailable(
  runtimeId: string,
  facts: OarHostFacts,
  oarCapabilities: readonly string[],
  version: string | undefined,
): boolean {
  if (!facts.oarHostEnabled || !OAR_HOSTED_RUNTIMES.has(runtimeId)) return false;
  if (!isOarRuntimeSupportedOnPlatform(runtimeId, facts.platform)) return false;
  const capability = runtimeId === "opencode" && facts.platform === "win32"
    ? DAEMON_CAPABILITY_RUNTIME_HOST_OAR_OPENCODE_WIN32
    : runtimeId === "grok" && facts.platform === "win32"
      ? DAEMON_CAPABILITY_RUNTIME_HOST_OAR_GROK_WIN32
      : OAR_RUNTIME_HOST_CAPABILITY[runtimeId];
  if (capability !== undefined && !oarCapabilities.includes(capability)) return false;
  // The version/readiness gates of OarAgentHost: below them the start is handed to the legacy driver.
  if (runtimeId === "grok" && !isVerifiedGrokCli(version)) return false;
  if (runtimeId === "opencode" && !isOarOpencodeVersion(version)) return false;
  // #oar-raft:#65: do not claim Kimi KAP capabilities before the pinned native binary is verified ready.
  if (runtimeId === "kimi-sdk" && !facts.kimiNativeReady) return false;
  // Nor Cursor's before the SDK can run (on a SEA: before the pinned install is verified).
  if (runtimeId === "cursor" && !facts.cursorSdkAvailable) return false;
  return true;
}

/**
 * The capability record of one host route of a runtime, from what the daemon
 * declares for it. The internal sub-record has no live source on the daemon
 * yet, so it is the shared default table's for that route (when it has one).
 */
export function runtimeRouteCapabilities(runtimeId: string, route: RuntimeCapabilityHostRoute): RuntimeCapabilityRecord {
  const driver = getDriver(runtimeId);
  const shared = RUNTIME_RAFT_CAPABILITIES_BY_HOST[runtimeId]?.[route];
  return {
    // Legacy: the driver's busy delivery. OAR: the launch's busy delivery
    // follows OAR's answer for the installation (`steer`), which a ready's
    // detection does not carry, so the shared table's OAR value (kept equal to
    // the launches by drivers/runtimeCapabilities.test.ts); never claimed without one.
    midTurnSteering: route === "legacy" ? driver.busyDeliveryMode !== "none" : shared?.midTurnSteering === true,
    subagents: driver.supportsSubagents === true || SUBAGENTS_FROM_EVENTS[route].has(runtimeId),
    // The OAR host plans with the driver's compaction declaration too (oarAgentHost.ts);
    // OAR-only drivers declare OAR's answer (oarSessionCompactionReporting, kept in lockstep by test).
    compactionReported: driver.session.compaction === "reported",
    ...(shared?.internal ? { internal: shared.internal } : {}),
  };
}

export interface RuntimeCapabilityReportInput {
  /** The runtime ids of the same ready frame (`ready.runtimes`). */
  runtimes: readonly string[];
  /** The same frame's `ready.runtimeVersions`. */
  runtimeVersions: Readonly<Record<string, string>>;
  oarHost: OarHostFacts;
}

/**
 * `ready.runtimeCapabilities` for one inventory-carrying ready frame. The
 * Server drops entries for runtimes outside that frame's `runtimes`, so only
 * those are reported. A runtime with no route runnable here is left out.
 */
export function runtimeCapabilityReport(input: RuntimeCapabilityReportInput): Record<string, ReportedRuntimeHostCapabilities> {
  const oarCapabilities = oarRuntimeHostCapabilities(input.oarHost);
  const report: Record<string, ReportedRuntimeHostCapabilities> = {};
  for (const runtimeId of input.runtimes) {
    let driver;
    try {
      driver = getDriver(runtimeId);
    } catch {
      continue;
    }
    // A driver marked `oarOnly` (Codex after its legacy driver was retired, the OAR-only runtimes) has no legacy route.
    const legacy = driver.oarOnly ? undefined : runtimeRouteCapabilities(runtimeId, "legacy");
    const oar = oarRouteAvailable(runtimeId, input.oarHost, oarCapabilities, input.runtimeVersions[runtimeId])
      ? runtimeRouteCapabilities(runtimeId, "oar")
      : undefined;
    if (!legacy && !oar) continue;
    report[runtimeId] = { ...(legacy ? { legacy } : {}), ...(oar ? { oar } : {}) };
  }
  return report;
}
