import {
  DAEMON_CAPABILITY_RUNTIME_HOST_OAR,
  DAEMON_CAPABILITY_RUNTIME_HOST_OAR_CURSOR,
} from "@botiverse/raft-shared";

export interface ServerRuntimeAvailabilityContext {
  /**
   * Whether `agent_runtime_oar_cursor` is enabled for this Server and the
   * Computer advertises both `runtime-host:oar` and `runtime-host:oar:cursor`.
   */
  readonly cursorOarAvailable?: boolean;
  /**
   * #proj-runtime:#124: true when this Computer does not advertise
   * `DAEMON_CAPABILITY_RUNTIME_PI_SDK` yet — its reported `"pi"` runtime IS the
   * in-process Pi SDK driver, and the Server translates `"pi-sdk"` -> `"pi"` on
   * the wire.
   */
  readonly legacyPiSdkCompat?: boolean;
}

/**
 * Single copy of the rule for when a Computer can run Cursor through OAR
 * without `cursor-agent` on PATH (#proj-runtime:#116): the server flag
 * `agent_runtime_oar_cursor` is enabled and the Computer advertises both
 * `runtime-host:oar` and `runtime-host:oar:cursor`.
 */
export function isCursorOarAvailableForComputer(input: {
  cursorOarFlagEnabled: boolean;
  hasCapability: (capability: string) => boolean;
}): boolean {
  return input.cursorOarFlagEnabled
    && input.hasCapability(DAEMON_CAPABILITY_RUNTIME_HOST_OAR)
    && input.hasCapability(DAEMON_CAPABILITY_RUNTIME_HOST_OAR_CURSOR);
}

/**
 * Single source of truth for "can this Computer run this runtime for this
 * Server":
 * - `cursor` is available when reported in `reportedRuntimes`, OR when
 *   `context.cursorOarAvailable` is true (`agent_runtime_oar_cursor` on for
 *   this Server and the Computer advertises both `runtime-host:oar` and
 *   `runtime-host:oar:cursor`).
 * - Every other runtime requires being reported in `reportedRuntimes`.
 */
export function computerSupportsRuntimeForServer(
  reportedRuntimes: readonly string[] | null | undefined,
  runtime: string,
  context?: ServerRuntimeAvailabilityContext,
): boolean {
  if (runtime === "cursor" && context?.cursorOarAvailable === true) {
    return true;
  }
  if (
    runtime === "pi-sdk"
    && context?.legacyPiSdkCompat === true
    && Array.isArray(reportedRuntimes)
    && reportedRuntimes.includes("pi")
  ) {
    return true;
  }
  return Array.isArray(reportedRuntimes) && reportedRuntimes.includes(runtime);
}

/**
 * Effective runtimes a Computer can run for this Server, derived from the same
 * rule as `computerSupportsRuntimeForServer`. Always keeps `null` when the
 * Computer has not reported runtimes yet so callers preserve "unknown" /
 * `runtime_unconfirmed` for non-Cursor runtimes; callers that need a Cursor
 * answer on an unreported Computer check `computerSupportsRuntimeForServer`
 * directly.
 */
export function effectiveMachineRuntimesForServer(
  reportedRuntimes: readonly string[] | null | undefined,
  context?: ServerRuntimeAvailabilityContext,
): string[] | null {
  if (!Array.isArray(reportedRuntimes)) {
    return null;
  }
  const out = [...reportedRuntimes];
  if (computerSupportsRuntimeForServer(reportedRuntimes, "cursor", context) && !out.includes("cursor")) {
    out.push("cursor");
  }
  if (computerSupportsRuntimeForServer(reportedRuntimes, "pi-sdk", context) && !out.includes("pi-sdk")) {
    out.push("pi-sdk");
  }
  return out;
}
