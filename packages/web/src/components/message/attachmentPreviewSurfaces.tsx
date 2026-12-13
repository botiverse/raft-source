import {
  Button,
  Card,
  CodeBlock,
  CodeBlockBody,
  LOCATED_MS,
  ScrollArea,
  Spinner,
  TableScroll,
  Tabs,
  TabsLabel,
  TabsList,
  TabsTab,
} from "@botiverse/raft-ui";
import CloseButton from "../ui/CloseButton";
import { useCallback, useContext, useEffect, useMemo, useRef, useState } from "react";
import type { MouseEvent as ReactMouseEvent, PointerEvent as ReactPointerEvent, ReactNode } from "react";
import { Music, X } from "lucide-react";
import { useIntl } from "react-intl";
import Banner from "../ui/Banner";
import { XlsxPreviewEmpty } from "./XlsxPreviewEmpty";
import SandboxedPreviewFrame from "../ui/SandboxedPreviewFrame";
import CrossOriginPdfFrame from "../ui/CrossOriginPdfFrame";
import MarkdownContent from "../markdown/MarkdownContent";
import { createMarkdownOutlineHeadingComponents, extractMarkdownOutline, MarkdownOutlineNav } from "../markdown/MarkdownOutline";
import AttachmentTooltip from "./attachmentTooltip";
import { registerHtmlRegionJumpHandler } from "./attachmentCommentAnchors";
import type { StoredAnchor } from "./attachmentCommentAnchors";
import {
  ATTACHMENT_PREVIEW_EXTERNAL_LINK_COOLDOWN_MS,
  validateAttachmentPreviewExternalLink,
} from "./attachmentPreviewExternalLink";
import LeavingRaftMark from "../ui/LeavingRaftMark";
import type { AttachmentPreviewExternalLink } from "./attachmentPreviewExternalLink";
import { VideoPreviewBody } from "./video/VideoPreviewBody";
import { useAttachmentPreviewBridge } from "./attachmentPreviewBridge";
import { frameActivation, openLinkFromFrame } from "../../features/webPreview/frameLinks";
import { useOwnerWindow } from "../../utils/ownerDocument";
import type { DocumentAttachmentPreview } from "./attachmentPreview";
import { formatFileSizeBytes } from "../../utils/fileSizePresentation";
import { mediaControlsCrashGuardProps } from "../../utils/desktopMediaControls";
import { FileViewerHeader, FileViewerShell } from "../FileViewerShell";
import { INLINE_AUDIO_PREVIEW_CARD_CLASS } from "./attachmentPreviewLabels";
import { attachmentCommentSurface, PreviewCommentModeContext, useAttachmentPreviewChrome } from "./attachmentPreviewChrome";
import type { PreviewCommentsContext } from "./attachmentPreviewChrome";

/**
 * Attachment preview surfaces, extracted from MessageItem.
 *
 * These lived inside MessageItem, which is why only a message could open a
 * document preview: the forward composer could not reach them and silently
 * downloaded instead. Housing them here lets every surface open the SAME
 * preview rather than growing a second implementation.
 */

export { DOCUMENT_PREVIEW_LABEL_ID, INLINE_AUDIO_PREVIEW_CARD_CLASS } from "./attachmentPreviewLabels";

export function AttachmentPreviewShell({
  filename,
  onClose,
  onDownload,
  layout = "fill",
  comments,
  commentsSurface = "panel",
  copyText,
  onCopyError,
  children,
}: {
  filename: string;
  onClose: () => void;
  onDownload: () => void;
  /** Text the pane is showing, when it is copyable; the header then offers RUI's copy action. */
  copyText?: string;
  /** Called when that copy attempt fails; the host decides how to surface it. */
  onCopyError?: (error: Error) => void;
  // Markdown previews open in the lightbox's document mode: one page-length
  // body scrolls, so Chrome's native find-in-page brings off-screen matches
  // into view.
  layout?: "fill" | "browser-find";
  /** When set, the shell offers the attachment comments (MVP §5). */
  comments?: PreviewCommentsContext;
  /**
   * How those comments show: in the margin beside the document, or in the
   * side panel ({@link attachmentCommentSurface} decides per preview kind).
   */
  commentsSurface?: "margin" | "panel" | "video";
  children: ReactNode;
}) {
  const chrome = useAttachmentPreviewChrome({ layout, comments, commentsSurface });
  const browserFindLayout = layout === "browser-find";
  return (
    <FileViewerShell
      onClose={onClose}
      layout={browserFindLayout ? "document" : "contained"}
      data-testid={browserFindLayout ? "attachment-preview-browser-find-scroll" : undefined}
      aria-label={filename}
      overlay={chrome.overlay}
      header={(
        <FileViewerHeader
          filename={filename}
          {...chrome.commentsHeader}
          copyText={copyText}
          onCopyError={onCopyError}
          onDownload={onDownload}
          onClose={onClose}
        />
      )}
    >
      {chrome.body(children)}
    </FileViewerShell>
  );
}

export function CsvPreviewPane({ preview, truncated }: { preview: Extract<DocumentAttachmentPreview, { kind: "csv" }>; truncated: boolean }) {
  const { formatMessage } = useIntl();
  return (
    // No nested vertical scroller (browser-find layout) — see TextPreviewPane.
    <div className="w-full bg-layer-sidebar p-4 font-mono text-mono-meta text-foreground">
      <div className="mb-2 flex items-center justify-between gap-3 text-foreground-hint">
        <span>{formatMessage({ id: "message.messageItem.csvPreview" })}</span>
        <span>{truncated ? formatMessage({ id: "message.messageItem.csvRowsFirst" }, { count: preview.rows.length }) : formatMessage({ id: "message.messageItem.csvRows" }, { count: preview.rowCount })}{formatMessage({ id: "message.messageItem.csvColumns" }, { count: preview.columnCount })}</span>
      </div>
      {/* Horizontal-only TableScroll (raft-ui) in the card: wide tables pan sideways, the
          vertical axis flows into the document scroll so ⌘F reaches every
          row. Known trade-off: the sticky thead pins to this area (a scroll
          container), not the viewport — wide-table panning beats a pinned header. */}
      <Card><TableScroll overscroll="auto" role="region" aria-label={formatMessage({ id: "message.messageItem.csvPreview" })}>
        <table className="min-w-full border-collapse bg-layer-card">
          <thead className="sticky top-0 z-sticky bg-fill-muted">
            <tr>
              {preview.headers.map((header, index) => (
                <th key={`${header}-${index}`} className="max-w-[220px] border border-line-hairline px-2 py-1 text-left font-bold">
                  <AttachmentTooltip content={header}><span className="block truncate">{header || formatMessage({ id: "message.messageItem.columnFallback" }, { index: index + 1 })}</span></AttachmentTooltip>
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            {preview.rows.map((row, rowIndex) => (
              <tr key={rowIndex} data-anchor-row={rowIndex + 1} className="odd:bg-fill-muted/50">
                {preview.headers.map((_, columnIndex) => {
                  const value = row[columnIndex] ?? "";
                  return (
                    <td key={columnIndex} className="max-w-[220px] border border-line-hairline px-2 py-1 align-top">
                      <AttachmentTooltip content={value}><span className="block truncate">{value}</span></AttachmentTooltip>
                    </td>
                  );
                })}
              </tr>
            ))}
          </tbody>
        </table>
      </TableScroll></Card>
      <div className="mt-2 text-foreground-hint">
        {truncated
          ? formatMessage({ id: "message.messageItem.csvTruncatedPerf" }, { count: preview.rows.length })
          : formatMessage({ id: "message.messageItem.csvShowingOf" }, { shown: preview.rows.length, total: preview.rowCount })}
      </div>
    </div>
  );
}

export function XlsxPreviewPane({ preview, truncated }: { preview: Extract<DocumentAttachmentPreview, { kind: "xlsx" }>; truncated: boolean }) {
  const { formatMessage } = useIntl();
  const [activeSheet, setActiveSheet] = useState(0);
  // Declared before the !selected early return: hooks must not trail it.
  const handleSheetChange = useCallback((next: string) => setActiveSheet(Number(next)), []);
  const selected = preview.sheets[Math.min(activeSheet, Math.max(0, preview.sheets.length - 1))];
  if (!selected) {
    return <XlsxPreviewEmpty className="bg-layer-sidebar" />;
  }
  const sheetTruncated = truncated || selected.truncated;
  const isEmpty = selected.headers.length === 0 && selected.rows.length === 0;
  return (
    <div className="w-full bg-layer-sidebar p-4 font-mono text-mono-meta text-foreground">
      <div className="mb-3 flex flex-wrap items-center justify-between gap-3 text-foreground-hint">
        <span>{formatMessage({ id: "message.messageItem.xlsxPreview" })}</span>
        <span>{formatMessage({ id: "message.messageItem.xlsxSheets" }, { count: preview.sheetCount })}</span>
      </div>
      {preview.sheets.length > 1 ? (
        <Tabs<string>
          value={String(activeSheet)}
          onValueChange={handleSheetChange}
          // TabsList scrolls its own row when the sheets don't fit.
          className="mb-3 min-w-0 max-w-full"
        >
          <TabsList aria-label={formatMessage({ id: "message.messageItem.xlsxSheetTabs" })}>
            {preview.sheets.map((sheet, index) => (
              <TabsTab
                key={`${sheet.name}-${index}`}
                value={String(index)}
              >
                <TabsLabel>{sheet.name || formatMessage({ id: "message.messageItem.xlsxUnnamedSheet" }, { index: index + 1 })}</TabsLabel>
              </TabsTab>
            ))}
          </TabsList>
        </Tabs>
      ) : null}
      {isEmpty ? (
        <XlsxPreviewEmpty />
      ) : (
        <Card><TableScroll overscroll="auto" role="region" aria-label={formatMessage({ id: "message.messageItem.xlsxPreview" })}>
          <table className="min-w-full border-collapse bg-layer-card">
            <thead className="sticky top-0 z-sticky bg-fill-muted"><tr>{selected.headers.map((header, index) => (
              <th key={`${header}-${index}`} className="max-w-[220px] border border-line-hairline px-2 py-1 text-left font-bold"><AttachmentTooltip content={header}><span className="block truncate">{header || formatMessage({ id: "message.messageItem.columnFallback" }, { index: index + 1 })}</span></AttachmentTooltip></th>
            ))}</tr></thead>
            <tbody>{selected.rows.map((row, rowIndex) => (
              <tr key={rowIndex} data-anchor-row={rowIndex + 1} className="odd:bg-fill-muted/50">
                {selected.headers.map((_, columnIndex) => { const value = row[columnIndex] ?? ""; return <td key={columnIndex} className="max-w-[220px] border border-line-hairline px-2 py-1 align-top"><AttachmentTooltip content={value}><span className="block truncate">{value}</span></AttachmentTooltip></td>; })}
              </tr>
            ))}</tbody>
          </table>
        </TableScroll></Card>
      )}
      <div className="mt-2 text-foreground-hint">
        {sheetTruncated
          ? formatMessage({ id: "message.messageItem.xlsxTruncated" }, { count: selected.rows.length })
          : formatMessage({ id: "message.messageItem.xlsxShowingOf" }, { shown: selected.rows.length, total: selected.rowCount })}
      </div>
    </div>
  );
}

export function MarkdownPreviewPane({
  markdown,
  truncated,
  previewByteLength,
  sourceByteLength,
  onDownload,
  inPane = false,
}: {
  markdown: string;
  truncated: boolean;
  /** Bytes of the file the preview shows; set by the server when it cut. */
  previewByteLength?: number;
  /** The whole file's size in bytes, alongside previewByteLength. */
  sourceByteLength?: number;
  /** Download of the full file, offered from the truncation notice. */
  onDownload?: () => void;
  /**
   * In a workspace file tab's pane (#proj-workspace:#487), not the lightbox's page: its two columns (the outline
   * beside the document) and its padding follow the pane's width, not the window's.
   */
  inPane?: boolean;
}) {
  // Visual styling delegated to MarkdownContent so attachment preview shares
  // chat-body markdown primitives. The preview wrapper owns only the Slock
  // landing/blog-style reading shell: card, measure, and page padding.
  // stdrc 2026-05-08 #proj-uiux:6110c1ce (task #137).
  //
  // The server previews at most MARKDOWN_PREVIEW_BYTE_LIMIT of a file, cut at
  // its last whole line, and returns `truncated: true` with the sizes when the
  // file is larger (task #164; before it, a markdown file over ~64 KB was
  // refused and the click silently downloaded it). A truncated preview must
  // visibly declare its boundary — how much it shows, and that find-in-page
  // stops there — so absent matches read as "not in this preview", not "not
  // in this file" (#proj-uiux task #269, cindyz), and it offers the download
  // right there.
  const { formatMessage } = useIntl();
  const outline = useMemo(() => extractMarkdownOutline(markdown), [markdown]);
  const headingComponents = useMemo(
    () => createMarkdownOutlineHeadingComponents(outline),
    [outline],
  );

  return (
    <div className={inPane ? "@container min-h-full w-full overflow-x-clip bg-layer-sidebar px-4 py-6 @3xl:px-8 @3xl:py-10" : "min-h-[calc(100dvh-56px)] w-full max-w-[100dvw] overflow-x-clip bg-layer-sidebar px-4 py-8 md:px-8 md:py-10"}>
      <div className={inPane ? "mx-auto grid w-full max-w-3xl gap-6 @6xl:max-w-6xl @6xl:grid-cols-[16rem_minmax(0,48rem)] @6xl:items-start" : "mx-auto grid w-full max-w-3xl gap-6 xl:max-w-6xl xl:grid-cols-[16rem_minmax(0,48rem)] xl:items-start"}>
        <ScrollArea tabIndex={-1} overscroll="auto" className={inPane ? "hidden @6xl:block @6xl:self-start" : "hidden xl:sticky xl:top-10 xl:block xl:max-h-[calc(100dvh-7rem)] xl:self-start"}>
          <MarkdownOutlineNav outline={outline} />
        </ScrollArea>
        <div className="min-w-0">
          {truncated ? (
            // Info, not warning: a shortened preview is a fact about the
            // view, not a failure (the plain-text pane's "Truncated" is a
            // neutral hint for the same reason).
            <Banner
              intent="info"
              density="lg"
              className="mb-4"
              live={false}
              data-testid="markdown-preview-truncated"
              title={previewByteLength !== undefined && sourceByteLength !== undefined
                ? formatMessage(
                  { id: "message.messageItem.markdownTruncatedTitle" },
                  {
                    shown: formatFileSizeBytes(previewByteLength, formatMessage),
                    total: formatFileSizeBytes(sourceByteLength, formatMessage),
                  },
                )
                : formatMessage({ id: "message.messageItem.markdownTruncatedTitleUnsized" })}
              actions={onDownload ? (
                <Button type="button" size="md" variant="default" onClick={onDownload} data-testid="markdown-preview-truncated-download">
                  {formatMessage({ id: "message.messageItem.markdownTruncatedDownload" })}
                </Button>
              ) : undefined}
            >
              {formatMessage({ id: "message.messageItem.markdownTruncatedBody" })}
            </Banner>
          ) : null}
          <Card
            data-anchor-md-root=""
            className={inPane
              ? "max-w-full overflow-visible overflow-x-clip px-5 py-6 font-display text-body text-foreground @3xl:px-10 @3xl:py-12"
              : "max-w-full overflow-visible overflow-x-clip px-6 py-8 font-display text-body text-foreground md:px-10 md:py-12"}
          >
            <MarkdownContent
              source={markdown}
              density="document"
              enableMermaid
              components={headingComponents}
            />
          </Card>
        </div>
      </div>
    </div>
  );
}

export function TextPreviewPane({ text, truncated }: { text: string; truncated: boolean }) {
  const { formatMessage } = useIntl();
  return (
    // No nested vertical scroller (browser-find layout): the pane flows into
    // the document so native find can scroll the window to matches.
    <div className="w-full bg-layer-sidebar p-4">
      <div className="mb-2 flex items-center justify-between gap-3 font-mono text-mono-meta text-foreground-hint">
        <span>{formatMessage({ id: "message.messageItem.plainTextPreview" })}</span>
        {truncated ? <span>{formatMessage({ id: "message.messageItem.previewTruncated" })}</span> : null}
      </div>
      {/* Per-line elements (not one text node) so comment anchors can target
          and flash-highlight L<n> ranges (attachmentCommentAnchors). The
          preview is byte-capped server-side, so line count stays bounded.
          raft-ui's CodeBlock frame, but the lines wrap: a file in the viewer
          is read top to bottom, not scrolled sideways like a snippet. */}
      <CodeBlock className="my-0">
        <CodeBlockBody>
          <pre className="whitespace-pre-wrap break-words">
            {text.split(/\r?\n/).map((line, index) => (
              <div key={index} data-anchor-line={index + 1}>
                {line.length > 0 ? line : " "}
              </div>
            ))}
          </pre>
        </CodeBlockBody>
      </CodeBlock>
    </div>
  );
}

export function DocumentAttachmentPreviewModal({
  filename,
  preview,
  truncated,
  url,
  onClose,
  onDownload,
  comments,
  onCopyError,
}: {
  filename: string;
  preview: DocumentAttachmentPreview;
  truncated: boolean;
  url: string | null;
  onClose: () => void;
  onDownload: () => void;
  comments?: PreviewCommentsContext;
  onCopyError?: (error: Error) => void;
}) {
  const { formatMessage } = useIntl();
  return (
    <AttachmentPreviewShell
      filename={filename}
      onClose={onClose}
      onDownload={onDownload}
      onCopyError={onCopyError}
      // Only the kinds we hold as plain text: a PDF or a spreadsheet has no
      // meaningful clipboard payload, and markdown copies its source (what the
      // pane renders), not the rendered HTML.
      copyText={
        preview.kind === "text"
          ? preview.text
          : preview.kind === "markdown"
            ? preview.markdown
            : undefined
      }
      // browser-find layout for every format rendered directly into the DOM
      // (markdown #1849; text/csv extended per cindyz, task #38 thread):
      // native ⌘F cannot scroll nested overflow containers to matches, so
      // these contribute height to the document and the window scrolls. PDF
      // stays fill — its iframe is its own findable document.
      layout={preview.kind === "markdown" || preview.kind === "text" || preview.kind === "csv" || preview.kind === "xlsx" ? "browser-find" : "fill"}
      // PDF comments are descoped (cindyz 6/11): the native viewer sits in a
      // sandbox we can't bridge, so anchors are impossible and attachment-
      // level-only comments aren't worth the surface. Re-enable when a
      // controlled renderer (pdf.js) makes page+rect anchors honest.
      comments={preview.kind === "pdf" ? undefined : comments}
      commentsSurface={attachmentCommentSurface(preview.kind)}
    >
      {preview.kind === "csv" ? <CsvPreviewPane preview={preview} truncated={truncated} /> : null}
      {preview.kind === "xlsx" ? <XlsxPreviewPane preview={preview} truncated={truncated} /> : null}
      {preview.kind === "markdown" ? (
        <MarkdownPreviewPane
          markdown={preview.markdown}
          truncated={truncated}
          previewByteLength={preview.previewByteLength}
          sourceByteLength={preview.sourceByteLength}
          onDownload={onDownload}
        />
      ) : null}
      {preview.kind === "text" ? <TextPreviewPane text={preview.text} truncated={truncated} /> : null}
      {preview.kind === "pdf" ? (
        // Threat model: PDFs are uploaded by any human or agent, so the bytes
        // are attacker-controlled. The isolation boundary is the ORIGIN: the
        // PDF is served from the API / object-storage origin, never the app
        // origin, and CrossOriginPdfFrame refuses to render otherwise. It
        // carries no `sandbox` — Chromium's PDF viewer cannot run in any
        // sandboxed frame (task #91; supersedes the sandboxed shape from
        // #proj-frontend:8b1098b4 / the 2026-05-18 review, which rendered
        // chrome-error:// in Chrome and the desktop shell).
        <CrossOriginPdfFrame
          title={formatMessage({ id: "message.messageItem.pdfPreviewTitle" }, { filename })}
          src={url ?? ""}
          className="h-full w-full border-0 bg-sticker-paper"
        />
      ) : null}
    </AttachmentPreviewShell>
  );
}


export function HtmlAttachmentPreviewModal({
  filename,
  url,
  onClose,
  onDownload,
  comments,
}: {
  filename: string;
  url: string;
  onClose: () => void;
  onDownload: () => void;
  comments?: PreviewCommentsContext;
}) {
  return (
    <AttachmentPreviewShell filename={filename} onClose={onClose} onDownload={onDownload} comments={comments}>
      <HtmlPreviewBody url={url} filename={filename} commentsEnabled={Boolean(comments)} />
    </AttachmentPreviewShell>
  );
}

export function VideoAttachmentPreviewModal({
  filename,
  url,
  fileId,
  onClose,
  onDownload,
  comments,
}: {
  filename: string;
  url: string;
  /** The attachment, for its frame rate (comments or not). */
  fileId?: string | null;
  onClose: () => void;
  onDownload: () => void;
  comments?: PreviewCommentsContext;
}) {
  return (
    <AttachmentPreviewShell filename={filename} onClose={onClose} onDownload={onDownload} comments={comments} commentsSurface="video">
      <VideoPreviewBody url={url} filename={filename} commentsEnabled={Boolean(comments)} attachmentId={comments?.attachmentId ?? null} fileId={fileId ?? comments?.attachmentId ?? null} messageLink={comments?.messageLink} inPreview />
    </AttachmentPreviewShell>
  );
}

export function AudioAttachmentPreviewModal({
  filename,
  url,
  onClose,
  onDownload,
}: {
  filename: string;
  url: string;
  onClose: () => void;
  onDownload: () => void;
}) {
  return (
    <AttachmentPreviewShell filename={filename} onClose={onClose} onDownload={onDownload}>
      <div className="flex h-full w-full items-center justify-center bg-layer-sidebar p-4">
        <AudioPreviewBody filename={filename} url={url} />
      </div>
    </AttachmentPreviewShell>
  );
}

export function AudioPreviewBody({
  filename,
  url,
  actions,
  onError,
  variant = "modal",
}: {
  filename: string;
  url: string;
  actions?: ReactNode;
  onError?: () => void;
  variant?: "modal" | "inline";
}) {
  const { formatMessage } = useIntl();
  const inline = variant === "inline";
  return (
    <Card className={inline ? INLINE_AUDIO_PREVIEW_CARD_CLASS : "w-full max-w-xl p-4"}>
      <div className={`${inline ? "mb-2 gap-2" : "mb-3 gap-3"} flex items-center justify-between`}>
        <div className={`flex min-w-0 items-center ${inline ? "gap-2" : "gap-3"}`}>
          <div className={`flex shrink-0 items-center justify-center rounded-chip bg-fill-muted text-foreground-muted ${inline ? "size-8" : "size-9"}`}>
            <Music size={inline ? 16 : 18} />
          </div>
          <div className="min-w-0">
            <AttachmentTooltip content={filename}><div className="truncate text-callout font-semibold text-foreground">{filename}</div></AttachmentTooltip>
            <div className="font-mono text-mono-meta text-foreground-hint">{formatMessage({ id: "message.messageItem.audioFile" })}</div>
          </div>
        </div>
        {actions ? <div className="shrink-0">{actions}</div> : null}
      </div>
      <audio
        title={formatMessage({ id: "message.messageItem.audioPreviewTitle" }, { filename })}
        src={url}
        controls
        {...mediaControlsCrashGuardProps()}
        preload="metadata"
        className="block w-full"
        onError={onError}
      />
    </Card>
  );
}



export function HtmlPreviewBody({
  url,
  filename,
  commentsEnabled,
}: {
  url: string;
  filename: string;
  commentsEnabled: boolean;
}) {
  const { formatMessage } = useIntl();
  const ctx = useContext(PreviewCommentModeContext);
  const commentMode = commentsEnabled && (ctx?.commentMode ?? false);
  const [pendingExternalLink, setPendingExternalLink] = useState<AttachmentPreviewExternalLink | null>(null);
  const pendingExternalLinkRef = useRef<AttachmentPreviewExternalLink | null>(null);
  const lastExternalLinkAttemptAtRef = useRef(Number.NEGATIVE_INFINITY);
  const updatePendingExternalLink = useCallback((link: AttachmentPreviewExternalLink | null) => {
    pendingExternalLinkRef.current = link;
    setPendingExternalLink(link);
  }, []);
  const {
    iframeRef,
    state,
    stateRef,
    externalLinks,
    externalLinksReady,
    scrollTo,
    scrollBy,
    describe,
    locate,
    buildSrc,
    activateDocument,
  } = useAttachmentPreviewBridge();
  const handlePreviewDocumentLoad = useCallback(() => {
    // The iframe node is stable across hostile top-level self-navigation, but
    // its parent-owned link actions are document-scoped. Retire both bridge
    // inventory and any blocked-popup fallback until this document reports a
    // fresh inventory; never let the replacement document redeem an old URL.
    activateDocument();
    updatePendingExternalLink(null);
    lastExternalLinkAttemptAtRef.current = Number.NEGATIVE_INFINITY;
  }, [activateDocument, updatePendingExternalLink]);
  const externalLinkHotspots = useMemo(() => externalLinks.flatMap((candidate, linkIndex) => {
    const validated = validateAttachmentPreviewExternalLink(candidate.href, window.location.origin);
    if (!validated.ok) return [];
    return candidate.rects.map((rect, rectIndex) => ({
      key: `${linkIndex}:${rectIndex}:${validated.link.href}`,
      link: validated.link,
      text: candidate.text,
      rect,
    }));
  }), [externalLinks]);
  // The window the preview shows in (an object window's, or the main one): its activation, its window.open.
  const ownerWindow = useOwnerWindow();
  // A checked link, opened by the one link decision for a frame's link (frameLinks, #proj-workspace:#506): in a
  // browser through the about:blank reservation, as before; in Raft Desktop In Raft or the system browser.
  const openExternalLink = useCallback((link: AttachmentPreviewExternalLink, from: HTMLElement) => openLinkFromFrame(link.href, {
    source: "attachment-preview",
    view: ownerWindow,
    activated: frameActivation(ownerWindow),
    triggerEl: from,
  }), [ownerWindow]);
  const handleExternalLinkHotspot = useCallback((link: AttachmentPreviewExternalLink, from: HTMLElement) => {
    // This handler is attached only to parent-owned buttons positioned over
    // reported link rects. postMessage can move/forge a hotspot inside the
    // preview, but it cannot invoke this parent event or redeem activation
    // from the modal opener / another parent control.
    if (pendingExternalLinkRef.current) return;
    const now = performance.now();
    if (now - lastExternalLinkAttemptAtRef.current < ATTACHMENT_PREVIEW_EXTERNAL_LINK_COOLDOWN_MS) return;
    lastExternalLinkAttemptAtRef.current = now;
    if (openExternalLink(link, from)) updatePendingExternalLink(null);
    else updatePendingExternalLink(link);
  }, [openExternalLink, updatePendingExternalLink]);
  const dismissPendingExternalLink = useCallback(() => updatePendingExternalLink(null), [updatePendingExternalLink]);
  const openPendingExternalLink = useCallback((event: ReactMouseEvent<HTMLElement>) => {
    if (pendingExternalLink && openExternalLink(pendingExternalLink, event.currentTarget)) {
      updatePendingExternalLink(null);
    }
  }, [openExternalLink, pendingExternalLink, updatePendingExternalLink]);
  // Drag rect in overlay-local px while capturing; flash region in CONTENT px
  // (it must track the document as the bridge reports scrolling).
  const [drag, setDrag] = useState<{ x0: number; y0: number; x1: number; y1: number } | null>(null);
  // The region a comment's anchor jumped to, located for LOCATED_MS. `token`
  // is the jump's, so a second jump to the same region restarts the highlight.
  const [flashRegion, setFlashRegion] = useState<{ x: number; y: number; w: number; h: number; token: number } | null>(null);
  const overlayRef = useRef<HTMLDivElement | null>(null);
  // Monotonic token so a slow async locate() from an earlier jump can't apply
  // over a newer click — "last click wins", not "last response wins" (Dozy
  // review #2818).
  const jumpSeqRef = useRef(0);
  const pushAnchor = ctx?.pushAnchor;
  const openPanel = ctx?.openPanel;

  // jumpToAnchor("html-region") delegates here while this preview is open:
  // scroll the document via the bridge and float a tracking flash marker.
  useEffect(() => {
    if (!commentsEnabled) return;
    let active = true;
    const handler = (anchor: StoredAnchor): boolean => {
      const storedX = Number(anchor.data.x);
      const storedY = Number(anchor.data.y);
      if (!Number.isFinite(storedX) || !Number.isFinite(storedY)) return false;
      const storedW = Number(anchor.data.w);
      const storedH = Number(anchor.data.h);
      const quote = typeof anchor.data.quote === "string" ? anchor.data.quote : "";
      const token = ++jumpSeqRef.current;
      const apply = (x: number, y: number, w: number, h: number) => {
        // Ignore a stale async locate that resolved after a newer jump or after
        // this preview handler tore down (Dozy review #2818).
        if (!active || token !== jumpSeqRef.current) return;
        const geometry = stateRef.current;
        const viewportWidth = geometry?.viewportWidth ?? 800;
        const viewportHeight = geometry?.viewportHeight ?? 600;
        scrollTo(Math.max(0, x - viewportWidth / 2), Math.max(0, y - viewportHeight / 3));
        setFlashRegion({ x, y, w: Number.isFinite(w) ? w : 0, h: Number.isFinite(h) ? h : 0, token });
        // The marker is positioned from live bridge geometry; it lives as long
        // as the located highlight. Each jump retires its own region (and only
        // its own: a newer one shown since stays), even when a newer jump's
        // locate was dropped and never replaced it.
        window.setTimeout(() => {
          setFlashRegion((region) => (region?.token === token ? null : region));
        }, LOCATED_MS);
      };
      // Re-anchor the region by its stored quote in the CURRENT layout so the
      // marker tracks content reflow on resize (#29); fall back to the stored
      // coordinates on miss/timeout (never block on the hostile document).
      if (quote) {
        // nearY = stored vertical center: when the quote occurs more than
        // once, the reporter picks the occurrence nearest the original
        // anchor position instead of an arbitrary instance (#29 verify).
        void locate(quote, storedY + storedH / 2).then((rect) => {
          if (rect) apply(rect.x, rect.y, rect.w, rect.h);
          else apply(storedX, storedY, storedW, storedH);
        });
      } else {
        apply(storedX, storedY, storedW, storedH);
      }
      return true;
    };
    registerHtmlRegionJumpHandler(handler);
    return () => { active = false; registerHtmlRegionJumpHandler(null); };
  }, [commentsEnabled, scrollTo, stateRef, locate]);

  const overlayPoint = (e: ReactPointerEvent) => {
    const rect = overlayRef.current?.getBoundingClientRect();
    if (!rect) return null;
    return { x: e.clientX - rect.left, y: e.clientY - rect.top };
  };

  // Honest degrade (pre-staging): coarse pointers get NO region-capture
  // overlay. The pointer-down/up capture below has never been verified as
  // touch UX (real tap=point / drag=rect touch semantics are post-staging,
  // task #26) — hiding the affordance beats shipping a broken one. Touch
  // users still comment on HTML via the panel composer (unanchored), and
  // jump flash markers keep working: they render OUTSIDE this overlay.
  const coarsePointer = window.matchMedia("(pointer: coarse)").matches;

  return (
    <div className="relative h-full w-full">
      {/* Threat model: any human or agent can upload hostile HTML. We allow
          scripts for Mermaid/interactive diagrams, but intentionally omit
          allow-same-origin/top-navigation/forms/popups so the preview cannot
          join the Slock origin, read credentials, or affect the parent app.
          Isolation primitive shared with the mermaid diagram preview — config
          pinned here, unchanged from the pre-extraction iframe. The bridge
          params feed the appended geometry/external-link inventory reporter; every
          report remains hostile input and frameRef is only a postMessage
          identity/target, never content access. */}
      <SandboxedPreviewFrame
        title={formatMessage({ id: "message.messageItem.htmlPreviewTitle" }, { filename })}
        src={buildSrc(url)}
        sandbox="allow-scripts"
        referrerPolicy="no-referrer"
        className={`h-full w-full border-0 bg-sticker-paper${externalLinksReady ? "" : " pointer-events-none"}`}
        frameRef={iframeRef}
        onLoad={handlePreviewDocumentLoad}
      />
      {!externalLinksReady ? (
        <div
          role="status"
          data-message-affordance="attachment-preview-external-links-loading"
          className="absolute inset-0 z-control flex items-center justify-center bg-layer-veil"
        >
          <div className="flex items-center gap-2 rounded-container bg-layer-popover px-3 py-2 text-callout font-semibold text-foreground shadow-float ring-1 ring-line-seam">
            <Spinner size="sm" aria-label={formatMessage({ id: "common.loadingLabel" })} /> {formatMessage({ id: "message.messageItem.preparingPreview" })}
          </div>
        </div>
      ) : null}
      {externalLinksReady ? (
        <div
          data-message-affordance="attachment-preview-external-link-hotspots"
          className="pointer-events-none absolute inset-0 z-raised overflow-hidden"
        >
          {externalLinkHotspots.map(({ key, link, text, rect }) => (
            <AttachmentTooltip key={key} content={link.href}>
              <button
                type="button"
                data-external-href={link.href}
                aria-label={formatMessage({ id: "message.messageItem.openExternalLink" }, { target: text || link.hostname })}
                className="pointer-events-auto absolute rounded-[2px] bg-transparent outline-none focus-visible:shadow-focus"
                style={{ left: rect.x, top: rect.y, width: rect.w, height: rect.h }}
                onClick={(event) => handleExternalLinkHotspot(link, event.currentTarget)}
              />
            </AttachmentTooltip>
          ))}
        </div>
      ) : null}
      {pendingExternalLink ? (
        <div
          role="status"
          aria-live="polite"
          data-message-affordance="attachment-preview-external-link-fallback"
          className="absolute inset-x-3 bottom-3 z-float flex items-center gap-2 rounded-container bg-layer-popover p-2 pl-3 shadow-float ring-1 ring-line-seam"
        >
          <div className="min-w-0 flex-1">
            <div className="text-footnote font-bold text-foreground">{formatMessage({ id: "message.messageItem.browserBlockedTab" })}</div>
            <AttachmentTooltip content={pendingExternalLink.hostname}>
            <div className="truncate font-mono text-mono-meta font-bold text-foreground">
              {pendingExternalLink.hostname}
            </div>
            </AttachmentTooltip>
            <AttachmentTooltip content={pendingExternalLink.href}>
            <div className="truncate font-mono text-mono-meta text-foreground-hint">
              {pendingExternalLink.href}
            </div>
            </AttachmentTooltip>
          </div>
          <Button
            type="button"
            size="md"
            variant="outline"
            onClick={openPendingExternalLink}
          >
            {formatMessage({ id: "message.messageItem.openLink" })}
            <LeavingRaftMark data-icon="inline-end" />
          </Button>
          <CloseButton
            type="button"
            onClick={dismissPendingExternalLink}
            aria-label={formatMessage({ id: "message.messageItem.dismissExternalLink" })}
          >
            <X size={16} />
          </CloseButton>
        </div>
      ) : null}
      {flashRegion && state ? (
        // A located region of the document: square, no edge, raft-ui's located fade (states.md#located), but drawn
        // over the page, so its fill is a see-through info tint (--located-tint), never the opaque row fill that hid the text.
        <div
          key={flashRegion.token}
          data-located=""
          className="pointer-events-none absolute z-raised [--located-tint:color-mix(in_oklch,var(--info)_35%,transparent)]"
          style={{
            left: flashRegion.x - state.scrollX,
            top: flashRegion.y - state.scrollY,
            width: Math.max(flashRegion.w, 14),
            height: Math.max(flashRegion.h, 14),
          }}
        />
      ) : null}
      {commentMode && !coarsePointer ? (
        <div
          ref={overlayRef}
          data-message-affordance="attachment-html-comment-overlay"
          className="absolute inset-0 z-control cursor-crosshair touch-none"
          onWheel={(e) => {
            scrollBy(e.deltaX, e.deltaY);
          }}
          onPointerDown={(e) => {
            if (!state) {
              // Degraded explicitly (bridge silent): no fake precision — a
              // click just opens the panel for an unanchored comment.
              openPanel?.();
              return;
            }
            const pt = overlayPoint(e);
            if (!pt) return;
            e.currentTarget.setPointerCapture(e.pointerId);
            setDrag({ x0: pt.x, y0: pt.y, x1: pt.x, y1: pt.y });
          }}
          onPointerMove={(e) => {
            if (!drag) return;
            const pt = overlayPoint(e);
            if (!pt) return;
            setDrag({ ...drag, x1: pt.x, y1: pt.y });
          }}
          onPointerUp={() => {
            if (!drag || !state || !pushAnchor) {
              setDrag(null);
              return;
            }
            const x = Math.round(Math.min(drag.x0, drag.x1) + state.scrollX);
            const y = Math.round(Math.min(drag.y0, drag.y1) + state.scrollY);
            const w = Math.round(Math.abs(drag.x1 - drag.x0));
            const h = Math.round(Math.abs(drag.y1 - drag.y0));
            setDrag(null);
            // Ask the document what text the region covers so the chip reads
            // like a quote ("Activation D0≥35…") instead of raw coordinates
            // (cindyz: "~37% 有点看不懂"). Capture proceeds with a
            // coordinate-only anchor when the document doesn't answer.
            void describe(x, y, w, h).then((quote) => {
              pushAnchor({
                type: "html-region",
                data: {
                  x,
                  y,
                  w,
                  h,
                  viewportWidth: state.viewportWidth,
                  documentWidth: state.docWidth,
                  documentHeight: state.docHeight,
                  ...(quote ? { quote } : {}),
                },
              });
            });
          }}
        >
          <div className="pointer-events-none absolute left-1/2 top-3 z-float -translate-x-1/2 rounded-chip bg-layer-hud px-2 py-1 text-caption text-foreground-on-hud shadow-float selection-on-dark">
            {state
              ? formatMessage({ id: "message.messageItem.clickToComment" })
              : formatMessage({ id: "message.messageItem.cantLocateInPage" })}
          </div>
          {drag ? (
            <div
              className="pointer-events-none absolute border border-dashed border-line-seam bg-brand-soft/50"
              style={{
                left: Math.min(drag.x0, drag.x1),
                top: Math.min(drag.y0, drag.y1),
                width: Math.abs(drag.x1 - drag.x0),
                height: Math.abs(drag.y1 - drag.y0),
              }}
            />
          ) : null}
        </div>
      ) : null}
    </div>
  );
}

// Stryker restore all
