// Signed edge-CDN URLs for private Raft attachments and private thumbnails
// (#raft-architecture:#56). Mirrors `artifactContentTicket.ts`: WebCrypto-only
// HMAC-SHA-256 with domain-separated MAC key and `kid` derivation so Node
// (Server) and Cloudflare Workers (`raft-media`) share one implementation.
//
// URL shape:
//   GET https://<media-host>/v1/a/<d|l|t>/<storageKey>?kid=...&exp=...&cd=...&ct=...&fn=...&sig=...
//
// Security invariants enforced here (before any key lookup or cache access):
// - External `/_cache/*` requests are always rejected (`forbidden-path` -> 404).
// - `quarantine/`, `data-exports/`, `_cache/`, dot-segments (`.`/`..`, raw or
//   percent-encoded, including multi-encoded), empty segments (`//`), encoded
//   slashes (`%2f`), backslashes, control characters, userinfo, and non-canonical
//   encodings are rejected before constructing any R2 object key or signing any URL.
// - Bucket-tag prefix rules:
//   - `d` (direct-upload private bucket): only `attachments/v1/*` and `attachments/v2/*`
//   - `l` (legacy attachments bucket): strict allowlist matching real legacy
//     attachment keys only — `<serverUuid>/<attachmentUuid>[.<ext>]`
//     (`buildLegacyServerAttachmentStorageKey`) and
//     `<serverUuid>/onboarding/<attachmentUuid>.html` (`onboardingService.ts`)
//   - `t` (Phase 2 transition legacy thumbs & SVG raster previews bucket): only
//     `thumbs/*`, `content/v2/thumbs/*`, `previews/*`, and `content/v2/previews/*`
// - MAC binds `origin` + canonical `pathname` + `kid` + `exp` + `cd` + `ct` + `fn`.
// - Inline (`cd="i"`) forbids active web/script MIME types (HTML, SVG, XML, JS, CSS)
//   as defense-in-depth alongside Worker CSP/nosniff headers.
// - Expiry uses a deterministic 30-minute step x 2-step bucket so remaining
//   TTL is strictly in `(30m, 60m]` and never exceeds 1 hour (with 5-minute
//   clock-skew ceiling `MEDIA_SIGNED_URL_MAX_TTL_SECONDS = 3900`).

import { encodeSegment } from "./r2Read";

export const MEDIA_SIGNED_URL_VERSION = "v1";
export const MEDIA_SIGNED_URL_PATH_PREFIX = "/v1/a/";
export const MEDIA_INTERNAL_CACHE_PATH_PREFIX = "/_cache/v1/a/";
/** Deterministic time bucket step: 30 minutes. */
export const MEDIA_SIGNED_URL_BUCKET_STEP_SECONDS = 1_800;
/** Hard upper bound accepted by verifier: 60m bucket + 5m clock skew. */
export const MEDIA_SIGNED_URL_MAX_TTL_SECONDS = 3_900;
/** Minimum shared secret length in UTF-8 bytes. */
export const MEDIA_SIGNED_URL_SECRET_MIN_BYTES = 32;
/** Header clients send to opt into signed thumbnail URLs on list endpoints. */
export const MEDIA_CAPABILITIES_HEADER = "x-raft-media-capabilities";
/** Capability token declaring client support for refreshing signed thumbnails. */
export const SIGNED_THUMBNAILS_CAPABILITY = "signed_thumbnails_v1";

export const MEDIA_SIGNED_URL_KEY_LABEL = "raft/media-signed-url/key/v1";
export const MEDIA_SIGNED_URL_KID_LABEL = "raft/media-signed-url/kid/v1";
export const MEDIA_SIGNED_URL_MAX_URL_LENGTH = 4_096;
export const MEDIA_SIGNED_URL_MAX_EXP_SECONDS = 999_999_999_999;

const KEY_LABEL = MEDIA_SIGNED_URL_KEY_LABEL;
const KID_LABEL = MEDIA_SIGNED_URL_KID_LABEL;
const KID_LENGTH = 12;
const SIG_B64URL_LENGTH = 43;
const SIG_RAW_BYTES = 32;
const MAX_URL_LENGTH = MEDIA_SIGNED_URL_MAX_URL_LENGTH;
const MAX_STORAGE_KEY_LENGTH = 1_024;
const MAX_FILENAME_LENGTH = 255;
const MAX_MIME_LENGTH = 128;
const MAX_EXP_SECONDS = MEDIA_SIGNED_URL_MAX_EXP_SECONDS;
const MAX_DECODE_ROUNDS = 8;
const B64URL_RE = /^[A-Za-z0-9_-]+$/;
const EXP_RE = /^[1-9]\d{0,11}$/;
const MIME_TYPE_RE = /^[a-z0-9][a-z0-9!#$&^_.+-]{0,63}\/[a-z0-9][a-z0-9!#$&^_.+-]{0,63}$/i;
const CONTROL_CHAR_RE = /[\x00-\x1f\x7f]/;
const ENCODED_CONTROL_RE = /%(?:0[0-9a-f]|1[0-9a-f]|7f)/i;
const ENCODED_SLASH_OR_BACKSLASH_RE = /%(?:2f|5c)/i;
const DOT_SEGMENT_RE = /^(?:\.|%2e){1,2}$/i;
const UUID_RE_SOURCE = "[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}";
const LEGACY_ATTACHMENT_KEY_RE = new RegExp(
  `^${UUID_RE_SOURCE}\\/(?:${UUID_RE_SOURCE}(?:\\.[a-z0-9][a-z0-9_-]{0,31})?|onboarding\\/${UUID_RE_SOURCE}\\.html)$`,
);
const FORBIDDEN_SEGMENTS = new Set(["quarantine", "data-exports", "_cache"]);
const REQUIRED_QUERY_KEYS = ["kid", "exp", "cd", "ct", "fn", "sig"] as const;
const FORBIDDEN_INLINE_MIME_TYPES = new Set([
  "text/html",
  "application/xhtml+xml",
  "image/svg+xml",
  "text/xml",
  "application/xml",
  "text/javascript",
  "application/javascript",
  "application/ecmascript",
  "text/ecmascript",
  "application/x-javascript",
  "text/css",
  "text/cache-manifest",
]);

export type MediaBucketTag = "d" | "l" | "t";
export type MediaContentDispositionMode = "i" | "a";

export interface MediaSignedUrlKey {
  readonly kid: string;
  readonly key: CryptoKey;
}

export interface MediaObjectPath {
  readonly bucketTag: MediaBucketTag;
  readonly storageKey: string;
  /** Canonical pathname `/v1/a/<bucketTag>/<encodedStorageKey>`. */
  readonly pathname: string;
}

export interface SignMediaUrlParams {
  readonly bucketTag: MediaBucketTag;
  readonly storageKey: string;
  /** Epoch seconds (typically from `computeMediaSignedUrlExpiry`). */
  readonly exp: number;
  readonly cd: MediaContentDispositionMode;
  readonly ct: string;
  readonly fn: string;
}

export interface MediaSignedUrlClaims extends MediaObjectPath {
  readonly origin: string;
  readonly kid: string;
  readonly exp: number;
  readonly cd: MediaContentDispositionMode;
  readonly ct: string;
  readonly fn: string;
}

export type MediaSignedUrlRefusal =
  | "forbidden-path"
  | "malformed"
  | "wrong-origin"
  | "unknown-kid"
  | "bad-signature"
  | "expired"
  | "too-long";

const utf8 = (text: string): Uint8Array<ArrayBuffer> => new TextEncoder().encode(text);

function base64url(bytes: Uint8Array): string {
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function fromBase64url(text: string): Uint8Array<ArrayBuffer> | null {
  if (!B64URL_RE.test(text)) return null;
  try {
    const binary = atob(text.replace(/-/g, "+").replace(/_/g, "/"));
    const bytes = new Uint8Array(binary.length);
    for (let at = 0; at < binary.length; at += 1) bytes[at] = binary.charCodeAt(at);
    return bytes;
  } catch {
    return null;
  }
}

async function hmacBytes(secret: Uint8Array<ArrayBuffer>, label: string): Promise<Uint8Array<ArrayBuffer>> {
  const key = await crypto.subtle.importKey("raw", secret, { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  return new Uint8Array(await crypto.subtle.sign("HMAC", key, utf8(label)));
}

function stripLoneSurrogates(text: string): string {
  let out = "";
  for (let i = 0; i < text.length; i += 1) {
    const code = text.charCodeAt(i);
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = text.charCodeAt(i + 1);
      if (next >= 0xdc00 && next <= 0xdfff) {
        out += text[i]! + text[i + 1]!;
        i += 1;
      } else {
        out += "_";
      }
    } else if (code >= 0xdc00 && code <= 0xdfff) {
      out += "_";
    } else {
      out += text[i]!;
    }
  }
  return out;
}

/**
 * Deterministic 30-minute-step x 2-step expiry (epoch seconds).
 * Remaining lifetime is strictly in `(30 minutes, 60 minutes]`.
 */
export function computeMediaSignedUrlExpiry(nowMs = Date.now()): number {
  const nowSec = Math.floor(nowMs / 1_000);
  return (Math.floor(nowSec / MEDIA_SIGNED_URL_BUCKET_STEP_SECONDS) + 2) * MEDIA_SIGNED_URL_BUCKET_STEP_SECONDS;
}

/**
 * Derive a signing key and 12-char base64url `kid` from a shared secret
 * (trimmed; at least 32 UTF-8 bytes, else throws).
 */
export async function mediaSignedUrlKey(secret: string): Promise<MediaSignedUrlKey> {
  const bytes = utf8(secret.trim());
  if (bytes.byteLength < MEDIA_SIGNED_URL_SECRET_MIN_BYTES) {
    throw new TypeError(`a media signing secret is at least ${MEDIA_SIGNED_URL_SECRET_MIN_BYTES} bytes`);
  }
  const raw = await hmacBytes(bytes, KEY_LABEL);
  const kid = base64url((await hmacBytes(bytes, KID_LABEL)).subarray(0, 9));
  const key = await crypto.subtle.importKey("raw", raw, { name: "HMAC", hash: "SHA-256" }, false, ["sign", "verify"]);
  return { kid, key };
}

/**
 * Parse a comma-separated list of signing secrets (`MEDIA_SIGNING_KEYS`) into
 * deduplicated keys for Worker verification during rotation.
 */
export async function parseMediaSignedUrlKeys(rawSecrets: string): Promise<MediaSignedUrlKey[]> {
  const secrets = rawSecrets
    .split(",")
    .map((part) => part.trim())
    .filter((part) => part.length > 0);
  const seenKids = new Set<string>();
  const keys: MediaSignedUrlKey[] = [];
  for (const secret of secrets) {
    const derived = await mediaSignedUrlKey(secret);
    if (!seenKids.has(derived.kid)) {
      seenKids.add(derived.kid);
      keys.push(derived);
    }
  }
  return keys;
}

/** Parse a `X-Raft-Media-Capabilities` header value and check for a capability token. */
export function hasMediaCapability(
  headerValue: string | readonly string[] | null | undefined,
  capability: string,
): boolean {
  if (!headerValue) return false;
  const raw = typeof headerValue === "string" ? headerValue : headerValue.join(",");
  return raw
    .split(",")
    .map((token) => token.trim())
    .includes(capability);
}

/** Validate and normalize a bare MIME type (`type/subtype`, no parameters or CR/LF). */
export function normalizeMediaContentType(contentType: string): string | null {
  const trimmed = contentType.trim().toLowerCase();
  if (!trimmed || trimmed.length > MAX_MIME_LENGTH || !MIME_TYPE_RE.test(trimmed)) return null;
  return trimmed;
}

/** Defense-in-depth: forbid active web/script MIME types when serving `inline`. */
export function isSafeInlineMediaContentType(normalizedContentType: string): boolean {
  if (FORBIDDEN_INLINE_MIME_TYPES.has(normalizedContentType)) return false;
  if (normalizedContentType.startsWith("multipart/")) return false;
  if (normalizedContentType.endsWith("+xml")) return false;
  return true;
}

/** Sanitize a filename for signed `fn` query parameters (no control chars, path separators, lone surrogates, or dot names). */
export function sanitizeMediaFilename(filename: string): string {
  const cleaned = stripLoneSurrogates(filename)
    .replace(/[\x00-\x1f\x7f/\\]+/g, "_")
    .trim();
  const nonDot = cleaned === "." || cleaned === ".." ? "" : cleaned;
  return (nonDot || "attachment").slice(0, MAX_FILENAME_LENGTH);
}

/** Validate a signed `fn` parameter strictly (as received on a signed URL). */
export function isValidMediaFilename(filename: string): boolean {
  return filename.length > 0
    && filename.length <= MAX_FILENAME_LENGTH
    && filename !== "."
    && filename !== ".."
    && !CONTROL_CHAR_RE.test(filename)
    && !filename.includes("/")
    && !filename.includes("\\")
    && stripLoneSurrogates(filename) === filename;
}

/**
 * Build a safe RFC 5987 `Content-Disposition` header from verified `cd` and `fn`.
 * Always called fresh per request in the Worker, never cached.
 */
export function buildMediaContentDisposition(cd: MediaContentDispositionMode, fn: string): string {
  const safe = sanitizeMediaFilename(fn);
  const asciiFallback = safe
    .replace(/[^\x20-\x7e]/g, "_")
    .replace(/["\\;]/g, "_")
    .trim() || "attachment";
  const encoded = encodeURIComponent(safe).replace(
    /[!'()*]/g,
    (ch) => `%${ch.charCodeAt(0).toString(16).toUpperCase()}`,
  );
  const disposition = cd === "i" ? "inline" : "attachment";
  return `${disposition}; filename="${asciiFallback}"; filename*=UTF-8''${encoded}`;
}

function isSafeDecodedSegment(segment: string): boolean {
  if (!segment || segment === "." || segment === "..") return false;
  if (CONTROL_CHAR_RE.test(segment)) return false;
  if (segment.includes("/") || segment.includes("\\")) return false;
  if (FORBIDDEN_SEGMENTS.has(segment.toLowerCase())) return false;
  return true;
}

function decodeSegmentSafely(rawSegment: string): string | null {
  if (!rawSegment || rawSegment.includes("\\")) return null;
  if (CONTROL_CHAR_RE.test(rawSegment) || ENCODED_CONTROL_RE.test(rawSegment)) return null;
  if (ENCODED_SLASH_OR_BACKSLASH_RE.test(rawSegment)) return null;
  if (DOT_SEGMENT_RE.test(rawSegment)) return null;

  let decoded: string;
  try {
    decoded = decodeURIComponent(rawSegment);
  } catch {
    return null;
  }
  if (!isSafeDecodedSegment(decoded)) return null;

  // Iteratively inspect multi-encoded payloads until convergence, failing closed
  // if decoding hits any forbidden sequence or does not settle within MAX_DECODE_ROUNDS.
  let probe = decoded;
  for (let round = 0; round < MAX_DECODE_ROUNDS; round += 1) {
    if (!probe.includes("%")) return decoded;
    if (ENCODED_CONTROL_RE.test(probe) || ENCODED_SLASH_OR_BACKSLASH_RE.test(probe) || DOT_SEGMENT_RE.test(probe)) {
      return null;
    }
    let next: string;
    try {
      next = decodeURIComponent(probe);
    } catch {
      return null;
    }
    if (next === probe) return decoded;
    probe = next;
    if (!isSafeDecodedSegment(probe)) return null;
  }
  // Still contains undecoded `%` after MAX_DECODE_ROUNDS -> fail closed.
  return probe.includes("%") ? null : decoded;
}

function isAllowedKeyForBucketTag(bucketTag: MediaBucketTag, storageKey: string): boolean {
  if (storageKey.length === 0 || storageKey.length > MAX_STORAGE_KEY_LENGTH) return false;
  const lower = storageKey.toLowerCase();
  if (
    lower === "quarantine"
    || lower.startsWith("quarantine/")
    || lower === "data-exports"
    || lower.startsWith("data-exports/")
    || lower === "_cache"
    || lower.startsWith("_cache/")
  ) {
    return false;
  }
  if (bucketTag === "d") {
    return (storageKey.startsWith("attachments/v1/") && storageKey.length > "attachments/v1/".length)
      || (storageKey.startsWith("attachments/v2/") && storageKey.length > "attachments/v2/".length);
  }
  if (bucketTag === "t") {
    return (storageKey.startsWith("thumbs/") && storageKey.length > "thumbs/".length)
      || (storageKey.startsWith("content/v2/thumbs/") && storageKey.length > "content/v2/thumbs/".length)
      || (storageKey.startsWith("previews/") && storageKey.length > "previews/".length)
      || (storageKey.startsWith("content/v2/previews/") && storageKey.length > "content/v2/previews/".length);
  }
  // `l` (legacy attachments bucket): strict allowlist of real legacy attachment key shapes
  // (`<serverUuid>/<attachmentUuid>[.<ext>]` and `<serverUuid>/onboarding/<attachmentUuid>.html`).
  return LEGACY_ATTACHMENT_KEY_RE.test(storageKey);
}

/**
 * Validate a `(bucketTag, storageKey)` pair before signing or building an R2 key.
 * Returns the canonical `MediaObjectPath` or `null` if forbidden/malformed.
 */
export function buildCanonicalMediaObjectPath(
  bucketTag: MediaBucketTag,
  storageKey: string,
): MediaObjectPath | null {
  if (bucketTag !== "d" && bucketTag !== "l" && bucketTag !== "t") return null;
  if (!storageKey || storageKey.startsWith("/") || storageKey.endsWith("/") || storageKey.includes("\\")) return null;
  const rawSegments = storageKey.split("/");
  for (const segment of rawSegments) {
    if (!isSafeDecodedSegment(segment)) return null;
    if (segment.includes("%") && decodeSegmentSafely(segment) === null) return null;
  }
  if (!isAllowedKeyForBucketTag(bucketTag, storageKey)) return null;
  let encodedPath: string;
  try {
    encodedPath = rawSegments.map(encodeSegment).join("/");
  } catch {
    // Lone UTF-16 surrogates cannot be encoded as valid URL segments.
    return null;
  }
  return {
    bucketTag,
    storageKey,
    pathname: `${MEDIA_SIGNED_URL_PATH_PREFIX}${bucketTag}/${encodedPath}`,
  };
}

/**
 * Extract the raw pathname from a URL string BEFORE `new URL()` collapses dot
 * segments (`..`) or normalizes backslashes/control characters.
 */
export function extractRawPathname(rawUrl: string): string | null {
  if (!rawUrl || rawUrl.length > MAX_URL_LENGTH) return null;
  if (CONTROL_CHAR_RE.test(rawUrl) || rawUrl.includes("\\")) return null;
  const schemeEnd = rawUrl.indexOf("://");
  if (schemeEnd <= 0) return null;
  const scheme = rawUrl.slice(0, schemeEnd).toLowerCase();
  if (scheme !== "https" && scheme !== "http") return null;
  const authorityStart = schemeEnd + 3;

  const slashIdx = rawUrl.indexOf("/", authorityStart);
  const queryIdx = rawUrl.indexOf("?", authorityStart);
  const hashIdx = rawUrl.indexOf("#", authorityStart);
  let authorityEnd = rawUrl.length;
  if (slashIdx >= 0 && slashIdx < authorityEnd) authorityEnd = slashIdx;
  if (queryIdx >= 0 && queryIdx < authorityEnd) authorityEnd = queryIdx;
  if (hashIdx >= 0 && hashIdx < authorityEnd) authorityEnd = hashIdx;
  if (authorityEnd <= authorityStart) return null;

  if (slashIdx < 0 || slashIdx > authorityEnd) return "/";
  let pathEnd = rawUrl.length;
  if (queryIdx >= 0 && queryIdx < pathEnd) pathEnd = queryIdx;
  if (hashIdx >= 0 && hashIdx < pathEnd) pathEnd = hashIdx;
  return rawUrl.slice(slashIdx, pathEnd);
}

/**
 * Strictly validate an external raw pathname BEFORE verifying a signature,
 * touching cache, or constructing an R2 object key. Rejects `/_cache/*`,
 * `quarantine/`, `data-exports/`, `..` / `%2e%2e`, `//`, encoded slashes,
 * backslashes, control characters, non-canonical percent-encodings, and
 * bucket-prefix mismatches.
 */
export function parseMediaObjectPath(rawPathname: string): MediaObjectPath | null {
  if (!rawPathname || !rawPathname.startsWith("/") || rawPathname.endsWith("/")) return null;
  if (rawPathname.includes("//") || rawPathname.includes("\\")) return null;
  if (CONTROL_CHAR_RE.test(rawPathname) || ENCODED_CONTROL_RE.test(rawPathname)) return null;
  if (rawPathname.toLowerCase().startsWith("/_cache/") || rawPathname.toLowerCase() === "/_cache") return null;
  if (!rawPathname.startsWith(MEDIA_SIGNED_URL_PATH_PREFIX)) return null;

  const rest = rawPathname.slice(MEDIA_SIGNED_URL_PATH_PREFIX.length);
  const parts = rest.split("/");
  if (parts.length < 2) return null;
  const tag = parts[0];
  if (tag !== "d" && tag !== "l" && tag !== "t") return null;

  const decodedSegments: string[] = [];
  for (const rawSegment of parts.slice(1)) {
    const decoded = decodeSegmentSafely(rawSegment);
    if (decoded === null) return null;
    decodedSegments.push(decoded);
  }
  const storageKey = decodedSegments.join("/");
  const canonical = buildCanonicalMediaObjectPath(tag, storageKey);
  if (!canonical || canonical.pathname !== rawPathname) return null;
  return canonical;
}

/**
 * Internal cache key URL stored in `caches.default` (never reachable from
 * external requests because `/_cache/*` is rejected at Worker ingress).
 */
export function buildInternalMediaCacheUrl(
  origin: string,
  bucketTag: MediaBucketTag,
  storageKey: string,
): string {
  const canonical = buildCanonicalMediaObjectPath(bucketTag, storageKey);
  if (!canonical) {
    throw new TypeError("refusing to build internal cache URL for invalid media object path");
  }
  const cleanOrigin = new URL(origin).origin;
  const suffix = canonical.pathname.slice(MEDIA_SIGNED_URL_PATH_PREFIX.length);
  return `${cleanOrigin}${MEDIA_INTERNAL_CACHE_PATH_PREFIX}${suffix}`;
}

/**
 * Deterministic Cloudflare `Cache-Tag` for a media object: `att-k-<16-hex>`.
 */
export async function computeMediaCacheTag(
  bucketTag: MediaBucketTag,
  storageKey: string,
): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", utf8(`${bucketTag}:${storageKey}`));
  const hex = [...new Uint8Array(digest)]
    .slice(0, 8)
    .map((byte) => byte.toString(16).padStart(2, "0"))
    .join("");
  return `att-k-${hex}`;
}

export function buildMediaCanonicalSigningInput(params: {
  readonly origin: string;
  readonly pathname: string;
  readonly kid: string;
  readonly exp: number;
  readonly cd: MediaContentDispositionMode;
  readonly ct: string;
  readonly fn: string;
}): string {
  return [
    MEDIA_SIGNED_URL_VERSION,
    params.origin,
    params.pathname,
    params.kid,
    String(params.exp),
    params.cd,
    params.ct,
    params.fn,
  ].join("\n");
}

const canonicalSigningInput = buildMediaCanonicalSigningInput;

/**
 * Sign a media CDN URL for `(bucketTag, storageKey)`. Throws if the key is
 * forbidden (e.g. `quarantine/`, `data-exports/`, traversal, wrong prefix),
 * if `cd === "i"` attempts to serve an active web MIME type, or if parameters
 * are invalid / exceed URL length bounds.
 */
export async function signMediaUrl(
  key: MediaSignedUrlKey,
  baseUrl: string,
  params: SignMediaUrlParams,
): Promise<string> {
  const parsedBase = new URL(baseUrl);
  if (parsedBase.protocol !== "https:" && parsedBase.protocol !== "http:") {
    throw new TypeError("media baseUrl must be http or https");
  }
  if (parsedBase.username !== "" || parsedBase.password !== "") {
    throw new TypeError("media baseUrl must not include credentials");
  }
  const canonicalPath = buildCanonicalMediaObjectPath(params.bucketTag, params.storageKey);
  if (!canonicalPath) {
    throw new TypeError(`refusing to sign forbidden or invalid media storage key for bucket ${params.bucketTag}`);
  }
  if (!Number.isSafeInteger(params.exp) || params.exp <= 0 || params.exp > MAX_EXP_SECONDS) {
    throw new TypeError("exp must be a positive integer epoch second");
  }
  if (params.cd !== "i" && params.cd !== "a") {
    throw new TypeError("cd must be 'i' or 'a'");
  }
  const ct = normalizeMediaContentType(params.ct);
  if (!ct) {
    throw new TypeError("ct must be a valid bare MIME type");
  }
  if (params.cd === "i" && !isSafeInlineMediaContentType(ct)) {
    throw new TypeError(`refusing to sign active MIME type '${ct}' with inline disposition`);
  }
  const fn = sanitizeMediaFilename(params.fn);
  if (!isValidMediaFilename(fn)) {
    throw new TypeError("fn must be a valid filename");
  }

  const signingInput = canonicalSigningInput({
    origin: parsedBase.origin,
    pathname: canonicalPath.pathname,
    kid: key.kid,
    exp: params.exp,
    cd: params.cd,
    ct,
    fn,
  });
  const mac = new Uint8Array(await crypto.subtle.sign("HMAC", key.key, utf8(signingInput)));
  const sig = base64url(mac);

  const url = new URL(`${parsedBase.origin}${canonicalPath.pathname}`);
  url.searchParams.set("kid", key.kid);
  url.searchParams.set("exp", String(params.exp));
  url.searchParams.set("cd", params.cd);
  url.searchParams.set("ct", ct);
  url.searchParams.set("fn", fn);
  url.searchParams.set("sig", sig);
  const finalUrl = url.toString();
  if (finalUrl.length > MAX_URL_LENGTH) {
    throw new RangeError(`signed media URL exceeds maximum length of ${MAX_URL_LENGTH}`);
  }
  return finalUrl;
}

/**
 * Verify a signed media CDN URL.
 * Checks raw URL & path safety FIRST (`forbidden-path` -> 404), then parser
 * equivalence, query shape, `kid`, canonical HMAC signature, inline MIME
 * policy, optional expected origin, and expiry bounds (`403`).
 */
export async function verifyMediaSignedUrl(
  rawUrl: string,
  keys: readonly MediaSignedUrlKey[],
  options: { readonly nowMs?: number; readonly origin?: string } = {},
): Promise<{ ok: true; claims: MediaSignedUrlClaims } | { ok: false; reason: MediaSignedUrlRefusal }> {
  const refuse = (reason: MediaSignedUrlRefusal) => ({ ok: false as const, reason });
  if (typeof rawUrl !== "string" || rawUrl.length > MAX_URL_LENGTH) return refuse("malformed");

  const rawPathname = extractRawPathname(rawUrl);
  if (rawPathname === null) return refuse("malformed");
  const objectPath = parseMediaObjectPath(rawPathname);
  if (objectPath === null) return refuse("forbidden-path");

  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    return refuse("malformed");
  }
  if (parsed.hash !== "" || parsed.username !== "" || parsed.password !== "") return refuse("malformed");
  if (parsed.pathname !== rawPathname) return refuse("forbidden-path");

  // Strict query validation: exact required keys, no duplicates, no extras.
  const entries = [...parsed.searchParams.entries()];
  if (entries.length !== REQUIRED_QUERY_KEYS.length) return refuse("malformed");
  const seen = new Map<string, string>();
  for (const [k, v] of entries) {
    if (seen.has(k)) return refuse("malformed");
    seen.set(k, v);
  }
  for (const requiredKey of REQUIRED_QUERY_KEYS) {
    if (!seen.has(requiredKey)) return refuse("malformed");
  }

  const kid = seen.get("kid")!;
  const expRaw = seen.get("exp")!;
  const cd = seen.get("cd")!;
  const ctRaw = seen.get("ct")!;
  const fn = seen.get("fn")!;
  const sig = seen.get("sig")!;

  if (kid.length !== KID_LENGTH || !B64URL_RE.test(kid)) return refuse("malformed");
  if (!EXP_RE.test(expRaw)) return refuse("malformed");
  const exp = Number(expRaw);
  if (!Number.isSafeInteger(exp) || exp <= 0 || exp > MAX_EXP_SECONDS) return refuse("malformed");
  if (cd !== "i" && cd !== "a") return refuse("malformed");
  const ct = normalizeMediaContentType(ctRaw);
  if (!ct || ct !== ctRaw) return refuse("malformed");
  if (!isValidMediaFilename(fn)) return refuse("malformed");

  const key = keys.find((candidate) => candidate.kid === kid);
  if (!key) return refuse("unknown-kid");

  if (sig.length !== SIG_B64URL_LENGTH) return refuse("bad-signature");
  const macBytes = fromBase64url(sig);
  if (macBytes === null || macBytes.byteLength !== SIG_RAW_BYTES || base64url(macBytes) !== sig) {
    return refuse("bad-signature");
  }

  const signingInput = canonicalSigningInput({
    origin: parsed.origin,
    pathname: objectPath.pathname,
    kid,
    exp,
    cd,
    ct,
    fn,
  });
  const verified = await crypto.subtle.verify("HMAC", key.key, macBytes, utf8(signingInput));
  if (!verified) return refuse("bad-signature");

  if (options.origin !== undefined && parsed.origin !== new URL(options.origin).origin) {
    return refuse("wrong-origin");
  }
  if (cd === "i" && !isSafeInlineMediaContentType(ct)) {
    return refuse("malformed");
  }

  const nowSec = Math.floor((options.nowMs ?? Date.now()) / 1_000);
  if (exp <= nowSec) return refuse("expired");
  if (exp - nowSec > MEDIA_SIGNED_URL_MAX_TTL_SECONDS) return refuse("too-long");

  return {
    ok: true,
    claims: {
      ...objectPath,
      origin: parsed.origin,
      kid,
      exp,
      cd,
      ct,
      fn,
    },
  };
}
