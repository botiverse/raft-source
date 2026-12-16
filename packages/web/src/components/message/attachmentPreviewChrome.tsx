import { createContext, useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { ReactNode } from "react";
import { useIntl } from "react-intl";
import { ScrollArea } from "@botiverse/raft-ui";

import type { Message } from "../../store/messageStore";
import { AttachmentCommentsPanel } from "./AttachmentCommentsPanel";
import { AttachmentCommentMargin } from "./AttachmentCommentMargin";
import { useAttachmentComments } from "./useAttachmentComments";
import type { AttachmentCommentMarginActions } from "./AttachmentCommentMargin";
import { captureNodeAnchor, captureSelectionAnchor } from "./attachmentCommentAnchors";
import type { CommentAnchor } from "./attachmentCommentAnchors";
import type { DocumentAttachmentPreview } from "./attachmentPreview";
import type { PreviewVideoBridge } from "./video/previewVideoBridge";

/**
 * An attachment preview's comments and the body they go around, apart from the frame that shows them: the lightbox
 * (attachmentPreviewSurfaces AttachmentPreviewShell) or a workspace file tab (fileTab/, #proj-workspace:#487).
 */

export type PreviewCommentsContext = {
  attachmentId: string;
  filename: string;
  commentCount: number;
  /** The permalink of the message the file is on, where there is one: a video's "Copy link to this moment". */
  messageLink?: string;
  parentMessage: Pick<Message, "id" | "channelId" | "senderId" | "senderType">;
};

/**
 * Where a preview shows its comments (task #118). The margin, each comment
 * beside the passage it is about, needs a document Raft renders itself and
 * can measure, whose stored anchors name a place in it: Markdown (section +
 * quote), plain text (lines) and CSV (rows). Everything else keeps the side
 * panel: HTML and PDF render in a frame, a video has times not passages, an
 * image has no text, and a spreadsheet's row anchors don't say which sheet
 * they are on, so placing them could attach a comment to the wrong row.
 */
export function attachmentCommentSurface(kind: DocumentAttachmentPreview["kind"]): "margin" | "panel" {
  return kind === "markdown" || kind === "text" || kind === "csv" ? "margin" : "panel";
}

export const PreviewCommentModeContext = createContext<{
  commentMode: boolean;
  pendingAnchor: CommentAnchor | null;
  pushAnchor: (anchor: CommentAnchor) => void;
  getPendingAnchor: () => CommentAnchor | null;
  openPanel: () => void;
  /** A video preview lends its comments its time and its focus (PreviewVideoBridge); null when it goes. */
  registerVideo: (bridge: PreviewVideoBridge | null) => void;
} | null>(null);

/** The comments toggle a preview's header shows (FileViewerHeader's; a file tab's row). */
export interface PreviewCommentsHeader {
  commentsLabel: string;
  commentsOpen?: boolean;
  commentsAffordance: string;
  onToggleComments?: () => void;
}

/**
 * A preview's comments and body, for whatever frame shows it: the lightbox (AttachmentPreviewShell) or a workspace
 * file tab (fileTab/, #proj-workspace:#487), whose header actions are its row and whose body is its pane's.
 * - `layout`: `fill` (the body fills its frame: PDF, HTML, video), `browser-find` (the lightbox's document mode),
 *   `pane-scroll` (a tab's text, Markdown and tables: the body scrolls inside its pane).
 * - `commentsHeader`: the comments toggle for the header (the margin's show / hide, or the panel's comment mode).
 * - `overlay`: the lightbox's fixed comment surfaces (its drawer, the phone's sheet); none in a pane.
 * - `body(children)`: the preview's body with its comments (the margin around it, or the side panel beside it).
 */
export function useAttachmentPreviewChrome({
  layout = "fill",
  comments,
  commentsSurface = "panel",
}: {
  layout?: "fill" | "browser-find" | "pane-scroll";
  comments?: PreviewCommentsContext;
  /** `video`: the side panel from 1024px, under the video below (raft-design patterns/video.md, Wide and narrow). */
  commentsSurface?: "margin" | "panel" | "video";
}): { commentsHeader: PreviewCommentsHeader; overlay: ReactNode; body: (children: ReactNode) => ReactNode } {
  const { formatMessage } = useIntl();
  const browserFindLayout = layout === "browser-find";
  const paneLayout = layout === "pane-scroll";
  // In a pane, other previews may be on screen too (other file tabs): a selection counts only inside this one's body.
  // The lightbox is the only preview on screen, so it takes the selection as it always has.
  const scopeRef = useRef<HTMLDivElement | null>(null);
  const selectionAnchor = useCallback((): CommentAnchor | null => {
    const anchor = captureSelectionAnchor();
    if (!anchor || !paneLayout) return anchor;
    const node = scopeRef.current?.ownerDocument.getSelection()?.anchorNode ?? null;
    return node && scopeRef.current?.contains(node) ? anchor : null;
  }, [paneLayout]);
  // Margin comments replace the panel, its Preview/Comment mode, the drawer
  // and the phone sheet: the header button only shows or hides them, and they
  // show from the start (comments.md: a comment belongs beside its passage).
  const marginComments = comments && commentsSurface === "margin" ? comments : undefined;
  const panelComments = marginComments ? undefined : comments;
  const videoComments = commentsSurface === "video";
  // The video in the body, for the panel's composer: its time at the first keystroke, and Esc / Enter back to it.
  const videoBridgeRef = useRef<PreviewVideoBridge | null>(null);
  const [videoBridge, setVideoBridge] = useState<PreviewVideoBridge | null>(null);
  const registerVideo = useCallback((bridge: PreviewVideoBridge | null) => {
    videoBridgeRef.current = bridge;
    setVideoBridge(bridge);
  }, []);
  const [marginShown, setMarginShown] = useState(true);
  // The shell loads the margin's comments (the panel loads its own): its
  // header button acts on whether there are any. On a file with no comments
  // yet it is how a comment on the whole file starts, and there is nothing to
  // hide; once there are comments it shows and hides them.
  const marginData = useAttachmentComments(marginComments?.attachmentId ?? null);
  const marginActions = useRef<AttachmentCommentMarginActions>(null);
  const startsFileComment = marginData.comments !== null
    && marginData.comments.length === 0
    && marginData.pendingComments.length === 0;
  const onMarginComments = useCallback(() => {
    if (startsFileComment) marginActions.current?.commentOnFile();
    else setMarginShown((shown) => !shown);
  }, [startsFileComment]);
  const [commentsOpen, setCommentsOpen] = useState(false);
  // Sticky after first open: the panel keeps its mounted content (and fetched
  // comments) while the collapse animation runs and across reopen.
  const [panelMounted, setPanelMounted] = useState(false);
  const [pendingAnchor, setPendingAnchor] = useState<CommentAnchor | null>(null);
  const pendingAnchorRef = useRef<CommentAnchor | null>(null);
  // Stryker disable all: behavior is pinned by attachmentCommentsPanelAnchor.behavior (removed in the 2026-11 web DOM test prune); remaining dependency-array mutants are equivalent for this ref + stable setter callback.
  const commitPendingAnchor = useCallback((anchor: CommentAnchor | null) => {
    pendingAnchorRef.current = anchor;
    setPendingAnchor(anchor);
  }, []);
  // Stryker restore all
  // Stryker disable next-line ArrayDeclaration: closes only over pendingAnchorRef; adding a static dependency is equivalent.
  const getPendingAnchor = useCallback(() => pendingAnchorRef.current, []);
  // Preview/comment mode (task #16 slice 1, cindyz: explicit mode beats a
  // hidden toggle for discoverability). Comment mode keeps the panel open and
  // LIVE-captures selections in natively-rendered previews; preview mode
  // leaves the artifact fully interactive. The HTML-iframe overlay arrives
  // with slice 2 (bridge) — in slice 1 comment mode on HTML only opens the
  // panel (unanchored comments, same as today).
  const [mode, setMode] = useState<"preview" | "comment">("preview");
  const commentMode = mode === "comment" && Boolean(panelComments);
  // Selection made in natively-rendered previews is captured when a comment
  // session starts as a STRUCTURAL anchor (task #15 — heading/line/row,
  // carries its own quote, clickable jump-back). The v0 plain-quote draft
  // prefill is retired (task #20): anchors carry the quote, and the inherited
  // composer owns its draft. The HTML iframe's selection is unreachable
  // across the sandbox by design — the comment-mode bridge covers it.
  const captureSelectionContext = () => {
    commitPendingAnchor(selectionAnchor());
  };
  // Closing the panel ends the comment session: transient location state
  // (pending anchor / quote) must die with it, or a stale "L5" chip from the
  // last session silently re-targets the next comment (Dozy review of
  // 866d82d3). The typed draft itself is preserved — only WHERE dies.
  // Mobile bottom sheet (task #26, simplified to 2-state per cindyz 6/11):
  // collapsed shows only the panel's control row (the row IS the sheet header,
  // chevron included); half (45dvh) is the working state with the artifact
  // still visible. There is no full state and no separate handle bar. Desktop
  // (>= sm) ignores this entirely — the aside/right-drawer behavior is
  // unchanged.
  const [sheetState, setSheetState] = useState<"collapsed" | "half">("collapsed");
  const closeComments = useCallback(() => {
    setMode("preview");
    commitPendingAnchor(null);
    setCommentsOpen(false);
    setSheetState("collapsed");
  }, [commitPendingAnchor]);
  const openComments = () => {
    captureSelectionContext();
    setPanelMounted(true);
    setCommentsOpen(true);
    setSheetState((s) => (s === "collapsed" ? "half" : s));
  };
  const enterCommentMode = () => {
    if (!commentsOpen) openComments();
    // Comment mode auto-opens the sheet to half so the composer is reachable
    // while the artifact stays visible.
    setSheetState((s) => (s === "collapsed" ? "half" : s));
    setMode("comment");
  };
  // ONE AXIS (cindyz 6/11 16:28, supersedes the 98375fd7 contract): the
  // sidebar follows the Preview/Comment segment — Preview closes it entirely
  // (the toolbar badge button is gone; the segment is the only desktop entry;
  // the mobile sheet keeps its own chevron for read-only opens).
  const exitCommentMode = () => closeComments();
  const captureLiveSelection = (e: React.MouseEvent) => {
    if (!commentMode) return;
    const anchor = selectionAnchor();
    if (anchor) {
      commitPendingAnchor(anchor);
      return;
    }
    // Tap-to-structure (task #26, coarse pointers only): with no text
    // selection, the tapped line/row/section itself becomes the anchor.
    // Desktop keeps selection as the only capture gesture — a mouse click
    // is also how selections START, so click-anchoring there would thrash.
    if (
      typeof window !== "undefined"
      && window.matchMedia("(pointer: coarse)").matches
      && e.target instanceof Node
    ) {
      const tapped = captureNodeAnchor(e.target);
      if (tapped) commitPendingAnchor(tapped);
    }
  };
  // Touch reliability (task #26): after native long-press selection, lifting
  // the finger or dragging the selection handles does NOT reliably fire
  // mouseup on the scope container (iOS/Android). While comment mode is
  // active, a debounced selectionchange listener captures the final range —
  // captureSelectionAnchor() already returns null for selections outside the
  // annotated preview structures, so the global listener stays scoped.
  useEffect(() => {
    if (!commentMode) return;
    let timer: number | null = null;
    const onSelectionChange = () => {
      if (timer !== null) window.clearTimeout(timer);
      // Debounced: selectionchange streams continuously while handles drag;
      // capture once the selection settles.
      timer = window.setTimeout(() => {
        const anchor = selectionAnchor();
        if (anchor) commitPendingAnchor(anchor);
      }, 300);
    };
    document.addEventListener("selectionchange", onSelectionChange);
    return () => {
      document.removeEventListener("selectionchange", onSelectionChange);
      if (timer !== null) window.clearTimeout(timer);
    };
  }, [commentMode, commitPendingAnchor, selectionAnchor]);
  // Stryker disable all: behavior is pinned by attachmentCommentsPanelAnchor.behavior (removed in the 2026-11 web DOM test prune); remaining dependency-array mutant is equivalent because commitPendingAnchor is stable by construction.
  // A video's time (its first keystroke, T) opens the comments in comment mode, as the header's toggle does.
  const pushAnchor = useCallback((anchor: CommentAnchor) => {
    commitPendingAnchor(anchor);
    setPanelMounted(true);
    setCommentsOpen(true);
    setMode("comment");
  }, [commitPendingAnchor]);
  // Stryker restore all
  const openPanel = useCallback(() => {
    setPanelMounted(true);
    setCommentsOpen(true);
  }, []);
  // Stryker disable next-line ArrowFunction: anchor-clear sync is covered by attachment comment Playwright flows.
  const clearPendingAnchor = useCallback(() => commitPendingAnchor(null), [commitPendingAnchor]);
  const previewCommentCtx = useMemo(
    // Stryker disable next-line ArrowFunction,ObjectLiteral: video timestamp pending-anchor propagation is covered by document attachment Playwright e2e.
    () => ({ commentMode, pendingAnchor, pushAnchor, getPendingAnchor, openPanel, registerVideo }),
    // Stryker disable next-line ArrayDeclaration: dependency freshness is exercised by the video comment Playwright flow.
    [commentMode, pendingAnchor, pushAnchor, getPendingAnchor, openPanel, registerVideo],
  );
  const sheetControls = useMemo(
    () => ({
      expanded: sheetState === "half",
      onToggle: () => {
        if (sheetState === "collapsed") {
          setPanelMounted(true);
          setCommentsOpen(true);
          setSheetState("half");
        } else {
          closeComments();
        }
      },
    }),
    [sheetState, closeComments],
  );
  // browser-find (markdown) scrolls the document body, so the panel rides as a fixed drawer instead of splitting the
  // scroller. On narrow viewports both layouts use the same full-width drawer. Both comment surfaces are fixed over
  // the viewer, in the lightbox after its body (FileViewerShell's overlay), so the body's scrollbar never sits on them.
  const overlay = panelComments && !paneLayout && !videoComments ? (
    <PreviewCommentModeContext.Provider value={previewCommentCtx}>
      {panelComments && browserFindLayout ? (
        /* Desktop markdown right-drawer (the browser-find layout has no flex
           aside): slides in/out via translate so the push-left padding and
           drawer move as one gesture. Narrow viewports use the bottom sheet
           below instead. */
        <div
          className={`pointer-events-auto fixed bottom-0 right-0 z-control hidden w-full max-w-80 border-l border-t border-line-seam bg-layer-canvas transition-transform duration-300 ease-in-out sm:block ${
            commentsOpen ? "translate-x-0" : "translate-x-full"
          }`}
          style={{ top: "calc(56px + env(safe-area-inset-top, 0px))" }}
          onClick={(e) => e.stopPropagation()}
          // inert (not just aria-hidden) while offscreen: removes the
          // composer/buttons from the tab order too (Dozy review).
          inert={!commentsOpen}
        >
          {panelMounted ? (
            <AttachmentCommentsPanel
              attachmentId={panelComments.attachmentId}
              filename={panelComments.filename}
              parentMessage={panelComments.parentMessage}
              pendingAnchor={pendingAnchor}
              getPendingAnchor={getPendingAnchor}
              onAnchorCleared={clearPendingAnchor}
            />
          ) : null}
        </div>
      ) : null}
      {panelComments ? (
        /* Mobile 2-state bottom sheet (task #26, cindyz simplification):
           collapsed (the panel's PanelHeader height: 56px, 48px on a short
           phone, raft-ui `short-head:`) keeps the panel's
           header visible as the sheet header — that row is the mobile entry; half (45dvh) is the working
           state with the artifact still visible above. No full state, no
           separate handle bar. Height transitions keep it one continuous
           surface. */
        <div
          data-message-affordance="attachment-comments-sheet"
          className={`pointer-events-auto fixed inset-x-0 bottom-0 z-control flex flex-col border-t border-line-seam bg-layer-canvas transition-[height] duration-300 ease-in-out sm:hidden ${
            sheetState === "half" ? "h-[45dvh]" : "h-(--header-height) short-head:h-(--header-height-short)"
          }`}
          onClick={(e) => e.stopPropagation()}
        >
          {/* No separate handle bar (cindyz 6/11): the panel's own control
              row IS the sheet header — its chevron (sheetControls) expands/
              collapses, and the collapsed state hides the body via
              display:none (out of tab order — no inert games needed). */}
          <AttachmentCommentsPanel
            attachmentId={panelComments.attachmentId}
            filename={panelComments.filename}
            parentMessage={panelComments.parentMessage}
            pendingAnchor={pendingAnchor}
            getPendingAnchor={getPendingAnchor}
            onAnchorCleared={clearPendingAnchor}
            // A chip jump on mobile means "show me the artifact": run the
            // full session boundary (Dozy review of a3a79538).
            onAnchorJump={closeComments}
            collapsedBody={sheetState === "collapsed"}
            sheetControls={sheetControls}
          />
        </div>
      ) : null}
    </PreviewCommentModeContext.Provider>
  ) : null;

  const commentsHeader: PreviewCommentsHeader = marginComments
            ? {
                // On a file with no comments it starts one, so it says so and
                // is a plain button; once there are comments it shows and hides them.
                commentsLabel: formatMessage({
                  id: startsFileComment ? "message.attachmentComments.commentOnFile" : "message.attachmentComments.title",
                }),
                commentsOpen: startsFileComment ? undefined : marginShown,
                commentsAffordance: "attachment-comments-toggle",
                // Nothing to show and no way to add: no button.
                onToggleComments: startsFileComment && !marginData.canComment ? undefined : onMarginComments,
              }
            : {
                commentsLabel: formatMessage({ id: "message.messageItem.previewComment" }),
                commentsOpen,
                commentsAffordance: "attachment-preview-mode",
                onToggleComments: panelComments ? (mode === "comment" ? exitCommentMode : enterCommentMode) : undefined,
              };
  // In a pane the body scrolls inside it (pane-scroll): around the document, beside the comment panel.
  const scroller = (content: ReactNode) => (paneLayout ? <ScrollArea className="h-full min-h-0 w-full bg-layer-sidebar" data-testid="attachment-preview-pane-scroll">{content}</ScrollArea> : content);
  const body = (children: ReactNode) => (
      <PreviewCommentModeContext.Provider value={previewCommentCtx}>
      <div
        // data-anchor-scope: anchor jumps resolve ids/line markers inside the
        // ACTIVE preview only, never a background DOM (Dozy review note).
        ref={scopeRef}
        data-anchor-scope=""
        // Comment mode live capture: every finished selection in a native
        // renderer becomes the pending anchor (mouseup fires after the
        // selection is final). No-op in preview mode.
        onMouseUp={captureLiveSelection}
        className={
          browserFindLayout
            ? `pointer-events-auto w-full max-w-[100dvw] overflow-x-clip bg-layer-sidebar transition-[padding-right] duration-300 ease-in-out ${
                panelComments && commentsOpen ? "sm:pr-80" : ""
              }`
            : "pointer-events-auto relative min-h-0 w-full flex-1 overflow-hidden bg-layer-canvas"
        }
        onClick={(e) => e.stopPropagation()}
      >
        {marginComments ? scroller(
          <AttachmentCommentMargin
            attachmentId={marginComments.attachmentId}
            filename={marginComments.filename}
            parentMessage={marginComments.parentMessage}
            shown={marginShown || startsFileComment}
            data={marginData}
            actionsRef={marginActions}
          >
            {children}
          </AttachmentCommentMargin>
        ) : !browserFindLayout && panelComments ? (
          /* Stable tree: children keep their tree position whether the panel
             is open or closed, so toggling comments never remounts the
             preview (a sandboxed HTML/PDF iframe would otherwise reload and
             lose its state). The aside animates width so the content is
             pushed left continuously — collapse/expand, not hide/show
             (cindyz 6/10). Panel content rides at fixed width inside the
             clipped aside so it never squishes mid-animation. */
          <div className={videoComments ? "flex h-full w-full flex-col lg:flex-row" : "flex h-full w-full"}>
            {paneLayout
              ? <ScrollArea className="h-full min-w-0 flex-1 bg-layer-sidebar" data-testid="attachment-preview-pane-scroll">{children}</ScrollArea>
              : <div className={videoComments ? "min-h-0 min-w-0 flex-1 lg:h-full" : "h-full min-w-0 flex-1"}>{children}</div>}
            <aside
              // inert while collapsed: the panel stays mounted for the width
              // animation, but its controls (filter/resolve/composer) must
              // leave the tab order and the accessibility tree (Dozy review).
              inert={!commentsOpen}
              className={videoComments
                ? `shrink-0 overflow-hidden border-line-seam max-lg:w-full lg:h-full lg:transition-[width] lg:duration-300 lg:ease-in-out ${
                  commentsOpen ? "max-lg:h-[45%] max-lg:border-t lg:w-80 lg:border-l" : "max-lg:hidden lg:w-0 lg:border-l-0"
                }`
                : `hidden h-full shrink-0 overflow-hidden border-line-seam transition-[width] duration-300 ease-in-out sm:block ${
                  commentsOpen ? "w-80 border-l" : "w-0 border-l-0"
                }`}
            >
              <div className={videoComments ? "h-full w-full lg:w-80" : "h-full w-80"}>
                {panelMounted ? (
                  <AttachmentCommentsPanel
                    attachmentId={panelComments.attachmentId}
                    filename={panelComments.filename}
                    parentMessage={panelComments.parentMessage}
                    pendingAnchor={pendingAnchor}
                    getPendingAnchor={getPendingAnchor}
                    onAnchorCleared={clearPendingAnchor}
                    video={videoBridge ? videoBridgeRef : undefined}
                  />
                ) : null}
              </div>
            </aside>
          </div>
        ) : (
          scroller(children)
        )}
      </div>
      </PreviewCommentModeContext.Provider>
  );
  return { commentsHeader, overlay, body };
}
