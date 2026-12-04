// #140: download the next upgrade ahead of time, while the machine is idle,
// so clicking Upgrade later needs no large download. The Computer service
// does it on its runner's `prefetch` request (the runner waited for quiet
// agents first; packages/daemon computerUpgradePrefetch.ts). It downloads and
// verifies three things and executes none of them:
//   - the installer binary, through installerCommand (the same Hands lookup,
//     proxy and checksum as an upgrade), into installer/bin/<target>/<sha>/;
//   - the support file, as the bare installer/sidecars/<version>/photon_rs_bg.wasm
//     (never its identity.json: the installer writes that once it accepts it);
//   - the Computer package, into installer/prefetch/<version>/<sha256>, where
//     <sha256> is the digest of the bytes the release transfers (its gzip
//     when it has one).
// The installer's contract for these files is raft-computer-installer
// rust/prefetch.rs (#91): at upgrade time it checks the cached package against
// the manifest it fetches from Hands, and K checks it again before using it.
// Nothing here is trusted by it, so a bad file only costs a download.
//
// Every file is written to a temporary name inside its own directory and
// renamed into place, so a file under its final name is complete. One target
// is kept: after a prefetch succeeds, other versions under prefetch/ and other
// installer binaries under bin/<target>/ are removed. Each download is tried
// once; a failure is reported, and the Server's next push tries again.

import { createHash, randomBytes } from "node:crypto";
import { lstat, mkdir, open, readdir, rename, rm } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import {
  computerUpgradeDiskNeededBytes,
  COMPUTER_UPGRADE_PREFETCH_MIN_FREE_BYTES,
  isComputerUpgradePrefetchVersion,
  type ComputerUpgradePrefetchResult,
} from "@botiverse/raft-shared";
import { compareComputerVersions } from "./computerVersionOrder";
import { installerCommand, type InstallerDownloadStats } from "./externalInstaller";
import { computerDir, resolveRaftHome } from "./paths";
import { computerFetch } from "./proxy";
import { transferLine } from "./transferLine";
import { COMPUTER_VERSION } from "./version";

/** raft-computer-installer config.rs SIDECAR_NAME. */
export const PREFETCH_SIDECAR_NAME = "photon_rs_bg.wasm";
const MANIFEST_MAX_BYTES = 1024 * 1024;
/** A download that receives nothing for this long is given up. */
const DOWNLOAD_IDLE_TIMEOUT_MS = 60_000;
/** No single download takes longer than this. */
const DOWNLOAD_TOTAL_TIMEOUT_MS = 30 * 60_000;
/** An installer binary resolved this recently may belong to an installer still running. */
export const INSTALLER_BINARY_IN_USE_MS = 24 * 60 * 60_000;

export interface PrefetchFileIdentity {
  url: string;
  sha256: string;
  size: number;
}

/** What Hands says one exact release is made of, for this platform (raft-computer-installer source.rs Manifest). */
export interface PrefetchManifest {
  version: string;
  releaseId: string;
  raw: PrefetchFileIdentity;
  gzip: PrefetchFileIdentity | null;
  sidecar: PrefetchFileIdentity;
}

export class PrefetchError extends Error {
  /** The download's last transfer in the installer's line format, when one was attempted. */
  constructor(readonly code: string, message: string, readonly transfer?: string) {
    super(`${code}: ${message}`);
  }
}

type FetchFn = typeof computerFetch;

export interface PrefetchEnvironment {
  env?: NodeJS.ProcessEnv;
  platform?: NodeJS.Platform;
  arch?: string;
  fetchFn?: FetchFn;
  now?: () => number;
}

/** Hands' names for this machine (installer config.rs platform()); null on a platform the installer does not serve. */
export function handsPlatform(platform: NodeJS.Platform, arch: string): { os: string; arch: string } | null {
  const os = platform === "darwin" ? "darwin" : platform === "linux" ? "linux" : platform === "win32" ? "win32" : null;
  const handsArch = arch === "x64" ? "x64" : arch === "arm64" ? "arm64" : null;
  if (!os || !handsArch || (os === "win32" && handsArch !== "x64")) return null;
  return { os, arch: handsArch };
}

function handsOrigin(env: NodeJS.ProcessEnv): { origin: URL; app: string } {
  // The installer's own settings (config.rs RAFT_COMPUTER_HANDS_ORIGIN / _APP), so both ask the same Hands.
  const origin = new URL(env.RAFT_COMPUTER_HANDS_ORIGIN || "https://hands.build");
  const app = env.RAFT_COMPUTER_HANDS_APP || "raft-computer-cli";
  if (!["http:", "https:"].includes(origin.protocol) || origin.username || origin.password || origin.search || origin.hash) {
    throw new PrefetchError("prefetch_invalid_hands_origin", "the Hands origin is not a plain http(s) URL");
  }
  // source.rs Source::new: ASCII letters, digits, `-` and `_`.
  if (!/^[A-Za-z0-9_-]{1,128}$/u.test(app)) throw new PrefetchError("prefetch_invalid_hands_origin", "the Hands app name is not a slug");
  return { origin, app };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** One file of the release, held to the installer's rules (source.rs FileIdentity::representation). */
function fileIdentity(value: unknown, origin: URL, expectedPath: string, expectedQuery: string | null): PrefetchFileIdentity {
  if (!isRecord(value) || typeof value.download_url !== "string" || typeof value.sha256 !== "string" || typeof value.size_bytes !== "number") {
    throw new PrefetchError("prefetch_release_invalid", "a release file has no identity");
  }
  let url: URL;
  try { url = new URL(value.download_url); } catch { throw new PrefetchError("prefetch_release_invalid", "a release file URL is not a URL"); }
  const query = url.search ? url.search.slice(1) : null;
  if (url.origin !== origin.origin || url.pathname !== expectedPath || query !== expectedQuery || url.username || url.password || url.hash
    || !/^[0-9a-fA-F]{64}$/u.test(value.sha256) || !Number.isSafeInteger(value.size_bytes) || value.size_bytes <= 0) {
    throw new PrefetchError("prefetch_release_invalid", "a release file does not belong to the selected release");
  }
  return { url: url.href, sha256: value.sha256.toLowerCase(), size: value.size_bytes };
}

/**
 * The exact release `targetVersion` for this machine, from Hands' update
 * check, as the installer's `upgrade --version` resolves it (source.rs
 * Source::select with a requested version). A redirect off the Hands host,
 * a non-2xx answer or a document that does not match fails.
 */
export async function resolvePrefetchManifest(targetVersion: string, options: PrefetchEnvironment & { timeoutMs?: number } = {}): Promise<PrefetchManifest> {
  const env = options.env ?? process.env;
  if (!isComputerUpgradePrefetchVersion(targetVersion)) throw new PrefetchError("prefetch_invalid_version", "the target is not an exact version");
  const target = handsPlatform(options.platform ?? process.platform, options.arch ?? process.arch);
  if (!target) throw new PrefetchError("prefetch_unsupported_platform", "the installer does not serve this platform");
  const { origin, app } = handsOrigin(env);
  const url = new URL(`${origin.href.replace(/\/$/u, "")}/public/v2/apps/${app}/updates/check`);
  for (const [key, value] of [["product_type", "cli-binary"], ["current_version", "0.0.0"], ["current_version_code", "0"], ["platform", target.os], ["arch", target.arch], ["version", targetVersion]] as const) {
    url.searchParams.append(key, value);
  }
  let body: unknown;
  try {
    const response = await (options.fetchFn ?? computerFetch)(url.href, {
      signal: AbortSignal.timeout(options.timeoutMs ?? 30_000),
      headers: { accept: "application/json" },
    });
    const finalHost = response.url ? new URL(response.url).host : origin.host;
    if (finalHost !== origin.host) {
      await response.body?.cancel();
      throw new PrefetchError("prefetch_release_redirected", `the network redirected the release lookup to ${finalHost}`);
    }
    if (!response.ok) {
      await response.body?.cancel();
      throw new PrefetchError("prefetch_release_unavailable", `HTTP ${response.status}`);
    }
    body = JSON.parse(await readCapped(response, MANIFEST_MAX_BYTES));
  } catch (error) {
    if (error instanceof PrefetchError) throw error;
    if (error instanceof SyntaxError) throw new PrefetchError("prefetch_release_invalid", "the release document is not JSON");
    throw new PrefetchError("prefetch_release_unavailable", error instanceof Error ? error.name : "network error");
  }
  if (!isRecord(body) || !isRecord(body.release) || !isRecord(body.artifact)) throw new PrefetchError("prefetch_release_invalid", "not a release document");
  const release = body.release;
  const artifact = body.artifact;
  if (body.update_available !== true || release.version !== targetVersion
    || artifact.platform !== target.os || artifact.arch !== target.arch
    || typeof release.id !== "string" || !/^[A-Za-z0-9-]{1,128}$/u.test(release.id)) {
    throw new PrefetchError("prefetch_release_invalid", "Hands answered for another release or platform");
  }
  const releasePath = `/dl/${app}/releases/${release.id}/${target.os}-${target.arch}`;
  return {
    version: targetVersion,
    releaseId: release.id,
    raw: fileIdentity(artifact, origin, releasePath, null),
    gzip: artifact.gzip == null ? null : fileIdentity(artifact.gzip, origin, `${releasePath}.gz`, null),
    sidecar: fileIdentity(artifact.photon_wasm, origin, releasePath, "kind=photon-wasm"),
  };
}

/** The body as text, read chunk by chunk and refused past `maximum` bytes (source.rs json()). */
async function readCapped(response: Awaited<ReturnType<FetchFn>>, maximum: number): Promise<string> {
  if (!response.body) return "";
  const reader = response.body.getReader();
  const blocks: Uint8Array[] = [];
  let size = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > maximum) throw new PrefetchError("prefetch_release_invalid", "the release document is too large");
      blocks.push(value);
    }
  } finally {
    await reader.cancel().catch(() => undefined);
  }
  return Buffer.concat(blocks, size).toString("utf8");
}

/** The representation the installer's K transfers (prefetch.rs transfer()): the gzip when there is one. */
export function prefetchTransfer(manifest: PrefetchManifest): PrefetchFileIdentity {
  return manifest.gzip ?? manifest.raw;
}

export function installerDir(slockHome: string): string {
  return join(computerDir(slockHome), "installer");
}

export function prefetchPackagePath(slockHome: string, manifest: PrefetchManifest): string {
  return join(installerDir(slockHome), "prefetch", manifest.version, prefetchTransfer(manifest).sha256);
}

export function prefetchSidecarPath(slockHome: string, version: string): string {
  return join(installerDir(slockHome), "sidecars", version, PREFETCH_SIDECAR_NAME);
}

/** A regular file (not a link) of exactly `expected`'s size and digest. */
async function isVerifiedFile(path: string, expected: PrefetchFileIdentity): Promise<boolean> {
  try {
    const info = await lstat(path);
    if (!info.isFile() || info.size !== expected.size) return false;
    const hash = createHash("sha256");
    const handle = await open(path, "r");
    try {
      for await (const chunk of handle.createReadStream()) hash.update(chunk as Buffer);
    } finally {
      await handle.close().catch(() => undefined);
    }
    return hash.digest("hex") === expected.sha256;
  } catch {
    return false;
  }
}

/**
 * Download `expected` to `destination` once: streamed to a temporary file in
 * the same directory, size-capped, hashed, then renamed. A file of another
 * size or digest is never renamed into place. Returns the bytes received and
 * the transfer line; a failure carries the line too.
 */
export async function downloadVerified(
  expected: PrefetchFileIdentity,
  destination: string,
  options: { fetchFn?: FetchFn; now?: () => number; idleTimeoutMs?: number; totalTimeoutMs?: number } = {},
): Promise<{ bytes: number; transfer: string }> {
  const now = options.now ?? Date.now;
  const startedAt = now();
  const directory = dirname(destination);
  await mkdir(directory, { recursive: true, mode: 0o700 });
  const temporary = join(directory, `.${basename(destination)}.${randomBytes(6).toString("hex")}.part`);
  const controller = new AbortController();
  const total = setTimeout(() => controller.abort(new Error("TimeoutError")), options.totalTimeoutMs ?? DOWNLOAD_TOTAL_TIMEOUT_MS);
  let idle: ReturnType<typeof setTimeout> | null = null;
  const armIdle = () => {
    if (idle) clearTimeout(idle);
    idle = setTimeout(() => controller.abort(new Error("stalled")), options.idleTimeoutMs ?? DOWNLOAD_IDLE_TIMEOUT_MS);
  };
  let status: number | null = null;
  let cfRay: string | null = null;
  let received = 0;
  const line = () => transferLine({ status, cfRay, bytes: received, elapsedMs: now() - startedAt });
  let renamed = false;
  try {
    armIdle();
    let response: Awaited<ReturnType<FetchFn>>;
    try {
      response = await (options.fetchFn ?? computerFetch)(expected.url, {
        signal: controller.signal,
        headers: { "user-agent": "raft-computer-prefetch" },
      });
    } catch (error) {
      throw new PrefetchError("prefetch_download_failed", error instanceof Error ? error.message : "no response", line());
    }
    // After redirects: the final response's status and cf-ray.
    status = response.status;
    cfRay = response.headers.get("cf-ray");
    if (!response.ok || !response.body) {
      await response.body?.cancel().catch(() => undefined);
      throw new PrefetchError("prefetch_download_failed", `HTTP ${response.status}`, line());
    }
    const hash = createHash("sha256");
    const file = await open(temporary, "wx", 0o600);
    try {
      const reader = response.body.getReader();
      try {
        for (;;) {
          let chunk: ReadableStreamReadResult<Uint8Array>;
          try {
            chunk = await reader.read();
          } catch (error) {
            throw new PrefetchError("prefetch_download_failed", error instanceof Error ? error.message : "the transfer broke off", line());
          }
          if (chunk.done) break;
          armIdle();
          received += chunk.value.byteLength;
          if (received > expected.size) throw new PrefetchError("prefetch_download_too_large", `more than ${expected.size} bytes`, line());
          hash.update(chunk.value);
          await file.write(chunk.value);
        }
      } finally {
        await reader.cancel().catch(() => undefined);
      }
      await file.sync();
    } finally {
      await file.close().catch(() => undefined);
    }
    if (received !== expected.size || hash.digest("hex") !== expected.sha256) {
      throw new PrefetchError("prefetch_checksum_mismatch", `${received} bytes that do not match the release`, line());
    }
    await rename(temporary, destination);
    renamed = true;
    return { bytes: received, transfer: line() };
  } catch (error) {
    if (error instanceof PrefetchError) throw error;
    const code = (error as NodeJS.ErrnoException | null)?.code;
    // ENOSPC/EDQUOT while writing: the disk filled up under the download.
    if (code === "ENOSPC" || code === "EDQUOT") throw new PrefetchError("prefetch_disk_full", code, line());
    throw new PrefetchError("prefetch_write_failed", code ?? (error instanceof Error ? error.message : "write failed"), line());
  } finally {
    clearTimeout(total);
    if (idle) clearTimeout(idle);
    if (!renamed) await rm(temporary, { force: true }).catch(() => undefined);
  }
}

/** Remove this module's temporary files (`.<name>.<random>.part`) from `directory`. */
async function removeTemporaries(directory: string): Promise<void> {
  let entries: string[];
  try { entries = await readdir(directory); } catch { return; }
  await Promise.all(entries.filter((name) => /^\..+\.[0-9a-f]{12}\.part$/u.test(name)).map((name) => rm(join(directory, name), { force: true }).catch(() => undefined)));
}

/**
 * Installer binaries other than `keep` in installer/bin/<target>/, except
 * one resolved within INSTALLER_BINARY_IN_USE_MS (installerCommand touches
 * its directory each time): an installer launched from it may still be
 * running, and on Linux it copies itself from that path.
 */
async function removeOldInstallerBinaries(directory: string, keep: string, now: number): Promise<void> {
  let entries: string[];
  try { entries = await readdir(directory); } catch { return; }
  await Promise.all(entries.filter((name) => name !== keep).map(async (name) => {
    const path = join(directory, name);
    try {
      if (now - (await lstat(path)).mtimeMs < INSTALLER_BINARY_IN_USE_MS) return;
      await rm(path, { recursive: true, force: true });
    } catch { /* held open (Windows) or gone: next time */ }
  }));
}

/** Remove every entry of `directory` but `keep` (errors ignored: a file another process holds stays). */
async function removeAllBut(directory: string, keep: string): Promise<void> {
  let entries: string[];
  try { entries = await readdir(directory); } catch { return; }
  await Promise.all(entries.filter((name) => name !== keep).map((name) => rm(join(directory, name), { recursive: true, force: true }).catch(() => undefined)));
}

export interface PrefetchUpgradeInput extends PrefetchEnvironment {
  slockHome?: string;
  targetVersion: string;
  /** Free bytes where the installer keeps its files (the runner reads them); null when unknown. */
  diskAvailableBytes: number | null;
  /** The installer binary (installerCommand: resolves, downloads and verifies; runs nothing). Tests replace it. */
  resolveInstaller?: (stats: InstallerDownloadStats) => Promise<{ command: string }>;
  /**
   * Whether old cache entries may be removed now: false once an upgrade or
   * another service operation started while this prefetch ran (its installer
   * may be about to use one of them).
   */
  mayPrune?: () => boolean;
}

/**
 * Prefetch `targetVersion`. Never throws: every outcome is the result. The
 * caller holds the try-lock and has checked that no upgrade or other service
 * operation is under way.
 */
export async function prefetchUpgrade(input: PrefetchUpgradeInput): Promise<ComputerUpgradePrefetchResult> {
  const now = input.now ?? Date.now;
  const startedAt = now();
  const env = input.env ?? process.env;
  const slockHome = input.slockHome ?? resolveRaftHome(env);
  const targetVersion = input.targetVersion;
  let bytes = 0;
  const transfers: Pick<ComputerUpgradePrefetchResult, "installerDownload" | "sidecarDownload" | "candidateDownload"> = {};
  const done = (result: Omit<ComputerUpgradePrefetchResult, "bytes" | "durationMs" | "targetVersion">): ComputerUpgradePrefetchResult => ({
    ...result, bytes, durationMs: now() - startedAt, targetVersion, ...transfers,
  });
  if (!isComputerUpgradePrefetchVersion(targetVersion)) return done({ outcome: "skipped", reason: "invalid_version" });
  try {
    if (compareComputerVersions(targetVersion, COMPUTER_VERSION) <= 0) return done({ outcome: "skipped", reason: "not_newer" });
  } catch {
    return done({ outcome: "skipped", reason: "invalid_version" });
  }
  if (input.diskAvailableBytes !== null && input.diskAvailableBytes < COMPUTER_UPGRADE_PREFETCH_MIN_FREE_BYTES) {
    return done({ outcome: "skipped", reason: "low_disk" });
  }
  try {
    const manifest = await resolvePrefetchManifest(targetVersion, input);
    // The installer binary: the same resolution and cache an upgrade uses.
    const installerStats: InstallerDownloadStats = {};
    let installer: { command: string };
    try {
      installer = await (input.resolveInstaller ?? ((stats) => installerCommand([], env, input.platform ?? process.platform, input.arch ?? process.arch, stats)))(installerStats);
    } finally {
      bytes += installerStats.bytes ?? 0;
      if (installerStats.transfer) transfers.installerDownload = installerStats.transfer;
    }
    // The package first: the installer's cleanup keeps a newer support file
    // only while prefetch/<version>/ exists, so the support file comes second.
    const packagePath = prefetchPackagePath(slockHome, manifest);
    const packageCached = await isVerifiedFile(packagePath, prefetchTransfer(manifest));
    if (!packageCached) {
      try {
        const downloaded = await downloadVerified(prefetchTransfer(manifest), packagePath, input);
        bytes += downloaded.bytes;
        transfers.candidateDownload = downloaded.transfer;
      } catch (error) {
        if (error instanceof PrefetchError && error.transfer) transfers.candidateDownload = error.transfer;
        throw error;
      }
    }
    const sidecarPath = prefetchSidecarPath(slockHome, manifest.version);
    const sidecarCached = await isVerifiedFile(sidecarPath, manifest.sidecar);
    if (!sidecarCached) {
      try {
        const sidecar = await downloadVerified(manifest.sidecar, sidecarPath, input);
        bytes += sidecar.bytes;
        transfers.sidecarDownload = sidecar.transfer;
      } catch (error) {
        if (error instanceof PrefetchError && error.transfer) transfers.sidecarDownload = error.transfer;
        throw error;
      }
    }
    if (input.mayPrune?.() === false) {
      const allCachedNow = installerStats.cached === true && sidecarCached && packageCached;
      return done(allCachedNow ? { outcome: "skipped", reason: "cached" } : { outcome: "ok" });
    }
    // One target: other versions' packages, and leftovers in this version's directory, go.
    await removeAllBut(join(installerDir(slockHome), "prefetch"), manifest.version);
    await removeAllBut(dirname(packagePath), basename(packagePath));
    // A support-file download cut off earlier (the service stopped) left a temporary.
    await removeTemporaries(dirname(sidecarPath));
    // Installer binaries: the running one is a supervisor copy in scratch/
    // (raft-computer-installer#91); the one just resolved, and any resolved
    // in the last day, are kept.
    await removeOldInstallerBinaries(dirname(dirname(installer.command)), basename(dirname(installer.command)), now());
    const allCached = installerStats.cached === true && sidecarCached && packageCached;
    return done(allCached ? { outcome: "skipped", reason: "cached" } : { outcome: "ok" });
  } catch (error) {
    const errorCode = error instanceof PrefetchError
      ? error.code
      : /^([a-z][a-z0-9_]{0,63}):/u.exec(error instanceof Error ? error.message : "")?.[1] ?? "prefetch_failed";
    return done({ outcome: "failed", errorCode });
  }
}

/**
 * Before a real upgrade's installer is spawned: whether the free space is
 * below what it needs (computerUpgradeDiskNeededBytes of the package). The
 * package size is read from Hands for `targetVersion`; when it cannot be read
 * (Hands unreachable, unknown free space), null: nothing is refused, and the
 * installer reports a full disk itself if it hits one.
 */
export async function upgradeDiskShortfall(input: PrefetchEnvironment & {
  slockHome?: string;
  targetVersion: string;
  diskAvailableBytes: number | null | undefined;
}): Promise<{ neededBytes: number; freeBytes: number } | null> {
  if (typeof input.diskAvailableBytes !== "number" || !Number.isFinite(input.diskAvailableBytes)) return null;
  let manifest: PrefetchManifest;
  try {
    manifest = await resolvePrefetchManifest(input.targetVersion, { ...input, timeoutMs: 5_000 });
  } catch {
    return null;
  }
  // A prefetched package is already on the disk and is linked, not copied: its download needs no more space.
  const transfer = prefetchTransfer(manifest);
  const prefetched = await lstat(prefetchPackagePath(input.slockHome ?? resolveRaftHome(input.env ?? process.env), manifest))
    .then((info) => info.isFile() && info.size === transfer.size, () => false);
  const neededBytes = Math.max(0, computerUpgradeDiskNeededBytes(manifest.raw.size) - (prefetched ? transfer.size : 0));
  return input.diskAvailableBytes < neededBytes ? { neededBytes, freeBytes: input.diskAvailableBytes } : null;
}
