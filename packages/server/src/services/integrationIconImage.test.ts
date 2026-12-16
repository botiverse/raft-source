import { gzipSync } from "node:zlib";
import sharp from "sharp";
import { afterEach, describe, expect, it } from "vitest";
import { ImageDecodeBusyError } from "../lib/imageDecodeBusy";
import { setImageDecodeSlotWaitForTests, setImageRenderDeadlineForTests, withImageDecodeSlot } from "../lib/imageDecodeLimit";
import { RefusalError } from "../lib/refusal";
import {
  APP_IMAGE_RENDER_TIMEOUT_MESSAGE,
  APP_IMAGE_UNREADABLE_MESSAGE,
  INTEGRATION_LOGO_SIZE,
  MONOCHROME_ICON_BAD_FORMAT_MESSAGE,
  MONOCHROME_ICON_CONTENT_SIZE,
  MONOCHROME_ICON_NOT_TRANSPARENT_MESSAGE,
  MONOCHROME_ICON_SIZE,
  renderIntegrationLogo,
  renderMonochromeIcon,
} from "./integrationIconImage";

const CIRCLE_SVG = `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE svg PUBLIC "-//W3C//DTD SVG 1.1//EN" "http://www.w3.org/Graphics/SVG/1.1/DTD/svg11.dtd">
<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" width="24" height="24"><circle cx="12" cy="12" r="10" fill="#f00"/></svg>`;

/** A wide red bar on a transparent canvas: 200x100, opaque only in its middle 100x50. */
async function barPng(): Promise<Buffer> {
  const bar = await sharp({ create: { width: 100, height: 50, channels: 4, background: { r: 200, g: 20, b: 20, alpha: 1 } } }).png().toBuffer();
  return sharp({ create: { width: 200, height: 100, channels: 4, background: { r: 0, g: 0, b: 0, alpha: 0 } } })
    .composite([{ input: bar, left: 50, top: 25 }]).png().toBuffer();
}

async function rgba(webp: Buffer) {
  const { data, info } = await sharp(webp).ensureAlpha().raw().toBuffer({ resolveWithObject: true });
  return { data, info, at: (x: number, y: number) => Array.from(data.subarray((y * info.width + x) * 4, (y * info.width + x) * 4 + 4)) };
}

async function refusal(promise: Promise<unknown>): Promise<RefusalError> {
  const error = await promise.then(() => null, (err: unknown) => err);
  expect(error).toBeInstanceOf(RefusalError);
  return error as RefusalError;
}

describe("renderIntegrationLogo", () => {
  it("rasterises an SVG to the square WebP logo", async () => {
    const logo = await renderIntegrationLogo(Buffer.from(CIRCLE_SVG));
    const meta = await sharp(logo).metadata();
    expect([meta.format, meta.width, meta.height]).toEqual(["webp", INTEGRATION_LOGO_SIZE, INTEGRATION_LOGO_SIZE]);
    const { at } = await rgba(logo);
    const [r, g, b] = at(128, 128);
    expect(r).toBeGreaterThan(200);
    expect(g! + b!).toBeLessThan(40);
  });

  it("reads SVG from the bytes, whatever the upload declared", async () => {
    // No mimetype reaches it: an SVG named logo.png is still drawn with the SVG caps.
    await expect(renderIntegrationLogo(Buffer.from(`<svg xmlns="http://www.w3.org/2000/svg" width="5000" height="5000"/>`)))
      .rejects.toMatchObject({ status: 400, refusal: { error: APP_IMAGE_UNREADABLE_MESSAGE } });
  });

  it("keeps raster logos as before", async () => {
    const logo = await renderIntegrationLogo(await barPng());
    expect((await sharp(logo).metadata()).width).toBe(INTEGRATION_LOGO_SIZE);
  });

  it("refuses gzip (a compressed SVG) and bytes that are no image", async () => {
    expect((await refusal(renderIntegrationLogo(gzipSync(Buffer.from(CIRCLE_SVG))))).refusal.code).toBe("PROFILE_AVATAR_BAD_FORMAT");
    expect((await refusal(renderIntegrationLogo(Buffer.from("not an image at all")))).refusal.code).toBe("APP_IMAGE_UNREADABLE");
  });
});

describe("renderMonochromeIcon", () => {
  it("keeps only the alpha, white, fitted into the centred content square", async () => {
    const icon = await renderMonochromeIcon(await barPng());
    const { info, at } = await rgba(icon);
    expect([info.width, info.height]).toEqual([MONOCHROME_ICON_SIZE, MONOCHROME_ICON_SIZE]);
    expect((await sharp(icon).metadata()).format).toBe("webp");
    const pad = (MONOCHROME_ICON_SIZE - MONOCHROME_ICON_CONTENT_SIZE) / 2;
    // 200x100 contains to 80x40: the bar (half of each side) is 40x20 at the centre.
    expect(at(48, 48)).toEqual([255, 255, 255, 255]);
    // Inside the content square but outside the bar, and the padding: transparent.
    expect(at(pad + 2, 48)[3]).toBe(0);
    expect(at(48, pad - 1)[3]).toBe(0);
    expect(at(0, 0)[3]).toBe(0);
    // Nothing of the source's colour survives.
    for (let i = 0; i < info.width * info.height; i += 1) {
      const [r, g, b, a] = at(i % info.width, Math.floor(i / info.width));
      if (a! > 0) expect([r, g, b]).toEqual([255, 255, 255]);
    }
  });

  it("draws an SVG's shape (a DOCTYPE from a design tool is fine)", async () => {
    const { at } = await rgba(await renderMonochromeIcon(Buffer.from(CIRCLE_SVG)));
    expect(at(48, 48)).toEqual([255, 255, 255, 255]);
    expect(at(10, 10)[3]).toBe(0);
  });

  it("refuses an image without a transparent background", async () => {
    const opaque = await sharp({ create: { width: 64, height: 64, channels: 4, background: { r: 1, g: 2, b: 3, alpha: 1 } } }).png().toBuffer();
    const error = await refusal(renderMonochromeIcon(opaque));
    expect(error.refusal).toMatchObject({ code: "APP_MONOCHROME_ICON_NOT_TRANSPARENT", error: MONOCHROME_ICON_NOT_TRANSPARENT_MESSAGE });
    const rgbOnly = await sharp({ create: { width: 64, height: 64, channels: 3, background: "#123456" } }).webp().toBuffer();
    expect((await refusal(renderMonochromeIcon(rgbOnly))).refusal.code).toBe("APP_MONOCHROME_ICON_NOT_TRANSPARENT");
  });

  it("refuses JPEG and GIF with the format message", async () => {
    const source = await barPng();
    for (const bytes of [await sharp(source).jpeg().toBuffer(), await sharp(source).gif().toBuffer()]) {
      const error = await refusal(renderMonochromeIcon(bytes));
      expect(error.refusal).toMatchObject({ code: "APP_MONOCHROME_ICON_BAD_FORMAT", error: MONOCHROME_ICON_BAD_FORMAT_MESSAGE });
    }
  });
});

/**
 * An SVG librsvg takes seconds to draw and cannot be interrupted while it does:
 * wide blurs over `shapes` rectangles. The cost grows with the output size (sharp
 * draws an SVG at the size it is resized to): on an 8-core x86 host 15 shapes
 * take about 2.5 s as a 256 px logo, 150 about as long as an 80 px icon.
 */
function slowSvg(shapes: number): Buffer {
  const rects = Array.from({ length: shapes }, (_, i) => `<rect x="${i}" y="${i}" width="1200" height="1200" fill="#c00" filter="url(#b)" opacity="0.5"/>`);
  return Buffer.from(`<svg xmlns="http://www.w3.org/2000/svg" width="1500" height="1500"><defs><filter id="b" x="-50%" y="-50%" width="200%" height="200%"><feGaussianBlur stdDeviation="300"/><feMorphology operator="dilate" radius="200"/></filter></defs>${rects.join("")}</svg>`);
}

describe("no decode slot in time (v1.64.0 audit L4)", () => {
  // Before the deadline tests: their librsvg renders keep their slots for seconds after they are answered.
  it("v1.64.0 audit L4: with every decode slot held, a logo is refused busy (503, retry), not as the uploader's bad image", async () => {
    const releases: Array<() => void> = [];
    const holders = [0, 1].map(() => withImageDecodeSlot(() => new Promise<void>((resolve) => { releases.push(resolve); })));
    // Both slots held (a slow render from an earlier test may still have one for a while).
    while (releases.length < 2) await new Promise((resolve) => setTimeout(resolve, 10));
    setImageDecodeSlotWaitForTests(50);
    try {
      const error = await renderIntegrationLogo(Buffer.from(CIRCLE_SVG)).then(() => null, (caught: unknown) => caught);
      expect(error).toBeInstanceOf(ImageDecodeBusyError);
      expect((error as ImageDecodeBusyError).status).toBe(503);
    } finally {
      for (const release of releases) release();
      await Promise.all(holders);
      setImageDecodeSlotWaitForTests(null);
    }
  });
});

describe("the render deadline (#proj-apps:#164)", () => {
  afterEach(() => setImageRenderDeadlineForTests(null));

  for (const [name, render, shapes] of [["logo", renderIntegrationLogo, 15], ["monochrome icon", renderMonochromeIcon, 150]] as const) {
    it(`refuses a ${name} still rendering at the deadline, without waiting for librsvg`, async () => {
      setImageRenderDeadlineForTests(200);
      const startedAt = performance.now();
      const error = await refusal(render(slowSvg(shapes)));
      const elapsedMs = performance.now() - startedAt;
      expect(error.status).toBe(400);
      expect(error.refusal).toMatchObject({ code: "APP_IMAGE_RENDER_TIMEOUT", error: APP_IMAGE_RENDER_TIMEOUT_MESSAGE });
      // Answered at the deadline, not when the render ends (seconds later).
      expect(elapsedMs).toBeLessThan(1500);
    });
  }

  it("leaves real images well inside it", async () => {
    setImageRenderDeadlineForTests(null);
    expect((await sharp(await renderIntegrationLogo(Buffer.from(CIRCLE_SVG))).metadata()).width).toBe(INTEGRATION_LOGO_SIZE);
  });
});
