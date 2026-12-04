import { createHash } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { buildZip, type FixtureEntry } from "../testing/zipFixture";
import { extractSingleZipEntry, StrictZipError } from "./strictZip";

const DATA = Buffer.from("#!/bin/sh\necho kimi\n".repeat(200));
const EXPECT = { name: "kimi", uncompressedSize: DATA.length };

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(path.join(tmpdir(), "strict-zip-"));
});
afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

function writeZip(zip: Buffer): string {
  const file = path.join(dir, "fixture.zip");
  writeFileSync(file, zip);
  return file;
}

async function extract(entries: FixtureEntry[] | Buffer, expected = EXPECT) {
  const zip = writeZip(Buffer.isBuffer(entries) ? entries : buildZip(entries));
  return extractSingleZipEntry(zip, expected, path.join(dir, "out"));
}

async function expectCode(entries: FixtureEntry[] | Buffer, code: string, expected = EXPECT): Promise<void> {
  const error = await extract(entries, expected).then(() => null, (err: unknown) => err);
  expect(error).toBeInstanceOf(StrictZipError);
  expect((error as StrictZipError).code).toBe(code);
  expect(existsSync(path.join(dir, "out"))).toBe(false);
}

describe("extractSingleZipEntry", () => {
  it.each([0, 8] as const)("writes the one entry (method %i) and reports its sha256", async (method) => {
    const result = await extract([{ name: "kimi", data: DATA, method }]);
    expect(readFileSync(path.join(dir, "out")).equals(DATA)).toBe(true);
    expect(result).toEqual({ size: DATA.length, sha256: createHash("sha256").update(DATA).digest("hex"), crc32: expect.any(Number) });
  });

  it("refuses two entries", async () => {
    await expectCode([{ name: "kimi", data: DATA }, { name: "other", data: DATA }], "entry_count");
  });

  it("refuses a second header hidden behind a count of one", async () => {
    const two = buildZip([{ name: "kimi", data: DATA }, { name: "kimi", data: DATA }]);
    // Patch both EOCD counts to 1: the directory still holds two headers.
    two.writeUInt16LE(1, two.length - 22 + 8);
    two.writeUInt16LE(1, two.length - 22 + 10);
    await expectCode(two, "entry_count");
  });

  it("refuses a different name", async () => {
    await expectCode([{ name: "../kimi", data: DATA }], "entry_name");
    await expectCode([{ name: "kimi.exe", data: DATA }], "entry_name");
  });

  it("refuses a declared size other than the expected one", async () => {
    await expectCode([{ name: "kimi", data: DATA }], "size_mismatch", { name: "kimi", uncompressedSize: DATA.length + 1 });
  });

  it("refuses a CRC that does not match the data", async () => {
    await expectCode([{ name: "kimi", data: DATA, crc32: 0x12345678 }], "crc_mismatch");
  });

  it("refuses the encryption flag", async () => {
    await expectCode([{ name: "kimi", data: DATA, flags: 0x0001 }], "encrypted");
  });

  it("refuses an entry that inflates past its declared size", async () => {
    const bigger = Buffer.concat([DATA, Buffer.alloc(1 << 16)]);
    await expectCode([{ name: "kimi", data: DATA, compressed: (await import("node:zlib")).deflateRawSync(bigger) }], "oversize");
  });

  it("refuses an entry that inflates short of its declared size", async () => {
    await expectCode([{ name: "kimi", data: DATA, compressed: (await import("node:zlib")).deflateRawSync(DATA.subarray(10)) }], "truncated");
  });

  it("refuses other methods, ZIP64 extras and non-zips", async () => {
    const bzip = buildZip([{ name: "kimi", data: DATA, method: 0 }]);
    bzip.writeUInt16LE(12, bzip.length - 22 - 46 - 4 + 10);
    await expectCode(bzip, "method");
    const zip64Extra = Buffer.alloc(8);
    zip64Extra.writeUInt16LE(0x0001, 0);
    zip64Extra.writeUInt16LE(4, 2);
    await expectCode([{ name: "kimi", data: DATA, centralExtra: zip64Extra }], "zip64");
    await expectCode(Buffer.from("not a zip at all, just some bytes"), "not_a_zip");
  });
});
