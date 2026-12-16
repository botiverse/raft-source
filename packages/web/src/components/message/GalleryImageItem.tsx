import { useCallback, useState } from "react";
import { useIntl } from "react-intl";
import { Download, ImageOff } from "lucide-react";
import {
  MessageImageGalleryAction,
  MessageImageGalleryItem,
  MessageImageGalleryOverlay,
  MessageImageGalleryPreview,
  Spinner,
} from "@botiverse/raft-ui";
import type { MessageImageGalleryItemLayout } from "@botiverse/raft-ui";
import Tooltip from "../ui/Tooltip";
import type { Message } from "../../store/messageStore";
import { useImageLightboxStore } from "../../store/imageLightboxStore";
import { useObjectDragSource } from "../../workspace/objectDragSource";
import { fileObjectRef } from "./fileObjectRef";
import { DownloadProgressMark } from "./DownloadProgressMark";
import { useAttachmentDownload } from "./downloadAttachment";
import { useImageSrcRefetchOnce } from "./useImageSrcRefetchOnce";
import type { RefetchAttachmentImageSrc } from "./useImageSrcRefetchOnce";
import { isExpiringSignedMediaUrl, isRasterOnlyImageMimeType, pickAttachmentPreviewUrl, refreshInlineAttachmentEntry } from "./inlineAttachmentUrlCache";

/** Image-gallery tile — owns its open/download closures so the gallery map
    passes only stable references (task #709 react-perf). */
export function GalleryImageItem({
  att,
  previewSrc,
  isOptimistic,
  imageIndex,
  lightboxImages,
  layout,
  onDownload,
  hostMessage,
  refetchPreviewSrc,
}: {
  att: NonNullable<Message["attachments"]>[number];
  /** Absent while the image's URL is still being fetched: the tile keeps its box, blank (#triage:#855). */
  previewSrc: string | undefined;
  isOptimistic: boolean;
  imageIndex: number;
  lightboxImages: NonNullable<Message["attachments"]>[number][];
  layout: MessageImageGalleryItemLayout;
  onDownload: (attachment: NonNullable<Message["attachments"]>[number]) => void | Promise<void>;
  /** Its message: what a drag of the image into the workspace panes opens it with (#proj-workspace:#487). */
  hostMessage?: Pick<Message, "id" | "channelId" | "senderId" | "senderType">;
  /** Set when `previewSrc` is a signed attachment URL: its first load failure fetches a fresh one (#wg-apps-ux:#62). */
  refetchPreviewSrc?: RefetchAttachmentImageSrc;
}) {
  const { formatMessage } = useIntl();
  // A drag of the image into the workspace panes opens it as a tab (its click stays the Lightbox). Only registered:
  // nothing here is draggable unless the shell (workspace_tabs_v0) asks (objectDragSource.ts).
  const dragSource = useObjectDragSource(isOptimistic ? null : { ref: fileObjectRef(att, hostMessage), title: att.filename });
  const handleOpenImage = useCallback(() => {
    if (!isOptimistic && imageIndex >= 0) {
      // Image comments are descoped for now (cindyz 6/11): no comment
      // contexts → the lightbox renders no comment affordance.
      useImageLightboxStore.getState().open(lightboxImages, imageIndex);
    }
  }, [isOptimistic, imageIndex, lightboxImages]);
  // Signed thumbnails expire after ~1h: when `previewSrc` came from `att.thumbnailUrl`
  // or `att.rasterPreviewUrl` (rather than `imageFallbackUrls`), refresh once via the
  // coalesced `POST /attachments/urls` batch on first load error.
  const [refreshed, setRefreshed] = useState<{ id: string; url: string } | null>(null);
  const effectivePreviewSrc = refreshed?.id === att.id ? refreshed.url : previewSrc;
  const canRefreshOwnThumbnail = !refetchPreviewSrc
    && !isOptimistic
    && !att.localPreviewUrl
    && Boolean(att.id)
    && isExpiringSignedMediaUrl(effectivePreviewSrc);
  const refetchOwnThumbnail = useCallback<RefetchAttachmentImageSrc>(async (attachmentId) => {
    const entry = await refreshInlineAttachmentEntry(attachmentId);
    const nextUrl = pickAttachmentPreviewUrl(entry, { rasterOnly: isRasterOnlyImageMimeType(att.mimeType) });
    if (!nextUrl) return false;
    setRefreshed({ id: attachmentId, url: nextUrl });
    return true;
  }, [att.mimeType]);

  // A source that fails to load (a dead thumbnail URL, a format this browser
  // can't decode) shows a placeholder, never a broken-image glyph. The tile
  // stays: opening it lets the lightbox fall back to the full image. A signed
  // URL gets one fresh URL first, the tile staying blank as while loading.
  const preview = useImageSrcRefetchOnce(
    att.id,
    effectivePreviewSrc,
    refetchPreviewSrc ?? (canRefreshOwnThumbnail ? refetchOwnThumbnail : undefined),
  );
  const { downloading, progress, cancel } = useAttachmentDownload(att.id);
  // A press while it runs cancels it (Raft Desktop, #triage:#786).
  const handleDownloadImage = useCallback((event: React.MouseEvent<HTMLButtonElement>) => {
    event.preventDefault();
    event.stopPropagation();
    if (downloading && cancel) cancel();
    else void onDownload(att);
  }, [onDownload, att, downloading, cancel]);
  return (
    <Tooltip content={att.filename}>
    <MessageImageGalleryItem ref={dragSource} layout={layout}>
      {!effectivePreviewSrc ? (
        <span data-testid="gallery-image-pending" className="block size-full bg-fill-muted" />
      ) : preview.failed ? (
        <span
          data-testid="gallery-image-placeholder"
          className="flex size-full items-center justify-center bg-fill-muted text-foreground-hint"
        >
          <ImageOff size={20} aria-hidden="true" />
        </span>
      ) : (
      <img
        key={preview.imgKey}
        src={effectivePreviewSrc}
        alt={att.filename}
        data-select-screenshot-attachment-id={att.id}
        data-select-screenshot-attachment-width={att.width ?? undefined}
        data-select-screenshot-attachment-height={att.height ?? undefined}
        width={att.width ?? undefined}
        height={att.height ?? undefined}
        loading="lazy"
        className={preview.refetching ? "invisible" : undefined}
        onError={preview.onError}
      />
      )}
      {isOptimistic && (
        <MessageImageGalleryOverlay>
          <Spinner size="md" aria-label={formatMessage({ id: "common.loadingLabel" })} />
        </MessageImageGalleryOverlay>
      )}
      {!isOptimistic && (
        <MessageImageGalleryPreview
          onClick={handleOpenImage}
          aria-label={formatMessage({ id: "message.messageItem.previewFile" }, { filename: att.filename })}
        />
      )}
      {!isOptimistic && (
        <MessageImageGalleryAction
          onClick={handleDownloadImage}
          data-message-affordance="image-download"
          aria-label={downloading && cancel
            ? formatMessage({ id: "message.attachment.cancelDownload" }, { filename: att.filename })
            : formatMessage({ id: "message.messageItem.downloadFile" }, { filename: att.filename })}
          aria-busy={downloading ? "true" : undefined}
        >
          {downloading ? <DownloadProgressMark progress={progress} size={12} label={formatMessage({ id: "message.attachment.downloading" })} /> : <Download size={12} />}
        </MessageImageGalleryAction>
      )}
    </MessageImageGalleryItem>
    </Tooltip>
  );
}
