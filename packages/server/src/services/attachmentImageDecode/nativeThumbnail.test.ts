// The native attachment thumbnailer (#raft-architecture:#72) against the real
// libvips tools on this host (vipsheader, vips; choom; prlimit; GNU
// time), plus fake tools for crashes, hangs and missing binaries.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { chmod, link, mkdir, mkdtemp, readdir, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import sharp from "sharp";
import { afterAll, afterEach, beforeAll, describe, it } from "vitest";
import { attachmentImageDecodeFailuresTotal, attachmentImageDecodePeakRssBytes } from "../../metrics";
import { HOST_SAFE_HEIC_MEMORY_LIMIT_BYTES } from "../../test/nativeImageDecodeFixture";
import {
  AttachmentImageDecodeFailed,
  AttachmentImageDecodeUnavailable,
  nativeImageDecodeConfigFromEnv,
  readDecoderFile,
  renderAttachmentSvgRasterPreview,
  renderAttachmentThumbnail,
  setNativeImageDecodeConfigForTests,
  sniffAttachmentRasterFormat,
  type NativeImageDecodeConfig,
} from "./nativeThumbnail";
import { stripWebpMetadata, webpChunkIds } from "./webpContainer";

const fixture = (name: string) => readFileSync(new URL(`../../routes/fixtures/${name}`, import.meta.url));
const heic = fixture("preview-sample.heic");
const gpsHeic = fixture("exif-gps.heic");

let dir: string;
let tmpRoot: string;

beforeAll(async () => {
  dir = await mkdtemp(path.join(tmpdir(), "native-thumbnail-test-"));
  tmpRoot = path.join(dir, "decode-tmp");
  await mkdir(tmpRoot);
});

afterAll(async () => {
  setNativeImageDecodeConfigForTests(null);
  await rm(dir, { recursive: true, force: true });
});

afterEach(() => setNativeImageDecodeConfigForTests(null));

/** The environment's configuration with overrides; temp dirs under this test's own root. */
function configure(overrides: Partial<NativeImageDecodeConfig> = {}): NativeImageDecodeConfig {
  const config: NativeImageDecodeConfig = {
    ...nativeImageDecodeConfigFromEnv({}),
    // See test/nativeImageDecodeFixture.ts: host libheif needs more than the image's 512 MiB.
    memoryLimitBytes: HOST_SAFE_HEIC_MEMORY_LIMIT_BYTES,
    tmpRoot,
    ...overrides,
  };
  setNativeImageDecodeConfigForTests(config);
  return config;
}

async function fakeTool(name: string, script: string): Promise<string> {
  const file = path.join(dir, name);
  await writeFile(file, `#!/bin/sh\n${script}\n`);
  await chmod(file, 0o755);
  return file;
}

async function decodeError(promise: Promise<unknown>): Promise<AttachmentImageDecodeFailed | AttachmentImageDecodeUnavailable> {
  try {
    await promise;
  } catch (error) {
    if (error instanceof AttachmentImageDecodeFailed || error instanceof AttachmentImageDecodeUnavailable) return error;
    throw error;
  }
  assert.fail("expected the decode to fail");
}

async function leftoverTempDirs(): Promise<string[]> {
  return (await readdir(tmpRoot)).filter((entry) => entry.startsWith("slock-image-decode-"));
}

async function failureCount(kind: string, reason: string): Promise<number> {
  const metric = await attachmentImageDecodeFailuresTotal.get();
  return metric.values.find((value) => value.labels.kind === kind && value.labels.reason === reason)?.value ?? 0;
}

async function peakRssCount(kind: string): Promise<number> {
  const metric = await attachmentImageDecodePeakRssBytes.get();
  return metric.values.find((value) => value.metricName?.endsWith("_count") && value.labels.kind === kind)?.value ?? 0;
}

/** No such process, not even a zombie (PID 1 or a subreaper may take a moment to reap an orphan). */
async function assertGone(pidFile: string): Promise<void> {
  const pid = Number((await readFile(pidFile, "utf8")).trim());
  assert.ok(pid > 1);
  const isGone = () => {
    try {
      process.kill(pid, 0);
      return false;
    } catch {
      return true;
    }
  };
  for (let i = 0; i < 40 && !isGone(); i += 1) await new Promise((resolve) => setTimeout(resolve, 25));
  assert.ok(isGone(), `${path.basename(pidFile)}: ${pid} was left behind`);
}

/** A grayscale JPEG carrying an RGB profile. */
async function grayJpegWithRgbProfile(): Promise<Buffer> {
  const flat = () => sharp({ create: { width: 64, height: 48, channels: 3, background: "#808080" } });
  const icc = (await sharp(await flat().withIccProfile("srgb").jpeg().toBuffer()).metadata()).icc!;
  const gray = await flat().toColourspace("b-w").jpeg().toBuffer();
  const payload = Buffer.concat([Buffer.from("ICC_PROFILE\0\x01\x01", "latin1"), icc]);
  const marker = Buffer.from([0xff, 0xe2, 0, 0]);
  marker.writeUInt16BE(payload.length + 2, 2);
  return Buffer.concat([gray.subarray(0, 2), marker, payload, gray.subarray(2)]);
}

const metadataChunks = (webp: Buffer) => (webpChunkIds(webp) ?? []).filter((id) => id === "EXIF" || id === "XMP " || id === "ICCP");

describe("real libvips: thumbnails of every passed format", () => {
  it("HEIC, JPEG, PNG (alpha kept), WebP and GIF become WebP thumbnails, never enlarged, 320 px wide at most", async () => {
    configure();
    const png = await sharp({ create: { width: 640, height: 2000, channels: 4, background: { r: 0, g: 0, b: 255, alpha: 0.5 } } }).png().toBuffer();
    const jpeg = await sharp({ create: { width: 1000, height: 500, channels: 3, background: "#808080" } }).jpeg().toBuffer();
    const webp = await sharp({ create: { width: 100, height: 60, channels: 3, background: "#ff0000" } }).webp().toBuffer();
    const gif = await sharp({ create: { width: 40, height: 30, channels: 3, background: "#00ff00" } }).gif().toBuffer();
    const cases: Array<[Buffer, number, number, boolean]> = [
      [heic, 32, 32, false],
      [jpeg, 320, 160, false],
      // Height unbounded (width-only resize), as with sharp's resize(320).
      [png, 320, 1000, true],
      [webp, 100, 60, false],
      [gif, 40, 30, false],
    ];
    for (const [bytes, width, height, alpha] of cases) {
      const thumbnail = await renderAttachmentThumbnail(bytes, { svg: false }, { attachmentId: "real" });
      const metadata = await sharp(thumbnail).metadata();
      assert.equal(metadata.format, "webp");
      assert.equal(metadata.width, width);
      assert.equal(metadata.height, height);
      assert.equal(metadata.hasAlpha, alpha);
      assert.deepEqual(metadataChunks(thumbnail), []);
    }
    assert.deepEqual(await leftoverTempDirs(), []);
  });

  it("strips EXIF (GPS, Make/Model), XMP and ICC from JPEG and HEIC, converting to sRGB as sharp did", async () => {
    configure();
    const gpsExif = {
      IFD0: { Make: "LeakCam", Model: "GPS Leak 1" },
      IFD3: { GPSLatitudeRef: "N", GPSLatitude: "51/1 30/1 0/1", GPSLongitudeRef: "W", GPSLongitude: "0/1 7/1 0/1" },
    };
    const p3Jpeg = await sharp({ create: { width: 64, height: 48, channels: 3, background: { r: 40, g: 160, b: 90 } } })
      .jpeg()
      .withIccProfile("p3")
      .withExif(gpsExif)
      .toBuffer();
    const source = await sharp(p3Jpeg).metadata();
    assert.ok(source.exif && source.icc, "the fixture carries EXIF and an ICC profile");
    assert.ok((await sharp(gpsHeic).metadata()).exif, "the HEIC fixture carries EXIF with GPS");

    for (const bytes of [p3Jpeg, gpsHeic]) {
      const thumbnail = await renderAttachmentThumbnail(bytes, { svg: false });
      assert.deepEqual(metadataChunks(thumbnail), [], "no EXIF, XMP or ICCP chunk");
      assert.equal(thumbnail.includes(Buffer.from("LeakCam")), false);
      assert.equal(thumbnail.includes(Buffer.from("ScoutCam")), false);
      const metadata = await sharp(thumbnail).metadata();
      assert.equal(metadata.exif, undefined);
      assert.equal(metadata.icc, undefined);
    }

    // Colour: the same sRGB pixels sharp's pipeline (the one replaced) made.
    const today = await sharp(p3Jpeg).rotate().resize(320, undefined, { withoutEnlargement: true }).webp({ quality: 75 }).toBuffer();
    const ours = await renderAttachmentThumbnail(p3Jpeg, { svg: false });
    const mean = async (webp: Buffer) => (await sharp(webp).stats()).channels.map((channel) => channel.mean);
    const [expected, actual] = [await mean(today), await mean(ours)];
    for (let channel = 0; channel < 3; channel += 1) {
      assert.ok(Math.abs(expected[channel]! - actual[channel]!) < 4, `channel ${channel}: sharp ${expected[channel]} vs native ${actual[channel]}`);
    }
  });

  it("a grayscale JPEG with an RGB profile still gets its thumbnail (the profile is ignored, as by sharp)", async () => {
    configure();
    const stats = await sharp(await renderAttachmentThumbnail(await grayJpegWithRgbProfile(), { svg: false })).stats();
    for (const channel of stats.channels) assert.ok(Math.abs(channel.mean - 128) < 4, `mean ${channel.mean}`);
  });

  it("retries once without the colour conversion on exactly libvips 8.14's profile mismatch", async () => {
    const jpeg = await grayJpegWithRgbProfile();
    const binaries = nativeImageDecodeConfigFromEnv({}).binaries;
    for (const [line, works] of [["icc_transform: unable to load or find any compatible input profile", true], ["icc_transform: other", false]] as const) {
      const vips = await fakeTool("vips-icc", `case "$*" in *--export-profile*) echo "${line}" >&2; exit 1;; esac\nexec vips "$@"`);
      configure({ binaries: { ...binaries, vips } });
      if (works) assert.equal((await sharp(await renderAttachmentThumbnail(jpeg, { svg: false })).metadata()).width, 64);
      else assert.ok((await decodeError(renderAttachmentThumbnail(jpeg, { svg: false }))) instanceof AttachmentImageDecodeFailed);
    }
  });

  it("auto-rotates by EXIF orientation", async () => {
    configure();
    const oriented = await sharp({ create: { width: 40, height: 20, channels: 3, background: "#ff0000" } })
      .jpeg()
      .withMetadata({ orientation: 6 })
      .toBuffer();
    const metadata = await sharp(await renderAttachmentThumbnail(oriented, { svg: false })).metadata();
    assert.equal(metadata.width, 20);
    assert.equal(metadata.height, 40);
  });

  it("refuses an image over the pixel cap from its header, before decoding (a skip, not a failure)", async () => {
    configure();
    // 8200 x 8200 is just over 64 Mi pixels; one colour keeps the PNG small.
    const huge = await sharp({ create: { width: 8200, height: 8200, channels: 3, background: "#000000" } }).png().toBuffer();
    const error = await decodeError(renderAttachmentThumbnail(huge, { svg: false }));
    assert.ok(error instanceof AttachmentImageDecodeFailed);
    assert.equal(error.reason, "over_limit");
  });

  it("passes nothing but HEIC/HEIF, JPEG, PNG, WebP and GIF to libvips", async () => {
    configure();
    const tiff = await sharp({ create: { width: 8, height: 8, channels: 3, background: "#000000" } }).tiff().toBuffer();
    const svg = Buffer.from(`<svg xmlns="http://www.w3.org/2000/svg" width="10" height="10"/>`);
    const pdf = Buffer.from("%PDF-1.4\n%âã\n1 0 obj<<>>endobj\n");
    for (const bytes of [tiff, svg, pdf, Buffer.from("plain text")]) {
      const error = await decodeError(renderAttachmentThumbnail(bytes, { svg: false }));
      assert.ok(error instanceof AttachmentImageDecodeFailed);
      assert.equal(error.reason, "unsupported");
    }
    assert.equal(sniffAttachmentRasterFormat(heic), "heif");
    assert.equal(sniffAttachmentRasterFormat(gpsHeic), "heif");
    const avif = Buffer.from(heic);
    avif.write("avif", 8, "latin1");
    assert.equal(sniffAttachmentRasterFormat(avif), null);
  });
});

describe("malformed bytes fail for good, fast, and the next decode works", () => {
  it("a truncated HEIC and HEICs with broken box lengths are final failures", async () => {
    configure();
    const truncated = heic.subarray(0, Math.floor(heic.length / 2));
    const brokenIloc = Buffer.from(heic);
    brokenIloc.writeUInt32BE(0x7ffffff0, heic.indexOf("iloc") - 4);
    const brokenMeta = Buffer.from(heic);
    brokenMeta.writeUInt32BE(0xfffffff0, heic.indexOf("meta") - 4);
    for (const bytes of [truncated, brokenIloc, brokenMeta]) {
      const startedAt = Date.now();
      const error = await decodeError(renderAttachmentThumbnail(bytes, { svg: false }, { attachmentId: "broken" }));
      assert.ok(error instanceof AttachmentImageDecodeFailed, String(error));
      assert.ok(["decode_error", "memory", "crash"].includes(error.reason), error.reason);
      assert.ok(Date.now() - startedAt < 5_000);
    }
    assert.equal((await sharp(await renderAttachmentThumbnail(heic, { svg: false })).metadata()).width, 32);
    assert.deepEqual(await leftoverTempDirs(), []);
  });

  it("a truncated JPEG, PNG or WebP fails rather than yielding half a thumbnail, as sharp did", async () => {
    configure();
    const image = () => sharp({ create: { width: 400, height: 300, channels: 3, background: "#808080", noise: { type: "gaussian", mean: 128, sigma: 40 } } });
    for (const bytes of [await image().jpeg().toBuffer(), await image().png().toBuffer(), await image().webp().toBuffer()]) {
      const cut = bytes.subarray(0, Math.floor(bytes.length / 2));
      await assert.rejects(sharp(cut).rotate().resize(320).webp().toBuffer());
      const error = await decodeError(renderAttachmentThumbnail(cut, { svg: false }));
      assert.ok(error instanceof AttachmentImageDecodeFailed, String(error));
      assert.equal(error.reason, "decode_error");
    }
  });
});

describe("limits: kill, crash, memory, missing tools, queue", () => {
  it("a hung decoder and its child are SIGKILLed at the time limit, leaving no orphan or zombie: final timeout, and the next decode works", async () => {
    const pidFile = path.join(dir, "hung.pid");
    const childPidFile = path.join(dir, "hung-child.pid");
    // The name a process gives itself must not pass for its parent in /proc/<pid>/stat.
    const hang = await fakeTool("hang) S 1 (", `echo $$ > ${pidFile}\nsleep 30 & echo $! > ${childPidFile}\nwait`);
    configure({ timeoutMs: 300, headerTimeoutMs: 300, binaries: { ...nativeImageDecodeConfigFromEnv({}).binaries, vipsheader: hang } });
    const before = await failureCount("jpeg", "timeout");
    const reapedBefore = await peakRssCount("jpeg");
    const startedAt = Date.now();
    const jpeg = await sharp({ create: { width: 8, height: 8, channels: 3, background: "#000000" } }).jpeg().toBuffer();
    const error = await decodeError(renderAttachmentThumbnail(jpeg, { svg: false }, { attachmentId: "hung" }));
    assert.ok(error instanceof AttachmentImageDecodeFailed);
    assert.equal(error.reason, "timeout");
    assert.ok(Date.now() - startedAt < 5_000);
    assert.equal(await failureCount("jpeg", "timeout"), before + 1);
    await assertGone(pidFile);
    await assertGone(childPidFile);
    // GNU time outlived the tool and reaped it (it reported its peak RSS).
    // Killed together, the tool's zombie would be PID 1's: the server's, in
    // its container, where check-server-image.sh looks for one.
    assert.equal(await peakRssCount("jpeg"), reapedBefore + 1);
    assert.deepEqual(await leftoverTempDirs(), []);

    configure();
    assert.equal((await sharp(await renderAttachmentThumbnail(jpeg, { svg: false })).metadata()).format, "webp");
  });

  it("one deadline covers all of a job's processes", async () => {
    const slowHeader = await fakeTool("slow-header", `sleep 0.3; echo "$1: 10x10 uchar"`);
    const hang = await fakeTool("hang-vips", "exec sleep 30");
    configure({ jobTimeoutMs: 800, binaries: { ...nativeImageDecodeConfigFromEnv({}).binaries, vipsheader: slowHeader, vips: hang } });
    const startedAt = Date.now();
    const error = await decodeError(renderAttachmentThumbnail(heic, { svg: false }));
    assert.equal(error.reason, "timeout");
    assert.ok(Date.now() - startedAt < 3_000);
  });

  it("a decoder killed by a signal is a final crash", async () => {
    const segv = await fakeTool("segv", "kill -SEGV $$");
    configure({ binaries: { ...nativeImageDecodeConfigFromEnv({}).binaries, vipsheader: segv } });
    const before = await failureCount("heif", "crash");
    const error = await decodeError(renderAttachmentThumbnail(heic, { svg: false }));
    assert.ok(error instanceof AttachmentImageDecodeFailed);
    assert.equal(error.reason, "crash");
    assert.equal(await failureCount("heif", "crash"), before + 1);
  });

  it("every process runs under RLIMIT_DATA, and a decode over it fails for good", async () => {
    const limits = await fakeTool("limits", `grep "Max data size" /proc/self/limits >&2; grep "Max core file size" /proc/self/limits >&2; echo "oom $(cat /proc/self/oom_score_adj)" >&2; exit 3`);
    configure({ memoryLimitBytes: 123 * 1024 * 1024, binaries: { ...nativeImageDecodeConfigFromEnv({}).binaries, vipsheader: limits } });
    const error = await decodeError(renderAttachmentThumbnail(heic, { svg: false }));
    assert.match(error.message, new RegExp(`Max data size\\s+${123 * 1024 * 1024}\\s+${123 * 1024 * 1024}`));
    assert.match(error.message, /Max core file size\s+0\s+0/);
    assert.match(error.message, /oom 1000/, "the kernel's first choice when memory runs out");

    // The real thumbnailer with 24 MiB of data: libvips cannot finish (cleanly or not).
    configure({ memoryLimitBytes: 24 * 1024 * 1024 });
    const noisy = await sharp({
      create: { width: 3000, height: 3000, channels: 3, background: "#000000", noise: { type: "gaussian", mean: 128, sigma: 40 } },
    }).png({ compressionLevel: 1 }).toBuffer();
    const limited = await decodeError(renderAttachmentThumbnail(noisy, { svg: false }));
    assert.ok(limited instanceof AttachmentImageDecodeFailed, String(limited));
    assert.ok(["decode_error", "memory", "crash", "timeout"].includes(limited.reason), limited.reason);
  });

  it("records the processes' peak RSS from GNU time", async () => {
    configure();
    const before = (await attachmentImageDecodePeakRssBytes.get()).values.find((value) => value.metricName?.endsWith("_count") && value.labels.kind === "png")?.value ?? 0;
    await renderAttachmentThumbnail(await sharp({ create: { width: 64, height: 64, channels: 3, background: "#000000" } }).png().toBuffer(), { svg: false });
    const metric = await attachmentImageDecodePeakRssBytes.get();
    const count = metric.values.find((value) => value.metricName?.endsWith("_count") && value.labels.kind === "png")?.value ?? 0;
    const sum = metric.values.find((value) => value.metricName?.endsWith("_sum") && value.labels.kind === "png")?.value ?? 0;
    assert.equal(count, before + 1);
    assert.ok(sum > 1024 * 1024);
  });

  it("a missing tool or prlimit is a retryable spawn error, never a final failure", async () => {
    const binaries = nativeImageDecodeConfigFromEnv({}).binaries;
    for (const overrides of [{ choom: "/nonexistent/choom" }, { prlimit: "/nonexistent/prlimit" }, { vipsheader: "/nonexistent/vipsheader" }, { time: "/nonexistent/time" }]) {
      configure({ binaries: { ...binaries, ...overrides } });
      const error = await decodeError(renderAttachmentThumbnail(heic, { svg: false }));
      assert.ok(error instanceof AttachmentImageDecodeUnavailable, `${JSON.stringify(overrides)}: ${String(error)}`);
      assert.equal(error.reason, "spawn_error");
    }
    assert.deepEqual(await leftoverTempDirs(), []);
  });

  it("a wrapper's own failure, a full disk or the host's thread limit is retryable; a tool printing the wrappers' words is not", async () => {
    const binaries = nativeImageDecodeConfigFromEnv({}).binaries;
    const render = () => decodeError(renderAttachmentThumbnail(heic, { svg: false }));
    const prlimitFails = await fakeTool("prlimit-fails", `echo "prlimit: failed to set the DATA resource limit: Operation not permitted" >&2; exit 1`);
    const timeFails = await fakeTool("time-fails", `echo "time: cannot fork: Resource temporarily unavailable" >&2; exit 125`);
    for (const overrides of [{ choom: prlimitFails }, { prlimit: prlimitFails }, { time: timeFails }]) {
      configure({ binaries: { ...binaries, ...overrides } });
      const error = await render();
      assert.ok(error instanceof AttachmentImageDecodeUnavailable, String(error));
      assert.equal(error.reason, "spawn_error");
    }

    const noSpace = "unix error: No space left on device";
    const toolCases: Array<[string, string, Partial<NativeImageDecodeConfig>, string, boolean]> = [
      ["disk-file", `echo "$PWD/thumb.png: write error" >&2; echo "${noSpace}" >&2; exit 1`, {}, "io_error", true],
      ["disk-buffer", `echo "wbuffer_write: write failed" >&2; echo "${noSpace}" >&2; exit 1`, {}, "io_error", true],
      ["threads", `echo "glib: Error creating thread: Resource temporarily unavailable" >&2; exit 1`, {}, "spawn_error", true],
      // The same message once the tool has used much of its memory limit.
      ["threads-memory", `echo "glib: Error creating thread: Resource temporarily unavailable" >&2; exit 1`, { memoryLimitBytes: 3 * 1024 * 1024 }, "decode_error", false],
      ["spoof", `printf '%s\\n' "prlimit: failed" "choom: failed" "time: cannot fork: Resource temporarily unavailable" "evil: write error" "${noSpace}" "x ${noSpace}" >&2; exit 1`, {}, "decode_error", false],
    ];
    for (const [name, script, overrides, reason, retryable] of toolCases) {
      configure({ ...overrides, binaries: { ...binaries, vipsheader: await fakeTool(name, script) } });
      const error = await render();
      assert.equal(error.reason, reason, `${name}: ${String(error)}`);
      assert.equal(error instanceof AttachmentImageDecodeUnavailable, retryable, name);
    }
  });

  it("a background job waits longer for a slot than one a request waits for", async () => {
    const slow = await fakeTool("slow-bg", "sleep 0.5; exit 1");
    configure({ queueTimeoutMs: 50, backgroundQueueTimeoutMs: 5_000, binaries: { ...nativeImageDecodeConfigFromEnv({}).binaries, vipsheader: slow } });
    const [running, inline, background] = await Promise.all([{}, {}, { background: true }].map((context) =>
      decodeError(renderAttachmentThumbnail(heic, { svg: false }, context))));
    assert.ok(running instanceof AttachmentImageDecodeFailed);
    assert.equal(inline?.reason, "queue_timeout");
    assert.ok(background instanceof AttachmentImageDecodeFailed);
  });

  it("a full queue, or a wait past the queue timeout, is retryable", async () => {
    const slow = await fakeTool("slow", "sleep 1; exit 1");
    const binaries = { ...nativeImageDecodeConfigFromEnv({}).binaries, vipsheader: slow };
    configure({ concurrency: 1, queueLimit: 1, binaries });
    const running = decodeError(renderAttachmentThumbnail(heic, { svg: false }));
    const queued = decodeError(renderAttachmentThumbnail(heic, { svg: false }));
    const refused = await decodeError(renderAttachmentThumbnail(heic, { svg: false }));
    assert.ok(refused instanceof AttachmentImageDecodeUnavailable);
    assert.equal(refused.reason, "queue_full");
    assert.ok((await running) instanceof AttachmentImageDecodeFailed);
    assert.ok((await queued) instanceof AttachmentImageDecodeFailed);

    configure({ concurrency: 1, queueLimit: 4, queueTimeoutMs: 100, binaries });
    const first = decodeError(renderAttachmentThumbnail(heic, { svg: false }));
    const waited = await decodeError(renderAttachmentThumbnail(heic, { svg: false }));
    assert.ok(waited instanceof AttachmentImageDecodeUnavailable);
    assert.equal(waited.reason, "queue_timeout");
    await first;
  });

  it("the decoder gets a fixed environment without the server's secrets, and untrusted loaders blocked", async () => {
    const envFile = path.join(dir, "env.txt");
    const dumpEnv = await fakeTool("dumpenv", `env > ${envFile}; exit 1`);
    const previous = process.env.JWT_SECRET;
    process.env.JWT_SECRET = "server-secret-for-env-test";
    try {
      configure({ binaries: { ...nativeImageDecodeConfigFromEnv({}).binaries, vipsheader: dumpEnv } });
      await decodeError(renderAttachmentThumbnail(heic, { svg: false }));
    } finally {
      if (previous === undefined) delete process.env.JWT_SECRET;
      else process.env.JWT_SECRET = previous;
    }
    const env = Object.fromEntries((await readFile(envFile, "utf8")).trim().split("\n").map((line) => {
      const at = line.indexOf("=");
      return [line.slice(0, at), line.slice(at + 1)];
    }));
    assert.equal(env.VIPS_BLOCK_UNTRUSTED, "1");
    assert.equal(env.VIPS_CONCURRENCY, "1");
    assert.equal(env.PATH, "/usr/local/bin:/usr/bin:/bin");
    assert.ok(env.HOME?.startsWith(path.join(tmpRoot, "slock-image-decode-")));
    // What /bin/sh itself adds (PWD, SHLVL, _) aside, nothing beyond the fixed set.
    const allowed = new Set(["PATH", "LANG", "LC_ALL", "HOME", "TMPDIR", "VIPS_CONCURRENCY", "VIPS_BLOCK_UNTRUSTED", "PWD", "OLDPWD", "SHLVL", "_"]);
    assert.deepEqual(Object.keys(env).filter((key) => !allowed.has(key)), []);
    assert.equal(JSON.stringify(env).includes("server-secret-for-env-test"), false);
  });
});

describe("a decoder that was taken over: what it leaves in its dir is not trusted", () => {
  /** Outside the decoder's dir: a valid thumbnail, so that only where it is can be wrong with it. */
  async function outsideWebp(name: string): Promise<string> {
    const file = path.join(dir, name);
    await writeFile(file, await sharp({ create: { width: 8, height: 8, channels: 3, background: "#ff0000" } }).webp().toBuffer());
    return file;
  }

  it("reads only a regular file with one name, up to the size cap, and never waits", async () => {
    const at = (name: string) => path.join(dir, `decoder-file-${name}`);
    await writeFile(at("plain"), "12345");
    assert.equal(String(await readDecoderFile(at("plain"), 5)), "12345");
    assert.equal(await readDecoderFile(at("plain"), 4), "too_big");
    assert.equal(await readDecoderFile(at("absent"), 5), "missing");
    await symlink(at("plain"), at("symlink"));
    execFileSync("mkfifo", [at("fifo")]);
    await mkdir(at("dir"));
    await writeFile(at("linked"), "12345");
    await link(at("linked"), at("hardlink"));
    for (const name of ["symlink", "fifo", "dir", "linked", "hardlink"]) {
      assert.equal(await readDecoderFile(at(name), 100), "not_a_file", name);
    }
    // No size to go by: a file that says 0 bytes and has more.
    assert.equal(await readDecoderFile("/proc/self/status", 100), "not_a_file");
  });

  it("a symlink, FIFO, hard link, directory or oversized file as the thumbnail is a final failure", async () => {
    const outside = await outsideWebp("outside.webp");
    const jpeg = await sharp({ create: { width: 8, height: 8, channels: 3, background: "#000000" } }).jpeg().toBuffer();
    const { binaries } = nativeImageDecodeConfigFromEnv({});
    const plants = { symlink: `ln -s ${outside} "$3"`, fifo: `mkfifo "$3"`, hardlink: `ln ${outside} "$3"`, dir: `mkdir "$3"`, oversize: `truncate -s 5M "$3"` };
    for (const [name, plant] of Object.entries(plants)) {
      configure({ binaries: { ...binaries, vips: await fakeTool(`plant-${name}`, `[ "$1" = webpsave ] || exec vips "$@"\n${plant}`) } });
      const startedAt = Date.now();
      const error = await decodeError(renderAttachmentThumbnail(jpeg, { svg: false }));
      assert.equal(error.reason, "output_invalid", `${name}: ${String(error)}`);
      assert.ok(Date.now() - startedAt < 5_000, name);
    }
    assert.deepEqual(await leftoverTempDirs(), []);
  });

  it("the peak RSS report is not read through a symlink, and a FIFO in its place does not hang", async () => {
    const outside = path.join(dir, "outside-rss");
    await writeFile(outside, "123456\n");
    const { binaries } = nativeImageDecodeConfigFromEnv({});
    const before = await peakRssCount("heif");
    for (const plant of [`ln -s ${outside} rss.1`, "mkfifo rss.1"]) {
      configure({ binaries: { ...binaries, vipsheader: await fakeTool("plant-rss", `rm rss.1; ${plant}; exit 1`) } });
      const error = await decodeError(renderAttachmentThumbnail(heic, { svg: false }));
      // As when there is no report.
      assert.ok(error instanceof AttachmentImageDecodeUnavailable, String(error));
    }
    assert.equal(await peakRssCount("heif"), before);
  });

  it("the image is in a dir of the server's, outside the decoder's: an SVG's stdin cannot be swapped", async () => {
    const seen = path.join(dir, "svg-stdin.txt");
    const vips = await fakeTool("svg-stdin", `[ "$1" = svgload_source ] && echo "$(readlink /proc/self/fd/0) $PWD" >> ${seen}\nexec vips "$@"`);
    configure({ binaries: { ...nativeImageDecodeConfigFromEnv({}).binaries, vips } });
    await renderAttachmentThumbnail(Buffer.from(`<svg xmlns="http://www.w3.org/2000/svg" width="10" height="10"/>`), { svg: true });
    const lines = (await readFile(seen, "utf8")).trim().split("\n");
    assert.equal(lines.length, 2, "the probe and the render");
    for (const line of lines) assert.match(line, /^(\S+)\/in\/[0-9a-f-]+\.svg \1\/scratch$/);
  });

  it("cleaning up removes the decoder's links and dirs, not what they point to", async () => {
    const canary = path.join(dir, "canary");
    await mkdir(canary);
    await writeFile(path.join(canary, "file"), "kept");
    const plant = await fakeTool("plant-links", `ln -s ${canary} link; mkdir sub; ln -s ${canary} sub/link; ln ${canary}/file hard; exit 1`);
    configure({ binaries: { ...nativeImageDecodeConfigFromEnv({}).binaries, vipsheader: plant } });
    assert.ok((await decodeError(renderAttachmentThumbnail(heic, { svg: false }))) instanceof AttachmentImageDecodeFailed);
    assert.equal(await readFile(path.join(canary, "file"), "utf8"), "kept");
    assert.deepEqual(await leftoverTempDirs(), []);
  });
});

describe("SVG: rendered through an explicit svgload, capped before rendering", () => {
  it("renders the thumbnail and the 2048 px preview at 192 DPI, as sharp did", async () => {
    configure();
    const svg = Buffer.from(`<svg xmlns="http://www.w3.org/2000/svg" width="100" height="50"><rect width="100" height="50" fill="red"/></svg>`);
    // 100 x 50 at 192 DPI (sharp's density) is 267 x 133; under both targets, so not enlarged.
    for (const webp of [await renderAttachmentThumbnail(svg, { svg: true }), await renderAttachmentSvgRasterPreview(svg)]) {
      const metadata = await sharp(webp).metadata();
      assert.deepEqual([metadata.format, metadata.width, metadata.height, metadata.hasAlpha], ["webp", 267, 133, true]);
    }
    const wide = Buffer.from(`<svg xmlns="http://www.w3.org/2000/svg" width="2000" height="500"><rect width="2000" height="500" fill="blue"/></svg>`);
    const preview = await sharp(await renderAttachmentSvgRasterPreview(wide)).metadata();
    assert.deepEqual([preview.width, preview.height], [2048, 512]);
    const thumbnail = await sharp(await renderAttachmentThumbnail(wide, { svg: true })).metadata();
    assert.deepEqual([thumbnail.width, thumbnail.height], [320, 80]);
  });

  it("refuses an SVG over the pixel cap before rendering it, and compressed or non-SVG bytes", async () => {
    configure();
    const error = await decodeError(renderAttachmentThumbnail(Buffer.from(`<svg xmlns="http://www.w3.org/2000/svg" width="5000" height="5000"/>`), { svg: true }));
    assert.ok(error instanceof AttachmentImageDecodeFailed);
    assert.equal(error.reason, "over_limit");
    const png = await sharp({ create: { width: 8, height: 8, channels: 3, background: "#000000" } }).png().toBuffer();
    for (const bytes of [png, Buffer.from([0x1f, 0x8b, 0x08, 0x00])]) {
      const refused = await decodeError(renderAttachmentSvgRasterPreview(bytes));
      assert.ok(refused instanceof AttachmentImageDecodeFailed);
      assert.equal(refused.reason, "unsupported");
    }
  });
});

describe("the WebP container check", () => {
  it("drops EXIF, XMP and ICCP chunks and clears their VP8X flags; rejects a malformed container", async () => {
    const withMetadata = await sharp({ create: { width: 8, height: 8, channels: 3, background: "#000000" } })
      .withIccProfile("p3")
      .withExif({ IFD0: { Make: "LeakCam" } })
      .webp()
      .toBuffer();
    assert.ok((webpChunkIds(withMetadata) ?? []).includes("EXIF"));
    const stripped = stripWebpMetadata(withMetadata)!;
    assert.deepEqual(webpChunkIds(stripped), ["VP8X", "VP8 "]);
    assert.equal(stripped[20]! & 0x2c, 0);
    const metadata = await sharp(stripped).metadata();
    assert.deepEqual([metadata.width, metadata.exif, metadata.icc], [8, undefined, undefined]);

    assert.equal(stripWebpMetadata(withMetadata.subarray(0, withMetadata.length - 3)), null);
    assert.equal(stripWebpMetadata(Buffer.from("RIFF\u0004\u0000\u0000\u0000WEBP", "latin1")), null);
  });
});
