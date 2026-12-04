// #140 upgrade dedupe: the service's claim on a spawned installer.
//
// The in-memory `inFlightUpgrade` (service.ts) covers an upgrade from its
// receipt to its installer's spawn. The installer then runs for minutes,
// detached, and stops and restarts this service on the way, so a second
// request in that time used to spawn a second installer, which hit the
// installer's own gate ("Another installation is running", twice in
// production, two requests 16 s apart). The spawned installer is therefore
// recorded on disk, and a later request, in this service or the next one,
// is answered `already-running` with its request id until it is over.
//
// The claim must be able to expire (Tenny, #140): it is over once any of
//   - the installer wrote its final receipt for the request (an `unresolved`
//     one is not final: a recovery worker, another process, may still run and
//     rewrite it, so the claim then holds until its deadline),
//   - the installer process is gone (pid not alive) and no `unresolved` receipt says otherwise,
//   - INSTALLER_CLAIM_TTL_MS passed since the spawn (covers a reused pid and
//     an installer stuck forever; the Server's request deadline is the same),
// and an unreadable or malformed file is no claim. Nothing here ever blocks
// for longer than that deadline.
import { createHash } from "node:crypto";
import { existsSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { writeDurableTextFile } from "./durableFile";
import { computerDir } from "./paths";

/** As the Server's request deadline (UPGRADE_REQUEST_DEADLINE_MS) and REMOTE_UPGRADE_FAILURE_WATCH_MS. */
export const INSTALLER_CLAIM_TTL_MS = 30 * 60 * 1000;

export interface InstallerClaim {
  requestId: string;
  targetVersion?: string;
  channel?: string;
  installerPid: number;
  spawnedAtMs: number;
  deadlineAtMs: number;
}

export interface InstallerClaimDeps {
  now?: () => number;
  /** Whether the installer process still exists (tests). */
  pidAlive?: (pid: number) => boolean;
}

export function installerClaimPath(slockHome: string): string {
  return join(computerDir(slockHome), "installer", "in-flight-upgrade.json");
}

function receiptPath(slockHome: string, requestId: string): string {
  return join(computerDir(slockHome), "installer", "receipts", `${createHash("sha256").update(requestId).digest("hex")}.json`);
}

/** Signal 0 checks existence only; EPERM means it exists under another user. */
export function processAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

export async function writeInstallerClaim(slockHome: string, input: Omit<InstallerClaim, "deadlineAtMs" | "spawnedAtMs">, deps: InstallerClaimDeps = {}): Promise<InstallerClaim> {
  const spawnedAtMs = (deps.now ?? Date.now)();
  const claim: InstallerClaim = { ...input, spawnedAtMs, deadlineAtMs: spawnedAtMs + INSTALLER_CLAIM_TTL_MS };
  await writeDurableTextFile(installerClaimPath(slockHome), JSON.stringify(claim));
  return claim;
}

/** The request's receipt: absent, final, or `unresolved` (exit 3; rust/report.rs). Unreadable counts as final. */
function receiptState(slockHome: string, requestId: string): "none" | "final" | "unresolved" {
  const path = receiptPath(slockHome, requestId);
  if (!existsSync(path)) return "none";
  try {
    const receipt = JSON.parse(readFileSync(path, "utf8")) as { outcome?: unknown; exitCode?: unknown };
    return receipt.outcome === "unresolved" || receipt.exitCode === 3 ? "unresolved" : "final";
  } catch {
    return "final";
  }
}

function parseClaim(raw: string): InstallerClaim | null {
  try {
    const value = JSON.parse(raw) as Partial<InstallerClaim>;
    if (typeof value.requestId !== "string" || !value.requestId) return null;
    if (!Number.isSafeInteger(value.installerPid) || value.installerPid! <= 0) return null;
    if (!Number.isFinite(value.spawnedAtMs) || !Number.isFinite(value.deadlineAtMs)) return null;
    return {
      requestId: value.requestId,
      ...(typeof value.targetVersion === "string" ? { targetVersion: value.targetVersion } : {}),
      ...(typeof value.channel === "string" ? { channel: value.channel } : {}),
      installerPid: value.installerPid!,
      spawnedAtMs: value.spawnedAtMs!,
      // Never longer than the TTL, whatever the file says.
      deadlineAtMs: Math.min(value.deadlineAtMs!, value.spawnedAtMs! + INSTALLER_CLAIM_TTL_MS),
    };
  } catch {
    return null;
  }
}

/**
 * The spawned installer's claim while it still holds, else null; a claim
 * that no longer holds is removed. Synchronous (one small file, a signal-0
 * probe): the service's busy check for a prefetch is synchronous.
 */
export function readLiveInstallerClaim(slockHome: string, deps: InstallerClaimDeps = {}): InstallerClaim | null {
  const path = installerClaimPath(slockHome);
  let raw: string;
  try {
    raw = readFileSync(path, "utf8");
  } catch {
    return null;
  }
  const claim = raw.length <= 4096 ? parseClaim(raw) : null;
  const now = (deps.now ?? Date.now)();
  // A spawn time in the future (a clock set back) is not trusted.
  const inTime = claim !== null && now < claim.deadlineAtMs && claim.spawnedAtMs <= now + 60_000;
  const receipt = inTime ? receiptState(slockHome, claim!.requestId) : "final";
  const live = inTime
    && receipt !== "final"
    && (receipt === "unresolved" || (deps.pidAlive ?? processAlive)(claim!.installerPid));
  if (live) return claim;
  try { rmSync(path, { force: true }); } catch { /* the next read tries again */ }
  return null;
}
