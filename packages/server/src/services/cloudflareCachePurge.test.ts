import assert from "node:assert/strict";
import { PutObjectCommand, S3Client } from "@aws-sdk/client-s3";
import sharp from "sharp";
import {
  IMMUTABLE_PUBLIC_ASSET_CACHE_CONTROL,
  __setPublicCdnPurgeFetchForTests,
  isPublicCdnPurgeConfigured,
  publicImmutableAssetCacheControl,
  purgePublicCdnAssetKeys,
  resetPublicCdnPurgeForTests,
  resolvePublicCdnPurgeConfig,
} from "./cloudflareCachePurge";
import {
  __setCdnStorageForTests,
  __setStorageForTests,
  createPublicContentStorageRouter,
  getCdnStorage,
  resetStorageForTests,
  type StorageBackend,
  type StoragePutOptions,
} from "./storageService";
import { deleteStoredUserAvatarIfUnused, storeUserAvatar } from "./avatarService";
import { renderIntegrationLogo } from "./integrationIconImage";
import { deleteStaleIntegrationLogo, storeIntegrationLogo } from "./oauthService";

const VALID_ZONE_ID = "0123456789abcdef0123456789abcdef";

function createTestStorage() {
  const puts: Array<{ key: string; contentType: string; options?: StoragePutOptions }> = [];
  const deletes: string[] = [];
  const backend: StorageBackend = {
    async put(key, _data, contentType, options) {
      puts.push({ key, contentType, options });
    },
    async get() {
      throw new Error("not implemented");
    },
    async delete(key) {
      deletes.push(key);
    },
  };
  return { backend, puts, deletes };
}

async function tinyPng(): Promise<Buffer> {
  return sharp({
    create: { width: 8, height: 8, channels: 4, background: { r: 20, g: 120, b: 220, alpha: 1 } },
  }).png().toBuffer();
}

describe("cloudflareCachePurge", () => {
  const savedEnv = {
    CF_CDN_ZONE_ID: process.env.CF_CDN_ZONE_ID,
    CF_CDN_PURGE_TOKEN: process.env.CF_CDN_PURGE_TOKEN,
    CDN_BASE_URL: process.env.CDN_BASE_URL,
  };

  afterEach(() => {
    resetPublicCdnPurgeForTests();
    resetStorageForTests();
    for (const [key, value] of Object.entries(savedEnv)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });

  it("fails closed when unset, blank, partial, invalid zone/token, or non-HTTPS CDN_BASE_URL", () => {
    assert.deepEqual(resolvePublicCdnPurgeConfig({}), { kind: "disabled" });
    assert.deepEqual(resolvePublicCdnPurgeConfig({ CF_CDN_ZONE_ID: "   ", CF_CDN_PURGE_TOKEN: "\t" }), { kind: "disabled" });
    assert.equal(isPublicCdnPurgeConfigured({}), false);
    assert.equal(publicImmutableAssetCacheControl({}), undefined);

    assert.deepEqual(resolvePublicCdnPurgeConfig({ CF_CDN_ZONE_ID: VALID_ZONE_ID }), {
      kind: "incomplete",
      missing: ["CF_CDN_PURGE_TOKEN"],
    });
    assert.equal(isPublicCdnPurgeConfigured({ CF_CDN_ZONE_ID: VALID_ZONE_ID, CDN_BASE_URL: "https://cdn.raft.test" }), false);
    assert.equal(publicImmutableAssetCacheControl({ CF_CDN_ZONE_ID: VALID_ZONE_ID, CDN_BASE_URL: "https://cdn.raft.test" }), undefined);

    assert.deepEqual(resolvePublicCdnPurgeConfig({ CF_CDN_PURGE_TOKEN: "secret-token" }), {
      kind: "incomplete",
      missing: ["CF_CDN_ZONE_ID"],
    });
    assert.equal(publicImmutableAssetCacheControl({ CF_CDN_PURGE_TOKEN: "secret-token", CDN_BASE_URL: "https://cdn.raft.test" }), undefined);

    assert.deepEqual(
      resolvePublicCdnPurgeConfig({ CF_CDN_ZONE_ID: "not-a-zone/../../bad", CF_CDN_PURGE_TOKEN: "secret-token" }),
      { kind: "invalid", reason: "invalid_zone_id" },
    );
    assert.deepEqual(
      resolvePublicCdnPurgeConfig({ CF_CDN_ZONE_ID: VALID_ZONE_ID, CF_CDN_PURGE_TOKEN: "Bearer has-space" }),
      { kind: "invalid", reason: "invalid_purge_token" },
    );
    assert.equal(
      publicImmutableAssetCacheControl({
        CF_CDN_ZONE_ID: VALID_ZONE_ID,
        CF_CDN_PURGE_TOKEN: "Bearer has-space",
        CDN_BASE_URL: "https://cdn.raft.test",
      }),
      undefined,
    );
    // Valid CF creds without HTTPS CDN_BASE_URL still fail closed for immutable Cache-Control.
    assert.equal(
      isPublicCdnPurgeConfigured({
        CF_CDN_ZONE_ID: VALID_ZONE_ID,
        CF_CDN_PURGE_TOKEN: "secret-token",
        CDN_BASE_URL: "http://cdn.raft.test",
      }),
      false,
    );
    assert.equal(
      publicImmutableAssetCacheControl({
        CF_CDN_ZONE_ID: VALID_ZONE_ID,
        CF_CDN_PURGE_TOKEN: "secret-token",
      }),
      undefined,
    );
  });

  it("enables immutable Cache-Control and batches purge requests up to 100 unique HTTPS URLs", async () => {
    const env = {
      CF_CDN_ZONE_ID: VALID_ZONE_ID,
      CF_CDN_PURGE_TOKEN: "cf-purge-secret",
      CDN_BASE_URL: "https://cdn.raft.test/",
    };
    assert.equal(isPublicCdnPurgeConfigured(env), true);
    assert.equal(
      publicImmutableAssetCacheControl(env),
      "public, max-age=31536000, s-maxage=86400, immutable",
    );
    assert.equal(publicImmutableAssetCacheControl(env), IMMUTABLE_PUBLIC_ASSET_CACHE_CONTROL);

    const requests: Array<{ url: string; auth: string | null; files: string[] }> = [];
    const fetchImpl = async (input: string | URL | Request, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body ?? "{}")) as { files: string[] };
      const headers = new Headers(init?.headers);
      requests.push({
        url: String(input),
        auth: headers.get("authorization"),
        files: body.files,
      });
      return new Response(JSON.stringify({ success: true }), { status: 200 });
    };

    const keys = [
      ...Array.from({ length: 105 }, (_, i) => `avatars/users/${String(i).padStart(32, "0")}.webp`),
      `avatars/users/${"0".repeat(32)}.webp`, // duplicate
      null,
      undefined,
    ];
    const result = await purgePublicCdnAssetKeys(keys, { env, fetchImpl });
    assert.deepEqual(result, { ok: true, purgedCount: 105 });
    assert.equal(requests.length, 2);
    assert.equal(requests[0]!.url, `https://api.cloudflare.com/client/v4/zones/${VALID_ZONE_ID}/purge_cache`);
    assert.equal(requests[0]!.auth, "Bearer cf-purge-secret");
    assert.equal(requests[0]!.files.length, 100);
    assert.equal(requests[1]!.files.length, 5);
    assert.equal(requests[0]!.files[0], `https://cdn.raft.test/avatars/users/${"0".repeat(32)}.webp`);
  });

  it("returns ok:false on Cloudflare HTTP error, API success:false, network error, or timeout without throwing", async () => {
    const env = {
      CF_CDN_ZONE_ID: VALID_ZONE_ID,
      CF_CDN_PURGE_TOKEN: "cf-purge-secret",
      CDN_BASE_URL: "https://cdn.raft.test",
    };
    const httpErr = await purgePublicCdnAssetKeys(["avatars/users/abc.webp"], {
      env,
      fetchImpl: async () => new Response("rate limited", { status: 429 }),
    });
    assert.deepEqual(httpErr, { ok: false, purgedCount: 0, reason: "http_error", status: 429 });

    const apiErr = await purgePublicCdnAssetKeys(["avatars/users/abc.webp"], {
      env,
      fetchImpl: async () => new Response(JSON.stringify({ success: false, errors: [{ code: 1000 }] }), { status: 200 }),
    });
    assert.deepEqual(apiErr, { ok: false, purgedCount: 0, reason: "api_error" });

    const netErr = await purgePublicCdnAssetKeys(["avatars/users/abc.webp"], {
      env,
      fetchImpl: async () => { throw new Error("socket hang up"); },
    });
    assert.deepEqual(netErr, { ok: false, purgedCount: 0, reason: "network_error" });

    const timeoutErr = await purgePublicCdnAssetKeys(["avatars/users/abc.webp"], {
      env,
      timeoutMs: 10,
      fetchImpl: async (_input, init) => new Promise((_resolve, reject) => {
        init?.signal?.addEventListener("abort", () => reject(new DOMException("aborted", "AbortError")));
      }),
    });
    assert.deepEqual(timeoutErr, { ok: false, purgedCount: 0, reason: "timeout" });
  });

  it("gates avatar and integration logo immutable Cache-Control on purge config and purges after R2 delete", async () => {
    const storage = createTestStorage();
    __setCdnStorageForTests(createPublicContentStorageRouter(storage.backend, null));
    __setStorageForTests(storage.backend);
    process.env.CDN_BASE_URL = "https://cdn.raft.test";
    delete process.env.CF_CDN_ZONE_ID;
    delete process.env.CF_CDN_PURGE_TOKEN;

    const png = await tinyPng();

    // Without purge configured: NO immutable Cache-Control is written.
    const avatarWithoutPurge = await storeUserAvatar(null, png);
    assert.equal(storage.puts.at(-1)?.options?.cacheControl, undefined);
    assert.ok(avatarWithoutPurge.startsWith("https://cdn.raft.test/avatars/users/"));

    await storeIntegrationLogo("11111111-1111-4111-8111-111111111111", await renderIntegrationLogo(png));
    assert.equal(storage.puts.at(-1)?.options?.cacheControl, undefined);

    // With purge configured: immutable Cache-Control is written and delete purges AFTER storage.delete.
    process.env.CF_CDN_ZONE_ID = VALID_ZONE_ID;
    process.env.CF_CDN_PURGE_TOKEN = "cf-purge-secret";

    const events: string[] = [];
    const tracked: StorageBackend = {
      async put(key, _data, contentType, options) {
        storage.puts.push({ key, contentType, options });
      },
      async get() {
        throw new Error("not implemented");
      },
      async delete(key) {
        events.push(`delete:${key}`);
        storage.deletes.push(key);
      },
    };
    __setCdnStorageForTests(createPublicContentStorageRouter(tracked, null));
    __setStorageForTests(tracked);

    const purgedFiles: string[] = [];
    __setPublicCdnPurgeFetchForTests(async (_input, init) => {
      const body = JSON.parse(String(init?.body ?? "{}")) as { files: string[] };
      for (const file of body.files) {
        events.push(`purge:${file}`);
        purgedFiles.push(file);
      }
      return new Response(JSON.stringify({ success: true }), { status: 200 });
    });

    const avatarWithPurge = await storeUserAvatar(null, png);
    assert.equal(storage.puts.at(-1)?.options?.cacheControl, IMMUTABLE_PUBLIC_ASSET_CACHE_CONTROL);

    const logoWithPurge = await storeIntegrationLogo("22222222-2222-4222-8222-222222222222", await renderIntegrationLogo(png));
    assert.equal(storage.puts.at(-1)?.options?.cacheControl, IMMUTABLE_PUBLIC_ASSET_CACHE_CONTROL);

    const deleted = await deleteStoredUserAvatarIfUnused(avatarWithPurge, async () => false);
    assert.equal(deleted, true);
    const avatarKey = storage.deletes.at(-1)!;
    assert.deepEqual(events.slice(0, 2), [
      `delete:${avatarKey}`,
      `purge:https://cdn.raft.test/${avatarKey}`,
    ]);

    deleteStaleIntegrationLogo(logoWithPurge.logoStorageKey);
    await new Promise((resolve) => setTimeout(resolve, 25));
    const logoDeleteIdx = events.indexOf(`delete:${logoWithPurge.logoStorageKey}`);
    const logoPurgeIdx = events.indexOf(`purge:https://cdn.raft.test/${logoWithPurge.logoStorageKey}`);
    assert.ok(logoDeleteIdx >= 0 && logoPurgeIdx > logoDeleteIdx);
    assert.ok(purgedFiles.includes(`https://cdn.raft.test/${logoWithPurge.logoStorageKey}`));

    // awaitPurge: false completes storage.delete before resolving without blocking on a slow purge.
    let releaseSlowPurge!: () => void;
    let slowPurgeStarted = false;
    __setPublicCdnPurgeFetchForTests(async () => {
      slowPurgeStarted = true;
      await new Promise<void>((resolve) => {
        releaseSlowPurge = resolve;
      });
      return new Response(JSON.stringify({ success: true }), { status: 200 });
    });
    const asyncDeleted = await deleteStoredUserAvatarIfUnused(avatarWithPurge, async () => false, { awaitPurge: false });
    assert.equal(asyncDeleted, true);
    assert.equal(slowPurgeStarted, true);
    releaseSlowPurge();
  });

  it("forwards CacheControl into S3 PutObjectCommand only when provided", async () => {
    const envKeys = [
      "S3_CDN_ENDPOINT",
      "S3_CDN_REGION",
      "S3_CDN_ACCESS_KEY_ID",
      "S3_CDN_SECRET_ACCESS_KEY",
      "S3_CDN_BUCKET",
    ] as const;
    const prev = new Map(envKeys.map((k) => [k, process.env[k]]));
    const originalSend = S3Client.prototype.send;
    const seen: Array<{ key: string | undefined; cacheControl: string | undefined }> = [];
    try {
      Object.assign(process.env, {
        S3_CDN_ENDPOINT: "https://cdn-r2.example.test",
        S3_CDN_REGION: "auto",
        S3_CDN_ACCESS_KEY_ID: "cdn-key",
        S3_CDN_SECRET_ACCESS_KEY: "cdn-secret",
        S3_CDN_BUCKET: "cdn-bucket",
      });
      resetStorageForTests();
      (S3Client.prototype as unknown as { send: typeof originalSend }).send = (async (command: unknown) => {
        if (command instanceof PutObjectCommand) {
          seen.push({ key: command.input.Key, cacheControl: command.input.CacheControl });
        }
        return {};
      }) as typeof originalSend;

      const cdn = getCdnStorage();
      assert.ok(cdn);
      await cdn.put("avatars/users/aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa.webp", Buffer.from("img"), "image/webp", {
        cacheControl: IMMUTABLE_PUBLIC_ASSET_CACHE_CONTROL,
      });
      await cdn.put("thumbs/server-1/att-1.webp", Buffer.from("thumb"), "image/webp");

      assert.deepEqual(seen, [
        {
          key: "avatars/users/aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa.webp",
          cacheControl: IMMUTABLE_PUBLIC_ASSET_CACHE_CONTROL,
        },
        {
          key: "thumbs/server-1/att-1.webp",
          cacheControl: undefined,
        },
      ]);
    } finally {
      (S3Client.prototype as unknown as { send: typeof originalSend }).send = originalSend;
      for (const [k, v] of prev) {
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
      }
      resetStorageForTests();
    }
  });
});
