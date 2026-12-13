import { AsyncLocalStorage } from "node:async_hooks";
import { createHmac } from "node:crypto";
import {
  MEDIA_SIGNED_URL_KEY_LABEL,
  MEDIA_SIGNED_URL_KID_LABEL,
  MEDIA_SIGNED_URL_MAX_EXP_SECONDS,
  MEDIA_SIGNED_URL_MAX_URL_LENGTH,
  MEDIA_SIGNED_URL_SECRET_MIN_BYTES,
  SIGNED_THUMBNAILS_CAPABILITY,
  buildCanonicalMediaObjectPath,
  buildMediaCanonicalSigningInput,
  computeMediaSignedUrlExpiry,
  hasMediaCapability,
  isSafeInlineMediaContentType,
  normalizeMediaContentType,
  sanitizeMediaFilename,
  type MediaBucketTag,
  type MediaContentDispositionMode,
} from "@botiverse/raft-shared/src/mediaSignedUrl";
import {
  isPrivateAttachmentThumbnailKey,
  resolvePublicAssetUrl,
} from "./storageService";
import { buildSvgRasterTransferKey } from "./attachmentTransferIntentService";

interface MediaRequestCapabilities {
  readonly signedThumbnailsSupported: boolean;
}

const mediaCapabilitiesStore = new AsyncLocalStorage<MediaRequestCapabilities>();

/**
 * Bind `X-Raft-Media-Capabilities` for the lifetime of an HTTP request so deep
 * message/channel attachment projections know whether to emit signed thumbnail
 * URLs or `null` (cleanly falling back old mobile builds to original image refresh).
 */
export function runWithMediaCapabilities<T>(
  headerValue: string | readonly string[] | null | undefined,
  fn: () => T,
): T {
  const signedThumbnailsSupported = hasMediaCapability(headerValue, SIGNED_THUMBNAILS_CAPABILITY);
  return mediaCapabilitiesStore.run({ signedThumbnailsSupported }, fn);
}

export function requestSupportsSignedThumbnails(): boolean {
  return mediaCapabilitiesStore.getStore()?.signedThumbnailsSupported === true;
}

interface DerivedSyncSigningKey {
  readonly secret: string;
  readonly kid: string;
  readonly rawKey: Buffer;
}

let cachedSyncKey: DerivedSyncSigningKey | null = null;

function deriveSyncSigningKey(secret: string): DerivedSyncSigningKey | null {
  const trimmed = secret.trim();
  // Worker splits MEDIA_SIGNING_KEYS on commas; reject commas here so a misconfigured
  // multi-key paste fails closed instead of minting unverifiable URLs.
  if (trimmed.includes(",")) return null;
  const secretBytes = Buffer.from(trimmed, "utf8");
  if (secretBytes.byteLength < MEDIA_SIGNED_URL_SECRET_MIN_BYTES) return null;
  if (cachedSyncKey && cachedSyncKey.secret === trimmed) return cachedSyncKey;

  const rawKey = createHmac("sha256", secretBytes).update(MEDIA_SIGNED_URL_KEY_LABEL).digest();
  const kidBytes = createHmac("sha256", secretBytes).update(MEDIA_SIGNED_URL_KID_LABEL).digest().subarray(0, 9);
  const kid = kidBytes.toString("base64url");
  cachedSyncKey = { secret: trimmed, kid, rawKey };
  return cachedSyncKey;
}

export function __resetMediaSignedUrlServiceForTests(): void {
  cachedSyncKey = null;
}

function resolveMediaCdnOrigin(env: NodeJS.ProcessEnv = process.env): string | null {
  const raw = env.MEDIA_CDN_BASE_URL?.trim();
  if (!raw) return null;
  try {
    const parsed = new URL(raw);
    if (
      parsed.protocol !== "https:"
      || (parsed.pathname !== "/" && parsed.pathname !== "")
      || parsed.search !== ""
      || parsed.hash !== ""
      || parsed.username !== ""
      || parsed.password !== ""
    ) {
      return null;
    }
    return parsed.origin;
  } catch {
    return null;
  }
}

interface ResolvedMediaSigningConfig {
  readonly origin: string;
  readonly key: DerivedSyncSigningKey;
}

function resolveMediaSigningConfig(env: NodeJS.ProcessEnv = process.env): ResolvedMediaSigningConfig | null {
  const origin = resolveMediaCdnOrigin(env);
  if (!origin) return null;
  const rawSecret = env.MEDIA_SIGNING_KEY;
  if (!rawSecret) return null;
  const key = deriveSyncSigningKey(rawSecret);
  if (!key) return null;
  return { origin, key };
}

/** True when `MEDIA_CDN_BASE_URL` (https origin) and `MEDIA_SIGNING_KEY` (>=32B) are configured. */
export function isMediaCdnSigningConfigured(env: NodeJS.ProcessEnv = process.env): boolean {
  return resolveMediaSigningConfig(env) !== null;
}

function hasDedicatedDirectUploadBucketConfig(env: NodeJS.ProcessEnv = process.env): boolean {
  return Boolean(
    env.S3_DIRECT_UPLOAD_ENDPOINT?.trim()
    && env.S3_DIRECT_UPLOAD_ACCESS_KEY_ID?.trim()
    && env.S3_DIRECT_UPLOAD_SECRET_ACCESS_KEY?.trim()
    && env.S3_DIRECT_UPLOAD_BUCKET?.trim(),
  );
}

/**
 * Phase 2a write gate: write new thumbnails and SVG raster previews into the
 * private direct-upload attachment bucket (`attachments/v2/thumbs/...` and
 * `attachments/v2/previews/...`) once media signing and the dedicated S3/R2
 * direct-upload bucket are both explicitly configured (never on local disk).
 */
export function shouldWritePrivateAttachmentThumbnails(env: NodeJS.ProcessEnv = process.env): boolean {
  return isMediaCdnSigningConfigured(env) && hasDedicatedDirectUploadBucketConfig(env);
}

/** True when `url` is a signed `raft-media` URL (used to scrub expiring signed thumbnails from shared Socket.IO broadcasts). */
export function isSignedMediaCdnUrl(url: string | null | undefined, env: NodeJS.ProcessEnv = process.env): boolean {
  if (!url) return false;
  const origin = resolveMediaCdnOrigin(env);
  if (!origin) return false;
  return url.startsWith(`${origin}/v1/a/`);
}

/**
 * Phase 2a legacy-thumbnail cutover gate: enabled ONLY after backfill has
 * copied existing public `thumbs/` & `previews/` into `R2_PRIVATE_THUMBS_BUCKET`.
 */
export function shouldSignLegacyAttachmentThumbnails(env: NodeJS.ProcessEnv = process.env): boolean {
  return isMediaCdnSigningConfigured(env) && env.MEDIA_CDN_SIGN_LEGACY_THUMBS === "1";
}

/**
 * Phase 2b gate: switches original attachment reads onto `raft-media` signed
 * URLs (stays off during Phase 2a until 14-day quarantine + two-pass Purge land).
 */
export function isMediaCdnOriginalAttachmentsEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return isMediaCdnSigningConfigured(env) && env.MEDIA_CDN_ORIGINAL_ATTACHMENTS_ENABLED === "1";
}

export function classifyAttachmentBucketTag(storageKey: string): MediaBucketTag | null {
  if (buildCanonicalMediaObjectPath("d", storageKey)) return "d";
  if (buildCanonicalMediaObjectPath("l", storageKey)) return "l";
  if (buildCanonicalMediaObjectPath("t", storageKey)) return "t";
  return null;
}

function signMediaUrlSync(
  config: ResolvedMediaSigningConfig,
  params: {
    readonly bucketTag: MediaBucketTag;
    readonly storageKey: string;
    readonly exp: number;
    readonly cd: MediaContentDispositionMode;
    readonly ct: string;
    readonly fn: string;
  },
): string | null {
  const canonicalPath = buildCanonicalMediaObjectPath(params.bucketTag, params.storageKey);
  if (!canonicalPath) return null;
  if (!Number.isSafeInteger(params.exp) || params.exp <= 0 || params.exp > MEDIA_SIGNED_URL_MAX_EXP_SECONDS) {
    return null;
  }
  const bareMime = params.ct.split(";")[0]?.trim() ?? "";
  const ct = normalizeMediaContentType(bareMime) ?? "application/octet-stream";
  // Defense-in-depth: never sign active web MIME types with inline disposition.
  const cd: MediaContentDispositionMode = params.cd === "i" && !isSafeInlineMediaContentType(ct) ? "a" : params.cd;
  const fn = sanitizeMediaFilename(params.fn);

  const signingInput = buildMediaCanonicalSigningInput({
    origin: config.origin,
    pathname: canonicalPath.pathname,
    kid: config.key.kid,
    exp: params.exp,
    cd,
    ct,
    fn,
  });
  const sig = createHmac("sha256", config.key.rawKey).update(signingInput).digest("base64url");

  const url = new URL(`${config.origin}${canonicalPath.pathname}`);
  url.searchParams.set("kid", config.key.kid);
  url.searchParams.set("exp", String(params.exp));
  url.searchParams.set("cd", cd);
  url.searchParams.set("ct", ct);
  url.searchParams.set("fn", fn);
  url.searchParams.set("sig", sig);
  const finalUrl = url.toString();
  if (finalUrl.length > MEDIA_SIGNED_URL_MAX_URL_LENGTH) return null;
  return finalUrl;
}

export interface SignedAttachmentReadUrl {
  readonly url: string;
  readonly expiresAt: string;
}

/**
 * Sign an original attachment read URL through `raft-media` when Phase 2b
 * (`MEDIA_CDN_ORIGINAL_ATTACHMENTS_ENABLED=1`) is enabled. Returns `null` when
 * disabled or when the storage key is not eligible (callers fall back to R2 presigned URL).
 */
export function resolveAttachmentReadSignedUrl(input: {
  readonly storageKey: string;
  readonly filename: string;
  readonly mimeType: string | null | undefined;
  readonly disposition: "inline" | "attachment";
  readonly nowMs?: number;
  readonly env?: NodeJS.ProcessEnv;
}): SignedAttachmentReadUrl | null {
  const env = input.env ?? process.env;
  if (!isMediaCdnOriginalAttachmentsEnabled(env)) return null;
  const config = resolveMediaSigningConfig(env);
  if (!config) return null;

  const bucketTag = classifyAttachmentBucketTag(input.storageKey);
  if (bucketTag !== "d" && bucketTag !== "l") return null;

  const exp = computeMediaSignedUrlExpiry(input.nowMs);
  const url = signMediaUrlSync(config, {
    bucketTag,
    storageKey: input.storageKey,
    exp,
    cd: input.disposition === "inline" ? "i" : "a",
    ct: input.mimeType ?? "application/octet-stream",
    fn: input.filename,
  });
  if (!url) return null;
  return {
    url,
    expiresAt: new Date(exp * 1_000).toISOString(),
  };
}

function isSvgMimeType(mimeType: string | null | undefined): boolean {
  return mimeType?.split(";")[0]?.trim().toLowerCase() === "image/svg+xml";
}

function resolveSignedPreviewAssetUrl(
  storageKey: string,
  bucketTag: "d" | "t",
  filename: string,
  options: { readonly alwaysEmitSigned?: boolean; readonly nowMs?: number; readonly env?: NodeJS.ProcessEnv },
): { readonly url: string; readonly expiresAt: string } | null {
  const env = options.env ?? process.env;
  const config = resolveMediaSigningConfig(env);
  if (!config) return null;
  if (!options.alwaysEmitSigned && !requestSupportsSignedThumbnails()) return null;

  const exp = computeMediaSignedUrlExpiry(options.nowMs);
  const url = signMediaUrlSync(config, {
    bucketTag,
    storageKey,
    exp,
    cd: "i",
    ct: "image/webp",
    fn: filename,
  });
  if (!url) return null;
  return {
    url,
    expiresAt: new Date(exp * 1_000).toISOString(),
  };
}

function isLegacyAttachmentThumbnailKey(key: string): boolean {
  return /^(?:content\/v2\/)?thumbs\//.test(key);
}

/**
 * Resolve an attachment's `thumbnailUrl`:
 * - Private thumbnails (`attachments/v2/thumbs/...`): signed via `raft-media` (`d` tag),
 *   gated on `X-Raft-Media-Capabilities: signed_thumbnails_v1` unless `alwaysEmitSigned: true`
 *   (used by `POST /api/attachments/urls`). Never falls back to public CDN.
 * - Legacy public thumbnails (`thumbs/...`, `content/v2/thumbs/...`): signed via `t` tag
 *   once `MEDIA_CDN_SIGN_LEGACY_THUMBS=1` (after backfill); otherwise keeps `resolvePublicAssetUrl`.
 */
export function resolveAttachmentThumbnailUrl(
  thumbnailKey: string | null | undefined,
  options: { readonly alwaysEmitSigned?: boolean; readonly nowMs?: number; readonly env?: NodeJS.ProcessEnv } = {},
): string | null {
  if (!thumbnailKey) return null;
  const env = options.env ?? process.env;
  if (isPrivateAttachmentThumbnailKey(thumbnailKey)) {
    return resolveSignedPreviewAssetUrl(thumbnailKey, "d", "thumbnail.webp", { ...options, env })?.url ?? null;
  }
  if (isLegacyAttachmentThumbnailKey(thumbnailKey) && shouldSignLegacyAttachmentThumbnails(env)) {
    return resolveSignedPreviewAssetUrl(thumbnailKey, "t", "thumbnail.webp", { ...options, env })?.url ?? null;
  }
  return resolvePublicAssetUrl(thumbnailKey, env);
}

/**
 * Resolve an SVG attachment's `rasterPreviewUrl` with the exact same privacy
 * and capability-gating rules as `resolveAttachmentThumbnailUrl`.
 */
export function resolveAttachmentSvgRasterPreviewUrl(
  thumbnailKey: string | null | undefined,
  mimeType: string | null | undefined,
  options: { readonly alwaysEmitSigned?: boolean; readonly nowMs?: number; readonly env?: NodeJS.ProcessEnv } = {},
): string | null {
  if (!thumbnailKey || !isSvgMimeType(mimeType)) return null;
  const rasterKey = buildSvgRasterTransferKey(thumbnailKey);
  const env = options.env ?? process.env;
  if (isPrivateAttachmentThumbnailKey(thumbnailKey)) {
    return resolveSignedPreviewAssetUrl(rasterKey, "d", "preview.webp", { ...options, env })?.url ?? null;
  }
  if (isLegacyAttachmentThumbnailKey(thumbnailKey) && shouldSignLegacyAttachmentThumbnails(env)) {
    return resolveSignedPreviewAssetUrl(rasterKey, "t", "preview.webp", { ...options, env })?.url ?? null;
  }
  return resolvePublicAssetUrl(rasterKey, env);
}
