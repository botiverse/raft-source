import { createHash, randomUUID } from "node:crypto";
import { chmod, mkdir, open, readdir, readFile, rename, rm, unlink, type FileHandle } from "node:fs/promises";
import path from "node:path";
import type { AgentMigrationPrecopyTargetFailureReason } from "@botiverse/raft-shared";
import type { AgentMigrationBundleOpener } from "@botiverse/raft-shared/src/agentMigrationBundleReader";
import {
  extractAgentMigrationBundleInto,
  migrationStatePathSegment,
  validateAgentMigrationControlManifest,
  type AgentMigrationControlManifest,
  type AgentMigrationCreateSymlink,
  type AgentMigrationExtractedEntry,
} from "./agentMigrationResumableBundle";

/**
 * Two-pass move, target side of pass 1 (#wg-agent-migration:#32 §C4, §C5,
 * §00.6, PLAN-twopass PR 4). While the source's agent still runs and the
 * target waits for pass 2's control, the target waits for pass 1's upload to
 * complete, downloads its chunks, opens them with this generation's one
 * target key (the same key pass 2 uses, §00.6 (2)) and extracts them into
 * `<generation root>/precopy/workspace`, writing a received manifest (each
 * file's sha256 as written) as it goes. `precopy-staged.json`, written last,
 * says the staging is complete and names pass 1's control and that manifest;
 * then the target reports /precopy/target-staged, which the source waits for
 * before it ends pass 1.
 *
 * Pass 1 never fails the move: whatever goes wrong here (other than the run
 * being cancelled) drops the staging, is reported to the Server
 * (/precopy/target-failed, best effort), and the move goes on in one pass.
 * Pass 2 merges into the staging (agentMigrationPrecopyMerge.ts).
 */

/** Under the generation root: everything pass 1 left on the target. 0700 (it holds decrypted workspace files). */
export const AGENT_MIGRATION_PRECOPY_STAGING_DIRECTORY = "precopy";
/** In the staging directory, written last: the staging is complete (§C4). */
export const AGENT_MIGRATION_PRECOPY_STAGED_FILE = "precopy-staged.json";
/** In the staging directory: one line per received entry, with its sha256 (§00.6 (1) "received manifest"). */
export const AGENT_MIGRATION_PRECOPY_RECEIVED_FILE = "precopy-received.ndjson";
export const AGENT_MIGRATION_PRECOPY_STAGED_SCHEMA_VERSION = "agent-migration-precopy-staged/v1";
export const AGENT_MIGRATION_PRECOPY_RECEIVED_SCHEMA_VERSION = "agent-migration-precopy-received/v1";

const STAGING_WORKSPACE = "workspace";
const STAGING_CHUNKS = "chunks";
const CONTROL_POLL_INITIAL_MS = 1_000;
const CONTROL_POLL_MAX_MS = 15_000;
const STAGED_REPORT_ATTEMPTS = 3;
const MAX_TIMER_MS = 2_147_483_647;
const WRITE_FLUSH_CHARS = 256 * 1024;

export function agentMigrationPrecopyStagingPath(generationRoot: string): string {
  return path.join(generationRoot, AGENT_MIGRATION_PRECOPY_STAGING_DIRECTORY);
}

/**
 * The first step of every removal of a staging (Archer, #17756 1): its staged
 * record goes before any of its files. The record vouches for the received
 * manifest, not for the files under `workspace/`, so a removal cut short
 * (crash, EIO, EACCES) must never leave it beside a partial workspace.
 * Throws, removing nothing, when the record is still there.
 */
export async function voidAgentMigrationPrecopyStaging(stagingPath: string): Promise<void> {
  try {
    await unlink(path.join(stagingPath, AGENT_MIGRATION_PRECOPY_STAGED_FILE));
  } catch (error) {
    const code = (error as NodeJS.ErrnoException | null)?.code;
    if (code === "ENOENT" || code === "ENOTDIR") return;
    throw error;
  }
}

/** Drops one generation's pass-1 staging (cancel, a run that ended, a stale generation): the record first. */
export async function removeAgentMigrationPrecopyStaging(generationRoot: string): Promise<void> {
  const stagingPath = agentMigrationPrecopyStagingPath(generationRoot);
  await voidAgentMigrationPrecopyStaging(stagingPath);
  await rm(stagingPath, { recursive: true, force: true, maxRetries: 2 });
}

/**
 * A reprovision (a new transport generation of the same migration) voids the
 * old generation's pass 1 (§C5): its staging goes, as its key does
 * (removeOtherGenerationTargetKeys). Returns how many were removed.
 */
export async function removeOtherGenerationPrecopyStaging(input: {
  slockHome: string;
  migrationId: string;
  migrationGeneration: string;
}): Promise<number> {
  const migrationRoot = path.join(path.resolve(input.slockHome), "migrations", migrationStatePathSegment(input.migrationId));
  const current = migrationStatePathSegment(input.migrationGeneration);
  let names: string[];
  try {
    names = await readdir(migrationRoot);
  } catch {
    return 0;
  }
  let removed = 0;
  for (const name of names) {
    if (name === current) continue;
    const staging = agentMigrationPrecopyStagingPath(path.join(migrationRoot, name));
    const existed = await readdir(staging).then(() => true, () => false);
    if (!existed) continue;
    try {
      await voidAgentMigrationPrecopyStaging(staging);
      await rm(staging, { recursive: true, force: true, maxRetries: 2 });
    } catch {
      // The record stays only if nothing else was removed; a partial removal has no record.
    }
    removed += 1;
  }
  return removed;
}

/** What GET /precopy/control?role=target said this time. */
export type AgentMigrationPrecopyTargetControlRead =
  /** Pass 1's upload is complete: its control, as the Server holds it. */
  | { kind: "ready"; control: AgentMigrationControlManifest; controlSha256: string }
  /** No control yet, or the upload is not complete: poll again. */
  | { kind: "wait" }
  /** Nothing to stage: the move is single pass, pass 1 ended before its upload completed, or the Server has no such route. */
  | { kind: "over"; detail: "not_offered" | "closed" | "ended" | "unavailable" };

export interface AgentMigrationPrecopyStagedRecord {
  schemaVersion: typeof AGENT_MIGRATION_PRECOPY_STAGED_SCHEMA_VERSION;
  migrationId: string;
  migrationGeneration: string;
  controlSha256: string;
  bundleSha256: string;
  entryCount: number;
  fileBytes: number;
  /** sha256 of AGENT_MIGRATION_PRECOPY_RECEIVED_FILE as written. */
  receivedSha256: string;
  stagedAt: string;
}

export type AgentMigrationPrecopyTargetResult =
  | { outcome: "staged"; controlSha256: string; stagingPath: string; resumed: boolean }
  | {
    outcome: "not_staged";
    /**
     * not_offered / closed / ended / unavailable: nothing to stage (the
     * source's side decides); deadline: the pass-1 budget ran out; late: the
     * Server no longer takes the report (pass 2 is under way); failed: this
     * target could not stage it (reported to the Server).
     */
    reason: "not_offered" | "closed" | "ended" | "unavailable" | "deadline" | "late" | "failed";
    failureReason?: AgentMigrationPrecopyTargetFailureReason;
  };

export interface AgentMigrationPrecopyTargetDeps {
  migrationId: string;
  migrationGeneration: string;
  leaseId: string;
  agentId: string;
  targetMachineId: string;
  /** `<slockHome>/migrations/<mig>/<gen>`: the staging goes in its `precopy/`. */
  generationRoot: string;
  /** lease.precopy.deadlineAt: pass 1 stops here. */
  deadlineAtMs: number;
  /** GET /precopy/control?role=target; throwing counts as `wait`. */
  readControl(signal: AbortSignal): Promise<AgentMigrationPrecopyTargetControlRead>;
  /** Downloads every chunk of pass 1 into `chunksDirectory` (GET /precopy/chunks, receipts under /precopy). */
  downloadChunks(control: AgentMigrationControlManifest, chunksDirectory: string, signal: AbortSignal): Promise<void>;
  /** Opens an encrypted pass 1 with this generation's target key; null for plaintext. Throws for a lease/control mismatch. */
  openBundle(control: AgentMigrationControlManifest): AgentMigrationBundleOpener | null;
  /** POST /precopy/target-staged; `recorded` false: too late (pass 2 is under way). Throws when not answered. */
  reportStaged(controlSha256: string, signal: AbortSignal): Promise<{ recorded: boolean }>;
  /**
   * POST /precopy/target-failed, best effort (the source otherwise waits out
   * its target-staged wait). `targetStagedAt` set: an earlier staged report
   * stands on the Server (its response was lost), and the staging is kept.
   */
  reportFailed(reason: AgentMigrationPrecopyTargetFailureReason, signal: AbortSignal): Promise<{ targetStagedAt: string | null }>;
  /** Traces one pass-1 step (counts and codes only, never a path). */
  trace(outcome: string, attrs?: Record<string, unknown>): void;
  /** Test seam: creates each extracted symlink (fs `symlink` by default). */
  createSymlink?: AgentMigrationCreateSymlink;
  nowMs?: () => number;
  wait?: (ms: number, signal: AbortSignal) => Promise<void>;
}

type Stage = "control" | "download" | "open" | "extract" | "report";

const STAGE_FAILURE: Record<Stage, AgentMigrationPrecopyTargetFailureReason> = {
  control: "control_invalid",
  download: "download_failed",
  open: "decrypt_failed",
  extract: "extract_failed",
  report: "report_failed",
};

/**
 * Pass 1 on the target, from the first control poll to /precopy/target-staged.
 * Throws only when `signal` aborts (the run was cancelled, or pass 2's control
 * arrived and the caller stopped it); the caller then drops the staging.
 */
export async function stageAgentMigrationPrecopy(
  deps: AgentMigrationPrecopyTargetDeps,
  signal: AbortSignal,
): Promise<AgentMigrationPrecopyTargetResult> {
  const nowMs = deps.nowMs ?? Date.now;
  const startedAtMs = nowMs();
  const pass1 = new AbortController();
  const onAbort = () => pass1.abort(signal.reason);
  signal.addEventListener("abort", onAbort, { once: true });
  const budgetMs = deps.deadlineAtMs - nowMs();
  const budgetTimer = setTimeout(() => pass1.abort(new Error("MIGRATION_PRECOPY_DEADLINE")), Math.min(Math.max(0, budgetMs), MAX_TIMER_MS));
  budgetTimer.unref?.();
  const stagingPath = agentMigrationPrecopyStagingPath(deps.generationRoot);
  let stage: Stage = "control";
  let stagedControlSha256: string | null = null;
  try {
    signal.throwIfAborted();
    if (budgetMs <= 0) {
      deps.trace("target_not_staged", { reason: "deadline" });
      return { outcome: "not_staged", reason: "deadline" };
    }
    const read = await waitForPrecopyControl(deps, pass1.signal);
    if (read.kind === "over") {
      deps.trace("target_not_staged", { reason: read.detail });
      return { outcome: "not_staged", reason: read.detail };
    }
    const { control, controlSha256 } = read;
    assertPrecopyControl(deps, control, controlSha256);
    stagedControlSha256 = controlSha256;

    // A daemon restarted after the staging was complete: report it again (idempotent).
    if (await readAgentMigrationPrecopyStagedRecord(stagingPath, deps, controlSha256)) {
      stage = "report";
      return await reportStaged(deps, controlSha256, stagingPath, true, pass1.signal, startedAtMs);
    }
    // The lease and the control must agree before anything is downloaded, as
    // for pass 2: an encrypted generation's plaintext pass 1 (a downgrade) is
    // refused here, so none of its chunks reach this disk (#35, Tenny 15962ae3).
    stage = "open";
    const bundleOpener = deps.openBundle(control);

    // Anything else there is a staging cut short: start the extraction over;
    // chunks already on disk are checked and kept.
    await voidAgentMigrationPrecopyStaging(stagingPath);
    await rm(path.join(stagingPath, STAGING_WORKSPACE), { recursive: true, force: true, maxRetries: 2 });
    await rm(path.join(stagingPath, AGENT_MIGRATION_PRECOPY_RECEIVED_FILE), { force: true });
    await mkdir(stagingPath, { recursive: true, mode: 0o700 });
    await chmod(stagingPath, 0o700);

    stage = "download";
    const chunksDirectory = path.join(stagingPath, STAGING_CHUNKS);
    await deps.downloadChunks(control, chunksDirectory, pass1.signal);
    pass1.signal.throwIfAborted();
    deps.trace("chunks_downloaded", { chunk_count: control.bundle.chunks.length, duration_ms: nowMs() - startedAtMs });

    stage = "extract";
    const workspacePath = path.join(stagingPath, STAGING_WORKSPACE);
    await mkdir(workspacePath, { recursive: true, mode: 0o700 });
    const received = await AgentMigrationPrecopyReceivedWriter.create({
      filePath: path.join(stagingPath, AGENT_MIGRATION_PRECOPY_RECEIVED_FILE),
      migrationId: deps.migrationId,
      migrationGeneration: deps.migrationGeneration,
      controlSha256,
    });
    let skippedLinkCount = 0;
    try {
      const extraction = await extractAgentMigrationBundleInto({
        control,
        chunksDirectory,
        workspacePath,
        ...(bundleOpener ? { bundleOpener } : {}),
        ...(deps.createSymlink ? { createSymlink: deps.createSymlink } : {}),
        onEntry: async (entry) => {
          pass1.signal.throwIfAborted();
          await received.add(entry);
        },
      });
      skippedLinkCount = extraction.skippedLinks.length;
      await received.finish();
    } finally {
      await received.close();
    }
    pass1.signal.throwIfAborted();
    const record: AgentMigrationPrecopyStagedRecord = {
      schemaVersion: AGENT_MIGRATION_PRECOPY_STAGED_SCHEMA_VERSION,
      migrationId: deps.migrationId,
      migrationGeneration: deps.migrationGeneration,
      controlSha256,
      bundleSha256: control.bundle.sha256,
      entryCount: received.entryCount,
      fileBytes: received.fileBytes,
      receivedSha256: received.sha256(),
      stagedAt: new Date(nowMs()).toISOString(),
    };
    await writeJsonAtomically(path.join(stagingPath, AGENT_MIGRATION_PRECOPY_STAGED_FILE), record);
    // §C4: the extracted copy is what pass 2 builds on; the chunks are still
    // in object storage should this staging have to be redone.
    await rm(chunksDirectory, { recursive: true, force: true, maxRetries: 2 });
    deps.trace("extracted", {
      entry_count: record.entryCount,
      file_bytes: record.fileBytes,
      bundle_encryption: bundleOpener ? "aead-v1" : "none",
      ...(skippedLinkCount > 0 ? { skipped_link_count: skippedLinkCount } : {}),
      duration_ms: nowMs() - startedAtMs,
    });

    stage = "report";
    return await reportStaged(deps, controlSha256, stagingPath, false, pass1.signal, startedAtMs);
  } catch (error) {
    signal.throwIfAborted();
    if (stage === "report" && !pass1.signal.aborted) {
      // Tenny on #17750: the staged report may have landed with every answer
      // lost. Ask before dropping anything; a staged pass 1 that stands on
      // the Server keeps its staging, since pass 2 will be a delta of it.
      const answer = await deps.reportFailed("report_failed", signal).catch(() => {
        signal.throwIfAborted();
        return null;
      });
      if (answer?.targetStagedAt) {
        deps.trace("target_staged", { resumed: false, staged_stands: true, duration_ms: (deps.nowMs ?? Date.now)() - startedAtMs });
        return { outcome: "staged", controlSha256: stagedControlSha256!, stagingPath, resumed: false };
      }
      await removeAgentMigrationPrecopyStaging(deps.generationRoot).catch(() => undefined);
      deps.trace("target_failed", { reason: "report_failed", error_code: precopyErrorCode(error), reported: answer !== null });
      return { outcome: "not_staged", reason: "failed", failureReason: "report_failed" };
    }
    await removeAgentMigrationPrecopyStaging(deps.generationRoot).catch(() => undefined);
    if (pass1.signal.aborted) {
      deps.trace("target_not_staged", { reason: "deadline", stage });
      return { outcome: "not_staged", reason: "deadline" };
    }
    const failureReason = STAGE_FAILURE[stage];
    deps.trace("target_failed", { reason: failureReason, error_code: precopyErrorCode(error) });
    // The source stops waiting for target-staged now instead of at its wait's end.
    await deps.reportFailed(failureReason, signal).catch(() => {
      signal.throwIfAborted();
      deps.trace("target_failed_report_failed", { reason: failureReason });
    });
    return { outcome: "not_staged", reason: "failed", failureReason };
  } finally {
    clearTimeout(budgetTimer);
    signal.removeEventListener("abort", onAbort);
  }
}

async function waitForPrecopyControl(
  deps: AgentMigrationPrecopyTargetDeps,
  signal: AbortSignal,
): Promise<Exclude<AgentMigrationPrecopyTargetControlRead, { kind: "wait" }>> {
  const wait = deps.wait ?? waitMs;
  let delayMs = CONTROL_POLL_INITIAL_MS;
  for (;;) {
    signal.throwIfAborted();
    const read = await deps.readControl(signal).catch((): AgentMigrationPrecopyTargetControlRead => {
      signal.throwIfAborted();
      return { kind: "wait" };
    });
    if (read.kind !== "wait") return read;
    await wait(delayMs, signal);
    delayMs = Math.min(delayMs * 2, CONTROL_POLL_MAX_MS);
  }
}

function assertPrecopyControl(deps: AgentMigrationPrecopyTargetDeps, control: AgentMigrationControlManifest, controlSha256: string): void {
  const validated = validateAgentMigrationControlManifest(control);
  if (validated.sha256 !== controlSha256) throw new Error("MIGRATION_CONTROL_DIGEST_MISMATCH");
  if (
    control.identity.migrationId !== deps.migrationId
    || control.identity.migrationGeneration !== deps.migrationGeneration
    || control.identity.leaseId !== deps.leaseId
    || control.identity.agentId !== deps.agentId
    || control.identity.targetMachineId !== deps.targetMachineId
  ) {
    throw new Error("MIGRATION_CONTROL_IDENTITY_MISMATCH");
  }
}

async function reportStaged(
  deps: AgentMigrationPrecopyTargetDeps,
  controlSha256: string,
  stagingPath: string,
  resumed: boolean,
  signal: AbortSignal,
  startedAtMs: number,
): Promise<AgentMigrationPrecopyTargetResult> {
  const wait = deps.wait ?? waitMs;
  for (let attempt = 1; ; attempt += 1) {
    signal.throwIfAborted();
    try {
      const { recorded } = await deps.reportStaged(controlSha256, signal);
      if (!recorded) {
        // Pass 2 is already under way without it; nothing will merge it.
        await removeAgentMigrationPrecopyStaging(deps.generationRoot);
        deps.trace("target_not_staged", { reason: "late" });
        return { outcome: "not_staged", reason: "late" };
      }
      deps.trace("target_staged", { resumed, duration_ms: (deps.nowMs ?? Date.now)() - startedAtMs });
      return { outcome: "staged", controlSha256, stagingPath, resumed };
    } catch (error) {
      signal.throwIfAborted();
      if (attempt >= STAGED_REPORT_ATTEMPTS) throw error;
      await wait(CONTROL_POLL_INITIAL_MS * attempt, signal);
    }
  }
}

/** The staging record, when it is complete and for this very pass 1 (its control and received manifest). */
export async function readAgentMigrationPrecopyStagedRecord(
  stagingPath: string,
  deps: Pick<AgentMigrationPrecopyTargetDeps, "migrationId" | "migrationGeneration">,
  controlSha256: string,
): Promise<AgentMigrationPrecopyStagedRecord | null> {
  let record: Partial<AgentMigrationPrecopyStagedRecord>;
  try {
    record = JSON.parse(await readFile(path.join(stagingPath, AGENT_MIGRATION_PRECOPY_STAGED_FILE), "utf8")) as Partial<AgentMigrationPrecopyStagedRecord>;
  } catch {
    return null;
  }
  if (
    record?.schemaVersion !== AGENT_MIGRATION_PRECOPY_STAGED_SCHEMA_VERSION
    || record.migrationId !== deps.migrationId
    || record.migrationGeneration !== deps.migrationGeneration
    || record.controlSha256 !== controlSha256
    || typeof record.receivedSha256 !== "string"
  ) {
    return null;
  }
  const receivedSha256 = await readFile(path.join(stagingPath, AGENT_MIGRATION_PRECOPY_RECEIVED_FILE))
    .then((bytes) => createHash("sha256").update(bytes).digest("hex"), () => null);
  return receivedSha256 === record.receivedSha256 ? record as AgentMigrationPrecopyStagedRecord : null;
}

/** The received manifest's mark on a symlink this target left out (AgentMigrationPrecopyReceivedWriter). */
export const AGENT_MIGRATION_PRECOPY_RECEIVED_SKIPPED_LINK = "skipped";

/**
 * The received manifest (§00.6 (1)): a header line, then one JSON array per
 * entry in archive order, `[path, "f", size, sha256, mode]` for a file and
 * `[path, "l", linkTarget]` for a symlink, then a footer with the counts (a
 * file cut short is told from a complete one). 0600 in the 0700 staging.
 * A symlink this Windows target could not create (EPERM, left out) is
 * `[path, "l", linkTarget, "skipped"]`: the merge counts it as received, so
 * the final manifest's compare accepts it, and reports it as skipped.
 */
export class AgentMigrationPrecopyReceivedWriter {
  private pending: string[] = [];
  private pendingChars = 0;
  private closed = false;
  private readonly hash = createHash("sha256");
  private digest: string | null = null;
  entryCount = 0;
  fileBytes = 0;

  private constructor(private readonly handle: FileHandle) {}

  static async create(input: {
    filePath: string;
    migrationId: string;
    migrationGeneration: string;
    controlSha256: string;
  }): Promise<AgentMigrationPrecopyReceivedWriter> {
    const handle = await open(input.filePath, "w", 0o600);
    const writer = new AgentMigrationPrecopyReceivedWriter(handle);
    writer.push(`${JSON.stringify({
      schemaVersion: AGENT_MIGRATION_PRECOPY_RECEIVED_SCHEMA_VERSION,
      migrationId: input.migrationId,
      migrationGeneration: input.migrationGeneration,
      controlSha256: input.controlSha256,
    })}\n`);
    return writer;
  }

  async add(entry: AgentMigrationExtractedEntry): Promise<void> {
    this.entryCount += 1;
    if (entry.type === "file") {
      this.fileBytes += entry.sizeBytes;
      this.push(`${JSON.stringify([entry.relativePath, "f", entry.sizeBytes, entry.sha256, entry.mode])}\n`);
    } else {
      this.push(`${JSON.stringify(entry.skipped
        ? [entry.relativePath, "l", entry.linkTarget, AGENT_MIGRATION_PRECOPY_RECEIVED_SKIPPED_LINK]
        : [entry.relativePath, "l", entry.linkTarget])}\n`);
    }
    if (this.pendingChars >= WRITE_FLUSH_CHARS) await this.flush();
  }

  async finish(): Promise<void> {
    this.push(`${JSON.stringify({ end: true, entries: this.entryCount, fileBytes: this.fileBytes })}\n`);
    await this.flush();
    await this.handle.sync();
    this.digest = this.hash.digest("hex");
  }

  /** sha256 of the file as written; only after finish(). */
  sha256(): string {
    if (this.digest === null) throw new Error("MIGRATION_PRECOPY_RECEIVED_NOT_FINISHED");
    return this.digest;
  }

  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    await this.handle.close().catch(() => undefined);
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
    this.hash.update(text);
    await this.handle.write(text);
  }
}

async function writeJsonAtomically(filePath: string, value: unknown): Promise<void> {
  const temporaryPath = `${filePath}.${process.pid}.${randomUUID()}.tmp`;
  const handle = await open(temporaryPath, "w", 0o600);
  try {
    await handle.writeFile(`${JSON.stringify(value)}\n`);
    await handle.sync();
  } finally {
    await handle.close();
  }
  await rename(temporaryPath, filePath);
}

/** A bounded error code for a trace, never a message (it may name a path). */
function precopyErrorCode(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error);
  const migrationCode = /^(MIGRATION_[A-Z0-9_]+)/.exec(message)?.[1];
  if (migrationCode) return migrationCode;
  // A file-system errno (ENOSPC, EACCES, ...): its code, not its message.
  const errno = (error as NodeJS.ErrnoException | null)?.code;
  if (typeof errno === "string" && /^E[A-Z]+$/.test(errno)) return errno;
  return error instanceof Error ? error.name : "unknown";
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
