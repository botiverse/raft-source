/**
 * The file's module for the workspace tabs shell (#proj-workspace:#487; rules: raft-design tabs-and-panes.md, When it
 * applies, Opening an object, Dragging › From a message; the file module's table in the prototype, v9.2; contract:
 * workspace/tabModule.ts). The shell's list of modules registers it (registerFileTabModule, in the shell's lazy
 * chunk): nothing imports this file at startup, and the module never reads the flag.
 *
 * - Identity: the file (`fileId`).
 * - Where: a document (PDF, text, Markdown, CSV, a spreadsheet) or an HTML file opens as a tab, from a message or the
 *   channel's Files panel, one per file. An image, a video or a sound is glanced at: its click opens the Lightbox (or
 *   the media viewer) as today (`elsewhere`), and it is a tab only where the person asks for one, dragging it from a
 *   message into a pane (`opts.asTab`). A file with no preview (or previews off) downloads, as today, and is never a
 *   tab.
 * - Label: the file's type icon and its name.
 * - Row: today's viewer head without its name and Close (FileViewerHeader's actions): Comments where the file has
 *   them, Copy for text, Download. No ⋯: the viewer has none today.
 * - Body: today's viewer body (attachmentPreviewSurfaces: the previews, their comment margin or panel), in the pane;
 *   text, Markdown and tables scroll inside it.
 * - Can't open: no answer for its preview (gone, not this person's): the one look, Can't open this file, with Close
 *   tab; no response from a server: Try again. A document the server can't preview (too large, unsupported) does what
 *   it does today, the notice and the download, and its tab closes.
 * - New: nothing.
 * - Background: a PDF and an HTML file are `fixed`: their frame lives in the fixed layer (FrameHost), so moving,
 *   splitting and maximizing never reload it; one FrameHost unloads comes back with a fresh address (they expire).
 *   Everything else is `inline` (its body stays mounted while hidden). Escape: the comment panel's own.
 */
import { lazy, useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { ReactNode } from "react";
import { useIntl } from "react-intl";
import { FileCode, FileText, File as FileIcon, Film, Image as ImageIcon, Music, Sheet } from "lucide-react";

import api from "../../../api/client";
import { isAttachmentPreviewUnifiedEnabled } from "../../../store/attachmentPreviewGate";
import { useDocumentPreviewStore } from "../../../store/documentPreviewStore";
import type { DocumentPreviewUnavailableReason } from "../../../store/documentPreviewStore";
import type { MessageAttachment } from "../../../store/messageStore";
import { normalizeImageMimeType, isHeicImageMimeType } from "../../../utils/imageMimeTypes";
import type { FileObjectRef } from "../../../workspace/openObject";
import { registerTabModule } from "../../../workspace/tabModule";
import type { TabAvailability, TabBackground, TabContentProps, TabLabel, TabModule, TabProviderProps, TabState, TabToolRowProps } from "../../../workspace/tabModule";
import {
  isAudioPreviewAttachment,
  isCsvAttachment,
  isDiffPatchAttachment,
  isDocumentPreviewAttachment,
  isHtmlPreviewAttachment,
  isVideoPreviewAttachment,
  isXlsxAttachment,
} from "../attachmentPreview";
import { fetchAttachmentPreviewSummary } from "../attachmentPreviewSummaryCache";
import { attachmentCommentSurface, useAttachmentPreviewChrome } from "../attachmentPreviewChrome";
import type { PreviewCommentsContext } from "../attachmentPreviewChrome";
import { downloadAttachmentById } from "../downloadAttachment";
import { fetchInlineAttachmentEntries, pickAttachmentPreviewUrl } from "../inlineAttachmentUrlCache";
import { isPreviewableImageAttachment } from "../urlImageFallback";
import { FileTabContext, isFramed, useFileTab } from "./fileTabContext";
import { FileTabRetry } from "./FileTabRetry";
import type { FileTabLoad, FileTabValue, FileTabView } from "./fileTabContext";
import { FileTabActions } from "./FileTabActions";
import { fetchVideoFileFrameRate } from "../video/videoFrameRate";

// The previews' bodies (markdown, tables, HTML, video) load with the first file tab shown, not with the shell.
const FileTabBody = lazy(() => import("./FileTabParts").then((module) => ({ default: module.FileTabBody })));


function attachmentOf(ref: FileObjectRef): MessageAttachment {
  const { file } = ref;
  return {
    id: ref.fileId,
    filename: file.filename,
    mimeType: file.mimeType,
    sizeBytes: file.sizeBytes,
    width: file.width ?? null,
    height: file.height ?? null,
    thumbnailUrl: file.thumbnailUrl ?? null,
    ...(file.hasThumbnail ? { hasThumbnail: true } : {}),
  };
}

/** The kind of preview a file has; null where it has none here (it downloads). */
export function fileTabKindOf(ref: FileObjectRef): FileTabView["kind"] | null {
  const attachment = attachmentOf(ref);
  // A patch's card shows its diff and its click downloads: no viewer, so no tab.
  if (isDiffPatchAttachment(attachment)) return null;
  if (isPreviewableImageAttachment(attachment)) return "image";
  if (isDocumentPreviewAttachment(attachment)) return "document";
  if (isHtmlPreviewAttachment(attachment)) return "html";
  if (isVideoPreviewAttachment(attachment)) return "video";
  if (isAudioPreviewAttachment(attachment)) return "audio";
  return null;
}

/**
 * Today's fallback for a document with no preview (openDocumentPreview's): the notice, then the download. The tab
 * then closes (`closed`): the file was never a tab's.
 */
class PreviewFallback {
  constructor(readonly reason: DocumentPreviewUnavailableReason) {}
}

/** Loads what today's openers load for the viewer (openDocumentPreview, openMediaPreview, the Lightbox's image URL). */
async function loadFileTab(ref: FileObjectRef): Promise<FileTabView | PreviewFallback | null> {
  const kind = fileTabKindOf(ref);
  const id = ref.fileId;
  if (kind === "document") {
    const response = await fetchAttachmentPreviewSummary(id);
    // No answer (gone, not this person's, offline): the one look.
    if (!response) return null;
    if (response.status !== "ok") {
      return new PreviewFallback(response.status === "unsupported" && (response.reason === "too_large" || response.reason === "unavailable") ? response.reason : "unsupported");
    }
    const preview = response.data;
    if (!(preview.kind === "csv" || preview.kind === "xlsx" || preview.kind === "markdown" || preview.kind === "pdf" || preview.kind === "text")) return new PreviewFallback("unsupported");
    const url = preview.kind === "pdf" ? (await api.get<{ url: string }>(`/attachments/${id}/url?disposition=inline`)).data.url : null;
    return { kind, preview, truncated: response.truncated === true, url };
  }
  if (kind === "html") return { kind, url: (await api.get<{ url: string }>(`/attachments/${id}/html-preview-url`)).data.url };
  // A video's frame rate is read alongside its link, so a frame step is right from the first press.
  if (kind === "video") void fetchVideoFileFrameRate(id);
  if (kind === "video" || kind === "audio") return { kind, url: (await api.get<{ url: string }>(`/attachments/${id}/url?disposition=inline`)).data.url };
  if (kind === "image") {
    // SVG and HEIC preview only through their raster (the Lightbox's rule).
    const mime = normalizeImageMimeType(ref.file.mimeType);
    if (mime === "image/svg+xml" || isHeicImageMimeType(mime)) {
      if (ref.file.thumbnailUrl) return { kind, url: ref.file.thumbnailUrl };
      const entries = await fetchInlineAttachmentEntries([id]);
      const rasterUrl = pickAttachmentPreviewUrl(entries.get(id), { rasterOnly: true, preferRasterPreview: true });
      return rasterUrl ? { kind, url: rasterUrl } : null;
    }
    return { kind, url: (await api.get<{ url: string }>(`/attachments/${id}/url`)).data.url };
  }
  return null;
}

/** A request that got no answer, or a server error: worth trying again (the retry look), not the one look. */
function isRetryable(error: unknown): boolean {
  const status = (error as { response?: { status?: number } } | null)?.response?.status;
  return status === undefined || status >= 500;
}

/**
 * The tab's preview: loaded for its file, and again on `reload` (Try again; a frame FrameHost unloaded comes back with
 * a fresh address, since the addresses expire).
 */
function useFileTabLoad(ref: FileObjectRef): { load: FileTabLoad; reload: () => void } {
  const [attempt, setAttempt] = useState(0);
  const key = `${ref.fileId}#${attempt}`;
  const [load, setLoad] = useState<{ key: string; value: FileTabLoad }>({ key, value: { state: "loading" } });
  useEffect(() => {
    let cancelled = false;
    loadFileTab(ref).then(
      (view) => {
        if (cancelled) return;
        setLoad({ key, value: view instanceof PreviewFallback ? { state: "fallback", reason: view.reason } : view ? { state: "ready", view } : { state: "failed" } });
      },
      (error: unknown) => {
        if (!cancelled) setLoad({ key, value: isRetryable(error) ? { state: "retry" } : { state: "failed" } });
      },
    );
    return () => {
      cancelled = true;
    };
    // The file is the tab's identity: what else a later open adds doesn't load it again.
    // oxlint-disable-next-line react-hooks/exhaustive-deps
  }, [key]);
  const reload = useCallback(() => setAttempt((n) => n + 1), []);
  return { load: load.key === key ? load.value : { state: "loading" }, reload };
}

/** The comments a preview offers today: with the message it is attached to (a message's file, not the Files panel's), not on a PDF or an image. */
function commentsOf(ref: FileObjectRef, load: FileTabLoad): PreviewCommentsContext | undefined {
  if (!ref.hostMessage || load.state !== "ready") return undefined;
  const { view } = load;
  if (view.kind === "image" || view.kind === "audio") return undefined;
  if (view.kind === "document" && view.preview.kind === "pdf") return undefined;
  return { attachmentId: ref.fileId, filename: ref.file.filename, commentCount: 0, parentMessage: ref.hostMessage };
}

/** One per tab, for its life: the file's preview and its comments' state, shared by the row (its toggle) and the body. */
function FileTabProvider({ tab, children }: TabProviderProps<"file">) {
  const { ref } = tab;
  const attachment = useMemo(() => attachmentOf(ref), [ref]);
  const { load, reload } = useFileTabLoad(ref);
  // No preview after all: today's notice and download, once; the tab closes (availability `closed`).
  const fellBack = useRef(false);
  useEffect(() => {
    if (load.state !== "fallback" || fellBack.current) return;
    fellBack.current = true;
    useDocumentPreviewStore.getState().notifyUnavailable(attachment.filename, load.reason);
    void downloadAttachmentById(attachment).catch(() => {});
  }, [attachment, load]);
  const comments = useMemo(() => commentsOf(ref, load), [load, ref]);
  const scrolls = load.state === "ready" && load.view.kind === "document" && load.view.preview.kind !== "pdf";
  const { commentsHeader, body } = useAttachmentPreviewChrome({
    layout: scrolls ? "pane-scroll" : "fill",
    comments,
    commentsSurface: load.state === "ready" && load.view.kind === "document" ? attachmentCommentSurface(load.view.preview.kind)
      : load.state === "ready" && load.view.kind === "video" ? "video" : "panel",
  });
  const download = useCallback(() => {
    void downloadAttachmentById(attachment);
  }, [attachment]);
  const value = useMemo<FileTabValue>(() => ({ ref, attachment, load, commentsHeader, body, download, reload }), [attachment, body, commentsHeader, download, load, ref, reload]);
  return <FileTabContext value={value}>{children}</FileTabContext>;
}

/** 16px, by the file's type. */
function fileTypeIcon(ref: FileObjectRef): ReactNode {
  const attachment = attachmentOf(ref);
  switch (fileTabKindOf(ref)) {
    case "image": return <ImageIcon />;
    case "video": return <Film />;
    case "audio": return <Music />;
    case "html": return <FileCode />;
    case "document": return isCsvAttachment(attachment) || isXlsxAttachment(attachment) ? <Sheet /> : <FileText />;
    default: return <FileIcon />;
  }
}

function useFileTabLabel(tab: TabState<"file">): TabLabel {
  const { load } = useFileTab();
  const { ref } = tab;
  const failed = load.state !== "loading" && load.state !== "ready";
  return useMemo<TabLabel>(() => (failed
    // Can't open: the kind's plain icon and no name.
    ? { source: "object", icon: <FileIcon />, title: null }
    : { source: "object", icon: fileTypeIcon(ref), title: ref.file.filename }), [failed, ref]);
}

function useFileTabAvailability(): TabAvailability {
  const { formatMessage } = useIntl();
  const { load, reload } = useFileTab();
  const unavailable = useMemo<TabAvailability>(() => ({ state: "unavailable", message: formatMessage({ id: "workspace.tabs.fileUnavailable" }) }), [formatMessage]);
  // No response: Try again (tabs-and-panes.md, Can't open: "retry (no response)").
  const retry = useMemo<TabAvailability>(() => ({ state: "actionable", view: () => <FileTabRetry onRetry={reload} /> }), [reload]);
  if (load.state === "failed") return unavailable;
  if (load.state === "retry") return retry;
  if (load.state === "fallback") return CLOSED;
  return load.state === "ready" ? READY : LOADING;
}

const READY: TabAvailability = { state: "ready" };
const LOADING: TabAvailability = { state: "loading" };
const CLOSED: TabAvailability = { state: "closed" };

const FIXED: TabBackground = { layer: "fixed" };
const INLINE: TabBackground = { layer: "inline" };

/** (7) Known once the preview has loaded: a PDF's or an HTML file's frame in the fixed layer, the rest inline. */
function useFileTabBackground(): TabBackground | null {
  const { load } = useFileTab();
  if (load.state === "loading") return null;
  return load.state === "ready" && isFramed(load.view) ? FIXED : INLINE;
}

function useFileTabHasToolRow(): boolean {
  return useFileTab().load.state === "ready";
}

function FileTabToolRow({ tab }: TabToolRowProps<"file">) {
  // Opened again: the located cue, once per open (tabs-and-panes.md, Opening an object).
  return <FileTabActions located={tab.openSeq > 1 ? tab.openSeq : null} />;
}

function FileTabContent({ tab }: TabContentProps<"file">) {
  return <FileTabBody visible={tab.visible} />;
}

/**
 * (6) A document or an HTML file is a tab; an image, a video or a sound is the Lightbox's (the media viewer's) unless
 * the person asked for a tab (a drop); a file with no preview, or previews off, downloads as today.
 */
function placeFileOpen(ref: FileObjectRef, opts: { asTab?: boolean }) {
  if (!isAttachmentPreviewUnifiedEnabled()) return { at: "elsewhere" } as const;
  const kind = fileTabKindOf(ref);
  if (kind === null) return { at: "elsewhere" } as const;
  if (kind === "document" || kind === "html" || opts.asTab) return { at: "tab" } as const;
  return { at: "elsewhere" } as const;
}

/** The file's module (workspace/tabModule.ts). Registered by the shell's list of modules, never at startup. */
export const fileTabModule: TabModule<"file"> = {
  key: (ref) => ref.fileId,
  useLabel: useFileTabLabel,
  ToolRow: FileTabToolRow,
  useHasToolRow: useFileTabHasToolRow,
  useAvailability: useFileTabAvailability,
  useBackground: useFileTabBackground,
  placeOpen: placeFileOpen,
  Provider: FileTabProvider,
  Content: FileTabContent,
};

/** Register the file's module (the shell's moduleList.ts calls it); returns the unregister. */
export function registerFileTabModule(): () => void {
  return registerTabModule("file", fileTabModule);
}
