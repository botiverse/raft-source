// The images an App's uploads become (#proj-apps:#152): its logo (a square
// colour WebP) and its optional monochrome rail icon (white plus the upload's
// alpha). What the bytes are is read from the bytes (sniffUploadedImageKind),
// never from the declared mimetype; an SVG is rasterised with the server's one
// SVG pipeline (lib/svgRaster.ts) and only the bitmap is kept. Storage is the
// caller's (oauthService.storeIntegrationLogo / storeIntegrationMonochromeIcon).
import sharp, { type Sharp } from "sharp";
import { withImageDecodeSlot } from "../lib/imageDecodeLimit";
import { RefusalError } from "../lib/refusal";
import { SVG_RASTER_OPTIONS, sniffUploadedImageKind } from "../lib/svgRaster";

/** The side of a stored App logo, in pixels. */
export const INTEGRATION_LOGO_SIZE = 256;
const INTEGRATION_LOGO_WEBP_QUALITY = 85;

/** The side of a stored monochrome icon, in pixels. */
export const MONOCHROME_ICON_SIZE = 96;
/**
 * The centred square the icon's shape is fitted into (contain, no crop): the
 * rest is transparent padding, (96 - 80) / 2 = 8px a side, Lucide's 24-unit
 * grid with 2 units clear (Kirby, raft-design).
 */
export const MONOCHROME_ICON_CONTENT_SIZE = 80;
/** A pixel at or above this alpha counts as opaque for the transparency check. */
export const MONOCHROME_ICON_OPAQUE_ALPHA = 250;
/**
 * The share of opaque pixels at or above which an upload has no meaningful
 * transparent area (a photo, a logo on a filled square) and is refused: its
 * alpha would draw a solid block.
 */
export const MONOCHROME_ICON_MAX_OPAQUE_SHARE = 0.98;

export const APP_LOGO_BAD_FORMAT_MESSAGE = "Only image files are allowed (JPEG, PNG, GIF, WebP, SVG)";
export const APP_IMAGE_UNREADABLE_MESSAGE = "This image could not be read. Upload a valid PNG, JPEG, GIF, WebP or SVG file.";
export const MONOCHROME_ICON_BAD_FORMAT_MESSAGE = "A monochrome icon must be a PNG, WebP or SVG file with a transparent background.";
export const MONOCHROME_ICON_NOT_TRANSPARENT_MESSAGE = "This icon needs a transparent background. Raft draws its shape in the theme's colour.";

function badLogoFormat(): RefusalError {
  return new RefusalError(400, { code: "PROFILE_AVATAR_BAD_FORMAT", error: APP_LOGO_BAD_FORMAT_MESSAGE });
}

function unreadable(): RefusalError {
  return new RefusalError(400, { code: "APP_IMAGE_UNREADABLE", error: APP_IMAGE_UNREADABLE_MESSAGE });
}

/** A sharp pipeline over an uploaded image, by what its bytes are; a gzip upload is refused. */
function uploadedImageSharp(buffer: Buffer, onGzip: () => RefusalError): { kind: "svg" | "raster"; image: Sharp } {
  const kind = sniffUploadedImageKind(buffer);
  if (kind === "gzip") throw onGzip();
  return { kind, image: kind === "svg" ? sharp(buffer, SVG_RASTER_OPTIONS) : sharp(buffer) };
}

/** Runs a decode; a failure of the image itself (not of the server) is the uploader's 400. */
async function decodeOrRefuse<R>(fn: () => Promise<R>): Promise<R> {
  try {
    return await fn();
  } catch (error) {
    if (error instanceof RefusalError) throw error;
    throw unreadable();
  }
}

/** An App logo: the upload (raster or SVG) cropped to a 256x256 colour WebP. */
export async function renderIntegrationLogo(buffer: Buffer): Promise<Buffer> {
  return decodeOrRefuse(() => withImageDecodeSlot(() => uploadedImageSharp(buffer, badLogoFormat).image
    .resize(INTEGRATION_LOGO_SIZE, INTEGRATION_LOGO_SIZE, { fit: "cover" })
    .webp({ quality: INTEGRATION_LOGO_WEBP_QUALITY })
    .toBuffer()));
}

/**
 * An App's monochrome rail icon: only the upload's alpha is kept. The shape is
 * fitted (contain) into the centred MONOCHROME_ICON_CONTENT_SIZE square of a
 * MONOCHROME_ICON_SIZE transparent canvas, every pixel white with the
 * source's alpha, as lossless WebP; clients tint it with the theme's colour.
 * PNG, WebP or SVG only (JPEG has no alpha); refused when the upload has no
 * meaningful transparent area (MONOCHROME_ICON_MAX_OPAQUE_SHARE).
 */
export async function renderMonochromeIcon(buffer: Buffer): Promise<Buffer> {
  const badFormat = () => new RefusalError(400, { code: "APP_MONOCHROME_ICON_BAD_FORMAT", error: MONOCHROME_ICON_BAD_FORMAT_MESSAGE });
  return decodeOrRefuse(() => withImageDecodeSlot(async () => {
    const { kind, image } = uploadedImageSharp(buffer, badFormat);
    if (kind === "raster") {
      const { format } = await image.metadata();
      if (format !== "png" && format !== "webp") throw badFormat();
    }
    const { data, info } = await image
      .ensureAlpha()
      .resize(MONOCHROME_ICON_CONTENT_SIZE, MONOCHROME_ICON_CONTENT_SIZE, { fit: "inside" })
      .raw()
      .toBuffer({ resolveWithObject: true });
    const { width, height, channels } = info;
    const pixels = width * height;
    const mask = Buffer.alloc(pixels * 4, 0xff);
    let opaque = 0;
    for (let i = 0; i < pixels; i += 1) {
      const alpha = data[i * channels + channels - 1]!;
      mask[i * 4 + 3] = alpha;
      if (alpha >= MONOCHROME_ICON_OPAQUE_ALPHA) opaque += 1;
    }
    if (pixels === 0 || opaque / pixels >= MONOCHROME_ICON_MAX_OPAQUE_SHARE) {
      throw new RefusalError(400, { code: "APP_MONOCHROME_ICON_NOT_TRANSPARENT", error: MONOCHROME_ICON_NOT_TRANSPARENT_MESSAGE });
    }
    const left = Math.floor((MONOCHROME_ICON_SIZE - width) / 2);
    const top = Math.floor((MONOCHROME_ICON_SIZE - height) / 2);
    return sharp(mask, { raw: { width, height, channels: 4 } })
      .extend({
        top,
        bottom: MONOCHROME_ICON_SIZE - height - top,
        left,
        right: MONOCHROME_ICON_SIZE - width - left,
        background: { r: 255, g: 255, b: 255, alpha: 0 },
      })
      .webp({ lossless: true })
      .toBuffer();
  }));
}
