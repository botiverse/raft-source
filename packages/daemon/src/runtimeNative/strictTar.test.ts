import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { Readable } from "node:stream";
import zlib from "node:zlib";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { open } from "node:fs/promises";
import { extractStrictTarGz, StrictTarError, StrictTarReader, type ExtractFileHandle, type StrictTarLimits } from "./strictTar";

// A tiny ustar writer: just enough to build every shape the reader must accept or refuse.
interface HeaderSpec {
  name: string;
  type?: string;
  data?: Buffer;
  mode?: number;
  linkName?: string;
  prefix?: string;
  /** Declared size, when it should differ from data.length. */
  size?: number;
  magic?: "ustar" | "gnu" | "none";
  badChecksum?: boolean;
}

function header(spec: HeaderSpec): Buffer {
  const block = Buffer.alloc(512);
  block.write(spec.name, 0, 100, "utf8");
  block.write(`${(spec.mode ?? 0o644).toString(8).padStart(7, "0")}\0`, 100, "latin1");
  block.write("0000000\0", 108, "latin1");
  block.write("0000000\0", 116, "latin1");
  block.write(`${(spec.size ?? spec.data?.length ?? 0).toString(8).padStart(11, "0")}\0`, 124, "latin1");
  block.write("00000000000\0", 136, "latin1");
  block.write(spec.type ?? "0", 156, "latin1");
  if (spec.linkName) block.write(spec.linkName, 157, 100, "utf8");
  const magic = spec.magic ?? "ustar";
  if (magic === "ustar") block.write("ustar\x0000", 257, "latin1");
  if (magic === "gnu") block.write("ustar  \x00", 257, "latin1");
  if (spec.prefix) block.write(spec.prefix, 345, 155, "utf8");
  block.fill(0x20, 148, 156);
  let sum = 0;
  for (const b of block) sum += b;
  if (spec.badChecksum) sum += 1;
  block.write(`${sum.toString(8).padStart(6, "0")}\0 `, 148, "latin1");
  return block;
}

function entry(spec: HeaderSpec): Buffer {
  const data = spec.data ?? Buffer.alloc(0);
  const padding = Buffer.alloc((512 - (data.length % 512)) % 512);
  return Buffer.concat([header(spec), data, padding]);
}

const file = (name: string, data: Buffer | string, extra: Partial<HeaderSpec> = {}) =>
  entry({ name, data: Buffer.isBuffer(data) ? data : Buffer.from(data), ...extra });
const dir = (name: string) => entry({ name, type: "5", mode: 0o755 });

function pax(records: Record<string, string>): Buffer {
  const body = Buffer.concat(
    Object.entries(records).map(([key, value]) => {
      const rest = ` ${key}=${value}\n`;
      let length = Buffer.byteLength(rest) + 1;
      while (String(length).length + Buffer.byteLength(rest) !== length) length += 1;
      return Buffer.from(`${length}${rest}`);
    }),
  );
  return entry({ name: "PaxHeader", type: "x", data: body });
}

const END = Buffer.alloc(1024);
const tar = (...parts: Buffer[]) => Buffer.concat([...parts, END]);
const gz = (buffer: Buffer) => zlib.gzipSync(buffer);
const sha256 = (data: Buffer | string) => createHash("sha256").update(data).digest("hex");

const LIMITS: StrictTarLimits = { maxEntries: 100, maxTotalBytes: 1 << 20 };

async function read(archive: Buffer, limits: StrictTarLimits = LIMITS) {
  const reader = new StrictTarReader(limits);
  const seen: Record<string, Buffer> = {};
  const entries = await reader.read(Readable.from([archive]), (e) => {
    if (e.type === "directory") return undefined;
    const chunks: Buffer[] = [];
    return { write: (c) => void chunks.push(c), close: () => void (seen[e.path] = Buffer.concat(chunks)) };
  });
  return { entries, seen };
}

async function expectCode(archive: Buffer, code: string, limits: StrictTarLimits = LIMITS): Promise<void> {
  const error = await read(archive, limits).then(() => null, (err: unknown) => err);
  expect(error).toBeInstanceOf(StrictTarError);
  expect((error as StrictTarError).code).toBe(code);
}

describe("StrictTarReader", () => {
  it("reads an npm-shaped tarball: prefix stripped, files streamed and hashed, exec bit reported", async () => {
    const big = Buffer.alloc(70_000, 7);
    const { entries, seen } = await read(gz(tar(
      dir("package/"),
      file("package/package.json", '{"name":"x"}'),
      dir("package/bin/"),
      file("package/bin/rg", big, { mode: 0o755 }),
      file("index.js", "export {}", { prefix: "package/dist/esm" }),
      pax({ path: "package/a/very/long/path.js", mtime: "1.5" }),
      file("ignored-short-name", "long"),
      entry({ name: "././@LongLink", type: "L", data: Buffer.from("package/gnu/long.js\0") }),
      file("ignored-too", "gnu", { magic: "gnu" }),
    )));
    expect(entries.map((e) => [e.path, e.type, e.executable])).toEqual([
      ["package.json", "file", false],
      ["bin", "directory", false],
      ["bin/rg", "file", true],
      ["dist/esm/index.js", "file", false],
      ["a/very/long/path.js", "file", false],
      ["gnu/long.js", "file", false],
    ]);
    expect(entries.find((e) => e.path === "bin/rg")).toMatchObject({ size: big.length, mode: 0o755, sha256: sha256(big) });
    expect(seen["bin/rg"]!.equals(big)).toBe(true);
    expect(seen["a/very/long/path.js"]!.toString()).toBe("long");
  });

  it.each([
    ["symlink", "2", "link"],
    ["hard link", "1", "link"],
    ["GNU long link name", "K", "link"],
    ["character device", "3", "entry_type"],
    ["block device", "4", "entry_type"],
    ["FIFO", "6", "entry_type"],
    ["contiguous file", "7", "entry_type"],
    ["PAX global header", "g", "entry_type"],
    ["GNU sparse file", "S", "entry_type"],
  ])("refuses a %s", async (_label, type, code) => {
    await expectCode(gz(tar(entry({ name: "package/x", type, linkName: type === "1" || type === "2" ? "package/y" : undefined }))), code);
  });

  it("refuses a link name on a regular file and a PAX linkpath", async () => {
    await expectCode(gz(tar(file("package/x", "x", { linkName: "/etc/passwd" }))), "link");
    await expectCode(gz(tar(pax({ linkpath: "/etc/passwd" }), file("package/x", "x"))), "link");
  });

  it("refuses unknown PAX keys (size included) and a PAX record with no entry after it", async () => {
    await expectCode(gz(tar(pax({ "SCHILY.xattr.user.x": "1" }), file("package/x", "x"))), "pax");
    await expectCode(gz(tar(pax({ size: "1" }), file("package/x", "x"))), "pax");
    await expectCode(gz(tar(pax({ path: "package/x" }))), "header");
  });

  it.each([
    ["package/../evil", "a '..' segment"],
    ["package/a/../../evil", "a nested '..'"],
    ["package/./x", "a '.' segment"],
    ["package//x", "an empty segment"],
    ["/package/x", "an absolute path"],
    ["/etc/passwd", "an absolute path outside the prefix"],
    ["other/x", "a path outside the prefix"],
    ["package", "the prefix without its slash as a file"],
    ["package/a\\..\\..\\x", "a backslash"],
    ["package/C:x", "a colon"],
    ["package/a\u0001b", "a control character"],
  ])("refuses %s (%s)", async (name) => {
    await expectCode(gz(tar(file(name, "x"))), "entry_path");
  });

  it("refuses '..' and absolute paths smuggled through PAX path and GNU long names", async () => {
    await expectCode(gz(tar(pax({ path: "package/../../evil" }), file("package/ok", "x"))), "entry_path");
    await expectCode(gz(tar(pax({ path: "/etc/cron.d/x" }), file("package/ok", "x"))), "entry_path");
    await expectCode(gz(tar(entry({ name: "././@LongLink", type: "L", data: Buffer.from("package/../x\0") }), file("package/ok", "x"))), "entry_path");
  });

  it("refuses a path twice and a path below a file", async () => {
    await expectCode(gz(tar(file("package/x", "1"), file("package/x", "2"))), "duplicate_entry");
    await expectCode(gz(tar(file("package/x", "1"), file("package/x/y", "2"))), "duplicate_entry");
  });

  it("caps the entry count and the inflated bytes", async () => {
    const three = gz(tar(file("package/a", "a"), file("package/b", "b"), file("package/c", "c")));
    await expect(read(three, { ...LIMITS, maxEntries: 3 })).resolves.toBeDefined();
    await expectCode(three, "too_many_entries", { ...LIMITS, maxEntries: 2 });
    // A bomb: 4 MiB of zeros compresses to a few KiB.
    const bomb = gz(tar(file("package/zeros", Buffer.alloc(4 << 20))));
    expect(bomb.length).toBeLessThan(64 * 1024);
    await expectCode(bomb, "oversize", { ...LIMITS, maxTotalBytes: 1 << 20 });
  });

  it("refuses truncated archives at every layer", async () => {
    const whole = tar(file("package/x", Buffer.alloc(2000, 1)));
    // Tar cut inside an entry's data, then inside a header, then with no end block.
    await expectCode(gz(whole.subarray(0, 1024)), "truncated");
    await expectCode(gz(whole.subarray(0, 512 + 2048 + 100)), "truncated");
    await expectCode(gz(whole.subarray(0, 512 + 2048)), "truncated");
    // Gzip cut short.
    const zipped = gz(whole);
    await expectCode(zipped.subarray(0, zipped.length - 12), "truncated");
  });

  it("refuses bad headers, non-gzip input and data after the end block", async () => {
    await expectCode(gz(tar(file("package/x", "x", { badChecksum: true }))), "header");
    await expectCode(gz(tar(file("package/x", "x", { magic: "none" }))), "header");
    await expectCode(gz(tar(entry({ name: "package/d/", type: "5", data: Buffer.from("x") }))), "header");
    await expectCode(Buffer.from("plain text, not gzip at all"), "not_gzip");
    await expectCode(gz(Buffer.concat([tar(file("package/x", "x")), file("package/hidden", "after the end")])), "trailing_data");
  });
});

describe("extractStrictTarGz", () => {
  let root: string;
  beforeEach(() => {
    root = mkdtempSync(path.join(tmpdir(), "strict-tar-"));
  });
  afterEach(() => {
    rmSync(root, { recursive: true, force: true });
  });

  it("writes files 0644 and dirs 0755 below the destination, leaving exec bits to the caller", async () => {
    const archive = path.join(root, "p.tgz");
    writeFileSync(archive, gz(tar(file("package/package.json", "{}"), file("package/bin/rg", "#!/bin/sh", { mode: 0o755 }))));
    const dest = path.join(root, "out");
    mkdirSync(dest);
    const entries = await extractStrictTarGz(archive, dest, LIMITS);
    expect(entries.find((e) => e.path === "bin/rg")?.executable).toBe(true);
    expect(readFileSync(path.join(dest, "bin", "rg"), "utf8")).toBe("#!/bin/sh");
    if (process.platform !== "win32") {
      const { statSync } = await import("node:fs");
      expect(statSync(path.join(dest, "bin", "rg")).mode & 0o777).toBe(0o644);
      expect(statSync(path.join(dest, "bin")).mode & 0o777).toBe(0o755);
    }
  });

  it("finishes a short write and fails when a write makes no progress", async () => {
    const data = Buffer.alloc(10_000, 7);
    const archive = path.join(root, "p.tgz");
    writeFileSync(archive, gz(tar(file("package/big.bin", data))));
    // At most 1000 bytes per call: the file must still come out whole.
    const shortWrites = async (target: string): Promise<ExtractFileHandle> => {
      const fh = await open(target, "wx", 0o644);
      return {
        write: (buffer, offset, length) => fh.write(buffer, offset, Math.min(length, 1000)),
        close: () => fh.close(),
      };
    };
    const dest = path.join(root, "out");
    mkdirSync(dest);
    const entries = await extractStrictTarGz(archive, dest, LIMITS, { open: shortWrites });
    expect(readFileSync(path.join(dest, "big.bin")).equals(data)).toBe(true);
    expect(entries.find((e) => e.path === "big.bin")?.sha256).toBe(sha256(data));

    // A disk that stops taking bytes: refused, and nothing is left behind.
    const stalls = async (target: string): Promise<ExtractFileHandle> => {
      const fh = await open(target, "wx", 0o644);
      let calls = 0;
      return {
        write: async (buffer, offset, length) => (calls++ === 0 ? fh.write(buffer, offset, Math.min(length, 100)) : { bytesWritten: 0 }),
        close: () => fh.close(),
      };
    };
    const dest2 = path.join(root, "out2");
    mkdirSync(dest2);
    await expect(extractStrictTarGz(archive, dest2, LIMITS, { open: stalls })).rejects.toMatchObject({ code: "write_failed" });
    expect(readdirSync(dest2)).toEqual([]);
  });

  it("removes what it wrote when a later entry is refused", async () => {
    const archive = path.join(root, "p.tgz");
    writeFileSync(archive, gz(tar(file("package/ok/a.js", "a"), entry({ name: "package/evil", type: "2", linkName: "/etc/passwd" }))));
    const dest = path.join(root, "out");
    mkdirSync(dest);
    await expect(extractStrictTarGz(archive, dest, LIMITS)).rejects.toMatchObject({ code: "link" });
    expect(readdirSync(dest)).toEqual([]);
    expect(existsSync(path.join(root, "evil"))).toBe(false);
  });
});
