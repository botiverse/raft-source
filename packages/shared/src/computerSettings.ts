// Settings people give a Computer on its page (`daemons.computer_settings`,
// jsonb, one key each). Read by key: a key that is missing or not in its
// shape reads as unset, and never costs the other keys. Written by key only
// (the server's computerSettingsService.ts), never by the daemon.

import { getRuntimeInfo } from "./runtimeCatalog";

export interface ComputerSettings {
  /**
   * Worker v1 step 2: the runtimes this Computer's agents' Workers may use
   * besides their own (each a Raft runtime id, sorted, de-duplicated). Unset
   * or empty: none, a Worker runs only on its parent's runtime.
   */
  workerRuntimes?: string[];
}

/** At most this many runtimes in `workerRuntimes` (more than Raft has). */
export const COMPUTER_SETTINGS_WORKER_RUNTIMES_MAX = 64;

/** A runtime id a Computer setting may name: one Raft runs (the runtime catalog), as spelled there (`kimi-sdk`). */
export function isComputerSettingsRuntimeId(value: unknown): value is string {
  return typeof value === "string" && /^[a-z0-9][a-z0-9_-]{0,31}$/.test(value) && getRuntimeInfo(value) !== undefined;
}

/**
 * The runtime ids of a `workerRuntimes` value, sorted and de-duplicated, or
 * null when it is not a list of known runtime ids (at most
 * COMPUTER_SETTINGS_WORKER_RUNTIMES_MAX).
 */
export function readComputerSettingsWorkerRuntimes(value: unknown): string[] | null {
  if (!Array.isArray(value) || value.length > COMPUTER_SETTINGS_WORKER_RUNTIMES_MAX) return null;
  if (!value.every(isComputerSettingsRuntimeId)) return null;
  return [...new Set(value)].sort();
}

/** `computer_settings` as stored: each known key in its shape, else left out. */
export function readComputerSettings(value: unknown): ComputerSettings {
  if (!value || typeof value !== "object" || Array.isArray(value)) return {};
  const raw = value as Record<string, unknown>;
  const workerRuntimes = readComputerSettingsWorkerRuntimes(raw.workerRuntimes);
  return workerRuntimes ? { workerRuntimes } : {};
}

/**
 * What the machine list (GET /api/servers/:id/machines) says about the
 * runtimes Workers may use on a Computer (the server's
 * computerSettingsService.ts). Absent on older servers.
 */
export interface MachineWorkerRuntimesFields {
  /** The runtimes turned on for Workers here (runtime ids). */
  workerRuntimesTurnedOn?: string[];
  /** Whether this viewer may change them: the server's own decision (decideWorkerRuntimesChange). */
  canChangeWorkerRuntimes?: boolean;
  /** Who can: `owner_or_admin` (its owner, or an owner/admin) or `any_member` (a Public Computer). */
  workerRuntimesChangeBy?: "owner_or_admin" | "any_member";
}
