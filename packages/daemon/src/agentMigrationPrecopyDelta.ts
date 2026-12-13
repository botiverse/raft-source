import { createHash } from "node:crypto";
import { createReadStream, type BigIntStats, type ReadStream } from "node:fs";
import { mkdir, open, rm, type FileHandle } from "node:fs/promises";
import path from "node:path";
import { createInterface, type Interface } from "node:readline";
import { normalizeAgentMigrationArchiveRelativePath } from "@botiverse/raft-shared/src/agentMigrationBundleReader";
import { compareAgentMigrationWalkOrder } from "./agentMigrationPhase0Measure";
import { AGENT_MIGRATION_PRECOPY_MANIFEST_SCHEMA_VERSION } from "./agentMigrationPrecopySource";

/**
 * Two-pass move, pass 2 (#wg-agent-migration:#32 §00.6 (1), §C3, §C4,
 * PLAN-twopass PR 5). Pass 2 is authoritative: after the stop the source
 * walks the whole workspace again and hashes every file (no shortcut, Tenny
 * 6b120ba0), packs only what the target's pass-1 copy does not already hold,
 * and sends, as two metadata entries at the end of the bundle:
 *
 * - `.raft-migration/precopy-delta-v1.json`: the pass-1 control this is a
 *   delta of, the paths to delete, and the final manifest's counts and sha256;
 * - `.raft-migration/precopy-final-v1.ndjson`: the final manifest, one line
 *   per entry the workspace holds after the stop, in walk order, in the same
 *   shape as the target's received manifest (`[path, "f", size, sha256,
 *   mode]` / `[path, "l", linkTarget]`), so the target compares its merged
 *   staging line for line.
 *
 * Neither ever comes from the workspace: the source reserves both paths.
 */

const METADATA_DIRECTORY = ".raft-migration";
export const AGENT_MIGRATION_PRECOPY_DELTA_PATH = `${METADATA_DIRECTORY}/precopy-delta-v1.json`;
export const AGENT_MIGRATION_PRECOPY_FINAL_MANIFEST_PATH = `${METADATA_DIRECTORY}/precopy-final-v1.ndjson`;
export const AGENT_MIGRATION_PRECOPY_DELTA_SCHEMA_VERSION = "agent-migration-precopy-delta/v1";
export const AGENT_MIGRATION_PRECOPY_FINAL_SCHEMA_VERSION = "agent-migration-precopy-final/v1";
/** In the source's generation root: the final manifest pass 2 writes and packs from; removed when the run ends. */
export const AGENT_MIGRATION_PRECOPY_FINAL_FILE = "precopy-final.ndjson";
/**
 * Far above any real delta list; a bigger sidecar fails the merge. The source
 * holds its own `deleted` to it before the stop (AgentMigrationPrecopyDeltaPlanner.open).
 */
export const AGENT_MIGRATION_PRECOPY_DELTA_MAX_BYTES = 256 * 1024 * 1024;

const WRITE_FLUSH_CHARS = 256 * 1024;

/** One line of the pass-1 manifest (AgentMigrationPrecopyManifestWriter), parsed. */
export interface AgentMigrationPrecopyPass1Entry {
  path: string;
  type: "f" | "l";
  size: number;
  mtimeNs: bigint;
  ctimeNs: bigint;
  ino: bigint;
  dev: bigint;
  linkTarget: string | null;
  /** 1 resized, 2 suspect (racy ctime). */
  flags: number;
  mode: number;
  /** A file's packed bytes; null for a symlink. */
  sha256: string | null;
}

/** Why pass 2 sends an entry again (counts only, for the trace). */
export type AgentMigrationPrecopyResendReason =
  /** Not in pass 1. */
  | "new"
  /** A file became a symlink or the other way. */
  | "type"
  /** Size, mtime, ctime, inode, device or mode differ. */
  | "stat"
  /** A symlink points elsewhere. */
  | "link"
  /** Its size changed while pass 1 read it (cut or zero-padded there). */
  | "resized"
  /** Its ctime was within the racy window of pass 1's T0 (§C3 2.). */
  | "suspect"
  /** Pass 1 saw it on another device than the workspace root: a mount under the workspace (Archer, #17742). */
  | "other_device"
  /** Stat unchanged, but its post-stop sha256 is not pass 1's. */
  | "content";

export const AGENT_MIGRATION_PRECOPY_RESEND_REASONS: readonly AgentMigrationPrecopyResendReason[] = [
  "new", "type", "stat", "link", "resized", "suspect", "other_device", "content",
];

/** One line of the final manifest (and of the target's received manifest). */
export type AgentMigrationPrecopyFinalEntry =
  | { path: string; type: "f"; size: number; sha256: string; mode: number }
  | { path: string; type: "l"; linkTarget: string };

export interface AgentMigrationPrecopyDeltaMetadata {
  schemaVersion: typeof AGENT_MIGRATION_PRECOPY_DELTA_SCHEMA_VERSION;
  migrationId: string;
  migrationGeneration: string;
  /** The pass-1 control this bundle is a delta of (the target's precopy-staged.json must name it). */
  pass1ControlSha256: string;
  /** Pass-1 entries the workspace no longer holds as they were (deleted, retyped, now ignored or unreadable). */
  deleted: string[];
  final: {
    entryCount: number;
    fileBytes: number;
    /** sha256 of AGENT_MIGRATION_PRECOPY_FINAL_MANIFEST_PATH's bytes. */
    manifestSha256: string;
  };
}

/** The line the final and received manifests both write for an entry: compared as strings. */
export function agentMigrationPrecopyEntryLine(entry: AgentMigrationPrecopyFinalEntry): string {
  return entry.type === "f"
    ? JSON.stringify([entry.path, "f", entry.size, entry.sha256, entry.mode])
    : JSON.stringify([entry.path, "l", entry.linkTarget]);
}

/** Parses one received/final manifest entry line; throws `code` when it is not one. */
export function parseAgentMigrationPrecopyEntryLine(line: string, code: string): AgentMigrationPrecopyFinalEntry {
  let parsed: unknown;
  try {
    parsed = JSON.parse(line);
  } catch {
    throw new Error(code);
  }
  if (!Array.isArray(parsed) || typeof parsed[0] !== "string") throw new Error(code);
  const entryPath = parsed[0];
  let normalized: string;
  try {
    normalized = normalizeAgentMigrationArchiveRelativePath(entryPath);
  } catch {
    throw new Error(code);
  }
  if (normalized !== entryPath) throw new Error(code);
  if (
    parsed[1] === "f"
    && parsed.length === 5
    && Number.isSafeInteger(parsed[2]) && (parsed[2] as number) >= 0
    && typeof parsed[3] === "string" && /^[0-9a-f]{64}$/.test(parsed[3])
    && Number.isSafeInteger(parsed[4]) && (parsed[4] as number) >= 0 && (parsed[4] as number) <= 0o777
  ) {
    return { path: entryPath, type: "f", size: parsed[2] as number, sha256: parsed[3], mode: parsed[4] as number };
  }
  if (parsed[1] === "l" && parsed.length === 3 && typeof parsed[2] === "string") {
    return { path: entryPath, type: "l", linkTarget: parsed[2] };
  }
  throw new Error(code);
}

function parsePass1Line(line: string): AgentMigrationPrecopyPass1Entry {
  const invalid = () => new Error("MIGRATION_PRECOPY_MANIFEST_INVALID");
  let parsed: unknown;
  try {
    parsed = JSON.parse(line);
  } catch {
    throw invalid();
  }
  const decimal = (value: unknown) => {
    if (typeof value !== "string" || !/^\d+$/.test(value)) throw invalid();
    return BigInt(value);
  };
  if (
    !Array.isArray(parsed)
    || parsed.length !== 12
    || typeof parsed[0] !== "string"
    || (parsed[1] !== "f" && parsed[1] !== "l")
    || !Number.isSafeInteger(parsed[2])
    || (parsed[7] !== null && typeof parsed[7] !== "string")
    || !Number.isSafeInteger(parsed[8])
    || !Number.isSafeInteger(parsed[10])
    || (parsed[11] !== null && (typeof parsed[11] !== "string" || !/^[0-9a-f]{64}$/.test(parsed[11])))
  ) {
    throw invalid();
  }
  return {
    path: parsed[0],
    type: parsed[1],
    size: parsed[2] as number,
    mtimeNs: decimal(parsed[3]),
    ctimeNs: decimal(parsed[4]),
    ino: decimal(parsed[5]),
    dev: decimal(parsed[6]),
    linkTarget: parsed[7] as string | null,
    flags: parsed[8] as number,
    mode: parsed[10] as number,
    sha256: parsed[11] as string | null,
  };
}

/**
 * §C3 + §00.6 (1): whether pass 2 sends an entry again from its stat alone
 * (the sha256 comparison comes after, for an entry this keeps). `now.stat` is
 * the post-stop nanosecond lstat; `workspaceDev` the workspace root's device.
 */
export function agentMigrationPrecopyResendReason(
  pass1: AgentMigrationPrecopyPass1Entry | null,
  now: { stat: BigIntStats; linkTarget?: string },
  workspaceDev: bigint,
): AgentMigrationPrecopyResendReason | null {
  if (!pass1) return "new";
  const isLink = now.stat.isSymbolicLink();
  if ((pass1.type === "l") !== isLink) return "type";
  if (pass1.dev !== workspaceDev) return "other_device";
  if (pass1.flags & 1) return "resized";
  if (pass1.flags & 2) return "suspect";
  if (
    BigInt(pass1.size) !== now.stat.size
    || pass1.mtimeNs !== now.stat.mtimeNs
    || pass1.ctimeNs !== now.stat.ctimeNs
    || pass1.ino !== now.stat.ino
    || pass1.dev !== now.stat.dev
    || pass1.mode !== (Number(now.stat.mode) & 0o777)
  ) {
    return "stat";
  }
  if (isLink && pass1.linkTarget !== (now.linkTarget ?? null)) return "link";
  if (!isLink && pass1.sha256 === null) return "stat";
  return null;
}

/** Reads a newline-delimited file one line at a time, with one line of look-ahead. */
class LineCursor {
  private readonly lines: AsyncIterator<string>;
  private peeked: string | null | undefined;

  constructor(private readonly reader: Interface, private readonly input: ReadStream) {
    this.lines = reader[Symbol.asyncIterator]();
  }

  static open(filePath: string): LineCursor {
    const input = createReadStream(filePath, { encoding: "utf8" });
    return new LineCursor(createInterface({ input, crlfDelay: Infinity }), input);
  }

  async peek(): Promise<string | null> {
    if (this.peeked === undefined) {
      const next = await this.lines.next();
      this.peeked = next.done ? null : next.value;
    }
    return this.peeked;
  }

  async next(): Promise<string | null> {
    const line = await this.peek();
    this.peeked = undefined;
    return line;
  }

  /** Closes the reader and the file under it (so the file can be removed, on Windows too). */
  close(): void {
    this.reader.close();
    this.input.destroy();
  }
}

/** The delta metadata's bytes without any deleted path, at its largest (sizes the `deleted` budget). */
function deltaMetadataBaseBytes(identity: { migrationId: string; migrationGeneration: string; pass1ControlSha256: string }): number {
  const base: AgentMigrationPrecopyDeltaMetadata = {
    schemaVersion: AGENT_MIGRATION_PRECOPY_DELTA_SCHEMA_VERSION,
    migrationId: identity.migrationId,
    migrationGeneration: identity.migrationGeneration,
    pass1ControlSha256: identity.pass1ControlSha256,
    deleted: [],
    final: { entryCount: Number.MAX_SAFE_INTEGER, fileBytes: Number.MAX_SAFE_INTEGER, manifestSha256: "0".repeat(64) },
  };
  return Buffer.byteLength(JSON.stringify(base), "utf8");
}

/** What one path adds to the delta metadata's `deleted` (its JSON string and a comma). */
function deletedPathBytes(entryPath: string): number {
  return Buffer.byteLength(JSON.stringify(entryPath), "utf8") + 1;
}

/**
 * Reads the whole pass-1 manifest once, before pass 2 streams anything
 * (Archer, #17755 4): the header names this migration and generation, every
 * entry line parses, its path is a normalized archive path, the entries are
 * in strict walk order, the footer is the last line, names `pass1ControlSha256`
 * and counts the entries. Returns what `deleted` would weigh were every
 * entry deleted. Any doubt: MIGRATION_PRECOPY_MANIFEST_INVALID.
 */
async function validatePass1Manifest(input: {
  manifestPath: string;
  pass1ControlSha256: string;
  migrationId: string;
  migrationGeneration: string;
}): Promise<{ allDeletedBytes: number }> {
  const invalid = () => new Error("MIGRATION_PRECOPY_MANIFEST_INVALID");
  const cursor = LineCursor.open(input.manifestPath);
  try {
    const headerLine = await cursor.next();
    let header: { schemaVersion?: unknown; migrationId?: unknown; migrationGeneration?: unknown } | null;
    try {
      header = headerLine ? JSON.parse(headerLine) as typeof header : null;
    } catch {
      throw invalid();
    }
    if (
      header?.schemaVersion !== AGENT_MIGRATION_PRECOPY_MANIFEST_SCHEMA_VERSION
      || header.migrationId !== input.migrationId
      || header.migrationGeneration !== input.migrationGeneration
    ) {
      throw invalid();
    }
    let entries = 0;
    let allDeletedBytes = 0;
    let previous: string | null = null;
    for (;;) {
      const line = await cursor.next();
      if (line === null) throw invalid();
      if (line.startsWith("{")) {
        let footer: { end?: unknown; entries?: unknown; controlSha256?: unknown };
        try {
          footer = JSON.parse(line) as typeof footer;
        } catch {
          throw invalid();
        }
        if (footer?.end !== true || footer.controlSha256 !== input.pass1ControlSha256 || footer.entries !== entries) throw invalid();
        if (await cursor.next() !== null) throw invalid();
        return { allDeletedBytes };
      }
      const entry = parsePass1Line(line);
      let normalized: string;
      try {
        normalized = normalizeAgentMigrationArchiveRelativePath(entry.path);
      } catch {
        throw invalid();
      }
      if (normalized !== entry.path) throw invalid();
      if (previous !== null && compareAgentMigrationWalkOrder(previous, entry.path) >= 0) throw invalid();
      previous = entry.path;
      entries += 1;
      allDeletedBytes += deletedPathBytes(entry.path);
    }
  } catch (error) {
    throw error instanceof Error && error.message === "MIGRATION_PRECOPY_MANIFEST_INVALID" ? error : invalid();
  } finally {
    cursor.close();
  }
}

/**
 * Writes a received/final-shaped manifest: a header, one line per entry, a
 * footer with the counts; the sha256 of the bytes written. 0600.
 */
export class AgentMigrationPrecopyEntryManifestWriter {
  private pending: string[] = [];
  private pendingChars = 0;
  private closed = false;
  private readonly hash = createHash("sha256");
  private digest: string | null = null;
  entryCount = 0;
  fileBytes = 0;

  private constructor(private readonly handle: FileHandle, readonly filePath: string) {}

  static async create(filePath: string, header: Record<string, unknown>): Promise<AgentMigrationPrecopyEntryManifestWriter> {
    await mkdir(path.dirname(filePath), { recursive: true, mode: 0o700 });
    const handle = await open(filePath, "w", 0o600);
    const writer = new AgentMigrationPrecopyEntryManifestWriter(handle, filePath);
    writer.push(`${JSON.stringify(header)}\n`);
    return writer;
  }

  async add(entry: AgentMigrationPrecopyFinalEntry): Promise<void> {
    this.entryCount += 1;
    if (entry.type === "f") this.fileBytes += entry.size;
    this.push(`${agentMigrationPrecopyEntryLine(entry)}\n`);
    if (this.pendingChars >= WRITE_FLUSH_CHARS) await this.flush();
  }

  /** Writes the footer, flushes and closes; returns the file's sha256. */
  async finish(): Promise<string> {
    this.push(`${JSON.stringify({ end: true, entries: this.entryCount, fileBytes: this.fileBytes })}\n`);
    await this.flush();
    await this.handle.sync();
    await this.close();
    this.digest = this.hash.digest("hex");
    return this.digest;
  }

  sha256(): string {
    if (this.digest === null) throw new Error("MIGRATION_PRECOPY_MANIFEST_NOT_FINISHED");
    return this.digest;
  }

  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    await this.handle.close().catch(() => undefined);
  }

  async discard(): Promise<void> {
    await this.close();
    await rm(this.filePath, { force: true }).catch(() => undefined);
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

/** What pass 2's delta came to (counts only; the trace and, later, the summary). */
export interface AgentMigrationPrecopyDeltaCounts {
  sentByReason: Record<AgentMigrationPrecopyResendReason, number>;
  keptCount: number;
  keptBytes: number;
  deletedCount: number;
  /** Every file's post-stop sha256 (§00.6 (1)): how many bytes, in how long. */
  hashedBytes: number;
  hashMs: number;
  finalEntryCount: number;
  finalFileBytes: number;
}

/**
 * Pass 2 on the source, fed by the packing walk in walk order: merges each
 * walked path against the pass-1 manifest (without reading it into memory),
 * decides what is sent again (agentMigrationPrecopyResendReason, then the
 * sha256), collects the deletions, and writes the final manifest.
 */
export class AgentMigrationPrecopyDeltaPlanner {
  readonly deleted: string[] = [];
  private deletedBytes = 0;
  private readonly counts: AgentMigrationPrecopyDeltaCounts;
  private finished: { metadata: AgentMigrationPrecopyDeltaMetadata } | null = null;

  private constructor(
    private readonly cursor: LineCursor,
    private readonly finalManifest: AgentMigrationPrecopyEntryManifestWriter,
    readonly pass1ControlSha256: string,
    readonly workspaceDev: bigint,
    private readonly identity: { migrationId: string; migrationGeneration: string },
    private readonly deletedBytesLimit: number,
  ) {
    this.counts = {
      sentByReason: Object.fromEntries(AGENT_MIGRATION_PRECOPY_RESEND_REASONS.map((reason) => [reason, 0])) as Record<AgentMigrationPrecopyResendReason, number>,
      keptCount: 0,
      keptBytes: 0,
      deletedCount: 0,
      hashedBytes: 0,
      hashMs: 0,
      finalEntryCount: 0,
      finalFileBytes: 0,
    };
  }

  /**
   * Opens the pass-1 manifest (read whole first, validatePass1Manifest: else
   * MIGRATION_PRECOPY_MANIFEST_INVALID) and starts the final manifest at
   * `finalManifestPath`. Everything that could make pass 2 fail on the
   * manifest is decided here, before the stream:
   *
   * - `deleted` only ever holds pass-1 entries, each once, so it weighs at
   *   most what it would were all of them deleted. When that, with the rest
   *   of the delta metadata, could exceed `deletedMaxBytes` (the target's
   *   AGENT_MIGRATION_PRECOPY_DELTA_MAX_BYTES), this throws
   *   MIGRATION_PRECOPY_DELETED_TOO_LARGE and pass 2 is whole (Archer,
   *   #17755 3): a delta the target would refuse is never started.
   */
  static async open(input: {
    manifestPath: string;
    pass1ControlSha256: string;
    migrationId: string;
    migrationGeneration: string;
    workspaceDev: bigint;
    finalManifestPath: string;
    /** Tests only: a smaller bound than AGENT_MIGRATION_PRECOPY_DELTA_MAX_BYTES. */
    deletedMaxBytes?: number;
  }): Promise<AgentMigrationPrecopyDeltaPlanner> {
    const { allDeletedBytes } = await validatePass1Manifest(input);
    const deletedBytesLimit = (input.deletedMaxBytes ?? AGENT_MIGRATION_PRECOPY_DELTA_MAX_BYTES) - deltaMetadataBaseBytes(input);
    if (allDeletedBytes > deletedBytesLimit) throw new Error("MIGRATION_PRECOPY_DELETED_TOO_LARGE");
    const cursor = LineCursor.open(input.manifestPath);
    try {
      // The header, checked above.
      if (await cursor.next() === null) throw new Error("MIGRATION_PRECOPY_MANIFEST_INVALID");
    } catch {
      cursor.close();
      throw new Error("MIGRATION_PRECOPY_MANIFEST_INVALID");
    }
    const finalManifest = await AgentMigrationPrecopyEntryManifestWriter.create(input.finalManifestPath, {
      schemaVersion: AGENT_MIGRATION_PRECOPY_FINAL_SCHEMA_VERSION,
      migrationId: input.migrationId,
      migrationGeneration: input.migrationGeneration,
      pass1ControlSha256: input.pass1ControlSha256,
    }).catch((error: unknown) => {
      cursor.close();
      throw error;
    });
    return new AgentMigrationPrecopyDeltaPlanner(cursor, finalManifest, input.pass1ControlSha256, input.workspaceDev, input, deletedBytesLimit);
  }

  get finalManifestPath(): string {
    return this.finalManifest.filePath;
  }

  /**
   * The pass-1 entry for `relativePath`, walked now; every pass-1 entry that
   * sorts before it was not walked again, so it is deleted. Call once per
   * walked path, in walk order.
   */
  async match(relativePath: string): Promise<AgentMigrationPrecopyPass1Entry | null> {
    for (;;) {
      const line = await this.peekEntryLine();
      if (line === null) return null;
      const entry = parsePass1Line(line);
      const order = compareAgentMigrationWalkOrder(entry.path, relativePath);
      if (order > 0) return null;
      await this.cursor.next();
      if (order === 0) return entry;
      this.addDeleted(entry.path);
    }
  }

  /** A walked pass-1 entry that is not packed now (vanished, unreadable, not a file or symlink): deleted. */
  gone(pass1: AgentMigrationPrecopyPass1Entry | null): void {
    if (pass1) this.addDeleted(pass1.path);
  }

  resendReason(pass1: AgentMigrationPrecopyPass1Entry | null, now: { stat: BigIntStats; linkTarget?: string }): AgentMigrationPrecopyResendReason | null {
    return agentMigrationPrecopyResendReason(pass1, now, this.workspaceDev);
  }

  /** A file's post-stop hash, for the trace (§00.6 (1): its cost is reported apart). */
  hashed(bytes: number, ms: number): void {
    this.counts.hashedBytes += bytes;
    this.counts.hashMs += ms;
  }

  /** Records the entry in the final manifest; `sent` null: kept from pass 1. */
  async addFinal(entry: AgentMigrationPrecopyFinalEntry, sent: AgentMigrationPrecopyResendReason | null): Promise<void> {
    if (sent) {
      this.counts.sentByReason[sent] += 1;
    } else {
      this.counts.keptCount += 1;
      if (entry.type === "f") this.counts.keptBytes += entry.size;
    }
    await this.finalManifest.add(entry);
  }

  /**
   * The walk is over: every pass-1 entry not yet matched is deleted, the
   * final manifest is closed, and the delta metadata is built.
   */
  async finish(): Promise<AgentMigrationPrecopyDeltaMetadata> {
    if (this.finished) return this.finished.metadata;
    for (;;) {
      const line = await this.peekEntryLine();
      if (line === null) break;
      await this.cursor.next();
      this.addDeleted(parsePass1Line(line).path);
    }
    this.cursor.close();
    const manifestSha256 = await this.finalManifest.finish();
    this.counts.finalEntryCount = this.finalManifest.entryCount;
    this.counts.finalFileBytes = this.finalManifest.fileBytes;
    const metadata: AgentMigrationPrecopyDeltaMetadata = {
      schemaVersion: AGENT_MIGRATION_PRECOPY_DELTA_SCHEMA_VERSION,
      migrationId: this.identity.migrationId,
      migrationGeneration: this.identity.migrationGeneration,
      pass1ControlSha256: this.pass1ControlSha256,
      deleted: this.deleted,
      final: {
        entryCount: this.finalManifest.entryCount,
        fileBytes: this.finalManifest.fileBytes,
        manifestSha256,
      },
    };
    this.finished = { metadata };
    return metadata;
  }

  summary(): AgentMigrationPrecopyDeltaCounts {
    return { ...this.counts, sentByReason: { ...this.counts.sentByReason }, deletedCount: this.deleted.length };
  }

  /** Packing failed: drops the final manifest. */
  async discard(): Promise<void> {
    this.cursor.close();
    await this.finalManifest.discard();
  }

  private addDeleted(entryPath: string): void {
    // open() already checked every pass-1 entry fits; counted again in case
    // the manifest changed under the cursor.
    this.deletedBytes += deletedPathBytes(entryPath);
    if (this.deletedBytes > this.deletedBytesLimit) throw new Error("MIGRATION_PRECOPY_DELETED_TOO_LARGE");
    this.deleted.push(entryPath);
  }

  /** The next entry line, or null at the footer / end. */
  private async peekEntryLine(): Promise<string | null> {
    const line = await this.cursor.peek();
    if (line === null || line.startsWith("{")) return null;
    return line;
  }
}

/** Parses and checks `.raft-migration/precopy-delta-v1.json` against the migration it arrived in. */
export function parseAgentMigrationPrecopyDeltaMetadata(
  bytes: Buffer,
  identity: { migrationId: string; migrationGeneration: string },
): AgentMigrationPrecopyDeltaMetadata {
  const invalid = () => new Error("MIGRATION_PRECOPY_DELTA_INVALID");
  if (bytes.byteLength > AGENT_MIGRATION_PRECOPY_DELTA_MAX_BYTES) throw invalid();
  let parsed: Partial<AgentMigrationPrecopyDeltaMetadata>;
  try {
    parsed = JSON.parse(bytes.toString("utf8")) as Partial<AgentMigrationPrecopyDeltaMetadata>;
  } catch {
    throw invalid();
  }
  if (
    parsed?.schemaVersion !== AGENT_MIGRATION_PRECOPY_DELTA_SCHEMA_VERSION
    || parsed.migrationId !== identity.migrationId
    || parsed.migrationGeneration !== identity.migrationGeneration
    || typeof parsed.pass1ControlSha256 !== "string"
    || !/^[0-9a-f]{64}$/.test(parsed.pass1ControlSha256)
    || !Array.isArray(parsed.deleted)
    || !parsed.final
    || !Number.isSafeInteger(parsed.final.entryCount) || parsed.final.entryCount < 0
    || !Number.isSafeInteger(parsed.final.fileBytes) || parsed.final.fileBytes < 0
    || typeof parsed.final.manifestSha256 !== "string" || !/^[0-9a-f]{64}$/.test(parsed.final.manifestSha256)
  ) {
    throw invalid();
  }
  for (const deleted of parsed.deleted) {
    if (typeof deleted !== "string") throw invalid();
    let normalized: string;
    try {
      normalized = normalizeAgentMigrationArchiveRelativePath(deleted);
    } catch {
      throw invalid();
    }
    if (normalized !== deleted) throw invalid();
  }
  return parsed as AgentMigrationPrecopyDeltaMetadata;
}

/**
 * A retransmit round on the source: the paths of these final-manifest entries
 * (0-based, in the order written), read back from the final manifest pass 2
 * wrote. An index past the end is MIGRATION_PRECOPY_RETRANSMIT_INVALID.
 */
export async function readAgentMigrationPrecopyFinalPaths(finalManifestPath: string, indexes: readonly number[]): Promise<string[]> {
  const wanted = new Set(indexes);
  const found = new Map<number, string>();
  const cursor = LineCursor.open(finalManifestPath);
  try {
    await cursor.next();
    for (let index = 0; found.size < wanted.size; index += 1) {
      const line = await cursor.next();
      if (line === null || line.startsWith("{")) break;
      if (!wanted.has(index)) continue;
      found.set(index, parseAgentMigrationPrecopyEntryLine(line, "MIGRATION_PRECOPY_MANIFEST_INVALID").path);
    }
  } finally {
    cursor.close();
  }
  if (found.size !== wanted.size) throw new Error("MIGRATION_PRECOPY_RETRANSMIT_INVALID");
  return [...wanted].sort((a, b) => a - b).map((index) => found.get(index)!);
}
