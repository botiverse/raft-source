import type { MessageAttachment } from "../../store/messageStore";
import { isHeicImageMimeType, normalizeImageMimeType } from "../../utils/imageMimeTypes";

type ImageGalleryPreviewSource = Pick<MessageAttachment, "id" | "localPreviewUrl" | "thumbnailUrl" | "rasterPreviewUrl" | "hasThumbnail">;

export function isPreviewableImageAttachment(att: MessageAttachment): boolean {
  const mimeType = normalizeImageMimeType(att.mimeType);
  if (mimeType === "image/svg+xml") {
    return Boolean(att.thumbnailUrl || att.rasterPreviewUrl || att.hasThumbnail);
  }
  // HEIC/HEIF previews only through a raster the browser can decode: the
  // server thumbnail, or a local preview the composer already decoded. The raw
  // file is never an inline source (broken image outside Safari), so without
  // one it is a file card.
  if (isHeicImageMimeType(mimeType)) {
    return Boolean(att.thumbnailUrl || att.rasterPreviewUrl || att.localPreviewUrl || att.hasThumbnail);
  }
  return mimeType.startsWith("image/");
}

export function isOptimisticAttachment(att: Pick<MessageAttachment, "id">): boolean {
  return att.id.startsWith("optimistic-att-");
}

export function shouldFetchImageInlineFallback(
  att: Pick<MessageAttachment, "localPreviewUrl" | "thumbnailUrl" | "rasterPreviewUrl">,
): boolean {
  return !att.localPreviewUrl && !att.thumbnailUrl && !att.rasterPreviewUrl;
}

export interface ImageInlineFallbackSpec {
  id: string;
  hasThumbnail: boolean;
  rasterOnly: boolean;
}

export function buildImageInlineFallbackKey(
  attachments: readonly MessageAttachment[] | null | undefined,
): string {
  return (attachments ?? [])
    .filter((att) =>
      isPreviewableImageAttachment(att) &&
      !isOptimisticAttachment(att) &&
      shouldFetchImageInlineFallback(att)
    )
    .map((att) => {
      if (!att.hasThumbnail) return att.id;
      const mimeType = normalizeImageMimeType(att.mimeType);
      const rasterOnly = mimeType === "image/svg+xml" || isHeicImageMimeType(mimeType);
      return rasterOnly ? `${att.id}:r` : `${att.id}:t`;
    })
    .join("|");
}

export function parseImageInlineFallbackKey(key: string): ImageInlineFallbackSpec[] {
  if (!key) return [];
  return key.split("|").map((token) => {
    const colon = token.lastIndexOf(":");
    if (colon > 0) {
      const suffix = token.slice(colon + 1);
      if (suffix === "r") return { id: token.slice(0, colon), hasThumbnail: true, rasterOnly: true };
      if (suffix === "t") return { id: token.slice(0, colon), hasThumbnail: true, rasterOnly: false };
    }
    return { id: token, hasThumbnail: false, rasterOnly: false };
  });
}

export function splitImageInlineFallbackKey(key: string): string[] {
  return parseImageInlineFallbackKey(key).map((spec) => spec.id);
}

export function getImageGalleryPreviewSrc(
  att: ImageGalleryPreviewSource,
  fallbackUrls: Record<string, string>,
): string | undefined {
  return att.localPreviewUrl || att.thumbnailUrl || att.rasterPreviewUrl || fallbackUrls[att.id];
}

/**
 * A previewable image is a file card only once no source can be had: while its
 * attachment URL is still being fetched (`pendingIds`) it keeps its gallery
 * tile, blank, so the message never flashes a file card first (#triage:#855).
 */
export function shouldRenderImageAsAttachmentChip(
  att: ImageGalleryPreviewSource,
  fallbackUrls: Record<string, string>,
  pendingIds?: ReadonlySet<string>,
): boolean {
  return !getImageGalleryPreviewSrc(att, fallbackUrls) && !pendingIds?.has(att.id);
}

export function retainImageInlineFallbackUrls(
  current: Record<string, string>,
  attachmentIds: readonly string[],
): Record<string, string> {
  const next: Record<string, string> = {};
  for (const id of attachmentIds) {
    if (current[id]) next[id] = current[id];
  }
  return Object.keys(next).length === Object.keys(current).length ? current : next;
}

export function setImageInlineFallbackUrl(
  current: Record<string, string>,
  attachmentId: string,
  url: string,
): Record<string, string> {
  return current[attachmentId] === url ? current : { ...current, [attachmentId]: url };
}

export function removeImageInlineFallbackUrl(
  current: Record<string, string>,
  attachmentId: string,
): Record<string, string> {
  if (!current[attachmentId]) return current;
  const { [attachmentId]: _removed, ...next } = current;
  return next;
}
