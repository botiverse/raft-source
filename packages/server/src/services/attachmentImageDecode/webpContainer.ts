// The last check on a thumbnail the native decode process wrote
// (#raft-architecture:#72): it must be a well-formed WebP RIFF container, and
// it leaves here with image chunks only. This walks the container's chunk
// headers and copies whole chunks; it never decodes image data.
//
// Why strip here as well: bookworm's libvips 8.14.1 webpsave ignores `strip`
// and always writes an EXIF chunk (libvips' own: orientation, resolution,
// dimensions). The still pipeline already drops the source's metadata (it
// goes through a stripped PNG), so no user EXIF/XMP/ICC reaches the WebP; the
// animated GIF pipeline cannot do that, and gets the libvips EXIF chunk.
// Thumbnails had no metadata chunks before (sharp's default), so none now.

/** The chunks a thumbnail keeps: the image itself (still or animated) and its alpha. */
const IMAGE_CHUNKS: ReadonlySet<string> = new Set(["VP8 ", "VP8L", "VP8X", "ALPH", "ANIM", "ANMF"]);
/** VP8X flag bits for the chunks dropped: ICC profile, EXIF, XMP. */
const VP8X_METADATA_FLAGS = 0x20 | 0x08 | 0x04;

/** Whether the bytes start like a WebP file (RIFF....WEBP). */
export function hasWebpMagic(bytes: Buffer): boolean {
  return bytes.length >= 12
    && bytes.toString("latin1", 0, 4) === "RIFF"
    && bytes.toString("latin1", 8, 12) === "WEBP";
}

/** The top-level chunk ids of a WebP container, or null when it is malformed. */
export function webpChunkIds(bytes: Buffer): string[] | null {
  return parseChunks(bytes)?.map((chunk) => chunk.id) ?? null;
}

interface Chunk {
  id: string;
  start: number;
  end: number;
}

function parseChunks(bytes: Buffer): Chunk[] | null {
  if (!hasWebpMagic(bytes)) return null;
  if (bytes.readUInt32LE(4) + 8 !== bytes.length) return null;
  const chunks: Chunk[] = [];
  let offset = 12;
  while (offset < bytes.length) {
    if (offset + 8 > bytes.length) return null;
    const size = bytes.readUInt32LE(offset + 4);
    const end = offset + 8 + size + (size & 1);
    if (end > bytes.length) return null;
    chunks.push({ id: bytes.toString("latin1", offset, offset + 4), start: offset, end });
    offset = end;
  }
  const first = chunks[0]?.id;
  return first === "VP8 " || first === "VP8L" || first === "VP8X" ? chunks : null;
}

/**
 * The canvas size a well-formed WebP declares, read from its first chunk's
 * header (never by decoding): VP8X's canvas fields, a lossless VP8L
 * bitstream's 14-bit sizes, or a lossy VP8 key frame's 14-bit sizes. Null
 * when the container is malformed or the header is not one of those.
 */
export function webpCanvasSize(bytes: Buffer): { width: number; height: number } | null {
  const first = parseChunks(bytes)?.[0];
  if (!first) return null;
  const data = first.start + 8;
  const size = bytes.readUInt32LE(first.start + 4);
  if (first.id === "VP8X") {
    if (size < 10) return null;
    return { width: bytes.readUIntLE(data + 4, 3) + 1, height: bytes.readUIntLE(data + 7, 3) + 1 };
  }
  if (first.id === "VP8L") {
    if (size < 5 || bytes[data] !== 0x2f) return null;
    const bits = bytes.readUInt32LE(data + 1);
    return { width: (bits & 0x3fff) + 1, height: ((bits >>> 14) & 0x3fff) + 1 };
  }
  // "VP8 ": a 3-byte frame tag (bit 0 clear on a key frame), the start code 9d 01 2a, then the sizes.
  if (size < 10 || (bytes[data]! & 1) !== 0 || bytes[data + 3] !== 0x9d || bytes[data + 4] !== 0x01 || bytes[data + 5] !== 0x2a) return null;
  return { width: bytes.readUInt16LE(data + 6) & 0x3fff, height: bytes.readUInt16LE(data + 8) & 0x3fff };
}

/**
 * The WebP with only its image chunks (metadata such as EXIF, XMP and ICC
 * dropped, and their VP8X flags cleared), or null when the bytes are not a
 * well-formed WebP container.
 */
export function stripWebpMetadata(bytes: Buffer): Buffer | null {
  const chunks = parseChunks(bytes);
  if (!chunks) return null;
  const kept = chunks.filter((chunk) => IMAGE_CHUNKS.has(chunk.id));
  if (kept.length === 0) return null;
  if (kept.length === chunks.length) return bytes;
  const parts = kept.map((chunk) => {
    const copy = Buffer.from(bytes.subarray(chunk.start, chunk.end));
    if (chunk.id === "VP8X" && copy.length > 8) copy[8] = copy[8]! & ~VP8X_METADATA_FLAGS;
    return copy;
  });
  const body = Buffer.concat(parts);
  const header = Buffer.alloc(12);
  header.write("RIFF", 0, "latin1");
  header.writeUInt32LE(body.length + 4, 4);
  header.write("WEBP", 8, "latin1");
  return Buffer.concat([header, body]);
}
