import { useCallback, useEffect, useId, useState } from "react";
import type { ReactNode } from "react";
import { useIntl } from "react-intl";

import { FrameSlot, HostedFramePortal, useFrameHost } from "../../layout/frameHost";
import CrossOriginPdfFrame from "../../ui/CrossOriginPdfFrame";
import {
  AudioPreviewBody,
  CsvPreviewPane,
  HtmlPreviewBody,
  MarkdownPreviewPane,
  TextPreviewPane,
  XlsxPreviewPane,
} from "../attachmentPreviewSurfaces";
import { VideoPreviewBody } from "../video/VideoPreviewBody";
import { useFileTab } from "./fileTabContext";
import { isRasterOnlyImageMimeType, pickAttachmentPreviewUrl, refreshInlineAttachmentEntry } from "../inlineAttachmentUrlCache";
import { useImageSrcRefetchOnce } from "../useImageSrcRefetchOnce";
import type { RefetchAttachmentImageSrc } from "../useImageSrcRefetchOnce";

function FileTabImage({ fileId, mimeType, initialUrl, filename }: {
  fileId: string;
  mimeType: string;
  initialUrl: string;
  filename: string;
}) {
  const [refreshed, setRefreshed] = useState<{ id: string; url: string } | null>(null);
  const effectiveUrl = refreshed?.id === fileId ? refreshed.url : initialUrl;
  const refetch = useCallback<RefetchAttachmentImageSrc>(async (attachmentId) => {
    const entry = await refreshInlineAttachmentEntry(attachmentId);
    const rasterOnly = isRasterOnlyImageMimeType(mimeType);
    const nextUrl = rasterOnly
      ? pickAttachmentPreviewUrl(entry, { rasterOnly: true, preferRasterPreview: true })
      : (entry?.url ?? null);
    if (!nextUrl) return false;
    setRefreshed({ id: attachmentId, url: nextUrl });
    return true;
  }, [mimeType]);
  const image = useImageSrcRefetchOnce(fileId, effectiveUrl, refetch);
  return (
    <div className="flex h-full w-full items-center justify-center overflow-hidden bg-layer-sidebar p-4">
      <img
        key={image.imgKey}
        src={effectiveUrl}
        alt={filename}
        className={`max-h-full max-w-full object-contain ${image.refetching ? "invisible" : ""}`}
        onError={image.onError}
        data-testid="file-tab-image"
      />
    </div>
  );
}

/**
 * A frame's body (a PDF, an HTML file) in the fixed layer (FrameHost): moving the tab, splitting, maximizing never
 * reload it. One FrameHost unloaded (past its 8 hidden) loads its preview again once it is shown, not before (a fresh
 * frame while hidden would count against the 8 again): its address expires.
 */
function FixedFrame({ visible, children }: { visible: boolean; children: ReactNode }) {
  const frameHost = useFrameHost();
  const { reload } = useFileTab();
  const id = `file-tab:${useId()}`;
  const [evicted, setEvicted] = useState(false);
  const onEvict = useCallback(() => setEvicted(true), []);
  useEffect(() => {
    // TabState.visible is how the shell tells the module it is shown: no event of this module's to move it to.
    // oxlint-disable-next-line react-doctor/no-event-handler -- see above
    if (evicted && visible) reload();
  }, [evicted, reload, visible]);
  if (frameHost === null) return <>{children}</>;
  return (
    <>
      <FrameSlot id={id} className="size-full" data-testid="file-tab-frame-slot" />
      <HostedFramePortal id={id} onEvict={onEvict}>{children}</HostedFramePortal>
    </>
  );
}

/** A file tab's body: today's viewer body for its kind, with its comments (useAttachmentPreviewChrome), in the pane. */
export function FileTabBody({ visible }: { visible: boolean }) {
  const { formatMessage } = useIntl();
  const { load, body, ref, download } = useFileTab();
  if (load.state !== "ready") return null;
  const { view } = load;
  const filename = ref.file.filename;
  const commentsEnabled = Boolean(ref.hostMessage);
  let content;
  switch (view.kind) {
    case "document": {
      const { preview, truncated } = view;
      content = preview.kind === "csv" ? <CsvPreviewPane preview={preview} truncated={truncated} />
        : preview.kind === "xlsx" ? <XlsxPreviewPane preview={preview} truncated={truncated} />
        : preview.kind === "markdown" ? (
          <MarkdownPreviewPane
            markdown={preview.markdown}
            truncated={truncated}
            previewByteLength={preview.previewByteLength}
            sourceByteLength={preview.sourceByteLength}
            onDownload={download}
            inPane
          />
        )
        : preview.kind === "text" ? <TextPreviewPane text={preview.text} truncated={truncated} />
        : (
          <FixedFrame visible={visible}>
            <CrossOriginPdfFrame title={formatMessage({ id: "message.messageItem.pdfPreviewTitle" }, { filename })} src={view.url ?? ""} className="h-full w-full border-0 bg-sticker-paper" />
          </FixedFrame>
        );
      break;
    }
    case "html":
      content = (
        <FixedFrame visible={visible}>
          <HtmlPreviewBody url={view.url} filename={filename} commentsEnabled={commentsEnabled} />
        </FixedFrame>
      );
      break;
    case "video":
      content = <VideoPreviewBody url={view.url} filename={filename} commentsEnabled={commentsEnabled} attachmentId={commentsEnabled ? ref.fileId : null} fileId={ref.fileId} />;
      break;
    case "audio":
      content = (
        <div className="flex h-full w-full items-center justify-center bg-layer-sidebar p-4">
          <AudioPreviewBody filename={filename} url={view.url} />
        </div>
      );
      break;
    case "image":
      content = <FileTabImage fileId={ref.fileId} mimeType={ref.file.mimeType} initialUrl={view.url} filename={filename} />;
      break;
  }
  return <div className="flex min-h-0 min-w-0 flex-1 flex-col" data-testid="file-tab-body">{body(content)}</div>;
}
