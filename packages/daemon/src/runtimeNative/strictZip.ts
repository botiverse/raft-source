// A small, strict reader for the one archive shape the pinned native runtime
// zips have: exactly one entry with a known name and size, stored or
// deflated, unencrypted, no ZIP64, nothing before or between the records the
// layout needs. Anything else is refused rather than interpreted: the zip's
// sha256 is pinned and checked before this runs, so strictness here is the
// second line, not the first.
//
// The entry name is compared byte-for-byte with the expected name and never
// used as a path, so there is no traversal to guard against. The entry is
// streamed (read range -> inflateRaw -> size bound + CRC32 + sha256 -> file),
// never held in memory, so a 180 MB binary does not block the event loop.
import { createHash } from "node:crypto";
import { createWriteStream } from "node:fs";
import { open, unlink, type FileHandle } from "node:fs/promises";
import { Transform, type TransformCallback } from "node:stream";
import { pipeline } from "node:stream/promises";
import zlib from "node:zlib";

const EOCD_SIGNATURE = 0x06054b50;
const ZIP64_EOCD_LOCATOR_SIGNATURE = 0x07064b50;
const CENTRAL_HEADER_SIGNATURE = 0x02014b50;
const LOCAL_HEADER_SIGNATURE = 0x04034b50;
const EOCD_SIZE = 22;
const CENTRAL_HEADER_SIZE = 46;
const LOCAL_HEADER_SIZE = 30;
const MAX_COMMENT = 0xffff;
const ZIP64_EXTRA_ID = 0x0001;
/** General-purpose flags: bit 0 encrypted, bit 6 strong encryption, bit 13 encrypted central directory. */
const ENCRYPTION_FLAGS = 0x0001 | 0x0040 | 0x2000;
/** Bit 3: sizes and CRC follow the data in a data descriptor (the local header may hold zeros). */
const DATA_DESCRIPTOR_FLAG = 0x0008;
const METHOD_STORED = 0;
const METHOD_DEFLATED = 8;

export type StrictZipErrorCode =
  | "not_a_zip"
  | "zip64"
  | "multi_disk"
  | "entry_count"
  | "entry_name"
  | "encrypted"
  | "method"
  | "size_mismatch"
  | "layout"
  | "oversize"
  | "truncated"
  | "crc_mismatch"
  | "inflate_failed";

export class StrictZipError extends Error {
  constructor(readonly code: StrictZipErrorCode, message: string) {
    super(message);
    this.name = "StrictZipError";
  }
}

export interface ZipEntryExpectation {
  /** The one entry's exact name (byte-for-byte, UTF-8). */
  name: string;
  /** The declared and actual uncompressed size the entry must have. */
  uncompressedSize: number;
}

export interface ExtractedZipEntry {
  size: number;
  sha256: string;
  crc32: number;
}

interface CentralEntry {
  flags: number;
  method: number;
  crc32: number;
  compressedSize: number;
  uncompressedSize: number;
  localHeaderOffset: number;
}

function fail(code: StrictZipErrorCode, message: string): never {
  throw new StrictZipError(code, message);
}

async function readExactly(fh: FileHandle, position: number, length: number): Promise<Buffer> {
  const buffer = Buffer.alloc(length);
  let offset = 0;
  while (offset < length) {
    const { bytesRead } = await fh.read(buffer, offset, length - offset, position + offset);
    if (bytesRead === 0) fail("layout", "unexpected end of archive");
    offset += bytesRead;
  }
  return buffer;
}

function assertNoZip64Extra(extra: Buffer): void {
  let offset = 0;
  while (offset < extra.length) {
    if (offset + 4 > extra.length) fail("layout", "malformed extra field");
    const id = extra.readUInt16LE(offset);
    const size = extra.readUInt16LE(offset + 2);
    if (id === ZIP64_EXTRA_ID) fail("zip64", "ZIP64 extra field");
    offset += 4 + size;
    if (offset > extra.length) fail("layout", "malformed extra field");
  }
}

async function readCentralEntry(fh: FileHandle, archiveSize: number, expected: ZipEntryExpectation): Promise<{ entry: CentralEntry; cdOffset: number }> {
  if (archiveSize < EOCD_SIZE) fail("not_a_zip", "archive too small");
  const tailLength = Math.min(archiveSize, EOCD_SIZE + MAX_COMMENT);
  const tailStart = archiveSize - tailLength;
  const tail = await readExactly(fh, tailStart, tailLength);

  // The EOCD whose comment runs exactly to the end of the file.
  let eocdIndex = -1;
  for (let i = tailLength - EOCD_SIZE; i >= 0; i -= 1) {
    if (tail.readUInt32LE(i) === EOCD_SIGNATURE && i + EOCD_SIZE + tail.readUInt16LE(i + 20) === tailLength) {
      eocdIndex = i;
      break;
    }
  }
  if (eocdIndex < 0) fail("not_a_zip", "no end of central directory record");
  const eocdOffset = tailStart + eocdIndex;

  if (eocdOffset >= 20) {
    const locator = await readExactly(fh, eocdOffset - 20, 4);
    if (locator.readUInt32LE(0) === ZIP64_EOCD_LOCATOR_SIGNATURE) fail("zip64", "ZIP64 end of central directory locator");
  }

  const disk = tail.readUInt16LE(eocdIndex + 4);
  const cdDisk = tail.readUInt16LE(eocdIndex + 6);
  const entriesOnDisk = tail.readUInt16LE(eocdIndex + 8);
  const entriesTotal = tail.readUInt16LE(eocdIndex + 10);
  const cdSize = tail.readUInt32LE(eocdIndex + 12);
  const cdOffset = tail.readUInt32LE(eocdIndex + 16);
  if (entriesOnDisk === 0xffff || entriesTotal === 0xffff || cdSize === 0xffffffff || cdOffset === 0xffffffff) {
    fail("zip64", "ZIP64 marker in end of central directory");
  }
  if (disk !== 0 || cdDisk !== 0) fail("multi_disk", "multi-disk archive");
  if (entriesOnDisk !== 1 || entriesTotal !== 1) fail("entry_count", `expected 1 entry, found ${entriesTotal}`);
  if (cdOffset + cdSize !== eocdOffset) fail("layout", "central directory does not end at the end record");
  if (cdSize < CENTRAL_HEADER_SIZE || cdSize > CENTRAL_HEADER_SIZE + 3 * 0xffff) fail("layout", "central directory size");

  const cd = await readExactly(fh, cdOffset, cdSize);
  if (cd.readUInt32LE(0) !== CENTRAL_HEADER_SIGNATURE) fail("layout", "central directory header signature");
  const flags = cd.readUInt16LE(8);
  const method = cd.readUInt16LE(10);
  const crc32 = cd.readUInt32LE(16);
  const compressedSize = cd.readUInt32LE(20);
  const uncompressedSize = cd.readUInt32LE(24);
  const nameLength = cd.readUInt16LE(28);
  const extraLength = cd.readUInt16LE(30);
  const commentLength = cd.readUInt16LE(32);
  const diskStart = cd.readUInt16LE(34);
  const localHeaderOffset = cd.readUInt32LE(42);
  // Exactly one header fills the directory: a second entry cannot hide behind the count.
  if (CENTRAL_HEADER_SIZE + nameLength + extraLength + commentLength !== cdSize) fail("entry_count", "central directory holds more than one header");
  if ((flags & ENCRYPTION_FLAGS) !== 0) fail("encrypted", "encrypted entry");
  if (method !== METHOD_STORED && method !== METHOD_DEFLATED) fail("method", `compression method ${method}`);
  if (compressedSize === 0xffffffff || uncompressedSize === 0xffffffff || localHeaderOffset === 0xffffffff) fail("zip64", "ZIP64 marker in central header");
  assertNoZip64Extra(cd.subarray(CENTRAL_HEADER_SIZE + nameLength, CENTRAL_HEADER_SIZE + nameLength + extraLength));
  if (diskStart !== 0) fail("multi_disk", "entry on another disk");
  const name = cd.subarray(CENTRAL_HEADER_SIZE, CENTRAL_HEADER_SIZE + nameLength);
  if (!name.equals(Buffer.from(expected.name, "utf8"))) fail("entry_name", "unexpected entry name");
  if (uncompressedSize !== expected.uncompressedSize) fail("size_mismatch", "declared size differs from the expected size");
  if (method === METHOD_STORED && compressedSize !== uncompressedSize) fail("layout", "stored entry with differing sizes");
  if (compressedSize === 0) fail("layout", "empty entry data");

  return { entry: { flags, method, crc32, compressedSize, uncompressedSize, localHeaderOffset }, cdOffset };
}

async function locateEntryData(fh: FileHandle, entry: CentralEntry, cdOffset: number, expected: ZipEntryExpectation): Promise<number> {
  if (entry.localHeaderOffset + LOCAL_HEADER_SIZE > cdOffset) fail("layout", "local header outside the data area");
  const local = await readExactly(fh, entry.localHeaderOffset, LOCAL_HEADER_SIZE);
  if (local.readUInt32LE(0) !== LOCAL_HEADER_SIGNATURE) fail("layout", "local header signature");
  const flags = local.readUInt16LE(6);
  const method = local.readUInt16LE(8);
  const crc32 = local.readUInt32LE(14);
  const compressedSize = local.readUInt32LE(18);
  const uncompressedSize = local.readUInt32LE(22);
  const nameLength = local.readUInt16LE(26);
  const extraLength = local.readUInt16LE(28);
  if ((flags & ENCRYPTION_FLAGS) !== 0) fail("encrypted", "encrypted entry");
  if (method !== entry.method) fail("layout", "local and central methods differ");
  const descriptor = (flags & DATA_DESCRIPTOR_FLAG) !== 0;
  // Without a data descriptor the local values must match; with one they may be zero.
  const matches = (value: number, central: number) => value === central || (descriptor && value === 0);
  if (!matches(crc32, entry.crc32) || !matches(compressedSize, entry.compressedSize) || !matches(uncompressedSize, entry.uncompressedSize)) {
    fail("layout", "local and central sizes or CRC differ");
  }
  const dataStart = entry.localHeaderOffset + LOCAL_HEADER_SIZE + nameLength + extraLength;
  if (dataStart + entry.compressedSize > cdOffset) fail("layout", "entry data overlaps the central directory");
  const variable = await readExactly(fh, entry.localHeaderOffset + LOCAL_HEADER_SIZE, nameLength + extraLength);
  if (!variable.subarray(0, nameLength).equals(Buffer.from(expected.name, "utf8"))) fail("entry_name", "local name differs");
  assertNoZip64Extra(variable.subarray(nameLength));
  return dataStart;
}

/** Bounds, CRC32s and hashes the entry's bytes as they pass. */
class EntryMeter extends Transform {
  size = 0;
  crc = 0;
  private readonly hash = createHash("sha256");

  constructor(private readonly limit: number) {
    super();
  }

  override _transform(chunk: Buffer, _encoding: BufferEncoding, callback: TransformCallback): void {
    this.size += chunk.length;
    if (this.size > this.limit) {
      callback(new StrictZipError("oversize", "entry inflates past its declared size"));
      return;
    }
    this.crc = zlib.crc32(chunk, this.crc);
    this.hash.update(chunk);
    callback(null, chunk);
  }

  digest(): string {
    return this.hash.digest("hex");
  }
}

/**
 * Checks the archive is exactly one entry named `expected.name` of
 * `expected.uncompressedSize` bytes, and writes it to `destPath` (created
 * exclusively, mode 0600; the caller sets the final mode and renames).
 * Throws StrictZipError for any other shape, an oversize or short entry, or a
 * CRC mismatch; `destPath` is removed on failure.
 */
export async function extractSingleZipEntry(zipPath: string, expected: ZipEntryExpectation, destPath: string): Promise<ExtractedZipEntry> {
  const fh = await open(zipPath, "r");
  let wroteDest = false;
  try {
    const { size: archiveSize } = await fh.stat();
    const { entry, cdOffset } = await readCentralEntry(fh, archiveSize, expected);
    const dataStart = await locateEntryData(fh, entry, cdOffset, expected);

    const meter = new EntryMeter(expected.uncompressedSize);
    const source = fh.createReadStream({ start: dataStart, end: dataStart + entry.compressedSize - 1, autoClose: false, highWaterMark: 1 << 20 });
    wroteDest = true;
    const sink = createWriteStream(destPath, { flags: "wx", mode: 0o600 });
    try {
      if (entry.method === METHOD_DEFLATED) {
        // The streaming inflater has no output cap of its own (maxOutputLength
        // binds only the one-shot calls): the meter right after it is the bound.
        await pipeline(source, zlib.createInflateRaw(), meter, sink);
      } else {
        await pipeline(source, meter, sink);
      }
    } catch (err) {
      if (err instanceof StrictZipError) throw err;
      const code = (err as { code?: unknown }).code;
      if (typeof code === "string" && code.startsWith("Z_")) fail("inflate_failed", "deflate stream is invalid");
      throw err;
    }
    if (meter.size !== expected.uncompressedSize) fail("truncated", "entry is shorter than its declared size");
    if (meter.crc >>> 0 !== entry.crc32) fail("crc_mismatch", "CRC32 differs from the central directory");
    return { size: meter.size, sha256: meter.digest(), crc32: meter.crc >>> 0 };
  } catch (err) {
    if (wroteDest) await unlink(destPath).catch(() => {});
    throw err;
  } finally {
    await fh.close().catch(() => {});
  }
}
