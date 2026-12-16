// App logos and monochrome icons through the native vips process
// (#raft-architecture:#75 step 2, SLOCK_IMAGE_DECODE_NATIVE_SURFACES=app_icon):
// the same images as the sharp path within a small pixel tolerance, the same
// refusals, and a hostile SVG SIGKILLed at the deadline with its slot back.
// Real librsvg/libvips on both sides, no mocks.
import { chmod, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { gzipSync } from "node:zlib";
import sharp from "sharp";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { ImageDecodeBusyError } from "../lib/imageDecodeBusy";
import { RefusalError } from "../lib/refusal";
import { attachmentImageDecodeDurationSeconds, imageDecodeIconDurationSeconds, imageDecodeIconPeakRssBytes } from "../metrics";
import { decodesNatively, nativeImageDecodeSurfacesFromEnv, setNativeImageDecodeSurfacesForTests } from "./attachmentImageDecode/nativeSurfaces";
import { webpCanvasSize, webpChunkIds } from "./attachmentImageDecode/webpContainer";
import {
  NATIVE_ICON_DECODE_LIMITS,
  nativeImageDecodeConfigFromEnv,
  setNativeImageDecodeConfigForTests,
  type NativeImageDecodeConfig,
} from "./attachmentImageDecode/nativeThumbnail";
import {
  APP_IMAGE_RENDER_TIMEOUT_MESSAGE,
  INTEGRATION_LOGO_SIZE,
  MONOCHROME_ICON_SIZE,
  renderIntegrationLogo,
  renderMonochromeIcon,
} from "./integrationIconImage";

let tmpRoot: string;
/** Stand-in tools (outside tmpRoot, which must be left empty by every job). */
let toolDir: string;

beforeAll(async () => {
  tmpRoot = await mkdtemp(path.join(tmpdir(), "native-icon-"));
  toolDir = await mkdtemp(path.join(tmpdir(), "native-icon-tools-"));
});

afterAll(async () => {
  setNativeImageDecodeConfigForTests(null);
  setNativeImageDecodeSurfacesForTests(null);
  await rm(tmpRoot, { recursive: true, force: true });
  await rm(toolDir, { recursive: true, force: true });
});

/** A shell script standing in for a decode tool. */
async function fakeTool(name: string, script: string): Promise<string> {
  const file = path.join(toolDir, name);
  await writeFile(file, `#!/bin/sh\n${script}\n`);
  await chmod(file, 0o755);
  return file;
}

/** The decode tools with `vips` replaced. */
function withVips(vips: string): Partial<NativeImageDecodeConfig> {
  return { binaries: { ...nativeImageDecodeConfigFromEnv({}).binaries, vips } };
}

/** How many icon jobs the icon duration histogram has seen with these labels. */
async function iconJobs(surface: string, outcome: string): Promise<number> {
  return (await imageDecodeIconDurationSeconds.get()).values
    .filter((value) => value.metricName === "slock_image_decode_icon_duration_seconds_count"
      && value.labels.surface === surface && value.labels.outcome === outcome)
    .reduce((sum, value) => sum + value.value, 0);
}

async function iconPeakRssObservations(surface: string): Promise<number> {
  return (await imageDecodeIconPeakRssBytes.get()).values
    .filter((value) => value.metricName === "slock_image_decode_icon_peak_rss_bytes_count" && value.labels.surface === surface)
    .reduce((sum, value) => sum + value.value, 0);
}

afterEach(() => {
  setNativeImageDecodeConfigForTests(null);
  setNativeImageDecodeSurfacesForTests(null);
});

function configure(overrides: Partial<NativeImageDecodeConfig> = {}): void {
  setNativeImageDecodeConfigForTests({ ...nativeImageDecodeConfigFromEnv({}), tmpRoot, ...overrides });
}

/** Render with the sharp path, then with the native one. */
async function bothWays<R>(render: () => Promise<R>): Promise<{ sharp: R; native: R }> {
  setNativeImageDecodeSurfacesForTests([]);
  const viaSharp = await render();
  setNativeImageDecodeSurfacesForTests(["app_icon"]);
  configure();
  const viaNative = await render();
  return { sharp: viaSharp, native: viaNative };
}

async function rgba(webp: Buffer) {
  const { data, info } = await sharp(webp).ensureAlpha().raw().toBuffer({ resolveWithObject: true });
  return { data, width: info.width, height: info.height };
}

/**
 * How far two WebPs are apart: the mean absolute difference per channel value
 * (0..255), and the share of pixels of `a` that differ by more than 32 in some
 * channel from every pixel within 1 px of the same place in `b` (resampling
 * and crop rounding may move an edge by a pixel; nothing more is tolerated).
 * Colour is weighted by alpha, so a fully transparent pixel's colour (which
 * no one sees, and the encoders keep differently) does not count.
 */
async function difference(a: Buffer, b: Buffer): Promise<{ mean: number; farShare: number }> {
  const x = await rgba(a);
  const y = await rgba(b);
  expect([y.width, y.height]).toEqual([x.width, x.height]);
  const { width, height } = x;
  const worstDelta = (i: number, j: number, sumInto?: { sum: number }) => {
    let worst = 0;
    for (let c = 0; c < 4; c += 1) {
      const weight = c === 3 ? 1 : Math.max(x.data[i * 4 + 3]!, y.data[j * 4 + 3]!) / 255;
      const delta = Math.abs(x.data[i * 4 + c]! - y.data[j * 4 + c]!) * weight;
      if (sumInto) sumInto.sum += delta;
      worst = Math.max(worst, delta);
    }
    return worst;
  };
  const total = { sum: 0 };
  let far = 0;
  for (let row = 0; row < height; row += 1) {
    for (let col = 0; col < width; col += 1) {
      const i = row * width + col;
      let best = worstDelta(i, i, total);
      for (let dy = -1; dy <= 1 && best > 32; dy += 1) {
        for (let dx = -1; dx <= 1 && best > 32; dx += 1) {
          const r = row + dy;
          const c = col + dx;
          if (r >= 0 && r < height && c >= 0 && c < width) best = Math.min(best, worstDelta(i, r * width + c));
        }
      }
      if (best > 32) far += 1;
    }
  }
  return { mean: total.sum / (width * height * 4), farShare: far / (width * height) };
}

const CIRCLE_SVG = `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE svg PUBLIC "-//W3C//DTD SVG 1.1//EN" "http://www.w3.org/Graphics/SVG/1.1/DTD/svg11.dtd">
<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" width="24" height="24"><circle cx="12" cy="12" r="10" fill="#f00"/></svg>`;
/** Large, wide and detailed: drawn at a reduced --scale natively, cover-cropped. */
const WIDE_SVG = `<svg xmlns="http://www.w3.org/2000/svg" width="1200" height="700">
<rect width="1200" height="700" fill="#1d4ed8"/><circle cx="600" cy="350" r="300" fill="#facc15"/>
<path d="M200 600 L600 100 L1000 600 Z" fill="none" stroke="#111" stroke-width="40"/></svg>`;
/** No width or height: librsvg sizes it from the viewBox. */
const VIEWBOX_ONLY_SVG = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 48 48"><path d="M8 8h32v32H8z" fill="#16a34a"/><circle cx="24" cy="24" r="10" fill="#fff"/></svg>`;
/** A shape on a transparent ground, for the monochrome icon. */
const SHAPE_SVG = `<svg xmlns="http://www.w3.org/2000/svg" width="600" height="400"><path d="M50 350 L300 50 L550 350 Z" fill="#000"/></svg>`;

/** A wide red bar on a transparent canvas: 200x100, opaque only in its middle 100x50. */
async function barPng(): Promise<Buffer> {
  const bar = await sharp({ create: { width: 100, height: 50, channels: 4, background: { r: 200, g: 20, b: 20, alpha: 1 } } }).png().toBuffer();
  return sharp({ create: { width: 200, height: 100, channels: 4, background: { r: 0, g: 0, b: 0, alpha: 0 } } })
    .composite([{ input: bar, left: 50, top: 25 }]).png().toBuffer();
}

/** A photo-like JPEG: a smooth gradient with a disc, 640x480. */
async function gradientJpeg(): Promise<Buffer> {
  const width = 640;
  const height = 480;
  const pixels = Buffer.alloc(width * height * 3);
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      const inDisc = (x - 320) ** 2 + (y - 240) ** 2 < 150 ** 2;
      pixels.set(inDisc ? [240, 240, 240] : [Math.round(x / 2.5), Math.round(y / 2), 128], (y * width + x) * 3);
    }
  }
  return sharp(pixels, { raw: { width, height, channels: 3 } }).jpeg({ quality: 90 }).toBuffer();
}

async function refusal(promise: Promise<unknown>): Promise<RefusalError> {
  const error = await promise.then(() => null, (err: unknown) => err);
  expect(error).toBeInstanceOf(RefusalError);
  return error as RefusalError;
}

describe("output parity with the sharp path (sharp vs the native process)", () => {
  const logos: Array<[string, () => Promise<Buffer>]> = [
    ["a small SVG (enlarged)", async () => Buffer.from(CIRCLE_SVG)],
    ["a large wide SVG (reduced --scale, cover crop)", async () => Buffer.from(WIDE_SVG)],
    ["a viewBox-only SVG", async () => Buffer.from(VIEWBOX_ONLY_SVG)],
    ["a transparent PNG", barPng],
    ["a JPEG photo", gradientJpeg],
  ];
  for (const [name, input] of logos) {
    it(`the 256 px logo of ${name}`, async () => {
      const bytes = await input();
      const { sharp: viaSharp, native } = await bothWays(() => renderIntegrationLogo(bytes));
      const meta = await sharp(native).metadata();
      expect([meta.format, meta.width, meta.height]).toEqual(["webp", INTEGRATION_LOGO_SIZE, INTEGRATION_LOGO_SIZE]);
      expect(meta.exif).toBeUndefined();
      expect(meta.icc).toBeUndefined();
      const { mean, farShare } = await difference(viaSharp, native);
      expect(mean).toBeLessThan(3);
      expect(farShare).toBeLessThan(0.01);
    });
  }

  const icons: Array<[string, () => Promise<Buffer>]> = [
    ["a small SVG (enlarged)", async () => Buffer.from(CIRCLE_SVG)],
    ["a large SVG shape (reduced --scale)", async () => Buffer.from(SHAPE_SVG)],
    ["a transparent PNG", barPng],
  ];
  for (const [name, input] of icons) {
    it(`the 80 px mask (96 px monochrome icon) of ${name}`, async () => {
      const bytes = await input();
      const { sharp: viaSharp, native } = await bothWays(() => renderMonochromeIcon(bytes));
      const meta = await sharp(native).metadata();
      expect([meta.format, meta.width, meta.height]).toEqual(["webp", MONOCHROME_ICON_SIZE, MONOCHROME_ICON_SIZE]);
      const { mean, farShare } = await difference(viaSharp, native);
      expect(mean).toBeLessThan(2);
      expect(farShare).toBeLessThan(0.01);
    });
  }
});

/** What a render came to: "ok", or the refusal's code. */
async function outcomeOf(render: () => Promise<unknown>): Promise<string> {
  return render().then(() => "ok", (error: unknown) => {
    expect(error).toBeInstanceOf(RefusalError);
    return (error as RefusalError).refusal.code;
  });
}

describe("the same refusals (each input through the sharp path and the native one)", () => {
  it("refuses what the sharp path refuses, with the same codes; TIFF and AVIF logos are the known differences", async () => {
    const solid = (format: "png" | "jpeg" | "gif" | "tiff") =>
      sharp({ create: { width: 40, height: 40, channels: 3, background: "#123456" } }).toFormat(format).toBuffer();
    const halfTransparentTiff = await sharp({ create: { width: 40, height: 40, channels: 4, background: { r: 0, g: 0, b: 0, alpha: 0.5 } } }).tiff().toBuffer();
    const bmp = Buffer.concat([Buffer.from("BM"), Buffer.alloc(100)]);
    const gzip = gzipSync(Buffer.from(CIRCLE_SVG));
    const truncatedPng = (await barPng()).subarray(0, 60);
    const logo = (bytes: Buffer) => () => renderIntegrationLogo(bytes);
    const icon = (bytes: Buffer) => () => renderMonochromeIcon(bytes);
    // [what, render, the sharp path's outcome, the native path's]
    const cases: Array<[string, () => Promise<unknown>, string, string]> = [
      ["logo: gzip (a compressed SVG)", logo(gzip), "PROFILE_AVATAR_BAD_FORMAT", "PROFILE_AVATAR_BAD_FORMAT"],
      ["logo: bytes that are no image", logo(Buffer.from("not an image at all")), "APP_IMAGE_UNREADABLE", "APP_IMAGE_UNREADABLE"],
      ["logo: broken SVG", logo(Buffer.from("<svg><<<")), "APP_IMAGE_UNREADABLE", "APP_IMAGE_UNREADABLE"],
      ["logo: truncated PNG", logo(truncatedPng), "APP_IMAGE_UNREADABLE", "APP_IMAGE_UNREADABLE"],
      ["logo: BMP (sharp cannot read it)", logo(bmp), "APP_IMAGE_UNREADABLE", "APP_IMAGE_UNREADABLE"],
      // Known differences: the native decoder reads only PNG, JPEG, GIF and WebP rasters. A TIFF logo gets the
      // logo bad-format code; an AVIF logo (sharp renders it) is not recognised here, so it is APP_IMAGE_UNREADABLE.
      ["logo: TIFF", logo(await solid("tiff")), "ok", "PROFILE_AVATAR_BAD_FORMAT"],
      ["icon: JPEG", icon(await solid("jpeg")), "APP_MONOCHROME_ICON_BAD_FORMAT", "APP_MONOCHROME_ICON_BAD_FORMAT"],
      ["icon: GIF", icon(await solid("gif")), "APP_MONOCHROME_ICON_BAD_FORMAT", "APP_MONOCHROME_ICON_BAD_FORMAT"],
      ["icon: TIFF with alpha", icon(halfTransparentTiff), "APP_MONOCHROME_ICON_BAD_FORMAT", "APP_MONOCHROME_ICON_BAD_FORMAT"],
      ["icon: BMP", icon(bmp), "APP_IMAGE_UNREADABLE", "APP_IMAGE_UNREADABLE"],
      ["icon: bytes that are no image", icon(Buffer.from("not an image at all")), "APP_IMAGE_UNREADABLE", "APP_IMAGE_UNREADABLE"],
      ["icon: gzip", icon(gzip), "APP_MONOCHROME_ICON_BAD_FORMAT", "APP_MONOCHROME_ICON_BAD_FORMAT"],
      ["icon: truncated PNG", icon(truncatedPng), "APP_IMAGE_UNREADABLE", "APP_IMAGE_UNREADABLE"],
      ["icon: opaque PNG", icon(await solid("png")), "APP_MONOCHROME_ICON_NOT_TRANSPARENT", "APP_MONOCHROME_ICON_NOT_TRANSPARENT"],
    ];
    for (const [name, render, viaSharp, viaNative] of cases) {
      const both = await bothWays(() => outcomeOf(render));
      expect({ name, ...both }).toEqual({ name, sharp: viaSharp, native: viaNative });
    }
  });
});

describe("EXIF orientation (as sharp: not applied)", () => {
  it("the logo of an orientation-6 JPEG is the stored pixels, not turned upright, on both paths", async () => {
    // 640x480: red left half, blue right half. Turned upright (90° clockwise) it would be red on top.
    const width = 640;
    const height = 480;
    const pixels = Buffer.alloc(width * height * 3);
    for (let i = 0; i < width * height; i += 1) pixels.set(i % width < width / 2 ? [220, 20, 20] : [20, 20, 220], i * 3);
    const jpeg = await sharp(pixels, { raw: { width, height, channels: 3 } }).jpeg({ quality: 92 }).withMetadata({ orientation: 6 }).toBuffer();
    expect((await sharp(jpeg).metadata()).orientation).toBe(6);
    const { sharp: viaSharp, native } = await bothWays(() => renderIntegrationLogo(jpeg));
    const { data } = await rgba(native);
    const at = (x: number, y: number) => [...data.subarray((y * INTEGRATION_LOGO_SIZE + x) * 4, (y * INTEGRATION_LOGO_SIZE + x) * 4 + 3)];
    expect(at(10, 128)[0]).toBeGreaterThan(150); // left: red
    expect(at(245, 128)[2]).toBeGreaterThan(150); // right: blue
    const { mean, farShare } = await difference(viaSharp, native);
    expect(mean).toBeLessThan(3);
    expect(farShare).toBeLessThan(0.01);
  });
});

describe("hostile or broken decoder output", () => {
  it("a logo WebP that is not exactly 256x256 is refused (output_invalid), whatever its WebP flavour", async () => {
    const tile = sharp({ create: { width: 10, height: 12, channels: 4, background: { r: 0, g: 128, b: 0, alpha: 0.5 } } });
    const flavours: Array<[string, Buffer]> = [
      ["lossy (VP8X + ALPH)", await tile.clone().webp({ quality: 80 }).toBuffer()],
      ["lossy, opaque (VP8)", await tile.clone().flatten().webp({ quality: 80 }).toBuffer()],
      ["lossless (VP8L)", await tile.clone().webp({ lossless: true }).toBuffer()],
    ];
    setNativeImageDecodeSurfacesForTests(["app_icon"]);
    for (const [name, wrong] of flavours) {
      expect(webpCanvasSize(wrong), name).toEqual({ width: 10, height: 12 });
      const file = path.join(toolDir, `wrong-${flavours.findIndex(([n]) => n === name)}.webp`);
      await writeFile(file, wrong);
      // webpsave writes the wrong-size WebP; every other step is the real vips.
      configure(withVips(await fakeTool(`vips-wrong-size-${name.length}`, `[ "$1" = webpsave ] || exec vips "$@"\ncat "${file}" > "$3"`)));
      const before = await iconJobs("app_icon", "output_invalid");
      expect((await refusal(renderIntegrationLogo(await barPng()))).refusal.code, name).toBe("APP_IMAGE_UNREADABLE");
      expect(await iconJobs("app_icon", "output_invalid"), name).toBe(before + 1);
    }
  });

  it("an animated 256x256 logo WebP is refused (output_invalid): a cover render is one still frame", async () => {
    const frame = (background: string) => sharp({ create: { width: 256, height: 256, channels: 4, background } }).png().toBuffer();
    const twoPages = await sharp([await frame("#00f"), await frame("#f00")], { join: { animated: true } })
      .webp({ quality: 80, loop: 0 })
      .toBuffer();
    expect(webpChunkIds(twoPages)).toEqual(expect.arrayContaining(["ANIM", "ANMF"]));
    expect(webpCanvasSize(twoPages)).toEqual({ width: 256, height: 256 });
    setNativeImageDecodeSurfacesForTests(["app_icon"]);
    const file = path.join(toolDir, "animated.webp");
    await writeFile(file, twoPages);
    configure(withVips(await fakeTool("vips-animated", `[ "$1" = webpsave ] || exec vips "$@"\ncat "${file}" > "$3"`)));
    const before = await iconJobs("app_icon", "output_invalid");
    expect((await refusal(renderIntegrationLogo(await barPng()))).refusal.code).toBe("APP_IMAGE_UNREADABLE");
    expect(await iconJobs("app_icon", "output_invalid")).toBe(before + 1);
  });

  it("monochrome icon pixels of the wrong length are refused (output_invalid), not made into a mask", async () => {
    setNativeImageDecodeSurfacesForTests(["app_icon"]);
    configure(withVips(await fakeTool("vips-short-raw", `[ "$1" = colourspace ] || exec vips "$@"\nprintf '1234567' > "$3"`)));
    const before = await iconJobs("app_icon", "output_invalid");
    expect((await refusal(renderMonochromeIcon(await barPng()))).refusal.code).toBe("APP_IMAGE_UNREADABLE");
    expect(await iconJobs("app_icon", "output_invalid")).toBe(before + 1);
  });

  it("'could not create a thread' in an icon job is the image's failure (400), not a 503", async () => {
    setNativeImageDecodeSurfacesForTests(["app_icon"]);
    configure(withVips(await fakeTool("vips-threads", `echo "glib: Error creating thread: Resource temporarily unavailable" >&2; exit 1`)));
    const before = await iconJobs("app_icon", "memory");
    const error = await refusal(renderIntegrationLogo(await barPng()));
    expect(error.status).toBe(400);
    expect(error.refusal.code).toBe("APP_IMAGE_UNREADABLE");
    expect(await iconJobs("app_icon", "memory")).toBe(before + 1);
  });
});

describe("an SVG's --scale near the pixel cap", () => {
  it("a long thin SVG is drawn at the largest scale the 16 MP cap allows, not at size / shorter side", async () => {
    // The 1/32 probe is about 125x1 px, so the shorter side is only known to be at least 16 px:
    // 256 / 16 = 16x would draw 64000x640 (41 MP, over the cap: refused). Bounded by the cap from
    // the probe's upper bound (126x2 probe px) it is about 8x, 32000x320 (10 MP), then cropped.
    const svg = Buffer.from(`<svg xmlns="http://www.w3.org/2000/svg" width="4000" height="40"><rect width="4000" height="40" fill="#2563eb"/><circle cx="2000" cy="20" r="18" fill="#fff"/></svg>`);
    setNativeImageDecodeSurfacesForTests(["app_icon"]);
    configure();
    const logo = await renderIntegrationLogo(svg);
    expect((await sharp(logo).metadata()).width).toBe(INTEGRATION_LOGO_SIZE);
  });
});

/**
 * An SVG librsvg takes seconds to draw and cannot be interrupted while it does
 * (as in integrationIconImage.test.ts): wide blurs over `shapes` rectangles.
 */
function slowSvg(shapes: number): Buffer {
  const rects = Array.from({ length: shapes }, (_, i) => `<rect x="${i}" y="${i}" width="1200" height="1200" fill="#c00" filter="url(#b)" opacity="0.5"/>`);
  return Buffer.from(`<svg xmlns="http://www.w3.org/2000/svg" width="1500" height="1500"><defs><filter id="b" x="-50%" y="-50%" width="200%" height="200%"><feGaussianBlur stdDeviation="300"/><feMorphology operator="dilate" radius="200"/></filter></defs>${rects.join("")}</svg>`);
}

/** Processes whose command line names a path under this test's temp root (its decoders). */
async function decodersLeft(): Promise<number[]> {
  const pids: number[] = [];
  for (const entry of await readdir("/proc")) {
    if (!/^\d+$/.test(entry)) continue;
    const cmdline = await readFile(`/proc/${entry}/cmdline`, "latin1").catch(() => "");
    if (cmdline.includes(tmpRoot)) pids.push(Number(entry));
  }
  return pids;
}

describe("a hung SVG render (#proj-apps:#164)", () => {
  it("is SIGKILLed at the deadline, refused APP_IMAGE_RENDER_TIMEOUT, and its one slot is free for the next render at once", async () => {
    setNativeImageDecodeSurfacesForTests(["app_icon"]);
    const deadlineMs = 1_000;
    const killGraceMs = 500;
    // One slot: if the killed render kept it, the next render would wait for it and be refused.
    configure({
      concurrency: 1,
      killGraceMs,
      iconLimits: { memoryLimitBytes: 256 * 1024 * 1024, jobTimeoutMs: deadlineMs, timeoutMs: deadlineMs, headerTimeoutMs: deadlineMs },
    });
    const startedAt = performance.now();
    const error = await refusal(renderIntegrationLogo(slowSvg(60)));
    const elapsedMs = performance.now() - startedAt;
    expect(error.status).toBe(400);
    expect(error.refusal).toMatchObject({ code: "APP_IMAGE_RENDER_TIMEOUT", error: APP_IMAGE_RENDER_TIMEOUT_MESSAGE });
    expect(elapsedMs).toBeLessThan(deadlineMs + killGraceMs + 1_500);
    expect(await decodersLeft()).toEqual([]);
    expect(await readdir(tmpRoot)).toEqual([]);

    const nextStartedAt = performance.now();
    const logo = await renderIntegrationLogo(Buffer.from(CIRCLE_SVG));
    expect((await sharp(logo).metadata()).width).toBe(INTEGRATION_LOGO_SIZE);
    expect(performance.now() - nextStartedAt).toBeLessThan(deadlineMs);
  });

  it("a render that finds no slot in time is a 503 to try again, not the image's fault", async () => {
    setNativeImageDecodeSurfacesForTests(["app_icon"]);
    configure({
      concurrency: 1,
      queueTimeoutMs: 100,
      killGraceMs: 200,
      iconLimits: { memoryLimitBytes: 256 * 1024 * 1024, jobTimeoutMs: 1_500, timeoutMs: 1_500, headerTimeoutMs: 1_500 },
    });
    const hung = renderIntegrationLogo(slowSvg(60)).then(() => null, (err: unknown) => err);
    // Let the hung render take the slot first.
    await new Promise((resolve) => setTimeout(resolve, 50));
    const busy = await renderMonochromeIcon(Buffer.from(CIRCLE_SVG)).then(() => null, (err: unknown) => err);
    expect(busy).toBeInstanceOf(ImageDecodeBusyError);
    expect(busy).toMatchObject({ status: 503, code: "IMAGE_DECODE_BUSY" });
    expect(await hung).toBeInstanceOf(RefusalError);
  });

  it("a full queue is a 503 to try again", async () => {
    setNativeImageDecodeSurfacesForTests(["app_icon"]);
    configure({ concurrency: 1, queueLimit: 1, ...withVips(await fakeTool("vips-slow", "sleep 1; exit 1")) });
    const before = await iconJobs("app_icon", "queue_full");
    const png = await barPng();
    const running = renderIntegrationLogo(png).then(() => null, (err: unknown) => err);
    const queued = renderIntegrationLogo(png).then(() => null, (err: unknown) => err);
    const refused = await renderIntegrationLogo(png).then(() => null, (err: unknown) => err);
    expect(refused).toBeInstanceOf(ImageDecodeBusyError);
    expect(refused).toMatchObject({ status: 503, code: "IMAGE_DECODE_BUSY" });
    expect(await iconJobs("app_icon", "queue_full")).toBe(before + 1);
    await Promise.all([running, queued]);
  });

  it("a decoder that cannot start is a 503 to try again", async () => {
    setNativeImageDecodeSurfacesForTests(["app_icon"]);
    configure(withVips(path.join(toolDir, "no-such-vips")));
    const before = await iconJobs("app_icon", "spawn_error");
    const error = await renderIntegrationLogo(await barPng()).then(() => null, (err: unknown) => err);
    expect(error).toBeInstanceOf(ImageDecodeBusyError);
    expect(error).toMatchObject({ status: 503, code: "IMAGE_DECODE_BUSY" });
    expect(await iconJobs("app_icon", "spawn_error")).toBe(before + 1);
  });
});

describe("icon peak-RSS buckets", () => {
  it("reach the icon memory limit, so the series can show whether the limit could be lowered (Tenny #75 24d4270e)", () => {
    const buckets = (imageDecodeIconPeakRssBytes as unknown as { upperBounds: number[] }).upperBounds;
    expect(Math.max(...buckets)).toBeGreaterThanOrEqual(NATIVE_ICON_DECODE_LIMITS.memoryLimitBytes);
  });
});

describe("SLOCK_IMAGE_DECODE_NATIVE_SURFACES", () => {
  it("is read on first use, not at import (dotenv loads after the imports in development)", () => {
    const saved = process.env.SLOCK_IMAGE_DECODE_NATIVE_SURFACES;
    try {
      delete process.env.SLOCK_IMAGE_DECODE_NATIVE_SURFACES;
      setNativeImageDecodeSurfacesForTests(null);
      process.env.SLOCK_IMAGE_DECODE_NATIVE_SURFACES = "app_icon";
      expect(decodesNatively("app_icon")).toBe(true);
      expect(decodesNatively("mcp_icon")).toBe(false);
    } finally {
      if (saved === undefined) delete process.env.SLOCK_IMAGE_DECODE_NATIVE_SURFACES;
      else process.env.SLOCK_IMAGE_DECODE_NATIVE_SURFACES = saved;
      setNativeImageDecodeSurfacesForTests(null);
    }
  });

  it("is empty by default and takes only the names it knows", () => {
    expect([...nativeImageDecodeSurfacesFromEnv(undefined)]).toEqual([]);
    expect([...nativeImageDecodeSurfacesFromEnv("")]).toEqual([]);
    expect([...nativeImageDecodeSurfacesFromEnv(" app_icon , mcp_icon,avatar,,")]).toEqual(["app_icon", "mcp_icon"]);
  });

  it("an icon job is not counted in the attachment series (slock_attachment_image_decode_*)", async () => {
    const observations = async () => (await attachmentImageDecodeDurationSeconds.get()).values
      .filter((value) => value.metricName === "slock_attachment_image_decode_duration_seconds_count")
      .reduce((sum, value) => sum + value.value, 0);
    setNativeImageDecodeSurfacesForTests(["app_icon"]);
    configure();
    const before = await observations();
    await renderIntegrationLogo(Buffer.from(CIRCLE_SVG));
    expect(await observations()).toBe(before);
  });

  it("an icon job is counted in the icon series (slock_image_decode_icon_*), by surface and outcome", async () => {
    setNativeImageDecodeSurfacesForTests(["app_icon"]);
    configure();
    const ok = await iconJobs("app_icon", "ok");
    const rss = await iconPeakRssObservations("app_icon");
    await renderIntegrationLogo(Buffer.from(CIRCLE_SVG));
    expect(await iconJobs("app_icon", "ok")).toBe(ok + 1);
    expect(await iconPeakRssObservations("app_icon")).toBe(rss + 1);
  });
});
