// The SVG rasteriser loads nothing from outside the document (#proj-apps:#152,
// Tenny's review): each fixture runs the real librsvg paths, not a mock: App
// logos' (sharp with SVG_RASTER_OPTIONS) and attachments' (the native
// `vips svgload_source` process, services/attachmentImageDecode, #raft-architecture:#72).
// If one of these starts failing after a sharp or libvips/librsvg upgrade,
// tell the security reviewer before adding a pre-filter.
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import sharp from "sharp";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { SVG_RASTER_OPTIONS, sniffUploadedImageKind } from "./svgRaster";
import { AttachmentImageDecodeFailed, renderAttachmentSvgRasterPreview } from "../services/attachmentImageDecode/nativeThumbnail";

let dir: string;
let redPngPath: string;
let secretTextPath: string;
let server: Server;
let serverRequests: string[];
let serverOrigin: string;
let redPng: Buffer;

beforeAll(async () => {
  dir = await mkdtemp(path.join(tmpdir(), "svg-raster-"));
  redPng = await sharp({ create: { width: 16, height: 16, channels: 4, background: { r: 255, g: 0, b: 0, alpha: 1 } } }).png().toBuffer();
  redPngPath = path.join(dir, "red.png");
  await writeFile(redPngPath, redPng);
  secretTextPath = path.join(dir, "secret.txt");
  await writeFile(secretTextPath, "SECRET SECRET SECRET SECRET");
  await writeFile(path.join(dir, "red.svg"), `<svg xmlns="http://www.w3.org/2000/svg" width="100" height="100"><rect id="r" width="100" height="100" fill="red"/></svg>`);
  serverRequests = [];
  server = createServer((req, res) => {
    serverRequests.push(req.url ?? "");
    res.setHeader("Content-Type", "image/png");
    res.end(redPng);
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  serverOrigin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

afterAll(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()));
  await rm(dir, { recursive: true, force: true });
});

const SVG_OPEN = `<svg xmlns="http://www.w3.org/2000/svg" xmlns:xlink="http://www.w3.org/1999/xlink" xmlns:xi="http://www.w3.org/2001/XInclude" width="100" height="100">`;

type Rasterise = (svg: string) => Promise<{ pixels: Buffer } | { error: unknown }>;

/** sharp in this process (App logos): the rendered RGBA pixels, or the error it refused the SVG with. */
const rasteriseWithSharp: Rasterise = async (svg) => {
  try {
    const pixels = await sharp(Buffer.from(svg, "utf8"), SVG_RASTER_OPTIONS).ensureAlpha().raw().toBuffer();
    return { pixels };
  } catch (error) {
    return { error };
  }
};

/** The native attachment decoder (vips svgload in its own process): the lightbox WebP's RGBA pixels, or its refusal. */
const rasteriseNatively: Rasterise = async (svg) => {
  try {
    const webp = await renderAttachmentSvgRasterPreview(Buffer.from(svg, "utf8"));
    return { pixels: await sharp(webp).ensureAlpha().raw().toBuffer() };
  } catch (error) {
    if (!(error instanceof AttachmentImageDecodeFailed)) throw error;
    return { error };
  }
};

function paintedPixels(pixels: Buffer): number {
  let painted = 0;
  for (let i = 3; i < pixels.length; i += 4) if (pixels[i]! > 0) painted += 1;
  return painted;
}

for (const [name, rasterise] of [["sharp (App logos)", rasteriseWithSharp], ["native vips svgload (attachments)", rasteriseNatively]] as const) {
  /** Nothing from outside the document reached the output: it was refused, or rendered nothing. */
  async function expectNothingLoaded(svg: string) {
    const result = await rasterise(svg);
    if ("pixels" in result) expect(paintedPixels(result.pixels)).toBe(0);
  }

  describe(`the SVG rasteriser loads nothing outside the document: ${name}`, () => {
    it("does not read a file: href (image, use, xlink:href, bare path)", async () => {
      const fileUrl = pathToFileURL(redPngPath).href;
      const svgFileUrl = `${pathToFileURL(path.join(dir, "red.svg")).href}#r`;
      await expectNothingLoaded(`${SVG_OPEN}<image href="${fileUrl}" width="100" height="100"/></svg>`);
      await expectNothingLoaded(`${SVG_OPEN}<image xlink:href="${fileUrl}" width="100" height="100"/></svg>`);
      await expectNothingLoaded(`${SVG_OPEN}<image href="${redPngPath}" width="100" height="100"/></svg>`);
      await expectNothingLoaded(`${SVG_OPEN}<use href="${svgFileUrl}"/></svg>`);
      await expectNothingLoaded(`${SVG_OPEN}<rect width="100" height="100" fill="url(${svgFileUrl})"/></svg>`);
    });

    it("makes no http(s) request for an href or a stylesheet import", async () => {
      await expectNothingLoaded(`${SVG_OPEN}<image href="${serverOrigin}/image.png" width="100" height="100"/></svg>`);
      await expectNothingLoaded(`${SVG_OPEN}<image xlink:href="${serverOrigin}/xlink.png" width="100" height="100"/></svg>`);
      await expectNothingLoaded(`${SVG_OPEN}<use href="${serverOrigin}/use.svg#r"/></svg>`);
      await expectNothingLoaded(`${SVG_OPEN}<style>@import url("${serverOrigin}/style.css");</style></svg>`);
      await expectNothingLoaded(`<?xml-stylesheet href="${serverOrigin}/pi.css"?>${SVG_OPEN}</svg>`);
      // A filter's feImage (Tenny, #proj-apps:#152 follow-up).
      await expectNothingLoaded(`${SVG_OPEN}<filter id="f" x="0" y="0" width="1" height="1"><feImage href="${serverOrigin}/feimage.png" width="100" height="100"/></filter><rect width="100" height="100" filter="url(#f)" fill-opacity="0"/></svg>`);
      await expectNothingLoaded(`${SVG_OPEN}<filter id="g"><feImage xlink:href="${serverOrigin}/feimage-xlink.png"/></filter><rect width="100" height="100" filter="url(#g)" fill-opacity="0"/></svg>`);
      // A request the rasteriser started late would land here.
      await new Promise((resolve) => setTimeout(resolve, 200));
      expect(serverRequests).toEqual([]);
    });

    it("does not load an xi:include", async () => {
      await expectNothingLoaded(`${SVG_OPEN}<text x="0" y="50" font-size="20"><xi:include href="${pathToFileURL(secretTextPath).href}" parse="text"/></text></svg>`);
      await expectNothingLoaded(`${SVG_OPEN}<xi:include href="${pathToFileURL(path.join(dir, "red.svg")).href}"/></svg>`);
      await expectNothingLoaded(`${SVG_OPEN}<xi:include href="${serverOrigin}/xinclude.svg"/></svg>`);
      expect(serverRequests).toEqual([]);
    });

    it("does not include the document in itself", async () => {
      // "" resolves to the document whatever its file is called; the other
      // two guess a name. Each inclusion would paint another faint layer.
      const faint = `<rect width="100" height="100" fill="red" fill-opacity="0.1"/>`;
      const alone = await rasterise(`${SVG_OPEN}${faint}</svg>`);
      if (!("pixels" in alone)) throw new Error("the control did not render");
      for (const href of ["", "in.svg", "./in.svg"]) {
        const result = await rasterise(`${SVG_OPEN}${faint}<xi:include href="${href}"/></svg>`);
        // Refused would mean it tried: newer librsvg stops a self-inclusion at 20 levels.
        expect("pixels" in result && result.pixels.equals(alone.pixels), `href="${href}"`).toBe(true);
      }
    });

    it("does not load an external entity", async () => {
      await expectNothingLoaded(`<?xml version="1.0"?><!DOCTYPE svg [<!ENTITY secret SYSTEM "${pathToFileURL(secretTextPath).href}">]>${SVG_OPEN}<text x="0" y="50" font-size="20">&secret;</text></svg>`);
      await expectNothingLoaded(`<?xml version="1.0"?><!DOCTYPE svg [<!ENTITY remote SYSTEM "${serverOrigin}/entity.txt">]>${SVG_OPEN}<text x="0" y="50" font-size="20">&remote;</text></svg>`);
      await expectNothingLoaded(`<?xml version="1.0"?><!DOCTYPE svg SYSTEM "${serverOrigin}/svg.dtd">${SVG_OPEN}</svg>`);
      // A parameter entity: its SYSTEM text would define one more entity (Tenny, #proj-apps:#152 follow-up).
      await writeFile(path.join(dir, "params.dtd"), `<!ENTITY secret SYSTEM "${pathToFileURL(secretTextPath).href}">`);
      await expectNothingLoaded(`<?xml version="1.0"?><!DOCTYPE svg [<!ENTITY % p SYSTEM "${pathToFileURL(path.join(dir, "params.dtd")).href}"> %p;]>${SVG_OPEN}<text x="0" y="50" font-size="20">&secret;</text></svg>`);
      await expectNothingLoaded(`<?xml version="1.0"?><!DOCTYPE svg [<!ENTITY % remote SYSTEM "${serverOrigin}/params.dtd"> %remote;]>${SVG_OPEN}</svg>`);
      expect(serverRequests).toEqual([]);
    });

    it("returns or refuses a nested internal-entity bomb promptly", async () => {
      const levels = Array.from({ length: 10 }, (_, i) => `<!ENTITY l${i + 1} "${`&l${i};`.repeat(10)}">`).join("");
      const bomb = `<?xml version="1.0"?><!DOCTYPE svg [<!ENTITY l0 "lol">${levels}]>${SVG_OPEN}<text x="0" y="50">&l10;</text></svg>`;
      const startedAt = Date.now();
      await rasterise(bomb);
      expect(Date.now() - startedAt).toBeLessThan(10_000);
    }, 20_000);

    it("still renders a data: href", async () => {
      const result = await rasterise(`${SVG_OPEN}<image href="data:image/png;base64,${redPng.toString("base64")}" width="100" height="100"/></svg>`);
      expect("pixels" in result && paintedPixels(result.pixels)).toBeGreaterThan(0);
    });

    // Controls: the fixtures above can see a load. Text renders (so an included
    // or entity-expanded secret would paint), and the same file href does load
    // when sharp reads the SVG from a path beside it (a base URL).
    it("renders text from an internal entity (control)", async () => {
      const result = await rasterise(`<?xml version="1.0"?><!DOCTYPE svg [<!ENTITY s "HELLO">]>${SVG_OPEN}<text x="0" y="50" font-size="20">&s;</text></svg>`);
      expect("pixels" in result && paintedPixels(result.pixels)).toBeGreaterThan(0);
    });

    it("loads a relative file href only when read from a path (control)", async () => {
      const svgPath = path.join(dir, "relative.svg");
      await writeFile(svgPath, `${SVG_OPEN}<image href="red.png" width="100" height="100"/></svg>`);
      expect(paintedPixels(await sharp(svgPath).ensureAlpha().raw().toBuffer())).toBeGreaterThan(0);
      // The native decoder reads it from stdin: no base URL either.
      await expectNothingLoaded(await readFile(svgPath, "utf8"));
      await expectNothingLoaded(`${SVG_OPEN}<image href="../red.png" width="100" height="100"/><image href="../../red.png" width="100" height="100"/></svg>`);
    });

    it("still renders a same-document #fragment href", async () => {
      const result = await rasterise(`${SVG_OPEN}<defs><rect id="r" width="100" height="100" fill="red"/></defs><use href="#r"/></svg>`);
      expect("pixels" in result && paintedPixels(result.pixels)).toBeGreaterThan(0);
    });

    it("refuses an SVG declaring more than the pixel cap", async () => {
      const result = await rasterise(`<svg xmlns="http://www.w3.org/2000/svg" width="5000" height="5000"/>`);
      expect("error" in result).toBe(true);
    });
  });
}

describe("sniffUploadedImageKind", () => {
  it("reads SVG from the bytes, with or without a prolog", () => {
    expect(sniffUploadedImageKind(Buffer.from(`<svg xmlns="http://www.w3.org/2000/svg"/>`))).toBe("svg");
    expect(sniffUploadedImageKind(Buffer.from(`﻿<?xml version="1.0"?>\n<!-- Generator: x -->\n<!DOCTYPE svg PUBLIC "-//W3C//DTD SVG 1.1//EN" "http://www.w3.org/Graphics/SVG/1.1/DTD/svg11.dtd">\n<SVG/>`))).toBe("svg");
  });

  it("reads the raster formats by their magic bytes, even with <svg inside", async () => {
    const png = await sharp({ create: { width: 2, height: 2, channels: 4, background: "#000" } })
      .png().withMetadata().toBuffer();
    expect(sniffUploadedImageKind(Buffer.concat([png, Buffer.from("<svg")]))).toBe("raster");
    expect(sniffUploadedImageKind(await sharp(png).jpeg().toBuffer())).toBe("raster");
    expect(sniffUploadedImageKind(await sharp(png).gif().toBuffer())).toBe("raster");
    expect(sniffUploadedImageKind(await sharp(png).webp().toBuffer())).toBe("raster");
  });

  it("reads gzip (a compressed SVG to libvips) as gzip", () => {
    expect(sniffUploadedImageKind(Buffer.from([0x1f, 0x8b, 0x08, 0x00]))).toBe("gzip");
  });
});
