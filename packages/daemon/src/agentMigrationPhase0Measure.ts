import { createHash, type Hash } from "node:crypto";
import type { Stats } from "node:fs";
import { mkdir, open, rm, type FileHandle } from "node:fs/promises";
import path from "node:path";
import { performance } from "node:perf_hooks";
import {
  AGENT_MIGRATION_CHANGE_LOOKBACK_MINUTES,
  MAX_AGENT_MIGRATION_INCLUDED_LARGEST,
  MAX_AGENT_MIGRATION_MEASURE_FILE_COUNT,
  MAX_AGENT_MIGRATION_MEASURE_MS,
  MAX_AGENT_MIGRATION_TRANSFER_BYTES,
  MAX_AGENT_MIGRATION_TRANSFER_FILE_COUNT,
  type AgentMigrationTransferSummary,
} from "@botiverse/raft-shared";
import { compareAgentMigrationWalkNames } from "./agentMigrationExport";
import { AgentMigrationIncludedPathTally } from "./agentMigrationObjectStoreBundle";

/**
 * Phase 0 of #wg-agent-migration:#32 (§00.6 (3) step 1, §A10, §C9): measuring
 * only. Nothing here changes what a migration moves, when the agent stops, or
 * what the target receives; every failure here drops the measure and the
 * move goes on as before.
 *
 * - The size check's listing before the agent stops (lstat only) is written
 *   to `change-measure.ndjson` in the generation's state directory, outside
 *   the workspace, in walk order.
 * - The packing walk after the stop reads it back in step, in the same order,
 *   and compares each entry (AgentMigrationChangeComparer): nothing of the
 *   listing is held in memory beyond a read buffer.
 */

/**
 * Wall-clock cap on Phase 0 work before the stop: writing the size check's
 * listing, and sizing the regenerable directories. Past it the listing is
 * dropped (no change measure) and the sizing stops (`partial`); the move
 * itself is never delayed or failed by it.
 */
export const AGENT_MIGRATION_PHASE0_PRESTOP_MAX_MS = 30_000;

/** In the generation root (`<slockHome>/migrations/<mig>/<gen>/`), beside the other per-generation files. */
export const AGENT_MIGRATION_CHANGE_LISTING_FILE = "change-measure.ndjson";

type ListedType = "f" | "l";

interface ListedEntry {
  path: string;
  type: ListedType;
  size: number;
  mtimeMs: number;
  ctimeMs: number;
  ino: number;
}

/** File and symlink entries only: the two kinds a bundle carries. */
function listedType(entryStat: Stats): ListedType | null {
  if (entryStat.isFile()) return "f";
  if (entryStat.isSymbolicLink()) return "l";
  return null;
}

const WRITE_FLUSH_CHARS = 256 * 1024;

/**
 * The first listing, written as it is walked: one JSON array per line,
 * `[path, type, size, mtimeMs, ctimeMs, ino]`. The file is 0600 in a 0700
 * directory (it names workspace paths).
 */
export class AgentMigrationChangeListingWriter {
  private pending: string[] = [];
  private pendingChars = 0;
  private finishedAtMs: number | null = null;

  private constructor(private readonly handle: FileHandle, readonly filePath: string) {}

  static async create(filePath: string): Promise<AgentMigrationChangeListingWriter> {
    await mkdir(path.dirname(filePath), { recursive: true, mode: 0o700 });
    const handle = await open(filePath, "w", 0o600);
    return new AgentMigrationChangeListingWriter(handle, filePath);
  }

  async add(relativePath: string, entryStat: Stats | null): Promise<void> {
    if (!entryStat) return;
    const type = listedType(entryStat);
    if (!type) return;
    const line = `${JSON.stringify([relativePath, type, entryStat.size, entryStat.mtimeMs, entryStat.ctimeMs, entryStat.ino])}\n`;
    this.pending.push(line);
    this.pendingChars += line.length;
    if (this.pendingChars >= WRITE_FLUSH_CHARS) await this.flush();
  }

  /** The listing is complete; `listedAtMs` is when it ended. */
  async finish(): Promise<{ filePath: string; listedAtMs: number }> {
    await this.flush();
    await this.handle.close();
    this.finishedAtMs = Date.now();
    return { filePath: this.filePath, listedAtMs: this.finishedAtMs };
  }

  /** Drops the listing (the walk failed or was abandoned). */
  async discard(): Promise<void> {
    if (this.finishedAtMs === null) await this.handle.close().catch(() => undefined);
    await removeAgentMigrationChangeListing(this.filePath);
  }

  private async flush(): Promise<void> {
    if (this.pending.length === 0) return;
    const text = this.pending.join("");
    this.pending = [];
    this.pendingChars = 0;
    await this.handle.write(text);
  }
}

export async function removeAgentMigrationChangeListing(filePath: string): Promise<void> {
  await rm(filePath, { force: true }).catch(() => undefined);
}

const READ_CHUNK_BYTES = 256 * 1024;

/** Reads the listing back line by line, a chunk at a time. */
class ListingCursor {
  private lines: string[] = [];
  private index = 0;
  private rest = "";
  private ended = false;
  private readonly buffer = Buffer.alloc(READ_CHUNK_BYTES);
  private readonly decoder = new TextDecoder("utf-8");

  constructor(private readonly handle: FileHandle) {}

  /** The next entry, or null at the end. Throws on a malformed line. */
  async peek(): Promise<ListedEntry | null> {
    while (this.index >= this.lines.length) {
      if (this.ended) return null;
      await this.fill();
    }
    return parseListedLine(this.lines[this.index]!);
  }

  advance(): void {
    this.index += 1;
  }

  private async fill(): Promise<void> {
    const { bytesRead } = await this.handle.read(this.buffer, 0, this.buffer.byteLength, null);
    if (bytesRead === 0) {
      this.ended = true;
      const tail = this.rest + this.decoder.decode();
      this.lines = tail ? [tail] : [];
      this.index = 0;
      this.rest = "";
      return;
    }
    const text = this.rest + this.decoder.decode(this.buffer.subarray(0, bytesRead), { stream: true });
    const parts = text.split("\n");
    this.rest = parts.pop() ?? "";
    this.lines = parts.filter((line) => line.length > 0);
    this.index = 0;
  }
}

function parseListedLine(line: string): ListedEntry {
  const parsed = JSON.parse(line) as unknown;
  if (
    !Array.isArray(parsed)
    || parsed.length !== 6
    || typeof parsed[0] !== "string"
    || (parsed[1] !== "f" && parsed[1] !== "l")
    || !parsed.slice(2).every((value) => typeof value === "number" && Number.isFinite(value))
  ) {
    throw new Error("MIGRATION_CHANGE_LISTING_INVALID");
  }
  return {
    path: parsed[0],
    type: parsed[1],
    size: parsed[2] as number,
    mtimeMs: parsed[3] as number,
    ctimeMs: parsed[4] as number,
    ino: parsed[5] as number,
  };
}

/**
 * The walk's order (listAgentMigrationWorkspace): each directory's names
 * sorted by compareAgentMigrationWalkNames (localeCompare, ties by code
 * unit), a directory's entries where its name sorts.
 */
export function compareAgentMigrationWalkOrder(left: string, right: string): number {
  if (left === right) return 0;
  const leftSegments = left.split("/");
  const rightSegments = right.split("/");
  const shared = Math.min(leftSegments.length, rightSegments.length);
  for (let index = 0; index < shared; index += 1) {
    const a = leftSegments[index]!;
    const b = rightSegments[index]!;
    if (a === b) continue;
    return compareAgentMigrationWalkNames(a, b);
  }
  return leftSegments.length - rightSegments.length;
}

/** Inodes kept for "renamed likely" at most, per side: a huge rename is then counted in part. */
const RENAME_TRACK_MAX = 100_000;

type ChangeMeasure = NonNullable<AgentMigrationTransferSummary["changeMeasure"]>;

/**
 * The second listing, fed in walk order from the packing walk: each packed
 * path with its lstat (null when it vanished or is not a file or symlink).
 * Compares against the first listing as it goes, and counts the ctime
 * look-back windows over every entry it is fed.
 */
export class AgentMigrationChangeComparer {
  private changedFileCount = 0;
  private changedBytes = 0;
  private newFileCount = 0;
  private newBytes = 0;
  private deletedFileCount = 0;
  private readonly changedSizes = new AgentMigrationIncludedPathTally();
  private readonly deletedInodes = new Set<number>();
  private readonly newInodes = new Map<number, number>();
  private readonly lookback = AGENT_MIGRATION_CHANGE_LOOKBACK_MINUTES.map((minutes) => ({ minutes, fileCount: 0, bytes: 0 }));
  private failed = false;

  private constructor(
    private readonly handle: FileHandle,
    private readonly cursor: ListingCursor,
    private readonly windowMs: number,
    private readonly packStartedAtMs: number,
  ) {}

  /** Null when the listing cannot be opened: no change measure for this move. */
  static async open(input: { filePath: string; listedAtMs: number; packStartedAtMs: number }): Promise<AgentMigrationChangeComparer | null> {
    let handle: FileHandle;
    try {
      handle = await open(input.filePath, "r");
    } catch {
      return null;
    }
    return new AgentMigrationChangeComparer(
      handle,
      new ListingCursor(handle),
      Math.max(0, input.packStartedAtMs - input.listedAtMs),
      input.packStartedAtMs,
    );
  }

  /**
   * One entry of the packing walk, in walk order, with its lstat (null when
   * it vanished); `moved` when it was packed (an unreadable file is listed
   * but not moved, so it is compared but not counted in the look-back).
   * Never throws: a failure drops the measure.
   */
  async observe(relativePath: string, entryStat: Stats | null, moved: boolean): Promise<void> {
    if (this.failed) return;
    const type = entryStat ? listedType(entryStat) : null;
    if (!entryStat || !type) return;
    if (moved) this.countLookback(entryStat);
    try {
      for (;;) {
        const first = await this.cursor.peek();
        if (!first) break;
        const order = compareAgentMigrationWalkOrder(first.path, relativePath);
        if (order > 0) break;
        this.cursor.advance();
        if (order < 0) {
          this.noteDeleted(first);
          continue;
        }
        if (
          first.type !== type
          || first.size !== entryStat.size
          || first.mtimeMs !== entryStat.mtimeMs
          || first.ctimeMs !== entryStat.ctimeMs
          || first.ino !== entryStat.ino
        ) {
          this.changedFileCount += 1;
          this.changedBytes += entryStat.size;
          this.changedSizes.add(relativePath, entryStat.size);
        }
        return;
      }
      this.newFileCount += 1;
      this.newBytes += entryStat.size;
      this.changedSizes.add(relativePath, entryStat.size);
      if (this.newInodes.size < RENAME_TRACK_MAX) this.newInodes.set(entryStat.ino, (this.newInodes.get(entryStat.ino) ?? 0) + entryStat.size);
    } catch {
      this.failed = true;
    }
  }

  /** Packing failed: no measure. */
  async close(): Promise<void> {
    this.failed = true;
    await this.handle.close().catch(() => undefined);
  }

  /** After the packing walk: the rest of the first listing was deleted. Null when the measure failed. */
  async finish(): Promise<ChangeMeasure | null> {
    const finishStartedMs = performance.now();
    try {
      if (!this.failed) {
        for (let first = await this.cursor.peek(); first; first = await this.cursor.peek()) {
          this.cursor.advance();
          this.noteDeleted(first);
        }
      }
    } catch {
      this.failed = true;
    } finally {
      await this.handle.close().catch(() => undefined);
    }
    if (this.failed) return null;
    let renamedLikelyFileCount = 0;
    let renamedLikelyBytes = 0;
    for (const [ino, bytes] of this.newInodes) {
      if (!this.deletedInodes.has(ino)) continue;
      renamedLikelyFileCount += 1;
      renamedLikelyBytes += bytes;
    }
    return {
      windowMs: clampMs(this.windowMs),
      finishMs: clampMs(Math.round(performance.now() - finishStartedMs)),
      changedFileCount: clampCount(this.changedFileCount),
      changedBytes: clampBytes(this.changedBytes),
      newFileCount: clampCount(this.newFileCount),
      newBytes: clampBytes(this.newBytes),
      deletedFileCount: clampCount(this.deletedFileCount),
      renamedLikelyFileCount: clampCount(renamedLikelyFileCount),
      renamedLikelyBytes: clampBytes(renamedLikelyBytes),
      changedLargest: this.changedSizes.largest(MAX_AGENT_MIGRATION_INCLUDED_LARGEST).map((entry) => ({
        path: entry.path,
        bytes: clampBytes(entry.bytes),
        fileCount: clampCount(entry.fileCount),
      })),
      lookback: this.lookback.map((window) => ({
        minutes: window.minutes,
        fileCount: clampCount(window.fileCount),
        bytes: clampBytes(window.bytes),
      })),
    };
  }

  private noteDeleted(first: ListedEntry): void {
    this.deletedFileCount += 1;
    if (this.deletedInodes.size < RENAME_TRACK_MAX) this.deletedInodes.add(first.ino);
  }

  private countLookback(entryStat: Stats): void {
    const ageMs = this.packStartedAtMs - entryStat.ctimeMs;
    for (const window of this.lookback) {
      if (ageMs > window.minutes * 60_000) continue;
      window.fileCount += 1;
      window.bytes += entryStat.size;
    }
  }
}

/** Whether a workspace path is git metadata: inside a `.git` directory, or a worktree's `.git` file. */
export function isAgentMigrationGitMetadataPath(relativePath: string): boolean {
  return relativePath === ".git"
    || relativePath.startsWith(".git/")
    || relativePath.endsWith("/.git")
    || relativePath.includes("/.git/");
}

type ClassBytes = NonNullable<AgentMigrationTransferSummary["classBytes"]>;

/** The moved half of `classBytes`: git metadata and the rest, fed once per packed entry. */
export class AgentMigrationMovedClassTally {
  private gitFileCount = 0;
  private gitBytes = 0;

  add(relativePath: string, bytes: number): void {
    if (!isAgentMigrationGitMetadataPath(relativePath)) return;
    this.gitFileCount += 1;
    this.gitBytes += bytes;
  }

  /** The included totals are split, so git metadata and unique add up to them. */
  summarize(input: {
    includedFileCount: number;
    includedBytes: number;
    regenerable: { fileCount: number; bytes: number; complete: boolean };
    ignored: { fileCount: number; bytes: number; complete: boolean };
  }): ClassBytes {
    const left = (totals: { fileCount: number; bytes: number; complete: boolean }) => ({
      fileCount: clampCount(totals.fileCount),
      bytes: clampBytes(totals.bytes),
      ...(totals.complete ? {} : { partial: true as const }),
    });
    const gitFileCount = Math.min(this.gitFileCount, input.includedFileCount);
    const gitBytes = Math.min(this.gitBytes, input.includedBytes);
    return {
      regenerable: left(input.regenerable),
      ignored: left(input.ignored),
      gitMetadata: {
        fileCount: Math.min(gitFileCount, MAX_AGENT_MIGRATION_TRANSFER_FILE_COUNT),
        bytes: Math.min(gitBytes, MAX_AGENT_MIGRATION_TRANSFER_BYTES),
      },
      unique: {
        fileCount: input.includedFileCount - gitFileCount,
        bytes: input.includedBytes - gitBytes,
      },
    };
  }
}

/**
 * sha256 of each moved regular file's bytes, fed the same buffers the packer
 * writes (no second read), and the time spent hashing.
 */
export class AgentMigrationHashMeter {
  private bytes = 0;
  private fileCount = 0;
  private elapsedMs = 0;

  /** One file's hash; `update` each chunk in order, then `end`. */
  start(): { update(chunk: Buffer): void; end(): string } {
    let hash: Hash | null = null;
    return {
      update: (chunk) => {
        const started = performance.now();
        hash ??= createHash("sha256");
        hash.update(chunk);
        this.elapsedMs += performance.now() - started;
        this.bytes += chunk.byteLength;
      },
      end: () => {
        const started = performance.now();
        const digest = (hash ?? createHash("sha256")).digest("hex");
        this.elapsedMs += performance.now() - started;
        this.fileCount += 1;
        return digest;
      },
    };
  }

  /** A whole buffered file. */
  hashBuffer(bytes: Buffer): string {
    const file = this.start();
    file.update(bytes);
    return file.end();
  }

  summarize(): NonNullable<AgentMigrationTransferSummary["hashMeasure"]> {
    return {
      bytes: clampBytes(this.bytes),
      fileCount: clampCount(this.fileCount),
      ms: clampMs(Math.round(this.elapsedMs)),
    };
  }
}

function clampCount(value: number): number {
  return Math.min(Math.max(0, Math.trunc(value)), MAX_AGENT_MIGRATION_MEASURE_FILE_COUNT);
}

function clampBytes(value: number): number {
  return Math.min(Math.max(0, Math.trunc(value)), Number.MAX_SAFE_INTEGER);
}

function clampMs(value: number): number {
  return Math.min(Math.max(0, Math.trunc(value)), MAX_AGENT_MIGRATION_MEASURE_MS);
}
