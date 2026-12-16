import assert from "node:assert/strict";
import {
  STICKER_LIMITS,
  isAttachmentPresentation,
  readImageHeaderDimensions,
  stickerRefusal,
} from "./attachmentPresentation";

const ascii = (text: string) => [...text].map((c) => c.charCodeAt(0));

function png(width: number, height: number): Uint8Array {
  const be = (n: number) => [(n >>> 24) & 0xff, (n >>> 16) & 0xff, (n >>> 8) & 0xff, n & 0xff];
  return new Uint8Array([0x89, ...ascii("PNG\r\n\x1a\n"), 0, 0, 0, 13, ...ascii("IHDR"), ...be(width), ...be(height), 8, 6, 0, 0, 0]);
}

function riff(chunk: string, payload: number[]): Uint8Array {
  return new Uint8Array([...ascii("RIFF"), 0, 0, 0, 0, ...ascii("WEBP"), ...ascii(chunk), 0, 0, 0, 0, ...payload, ...new Array(16).fill(0)]);
}

test("reads PNG and every WebP header kind; anything else is unknown", () => {
  assert.deepEqual(readImageHeaderDimensions(png(512, 384)), { width: 512, height: 384 });
  const le24 = (n: number) => [n & 0xff, (n >> 8) & 0xff, (n >> 16) & 0xff];
  // VP8X: flags + reserved (4 bytes), then canvas width-1 and height-1 (24-bit LE).
  assert.deepEqual(readImageHeaderDimensions(riff("VP8X", [0x10, 0, 0, 0, ...le24(299), ...le24(511)])), { width: 300, height: 512 });
  // VP8 (lossy): frame tag (3), start code 9d 01 2a, 14-bit width, height.
  assert.deepEqual(readImageHeaderDimensions(riff("VP8 ", [0, 0, 0, 0x9d, 0x01, 0x2a, 0x00, 0x02, 0x80, 0x01])), { width: 512, height: 384 });
  // VP8L (lossless): signature 0x2f, then width-1 (14 bits) and height-1 (14 bits).
  const bits = (511) | ((199) << 14);
  assert.deepEqual(
    readImageHeaderDimensions(riff("VP8L", [0x2f, bits & 0xff, (bits >> 8) & 0xff, (bits >> 16) & 0xff, (bits >>> 24) & 0xff])),
    { width: 512, height: 200 },
  );
  assert.equal(readImageHeaderDimensions(new Uint8Array(ascii("GIF89a").concat(new Array(40).fill(0)))), null);
  assert.equal(readImageHeaderDimensions(png(512, 384).subarray(0, 20)), null, "cut short");
  assert.equal(readImageHeaderDimensions(riff("VP8 ", [0, 0, 0, 0, 0, 0, 0, 2, 0x80, 1])), null, "no VP8 start code");
});

test("the sticker rules: WebP or PNG, at most 256 KB, long edge at most 512 px, size known", () => {
  const ok = { mimeType: "image/webp", sizeBytes: 76_000, width: 512, height: 512 };
  assert.equal(stickerRefusal(ok), null);
  assert.equal(stickerRefusal({ ...ok, mimeType: "IMAGE/PNG" }), null);
  assert.equal(stickerRefusal({ ...ok, sizeBytes: STICKER_LIMITS.maxBytes }), null, "the cap itself is allowed");
  assert.equal(stickerRefusal({ ...ok, mimeType: "image/jpeg" }), "sticker_unsupported_type");
  assert.equal(stickerRefusal({ ...ok, mimeType: "image/gif" }), "sticker_unsupported_type");
  assert.equal(stickerRefusal({ ...ok, mimeType: null }), "sticker_unsupported_type");
  assert.equal(stickerRefusal({ ...ok, sizeBytes: STICKER_LIMITS.maxBytes + 1 }), "sticker_too_many_bytes");
  assert.equal(stickerRefusal({ ...ok, width: null }), "sticker_dimensions_unknown");
  assert.equal(stickerRefusal({ ...ok, width: 513 }), "sticker_dimensions_too_large");
  assert.equal(stickerRefusal({ ...ok, height: 1024, width: 100 }), "sticker_dimensions_too_large");
  assert.equal(isAttachmentPresentation("sticker"), true);
  assert.equal(isAttachmentPresentation("emoji"), false);
});
