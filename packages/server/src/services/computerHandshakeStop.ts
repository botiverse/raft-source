import { COMPUTER_VERSION_STOP_REFUSED_FEATURE_FLAG_KEY, isComputerSemver } from "@botiverse/raft-shared";
import { computerVersionFloor } from "./computerVersionFloorService";

/**
 * #432: the `/daemon/connect` handshake stop for Computers refused below the
 * built-in version floor (docs/operations/computer-version-floor.md,
 * "Stopping old Computers at the handshake").
 *
 * Behind the global flag COMPUTER_VERSION_STOP_REFUSED_FEATURE_FLAG_KEY
 * (default off). On, a machine that is "stopped" (stoppedRefusedMachine) is
 * answered 401 with a reason Computers 1.0.4-1.0.52 and 1.0.x daemons take as
 * final, unless the upgrade request names a supported Computer version in
 * COMPUTER_VERSION_HANDSHAKE_HEADER.
 */

/**
 * The Computer version on the `/daemon/connect` upgrade request (node lower-
 * cases header names). Sent by the daemon from Computer 1.54.0 (PR
 * "handshake-version-retry", as shared RAFT_COMPUTER_VERSION_HANDSHAKE_HEADER
 * "Raft-Computer-Version"; keep the two equal, or switch to the shared one
 * once both PRs landed); older Computers send only Authorization.
 */
export const COMPUTER_VERSION_HANDSHAKE_HEADER = "raft-computer-version";

/**
 * #432 readiness: on every `/daemon/connect` auth span, whether the upgrade
 * carried the version header and its value (trimmed, at most 64 characters),
 * so before the stop flag goes on the traces show 1.54.0+ Computers arriving
 * with it through every entry (beside `request_host_class` and
 * `handshake.ingress`).
 */
export function handshakeComputerVersionTraceAttrs(header: string | string[] | undefined): Record<string, string | boolean> {
  const raw = (Array.isArray(header) ? header[0] : header)?.trim();
  if (!raw) return { "handshake.computer_version_header_present": false };
  return { "handshake.computer_version_header_present": true, "handshake.computer_version": raw.slice(0, 64) };
}

/** Env: days without an accepted connection before a version-refused machine is stopped. */
export const COMPUTER_VERSION_STOP_REFUSED_AFTER_DAYS_ENV = "COMPUTER_VERSION_STOP_REFUSED_AFTER_DAYS";
export const DEFAULT_COMPUTER_VERSION_STOP_REFUSED_AFTER_DAYS = 7;
const DAY_MS = 24 * 60 * 60 * 1000;

/** N in days: a positive number from the env, else the default (7). */
export function readStopRefusedAfterMs(env: NodeJS.ProcessEnv = process.env): number {
  const raw = env[COMPUTER_VERSION_STOP_REFUSED_AFTER_DAYS_ENV]?.trim();
  const days = raw ? Number(raw) : NaN;
  return (Number.isFinite(days) && days > 0 ? days : DEFAULT_COMPUTER_VERSION_STOP_REFUSED_AFTER_DAYS) * DAY_MS;
}

/** The machine row fields the handshake auth already loaded. */
export interface HandshakeStopMachineRow {
  versionRefusedAt?: Date | null;
  computerVersion?: string | null;
  lastHeartbeat?: Date | null;
  createdAt?: Date | null;
}

/**
 * Whether the machine is "stopped": refused below the floor (versionRefusedAt
 * set and the stored version still refused; none counts as refused, as for
 * machineKeyVersionRefused) and no accepted connection for `afterMs`.
 *
 * "Last accepted connection" is `last_heartbeat`, with no migration: it is
 * written only by a `pong` handled on a live connection
 * (agentOrchestrator queueMachineHeartbeat, written in a batch within 5 s). A refused ready parks its socket
 * and the parked socket's frames are never handled, so a refused connection
 * does not move it; an accepted one (which also clears versionRefusedAt) does
 * within a heartbeat. A machine that never heartbeat counts from its
 * creation, so a new machine is not stopped before `afterMs` either. A pong
 * that lands before a refused ready only makes the machine look more recent
 * (not stopped), never the other way.
 */
export function stoppedRefusedMachine(row: HandshakeStopMachineRow, nowMs: number, afterMs: number): boolean {
  if (!row.versionRefusedAt) return false;
  if (!computerVersionFloor.refusesAtConnect(row.computerVersion)) return false;
  const lastAcceptedMs = Math.max(row.lastHeartbeat?.getTime() ?? -Infinity, row.createdAt?.getTime() ?? -Infinity);
  if (!Number.isFinite(lastAcceptedMs)) return false;
  return nowMs - lastAcceptedMs >= afterMs;
}

/**
 * The machine list's `versionRefusedAt` for a machine (a projection, never
 * written). A stopped machine (stoppedRefusedMachine, with the flag on) makes
 * no more refused connects, so its stored refusal time stops moving and the
 * web's reinstall notice and Notification Center `computer-reinstall` entry
 * (both: a refusal within COMPUTER_VERSION_REFUSED_RECENTLY_MS, 7 days) would
 * end 7 days later although the Computer is stopped precisely because it is
 * too old. So while it is stopped and offline its refusal is listed as current
 * (`nowMs`, the list's own now), and refusedComputerVersionOf reads it the
 * same way: every web bundle, older Desktop builds included, keeps the
 * notice with no web change. It ends when a supported `ready` clears
 * versionRefusedAt (the stop is then over too). Otherwise the stored time.
 */
export function listedVersionRefusedAt(
  status: "online" | "offline",
  row: HandshakeStopMachineRow,
  nowMs: number,
  stop: { enabled: boolean; afterMs: number },
): Date | null {
  const stored = row.versionRefusedAt ?? null;
  if (!stop.enabled || status === "online" || !stoppedRefusedMachine(row, nowMs, stop.afterMs)) return stored;
  return new Date(nowMs);
}

/** The handshake header's version when it is a SemVer at or above the built-in floor, else null. */
export function supportedHandshakeComputerVersion(header: string | string[] | undefined): string | null {
  const raw = (Array.isArray(header) ? header[0] : header)?.trim();
  if (!raw || raw.length > 64 || !isComputerSemver(raw)) return null;
  return computerVersionFloor.refusesAtConnect(raw) ? null : raw;
}

/**
 * The stop's metric/trace label, from the key kind and the daemon version on
 * the row. Only a Computer key and a legacy key of a 1.x daemon are stopped
 * (they take the 401 as final). A legacy key of a 0.x daemon (0.72.12 never
 * stops, so a 401 every <=30 s would be worse than today's parked socket) or
 * of an unknown daemon version (not sure it stops) is exempt: it goes on as
 * today and is only counted (`exempt_*`).
 */
export type HandshakeStopOutcome = "computer_key" | "legacy_daemon_1x" | "exempt_daemon_0x" | "exempt_daemon_unknown";

export function handshakeStopOutcome(principalKind: string, daemonVersion: string | null | undefined): HandshakeStopOutcome {
  if (principalKind === "computer") return "computer_key";
  const major = daemonVersion?.trim().match(/^(\d+)\./)?.[1];
  if (major === "0") return "exempt_daemon_0x";
  if (major !== undefined && Number(major) >= 1) return "legacy_daemon_1x";
  return "exempt_daemon_unknown";
}

export function handshakeStopExempt(outcome: HandshakeStopOutcome): boolean {
  return outcome === "exempt_daemon_0x" || outcome === "exempt_daemon_unknown";
}

/**
 * The global flag, through the 30 s global flag read cache (forgotten at once
 * on a flag change). Missing, off or unreadable: off. Read only for a machine
 * that is already stopped by its row, so ordinary connects never read it.
 */
export async function isComputerVersionStopRefusedEnabled(): Promise<boolean> {
  try {
    const [{ evaluateGlobalFeatureFlag }, { cachedGlobalFlagEvaluation }] = await Promise.all([
      import("./featureFlagService"),
      import("./featureFlagReadCache"),
    ]);
    const answer = await cachedGlobalFlagEvaluation(COMPUTER_VERSION_STOP_REFUSED_FEATURE_FLAG_KEY, async () => {
      const evaluation = await evaluateGlobalFeatureFlag(COMPUTER_VERSION_STOP_REFUSED_FEATURE_FLAG_KEY);
      return { enabled: evaluation.enabled, variant: evaluation.variant ?? null };
    });
    return answer.enabled;
  } catch {
    return false;
  }
}
