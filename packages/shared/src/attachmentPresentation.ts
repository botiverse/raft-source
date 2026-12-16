/**
 * How a message shows one of its attachments (#proj-mobile:#667). The marker
 * is per message-attachment link (`attachments.presentation`), not per stored
 * file: the same bytes can be sent once as an ordinary image and once as a
 * sticker. Absent (or null in storage) = an ordinary attachment.
 *
 * Wire: a send names it in `attachmentPresentations` (`{ [attachmentId]:
 * "sticker" }`, beside the unchanged `attachmentIds`); message and sync
 * payloads carry `presentation` on an attachment only when it is set, so an
 * older reader never sees the key on an ordinary attachment and shows a
 * sticker as an ordinary image.
 */
export const ATTACHMENT_PRESENTATIONS = ["sticker"] as const;
export type AttachmentPresentation = typeof ATTACHMENT_PRESENTATIONS[number];

export function isAttachmentPresentation(value: unknown): value is AttachmentPresentation {
  return typeof value === "string" && (ATTACHMENT_PRESENTATIONS as readonly string[]).includes(value);
}

/**
 * What the server takes as a sticker. 512 px is the long edge a sticker is
 * drawn at; 256 KiB leaves room over the measured 512 px WebP at q95
 * (~76 KB) and an equivalent PNG, while still refusing photos.
 */
export const STICKER_LIMITS = Object.freeze({
  maxBytes: 256 * 1024,
  maxEdgePx: 512,
  mimeTypes: Object.freeze(["image/webp", "image/png"] as const),
});

/** Why an attachment cannot be a sticker (the refusal code a send or reuse answers with). */
export const STICKER_REFUSAL_CODES = [
  "sticker_unsupported_type",
  "sticker_too_many_bytes",
  "sticker_dimensions_unknown",
  "sticker_dimensions_too_large",
] as const;
export type StickerRefusalCode = typeof STICKER_REFUSAL_CODES[number];

export type StickerCandidate = Readonly<{
  mimeType: string | null;
  sizeBytes: number;
  width: number | null;
  height: number | null;
}>;

/** Null when the stored file may be shown as a sticker; otherwise the first rule it breaks. */
export function stickerRefusal(candidate: StickerCandidate): StickerRefusalCode | null {
  const mimeType = candidate.mimeType?.toLowerCase() ?? "";
  if (!(STICKER_LIMITS.mimeTypes as readonly string[]).includes(mimeType)) return "sticker_unsupported_type";
  if (candidate.sizeBytes > STICKER_LIMITS.maxBytes) return "sticker_too_many_bytes";
  const { width, height } = candidate;
  if (!width || !height || width <= 0 || height <= 0) return "sticker_dimensions_unknown";
  if (Math.max(width, height) > STICKER_LIMITS.maxEdgePx) return "sticker_dimensions_too_large";
  return null;
}

export function stickerRefusalMessage(code: StickerRefusalCode): string {
  switch (code) {
    case "sticker_unsupported_type":
      return "A sticker must be a WebP or PNG image.";
    case "sticker_too_many_bytes":
      return `A sticker must be at most ${STICKER_LIMITS.maxBytes} bytes (256 KB).`;
    case "sticker_dimensions_unknown":
      return "The sticker's image size could not be read. Send a valid WebP or PNG image.";
    case "sticker_dimensions_too_large":
      return `A sticker's longest side must be at most ${STICKER_LIMITS.maxEdgePx} pixels.`;
  }
}

/** Bytes from the start of a file that `readImageHeaderDimensions` needs. */
export const IMAGE_HEADER_BYTES = 64;

function u32be(b: Uint8Array, at: number): number {
  return ((b[at]! << 24) >>> 0) + (b[at + 1]! << 16) + (b[at + 2]! << 8) + b[at + 3]!;
}

function u24le(b: Uint8Array, at: number): number {
  return b[at]! | (b[at + 1]! << 8) | (b[at + 2]! << 16);
}

function ascii(b: Uint8Array, at: number, length: number): string {
  return String.fromCharCode(...b.subarray(at, at + length));
}

/**
 * Width and height of a PNG or WebP from its first bytes (PNG IHDR; WebP
 * VP8X canvas, VP8 key frame, or VP8L header), or null when the bytes are
 * neither or are cut short. Reads nothing past `IMAGE_HEADER_BYTES`.
 */
export function readImageHeaderDimensions(bytes: Uint8Array): { width: number; height: number } | null {
  if (bytes.length >= 24
    && bytes[0] === 0x89 && ascii(bytes, 1, 3) === "PNG" && ascii(bytes, 12, 4) === "IHDR") {
    const width = u32be(bytes, 16);
    const height = u32be(bytes, 20);
    return width > 0 && height > 0 ? { width, height } : null;
  }
  if (bytes.length < 30 || ascii(bytes, 0, 4) !== "RIFF" || ascii(bytes, 8, 4) !== "WEBP") return null;
  const chunk = ascii(bytes, 12, 4);
  if (chunk === "VP8X") {
    return { width: u24le(bytes, 24) + 1, height: u24le(bytes, 27) + 1 };
  }
  if (chunk === "VP8 ") {
    // Key frame start code 9d 01 2a, then 14-bit width and height.
    if (bytes[23] !== 0x9d || bytes[24] !== 0x01 || bytes[25] !== 0x2a) return null;
    const width = (bytes[26]! | (bytes[27]! << 8)) & 0x3fff;
    const height = (bytes[28]! | (bytes[29]! << 8)) & 0x3fff;
    return width > 0 && height > 0 ? { width, height } : null;
  }
  if (chunk === "VP8L") {
    if (bytes[20] !== 0x2f) return null;
    const bits = (bytes[21]! | (bytes[22]! << 8) | (bytes[23]! << 16) | (bytes[24]! << 24)) >>> 0;
    return { width: (bits & 0x3fff) + 1, height: ((bits >>> 14) & 0x3fff) + 1 };
  }
  return null;
}
