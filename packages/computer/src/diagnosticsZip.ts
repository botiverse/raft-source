// A minimal ZIP writer for the diagnostics bundle (#132): DEFLATE entries, a
// central directory, no ZIP64, no encryption. Enough for a bundle the user can
// double-click open on Windows/macOS and attach to a support report, without a
// new dependency. Sizes are bounded far below the 4 GiB ZIP32 limit by the
// bundle caps in diagnosticsExport.ts.
import { crc32, deflateRawSync } from "node:zlib";

export interface ZipEntryInput {
  /** Forward-slash path inside the archive; no leading slash, no `..`. */
  name: string;
  data: Buffer;
  modifiedAt: Date;
}

export interface PreparedZipEntry {
  name: Buffer;
  crc: number;
  compressed: Buffer;
  uncompressedSize: number;
  dosTime: number;
  dosDate: number;
}

/** Compress one entry up front, so the caller can budget the compressed size. */
export function prepareZipEntry(entry: ZipEntryInput): PreparedZipEntry {
  if (entry.name.length === 0 || entry.name.startsWith("/") || entry.name.split("/").includes("..")) {
    throw new Error(`invalid zip entry name: ${JSON.stringify(entry.name)}`);
  }
  const d = entry.modifiedAt;
  // DOS time has no zone; by convention it is the local time, which is what
  // Explorer and Archive Utility show.
  const year = Math.max(1980, d.getFullYear());
  return {
    name: Buffer.from(entry.name, "utf8"),
    crc: crc32(entry.data) >>> 0,
    compressed: deflateRawSync(entry.data),
    uncompressedSize: entry.data.byteLength,
    dosTime: (d.getHours() << 11) | (d.getMinutes() << 5) | Math.floor(d.getSeconds() / 2),
    dosDate: ((year - 1980) << 9) | ((d.getMonth() + 1) << 5) | d.getDate(),
  };
}

/** Bytes this entry adds to the archive (local header + data + central record). */
export function zipEntryArchiveBytes(entry: PreparedZipEntry): number {
  return 30 + entry.name.length + entry.compressed.length + 46 + entry.name.length;
}

export const ZIP_END_RECORD_BYTES = 22;

const UTF8_FLAG = 0x0800;
const DEFLATE = 8;

export function buildZip(entries: readonly PreparedZipEntry[]): Buffer {
  const chunks: Buffer[] = [];
  const central: Buffer[] = [];
  let offset = 0;
  for (const e of entries) {
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4); // version needed
    local.writeUInt16LE(UTF8_FLAG, 6);
    local.writeUInt16LE(DEFLATE, 8);
    local.writeUInt16LE(e.dosTime, 10);
    local.writeUInt16LE(e.dosDate, 12);
    local.writeUInt32LE(e.crc, 14);
    local.writeUInt32LE(e.compressed.length, 18);
    local.writeUInt32LE(e.uncompressedSize, 22);
    local.writeUInt16LE(e.name.length, 26);
    local.writeUInt16LE(0, 28);
    chunks.push(local, e.name, e.compressed);

    const record = Buffer.alloc(46);
    record.writeUInt32LE(0x02014b50, 0);
    record.writeUInt16LE(20, 4); // version made by (MS-DOS attrs, no Unix mode)
    record.writeUInt16LE(20, 6);
    record.writeUInt16LE(UTF8_FLAG, 8);
    record.writeUInt16LE(DEFLATE, 10);
    record.writeUInt16LE(e.dosTime, 12);
    record.writeUInt16LE(e.dosDate, 14);
    record.writeUInt32LE(e.crc, 16);
    record.writeUInt32LE(e.compressed.length, 20);
    record.writeUInt32LE(e.uncompressedSize, 24);
    record.writeUInt16LE(e.name.length, 28);
    // extra, comment, disk start, internal attrs, external attrs: all 0
    record.writeUInt32LE(offset, 42);
    central.push(record, e.name);

    offset += local.length + e.name.length + e.compressed.length;
  }
  const centralSize = central.reduce((sum, b) => sum + b.length, 0);
  const end = Buffer.alloc(ZIP_END_RECORD_BYTES);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(entries.length, 8);
  end.writeUInt16LE(entries.length, 10);
  end.writeUInt32LE(centralSize, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...chunks, ...central, end]);
}
