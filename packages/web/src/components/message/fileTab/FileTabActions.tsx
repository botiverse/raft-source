import { useCallback } from "react";
import { useIntl } from "react-intl";
import { PanelAction, PanelActions, PanelHeader, PanelHeaderContent, useLocated } from "@botiverse/raft-ui";
import { CommentIcon } from "@botiverse/ricons";
import { Check, Copy, Download } from "lucide-react";

import { useCopyText } from "../../../hooks/useCopyText";
import AttachmentTooltip from "../attachmentTooltip";
import { DownloadProgressMark } from "../DownloadProgressMark";
import { useAttachmentDownload } from "../downloadAttachment";
import { useFileTab } from "./fileTabContext";

/**
 * A file tab's row: today's viewer head (FileViewerHeader) without the file's name and Close, which the tab has:
 * Comments where the file has them, Copy where the body is text, Download, in that order, as raft-ui PanelActions.
 * Opened again (`located`, the tab's openSeq), the row takes the located cue (QA F1): a file's view doesn't move on an
 * open as a task's, a page's or an Artifact's does, and the selected tab doesn't paint it ("stronger marks win"), so
 * the row above the file says where the open landed. Not the body: a document's pane and an HTML file's frame (in the
 * fixed frame layer) cover it.
 */
export function FileTabActions({ located = null }: { located?: number | null }) {
  const { formatMessage } = useIntl();
  const isLocated = useLocated(located);
  const { load, commentsHeader, download, attachment } = useFileTab();
  const { downloading, progress, cancel } = useAttachmentDownload(attachment.id);
  const view = load.state === "ready" ? load.view : null;
  const copyText = view?.kind === "document"
    ? view.preview.kind === "text" ? view.preview.text : view.preview.kind === "markdown" ? view.preview.markdown : undefined
    : undefined;
  const copy = useCopyText({ resetKey: copyText });
  const onCopy = useCallback(() => {
    if (copyText) void copy.copyText(copyText).catch(() => {});
  }, [copy, copyText]);
  const downloadLabel = formatMessage({ id: downloading && cancel ? "common.lightbox.cancelDownload" : "common.lightbox.download" });
  const copyLabel = formatMessage({ id: "common.lightbox.copy" });
  const { commentsLabel, commentsOpen, commentsAffordance, onToggleComments } = commentsHeader;
  return (
    <PanelHeader data-testid="file-tab-tool-row" data-located={isLocated ? "" : undefined}>
      <PanelHeaderContent />
      <span className="sr-only" aria-live="polite">{copy.copied ? formatMessage({ id: "common.lightbox.copied" }) : ""}</span>
      <PanelActions>
        {onToggleComments ? (
          <AttachmentTooltip content={commentsLabel}>
            <PanelAction
              onClick={onToggleComments}
              aria-label={commentsLabel}
              aria-pressed={commentsOpen}
              data-comments-open={commentsOpen ? "true" : "false"}
              data-message-affordance={commentsAffordance}
            >
              <CommentIcon aria-hidden="true" />
            </PanelAction>
          </AttachmentTooltip>
        ) : null}
        {copyText ? (
          <AttachmentTooltip content={copyLabel}>
            <PanelAction onClick={onCopy} aria-label={copyLabel} data-testid="file-tab-copy">
              {copy.copied ? <Check aria-hidden="true" /> : <Copy aria-hidden="true" />}
            </PanelAction>
          </AttachmentTooltip>
        ) : null}
        <AttachmentTooltip content={downloadLabel}>
          <PanelAction onClick={downloading && cancel ? cancel : download} aria-label={downloadLabel} aria-busy={downloading ? "true" : undefined} data-testid="file-tab-download">
            {downloading ? <DownloadProgressMark progress={progress} size={16} /> : <Download aria-hidden="true" />}
          </PanelAction>
        </AttachmentTooltip>
      </PanelActions>
    </PanelHeader>
  );
}
