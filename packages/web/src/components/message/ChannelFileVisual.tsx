import { useCallback, useEffect, useState } from "react";
import api from "../../api/client";
import { imageGalleryBackgroundClass } from "../../utils/imagePreviewStyles";
import { AttachmentTypeBadge } from "./AttachmentTypeBadge";
import type { ChannelFileEntry } from "./ChannelFilesPanel";
import type { AttachmentUrlResponse, fileTypeIcon } from "./ChannelFilesPanelFileRow";
import { isRasterOnlyImageMimeType, pickAttachmentPreviewUrl, refreshInlineAttachmentEntry } from "./inlineAttachmentUrlCache";
import { useImageSrcRefetchOnce } from "./useImageSrcRefetchOnce";
import type { RefetchAttachmentImageSrc } from "./useImageSrcRefetchOnce";

function imageFitClass(file: ChannelFileEntry): string {
  if (!file.width || !file.height || file.width <= 0 || file.height <= 0) return "object-cover";
  const ratio = file.width / file.height;
  return ratio >= 2.2 || ratio <= 0.55 ? "object-contain" : "object-cover";
}

export function ChannelFileVisual({
  file,
  canPreview,
  icon: Icon,
  compact = false,
}: {
  file: ChannelFileEntry;
  canPreview: boolean;
  icon: ReturnType<typeof fileTypeIcon>;
  /** The 20px leading block of a compact row: the type icon, or a 20px
   *  thumbnail for an image; the name already carries the extension. */
  compact?: boolean;
}) {
  const [fallbackUrl, setFallbackUrl] = useState<string | null>(null);
  const [refreshed, setRefreshed] = useState<{ id: string; url: string } | null>(null);
  const candidateSrc = (refreshed?.id === file.id ? refreshed.url : null) || file.thumbnailUrl || fallbackUrl;
  const refetchVisualSrc = useCallback<RefetchAttachmentImageSrc>(async (attachmentId) => {
    const entry = await refreshInlineAttachmentEntry(attachmentId);
    const nextUrl = pickAttachmentPreviewUrl(entry, { rasterOnly: isRasterOnlyImageMimeType(file.mimeType) });
    if (!nextUrl) return false;
    setRefreshed({ id: attachmentId, url: nextUrl });
    return true;
  }, [file.mimeType]);
  // A signed thumbnail or fallback URL that failed to load gets one coalesced
  // refresh before showing the type icon instead of a broken image.
  const visual = useImageSrcRefetchOnce(file.id, candidateSrc, canPreview ? refetchVisualSrc : undefined);
  const src = candidateSrc && !visual.failed ? candidateSrc : null;

  // Async-loader pattern: when `file.id` or `canPreview` changes, reset the
  // fallback URL and (if the file lacks a `thumbnailUrl`) async-fetch a
  // presigned URL. The cascading reset+fetch is intended — a different file
  // needs a different presigned URL. Same family as PR #2530's async-loader
  // FPs. Listed all 3 sister rules per @铁根 msg=2e922c7d broaden strategy.
  // oxlint-disable-next-line react-doctor/no-cascading-set-state
  useEffect(() => {
    let cancelled = false;
    // oxlint-disable-next-line react-doctor/no-adjust-state-on-prop-change
    setFallbackUrl(null);
    if (!canPreview || file.thumbnailUrl) return () => {
      cancelled = true;
    };

    api
      .get<AttachmentUrlResponse>(`/attachments/${file.id}/url`)
      .then(({ data }) => {
        if (!cancelled) setFallbackUrl(data.url);
      })
      .catch(() => {
        if (!cancelled) setFallbackUrl(null);
      });

    return () => {
      cancelled = true;
    };
  }, [canPreview, file.id, file.thumbnailUrl]);

  if (compact) {
    return (
      <span data-row-mark className="flex size-5 shrink-0 items-center justify-center overflow-hidden rounded-[4px] text-foreground-hint" data-testid="channel-file-compact-visual">
        {canPreview && src ? (
          <img
            key={visual.imgKey}
            src={src}
            alt=""
            className={`block size-full border border-line-hairline object-cover ${imageGalleryBackgroundClass} rounded-[4px] ${visual.refetching ? "invisible" : ""}`}
            loading="lazy"
            onError={visual.onError}
          />
        ) : (
          <Icon size={16} aria-hidden="true" />
        )}
      </span>
    );
  }

  return (
    <span className="relative flex size-14 shrink-0 items-center justify-center overflow-hidden rounded-control border border-line-hairline bg-fill-muted text-foreground-muted">
      {canPreview && src ? (
        <img
          key={visual.imgKey}
          src={src}
          alt=""
          className={`block h-full w-full ${imageFitClass(file)} ${imageGalleryBackgroundClass} ${visual.refetching ? "invisible" : ""}`}
          loading="lazy"
          onError={visual.onError}
        />
      ) : (
        <Icon size={18} />
      )}
      <AttachmentTypeBadge
        filename={file.filename}
        data-message-affordance="channel-file-type-badge"
        className="absolute bottom-0 left-0"
      />
    </span>
  );
}
