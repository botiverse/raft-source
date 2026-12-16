import { dbTestEveryCase as test } from "../test/integration/dbTest";
import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { Readable } from "node:stream";
import { eq } from "drizzle-orm";
import { getDb } from "../db/index";
import {
  attachmentObjects,
  attachmentTransferArtifacts,
  attachmentTransferIntents,
  attachments,
  featureFlags,
  users,
} from "../db/schema";
import type { StorageBackend } from "./storageService";
import { createChannel } from "./channelService";
import { createServer } from "./serverService";
import {
  ATTACHMENT_INLINE_PREVIEW_MAX_SOURCE_BYTES,
  uploadAttachmentBuffers,
  uploadAttachmentSources,
  type AttachmentUploadSource,
} from "./attachmentUploadWriterService";
import {
  canGenerateImagePreview,
  generateSvgRasterPreview,
  generateThumbnail,
  isSvgAttachmentMimeType,
  normalizeUploadedMimeType,
} from "../routes/attachments";
import { useHostSafeHeicMemoryLimit } from "../test/nativeImageDecodeFixture";
import { nativeImageDecodeConfigFromEnv, setNativeImageDecodeConfigForTests } from "./attachmentImageDecode/nativeThumbnail";
import {
  ATTACHMENT_STORAGE_KEY_PREFIX,
  PUBLIC_CONTENT_V2_KEY_PREFIX,
  __setPublicContentStorageForTests,
  __setStorageForTests,
  resetStorageForTests,
} from "./storageService";


class InspectingStorage implements StorageBackend {
  readonly puts: string[] = [];

  async put(key: string): Promise<void> {
    this.puts.push(key);
    const intents = await getDb().select().from(attachmentTransferIntents);
    const artifacts = await getDb().select().from(attachmentTransferArtifacts);
    assert.equal(intents.length, 2, "every file intent must commit before the first external PUT");
    assert.equal(artifacts.length, 2, "every possible key must commit before the first external PUT");
    assert.equal(artifacts.every((artifact) => artifact.state === "planned"), true);
    assert.equal(artifacts.some((artifact) => artifact.storageKey === key), true);
  }

  async get(): Promise<Readable> { return Readable.from([]); }
  async delete(): Promise<void> {}
}

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((resolvePromise) => {
    resolve = resolvePromise;
  });
  return { promise, resolve };
}

async function fixture() {
  const [owner] = await getDb().insert(users).values({
    email: `transfer-writer-${randomUUID()}@slock.test`,
    name: `transfer-writer-${randomUUID().slice(0, 8)}`,
    passwordHash: "hash",
    emailVerified: true,
  }).returning();
  const server = await createServer("Transfer writer", `transfer-writer-${randomUUID()}`, owner.id);
  const channel = await createChannel(server.id, `transfer-writer-${randomUUID()}`);
  return { owner, server, channel };
}

test("the common web and agent writer commits every transfer plan before its first PUT", async () => {
  const { owner, server, channel } = await fixture();
  const storage = new InspectingStorage();

  const rows = await uploadAttachmentBuffers({
    serverId: server.id,
    channelId: channel.id,
    uploaderId: owner.id,
    uploaderType: "user",
    files: [
      { buffer: Buffer.from("one"), filename: "one.txt", mimeType: "text/plain" },
      { buffer: Buffer.from("two"), filename: "two.txt", mimeType: "text/plain" },
    ],
    storage,
    cdnStorage: null,
    preview: {
      canGenerate: () => false,
      generateThumbnail: async () => Buffer.alloc(0),
      isSvg: () => false,
      generateSvgRasterPreview: async () => Buffer.alloc(0),
    },
    now: new Date("2026-08-12T00:00:00.000Z"),
  });

  assert.equal(rows.length, 2);
  assert.equal(storage.puts.length, 2);
  assert.equal(
    storage.puts.every((key) => key.startsWith(`${ATTACHMENT_STORAGE_KEY_PREFIX}${server.id}/server/`)),
    true,
  );
  assert.deepEqual(rows.map((row) => row.storageKey).sort(), storage.puts.slice().sort());
  assert.equal((await getDb().select().from(attachments)).length, 2);
  assert.equal(
    (await getDb().select().from(attachmentTransferIntents)).every((intent) => intent.state === "completed"),
    true,
  );
  assert.equal(
    (await getDb().select().from(attachmentTransferArtifacts)).every((artifact) => artifact.state === "adopted"),
    true,
  );
});

test("an agent's buffer upload stores the sha256 of the bytes it wrote (#wg-agent-migration:#32)", async () => {
  const { server, channel } = await fixture();
  const written = new Map<string, Buffer>();
  const storage: StorageBackend = {
    put: async (key, data) => { written.set(key, data); },
    get: async () => Readable.from([]),
    delete: async () => undefined,
  };
  const bytes = Buffer.from("screenshot bytes \u0000\u00ff", "utf8");

  const [row] = await uploadAttachmentBuffers({
    serverId: server.id,
    channelId: channel.id,
    uploaderId: randomUUID(),
    uploaderType: "agent",
    files: [{ buffer: bytes, filename: "shot.bin", mimeType: "application/octet-stream" }],
    storage,
    cdnStorage: null,
    preview: {
      canGenerate: () => false,
      generateThumbnail: async () => Buffer.alloc(0),
      isSvg: () => false,
      generateSvgRasterPreview: async () => Buffer.alloc(0),
    },
    now: new Date("2026-08-12T00:00:00.000Z"),
  });

  const [object] = await getDb().select().from(attachmentObjects).where(eq(attachmentObjects.storageKey, row.storageKey));
  assert.equal(object.uploaderType, "agent");
  assert.equal(object.contentHash, createHash("sha256").update(written.get(row.storageKey)!).digest("hex"));
  assert.equal(object.contentHash, createHash("sha256").update(bytes).digest("hex"));
});

test("one failed PUT waits for every concurrent write to settle before cleanup becomes eligible", async () => {
  const { owner, server, channel } = await fixture();
  const secondEntered = deferred();
  const releaseSecond = deferred();
  let calls = 0;
  const storage: StorageBackend = {
    put: async () => {
      calls += 1;
      if (calls === 1) throw new Error("injected first PUT failure");
      secondEntered.resolve();
      await releaseSecond.promise;
    },
    get: async () => Readable.from([]),
    delete: async () => undefined,
  };

  const outcome = uploadAttachmentBuffers({
    serverId: server.id,
    channelId: channel.id,
    uploaderId: owner.id,
    uploaderType: "user",
    files: [
      { buffer: Buffer.from("one"), filename: "one.txt", mimeType: "text/plain" },
      { buffer: Buffer.from("two"), filename: "two.txt", mimeType: "text/plain" },
    ],
    storage,
    cdnStorage: null,
    preview: {
      canGenerate: () => false,
      generateThumbnail: async () => Buffer.alloc(0),
      isSvg: () => false,
      generateSvgRasterPreview: async () => Buffer.alloc(0),
    },
    now: new Date("2026-08-12T00:00:00.000Z"),
  }).then(
    () => ({ status: "fulfilled" as const }),
    (error: unknown) => ({ status: "rejected" as const, error }),
  );

  await secondEntered.promise;
  const early = await Promise.race([
    outcome,
    new Promise<{ status: "pending" }>((resolve) => setTimeout(() => resolve({ status: "pending" }), 20)),
  ]);
  assert.equal(early.status, "pending");
  assert.equal(
    (await getDb().select().from(attachmentTransferIntents)).every((intent) => intent.state === "planned"),
    true,
  );

  releaseSecond.resolve();
  const completed = await outcome;
  assert.equal(completed.status, "rejected");
  if (completed.status === "rejected") assert.match(String(completed.error), /injected first PUT failure/);
  assert.equal(
    (await getDb().select().from(attachmentTransferIntents)).every((intent) => intent.state === "failed"),
    true,
  );
  assert.equal((await getDb().select().from(attachments)).length, 0);
});

function recordingPreviewStorage(): StorageBackend & { puts: string[] } {
  const puts: string[] = [];
  return {
    puts,
    put: async (key: string) => { puts.push(key); },
    get: async () => Readable.from([]),
    delete: async () => undefined,
  };
}

const svgPreviewWriter = {
  canGenerate: () => true,
  generateThumbnail: async () => Buffer.from("thumbnail"),
  isSvg: (mimeType: string) => mimeType === "image/svg+xml",
  generateSvgRasterPreview: async () => Buffer.from("raster"),
};

async function uploadSvg(
  input: Awaited<ReturnType<typeof fixture>>,
  cdnStorage: StorageBackend,
) {
  const [row] = await uploadAttachmentBuffers({
    serverId: input.server.id,
    channelId: input.channel.id,
    uploaderId: input.owner.id,
    uploaderType: "user",
    files: [{ buffer: Buffer.from("<svg/>"), filename: "logo.svg", mimeType: "image/svg+xml" }],
    storage: recordingPreviewStorage(),
    cdnStorage,
    preview: svgPreviewWriter,
    now: new Date("2026-08-12T00:00:00.000Z"),
  });
  return row;
}

test("fresh SVG thumbnails and raster previews use content/v2 keys when public-content storage is configured", async () => {
  const input = await fixture();
  const previousBase = process.env.CDN_BASE_URL;
  try {
    process.env.CDN_BASE_URL = "https://cdn.example.test";
    __setPublicContentStorageForTests(recordingPreviewStorage());
    const cdnStorage = recordingPreviewStorage();

    const row = await uploadSvg(input, cdnStorage);

    const thumbnailKey = `${PUBLIC_CONTENT_V2_KEY_PREFIX}thumbs/${input.server.id}/${row.id}.webp`;
    assert.equal(row.thumbnailKey, thumbnailKey);
    assert.deepEqual(cdnStorage.puts, [
      `${PUBLIC_CONTENT_V2_KEY_PREFIX}previews/${input.server.id}/${row.id}.webp`,
      thumbnailKey,
    ]);
  } finally {
    resetStorageForTests();
    if (previousBase === undefined) delete process.env.CDN_BASE_URL;
    else process.env.CDN_BASE_URL = previousBase;
  }
});

test("previews are decoded under the uploader's fair-scheduler key", async () => {
  const input = await fixture();
  const contexts: Array<{ attachmentId: string; key: string }> = [];
  const [row] = await uploadAttachmentBuffers({
    serverId: input.server.id,
    channelId: input.channel.id,
    uploaderId: input.owner.id,
    uploaderType: "user",
    files: [{ buffer: Buffer.from("<svg/>"), filename: "logo.svg", mimeType: "image/svg+xml" }],
    storage: recordingPreviewStorage(),
    cdnStorage: recordingPreviewStorage(),
    preview: {
      ...svgPreviewWriter,
      generateThumbnail: async (_buffer, _mimeType, context) => {
        contexts.push(context);
        return Buffer.from("thumbnail");
      },
      generateSvgRasterPreview: async (_buffer, context) => {
        contexts.push(context);
        return Buffer.from("raster");
      },
    },
    now: new Date("2026-08-12T00:00:00.000Z"),
  });
  const expected = { attachmentId: row.id, key: `user:${input.owner.id}` };
  assert.deepEqual(contexts, [expected, expected]);
});

test("fresh thumbnails stay on legacy keys when the public-content domain is missing", async () => {
  const input = await fixture();
  const previousCdnBase = process.env.CDN_BASE_URL;
  const previousBase = process.env.PUBLIC_CONTENT_BASE_URL;
  try {
    __setPublicContentStorageForTests(recordingPreviewStorage());
    delete process.env.CDN_BASE_URL;
    delete process.env.PUBLIC_CONTENT_BASE_URL;
    const missingDomainStorage = recordingPreviewStorage();
    const missingDomain = await uploadSvg(input, missingDomainStorage);
    assert.equal(
      missingDomain.thumbnailKey,
      `thumbs/${input.server.id}/${missingDomain.id}.webp`,
      "no content/v2 key may be persisted without a public domain to serve it",
    );
    assert.deepEqual(missingDomainStorage.puts, [
      `previews/${input.server.id}/${missingDomain.id}.webp`,
      `thumbs/${input.server.id}/${missingDomain.id}.webp`,
    ]);
  } finally {
    resetStorageForTests();
    if (previousCdnBase === undefined) delete process.env.CDN_BASE_URL;
    else process.env.CDN_BASE_URL = previousCdnBase;
    if (previousBase === undefined) delete process.env.PUBLIC_CONTENT_BASE_URL;
    else process.env.PUBLIC_CONTENT_BASE_URL = previousBase;
  }
});

test("without the dedicated attachment bucket the writer keeps legacy keys instead of failing", async () => {
  const { owner, server, channel } = await fixture();
  const storage = new InspectingStorage();
  __setStorageForTests(storage, { dedicatedAttachmentKeys: false });
  try {
    const rows = await uploadAttachmentBuffers({
      serverId: server.id,
      channelId: channel.id,
      uploaderId: owner.id,
      uploaderType: "user",
      files: [
        { buffer: Buffer.from("one"), filename: "one.txt", mimeType: "text/plain" },
        { buffer: Buffer.from("two"), filename: "two.txt", mimeType: "text/plain" },
      ],
      storage,
      cdnStorage: null,
      preview: {
        canGenerate: () => false,
        generateThumbnail: async () => Buffer.alloc(0),
        isSvg: () => false,
        generateSvgRasterPreview: async () => Buffer.alloc(0),
      },
      now: new Date("2026-08-12T00:00:00.000Z"),
    });
    assert.equal(storage.puts.length, 2);
    assert.deepEqual(
      storage.puts.slice().sort(),
      rows.map((row) => `${server.id}/${row.id}.txt`).sort(),
    );
  } finally {
    resetStorageForTests();
  }
});

test("an image's preview is written while its original is still uploading, not after it (#triage:#545)", async () => {
  const input = await fixture();
  const releaseOriginal = deferred();
  const previewWritten = deferred();
  const original: StorageBackend = {
    put: async () => { await releaseOriginal.promise; },
    get: async () => Readable.from([]),
    delete: async () => undefined,
  };
  const cdnStorage: StorageBackend = {
    put: async () => { previewWritten.resolve(); },
    get: async () => Readable.from([]),
    delete: async () => undefined,
  };

  const upload = uploadAttachmentBuffers({
    serverId: input.server.id,
    channelId: input.channel.id,
    uploaderId: input.owner.id,
    uploaderType: "user",
    files: [{ buffer: Buffer.from("png"), filename: "shot.png", mimeType: "image/png" }],
    storage: original,
    cdnStorage,
    preview: { ...svgPreviewWriter, isSvg: () => false },
    now: new Date("2026-08-12T00:00:00.000Z"),
  });

  // Back to back, the preview would wait for this PUT and the test would hang.
  await previewWritten.promise;
  releaseOriginal.resolve();
  const [row] = await upload;
  assert.equal(typeof row.thumbnailKey, "string");
});

test("a failed original waits for its in-flight preview before the transfer is failed (no preview lands after cleanup)", async () => {
  const input = await fixture();
  const previewEntered = deferred();
  const releasePreview = deferred();
  const original: StorageBackend = {
    put: async () => { throw new Error("injected original PUT failure"); },
    get: async () => Readable.from([]),
    delete: async () => undefined,
  };
  const cdnStorage: StorageBackend = {
    put: async () => { previewEntered.resolve(); await releasePreview.promise; },
    get: async () => Readable.from([]),
    delete: async () => undefined,
  };

  const outcome = uploadAttachmentBuffers({
    serverId: input.server.id,
    channelId: input.channel.id,
    uploaderId: input.owner.id,
    uploaderType: "user",
    files: [{ buffer: Buffer.from("png"), filename: "shot.png", mimeType: "image/png" }],
    storage: original,
    cdnStorage,
    preview: { ...svgPreviewWriter, isSvg: () => false },
    now: new Date("2026-08-12T00:00:00.000Z"),
  }).then(() => ({ status: "fulfilled" as const }), (error: unknown) => ({ status: "rejected" as const, error }));

  await previewEntered.promise;
  await new Promise((resolve) => setTimeout(resolve, 50));
  assert.equal(
    (await getDb().select().from(attachmentTransferIntents)).every((intent) => intent.state !== "failed"),
    true,
    "the transfer must not be failed (and so sweepable) while the preview PUT is in flight",
  );

  releasePreview.resolve();
  const completed = await outcome;
  assert.equal(completed.status, "rejected");
  assert.equal(
    (await getDb().select().from(attachmentTransferIntents)).every((intent) => intent.state === "failed"),
    true,
  );
});

test("a multipart HEIC gets its thumbnail from the native decoder; a broken one, or no decoder, still uploads without (#raft-architecture:#72)", async () => {
  const input = await fixture();
  const heic = readFileSync(new URL("../routes/fixtures/preview-sample.heic", import.meta.url));
  const upload = async (buffer: Buffer) => {
    const puts = new Map<string, Buffer>();
    const cdnStorage: StorageBackend = {
      put: async (key: string, bytes: Buffer) => { puts.set(key, bytes); },
      get: async () => Readable.from([]),
      delete: async () => undefined,
    };
    const filename = "photo.heic";
    const [row] = await uploadAttachmentBuffers({
      serverId: input.server.id,
      channelId: input.channel.id,
      uploaderId: input.owner.id,
      uploaderType: "user",
      files: [{ buffer, filename, mimeType: normalizeUploadedMimeType(filename, "image/heic", buffer) }],
      storage: recordingPreviewStorage(),
      cdnStorage,
      // What the multipart routes pass.
      preview: {
        canGenerate: canGenerateImagePreview,
        generateThumbnail,
        isSvg: isSvgAttachmentMimeType,
        generateSvgRasterPreview,
      },
      now: new Date("2026-08-12T00:00:00.000Z"),
    });
    return { row: row!, puts };
  };

  const restore = useHostSafeHeicMemoryLimit();
  try {
    const good = await upload(heic);
    assert.ok(good.row.thumbnailKey);
    assert.equal(good.puts.get(good.row.thumbnailKey)?.subarray(8, 12).toString("ascii"), "WEBP");

    const broken = await upload(heic.subarray(0, Math.floor(heic.length / 2)));
    assert.equal(broken.row.thumbnailKey, null);
    assert.equal(broken.puts.size, 0);
  } finally {
    restore();
  }

  setNativeImageDecodeConfigForTests({
    ...nativeImageDecodeConfigFromEnv(),
    binaries: { ...nativeImageDecodeConfigFromEnv().binaries, prlimit: "/nonexistent/prlimit" },
  });
  try {
    const without = await upload(heic);
    assert.equal(without.row.thumbnailKey, null);
  } finally {
    setNativeImageDecodeConfigForTests(null);
  }
});

test("a streamed source is written with putStream at its counted size; only an image under the inline-preview cap is read whole (#triage:#843)", async () => {
  const input = await fixture();
  const streamed: Array<{ key: string; bytes: Buffer; contentLength: number }> = [];
  const storage: StorageBackend = {
    put: async () => { throw new Error("a streamed source must not be written as one buffer"); },
    putStream: async (key, data, _contentType, contentLength) => {
      const chunks: Buffer[] = [];
      for await (const chunk of data) chunks.push(chunk as Buffer);
      streamed.push({ key, bytes: Buffer.concat(chunks), contentLength });
    },
    get: async () => Readable.from([]),
    delete: async () => undefined,
  };
  const cdnStorage = recordingPreviewStorage();
  const reads: string[] = [];
  const thumbnailInputs: string[] = [];
  const source = (filename: string, bytes: Buffer, sizeBytes = bytes.length): AttachmentUploadSource => ({
    filename,
    mimeType: "image/png",
    sizeBytes,
    contentHash: createHash("sha256").update(bytes).digest("hex"),
    openStream: async () => Readable.from([bytes]),
    readBytes: async () => { reads.push(filename); return bytes; },
  });
  // The big one claims a size over the cap; its bytes stay small so the test does not allocate them.
  const rows = await uploadAttachmentSources({
    serverId: input.server.id,
    channelId: input.channel.id,
    uploaderId: input.owner.id,
    uploaderType: "user",
    files: [
      source("small.png", Buffer.from("small png")),
      source("huge.png", Buffer.from("huge png"), ATTACHMENT_INLINE_PREVIEW_MAX_SOURCE_BYTES + 1),
    ],
    storage,
    cdnStorage,
    preview: {
      ...svgPreviewWriter,
      isSvg: () => false,
      generateThumbnail: async (buffer) => { thumbnailInputs.push(buffer.toString()); return Buffer.from("thumbnail"); },
    },
    now: new Date("2026-08-12T00:00:00.000Z"),
  });

  assert.deepEqual(reads, ["small.png"], "only the image under the cap is read whole, for its preview");
  assert.deepEqual(thumbnailInputs, ["small png"]);
  assert.equal(typeof rows[0]!.thumbnailKey, "string");
  assert.equal(rows[1]!.thumbnailKey, null, "over the cap, stored without an inline preview");
  assert.equal(cdnStorage.puts.length, 1);
  assert.deepEqual(streamed.map((write) => [write.key, write.contentLength]).sort(), [
    [rows[0]!.storageKey, Buffer.from("small png").length],
    [rows[1]!.storageKey, ATTACHMENT_INLINE_PREVIEW_MAX_SOURCE_BYTES + 1],
  ].sort());
  const objects = await getDb().select().from(attachmentObjects).where(eq(attachmentObjects.storageKey, rows[0]!.storageKey));
  assert.equal(objects[0]!.contentHash, createHash("sha256").update("small png").digest("hex"));
  const huge = await getDb().select().from(attachmentObjects).where(eq(attachmentObjects.storageKey, rows[1]!.storageKey));
  assert.equal(huge[0]!.sizeBytes, ATTACHMENT_INLINE_PREVIEW_MAX_SOURCE_BYTES + 1);
});

test("a streamed original the store failed is sent again from a fresh stream; a refusal is not (#triage:#843)", async () => {
  const input = await fixture();
  const failWith = (status: number) => Object.assign(new Error(`injected ${status}`), { $metadata: { httpStatusCode: status } });
  const upload = (storage: StorageBackend) => uploadAttachmentSources({
    serverId: input.server.id,
    channelId: input.channel.id,
    uploaderId: input.owner.id,
    uploaderType: "agent",
    files: [{
      filename: "notes.txt",
      mimeType: "text/plain",
      sizeBytes: 5,
      contentHash: createHash("sha256").update("notes").digest("hex"),
      openStream: async () => Readable.from([Buffer.from("notes")]),
      readBytes: async () => Buffer.from("notes"),
    }],
    storage,
    cdnStorage: null,
    preview: {
      canGenerate: () => false,
      generateThumbnail: async () => Buffer.alloc(0),
      isSvg: () => false,
      generateSvgRasterPreview: async () => Buffer.alloc(0),
    },
    now: new Date("2026-08-12T00:00:00.000Z"),
  });
  const storageFailing = (status: number, failures: number) => {
    const bodies: string[] = [];
    const storage: StorageBackend = {
      put: async () => { throw new Error("not a buffer write"); },
      putStream: async (_key, data) => {
        let text = "";
        for await (const chunk of data) text += (chunk as Buffer).toString();
        bodies.push(text);
        if (bodies.length <= failures) throw failWith(status);
      },
      get: async () => Readable.from([]),
      delete: async () => undefined,
    };
    return { storage, bodies };
  };

  const flaky = storageFailing(503, 1);
  const [row] = await upload(flaky.storage);
  assert.equal(typeof row.id, "string");
  assert.deepEqual(flaky.bodies, ["notes", "notes"], "the retry reads the whole file again");

  const refusing = storageFailing(403, 1);
  await assert.rejects(upload(refusing.storage), /injected 403/);
  assert.equal(refusing.bodies.length, 1);

  const down = storageFailing(500, 10);
  await assert.rejects(upload(down.storage), /injected 500/);
  assert.equal(down.bodies.length, 3);
});
