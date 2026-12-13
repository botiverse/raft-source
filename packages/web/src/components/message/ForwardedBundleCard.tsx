import { useCallback, useEffect, useMemo, useState } from "react";
import type { MouseEvent } from "react";
import { ChevronRight, ChevronUp, Forward, Image as ImageIcon } from "lucide-react";
import { useIntl } from "react-intl";
import type { IntlShape } from "react-intl";
import {
  MessageForwardedBundle,
  MessageForwardedBundleFooter,
  MessageForwardedBundleFooterAction,
  MessageForwardedBundleGallery,
  MessageForwardedBundleGalleryTile,
  MessageForwardedBundleHeader,
  MessageForwardedBundleHeaderContent,
  MessageForwardedBundleHeaderCount,
  MessageForwardedBundleHeaderLabel,
  MessageForwardedBundleItem,
  MessageForwardedBundleItemAuthor,
  MessageForwardedBundleItemContent,
  MessageForwardedBundleItemMeta,
  MessageForwardedBundleItems,
  MessageForwardedBundleSource,
  MessageForwardedBundleSourceLabel,
  MessageImageGalleryPreview,
} from "@botiverse/raft-ui";
import { stripQuoteReplyRefsForPreview } from "@botiverse/raft-shared";
import { useTimeFormatter } from "../../hooks/useTimeFormatter";
import MarkdownContent from "../markdown/MarkdownContent";
import AttachmentTooltip from "./attachmentTooltip";
import {
  fetchInlineAttachmentEntries,
  isRasterOnlyImageMimeType,
  pickAttachmentPreviewUrl,
  refreshInlineAttachmentEntry,
} from "./inlineAttachmentUrlCache";
import { useImageSrcRefetchOnce } from "./useImageSrcRefetchOnce";
import type { RefetchAttachmentImageSrc } from "./useImageSrcRefetchOnce";
import { AttachmentChip } from "./AttachmentChip";
import { isDocumentPreviewAttachment } from "./attachmentPreview";
import type { MessageAttachment } from "../../store/messageStore";
import { getMessageBodyFontSizeClass, getMessageBodyFontSizeStyle, useAppearanceStore } from "../../store/appearanceStore";
import { isHeicImageMimeType } from "../../utils/imageMimeTypes";
import type {
  ForwardedBundleAttachmentSnapshot,
  ForwardedBundleItem,
  ForwardedBundleMetadata,
} from "./forwardedBundleMetadata";
export { isForwardedBundleMetadata } from "./forwardedBundleMetadata";
export type {
  ForwardedBundleAttachmentSnapshot,
  ForwardedBundleItem,
  ForwardedBundleMetadata,
  ForwardedBundleSenderSnapshot,
  ForwardedBundleTargetSnapshot,
} from "./forwardedBundleMetadata";


function isForwardedImagePreview(attachment: ForwardedBundleAttachmentSnapshot) {
  const mimeType = attachment.mimeType?.split(";")[0]?.trim().toLowerCase();
  // The gallery loads the raw file: SVG is active content and HEIC does not
  // decode outside Safari, so both stay file chips.
  if (mimeType === "image/svg+xml" || isHeicImageMimeType(mimeType)) return false;
  if (mimeType?.startsWith("image/")) return true;
  return /\.(?:avif|gif|jpe?g|png|webp)$/i.test(attachment.filename);
}

function authorLabel(item: ForwardedBundleItem, unknownLabel: string) {
  const author = item.sourceAuthorSnapshot;
  if (!author) return unknownLabel;
  return author.uniqueName ? `@${author.uniqueName}` : author.name || unknownLabel;
}

function forwardedTimestamp(item: ForwardedBundleItem, formatShortDateTime: (value: string) => string) {
  if (!item.sourceCreatedAt) return null;
  return formatShortDateTime(item.sourceCreatedAt) || null;
}

function visibleTimeMs(item: ForwardedBundleItem): number | null {
  if (!item.sourceCreatedAt) return null;
  const parsed = Date.parse(item.sourceCreatedAt);
  return Number.isFinite(parsed) ? parsed : null;
}

function compareForwardedItems(
  a: { item: ForwardedBundleItem; position: number },
  b: { item: ForwardedBundleItem; position: number },
) {
  const aTime = visibleTimeMs(a.item);
  const bTime = visibleTimeMs(b.item);
  if (aTime !== null && bTime !== null && aTime !== bTime) return aTime - bTime;
  if (aTime !== null && bTime === null) return -1;
  if (aTime === null && bTime !== null) return 1;

  const aSeq = a.item.sourceMessageSeq;
  const bSeq = b.item.sourceMessageSeq;
  if (typeof aSeq === "number" && typeof bSeq === "number" && aSeq !== bSeq) return aSeq - bSeq;
  if (typeof a.item.index === "number" && typeof b.item.index === "number" && a.item.index !== b.item.index) {
    return a.item.index - b.item.index;
  }
  if (a.item.sourceMessageId && b.item.sourceMessageId && a.item.sourceMessageId !== b.item.sourceMessageId) {
    return a.item.sourceMessageId.localeCompare(b.item.sourceMessageId);
  }
  return a.position - b.position;
}

export function orderForwardedBundleItemsForDisplay(items: ForwardedBundleItem[]): ForwardedBundleItem[] {
  const positioned = items.map((item, position) => ({ item, position }));
  const isThreadBundle = positioned.some(({ item }) => item.sourceTargetSnapshot?.type === "thread");
  if (!isThreadBundle) return positioned.sort(compareForwardedItems).map(({ item }) => item);

  const hasParentMarker = positioned.some(({ item }) => item.sourceIsThreadParent === true);
  const hasCompleteMarkers = positioned.every(({ item }) => typeof item.sourceIsThreadParent === "boolean");
  if (!hasParentMarker && !hasCompleteMarkers) return items;

  const parent = positioned.find(({ item }) => item.sourceIsThreadParent === true);
  const replies = positioned
    .filter(({ item }) => item.sourceIsThreadParent !== true)
    .sort(compareForwardedItems)
    .map(({ item }) => item);
  return parent ? [parent.item, ...replies] : replies;
}

function sourceLabel(item: ForwardedBundleItem | undefined, formatMessage: IntlShape["formatMessage"]) {
  if (item?.provenanceState !== "available") return null;
  const target = item?.sourceTargetSnapshot;
  if (target?.label && target.type !== "dm" && target.labelVisibility === "public") {
    if (target.type === "thread") {
      return target.label.endsWith(" · thread")
        ? formatMessage({ id: "message.forwardedBundle.fromSource" }, { target: target.label })
        : formatMessage({ id: "message.forwardedBundle.fromThread" }, { target: target.label });
    }
    // A task discussion: `from #android:#7 · <task title>`; without the title (older bundles), as today.
    const taskTitle = target.type === "task" ? item?.sourceTaskTitle?.trim() : undefined;
    if (taskTitle) return formatMessage({ id: "message.forwardedBundle.fromTask" }, { target: target.label, title: taskTitle });
    return formatMessage({ id: "message.forwardedBundle.fromSource" }, { target: target.label });
  }
  return null;
}

function canOpenSourceLabel(item: ForwardedBundleItem | undefined) {
  if (!item || item.provenanceState === "original_unavailable") return false;
  if (!item.sourceMessageId) return false;
  const target = item.sourceTargetSnapshot;
  if (!target || target.type === "dm" || target.labelVisibility !== "public") return false;
  if (target.type === "thread") return !!item.sourceThreadId && !!item.parentChannelId;
  return !!item.sourceTargetId;
}

function ForwardedBundleContent({ item }: { item: ForwardedBundleItem }) {
  const content = stripQuoteReplyRefsForPreview(item.contentSnapshot || "");
  const messageBodyFontSize = useAppearanceStore((s) => s.messageBodyFontSize);

  return (
    <MessageForwardedBundleItemContent
      data-testid="forwarded-bundle-content"
      className={getMessageBodyFontSizeClass(messageBodyFontSize)}
      style={getMessageBodyFontSizeStyle(messageBodyFontSize)}
    >
      <MarkdownContent source={content} density="compact" enableMermaid />
    </MessageForwardedBundleItemContent>
  );
}

function ForwardedBundleImageGallery({
  attachments,
  onOpen,
}: {
  attachments: ForwardedBundleAttachmentSnapshot[];
  onOpen?: (attachment: ForwardedBundleAttachmentSnapshot) => void;
}) {
  const [resolvedUrls, setResolvedUrls] = useState<Map<string, string | null>>(new Map());
  const attachmentIdKey = attachments.map((a) => a.id ?? "").join(",");
  // Resolve every image in ONE request: fetching per tile scaled with images
  // rather than messages and tripped the download limiter.
  useEffect(() => {
    let cancelled = false;
    const ids = attachmentIdKey.split(",").filter(Boolean);
    if (ids.length === 0) return;
    const mimeById = new Map(attachments.filter((a) => a.id).map((a) => [a.id!, a.mimeType]));
    void fetchInlineAttachmentEntries(ids).then((entries) => {
      if (cancelled) return;
      setResolvedUrls(new Map(ids.map((id) => [
        id,
        pickAttachmentPreviewUrl(entries.get(id), { rasterOnly: isRasterOnlyImageMimeType(mimeById.get(id)) }),
      ])));
    });
    return () => { cancelled = true; };
  }, [attachmentIdKey, attachments]);
  // A resolved URL that fails to load gets one fresh URL before the placeholder (#wg-apps-ux:#62).
  const refetchUrl = useCallback<RefetchAttachmentImageSrc>(async (attachmentId) => {
    const attachment = attachments.find((a) => a.id === attachmentId);
    const entry = await refreshInlineAttachmentEntry(attachmentId);
    const url = pickAttachmentPreviewUrl(entry, { rasterOnly: isRasterOnlyImageMimeType(attachment?.mimeType) });
    if (!url) return false;
    setResolvedUrls((current) => new Map(current).set(attachmentId, url));
    return true;
  }, [attachments]);

  return (
    <MessageForwardedBundleGallery data-testid="forwarded-bundle-image-gallery">
      {attachments.map((attachment) => (
        <ForwardedBundleImageTile
          key={`${attachment.id}-${attachment.filename}`}
          attachment={attachment}
          resolvedSrc={resolvedUrls.get(attachment.id ?? "")}
          refetchSrc={refetchUrl}
          onOpen={onOpen}
        />
      ))}
    </MessageForwardedBundleGallery>
  );
}

function ForwardedBundleImageTile({
  attachment,
  resolvedSrc,
  refetchSrc,
  onOpen,
}: {
  attachment: ForwardedBundleAttachmentSnapshot;
  /** undefined = still resolving, null = failed, string = ready */
  resolvedSrc?: string | null;
  refetchSrc?: RefetchAttachmentImageSrc;
  onOpen?: (attachment: ForwardedBundleAttachmentSnapshot) => void;
}) {
  const { formatMessage } = useIntl();
  const canOpen = !!onOpen && !!attachment.id;
  const handleOpen = useCallback(() => {
    onOpen?.(attachment);
  }, [onOpen, attachment]);
  // A source that failed to load shows the placeholder icon, not a broken
  // image; it gets one fresh URL first, showing the icon as while resolving.
  const image = useImageSrcRefetchOnce(attachment.id ?? "", resolvedSrc, attachment.id ? refetchSrc : undefined);
  return (
    <MessageForwardedBundleGalleryTile data-testid="forwarded-bundle-image">
      {resolvedSrc && !image.failed && !image.refetching ? (
        <img
          key={image.imgKey}
          src={resolvedSrc}
          alt={attachment.filename}
          data-select-screenshot-attachment-id={attachment.id ?? undefined}
          loading="lazy"
          onError={image.onError}
        />
      ) : (
        <div className="flex h-full w-full items-center justify-center bg-fill-muted text-foreground-hint">
          <ImageIcon aria-hidden size={18} />
        </div>
      )}
      {canOpen ? (
        <MessageImageGalleryPreview
          onClick={handleOpen}
          data-testid="forwarded-bundle-attachment"
          aria-label={formatMessage({ id: "message.forwardedBundle.openAttachment" }, { filename: attachment.filename })}
        />
      ) : null}
    </MessageForwardedBundleGalleryTile>
  );
}

function ForwardedBundleAttachmentChip({
  attachment,
  onOpen,
}: {
  attachment: ForwardedBundleAttachmentSnapshot;
  onOpen?: (attachment: ForwardedBundleAttachmentSnapshot) => void;
}) {
  const { formatMessage } = useIntl();
  // Render the SAME chip the chat body uses. The forward card previously drew
  // its own compact chip, which is why every attachment behaviour (preview vs
  // download, cursor, tooltip, styling) had to be re-implemented here and kept
  // drifting. One component means one behaviour by construction.
  const asMessageAttachment = useMemo<MessageAttachment>(() => ({
    id: attachment.id ?? "",
    filename: attachment.filename,
    mimeType: attachment.mimeType || "application/octet-stream",
    sizeBytes: attachment.sizeBytes ?? 0,
    width: attachment.width ?? null,
    height: attachment.height ?? null,
    thumbnailUrl: null,
    rasterPreviewUrl: null,
    localPreviewUrl: null,
  }), [attachment]);
  const handleOpen = useCallback(() => onOpen?.(attachment), [attachment, onOpen]);
  const previewable = isDocumentPreviewAttachment(asMessageAttachment);
  return (
    <span data-testid={onOpen && attachment.id ? "forwarded-bundle-attachment" : undefined} className="inline-flex max-w-full">
      <AttachmentChip
        attachment={asMessageAttachment}
        ariaLabel={formatMessage({ id: "message.forwardedBundle.openAttachment" }, { filename: attachment.filename })}
      isOptimistic={false}
      onClick={onOpen && attachment.id ? handleOpen : undefined}
      affordance={previewable ? "preview" : "download"}
      affordanceName={previewable ? "document-preview" : "file-download"}
        meta={(
          <span className="min-w-0 truncate">
            {attachment.mimeType || formatMessage({ id: "message.messageItem.metaFile" })}
          </span>
        )}
      />
    </span>
  );
}

const EMPTY_ATTACHMENT_SNAPSHOTS: ForwardedBundleAttachmentSnapshot[] = [];

function ForwardedBundleAttachments({
  item,
  onOpenAttachment,
}: {
  item: ForwardedBundleItem;
  onOpenAttachment?: (attachment: ForwardedBundleAttachmentSnapshot) => void;
}) {
  const attachments = Array.isArray(item.attachmentSnapshots) ? item.attachmentSnapshots : EMPTY_ATTACHMENT_SNAPSHOTS;
  const projected = item.attachmentPolicy === "projected";
  const imageAttachments = useMemo(
    () => (projected
      ? attachments.filter((attachment) => attachment.id && isForwardedImagePreview(attachment))
      : EMPTY_ATTACHMENT_SNAPSHOTS),
    [attachments, projected],
  );
  if (attachments.length === 0) return null;
  const fileAttachments = imageAttachments.length > 0
    ? attachments.filter((attachment) => !imageAttachments.includes(attachment))
    : attachments;

  return (
    <div className="mt-1.5 stack-y-1.5">
      {imageAttachments.length > 0 ? (
        <ForwardedBundleImageGallery attachments={imageAttachments} onOpen={onOpenAttachment} />
      ) : null}
      {fileAttachments.length > 0 ? (
        <div className="flex flex-wrap gap-1.5" data-testid="forwarded-bundle-file-chips">
          {fileAttachments.map((attachment, index) => (
            <ForwardedBundleAttachmentChip
              key={`${attachment.filename}-${index}`}
              attachment={attachment}
              onOpen={projected && attachment.id ? onOpenAttachment : undefined}
            />
          ))}
        </div>
      ) : null}
    </div>
  );
}

export default function ForwardedBundleCard({
  metadata,
  onOpenSource,
  onOpenAttachment,
  onShowAll,
  forceExpanded = false,
  fullWidth = false,
}: {
  metadata: ForwardedBundleMetadata;
  onOpenSource?: (item: ForwardedBundleItem) => void;
  onOpenAttachment?: (attachment: ForwardedBundleAttachmentSnapshot) => void;
  onShowAll?: () => boolean;
  forceExpanded?: boolean;
  fullWidth?: boolean;
}) {
  const { formatMessage } = useIntl();
  const { formatShortDateTime } = useTimeFormatter();
  const items = Array.isArray(metadata.forwardedItems)
    ? orderForwardedBundleItemsForDisplay(metadata.forwardedItems)
    : [];
  const firstItem = items[0];
  const handleOpenSource = useCallback(() => {
    if (firstItem) onOpenSource?.(firstItem);
  }, [onOpenSource, firstItem]);
  const handleFooterAction = useCallback((event: MouseEvent<HTMLButtonElement>) => {
    // Mobile hands the click to the detail view and stops the toggle
    // (preventDefault); desktop falls through and the component expands in
    // place. Without onShowAll the handler is a no-op and the component
    // toggles.
    if (onShowAll?.()) event.preventDefault();
  }, [onShowAll]);
  if (items.length === 0) return null;
  const label = sourceLabel(firstItem, formatMessage);
  const sourceClickable = !!label && !!onOpenSource && canOpenSourceLabel(firstItem);

  return (
    <MessageForwardedBundle
      fullWidth={fullWidth}
      data-testid="forwarded-bundle-card"
    >
      <MessageForwardedBundleHeader>
        <MessageForwardedBundleHeaderContent>
          <MessageForwardedBundleHeaderLabel>
            <Forward size={12} aria-hidden />
            {formatMessage({ id: "message.forward.badge" })}
          </MessageForwardedBundleHeaderLabel>
          <MessageForwardedBundleHeaderCount>
            {formatMessage({ id: "message.forward.bundleCount" }, { count: items.length })}
          </MessageForwardedBundleHeaderCount>
        </MessageForwardedBundleHeaderContent>
        {sourceClickable ? (
          <AttachmentTooltip content={formatMessage({ id: "message.forward.openSource" })}>
            <MessageForwardedBundleSource
              render={<button type="button" />}
              onClick={handleOpenSource}
              data-testid="forwarded-bundle-source-label"
              aria-label={formatMessage({ id: "message.forward.openSource" })}
            >
              {label}
            </MessageForwardedBundleSource>
          </AttachmentTooltip>
        ) : label ? (
          <MessageForwardedBundleSourceLabel data-testid="forwarded-bundle-source-label">
            {label}
          </MessageForwardedBundleSourceLabel>
        ) : null}
      </MessageForwardedBundleHeader>
      <MessageForwardedBundleItems collapsed={forceExpanded ? false : undefined}>
        {items.map((item, fallbackIndex) => {
          const timestamp = forwardedTimestamp(item, formatShortDateTime);
          const itemKey = item.sourceMessageId || fallbackIndex;
          return (
            <MessageForwardedBundleItem key={itemKey} data-testid="forwarded-bundle-item">
              <MessageForwardedBundleItemMeta>
                <MessageForwardedBundleItemAuthor>
                  {authorLabel(item, formatMessage({ id: "message.forwardedBundle.unknownAuthor" }))}
                </MessageForwardedBundleItemAuthor>
                {timestamp && (
                  <>
                    <span aria-hidden>·</span>
                    <time dateTime={item.sourceCreatedAt}>{timestamp}</time>
                  </>
                )}
              </MessageForwardedBundleItemMeta>
              <ForwardedBundleContent item={item} />
              <ForwardedBundleAttachments item={item} onOpenAttachment={onOpenAttachment} />
            </MessageForwardedBundleItem>
          );
        })}
      </MessageForwardedBundleItems>
      {forceExpanded ? null : (
        <MessageForwardedBundleFooter>
          <MessageForwardedBundleFooterAction
            render={<button type="button" />}
            data-testid="forwarded-bundle-toggle"
            onClick={handleFooterAction}
            expandedContent={(
              <>
                <ChevronUp size={12} aria-hidden />
                {formatMessage({ id: "message.forwardedBundle.collapse" })}
              </>
            )}
          >
            <ChevronRight size={12} aria-hidden />
            {formatMessage({ id: "message.forwardedBundle.viewAll" }, { count: items.length })}
          </MessageForwardedBundleFooterAction>
        </MessageForwardedBundleFooter>
      )}
    </MessageForwardedBundle>
  );
}
