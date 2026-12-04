import { createHash, randomUUID } from "node:crypto";
import { createReadStream, createWriteStream } from "node:fs";
import {
  access,
  chmod,
  type FileHandle,
  lstat,
  mkdir,
  mkdtemp,
  open,
  readFile,
  readlink,
  rename,
  symlink,
  unlink,
  writeFile,
} from "node:fs/promises";
import path from "node:path";
import { Readable, Transform, Writable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { createGzip } from "node:zlib";
import { pack, type Headers, type Pack } from "tar-stream";
import {
  AGENT_MIGRATION_BUNDLE_CONTENT_TYPE,
  AGENT_MIGRATION_COMMIT_MARKER_PATH,
  AGENT_MIGRATION_CONTROL_SCHEMA_VERSION,
  AGENT_MIGRATION_DEFAULT_CHUNK_BYTES,
  AGENT_MIGRATION_MAX_ARCHIVE_ENTRIES,
  AGENT_MIGRATION_MAX_CHUNKS,
  AGENT_MIGRATION_MAX_CONTROL_MANIFEST_BYTES,
  AGENT_MIGRATION_MIN_CHUNK_BYTES,
  AGENT_MIGRATION_CAPABILITY,
  AGENT_MIGRATION_RESUMABLE_PROTOCOL,
  MAX_AGENT_MIGRATION_TRANSFER_BYTES,
  agentMigrationTransferSummarySchema,
  currentDate,
  type AgentMigrationControlChunk,
  type AgentMigrationControlManifest,
} from "@botiverse/raft-shared";
import {
  AgentMigrationChunkDigestMismatchError,
  AgentMigrationWholeBundleDigestMismatchError,
  normalizeAgentMigrationArchiveRelativePath,
  normalizeAgentMigrationSymlinkTarget,
  readAgentMigrationBundle,
  readVerifiedAgentMigrationChunks,
} from "@botiverse/raft-shared/src/agentMigrationBundleReader";
import {
  agentMigrationTopLevelPath,
  isNotesPath,
  listAgentMigrationWorkspace,
  startMeasuringAgentMigrationIgnoredEntries,
  AgentMigrationKeyPathUnreadableError,
  isKeyWorkspacePath,
  isPermissionError,
  summarizeAgentMigrationTransfer,
  type AgentMigrationExcludedIgnoredEntry,
  type AgentMigrationExportProgress,
  type AgentMigrationIgnoredMeasurement,
  type AgentMigrationIgnoreLineNotApplied,
} from "./agentMigrationExport";
import {
  assertAgentMigrationObjectStoreEntryLimit,
  bundleTooLargeTopEntries,
} from "./agentMigrationObjectStoreBundle";

export {
  AGENT_MIGRATION_BUNDLE_CONTENT_TYPE,
  AGENT_MIGRATION_COMMIT_MARKER_PATH,
  AGENT_MIGRATION_CONTROL_SCHEMA_VERSION,
  AGENT_MIGRATION_DEFAULT_CHUNK_BYTES,
  AGENT_MIGRATION_MAX_CHUNKS,
  AGENT_MIGRATION_MAX_CONTROL_MANIFEST_BYTES,
  AGENT_MIGRATION_MIN_CHUNK_BYTES,
  AGENT_MIGRATION_CAPABILITY,
  AGENT_MIGRATION_RESUMABLE_PROTOCOL,
  type AgentMigrationControlChunk,
  type AgentMigrationControlManifest,
};

const ARCHIVE_WORKSPACE_PREFIX = "workspace/";
const MIGRATION_METADATA_DIRECTORY = ".raft-migration";
/**
 * Directory permissions ride in the bundle as one ordinary file entry, the
 * last one, so no reader, validator or capability has to change: an older
 * target just extracts it as a file under `.raft-migration/` (directories
 * then get its default modes, as before). A target that knows it keeps it out
 * of the workspace and restores the modes after every file is written.
 */
export const AGENT_MIGRATION_DIRECTORY_MODES_PATH = `${MIGRATION_METADATA_DIRECTORY}/directory-modes-v1.json`;
const DIRECTORY_MODES_SCHEMA_VERSION = "agent-migration-directory-modes/v1";
/** Far above any real workspace's list (about 60 bytes a directory); a bigger sidecar fails the import. */
const DIRECTORY_MODES_MAX_BYTES = 256 * 1024 * 1024;

export interface AgentMigrationDirectoryMode {
  /** Workspace-relative POSIX path, never the root or `.raft-migration`. */
  path: string;
  /** Permission bits (`& 0o777`). */
  mode: number;
}

interface AgentMigrationDirectoryModes {
  schemaVersion: typeof DIRECTORY_MODES_SCHEMA_VERSION;
  /**
   * The migration that packed this list. A target applies only a list whose id
   * matches its control's: an older target writes the list into the workspace
   * as a plain file, and an older daemon moving that workspace on packs it
   * again, stale. Not the generation: a resumed rebuild must keep chunk bytes.
   */
  migrationId: string;
  directories: AgentMigrationDirectoryMode[];
}
const CONTROL_DIGEST_PATTERN = /^[0-9a-f]{64}$/;

export type AgentMigrationTargetResidueClass =
  | "idle"
  | "complete-old-copy"
  | "failed-residue"
  | "user-owned";

export interface AgentMigrationTargetResidue {
  classification: AgentMigrationTargetResidueClass;
  finalWorkspacePath: string;
  generationRootPath: string;
  committed?: AgentMigrationCommitMarker;
}

export interface AgentMigrationCommitMarker {
  schemaVersion: "agent-migration-commit/v1";
  migrationId: string;
  migrationGeneration: string;
  leaseId: string;
  agentId: string;
  sourceMachineId: string;
  targetMachineId: string;
  controlSha256: string;
  bundleSha256: string;
  committedAt: string;
}

export interface StageAgentMigrationResumableBundleInput {
  control: AgentMigrationControlManifest;
  controlSha256?: string;
  slockHome: string;
  chunksDirectory: string;
  finalWorkspacePath: string;
  now?: Date;
}

export interface StageAgentMigrationResumableBundleResult {
  outcome: "committed" | "already-committed";
  finalWorkspacePath: string;
  marker: AgentMigrationCommitMarker;
  extractedEntries: number;
  extractedBytes: number;
}

/** The target's local placement steps, in order. Each one is traced separately. */
export type AgentMigrationPlacementStep = "verify" | "unpack" | "commit";

export interface StageAgentMigrationResumableBundleDependencies {
  renameWorkspace?: (sourcePath: string, targetPath: string) => Promise<void>;
  traceStep?: <T>(step: AgentMigrationPlacementStep, work: () => Promise<T>) => Promise<T>;
}

export class AgentMigrationControlManifestError extends Error {
  readonly code = "MIGRATION_CONTROL_MANIFEST_INVALID";
}

export class AgentMigrationControlManifestTooLargeError extends Error {
  readonly code = "MIGRATION_CONTROL_MANIFEST_TOO_LARGE";

  constructor(
    readonly actualBytes: number,
    readonly maxBytes: number,
    readonly chunkCount: number,
  ) {
    super(
      `MIGRATION_CONTROL_MANIFEST_TOO_LARGE:actualBytes=${actualBytes}`
      + `:maxBytes=${maxBytes}:chunkCount=${chunkCount}`,
    );
    this.name = "AgentMigrationControlManifestTooLargeError";
  }
}

export { AgentMigrationChunkDigestMismatchError, AgentMigrationWholeBundleDigestMismatchError };

export class AgentMigrationWorkspaceConflictError extends Error {
  readonly code: "MIGRATION_WORKSPACE_ALREADY_EXISTS" | "MIGRATION_WORKSPACE_COMPLETE_OLD_COPY";

  constructor(code: AgentMigrationWorkspaceConflictError["code"]) {
    super(code);
    this.code = code;
    this.name = "AgentMigrationWorkspaceConflictError";
  }
}

export interface StreamAgentMigrationResumableBundleInput {
  agentId: string;
  migrationId: string;
  migrationGeneration: string;
  leaseId: string;
  sourceMachineId: string;
  targetMachineId: string;
  workspacePath: string;
  maxBytes: number;
  /** Test seam; defaults to AGENT_MIGRATION_MAX_ARCHIVE_ENTRIES. */
  maxEntries?: number;
  /** Test seam; defaults to MAX_AGENT_MIGRATION_TRANSFER_BYTES, the summary's uncompressed cap. */
  maxExpandedBytes?: number;
  chunkSizeBytes?: number;
  /** Chunks uploading at once; each one holds its bytes in memory. */
  uploadConcurrency?: number;
  signal?: AbortSignal;
  onProgress?: (progress: AgentMigrationExportProgress) => void;
  /**
   * The Server advertised SERVER_CAPABILITY_MIGRATION_BACKUP_IGNORE_SOURCES_V1,
   * so the transfer summary may carry `excludedIgnoredBySource`. Read when the
   * summary is built, after the walk, so a reconnect meanwhile is followed.
   */
  reportIgnoredBySource?: () => boolean;
  /**
   * Both ends accept SERVER_CAPABILITY_MIGRATION_IGNORED_PARTIAL_V1, so a
   * summary whose ignored totals are a lower bound may say so
   * (`excludedIgnoredPartial`). Read when the summary is built, like
   * reportIgnoredBySource.
   */
  reportIgnoredPartial?: () => boolean;
  /**
   * Both ends accept SERVER_CAPABILITY_MIGRATION_SKIPPED_UNREADABLE_V1, so the
   * summary may name the paths left behind because they could not be read
   * (`skippedUnreadable`). They are skipped either way. Read when the summary
   * is built, like reportIgnoredBySource.
   */
  reportSkippedUnreadable?: () => boolean;
  /**
   * Both ends accept SERVER_CAPABILITY_MIGRATION_IGNORE_LINES_NOT_APPLIED_V1,
   * so the summary may name the ignore-file lines that were not applied
   * (`ignoreLinesNotApplied`). They are not applied either way, and are
   * returned for the log. Read when the summary is built, like
   * reportIgnoredBySource.
   */
  reportIgnoreLinesNotApplied?: () => boolean;
  /** Tests only: a smaller bound than the summary's for sizing ignored files. */
  ignoredFileMeasureLimit?: number;
  /** Uploads one sealed chunk (retrying is up to the caller); a rejection fails the bundle. */
  uploadChunk(chunk: AgentMigrationControlChunk, bytes: Buffer): Promise<void>;
}

export interface StreamedAgentMigrationResumableBundle {
  control: AgentMigrationControlManifest;
  controlSha256: string;
  controlBytes: number;
  /** Files whose size changed while packing (first few); each was cut or zero-padded to its listed size. */
  resizedEntries: string[];
  resizedEntryCount: number;
  /** Ignore-file lines that were not applied, whether or not the summary names them. */
  ignoreLinesNotApplied: AgentMigrationIgnoreLineNotApplied[];
}

const STREAMED_UPLOAD_CONCURRENCY = 3;
const READ_AHEAD_ENTRIES = 16;
// Read whole into memory ahead of the tar writer; larger files are streamed.
const READ_AHEAD_MAX_FILE_BYTES = 1024 * 1024;
const RESIZED_ENTRIES_REPORTED = 20;
const SCAN_PROGRESS_EVERY_ENTRIES = 1_000;
/** How long a finished bundle waits for the ignored paths' sizes (finishMeasuringIgnored). */
const IGNORED_MEASURE_GRACE_MS = 2_000;

/**
 * Builds the bundle in one pass and uploads it as it goes: no temp file and no
 * per-file list in memory. The workspace is listed once to check the entry
 * limit (nothing is read), then listed again in the same order while each file
 * is read once into tar+gzip; every full chunk of output is hashed and handed
 * to `uploadChunk` right away. A failed upload fails the whole bundle; the
 * migration is retried from scratch.
 */
export async function streamAgentMigrationResumableBundle(
  input: StreamAgentMigrationResumableBundleInput,
): Promise<StreamedAgentMigrationResumableBundle> {
  assertPositiveSafeInteger(input.maxBytes, "MIGRATION_OBJECT_STORE_MAX_BYTES_INVALID");
  const maxEntries = input.maxEntries ?? AGENT_MIGRATION_MAX_ARCHIVE_ENTRIES;
  assertPositiveSafeInteger(maxEntries, "MIGRATION_OBJECT_STORE_MAX_ENTRIES_INVALID");
  const chunkSizeBytes = input.chunkSizeBytes ?? AGENT_MIGRATION_DEFAULT_CHUNK_BYTES;
  assertChunkSize(chunkSizeBytes);
  assertIdentityFields(input);
  const workspacePath = path.resolve(input.workspacePath);

  let listedEntries = 0;
  const countByTopLevelPath = new Map<string, number>();
  const reportScan = () => input.onProgress?.({ phase: "scanning", files: listedEntries, bytes: 0 });
  // Ignored paths are passed over here, not sized: sizing them is only for the
  // summary, and goes on beside the packing below.
  const listing = await listAgentMigrationWorkspace({
    workspacePath,
    measureIgnored: false,
    onEntry(relativePath) {
      input.signal?.throwIfAborted();
      if (isReservedMigrationPath(relativePath)) return;
      listedEntries += 1;
      const topLevelPath = agentMigrationTopLevelPath(relativePath);
      countByTopLevelPath.set(topLevelPath, (countByTopLevelPath.get(topLevelPath) ?? 0) + 1);
      if (listedEntries % SCAN_PROGRESS_EVERY_ENTRIES === 0) reportScan();
    },
  });
  assertAgentMigrationObjectStoreEntryLimit([], maxEntries, {
    entryCount: listedEntries,
    countByTopLevelPath,
  });

  // The summary's "skipped" sizes, measured while the bundle packs and uploads.
  // A finished bundle waits for them at most IGNORED_MEASURE_GRACE_MS; then
  // measuring stops and the totals so far (a lower bound) are reported.
  const stopMeasuringIgnored = new AbortController();
  const measuringIgnored = startMeasuringAgentMigrationIgnoredEntries({
    workspacePath,
    excludedIgnored: listing.excludedIgnored,
    signal: stopMeasuringIgnored.signal,
    ignoredFileMeasureLimit: input.ignoredFileMeasureLimit,
  });

  const chunkWriter = new StreamedChunkWriter(
    chunkSizeBytes,
    input.uploadConcurrency ?? STREAMED_UPLOAD_CONCURRENCY,
    input.uploadChunk,
  );
  const tarPack = pack();
  const archiveWrite = pipeline(
    tarPack,
    createGzip({ level: 6 }),
    createByteLimit(input.maxBytes),
    chunkWriter,
  );
  const totals = { entries: 0, bytes: 0, maxEntryBytes: 0, memoryMdPresent: false, notesPresent: false };
  const resizedEntries: string[] = [];
  let resizedEntryCount = 0;
  // Files no permission lets us read (EACCES/EPERM): left behind, not a failed move.
  const unreadableFiles: string[] = [];
  let stopped = false;
  // Small files are read a few entries ahead of the tar writer; they are still
  // written in walk order, so the bundle bytes do not depend on read timing.
  const readAhead: Array<{ relativePath: string; prepared: Promise<PreparedWorkspaceEntry | null> }> = [];
  const writeNext = async () => {
    const next = readAhead.shift()!;
    const prepared = await next.prepared;
    if (!prepared) return;
    const relativePath = next.relativePath;
    const packed = await writePreparedWorkspaceEntry(tarPack, prepared);
    if (packed === "unreadable") {
      if (isKeyWorkspacePath(relativePath)) throw new AgentMigrationKeyPathUnreadableError(relativePath);
      unreadableFiles.push(relativePath);
      return;
    }
    if (!packed) return;
    totals.entries += 1;
    // The workspace grew between the two walks.
    if (totals.entries > maxEntries) {
      assertAgentMigrationObjectStoreEntryLimit([], maxEntries, {
        entryCount: totals.entries,
        countByTopLevelPath,
      });
    }
    totals.bytes += packed.sizeBytes;
    totals.maxEntryBytes = Math.max(totals.maxEntryBytes, packed.sizeBytes);
    if (relativePath === "MEMORY.md") totals.memoryMdPresent = true;
    if (isNotesPath(relativePath)) totals.notesPresent = true;
    if (packed.resized) {
      resizedEntryCount += 1;
      if (resizedEntries.length < RESIZED_ENTRIES_REPORTED) resizedEntries.push(relativePath);
    }
    input.onProgress?.({ phase: "packing", files: totals.entries, bytes: totals.bytes });
  };
  // Windows has no POSIX directory modes to keep.
  const directoryModes: AgentMigrationDirectoryMode[] | null = process.platform === "win32" ? null : [];
  const packing = (async () => {
    const packedListing = await listAgentMigrationWorkspace({
      workspacePath,
      measureIgnored: false,
      async onDirectory(relativePath) {
        if (!directoryModes || isMigrationMetadataPath(relativePath)) return;
        const directoryStat = await lstat(path.join(workspacePath, ...relativePath.split("/"))).catch(() => null);
        if (directoryStat?.isDirectory()) directoryModes.push({ path: relativePath, mode: archiveMode(directoryStat.mode) });
      },
      async onEntry(relativePath) {
        if (stopped) throw new Error("MIGRATION_OBJECT_STORE_BUNDLE_ABORTED");
        input.signal?.throwIfAborted();
        if (isReservedMigrationPath(relativePath)) return;
        const prepared = prepareWorkspaceEntry(workspacePath, relativePath);
        // Awaited later, in order; this only keeps an early failure from going unhandled.
        prepared.catch(() => undefined);
        readAhead.push({ relativePath, prepared });
        if (readAhead.length >= READ_AHEAD_ENTRIES) await writeNext();
      },
    });
    while (readAhead.length > 0) await writeNext();
    if (directoryModes && directoryModes.length > 0) {
      const bytes = Buffer.from(JSON.stringify({
        schemaVersion: DIRECTORY_MODES_SCHEMA_VERSION,
        migrationId: input.migrationId,
        directories: directoryModes,
      } satisfies AgentMigrationDirectoryModes), "utf8");
      totals.entries += 1;
      if (totals.entries > maxEntries) {
        assertAgentMigrationObjectStoreEntryLimit([], maxEntries, { entryCount: totals.entries, countByTopLevelPath });
      }
      await writeBufferedEntry(tarPack, {
        name: `${ARCHIVE_WORKSPACE_PREFIX}${AGENT_MIGRATION_DIRECTORY_MODES_PATH}`,
        type: "file",
        size: bytes.byteLength,
        mode: 0o600,
        mtime: archiveMtime(undefined),
      }, bytes);
      totals.bytes += bytes.byteLength;
      totals.maxEntryBytes = Math.max(totals.maxEntryBytes, bytes.byteLength);
    }
    tarPack.finalize();
    return packedListing;
  })();
  packing.catch((error: unknown) => {
    tarPack.destroy(error instanceof Error ? error : new Error(String(error)));
  });
  let packedListing: Awaited<typeof packing>;
  try {
    [, packedListing] = await Promise.all([archiveWrite, packing]);
  } catch (error) {
    stopMeasuringIgnored.abort();
    if (error instanceof AgentMigrationBundleTooLargeError) {
      // Packing stopped partway, so walk the whole tree again (stat only) to
      // name the largest paths, not just the ones packed before the limit.
      const bytesByTopLevelPath = await measureWorkspaceBytesByTopLevelPath(workspacePath).catch(() => null);
      if (!bytesByTopLevelPath) throw error;
      throw new Error(`${error.message}:topEntries=${bundleTooLargeTopEntries(bytesByTopLevelPath)}`);
    }
    throw error;
  } finally {
    stopped = true;
  }

  // The transfer summary caps the uncompressed total too. A workspace over it
  // that still compressed under the byte limit would otherwise fail the
  // summary's validation with raw validator output; report it as the same
  // too-large error, with the largest paths, so it can be explained.
  const maxExpandedBytes = input.maxExpandedBytes ?? MAX_AGENT_MIGRATION_TRANSFER_BYTES;
  if (totals.bytes > maxExpandedBytes) {
    stopMeasuringIgnored.abort();
    const tooLarge = `MIGRATION_OBJECT_STORE_BUNDLE_TOO_LARGE:actualBytes=${totals.bytes}:maxBytes=${maxExpandedBytes}`;
    const bytesByTopLevelPath = await measureWorkspaceBytesByTopLevelPath(workspacePath).catch(() => null);
    throw new Error(bytesByTopLevelPath ? `${tooLarge}:topEntries=${bundleTooLargeTopEntries(bytesByTopLevelPath)}` : tooLarge);
  }

  const ignored = await finishMeasuringIgnored(measuringIgnored, stopMeasuringIgnored, IGNORED_MEASURE_GRACE_MS);
  // Directories the packing walk had no permission to list, and files it could not open.
  const unreadablePaths = [
    ...packedListing.unreachable
      .filter((entry) => entry.detail === "EACCES" || entry.detail === "EPERM")
      .map((entry) => `${entry.path}/`),
    ...unreadableFiles,
  ].sort((a, b) => a.localeCompare(b));
  const control = buildControlManifest(input, {
    bundle: {
      totalBytes: chunkWriter.totalBytes,
      sha256: chunkWriter.bundleSha256(),
      chunkSizeBytes,
      chunks: chunkWriter.chunks,
    },
    archive: { entryCount: totals.entries, expandedBytes: totals.bytes, maxEntryBytes: totals.maxEntryBytes },
    transferSummary: summarizeAgentMigrationTransfer({
      includedFileCount: totals.entries,
      includedBytes: totals.bytes,
      memoryMdPresent: totals.memoryMdPresent,
      notesPresent: totals.notesPresent,
      excludedRegenerable: listing.excludedRegenerable,
      excludedIgnored: ignored.entries,
      reportIgnoredBySource: input.reportIgnoredBySource?.() === true,
      ignoredPartial: !ignored.complete && input.reportIgnoredPartial?.() === true,
      ...(input.reportSkippedUnreadable?.() === true
        ? { skippedUnreadable: { count: unreadablePaths.length, paths: unreadablePaths } }
        : {}),
      ...(input.reportIgnoreLinesNotApplied?.() === true
        ? { ignoreLinesNotApplied: listing.ignoreLinesNotApplied }
        : {}),
    }),
  });
  const { sha256: controlSha256, bytes: controlBytes } = validateAgentMigrationControlManifest(control);
  return {
    control,
    controlSha256,
    controlBytes,
    resizedEntries,
    resizedEntryCount,
    ignoreLinesNotApplied: listing.ignoreLinesNotApplied,
  };
}

/**
 * Waits up to `graceMs` for the ignored sizes, then stops measuring and takes
 * what is counted so far, without waiting for a file-system call still under
 * way (a hung network mount under an ignored path cannot hold the move).
 */
async function finishMeasuringIgnored(
  measuring: AgentMigrationIgnoredMeasurement,
  stop: AbortController,
  graceMs: number,
): Promise<{ entries: AgentMigrationExcludedIgnoredEntry[]; complete: boolean }> {
  let timer: NodeJS.Timeout | undefined;
  const graceOver = new Promise<void>((resolve) => {
    timer = setTimeout(resolve, graceMs);
  });
  try {
    await Promise.race([measuring.finished, graceOver]);
  } finally {
    clearTimeout(timer);
    stop.abort();
  }
  return measuring.snapshot();
}

type PreparedWorkspaceEntry =
  | { kind: "buffered"; header: Headers; bytes: Buffer; resized: boolean }
  | { kind: "streamed"; header: Headers; sourcePath: string; sizeBytes: number }
  | { kind: "unreadable" };

/**
 * Stats one listed workspace path and reads it if it is small. Returns null
 * for a path that vanished, is no longer a file or symlink, or links outside
 * the workspace; such paths are not moved, as with a full export.
 */
async function prepareWorkspaceEntry(
  workspacePath: string,
  relativePath: string,
): Promise<PreparedWorkspaceEntry | null> {
  const archiveRelativePath = normalizeAgentMigrationArchiveRelativePath(relativePath);
  const name = `${ARCHIVE_WORKSPACE_PREFIX}${archiveRelativePath}`;
  const sourcePath = path.join(workspacePath, ...archiveRelativePath.split("/"));
  let entryStat;
  try {
    entryStat = await lstat(sourcePath);
  } catch {
    return null;
  }
  const mode = archiveMode(entryStat.mode);
  const mtime = archiveMtime(entryStat.mtimeMs);
  if (entryStat.isSymbolicLink()) {
    let linkname: string;
    try {
      linkname = normalizeAgentMigrationSymlinkTarget(archiveRelativePath, await readlink(sourcePath));
    } catch {
      return null;
    }
    return { kind: "buffered", header: { name, type: "symlink", size: 0, mode, mtime, linkname }, bytes: Buffer.alloc(0), resized: false };
  }
  if (!entryStat.isFile()) return null;
  const sizeBytes = entryStat.size;
  const header: Headers = { name, type: "file", size: sizeBytes, mode, mtime };
  if (sizeBytes > READ_AHEAD_MAX_FILE_BYTES) return { kind: "streamed", header, sourcePath, sizeBytes };
  const read = await readFileExactly(sourcePath, sizeBytes);
  if (read === "unreadable") return { kind: "unreadable" };
  return read ? { kind: "buffered", header, ...read } : null;
}

async function writePreparedWorkspaceEntry(
  tarPack: Pack,
  prepared: PreparedWorkspaceEntry,
): Promise<{ sizeBytes: number; resized: boolean } | "unreadable" | null> {
  if (prepared.kind === "unreadable") return "unreadable";
  if (prepared.kind === "buffered") {
    await writeBufferedEntry(tarPack, prepared.header, prepared.bytes);
    return { sizeBytes: prepared.bytes.byteLength, resized: prepared.resized };
  }
  // Open before the tar entry exists, so a file that vanished is skipped like a small one.
  const handle = await openIfPresent(prepared.sourcePath);
  if (!handle || handle === "unreadable") return handle;
  try {
    const { readBytes, sizeAfterRead } = await pipeFileExactly(
      handle,
      prepared.sizeBytes,
      tarPack.entry(prepared.header),
    );
    return {
      sizeBytes: prepared.sizeBytes,
      resized: readBytes !== prepared.sizeBytes || sizeAfterRead !== prepared.sizeBytes,
    };
  } finally {
    await handle.close();
  }
}

/**
 * Null if the file vanished after it was listed; "unreadable" if no
 * permission lets us open it (EACCES/EPERM), so it is left behind. On Windows
 * a file another process holds locked reports EBUSY, which still fails the move.
 */
async function openIfPresent(sourcePath: string): Promise<FileHandle | "unreadable" | null> {
  try {
    return await open(sourcePath, "r");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    if (isPermissionError(error)) return "unreadable";
    throw error;
  }
}

/**
 * Reads exactly `sizeBytes` (zero-padded if the file shrank, cut if it grew).
 * Returns null if the file vanished after it was listed, "unreadable" if no
 * permission lets us open it.
 */
export async function readFileExactly(
  sourcePath: string,
  sizeBytes: number,
): Promise<{ bytes: Buffer; resized: boolean } | "unreadable" | null> {
  const handle = await openIfPresent(sourcePath);
  if (!handle || handle === "unreadable") return handle;
  try {
    const bytes = Buffer.alloc(sizeBytes);
    let readBytes = 0;
    while (readBytes < sizeBytes) {
      const { bytesRead } = await handle.read(bytes, readBytes, sizeBytes - readBytes, readBytes);
      if (bytesRead === 0) break;
      readBytes += bytesRead;
    }
    const sizeAfterRead = (await handle.stat()).size;
    return { bytes, resized: readBytes !== sizeBytes || sizeAfterRead !== sizeBytes };
  } finally {
    await handle.close();
  }
}

/**
 * The tar header already promised `sizeBytes`, so exactly that many bytes are
 * written: a file that grew is cut, one that shrank is padded with zeros.
 * Either way the archive stays valid.
 */
export async function pipeFileExactly(
  handle: FileHandle,
  sizeBytes: number,
  destination: Writable,
): Promise<{ readBytes: number; sizeAfterRead: number }> {
  let readBytes = 0;
  const exactBytes = async function* (): AsyncGenerator<Buffer> {
    if (sizeBytes > 0) {
      for await (const value of handle.createReadStream({ start: 0, end: sizeBytes - 1, autoClose: false })) {
        const chunk = value as Buffer;
        readBytes += chunk.byteLength;
        yield chunk;
      }
    }
    for (let missing = sizeBytes - readBytes; missing > 0;) {
      const padding = Math.min(missing, 64 * 1024);
      yield Buffer.alloc(padding);
      missing -= padding;
    }
  };
  await pipeline(Readable.from(exactBytes()), destination);
  return { readBytes, sizeAfterRead: (await handle.stat()).size };
}

/**
 * Cuts the compressed stream into fixed-size chunks, hashes each, and uploads
 * up to `concurrency` at a time; writing waits for a free slot, so packing
 * never runs more than that far ahead of the upload.
 */
class StreamedChunkWriter extends Writable {
  readonly chunks: AgentMigrationControlChunk[] = [];
  totalBytes = 0;
  private readonly wholeHash = createHash("sha256");
  private pending: Buffer[] = [];
  private pendingBytes = 0;
  private readonly inFlight = new Set<Promise<void>>();
  private failure: unknown = null;

  constructor(
    private readonly chunkSizeBytes: number,
    private readonly concurrency: number,
    private readonly upload: (chunk: AgentMigrationControlChunk, bytes: Buffer) => Promise<void>,
  ) {
    super();
  }

  bundleSha256(): string {
    return this.wholeHash.digest("hex");
  }

  override _write(data: Buffer, _encoding: BufferEncoding, callback: (error?: Error | null) => void): void {
    this.accept(data).then(() => callback(), callback);
  }

  override _final(callback: (error?: Error | null) => void): void {
    this.finish().then(() => callback(), callback);
  }

  private async accept(data: Buffer): Promise<void> {
    this.wholeHash.update(data);
    let rest = data;
    while (rest.byteLength > 0) {
      const piece = rest.subarray(0, this.chunkSizeBytes - this.pendingBytes);
      this.pending.push(piece);
      this.pendingBytes += piece.byteLength;
      rest = rest.subarray(piece.byteLength);
      if (this.pendingBytes === this.chunkSizeBytes) await this.seal();
    }
  }

  private async finish(): Promise<void> {
    if (this.pendingBytes > 0) await this.seal();
    if (this.chunks.length === 0) throw new Error("MIGRATION_OBJECT_STORE_BUNDLE_EMPTY");
    await Promise.all(this.inFlight);
    this.throwIfFailed();
  }

  private async seal(): Promise<void> {
    const bytes = Buffer.concat(this.pending, this.pendingBytes);
    this.pending = [];
    this.pendingBytes = 0;
    const chunk: AgentMigrationControlChunk = {
      index: this.chunks.length,
      offsetBytes: this.totalBytes,
      sizeBytes: bytes.byteLength,
      sha256: createHash("sha256").update(bytes).digest("hex"),
    };
    if (chunk.index >= AGENT_MIGRATION_MAX_CHUNKS) {
      throw new Error("MIGRATION_CONTROL_CHUNK_COUNT_LIMIT_EXCEEDED");
    }
    this.chunks.push(chunk);
    this.totalBytes += bytes.byteLength;
    while (this.inFlight.size >= this.concurrency) {
      await Promise.race(this.inFlight);
      this.throwIfFailed();
    }
    this.throwIfFailed();
    const uploading: Promise<void> = this.upload(chunk, bytes)
      .catch((error: unknown) => {
        this.failure ??= error;
      })
      .finally(() => {
        this.inFlight.delete(uploading);
      });
    this.inFlight.add(uploading);
  }

  private throwIfFailed(): void {
    if (this.failure !== null) {
      throw this.failure instanceof Error ? this.failure : new Error(String(this.failure));
    }
  }
}

function buildControlManifest(
  identity: {
    migrationId: string;
    migrationGeneration: string;
    leaseId: string;
    agentId: string;
    sourceMachineId: string;
    targetMachineId: string;
  },
  input: {
    bundle: { totalBytes: number; sha256: string; chunkSizeBytes: number; chunks: AgentMigrationControlChunk[] };
    archive: { entryCount: number; expandedBytes: number; maxEntryBytes: number };
    transferSummary: AgentMigrationControlManifest["transferSummary"];
  },
): AgentMigrationControlManifest {
  return {
    schemaVersion: AGENT_MIGRATION_CONTROL_SCHEMA_VERSION,
    protocol: AGENT_MIGRATION_RESUMABLE_PROTOCOL,
    identity: {
      migrationId: identity.migrationId,
      migrationGeneration: identity.migrationGeneration,
      leaseId: identity.leaseId,
      agentId: identity.agentId,
      sourceMachineId: identity.sourceMachineId,
      targetMachineId: identity.targetMachineId,
    },
    capability: { required: [AGENT_MIGRATION_CAPABILITY] },
    bundle: {
      contentType: AGENT_MIGRATION_BUNDLE_CONTENT_TYPE,
      ...input.bundle,
    },
    archive: {
      format: "tar+gzip",
      ...input.archive,
      allowedEntryTypes: ["file", "symlink"],
    },
    transferSummary: input.transferSummary,
    commit: {
      mode: "atomic-rename",
      markerPath: AGENT_MIGRATION_COMMIT_MARKER_PATH,
      requireWholeBundleDigest: true,
      requireAllChunkDigests: true,
      existingWorkspace: "idle-or-same-commit",
    },
  };
}

export function validateAgentMigrationControlManifest(control: AgentMigrationControlManifest): {
  sha256: string;
  bytes: number;
} {
  if (
    !control
    || typeof control !== "object"
    || control.schemaVersion !== AGENT_MIGRATION_CONTROL_SCHEMA_VERSION
    || control.protocol !== AGENT_MIGRATION_RESUMABLE_PROTOCOL
    || !control.identity
    || !control.capability
    || !Array.isArray(control.capability.required)
    || !control.bundle
    || !Array.isArray(control.bundle.chunks)
    || !control.archive
    || !control.commit
  ) {
    throw new AgentMigrationControlManifestError("MIGRATION_CONTROL_MANIFEST_SCHEMA_UNSUPPORTED");
  }
  assertIdentityFields(control.identity);
  if (
    control.capability.required.length !== 1
    || control.capability.required[0] !== AGENT_MIGRATION_CAPABILITY
  ) {
    throw new AgentMigrationControlManifestError("MIGRATION_CONTROL_CAPABILITY_UNSUPPORTED");
  }
  assertPositiveSafeInteger(control.bundle.totalBytes, "MIGRATION_CONTROL_TOTAL_BYTES_INVALID");
  assertChunkSize(control.bundle.chunkSizeBytes);
  if (
    control.bundle.contentType !== AGENT_MIGRATION_BUNDLE_CONTENT_TYPE
    || !CONTROL_DIGEST_PATTERN.test(control.bundle.sha256)
  ) {
    throw new AgentMigrationControlManifestError("MIGRATION_CONTROL_BUNDLE_DIGEST_INVALID");
  }
  if (
    control.bundle.chunks.length === 0
    || control.bundle.chunks.length > AGENT_MIGRATION_MAX_CHUNKS
  ) {
    throw new AgentMigrationControlManifestError("MIGRATION_CONTROL_CHUNK_COUNT_INVALID");
  }
  let expectedOffset = 0;
  for (let index = 0; index < control.bundle.chunks.length; index += 1) {
    const chunk = control.bundle.chunks[index];
    if (
      chunk.index !== index
      || chunk.offsetBytes !== expectedOffset
      || !Number.isSafeInteger(chunk.sizeBytes)
      || chunk.sizeBytes <= 0
      || chunk.sizeBytes > control.bundle.chunkSizeBytes
      || !CONTROL_DIGEST_PATTERN.test(chunk.sha256)
    ) {
      throw new AgentMigrationControlManifestError("MIGRATION_CONTROL_CHUNK_INVALID");
    }
    expectedOffset += chunk.sizeBytes;
  }
  if (expectedOffset !== control.bundle.totalBytes) {
    throw new AgentMigrationControlManifestError("MIGRATION_CONTROL_CHUNK_TOTAL_MISMATCH");
  }
  if (
    control.archive.format !== "tar+gzip"
    || control.archive.allowedEntryTypes.length !== 2
    || control.archive.allowedEntryTypes[0] !== "file"
    || control.archive.allowedEntryTypes[1] !== "symlink"
    || !Number.isSafeInteger(control.archive.entryCount)
    || control.archive.entryCount < 0
    || control.archive.entryCount > AGENT_MIGRATION_MAX_ARCHIVE_ENTRIES
    || !Number.isSafeInteger(control.archive.expandedBytes)
    || control.archive.expandedBytes < 0
    || !Number.isSafeInteger(control.archive.maxEntryBytes)
    || control.archive.maxEntryBytes < 0
    || control.archive.maxEntryBytes > control.archive.expandedBytes
  ) {
    throw new AgentMigrationControlManifestError("MIGRATION_CONTROL_ARCHIVE_LIMIT_INVALID");
  }
  const transferSummary = agentMigrationTransferSummarySchema.safeParse(control.transferSummary);
  if (
    !transferSummary.success
    || transferSummary.data.includedFileCount !== control.archive.entryCount
    || transferSummary.data.includedBytes !== control.archive.expandedBytes
  ) {
    throw new AgentMigrationControlManifestError("MIGRATION_CONTROL_TRANSFER_SUMMARY_INVALID");
  }
  if (
    control.commit.mode !== "atomic-rename"
    || control.commit.markerPath !== AGENT_MIGRATION_COMMIT_MARKER_PATH
    || control.commit.requireWholeBundleDigest !== true
    || control.commit.requireAllChunkDigests !== true
    || control.commit.existingWorkspace !== "idle-or-same-commit"
  ) {
    throw new AgentMigrationControlManifestError("MIGRATION_CONTROL_COMMIT_CONDITION_INVALID");
  }

  const payload = Buffer.from(canonicalJson(control), "utf8");
  if (payload.byteLength > AGENT_MIGRATION_MAX_CONTROL_MANIFEST_BYTES) {
    throw new AgentMigrationControlManifestTooLargeError(
      payload.byteLength,
      AGENT_MIGRATION_MAX_CONTROL_MANIFEST_BYTES,
      control.bundle.chunks.length,
    );
  }
  return { sha256: sha256Buffer(payload), bytes: payload.byteLength };
}

export async function verifyAndStoreAgentMigrationChunk(input: {
  control: AgentMigrationControlManifest;
  chunkIndex: number;
  chunk: Readable;
  chunksDirectory: string;
}): Promise<{ outcome: "stored" | "reused"; chunkPath: string }> {
  validateAgentMigrationControlManifest(input.control);
  const expected = input.control.bundle.chunks[input.chunkIndex];
  if (!expected || expected.index !== input.chunkIndex) {
    throw new Error("MIGRATION_CHUNK_INDEX_INVALID");
  }
  const chunksDirectory = path.resolve(input.chunksDirectory);
  await mkdir(chunksDirectory, { recursive: true });
  const chunkPath = path.join(chunksDirectory, `${expected.index}.chunk`);
  if (await pathExists(chunkPath)) {
    const existing = await hashFile(chunkPath);
    if (existing.sizeBytes === expected.sizeBytes && existing.sha256 === expected.sha256) {
      return { outcome: "reused", chunkPath };
    }
    throw new AgentMigrationChunkDigestMismatchError(expected.index);
  }

  const partialPath = path.join(
    chunksDirectory,
    `${expected.index}.partial-${process.pid}-${randomUUID()}`,
  );
  const hash = createHash("sha256");
  let bytes = 0;
  const digesting = new Transform({
    transform(chunk: Buffer, _encoding, callback) {
      bytes += chunk.byteLength;
      if (bytes > expected.sizeBytes) {
        callback(new AgentMigrationChunkDigestMismatchError(expected.index));
        return;
      }
      hash.update(chunk);
      callback(null, chunk);
    },
  });
  try {
    await pipeline(
      input.chunk,
      digesting,
      createWriteStream(partialPath, { flags: "wx", mode: 0o600 }),
    );
    if (bytes !== expected.sizeBytes || hash.digest("hex") !== expected.sha256) {
      throw new AgentMigrationChunkDigestMismatchError(expected.index);
    }
    await rename(partialPath, chunkPath);
    return { outcome: "stored", chunkPath };
  } catch (error) {
    // A digest mismatch keeps its partial as evidence of corrupt bytes. Any
    // other failure (connection dropped mid-body, stream error) deletes it: the
    // caller retries the chunk until the lease expires, and each attempt writes
    // its own partial, so keeping them would pile up on a flapping network.
    // Nothing reads partials; a successful migration deletes the directory.
    if (!(error instanceof AgentMigrationChunkDigestMismatchError)) {
      await unlink(partialPath).catch(() => undefined);
    }
    throw error;
  }
}

export async function missingAgentMigrationChunks(input: {
  control: AgentMigrationControlManifest;
  chunksDirectory: string;
}): Promise<number[]> {
  validateAgentMigrationControlManifest(input.control);
  const missing: number[] = [];
  for (const expected of input.control.bundle.chunks) {
    const chunkPath = path.join(path.resolve(input.chunksDirectory), `${expected.index}.chunk`);
    if (!await pathExists(chunkPath)) {
      missing.push(expected.index);
      continue;
    }
    const existing = await hashFile(chunkPath);
    if (existing.sizeBytes !== expected.sizeBytes || existing.sha256 !== expected.sha256) {
      throw new AgentMigrationChunkDigestMismatchError(expected.index);
    }
  }
  return missing;
}

export async function classifyAgentMigrationTargetResidue(input: {
  control: AgentMigrationControlManifest;
  controlSha256?: string;
  slockHome: string;
  finalWorkspacePath: string;
}): Promise<AgentMigrationTargetResidue> {
  const controlValidation = validateAgentMigrationControlManifest(input.control);
  const controlSha256 = input.controlSha256 ?? controlValidation.sha256;
  if (controlSha256 !== controlValidation.sha256) {
    throw new AgentMigrationControlManifestError("MIGRATION_CONTROL_DIGEST_MISMATCH");
  }
  const finalWorkspacePath = path.resolve(input.finalWorkspacePath);
  const generationRootPath = generationRoot(input.slockHome, input.control);
  if (await pathExists(finalWorkspacePath)) {
    const committed = await readCommitMarker(finalWorkspacePath);
    return committed
      ? { classification: "complete-old-copy", finalWorkspacePath, generationRootPath, committed }
      : { classification: "user-owned", finalWorkspacePath, generationRootPath };
  }
  if (await pathExists(generationRootPath)) {
    return { classification: "failed-residue", finalWorkspacePath, generationRootPath };
  }
  return { classification: "idle", finalWorkspacePath, generationRootPath };
}

export async function stageAndCommitAgentMigrationResumableBundle(
  input: StageAgentMigrationResumableBundleInput,
  dependencies: StageAgentMigrationResumableBundleDependencies = {},
): Promise<StageAgentMigrationResumableBundleResult> {
  const validated = validateAgentMigrationControlManifest(input.control);
  const controlSha256 = input.controlSha256 ?? validated.sha256;
  if (controlSha256 !== validated.sha256) {
    throw new AgentMigrationControlManifestError("MIGRATION_CONTROL_DIGEST_MISMATCH");
  }
  const residue = await classifyAgentMigrationTargetResidue({
    control: input.control,
    controlSha256,
    slockHome: input.slockHome,
    finalWorkspacePath: input.finalWorkspacePath,
  });
  if (residue.classification === "complete-old-copy" && residue.committed) {
    if (commitMarkerMatches(residue.committed, input.control, controlSha256)) {
      return {
        outcome: "already-committed",
        finalWorkspacePath: residue.finalWorkspacePath,
        marker: residue.committed,
        extractedEntries: input.control.archive.entryCount,
        extractedBytes: input.control.archive.expandedBytes,
      };
    }
    throw new AgentMigrationWorkspaceConflictError("MIGRATION_WORKSPACE_COMPLETE_OLD_COPY");
  }
  if (residue.classification === "user-owned") {
    throw new AgentMigrationWorkspaceConflictError("MIGRATION_WORKSPACE_ALREADY_EXISTS");
  }
  const traceStep: NonNullable<StageAgentMigrationResumableBundleDependencies["traceStep"]> =
    dependencies.traceStep ?? ((_step, work) => work());
  await traceStep("verify", async () => {
    const missing = await missingAgentMigrationChunks({
      control: input.control,
      chunksDirectory: input.chunksDirectory,
    });
    if (missing.length > 0) throw new Error(`MIGRATION_CHUNKS_MISSING:${missing.join(",")}`);
  });

  const { stagingWorkspacePath, extraction } = await traceStep("unpack", async () => {
    await mkdir(residue.generationRootPath, { recursive: true });
    const attemptRoot = await mkdtemp(path.join(residue.generationRootPath, "extracting-"));
    const stagingWorkspacePath = path.join(attemptRoot, "workspace");
    await mkdir(stagingWorkspacePath, { recursive: true });
    const extraction = await extractVerifiedArchive({
      control: input.control,
      chunksDirectory: input.chunksDirectory,
      stagingWorkspacePath,
    });
    return { stagingWorkspacePath, extraction };
  });
  return traceStep("commit", () => commitStagedWorkspace({
    control: input.control,
    controlSha256,
    now: input.now,
    stagingWorkspacePath,
    finalWorkspacePath: residue.finalWorkspacePath,
    extraction,
    renameWorkspace: dependencies.renameWorkspace ?? rename,
  }));
}

async function commitStagedWorkspace(input: {
  control: AgentMigrationControlManifest;
  controlSha256: string;
  now?: Date;
  stagingWorkspacePath: string;
  finalWorkspacePath: string;
  extraction: { entries: number; bytes: number };
  renameWorkspace: (sourcePath: string, targetPath: string) => Promise<void>;
}): Promise<StageAgentMigrationResumableBundleResult> {
  const { controlSha256, stagingWorkspacePath, finalWorkspacePath, extraction } = input;
  const marker: AgentMigrationCommitMarker = {
    schemaVersion: "agent-migration-commit/v1",
    ...input.control.identity,
    controlSha256,
    bundleSha256: input.control.bundle.sha256,
    committedAt: (input.now ?? currentDate()).toISOString(),
  };
  const markerPath = path.join(stagingWorkspacePath, ...AGENT_MIGRATION_COMMIT_MARKER_PATH.split("/"));
  await mkdir(path.dirname(markerPath), { recursive: true });
  await writeFile(markerPath, `${canonicalJson(marker)}\n`, { flag: "wx", mode: 0o600 });
  await mkdir(path.dirname(finalWorkspacePath), { recursive: true });
  try {
    await input.renameWorkspace(stagingWorkspacePath, finalWorkspacePath);
  } catch (error) {
    if (await pathExists(finalWorkspacePath)) {
      const existing = await readCommitMarker(finalWorkspacePath);
      if (existing && commitMarkerMatches(existing, input.control, controlSha256)) {
        return {
          outcome: "already-committed",
          finalWorkspacePath,
          marker: existing,
          extractedEntries: extraction.entries,
          extractedBytes: extraction.bytes,
        };
      }
      throw new AgentMigrationWorkspaceConflictError(
        existing ? "MIGRATION_WORKSPACE_COMPLETE_OLD_COPY" : "MIGRATION_WORKSPACE_ALREADY_EXISTS",
      );
    }
    throw error;
  }
  return {
    outcome: "committed",
    finalWorkspacePath,
    marker,
    extractedEntries: extraction.entries,
    extractedBytes: extraction.bytes,
  };
}

async function extractVerifiedArchive(input: {
  control: AgentMigrationControlManifest;
  chunksDirectory: string;
  stagingWorkspacePath: string;
}): Promise<{ entries: number; bytes: number }> {
  const chunksDirectory = path.resolve(input.chunksDirectory);
  let directoryModes: Buffer | null = null;
  const extracted = await readAgentMigrationBundle({
    control: input.control,
    chunks: readVerifiedAgentMigrationChunks(
      input.control,
      (chunk) => createReadStream(path.join(chunksDirectory, `${chunk.index}.chunk`)),
    ),
    onEntry: async (entry) => {
      if (entry.type === "file" && entry.relativePath === AGENT_MIGRATION_DIRECTORY_MODES_PATH) {
        // Kept out of the workspace; applied once every file is in place.
        if (entry.sizeBytes > DIRECTORY_MODES_MAX_BYTES) throw new Error("MIGRATION_DIRECTORY_MODES_INVALID");
        const parts: Buffer[] = [];
        for await (const part of entry.stream) parts.push(Buffer.from(part as Uint8Array));
        directoryModes = Buffer.concat(parts);
        return;
      }
      const targetPath = path.join(input.stagingWorkspacePath, ...entry.relativePath.split("/"));
      await mkdir(path.dirname(targetPath), { recursive: true });
      if (entry.type === "symlink") {
        await symlink(entry.linkTarget, targetPath);
        return;
      }
      await pipeline(entry.stream, createWriteStream(targetPath, { flags: "wx", mode: entry.mode }));
      await chmod(targetPath, entry.mode);
    },
  });
  if (directoryModes && process.platform !== "win32") {
    const directories = parseDirectoryModes(directoryModes, input.control.identity.migrationId);
    // Another migration's list (stale, carried by an older daemon): as if absent.
    if (directories) await restoreAgentMigrationDirectoryModes(input.stagingWorkspacePath, directories);
  }
  return extracted;
}

function parseDirectoryModes(bytes: Buffer, migrationId: string): AgentMigrationDirectoryMode[] | null {
  let parsed: Partial<AgentMigrationDirectoryModes>;
  try {
    parsed = JSON.parse(bytes.toString("utf8")) as Partial<AgentMigrationDirectoryModes>;
  } catch {
    throw new Error("MIGRATION_DIRECTORY_MODES_INVALID");
  }
  if (parsed?.schemaVersion !== DIRECTORY_MODES_SCHEMA_VERSION || !Array.isArray(parsed.directories)) {
    throw new Error("MIGRATION_DIRECTORY_MODES_INVALID");
  }
  if (parsed.migrationId !== migrationId) return null;
  return parsed.directories.map((directory) => {
    if (
      !directory
      || typeof directory.path !== "string"
      || !Number.isSafeInteger(directory.mode)
      || directory.mode < 0
      || directory.mode > 0o777
    ) {
      throw new Error("MIGRATION_DIRECTORY_MODES_INVALID");
    }
    let normalized: string;
    try {
      normalized = normalizeAgentMigrationArchiveRelativePath(directory.path);
    } catch {
      throw new Error("MIGRATION_DIRECTORY_MODES_INVALID");
    }
    if (normalized !== directory.path) throw new Error("MIGRATION_DIRECTORY_MODES_INVALID");
    return { path: normalized, mode: directory.mode };
  });
}

/**
 * Creates any listed directory the files did not (an empty one on the
 * source), then sets every listed directory's mode, deepest first, so a
 * restrictive parent never blocks a child. The owner bits are always rwx.
 * A path or ancestor that is not a real directory in the staging tree (a
 * symlink or file got there first) is left alone: nothing is created or
 * changed through a symlink.
 */
export async function restoreAgentMigrationDirectoryModes(
  workspacePath: string,
  directories: readonly AgentMigrationDirectoryMode[],
): Promise<void> {
  const realDirectories = new Map<string, boolean>([["", true]]);
  const ensureRealDirectory = async (relativePath: string): Promise<boolean> => {
    const known = realDirectories.get(relativePath);
    if (known !== undefined) return known;
    const slash = relativePath.lastIndexOf("/");
    let real = await ensureRealDirectory(slash === -1 ? "" : relativePath.slice(0, slash));
    if (real) {
      const absolutePath = path.join(workspacePath, ...relativePath.split("/"));
      const existing = await lstat(absolutePath).catch((error: NodeJS.ErrnoException) => {
        if (error.code === "ENOENT") return null;
        throw error;
      });
      if (existing) {
        real = existing.isDirectory();
      } else {
        await mkdir(absolutePath);
      }
    }
    realDirectories.set(relativePath, real);
    return real;
  };
  const toRestore: AgentMigrationDirectoryMode[] = [];
  for (const directory of directories) {
    if (isMigrationMetadataPath(directory.path)) continue;
    if (await ensureRealDirectory(directory.path)) toRestore.push(directory);
  }
  toRestore.sort((a, b) => pathDepth(b.path) - pathDepth(a.path));
  for (const directory of toRestore) {
    // The owner always keeps rwx: a 500/000 directory would otherwise block the
    // daemon's own later writes and the rm -rf of a rollback or backup prune.
    // Group/other bits (what keeps a 700 credentials directory private) are kept.
    await chmod(path.join(workspacePath, ...directory.path.split("/")), directory.mode | 0o700);
  }
}

function pathDepth(relativePath: string): number {
  let depth = 0;
  for (let index = relativePath.indexOf("/"); index !== -1; index = relativePath.indexOf("/", index + 1)) depth += 1;
  return depth;
}

function isMigrationMetadataPath(relativePath: string): boolean {
  return relativePath === MIGRATION_METADATA_DIRECTORY || relativePath.startsWith(`${MIGRATION_METADATA_DIRECTORY}/`);
}

/** Paths a source never packs from its workspace: the migration writes its own. */
function isReservedMigrationPath(relativePath: string): boolean {
  return relativePath === AGENT_MIGRATION_COMMIT_MARKER_PATH || relativePath === AGENT_MIGRATION_DIRECTORY_MODES_PATH;
}

function assertIdentityFields(input: {
  migrationId: string;
  migrationGeneration: string;
  leaseId: string;
  agentId: string;
  sourceMachineId: string;
  targetMachineId: string;
}): void {
  const fields = [
    input.migrationId,
    input.migrationGeneration,
    input.leaseId,
    input.agentId,
    input.sourceMachineId,
    input.targetMachineId,
  ];
  if (fields.some((value) => typeof value !== "string" || !value.trim() || value.length > 256)) {
    throw new AgentMigrationControlManifestError("MIGRATION_CONTROL_IDENTITY_INVALID");
  }
  if (input.sourceMachineId === input.targetMachineId) {
    throw new AgentMigrationControlManifestError("MIGRATION_CONTROL_MACHINE_BINDING_INVALID");
  }
}

function assertChunkSize(value: number): void {
  if (
    !Number.isSafeInteger(value)
    || value < AGENT_MIGRATION_MIN_CHUNK_BYTES
  ) {
    throw new AgentMigrationControlManifestError("MIGRATION_CONTROL_CHUNK_SIZE_INVALID");
  }
}

function assertPositiveSafeInteger(value: number, code: string): void {
  if (!Number.isSafeInteger(value) || value <= 0) throw new Error(code);
}

class AgentMigrationBundleTooLargeError extends Error {}

/** Uncompressed bytes of the files a migration would move, per top-level path. */
async function measureWorkspaceBytesByTopLevelPath(workspacePath: string): Promise<Map<string, number>> {
  return (await measureAgentMigrationWorkspace(workspacePath)).bytesByTopLevelPath;
}

interface AgentMigrationWorkspaceMeasure {
  /** Entries the bundle would carry (files, symlinks), as the packing walk counts them. */
  entries: number;
  /** Uncompressed bytes of the regular files among them. */
  bytes: number;
  bytesByTopLevelPath: Map<string, number>;
  countByTopLevelPath: Map<string, number>;
}

/**
 * The packing walk (same ignore and regenerable rules), listing and lstat
 * only: what the bundle would carry, by count and uncompressed size. Counted
 * as the packing counts: every listed entry toward the entry limit (as the
 * check after the first listing does), and bytes only for regular files (a
 * symlink is packed with size 0; a hard link is packed, and counted, once per
 * path). Unreadable directories are passed over by the same walk. An
 * unreadable file is found only when the packer opens it, so it is counted
 * here and skipped there: the estimate may be over by its size, which the
 * early check's margin absorbs unless it is huge; no file is opened here.
 */
async function measureAgentMigrationWorkspace(
  workspacePath: string,
  signal?: AbortSignal,
): Promise<AgentMigrationWorkspaceMeasure> {
  const workspace = path.resolve(workspacePath);
  const measure: AgentMigrationWorkspaceMeasure = {
    entries: 0,
    bytes: 0,
    bytesByTopLevelPath: new Map(),
    countByTopLevelPath: new Map(),
  };
  await listAgentMigrationWorkspace({
    workspacePath: workspace,
    measureIgnored: false,
    async onEntry(relativePath) {
      signal?.throwIfAborted();
      if (isReservedMigrationPath(relativePath)) return;
      const topLevelPath = agentMigrationTopLevelPath(relativePath);
      measure.entries += 1;
      measure.countByTopLevelPath.set(topLevelPath, (measure.countByTopLevelPath.get(topLevelPath) ?? 0) + 1);
      const entryStat = await lstat(path.join(workspace, relativePath)).catch(() => null);
      if (!entryStat?.isFile()) return;
      measure.bytes += entryStat.size;
      measure.bytesByTopLevelPath.set(topLevelPath, (measure.bytesByTopLevelPath.get(topLevelPath) ?? 0) + entryStat.size);
    },
  });
  return measure;
}

/**
 * How far over a cap the estimate must be before the move fails without
 * packing. The estimate is taken while the agent still runs, and it may delete
 * files before the pack; a workspace between the cap and the margin is packed
 * and meets the exact checks as before.
 */
export const AGENT_MIGRATION_EARLY_TOO_LARGE_MARGIN = 0.05;

/**
 * Fails a move that cannot fit, before the source agent is stopped: a cheap
 * walk (listing and lstat, nothing read) of what the bundle would carry, after
 * the ignore and regenerable exclusions. Only the caps that measure what the
 * walk sees are applied: the entry limit and the uncompressed cap
 * (`maxExpandedBytes`). The compressed cap (the lease's `maxBytes`) is never
 * applied here, since no compression ratio is safe to assume; a workspace that
 * might compress under it is packed as before. Throws the same errors, in the
 * same wire format, as the checks during and after packing, so every Server
 * and client reads them unchanged. Null when the walk itself failed: that is
 * left to the packing walk, which fails the same way it always did.
 */
export async function assertAgentMigrationWorkspaceMayFit(input: {
  workspacePath: string;
  /** Test seam; defaults to AGENT_MIGRATION_MAX_ARCHIVE_ENTRIES. */
  maxEntries?: number;
  /** Test seam; defaults to MAX_AGENT_MIGRATION_TRANSFER_BYTES. */
  maxExpandedBytes?: number;
  signal?: AbortSignal;
}): Promise<{ entries: number; bytes: number } | null> {
  const maxEntries = input.maxEntries ?? AGENT_MIGRATION_MAX_ARCHIVE_ENTRIES;
  assertPositiveSafeInteger(maxEntries, "MIGRATION_OBJECT_STORE_MAX_ENTRIES_INVALID");
  const maxExpandedBytes = input.maxExpandedBytes ?? MAX_AGENT_MIGRATION_TRANSFER_BYTES;
  assertPositiveSafeInteger(maxExpandedBytes, "MIGRATION_OBJECT_STORE_MAX_BYTES_INVALID");
  let measure: AgentMigrationWorkspaceMeasure;
  try {
    measure = await measureAgentMigrationWorkspace(input.workspacePath, input.signal);
  } catch {
    input.signal?.throwIfAborted();
    // Not a size answer (a missing workspace, an unreadable key path, EIO):
    // the move goes on as before, and packing meets it and fails as it did.
    return null;
  }
  const overMargin = (value: number, cap: number) => value > cap * (1 + AGENT_MIGRATION_EARLY_TOO_LARGE_MARGIN);
  if (overMargin(measure.entries, maxEntries)) {
    assertAgentMigrationObjectStoreEntryLimit([], maxEntries, {
      entryCount: measure.entries,
      countByTopLevelPath: measure.countByTopLevelPath,
    });
  }
  if (overMargin(measure.bytes, maxExpandedBytes)) {
    throw new Error(
      `MIGRATION_OBJECT_STORE_BUNDLE_TOO_LARGE:actualBytes=${measure.bytes}:maxBytes=${maxExpandedBytes}`
      + `:topEntries=${bundleTooLargeTopEntries(measure.bytesByTopLevelPath)}`,
    );
  }
  return { entries: measure.entries, bytes: measure.bytes };
}

/** Packing stops here, so `actualBytes` is where it stopped, not the full size. */
function createByteLimit(maxBytes: number): Transform {
  let bytes = 0;
  return new Transform({
    transform(chunk: Buffer, _encoding, callback) {
      bytes += chunk.byteLength;
      if (!Number.isSafeInteger(bytes) || bytes > maxBytes) {
        callback(new AgentMigrationBundleTooLargeError(`MIGRATION_OBJECT_STORE_BUNDLE_TOO_LARGE:actualBytes=${bytes}:maxBytes=${maxBytes}`));
        return;
      }
      callback(null, chunk);
    },
  });
}

function generationRoot(slockHome: string, control: AgentMigrationControlManifest): string {
  return path.join(
    path.resolve(slockHome),
    "migrations",
    migrationStatePathSegment(control.identity.migrationId),
    migrationStatePathSegment(control.identity.migrationGeneration),
  );
}

export function commitMarkerMatches(
  marker: AgentMigrationCommitMarker,
  control: AgentMigrationControlManifest,
  controlSha256: string,
): boolean {
  return marker.schemaVersion === "agent-migration-commit/v1"
    && marker.migrationId === control.identity.migrationId
    && marker.migrationGeneration === control.identity.migrationGeneration
    && marker.leaseId === control.identity.leaseId
    && marker.agentId === control.identity.agentId
    && marker.sourceMachineId === control.identity.sourceMachineId
    && marker.targetMachineId === control.identity.targetMachineId
    && marker.controlSha256 === controlSha256
    && marker.bundleSha256 === control.bundle.sha256;
}

export async function readCommitMarker(finalWorkspacePath: string): Promise<AgentMigrationCommitMarker | undefined> {
  const markerPath = path.join(
    finalWorkspacePath,
    ...AGENT_MIGRATION_COMMIT_MARKER_PATH.split("/"),
  );
  try {
    const parsed = JSON.parse(await readFile(markerPath, "utf8")) as Partial<AgentMigrationCommitMarker>;
    if (
      parsed.schemaVersion !== "agent-migration-commit/v1"
      || typeof parsed.migrationId !== "string"
      || typeof parsed.migrationGeneration !== "string"
      || typeof parsed.leaseId !== "string"
      || typeof parsed.agentId !== "string"
      || typeof parsed.sourceMachineId !== "string"
      || typeof parsed.targetMachineId !== "string"
      || typeof parsed.controlSha256 !== "string"
      || typeof parsed.bundleSha256 !== "string"
      || typeof parsed.committedAt !== "string"
    ) {
      return undefined;
    }
    return parsed as AgentMigrationCommitMarker;
  } catch {
    return undefined;
  }
}

function archiveMode(mode: number | undefined): number {
  return typeof mode === "number" ? mode & 0o777 : 0o600;
}

function archiveMtime(mtimeMs: number | undefined): Date {
  return typeof mtimeMs === "number" && Number.isFinite(mtimeMs) ? new Date(mtimeMs) : new Date(0);
}

function writeBufferedEntry(tarPack: Pack, header: Headers, buffer: Buffer): Promise<void> {
  return new Promise((resolve, reject) => {
    tarPack.entry(header, buffer, (error) => error ? reject(error) : resolve());
  });
}

async function hashFile(filePath: string): Promise<{ sha256: string; sizeBytes: number }> {
  const hash = createHash("sha256");
  let sizeBytes = 0;
  for await (const value of createReadStream(filePath)) {
    const chunk = Buffer.from(value);
    sizeBytes += chunk.byteLength;
    hash.update(chunk);
  }
  return { sha256: hash.digest("hex"), sizeBytes };
}

async function pathExists(filePath: string): Promise<boolean> {
  try {
    await access(filePath);
    return true;
  } catch {
    return false;
  }
}

function sha256Buffer(buffer: Buffer): string {
  return createHash("sha256").update(buffer).digest("hex");
}

function canonicalJson(value: unknown): string {
  return JSON.stringify(sortJsonValue(value));
}

function sortJsonValue(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(sortJsonValue);
  if (!value || typeof value !== "object") return value;
  return Object.keys(value as Record<string, unknown>)
    .sort()
    .reduce<Record<string, unknown>>((result, key) => {
      result[key] = sortJsonValue((value as Record<string, unknown>)[key]);
      return result;
    }, {});
}

/** Directory name for a migration id or generation; existing on-disk state paths depend on it. */
export function migrationStatePathSegment(value: string): string {
  return value.replace(/[^a-zA-Z0-9._-]/g, "_").slice(0, 128) || "migration";
}
