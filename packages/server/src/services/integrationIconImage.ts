// The images an App's uploads become (#proj-apps:#152): its logo (a square
// colour WebP) and its optional monochrome rail icon (white plus the upload's
// alpha). What the bytes are is read from the bytes (sniffUploadedImageKind),
// never from the declared mimetype; an SVG is rasterised with the server's one
// SVG pipeline (lib/svgRaster.ts) and only the bitmap is kept. Storage is the
// caller's (oauthService.storeIntegrationLogo / storeIntegrationMonochromeIcon),
// which takes only a finished render (RenderedAppLogo / RenderedAppMonochromeIcon):
// callers render first, before any transaction, so a slow image never holds
// the App's row (v1.63.0 security review, #proj-apps:#164).
//
// With `app_icon` in SLOCK_IMAGE_DECODE_NATIVE_SURFACES (#raft-architecture:#75
// step 2) the upload is decoded not by sharp in this process but by the native
// vips process (attachmentImageDecode/nativeThumbnail.ts, recipes square_webp
// and alpha_mask), which is SIGKILLed at the same 5 s deadline, so a hostile
// SVG no longer holds a decode slot after it. Its failures map to the same
// refusals; a decoder with no room answers 503 "try again" (ImageDecodeBusyError).
import sharp, { type Sharp } from "sharp";
import {
  IMAGE_RENDER_DEADLINE_SECONDS,
  ImageRenderDeadlineError,
  refuseImageRenderInsideTransaction,
  withImageDecodeSlot,
  withImageRenderDeadline,
} from "../lib/imageDecodeLimit";
import { ImageDecodeBusyError } from "../lib/imageDecodeBusy";
import { RefusalError } from "../lib/refusal";
import { SVG_RASTER_OPTIONS, sniffUploadedImageKind } from "../lib/svgRaster";
import type { ImageDecodeKey } from "./attachmentImageDecode/decodeScheduler";
import {
  AttachmentImageDecodeFailed,
  AttachmentImageDecodeUnavailable,
  renderNativeAlphaMask,
  renderNativeSquareWebp,
  sniffAttachmentRasterFormat,
  type NativeIconRasterFormat,
} from "./attachmentImageDecode/nativeThumbnail";
import { decodesNatively } from "./attachmentImageDecode/nativeSurfaces";

declare const renderedAppLogoBrand: unique symbol;
/** A finished App logo (256x256 WebP): minted only by renderIntegrationLogo. */
export type RenderedAppLogo = Buffer & { readonly [renderedAppLogoBrand]: true };
declare const renderedAppMonochromeIconBrand: unique symbol;
/** A finished monochrome rail icon (96x96 lossless WebP): minted only by renderMonochromeIcon. */
export type RenderedAppMonochromeIcon = Buffer & { readonly [renderedAppMonochromeIconBrand]: true };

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
export const APP_IMAGE_RENDER_TIMEOUT_MESSAGE = "This image took too long to render. Upload a simpler SVG, or a PNG.";

function badLogoFormat(): RefusalError {
  return new RefusalError(400, { code: "PROFILE_AVATAR_BAD_FORMAT", error: APP_LOGO_BAD_FORMAT_MESSAGE });
}

function unreadable(): RefusalError {
  return new RefusalError(400, { code: "APP_IMAGE_UNREADABLE", error: APP_IMAGE_UNREADABLE_MESSAGE });
}

function tookTooLong(): RefusalError {
  return new RefusalError(400, { code: "APP_IMAGE_RENDER_TIMEOUT", error: APP_IMAGE_RENDER_TIMEOUT_MESSAGE });
}

/** Who an App image render is for. */
export interface AppImageRenderOptions {
  /** The acting user or agent (imageDecodeKey): the native decoder's fair queue is keyed by it. */
  decodeKey?: ImageDecodeKey;
}

/**
 * The raster formats an App logo may be (the native path reads them from the
 * magic bytes). The native decoder reads only PNG, JPEG, GIF and WebP rasters;
 * sharp also read TIFF and AVIF; natively an AVIF logo is not recognised, so it
 * is refused APP_IMAGE_UNREADABLE.
 */
const LOGO_RASTER_FORMATS: readonly NativeIconRasterFormat[] = ["png", "jpeg", "gif", "webp"];
/** The raster formats a monochrome icon may be: JPEG and GIF have no (usable) alpha. */
const MONOCHROME_ICON_RASTER_FORMATS: readonly NativeIconRasterFormat[] = ["png", "webp"];

/**
 * The raster format of the bytes when the server recognises it: one the
 * native decoder reads, HEIF, or TIFF (which sharp reads). Null for bytes no
 * one recognises.
 */
function recognisedRasterFormat(buffer: Buffer): string | null {
  const format = sniffAttachmentRasterFormat(buffer);
  if (format) return format;
  const magic = buffer.length >= 4 ? buffer.toString("latin1", 0, 4) : "";
  return magic === "II*\0" || magic === "MM\0*" ? "tiff" : null;
}

/**
 * Before the native decoder: a recognised raster format the caller does not
 * take is its bad-format refusal, as on the sharp path (where sharp reads the
 * format and the caller refuses it). What the decoder still calls
 * `unsupported` are bytes nothing recognises: APP_IMAGE_UNREADABLE, which is
 * what sharp makes of them too.
 */
function refuseUntakenRaster(buffer: Buffer, takes: readonly NativeIconRasterFormat[], badFormat: () => RefusalError): void {
  const kind = sniffUploadedImageKind(buffer);
  if (kind === "gzip") throw badFormat();
  if (kind !== "raster") return;
  const format = recognisedRasterFormat(buffer);
  if (format && !(takes as readonly string[]).includes(format)) throw badFormat();
}

/**
 * A native decode (the `app_icon` surface), its failures as the sharp path's:
 * killed at the deadline is APP_IMAGE_RENDER_TIMEOUT, any other fault of the
 * image APP_IMAGE_UNREADABLE, and no room in the decoder (ours) a 503.
 */
async function decodeNativelyOrRefuse<R>(fn: () => Promise<R>): Promise<R> {
  try {
    return await fn();
  } catch (error) {
    if (error instanceof AttachmentImageDecodeUnavailable) throw new ImageDecodeBusyError({ cause: error });
    if (error instanceof AttachmentImageDecodeFailed) throw error.reason === "timeout" ? tookTooLong() : unreadable();
    throw error;
  }
}

/**
 * A sharp pipeline over an uploaded image, by what its bytes are; a gzip upload
 * is refused. libvips stops it at IMAGE_RENDER_DEADLINE_SECONDS (sharp's
 * timeout, checked as the pipeline makes progress).
 */
function uploadedImageSharp(buffer: Buffer, onGzip: () => RefusalError): { kind: "svg" | "raster"; image: Sharp } {
  const kind = sniffUploadedImageKind(buffer);
  if (kind === "gzip") throw onGzip();
  const image = kind === "svg" ? sharp(buffer, SVG_RASTER_OPTIONS) : sharp(buffer);
  return { kind, image: image.timeout({ seconds: IMAGE_RENDER_DEADLINE_SECONDS }) };
}

/**
 * Runs a decode within the render deadline (withImageRenderDeadline: in an
 * image-decode slot, answered at the deadline); a failure of the image itself
 * (not of the server) is the uploader's 400, one past the deadline
 * APP_IMAGE_RENDER_TIMEOUT, no slot in time ImageDecodeBusyError's 503.
 */
async function decodeOrRefuse<R>(fn: () => Promise<R>): Promise<R> {
  try {
    return await withImageRenderDeadline(fn);
  } catch (error) {
    // A refusal, or no decode slot in time (503 "try again"): not the image's fault.
    if (error instanceof RefusalError || error instanceof ImageDecodeBusyError) throw error;
    throw error instanceof ImageRenderDeadlineError ? tookTooLong() : unreadable();
  }
}

/** An App logo: the upload (raster or SVG) cropped to a 256x256 colour WebP. */
export async function renderIntegrationLogo(buffer: Buffer, options: AppImageRenderOptions = {}): Promise<RenderedAppLogo> {
  refuseImageRenderInsideTransaction();
  if (decodesNatively("app_icon")) {
    refuseUntakenRaster(buffer, LOGO_RASTER_FORMATS, badLogoFormat);
    const logo = await decodeNativelyOrRefuse(() => renderNativeSquareWebp(
      buffer,
      { size: INTEGRATION_LOGO_SIZE, quality: INTEGRATION_LOGO_WEBP_QUALITY, rasterFormats: LOGO_RASTER_FORMATS },
      { surface: "app_icon", key: options.decodeKey },
    ));
    return logo as RenderedAppLogo;
  }
  const logo = await decodeOrRefuse(() => uploadedImageSharp(buffer, badLogoFormat).image
    .resize(INTEGRATION_LOGO_SIZE, INTEGRATION_LOGO_SIZE, { fit: "cover" })
    .webp({ quality: INTEGRATION_LOGO_WEBP_QUALITY })
    .toBuffer());
  return logo as RenderedAppLogo;
}

/**
 * An App's monochrome rail icon: only the upload's alpha is kept. The shape is
 * fitted (contain) into the centred MONOCHROME_ICON_CONTENT_SIZE square of a
 * MONOCHROME_ICON_SIZE transparent canvas, every pixel white with the
 * source's alpha, as lossless WebP; clients tint it with the theme's colour.
 * PNG, WebP or SVG only (JPEG has no alpha); refused when the upload has no
 * meaningful transparent area (MONOCHROME_ICON_MAX_OPAQUE_SHARE).
 */
export async function renderMonochromeIcon(buffer: Buffer, options: AppImageRenderOptions = {}): Promise<RenderedAppMonochromeIcon> {
  refuseImageRenderInsideTransaction();
  const badFormat = () => new RefusalError(400, { code: "APP_MONOCHROME_ICON_BAD_FORMAT", error: MONOCHROME_ICON_BAD_FORMAT_MESSAGE });
  if (decodesNatively("app_icon")) {
    refuseUntakenRaster(buffer, MONOCHROME_ICON_RASTER_FORMATS, badFormat);
    const fitted = await decodeNativelyOrRefuse(() => renderNativeAlphaMask(
      buffer,
      { content: MONOCHROME_ICON_CONTENT_SIZE, rasterFormats: MONOCHROME_ICON_RASTER_FORMATS },
      { surface: "app_icon", key: options.decodeKey },
    ));
    // sharp only encodes pixels the server made from the decoder's output: no decode of the upload.
    const icon = await withImageDecodeSlot(() => monochromeIconFromPixels(fitted.rgba, { width: fitted.width, height: fitted.height, channels: 4 }));
    return icon as RenderedAppMonochromeIcon;
  }
  const icon = await decodeOrRefuse(async () => {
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
    return monochromeIconFromPixels(data, info);
  });
  return icon as RenderedAppMonochromeIcon;
}

/**
 * The icon from the fitted upload's pixels (the alpha is the last of
 * `channels`): every pixel white with that alpha, centred on the transparent
 * MONOCHROME_ICON_SIZE canvas, lossless WebP. Refused when the pixels have no
 * meaningful transparent area.
 */
async function monochromeIconFromPixels(data: Buffer, info: { width: number; height: number; channels: number }): Promise<Buffer> {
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
}
