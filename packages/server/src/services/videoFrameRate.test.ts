import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { VIDEO_INFO_HEAD_BYTES, VIDEO_INFO_MAX_MOOV_BYTES, VIDEO_INFO_MAX_RANGED_READS, readVideoFrameRate } from "./videoFrameRate";

// Tiny real files (16x16, under a second) made with ffmpeg's testsrc; see the fixture names.
const FIXTURES = path.join(path.dirname(fileURLToPath(import.meta.url)), "../test/fixtures/video");

/** An ISO BMFF box. */
function box(type: string, ...payload: Buffer[]): Buffer {
  const body = Buffer.concat(payload);
  const header = Buffer.alloc(8);
  header.writeUInt32BE(8 + body.length, 0);
  header.write(type, 4, "latin1");
  return Buffer.concat([header, body]);
}
const u32 = (...values: number[]) => Buffer.concat(values.map((v) => { const b = Buffer.alloc(4); b.writeUInt32BE(v); return b; }));

/** A moov with one video track: `timescale`, `stts` runs, and the given tkhd. */
function moovWith(timescale: number, runs: Array<[number, number]>, tkhd = box("tkhd", Buffer.alloc(84))): Buffer {
  const hdlr = box("hdlr", u32(0, 0), Buffer.from("vide", "latin1"), Buffer.alloc(13));
  const mdhd = box("mdhd", u32(0, 0, 0, timescale, 0, 0));
  const stts = box("stts", u32(0, runs.length), ...runs.map(([count, delta]) => u32(count, delta)));
  return box("moov", box("trak", tkhd, box("mdia", mdhd, hdlr, box("minf", box("stbl", stts)))));
}
const readOf = (bytes: Buffer) => async (start: number, end: number) => bytes.subarray(start, end + 1);

function fixture(name: string) {
  const bytes = readFileSync(path.join(FIXTURES, name));
  const reads: Array<[number, number]> = [];
  const read = async (start: number, end: number) => {
    reads.push([start, end]);
    return bytes.subarray(start, end + 1);
  };
  return { bytes, read, reads };
}

describe("readVideoFrameRate", () => {
  it.each([
    ["25fps-moov-end.mp4", 25],
    ["30fps-faststart.mp4", 30],
    ["29.97fps.mov", 30000 / 1001],
    ["120fps.mp4", 120],
    ["24fps-fragmented.mp4", 24],
    ["25fps.webm", 25],
  ])("reads %s as %d fps", async (name, expected) => {
    const { bytes, read } = fixture(name);
    expect(await readVideoFrameRate(bytes.length, read)).toBeCloseTo(expected, 6);
  });

  it("finds a moov behind the media data with header reads, not the whole file", async () => {
    const { bytes, read, reads } = fixture("25fps-moov-end.mp4");
    // A head smaller than the first box: every box header and the moov come from ranged reads.
    expect(await readVideoFrameRate(bytes.length, read, { headBytes: 16 })).toBe(25);
    const mdat = bytes.indexOf("mdat", 0, "latin1") - 4;
    const mdatSize = bytes.readUInt32BE(mdat);
    // Nothing inside the media data past its header was read.
    expect(reads.filter(([start, end]) => end >= mdat + 16 && start < mdat + mdatSize)).toEqual([]);
  });

  it("gives null for a file without a video track", async () => {
    const { bytes, read } = fixture("audio-only.m4a");
    expect(await readVideoFrameRate(bytes.length, read)).toBeNull();
  });

  it("gives null for bytes that are no known container", async () => {
    const bytes = Buffer.from("not a video at all, just some text bytes");
    expect(await readVideoFrameRate(bytes.length, async (s, e) => bytes.subarray(s, e + 1))).toBeNull();
  });

  it("does not read a moov over the cap", async () => {
    const header = Buffer.alloc(16);
    header.writeUInt32BE(VIDEO_INFO_MAX_MOOV_BYTES + 1, 0);
    header.write("moov", 4, "latin1");
    const reads: Array<[number, number]> = [];
    const read = async (start: number, end: number) => { reads.push([start, end]); return header.subarray(start, end + 1); };
    expect(await readVideoFrameRate(VIDEO_INFO_MAX_MOOV_BYTES + 100, read)).toBeNull();
    expect(reads).toEqual([[0, VIDEO_INFO_HEAD_BYTES - 1]]);
  });

  it("takes the mean frame duration, so alternating durations give the true rate", async () => {
    // 30 fps in timescale 16000 (ffmpeg from Matroska): 533, 534, 533, ...; the last frame is longer.
    const runs: Array<[number, number]> = [];
    for (let i = 0; i < 300; i++) runs.push([1, i % 3 === 2 ? 534 : 533]);
    runs.push([1, 2000]);
    const file = Buffer.concat([box("ftyp", Buffer.from("isom", "latin1")), moovWith(16000, runs)]);
    const rate = await readVideoFrameRate(file.length, readOf(file));
    expect(rate).toBeCloseTo(30, 3);
    // Timescale 1000: 33, 33, 34.
    const ms = Buffer.concat([box("ftyp"), moovWith(1000, [[200, 33], [100, 34], [1, 33]])]);
    expect(await readVideoFrameRate(ms.length, readOf(ms))).toBeCloseTo(1000 / (100 / 3), 1);
  });

  it("gives null, not an exception, for a malformed box (an empty tkhd)", async () => {
    const file = Buffer.concat([box("ftyp"), moovWith(12800, [], box("tkhd"))]);
    await expect(readVideoFrameRate(file.length, readOf(file))).resolves.toBeNull();
  });

  it("passes a storage failure on", async () => {
    await expect(readVideoFrameRate(100, async () => { throw new Error("storage down"); })).rejects.toThrow("storage down");
  });

  it("reads storage a bounded number of times, however many boxes come before the moov", async () => {
    const free = box("free", Buffer.alloc(32));
    const file = Buffer.concat([box("ftyp"), ...Array.from({ length: 40 }, () => free), moovWith(25, [[10, 1]])]);
    const reads: Array<[number, number]> = [];
    const read = async (start: number, end: number) => { reads.push([start, end]); return file.subarray(start, end + 1); };
    expect(await readVideoFrameRate(file.length, read, { headBytes: 16 })).toBeNull();
    expect(reads.length).toBe(1 + VIDEO_INFO_MAX_RANGED_READS);
    // Within the head it costs nothing.
    expect(await readVideoFrameRate(file.length, readOf(file))).toBe(25);
  });
});

describe("readVideoFrameRate on hostile tables", () => {
  /** A moov of about `bytes` whose video track's stts is packed with one-sample entries. */
  function moovPackedWithStts(bytes: number): Buffer {
    const entries = Math.floor((bytes - 1024) / 8);
    const table = Buffer.alloc(8 + entries * 8);
    table.writeUInt32BE(entries, 4);
    for (let i = 0; i < entries; i++) {
      table.writeUInt32BE(1, 8 + i * 8);
      table.writeUInt32BE(i % 3 === 2 ? 534 : 533, 12 + i * 8);
    }
    const hdlr = box("hdlr", u32(0, 0), Buffer.from("vide", "latin1"), Buffer.alloc(13));
    const mdhd = box("mdhd", u32(0, 0, 0, 16000, 0, 0));
    return box("moov", box("trak", box("tkhd", Buffer.alloc(84)), box("mdia", mdhd, hdlr, box("minf", box("stbl", box("stts", table))))));
  }

  it("streams a 16 MB stts (about 2M entries) without building a table of it", async () => {
    const moov = moovPackedWithStts(VIDEO_INFO_MAX_MOOV_BYTES - 64);
    const file = Buffer.concat([box("ftyp", Buffer.from("isom", "latin1")), moov]);
    const pushes = { count: 0 };
    const push = Array.prototype.push;
    // Structure, not wall time: the read keeps three numbers, so no array grows per entry.
    Array.prototype.push = function (this: unknown[], ...items: unknown[]) {
      pushes.count += 1;
      return push.apply(this, items);
    };
    let rate: number | null;
    try {
      rate = await readVideoFrameRate(file.length, readOf(file));
    } finally {
      Array.prototype.push = push;
    }
    expect(rate!).toBeCloseTo(30, 2);
    expect(pushes.count).toBeLessThan(1000);
  });

  it("gives null for a moov packed with millions of empty boxes", async () => {
    const count = Math.floor((VIDEO_INFO_MAX_MOOV_BYTES - 64) / 8);
    const boxes = Buffer.alloc(count * 8);
    for (let at = 0; at < boxes.length; at += 8) {
      boxes.writeUInt32BE(8, at);
      boxes.write("free", at + 4, "latin1");
    }
    const moov = box("moov", boxes);
    const file = Buffer.concat([box("ftyp"), moov]);
    const pushes = { count: 0 };
    const push = Array.prototype.push;
    Array.prototype.push = function (this: unknown[], ...items: unknown[]) {
      pushes.count += 1;
      return push.apply(this, items);
    };
    let rate: number | null | undefined;
    try {
      rate = await readVideoFrameRate(file.length, readOf(file));
    } finally {
      Array.prototype.push = push;
    }
    expect(rate).toBeNull();
    expect(pushes.count).toBeLessThan(10_000);
  });

  it("gives null for an stts whose durations overflow", async () => {
    // A stts whose total duration passes 2^53: not a rate, a misread.
    const file = Buffer.concat([box("ftyp"), moovWith(1000, [[0xffffffff, 0xffffffff], [0xffffffff, 0xffffffff], [1, 1]])]);
    expect(await readVideoFrameRate(file.length, readOf(file))).toBeNull();
  });

  it("reads one moov per file: a second one gives null without being read", async () => {
    // Fragmented tracks with no durations anywhere keep the walk going; each moov would be another read.
    const fragmented = () => moovWith(25, []);
    const file = Buffer.concat([box("ftyp"), fragmented(), fragmented(), fragmented()]);
    const reads: Array<[number, number]> = [];
    const read = async (start: number, end: number) => { reads.push([start, end]); return file.subarray(start, end + 1); };
    expect(await readVideoFrameRate(file.length, read, { headBytes: 16 })).toBeNull();
    const second = 8 + fragmented().length;
    expect(reads.some(([start, end]) => start === second && end > second + 16)).toBe(false);
  });

  it("stops reading once the whole read runs past its deadline, as a storage timeout", async () => {
    const { bytes } = fixture("25fps-moov-end.mp4");
    const slow = async (start: number, end: number) => {
      await new Promise((resolve) => setTimeout(resolve, 20));
      return bytes.subarray(start, end + 1);
    };
    await expect(readVideoFrameRate(bytes.length, slow, { headBytes: 16, deadlineMs: 10 })).rejects.toMatchObject({ name: "StorageTimeoutError" });
  });
});
