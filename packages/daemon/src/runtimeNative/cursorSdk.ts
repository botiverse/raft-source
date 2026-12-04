/**
 * The pinned Cursor SDK for the single-file (SEA) Computer on Linux: install
 * it into the Computer home from npm, verify it on disk, and give OAR the
 * entry to load in the Computer's own `__cursor-child` (oarLoader.ts). npm and
 * Electron builds ship the SDK as a dependency and never use this.
 *
 * Platforms: Linux x64 and arm64 only, on a Node the SDK supports. On macOS
 * and Windows the Computer runs Cursor through the Cursor CLI: nothing here
 * downloads there, whoever calls it (`unsupported_platform`, checked before
 * anything else and again right before the first download).
 *
 * Where it lives: `<Raft home>/computer/runtimes/cursor/<version>/` with a flat
 * `node_modules` (`@cursor/sdk`, `@cursor/sdk-linux-<arch>`, `@bufbuild/protobuf`,
 * ...), so the SDK's own `createRequire` finds its companion and dependencies.
 *
 * Install (cursorSdkPins.ts; never "latest"): for each pinned npm tarball,
 * download it (download.ts: npm first, then the npmmirror registry, same path)
 * and check its `dist.integrity` BEFORE anything is unpacked; extract it with
 * the strict tar reader (strictTar.ts: regular files and directories only)
 * into a staging dir `.<version>-<tag>.staging/`; check that the files the
 * reader saw hash to the pinned manifest digest; mode 0755 only for the files
 * the archive marked executable (the companion's `bin/rg`, `bin/cursorsandbox`).
 * Then the manifest file and, last, the marker are written, and the staging
 * dir is renamed to `<version>` in one step. EEXIST/ENOTEMPTY there means
 * another daemon sharing this Raft home won the race: ours is discarded and
 * theirs verified. No lock file: the rename is the only step that makes
 * anything visible.
 *
 * Verify (verifyCursorSdk): the manifest beside the tree must hash, package by
 * package, to the compiled-in `manifestSha256`; then every file on disk is
 * lstat'ed (no links), sized and stream-hashed against it, executables must
 * be executable, and nothing else may sit in the tree. It runs at daemon start
 * (off the start path) and after an install; `isCursorSdkReady()` is its last
 * answer and never hashes. See cursorSdkManifest.ts for why the on-disk
 * manifest cannot vouch for itself.
 *
 * Triggers: only a Cursor start the server routed to OAR (`oar_launch`).
 * Nothing is fetched at daemon start or for a Computer without Cursor agents.
 * Rules, as for the native Kimi build (kimiNative.ts):
 * - single-flight per process; never throws; returns before any network wait;
 * - after a failed install no new one for CURSOR_SDK_INSTALL_RETRY_AFTER_MS,
 *   after CURSOR_SDK_MAX_CONSECUTIVE_INSTALL_FAILURES in a row none until the
 *   daemon restarts; a tree this process placed that later fails verify counts
 *   as a failure (`lost_after_install`);
 * - a child that could not load the installed SDK for a deterministic cause,
 *   or several times in a row (reportCursorSdkStartFailure), blocks
 *   re-download until the tree changes (its marker is another file) or the
 *   daemon restarts; one transient failure changes nothing;
 * - free space: the tarballs plus the unpacked tree with a margin
 *   (cursorSdkRequiredFreeBytes), or `no_space`;
 * - a running install touches its staging dir every minute; stale temp files
 *   and staging dirs are removed at daemon start and before each install;
 *   other version dirs only at daemon start and only when no daemon has used
 *   them for a day (a running child of another daemon may still load from one);
 * - an install that ends without a ready SDK calls `onInstallFailed`, so the
 *   agents told to wait for it hear what failed.
 *
 * The last failure is also written to `.install-status.json` beside the
 * version dirs, for Raft Code's probe (another process) to show; it is text
 * input only, its codes are mapped through a closed table (cursorSdkText.ts).
 */
import { constants as fsConstants, type Dirent } from "node:fs";
import { chmod, lstat, mkdir, open, readdir, readFile, rename, rm, statfs, unlink, utimes, writeFile } from "node:fs/promises";
import path from "node:path";
import { logger } from "../logger";
import { resolveRaftHome } from "../raftHome";
import {
  CURSOR_SDK_ENTRY,
  CURSOR_SDK_MIN_NODE,
  CURSOR_SDK_PINS,
  CURSOR_SDK_REGISTRIES,
  cursorSdkTargetFor,
  type CursorSdkPin,
  type CursorSdkPinTable,
} from "./cursorSdkPins";
import {
  manifestDocument,
  manifestFilesFromEntries,
  manifestSha256,
  parseManifestDocument,
  type CursorSdkManifestFile,
} from "./cursorSdkManifest";
import {
  downloadPinned,
  fileIdentity,
  hashRegularFile,
  InstallBackoff,
  InstallFailure,
  lstatOrNull,
  recordInstallEvent,
  RUNTIME_INSTALL_EVENT,
  uniqueTempTag,
  type DownloadTrace,
  type InstallEventAttrs,
  type InstallRecordEvent,
} from "./download";
import { extractStrictTarGz, StrictTarError } from "./strictTar";
import { cursorSdkRefusalText } from "./cursorSdkText";

export type CursorSdkUnavailableCause =
  /** macOS, Windows, anything not Linux: the Cursor CLI runs Cursor there. */
  | "unsupported_platform"
  /** Linux on an architecture with no pinned companion. */
  | "unsupported_target"
  /** Node below the SDK's `engines.node`. */
  | "node_too_old"
  | "not_installed"
  /** The tree on disk is being hashed (daemon start, or before an install). */
  | "verifying"
  /** Downloading and unpacking now. */
  | "installing"
  /** The last install failed and the backoff holds (see `failure`). */
  | "install_failed"
  /** The tree on disk failed verification; the next install replaces it. */
  | "verify_failed"
  /** The SDK child could not load the installed tree (reportCursorSdkStartFailure). */
  | "start_failed";

export const CURSOR_SDK_STEPS = ["space", "download", "verify_download", "unpack", "verify_files", "place", "verify_installed", "start"] as const;
export type CursorSdkStep = (typeof CURSOR_SDK_STEPS)[number];

/** A step a shared helper reported (download.ts throws its own step names), as one of ours; anything else is `place`. */
function cursorSdkStep(step: string): CursorSdkStep {
  return (CURSOR_SDK_STEPS as readonly string[]).includes(step) ? (step as CursorSdkStep) : "place";
}

/** Why the last install (or load) failed, for the texts (cursorSdkText.ts): a closed step and reason. */
export interface CursorSdkFailure {
  step: CursorSdkStep;
  reason: string;
  /** Whether this process installs again by itself (after the backoff); false after the failure limit or a start failure. */
  retries: boolean;
  /** When the backoff ends (ms epoch), when `retries`. */
  retryAt?: number;
  /** `space`: the free space the install needs, in MB (cursorSdkRequiredFreeBytes). */
  requiredFreeMb?: number;
}

export type CursorSdkResolution =
  | { kind: "available"; version: string; dir: string; entry: string }
  | { kind: "unavailable"; cause: CursorSdkUnavailableCause; failure?: CursorSdkFailure };

export type CursorSdkInstallTrigger = "oar_launch";

export const CURSOR_SDK_INSTALL_RETRY_AFTER_MS = 60 * 60_000;
export const CURSOR_SDK_MAX_CONSECUTIVE_INSTALL_FAILURES = 3;
/** One tarball, headers to last byte. */
export const CURSOR_SDK_DOWNLOAD_TIMEOUT_MS = 10 * 60_000;
export const CURSOR_SDK_DOWNLOAD_IDLE_TIMEOUT_MS = 60_000;
/**
 * A `*.tgz.part` not written for this long is left from an install that never
 * finished: a download in flight writes at least every idle timeout (1 min).
 */
export const CURSOR_SDK_STALE_MS = 15 * 60_000;
/**
 * An install in flight touches its staging dir every CURSOR_SDK_HEARTBEAT_MS
 * (a timer, whatever the download is doing), so another daemon sharing this
 * Raft home removes a staging dir only once nothing has touched it for this
 * long: its install is gone.
 */
export const CURSOR_SDK_STALE_STAGING_MS = 30 * 60_000;
export const CURSOR_SDK_HEARTBEAT_MS = 60_000;
/** Raft Code reads a staging dir touched this recently as an install running. */
export const CURSOR_SDK_INSTALLING_FRESH_MS = 5 * CURSOR_SDK_HEARTBEAT_MS;
/**
 * A daemon whose SDK is ready touches its version dir at start and every
 * CURSOR_SDK_IN_USE_TOUCH_MS; another version dir is removed at a daemon start
 * only when nothing touched it for CURSOR_SDK_OLD_VERSION_UNUSED_MS, so a
 * version another daemon still runs children from is left alone.
 */
export const CURSOR_SDK_IN_USE_TOUCH_MS = 6 * 60 * 60_000;
export const CURSOR_SDK_OLD_VERSION_UNUSED_MS = 24 * 60 * 60_000;
/**
 * Load failures of the child that a retry of the same tree cannot fix
 * (a native module that will not load, a missing module, a file the child
 * may not read): one latches the SDK off (reportCursorSdkStartFailure).
 * Anything else (a slow cold start past OAR's ready timeout, the child
 * killed, OOM) counts as transient: only this many in a row latch it.
 */
export const CURSOR_SDK_DETERMINISTIC_LOAD_FAILURES: ReadonlySet<string> = new Set([
  "ERR_DLOPEN_FAILED",
  "ERR_MODULE_NOT_FOUND",
  "MODULE_NOT_FOUND",
  "ERR_PACKAGE_PATH_NOT_EXPORTED",
  "ERR_UNSUPPORTED_DIR_IMPORT",
  "ERR_REQUIRE_ESM",
  "EACCES",
  "ENOENT",
  "ENOEXEC",
  "ELOOP",
]);
export const CURSOR_SDK_TRANSIENT_START_FAILURE_LIMIT = 3;
/** Headroom over the pinned tarballs and the unpacked tree. */
const FREE_SPACE_MARGIN = 1.25;

export const CURSOR_SDK_MARKER = ".raft-installed.json";
export const CURSOR_SDK_MANIFEST = ".raft-manifest.json";
/** Beside the version dirs: the last failed install, for Raft Code's probe. */
export const CURSOR_SDK_STATUS_FILE = ".install-status.json";
const MANIFEST_MAX_BYTES = 8 * 1024 * 1024;

export interface CursorSdkConfig {
  raftHome?: string;
  recordEvent?: InstallRecordEvent;
  /** Called when `isCursorSdkReady()` flips (core.ts re-emits `ready` and wakes agents waiting for it). */
  onReadyChange?: (ready: boolean) => void;
  /** Called when an install this process ran (or found failing after it) ended without a ready SDK (core.ts wakes agents told to wait, so they hear what failed). */
  onInstallFailed?: (failure: CursorSdkFailure) => void;
  /** Tests: the staging heartbeat. */
  heartbeatMs?: number;
  /** Tests: their own table and registries (a local server). */
  pins?: CursorSdkPinTable;
  registries?: readonly string[];
  platform?: NodeJS.Platform;
  arch?: string;
  nodeVersion?: string;
  now?: () => number;
  downloadTimeoutMs?: number;
  downloadIdleTimeoutMs?: number;
  /** Tests: free bytes of the runtimes dir's filesystem. */
  freeBytes?: (dir: string) => Promise<number>;
}

interface StartFailure {
  cause: string;
  /** The marker of the tree the child failed to load (dev/ino/size/mtime); filled at the first lstat after the report. */
  identity: string | null | undefined;
}

interface CursorSdkState {
  config: CursorSdkConfig;
  ready: boolean;
  inflight: Promise<CursorSdkResolution> | null;
  verifying: Promise<CursorSdkResolution> | null;
  installing: boolean;
  /** The last verify found a tree that failed (not a missing one). */
  verifyFailed: boolean;
  backoff: InstallBackoff;
  lastFailure: Omit<CursorSdkFailure, "retries" | "retryAt"> | null;
  startFailure: StartFailure | null;
  /** Transient child load failures in a row (reset by a load that worked). */
  transientStartFailures: number;
  placed: boolean;
  /** The last verify_failed reason recorded, so a tree failing the same way on every start is traced once. */
  lastVerifyReason: string | null;
  inUseTimer: NodeJS.Timeout | null;
}

function freshState(config: CursorSdkConfig = {}): CursorSdkState {
  return {
    config,
    ready: false,
    inflight: null,
    verifying: null,
    installing: false,
    verifyFailed: false,
    backoff: new InstallBackoff(CURSOR_SDK_INSTALL_RETRY_AFTER_MS, CURSOR_SDK_MAX_CONSECUTIVE_INSTALL_FAILURES),
    lastFailure: null,
    startFailure: null,
    transientStartFailures: 0,
    placed: false,
    lastVerifyReason: null,
    inUseTimer: null,
  };
}

let state = freshState();

export function configureCursorSdk(config: CursorSdkConfig): void {
  state.config = { ...state.config, ...config };
}

/** Test-only: forget everything. */
export function resetCursorSdkForTests(config: CursorSdkConfig = {}): void {
  if (state.inUseTimer) clearInterval(state.inUseTimer);
  state = freshState(config);
}

function now(): number {
  return (state.config.now ?? Date.now)();
}

function hostPlatform(): NodeJS.Platform {
  return state.config.platform ?? process.platform;
}

function nodeTooOld(): boolean {
  const [major = 0, minor = 0] = (state.config.nodeVersion ?? process.versions.node).split(".").map(Number);
  return major < CURSOR_SDK_MIN_NODE[0] || (major === CURSOR_SDK_MIN_NODE[0] && minor < CURSOR_SDK_MIN_NODE[1]);
}

export type CursorSdkHostRefusal = "unsupported_platform" | "unsupported_target" | "node_too_old";

/** Why this host never installs the SDK, or null. Linux first, before anything else is read. No file access. */
export function cursorSdkHostRefusal(): CursorSdkHostRefusal | null {
  return hostRefusal();
}

function hostRefusal(): CursorSdkHostRefusal | null {
  if (hostPlatform() !== "linux") return "unsupported_platform";
  if (hostPin() === null) return "unsupported_target";
  if (nodeTooOld()) return "node_too_old";
  return null;
}

function hostPin(): CursorSdkPin | null {
  const target = cursorSdkTargetFor(hostPlatform(), state.config.arch ?? process.arch);
  if (!target) return null;
  return (state.config.pins ?? CURSOR_SDK_PINS)[target] ?? null;
}

/** The pinned version this host installs, or null where nothing is installed. */
export function cursorSdkPinnedVersion(): string | null {
  return hostRefusal() ? null : hostPin()?.version ?? null;
}

/** Linux x64/arm64 with a pin, on a Node the SDK supports. No file access. Gates `runtime-host:oar:cursor` on a SEA. */
export function cursorSdkSupportedTarget(): boolean {
  return hostRefusal() === null;
}

/** The last verify result (startup, after an install). Never hashes. */
export function isCursorSdkReady(): boolean {
  return state.ready;
}

/** `<Raft home>/computer/runtimes/cursor`. */
export function cursorSdkRuntimesDir(raftHome: string = state.config.raftHome ?? resolveRaftHome()): string {
  return path.join(raftHome, "computer", "runtimes", "cursor");
}

function versionDirFor(pin: CursorSdkPin): string {
  return path.join(cursorSdkRuntimesDir(), pin.version);
}

function available(pin: CursorSdkPin): CursorSdkResolution {
  const dir = versionDirFor(pin);
  return { kind: "available", version: pin.version, dir, entry: path.join(dir, ...CURSOR_SDK_ENTRY.split("/")) };
}

/**
 * Free space an install needs: the pinned tarballs (each downloaded before it
 * is unpacked) plus the unpacked tree (the inflated tar sizes), with a margin.
 */
export function cursorSdkRequiredFreeBytes(pin: CursorSdkPin): number {
  const tarballs = pin.packages.reduce((sum, pkg) => sum + pkg.size, 0);
  const tree = pin.packages.reduce((sum, pkg) => sum + pkg.tarBytes, 0);
  return Math.ceil((tarballs + tree) * FREE_SPACE_MARGIN);
}

/** cursorSdkRequiredFreeBytes for this host's pin in MB (2^20 bytes), rounded up; null where nothing is installed. */
export function cursorSdkRequiredFreeMb(): number | null {
  const pin = hostPin();
  return pin && !hostRefusal() ? Math.ceil(cursorSdkRequiredFreeBytes(pin) / (1024 * 1024)) : null;
}

function failureNow(): CursorSdkFailure | undefined {
  if (!state.lastFailure) return undefined;
  const at = state.backoff.lastFailureAt;
  const retries = state.backoff.consecutiveFailures < state.backoff.maxConsecutive;
  return { ...state.lastFailure, retries, ...(retries && at !== null ? { retryAt: at + state.backoff.retryAfterMs } : {}) };
}

/**
 * What a start can know right now, without touching the disk: available
 * (verified), or why not. Synchronous, for `supports()` and the texts.
 */
export function cursorSdkStatus(): CursorSdkResolution {
  const refusal = hostRefusal();
  if (refusal) return { kind: "unavailable", cause: refusal };
  const pin = hostPin()!;
  if (state.ready) return available(pin);
  if (state.startFailure) return { kind: "unavailable", cause: "start_failed", failure: { step: "start", reason: state.startFailure.cause, retries: false } };
  if (state.installing) return { kind: "unavailable", cause: "installing" };
  if (state.verifying) return { kind: "unavailable", cause: "verifying" };
  if (state.lastFailure && state.backoff.active(now())) return { kind: "unavailable", cause: "install_failed", failure: failureNow()! };
  if (state.verifyFailed) return { kind: "unavailable", cause: "verify_failed" };
  return { kind: "unavailable", cause: "not_installed" };
}

/**
 * Resolves when no verify of the tree on disk runs in this process (at once
 * when none does): local hashing, about a second. Never waits for a download.
 * Never rejects.
 */
export function cursorSdkSettled(): Promise<void> {
  const running = state.verifying;
  return running ? running.then(() => {}, () => {}) : Promise.resolve();
}

function setReady(next: boolean): void {
  if (state.ready === next) return;
  state.ready = next;
  try {
    state.config.onReadyChange?.(next);
  } catch {
    // A listener failure never changes install or verify outcomes.
  }
}

function record(attrs: InstallEventAttrs, status: "ok" | "error"): void {
  recordInstallEvent({ logPrefix: "[Cursor SDK]", base: { runtime: "cursor", install_source: "npm_pinned" }, sink: state.config.recordEvent }, attrs, status);
}

/** Exported for tests and the trace allow-list (core.ts). */
export const CURSOR_SDK_INSTALL_EVENT = RUNTIME_INSTALL_EVENT;

// ----- verify -----

type TreeCheck = { ok: true } | { ok: false; missing: boolean; reason: string };

/**
 * Hashes the installed tree against the pinned manifest digests (see the top).
 * `missing`: no version dir at all (not installed, not a failure).
 */
async function checkTree(pin: CursorSdkPin, dir: string): Promise<TreeCheck> {
  const fail = (reason: string): TreeCheck => ({ ok: false, missing: false, reason });
  const top = await lstatOrNull(dir);
  if (!top) return { ok: false, missing: true, reason: "not_installed" };
  if (!top.isDirectory()) return fail("not_directory");
  const marker = await lstatOrNull(path.join(dir, CURSOR_SDK_MARKER));
  if (!marker || !marker.isFile()) return fail("marker_missing");
  const manifestText = await readSmallRegularFile(path.join(dir, CURSOR_SDK_MANIFEST));
  if (manifestText === null) return fail("manifest_missing");
  const packages = parseManifestDocument(manifestText);
  if (!packages || packages.size !== pin.packages.length) return fail("manifest_mismatch");
  const expected = new Map<string, CursorSdkManifestFile>();
  const packageRoots = new Set<string>();
  for (const pkg of pin.packages) {
    const files = packages.get(pkg.name);
    // The trust anchor: the compiled-in digest of what the verified tarball held.
    if (!files || files.length !== pkg.files || manifestSha256(files) !== pkg.manifestSha256) return fail("manifest_mismatch");
    const root = `node_modules/${pkg.name}`;
    packageRoots.add(root);
    for (const file of files) expected.set(`${root}/${file.path}`, file);
  }
  const unexpected = await findUnexpected(dir, expected, packageRoots);
  if (unexpected) return fail(unexpected);
  const posix = hostPlatform() !== "win32";
  for (const [rel, file] of expected) {
    const full = path.join(dir, ...rel.split("/"));
    const stats = await lstatOrNull(full);
    if (!stats) return fail("missing_file");
    if (!stats.isFile()) return fail("not_regular_file");
    if (stats.size !== file.size) return fail("size_mismatch");
    if (posix && file.executable && (stats.mode & 0o100) === 0) return fail("mode_mismatch");
    const digest = await hashRegularFile(full, stats);
    if (digest === null) return fail("not_regular_file");
    if (digest !== file.sha256) return fail("hash_mismatch");
  }
  return { ok: true };
}

async function readSmallRegularFile(file: string): Promise<string | null> {
  const stats = await lstatOrNull(file);
  if (!stats || !stats.isFile() || stats.size > MANIFEST_MAX_BYTES) return null;
  // O_NONBLOCK: a FIFO swapped in after the lstat must not hang the verify; the fstat below refuses it.
  const flags = process.platform === "win32" ? 0 : fsConstants.O_NOFOLLOW | fsConstants.O_NONBLOCK;
  const fh = await open(file, fsConstants.O_RDONLY | flags);
  try {
    const opened = await fh.stat();
    if (!opened.isFile() || opened.ino !== stats.ino || opened.dev !== stats.dev) return null;
    return await fh.readFile("utf8");
  } finally {
    await fh.close().catch(() => {});
  }
}

/** Anything in the tree the manifest does not list (links included); directories only as parents of listed files or inside a package. */
async function findUnexpected(dir: string, expected: ReadonlyMap<string, CursorSdkManifestFile>, packageRoots: ReadonlySet<string>): Promise<string | null> {
  const parents = new Set<string>();
  for (const rel of expected.keys()) {
    const segments = rel.split("/");
    for (let i = 1; i < segments.length; i += 1) parents.add(segments.slice(0, i).join("/"));
  }
  const insidePackage = (rel: string) => [...packageRoots].some((root) => rel === root || rel.startsWith(`${root}/`));
  const walk = async (rel: string): Promise<string | null> => {
    let entries: Dirent[];
    try {
      entries = await readdir(rel === "" ? dir : path.join(dir, ...rel.split("/")), { withFileTypes: true });
    } catch {
      return "unreadable_dir";
    }
    for (const entry of entries) {
      const child = rel === "" ? entry.name : `${rel}/${entry.name}`;
      if (entry.isDirectory()) {
        if (!parents.has(child) && !insidePackage(child)) return "unexpected_entry";
        const found = await walk(child);
        if (found) return found;
      } else if (entry.isFile()) {
        if (rel === "" && (entry.name === CURSOR_SDK_MARKER || entry.name === CURSOR_SDK_MANIFEST)) continue;
        if (!expected.has(child)) return "unexpected_entry";
      } else {
        return entry.isSymbolicLink() ? "symlink" : "not_regular_file";
      }
    }
    return null;
  };
  return walk("");
}

/** Whether the tree at `dir` verifies right now; a read error counts as "not known good", never moving it aside on its own (see installPinned). */
async function treeGoodNow(pin: CursorSdkPin, dir: string): Promise<boolean> {
  try {
    return (await checkTree(pin, dir)).ok;
  } catch {
    return false;
  }
}

async function markerIdentity(pin: CursorSdkPin): Promise<string | null> {
  try {
    const stats = await lstatOrNull(path.join(versionDirFor(pin), CURSOR_SDK_MARKER));
    return stats ? fileIdentity(stats) : null;
  } catch {
    return null;
  }
}

/** Whether a reported start failure still holds: the tree it was about is still the one there (or none is). */
async function startFailureHolds(pin: CursorSdkPin): Promise<boolean> {
  const failure = state.startFailure;
  if (!failure) return false;
  const identity = await markerIdentity(pin);
  if (failure.identity === undefined) failure.identity = identity;
  if (identity === null || identity === failure.identity) return true;
  state.startFailure = null;
  return false;
}

/**
 * Full verify of the installed tree (every file hashed). Sets
 * `isCursorSdkReady()`. Single-flight; never throws. Records a diagnostic for
 * a tree that is there and fails, none for no tree.
 */
export function verifyCursorSdk(): Promise<CursorSdkResolution> {
  if (state.verifying) return state.verifying;
  const run = verifyNow(false).finally(() => {
    if (state.verifying === run) state.verifying = null;
  });
  state.verifying = run;
  return run;
}

async function verifyNow(afterInstall: boolean): Promise<CursorSdkResolution> {
  const refusal = hostRefusal();
  if (refusal) {
    setReady(false);
    return { kind: "unavailable", cause: refusal };
  }
  const pin = hostPin()!;
  const started = now();
  try {
    if (await startFailureHolds(pin)) {
      setReady(false);
      return cursorSdkStatus();
    }
    const check = await checkTree(pin, versionDirFor(pin));
    if (check.ok) {
      state.verifyFailed = false;
      state.lastVerifyReason = null;
      if (state.placed && !afterInstall) state.backoff.verifiedIntact();
      markInUse(pin);
      setReady(true);
      return available(pin);
    }
    setReady(false);
    // Only a definite mismatch lets the next install move this tree aside.
    state.verifyFailed = !check.missing;
    if (!check.missing) recordVerifyFailure(check.reason, pin, now() - started);
    return { kind: "unavailable", cause: check.missing ? "not_installed" : "verify_failed" };
  } catch (err) {
    // An error reading the tree (EMFILE, EACCES, ...) is not a mismatch: the
    // tree may be fine and in use by another daemon, so it is never moved aside.
    const code = (err as NodeJS.ErrnoException).code;
    setReady(false);
    state.verifyFailed = false;
    recordVerifyFailure(typeof code === "string" ? code : "error", pin);
    return { kind: "unavailable", cause: "verify_failed" };
  }
}

/** One event per reason in a row: a tree failing the same way on every start is traced once. */
function recordVerifyFailure(reason: string, pin: CursorSdkPin, durationMs?: number): void {
  if (state.lastVerifyReason === reason) return;
  state.lastVerifyReason = reason;
  record({ trigger: "verify", outcome: "verify_failed", step: "verify_installed", reason, version: pin.version, target: pin.target, duration_ms: durationMs }, "error");
}

/** This daemon uses the pinned version: its dir's mtime says so to other daemons' startup cleanup (CURSOR_SDK_OLD_VERSION_UNUSED_MS). */
function markInUse(pin: CursorSdkPin): void {
  const touch = () => {
    const at = new Date(now());
    void utimes(versionDirFor(pin), at, at).catch(() => {});
  };
  touch();
  if (state.inUseTimer) return;
  state.inUseTimer = setInterval(() => {
    if (state.ready) touch();
  }, CURSOR_SDK_IN_USE_TOUCH_MS);
  state.inUseTimer.unref?.();
}

/**
 * Daemon start: remove what unfinished installs and earlier versions left,
 * then verify the tree when there is one (no event when there is none).
 * Downloads nothing.
 */
export function verifyCursorSdkAtStartup(): Promise<void> {
  const refusal = hostRefusal();
  const pin = hostPin();
  if (refusal || !pin) {
    // Said once per daemon start, so a macOS/Windows single-file Computer's log and trace show why Cursor stays on its CLI.
    if (refusal) recordRefusal("startup", refusal);
    return Promise.resolve();
  }
  if (state.verifying) return state.verifying.then(() => {});
  // Registered as the verify from the first await: a start meanwhile reads
  // `verifying` and waits (cursorSdkSettled), never "not installed".
  const run = (async () => {
    await removeLeftovers({ otherVersionsOf: pin.version });
    // A restart ends any backoff: an earlier failure no longer says what happens next.
    await writeStatusFile(null);
    return verifyNow(false);
  })().finally(() => {
    if (state.verifying === run) state.verifying = null;
  });
  state.verifying = run;
  return run.then(() => {});
}

/** A refused host: the closed reason in the trace, and the sentence a person reads in the log line. */
function recordRefusal(trigger: string, refusal: CursorSdkHostRefusal): void {
  record({ trigger, outcome: "unsupported", reason: refusal }, "ok");
  logger.info(`[Cursor SDK] not installed on this Computer: ${cursorSdkRefusalText(refusal)}`);
}

// ----- start failures -----

function boundedCause(cause: string): string {
  const cleaned = cause.replace(/[\u0000-\u001f\u007f]+/g, " ").trim();
  return (cleaned.length > 0 ? cleaned : "unknown").slice(0, 200);
}

/**
 * The SDK child could not load the installed tree. A deterministic cause
 * (CURSOR_SDK_DETERMINISTIC_LOAD_FAILURES: ERR_DLOPEN_FAILED, a missing
 * module, ...) or CURSOR_SDK_TRANSIENT_START_FAILURE_LIMIT other failures in a
 * row (a timeout, the child killed) mark it not ready and, until the tree
 * changes (another marker file) or the daemon restarts, nothing is downloaded
 * again: a tree whose hashes are fine would only loop against whatever stops
 * it loading. A single transient failure is traced and changes nothing. Pass a
 * closed code, never stderr or a path.
 */
export function reportCursorSdkStartFailure(cause: string): void {
  const pin = hostPin();
  const bounded = boundedCause(cause);
  if (!CURSOR_SDK_DETERMINISTIC_LOAD_FAILURES.has(bounded)) {
    state.transientStartFailures += 1;
    if (state.transientStartFailures < CURSOR_SDK_TRANSIENT_START_FAILURE_LIMIT) {
      record({ outcome: "start_failed_transient", step: "start", reason: bounded, consecutive_failures: state.transientStartFailures, version: pin?.version, target: pin?.target }, "error");
      return;
    }
  }
  state.transientStartFailures = 0;
  const failure: StartFailure = { cause: bounded, identity: undefined };
  state.startFailure = failure;
  setReady(false);
  record({ outcome: "start_failed", step: "start", reason: failure.cause, version: pin?.version, target: pin?.target }, "error");
  if (!pin) return;
  void markerIdentity(pin).then((identity) => {
    if (failure.identity === undefined) failure.identity = identity;
  });
}

/** A Cursor child loaded the installed SDK: the run of transient load failures is over. */
export function reportCursorSdkStartSucceeded(): void {
  state.transientStartFailures = 0;
}

// ----- install -----

/**
 * Install the pinned SDK unless a verified one is there. Only for a Cursor
 * start the server routed to OAR. Single-flight, never rejects, returns its
 * promise before any network wait: safe to fire and forget.
 */
export function ensureCursorSdkInstalled(options: { trigger: CursorSdkInstallTrigger }): Promise<CursorSdkResolution> {
  if (state.inflight) return state.inflight;
  const run = Promise.resolve()
    .then(() => ensureInstalled(options.trigger))
    .catch((err: unknown) => {
      logger.error("[Cursor SDK] install failed unexpectedly", err);
      state.installing = false;
      setReady(false);
      return cursorSdkStatus();
    })
    .then((result) => {
      // Every run that ends without a ready SDK tells the waiting agents (see notifyInstallFailed).
      notifyInstallFailed(result);
      return result;
    })
    .finally(() => {
      if (state.inflight === run) state.inflight = null;
    });
  state.inflight = run;
  return run;
}

async function ensureInstalled(trigger: CursorSdkInstallTrigger): Promise<CursorSdkResolution> {
  const refusal = hostRefusal();
  if (refusal) {
    // Before any file or network access: macOS and Windows keep the Cursor CLI.
    recordRefusal(trigger, refusal);
    return { kind: "unavailable", cause: refusal };
  }
  const pin = hostPin()!;
  const current = await verifyCursorSdk();
  if (current.kind === "available") return current;
  if (current.cause === "start_failed") return current;
  if (state.placed) {
    state.placed = false;
    state.backoff.failed(now());
    state.lastFailure = { step: "verify_installed", reason: "lost_after_install" };
    record({ trigger, outcome: "failed", step: "verify_installed", reason: "lost_after_install", previous: current.cause, version: pin.version, target: pin.target, consecutive_failures: state.backoff.consecutiveFailures }, "error");
  }
  // A lost install is a failure too (recorded above); either way the run ends here, not ready.
  if (state.backoff.active(now())) return cursorSdkStatus();

  state.installing = true;
  let outcome: InstallOutcome;
  try {
    outcome = await installPinned(pin, trigger, current.cause, state.verifyFailed);
  } finally {
    state.installing = false;
  }
  if (outcome.ok) {
    const verified = await verifyNow(true);
    if (verified.kind === "available") {
      state.placed = true;
      state.backoff.installed();
      state.lastFailure = null;
      await writeStatusFile(null);
      return verified;
    }
    outcome = { ok: false, failure: { step: "verify_installed", reason: "verify_after_install" } };
  }
  state.backoff.failed(now());
  state.lastFailure = outcome.failure;
  await writeStatusFile(outcome.failure);
  return cursorSdkStatus();
}

/**
 * Every install run that ends without a ready SDK tells `onInstallFailed`
 * (a failed install, a lost one, an unexpected error, and a run that only
 * found the backoff active or the load-failure hold), so an agent told
 * "continues by itself" while any run was going is always woken to see what
 * failed. No loop: the OAR host wakes only agents waiting, and a start that
 * reads a failure is failed with it and never waits again; with nobody
 * waiting the call does nothing.
 */
function notifyInstallFailed(status: CursorSdkResolution): void {
  if (status.kind !== "unavailable" || !status.failure) return;
  try {
    state.config.onInstallFailed?.(status.failure);
  } catch {
    // A listener failure never changes the outcome.
  }
}

type InstallOutcome = { ok: true } | { ok: false; failure: { step: CursorSdkStep; reason: string; requiredFreeMb?: number } };

/** Free bytes for an unprivileged writer on the filesystem holding `dir`. */
async function freeBytes(dir: string): Promise<number> {
  if (state.config.freeBytes) return state.config.freeBytes(dir);
  const stats = await statfs(dir);
  return Number(stats.bavail) * Number(stats.bsize);
}

const PART_FILE = /^\.cursor-sdk-.+\.tgz\.part$/;
const STATUS_TEMP = /^\.install-status\.json\..+\.tmp$/;
const TEMP_DIR = /^\..+\.(staging|bad)$/;

/**
 * Leftovers of installs that never finished: `.cursor-sdk-*.tgz.part` and
 * status temp files not written for CURSOR_SDK_STALE_MS, `.<v>-<tag>.staging/`
 * and `.<v>-<tag>.bad/` not touched for CURSOR_SDK_STALE_STAGING_MS (a live
 * install touches its staging dir every minute). At daemon start only: other
 * version dirs no daemon touched for CURSOR_SDK_OLD_VERSION_UNUSED_MS (one in
 * use by another daemon sharing this Raft home is touched every few hours).
 * Real dirs only (a link is unlinked, never followed). Never throws.
 */
async function removeLeftovers(options: { otherVersionsOf?: string } = {}): Promise<number> {
  const root = cursorSdkRuntimesDir();
  let entries: Dirent[];
  try {
    entries = await readdir(root, { withFileTypes: true });
  } catch {
    return 0;
  }
  let removed = 0;
  for (const entry of entries) {
    const full = path.join(root, entry.name);
    try {
      if (entry.name.startsWith(".")) {
        const staleAfter = entry.isDirectory()
          ? (TEMP_DIR.test(entry.name) ? CURSOR_SDK_STALE_STAGING_MS : null)
          : (PART_FILE.test(entry.name) || STATUS_TEMP.test(entry.name) ? CURSOR_SDK_STALE_MS : null);
        if (staleAfter === null) continue;
        const stats = await lstat(full);
        if (now() - stats.mtimeMs < staleAfter) continue;
        await rm(full, { recursive: true, force: true });
        removed += 1;
      } else if (options.otherVersionsOf !== undefined && entry.isDirectory() && entry.name !== options.otherVersionsOf) {
        const stats = await lstat(full);
        if (now() - stats.mtimeMs < CURSOR_SDK_OLD_VERSION_UNUSED_MS) continue;
        await rm(full, { recursive: true, force: true });
        logger.info(`[Cursor SDK] removed old version ${entry.name}`);
      }
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "ENOENT") logger.warn(`[Cursor SDK] could not remove ${entry.name}: ${(err as Error).message}`);
    }
  }
  if (removed > 0) logger.info(`[Cursor SDK] removed ${removed} stale temp file(s) or dir(s)`);
  return removed;
}

/** Best effort: the last failure for Raft Code's probe (another process), or none. Never throws. */
async function writeStatusFile(failure: { step: CursorSdkStep; reason: string; requiredFreeMb?: number } | null): Promise<void> {
  const file = path.join(cursorSdkRuntimesDir(), CURSOR_SDK_STATUS_FILE);
  if (!failure) {
    await unlink(file).catch(() => {});
    return;
  }
  const temp = `${file}.${uniqueTempTag()}.tmp`;
  try {
    const pin = hostPin();
    await writeFile(temp, JSON.stringify({ version: pin?.version, step: failure.step, reason: failure.reason, ...(failure.requiredFreeMb !== undefined ? { requiredFreeMb: failure.requiredFreeMb } : {}), at: now() }), { flag: "wx", mode: 0o644 });
    await rename(temp, file);
  } catch {
    // Display only; never leave the temp file behind.
    await unlink(temp).catch(() => {});
  }
}

/** What Raft Code's probe (another process) can tell from disk: an install running (a fresh staging dir), the last failure, or neither. */
export interface CursorSdkDiskFailure {
  step: string;
  reason: string;
  requiredFreeMb?: number;
}

export async function readCursorSdkDiskStatus(raftHome?: string): Promise<{ installing: boolean; failure: CursorSdkDiskFailure | null }> {
  const root = cursorSdkRuntimesDir(raftHome);
  let installing = false;
  try {
    for (const entry of await readdir(root, { withFileTypes: true })) {
      if (!entry.isDirectory() || !entry.name.endsWith(".staging")) continue;
      const stats = await lstat(path.join(root, entry.name));
      if (now() - stats.mtimeMs < CURSOR_SDK_INSTALLING_FRESH_MS) installing = true;
    }
  } catch {
    // No runtimes dir: nothing installed or running.
  }
  let failure: CursorSdkDiskFailure | null = null;
  try {
    const raw = JSON.parse(await readFile(path.join(root, CURSOR_SDK_STATUS_FILE), "utf8")) as { step?: unknown; reason?: unknown; requiredFreeMb?: unknown };
    if (typeof raw.step === "string" && typeof raw.reason === "string") {
      const mb = raw.requiredFreeMb;
      failure = {
        step: raw.step.slice(0, 40),
        reason: raw.reason.slice(0, 80),
        ...(typeof mb === "number" && Number.isSafeInteger(mb) && mb > 0 && mb < 1_000_000 ? { requiredFreeMb: mb } : {}),
      };
    }
  } catch {
    // None, or unreadable: no failure to show.
  }
  return { installing, failure };
}

function packageDir(staging: string, name: string): string {
  return path.join(staging, "node_modules", ...name.split("/"));
}

async function installPinned(pin: CursorSdkPin, trigger: CursorSdkInstallTrigger, previous: CursorSdkUnavailableCause, replaceBadTree: boolean): Promise<InstallOutcome> {
  const started = now();
  const root = cursorSdkRuntimesDir();
  const versionDir = versionDirFor(pin);
  const tag = uniqueTempTag();
  const staging = path.join(root, `.${pin.version}-${tag}.staging`);
  const parts: string[] = [];
  const total: DownloadTrace = { responded: false, bytes: 0 };
  let currentPackage: string | undefined;
  let packageTrace: DownloadTrace | null = null;
  let step: CursorSdkStep = "place";
  let heartbeat: NodeJS.Timeout | null = null;
  const requiredFreeBytes = cursorSdkRequiredFreeBytes(pin);
  const staleRemoved = await removeLeftovers();
  const common = { trigger, version: pin.version, target: pin.target, previous, ...(staleRemoved > 0 ? { stale_parts_removed: staleRemoved } : {}) };
  record({ ...common, outcome: "started" }, "ok");
  try {
    // Second line of the platform gate, right before the first byte is fetched.
    if (hostPlatform() !== "linux") throw new InstallFailure("download", "unsupported_platform");
    await mkdir(root, { recursive: true, mode: 0o755 });
    step = "space";
    if ((await freeBytes(root)) < requiredFreeBytes) throw new InstallFailure("space", "no_space");
    step = "place";
    await mkdir(path.join(staging, "node_modules"), { recursive: true, mode: 0o755 });
    // Liveness for other daemons' stale sweeps (CURSOR_SDK_STALE_STAGING_MS), whatever a download is doing.
    heartbeat = setInterval(() => {
      const at = new Date();
      void utimes(staging, at, at).catch(() => {});
    }, state.config.heartbeatMs ?? CURSOR_SDK_HEARTBEAT_MS);
    heartbeat.unref?.();
    const manifests = new Map<string, CursorSdkManifestFile[]>();
    for (const [index, pkg] of pin.packages.entries()) {
      currentPackage = pkg.name;
      step = "download";
      const part = path.join(root, `.cursor-sdk-${tag}-${index}.tgz.part`);
      parts.push(part);
      const trace: DownloadTrace = { responded: false, bytes: 0 };
      packageTrace = trace;
      await downloadPinned({
        urls: (state.config.registries ?? CURSOR_SDK_REGISTRIES).map((registry) => `${registry}${pkg.tarballPath}`),
        destPath: part,
        size: pkg.size,
        digest: { integrity: pkg.integrity },
        isolationKey: "cursor-sdk-download",
        timeoutMs: state.config.downloadTimeoutMs ?? CURSOR_SDK_DOWNLOAD_TIMEOUT_MS,
        idleTimeoutMs: state.config.downloadIdleTimeoutMs ?? CURSOR_SDK_DOWNLOAD_IDLE_TIMEOUT_MS,
        trace,
        verifyStep: "verify_download",
      });
      total.bytes += trace.bytes;
      total.httpStatus = trace.httpStatus;
      total.cfRay = trace.cfRay;
      total.responded = true;
      if (trace.failedCandidates?.length) (total.failedCandidates ??= []).push(...trace.failedCandidates);
      packageTrace = null;

      step = "unpack";
      const dest = packageDir(staging, pkg.name);
      await mkdir(dest, { recursive: true, mode: 0o755 });
      let entries;
      try {
        entries = await extractStrictTarGz(part, dest, { maxEntries: pkg.entries, maxTotalBytes: pkg.tarBytes });
      } catch (err) {
        throw new InstallFailure("unpack", err instanceof StrictTarError ? err.code : ((err as NodeJS.ErrnoException).code ?? "error"));
      }
      await unlink(part).catch(() => {});

      step = "verify_files";
      const files = manifestFilesFromEntries(entries);
      if (files.length !== pkg.files || manifestSha256(files) !== pkg.manifestSha256) throw new InstallFailure("verify_files", "manifest_mismatch");
      // Covered by the digest already; a cross-check that the pinned executables are the ones made executable.
      const executables = files.filter((file) => file.executable).map((file) => file.path).sort();
      if (executables.join("\n") !== [...pkg.executables].sort().join("\n")) throw new InstallFailure("verify_files", "executables_mismatch");
      step = "place";
      if (hostPlatform() !== "win32") {
        for (const file of files) if (file.executable) await chmod(path.join(dest, ...file.path.split("/")), 0o755);
      }
      manifests.set(pkg.name, files);
    }
    currentPackage = undefined;

    step = "place";
    await writeFile(path.join(staging, CURSOR_SDK_MANIFEST), JSON.stringify(manifestDocument(pin.version, pin.target, manifests)), { flag: "wx", mode: 0o644 });
    // Last: a tree with a marker is complete (not a trust anchor; verify hashes everything).
    await writeFile(
      path.join(staging, CURSOR_SDK_MARKER),
      JSON.stringify({ version: pin.version, target: pin.target, installedAt: new Date(now()).toISOString(), packages: pin.packages.map((pkg) => ({ name: pkg.name, version: pkg.version, manifestSha256: pkg.manifestSha256 })) }),
      { flag: "wx", mode: 0o644 },
    );
    // A tree that definitely failed verify (or a link in its place) is moved aside
    // first, never followed. One that only could not be read is left: if it is
    // fine (another daemon's), the rename below finds it and it is verified.
    // The "bad" verdict is from before the download: another daemon sharing
    // this Raft home may have replaced that tree since with a good one it is
    // now running. So it is verified again right here, and a good tree is kept
    // (ours discarded, theirs used).
    if (replaceBadTree && (await lstatOrNull(versionDir)) && (await treeGoodNow(pin, versionDir))) {
      await rm(staging, { recursive: true, force: true }).catch(() => {});
      if (heartbeat) clearInterval(heartbeat);
      record({ ...common, outcome: "installed_elsewhere", bytes: total.bytes, duration_ms: now() - started }, "ok");
      return { ok: true };
    }
    if (replaceBadTree && (await lstatOrNull(versionDir))) {
      const bad = path.join(root, `.${pin.version}-${tag}.bad`);
      await rename(versionDir, bad);
      await rm(bad, { recursive: true, force: true }).catch(() => {});
    }
    try {
      await rename(staging, versionDir);
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code !== "EEXIST" && code !== "ENOTEMPTY") throw err;
      // Another daemon sharing this Raft home placed it first: theirs is verified next.
      await rm(staging, { recursive: true, force: true }).catch(() => {});
      if (heartbeat) clearInterval(heartbeat);
      record({ ...common, outcome: "installed_elsewhere", bytes: total.bytes, duration_ms: now() - started }, "ok");
      return { ok: true };
    }
  } catch (err) {
    if (heartbeat) clearInterval(heartbeat);
    const failure: InstallFailure<CursorSdkStep> = err instanceof InstallFailure
      ? new InstallFailure(cursorSdkStep(err.step), err.reason)
      : new InstallFailure(step, (err as NodeJS.ErrnoException).code ?? "error");
    if (!(err instanceof InstallFailure)) logger.warn(`[Cursor SDK] ${step} failed: ${(err as Error).message}`);
    await rm(staging, { recursive: true, force: true }).catch(() => {});
    for (const part of parts) await unlink(part).catch(() => {});
    record({
      ...common,
      outcome: "failed",
      step: failure.step,
      reason: failure.reason,
      package: currentPackage,
      http_status: (packageTrace ?? total).httpStatus,
      response: (packageTrace ?? total).responded ? "received" : "none",
      cf_ray: (packageTrace ?? total).cfRay,
      bytes: total.bytes + (packageTrace?.bytes ?? 0),
      failed_candidates: [...(total.failedCandidates ?? []), ...(packageTrace?.failedCandidates ?? [])].join(", ") || undefined,
      duration_ms: now() - started,
    }, "error");
    return {
      ok: false,
      failure: { step: failure.step, reason: failure.reason, ...(failure.step === "space" || failure.reason === "ENOSPC" ? { requiredFreeMb: Math.ceil(requiredFreeBytes / (1024 * 1024)) } : {}) },
    };
  }
  if (heartbeat) clearInterval(heartbeat);
  record({
    ...common,
    outcome: "installed",
    http_status: total.httpStatus,
    response: "received",
    cf_ray: total.cfRay,
    bytes: total.bytes,
    failed_candidates: total.failedCandidates?.join(", ") || undefined,
    duration_ms: now() - started,
  }, "ok");
  return { ok: true };
}
