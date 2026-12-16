import { createHash, randomUUID } from "node:crypto";
import { createReadStream, createWriteStream, type BigIntStats, type Stats } from "node:fs";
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
  AGENT_MIGRATION_BUNDLE_AEAD_TAG_BYTES,
  AGENT_MIGRATION_BUNDLE_ENCRYPTION_CAPABILITY,
  AGENT_MIGRATION_TARGET_PRECOPY_CAPABILITY,
  AGENT_MIGRATION_ENCRYPTED_BUNDLE_CONTENT_TYPE,
  AGENT_MIGRATION_COMMIT_MARKER_PATH,
  AGENT_MIGRATION_CONTROL_SCHEMA_VERSION,
  AGENT_MIGRATION_DEFAULT_CHUNK_BYTES,
  AGENT_MIGRATION_MAX_ARCHIVE_ENTRIES,
  AGENT_MIGRATION_MAX_CHUNKS,
  AGENT_MIGRATION_MAX_CONTROL_MANIFEST_BYTES,
  AGENT_MIGRATION_MIN_CHUNK_BYTES,
  AGENT_MIGRATION_CAPABILITY,
  AGENT_MIGRATION_RESUMABLE_PROTOCOL,
  MAX_AGENT_MIGRATION_EXCLUDED_REGENERABLE_COUNT,
  MAX_AGENT_MIGRATION_INCLUDED_LARGEST,
  MAX_AGENT_MIGRATION_SKIPPED_UNREADABLE_PATHS,
  MAX_AGENT_MIGRATION_TRANSFER_BYTES,
  agentMigrationSkippedLinksSchema,
  agentMigrationTransferSummarySchema,
  currentDate,
  type AgentMigrationTransferSummary,
  type AgentMigrationControlChunk,
  type AgentMigrationControlManifest,
} from "@botiverse/raft-shared";
import {
  AgentMigrationChunkDigestMismatchError,
  AgentMigrationWholeBundleDigestMismatchError,
  normalizeAgentMigrationArchiveRelativePath,
  normalizeAgentMigrationSymlinkTarget,
  readAgentMigrationBundle,
  readDecryptedAgentMigrationChunks,
  readVerifiedAgentMigrationChunks,
  AgentMigrationBundleEncryptionInvalidError,
  parseAgentMigrationBundleEncryption,
  type AgentMigrationBundleOpener,
  type AgentMigrationBundleSealer,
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
  type AgentMigrationExcludedRegenerableEntry,
  type AgentMigrationExportProgress,
  type AgentMigrationIgnoredMeasurement,
  type AgentMigrationIgnoreLineNotApplied,
} from "./agentMigrationExport";
import {
  AgentMigrationIncludedPathTally,
  assertAgentMigrationObjectStoreEntryLimit,
  bundleTooLargeTopEntries,
  type AgentMigrationIncludedPathSize,
} from "./agentMigrationObjectStoreBundle";
import {
  AgentMigrationChangeComparer,
  AgentMigrationChangeListingWriter,
  AgentMigrationHashMeter,
  AgentMigrationMovedClassTally,
  AGENT_MIGRATION_PHASE0_PRESTOP_MAX_MS,
} from "./agentMigrationPhase0Measure";
import type { AgentMigrationPrecopyManifestWriter } from "./agentMigrationPrecopySource";
import {
  AGENT_MIGRATION_PRECOPY_DELTA_PATH,
  AGENT_MIGRATION_PRECOPY_FINAL_MANIFEST_PATH,
  type AgentMigrationPrecopyDeltaPlanner,
  type AgentMigrationPrecopyResendReason,
} from "./agentMigrationPrecopyDelta";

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
  /** Two-pass move: the pass-1 control the workspace was merged from (§C4 step 6). */
  precopyControlSha256?: string;
}

export interface StageAgentMigrationResumableBundleInput {
  control: AgentMigrationControlManifest;
  controlSha256?: string;
  slockHome: string;
  chunksDirectory: string;
  finalWorkspacePath: string;
  now?: Date;
  /**
   * Required exactly when `control.encryption` is present: opens the chunks
   * (openAgentMigrationBundleEncryption with this generation's target key).
   */
  bundleOpener?: AgentMigrationBundleOpener;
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
  /** Test seam: creates each extracted symlink (fs `symlink` by default). */
  createSymlink?: AgentMigrationCreateSymlink;
}

/** Creates one extracted symlink at `linkPath` (fs `symlink`; a test seam). */
export type AgentMigrationCreateSymlink = (linkTarget: string, linkPath: string) => Promise<void>;

/**
 * In the generation root, written once the workspace is extracted and before
 * it is committed: the symlinks this target could not create because Windows
 * refused them (EPERM: Developer Mode off and not run as administrator), so
 * they were left out. Read at arrival (`/arrived` `skippedLinks`), also after a
 * restart that finds the workspace already committed.
 */
export const AGENT_MIGRATION_SKIPPED_LINKS_FILE = "skipped-links.json";
const AGENT_MIGRATION_SKIPPED_LINKS_SCHEMA_VERSION = "agent-migration-skipped-links/v1";

/** The symlinks left out on this target: how many, and the first few workspace-relative paths in order. */
export interface AgentMigrationSkippedLinks {
  count: number;
  paths: string[];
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
  /**
   * Both ends accept SERVER_CAPABILITY_MIGRATION_INCLUDED_LARGEST_V1, so the
   * summary may name the largest paths that moved (`includedLargest`). Read
   * when the summary is built, like reportIgnoredBySource.
   */
  reportIncludedLargest?: () => boolean;
  /**
   * Phase 0 measuring (#wg-agent-migration:#32) is on for this move: hash
   * each moved file inline, compare against the size check's listing, count
   * the classes. Absent: none of it runs. What moves is the same either way.
   */
  phase0Measure?: AgentMigrationPhase0MeasureStart;
  /**
   * Both ends accept SERVER_CAPABILITY_MIGRATION_PHASE0_MEASURE_V1, so the
   * summary may carry `changeMeasure`, `classBytes` and `hashMeasure`. Read
   * when the summary is built, like reportIgnoredBySource.
   */
  reportPhase0Measure?: () => boolean;
  /** Tests only: a smaller bound than the summary's for sizing ignored files. */
  ignoredFileMeasureLimit?: number;
  /**
   * This run's chunk sealer (createAgentMigrationBundleSealer), when the
   * generation is encrypted: every chunk is sealed before it is hashed and
   * uploaded, the manifest carries its `encryption` block, and
   * `chunkSizeBytes` is the sealer's (ciphertext bound).
   */
  encryption?: AgentMigrationBundleSealer;
  /** Uploads one sealed chunk (retrying is up to the caller); a rejection fails the bundle. */
  uploadChunk(chunk: AgentMigrationControlChunk, bytes: Buffer): Promise<void>;
  /**
   * Pass 1 of a two-pass move (#wg-agent-migration:#32 §C3): every packed
   * file and symlink is recorded here, in walk order, from a nanosecond lstat
   * (`bigint`) taken before it is read, with whether it was resized while read.
   */
  precopyManifest?: AgentMigrationPrecopyManifestWriter;
  /**
   * Pass 2 of a two-pass move whose target staged pass 1 (#wg-agent-migration:#32
   * §00.6 (1), §C3, §C4): every walked file is hashed (post-stop, all of
   * them), only what the target's pass-1 copy lacks is packed, and the delta
   * metadata and final manifest close the bundle. The control names pass 1's
   * (`precopy.controlSha256`).
   */
  precopyDelta?: AgentMigrationPrecopyDeltaPlanner;
  /**
   * The summary's `precopy` (#wg-agent-migration:#32 §C9), when both ends
   * accept it; read when the summary is built, like reportIgnoredBySource.
   */
  precopySummary?: () => AgentMigrationTransferSummary["precopy"] | undefined;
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
  /** The largest paths that moved, whether or not the summary names them. */
  includedLargest: AgentMigrationIncludedPathSize[];
  /** The Phase 0 measures, whether or not the summary carries them; absent when not measured. */
  phase0Measure?: AgentMigrationPhase0Measures;
}

/** What the size check before the stop hands the packing for Phase 0 (assertAgentMigrationWorkspaceMayFit). */
export interface AgentMigrationPhase0MeasureStart {
  /** The size check's listing (AgentMigrationChangeListingWriter), or null when it was not written. */
  changeListing: { filePath: string; listedAtMs: number } | null;
  /**
   * The regenerable directories being sized since the size check (stopped at
   * AGENT_MIGRATION_PHASE0_PRESTOP_MAX_MS), or null (then sized beside packing).
   * Packing never waits for it: what is counted when packing ends is reported.
   */
  regenerable: { measurement: AgentMigrationIgnoredMeasurement; stop: AbortController } | null;
}

export type AgentMigrationPhase0Measures = Pick<AgentMigrationTransferSummary, "changeMeasure" | "classBytes" | "hashMeasure">;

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
  const sealer = input.encryption ?? null;
  const precopyManifest = input.precopyManifest ?? null;
  // The manifest's nanosecond lstat replaces the plain one the Phase 0 comparison reads.
  const precopyDelta = input.precopyDelta ?? null;
  if ((precopyManifest || precopyDelta) && input.phase0Measure) throw new Error("MIGRATION_PRECOPY_PHASE0_EXCLUSIVE");
  if (precopyManifest && precopyDelta) throw new Error("MIGRATION_PRECOPY_PASS_EXCLUSIVE");
  if (sealer && input.chunkSizeBytes !== undefined && input.chunkSizeBytes !== sealer.chunkSizeBytes) {
    throw new Error("MIGRATION_OBJECT_STORE_CHUNK_SIZE_INVALID");
  }
  const chunkSizeBytes = sealer?.chunkSizeBytes ?? input.chunkSizeBytes ?? AGENT_MIGRATION_DEFAULT_CHUNK_BYTES;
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
  const phase0 = input.phase0Measure ? await startPhase0Packing(input.phase0Measure, workspacePath, listing.excludedRegenerable) : null;

  const chunkWriter = new StreamedChunkWriter(
    sealer?.plaintextChunkBytes ?? chunkSizeBytes,
    input.uploadConcurrency ?? STREAMED_UPLOAD_CONCURRENCY,
    input.uploadChunk,
    sealer,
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
  const includedSizes = new AgentMigrationIncludedPathTally();
  // Files no permission lets us read (EACCES/EPERM): left behind, not a failed move.
  const unreadableFiles: string[] = [];
  let stopped = false;
  // Small files are read a few entries ahead of the tar writer; they are still
  // written in walk order, so the bundle bytes do not depend on read timing.
  const readAhead: Array<{ relativePath: string; prepared: Promise<PreparedWorkspaceEntry | null>; stat: PreparedEntryStat }> = [];
  /** One packed entry's totals (both passes). */
  const countPacked = (relativePath: string, sizeBytes: number, resized: boolean) => {
    totals.entries += 1;
    // The workspace grew between the two walks.
    if (totals.entries > maxEntries) {
      assertAgentMigrationObjectStoreEntryLimit([], maxEntries, {
        entryCount: totals.entries,
        countByTopLevelPath,
      });
    }
    totals.bytes += sizeBytes;
    totals.maxEntryBytes = Math.max(totals.maxEntryBytes, sizeBytes);
    includedSizes.add(relativePath, sizeBytes);
    if (resized) {
      resizedEntryCount += 1;
      if (resizedEntries.length < RESIZED_ENTRIES_REPORTED) resizedEntries.push(relativePath);
    }
    input.onProgress?.({ phase: "packing", files: totals.entries, bytes: totals.bytes });
  };
  /** A metadata entry the migration writes (never a largest moved path). */
  const countMetadata = (sizeBytes: number) => {
    totals.entries += 1;
    if (totals.entries > maxEntries) {
      assertAgentMigrationObjectStoreEntryLimit([], maxEntries, { entryCount: totals.entries, countByTopLevelPath });
    }
    totals.bytes += sizeBytes;
    totals.maxEntryBytes = Math.max(totals.maxEntryBytes, sizeBytes);
  };
  const unreadable = (relativePath: string) => {
    if (isKeyWorkspacePath(relativePath)) throw new AgentMigrationKeyPathUnreadableError(relativePath);
    unreadableFiles.push(relativePath);
  };
  /**
   * Pass 2 of a two-pass move: every entry goes into the final manifest with
   * the sha256 of its bytes now; only those agentMigrationPrecopyResendReason
   * or a changed sha256 says the target lacks are packed.
   */
  const writeDeltaNext = async (delta: AgentMigrationPrecopyDeltaPlanner, next: (typeof readAhead)[number]) => {
    const relativePath = next.relativePath;
    const pass1 = await delta.match(relativePath);
    const prepared = await next.prepared;
    const exact = next.stat.bigint;
    if (!prepared || prepared.kind === "unreadable" || !exact) {
      delta.gone(pass1);
      if (prepared?.kind === "unreadable") unreadable(relativePath);
      return;
    }
    if (relativePath === "MEMORY.md") totals.memoryMdPresent = true;
    if (isNotesPath(relativePath)) totals.notesPresent = true;
    if (prepared.header.type === "symlink") {
      const linkTarget = prepared.header.linkname ?? "";
      const reason = delta.resendReason(pass1, { stat: exact.stat, linkTarget });
      if (reason) {
        await writeBufferedEntry(tarPack, prepared.header, Buffer.alloc(0));
        countPacked(relativePath, 0, false);
      }
      await delta.addFinal({ path: relativePath, type: "l", linkTarget }, reason);
      return;
    }
    const mode = prepared.header.mode ?? 0o600;
    let reason: AgentMigrationPrecopyResendReason | null = delta.resendReason(pass1, { stat: exact.stat });
    const hashStartedAt = Date.now();
    if (prepared.kind === "buffered") {
      const sha256 = sha256Buffer(prepared.bytes);
      delta.hashed(prepared.bytes.byteLength, Date.now() - hashStartedAt);
      if (!reason && prepared.resized) reason = "resized";
      if (!reason && sha256 !== pass1?.sha256) reason = "content";
      if (reason) {
        await writeBufferedEntry(tarPack, prepared.header, prepared.bytes);
        countPacked(relativePath, prepared.bytes.byteLength, prepared.resized);
      }
      await delta.addFinal({ path: relativePath, type: "f", size: prepared.bytes.byteLength, sha256, mode }, reason);
      return;
    }
    let sha256: string | undefined;
    if (!reason) {
      // Unchanged by stat: read it once to hash it (no shortcut, Tenny 6b120ba0).
      const hashed = await hashFileExactly(prepared.sourcePath, prepared.sizeBytes);
      delta.hashed(prepared.sizeBytes, Date.now() - hashStartedAt);
      if (!hashed || hashed === "unreadable") {
        delta.gone(pass1);
        if (hashed === "unreadable") unreadable(relativePath);
        return;
      }
      if (hashed.resized) reason = "resized";
      else if (hashed.sha256 !== pass1?.sha256) reason = "content";
      else sha256 = hashed.sha256;
    }
    if (reason) {
      const packStartedAt = Date.now();
      const packed = await writePreparedWorkspaceEntry(tarPack, prepared, undefined, true);
      if (!packed || packed === "unreadable") {
        delta.gone(pass1);
        if (packed === "unreadable") unreadable(relativePath);
        return;
      }
      delta.hashed(packed.sizeBytes, Date.now() - packStartedAt);
      countPacked(relativePath, packed.sizeBytes, packed.resized);
      sha256 = packed.sha256!;
    }
    await delta.addFinal({ path: relativePath, type: "f", size: prepared.sizeBytes, sha256: sha256!, mode }, reason);
  };
  const writeNext = async () => {
    const next = readAhead.shift()!;
    if (precopyDelta) {
      await writeDeltaNext(precopyDelta, next);
      return;
    }
    const prepared = await next.prepared;
    const relativePath = next.relativePath;
    if (!prepared) {
      await phase0?.changes?.observe(relativePath, next.stat.value ?? null, false);
      return;
    }
    const packed = await writePreparedWorkspaceEntry(tarPack, prepared, phase0?.hashes, precopyManifest !== null);
    await phase0?.changes?.observe(relativePath, next.stat.value ?? null, packed !== "unreadable" && packed !== null);
    if (packed === "unreadable") {
      unreadable(relativePath);
      return;
    }
    if (!packed) return;
    countPacked(relativePath, packed.sizeBytes, packed.resized);
    if (precopyManifest && next.stat.bigint) {
      await precopyManifest.add({
        path: relativePath,
        type: next.stat.bigint.stat.isSymbolicLink() ? "l" : "f",
        stat: next.stat.bigint.stat,
        ...(next.stat.bigint.linkTarget !== undefined ? { linkTarget: next.stat.bigint.linkTarget } : {}),
        resized: packed.resized,
        readAtMs: next.stat.bigint.atMs,
        ...(packed.sha256 ? { sha256: packed.sha256 } : {}),
      });
    }
    phase0?.classes.add(relativePath, packed.sizeBytes);
    if (relativePath === "MEMORY.md") totals.memoryMdPresent = true;
    if (isNotesPath(relativePath)) totals.notesPresent = true;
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
        const stat: PreparedEntryStat = {};
        const prepared = prepareWorkspaceEntry(workspacePath, relativePath, stat, precopyManifest !== null || precopyDelta !== null);
        // Awaited later, in order; this only keeps an early failure from going unhandled.
        prepared.catch(() => undefined);
        readAhead.push({ relativePath, prepared, stat });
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
      countMetadata(bytes.byteLength);
      await writeBufferedEntry(tarPack, {
        name: `${ARCHIVE_WORKSPACE_PREFIX}${AGENT_MIGRATION_DIRECTORY_MODES_PATH}`,
        type: "file",
        size: bytes.byteLength,
        mode: 0o600,
        mtime: archiveMtime(undefined),
      }, bytes);
    }
    if (precopyDelta) {
      // §C4: the delta (deletions, the final manifest's counts and digest),
      // then the final manifest itself, last.
      const metadata = await precopyDelta.finish();
      const deltaBytes = Buffer.from(JSON.stringify(metadata), "utf8");
      await writeBufferedEntry(tarPack, {
        name: `${ARCHIVE_WORKSPACE_PREFIX}${AGENT_MIGRATION_PRECOPY_DELTA_PATH}`,
        type: "file",
        size: deltaBytes.byteLength,
        mode: 0o600,
        mtime: archiveMtime(undefined),
      }, deltaBytes);
      countMetadata(deltaBytes.byteLength);
      const finalHandle = await open(precopyDelta.finalManifestPath, "r");
      try {
        const finalBytes = (await finalHandle.stat()).size;
        await pipeFileExactly(finalHandle, finalBytes, tarPack.entry({
          name: `${ARCHIVE_WORKSPACE_PREFIX}${AGENT_MIGRATION_PRECOPY_FINAL_MANIFEST_PATH}`,
          type: "file",
          size: finalBytes,
          mode: 0o600,
          mtime: archiveMtime(undefined),
        }));
        countMetadata(finalBytes);
      } finally {
        await finalHandle.close();
      }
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
    await phase0?.abandon();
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
    await phase0?.abandon();
    const tooLarge = `MIGRATION_OBJECT_STORE_BUNDLE_TOO_LARGE:actualBytes=${totals.bytes}:maxBytes=${maxExpandedBytes}`;
    const bytesByTopLevelPath = await measureWorkspaceBytesByTopLevelPath(workspacePath).catch(() => null);
    throw new Error(bytesByTopLevelPath ? `${tooLarge}:topEntries=${bundleTooLargeTopEntries(bytesByTopLevelPath)}` : tooLarge);
  }

  const ignored = await finishMeasuringIgnored(measuringIgnored, stopMeasuringIgnored, IGNORED_MEASURE_GRACE_MS);
  const phase0Measures = phase0 ? await phase0.finish() : null;
  const phase0Summary = phase0Measures
    ? {
      ...phase0Measures,
      classBytes: phase0Measures.classBytes({
        includedFileCount: totals.entries,
        includedBytes: totals.bytes,
        ignored: ignored.entries.reduce(
          (sum, entry) => ({ fileCount: sum.fileCount + entry.fileCount, bytes: sum.bytes + entry.sizeBytes, complete: sum.complete }),
          { fileCount: 0, bytes: 0, complete: ignored.complete },
        ),
      }),
    }
    : null;
  const phase0Reported: AgentMigrationPhase0Measures | null = phase0Summary
    ? {
      ...(phase0Summary.changeMeasure ? { changeMeasure: phase0Summary.changeMeasure } : {}),
      classBytes: phase0Summary.classBytes,
      hashMeasure: phase0Summary.hashMeasure,
    }
    : null;
  // Directories the packing walk had no permission to list, and files it could not open.
  const unreadablePaths = [
    ...packedListing.unreachable
      .filter((entry) => entry.detail === "EACCES" || entry.detail === "EPERM")
      .map((entry) => `${entry.path}/`),
    ...unreadableFiles,
  ].sort((a, b) => a.localeCompare(b));
  const includedLargest = includedSizes.largest(MAX_AGENT_MIGRATION_INCLUDED_LARGEST);
  const precopy = input.precopySummary?.();
  const control = buildControlManifest(input, {
    bundle: {
      totalBytes: chunkWriter.totalBytes,
      sha256: chunkWriter.bundleSha256(),
      chunkSizeBytes,
      chunks: chunkWriter.chunks,
    },
    ...(sealer ? { encryption: sealer.encryption } : {}),
    ...(precopyDelta ? { precopy: { controlSha256: precopyDelta.pass1ControlSha256 } } : {}),
    archive: { entryCount: totals.entries, expandedBytes: totals.bytes, maxEntryBytes: totals.maxEntryBytes },
    transferSummary: summarizeWithPhase0Measure(phase0Reported && input.reportPhase0Measure?.() === true ? phase0Reported : null, (phase0Measure) => summarizeAgentMigrationTransfer({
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
      ...(input.reportIncludedLargest?.() === true ? { includedLargest } : {}),
      ...(phase0Measure ? { phase0Measure } : {}),
      ...(precopy ? { precopy } : {}),
    })),
  });
  const { sha256: controlSha256, bytes: controlBytes } = validateAgentMigrationControlManifest(control);
  return {
    control,
    controlSha256,
    controlBytes,
    resizedEntries,
    resizedEntryCount,
    ignoreLinesNotApplied: listing.ignoreLinesNotApplied,
    includedLargest,
    ...(phase0Reported ? { phase0Measure: phase0Reported } : {}),
  };
}

/**
 * Two-pass move, a retransmit round (§00.6 (1), PLAN-twopass PR 5): a bundle
 * of exactly these workspace paths (from the final manifest, in its order),
 * read now, sealed like pass 2 when `encryption` is set. A path that is gone
 * or not a file or symlink any more is left out (the target still finds it
 * mismatched and the move fails before the flip), and so is one under a
 * parent that is no longer a real directory inside the workspace (a symlink
 * swapped in after the stop): its bytes would come from outside the
 * workspace (Archer, #17756 2). No walk, no ignore rules: the final manifest
 * already applied them.
 */
export async function streamAgentMigrationPathListBundle(input: {
  agentId: string;
  migrationId: string;
  migrationGeneration: string;
  leaseId: string;
  sourceMachineId: string;
  targetMachineId: string;
  workspacePath: string;
  paths: readonly string[];
  maxBytes: number;
  chunkSizeBytes?: number;
  encryption?: AgentMigrationBundleSealer;
  signal?: AbortSignal;
  uploadChunk(chunk: AgentMigrationControlChunk, bytes: Buffer): Promise<void>;
}): Promise<{ control: AgentMigrationControlManifest; controlSha256: string; controlBytes: number; packedCount: number; unsafeParentCount: number }> {
  assertPositiveSafeInteger(input.maxBytes, "MIGRATION_OBJECT_STORE_MAX_BYTES_INVALID");
  const sealer = input.encryption ?? null;
  const chunkSizeBytes = sealer?.chunkSizeBytes ?? input.chunkSizeBytes ?? AGENT_MIGRATION_DEFAULT_CHUNK_BYTES;
  assertChunkSize(chunkSizeBytes);
  assertIdentityFields(input);
  const workspacePath = path.resolve(input.workspacePath);
  const chunkWriter = new StreamedChunkWriter(sealer?.plaintextChunkBytes ?? chunkSizeBytes, STREAMED_UPLOAD_CONCURRENCY, input.uploadChunk, sealer);
  const tarPack = pack();
  const archiveWrite = pipeline(tarPack, createGzip({ level: 6 }), createByteLimit(input.maxBytes), chunkWriter);
  const totals = { entries: 0, bytes: 0, maxEntryBytes: 0, memoryMdPresent: false, notesPresent: false };
  let unsafeParentCount = 0;
  const packing = (async () => {
    for (const relativePath of input.paths) {
      input.signal?.throwIfAborted();
      if (isReservedMigrationPath(relativePath)) continue;
      if (!await parentsAreRealDirectories(workspacePath, relativePath)) {
        unsafeParentCount += 1;
        continue;
      }
      const prepared = await prepareWorkspaceEntry(workspacePath, relativePath);
      if (!prepared) continue;
      const packed = await writePreparedWorkspaceEntry(tarPack, prepared);
      if (!packed || packed === "unreadable") continue;
      totals.entries += 1;
      totals.bytes += packed.sizeBytes;
      totals.maxEntryBytes = Math.max(totals.maxEntryBytes, packed.sizeBytes);
      if (relativePath === "MEMORY.md") totals.memoryMdPresent = true;
      if (isNotesPath(relativePath)) totals.notesPresent = true;
    }
    tarPack.finalize();
  })();
  packing.catch((error: unknown) => {
    tarPack.destroy(error instanceof Error ? error : new Error(String(error)));
  });
  await Promise.all([archiveWrite, packing]);
  const control = buildControlManifest(input, {
    bundle: { totalBytes: chunkWriter.totalBytes, sha256: chunkWriter.bundleSha256(), chunkSizeBytes, chunks: chunkWriter.chunks },
    ...(sealer ? { encryption: sealer.encryption } : {}),
    archive: { entryCount: totals.entries, expandedBytes: totals.bytes, maxEntryBytes: totals.maxEntryBytes },
    transferSummary: summarizeAgentMigrationTransfer({
      includedFileCount: totals.entries,
      includedBytes: totals.bytes,
      memoryMdPresent: totals.memoryMdPresent,
      notesPresent: totals.notesPresent,
      excludedRegenerable: [],
      excludedIgnored: [],
    }),
  });
  const { sha256: controlSha256, bytes: controlBytes } = validateAgentMigrationControlManifest(control);
  return { control, controlSha256, controlBytes, packedCount: totals.entries, unsafeParentCount };
}

/**
 * Whether every parent of `relativePath` under `workspacePath` is a real
 * directory (lstat, never followed), as the walk only ever descends into
 * those. An unsafe path is false, not thrown.
 */
async function parentsAreRealDirectories(workspacePath: string, relativePath: string): Promise<boolean> {
  let segments: string[];
  try {
    segments = normalizeAgentMigrationArchiveRelativePath(relativePath).split("/");
  } catch {
    return false;
  }
  let current = workspacePath;
  for (let index = 0; index < segments.length - 1; index += 1) {
    current = path.join(current, segments[index]!);
    const info = await lstat(current).catch(() => null);
    if (!info?.isDirectory()) return false;
  }
  return true;
}

/**
 * The summary with the Phase 0 measures, or without them should they not
 * validate: a measure never fails the move.
 */
function summarizeWithPhase0Measure(
  phase0Measure: AgentMigrationPhase0Measures | null,
  summarize: (phase0Measure: AgentMigrationPhase0Measures | null) => AgentMigrationTransferSummary,
): AgentMigrationTransferSummary {
  if (!phase0Measure) return summarize(null);
  try {
    return summarize(phase0Measure);
  } catch {
    return summarize(null);
  }
}

/** Phase 0 state for one packing run (startPhase0Packing). */
interface Phase0Packing {
  /** Null when there is no listing to compare against: no change measure. */
  changes: AgentMigrationChangeComparer | null;
  hashes: AgentMigrationHashMeter;
  classes: AgentMigrationMovedClassTally;
  /** Packing failed: stop sizing, close the listing. */
  abandon(): Promise<void>;
  /** After packing: the measures, the regenerable sizing given the grace. */
  finish(): Promise<{
    changeMeasure: AgentMigrationTransferSummary["changeMeasure"] | null;
    hashMeasure: NonNullable<AgentMigrationTransferSummary["hashMeasure"]>;
    classBytes(input: {
      includedFileCount: number;
      includedBytes: number;
      ignored: { fileCount: number; bytes: number; complete: boolean };
    }): NonNullable<AgentMigrationTransferSummary["classBytes"]>;
  }>;
}

async function startPhase0Packing(
  start: AgentMigrationPhase0MeasureStart,
  workspacePath: string,
  excludedRegenerable: readonly { path: string }[],
): Promise<Phase0Packing> {
  const changes = start.changeListing
    ? await AgentMigrationChangeComparer.open({ ...start.changeListing, packStartedAtMs: Date.now() })
    : null;
  // Sized since the size check, before the stop; else from this listing, beside packing.
  const regenerable = start.regenerable ?? (() => {
    const stop = new AbortController();
    return { stop, measurement: startMeasuringAgentMigrationRegenerableEntries(workspacePath, excludedRegenerable, stop.signal) };
  })();
  const hashes = new AgentMigrationHashMeter();
  const classes = new AgentMigrationMovedClassTally();
  return {
    changes,
    hashes,
    classes,
    async abandon() {
      regenerable.stop.abort();
      await changes?.close();
    },
    async finish() {
      // No wait for the regenerable sizing: what is counted when packing ends
      // is taken (`partial` if not done), so it never adds to the downtime.
      regenerable.stop.abort();
      const sized = regenerable.measurement.snapshot();
      // Called as packing ends (after the ignored sizing's grace, unchanged);
      // its own duration is reported as `changeMeasure.finishMs`.
      const changeMeasure = changes ? await changes.finish() : null;
      const regenerableTotals = sized.entries.reduce(
        (sum, entry) => ({ fileCount: sum.fileCount + entry.fileCount, bytes: sum.bytes + entry.sizeBytes, complete: sum.complete }),
        { fileCount: 0, bytes: 0, complete: sized.complete },
      );
      return {
        changeMeasure,
        hashMeasure: hashes.summarize(),
        classBytes: (input) => classes.summarize({ ...input, regenerable: regenerableTotals }),
      };
    },
  };
}

/**
 * Sizes the regenerable directories a listing passed over (lstat only, as
 * the ignored paths are sized), for `classBytes.regenerable`. Nothing under
 * them is read or moved.
 */
export function startMeasuringAgentMigrationRegenerableEntries(
  workspacePath: string,
  excludedRegenerable: readonly { path: string }[],
  signal: AbortSignal,
): AgentMigrationIgnoredMeasurement {
  return startMeasuringAgentMigrationIgnoredEntries({
    workspacePath,
    excludedIgnored: excludedRegenerable.map((entry) => ({ path: entry.path, reason: "raftmigrateignore", fileCount: 0, sizeBytes: 0 })),
    signal,
  });
}

/** Filled by prepareWorkspaceEntry with the entry's lstat, for the Phase 0 comparison in walk order. */
interface PreparedEntryStat {
  value?: Stats;
  /** Asked for with `bigint`: the nanosecond lstat (pass-1 manifest), the link target, when it was taken. */
  bigint?: { stat: BigIntStats; linkTarget?: string; atMs: number };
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
  statOut?: PreparedEntryStat,
  bigint = false,
): Promise<PreparedWorkspaceEntry | null> {
  const archiveRelativePath = normalizeAgentMigrationArchiveRelativePath(relativePath);
  const name = `${ARCHIVE_WORKSPACE_PREFIX}${archiveRelativePath}`;
  const sourcePath = path.join(workspacePath, ...archiveRelativePath.split("/"));
  let entryStat: { mode: number; mtimeMs: number; size: number; isSymbolicLink(): boolean; isFile(): boolean };
  try {
    if (bigint) {
      const atMs = Date.now();
      const exact = await lstat(sourcePath, { bigint: true });
      if (statOut) statOut.bigint = { stat: exact, atMs };
      entryStat = {
        mode: Number(exact.mode),
        mtimeMs: Number(exact.mtimeMs),
        size: Number(exact.size),
        isSymbolicLink: () => exact.isSymbolicLink(),
        isFile: () => exact.isFile(),
      };
    } else {
      const plain = await lstat(sourcePath);
      if (statOut) statOut.value = plain;
      entryStat = plain;
    }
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
    if (statOut?.bigint) statOut.bigint.linkTarget = linkname;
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
  hashes?: AgentMigrationHashMeter,
  /** Two-pass move: return the sha256 of a file's packed bytes (`sha256`). */
  contentHash = false,
): Promise<{ sizeBytes: number; resized: boolean; sha256?: string } | "unreadable" | null> {
  if (prepared.kind === "unreadable") return "unreadable";
  if (prepared.kind === "buffered") {
    // Phase 0: the bytes packed, hashed from the same buffer (no second read).
    if (hashes && prepared.header.type === "file") hashes.hashBuffer(prepared.bytes);
    await writeBufferedEntry(tarPack, prepared.header, prepared.bytes);
    return {
      sizeBytes: prepared.bytes.byteLength,
      resized: prepared.resized,
      ...(contentHash && prepared.header.type === "file" ? { sha256: sha256Buffer(prepared.bytes) } : {}),
    };
  }
  // Open before the tar entry exists, so a file that vanished is skipped like a small one.
  const handle = await openIfPresent(prepared.sourcePath);
  if (!handle || handle === "unreadable") return handle;
  try {
    const fileHash = hashes?.start();
    const packedHash = contentHash ? createHash("sha256") : null;
    const { readBytes, sizeAfterRead } = await pipeFileExactly(
      handle,
      prepared.sizeBytes,
      tarPack.entry(prepared.header),
      fileHash || packedHash
        ? (chunk) => {
          fileHash?.update(chunk);
          packedHash?.update(chunk);
        }
        : undefined,
    );
    fileHash?.end();
    return {
      sizeBytes: prepared.sizeBytes,
      resized: readBytes !== prepared.sizeBytes || sizeAfterRead !== prepared.sizeBytes,
      ...(packedHash ? { sha256: packedHash.digest("hex") } : {}),
    };
  } finally {
    await handle.close();
  }
}

/**
 * Two-pass move, pass 2: the sha256 a file would pack to now, without packing
 * it (exactly `sizeBytes`, zero-padded or cut as pipeFileExactly packs it).
 * Null when it vanished, "unreadable" when no permission lets us open it.
 */
async function hashFileExactly(sourcePath: string, sizeBytes: number): Promise<{ sha256: string; resized: boolean } | "unreadable" | null> {
  const handle = await openIfPresent(sourcePath);
  if (!handle || handle === "unreadable") return handle;
  try {
    const hash = createHash("sha256");
    let readBytes = 0;
    if (sizeBytes > 0) {
      for await (const value of handle.createReadStream({ start: 0, end: sizeBytes - 1, autoClose: false })) {
        const chunk = value as Buffer;
        readBytes += chunk.byteLength;
        hash.update(chunk);
      }
    }
    for (let missing = sizeBytes - readBytes; missing > 0;) {
      const padding = Math.min(missing, 64 * 1024);
      hash.update(Buffer.alloc(padding));
      missing -= padding;
    }
    const sizeAfterRead = (await handle.stat()).size;
    return { sha256: hash.digest("hex"), resized: readBytes !== sizeBytes || sizeAfterRead !== sizeBytes };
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
  /** Sees every chunk written, padding included, in order (Phase 0 hashing). */
  onChunk?: (chunk: Buffer) => void,
): Promise<{ readBytes: number; sizeAfterRead: number }> {
  let readBytes = 0;
  const exactBytes = async function* (): AsyncGenerator<Buffer> {
    if (sizeBytes > 0) {
      for await (const value of handle.createReadStream({ start: 0, end: sizeBytes - 1, autoClose: false })) {
        const chunk = value as Buffer;
        readBytes += chunk.byteLength;
        onChunk?.(chunk);
        yield chunk;
      }
    }
    for (let missing = sizeBytes - readBytes; missing > 0;) {
      const padding = Math.min(missing, 64 * 1024);
      const zeros = Buffer.alloc(padding);
      onChunk?.(zeros);
      yield zeros;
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
 *
 * With a sealer each chunk is encrypted first, and what is hashed, counted and
 * uploaded is the ciphertext. A full chunk is then held back until more output
 * arrives (not the last: sealed final=0) or the stream ends (the last: final=1),
 * so the last chunk is always marked even when the bundle is an exact multiple
 * of the chunk size. Costs one more chunk of memory.
 */
export class StreamedChunkWriter extends Writable {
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
    private readonly sealer: AgentMigrationBundleSealer | null = null,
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
    let rest = data;
    while (rest.byteLength > 0) {
      // A held-back full chunk is not the last: more output came.
      if (this.pendingBytes === this.chunkSizeBytes) await this.seal(false);
      const piece = rest.subarray(0, this.chunkSizeBytes - this.pendingBytes);
      this.pending.push(piece);
      this.pendingBytes += piece.byteLength;
      rest = rest.subarray(piece.byteLength);
      if (!this.sealer && this.pendingBytes === this.chunkSizeBytes) await this.seal(false);
    }
  }

  private async finish(): Promise<void> {
    if (this.pendingBytes > 0) await this.seal(true);
    if (this.chunks.length === 0) throw new Error("MIGRATION_OBJECT_STORE_BUNDLE_EMPTY");
    await Promise.all(this.inFlight);
    this.throwIfFailed();
  }

  private async seal(final: boolean): Promise<void> {
    const plaintext = Buffer.concat(this.pending, this.pendingBytes);
    this.pending = [];
    this.pendingBytes = 0;
    let bytes: Buffer = plaintext;
    if (this.sealer) {
      if (this.chunks.length >= AGENT_MIGRATION_MAX_CHUNKS) throw new Error("MIGRATION_CONTROL_CHUNK_COUNT_LIMIT_EXCEEDED");
      bytes = this.sealer.sealChunk(this.chunks.length, plaintext, final);
      plaintext.fill(0);
    }
    // In order, sealed bytes: the bundle digest describes what is stored.
    this.wholeHash.update(bytes);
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
    encryption?: AgentMigrationControlManifest["encryption"];
    precopy?: AgentMigrationControlManifest["precopy"];
    archive: { entryCount: number; expandedBytes: number; maxEntryBytes: number };
    transferSummary: AgentMigrationControlManifest["transferSummary"];
  },
): AgentMigrationControlManifest {
  const encryption = input.encryption;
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
    capability: { required: agentMigrationControlRequiredCapabilities({ encrypted: encryption !== undefined, precopy: input.precopy !== undefined }) },
    bundle: {
      contentType: encryption ? AGENT_MIGRATION_ENCRYPTED_BUNDLE_CONTENT_TYPE : AGENT_MIGRATION_BUNDLE_CONTENT_TYPE,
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
    ...(encryption ? { encryption } : {}),
    ...(input.precopy ? { precopy: input.precopy } : {}),
  };
}

/**
 * A control's `capability.required`, in this order: migration/v3; the
 * encryption capability when sealed; target-precopy when it is a two-pass
 * delta (`precopy`). Every released daemon refuses a list it does not know
 * (length and contents) before extracting, so a target downgraded after it
 * staged pass 1 refuses a delta instead of placing it as the whole workspace
 * (Tenny, #17756).
 */
export function agentMigrationControlRequiredCapabilities(input: { encrypted: boolean; precopy: boolean }): AgentMigrationControlManifest["capability"]["required"] {
  return [
    AGENT_MIGRATION_CAPABILITY,
    ...(input.encrypted ? [AGENT_MIGRATION_BUNDLE_ENCRYPTION_CAPABILITY] : []),
    ...(input.precopy ? [AGENT_MIGRATION_TARGET_PRECOPY_CAPABILITY] : []),
  ] as unknown as AgentMigrationControlManifest["capability"]["required"];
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
  // Exactly agentMigrationControlRequiredCapabilities: migration/v3, then the
  // encryption capability with an `encryption` block, then target-precopy with
  // a `precopy` block. An older daemon accepts fewer, so it refuses here.
  const encrypted = control.encryption !== undefined;
  const required = control.capability.required as readonly unknown[];
  const expected = agentMigrationControlRequiredCapabilities({ encrypted, precopy: control.precopy !== undefined });
  if (required.length !== expected.length || expected.some((capability: string, index: number) => required[index] !== capability)) {
    throw new AgentMigrationControlManifestError("MIGRATION_CONTROL_CAPABILITY_UNSUPPORTED");
  }
  if (encrypted) {
    try {
      parseAgentMigrationBundleEncryption(control.encryption);
    } catch (error) {
      if (error instanceof AgentMigrationBundleEncryptionInvalidError) throw new AgentMigrationControlManifestError(error.message);
      throw error;
    }
    // The sealed chunk bound is fixed: 8 MiB of ciphertext, 8 MiB - 16 of plaintext.
    if (control.bundle.chunkSizeBytes !== AGENT_MIGRATION_DEFAULT_CHUNK_BYTES) {
      throw new AgentMigrationControlManifestError("MIGRATION_CONTROL_CHUNK_SIZE_INVALID");
    }
  }
  assertPositiveSafeInteger(control.bundle.totalBytes, "MIGRATION_CONTROL_TOTAL_BYTES_INVALID");
  assertChunkSize(control.bundle.chunkSizeBytes);
  if (
    control.bundle.contentType !== (encrypted ? AGENT_MIGRATION_ENCRYPTED_BUNDLE_CONTENT_TYPE : AGENT_MIGRATION_BUNDLE_CONTENT_TYPE)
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
      || chunk.sizeBytes <= (encrypted ? AGENT_MIGRATION_BUNDLE_AEAD_TAG_BYTES : 0)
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
  if (input.control.encryption !== undefined && !input.bundleOpener) {
    throw new Error("MIGRATION_BUNDLE_DECRYPT_REQUIRED");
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
      bundleOpener: input.bundleOpener,
      ...(dependencies.createSymlink ? { createSymlink: dependencies.createSymlink } : {}),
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
    skippedLinks: { generationRootPath: residue.generationRootPath, paths: extraction.skippedLinks },
    renameWorkspace: dependencies.renameWorkspace ?? rename,
  }));
}

/**
 * Two-pass move (§C4 step 6): the merged and checked precopy staging is
 * committed as a single pass's staging is (marker, one rename), the marker
 * naming the pass-1 control too. The caller checked the residue first.
 */
export async function commitAgentMigrationStagedWorkspace(input: {
  control: AgentMigrationControlManifest;
  controlSha256: string;
  now?: Date;
  stagingWorkspacePath: string;
  finalWorkspacePath: string;
  extraction: { entries: number; bytes: number };
  precopyControlSha256: string;
  /** The links the merged staging left out (Windows EPERM), recorded in `generationRootPath` before the commit. */
  skippedLinks: SkippedLinksRecord;
  renameWorkspace?: (sourcePath: string, targetPath: string) => Promise<void>;
}): Promise<StageAgentMigrationResumableBundleResult> {
  return await commitStagedWorkspace({ ...input, renameWorkspace: input.renameWorkspace ?? rename });
}

/** Where and which links a placement left out, for writeAgentMigrationSkippedLinks. */
interface SkippedLinksRecord {
  generationRootPath: string;
  paths: readonly string[];
}

async function commitStagedWorkspace(input: {
  control: AgentMigrationControlManifest;
  controlSha256: string;
  now?: Date;
  stagingWorkspacePath: string;
  finalWorkspacePath: string;
  extraction: { entries: number; bytes: number };
  precopyControlSha256?: string;
  skippedLinks: SkippedLinksRecord;
  renameWorkspace: (sourcePath: string, targetPath: string) => Promise<void>;
}): Promise<StageAgentMigrationResumableBundleResult> {
  const { controlSha256, stagingWorkspacePath, finalWorkspacePath, extraction } = input;
  // Before the marker and the rename, so a restart that finds the workspace
  // committed (already-committed) still reports them at arrival.
  await writeAgentMigrationSkippedLinks(input.skippedLinks.generationRootPath, input.skippedLinks.paths);
  const marker: AgentMigrationCommitMarker = {
    schemaVersion: "agent-migration-commit/v1",
    ...input.control.identity,
    controlSha256,
    bundleSha256: input.control.bundle.sha256,
    committedAt: (input.now ?? currentDate()).toISOString(),
    ...(input.precopyControlSha256 ? { precopyControlSha256: input.precopyControlSha256 } : {}),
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

/**
 * One workspace entry as the target wrote it (two-pass move, pass 1's
 * received manifest). A symlink with `skipped` was not created: Windows
 * refused it (EPERM), and the move goes on without it
 * (createExtractedSymlink).
 */
export type AgentMigrationExtractedEntry =
  | { type: "file"; relativePath: string; sizeBytes: number; mode: number; sha256: string }
  | { type: "symlink"; relativePath: string; linkTarget: string; skipped?: true };

/**
 * Creates one extracted symlink. On a Windows target, creating a symlink
 * needs Developer Mode or an administrator, and is otherwise refused with
 * EPERM; that link is left out (returns false) instead of failing the whole
 * move, and is reported as skipped. Any other error, and EPERM on any other
 * platform, still throws.
 */
async function createExtractedSymlink(create: AgentMigrationCreateSymlink, linkTarget: string, linkPath: string): Promise<boolean> {
  try {
    await create(linkTarget, linkPath);
    return true;
  } catch (error) {
    if (process.platform === "win32" && (error as NodeJS.ErrnoException | null)?.code === "EPERM") return false;
    throw error;
  }
}

/** Counts and caps the skipped links as the transfer summary carries them (sorted, like skippedUnreadable). */
export function summarizeAgentMigrationSkippedLinks(paths: readonly string[]): AgentMigrationSkippedLinks {
  // Code-unit order: the same on every Computer, whatever its locale.
  const sorted = [...paths].sort(compareCodeUnits);
  return {
    count: Math.min(sorted.length, MAX_AGENT_MIGRATION_EXCLUDED_REGENERABLE_COUNT),
    paths: sorted.slice(0, MAX_AGENT_MIGRATION_SKIPPED_UNREADABLE_PATHS),
  };
}

export function compareCodeUnits(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

/** Records the links this placement left out (AGENT_MIGRATION_SKIPPED_LINKS_FILE), replacing an earlier attempt's. */
export async function writeAgentMigrationSkippedLinks(generationRoot: string, paths: readonly string[]): Promise<void> {
  const filePath = path.join(generationRoot, AGENT_MIGRATION_SKIPPED_LINKS_FILE);
  const temporaryPath = `${filePath}.${process.pid}.${randomUUID()}.tmp`;
  await mkdir(generationRoot, { recursive: true });
  await writeFile(temporaryPath, `${JSON.stringify({
    schemaVersion: AGENT_MIGRATION_SKIPPED_LINKS_SCHEMA_VERSION,
    ...summarizeAgentMigrationSkippedLinks(paths),
  })}\n`, { mode: 0o600 });
  await rename(temporaryPath, filePath);
}

/** The links a placement in this generation left out; none when it left none out, or the record is missing or unreadable. */
export async function readAgentMigrationSkippedLinks(generationRoot: string): Promise<AgentMigrationSkippedLinks> {
  const none = { count: 0, paths: [] };
  let parsed: { schemaVersion?: unknown; count?: unknown; paths?: unknown };
  try {
    parsed = JSON.parse(await readFile(path.join(generationRoot, AGENT_MIGRATION_SKIPPED_LINKS_FILE), "utf8")) as typeof parsed;
  } catch {
    return none;
  }
  if (parsed?.schemaVersion !== AGENT_MIGRATION_SKIPPED_LINKS_SCHEMA_VERSION) return none;
  // count 0 (none left out) is recorded too; anything else is what /arrived carries.
  const skipped = agentMigrationSkippedLinksSchema.safeParse({ count: parsed.count, paths: parsed.paths });
  return skipped.success ? skipped.data : none;
}

/**
 * Two-pass move, target (#wg-agent-migration:#32 §C4, PLAN-twopass PR 4):
 * extracts a verified (and, when encrypted, opened) bundle into
 * `workspacePath`, an empty directory the caller owns, exactly as the
 * placement's unpack step does, without the commit: no marker, no rename.
 * `onEntry` gets each file with the sha256 of the bytes written (and each
 * symlink), in archive order; the directory-modes metadata is applied, not
 * reported.
 */
export async function extractAgentMigrationBundleInto(input: {
  control: AgentMigrationControlManifest;
  chunksDirectory: string;
  workspacePath: string;
  bundleOpener?: AgentMigrationBundleOpener;
  onEntry: (entry: AgentMigrationExtractedEntry) => Promise<void> | void;
  /**
   * Two-pass merge: the directory list is handed here (this migration's, or
   * null when absent) instead of being applied to `workspacePath`; the merge
   * applies it to the staging it merges into.
   */
  onDirectoryModes?: (directories: AgentMigrationDirectoryMode[] | null) => void;
  /** Test seam: creates each symlink (fs `symlink` by default). */
  createSymlink?: AgentMigrationCreateSymlink;
}): Promise<{ entries: number; bytes: number; skippedLinks: string[] }> {
  validateAgentMigrationControlManifest(input.control);
  if (input.control.encryption !== undefined && !input.bundleOpener) {
    throw new Error("MIGRATION_BUNDLE_DECRYPT_REQUIRED");
  }
  const missing = await missingAgentMigrationChunks({ control: input.control, chunksDirectory: input.chunksDirectory });
  if (missing.length > 0) throw new Error(`MIGRATION_CHUNKS_MISSING:${missing.join(",")}`);
  return await extractVerifiedArchive({
    control: input.control,
    chunksDirectory: input.chunksDirectory,
    stagingWorkspacePath: input.workspacePath,
    bundleOpener: input.bundleOpener,
    onExtracted: input.onEntry,
    ...(input.onDirectoryModes ? { onDirectoryModes: input.onDirectoryModes } : {}),
    ...(input.createSymlink ? { createSymlink: input.createSymlink } : {}),
  });
}

async function extractVerifiedArchive(input: {
  control: AgentMigrationControlManifest;
  chunksDirectory: string;
  stagingWorkspacePath: string;
  bundleOpener?: AgentMigrationBundleOpener;
  /** Each file (with the sha256 of what was written) and symlink, once on disk. */
  onExtracted?: (entry: AgentMigrationExtractedEntry) => Promise<void> | void;
  /** Set: the directory list goes here, not onto `stagingWorkspacePath`. */
  onDirectoryModes?: (directories: AgentMigrationDirectoryMode[] | null) => void;
  createSymlink?: AgentMigrationCreateSymlink;
}): Promise<{ entries: number; bytes: number; skippedLinks: string[] }> {
  const chunksDirectory = path.resolve(input.chunksDirectory);
  const createSymlink = input.createSymlink ?? symlink;
  // Archive entries a Windows target refused to create as symlinks (EPERM):
  // still counted as extracted, so the archive's commit condition holds.
  const skippedLinks: string[] = [];
  let directoryModes: Buffer | null = null;
  const openChunkFile = (chunk: AgentMigrationControlChunk) => createReadStream(path.join(chunksDirectory, `${chunk.index}.chunk`));
  const extracted = await readAgentMigrationBundle({
    control: input.control,
    // Encrypted: each whole chunk is checked and authenticated before any of
    // its plaintext reaches gunzip and tar.
    chunks: input.control.encryption !== undefined && input.bundleOpener
      ? readDecryptedAgentMigrationChunks(input.control, input.bundleOpener, openChunkFile)
      : readVerifiedAgentMigrationChunks(input.control, openChunkFile),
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
        const created = await createExtractedSymlink(createSymlink, entry.linkTarget, targetPath);
        if (!created) skippedLinks.push(entry.relativePath);
        await input.onExtracted?.({
          type: "symlink",
          relativePath: entry.relativePath,
          linkTarget: entry.linkTarget,
          ...(created ? {} : { skipped: true as const }),
        });
        return;
      }
      if (!input.onExtracted) {
        await pipeline(entry.stream, createWriteStream(targetPath, { flags: "wx", mode: entry.mode }));
        await chmod(targetPath, entry.mode);
        return;
      }
      const hash = createHash("sha256");
      const hashing = new Transform({
        transform(part: Buffer, _encoding, callback) {
          hash.update(part);
          callback(null, part);
        },
      });
      await pipeline(entry.stream, hashing, createWriteStream(targetPath, { flags: "wx", mode: entry.mode }));
      await chmod(targetPath, entry.mode);
      await input.onExtracted({
        type: "file",
        relativePath: entry.relativePath,
        sizeBytes: entry.sizeBytes,
        mode: entry.mode,
        sha256: hash.digest("hex"),
      });
    },
  });
  if (input.onDirectoryModes) {
    input.onDirectoryModes(directoryModes && process.platform !== "win32"
      ? parseDirectoryModes(directoryModes, input.control.identity.migrationId)
      : null);
  } else if (directoryModes && process.platform !== "win32") {
    const directories = parseDirectoryModes(directoryModes, input.control.identity.migrationId);
    // Another migration's list (stale, carried by an older daemon): as if absent.
    if (directories) await restoreAgentMigrationDirectoryModes(input.stagingWorkspacePath, directories);
  }
  return { ...extracted, skippedLinks };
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
  return relativePath === AGENT_MIGRATION_COMMIT_MARKER_PATH
    || relativePath === AGENT_MIGRATION_DIRECTORY_MODES_PATH
    || relativePath === AGENT_MIGRATION_PRECOPY_DELTA_PATH
    || relativePath === AGENT_MIGRATION_PRECOPY_FINAL_MANIFEST_PATH;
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
  /** The regenerable directories the walk passed over. */
  excludedRegenerable: AgentMigrationExcludedRegenerableEntry[];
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
  /** Phase 0: each listed entry's lstat (null when it failed), in walk order. */
  onStat?: (relativePath: string, entryStat: Stats | null) => Promise<void>,
): Promise<AgentMigrationWorkspaceMeasure> {
  const workspace = path.resolve(workspacePath);
  const measure: AgentMigrationWorkspaceMeasure = {
    entries: 0,
    bytes: 0,
    bytesByTopLevelPath: new Map(),
    countByTopLevelPath: new Map(),
    excludedRegenerable: [],
  };
  const listing = await listAgentMigrationWorkspace({
    workspacePath: workspace,
    measureIgnored: false,
    async onEntry(relativePath) {
      signal?.throwIfAborted();
      if (isReservedMigrationPath(relativePath)) return;
      const topLevelPath = agentMigrationTopLevelPath(relativePath);
      measure.entries += 1;
      measure.countByTopLevelPath.set(topLevelPath, (measure.countByTopLevelPath.get(topLevelPath) ?? 0) + 1);
      const entryStat = await lstat(path.join(workspace, relativePath)).catch(() => null);
      await onStat?.(relativePath, entryStat);
      if (!entryStat?.isFile()) return;
      measure.bytes += entryStat.size;
      measure.bytesByTopLevelPath.set(topLevelPath, (measure.bytesByTopLevelPath.get(topLevelPath) ?? 0) + entryStat.size);
    },
  });
  measure.excludedRegenerable = listing.excludedRegenerable;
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
  /**
   * Phase 0 (#wg-agent-migration:#32): write the walk's listing here
   * (AgentMigrationChangeListingWriter, outside the workspace) and start
   * sizing the regenerable directories; both are handed back as
   * `phase0Measure` for the packing. Any failure of either only drops it.
   */
  phase0ChangeListingPath?: string;
  /** Test seam; defaults to AGENT_MIGRATION_PHASE0_PRESTOP_MAX_MS. */
  phase0MaxMs?: number;
}): Promise<{ entries: number; bytes: number; phase0Measure?: AgentMigrationPhase0MeasureStart } | null> {
  const maxEntries = input.maxEntries ?? AGENT_MIGRATION_MAX_ARCHIVE_ENTRIES;
  assertPositiveSafeInteger(maxEntries, "MIGRATION_OBJECT_STORE_MAX_ENTRIES_INVALID");
  const maxExpandedBytes = input.maxExpandedBytes ?? MAX_AGENT_MIGRATION_TRANSFER_BYTES;
  assertPositiveSafeInteger(maxExpandedBytes, "MIGRATION_OBJECT_STORE_MAX_BYTES_INVALID");
  let listingWriter: AgentMigrationChangeListingWriter | null = input.phase0ChangeListingPath
    ? await AgentMigrationChangeListingWriter.create(input.phase0ChangeListingPath).catch(() => null)
    : null;
  const phase0MaxMs = input.phase0MaxMs ?? AGENT_MIGRATION_PHASE0_PRESTOP_MAX_MS;
  const listingStartedMs = Date.now();
  let listedEntries = 0;
  let listedBytes = 0;
  const dropListing = async () => {
    const dropped = listingWriter;
    listingWriter = null;
    await dropped?.discard();
  };
  const writeListing = listingWriter
    ? async (relativePath: string, entryStat: Stats | null) => {
      if (!listingWriter) return;
      listedEntries += 1;
      if (entryStat?.isFile()) listedBytes += entryStat.size;
      // Past the wall-clock cap: no change measure (the walk itself goes on as
      // before). Past what the size check refuses: the move fails anyway, so
      // an oversized workspace does not write a huge listing first.
      if (
        Date.now() - listingStartedMs >= phase0MaxMs
        || listedEntries > maxEntries * (1 + AGENT_MIGRATION_EARLY_TOO_LARGE_MARGIN)
        || listedBytes > maxExpandedBytes * (1 + AGENT_MIGRATION_EARLY_TOO_LARGE_MARGIN)
      ) {
        await dropListing();
        return;
      }
      try {
        await listingWriter.add(relativePath, entryStat);
      } catch {
        await dropListing();
      }
    }
    : undefined;
  let measure: AgentMigrationWorkspaceMeasure;
  try {
    measure = await measureAgentMigrationWorkspace(input.workspacePath, input.signal, writeListing);
  } catch {
    await listingWriter?.discard();
    input.signal?.throwIfAborted();
    // Not a size answer (a missing workspace, an unreadable key path, EIO):
    // the move goes on as before, and packing meets it and fails as it did.
    return null;
  }
  const overMargin = (value: number, cap: number) => value > cap * (1 + AGENT_MIGRATION_EARLY_TOO_LARGE_MARGIN);
  try {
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
  } catch (error) {
    await listingWriter?.discard();
    throw error;
  }
  if (input.phase0ChangeListingPath === undefined) return { entries: measure.entries, bytes: measure.bytes };
  let changeListing: AgentMigrationPhase0MeasureStart["changeListing"] = null;
  if (listingWriter) {
    const writer: AgentMigrationChangeListingWriter = listingWriter;
    changeListing = await writer.finish().catch(async () => {
      await writer.discard();
      return null;
    });
  }
  // Sized while the agent still runs, for at most phase0MaxMs (then `partial`).
  const stop = new AbortController();
  const capTimer = setTimeout(() => stop.abort(), phase0MaxMs);
  capTimer.unref?.();
  stop.signal.addEventListener("abort", () => clearTimeout(capTimer), { once: true });
  const regenerable = {
    stop,
    measurement: startMeasuringAgentMigrationRegenerableEntries(path.resolve(input.workspacePath), measure.excludedRegenerable, stop.signal),
  };
  return { entries: measure.entries, bytes: measure.bytes, phase0Measure: { changeListing, regenerable } };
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
  return agentMigrationGenerationRootPath(slockHome, control.identity.migrationId, control.identity.migrationGeneration);
}

/** `<slockHome>/migrations/<migrationId>/<generation>`: one transport generation's local state. */
export function agentMigrationGenerationRootPath(slockHome: string, migrationId: string, migrationGeneration: string): string {
  return path.join(
    path.resolve(slockHome),
    "migrations",
    migrationStatePathSegment(migrationId),
    migrationStatePathSegment(migrationGeneration),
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
