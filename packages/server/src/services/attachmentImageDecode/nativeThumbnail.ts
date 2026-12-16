// Attachment thumbnails and SVG lightbox rasters, made by a native libvips
// command-line process per image (#raft-architecture:#72). The server process
// never decodes bytes a user supplied: it sniffs the magic bytes, writes the
// bytes to a private temp dir under a name it chose, runs `vipsheader` and
// `vips` there under hard limits, and reads back a WebP. A
// decoder that crashes, hangs or eats memory takes down only its own process;
// the upload still succeeds without a thumbnail. There is no in-process
// fallback: a failure here means no thumbnail.
//
// Each process runs as
//   choom -n 1000 -- prlimit --core=0 --data=<limit> --fsize=<limit> -- setpriv <nobody, no capabilities> -- time -f %M -o <scratch>/rss.N <vips tool> ...
// with an argv array (never a shell), a minimal environment (no server
// secrets), VIPS_CONCURRENCY=1, and a wall-clock timeout after which it is
// SIGKILLed; a whole job has one deadline too. choom, prlimit and setpriv exec
// the next program, so the spawned process becomes GNU time, whose only child
// is the vips tool. GNU time writes the peak RSS to a file in the scratch dir
// (not stderr, where an image's error messages go).
//
// Security boundary: the server runs as root in production, so it runs the
// decoder as DECODER_UID, without capabilities (see AS_DECODER). Code running
// in a decoder can then neither read the server's environment
// (/proc/1/environ) nor any file only root can, and what it leaves in its
// scratch dir is read as hostile (readDecoderFile). It is not a sandbox: it
// has the network and world-readable files, and shares its uid with the other
// decoders. A server that is not root (development, CI) runs it as itself.
//
// The feasibility numbers behind these limits (libvips 8.14.1 / libheif
// 1.15.1, bookworm, x86_64 and ARM64): vips-feas results.md, summarised in
// the PR (#raft-architecture:#72).
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { constants, readFileSync, readdirSync } from "node:fs";
import { chmod, chown, mkdir, mkdtemp, open, rm, rmdir, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import {
  attachmentImageDecodeDurationSeconds,
  attachmentImageDecodeFailuresTotal,
  attachmentImageDecodePeakRssBytes,
  imageDecodeIconDurationSeconds,
  imageDecodeIconPeakRssBytes,
} from "../../metrics";
import { SVG_RASTER_DENSITY, SVG_RASTER_MAX_PIXELS, sniffUploadedImageKind } from "../../lib/svgRaster";
import {
  ImageDecodeQueueRefusal,
  ImageDecodeScheduler,
  imageDecodeKey,
  type ImageDecodeKey,
  type ImageDecodeTicket,
} from "./decodeScheduler";
import { hasWebpMagic, stripWebpMetadata, webpCanvasSize, webpChunkIds } from "./webpContainer";

// ---------------------------------------------------------------------------
// What the thumbnails are (unchanged from the sharp pipeline they replace)
// ---------------------------------------------------------------------------

/**
 * The encoded WebP's bounds: by default fit inside maxWidth × maxHeight
 * (height unbounded when null) and never enlarged; with `cover`, exactly
 * maxWidth × maxHeight.
 */
export interface AttachmentImageTarget {
  maxWidth: number;
  maxHeight: number | null;
  quality: number;
  /** The largest WebP accepted; a bigger output is a failure (output_invalid). */
  maxOutputBytes: number;
  /**
   * Fill maxWidth × maxHeight exactly: centre-cropped, and a smaller image
   * enlarged (sharp's `fit: "cover"`, App logos). Attachments leave it unset:
   * fit inside, never enlarged. The WebP must then be exactly that size
   * (output_invalid otherwise).
   */
  cover?: boolean;
  /**
   * Ignore the EXIF orientation (`vips thumbnail --no-rotate`), as sharp
   * does without `.rotate()` (App logos). Attachments leave it unset: they
   * are turned upright.
   */
  noRotate?: boolean;
}

/** A message thumbnail: 320 px wide, height by aspect ratio, WebP quality 75. */
export const ATTACHMENT_THUMBNAIL_TARGET: AttachmentImageTarget = Object.freeze({
  maxWidth: 320,
  maxHeight: null,
  quality: 75,
  maxOutputBytes: 4 * 1024 * 1024,
});

/** The larger safe bitmap the lightbox shows for an SVG attachment: inside 2048 × 2048, quality 85. */
export const ATTACHMENT_SVG_RASTER_PREVIEW_TARGET: AttachmentImageTarget = Object.freeze({
  maxWidth: 2048,
  maxHeight: 2048,
  quality: 85,
  maxOutputBytes: 8 * 1024 * 1024,
});

/**
 * The most pixels a raster image (HEIC/HEIF, JPEG, PNG, WebP, GIF) may have
 * for a thumbnail, checked with `vipsheader` before it is decoded. HEIC has no
 * shrink-on-load: libheif decodes the whole image, ~6 bytes/pixel + ~20 MiB,
 * so a 64 MP HEIC peaks at ~393 MiB, inside the 512 MiB data limit below.
 */
export const ATTACHMENT_IMAGE_MAX_PIXELS = 64 * 1024 * 1024;

/**
 * Budgets for an animated GIF thumbnail (#triage:#139, slock #16159). Decoding
 * costs the input's width × height × frames; encoding costs the output's. Over
 * either, too many frames, an output over the byte cap, or a failed animated
 * decode, and the GIF gets a still first-frame thumbnail; the lightbox still
 * plays the original.
 */
export const ANIMATED_GIF_THUMBNAIL_MAX_PIXELS = 16 * 1024 * 1024;
export const ANIMATED_GIF_THUMBNAIL_MAX_OUTPUT_PIXELS = 4 * 1024 * 1024;
export const ANIMATED_GIF_THUMBNAIL_MAX_FRAMES = 120;
export const ANIMATED_GIF_THUMBNAIL_MAX_BYTES = 1024 * 1024;
const ANIMATED_GIF_THUMBNAIL_EFFORT = 2;

// ---------------------------------------------------------------------------
// Outcomes
// ---------------------------------------------------------------------------

/** The closed set of decode kinds (metric label). */
export type AttachmentImageDecodeKind =
  | "heif"
  | "jpeg"
  | "png"
  | "webp"
  | "gif"
  | "gif_animated"
  | "svg_thumbnail"
  | "svg_preview";

/** A raster format the server passes to libvips (sniffed from the bytes). */
export type AttachmentRasterFormat = "heif" | "jpeg" | "png" | "webp" | "gif";

/**
 * The bytes are the cause, so the same bytes would fail again: final on the
 * first attempt. `over_limit` (over the pixel cap) and `unsupported` (not a
 * format we pass to libvips) are skips, not errors.
 */
export type AttachmentImageDecodeFailureReason =
  | "decode_error"
  | "memory"
  | "crash"
  | "timeout"
  | "output_invalid";

export class AttachmentImageDecodeFailed extends Error {
  readonly reason: AttachmentImageDecodeFailureReason | "over_limit" | "unsupported";
  constructor(reason: AttachmentImageDecodeFailed["reason"], message: string) {
    super(message);
    this.name = "AttachmentImageDecodeFailed";
    this.reason = reason;
  }
}

/** The decoder could not run (spawn error, queue full, temp dir): retryable. */
export type AttachmentImageDecodeUnavailableReason = "spawn_error" | "queue_full" | "queue_timeout" | "io_error";

export class AttachmentImageDecodeUnavailable extends Error {
  readonly reason: AttachmentImageDecodeUnavailableReason;
  constructor(reason: AttachmentImageDecodeUnavailableReason, message: string, options?: { cause?: unknown }) {
    super(message, options);
    this.name = "AttachmentImageDecodeUnavailable";
    this.reason = reason;
  }
}

/** The decoder was too busy to look at the image at all: the image did nothing wrong, so it costs no attempt. */
export function isImageDecodeQueueRefusal(error: unknown): boolean {
  return error instanceof AttachmentImageDecodeUnavailable
    && (error.reason === "queue_full" || error.reason === "queue_timeout");
}

/** What the decode is for. */
export interface AttachmentImageDecodeContext {
  /** For its crash/timeout log. */
  attachmentId?: string;
  /** Nobody waits for it (the direct-upload worker): it may queue longer than a decode a request waits for. */
  background?: boolean;
  /**
   * Whose job it is, for the fair scheduler: `uploaderType:uploaderId` of the
   * acting uploader (imageDecodeKey). Jobs without one share one key.
   */
  key?: ImageDecodeKey;
}

// ---------------------------------------------------------------------------
// Configuration
// ---------------------------------------------------------------------------

export interface NativeImageDecodeConfig {
  /** Decode jobs (each one native process at a time) running at once (P of the fair scheduler, decodeScheduler.ts). */
  concurrency: number;
  /** Jobs waiting for a slot, all keys together; one more is refused (retryable). */
  queueLimit: number;
  /** Jobs one key (uploader) may have waiting; one more is refused (retryable). */
  perKeyQueueLimit: number;
  /** How long a job a request waits for (multipart upload) waits for a slot before it is refused (retryable). */
  queueTimeoutMs: number;
  /** The same for a background job (direct upload). */
  backgroundQueueTimeoutMs: number;
  /**
   * RLIMIT_DATA of every process. NOT RLIMIT_AS (`prlimit --as`): measured on
   * libvips 8.14 / libde265, an address-space limit makes threaded decoding
   * abort (SIGABRT), segfault and DEADLOCK: a 12 MP iPhone HEIC hung (all
   * threads parked in a futex, 0 CPU) in 4 of 10 runs at --as=512MiB, and
   * glibc reserves 64 MiB of address space per thread arena. RLIMIT_DATA with
   * VIPS_CONCURRENCY=1 decoded every input up to 64 MP HEIC at 512 MiB
   * (lowest that worked: 448 MiB). A limit hit is not always a clean error
   * (it can abort or hang), so the wall-clock kill below stays the backstop.
   */
  memoryLimitBytes: number;
  /** RLIMIT_FSIZE of every process (the temp files and the output). */
  fileSizeLimitBytes: number;
  /** Wall clock for a whole job once it has its slot, all its processes together, then SIGKILL. */
  jobTimeoutMs: number;
  /** After a timeout kill, how long GNU time gets to reap the killed tool before its process group is killed too. */
  killGraceMs: number;
  /** Wall clock for a decoding process, then SIGKILL. */
  timeoutMs: number;
  /** Wall clock for a header probe (`vipsheader`), then SIGKILL. */
  headerTimeoutMs: number;
  /** Where each job's private temp dir is made. */
  tmpRoot: string;
  /** The executables, looked up on CHILD_PATH. */
  binaries: Readonly<{ choom: string; prlimit: string; setpriv: string; time: string; vipsheader: string; vips: string }>;
  /** The tighter limits of the App icon and MCP server icon recipes (squareWebp, alphaMask). */
  iconLimits: NativeImageDecodeLimits;
}

/** The limits one job runs under: the attachment ones come from the config's own fields, the icon ones from `iconLimits`. */
export interface NativeImageDecodeLimits {
  /** RLIMIT_DATA of every process of the job. */
  memoryLimitBytes: number;
  /** Wall clock for the whole job once it has its slot, then SIGKILL. */
  jobTimeoutMs: number;
  /** Wall clock for one decoding process, then SIGKILL. */
  timeoutMs: number;
  /** Wall clock for a header probe, then SIGKILL. */
  headerTimeoutMs: number;
}

/** The only PATH a decode process gets. */
const CHILD_PATH = "/usr/local/bin:/usr/bin:/bin";
const MIB = 1024 * 1024;

/**
 * 2, not 1: the fair scheduler lets one key (uploader) run at most
 * max(1, floor(P/2)) jobs, which is every slot when P = 1. At 2, one
 * uploader's slow images (or an App manager's icons) hold one slot and the
 * other stays free for everyone else (v1.64.0 audit L3). Each process is
 * capped at the memory limit below and is the kernel's first OOM victim
 * (choom), not the server.
 */
export const DEFAULT_NATIVE_IMAGE_DECODE_CONCURRENCY = 2;
export const MAX_NATIVE_IMAGE_DECODE_CONCURRENCY = 8;
export const DEFAULT_NATIVE_IMAGE_DECODE_MEMORY_LIMIT_MB = 512;
/**
 * 64 MP HEIC took 2.0 s on x86 (2 pinned cores), 12 MP iPhone HEIC 0.37 s, a
 * 30-frame 720p animated GIF 1.5 s, malformed HEIC ≤ 55 ms. 20 s leaves a
 * ~10x margin for slower Fargate ARM64 cores and a busy host.
 */
export const DEFAULT_NATIVE_IMAGE_DECODE_TIMEOUT_MS = 20_000;
/** See the config fields of the same names. The direct-upload worker's lease must outlast them (its test adds them up). */
export const NATIVE_IMAGE_DECODE_JOB_TIMEOUT_MS = 30_000;
export const NATIVE_IMAGE_DECODE_KILL_GRACE_MS = 2_000;
export const NATIVE_IMAGE_DECODE_BACKGROUND_QUEUE_TIMEOUT_MS = 30_000;
export const NATIVE_IMAGE_DECODE_CLEANUP_TIMEOUT_MS = 5_000;
const INLINE_QUEUE_TIMEOUT_MS = 3_000;

/**
 * App logos, monochrome icons and MCP server icons (#raft-architecture:#75,
 * design §3.1): 5 s for each process and for the whole job, the render
 * deadline of the in-process path (IMAGE_RENDER_DEADLINE_SECONDS, #18842),
 * which here is a real SIGKILL; 512 MiB of data each, as attachments. 256 MiB
 * was too tight: an SVG drawn near the 16 MP cap (a long thin logo, about
 * 10 MP) failed on a CI runner with "could not create a thread (memory
 * limit)", which an icon job answers as the image's fault (400). The peak-RSS
 * series (slock_image_decode_icon_peak_rss_bytes) decides whether to lower it.
 */
export const NATIVE_ICON_DECODE_LIMITS: NativeImageDecodeLimits = Object.freeze({
  memoryLimitBytes: 512 * 1024 * 1024,
  jobTimeoutMs: 5_000,
  timeoutMs: 5_000,
  headerTimeoutMs: 5_000,
});
/** The most pixels a raster icon may have (4096²), checked with `vipsheader` before it is decoded. */
export const NATIVE_ICON_MAX_PIXELS = 4096 * 4096;

function positiveInt(raw: string | undefined, fallback: number, max = Number.MAX_SAFE_INTEGER): number {
  const value = Number(raw?.trim());
  if (!raw?.trim() || !Number.isFinite(value) || value < 1) return fallback;
  return Math.min(max, Math.floor(value));
}

/**
 * The runner's settings: SLOCK_ATTACHMENT_IMAGE_DECODE_CONCURRENCY (default
 * 2, at most 8; 1 gives up per-uploader isolation), SLOCK_ATTACHMENT_IMAGE_DECODE_MEMORY_LIMIT_MB (default 512)
 * and SLOCK_ATTACHMENT_IMAGE_DECODE_TIMEOUT_MS (default 20000; the 30 s job
 * deadline still applies), read when the runner is first used.
 */
export function nativeImageDecodeConfigFromEnv(env: NodeJS.ProcessEnv = process.env): NativeImageDecodeConfig {
  const timeoutMs = positiveInt(env.SLOCK_ATTACHMENT_IMAGE_DECODE_TIMEOUT_MS, DEFAULT_NATIVE_IMAGE_DECODE_TIMEOUT_MS);
  return {
    concurrency: positiveInt(
      env.SLOCK_ATTACHMENT_IMAGE_DECODE_CONCURRENCY,
      DEFAULT_NATIVE_IMAGE_DECODE_CONCURRENCY,
      MAX_NATIVE_IMAGE_DECODE_CONCURRENCY,
    ),
    queueLimit: 64,
    perKeyQueueLimit: 16,
    queueTimeoutMs: INLINE_QUEUE_TIMEOUT_MS,
    backgroundQueueTimeoutMs: NATIVE_IMAGE_DECODE_BACKGROUND_QUEUE_TIMEOUT_MS,
    jobTimeoutMs: NATIVE_IMAGE_DECODE_JOB_TIMEOUT_MS,
    killGraceMs: NATIVE_IMAGE_DECODE_KILL_GRACE_MS,
    memoryLimitBytes: positiveInt(env.SLOCK_ATTACHMENT_IMAGE_DECODE_MEMORY_LIMIT_MB, DEFAULT_NATIVE_IMAGE_DECODE_MEMORY_LIMIT_MB) * MIB,
    fileSizeLimitBytes: 1024 * MIB,
    timeoutMs,
    headerTimeoutMs: Math.min(timeoutMs, 5_000),
    tmpRoot: os.tmpdir(),
    binaries: { choom: "choom", prlimit: "prlimit", setpriv: "setpriv", time: "time", vipsheader: "vipsheader", vips: "vips" },
    iconLimits: NATIVE_ICON_DECODE_LIMITS,
  };
}

/** The limits of an attachment job: the config's own fields. */
function attachmentLimits(config: NativeImageDecodeConfig): NativeImageDecodeLimits {
  return {
    memoryLimitBytes: config.memoryLimitBytes,
    jobTimeoutMs: config.jobTimeoutMs,
    timeoutMs: config.timeoutMs,
    headerTimeoutMs: config.headerTimeoutMs,
  };
}

// ---------------------------------------------------------------------------
// The decoder's user and files
// ---------------------------------------------------------------------------

/** nobody/nogroup. */
const DECODER_UID = 65534;
const DECODER_GID = 65534;

/**
 * setpriv's options for a decoder of a server that runs as root. Not spawn's
 * uid/gid: Node leaves root's supplementary groups. When setpriv cannot do
 * all of this it exits without running anything, so nothing decodes as root.
 */
const AS_DECODER = [
  `--reuid=${DECODER_UID}`,
  `--regid=${DECODER_GID}`,
  "--clear-groups",
  "--no-new-privs",
  "--bounding-set=-all",
  "--inh-caps=-all",
  "--",
];

function serverIsRoot(): boolean {
  return process.getuid?.() === 0;
}

const inputDirOf = (dir: string) => path.join(dir, "in");
const scratchDirOf = (dir: string) => path.join(dir, "scratch");

/**
 * A job's temp dir: `in`, which the decoder can read but not write, and
 * `scratch`, which is the decoder's own.
 */
async function makeJobDirs(dir: string): Promise<void> {
  await mkdir(inputDirOf(dir), { mode: 0o700 });
  await mkdir(scratchDirOf(dir), { mode: 0o700 });
  if (!serverIsRoot()) return;
  for (const readable of [dir, inputDirOf(dir)]) {
    await chown(readable, 0, DECODER_GID);
    await chmod(readable, 0o710);
  }
  await chown(scratchDirOf(dir), DECODER_UID, DECODER_GID);
}

/**
 * Remove a job's temp dir. What a decoder left in its scratch dir is removed
 * as the decoder: a process of its that still runs could swap a directory for
 * a symlink under a recursive removal, and root's would follow it.
 */
async function removeJobDir(config: NativeImageDecodeConfig, dir: string): Promise<void> {
  try {
    if (serverIsRoot()) {
      const scratch = scratchDirOf(dir);
      await new Promise<void>((resolve) => {
        const child = spawn(config.binaries.setpriv, [...AS_DECODER, "rm", "-rf", "--", scratch], {
          cwd: "/",
          env: { PATH: CHILD_PATH },
          stdio: "ignore",
          timeout: NATIVE_IMAGE_DECODE_CLEANUP_TIMEOUT_MS,
          killSignal: "SIGKILL",
        });
        child.once("error", () => resolve());
        child.once("close", () => resolve());
      });
      // Empty now, or this fails and it all stays (logged below).
      await rmdir(scratch).catch((error: NodeJS.ErrnoException) => {
        if (error.code !== "ENOENT") throw error;
      });
    }
    await rm(dir, { recursive: true, force: true });
  } catch (error) {
    console.error("[attachment-image-decode] could not remove a decode temp dir", { dir, code: (error as NodeJS.ErrnoException).code ?? null });
  }
}

/** Errors that are the server's, not the file's. */
const HOST_FILE_ERRORS: ReadonlySet<string | undefined> = new Set(["EMFILE", "ENFILE", "ENOMEM", "EIO"]);

/**
 * A file a decoder wrote in its scratch dir: its bytes, or why not. The
 * decoder may have been taken over, and the server is root, so the file can be
 * anything: never through a symlink (/proc/1/environ), never blocking (a FIFO,
 * a leased file), only a regular file with a single name (no hard link), and
 * never more than maxBytes, whatever its size says. The scratch dir itself
 * cannot be replaced: its parent is the server's.
 */
export async function readDecoderFile(file: string, maxBytes: number): Promise<Buffer | "missing" | "not_a_file" | "too_big"> {
  let handle: Awaited<ReturnType<typeof open>> | null = null;
  try {
    handle = await open(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    const info = await handle.stat();
    if (!info.isFile() || info.nlink !== 1) return "not_a_file";
    if (info.size > maxBytes) return "too_big";
    // One byte more than it says, to notice one that grew.
    const buffer = Buffer.alloc(info.size + 1);
    let length = 0;
    while (length < buffer.length) {
      const { bytesRead } = await handle.read(buffer, length, buffer.length - length, length);
      if (bytesRead === 0) break;
      length += bytesRead;
    }
    return length > info.size ? "not_a_file" : buffer.subarray(0, length);
  } catch (error) {
    const { code } = error as NodeJS.ErrnoException;
    if (HOST_FILE_ERRORS.has(code)) {
      throw new AttachmentImageDecodeUnavailable("io_error", `could not read the decoder's output (${code})`, { cause: error });
    }
    return code === "ENOENT" ? "missing" : "not_a_file";
  } finally {
    await handle?.close().catch(() => undefined);
  }
}

// ---------------------------------------------------------------------------
// One native process
// ---------------------------------------------------------------------------

const OUTPUT_CAPTURE_BYTES = 16 * 1024;

interface ProcessResult {
  code: number | null;
  signal: NodeJS.Signals | null;
  timedOut: boolean;
  spawnError: NodeJS.ErrnoException | null;
  stdout: string;
  stderr: string;
  peakRssBytes: number | null;
  /** The signal GNU time saw end the tool, when it was one. */
  toolSignal: number | null;
}

function capture(stream: NodeJS.ReadableStream | null): () => string {
  const chunks: Buffer[] = [];
  let size = 0;
  // An unlistened stream error would take the server down; what matters is how the process ends.
  stream?.on("error", () => undefined);
  stream?.on("data", (chunk: Buffer) => {
    if (size >= OUTPUT_CAPTURE_BYTES) return;
    const part = chunk.subarray(0, OUTPUT_CAPTURE_BYTES - size);
    chunks.push(part);
    size += part.length;
  });
  return () => Buffer.concat(chunks).toString("utf8");
}

const TIME_REPORT_MAX_BYTES = 4 * 1024;

/** GNU time's -o file: optional "Command exited/terminated ..." lines, then %M (KiB). */
async function readTimeReport(file: string): Promise<{ peakRssBytes: number | null; toolSignal: number | null }> {
  const bytes = await readDecoderFile(file, TIME_REPORT_MAX_BYTES);
  if (typeof bytes === "string") return { peakRssBytes: null, toolSignal: null };
  const text = bytes.toString("latin1");
  const lines = text.trim().split("\n");
  const last = lines.at(-1)?.trim() ?? "";
  const kib = /^\d{1,9}$/.test(last) ? Number(last) : null;
  const signalMatch = /^Command terminated by signal (\d+)$/m.exec(text);
  return {
    peakRssBytes: kib !== null && Number.isSafeInteger(kib) && kib > 0 ? kib * 1024 : null,
    toolSignal: signalMatch ? Number(signalMatch[1]) : null,
  };
}

interface Job {
  config: NativeImageDecodeConfig;
  /** What this job's processes are held to (attachment or icon limits). */
  limits: NativeImageDecodeLimits;
  /**
   * Whether "could not create a thread" with little memory used counts as the
   * host's thread limit (retryable, spawn_error). Not for icon jobs: under
   * their RLIMIT_DATA a thread's stack is the likelier cause, which
   * is the image's (memory, final), not a 503.
   */
  threadLimitIsHost: boolean;
  /** Where the server writes the image: the decoder can read it, not write it. */
  inputDir: string;
  /** The decoder's own dir, for all it writes; nothing in it is to be trusted. */
  scratch: string;
  /** performance.now() after which no process of this job may run. */
  deadline: number;
  processes: number;
  peakRssBytes: number | null;
}

/** A process's parent from /proc, or null when the process is gone (or the OS is not Linux). */
function parentPid(pid: number | string): number | null {
  try {
    const stat = readFileSync(`/proc/${pid}/stat`, "latin1");
    // "pid (name) state ppid ...", where the name may hold anything, even ")".
    return Number(stat.slice(stat.lastIndexOf(")") + 1).trim().split(" ")[1]);
  } catch {
    return null;
  }
}

/**
 * A process's children, or null when it is gone (or the OS is not Linux).
 * From every process's stat: /proc/<pid>/task/<pid>/children is missing on
 * kernels without CONFIG_PROC_CHILDREN.
 */
function childPids(pid: number): number[] | null {
  if (parentPid(pid) === null) return null;
  return readdirSync("/proc").filter((entry) => /^\d+$/.test(entry) && parentPid(entry) === pid).map(Number);
}

function killQuietly(pid: number): void {
  try {
    process.kill(pid, "SIGKILL");
  } catch {
    // Already gone.
  }
}

const KILL_POLL_MS = 50;

/**
 * SIGKILL what GNU time runs, until `ended`. Only the tool first: if GNU time
 * died with it, the tool's zombie would go to PID 1, which in the server
 * container is the server itself and reaps nothing it did not spawn. So GNU
 * time lives to reap it and exits by itself; whatever is left after the grace
 * period goes with the process group.
 */
function killTimedOut(pid: number, graceMs: number, ended: () => boolean, onGroupKilled: () => void): void {
  const groupKillAt = performance.now() + graceMs;
  const attempt = () => {
    if (ended()) return;
    const children = childPids(pid);
    if (children === null || performance.now() >= groupKillAt) {
      killQuietly(-pid);
      onGroupKilled();
      return;
    }
    children.forEach(killQuietly);
    // Again: GNU time may have been about to fork when this looked.
    setTimeout(attempt, KILL_POLL_MS);
  };
  attempt();
}

async function runProcess(
  job: Job,
  tool: string,
  args: readonly string[],
  options: { timeoutMs: number; blockUntrusted: boolean; stdinFile?: string },
): Promise<ProcessResult> {
  const { config } = job;
  const timeoutMs = Math.min(options.timeoutMs, job.deadline - performance.now());
  if (timeoutMs <= 0) throw new AttachmentImageDecodeFailed("timeout", "the job's time limit passed before its next step");
  job.processes += 1;
  const timeReport = path.join(job.scratch, `rss.${job.processes}`);
  const argv = [
    // oom_score_adj 1000 (raising it needs no privilege): when the container
    // runs out of memory, the kernel kills this decoder, not the server.
    "-n", "1000", "--",
    config.binaries.prlimit,
    "--core=0",
    `--data=${job.limits.memoryLimitBytes}`,
    `--fsize=${config.fileSizeLimitBytes}`,
    "--",
    ...(serverIsRoot() ? [config.binaries.setpriv, ...AS_DECODER] : []),
    config.binaries.time, "-f", "%M", "-o", timeReport,
    tool, ...args,
  ];
  // Not inherited: no server secrets, nothing that steers libvips or the
  // dynamic loader. VIPS_BLOCK_UNTRUSTED=1 blocks libvips' untrusted loaders
  // (ImageMagick, PDF, SVG, ...); only the SVG render steps run without it,
  // and they name svgload explicitly.
  const env: NodeJS.ProcessEnv = {
    PATH: CHILD_PATH,
    LANG: "C",
    LC_ALL: "C",
    HOME: job.scratch,
    TMPDIR: job.scratch,
    VIPS_CONCURRENCY: "1",
    ...(options.blockUntrusted ? { VIPS_BLOCK_UNTRUSTED: "1" } : {}),
  };
  let stdin: Awaited<ReturnType<typeof open>> | null = null;
  try {
    if (options.stdinFile) stdin = await open(options.stdinFile, "r");
  } catch (error) {
    throw new AttachmentImageDecodeUnavailable("io_error", "could not open the image in its temp dir", { cause: error });
  }
  const result = await new Promise<Omit<ProcessResult, "peakRssBytes" | "toolSignal">>((resolve) => {
    let child: ReturnType<typeof spawn>;
    try {
      // detached: its own process group, so a timeout can kill all of it.
      child = spawn(config.binaries.choom, argv, { cwd: job.scratch, env, stdio: [stdin ? stdin.fd : "ignore", "pipe", "pipe"], detached: true });
    } catch (error) {
      resolve({ code: null, signal: null, timedOut: false, spawnError: error as NodeJS.ErrnoException, stdout: "", stderr: "" });
      return;
    }
    const stdout = capture(child.stdout);
    const stderr = capture(child.stderr);
    let timedOut = false;
    let settled = false;
    const settle = (end: Pick<ProcessResult, "code" | "signal" | "spawnError">) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve({ ...end, timedOut, stdout: stdout(), stderr: stderr() });
    };
    const timer = setTimeout(() => {
      timedOut = true;
      const { pid } = child;
      if (!pid) return;
      killTimedOut(pid, config.killGraceMs, () => settled, () => {
        // A process even SIGKILL cannot end (stuck in the kernel) must not hold the slot.
        setTimeout(() => {
          if (settled) return;
          child.stdout?.destroy();
          child.stderr?.destroy();
          settle({ code: null, signal: null, spawnError: null });
        }, 1_000);
      });
    }, timeoutMs);
    child.once("error", (error) => settle({ code: null, signal: null, spawnError: error }));
    // "close" comes after "exit" once every holder of the output pipes is gone.
    child.once("close", (code, signal) => settle({ code, signal, spawnError: null }));
  }).finally(() => stdin?.close().catch(() => undefined));
  const report = await readTimeReport(timeReport);
  if (report.peakRssBytes !== null) job.peakRssBytes = Math.max(job.peakRssBytes ?? 0, report.peakRssBytes);
  return { ...result, ...report };
}

const MEMORY_ERROR_RE = /out of memory|cannot allocate|bad_alloc|memory allocation failed|unable to allocate/i;
/** GLib's message when the process or thread limit is reached (or, also, when RLIMIT_DATA leaves no room for a stack). */
const THREAD_LIMIT_RE = /^(?:.*: )?Error creating thread: Resource temporarily unavailable$/m;
const NO_SPACE_RE = /^(?:unix|system) error: No space left on device$/;

/**
 * The disk filled up under our own output: libvips names the file it was
 * writing (in this job's randomly named dir, which no image can know) or its
 * write buffer, then the error. Nothing looser: an image can put text in
 * stderr, and must not make its own failure look retryable.
 */
function ranOutOfDisk(stderr: string, dir: string): boolean {
  const lines = stderr.split("\n").map((line) => line.trim());
  return lines.some((line, index) => {
    const previous = lines[index - 1] ?? "";
    return NO_SPACE_RE.test(line)
      && (previous === "wbuffer_write: write failed" || (previous.startsWith(`${dir}/`) && previous.endsWith(": write error")));
  });
}

function shortStderr(stderr: string): string {
  return stderr.replace(/\s+/g, " ").trim().slice(-400);
}

/** Throw the classified error for a process that did not exit 0. */
function assertSucceeded(job: Job, result: ProcessResult, step: string): void {
  if (result.spawnError) {
    throw new AttachmentImageDecodeUnavailable("spawn_error", `${step}: could not start (${result.spawnError.code ?? result.spawnError.message})`, { cause: result.spawnError });
  }
  if (result.timedOut) throw new AttachmentImageDecodeFailed("timeout", `${step}: killed at the time limit`);
  if (result.code === 0) return;
  const signal = result.toolSignal ?? (result.signal ? result.signal : null);
  if (signal !== null) {
    // SIGKILL we did not send is the kernel (OOM killer or cgroup limit).
    const reason = signal === 9 || signal === "SIGKILL" ? "memory" : "crash";
    throw new AttachmentImageDecodeFailed(reason, `${step}: killed by signal ${signal}`);
  }
  // choom, prlimit, setpriv and GNU time exit 126/127 when they cannot run the
  // next command (a missing tool); the vips tools exit 1 or 255. And when one
  // of them fails itself (cannot set a limit, drop root, fork, write its report),
  // GNU time's report has no peak RSS: the tool never ran, or nothing says
  // how. That, not stderr, tells their failures from the tool's, because
  // what an image makes the tool print is the image's choice.
  if (result.code === 126 || result.code === 127 || result.peakRssBytes === null) {
    throw new AttachmentImageDecodeUnavailable("spawn_error", `${step}: tool not run (exit ${result.code}): ${shortStderr(result.stderr)}`);
  }
  if (result.code !== null && result.code > 128 && result.code < 160) {
    throw new AttachmentImageDecodeFailed(result.code - 128 === 9 ? "memory" : "crash", `${step}: killed by signal ${result.code - 128}`);
  }
  if (ranOutOfDisk(result.stderr, job.scratch)) {
    throw new AttachmentImageDecodeUnavailable("io_error", `${step}: no space left on device`);
  }
  // The host's thread limit, unless the tool had used enough memory that its
  // own limit is the likelier cause (a hit on that one is final).
  // An icon job's (threadLimitIsHost false) is its memory limit: final.
  if (THREAD_LIMIT_RE.test(result.stderr)) {
    if (!job.threadLimitIsHost) throw new AttachmentImageDecodeFailed("memory", `${step}: could not create a thread (memory limit)`);
    if (result.peakRssBytes < job.limits.memoryLimitBytes / 4) {
      throw new AttachmentImageDecodeUnavailable("spawn_error", `${step}: could not create a thread`);
    }
  }
  const reason = MEMORY_ERROR_RE.test(result.stderr) ? "memory" : "decode_error";
  throw new AttachmentImageDecodeFailed(reason, `${step}: exit ${result.code}: ${shortStderr(result.stderr)}`);
}

// ---------------------------------------------------------------------------
// Steps
// ---------------------------------------------------------------------------

/** `vipsheader <file>` prints `<file>: <width>x<height> ...`; the name is ours, so nothing else can match. */
async function probeSize(job: Job, file: string, blockUntrusted = true): Promise<{ width: number; height: number }> {
  const result = await runProcess(job, job.config.binaries.vipsheader, [file], {
    timeoutMs: job.limits.headerTimeoutMs,
    blockUntrusted,
  });
  assertSucceeded(job, result, "vipsheader");
  const line = result.stdout.split("\n").find((candidate) => candidate.startsWith(`${file}: `));
  const match = line ? /^: (\d+)x(\d+) /.exec(line.slice(file.length)) : null;
  const width = Number(match?.[1]);
  const height = Number(match?.[2]);
  if (!match || !Number.isSafeInteger(width) || !Number.isSafeInteger(height) || width <= 0 || height <= 0) {
    throw new AttachmentImageDecodeFailed("decode_error", "vipsheader: no image size");
  }
  return { width, height };
}

async function probePages(job: Job, file: string): Promise<number> {
  const result = await runProcess(job, job.config.binaries.vipsheader, ["-f", "n-pages", file], {
    timeoutMs: job.limits.headerTimeoutMs,
    blockUntrusted: true,
  });
  // A GIF without the field is one frame.
  if (result.code !== 0 && !result.timedOut && !result.spawnError && result.toolSignal === null && !result.signal && result.peakRssBytes !== null) return 1;
  assertSucceeded(job, result, "vipsheader n-pages");
  const pages = Number(result.stdout.trim());
  return Number.isSafeInteger(pages) && pages > 0 ? pages : 1;
}

/** libvips' largest coordinate: a height this big leaves it unbounded (without one, `vips thumbnail` uses the width). */
const VIPS_MAX_COORD = 10_000_000;

/**
 * `vips thumbnail` (not vipsthumbnail, which has no --fail-on in 8.14): only
 * ever shrinks (unless `cover`), auto-rotates by EXIF orientation (unless
 * `noRotate`), and fails on a truncated or
 * corrupt image rather than thumbnailing half of it, as sharp's default did.
 */
function thumbnailArgs(input: string, output: string, target: AttachmentImageTarget, convertProfile = true): string[] {
  return [
    "thumbnail", input, output, String(target.maxWidth),
    "--height", String(target.maxHeight ?? VIPS_MAX_COORD),
    ...(target.cover ? ["--crop", "centre", "--size", "both"] : ["--size", "down"]),
    ...(target.noRotate ? ["--no-rotate"] : []),
    "--fail-on", "warning",
    // Convert from the embedded profile (an iPhone's Display P3) to sRGB, as
    // sharp did; libvips' default keeps the source profile's values, which
    // stripping the profile would then leave untagged.
    ...(convertProfile ? ["--export-profile", "srgb"] : []),
  ];
}

/** libvips 8.14 when the embedded profile does not fit the pixels (a grayscale JPEG with an RGB profile). */
const PROFILE_MISMATCH_RE = /^icc_transform: unable to load or find any compatible input profile$/m;

/** Read, check and clean the WebP a step wrote. */
async function readOutput(file: string, target: AttachmentImageTarget): Promise<Buffer> {
  const exact = target.cover && target.maxHeight !== null ? { width: target.maxWidth, height: target.maxHeight } : undefined;
  return checkOutput(await readDecoderFile(file, target.maxOutputBytes), exact);
}

/** The cleaned WebP; with `exact`, its declared canvas must be exactly that size (a cover render's). */
function checkOutput(bytes: Awaited<ReturnType<typeof readDecoderFile>>, exact?: { width: number; height: number }): Buffer {
  if (typeof bytes === "string") throw new AttachmentImageDecodeFailed("output_invalid", `output is ${bytes}`);
  if (!hasWebpMagic(bytes)) throw new AttachmentImageDecodeFailed("output_invalid", "output is not WebP");
  const clean = stripWebpMetadata(bytes);
  if (!clean) throw new AttachmentImageDecodeFailed("output_invalid", "output is not a well-formed WebP");
  if (exact) {
    // A cover render is one still frame; animation chunks are output sharp could never have made.
    if (webpChunkIds(clean)?.some((id) => id === "ANIM" || id === "ANMF")) {
      throw new AttachmentImageDecodeFailed("output_invalid", "output is animated, not one still frame");
    }
    const size = webpCanvasSize(clean);
    if (!size || size.width !== exact.width || size.height !== exact.height) {
      throw new AttachmentImageDecodeFailed(
        "output_invalid",
        `output is ${size ? `${size.width}x${size.height}` : "of no readable size"}, not ${exact.width}x${exact.height}`,
      );
    }
  }
  return clean;
}

/**
 * The still thumbnail of an image libvips can read: `vips thumbnail` to a
 * stripped PNG, then that PNG to WebP. Two steps because libvips 8.14.1's
 * webpsave ignores `strip`: the source's EXIF (camera, GPS), XMP and ICC
 * profile must never reach the thumbnail, as with sharp before.
 */
async function renderStill(job: Job, input: string, target: AttachmentImageTarget): Promise<Buffer> {
  const intermediate = path.join(job.scratch, "thumb.png");
  const output = path.join(job.scratch, "out.webp");
  const limits = { timeoutMs: job.limits.timeoutMs, blockUntrusted: true };
  const thumbnail = (convertProfile: boolean) => runProcess(
    job,
    job.config.binaries.vips,
    thumbnailArgs(input, `${intermediate}[strip,compression=1]`, target, convertProfile),
    limits,
  );
  let result = await thumbnail(true);
  // sharp ignored such a profile; so does a second try without the conversion.
  if (result.code === 1 && !result.timedOut && PROFILE_MISMATCH_RE.test(result.stderr)) result = await thumbnail(false);
  assertSucceeded(job, result, "vips thumbnail");
  assertSucceeded(
    job,
    await runProcess(job, job.config.binaries.vips, ["webpsave", intermediate, output, "--Q", String(target.quality), "--strip"], limits),
    "vips webpsave",
  );
  return readOutput(output, target);
}

/** An animated WebP of every GIF frame, or null when over a budget (the caller makes the still one). */
async function renderAnimatedGif(
  job: Job,
  input: string,
  size: { width: number; height: number },
  target: AttachmentImageTarget,
  context: AttachmentImageDecodeContext,
): Promise<Buffer | null> {
  const frames = await probePages(job, input);
  // The plain header is the first frame: its height is the frame height.
  const { width, height: frameHeight } = size;
  if (frames < 2 || frames > ANIMATED_GIF_THUMBNAIL_MAX_FRAMES) return null;
  if (width * frameHeight * frames > ANIMATED_GIF_THUMBNAIL_MAX_PIXELS) return null;
  const outWidth = Math.min(width, target.maxWidth);
  const outHeight = Math.ceil(frameHeight * outWidth / width);
  if (outWidth * outHeight * frames > ANIMATED_GIF_THUMBNAIL_MAX_OUTPUT_PIXELS) return null;
  const output = path.join(job.scratch, "animated.webp");
  try {
    assertSucceeded(job, await runProcess(
      job,
      job.config.binaries.vips,
      thumbnailArgs(`${input}[n=-1]`, `${output}[Q=${target.quality},effort=${ANIMATED_GIF_THUMBNAIL_EFFORT},strip]`, target),
      { timeoutMs: job.limits.timeoutMs, blockUntrusted: true },
    ), "vips thumbnail animated");
    const bytes = await readDecoderFile(output, ANIMATED_GIF_THUMBNAIL_MAX_BYTES);
    // Over the byte budget is a budget, not a failure: the still one instead.
    return bytes === "too_big" ? null : checkOutput(bytes);
  } catch (error) {
    if (!(error instanceof AttachmentImageDecodeFailed)) throw error;
    // A frame browsers still play may fail to decode here: the still thumbnail
    // (first frame) is what the GIF had before, not a missing one. A crash or
    // timeout is still logged and counted.
    noteFailure("gif_animated", error, context);
    return null;
  }
}

/** Write the image where the decoder can read it but not change it. */
async function writeInput(job: Job, bytes: Buffer, name: string): Promise<string> {
  const input = path.join(job.inputDir, name);
  try {
    await writeFile(input, bytes, { mode: 0o600, flag: "wx" });
    if (serverIsRoot()) {
      await chown(input, 0, DECODER_GID);
      await chmod(input, 0o640);
    }
  } catch (error) {
    throw new AttachmentImageDecodeUnavailable("io_error", "could not write the image to its temp dir", { cause: error });
  }
  return input;
}

/** The scale of the SVG size probe: a 1/32 render, so a huge declared size costs little to measure. */
const SVG_PROBE_SCALE = 1 / 32;
/**
 * The probe is exact only to ±1 px at 1/32, i.e. ±32 px per side at full
 * size: refuse before rendering when even the smallest size it allows is over
 * the cap, or when the largest is over 4x the cap (a sliver too thin to
 * measure). The full render's exact size is then held to the cap itself.
 */
const SVG_PROBE_UNCERTAIN_FACTOR = 4;

/**
 * The scale of an SVG's full render, from the smallest full size its 1/32
 * probe allows (a probe side of 1 px counts as 16 px). Without one it renders
 * at full size.
 */
type SvgRenderScale = (fullAtLeast: { width: number; height: number }) => number;

/**
 * An SVG, rendered by librsvg through `vips svgload_source` named explicitly
 * (never libvips' loader detection, which could route a mislabelled file to
 * ImageMagick or poppler), at SVG_RASTER_DENSITY DPI. It reads the SVG on
 * stdin, so librsvg gets no base URL and loads no relative href at all: given
 * the file's path it loads files beside it, and the file itself, for
 * `xi:include href=""` as for its name (a document that includes itself
 * several times over grows without end). The file has a random name all the
 * same. The server opens it for the decoder, and as root: so from the dir the
 * decoder cannot write. Pixel cap (SVG_RASTER_MAX_PIXELS) checked on a 1/32
 * probe before the full render, and exactly after it. Returns the rendered
 * PNG (in the scratch dir).
 *
 * `scaleFor` draws the full render at about the size the caller makes of it
 * (`--scale`), as sharp does for App logos: a 256 px icon of a large SVG is
 * not drawn at full size first, and one of a small SVG is drawn sharp, not
 * enlarged from a small bitmap. The probe is coarse, so the scale is taken
 * from the smallest size it allows: the render may come out larger than
 * asked (the caller shrinks it), never more than the pixel cap.
 */
async function rasteriseSvg(job: Job, bytes: Buffer, scaleFor?: SvgRenderScale): Promise<string> {
  const input = await writeInput(job, bytes, `${randomUUID()}.svg`);
  const dpi = String(SVG_RASTER_DENSITY);

  const probe = path.join(job.scratch, "probe.png");
  assertSucceeded(job, await runProcess(job, job.config.binaries.vips, [
    "svgload_source", "[descriptor=0]", probe, "--dpi", dpi, "--scale", String(SVG_PROBE_SCALE),
  ], { timeoutMs: job.limits.timeoutMs, blockUntrusted: false, stdinFile: input }), "vips svgload probe");
  const small = await probeSize(job, probe);
  const factor = 1 / SVG_PROBE_SCALE;
  const lowest = Math.max(0, small.width - 1) * factor * Math.max(0, small.height - 1) * factor;
  const highest = (small.width + 1) * factor * (small.height + 1) * factor;
  if (lowest > SVG_RASTER_MAX_PIXELS || highest > SVG_RASTER_MAX_PIXELS * SVG_PROBE_UNCERTAIN_FACTOR) {
    throw new AttachmentImageDecodeFailed("over_limit", `SVG renders to about ${small.width * factor}x${small.height * factor}, over the pixel cap`);
  }
  // The largest scale whose render the probe allows to stay within the pixel cap.
  const capScale = Math.sqrt(SVG_RASTER_MAX_PIXELS / highest);
  const scale = scaleFor
    ? Math.min(capScale, scaleFor({ width: Math.max(0.5, small.width - 1) * factor, height: Math.max(0.5, small.height - 1) * factor }))
    : 1;

  const full = path.join(job.scratch, "full.png");
  assertSucceeded(job, await runProcess(job, job.config.binaries.vips, [
    "svgload_source", "[descriptor=0]", `${full}[compression=1]`, "--dpi", dpi,
    ...(scale > 0 && scale !== 1 ? ["--scale", String(scale)] : []),
  ], { timeoutMs: job.limits.timeoutMs, blockUntrusted: false, stdinFile: input }), "vips svgload");
  const rendered = await probeSize(job, full);
  if (rendered.width * rendered.height > SVG_RASTER_MAX_PIXELS) {
    throw new AttachmentImageDecodeFailed("over_limit", `SVG renders to ${rendered.width}x${rendered.height}, over the pixel cap`);
  }
  return full;
}

/** An attachment SVG's thumbnail or preview: rendered at full size, then the still pipeline. */
async function renderSvg(job: Job, bytes: Buffer, target: AttachmentImageTarget): Promise<Buffer> {
  return renderStill(job, await rasteriseSvg(job, bytes), target);
}

// ---------------------------------------------------------------------------
// Sniffing: only these formats ever reach libvips
// ---------------------------------------------------------------------------

const RASTER_EXTENSIONS: Readonly<Record<AttachmentRasterFormat, string>> = {
  heif: "heic",
  jpeg: "jpg",
  png: "png",
  webp: "webp",
  gif: "gif",
};

/** The raster format the magic bytes say, or null for anything we do not pass to libvips. */
export function sniffAttachmentRasterFormat(bytes: Buffer): AttachmentRasterFormat | null {
  const startsWith = (magic: number[], offset = 0) => bytes.length >= offset + magic.length
    && magic.every((byte, index) => bytes[offset + index] === byte);
  if (startsWith([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])) return "png";
  if (startsWith([0xff, 0xd8, 0xff])) return "jpeg";
  if (bytes.length >= 6) {
    const header = bytes.toString("latin1", 0, 6);
    if (header === "GIF87a" || header === "GIF89a") return "gif";
  }
  if (bytes.length >= 12 && bytes.toString("latin1", 0, 4) === "RIFF" && bytes.toString("latin1", 8, 12) === "WEBP") return "webp";
  if (bytes.length >= 16 && bytes.toString("latin1", 4, 8) === "ftyp") {
    // The same brands the upload routes call image/heic or image/heif; AVIF is not passed.
    const boxSize = Math.min(bytes.readUInt32BE(0), bytes.length);
    const majorBrand = bytes.toString("latin1", 8, 12);
    const brands = new Set<string>();
    for (let offset = 16; offset + 4 <= boxSize; offset += 4) brands.add(bytes.toString("latin1", offset, offset + 4));
    if (["heic", "heix", "hevc", "hevx"].includes(majorBrand)) return "heif";
    if (!brands.has("avif") && !brands.has("avis") && ["mif1", "msf1"].includes(majorBrand)) return "heif";
  }
  return null;
}

// ---------------------------------------------------------------------------
// Jobs
// ---------------------------------------------------------------------------

let config: NativeImageDecodeConfig | null = null;
let scheduler: ImageDecodeScheduler | null = null;

function runtime(): { config: NativeImageDecodeConfig; scheduler: ImageDecodeScheduler } {
  if (!config || !scheduler) {
    config = nativeImageDecodeConfigFromEnv();
    scheduler = new ImageDecodeScheduler(config);
  }
  return { config, scheduler };
}

/** Test seam: replace the configuration (and with it the scheduler); null restores the environment's. */
export function setNativeImageDecodeConfigForTests(next: NativeImageDecodeConfig | null): void {
  config = next;
  scheduler = next ? new ImageDecodeScheduler(next) : null;
}

/** Jobs with no uploader in their context share this key. */
const UNKEYED = imageDecodeKey({});

const SAFE_PATH_RE = /^[A-Za-z0-9_./-]+$/;

function noteFailure(kind: AttachmentImageDecodeKind, error: AttachmentImageDecodeFailed, context: AttachmentImageDecodeContext): void {
  if (error.reason === "over_limit" || error.reason === "unsupported") {
    console.warn(`[attachment-image-decode] skipped: ${error.reason}`, { attachmentId: context.attachmentId ?? null, kind, detail: error.message });
    return;
  }
  attachmentImageDecodeFailuresTotal.inc({ kind, reason: error.reason });
  console.error(`[attachment-image-decode] decoder ${error.reason}`, {
    attachmentId: context.attachmentId ?? null,
    kind,
    detail: error.message,
  });
}

/**
 * Runs `body` in a scheduler slot, in a fresh private temp dir, under
 * `limits`; the temp dir goes whatever happens. A queue refusal becomes
 * AttachmentImageDecodeUnavailable. `onJob` sees the job once it exists (its
 * peak RSS, for the caller's metrics).
 */
async function runInSlot<R>(
  ticket: ImageDecodeTicket,
  limitsOf: (config: NativeImageDecodeConfig) => NativeImageDecodeLimits,
  threadLimitIsHost: boolean,
  onJob: (job: Job) => void,
  body: (job: Job) => Promise<R>,
): Promise<R> {
  const { config: current, scheduler: currentScheduler } = runtime();
  return currentScheduler.run(ticket, async () => {
    let dir: string;
    try {
      dir = await mkdtemp(path.join(current.tmpRoot, "slock-image-decode-"));
    } catch (error) {
      throw new AttachmentImageDecodeUnavailable("io_error", "could not create the decode temp dir", { cause: error });
    }
    try {
      if (!SAFE_PATH_RE.test(dir)) throw new AttachmentImageDecodeUnavailable("io_error", "decode temp dir path has unexpected characters");
      await makeJobDirs(dir).catch((error: unknown) => {
        throw new AttachmentImageDecodeUnavailable("io_error", "could not set up the decode temp dir", { cause: error });
      });
      const limits = limitsOf(current);
      const job: Job = { config: current, limits, threadLimitIsHost, inputDir: inputDirOf(dir), scratch: scratchDirOf(dir), deadline: performance.now() + limits.jobTimeoutMs, processes: 0, peakRssBytes: null };
      onJob(job);
      return await body(job);
    } finally {
      await removeJobDir(current, dir);
    }
  }).catch((error: unknown) => {
    if (error instanceof ImageDecodeQueueRefusal) throw new AttachmentImageDecodeUnavailable(error.reason, error.message);
    throw error;
  });
}

/** An attachment job: in the attachment series (slock_attachment_image_decode_*) under its kind. */
async function runJob(
  kind: AttachmentImageDecodeKind | (() => AttachmentImageDecodeKind),
  context: AttachmentImageDecodeContext,
  body: (job: Job) => Promise<Buffer>,
): Promise<Buffer> {
  const startedAt = performance.now();
  let job: Job | null = null;
  let outcome = "ok";
  const kindOf = () => (typeof kind === "function" ? kind() : kind);
  try {
    const ticket: ImageDecodeTicket = { key: context.key ?? UNKEYED, class: context.background ? "background" : "interactive", surface: "attachment" };
    return await runInSlot(ticket, attachmentLimits, true, (started) => {
      job = started;
    }, body);
  } catch (error) {
    if (error instanceof AttachmentImageDecodeFailed) {
      outcome = error.reason;
      noteFailure(kindOf(), error, context);
    } else if (error instanceof AttachmentImageDecodeUnavailable) {
      outcome = "unavailable";
      console.error("[attachment-image-decode] decoder unavailable", {
        attachmentId: context.attachmentId ?? null,
        kind: kindOf(),
        reason: error.reason,
        detail: error.message,
      });
    } else {
      outcome = "unavailable";
    }
    throw error;
  } finally {
    const finalKind = kindOf();
    attachmentImageDecodeDurationSeconds.observe({ kind: finalKind, outcome }, (performance.now() - startedAt) / 1000);
    const peak = (job as Job | null)?.peakRssBytes;
    if (peak) attachmentImageDecodePeakRssBytes.observe({ kind: finalKind }, peak);
  }
}

/**
 * A WebP thumbnail of an image attachment's bytes, made by native libvips
 * processes. `svg` says the attachment's type is SVG (its bytes must also
 * look like SVG); otherwise the format is read from the magic bytes, and only
 * HEIC/HEIF, JPEG, PNG, WebP and GIF are decoded. A GIF animates within the
 * GIF budgets. Rejects with AttachmentImageDecodeFailed (final; `over_limit`
 * and `unsupported` are skips) or AttachmentImageDecodeUnavailable (retryable).
 */
export async function renderAttachmentThumbnail(
  bytes: Buffer,
  options: { svg: boolean },
  context: AttachmentImageDecodeContext = {},
): Promise<Buffer> {
  if (options.svg) return renderAttachmentSvg(bytes, ATTACHMENT_THUMBNAIL_TARGET, "svg_thumbnail", context);
  const format = sniffAttachmentRasterFormat(bytes);
  if (!format) {
    throw new AttachmentImageDecodeFailed("unsupported", "the bytes are not HEIC/HEIF, JPEG, PNG, WebP or GIF");
  }
  let animated = false;
  return runJob(() => (animated ? "gif_animated" : format), context, async (job) => {
    const input = await writeInput(job, bytes, `in.${RASTER_EXTENSIONS[format]}`);
    const size = await probeSize(job, input);
    if (size.width * size.height > ATTACHMENT_IMAGE_MAX_PIXELS) {
      throw new AttachmentImageDecodeFailed("over_limit", `${size.width}x${size.height} is over the ${ATTACHMENT_IMAGE_MAX_PIXELS}-pixel cap`);
    }
    if (format === "gif") {
      const thumbnail = await renderAnimatedGif(job, input, size, ATTACHMENT_THUMBNAIL_TARGET, context);
      if (thumbnail) {
        animated = true;
        return thumbnail;
      }
    }
    return renderStill(job, input, ATTACHMENT_THUMBNAIL_TARGET);
  });
}

/** The larger safe bitmap the image lightbox shows for an SVG attachment. */
export function renderAttachmentSvgRasterPreview(bytes: Buffer, context: AttachmentImageDecodeContext = {}): Promise<Buffer> {
  return renderAttachmentSvg(bytes, ATTACHMENT_SVG_RASTER_PREVIEW_TARGET, "svg_preview", context);
}

function renderAttachmentSvg(
  bytes: Buffer,
  target: AttachmentImageTarget,
  kind: "svg_thumbnail" | "svg_preview",
  context: AttachmentImageDecodeContext,
): Promise<Buffer> {
  // Compressed SVG and raster bytes under an SVG type are not rendered.
  if (sniffUploadedImageKind(bytes) !== "svg") {
    return Promise.reject(new AttachmentImageDecodeFailed("unsupported", "the bytes of an SVG attachment are not SVG text"));
  }
  return runJob(kind, context, (job) => renderSvg(job, bytes, target));
}

// ---------------------------------------------------------------------------
// App icons and MCP server icons (#raft-architecture:#75 step 2, design §3.3)
// ---------------------------------------------------------------------------
//
// The same processes, limits and hostile-output reads as attachments, under
// the tighter NativeImageDecodeConfig.iconLimits: the librsvg render sharp
// cannot interrupt is here a process SIGKILLed at the deadline, and its slot
// comes back at once. Used only for the surfaces SLOCK_IMAGE_DECODE_NATIVE_SURFACES
// names (nativeSurfaces.ts); the callers map the errors to their refusals.
// Not in the attachment series (slock_attachment_image_decode_*): their kind
// label is a closed set dashboards read. Icon jobs have their own
// (slock_image_decode_icon_*, by surface); the scheduler's series carry the
// surface too.
//
// Rasters: only PNG, JPEG, GIF and WebP (each caller narrows that further),
// read from the magic bytes; anything else (TIFF, BMP, HEIC, AVIF, ...) is
// `unsupported` before a process runs. sharp's path also read TIFF; the
// callers refuse it with their bad-format refusal.

/** An icon surface that may decode here. */
export type NativeIconSurface = "app_icon" | "mcp_icon";

export interface NativeIconDecodeContext {
  surface: NativeIconSurface;
  /** Whose job it is: the acting user or agent (imageDecodeKey). Jobs without one share one key. */
  key?: ImageDecodeKey;
}

/** The raster formats an icon may be, read from the magic bytes; each recipe's caller says which it takes. */
export type NativeIconRasterFormat = "png" | "jpeg" | "gif" | "webp";

/** The largest WebP an icon recipe accepts back. */
const ICON_MAX_OUTPUT_BYTES = 1024 * 1024;

type IconSource = { kind: "svg" } | { kind: "raster"; format: NativeIconRasterFormat };

/**
 * What the icon's bytes are, before a slot is taken: SVG text, or one of the
 * raster formats the caller takes. Gzip (a compressed SVG), HEIC, other
 * formats and bytes that are no image are `unsupported`.
 */
function iconSource(bytes: Buffer, accepts: readonly NativeIconRasterFormat[]): IconSource {
  const kind = sniffUploadedImageKind(bytes);
  if (kind === "gzip") throw new AttachmentImageDecodeFailed("unsupported", "gzip (a compressed SVG) is not rendered");
  if (kind === "svg") return { kind: "svg" };
  const format = sniffAttachmentRasterFormat(bytes);
  if (!format || format === "heif" || !accepts.includes(format)) {
    throw new AttachmentImageDecodeFailed("unsupported", `the bytes are not ${accepts.join(", ")} or SVG`);
  }
  return { kind: "raster", format };
}

/**
 * The file the icon's last steps read: a raster written as it came (its size
 * checked with `vipsheader` first: NATIVE_ICON_MAX_PIXELS, and `maxSide` when
 * given), or an SVG rendered at `scaleFor` of its full size.
 */
async function iconInput(job: Job, bytes: Buffer, source: IconSource, scaleFor: SvgRenderScale, maxSide?: number): Promise<string> {
  if (source.kind === "svg") return rasteriseSvg(job, bytes, scaleFor);
  const input = await writeInput(job, bytes, `in.${RASTER_EXTENSIONS[source.format]}`);
  const { width, height } = await probeSize(job, input);
  if (width * height > NATIVE_ICON_MAX_PIXELS || (maxSide !== undefined && (width > maxSide || height > maxSide))) {
    throw new AttachmentImageDecodeFailed("over_limit", `${width}x${height} is over the icon size cap`);
  }
  return input;
}

/**
 * An icon job, in the icon series: slock_image_decode_icon_duration_seconds
 * by surface and outcome (ok, or the failure's or unavailability's reason;
 * `error` for anything else), and its peak RSS by surface. A refusal before
 * a slot is taken (iconSource) is no job and is not recorded.
 */
async function runIconJob<R>(context: NativeIconDecodeContext, body: (job: Job) => Promise<R>): Promise<R> {
  const ticket: ImageDecodeTicket = { key: context.key ?? UNKEYED, class: "interactive", surface: context.surface };
  // The run, not the wait for a slot; a job the queue refused: its wait.
  let startedAt = performance.now();
  let job: Job | null = null;
  let outcome = "ok";
  try {
    return await runInSlot(ticket, (current) => current.iconLimits, false, (started) => {
      job = started;
      startedAt = performance.now();
    }, body);
  } catch (error) {
    if (error instanceof AttachmentImageDecodeFailed) {
      outcome = error.reason;
      if (error.reason !== "over_limit" && error.reason !== "unsupported") {
        console.error(`[image-decode] icon decoder ${error.reason}`, { surface: context.surface, detail: error.message });
      }
    } else if (error instanceof AttachmentImageDecodeUnavailable) {
      outcome = error.reason;
      console.error("[image-decode] icon decoder unavailable", { surface: context.surface, reason: error.reason, detail: error.message });
    } else {
      outcome = "error";
    }
    throw error;
  } finally {
    imageDecodeIconDurationSeconds.observe({ surface: context.surface, outcome }, (performance.now() - startedAt) / 1000);
    const peak = (job as Job | null)?.peakRssBytes;
    if (peak) imageDecodeIconPeakRssBytes.observe({ surface: context.surface }, peak);
  }
}

/**
 * Recipe `square_webp(size, quality)`: the icon (raster or SVG) as a
 * size × size WebP, centre-cropped and enlarged as needed (sharp's
 * `resize(size, size, { fit: "cover" })`), converted to sRGB, metadata
 * stripped, the EXIF orientation ignored (as sharp without `.rotate()`).
 * The WebP must be exactly size × size (output_invalid otherwise). An SVG is
 * drawn at about `size` (its shorter side), not at full size. Rejects with AttachmentImageDecodeFailed (the bytes' fault; reason
 * `timeout` when killed at the deadline) or AttachmentImageDecodeUnavailable
 * (ours: try again).
 */
export function renderNativeSquareWebp(
  bytes: Buffer,
  options: { size: number; quality: number; rasterFormats: readonly NativeIconRasterFormat[]; maxSide?: number },
  context: NativeIconDecodeContext,
): Promise<Buffer> {
  let source: IconSource;
  try {
    source = iconSource(bytes, options.rasterFormats);
  } catch (error) {
    return Promise.reject(error);
  }
  const target: AttachmentImageTarget = {
    maxWidth: options.size,
    maxHeight: options.size,
    quality: options.quality,
    maxOutputBytes: ICON_MAX_OUTPUT_BYTES,
    cover: true,
    noRotate: true,
  };
  return runIconJob(context, async (job) => {
    const input = await iconInput(job, bytes, source, (full) => options.size / Math.min(full.width, full.height), options.maxSide);
    return renderStill(job, input, target);
  });
}

/** An icon fitted into a square, as 8-bit RGBA pixels (alpha 255 everywhere when the image has none). */
export interface NativeAlphaMaskPixels {
  width: number;
  height: number;
  /** width × height × 4 bytes, RGBA. */
  rgba: Buffer;
}

/**
 * Recipe `alpha_mask(content)`: the icon (raster or SVG) fitted inside
 * content × content (sharp's `resize(content, content, { fit: "inside" })`,
 * enlarged as needed) as raw sRGB pixels, written by the decoder
 * (`vips colourspace … srgb` to a `.raw` file, libvips' rawsave) and read
 * back as exactly width × height × 4 (or × 3, no alpha) bytes. The caller
 * makes the mask from these server-side; nothing it encodes is the upload's.
 */
export function renderNativeAlphaMask(
  bytes: Buffer,
  options: { content: number; rasterFormats: readonly NativeIconRasterFormat[] },
  context: NativeIconDecodeContext,
): Promise<NativeAlphaMaskPixels> {
  let source: IconSource;
  try {
    source = iconSource(bytes, options.rasterFormats);
  } catch (error) {
    return Promise.reject(error);
  }
  const { content } = options;
  return runIconJob(context, async (job) => {
    const input = await iconInput(job, bytes, source, (full) => content / Math.max(full.width, full.height));
    const fitted = path.join(job.scratch, "fitted.png");
    assertSucceeded(job, await runProcess(job, job.config.binaries.vips, [
      "thumbnail", input, `${fitted}[strip,compression=1]`, String(content),
      "--height", String(content),
      "--size", "both",
      "--no-rotate",
      "--fail-on", "warning",
    ], { timeoutMs: job.limits.timeoutMs, blockUntrusted: true }), "vips thumbnail");
    const { width, height } = await probeSize(job, fitted);
    if (width > content || height > content) {
      throw new AttachmentImageDecodeFailed("output_invalid", `fitted icon is ${width}x${height}, not inside ${content}x${content}`);
    }
    const raw = path.join(job.scratch, "pixels.raw");
    assertSucceeded(job, await runProcess(job, job.config.binaries.vips, ["colourspace", fitted, raw, "srgb"], {
      timeoutMs: job.limits.timeoutMs,
      blockUntrusted: true,
    }), "vips colourspace rawsave");
    const pixels = width * height;
    const data = await readDecoderFile(raw, pixels * 4);
    if (typeof data === "string") throw new AttachmentImageDecodeFailed("output_invalid", `pixels are ${data}`);
    if (data.length === pixels * 4) return { width, height, rgba: data };
    if (data.length !== pixels * 3) {
      throw new AttachmentImageDecodeFailed("output_invalid", `pixels are ${data.length} bytes, not ${width}x${height} RGB(A)`);
    }
    const rgba = Buffer.alloc(pixels * 4, 0xff);
    for (let i = 0; i < pixels; i += 1) data.copy(rgba, i * 4, i * 3, i * 3 + 3);
    return { width, height, rgba };
  });
}
