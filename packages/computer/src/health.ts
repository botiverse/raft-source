// Per-server daemon health tracking (RFC v0.8 contract v6 §3.3 / PR-H).
//
// Repeated-crash detection: the service appends to a per-server
// `health.json` crash log on every daemon child exit; status reader
// derives the `health` enum (`ok | degraded | offline`) from recent
// crash count + daemon liveness.
//
// Crash threshold: >=3 crashes within a 60-second window → `degraded`.
// In `degraded` state, the service's restart loop skips restart
// (per v6 §3.3 "stop trying to restart") to avoid crash-restart-spin;
// after fixing the underlying issue, the user runs `raft-computer start`
// or `raft-computer restart` to clear the recovery state and try again.
//
// File format (per `health.json`):
//   {
//     "crashes": [{ "at": "2026-05-21T10:00:00Z", "exitCode": 1, "signal": null }, ...],
//     "terminalUnlinked": {
//       "at": "...",
//       "reason": "computer_machine_unlinked",
//       "serverMachineId": "cmp_...",
//       "computerVersion": "1.54.0",
//       "statusCode": 401
//     }
//   }
//
// Entries older than the crash-window are pruned on each append; the
// file grows bounded.

import { readFile, writeFile, unlink, mkdir, appendFile } from "node:fs/promises";
import { dirname } from "node:path";
import { createHash } from "node:crypto";
import type { RefusalCode } from "@botiverse/raft-shared";
import { serverHealthPath, serviceLogPath, CURRENT_SCHEMA_VERSION } from "./paths";
import { isValidServerId } from "./paths";
import type { RunnerState } from "./lib/state";
import { COMPUTER_VERSION } from "./version";

export const CRASH_WINDOW_MS = 60_000;
export const DEGRADED_THRESHOLD = 3;

export interface CrashEntry {
  at: string; // ISO timestamp
  exitCode: number | null;
  signal: string | null;
  /**
   * Set when the exit was not a crash but still counts toward the budget:
   * `external_signal` = the runner was stopped by a SIGTERM the service did
   * not send. Absent on real crashes (and on files written before this field).
   */
  reason?: "external_signal";
}

export interface FatalConfigMarker {
  at: string;
  exitCode: number | null;
  signal: string | null;
  reason: "ex_config";
}

// Closed set of 401 handshake reasons that are PERMANENT for the credential
// this runner holds: `computer_machine_unlinked` (row deleted/unlinked
// server-side) and `computer_revoked` (key matches a `computers` row whose
// `revokedAt` is set — set-once, never cleared; re-setup mints a NEW
// credential row, so this key can never authenticate again). Both must stop
// the runner instead of retrying forever. `server_not_found` is the server
// the credential belongs to having been deleted (`servers.deleted_at`): there
// is no undelete, so this credential can never authenticate again either. Its
// fix is `raft-computer detach`, not setup (deletedServerAdvice).
export type TerminalHandshakeRejectionReason =
  | "computer_machine_unlinked"
  | "computer_revoked"
  | "server_not_found";

/**
 * Classify a WS handshake rejection as terminal-for-this-credential or not.
 * Both terminal reasons exit the runner with
 * COMPUTER_MACHINE_UNLINKED_EXIT_CODE (service.ts) so `classifyRunnerExit`
 * and the supervisor's no-respawn handling stay byte-identical; the health
 * marker records which reason actually fired. Any other reason (invalid key,
 * transient auth trouble) keeps the existing reconnect behavior — a
 * transiently wrong key must not kill a healthy runner.
 */
export function classifyTerminalHandshakeRejection(
  statusCode: number,
  reason: string | null,
  code: string | null = null,
): TerminalHandshakeRejectionReason | null {
  if (statusCode !== 401) return null;
  // The listed code for a deleted server (Slock-Refusal-Code). The marker keeps
  // the reason `server_not_found`, which status and older readers know.
  if (code === ("server_deleted" satisfies RefusalCode)) return "server_not_found";
  // Handshake reasons (not 4xx bodies): the first two are listed in REFUSAL_CODES.
  // refusal-ok: server_not_found is an older Server's only signal for a deleted
  // server (today's sends server_deleted beside it); it is not listed because
  // many routes send the same code for "not a member". The reason match can go
  // once no supported Server version predates server_deleted.
  if (
    reason === ("computer_machine_unlinked" satisfies RefusalCode)
    || reason === ("computer_revoked" satisfies RefusalCode)
    || reason === "server_not_found"
  ) {
    return reason;
  }
  return null;
}

/** Whether a terminal marker says the server itself was deleted (fix: detach, not setup). */
export function isDeletedServerMarker(marker: Pick<TerminalUnlinkedMarker, "reason"> | null | undefined): boolean {
  return marker?.reason === "server_not_found";
}

/**
 * What to tell the user about a server whose terminal marker reason is
 * `server_not_found`. `label` is the server's `/<slug>`, which is what
 * `raft-computer detach` takes.
 */
export function deletedServerAdvice(label: string): string {
  return (
    `The server ${label} was deleted, so this Computer can no longer connect to it. ` +
    `Run \`raft-computer detach ${label}\` to remove it from this Computer.`
  );
}

export interface TerminalUnlinkedMarker {
  at: string;
  reason: TerminalHandshakeRejectionReason;
  /**
   * The server-issued Computer id (`runner.state.json#serverMachineId`)
   * that produced the terminal 401. Older health.json files may not carry
   * this field; readers treat those as still scoped to the current server id
   * because there is no safe identity to compare.
   */
  serverMachineId?: string;
  /**
   * `apiKeyFingerprint(key)` of the credential the server rejected (a hash,
   * never the key or a slice of it). A marker whose fingerprint differs from
   * the current attachment's key is stale: a new key was written after (or
   * while) the old runner was rejected. Absent on older files and when the
   * writer did not know the key; those fall back to `serverMachineId`.
   */
  apiKeyFingerprint?: string;
  /**
   * task #432: the version of the Computer that wrote the marker (the one the
   * server rejected). A `computer_revoked` marker from another (or an
   * unrecorded) version is stale: the server may refuse a Computer below its
   * version floor as `computer_revoked`, and an upgrade, which keeps the key
   * and the marker, must get one new handshake. Absent on markers written
   * before Computer 1.54.0.
   */
  computerVersion?: string;
  statusCode: number | null;
}

/**
 * Non-secret identity of a Computer credential: the first 16 hex chars of
 * its SHA-256. Every `sk_computer_` key shares its leading characters, so a
 * raw prefix could not tell two keys apart.
 */
export function apiKeyFingerprint(apiKey: string): string {
  return createHash("sha256").update(apiKey).digest("hex").slice(0, 16);
}

interface HealthFile {
  /**
   * On-disk schema version. Writers stamp CURRENT_SCHEMA_VERSION; readers
   * tolerate a missing value (existing deployed files have none) → treated as
   * version 1 / current. Optional so old files still type-check.
   */
  schemaVersion?: number;
  crashes: CrashEntry[];
  fatalConfig?: FatalConfigMarker;
  terminalUnlinked?: TerminalUnlinkedMarker;
}

async function readHealthFile(slockHome: string, serverId: string): Promise<HealthFile> {
  if (!isValidServerId(serverId)) return { crashes: [] };
  try {
    const raw = await readFile(serverHealthPath(slockHome, serverId), "utf8");
    const parsed = JSON.parse(raw) as unknown;
    if (parsed && typeof parsed === "object" && Array.isArray((parsed as HealthFile).crashes)) {
      // migrate-on-read: tolerate a missing `schemaVersion` (existing files
      // have none → treat as version 1 / current, do NOT reject). When
      // CURRENT_SCHEMA_VERSION is bumped (>1): when parsed.schemaVersion <
      // CURRENT_SCHEMA_VERSION, migrate the shape here before returning.
      const file = parsed as HealthFile;
      if (typeof file.schemaVersion !== "number") file.schemaVersion = CURRENT_SCHEMA_VERSION;
      return file;
    }
  } catch {
    /* missing / corrupt → empty */
  }
  return { crashes: [] };
}

async function writeHealthFile(
  slockHome: string,
  serverId: string,
  file: HealthFile,
): Promise<void> {
  const path = serverHealthPath(slockHome, serverId);
  await mkdir(dirname(path), { recursive: true });
  // Stamp the current on-disk schema version on every write.
  const stamped: HealthFile = { ...file, schemaVersion: CURRENT_SCHEMA_VERSION };
  await writeFile(path, JSON.stringify(stamped), { mode: 0o600 });
}

/**
 * Append a crash entry. Prunes entries older than the crash-window so
 * the file grows bounded. Caller passes the exit info from the child
 * exit handler.
 */
export async function recordCrash(
  slockHome: string,
  serverId: string,
  exitCode: number | null,
  signal: NodeJS.Signals | null,
  nowMs: number = Date.now(),
  reason?: CrashEntry["reason"],
): Promise<void> {
  if (!isValidServerId(serverId)) return;
  const file = await readHealthFile(slockHome, serverId);
  // Prune old entries first
  const cutoffMs = nowMs - CRASH_WINDOW_MS;
  file.crashes = file.crashes.filter((c) => {
    const t = new Date(c.at).getTime();
    return Number.isFinite(t) && t >= cutoffMs;
  });
  file.crashes.push({
    at: new Date(nowMs).toISOString(),
    exitCode,
    signal,
    ...(reason ? { reason } : {}),
  });
  await writeHealthFile(slockHome, serverId, file);
}

/**
 * Read the recent crash history (within the crash-window). Returns []
 * if file missing/corrupt.
 */
export async function readCrashHistory(
  slockHome: string,
  serverId: string,
  nowMs: number = Date.now(),
): Promise<CrashEntry[]> {
  const file = await readHealthFile(slockHome, serverId);
  const cutoffMs = nowMs - CRASH_WINDOW_MS;
  return file.crashes.filter((c) => {
    const t = new Date(c.at).getTime();
    return Number.isFinite(t) && t >= cutoffMs;
  });
}

/**
 * `true` iff the server has crossed the repeated-crash threshold
 * (>=3 crashes within 60s) OR the daemon child has fatally exited with
 * an EX_CONFIG error that the service decided not to keep retrying.
 *
 * When true, the service must skip restart per v6 §3.3, and `status`
 * must report `degraded`. Cleared by `resetHealth`.
 */
export async function isDegraded(
  slockHome: string,
  serverId: string,
  nowMs: number = Date.now(),
): Promise<boolean> {
  const file = await readHealthFile(slockHome, serverId);
  if (file.fatalConfig) return true;
  const cutoffMs = nowMs - CRASH_WINDOW_MS;
  const recent = file.crashes.filter((c) => {
    const t = new Date(c.at).getTime();
    return Number.isFinite(t) && t >= cutoffMs;
  });
  return recent.length >= DEGRADED_THRESHOLD;
}

/**
 * Mark the server as degraded due to a fatal config error (e.g. the
 * per-server daemon child exited with EX_CONFIG_EXIT_CODE because its
 * dep tree is broken). Unlike `recordCrash`, this does NOT contribute
 * to the crash budget — config errors are not crashes — but it sets a
 * separate `fatalConfig` marker that forces `isDegraded` to return true
 * regardless of crash count. Cleared by `resetHealth`.
 */
export async function markFatalConfig(
  slockHome: string,
  serverId: string,
  exitCode: number | null,
  signal: NodeJS.Signals | null,
  nowMs: number = Date.now(),
): Promise<void> {
  if (!isValidServerId(serverId)) return;
  const file = await readHealthFile(slockHome, serverId);
  file.fatalConfig = {
    at: new Date(nowMs).toISOString(),
    exitCode,
    signal,
    reason: "ex_config",
  };
  await writeHealthFile(slockHome, serverId, file);
}

/**
 * Read the fatal-config marker, if any. Used by doctor/status to
 * surface the actionable cause when the server is `degraded` for a
 * config reason rather than a crash reason.
 */
export async function readFatalConfig(
  slockHome: string,
  serverId: string,
): Promise<FatalConfigMarker | null> {
  const file = await readHealthFile(slockHome, serverId);
  return file.fatalConfig ?? null;
}

/**
 * Persist the server-side terminal unlink/deletion state. This is not
 * crash-budget `degraded`: an explicit `start`/`restart` must not clear it,
 * because retrying the old runner.state.json will only produce another 401.
 * Recovery requires moving the stale state aside and re-running setup, or,
 * for a deleted server (`server_not_found`), `raft-computer detach`. A
 * `computer_revoked` marker also stops applying once the Computer runs another
 * version (task #432): the marker records `computerVersion`, and
 * `readTerminalUnlinked` drops it after an upgrade so the new version gets one
 * handshake; a key that is still revoked just writes a new marker.
 */
export async function markTerminalUnlinked(
  slockHome: string,
  serverId: string,
  serverMachineId: string,
  statusCode: number | null = null,
  reason: TerminalHandshakeRejectionReason = "computer_machine_unlinked",
  nowMs: number = Date.now(),
  /** The key the rejected runner actually used; only its fingerprint is stored. */
  rejectedApiKey: string | null = null,
  /** The version of the Computer the server rejected (task #432); tests inject it. */
  computerVersion: string | null = COMPUTER_VERSION,
): Promise<void> {
  if (!isValidServerId(serverId)) return;
  const file = await readHealthFile(slockHome, serverId);
  file.terminalUnlinked = {
    at: new Date(nowMs).toISOString(),
    reason,
    serverMachineId,
    ...(rejectedApiKey ? { apiKeyFingerprint: apiKeyFingerprint(rejectedApiKey) } : {}),
    ...(computerVersion ? { computerVersion } : {}),
    statusCode,
  };
  await writeHealthFile(slockHome, serverId, file);
}

async function clearTerminalUnlinked(slockHome: string, serverId: string, file: HealthFile): Promise<void> {
  delete file.terminalUnlinked;
  if (file.crashes.length === 0 && !file.fatalConfig) {
    try {
      await unlink(serverHealthPath(slockHome, serverId));
    } catch {
      /* missing = already cleared */
    }
    return;
  }
  await writeHealthFile(slockHome, serverId, file);
}

/**
 * Drop the server's terminal unlink marker because a new credential for it
 * was just written (setup / attach / adopt). The marker describes the key the
 * server rejected; a freshly issued key for the same Computer and machine is
 * not that key, so the marker is stale even though `serverMachineId` matches.
 * Crash history and `fatalConfig` are kept. Returns whether a marker was
 * cleared. Idempotent; a missing health.json is a no-op. Never throws: a
 * failure is written to the service log and reported as `false`.
 */
export async function clearTerminalUnlinkedForNewCredential(
  slockHome: string,
  serverId: string,
): Promise<boolean> {
  if (!isValidServerId(serverId)) return false;
  try {
    const file = await readHealthFile(slockHome, serverId);
    if (!file.terminalUnlinked) return false;
    await clearTerminalUnlinked(slockHome, serverId, file);
    return true;
  } catch (err) {
    // Best-effort: the new credential is already on disk, so the attach or
    // adopt that wrote it must not fail here. A marker left behind is still
    // recognised as stale once it names the old key's fingerprint.
    try {
      const path = serviceLogPath(slockHome);
      await mkdir(dirname(path), { recursive: true });
      await appendFile(
        path,
        JSON.stringify({
          at: new Date().toISOString(),
          event: "terminal_unlinked_clear_failed",
          serverId,
          healthPath: serverHealthPath(slockHome, serverId),
          error: err instanceof Error ? err.message : String(err),
        }) + "\n",
      );
    } catch {
      /* logging is best-effort too */
    }
    return false;
  }
}

/**
 * Whether a marker was written by another Computer version than the running
 * one and so no longer applies (task #432). Only `computer_revoked`: a server
 * refuses a Computer below its version floor with that reason, and upgrading
 * (which keeps the key and the marker) must bring the Computer back. A marker
 * without `computerVersion` predates 1.54.0, so it is from another version.
 * `computer_machine_unlinked` and a deleted server do not depend on the
 * version and stay. An unknown current version keeps the marker.
 */
function isMarkerFromOtherComputerVersion(marker: TerminalUnlinkedMarker, currentComputerVersion: string | null): boolean {
  if (marker.reason !== "computer_revoked" || !currentComputerVersion) return false;
  return marker.computerVersion !== currentComputerVersion;
}

async function logTerminalUnlinkedVersionDrop(
  slockHome: string,
  serverId: string,
  marker: TerminalUnlinkedMarker,
  currentComputerVersion: string,
): Promise<void> {
  try {
    const path = serviceLogPath(slockHome);
    await mkdir(dirname(path), { recursive: true });
    await appendFile(
      path,
      JSON.stringify({
        at: new Date().toISOString(),
        event: "terminal_unlinked_cleared_for_version_change",
        serverId,
        reason: marker.reason,
        markerAt: marker.at,
        markerComputerVersion: marker.computerVersion ?? null,
        computerVersion: currentComputerVersion,
      }) + "\n",
    );
  } catch {
    /* logging is best-effort */
  }
}

/**
 * Read the terminal unlink marker, if any. Used by service boot, status,
 * doctor, setup, start and local history to park the stale runner instead of
 * retrying forever. Stale markers are cleared here and read as none:
 * - one for another Computer id, or for another key than `currentApiKey`;
 * - a `computer_revoked` one written by another Computer version than
 *   `currentComputerVersion` (default: this process's version), or by a
 *   Computer that did not record its version (before 1.54.0). After an upgrade
 *   the service boot then spawns the runner for one new handshake (the service
 *   log records `terminal_unlinked_cleared_for_version_change`); a key that is
 *   still refused writes a new marker with the new version and parks again.
 */
export async function readTerminalUnlinked(
  slockHome: string,
  serverId: string,
  currentServerMachineId?: string | null,
  currentApiKey?: string | null,
  options: { currentComputerVersion?: string | null } = {},
): Promise<TerminalUnlinkedMarker | null> {
  const file = await readHealthFile(slockHome, serverId);
  const marker = file.terminalUnlinked ?? null;
  const otherMachine = Boolean(
    marker?.serverMachineId && currentServerMachineId && marker.serverMachineId !== currentServerMachineId,
  );
  const otherKey = Boolean(
    marker?.apiKeyFingerprint && currentApiKey && marker.apiKeyFingerprint !== apiKeyFingerprint(currentApiKey),
  );
  if (otherMachine || otherKey) {
    await clearTerminalUnlinked(slockHome, serverId, file);
    return null;
  }
  const currentComputerVersion = options.currentComputerVersion === undefined ? COMPUTER_VERSION : options.currentComputerVersion;
  if (marker && currentComputerVersion && isMarkerFromOtherComputerVersion(marker, currentComputerVersion)) {
    await clearTerminalUnlinked(slockHome, serverId, file);
    await logTerminalUnlinkedVersionDrop(slockHome, serverId, marker, currentComputerVersion);
    return null;
  }
  return marker;
}

/**
 * Clear the crash history — user action via
 * `raft-computer start` / `raft-computer restart` after inspecting +
 * fixing the underlying issue. Idempotent: missing file is a no-op.
 *
 * Terminal unlinked state is preserved: the stale runner.state.json must
 * be moved aside before retrying.
 */
export async function resetHealth(slockHome: string, serverId: string): Promise<void> {
  if (!isValidServerId(serverId)) return;
  const existing = await readHealthFile(slockHome, serverId);
  if (existing.terminalUnlinked) {
    await writeHealthFile(slockHome, serverId, {
      crashes: [],
      terminalUnlinked: existing.terminalUnlinked,
    });
    return;
  }
  try {
    await unlink(serverHealthPath(slockHome, serverId));
  } catch {
    /* missing = already reset */
  }
}

export interface ResetRunnerHealthOutcome {
  status: "ok" | "not-found";
  previousState?: RunnerState;
  clearedCrashCount?: number;
}

/**
 * Per-runner reset — RFC v9.8 §2.4. Clears the runner's `crashHistory`
 * entries and transitions runner state `degraded → running` (logical
 * transition; per-runner state today is derived from health.json
 * conditions, so clearing them is the transition).
 *
 * Invariants (§2.4 reset semantics):
 *   - MUST NOT respawn or kill the runner process.
 *   - MUST NOT touch the runner's `state.json` outside `crashHistory`
 *     (the service's restart loop will resume on the next observed
 *     crash naturally).
 *
 * Returns `{status: "not-found"}` when the serverId is invalid (CLI
 * resolves slug → serverId before calling; an invalid id reaching here
 * means a programmer bug or hand-edited input — surface it rather than
 * silently succeeding). Missing health.json is treated as a successful
 * idempotent reset (previousState reported as `"running"`,
 * clearedCrashCount `0`).
 */
export async function resetRunnerHealth(
  slockHome: string,
  serverId: string,
  nowMs: number = Date.now(),
): Promise<ResetRunnerHealthOutcome> {
  if (!isValidServerId(serverId)) {
    return { status: "not-found" };
  }
  const wasDegraded = await isDegraded(slockHome, serverId, nowMs);
  const recent = await readCrashHistory(slockHome, serverId, nowMs);
  const previousState: RunnerState = wasDegraded ? "degraded" : "running";

  await resetHealth(slockHome, serverId);
  await emitRunnerStateTransition(
    slockHome,
    serverId,
    previousState,
    "running",
    "reset-runner",
  );

  return {
    status: "ok",
    previousState,
    clearedCrashCount: recent.length,
  };
}

/**
 * Emit a `{fromState, toState, trigger}` runner-state-changed trace to the
 * service log (RFC v9.8 §7.5 state-machine modeling discipline). Best-effort.
 * Originally called only from `resetRunnerHealth`; the supervisor loop
 * (service.ts) now drives it on every runner transition (spawn / ready /
 * exit / degrade) so the whole §3.2 transition surface is observable.
 */
export async function emitRunnerStateTransition(
  slockHome: string,
  serverId: string,
  fromState: RunnerState,
  toState: RunnerState,
  trigger: string,
): Promise<void> {
  const entry = {
    at: new Date().toISOString(),
    kind: "runner-state-changed",
    serverId,
    fromState,
    toState,
    trigger,
  };
  try {
    const path = serviceLogPath(slockHome);
    await mkdir(dirname(path), { recursive: true });
    await appendFile(path, JSON.stringify(entry) + "\n");
  } catch {
    /* best-effort — see serviceState.ts emitServiceStateTransition */
  }
}
