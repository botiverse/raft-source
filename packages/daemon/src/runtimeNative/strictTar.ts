// A small, strict reader for the one archive shape npm registry tarballs have:
// gzip'd ustar, every path under `package/`, regular files and directories
// only. Anything else is refused rather than interpreted: each tarball's
// `dist.integrity` is pinned and checked before this runs, so strictness here
// is the second line, not the first.
//
// Own header parsing on node:zlib rather than the daemon's `tar-stream`
// dependency: tar-stream accepts every entry type and silently folds PAX and
// GNU long-name records into the next header, so the checks below (no links,
// no PAX `linkpath`, no global headers, one allow-listed key set) would have
// to be rebuilt on top of it anyway, with less visibility of what it folded.
//
// Refused: symlinks, hard links, devices, FIFOs, contiguous and sparse files,
// GNU long link names, PAX global headers and any PAX key outside a small
// allow-list (`linkpath` included); paths outside the prefix, absolute paths,
// `.`/`..`/empty segments, backslashes, colons and control characters (a
// Windows drive, stream name or separator), and duplicate paths or a path
// below a file. Caps on entries and on total uncompressed bytes bound a
// decompression bomb. Entries stream; nothing larger than a header is held.
import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import { mkdir, open, readdir, rm } from "node:fs/promises";
import path from "node:path";
import type { Readable } from "node:stream";
import zlib from "node:zlib";

const BLOCK = 512;
/** PAX and GNU long-name records are small; more than this is not a path. */
const MAX_META_SIZE = 64 * 1024;

const TYPE_FILE = "0";
const TYPE_FILE_OLD = "\0";
const TYPE_DIRECTORY = "5";
const TYPE_PAX = "x";
const TYPE_GNU_LONG_NAME = "L";
const LINK_TYPES = new Set(["1", "2", "K"]);

/** PAX keys that carry no path, link or size meaning; `path` is handled itself. */
const PAX_IGNORED_KEYS = new Set(["mtime", "atime", "ctime", "uid", "gid", "uname", "gname", "comment", "charset", "dev", "ino", "nlink"]);

export type StrictTarErrorCode =
  | "not_gzip"
  | "inflate_failed"
  | "header"
  | "entry_type"
  | "link"
  | "pax"
  | "entry_path"
  | "duplicate_entry"
  | "too_many_entries"
  | "oversize"
  | "truncated"
  | "trailing_data"
  | "write_failed";

export class StrictTarError extends Error {
  constructor(readonly code: StrictTarErrorCode, message: string) {
    super(message);
    this.name = "StrictTarError";
  }
}

function fail(code: StrictTarErrorCode, message: string): never {
  throw new StrictTarError(code, message);
}

export interface StrictTarLimits {
  /** Most file and directory entries the archive may hold. */
  maxEntries: number;
  /** Most bytes the gzip stream may inflate to (headers, data and padding together). */
  maxTotalBytes: number;
  /** Every entry must sit below this directory, which is stripped. npm: `package/` (the default). */
  stripPrefix?: string;
}

export interface TarEntry {
  /** Relative to the stripped prefix, `/`-separated, validated (no `..`, not absolute). */
  path: string;
  type: "file" | "directory";
  size: number;
  /** The archive's mode bits (& 0o7777). Informational: the caller decides what to chmod. */
  mode: number;
  /** Any execute bit set on a file. */
  executable: boolean;
}

export interface ReadTarEntry extends TarEntry {
  /** Files: sha256 of the data. Directories: absent. */
  sha256?: string;
}

/** Where one file's bytes go; `undefined` from onEntry drops them (they are still hashed). */
export interface TarEntrySink {
  write(chunk: Buffer): Promise<void> | void;
  close(): Promise<void> | void;
}

/** Pulls exact byte counts out of an async byte stream, counting them against the cap. */
class ByteSource {
  private buffered: Buffer[] = [];
  private bufferedLength = 0;
  private done = false;
  private total = 0;
  private readonly iterator: AsyncIterator<Buffer>;

  constructor(stream: AsyncIterable<Buffer>, private readonly maxTotalBytes: number) {
    this.iterator = stream[Symbol.asyncIterator]();
  }

  private async fill(): Promise<boolean> {
    if (this.done) return false;
    const next = await this.iterator.next();
    if (next.done) {
      this.done = true;
      return false;
    }
    const chunk = next.value;
    this.total += chunk.length;
    if (this.total > this.maxTotalBytes) fail("oversize", "archive inflates past the byte cap");
    if (chunk.length > 0) {
      this.buffered.push(chunk);
      this.bufferedLength += chunk.length;
    }
    return true;
  }

  private take(length: number): Buffer {
    const all = this.buffered.length === 1 ? this.buffered[0]! : Buffer.concat(this.buffered, this.bufferedLength);
    const out = all.subarray(0, length);
    const rest = all.subarray(length);
    this.buffered = rest.length > 0 ? [rest] : [];
    this.bufferedLength = rest.length;
    return out;
  }

  /** Exactly `length` bytes, or null at a clean end before the first byte. */
  async read(length: number): Promise<Buffer | null> {
    while (this.bufferedLength < length) {
      if (!(await this.fill())) {
        if (this.bufferedLength === 0) return null;
        fail("truncated", "archive ends inside a block");
      }
    }
    return this.take(length);
  }

  /** Everything left, in pieces as it arrives. */
  async *drain(): AsyncGenerator<Buffer> {
    for (;;) {
      if (this.bufferedLength > 0) yield this.take(this.bufferedLength);
      if (!(await this.fill())) return;
    }
  }

  /** `length` bytes in pieces as they arrive. */
  async *stream(length: number): AsyncGenerator<Buffer> {
    let remaining = length;
    while (remaining > 0) {
      if (this.bufferedLength === 0 && !(await this.fill())) fail("truncated", "archive ends inside an entry");
      if (this.bufferedLength === 0) continue;
      const piece = this.take(Math.min(remaining, this.bufferedLength));
      remaining -= piece.length;
      yield piece;
    }
  }
}

function cString(field: Buffer): Buffer {
  const nul = field.indexOf(0);
  return nul < 0 ? field : field.subarray(0, nul);
}

const utf8 = new TextDecoder("utf-8", { fatal: true });
function decodeUtf8(bytes: Buffer, what: string): string {
  try {
    return utf8.decode(bytes);
  } catch {
    fail("entry_path", `${what} is not UTF-8`);
  }
}

/** An octal numeric field: digits with optional surrounding spaces/NULs. Base-256 (huge) values are refused. */
function octal(field: Buffer, what: string): number {
  if (field.length > 0 && (field[0]! & 0x80) !== 0) fail("header", `${what} uses a base-256 number`);
  const text = field.toString("latin1").replace(/[\0 ]+$/, "").replace(/^ +/, "");
  if (text === "") return 0;
  if (!/^[0-7]+$/.test(text)) fail("header", `${what} is not an octal number`);
  const value = Number.parseInt(text, 8);
  if (!Number.isSafeInteger(value)) fail("header", `${what} is out of range`);
  return value;
}

interface RawHeader {
  name: string;
  type: string;
  size: number;
  mode: number;
  linkName: Buffer;
}

function parseHeader(block: Buffer): RawHeader {
  const stored = octal(block.subarray(148, 156), "checksum");
  let sum = 0;
  for (let i = 0; i < BLOCK; i += 1) sum += i >= 148 && i < 156 ? 0x20 : block[i]!;
  if (sum !== stored) fail("header", "header checksum mismatch");
  const magic = block.subarray(257, 265).toString("latin1");
  // POSIX ustar ("ustar\0" "00") or the old GNU form ("ustar  \0").
  if (magic !== "ustar\x0000" && magic !== "ustar  \x00") fail("header", "not a ustar header");
  const name = cString(block.subarray(0, 100));
  const prefix = magic.startsWith("ustar\x00") ? cString(block.subarray(345, 500)) : Buffer.alloc(0);
  const full = prefix.length > 0 ? Buffer.concat([prefix, Buffer.from("/"), name]) : name;
  return {
    name: decodeUtf8(full, "entry name"),
    type: String.fromCharCode(block[156]!),
    size: octal(block.subarray(124, 136), "size"),
    mode: octal(block.subarray(100, 108), "mode") & 0o7777,
    linkName: cString(block.subarray(157, 257)),
  };
}

/** PAX records: `<len> <key>=<value>\n`, each length covering the whole record. */
function parsePax(data: Buffer): Map<string, string> {
  const records = new Map<string, string>();
  let offset = 0;
  while (offset < data.length) {
    const space = data.indexOf(0x20, offset);
    if (space < 0) fail("pax", "malformed PAX record");
    const lengthText = data.subarray(offset, space).toString("latin1");
    if (!/^[1-9][0-9]*$/.test(lengthText)) fail("pax", "malformed PAX record length");
    const length = Number(lengthText);
    const end = offset + length;
    if (end > data.length || data[end - 1] !== 0x0a) fail("pax", "malformed PAX record");
    const record = decodeUtf8(data.subarray(space + 1, end - 1), "PAX record");
    const eq = record.indexOf("=");
    if (eq <= 0) fail("pax", "malformed PAX record");
    records.set(record.slice(0, eq), record.slice(eq + 1));
    offset = end;
  }
  return records;
}

/** Strips the prefix and validates what is left; null for the prefix directory itself. */
function entryPath(raw: string, prefix: string, isDirectory: boolean): string | null {
  if (/[\u0000-\u001f\u007f\\:]/.test(raw)) fail("entry_path", "entry name holds a control character, backslash or colon");
  if (raw.startsWith("/")) fail("entry_path", "absolute entry name");
  let name = raw;
  if (name.endsWith("/")) {
    if (!isDirectory) fail("entry_path", "file entry name ends in a slash");
    name = name.slice(0, -1);
  }
  if (`${name}/` === prefix) {
    if (!isDirectory) fail("entry_path", "file entry named like the package directory");
    return null;
  }
  if (!name.startsWith(prefix)) fail("entry_path", "entry outside the package directory");
  const rest = name.slice(prefix.length);
  for (const segment of rest.split("/")) {
    if (segment === "" || segment === "." || segment === "..") fail("entry_path", "empty, '.' or '..' path segment");
  }
  return rest;
}

/**
 * Reads a strict npm-shaped tar.gz from `source`, calling `onEntry` for each
 * file and directory (in archive order, prefix stripped). A file's bytes go to
 * the sink onEntry returns, chunk by chunk; the sink is closed after the last
 * one. Throws StrictTarError for any refused shape; a sink's own error passes
 * through. Returns every entry with its size and (files) sha256.
 */
export class StrictTarReader {
  private readonly prefix: string;

  constructor(private readonly limits: StrictTarLimits) {
    const prefix = limits.stripPrefix ?? "package/";
    if (!prefix.endsWith("/") || prefix.startsWith("/") || prefix.split("/").slice(0, -1).some((s) => s === "" || s === "." || s === "..")) {
      throw new Error(`invalid tar prefix: ${prefix}`);
    }
    this.prefix = prefix;
  }

  async read(source: Readable, onEntry: (entry: TarEntry) => Promise<TarEntrySink | undefined> | TarEntrySink | undefined): Promise<ReadTarEntry[]> {
    const gunzip = zlib.createGunzip();
    source.on("error", (err) => gunzip.destroy(err));
    source.pipe(gunzip);
    try {
      return await this.readTar(gunzip as AsyncIterable<Buffer>, onEntry);
    } catch (err) {
      if (err instanceof StrictTarError) throw err;
      const code = (err as { code?: unknown }).code;
      if (code === "Z_DATA_ERROR" && /header/i.test((err as Error).message)) fail("not_gzip", "not a gzip stream");
      if (typeof code === "string" && code.startsWith("Z_")) fail(code === "Z_BUF_ERROR" ? "truncated" : "inflate_failed", "gzip stream is invalid or cut short");
      throw err;
    } finally {
      source.unpipe(gunzip);
      gunzip.destroy();
      source.destroy();
    }
  }

  private async readTar(stream: AsyncIterable<Buffer>, onEntry: Parameters<StrictTarReader["read"]>[1]): Promise<ReadTarEntry[]> {
    const source = new ByteSource(stream, this.limits.maxTotalBytes);
    const entries: ReadTarEntry[] = [];
    const seen = new Map<string, "file" | "directory">();
    let paxPath: string | undefined;
    let longName: string | undefined;
    let pendingMeta = false;

    for (;;) {
      const block = await source.read(BLOCK);
      if (!block) fail("truncated", "archive ends without an end-of-archive block");
      if (block.every((b) => b === 0)) {
        if (pendingMeta) fail("header", "PAX or long-name record with no entry after it");
        await this.readTrailer(source);
        return entries;
      }
      const header = parseHeader(block);
      const padded = Math.ceil(header.size / BLOCK) * BLOCK;

      if (header.type === TYPE_PAX || header.type === TYPE_GNU_LONG_NAME) {
        if (header.size > MAX_META_SIZE) fail("pax", "oversized PAX or long-name record");
        const data = (await source.read(padded)) ?? fail("truncated", "archive ends inside a record");
        const body = data.subarray(0, header.size);
        if (header.type === TYPE_PAX) {
          for (const [key, value] of parsePax(body)) {
            if (key === "path") paxPath = value;
            else if (key === "linkpath") fail("link", "PAX linkpath");
            else if (!PAX_IGNORED_KEYS.has(key)) fail("pax", `PAX key ${JSON.stringify(key.slice(0, 40))}`);
          }
        } else {
          longName = decodeUtf8(cString(body), "long name");
        }
        pendingMeta = true;
        continue;
      }
      if (LINK_TYPES.has(header.type)) fail("link", header.type === "2" ? "symbolic link" : "hard link");
      const isFile = header.type === TYPE_FILE || header.type === TYPE_FILE_OLD;
      const isDirectory = header.type === TYPE_DIRECTORY;
      if (!isFile && !isDirectory) fail("entry_type", `entry type ${JSON.stringify(header.type)}`);
      if (header.linkName.length > 0) fail("link", "link name on a file or directory");
      if (isDirectory && header.size !== 0) fail("header", "directory with data");

      const rawName = paxPath ?? longName ?? header.name;
      paxPath = undefined;
      longName = undefined;
      pendingMeta = false;
      const rel = entryPath(rawName, this.prefix, isDirectory);
      if (rel === null) continue; // `package/` itself
      if (entries.length + 1 > this.limits.maxEntries) fail("too_many_entries", `more than ${this.limits.maxEntries} entries`);
      this.claim(seen, rel, isFile ? "file" : "directory");

      const entry: TarEntry = {
        path: rel,
        type: isFile ? "file" : "directory",
        size: header.size,
        mode: header.mode,
        executable: isFile && (header.mode & 0o111) !== 0,
      };
      if (isDirectory) {
        await onEntry(entry);
        entries.push(entry);
        continue;
      }
      const sink = await onEntry(entry);
      const hash = createHash("sha256");
      try {
        for await (const piece of source.stream(header.size)) {
          hash.update(piece);
          if (sink) await sink.write(piece);
        }
      } finally {
        if (sink) await sink.close();
      }
      if (padded > header.size && !(await source.read(padded - header.size))) fail("truncated", "archive ends inside padding");
      entries.push({ ...entry, sha256: hash.digest("hex") });
    }
  }

  /** No path twice, and nothing below a file. Directories may repeat implicitly (as parents). */
  private claim(seen: Map<string, "file" | "directory">, rel: string, type: "file" | "directory"): void {
    if (seen.has(rel)) fail("duplicate_entry", "path appears twice");
    const segments = rel.split("/");
    for (let i = 1; i < segments.length; i += 1) {
      const parent = segments.slice(0, i).join("/");
      const kind = seen.get(parent);
      if (kind === "file") fail("duplicate_entry", "entry below a file");
      if (!kind) seen.set(parent, "directory");
    }
    seen.set(rel, type);
  }

  /** After the first zero block: only zeros (the second end block and record padding) to the end. */
  private async readTrailer(source: ByteSource): Promise<void> {
    for await (const piece of source.drain()) {
      if (!piece.every((b) => b === 0)) fail("trailing_data", "data after the end-of-archive block");
    }
  }
}

/**
 * Extracts a strict npm tarball into `destDir` (which must exist and be
 * empty; the caller's own staging dir). Directories 0755, files 0644 created
 * exclusively, never through a link; execute bits are reported, not applied.
 * On failure everything written below `destDir` is removed.
 */
export async function extractStrictTarGz(
  archivePath: string,
  destDir: string,
  limits: StrictTarLimits,
  io: { open: (target: string) => Promise<ExtractFileHandle> } = { open: (target) => open(target, "wx", 0o644) },
): Promise<ReadTarEntry[]> {
  const reader = new StrictTarReader(limits);
  try {
    return await reader.read(createReadStream(archivePath, { highWaterMark: 1 << 20 }), async (entry) => {
      const target = path.join(destDir, ...entry.path.split("/"));
      if (entry.type === "directory") {
        await mkdir(target, { recursive: true, mode: 0o755 });
        return undefined;
      }
      await mkdir(path.dirname(target), { recursive: true, mode: 0o755 });
      const fh = await io.open(target);
      return {
        write: (chunk) => writeFully(fh, chunk),
        close: () => fh.close(),
      };
    });
  } catch (err) {
    await emptyDir(destDir);
    throw err;
  }
}

/** The part of a file handle extraction uses (a test can make writes short). */
export interface ExtractFileHandle {
  write(buffer: Uint8Array, offset: number, length: number): Promise<{ bytesWritten: number }>;
  close(): Promise<void>;
}

/**
 * A write can be short (a disk filling up): keep writing the rest, and fail
 * when no progress is made, so a file is never left shorter than its entry
 * while the entry's hash (taken from the archive bytes) still matches.
 */
async function writeFully(fh: ExtractFileHandle, chunk: Uint8Array): Promise<void> {
  let offset = 0;
  while (offset < chunk.length) {
    const { bytesWritten } = await fh.write(chunk, offset, chunk.length - offset);
    if (bytesWritten <= 0) fail("write_failed", "a file write made no progress");
    offset += bytesWritten;
  }
}

async function emptyDir(dir: string): Promise<void> {
  const names = await readdir(dir).catch(() => [] as string[]);
  await Promise.all(names.map((name) => rm(path.join(dir, name), { recursive: true, force: true }).catch(() => {})));
}
