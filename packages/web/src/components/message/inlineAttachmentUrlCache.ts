import api from "../../api/client";
import { isHeicImageMimeType, normalizeImageMimeType } from "../../utils/imageMimeTypes";

export interface InlineAttachmentUrlEntry {
  url: string;
  expiresAt?: string | null;
  thumbnailUrl?: string | null;
  rasterPreviewUrl?: string | null;
}

export function isRasterOnlyImageMimeType(mimeType: string | null | undefined): boolean {
  const normalized = normalizeImageMimeType(mimeType);
  return normalized === "image/svg+xml" || isHeicImageMimeType(normalized);
}

/**
 * Whether an image URL carries an expiring signature/token (`raft-media` `exp`+`sig`,
 * S3 `X-Amz-Signature`, or local `downloadToken`) and therefore benefits from a
 * one-shot `POST /attachments/urls` refresh on load failure. Plain unsigned public
 * CDN URLs cannot expire, so failing them skips the extra server round trip.
 */
export function isExpiringSignedMediaUrl(rawUrl: string | null | undefined): boolean {
  if (!rawUrl) return false;
  try {
    const parsed = new URL(rawUrl, "https://raft.invalid");
    return (parsed.searchParams.has("exp") && parsed.searchParams.has("sig"))
      || parsed.searchParams.has("X-Amz-Signature")
      || parsed.searchParams.has("downloadToken");
  } catch {
    return false;
  }
}

/**
 * Pick the safest preview URL from a batch-resolved attachment entry:
 * - SVG and HEIC (`rasterOnly: true`) NEVER fall back to raw `entry.url`.
 * - Normal raster images prefer `thumbnailUrl` (lightweight WebP) for gallery/list
 *   surfaces and fall back to `entry.url` when no thumbnail exists.
 */
export function pickAttachmentPreviewUrl(
  entry: InlineAttachmentUrlEntry | null | undefined,
  options: { rasterOnly: boolean; preferRasterPreview?: boolean },
): string | null {
  if (!entry) return null;
  if (options.rasterOnly) {
    return options.preferRasterPreview
      ? (entry.rasterPreviewUrl || entry.thumbnailUrl || null)
      : (entry.thumbnailUrl || entry.rasterPreviewUrl || null);
  }
  return entry.thumbnailUrl || entry.url || null;
}

/**
 * Session cache + in-flight dedupe for inline attachment URLs (original,
 * signed thumbnail, and SVG raster preview — all returned in a single
 * `POST /attachments/urls` batch so thumbnails and originals never pay a
 * second round trip).
 *
 * Every image tile used to fetch `/attachments/{id}/url?disposition=inline`
 * on its own, with no sharing across components or remounts. A message with
 * 6 images costs 6 requests; the same attachments rendered again inside a
 * forward preview cost 6 more; scrolling back remounts and pays again. The
 * download limiter is 120/min, so an attachment-dense channel trips it and the
 * images render as broken files (observed: dozens of 429s).
 *
 * Signed URLs carry an expiry, so they are cacheable by construction — this
 * just stops us re-asking for a URL we already hold.
 */
const cache = new Map<string, InlineAttachmentUrlEntry>();
const inFlight = new Map<string, Promise<string | null>>();

function readFreshEntry(attachmentId: string): InlineAttachmentUrlEntry | null {
  return cache.get(attachmentId) ?? null;
}

function readFresh(attachmentId: string): string | null {
  return cache.get(attachmentId)?.url ?? null;
}

/** Drop a cached URL entry that failed to load (or whose thumbnail just became ready), so the next render refetches it. */
export function invalidateInlineAttachmentUrl(attachmentId: string): void {
  cache.delete(attachmentId);
}

export function getCachedInlineAttachmentUrl(attachmentId: string): string | null {
  return readFresh(attachmentId);
}

export function getCachedInlineAttachmentEntry(attachmentId: string): InlineAttachmentUrlEntry | null {
  return readFreshEntry(attachmentId);
}

/** The batch route's id limit (MAX_ATTACHMENT_URL_BATCH on the server). */
const URL_BATCH_LIMIT = 50;

async function postAttachmentUrlBatch(ids: string[]): Promise<Map<string, InlineAttachmentUrlEntry>> {
  const resolved = new Map<string, InlineAttachmentUrlEntry>();
  if (ids.length === 0) return resolved;
  const chunks: string[][] = [];
  for (let start = 0; start < ids.length; start += URL_BATCH_LIMIT) chunks.push(ids.slice(start, start + URL_BATCH_LIMIT));
  await Promise.all(chunks.map(async (chunk) => {
    try {
      const { data } = await api.post<{
        urls?: Array<{
          id: string;
          url: string;
          expiresAt?: string | null;
          thumbnailUrl?: string | null;
          rasterPreviewUrl?: string | null;
        }>;
      }>(
        "/attachments/urls",
        { attachmentIds: chunk },
      );
      for (const raw of data.urls ?? []) {
        const entry: InlineAttachmentUrlEntry = {
          url: raw.url,
          expiresAt: raw.expiresAt ?? null,
          thumbnailUrl: raw.thumbnailUrl ?? null,
          rasterPreviewUrl: raw.rasterPreviewUrl ?? null,
        };
        cache.set(raw.id, entry);
        resolved.set(raw.id, entry);
      }
    } catch {
      // Fall through: callers still render what resolved, and a later open can
      // retry the single form.
    }
  }));
  return resolved;
}

/**
 * NOTE ON ABORT: callers deliberately cannot cancel the shared request.
 *
 * An earlier version forwarded each caller's AbortSignal into the shared
 * promise. In a virtualised message list tiles unmount constantly, so the first
 * unmount aborted the in-flight fetch for EVERY other caller waiting on it, and
 * images fell back permanently to file chips. A shared request must outlive any
 * single subscriber; callers drop the result themselves if they are gone.
 */
/**
 * Resolve full attachment URL entries (`url`, `thumbnailUrl`, `rasterPreviewUrl`)
 * in ONE request, coalescing concurrent mounts in the same microtask turn.
 */
let pendingFetch: { ids: Set<string>; entries: Promise<Map<string, InlineAttachmentUrlEntry>> } | null = null;

export async function fetchInlineAttachmentEntries(
  attachmentIds: string[],
): Promise<Map<string, InlineAttachmentUrlEntry>> {
  const resolved = new Map<string, InlineAttachmentUrlEntry>();
  const missing: string[] = [];
  for (const id of attachmentIds) {
    const hit = readFreshEntry(id);
    if (hit) resolved.set(id, hit);
    else missing.push(id);
  }
  if (missing.length === 0) return resolved;

  if (!pendingFetch) {
    const ids = new Set<string>();
    const entries = Promise.resolve().then(() => {
      if (pendingFetch?.ids === ids) pendingFetch = null;
      return postAttachmentUrlBatch([...ids]);
    });
    pendingFetch = { ids, entries };
  }
  for (const id of missing) pendingFetch.ids.add(id);
  const fetched = await pendingFetch.entries;
  for (const id of missing) {
    const entry = fetched.get(id);
    if (entry) resolved.set(id, entry);
  }
  return resolved;
}

/**
 * Resolve many attachment URLs in ONE request.
 *
 * Per-attachment resolution scales with images, not messages: a dense channel
 * blows past the 120/min download limiter and renders broken files. Callers
 * that know their whole set (a message's gallery) should use this; the single
 * form remains for one-off opens.
 */
export async function fetchInlineAttachmentUrls(attachmentIds: string[]): Promise<Map<string, string>> {
  const entries = await fetchInlineAttachmentEntries(attachmentIds);
  const resolved = new Map<string, string>();
  for (const [id, entry] of entries) resolved.set(id, entry.url);
  return resolved;
}

/**
 * Load failures arrive together (a gallery, or every tile of a channel whose
 * URLs expired while it was away): their refetches wait this long and go out
 * as one batch, not one request per tile against the download limiter.
 */
const REFRESH_COALESCE_MS = 50;
let pendingRefresh: {
  ids: Set<string>;
  entries: Promise<Map<string, InlineAttachmentUrlEntry>>;
  timer: ReturnType<typeof setTimeout>;
} | null = null;

/**
 * A signed URL (original, thumbnail, or SVG raster preview) that failed to load
 * in an <img>: drop its cached entry and ask the server for a fresh batch entry,
 * coalesced with other refreshes asked for within REFRESH_COALESCE_MS. Never
 * rejects. Callers do this once per failed source, then show their placeholder.
 */
export function refreshInlineAttachmentEntry(attachmentId: string): Promise<InlineAttachmentUrlEntry | null> {
  invalidateInlineAttachmentUrl(attachmentId);
  if (!pendingRefresh) {
    const ids = new Set<string>();
    let timer: ReturnType<typeof setTimeout> | undefined;
    const entries = new Promise<Map<string, InlineAttachmentUrlEntry>>((resolve) => {
      timer = setTimeout(() => {
        if (pendingRefresh?.ids === ids) pendingRefresh = null;
        resolve(postAttachmentUrlBatch([...ids]));
      }, REFRESH_COALESCE_MS);
    });
    pendingRefresh = { ids, entries, timer: timer as ReturnType<typeof setTimeout> };
  }
  pendingRefresh.ids.add(attachmentId);
  return pendingRefresh.entries.then((entries) => entries.get(attachmentId) ?? null);
}

/**
 * A signed URL that failed to load in an <img>: drop it and ask the server for
 * a fresh one, batched with the other refreshes asked for within
 * REFRESH_COALESCE_MS. Resolves the URL (it can equal the failed one: signed
 * URLs are minted to the second), or null when the server gave none. Never
 * rejects. Callers do this once per failed source, then show their placeholder.
 */
export function refreshInlineAttachmentUrl(attachmentId: string): Promise<string | null> {
  return refreshInlineAttachmentEntry(attachmentId).then((entry) => entry?.url ?? null);
}

export async function fetchInlineAttachmentUrl(attachmentId: string): Promise<string | null> {
  const cached = readFresh(attachmentId);
  if (cached) return cached;

  const pending = inFlight.get(attachmentId);
  if (pending) return pending;

  const request = api
    .get<{ url: string; expiresAt?: string | null }>(
      `/attachments/${attachmentId}/url?disposition=inline`,
    )
    .then(({ data }) => {
      const existing = cache.get(attachmentId);
      cache.set(attachmentId, {
        ...existing,
        url: data.url,
        expiresAt: data.expiresAt ?? null,
      });
      return data.url;
    })
    .finally(() => {
      inFlight.delete(attachmentId);
    });

  inFlight.set(attachmentId, request.catch(() => null));
  return request;
}

/**
 * Clear the session cache. Exported for tests: the cache is module-level, so
 * one test's resolved URLs would otherwise satisfy the next test's expectations
 * and hide a missing request.
 */
export function resetInlineAttachmentUrlCache(): void {
  cache.clear();
  inFlight.clear();
  pendingFetch = null;
  if (pendingRefresh) clearTimeout(pendingRefresh.timer);
  pendingRefresh = null;
}
