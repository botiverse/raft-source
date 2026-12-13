// How the server rasterises an SVG (librsvg): App logos and rail icons with
// sharp in this process (services/integrationIconImage.ts), and attachment
// thumbnails and lightbox previews in a native `vips svgload_source` process
// (services/attachmentImageDecode, #raft-architecture:#72), at the same
// density and pixel cap. Raw SVG is never stored or served by those paths;
// only the bitmap this produces is.
//
// librsvg loads nothing outside the document when given a buffer (sharp) or
// stdin (the native process), neither of which has a base URL: file and http(s)
// hrefs, xi:include and external entities are not fetched. svgRaster.test.ts
// pins that on both real rasterisers (#proj-apps:#152, Tenny's review), so a
// sharp/librsvg/libvips upgrade that changes it fails there rather than here.

/** Rasterisation density (DPI) for SVG input: 2x the 96 DPI default, for crisp thumbnails. */
export const SVG_RASTER_DENSITY = 192;
/** The most pixels an SVG may rasterise to; a larger declared size is refused before rendering. */
export const SVG_RASTER_MAX_PIXELS = 4096 * 4096;

/**
 * The options every sharp pipeline over SVG bytes is built with (attachments'
 * native process takes the same density and pixel cap from the constants above):
 * `sharp(buffer, SVG_RASTER_OPTIONS)`, inside withImageDecodeSlot (this module
 * runs no sharp itself). Never sharp's `unlimited` option (librsvg's
 * large-document/huge-text guards stay on; sharpUnlimited.contract.test.ts).
 */
export const SVG_RASTER_OPTIONS: Readonly<{ density: number; limitInputPixels: number }> = Object.freeze({
  density: SVG_RASTER_DENSITY,
  limitInputPixels: SVG_RASTER_MAX_PIXELS,
});

/** How far into the bytes the sniff looks for `<svg`; libvips' own sniff looks at less. */
const SVG_SNIFF_BYTES = 4096;

/**
 * What an uploaded image's bytes are, read from the bytes (never the declared
 * mimetype): `svg` for SVG text, `gzip` for gzip-compressed data (libvips
 * would read it as a compressed SVG; callers refuse it), else `raster`.
 *
 * Errs towards `svg`: any text whose first SVG_SNIFF_BYTES hold `<svg` counts,
 * so anything libvips would load as SVG goes through SVG_RASTER_OPTIONS'
 * caps rather than sharp's defaults. The raster formats' magic bytes are
 * never text, so a PNG/JPEG/GIF/WebP is never taken for SVG.
 */
export function sniffUploadedImageKind(buffer: Buffer): "svg" | "gzip" | "raster" {
  if (buffer.length >= 2 && buffer[0] === 0x1f && buffer[1] === 0x8b) return "gzip";
  if (hasRasterMagic(buffer)) return "raster";
  const head = buffer.subarray(0, SVG_SNIFF_BYTES).toString("latin1").toLowerCase();
  return head.includes("<svg") ? "svg" : "raster";
}

function hasRasterMagic(buffer: Buffer): boolean {
  const startsWith = (bytes: number[], offset = 0) => bytes.every((byte, index) => buffer[offset + index] === byte);
  return startsWith([0x89, 0x50, 0x4e, 0x47]) // PNG
    || startsWith([0xff, 0xd8, 0xff]) // JPEG
    || startsWith([0x47, 0x49, 0x46, 0x38]) // GIF8
    || (startsWith([0x52, 0x49, 0x46, 0x46]) && startsWith([0x57, 0x45, 0x42, 0x50], 8)); // RIFF....WEBP
}
