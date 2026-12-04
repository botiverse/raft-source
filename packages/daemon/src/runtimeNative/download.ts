/**
 * The runtime-agnostic half of installing a pinned native runtime into the
 * Computer home (kimiNative.ts today; the Cursor SDK next): download a pinned
 * artifact, verify it, place it atomically, clean up after installs that never
 * finished, back off after failures, and trace every attempt.
 *
 * - Download: daemonFetch on the caller's own pool (`isolationKey`, so
 *   HTTPS_PROXY / NO_PROXY apply and a long body never holds the server lane's
 *   sockets), an overall timeout and an idle timeout, the body capped at the
 *   pinned size and streamed to a temp file created exclusively (mode 0600).
 * - Candidates: a list of URLs tried in order (npm, then a registry mirror).
 *   Any failure on one, including a wrong hash, moves on to the next: the
 *   digest is pinned, so a mirror cannot place anything the pin does not name.
 * - Verify: the exact pinned size plus either a hex sha256 or an npm
 *   `dist.integrity` (SRI, `sha512-<base64>`), checked before the caller
 *   unpacks or runs anything.
 * - Temp names carry the pid and random bytes, so daemons sharing one Raft
 *   home never write the same file; the final `rename` is the only step that
 *   makes anything visible.
 */
import { createHash, randomBytes, type Hash } from "node:crypto";
import { constants as fsConstants, createWriteStream, type Dirent, type Stats } from "node:fs";
import { chmod, lstat, open, readdir, rename, unlink } from "node:fs/promises";
import path from "node:path";
import { Readable, Transform, type TransformCallback } from "node:stream";
import { pipeline } from "node:stream/promises";
import { daemonFetch } from "../daemonFetch";
import { logger } from "../logger";

/**
 * Telemetry name: the same event the web runtime install records
 * (runtimeInstall.ts), so a native install is one more row in the Computer's
 * runtime-install diagnostics. `install_source` tells them apart.
 */
export const RUNTIME_INSTALL_EVENT = "daemon.runtime.install";

export type InstallEventAttrs = Record<string, string | number | boolean | undefined>;
export type InstallRecordEvent = (name: string, attrs: InstallEventAttrs, status: "ok" | "error") => void;

/** Logs one line (`<logPrefix> k=v ...`) and hands the event to the trace sink; a sink failure never changes the outcome. */
export function recordInstallEvent(
  options: { logPrefix: string; base: InstallEventAttrs; sink?: InstallRecordEvent },
  attrs: InstallEventAttrs,
  status: "ok" | "error",
): void {
  const full: InstallEventAttrs = { ...options.base, ...attrs };
  logger[status === "ok" ? "info" : "warn"](
    `${options.logPrefix} ${Object.entries(full).filter(([, v]) => v !== undefined).map(([k, v]) => `${k}=${v}`).join(" ")}`,
  );
  try {
    options.sink?.(RUNTIME_INSTALL_EVENT, full, status);
  } catch {
    // A trace sink failure never changes the install outcome.
  }
}

/** One failed install step, with a closed reason for the trace. */
export class InstallFailure<Step extends string = string> extends Error {
  constructor(readonly step: Step, readonly reason: string) {
    super(`${step}: ${reason}`);
  }
}

/**
 * What the download saw, for the trace. `httpStatus`, `cfRay`, `responded` and
 * `bytes` describe the last candidate tried; `failedCandidates` lists the
 * earlier ones that failed (`<host> <reason>`), empty when the first answered.
 */
export interface DownloadTrace {
  httpStatus?: number;
  cfRay?: string;
  responded: boolean;
  bytes: number;
  failedCandidates?: string[];
}

/** A cf-ray id is `<hex>-<colo>`: anything else is not echoed into the trace. */
export function boundedCfRay(value: string | null): string | undefined {
  if (!value) return undefined;
  const trimmed = value.trim();
  return /^[A-Za-z0-9-]{1,64}$/.test(trimmed) ? trimmed : "malformed";
}

/** The digest a download must have: a hex sha256, or an npm `dist.integrity` SRI string. */
export type ExpectedDigest = { sha256: string } | { integrity: string };

const SRI_ALGORITHMS = { sha256: 32, sha384: 48, sha512: 64 } as const;
type SriAlgorithm = keyof typeof SRI_ALGORITHMS;

/**
 * Parses one SRI token (`sha512-<base64>`). Strict: exactly one token, a known
 * algorithm, canonical base64 of the algorithm's length. A pin that does not
 * parse is a code bug and throws.
 */
export function parseIntegrity(integrity: string): { algorithm: SriAlgorithm; digest: Buffer } {
  const match = /^(sha256|sha384|sha512)-([A-Za-z0-9+/]+={0,2})$/.exec(integrity);
  if (!match) throw new Error(`unsupported integrity string: ${integrity.slice(0, 16)}...`);
  const algorithm = match[1] as SriAlgorithm;
  const digest = Buffer.from(match[2]!, "base64");
  if (digest.length !== SRI_ALGORITHMS[algorithm] || digest.toString("base64") !== match[2]) {
    throw new Error(`malformed ${algorithm} integrity digest`);
  }
  return { algorithm, digest };
}

interface DigestCheck {
  algorithm: "sha256" | SriAlgorithm;
  matches(hash: Hash): boolean;
}

function digestCheck(expected: ExpectedDigest): DigestCheck {
  if ("sha256" in expected) {
    const hex = expected.sha256;
    return { algorithm: "sha256", matches: (hash) => hash.digest("hex") === hex };
  }
  const { algorithm, digest } = parseIntegrity(expected.integrity);
  return { algorithm, matches: (hash) => hash.digest().equals(digest) };
}

/** Counts, caps and hashes the bytes as they pass, and aborts when none come for a while. */
class DownloadMeter extends Transform {
  readonly hash: Hash;
  private idleTimer: NodeJS.Timeout | null = null;

  constructor(
    algorithm: string,
    private readonly trace: DownloadTrace,
    private readonly limit: number,
    private readonly idleMs: number,
    private readonly onIdle: () => void,
  ) {
    super();
    this.hash = createHash(algorithm);
    this.armIdle();
  }

  private armIdle(): void {
    if (this.idleTimer) clearTimeout(this.idleTimer);
    this.idleTimer = setTimeout(this.onIdle, this.idleMs);
    this.idleTimer.unref?.();
  }

  override _transform(chunk: Buffer, _encoding: BufferEncoding, callback: TransformCallback): void {
    this.armIdle();
    this.trace.bytes += chunk.length;
    if (this.trace.bytes > this.limit) {
      callback(new InstallFailure("download", "too_large"));
      return;
    }
    this.hash.update(chunk);
    callback(null, chunk);
  }

  override _flush(callback: TransformCallback): void {
    this.stopIdle();
    callback();
  }

  stopIdle(): void {
    if (this.idleTimer) clearTimeout(this.idleTimer);
    this.idleTimer = null;
  }
}

export interface PinnedDownload {
  /** Candidate URLs, tried in order; https, no query string (traced as host only). */
  urls: readonly string[];
  /** The temp file to write (created exclusively, mode 0600); the caller removes it when done. */
  destPath: string;
  /** The exact pinned size; the body is cut off past it. */
  size: number;
  digest: ExpectedDigest;
  /** daemonFetch's pool for this runtime's downloads. */
  isolationKey: string;
  /** Whole download of one candidate, headers to last byte. */
  timeoutMs: number;
  /** No byte for this long aborts the candidate. */
  idleTimeoutMs: number;
  trace: DownloadTrace;
  /** The step a size or digest mismatch is reported under (`verify_zip` for Kimi). Default `verify_download`. */
  verifyStep?: string;
}

/**
 * Downloads the pinned artifact to `destPath` and checks its size and digest.
 * Tries each URL in order until one yields the pinned bytes; throws the last
 * candidate's InstallFailure (`download` step, or `verifyStep`) when none
 * does, with `destPath` removed. Never retries a candidate.
 */
export async function downloadPinned(options: PinnedDownload): Promise<void> {
  if (options.urls.length === 0) throw new InstallFailure("download", "no_candidates");
  const check = digestCheck(options.digest);
  let last: InstallFailure | null = null;
  for (const [index, url] of options.urls.entries()) {
    if (last) {
      (options.trace.failedCandidates ??= []).push(`${hostOf(options.urls[index - 1]!)} ${last.reason}`);
      Object.assign(options.trace, { httpStatus: undefined, cfRay: undefined, responded: false, bytes: 0 });
    }
    try {
      await downloadOne(url, check, options);
      return;
    } catch (err) {
      await unlink(options.destPath).catch(() => {});
      if (!(err instanceof InstallFailure)) throw err;
      last = err;
    }
  }
  throw last!;
}

function hostOf(url: string): string {
  try {
    return new URL(url).host;
  } catch {
    return "invalid_url";
  }
}

async function downloadOne(url: string, check: DigestCheck, options: PinnedDownload): Promise<void> {
  const { trace, size, destPath } = options;
  const controller = new AbortController();
  let abortReason: "timeout" | "idle" | null = null;
  const overall = setTimeout(() => {
    abortReason = "timeout";
    controller.abort();
  }, options.timeoutMs);
  overall.unref?.();
  const idleMs = options.idleTimeoutMs;
  const meter = new DownloadMeter(check.algorithm, trace, size, idleMs, () => {
    abortReason ??= "idle";
    controller.abort();
  });
  try {
    let response: Response;
    try {
      response = await daemonFetch(url, { signal: controller.signal, redirect: "follow" }, process.env, {
        isolationKey: options.isolationKey,
        headersTimeoutMs: idleMs,
        bodyTimeoutMs: idleMs,
      });
    } catch {
      throw new InstallFailure("download", abortReason ?? "no_response");
    }
    trace.responded = true;
    trace.httpStatus = response.status;
    trace.cfRay = boundedCfRay(response.headers.get("cf-ray"));
    if (!response.ok || !response.body) {
      await response.body?.cancel().catch(() => {});
      throw new InstallFailure("download", "http_status");
    }
    const declared = Number(response.headers.get("content-length"));
    if (Number.isFinite(declared) && declared > size) {
      await response.body.cancel().catch(() => {});
      throw new InstallFailure("download", "too_large");
    }
    try {
      await pipeline(
        Readable.fromWeb(response.body as import("node:stream/web").ReadableStream<Uint8Array>),
        meter,
        createWriteStream(destPath, { flags: "wx", mode: 0o600 }),
      );
    } catch (err) {
      if (err instanceof InstallFailure) throw err;
      throw new InstallFailure("download", abortReason ?? "body_error");
    }
    // Checked before anything is unpacked or run.
    const verifyStep = options.verifyStep ?? "verify_download";
    if (trace.bytes !== size) throw new InstallFailure(verifyStep, "size_mismatch");
    if (!check.matches(meter.hash)) throw new InstallFailure(verifyStep, "hash_mismatch");
  } finally {
    clearTimeout(overall);
    meter.stopIdle();
  }
}

/** `<pid>-<12 hex>`: unique per install attempt, across daemons sharing a Raft home. */
export function uniqueTempTag(): string {
  return `${process.pid}-${randomBytes(6).toString("hex")}`;
}

/**
 * Makes a verified temp file visible at `finalPath`: optional mode (POSIX
 * only), then one `rename` in the same directory, so a reader sees either the
 * old state or the whole new file, never a partial one.
 */
export async function placeFile(tempPath: string, finalPath: string, mode?: number): Promise<void> {
  if (mode !== undefined && process.platform !== "win32") await chmod(tempPath, mode);
  await rename(tempPath, finalPath);
}

export async function lstatOrNull(file: string): Promise<Stats | null> {
  try {
    return await lstat(file);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw err;
  }
}

/** dev/ino/size/mtime: tells a different file at the same path apart. */
export function fileIdentity(stats: Stats): string {
  return `${stats.dev}:${stats.ino}:${stats.size}:${stats.mtimeMs}`;
}

/** Streams the file through sha256 via an fd opened without following links, re-checking it is the file lstat saw; null when it is not. */
export async function hashRegularFile(file: string, seen: Stats): Promise<string | null> {
  // O_NONBLOCK: a FIFO swapped in after the lstat must not hang the hash; the fstat below refuses it.
  const flags = process.platform === "win32" ? 0 : fsConstants.O_NOFOLLOW | fsConstants.O_NONBLOCK;
  const fh = await open(file, fsConstants.O_RDONLY | flags);
  try {
    const opened = await fh.stat();
    if (!opened.isFile() || opened.ino !== seen.ino || opened.dev !== seen.dev) return null;
    const hash = createHash("sha256");
    for await (const chunk of fh.createReadStream({ autoClose: false, highWaterMark: 1 << 20 })) hash.update(chunk as Buffer);
    return hash.digest("hex");
  } finally {
    await fh.close().catch(() => {});
  }
}

/**
 * Failed-install bookkeeping: after a failure no new attempt for
 * `retryAfterMs`; after `maxConsecutive` failures in a row none until the
 * process restarts. A successful install clears the wait but not the run;
 * only a later verify that finds the placed file intact ends the run.
 */
export class InstallBackoff {
  consecutiveFailures = 0;
  lastFailureAt: number | null = null;

  constructor(readonly retryAfterMs: number, readonly maxConsecutive: number) {}

  failed(at: number): void {
    this.consecutiveFailures += 1;
    this.lastFailureAt = at;
  }

  installed(): void {
    this.lastFailureAt = null;
  }

  verifiedIntact(): void {
    this.consecutiveFailures = 0;
  }

  active(at: number): boolean {
    if (this.consecutiveFailures >= this.maxConsecutive) return true;
    return this.lastFailureAt !== null && at - this.lastFailureAt < this.retryAfterMs;
  }
}

export interface StalePartsSpec {
  /** The runtime's directory (`<Raft home>/computer/runtimes/<runtime>`). */
  root: string;
  /** Temp files directly in `root` (the download). */
  rootPattern: RegExp;
  /** Temp files directly inside each real subdirectory of `root` (a version dir). */
  nestedPattern: RegExp;
  /** Not written for this long: left by an install that never finished. */
  staleMs: number;
  logPrefix: string;
}

async function removeStalePart(file: string, spec: StalePartsSpec): Promise<boolean> {
  try {
    const stats = await lstat(file);
    // A file or a link (unlink removes the link itself); never a directory.
    if (stats.isDirectory()) return false;
    if (Date.now() - stats.mtimeMs < spec.staleMs) return false;
    await unlink(file);
    return true;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "ENOENT") logger.warn(`${spec.logPrefix} could not remove stale temp file: ${(err as Error).message}`);
    return false;
  }
}

/**
 * Temp files from installs that never finished: `rootPattern` in `root` and
 * `nestedPattern` directly inside each real subdirectory (never through a
 * link). Age only, not the pid in the name: a pid means nothing to a daemon in
 * another host or container sharing this Raft home. Never throws.
 */
export async function removeStaleParts(spec: StalePartsSpec): Promise<number> {
  let removed = 0;
  let entries: Dirent[];
  try {
    entries = await readdir(spec.root, { withFileTypes: true });
  } catch {
    return 0;
  }
  for (const entry of entries) {
    const full = path.join(spec.root, entry.name);
    if (entry.isDirectory()) {
      let inner: Dirent[];
      try {
        inner = await readdir(full, { withFileTypes: true });
      } catch {
        continue;
      }
      for (const file of inner) {
        if (!file.isDirectory() && spec.nestedPattern.test(file.name) && (await removeStalePart(path.join(full, file.name), spec))) removed += 1;
      }
    } else if (spec.rootPattern.test(entry.name) && (await removeStalePart(full, spec))) {
      removed += 1;
    }
  }
  if (removed > 0) logger.info(`${spec.logPrefix} removed ${removed} stale temp file(s)`);
  return removed;
}
