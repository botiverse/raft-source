// #140: a Computer downloads its next upgrade while it is idle, so clicking
// Upgrade later needs no large download.
//
// The Server decides what and when: it sends `computer:upgrade:prefetch`
// with the exact target the upgrade policy would pick, only to a Computer
// that advertises COMPUTER_CAPABILITY_UPGRADE_PREFETCH_V1, behind
// COMPUTER_UPGRADE_PREFETCH_FEATURE_FLAG_KEY. It sends it on `ready` and
// again every hour while the Computer stays connected, each time at the
// Computer's own offset in the hour (computerUpgradePrefetchOffsetMs), so a
// release does not make every Computer download at once.
//
// The Computer service downloads the installer, its support file and the
// Computer package into its installer cache and runs nothing. It acts only
// when idle and answers nothing: a failure is traced and the next push tries
// again. An older Computer never gets the frame (no capability); an older
// Server never sends it.

/** The Computer's service can prefetch an upgrade (`computer:upgrade:prefetch`). Declared in `ready` only when it can. */
export const COMPUTER_CAPABILITY_UPGRADE_PREFETCH_V1 = "computer:upgrade-prefetch-v1";

/** Server → Computer: download `targetVersion`'s upgrade while idle; run nothing. No reply. */
export interface ComputerUpgradePrefetchMessage {
  type: "computer:upgrade:prefetch";
  /** Exact SemVer the web upgrade would install now (the broadcast policy's target). */
  targetVersion: string;
}

/** The Server sends the push again this often while a Computer stays connected. */
export const COMPUTER_UPGRADE_PREFETCH_INTERVAL_MS = 60 * 60_000;

/**
 * When in each hour this Computer's push goes out: 0 to just under 60
 * minutes, the same for a machine id every time (FNV-1a), so pushes after a
 * release or a Server deploy spread over the hour.
 */
export function computerUpgradePrefetchOffsetMs(machineId: string): number {
  let hash = 0x811c9dc5;
  for (let i = 0; i < machineId.length; i++) {
    hash ^= machineId.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return hash % COMPUTER_UPGRADE_PREFETCH_INTERVAL_MS;
}

// ---------------------------------------------------------------------------
// Out of disk space (#140 design §8).
//
// Two sources, one code:
//   - the installer's receipt code `disk_full` (raft-computer-installer#91:
//     ENOSPC/EDQUOT and Windows 112/39/1295 while preparing or downloading),
//     reason "This computer is out of disk space. Free up some space, then
//     try again. Nothing was changed.";
//   - the Computer service's own refusal before it starts the installer,
//     when the free space is below computerUpgradeDiskNeededBytes: reason
//     formatComputerUpgradeDiskFullReason, which also says how much is needed
//     and how much is left.
// The Server keeps the code on the request's reason and gives the web a
// `disk_full` failure hint. It never retries one by itself: the next try
// fails the same way until someone frees space.
// ---------------------------------------------------------------------------

/** Installer receipt code, and the code of the Computer's own refusal, for a full disk. */
export const COMPUTER_UPGRADE_DISK_FULL_CODE = "disk_full";

const MIB = 1024 * 1024;
/** Room for the installer's own files on top of the unpacked package and its copies. */
export const COMPUTER_UPGRADE_DISK_HEADROOM_BYTES = 200 * MIB;

/**
 * The free space a real upgrade needs before the Computer starts the
 * installer: the package four times over (download, decoded binary, staged
 * candidate, previous version kept for rollback) plus headroom. About 800 MB
 * for today's ~150 MB package.
 */
export function computerUpgradeDiskNeededBytes(packageBytes: number): number {
  return Math.max(0, Math.ceil(packageBytes)) * 4 + COMPUTER_UPGRADE_DISK_HEADROOM_BYTES;
}

/** Sizes in the refusal text are decimal MB, as the Computer page shows disks. */
const MB = 1000 * 1000;

function megabytesLabel(bytes: number): string {
  return `${Math.max(1, Math.ceil(bytes / MB))} MB`;
}

/**
 * The Computer's refusal text for a full disk. Sizes are whole decimal MB,
 * rounded up (at least 1 MB, so the sentence never says "0 MB").
 */
export function formatComputerUpgradeDiskFullReason(input: { neededBytes: number; freeBytes: number }): string {
  return `This computer is out of disk space: the upgrade needs about ${megabytesLabel(input.neededBytes)} free, ${megabytesLabel(input.freeBytes)} is left. Free up some space, then click Upgrade again. Nothing was changed.`;
}

const DISK_FULL_SIZES = /\bthe upgrade needs about (\d{1,9}) MB free, (\d{1,9}) MB is left\b/u;

/**
 * `upgradeRequest.diskFull` on a failed web upgrade that ran out of disk
 * space; null otherwise. Its own field, not a `failureHint` reason: a web
 * bundle that predates it ignores the field and shows the generic failure
 * (a hint it does not know would get the systemd-unit copy). The sizes only
 * when the Computer's refusal said them.
 */
export interface ComputerUpgradeDiskFull {
  neededBytes?: number;
  freeBytes?: number;
}

/** The sizes in a formatComputerUpgradeDiskFullReason text (bytes, whole MB), else null: the installer's own text names none. */
export function parseComputerUpgradeDiskFullSizes(reason: string): { neededBytes: number; freeBytes: number } | null {
  const match = DISK_FULL_SIZES.exec(reason);
  if (!match) return null;
  return { neededBytes: Number(match[1]) * MB, freeBytes: Number(match[2]) * MB };
}

// ---------------------------------------------------------------------------
// On the Computer (#140 PR 5). The runner that got the frame waits until its
// agents are quiet, then asks its service to prefetch over the service IPC
// (`upgrade-prefetch`); the service downloads and runs nothing. The runner
// records the result as the trace event COMPUTER_UPGRADE_PREFETCH_EVENT.
// ---------------------------------------------------------------------------

/**
 * A prefetch target that may become a path (`prefetch/<version>/`,
 * `sidecars/<version>/`): an exact SemVer 2.0.0 version as the installer's
 * `upgrade --version` parser takes it (no leading zero in a numeric
 * identifier), at most 64 characters, only `[0-9A-Za-z.+-]`. Both the runner
 * and the service check it.
 */
export function isComputerUpgradePrefetchVersion(value: unknown): value is string {
  if (typeof value !== "string" || value.length > 64) return false;
  const match = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?(?:\+([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?$/u.exec(value);
  if (!match) return false;
  return !(match[4] ?? "").split(".").some((part) => /^0\d+$/u.test(part));
}

/** The runner's trace event for one prefetch (attributes: ComputerUpgradePrefetchResult in snake_case). */
export const COMPUTER_UPGRADE_PREFETCH_EVENT = "computer.upgrade.prefetch";

/** Prefetch only with at least this much free space; else `skipped` / `low_disk`. */
export const COMPUTER_UPGRADE_PREFETCH_MIN_FREE_BYTES = 2 * 1024 * MIB;

/**
 * Why a prefetch did nothing or stopped:
 *   cached — everything was already downloaded and verified;
 *   low_disk — less than COMPUTER_UPGRADE_PREFETCH_MIN_FREE_BYTES free;
 *   not_idle — the agents were never quiet long enough within the give-up window;
 *   busy — an upgrade or another service operation was under way (the runner waits and asks again);
 *   already_running — another prefetch was running (the try-lock);
 *   not_newer — the target is not newer than this Computer;
 *   invalid_version — the target is not an exact version;
 *   privacy_mode — this Computer runs in privacy mode.
 */
export type ComputerUpgradePrefetchReason =
  | "cached"
  | "low_disk"
  | "not_idle"
  | "busy"
  | "already_running"
  | "not_newer"
  | "invalid_version"
  | "privacy_mode";

/** The service's answer to `upgrade-prefetch`, and what the runner traces. */
export interface ComputerUpgradePrefetchResult {
  outcome: "ok" | "skipped" | "failed";
  reason?: ComputerUpgradePrefetchReason;
  /** A failure's fixed code (`prefetch_download_failed`, `prefetch_checksum_mismatch`, ...). */
  errorCode?: string;
  /** Bytes downloaded by this prefetch (0 when everything was cached). */
  bytes: number;
  durationMs: number;
  targetVersion: string;
  /**
   * The last transfer of each download that sent a request, in the
   * installer's line format: `cf-ray <id>, HTTP <status>, <n> bytes received,
   * <t> ms`, `no cf-ray, HTTP …`, or `no response, <n> bytes received, <t> ms`.
   * The status and cf-ray are those of the final response, after redirects.
   */
  installerDownload?: string;
  sidecarDownload?: string;
  candidateDownload?: string;
}
