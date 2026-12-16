import { useCallback } from "react";
import { useIntl } from "react-intl";
import { Download, FolderOpen, ListX, RotateCw, SquareArrowOutUpRight, X } from "lucide-react";
import {
  Button,
  Dialog,
  DialogBody,
  DialogClose,
  DialogContent,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  EmptyState,
  EmptyStateContent,
  EmptyStateIcon,
  EmptyStateTitle,
  ListRow,
  ListRowBody,
  ListRowSubtitle,
  ListRowTitle,
  Progress,
  ProgressIndicator,
  ProgressTrack,
  ScrollArea,
  Spinner,
} from "@botiverse/raft-ui";
import type { DesktopDownloadEntry } from "@botiverse/raft-shared";
import type { MessageId } from "../../i18n/messages/en";
import { downloadSizeText } from "../../components/DesktopDownloadToasts";
import { AttachmentTypeBadge } from "../../components/message/AttachmentTypeBadge";
import { downloadAttachmentById } from "../../components/message/downloadAttachment";
import Tooltip from "../../components/ui/Tooltip";
import { useTimeFormatter } from "../../hooks/useTimeFormatter";
import { getDesktopBridge } from "../../utils/desktopBridge";
import { desktopDownloads, revealDownload } from "../../utils/desktopDownloads";
import { attachmentIdOfKey, closeDownloadsPanel, useDownloadsPanel } from "./downloadsPanelStore";

// The Downloads panel (#triage:#786, as Slack's and the browsers' downloads lists): every file Raft Desktop saved or
// is saving, newest first, kept across restarts. A `size="lg"` Dialog (DS Dialog: a list with several columns) with
// one row per download: its type, its name, and a line that says where it is (how far it has got, its size and when,
// failed, cancelled, or moved or deleted), with the row's actions as ghost icon buttons at its end (DS Lists: hover
// actions are ghost `icon-sm`; shown at rest here, since a row in this list exists for its actions):
// - running: Cancel;
// - finished and still there: Open (a type the app opens), Show in folder, Remove from list;
// - failed or cancelled: Try again (an attachment, which the web can download again), Remove from list;
// - moved or deleted: Remove from list.
// Clear all takes every download that has ended off the list (never the files). Main acts by id only.

function showInFolderLabelId(platform: string | undefined): MessageId {
  return platform === "darwin" ? "message.attachment.showInFinder" : "message.attachment.showInFolder";
}

function RowAction({ label, onClick, children, testId }: { label: string; onClick: () => void; children: React.ReactNode; testId: string }) {
  return (
    <Tooltip content={label}>
      <Button variant="ghost" size="icon-sm" aria-label={label} onClick={onClick} data-testid={testId}>
        {children}
      </Button>
    </Tooltip>
  );
}

function DownloadRow({ entry }: { entry: DesktopDownloadEntry }) {
  const { formatMessage, formatNumber } = useIntl();
  const { formatShortDateTime } = useTimeFormatter();
  const downloads = desktopDownloads();
  const file = entry.filename;
  const running = entry.phase === "progressing";
  const there = entry.phase === "completed" && !entry.missing;
  const attachmentId = attachmentIdOfKey(entry.key);
  const known = entry.totalBytes > 0;
  const size = (bytes: number) => downloadSizeText(bytes, formatMessage, formatNumber);

  const cancel = useCallback(() => downloads?.cancel?.(entry.id), [downloads, entry.id]);
  const open = useCallback(() => void downloads?.open(entry.id), [downloads, entry.id]);
  // Not silent when the file is gone (#customer-support:#294): revealDownload says so.
  const show = useCallback(() => {
    if (downloads) void revealDownload(downloads, entry.id);
  }, [downloads, entry.id]);
  const clear = useCallback(() => downloads?.clear?.(entry.id), [downloads, entry.id]);
  // The attachment's address is asked of this page's server: one saved from another server's page (the list is the
  // window's) may not be found here, and then downloadAttachmentById's own "Couldn't download" toast says so.
  const retry = useCallback(() => {
    if (attachmentId) void downloadAttachmentById({ id: attachmentId, filename: file });
  }, [attachmentId, file]);

  let status: string;
  if (running) {
    status = known
      ? formatMessage({ id: "desktop.download.progress" }, { received: size(Math.min(entry.receivedBytes, entry.totalBytes)), total: size(entry.totalBytes) })
      : size(entry.receivedBytes);
  } else if (entry.phase === "completed") {
    status = entry.missing
      ? formatMessage({ id: "downloads.panel.missing" })
      : [entry.totalBytes > 0 ? size(entry.totalBytes) : null, entry.endedAt ? formatShortDateTime(entry.endedAt) : null].filter(Boolean).join(" · ");
  } else {
    status = formatMessage({ id: entry.phase === "cancelled" ? "downloads.panel.cancelled" : "downloads.panel.failed" });
  }

  return (
    <ListRow
      cell
      interactive={false}
      render={<li />}
      data-testid="downloads-panel-row"
      data-download-id={entry.id}
      data-phase={entry.phase}
      data-missing={entry.missing ? "true" : undefined}
    >
      <AttachmentTypeBadge filename={file} />
      <ListRowBody>
        <ListRowTitle>{file}</ListRowTitle>
        <ListRowSubtitle className="tabular-nums" data-testid="downloads-panel-status">{status}</ListRowSubtitle>
        {running ? (
          known ? (
            <Progress
              value={Math.min(100, (entry.receivedBytes / entry.totalBytes) * 100)}
              aria-label={formatMessage({ id: "desktop.download.downloading" }, { file })}
              size="sm"
              className="mt-1"
            >
              <ProgressTrack>
                <ProgressIndicator />
              </ProgressTrack>
            </Progress>
          ) : (
            <Spinner size="xs" aria-label={formatMessage({ id: "desktop.download.downloading" }, { file })} />
          )
        ) : null}
      </ListRowBody>
      <div className="flex shrink-0 items-center gap-1">
        {running && downloads?.cancel ? (
          <RowAction label={formatMessage({ id: "message.attachment.cancelDownload" }, { filename: file })} onClick={cancel} testId="downloads-panel-cancel">
            <X aria-hidden="true" />
          </RowAction>
        ) : null}
        {!running && entry.phase !== "completed" && attachmentId ? (
          <RowAction label={formatMessage({ id: "downloads.panel.retry" }, { file })} onClick={retry} testId="downloads-panel-retry">
            <RotateCw aria-hidden="true" />
          </RowAction>
        ) : null}
        {there && entry.openable ? (
          <RowAction label={formatMessage({ id: "message.attachment.openFile" }, { filename: file })} onClick={open} testId="downloads-panel-open">
            <SquareArrowOutUpRight aria-hidden="true" />
          </RowAction>
        ) : null}
        {there ? (
          <RowAction label={formatMessage({ id: showInFolderLabelId(getDesktopBridge()?.platform) }, { filename: file })} onClick={show} testId="downloads-panel-show">
            <FolderOpen aria-hidden="true" />
          </RowAction>
        ) : null}
        {!running && downloads?.clear ? (
          <RowAction label={formatMessage({ id: "downloads.panel.remove" }, { file })} onClick={clear} testId="downloads-panel-clear">
            <ListX aria-hidden="true" />
          </RowAction>
        ) : null}
      </div>
    </ListRow>
  );
}

/** Mounted once (AppProviders); renders only while open. */
export function DownloadsPanel() {
  const { formatMessage } = useIntl();
  const { open, entries } = useDownloadsPanel();
  const handleOpenChange = useCallback((next: boolean) => {
    if (!next) closeDownloadsPanel();
  }, []);
  const clearAll = useCallback(() => desktopDownloads()?.clear?.(null), []);
  if (!open) return null;
  const ended = entries?.some((entry) => entry.phase !== "progressing") ?? false;
  return (
    <Dialog open onOpenChange={handleOpenChange}>
      <DialogContent size="lg" data-testid="downloads-panel">
        <DialogHeader>
          <DialogTitle>{formatMessage({ id: "downloads.panel.title" })}</DialogTitle>
          <DialogClose aria-label={formatMessage({ id: "common.confirm.closeDialog" })} />
        </DialogHeader>
        <DialogBody className="p-0">
          {entries === null ? (
            <div className="flex h-40 items-center justify-center">
              <Spinner size="md" aria-label={formatMessage({ id: "common.loadingLabel" })} />
            </div>
          ) : entries.length === 0 ? (
            <EmptyState data-testid="downloads-panel-empty">
              <EmptyStateContent>
                <EmptyStateIcon>
                  <Download aria-hidden="true" />
                </EmptyStateIcon>
                <EmptyStateTitle>{formatMessage({ id: "downloads.panel.emptyTitle" })}</EmptyStateTitle>
              </EmptyStateContent>
            </EmptyState>
          ) : (
            <ScrollArea className="max-h-[min(60vh,480px)]">
              <ul className="flex flex-col gap-0.5 py-2" aria-label={formatMessage({ id: "downloads.panel.title" })}>
                {entries.map((entry) => <DownloadRow key={entry.id} entry={entry} />)}
              </ul>
            </ScrollArea>
          )}
        </DialogBody>
        {ended && desktopDownloads()?.clear ? (
          <DialogFooter>
            <Button variant="ghost" size="lg" onClick={clearAll} data-testid="downloads-panel-clear-all">
              {formatMessage({ id: "downloads.panel.clearAll" })}
            </Button>
          </DialogFooter>
        ) : null}
      </DialogContent>
    </Dialog>
  );
}
