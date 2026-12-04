// A running Computer connection, as a test seeds it straight into an
// orchestrator's `machineConnections` (no `ready` handshake). It is what the
// server holds for a Computer at the built-in version floor: 1.0.53, with the
// capability list every daemon at or past the floor sends unconditionally on
// `ready` (computer-v1.0.53-rc.1 packages/daemon/src/core.ts, identical in
// 1.0.53; the supervisor capability is conditional and left out). A test that
// means an older or capability-less Computer says so with an override; below
// the floor that is a refused Computer.
import {
  COMPUTER_VERSION_FLOOR,
  DAEMON_CAPABILITY_INTERRUPT_TURN,
  DAEMON_CAPABILITY_RUNTIME_AUTH,
  DAEMON_CAPABILITY_RUNTIME_OUTCOME_V1,
  DAEMON_CAPABILITY_SEQUENCED_STATUS,
  DAEMON_CAPABILITY_STARTUP_READINESS,
} from "@botiverse/raft-shared";
import { REMINDER_FIRE_REQUEST_CAPABILITY } from "@botiverse/raft-shared/src/apps/reminder/protocol";

export const FLOOR_COMPUTER_VERSION = COMPUTER_VERSION_FLOOR.minVersion;

/** The rc.1 `ready` capabilities. `provider-probe:v1` has no shared constant any more; the daemon still sent it. */
export const FLOOR_READY_CAPABILITIES: readonly string[] = [
  "agent:start",
  "agent:stop",
  "agent:deliver",
  "workspace:files",
  DAEMON_CAPABILITY_SEQUENCED_STATUS,
  DAEMON_CAPABILITY_INTERRUPT_TURN,
  DAEMON_CAPABILITY_RUNTIME_AUTH,
  DAEMON_CAPABILITY_STARTUP_READINESS,
  DAEMON_CAPABILITY_RUNTIME_OUTCOME_V1,
  REMINDER_FIRE_REQUEST_CAPABILITY,
  "provider-probe:v1",
];

export interface RunningConnectionOverrides {
  /** Replaces the rc.1 list. */
  capabilities?: Iterable<string>;
  [field: string]: unknown;
}

/** The connection object; `seedRunningConnection` stores it. */
export function runningConnection(machineId: string, serverId: string, overrides: RunningConnectionOverrides = {}): Record<string, unknown> {
  const { capabilities, ...fields } = overrides;
  return {
    ws: {},
    machineId,
    serverId,
    principalKind: "computer",
    connectionEpochId: `epoch-${machineId}`,
    heartbeatTimer: null,
    runtimeAccountUsageTimer: null,
    lastPong: Date.now(),
    lastIngressAt: Date.now(),
    daemonVersion: FLOOR_COMPUTER_VERSION,
    computerVersion: FLOOR_COMPUTER_VERSION,
    capabilities: new Set<string>(capabilities ?? FLOOR_READY_CAPABILITIES),
    runtimes: [],
    runtimeVersions: {},
    migrationTransport: null,
    shutdownIntent: null,
    daemonInstanceId: null,
    ...fields,
  };
}

export function seedRunningConnection(orchestrator: object, machineId: string, serverId: string, overrides: RunningConnectionOverrides = {}): void {
  (orchestrator as { machineConnections: Map<string, unknown> }).machineConnections.set(machineId, runningConnection(machineId, serverId, overrides));
}
