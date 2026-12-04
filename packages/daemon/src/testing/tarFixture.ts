// A tiny npm-shaped tar.gz writer for tests (ustar headers, gzip): regular
// files, directories, and the shapes a strict reader must refuse (links,
// traversal names). Not for production use.
import zlib from "node:zlib";

export interface TarFixtureEntry {
  /** Full name in the archive, e.g. `package/index.js` or `package/../evil`. */
  name: string;
  data?: Buffer | string;
  mode?: number;
  /** ustar type flag: "0" file (default), "5" directory, "2" symlink, "1" hard link. */
  type?: string;
  linkName?: string;
}

function header(entry: TarFixtureEntry, size: number): Buffer {
  const block = Buffer.alloc(512);
  block.write(entry.name, 0, 100, "utf8");
  block.write(`${(entry.mode ?? 0o644).toString(8).padStart(7, "0")}\0`, 100, "latin1");
  block.write("0000000\0", 108, "latin1");
  block.write("0000000\0", 116, "latin1");
  block.write(`${size.toString(8).padStart(11, "0")}\0`, 124, "latin1");
  block.write("00000000000\0", 136, "latin1");
  block.write(entry.type ?? "0", 156, "latin1");
  if (entry.linkName) block.write(entry.linkName, 157, 100, "utf8");
  block.write("ustar\x0000", 257, "latin1");
  block.fill(0x20, 148, 156);
  let sum = 0;
  for (const b of block) sum += b;
  block.write(`${sum.toString(8).padStart(6, "0")}\0 `, 148, "latin1");
  return block;
}

/** The tar stream (uncompressed) of `entries`, with the two end blocks. */
export function buildTar(entries: readonly TarFixtureEntry[]): Buffer {
  const parts: Buffer[] = [];
  for (const entry of entries) {
    const data = entry.data === undefined ? Buffer.alloc(0) : Buffer.isBuffer(entry.data) ? entry.data : Buffer.from(entry.data);
    parts.push(header(entry, data.length), data, Buffer.alloc((512 - (data.length % 512)) % 512));
  }
  parts.push(Buffer.alloc(1024));
  return Buffer.concat(parts);
}

export function buildTarGz(entries: readonly TarFixtureEntry[]): Buffer {
  return zlib.gzipSync(buildTar(entries));
}
