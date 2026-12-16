import { Download, Eye, FolderOpen } from "lucide-react";
import type { ReactNode } from "react";
import { useCallback } from "react";
import { useIntl } from "react-intl";
import type { Message } from "../../store/messageStore";
import { TruncatedTooltip } from "./TruncatedTooltip";
import {
  MessageAttachmentAction,
  MessageAttachmentCard,
  MessageAttachmentMeta,
  MessageAttachmentMetaEnd,
  MessageAttachmentSummary,
  MessageAttachmentTitle,
  Spinner,
} from "@botiverse/raft-ui";
import { CommentIcon } from "@botiverse/ricons";
import { AttachmentTypeBadge } from "./AttachmentTypeBadge";
import { getDesktopBridge } from "../../utils/desktopBridge";
import { desktopDownloads, openSavedDownload, showSavedDownloadInFolder } from "../../utils/desktopDownloads";
import { DownloadProgressMark } from "./DownloadProgressMark";
import { attachmentDownloadKey, useAttachmentDownload, useAttachmentSaved } from "./downloadAttachment";

type MessageAttachment = NonNullable<Message["attachments"]>[number];

// Every non-gallery attachment is one chip: filename, meta and an optional
// summary stacked in RUI's MessageAttachment card, with its actions in the
// card's meta row end. Image attachments are the exception: they render in the
// message gallery (raft-ui's row builder), not as chips.

interface AttachmentChipProps {
  /** The card's element (a message's file registers it as a drag source into the workspace panes: useObjectDragSource). */
  cardRef?: (element: HTMLElement | null) => void;
  attachment: MessageAttachment;
  isOptimistic: boolean;
  loading?: boolean;
  loadingLabel?: string;
  onClick?: () => void;
  affordance?: "download" | "preview" | "none";
  affordanceName?: string;
  meta?: ReactNode;
  summary?: ReactNode;
  secondaryDownload?: {
    onClick: () => void;
    label: string;
    affordanceName?: string;
  };
  /** Overrides the accessible name; defaults to the filename. */
  ariaLabel?: string;
  /**
   * A menu trigger drawn over the meta row's end, beside the card's own
   * action (workspace Artifacts' ⋯ with Save as Artifact). A sibling of the
   * card, never inside it: the card is a button. The row keeps its place.
   */
  menu?: ReactNode;
}

// Layout-only token (border / bg / padding / hover / active come from the RUI
// MessageAttachmentCard recipe). messageAttachmentChip width-contract guards
// (w-44 / min-w-44 / max-w-44 / shrink-0 / overflow-hidden) still live here and
// are passed to the card as className; the contract test pins this literal.
const COMPACT_CHIP_LAYOUT = "group/img relative inline-flex h-20 w-44 min-w-44 max-w-44 shrink-0 flex-col justify-between overflow-hidden text-left";

export function AttachmentChip({
  attachment,
  isOptimistic,
  loading = false,
  loadingLabel,
  onClick,
  affordance = "none",
  affordanceName,
  meta,
  summary,
  secondaryDownload,
  ariaLabel,
  menu,
  cardRef,
}: AttachmentChipProps) {
  const { formatMessage, formatNumber } = useIntl();
  const resolvedLoadingLabel = loadingLabel ?? formatMessage({ id: "message.attachment.openingPreview" });
  // Its download running (downloadAttachment.ts): the download mark is the loading state's spinner meanwhile; on a
  // desktop that tells its progress, a ring with its percentage, and a press cancels it (#triage:#786).
  const { downloading, progress, cancel } = useAttachmentDownload(attachment.id);
  const offersDownload = affordance === "download" || secondaryDownload !== undefined;
  // Saved on this machine already (Raft Desktop, the file still there): Open / Show in folder instead of Download.
  const saved = useAttachmentSaved(attachment.id, offersDownload && !isOptimistic);
  const filename = attachment.filename;
  // Floored: 99.6% still running is "99%", never "100%".
  const percent = progress?.fraction != null ? formatNumber(Math.floor(progress.fraction * 100) / 100, { style: "percent", maximumFractionDigits: 0 }) : null;
  // A fixed name while it runs (a name that changed with every percent would be read out again and again).
  const cancelLabel = formatMessage({ id: "message.attachment.cancelDownload" }, { filename });
  const showInFolderLabel = formatMessage(
    { id: getDesktopBridge()?.platform === "darwin" ? "message.attachment.showInFinder" : "message.attachment.showInFolder" },
    { filename },
  );
  const downloadMark = downloading
    ? <DownloadProgressMark progress={progress} size={16} label={formatMessage({ id: "message.attachment.downloading" })} />
    : saved && !saved.openable
      ? <FolderOpen size={16} />
      : <Download size={16} />;
  const key = attachmentDownloadKey(attachment.id);
  const showSaved = !downloading && saved !== null;
  const primaryIsDownload = affordance === "download";
  const primaryClick = primaryIsDownload && downloading && cancel
    ? cancel
    : primaryIsDownload && showSaved
      ? () => (saved.openable ? void openSavedDownload(key) : void showSavedDownloadInFolder(key))
      : onClick;
  const primaryLabel = primaryIsDownload && downloading && cancel
    ? cancelLabel
    : primaryIsDownload && showSaved
      ? saved.openable ? formatMessage({ id: "message.attachment.openFile" }, { filename }) : showInFolderLabel
      : undefined;
  const disabled = isOptimistic || loading || !primaryClick;
  // Per-state overrides on top of the RUI card recipe. Loading is a passive
  // indicator (DS Loading: never the action pink), so the card keeps its
  // surface and the in-card loading row + spinner carry the busy signal.
  const stateClassName = isOptimistic
    ? "opacity-dimmed"
    : loading
      ? "cursor-wait"
      : "";
  const loadingBar = (
    <div
      data-message-affordance="attachment-preview-loading"
      className="absolute inset-x-0 bottom-0 flex h-7 items-center gap-1.5 border-t border-line-hairline bg-layer-card px-2.5 text-caption text-foreground-muted"
    >
      <Spinner size="xs" aria-label={formatMessage({ id: "common.loadingLabel" })} />
      <span className="truncate">{resolvedLoadingLabel}</span>
    </div>
  );

  const handleSecondaryDownload = useCallback((event: React.MouseEvent) => {
    event.preventDefault();
    event.stopPropagation();
    if (downloading && cancel) cancel();
    else if (saved && !downloading) void showSavedDownloadInFolder(key);
    else secondaryDownload?.onClick();
  }, [secondaryDownload, downloading, cancel, saved, key]);
  const handleShowSavedInFolder = useCallback((event: React.MouseEvent) => {
    event.preventDefault();
    event.stopPropagation();
    void showSavedDownloadInFolder(key);
  }, [key]);
  // An openable saved file: the card opens it, and Show in folder is its own button where the Download mark was.
  // Drawn over the card's meta row as a sibling, never inside it (the card is a button), as the menu is; left of the
  // menu when there is one (an action is 24px, the row's gap 4px).
  const savedFolderButton = primaryIsDownload && showSaved && saved.openable ? (
    <MessageAttachmentAction
      data-message-affordance="file-show-in-folder"
      aria-label={showInFolderLabel}
      title={showInFolderLabel}
      onClick={handleShowSavedInFolder}
      className={`absolute bottom-[var(--control-embedded-inset)] m-0 ${menu ? "right-[calc(var(--control-embedded-inset)+1.75rem)]" : "right-[var(--control-embedded-inset)]"}`}
    >
      <FolderOpen size={16} />
    </MessageAttachmentAction>
  ) : null;

  // The primary affordance icon is decorative: the whole card already carries
  // the click action, so it renders the RUI action recipe on a plain div
  // instead of nesting a real button inside the card button. The secondary
  // download (audio) is a real action with its own click handler.
  const affordanceIcon = affordance === "download" ? (
    savedFolderButton ? (
      // The room Show in folder is drawn in, over the card.
      <MessageAttachmentAction render={<div />} aria-hidden="true" data-message-affordance="attachment-folder-slot" />
    ) : (
      <MessageAttachmentAction
        render={<div />}
        aria-hidden="true"
        data-message-affordance={showSaved ? "file-saved" : affordanceName ?? "file-download"}
      >
        {downloadMark}
      </MessageAttachmentAction>
    )
  ) : affordance === "preview" ? (
    <MessageAttachmentAction
      render={<div />}
      aria-hidden="true"
      data-message-affordance={affordanceName ?? "file-preview"}
    >
      <Eye size={16} />
    </MessageAttachmentAction>
  ) : null;


  const card = (
    <MessageAttachmentCard
      ref={cardRef}
      render={disabled ? <div /> : <button type="button" />}
      onClick={disabled ? undefined : primaryClick}
      aria-busy={loading || (downloading && affordance === "download") ? "true" : undefined}
      aria-label={primaryLabel ?? ariaLabel ?? attachment.filename}
      className={`${COMPACT_CHIP_LAYOUT}${stateClassName ? ` ${stateClassName}` : ""}`}
    >
      <MessageAttachmentTitle
        data-message-affordance="attachment-text-slot"
        className="min-w-0 overflow-hidden"
      >
        <span className="flex min-w-0 max-w-full items-center gap-1.5">
          <AttachmentTypeBadge
            filename={attachment.filename}
            data-message-affordance="attachment-type-badge"
          />
          <TruncatedTooltip
            content={attachment.filename}
            affordance="attachment-filename"
            className="block min-w-0 max-w-full flex-1 truncate"
          >
            {attachment.filename}
          </TruncatedTooltip>
        </span>
      </MessageAttachmentTitle>
      {summary ? (
        <MessageAttachmentSummary
          data-message-affordance="attachment-summary-slot"
          className="flex min-w-0 max-w-full overflow-hidden"
        >
          <TruncatedTooltip
            content={summary}
            affordance="attachment-summary-text"
            className="inline-flex min-w-0 max-w-full flex-1 items-center gap-1.5 overflow-hidden truncate"
          >
            {summary}
          </TruncatedTooltip>
        </MessageAttachmentSummary>
      ) : null}
      <MessageAttachmentMeta>
        {meta}
        {/* Scoped attachment-comment count (MVP §5): rendered inside the
            existing meta line — text-language badge, no new chip layer.
            Suppressed for pdf/image: those surfaces have no comment
            entry (descoped, cindyz 6/11), so a count would dead-end. */}
        {(attachment.commentCount ?? 0) > 0
          && !attachment.mimeType?.startsWith("image/")
          && attachment.mimeType?.split(";")[0]?.trim().toLowerCase() !== "application/pdf" ? (
          <span data-message-affordance="attachment-comment-count" className="inline-flex items-center gap-1 pl-1">
            {meta ? <span>·</span> : null}
            <CommentIcon width={12} height={12} className="shrink-0" />
            {attachment.commentCount}
          </span>
        ) : null}
        <MessageAttachmentMetaEnd>
          {loading ? null : isOptimistic ? (
            <Spinner size="sm" aria-label={formatMessage({ id: "common.loadingLabel" })} />
          ) : (
            <>
              {percent && downloading ? (
                <span data-message-affordance="attachment-download-percent" className="tabular-nums">{percent}</span>
              ) : null}
              {secondaryDownload ? (
                <MessageAttachmentAction
                  data-message-affordance={secondaryDownload.affordanceName ?? "file-download"}
                  aria-label={downloading && cancel ? cancelLabel : saved && !downloading ? showInFolderLabel : secondaryDownload.label}
                  onClick={handleSecondaryDownload}
                  aria-busy={downloading ? "true" : undefined}
                >
                  {saved && !downloading ? <FolderOpen size={16} /> : downloadMark}
                </MessageAttachmentAction>
              ) : null}
              {affordanceIcon}
              {/* The room the menu trigger is drawn in, over the card. */}
              {menu ? <MessageAttachmentAction render={<div />} aria-hidden="true" data-message-affordance="attachment-menu-slot" /> : null}
            </>
          )}
        </MessageAttachmentMetaEnd>
      </MessageAttachmentMeta>
      {loading ? loadingBar : null}
      </MessageAttachmentCard>
  );
  // Only Raft Desktop finds saved files (findSaved): elsewhere a card without a menu stays its own root.
  if (!menu && !(primaryIsDownload && typeof desktopDownloads()?.findSaved === "function")) return card;
  // One root whatever the state: swapping it as `loading` flips (or the file is
  // found saved) would remount the card and drop keyboard focus. The menu waits
  // out loading and upload.
  return (
    <div className="relative inline-flex shrink-0">
      {card}
      {isOptimistic || loading ? null : savedFolderButton}
      {isOptimistic || loading ? null : menu}
    </div>
  );
}
