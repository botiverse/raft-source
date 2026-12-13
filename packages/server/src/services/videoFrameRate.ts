// A video file's own frame rate, read from its container, for the web player's frame step
// (GET /attachments/:id/video-info). Browsers don't report it; measured while playing it is late
// (nothing before the first play) and capped by the screen (120 fps on a 60 Hz display reads 60).
//
// Only the headers are read, through bounded byte ranges: an MP4/MOV's `moov` box (wherever it
// sits, start or end) or a WebM/Matroska file's Tracks element near the start. No decoding, no
// full download. A file whose rate can't be read this way gives null and the player keeps its
// measured or default rate.

import { StorageTimeoutError } from "./storageService";

/** Reads bytes [start, end] (inclusive) of the file. */
export type ReadVideoBytes = (start: number, end: number) => Promise<Buffer>;

/** The first read: enough for a WebM's Tracks and for most MP4s' box list (and a front `moov`). */
export const VIDEO_INFO_HEAD_BYTES = 256 * 1024;
/** A `moov` larger than this is not read (an hour of 60 fps video has a few MB). */
export const VIDEO_INFO_MAX_MOOV_BYTES = 16 * 1024 * 1024;
/** Top-level boxes walked before giving up (a normal file has a handful). */
const MAX_TOP_LEVEL_BOXES = 64;
/** Boxes directly inside one box, at most (a moov has a few tracks; a track a few boxes). */
const MAX_CHILD_BOXES = 4096;
/** Storage reads past the head, at most, for one file: box headers behind the head, the moov, the first moof. */
export const VIDEO_INFO_MAX_RANGED_READS = 8;
/** All of one file's storage reads start within this; a later one fails as a storage timeout. */
export const VIDEO_INFO_READ_DEADLINE_MS = 30_000;
/** The first `moof` read at most (one fragment's table is a few KB). */
const MAX_MOOF_BYTES = 1024 * 1024;
/** Rates outside this range are a misread, not a video. */
const MIN_FRAME_RATE = 1;
const MAX_FRAME_RATE = 1000;

function plausible(rate: number): number | null {
  return Number.isFinite(rate) && rate >= MIN_FRAME_RATE && rate <= MAX_FRAME_RATE ? rate : null;
}

// --- MP4 / QuickTime (ISO BMFF) ---

interface Box {
  type: string;
  /** Offset of the payload within the buffer it was read from. */
  start: number;
  /** End of the box within that buffer. */
  end: number;
}

/** A file that breaks a parse limit: the read gives null, the same as a malformed box. */
class VideoParseLimitError extends Error {}

/**
 * The boxes directly inside buf[from, to), one at a time (no list is built). Stops at a malformed
 * one; more than MAX_CHILD_BOXES is a crafted file, not a video, and throws VideoParseLimitError.
 */
function* childBoxes(buf: Buffer, from: number, to: number): Generator<Box> {
  let offset = from;
  let seen = 0;
  while (offset + 8 <= to) {
    if (++seen > MAX_CHILD_BOXES) throw new VideoParseLimitError("too many boxes");
    let size = buf.readUInt32BE(offset);
    const type = buf.toString("latin1", offset + 4, offset + 8);
    let header = 8;
    if (size === 1) {
      if (offset + 16 > to) return;
      size = Number(buf.readBigUInt64BE(offset + 8));
      header = 16;
    } else if (size === 0) {
      size = to - offset;
    }
    if (size < header || offset + size > to) return;
    yield { type, start: offset + header, end: offset + size };
    offset += size;
  }
}

function child(buf: Buffer, parent: Box, type: string): Box | null {
  for (const box of childBoxes(buf, parent.start, parent.end)) if (box.type === type) return box;
  return null;
}

function firstBox(buf: Buffer): Box | null {
  for (const box of childBoxes(buf, 0, buf.length)) return box;
  return null;
}

/**
 * The mean frame duration of a table of [sample count, duration] runs (in a track's timescale),
 * kept as three numbers while the table is read: no copy of it is made, however long (a 16 MB
 * stts has about 2M entries). The very last sample is left out: muxers often give the final
 * frame a duration of its own. A mean, not the most common one: a 30 fps file in timescale 16000
 * alternates 533 and 534.
 */
class MeanSampleDelta {
  private samples = 0;
  private total = 0;
  private last = 0;

  add(count: number, delta: number): void {
    if (count <= 0 || delta <= 0) return;
    this.samples += count;
    this.total += count * delta;
    this.last = delta;
    if (!Number.isSafeInteger(this.total)) throw new VideoParseLimitError("durations overflow");
  }

  /** 0 when there's none. */
  value(): number {
    const samples = this.samples > 1 ? this.samples - 1 : this.samples;
    const total = this.samples > 1 ? this.total - this.last : this.total;
    return samples > 0 ? total / samples : 0;
  }
}

/** The track's mean sample duration from its `stts` box. */
function sttsSampleDelta(buf: Buffer, stts: Box): number {
  if (stts.end - stts.start < 8) return 0;
  const count = buf.readUInt32BE(stts.start + 4);
  const mean = new MeanSampleDelta();
  for (let i = 0, at = stts.start + 8; i < count && at + 8 <= stts.end; i += 1, at += 8) {
    mean.add(buf.readUInt32BE(at), buf.readUInt32BE(at + 4));
  }
  return mean.value();
}

function trackId(buf: Buffer, tkhd: Box): number | null {
  if (tkhd.end - tkhd.start < 1) return null;
  const version = buf.readUInt8(tkhd.start);
  const at = tkhd.start + (version === 1 ? 20 : 12);
  return at + 4 <= tkhd.end ? buf.readUInt32BE(at) : null;
}

/** A fragmented file's per-track default sample duration (moov/mvex/trex). */
function fragmentDefaultDelta(buf: Buffer, moov: Box, id: number | null): number {
  const mvex = child(buf, moov, "mvex");
  if (!mvex || id === null) return 0;
  for (const trex of childBoxes(buf, mvex.start, mvex.end)) {
    if (trex.type !== "trex" || trex.end - trex.start < 16) continue;
    if (buf.readUInt32BE(trex.start + 4) === id) return buf.readUInt32BE(trex.start + 12);
  }
  return 0;
}

interface VideoTrack {
  timescale: number;
  /** Its mean sample duration, in `timescale`; 0 when the moov has none (a fragmented file's are in its moofs). */
  delta: number;
  id: number | null;
}

/** The first video track of a `moov` box held whole in `buf`. */
function videoTrackOfMoov(buf: Buffer): VideoTrack | null {
  const moov = firstBox(buf);
  if (!moov || moov.type !== "moov") return null;
  for (const trak of childBoxes(buf, moov.start, moov.end)) {
    if (trak.type !== "trak") continue;
    const mdia = child(buf, trak, "mdia");
    const hdlr = mdia && child(buf, mdia, "hdlr");
    if (!mdia || !hdlr || hdlr.end - hdlr.start < 12) continue;
    if (buf.toString("latin1", hdlr.start + 8, hdlr.start + 12) !== "vide") continue;
    const mdhd = child(buf, mdia, "mdhd");
    if (!mdhd || mdhd.end - mdhd.start < 24) return null;
    const timescale = buf.readUInt32BE(mdhd.start + (buf.readUInt8(mdhd.start) === 1 ? 20 : 12));
    const minf = child(buf, mdia, "minf");
    const stbl = minf && child(buf, minf, "stbl");
    const stts = stbl && child(buf, stbl, "stts");
    const tkhd = child(buf, trak, "tkhd");
    const id = tkhd ? trackId(buf, tkhd) : null;
    const delta = (stts ? sttsSampleDelta(buf, stts) : 0) || fragmentDefaultDelta(buf, moov, id);
    return { timescale, delta, id };
  }
  return null;
}

/** The track's sample duration in the first `moof` (held whole in `buf`): tfhd's default, else trun's mean. */
function deltaOfMoof(buf: Buffer, id: number | null): number {
  const moof = firstBox(buf);
  if (!moof || moof.type !== "moof") return 0;
  for (const traf of childBoxes(buf, moof.start, moof.end)) {
    if (traf.type !== "traf") continue;
    const tfhd = child(buf, traf, "tfhd");
    if (!tfhd || tfhd.end - tfhd.start < 8) continue;
    if (id !== null && buf.readUInt32BE(tfhd.start + 4) !== id) continue;
    const tfhdFlags = buf.readUInt32BE(tfhd.start) & 0xffffff;
    if (tfhdFlags & 0x08) {
      const at = tfhd.start + 8 + (tfhdFlags & 0x01 ? 8 : 0) + (tfhdFlags & 0x02 ? 4 : 0);
      if (at + 4 <= tfhd.end) return buf.readUInt32BE(at);
    }
    const trun = child(buf, traf, "trun");
    if (!trun || trun.end - trun.start < 8) return 0;
    const flags = buf.readUInt32BE(trun.start) & 0xffffff;
    if (!(flags & 0x100)) return 0;
    const count = buf.readUInt32BE(trun.start + 4);
    const first = trun.start + 8 + (flags & 0x01 ? 4 : 0) + (flags & 0x04 ? 4 : 0);
    const stride = 4 * [0x100, 0x200, 0x400, 0x800].filter((bit) => flags & bit).length;
    const mean = new MeanSampleDelta();
    for (let i = 0, at = first; i < count && at + 4 <= trun.end; i += 1, at += stride) mean.add(1, buf.readUInt32BE(at));
    return mean.value();
  }
  return 0;
}

/** The frame rate of a `moov`'s video track (with the first `moof`'s durations, when fragmented). */
function frameRateOfTrack(track: VideoTrack | null, moof?: Buffer): number | null {
  if (!track || track.timescale <= 0) return null;
  const delta = track.delta || (moof ? deltaOfMoof(moof, track.id) : 0);
  return delta > 0 ? plausible(track.timescale / delta) : null;
}

/** Finds the file's `moov` (reading box headers, not bodies) and reads its frame rate. */
async function mp4FrameRate(head: Buffer, sizeBytes: number, read: ReadVideoBytes): Promise<number | null> {
  let reads = 0;
  const box = async (at: number, size: number): Promise<Buffer | null> => {
    if (at + size <= head.length) return head.subarray(at, at + size);
    reads += 1;
    return reads > VIDEO_INFO_MAX_RANGED_READS ? null : await read(at, at + size - 1);
  };
  let track: VideoTrack | null = null;
  let offset = 0;
  for (let i = 0; i < MAX_TOP_LEVEL_BOXES && offset + 8 <= sizeBytes; i += 1) {
    const header = await box(offset, Math.min(16, sizeBytes - offset));
    if (!header || header.length < 8) return null;
    let size = header.readUInt32BE(0);
    const type = header.toString("latin1", 4, 8);
    if (size === 1) {
      if (header.length < 16) return null;
      size = Number(header.readBigUInt64BE(8));
    } else if (size === 0) {
      size = sizeBytes - offset;
    }
    if (size < 8 || offset + size > sizeBytes) return null;
    if (type === "moov") {
      // A file has one moov; a second is a crafted file asking for another 16 MB read.
      if (track || size > VIDEO_INFO_MAX_MOOV_BYTES) return null;
      const moov = await box(offset, size);
      if (!moov || moov.length !== size) return null;
      track = videoTrackOfMoov(moov);
      // A fragmented file keeps its sample durations in the first moof, just after.
      if (!track || track.delta > 0) return frameRateOfTrack(track);
    } else if (type === "moof" && track) {
      if (size > MAX_MOOF_BYTES) return null;
      const moof = await box(offset, size);
      return moof && moof.length === size ? frameRateOfTrack(track, moof) : null;
    }
    offset += size;
  }
  return null;
}

// --- WebM / Matroska (EBML) ---

const EBML_HEADER = 0x1a45dfa3;
const SEGMENT = 0x18538067;
const TRACKS = 0x1654ae6b;
const TRACK_ENTRY = 0xae;
const TRACK_TYPE = 0x83;
const DEFAULT_DURATION = 0x23e383;
const CLUSTER = 0x1f43b675;
const VIDEO_TRACK = 1;

/** An EBML variable-length integer at `at`: its length and value (with the marker bit for ids). */
function readVint(buf: Buffer, at: number, keepMarker: boolean): { length: number; value: number; unknown: boolean } | null {
  if (at >= buf.length) return null;
  const first = buf[at]!;
  let length = 1;
  while (length <= 8 && !(first & (0x80 >> (length - 1)))) length += 1;
  if (length > 8 || at + length > buf.length) return null;
  let value = keepMarker ? first : first & (0xff >> length);
  let allOnes = value === (0xff >> length);
  for (let i = 1; i < length; i += 1) {
    const byte = buf[at + i]!;
    value = value * 256 + byte;
    if (byte !== 0xff) allOnes = false;
  }
  return { length, value, unknown: !keepMarker && allOnes };
}

function readUint(buf: Buffer, start: number, end: number): number {
  let value = 0;
  for (let i = start; i < end; i += 1) value = value * 256 + buf[i]!;
  return value;
}

/** The first video track's DefaultDuration (ns per frame) in a WebM's first bytes; null when absent. */
function frameRateFromWebmHead(buf: Buffer): number | null {
  // Walk into Segment and Tracks, over everything else; a Cluster means the tracks are behind us.
  let offset = 0;
  let end = buf.length;
  const enter = new Set([SEGMENT, TRACKS]);
  while (offset < end) {
    const id = readVint(buf, offset, true);
    const size = id && readVint(buf, offset + id.length, false);
    if (!id || !size) return null;
    const payload = offset + id.length + size.length;
    if (id.value === CLUSTER) return null;
    if (enter.has(id.value)) {
      if (id.value === TRACKS && !size.unknown) end = Math.min(end, payload + size.value);
      offset = payload;
      continue;
    }
    if (size.unknown) return null;
    if (id.value === TRACK_ENTRY) {
      const entryEnd = Math.min(payload + size.value, buf.length);
      let type: number | null = null;
      let duration: number | null = null;
      let at = payload;
      while (at < entryEnd) {
        const childId = readVint(buf, at, true);
        const childSize = childId && readVint(buf, at + childId.length, false);
        if (!childId || !childSize || childSize.unknown) break;
        const childStart = at + childId.length + childSize.length;
        const childEnd = childStart + childSize.value;
        if (childEnd > entryEnd) break;
        if (childId.value === TRACK_TYPE) type = readUint(buf, childStart, childEnd);
        if (childId.value === DEFAULT_DURATION) duration = readUint(buf, childStart, childEnd);
        at = childEnd;
      }
      if (type === VIDEO_TRACK) return duration ? plausible(1e9 / duration) : null;
    }
    offset = payload + size.value;
  }
  return null;
}

// --- Entry point ---

/**
 * The frame rate of a video file of `sizeBytes`, from its container headers, or null when it
 * can't be read that way (an unknown container, no video track, a variable-rate WebM without a
 * default duration, a `moov` over the cap, a malformed box). Throws only what `read` throws.
 */
export async function readVideoFrameRate(
  sizeBytes: number,
  read: ReadVideoBytes,
  { headBytes = VIDEO_INFO_HEAD_BYTES, deadlineMs = VIDEO_INFO_READ_DEADLINE_MS }: { headBytes?: number; deadlineMs?: number } = {},
): Promise<number | null> {
  if (!Number.isFinite(sizeBytes) || sizeBytes < 8) return null;
  // A storage failure is the caller's; a file the parser can't make sense of is just no rate.
  let storageError: { error: unknown } | null = null;
  const deadline = Date.now() + deadlineMs;
  const tracked: ReadVideoBytes = async (start, end) => {
    try {
      // Each storage read has its own timeout; this bounds them together (a slow store would
      // otherwise hold a read slot for every ranged read in turn).
      if (Date.now() > deadline) throw new StorageTimeoutError("video-info", deadlineMs);
      return await read(start, end);
    } catch (error) {
      storageError = { error };
      throw error;
    }
  };
  try {
    const head = await tracked(0, Math.min(headBytes, sizeBytes) - 1);
    if (head.length < 8) return null;
    if (head.readUInt32BE(0) === EBML_HEADER) return frameRateFromWebmHead(head);
    return await mp4FrameRate(head, sizeBytes, tracked);
  } catch {
    if (storageError) throw (storageError as { error: unknown }).error;
    return null;
  }
}
