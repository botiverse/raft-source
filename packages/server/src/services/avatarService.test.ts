import assert from "node:assert/strict";
import { crc32, deflateSync } from "node:zlib";
import sharp from "sharp";
import { __setStorageForTests, resetStorageForTests, type StorageBackend } from "./storageService";
import {
  MAX_PROFILE_AVATAR_BYTES,
  PROFILE_AVATAR_BAD_FORMAT_MESSAGE,
  PROFILE_AVATAR_MAX_PIXELS,
  isAvatarDecodeLimitError,
  materializeUserProviderAvatar,
  storeUserAvatar,
} from "./avatarService";

function createTestStorage() {
  const puts: string[] = [];
  const backend: StorageBackend = {
    async put(key) {
      puts.push(key);
    },
    async get() {
      throw new Error("not implemented");
    },
    async delete() {},
  };
  return { backend, puts };
}

function pngChunk(type: string, data: Buffer): Buffer {
  const length = Buffer.alloc(4);
  length.writeUInt32BE(data.length);
  const typed = Buffer.concat([Buffer.from(type, "ascii"), data]);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(typed) >>> 0);
  return Buffer.concat([length, typed, crc]);
}

/**
 * A valid 9000x9000 grayscale PNG, all black: 81 MP of pixels that compress to
 * a file well under the avatar byte limit (a decompression bomb).
 */
function hugeCanvasPng(side = 9000): Buffer {
  const header = Buffer.alloc(13);
  header.writeUInt32BE(side, 0);
  header.writeUInt32BE(side, 4);
  header[8] = 8; // bit depth
  header[9] = 0; // grayscale
  const scanlines = Buffer.alloc((side + 1) * side); // filter byte 0 + zero pixels per row
  return Buffer.concat([
    Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
    pngChunk("IHDR", header),
    pngChunk("IDAT", deflateSync(scanlines, { level: 9 })),
    pngChunk("IEND", Buffer.alloc(0)),
  ]);
}

async function normalPng(): Promise<Buffer> {
  return sharp({ create: { width: 512, height: 384, channels: 4, background: { r: 20, g: 120, b: 220, alpha: 1 } } }).png().toBuffer();
}

function pngResponse(body: Buffer): Response {
  return new Response(new Uint8Array(body), { status: 200, headers: { "content-type": "image/png" } });
}

describe("avatar decode limits", () => {
  afterEach(() => {
    resetStorageForTests();
  });

  it("refuses a small file declaring a canvas over the pixel cap, storing nothing", async () => {
    const bomb = hugeCanvasPng();
    assert.ok(bomb.byteLength < MAX_PROFILE_AVATAR_BYTES, `test PNG is ${bomb.byteLength} bytes`);
    assert.ok(9000 * 9000 > PROFILE_AVATAR_MAX_PIXELS);
    const storage = createTestStorage();
    __setStorageForTests(storage.backend);

    await assert.rejects(storeUserAvatar(null, bomb), (err: Error) => err.message === PROFILE_AVATAR_BAD_FORMAT_MESSAGE);
    assert.deepEqual(storage.puts, []);
  });

  it("still stores a normal avatar as a 256x256 WebP", async () => {
    const storage = createTestStorage();
    __setStorageForTests(storage.backend);

    const avatarUrl = await storeUserAvatar(null, await normalPng());
    assert.match(avatarUrl, /^\/api\/avatars\/users\/[0-9a-f]{32}\.webp$/);
    assert.equal(storage.puts.length, 1);
  });

  it("a sign-in skips a provider avatar over the pixel cap instead of failing", async () => {
    const storage = createTestStorage();
    __setStorageForTests(storage.backend);

    const skipped = await materializeUserProviderAvatar({
      existingAvatarUrl: null,
      providerAvatarUrl: "https://example.test/huge.png",
      fetchImpl: async () => pngResponse(hugeCanvasPng()),
    });
    assert.equal(skipped, null);
    assert.deepEqual(storage.puts, []);

    const stored = await materializeUserProviderAvatar({
      existingAvatarUrl: null,
      providerAvatarUrl: "https://example.test/normal.png",
      fetchImpl: async () => pngResponse(await normalPng()),
    });
    assert.match(stored ?? "", /^\/api\/avatars\/users\/[0-9a-f]{32}\.webp$/);
  });

  it("treats sharp's pixel-limit and timeout errors as decode limits, and nothing else", () => {
    assert.equal(isAvatarDecodeLimitError(new Error("Input image exceeds pixel limit")), true);
    assert.equal(isAvatarDecodeLimitError(new Error("timeout: 42% complete")), true);
    assert.equal(isAvatarDecodeLimitError(new Error("Input buffer contains unsupported image format")), false);
    assert.equal(isAvatarDecodeLimitError("timeout: 1% complete"), false);
  });
});
