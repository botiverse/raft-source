import type { BigIntStats } from "node:fs";
import { lstat, mkdir, open, readFile, rm, statfs, writeFile, type FileHandle } from "node:fs/promises";
import path from "node:path";
import { AGENT_MIGRATION_SOURCE_DRAIN_MAX_MS, type AgentMigrationPrecopyAbandonedReason } from "@botiverse/raft-shared";

/**
 * Two-pass move, source side of pass 1 (#wg-agent-migration:#32 §C2, §C3,
 * §C5, PLAN-twopass PR 3). While the agent still runs, the source copies the
 * workspace once (its own bundle, chunk set and control under
 * /resumable/precopy/, sealed with its own DK and runSalt when the generation
 * is encrypted), and writes a manifest of what it packed. It then waits (at
 * most AGENT_MIGRATION_PRECOPY_TARGET_STAGED_WAIT_MS) for the target to report
 * pass 1 staged, ends pass 1 (/precopy/end), and the move goes on as today:
 * drain, stop, quiesce, bundle.
 *
 * Pass 1 never fails the move: whatever goes wrong in it (other than the run
 * being cancelled) ends it `abandoned` with a reason, and the move goes on in
 * one pass. Only pass 2 is authoritative (§00.6 (1)); pass 1 is a warm-up.
 */

/** In the generation root (`<slockHome>/migrations/<mig>/<gen>/`), outside the workspace and the bundle. */
export const AGENT_MIGRATION_PRECOPY_MANIFEST_FILE = "precopy-manifest.ndjson";
/**
 * Written before /precopy/begin and removed when the run ends
 * (removeAgentMigrationPrecopySourceMarker, in the run's finally); one found
 * at the start of a run means this source restarted (crashed) during pass 1.
 */
export const AGENT_MIGRATION_PRECOPY_SOURCE_MARKER_FILE = "precopy-source.json";
const PRECOPY_PROBE_FILE = "precopy-t0.probe";
export const AGENT_MIGRATION_PRECOPY_MANIFEST_SCHEMA_VERSION = "agent-migration-precopy-manifest/v2";
/** §C2: how long the source waits for the target to stage pass 1 before it drains anyway. */
export const AGENT_MIGRATION_PRECOPY_TARGET_STAGED_WAIT_MS = 30 * 60 * 1000;
/**
 * §C3 racy-ctime rule: a file whose ctime is at or after T0 − 2 s (T0: the
 * file-system clock when pass 1 started) is suspect, and pass 2 sends it again
 * whatever its stat says (a write in the same timestamp tick as pass 1's
 * lstat changes neither mtime nor ctime).
 */
export const AGENT_MIGRATION_PRECOPY_RACY_WINDOW_NS = 2_000_000_000n;

const TARGET_STAGED_POLL_INITIAL_MS = 1_000;
const TARGET_STAGED_POLL_MAX_MS = 15_000;
const END_ATTEMPTS = 3;
const MAX_TIMER_MS = 2_147_483_647;
const WRITE_FLUSH_CHARS = 256 * 1024;

/**
 * Linux file systems whose timestamps are nanosecond-grained and local, by
 * statfs magic (§C3 2.): ext2/3/4, xfs, btrfs, tmpfs, zfs, f2fs, bcachefs.
 * Network and FUSE mounts (nfs, cifs, 9p, fuse) are not on it. Nor is
 * overlayfs: a file there reports its layer's `st_dev`, a directory the
 * overlay's, so the probe file never matches the workspace (Archer on #17742);
 * leaving it off makes the trace say `filesystem_type`, which is the truth.
 */
const LINUX_PRECOPY_FILESYSTEMS: ReadonlySet<number> = new Set([
  0xef53, 0x58465342, 0x9123683e, 0x01021994, 0x2fc12fc1, 0xf2f52010, 0xca451a4e,
]);

export type AgentMigrationPrecopyFilesystemProbe =
  | { ok: true; t0Ns: bigint }
  | { ok: false; detail: "platform" | "filesystem_type" | "other_device" | "coarse_timestamps" | "probe_failed" };

/**
 * §C3 2.: T0 and whether this workspace's file system can be trusted with the
 * stat comparison. T0 is the mtime of a probe file written in the generation
 * root (`stateDir`), read on the file-system clock. The workspace must be on
 * the same device as that root (so T0 is its clock), on a file system known to
 * be local with fine timestamps (Linux: by statfs magic; macOS: APFS/HFS+ are
 * the local ones, and a coarse one is caught by the probe), and the probe's
 * mtime must have a sub-second part (a 1 s or 2 s grained file system never
 * does). Windows: not supported, single pass.
 */
export async function probeAgentMigrationPrecopyFilesystem(input: {
  workspacePath: string;
  stateDir: string;
  platform?: NodeJS.Platform;
  /** Test seam: the statfs type of the workspace. */
  statfsType?: (workspacePath: string) => Promise<number>;
}): Promise<AgentMigrationPrecopyFilesystemProbe> {
  const platform = input.platform ?? process.platform;
  if (platform !== "linux" && platform !== "darwin") return { ok: false, detail: "platform" };
  try {
    if (platform === "linux") {
      const type = input.statfsType ? await input.statfsType(input.workspacePath) : (await statfs(input.workspacePath)).type;
      if (!LINUX_PRECOPY_FILESYSTEMS.has(type)) return { ok: false, detail: "filesystem_type" };
    }
    await mkdir(input.stateDir, { recursive: true, mode: 0o700 });
    const probePath = path.join(input.stateDir, PRECOPY_PROBE_FILE);
    let probe: BigIntStats | null = null;
    // Two tries: a fine-grained clock lands on a whole second about once in a billion.
    for (let attempt = 0; attempt < 2; attempt += 1) {
      await writeFile(probePath, String(attempt), { mode: 0o600 });
      probe = await lstat(probePath, { bigint: true });
      if (probe.mtimeNs % 1_000_000_000n !== 0n) break;
    }
    await rm(probePath, { force: true });
    const workspace = await lstat(input.workspacePath, { bigint: true });
    if (workspace.dev !== probe!.dev) return { ok: false, detail: "other_device" };
    if (probe!.mtimeNs % 1_000_000_000n === 0n) return { ok: false, detail: "coarse_timestamps" };
    return { ok: true, t0Ns: probe!.mtimeNs };
  } catch {
    return { ok: false, detail: "probe_failed" };
  }
}

export interface AgentMigrationPrecopyManifestEntry {
  path: string;
  type: "f" | "l";
  stat: BigIntStats;
  linkTarget?: string;
  resized: boolean;
  /** When this entry was stat'ed for packing (ms since the epoch, this machine's clock). */
  readAtMs: number;
  /**
   * A file's sha256 of the bytes packed (what the target extracts, padding or
   * cut included when it was resized); absent for a symlink. Pass 2 compares
   * the post-stop sha256 against it (§00.6 (1)).
   */
  sha256?: string;
}

/**
 * §C3 manifest: one line per packed entry, in walk order (the same order a
 * later walk sees, so pass 2 can merge against it without reading it into
 * memory), written as packing goes. Line 1 is a header; each entry is a JSON
 * array `[path, type, size, mtimeNs, ctimeNs, ino, dev, linkTarget|null,
 * flags, readAtMs, mode, sha256|null]` (nanosecond and inode values as
 * decimal strings: they do not fit a double; flags: 1 resized, 2 suspect by
 * the racy-ctime rule; mode: permission bits as packed; sha256: a file's
 * packed bytes, PLAN-twopass PR 5); the
 * last line is a footer naming the pass-1 control and the entry count, so a
 * file cut short (a crash) is told from a complete one. 0600 in a 0700
 * directory (it names workspace paths).
 */
export class AgentMigrationPrecopyManifestWriter {
  private pending: string[] = [];
  private pendingChars = 0;
  private closed = false;
  entryCount = 0;
  suspectCount = 0;
  resizedCount = 0;

  private constructor(
    private readonly handle: FileHandle,
    readonly filePath: string,
    private readonly t0Ns: bigint,
  ) {}

  static async create(input: {
    filePath: string;
    migrationId: string;
    migrationGeneration: string;
    t0Ns: bigint;
  }): Promise<AgentMigrationPrecopyManifestWriter> {
    await mkdir(path.dirname(input.filePath), { recursive: true, mode: 0o700 });
    const handle = await open(input.filePath, "w", 0o600);
    const writer = new AgentMigrationPrecopyManifestWriter(handle, input.filePath, input.t0Ns);
    writer.push(`${JSON.stringify({
      schemaVersion: AGENT_MIGRATION_PRECOPY_MANIFEST_SCHEMA_VERSION,
      migrationId: input.migrationId,
      migrationGeneration: input.migrationGeneration,
      t0Ns: input.t0Ns.toString(),
      racyWindowNs: AGENT_MIGRATION_PRECOPY_RACY_WINDOW_NS.toString(),
    })}\n`);
    return writer;
  }

  /** Whether an entry with this ctime is suspect (§C3 2.): pass 2 resends it. */
  isSuspect(ctimeNs: bigint): boolean {
    return ctimeNs >= this.t0Ns - AGENT_MIGRATION_PRECOPY_RACY_WINDOW_NS;
  }

  async add(entry: AgentMigrationPrecopyManifestEntry): Promise<void> {
    const suspect = this.isSuspect(entry.stat.ctimeNs);
    const flags = (entry.resized ? 1 : 0) | (suspect ? 2 : 0);
    this.entryCount += 1;
    if (suspect) this.suspectCount += 1;
    if (entry.resized) this.resizedCount += 1;
    this.push(`${JSON.stringify([
      entry.path,
      entry.type,
      Number(entry.stat.size),
      entry.stat.mtimeNs.toString(),
      entry.stat.ctimeNs.toString(),
      entry.stat.ino.toString(),
      entry.stat.dev.toString(),
      entry.linkTarget ?? null,
      flags,
      entry.readAtMs,
      Number(entry.stat.mode) & 0o777,
      entry.sha256 ?? null,
    ])}\n`);
    if (this.pendingChars >= WRITE_FLUSH_CHARS) await this.flush();
  }

  /** The manifest is complete: writes the footer and closes it. */
  async finish(controlSha256: string): Promise<void> {
    this.push(`${JSON.stringify({ end: true, entries: this.entryCount, controlSha256 })}\n`);
    await this.flush();
    this.closed = true;
    await this.handle.close();
  }

  /** Drops the manifest (pass 1 was given up, or the run ended). */
  async discard(): Promise<void> {
    if (!this.closed) {
      this.closed = true;
      await this.handle.close().catch(() => undefined);
    }
    await removeAgentMigrationPrecopyManifest(this.filePath);
  }

  private push(line: string): void {
    this.pending.push(line);
    this.pendingChars += line.length;
  }

  private async flush(): Promise<void> {
    if (this.pending.length === 0) return;
    const text = this.pending.join("");
    this.pending = [];
    this.pendingChars = 0;
    await this.handle.write(text);
  }
}

export async function removeAgentMigrationPrecopyManifest(filePath: string): Promise<void> {
  await rm(filePath, { force: true }).catch(() => undefined);
}

/**
 * Removes the restart marker when the run ends, however it ends (Archer on
 * #17742): only a crash leaves one, so a lease re-issued to this same process
 * (a failed run whose loss report did not get through) is not read as a
 * `source_restart`.
 */
export async function removeAgentMigrationPrecopySourceMarker(stateDir: string): Promise<void> {
  await rm(path.join(stateDir, AGENT_MIGRATION_PRECOPY_SOURCE_MARKER_FILE), { force: true }).catch(() => undefined);
}

export type AgentMigrationPrecopyBeginAnswer =
  | { kind: "begun" }
  /** MIGRATION_PRECOPY_CLOSED: pass 1 is over on the Server (begin timeout included); drain until this (null: stop at once). */
  | { kind: "closed"; sourceDrainUntil: string | null }
  /** MIGRATION_PRECOPY_NOT_OFFERED: the Server holds this move single pass. */
  | { kind: "not_offered" };

export interface AgentMigrationPrecopyEndAnswer {
  sourceDrainUntil: string | null;
}

/** What pass 1 left for the rest of the move. */
export interface AgentMigrationPrecopyResult {
  /** The target staged pass 1 (/precopy/end `staged`). */
  staged: boolean;
  /** Set when pass 1 was given up: the move is single pass. */
  abandonedReason?: AgentMigrationPrecopyAbandonedReason;
  /**
   * The drain deadline that replaces the lease's: the one the Server answered
   * (/precopy/end, or a CLOSED begin; null: stop at once), or, when the end
   * was not recorded, min(the lease's, now + AGENT_MIGRATION_SOURCE_DRAIN_MAX_MS).
   * Undefined (not offered): the lease's stands.
   */
  sourceDrainUntil?: string | null;
  /** Pass 1's control and manifest, when the target staged it (pass 2 builds on them, PLAN-twopass PR 5). */
  controlSha256?: string;
  manifestPath?: string;
}

/** What the pass-1 steps need from the daemon: its routes and the bundle. */
export interface AgentMigrationPrecopySourceDeps {
  migrationId: string;
  migrationGeneration: string;
  workspacePath: string;
  /** The generation root: manifest, marker and T0 probe go here. */
  stateDir: string;
  /** lease.precopy.deadlineAt: the end of the pass-1 budget. */
  deadlineAtMs: number;
  /** lease.sourceDrainUntil: the pass-1 budget's end plus the ordinary drain window. */
  leaseSourceDrainUntilMs: number;
  /** POST /precopy/begin; throws on anything but an answer it can read. */
  begin(signal: AbortSignal): Promise<AgentMigrationPrecopyBeginAnswer>;
  /**
   * Packs pass 1 (recording each packed entry in `manifest`), uploads its
   * chunks, registers its control (/precopy/control) and completes the upload
   * (/precopy/upload-complete); resolves to the control's sha256.
   */
  buildAndUpload(manifest: AgentMigrationPrecopyManifestWriter, signal: AbortSignal): Promise<{ controlSha256: string }>;
  /** GET /precopy/control?role=source; null when it could not be read this time (polled again). */
  readStaged(signal: AbortSignal): Promise<{ targetStagedAt: string | null; precopyEndedAt: string | null } | null>;
  /** POST /precopy/end; throws when it was not recorded. */
  end(
    body: { outcome: "staged" } | { outcome: "abandoned"; abandonedReason: AgentMigrationPrecopyAbandonedReason },
    signal: AbortSignal,
  ): Promise<AgentMigrationPrecopyEndAnswer>;
  /** Traces one pass-1 step (counts and codes only, never a path). */
  trace(outcome: string, attrs?: Record<string, unknown>): void;
  nowMs?: () => number;
  wait?: (ms: number, signal: AbortSignal) => Promise<void>;
  probeFilesystem?: typeof probeAgentMigrationPrecopyFilesystem;
  targetStagedWaitMs?: number;
}

/** The first step on a precopy lease, before anything else (Tenny on #17739: the begin timeout). */
export async function beginAgentMigrationPrecopy(
  deps: AgentMigrationPrecopySourceDeps,
  signal: AbortSignal,
): Promise<AgentMigrationPrecopyResult | null> {
  const markerPath = path.join(deps.stateDir, AGENT_MIGRATION_PRECOPY_SOURCE_MARKER_FILE);
  // §C5: a source that restarted during pass 1 has lost its manifest (or
  // holds one it cannot vouch for): this move goes single pass.
  if (await readFile(markerPath).then(() => true, () => false)) {
    return await endAbandoned(deps, "source_restart", signal);
  }
  await mkdir(deps.stateDir, { recursive: true, mode: 0o700 });
  await writeFile(markerPath, JSON.stringify({ migrationId: deps.migrationId, migrationGeneration: deps.migrationGeneration }), { mode: 0o600 });
  let answer: AgentMigrationPrecopyBeginAnswer;
  try {
    answer = await deps.begin(signal);
  } catch (error) {
    signal.throwIfAborted();
    deps.trace("begin_failed", { error_code: precopyErrorCode(error) });
    return await endAbandoned(deps, "error", signal);
  }
  if (answer.kind === "begun") {
    deps.trace("begun");
    return null;
  }
  if (answer.kind === "closed") {
    // Begin timeout or an ended window: the Server already ended pass 1.
    deps.trace("begin_closed", { drain_until_present: answer.sourceDrainUntil !== null });
    return { staged: false, abandonedReason: "deadline", sourceDrainUntil: answer.sourceDrainUntil };
  }
  deps.trace("begin_not_offered");
  return { staged: false, abandonedReason: "error" };
}

/**
 * Pass 1 after a begin the Server accepted, and after the user-ignore write
 * and the size check (§C2: pass 1 comes after the size check, before the
 * drain): probe the file system, pack and upload with the manifest, wait for
 * the target to stage it, end it. Returns how it ended; throws only when the
 * run is cancelled (`signal`).
 */
export async function runAgentMigrationPrecopyPass1(
  deps: AgentMigrationPrecopySourceDeps,
  signal: AbortSignal,
): Promise<AgentMigrationPrecopyResult> {
  const nowMs = deps.nowMs ?? Date.now;
  const startedAtMs = nowMs();
  const probe = await (deps.probeFilesystem ?? probeAgentMigrationPrecopyFilesystem)({
    workspacePath: deps.workspacePath,
    stateDir: deps.stateDir,
  });
  if (!probe.ok) {
    deps.trace("fs_unsupported", { detail: probe.detail });
    return await endAbandoned(deps, "fs_unsupported", signal);
  }

  // Pass 1 stops at its budget's end, or when the run is cancelled.
  const pass1 = new AbortController();
  const onAbort = () => pass1.abort(signal.reason);
  signal.addEventListener("abort", onAbort, { once: true });
  const budgetMs = deps.deadlineAtMs - nowMs();
  // setTimeout fires at once past 2^31 − 1 ms; no budget is that long, but a clock or a lease may say so.
  const budgetTimer = setTimeout(() => pass1.abort(new Error("MIGRATION_PRECOPY_DEADLINE")), Math.min(Math.max(0, budgetMs), MAX_TIMER_MS));
  budgetTimer.unref?.();
  let manifest: AgentMigrationPrecopyManifestWriter | null = null;
  let keepManifest = false;
  try {
    signal.throwIfAborted();
    if (budgetMs <= 0) return await endAbandoned(deps, "deadline", signal);
    manifest = await AgentMigrationPrecopyManifestWriter.create({
      filePath: path.join(deps.stateDir, AGENT_MIGRATION_PRECOPY_MANIFEST_FILE),
      migrationId: deps.migrationId,
      migrationGeneration: deps.migrationGeneration,
      t0Ns: probe.t0Ns,
    });
    let controlSha256: string;
    try {
      ({ controlSha256 } = await deps.buildAndUpload(manifest, pass1.signal));
      await manifest.finish(controlSha256);
    } catch (error) {
      signal.throwIfAborted();
      const reason = pass1.signal.aborted ? "deadline" : uploadAbandonedReason(error);
      deps.trace("upload_abandoned", { reason, error_code: precopyErrorCode(error) });
      return await endAbandoned(deps, reason, signal);
    }
    deps.trace("uploaded", {
      entry_count: manifest.entryCount,
      suspect_count: manifest.suspectCount,
      resized_count: manifest.resizedCount,
      duration_ms: nowMs() - startedAtMs,
    });

    const stagedWaitEndMs = nowMs() + (deps.targetStagedWaitMs ?? AGENT_MIGRATION_PRECOPY_TARGET_STAGED_WAIT_MS);
    const waitEndMs = Math.min(deps.deadlineAtMs, stagedWaitEndMs);
    const waited = await waitForTargetStaged(deps, signal, waitEndMs, nowMs);
    if (waited !== "staged") {
      // The target has no pass 1: it never reported it staged, or the Server
      // ended pass 1 while this source waited (/precopy/target-failed, the
      // single-pass close, or the deadline worker). A timeout that the pass-1
      // budget capped is the budget running out, not the target: `deadline`.
      const reason = waited === "timeout" && deps.deadlineAtMs < stagedWaitEndMs ? "deadline" : "target_failed";
      deps.trace("target_not_staged", { reason: waited, abandoned_reason: reason });
      return await endAbandoned(deps, reason, signal);
    }
    const ended = await endWithRetry(deps, { outcome: "staged" }, signal);
    deps.trace("staged", { duration_ms: nowMs() - startedAtMs, end_recorded: ended !== null });
    keepManifest = true;
    return {
      staged: true,
      sourceDrainUntil: drainUntilAfterEnd(deps, ended),
      controlSha256,
      manifestPath: manifest.filePath,
    };
  } finally {
    clearTimeout(budgetTimer);
    signal.removeEventListener("abort", onAbort);
    if (manifest && !keepManifest) await manifest.discard();
  }
}

async function waitForTargetStaged(
  deps: AgentMigrationPrecopySourceDeps,
  signal: AbortSignal,
  waitEndMs: number,
  nowMs: () => number,
): Promise<"staged" | "closed" | "timeout"> {
  const wait = deps.wait ?? waitMs;
  let delayMs = TARGET_STAGED_POLL_INITIAL_MS;
  for (;;) {
    signal.throwIfAborted();
    const read = await deps.readStaged(signal).catch(() => {
      signal.throwIfAborted();
      return null;
    });
    if (read?.targetStagedAt) return "staged";
    // The Server ended pass 1 without this source: the target reported it
    // could not stage it (/precopy/target-failed). Nothing to wait for.
    if (read?.precopyEndedAt) return "closed";
    const remainingMs = waitEndMs - nowMs();
    if (remainingMs <= 0) return "timeout";
    await wait(Math.min(delayMs, remainingMs), signal);
    delayMs = Math.min(delayMs * 2, TARGET_STAGED_POLL_MAX_MS);
  }
}

async function endAbandoned(
  deps: AgentMigrationPrecopySourceDeps,
  abandonedReason: AgentMigrationPrecopyAbandonedReason,
  signal: AbortSignal,
): Promise<AgentMigrationPrecopyResult> {
  const ended = await endWithRetry(deps, { outcome: "abandoned", abandonedReason }, signal);
  return { staged: false, abandonedReason, sourceDrainUntil: drainUntilAfterEnd(deps, ended) };
}

/**
 * The drain deadline after /precopy/end: the Server's answer, or, when the end
 * was not recorded, min(the lease's, now + the ordinary drain window). The
 * lease's runs to the pass-1 budget's end plus that window (start + 70 min),
 * and with the end not recorded the Server's window is still open, so a busy
 * agent could hold the drain open for up to an hour (Archer on #17742). The
 * stop and quiesce then close pass 1 on the Server.
 */
function drainUntilAfterEnd(
  deps: AgentMigrationPrecopySourceDeps,
  ended: AgentMigrationPrecopyEndAnswer | null,
): string | null {
  if (ended) return ended.sourceDrainUntil;
  const nowMs = (deps.nowMs ?? Date.now)();
  return new Date(Math.min(deps.leaseSourceDrainUntilMs, nowMs + AGENT_MIGRATION_SOURCE_DRAIN_MAX_MS)).toISOString();
}

/**
 * /precopy/end, a few tries. Null: not recorded at all (drainUntilAfterEnd
 * bounds the drain; the Server closes pass 1 at the quiesce).
 */
async function endWithRetry(
  deps: AgentMigrationPrecopySourceDeps,
  body: Parameters<AgentMigrationPrecopySourceDeps["end"]>[0],
  signal: AbortSignal,
): Promise<AgentMigrationPrecopyEndAnswer | null> {
  const wait = deps.wait ?? waitMs;
  for (let attempt = 1; attempt <= END_ATTEMPTS; attempt += 1) {
    signal.throwIfAborted();
    try {
      return await deps.end(body, signal);
    } catch (error) {
      signal.throwIfAborted();
      if (attempt === END_ATTEMPTS) {
        deps.trace("end_failed", { error_code: precopyErrorCode(error), attempts: attempt });
        return null;
      }
      await wait(TARGET_STAGED_POLL_INITIAL_MS * attempt, signal);
    }
  }
  return null;
}

function uploadAbandonedReason(error: unknown): AgentMigrationPrecopyAbandonedReason {
  const message = error instanceof Error ? error.message : String(error);
  if (/MIGRATION_PRECOPY_CLOSED|migration_precopy_closed/.test(message)) return "deadline";
  if (/MIGRATION_GENERATION_STALE|migration_generation_stale/.test(message)) return "reprovisioned";
  if (/MIGRATION_TARGET_KEY_WAIT_TIMEOUT/.test(message)) return "target_failed";
  return "upload_failed";
}

/** A bounded error code for a trace, never a message (it may name a path). */
function precopyErrorCode(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error);
  return /^(MIGRATION_[A-Z0-9_]+)/.exec(message)?.[1] ?? (error instanceof Error ? error.name : "unknown");
}

function waitMs(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal.aborted) {
      reject(signal.reason);
      return;
    }
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(signal.reason);
    };
    signal.addEventListener("abort", onAbort, { once: true });
  });
}
