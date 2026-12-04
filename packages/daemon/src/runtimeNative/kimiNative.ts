/**
 * The pinned native standalone `kimi` CLI: install into the Computer home,
 * verify, and hand its path to the OAR launch. The in-process Kimi SDK
 * (driver `kimi-sdk`) stays the fallback whenever this answers `unavailable`.
 *
 * Where it lives: `<Raft home>/computer/runtimes/kimi/<version>/kimi[.exe]`
 * (Raft home from raftHome.ts, the same resolver every daemon path uses; the
 * Computer's own state is under `<Raft home>/computer`, see
 * packages/computer/src/paths.ts).
 *
 * Install: download the pinned zip (kimiNativePins.ts; never "latest") to a
 * temp file beside the version dirs → size + sha256 of the zip BEFORE anything
 * is unpacked (download.ts, shared with other pinned runtimes) → strict
 * single-entry unzip (strictZip.ts) → size + sha256 of the binary → mode 0755
 * (POSIX) and rename into place → remove other version dirs.
 * macOS: a programmatic download carries no com.apple.quarantine attribute;
 * none is added or removed here.
 *
 * Verify: resolveKimiNative() stream-hashes the installed file against the
 * PINNED sha256 (never a value stored on disk) on every call; lstat first, a
 * symlink or anything not a regular file is refused. isKimiNativeReady() is the
 * last verify result, never hashing.
 *
 * Install triggers (KimiNativeInstallTrigger, recorded on every attempt):
 * - "oar_launch": the server flag routed a Kimi agent to OAR and the native
 *   build was not available; that launch itself still runs on the SDK.
 * - "install_button": a person asked for it from the web (not wired yet: the
 *   web runtime install lists kimi as not installable, runtimeInstall.ts).
 * - "server_push": the server asked this Computer to install it (not wired yet).
 * Rules, the same for every trigger:
 * - Called on any `unavailable`. On `hash_mismatch` / `not_regular_file` the
 *   bad path itself is unlinked (never followed) and the pinned file is
 *   downloaded again; safe because the new file is hash-checked again.
 * - Nothing is downloaded for `unsupported_target`, while one install is in
 *   flight (callers share it), within KIMI_NATIVE_INSTALL_RETRY_AFTER_MS of a
 *   failed install, after KIMI_NATIVE_MAX_CONSECUTIVE_INSTALL_FAILURES failed
 *   installs in a row in this daemon process (until the daemon restarts), or
 *   after a reported start failure (see reportKimiNativeStartFailure).
 * - A file this process placed that a later call finds missing or failing
 *   verification (an antivirus that deletes or "cleans" it, say) counts as a
 *   failed install (`lost_after_install`): the hour's wait and the limit apply,
 *   so a file that keeps vanishing is not downloaded again on every start. A
 *   successful install does not end the run of failures; a later verify that
 *   finds the placed file intact does.
 * - Temp files an unfinished install left (`*.part`, not written for
 *   KIMI_NATIVE_STALE_PART_MS) are removed at daemon start and before each
 *   install, so restarts mid-download do not pile up 65 MB each.
 * - Never throws and never waits on the network before returning its promise:
 *   a launch may fire and forget it.
 */
import { mkdir, readdir, rm, unlink } from "node:fs/promises";
import path from "node:path";
import { logger } from "../logger";
import { resolveRaftHome } from "../raftHome";
import { KIMI_NATIVE_PINS, kimiNativeTargetFor, type KimiNativePin, type KimiNativePinTable } from "./kimiNativePins";
import {
  downloadPinned,
  fileIdentity,
  hashRegularFile,
  InstallBackoff,
  InstallFailure,
  lstatOrNull,
  placeFile,
  recordInstallEvent,
  removeStaleParts as removeStalePartsIn,
  RUNTIME_INSTALL_EVENT,
  uniqueTempTag,
  type DownloadTrace,
  type InstallEventAttrs,
  type InstallRecordEvent,
} from "./download";
import { extractSingleZipEntry, StrictZipError } from "./strictZip";

export type KimiNativeUnavailableCause =
  | "not_installed"
  | "unsupported_target"
  | "hash_mismatch"
  | "not_regular_file"
  | "install_backoff"
  | "start_failed";

export type KimiNativeResolution =
  | { kind: "available"; command: string; version: string }
  | { kind: "unavailable"; cause: KimiNativeUnavailableCause };

export type KimiNativeInstallTrigger = "oar_launch" | "install_button" | "server_push";

export type KimiNativeStep = "download" | "verify_zip" | "unpack" | "verify_binary" | "place" | "cleanup" | "start" | "verify_installed";

/** After a failed install, no new attempt in this process for an hour (a launch per agent start must not mean a download per start). */
export const KIMI_NATIVE_INSTALL_RETRY_AFTER_MS = 60 * 60_000;
/** After this many failed installs in a row, no more attempts until the daemon restarts. */
export const KIMI_NATIVE_MAX_CONSECUTIVE_INSTALL_FAILURES = 3;
/** Whole download, headers to last byte. */
export const KIMI_NATIVE_DOWNLOAD_TIMEOUT_MS = 10 * 60_000;
/** No byte for this long aborts the download. */
export const KIMI_NATIVE_DOWNLOAD_IDLE_TIMEOUT_MS = 60_000;
/**
 * A `*.part` temp file not written for this long is left from an install that
 * never finished (the daemon was stopped mid-download) and is removed. Far above
 * the idle timeout, so a download in flight (always written within a minute) is
 * never touched, even by another process. Age only, not the pid in the name:
 * a pid means nothing to a daemon in another host or container sharing this
 * Raft home.
 */
export const KIMI_NATIVE_STALE_PART_MS = 15 * 60_000;

/**
 * Telemetry name: the same event the web runtime install records
 * (runtimeInstall.ts), so a native Kimi install is one more row in the
 * Computer's runtime-install diagnostics. `install_source` tells them apart.
 */
export const KIMI_NATIVE_INSTALL_EVENT = RUNTIME_INSTALL_EVENT;

export type KimiNativeEventAttrs = InstallEventAttrs;
export type KimiNativeRecordEvent = InstallRecordEvent;

export interface KimiNativeConfig {
  /** Raft home; resolveRaftHome() when absent. */
  raftHome?: string;
  recordEvent?: KimiNativeRecordEvent;
  /** Called only when `isKimiNativeReady()` flips between false and true (core.ts re-emits `ready`). */
  onReadyChange?: (ready: boolean) => void;
  /** Tests inject their own table (a local server's URL, a small fixture). */
  pins?: KimiNativePinTable;
  platform?: NodeJS.Platform;
  arch?: string;
  now?: () => number;
  downloadTimeoutMs?: number;
  downloadIdleTimeoutMs?: number;
}

interface StartFailure {
  cause: string;
  /** The file OAR failed to open (dev/ino/size/mtime); filled at the first lstat after the report. */
  identity: string | null | undefined;
}

interface KimiNativeState {
  config: KimiNativeConfig;
  ready: boolean;
  inflight: Promise<KimiNativeResolution> | null;
  backoff: InstallBackoff;
  startFailure: StartFailure | null;
  /** This process placed the pinned file and has not yet counted its loss. */
  placed: boolean;
}

function freshState(config: KimiNativeConfig = {}): KimiNativeState {
  return {
    config,
    ready: false,
    inflight: null,
    backoff: new InstallBackoff(KIMI_NATIVE_INSTALL_RETRY_AFTER_MS, KIMI_NATIVE_MAX_CONSECUTIVE_INSTALL_FAILURES),
    startFailure: null,
    placed: false,
  };
}

let state = freshState();

/** The daemon wires its trace sink and Raft home here (core.ts). Keeps install/backoff state. */
export function configureKimiNative(config: KimiNativeConfig): void {
  state.config = { ...state.config, ...config };
}

/** Test-only: forget everything (config, readiness, backoff, start failure). */
export function resetKimiNativeForTests(config: KimiNativeConfig = {}): void {
  state = freshState(config);
}

function now(): number {
  return (state.config.now ?? Date.now)();
}

function hostPin(): KimiNativePin | null {
  const target = kimiNativeTargetFor(state.config.platform ?? process.platform, state.config.arch ?? process.arch);
  if (!target) return null;
  return (state.config.pins ?? KIMI_NATIVE_PINS)[target] ?? null;
}

/** `<Raft home>/computer/runtimes/kimi`. */
export function kimiNativeRuntimesDir(): string {
  return path.join(state.config.raftHome ?? resolveRaftHome(), "computer", "runtimes", "kimi");
}

function binaryPathFor(pin: KimiNativePin): string {
  return path.join(kimiNativeRuntimesDir(), pin.version, pin.binaryName);
}

function record(attrs: KimiNativeEventAttrs, status: "ok" | "error"): void {
  recordInstallEvent({ logPrefix: "[Kimi native]", base: { runtime: "kimi", install_source: "native_pinned" }, sink: state.config.recordEvent }, attrs, status);
}

/** True iff this OS/arch has a pinned build. No file access. */
export function isKimiNativeSupportedTarget(): boolean {
  return hostPin() !== null;
}

/** The last verify result (install, startup verify, every resolveKimiNative). Never hashes. */
export function isKimiNativeReady(): boolean {
  return state.ready;
}

function setReady(next: boolean): void {
  if (state.ready === next) return;
  state.ready = next;
  try {
    state.config.onReadyChange?.(next);
  } catch {
    // A listener failure never changes install or verification outcomes.
  }
}

function unavailable(cause: KimiNativeUnavailableCause): KimiNativeResolution {
  setReady(false);
  return { kind: "unavailable", cause };
}

/**
 * Before every OAR start: whether the pinned binary is installed, a regular
 * file, and hashes to the pinned sha256 right now. Records a diagnostic when
 * it finds a file that fails (hash_mismatch / not_regular_file). Never throws.
 */
export async function resolveKimiNative(): Promise<KimiNativeResolution> {
  const pin = hostPin();
  if (!pin) return unavailable("unsupported_target");
  const file = binaryPathFor(pin);
  const started = now();
  try {
    const stats = await lstatOrNull(file);
    const startFailure = state.startFailure;
    if (startFailure) {
      // start_failed holds while the file OAR could not open is still there (or gone):
      // only a different file at the path, or a daemon restart, clears it.
      const identity = stats ? fileIdentity(stats) : null;
      if (startFailure.identity === undefined) startFailure.identity = identity;
      if (identity === null || identity === startFailure.identity) return unavailable("start_failed");
      state.startFailure = null;
    }
    if (!stats) return unavailable("not_installed");
    if (!stats.isFile()) {
      record({ trigger: "verify", outcome: "verify_failed", step: "verify_installed", reason: "not_regular_file", version: pin.version, target: pin.target, duration_ms: now() - started }, "error");
      return unavailable("not_regular_file");
    }
    const digest = stats.size === pin.binarySize ? await hashRegularFile(file, stats) : "size_mismatch";
    if (digest === null) {
      record({ trigger: "verify", outcome: "verify_failed", step: "verify_installed", reason: "not_regular_file", version: pin.version, target: pin.target, duration_ms: now() - started }, "error");
      return unavailable("not_regular_file");
    }
    if (digest !== pin.binarySha256) {
      record({ trigger: "verify", outcome: "verify_failed", step: "verify_installed", reason: "hash_mismatch", version: pin.version, target: pin.target, bytes: stats.size, duration_ms: now() - started }, "error");
      return unavailable("hash_mismatch");
    }
    setReady(true);
    // The file we placed survived to be used: the run of failed installs is over.
    if (state.placed) state.backoff.verifiedIntact();
    return { kind: "available", command: file, version: pin.version };
  } catch (err) {
    // ELOOP from O_NOFOLLOW (a symlink swapped in after lstat) and the like.
    const code = (err as NodeJS.ErrnoException).code;
    record({ trigger: "verify", outcome: "verify_failed", step: "verify_installed", reason: typeof code === "string" ? code : "error", version: pin.version, target: pin.target }, "error");
    return unavailable(code === "ELOOP" ? "not_regular_file" : "not_installed");
  }
}

/** Daemon start: verify only when a file is there (sets isKimiNativeReady), no event when there is none. */
export async function verifyKimiNativeAtStartup(): Promise<void> {
  const pin = hostPin();
  if (!pin) return;
  await removeStaleParts();
  try {
    if (!(await lstatOrNull(binaryPathFor(pin)))) return;
  } catch {
    return;
  }
  await resolveKimiNative();
}

/** Free text from the caller, bounded and without control characters, for the trace. */
function boundedCause(cause: string): string {
  const cleaned = cause.replace(/[\u0000-\u001f\u007f]+/g, " ").trim();
  return (cleaned.length > 0 ? cleaned : "unknown").slice(0, 200);
}

/**
 * OAR could not start a binary that resolved `available` (blocked by AV or
 * Smart App Control, quarantined, deleted). Marks not ready and records the
 * cause. Pass a closed code or OAR's error kind, never stderr or a path.
 *
 * Until the daemon restarts, or a different file (dev/ino/size/mtime) appears
 * at the path, resolveKimiNative answers `start_failed` and
 * ensureKimiNativeInstalled downloads nothing: re-downloading a file whose
 * hash is fine would only loop against whatever blocks it.
 */
export function reportKimiNativeStartFailure(cause: string): void {
  const pin = hostPin();
  const failure: StartFailure = { cause: boundedCause(cause), identity: undefined };
  state.startFailure = failure;
  setReady(false);
  record({ outcome: "start_failed", step: "start", reason: failure.cause, version: pin?.version, target: pin?.target }, "error");
  if (!pin) return;
  void lstatOrNull(binaryPathFor(pin)).then(
    (stats) => {
      if (failure.identity === undefined) failure.identity = stats ? fileIdentity(stats) : null;
    },
    () => {
      if (failure.identity === undefined) failure.identity = null;
    },
  );
}

/**
 * Install the pinned native build if it is not available. Only for a Kimi
 * agent the server flag routed to OAR (`oar_launch`), a person's Install
 * (`install_button`) or a server request (`server_push`); see "Install
 * triggers" at the top. Single-flight, never rejects, returns before any
 * network wait: safe to fire and forget from a launch.
 */
export function ensureKimiNativeInstalled(options: { trigger: KimiNativeInstallTrigger }): Promise<KimiNativeResolution> {
  if (state.inflight) return state.inflight;
  const run = Promise.resolve()
    .then(() => ensureInstalled(options.trigger))
    .catch((err: unknown) => {
      logger.error("[Kimi native] install failed unexpectedly", err);
      return unavailable("not_installed");
    })
    .finally(() => {
      if (state.inflight === run) state.inflight = null;
    });
  state.inflight = run;
  return run;
}

async function ensureInstalled(trigger: KimiNativeInstallTrigger): Promise<KimiNativeResolution> {
  const pin = hostPin();
  if (!pin) {
    record({ trigger, outcome: "unsupported", reason: "unsupported_target" }, "ok");
    return unavailable("unsupported_target");
  }
  const current = await resolveKimiNative();
  if (current.kind === "available") return current;
  if (current.cause === "start_failed" || current.cause === "unsupported_target") return current;
  if (state.placed) {
    // Placed by this process and gone or changed before it was used: a failed install.
    state.placed = false;
    state.backoff.failed(now());
    record(
      { trigger, outcome: "failed", step: "verify_installed", reason: "lost_after_install", previous: current.cause, version: pin.version, target: pin.target, consecutive_failures: state.backoff.consecutiveFailures },
      "error",
    );
  }
  if (state.backoff.active(now())) return unavailable("install_backoff");

  const outcome = await installPinned(pin, trigger, current.cause);
  if (outcome.ok) {
    // consecutiveFailures stays until a later verify finds this file intact (resolveKimiNative).
    state.placed = true;
    state.backoff.installed();
    setReady(true);
    return { kind: "available", command: outcome.command, version: pin.version };
  }
  state.backoff.failed(now());
  return unavailable("not_installed");
}

/** Removes a file or link that failed verification; unlink never follows a symlink. */
async function removeBadFile(file: string): Promise<void> {
  const stats = await lstatOrNull(file);
  if (!stats) return;
  if (stats.isDirectory()) await rm(file, { recursive: true, force: true });
  else await unlink(file);
}

/** Other version dirs under runtimes/kimi: dirs only (a symlink is a link, not a dir, and is left), errors logged. */
async function removeOtherVersions(root: string, keep: string): Promise<number> {
  let errors = 0;
  let entries: import("node:fs").Dirent[];
  try {
    entries = await readdir(root, { withFileTypes: true });
  } catch (err) {
    logger.warn(`[Kimi native] could not list ${root} for cleanup: ${(err as Error).message}`);
    return 1;
  }
  for (const entry of entries) {
    if (!entry.isDirectory() || entry.name === keep) continue;
    try {
      await rm(path.join(root, entry.name), { recursive: true, force: true });
    } catch (err) {
      errors += 1;
      logger.warn(`[Kimi native] could not remove old version ${entry.name}: ${(err as Error).message}`);
    }
  }
  return errors;
}

const ZIP_PART = /^\.kimi-.+\.zip\.part$/;
const BINARY_PART = /^\..+\.part$/;

/**
 * Temp files from installs that never finished: `.kimi-*.zip.part` in
 * runtimes/kimi and `.*.part` directly inside each version dir (real dirs only,
 * never through a link). At daemon start and before each install. Never throws.
 */
function removeStaleParts(): Promise<number> {
  return removeStalePartsIn({ root: kimiNativeRuntimesDir(), rootPattern: ZIP_PART, nestedPattern: BINARY_PART, staleMs: KIMI_NATIVE_STALE_PART_MS, logPrefix: "[Kimi native]" });
}

async function installPinned(
  pin: KimiNativePin,
  trigger: KimiNativeInstallTrigger,
  previous: KimiNativeUnavailableCause,
): Promise<{ ok: true; command: string } | { ok: false }> {
  const started = now();
  const root = kimiNativeRuntimesDir();
  const versionDir = path.join(root, pin.version);
  const finalPath = path.join(versionDir, pin.binaryName);
  const tag = uniqueTempTag();
  const zipPath = path.join(root, `.kimi-${pin.version}-${tag}.zip.part`);
  const binaryTemp = path.join(versionDir, `.${pin.binaryName}-${tag}.part`);
  const trace: DownloadTrace = { responded: false, bytes: 0 };
  const staleParts = await removeStaleParts();
  const common = { trigger, version: pin.version, target: pin.target, previous, ...(staleParts > 0 ? { stale_parts_removed: staleParts } : {}) };
  let step: KimiNativeStep = "place";
  try {
    await mkdir(versionDir, { recursive: true, mode: 0o755 });
    if (previous === "hash_mismatch" || previous === "not_regular_file") await removeBadFile(finalPath);

    step = "download";
    await downloadPinned({
      urls: [pin.url],
      destPath: zipPath,
      size: pin.zipSize,
      digest: { sha256: pin.zipSha256 },
      isolationKey: "kimi-native-download",
      timeoutMs: state.config.downloadTimeoutMs ?? KIMI_NATIVE_DOWNLOAD_TIMEOUT_MS,
      idleTimeoutMs: state.config.downloadIdleTimeoutMs ?? KIMI_NATIVE_DOWNLOAD_IDLE_TIMEOUT_MS,
      trace,
      verifyStep: "verify_zip",
    });

    step = "unpack";
    let extracted;
    try {
      extracted = await extractSingleZipEntry(zipPath, { name: pin.binaryName, uncompressedSize: pin.binarySize }, binaryTemp);
    } catch (err) {
      throw new InstallFailure("unpack", err instanceof StrictZipError ? err.code : "error");
    }
    step = "verify_binary";
    if (extracted.size !== pin.binarySize) throw new InstallFailure("verify_binary", "size_mismatch");
    if (extracted.sha256 !== pin.binarySha256) throw new InstallFailure("verify_binary", "hash_mismatch");

    step = "place";
    await placeFile(binaryTemp, finalPath, 0o755);
  } catch (err) {
    const failure = err instanceof InstallFailure ? err : new InstallFailure(step, (err as NodeJS.ErrnoException).code ?? "error");
    if (!(err instanceof InstallFailure)) logger.warn(`[Kimi native] ${step} failed: ${(err as Error).message}`);
    await unlink(binaryTemp).catch(() => {});
    await unlink(zipPath).catch(() => {});
    record({
      ...common,
      outcome: "failed",
      step: failure.step,
      reason: failure.reason,
      http_status: trace.httpStatus,
      response: trace.responded ? "received" : "none",
      cf_ray: trace.cfRay,
      bytes: trace.bytes,
      duration_ms: now() - started,
    }, "error");
    return { ok: false };
  }
  await unlink(zipPath).catch(() => {});
  const cleanupErrors = await removeOtherVersions(root, pin.version);
  record({
    ...common,
    outcome: "installed",
    http_status: trace.httpStatus,
    response: "received",
    cf_ray: trace.cfRay,
    bytes: trace.bytes,
    duration_ms: now() - started,
    ...(cleanupErrors > 0 ? { step: "cleanup", cleanup_errors: cleanupErrors } : {}),
  }, "ok");
  return { ok: true, command: finalPath };
}
