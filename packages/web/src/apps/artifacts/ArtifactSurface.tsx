import { useCallback, useContext, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import type { KeyboardEvent, ReactNode, RefObject } from "react";
import { useIntl } from "react-intl";
import { Link } from "lucide-react";
import { Button, Drawer, DrawerContent, PanelAction, PanelToggleAction } from "@botiverse/raft-ui";
import { CommentIcon } from "@botiverse/ricons";
import { useCommentMarginFits } from "@botiverse/raft-ui/wip";
import { artifactFileType } from "@botiverse/raft-shared";
import type { ArtifactCommentId, ArtifactViewerData } from "@botiverse/raft-shared";

import Tooltip from "../../components/ui/Tooltip";
import { useFrameHost } from "../../components/layout/frameHost";
import { isElementNode, resizeObserverOf } from "../../utils/ownerDocument";
import { ArtifactFrameHostContext, useArtifactFrameHostSlot } from "./artifactFrameHostContext";
import { ArtifactAgentFollowersControl } from "./ArtifactAgentFollowers";
import { useArtifactAgentFollowers } from "./useArtifactAgentFollowers";
import { trackArtifactViewerAction } from "./artifactAnalytics";
import { isEscapeTakenElsewhere, isInputMethodKey } from "./artifactInputMethodKey";
import ArtifactCommentBubble from "./ArtifactCommentBubble";
import { ArtifactSideColumn } from "./ArtifactSideColumn";
import ArtifactCommentsPanel from "./ArtifactCommentsPanel";
import { ArtifactFilesPanel } from "./ArtifactFilesPanel";
import type { ArtifactFilesJump } from "./ArtifactFilesPanel";
import { useArtifactDownload } from "./artifactDownloads";
import { ArtifactCommentsProvider, commentCount, useArtifactComments } from "./ArtifactCommentsContext";
import type { ArtifactCommentsReview } from "./ArtifactCommentsContext";
import ArtifactContent from "./ArtifactContent";
import { ArtifactBacklinksFoot } from "./ArtifactBacklinks";
import { ArtifactBacklinksProvider } from "./ArtifactBacklinksProvider";
import { useArtifactBacklinksHere } from "./useArtifactBacklinks";
import { ArtifactListComposeProvider } from "./ArtifactListComposeProvider";
import { useListComposeFocus } from "./artifactListCompose";
import { keyboardSheetStyle, useSoftKeyboardBox } from "./artifactSoftKeyboard";
import { useArtifactDisplayReport } from "./useArtifactDisplayReport";
import { useCommentWritesOnArtifact } from "./artifactCommentWrites";
import { ArtifactMarkdownMargin } from "./ArtifactMarkdownMargin";
import { useMarginEntries, useMarginOrphaned } from "./artifactMarginEntries";
import { useArtifactFind, useArtifactFindKeyDown } from "./artifactFind";
import { ArtifactFindBar, ArtifactFindProvider } from "./ArtifactFindBar";
import { ArtifactLoadingArea } from "./ArtifactLoadingSplash";
import { PAGE_GROUND_CLASS, useMarkdownPageGround } from "./artifactPageGround";
import { useShownCutsAtClipEdge } from "./artifactShownFile";
import { useArtifactPresence } from "./ArtifactPresence";
import { ArtifactReviewProvider, useArtifactReview } from "./ArtifactReviewContext";
import ArtifactReviewPanel from "./ArtifactReviewPanel";
import { ArtifactReviewBar, ArtifactReviewHeaderActions, ArtifactReviewLayer, CommentCountNumber } from "./ArtifactReviewParts";
import { ArtifactTouchSelectionToolbar } from "./ArtifactSelectionComposer";
import { ArtifactPhoneTalkBar, ArtifactPhoneTalkComposer, ArtifactPhoneTalkProvider } from "./ArtifactPhoneTalkBar";
import { followsLatest } from "./artifactFollowLatest";
import { offersForkInRaft } from "./artifactForkInRaft";
import { readsInOwnServer } from "./artifactOwnServer";
import { ArtifactPageForkProvider } from "./ArtifactPageForkProvider";
import { useArtifactNewerVersion } from "./artifactSource";
import { escapeTopCard } from "./useArtifactDismiss";
import type { ArtifactNewerVersion } from "./artifactSource";
import { ArtifactNewVersionNotice, ArtifactPinnedVersionNotice, ArtifactVersionHistorySheet } from "./ArtifactVersionHistory";
import type { PickVersion } from "./ArtifactVersionHistory";
import { ArtifactViewerDialogs } from "./ArtifactViewerDialogs";
import { ArtifactViewerMenu, useArtifactViewerActions } from "./ArtifactViewerMenu";
import { ArtifactShareButton, ArtifactShareSheet } from "./ArtifactShareMenu";
import { useCopyArtifactLink } from "./artifactCopyLink";
import type { ArtifactMenuFold, ArtifactViewerActions } from "./ArtifactViewerMenu";
import type { ArtifactSettleCommentsBridge } from "./useArtifactSettle";
import { buildThreads, isResolvedThread, mayResolveThread } from "./artifactComments";
import type { ArtifactCommentsOpening } from "./artifactViewerStore";
import { ArtifactSurfaceContext } from "./artifactSurfaceContext";
import type { ArtifactCommentsFit, ArtifactSurfaceKind, ArtifactSurfaceState } from "./artifactSurfaceContext";

export type { ArtifactCommentsFit, ArtifactSurfaceKind } from "./artifactSurfaceContext";

/**
 * The Artifact surface: shared state, actions, comments, comment mode, backlinks, files panel,
 * version notices, phone talk bar (#proj-mobile:#366), and dialogs for both shells (`ArtifactViewer`
 * and `ArtifactStandalonePage`) so capabilities and behavior stay aligned across shells.
 */

function useSurface(): ArtifactSurfaceState {
  const surface = useContext(ArtifactSurfaceContext);
  if (!surface) throw new Error("An Artifact surface part outside ArtifactSurfaceProvider");
  return surface;
}

/**
 * For a shell's own header (and its parts, ArtifactSurfaceHead, ArtifactDetailsTitle, ArtifactShareMenu): the data
 * shown (with this reader's writes), the layout (`phone`), presence (one read), Share's state and refs, the version
 * pick, the version list's and the Files panel's state (the page's `?panel=versions`,
 * `?panel=files` and `#panel=`, artifactPageOpening), and ⋯'s actions (the page's `?fork=1` opens Fork in
 * Raft's dialog).
 */
export function useArtifactSurface(): Pick<ArtifactSurfaceState, "data" | "kind" | "versionsOpen" | "setVersionsOpen" | "filesOpen" | "setFilesOpen" | "closeFiles" | "closeComments" | "shareOpen" | "setShareOpen" | "shareRef" | "shareScopeRef" | "actions" | "phone" | "talkBar" | "presence" | "pickVersion"> {
  return useSurface();
}

const commentsPanelId = (kind: ArtifactSurfaceKind) => `artifact-${kind}-comments`;
const filesPanelId = (kind: ArtifactSurfaceKind) => `artifact-${kind}-files`;
const commentsToggleId = (kind: ArtifactSurfaceKind) => `artifact-${kind}-comments-toggle`;
/** What shows and hides the list: the header's Comments toggle (comment mode's, where it is offered). */
const commentsOpener = (kind: ArtifactSurfaceKind) => `[data-testid='${commentsToggleId(kind)}'], [data-testid='artifact-review-comments']`;

export function ArtifactSurfaceProvider({ data, shownKey, onDeleted, kind, phone, talkBar = phone, fit, onPickVersion, onShowLatest, review = null, landOn = null, listOn = null, initialShareOpen = false, children }: {
  /** The viewer data loaded for the version shown. */
  data: ArtifactViewerData;
  /** The version shown (and attempt): a write answered for another is dropped (useArtifactViewerActions). */
  shownKey: string;
  /** Where to go once it is deleted (the card closes; the page goes back to the server). */
  onDeleted: () => void;
  kind: ArtifactSurfaceKind;
  /** Laid out as on a phone (the window's width; the App's web view at any width). */
  phone: boolean;
  /** Phone talk-bar layout (#proj-mobile:#366): defaults to `phone`; false in Desktop mode or `hostHead` split-pane. */
  talkBar?: boolean;
  /** Where the open comment list goes: the shell's layout. */
  fit: ArtifactCommentsFit;
  /** Show another version (null: the latest): the shell decides how (its own state, or the address). */
  onPickVersion: PickVersion;
  /**
   * Show the latest version, read again even where the latest is already
   * followed (a newer one is out since it loaded): the shell's own read, as a
   * pick (a pinned version: the same as `onPickVersion(null)`).
   */
  onShowLatest: () => void;
  /** A review (S8) the comment list shows alone, and how to leave it (ArtifactCommentsProvider). */
  review?: ArtifactCommentsReview | null;
  /** The comment it opens at (ArtifactCommentsProvider). */
  landOn?: ArtifactCommentId | null;
  /** Opened on its comments (ArtifactCommentsProvider). */
  listOn?: ArtifactCommentsOpening | null;
  /** Open the Share sheet on mount (used by visual-testing fixtures). */
  initialShareOpen?: boolean;
  children: ReactNode;
}) {
  // Bridge synced inside SurfaceState (under ArtifactCommentsProvider) so useArtifactSettle can read
  // already-loaded open threads, open the comments pane, and reload comments after `resolve_all` (#516).
  const settleCommentsBridgeRef = useRef<ArtifactSettleCommentsBridge | null>(null);
  // The ⋯ menu's writes over the data loaded; what they changed is the data shown, everywhere below.
  const actions = useArtifactViewerActions(data, shownKey, onDeleted, settleCommentsBridgeRef);
  const view = actions.view ?? data;
  return (
    <ArtifactCommentsProvider data={view} review={review} landOn={landOn} listOn={listOn}>
      <ArtifactListComposeProvider>
        <ArtifactReviewProvider>
          <SurfaceState data={view} actions={actions} settleCommentsBridgeRef={settleCommentsBridgeRef} kind={kind} phone={phone} talkBar={talkBar} fit={fit} onPickVersion={onPickVersion} onShowLatest={onShowLatest} initialShareOpen={initialShareOpen}>
            {children}
          </SurfaceState>
        </ArtifactReviewProvider>
      </ArtifactListComposeProvider>
    </ArtifactCommentsProvider>
  );
}

function SurfaceState({ data, actions, settleCommentsBridgeRef, kind, phone, talkBar, fit, onPickVersion, onShowLatest, initialShareOpen, children }: {
  data: ArtifactViewerData;
  actions: ArtifactViewerActions;
  settleCommentsBridgeRef: RefObject<ArtifactSettleCommentsBridge | null>;
  kind: ArtifactSurfaceKind;
  phone: boolean;
  talkBar: boolean;
  fit: ArtifactCommentsFit;
  onPickVersion: PickVersion;
  onShowLatest: () => void;
  initialShareOpen: boolean;
  children: ReactNode;
}) {
  // One presence read per opening, for the details popover (and legacy hostShell toolbar).
  const presence = useArtifactPresence(data.card.id);
  const shareScopeRef = useRef<HTMLButtonElement | null>(null);
  const shareRef = useRef<HTMLButtonElement | null>(null);
  const menuRef = useRef<HTMLButtonElement | null>(null);
  const [versionsOpen, setVersionsOpen] = useState(false);
  const [shareOpen, setShareOpen] = useState(initialShareOpen);
  const pageRef = useRef<HTMLDivElement | null>(null);
  // The sheet is the phone's; leaving the phone layout closes it, so it doesn't come back on its own.
  if (versionsOpen && !phone) setVersionsOpen(false);
  const pickVersion = useCallback<PickVersion>((version) => {
    trackArtifactViewerAction("version_switch");
    setVersionsOpen(false);
    onPickVersion(version);
  }, [onPickVersion]);
  const showLatest = useCallback(() => {
    trackArtifactViewerAction("version_switch");
    setVersionsOpen(false);
    onShowLatest();
  }, [onShowLatest]);
  const commentsState = useArtifactComments();
  const setCommentsOpen = commentsState?.setPanelOpen;
  const commentsOpen = commentsState?.panelOpen ?? false;
  useLayoutEffect(() => {
    settleCommentsBridgeRef.current = {
      getLoadedOpenSummary: () => {
        if (!commentsState || commentsState.hasEarlier || commentsState.comments === null) return null;
        const openThreads = buildThreads(commentsState.comments, { parentsMayBeOlder: false }).filter((t) => !isResolvedThread(t));
        if (openThreads.length === 0) return null;
        const canResolveAll = openThreads.every((t) => mayResolveThread(t.root, commentsState.viewer, commentsState.data.capabilities));
        return { openThreadCount: openThreads.length, canResolveAll };
      },
      openComments: () => {
        trackArtifactViewerAction("comments_open");
        setCommentsOpen?.(true);
      },
      reloadComments: () => {
        commentsState?.reload();
      },
    };
    return () => {
      settleCommentsBridgeRef.current = null;
    };
  }, [commentsState, setCommentsOpen, settleCommentsBridgeRef]);
  // The Files panel and the comment list share their place: one at a time. Opening Files closes the list;
  // the list opening (from wherever: its toggle, a marker, a link's landing) closes Files.
  const [filesShown, setFilesShown] = useState(false);
  // oxlint-disable-next-line react-doctor/no-derived-useState -- the list's state when Files last checked it, to close Files during render when the list opens (React's "adjusting state when a prop changes").
  const [commentsSeen, setCommentsSeen] = useState(commentsOpen);
  if (commentsSeen !== commentsOpen) {
    setCommentsSeen(commentsOpen);
    if (commentsOpen && filesShown) setFilesShown(false);
  }
  // No files (nothing to list): it never opens, whatever asks (the page's `?panel=files`).
  const hasFiles = data.files.length > 0;
  const filesOpen = filesShown && !commentsOpen && hasFiles;
  const [filesJump, setFilesJump] = useState<ArtifactFilesJump | null>(null);
  const setFilesOpen = useCallback((open: boolean) => {
    if (open && !hasFiles) return;
    if (open) setCommentsOpen?.(false);
    setFilesJump(null);
    setFilesShown(open);
  }, [setCommentsOpen, hasFiles]);
  // Each link a new jump, counted here: setFilesOpen has just cleared the last one, so it can't count.
  const jumps = useRef(0);
  const openFile = useCallback((path: string) => {
    setFilesOpen(true);
    jumps.current += 1;
    setFilesJump({ path, jump: jumps.current });
  }, [setFilesOpen]);
  const closeFiles = useCallback(() => {
    setFilesShown(false);
    menuRef.current?.focus();
  }, []);
  const closeComments = useCallback((root: Element | null) => {
    setCommentsOpen?.(false);
    // Back to the Comments toggle that shows it, or ⋯ where the toggle is folded into it.
    (root?.querySelector<HTMLElement>(commentsOpener(kind)) ?? menuRef.current)?.focus();
  }, [setCommentsOpen, kind]);
  const openVersions = useCallback(() => setVersionsOpen(true), []);
  const value = useMemo<ArtifactSurfaceState>(() => ({
    data, actions, kind, phone, talkBar, fit, presence, shareScopeRef, shareRef, shareOpen, setShareOpen, menuRef, versionsOpen, setVersionsOpen, filesOpen, setFilesOpen, closeFiles, filesJump, openFile, pickVersion, showLatest, followLatest: onShowLatest, closeComments, pageRef,
  }), [data, actions, kind, phone, talkBar, fit, presence, shareOpen, versionsOpen, filesOpen, setFilesOpen, closeFiles, filesJump, openFile, pickVersion, showLatest, onShowLatest, closeComments]);
  // Find in page: the bar's state for this opening; the frame offers its page through the frame's context.
  return (
    <ArtifactSurfaceContext.Provider value={value}>
      <ArtifactFindProvider>
        {/* "Linked from" (#proj-workspace:#336 step 2): one read per Artifact, for the head's chip and the content's strip or block. */}
        <ArtifactBacklinksProvider data={data} phone={phone}>
          <ArtifactPhoneTalkProvider data={data} enabled={talkBar} presence={presence ?? null} onOpenVersions={openVersions}>
            <ArtifactPageForkProvider data={data} openFork={actions.openFork}>{children}</ArtifactPageForkProvider>
          </ArtifactPhoneTalkProvider>
        </ArtifactBacklinksProvider>
      </ArtifactFindProvider>
    </ArtifactSurfaceContext.Provider>
  );
}

/**
 * Esc on the surface (the shell's Panel), one thing each: the card that is open first (the one on
 * top of the dismissal layer, artifactDismissLayer: a thread's card, a new comment's, the comment
 * box at a selection or a picked block, a draft's view), wherever in the surface the focus is, the
 * comment list included; then, inside the comment list (nothing in it took Esc), the list, back to
 * its opener; inside the Files panel, the panel, back to ⋯; inside "Linked from"'s open section,
 * the section, back to its strip; then comment mode: a selection's
 * Comment button, out of B (drafts kept) or out of C, back to where it was opened. Anything else
 * is the shell's (`onUnhandled`: the viewer closes). Works outside a surface too (a shell still loading).
 * Cmd/Ctrl+F opens the find bar where the page shown may be searched; else
 * the browser's find opens, as it does in the page.
 */
export function useArtifactSurfaceKeyDown(onUnhandled?: () => void): (event: KeyboardEvent<HTMLElement>) => void {
  const surface = useContext(ArtifactSurfaceContext);
  const listOpen = useArtifactComments()?.panelOpen ?? false;
  const closeComments = surface?.closeComments;
  const closeFiles = surface?.filesOpen ? surface.closeFiles : null;
  const reviewEscape = useArtifactReview()?.handleEscape;
  const backlinks = useArtifactBacklinksHere();
  const closeBacklinks = backlinks?.open && !backlinks.phone ? backlinks : null;
  // Cmd/Ctrl+F; and, the find bar open, Esc closes it first, wherever the focus is in the surface (its buttons included).
  const findKeyDown = useArtifactFindKeyDown();
  return useCallback((event: KeyboardEvent<HTMLElement>) => {
    if (findKeyDown(event)) return;
    // An Esc taken elsewhere (input method, an open modal over the surface) closes nothing here.
    if (event.key !== "Escape" || isEscapeTakenElsewhere(event)) return;
    if (escapeTopCard(event.nativeEvent)) {
      event.preventDefault();
      return;
    }
    // An element of any window: in an object window the key's target is another realm's (#337 PR3).
    if (listOpen && closeComments && isElementNode(event.target) && event.target.closest("[data-testid='artifact-comments-panel']")) {
      event.preventDefault();
      closeComments(event.currentTarget);
      return;
    }
    if (closeFiles && isElementNode(event.target) && event.target.closest("[data-testid='artifact-files-panel']")) {
      event.preventDefault();
      closeFiles();
      return;
    }
    // Inside "Linked from"'s open section: the section, back to its strip.
    if (closeBacklinks && isElementNode(event.target) && event.target.closest("[data-testid='artifact-backlinks-section']")) {
      event.preventDefault();
      closeBacklinks.setOpen(false);
      closeBacklinks.strip()?.focus();
      return;
    }
    if (reviewEscape?.()) {
      event.preventDefault();
      return;
    }
    if (onUnhandled) {
      event.preventDefault();
      onUnhandled();
    }
  }, [findKeyDown, listOpen, closeComments, closeFiles, closeBacklinks, reviewEscape, onUnhandled]);
}

/** Opening or closing the comment list from its toggle; opening it is `comments_open`. */
function useTrackedCommentsOpen(setPanelOpen: ((open: boolean) => void) | undefined): (open: boolean) => void {
  return useCallback((open: boolean) => {
    if (open) trackArtifactViewerAction("comments_open");
    setPanelOpen?.(open);
  }, [setPanelOpen]);
}

/** Comment mode's head controls as ⋯ items (ArtifactMenuFold `review`), where `folded`; with them `reportDisplay`, where given. */
function useReviewMenuFold(folded: boolean, reportDisplay: (() => void) | null, onHandFocus?: () => void): ArtifactMenuFold["review"] {
  const { formatMessage } = useIntl();
  const review = useArtifactReview();
  const comments = useArtifactComments();
  const setCommentsOpen = useTrackedCommentsOpen(comments?.setPanelOpen);
  const status = review?.status ?? "browsing";
  const count = comments ? commentCount(comments) : 0;
  const enterCommenting = review?.enterCommenting;
  const done = review?.done;
  const reloadDrafts = review?.reloadDrafts;
  const draftsFailed = review?.draftsFailed ?? false;
  return useMemo(() => (folded ? {
    commenting: status !== "browsing",
    label: formatMessage({ id: "artifacts.review.comment" }),
    onToggle: (pressed: boolean) => { if (pressed) { onHandFocus?.(); enterCommenting?.(); } else done?.(); },
    showAllLabel: formatMessage({ id: "artifacts.comments.showAll" }, { count }),
    onShowAll: () => { onHandFocus?.(); setCommentsOpen(true); },
    retry: draftsFailed && reloadDrafts ? { label: formatMessage({ id: "artifacts.review.draftsLoadFailedRetry" }), description: formatMessage({ id: "artifacts.review.draftsNotLoaded" }), onSelect: reloadDrafts } : null,
    reportDisplay: reportDisplay ? { label: formatMessage({ id: "artifacts.menu.displayReport" }), onSelect: reportDisplay } : null,
  } : null), [count, done, draftsFailed, enterCommenting, folded, formatMessage, onHandFocus, reloadDrafts, setCommentsOpen, status, reportDisplay]);
}

/**
 * The header's actions, in the shell's PanelActions (before its own: the
 * viewer's Expand and close). The shell says how much room there is:
 */
export function ArtifactSurfaceActions({ compact, commentsInMenu, shareWithLabel = false, copyLinkHere, shareInMenuHere = false, reviewInMenu = false, forkInMenuHere = false, followersInMenu = false, hideColumnMoves = false, onHandFocus, beforeMenu = null }: {
  /** A compact header (a phone's): Fork in Raft folded into ⋯. */
  compact: boolean;
  /** The Comments toggle in ⋯, not here. */
  commentsInMenu: boolean;
  /** Wide desktop headers (standalone page, Desktop mini-window) show `[ <ScopeIcon> Share ]`; narrow/phone headers show icon-only Share (#375). */
  shareWithLabel?: boolean;
  /** Standalone quick Copy link icon button beside Share on wide desktop headers (#375). */
  copyLinkHere: boolean;
  /** Share folded into ⋯ when a narrow phone header has no room for it (#375). */
  shareInMenuHere?: boolean;
  /** Comment mode's controls in ⋯, not here (a head with no room for them; #189 rule 6). */
  reviewInMenu?: boolean;
  /** Fork in Raft in ⋯ also where the header isn't compact (a narrow column; a phone's head with no room for it). */
  forkInMenuHere?: boolean;
  /** Following agents folded into ⋯ on phone or narrow desktop heads (#proj-workspace:#515). */
  followersInMenu?: boolean;
  /** Omit legacy multi-column Move Left / Move Right in workspace tab panes (tabs move by dragging). */
  hideColumnMoves?: boolean;
  /** Called when a menu item hands focus to a dialog, panel, or comment box (`TabToolRowProps.handFocus`). */
  onHandFocus?: () => void;
  /** Shown shell action placed right before ⋯ (panel.md's order: shown buttons, then ⋯). */
  beforeMenu?: ReactNode;
}) {
  const { formatMessage } = useIntl();
  const { data, actions, kind, phone, talkBar, fit, shareRef, setShareOpen, menuRef, pickVersion, setVersionsOpen, setFilesOpen, pageRef } = useSurface();
  const comments = useArtifactComments();
  const setCommentsOpen = useTrackedCommentsOpen(comments?.setPanelOpen);
  const review = useArtifactReview();
  // On phone talk-bar layout (#proj-mobile:#366), comments live in the bottom talk bar instead of the header.
  const modeOffered = !talkBar && (review?.canComment ?? false);
  const writes = useCommentWritesOnArtifact();
  const pickShown = modeOffered && writes === null;
  const toggle = !talkBar && comments !== null && !modeOffered && readsInOwnServer(data.card);
  const commentsOpen = comments?.panelOpen ?? false;
  // The one comment control carries the count (as comment mode's Comments toggle does where it is offered).
  const commentsNumber = comments ? commentCount(comments) : 0;
  const commentsLabel = comments ? formatMessage({ id: "artifacts.comments.toggle" }, { count: commentsNumber }) : "";
  const copyLink = useCopyArtifactLink(data.card, kind);
  const copyLabel = formatMessage({ id: "artifacts.menu.copyLink" });
  const openVersions = useCallback(() => { onHandFocus?.(); setVersionsOpen(true); }, [onHandFocus, setVersionsOpen]);
  const openFiles = useCallback(() => setFilesOpen(true), [setFilesOpen]);
  const openShareFromMenu = useCallback(() => { trackArtifactViewerAction("share_open"); setShareOpen(true); }, [setShareOpen]);
  const reportDisplay = useArtifactDisplayReport(pageRef);
  const reviewFold = useReviewMenuFold(reviewInMenu && modeOffered, pickShown ? reportDisplay : null, onHandFocus);
  // Another server's public Artifact: Send to conversation is the header's Fork in Raft, not in Share (#proj-workspace:#140).
  const fork = offersForkInRaft(data.card);
  const forkLabel = formatMessage({ id: "artifacts.fork.inRaft" });
  // A compact header (the viewer's narrow card) folds it into ⋯ as its first item: a long label (es, pt-br)
  // never squeezes the title; so does a head with no room for it (#189 rule 6: the last own action, the first to fold).
  const forkInMenu = fork && (compact || forkInMenuHere);
  const { openFork } = actions;
  const openForkWithFocus = useCallback(() => { onHandFocus?.(); openFork(); }, [onHandFocus, openFork]);
  const setFoldedCommentsOpen = useCallback((open: boolean) => { if (open) onHandFocus?.(); setCommentsOpen(open); }, [onHandFocus, setCommentsOpen]);
  const followersRoster = useArtifactAgentFollowers(data.card.id, readsInOwnServer(data.card));
  const hasAgentFollowers = followersRoster.error || (followersRoster.loaded && followersRoster.agents.length > 0);
  const [foldedFollowersOpen, setFoldedFollowersOpen] = useState(false);
  const [menuAnchor, setMenuAnchor] = useState<HTMLButtonElement | null>(null);
  const attachMenuRef = useCallback((element: HTMLButtonElement | null) => {
    menuRef.current = element;
    setMenuAnchor(element);
  }, [menuRef]);
  const openFoldedFollowers = useCallback(() => {
    setFoldedFollowersOpen(true);
  }, []);
  const foldedFollowers = useMemo(
    () => (followersInMenu ? { open: foldedFollowersOpen, onOpenChange: setFoldedFollowersOpen, anchor: menuAnchor } : undefined),
    [followersInMenu, foldedFollowersOpen, menuAnchor],
  );
  const fold = useMemo<ArtifactMenuFold | null>(() => {
    const comments = toggle && commentsInMenu ? { open: commentsOpen, label: commentsLabel, onOpenChange: setFoldedCommentsOpen } : null;
    const forkItem = forkInMenu ? { label: forkLabel, onSelect: openForkWithFocus } : null;
    const followersItem = followersInMenu && hasAgentFollowers ? { onOpen: openFoldedFollowers } : null;
    return comments || forkItem || followersItem || reviewFold
      ? { comments, fork: forkItem, followers: followersItem, review: reviewFold }
      : null;
  }, [toggle, commentsInMenu, commentsOpen, commentsLabel, setFoldedCommentsOpen, forkInMenu, forkLabel, openForkWithFocus, followersInMenu, hasAgentFollowers, openFoldedFollowers, reviewFold]);
  return (
    <>
      {reviewFold || talkBar ? null : <ArtifactReviewHeaderActions />}
      {toggle && !commentsInMenu ? (
        <Tooltip content={commentsLabel}>
          <PanelToggleAction
            aria-label={commentsLabel}
            aria-controls={commentsOpen && fit !== "sheet" ? commentsPanelId(kind) : undefined}
            pressed={commentsOpen}
            onPressedChange={setCommentsOpen}
            data-testid={commentsToggleId(kind)}
          >
            <CommentIcon />
            {commentsNumber > 0 ? <CommentCountNumber count={commentsNumber} /> : null}
          </PanelToggleAction>
        </Tooltip>
      ) : null}
      {shareInMenuHere ? null : <ArtifactShareButton showLabel={shareWithLabel} testId={`artifact-${kind}-share`} triggerRef={shareRef} onHandFocus={onHandFocus} />}
      {copyLinkHere ? (
        <Tooltip content={copyLabel}>
          <PanelAction aria-label={copyLabel} onClick={copyLink} data-testid={`artifact-${kind}-copy-link`}>
            <Link />
          </PanelAction>
        </Tooltip>
      ) : null}
      {fork && !forkInMenu ? (
        <Button type="button" variant="primary" size="md" className="shrink-0" onClick={openForkWithFocus} data-testid={`artifact-${kind}-fork`}>
          {forkLabel}
        </Button>
      ) : null}
      {beforeMenu}
      <ArtifactAgentFollowersControl roster={followersRoster} folded={foldedFollowers} />
      <ArtifactViewerMenu
        data={data}
        surface={kind}
        following={actions.following}
        onToggleFollow={actions.toggleFollow}
        onDelete={actions.askDelete}
        onCopyLink={copyLink}
        onShare={shareInMenuHere ? openShareFromMenu : null}
        onRename={actions.rename?.start ?? null}
        settle={actions.settle}
        onPickVersion={pickVersion}
        onOpenVersions={openVersions}
        onOpenFiles={openFiles}
        onReportDisplay={reviewFold?.reportDisplay ? null : reportDisplay}
        fold={fold}
        hideColumnMoves={hideColumnMoves}
        onHandFocus={onHandFocus}
        triggerRef={attachMenuRef}
        phone={phone}
      />
    </>
  );
}

/**
 * Follows a newer version where followsLatest says so: the latest read again
 * (the shell's own read, as View latest), once per version (a read that answers
 * an older one, or fails, leaves the strip, so it never loops); the version
 * badge changing says it happened (#250: no toast). What held it (words in a box, say) ending
 * lets the next render follow. Whether a follow is under way: the strip waits.
 */
function useFollowLatest(newer: ArtifactNewerVersion | null, switching: boolean, failedVersion: number | "latest" | null): boolean {
  const { data, versionsOpen, followLatest } = useSurface();
  const comments = useArtifactComments();
  const review = useArtifactReview();
  // Reading a thread's card (a marker's, a link's landing) counts too: a version change closes it.
  // So does a box focused or opened by the person, even empty (#proj-workspace:#144: spoken words may not have landed in it yet).
  const midAction = (comments?.holdsOwnWords ?? false)
    || (comments?.boxEngaged ?? false)
    || (comments?.bubble ?? null) !== null
    || (comments?.shellLanding ?? null) !== null
    || (review?.selection ?? null) !== null
    || versionsOpen;
  const follows = newer !== null && followsLatest({
    pinned: data.card.pinned,
    loading: switching || failedVersion !== null,
    mode: review?.status ?? "browsing",
    midAction,
  });
  const version = newer?.version ?? null;
  const key = version === null ? null : `${data.card.id}@${version}`;
  /** The newer version followed last (`id@n`): each one once. */
  const followed = useRef<string | null>(null);
  useEffect(() => {
    if (!follows || key === null || version === null || followed.current === key) return;
    followed.current = key;
    followLatest();
  }, [follows, key, version, followLatest]);
  return follows && followed.current !== key;
}

/**
 * Everything under the header, in the shell's Panel: the find bar while open,
 * then one strip at most (raft-design Banner: one in one place), what is
 * read being out of date first: a version that failed (`failedVersion` and
 * Retry where the shell can fail one), else a newer version's (View latest;
 * not while one loads, nor while useFollowLatest shows it at once), else the
 * pinned version's (Back to Latest); the person's drafts are said in the bar
 * at the content's foot (ArtifactReviewBar), not in a strip; the content (the loading splash while `switching`) with
 * the comment list as the shell's `fit` says (a comment on the whole Artifact is written at its
 * foot: no box always at the viewer's foot, xxchan #proj-workspace:afc83052), the layers over it
 * and ⋯'s dialogs.
 */
export function ArtifactSurfaceMain({ switching, failedVersion = null, onRetry }: {
  switching: boolean;
  failedVersion?: number | "latest" | null;
  onRetry?: () => void;
}) {
  const { data, actions, pickVersion, showLatest, versionsOpen, setVersionsOpen, phone, shareScopeRef, shareRef, menuRef } = useSurface();
  const backToLatest = useCallback(() => pickVersion(null), [pickVersion]);
  const resolveFinalFocus = useCallback(
    () => shareScopeRef.current ?? shareRef.current ?? menuRef.current,
    [shareScopeRef, shareRef, menuRef],
  );
  const newer = useArtifactNewerVersion(data.card);
  const following = useFollowLatest(newer, switching, failedVersion);
  // Also what the new version's strip leaves in its place while it waits for the version's note.
  const pinnedNotice = <ArtifactPinnedVersionNotice card={data.card} failedVersion={failedVersion} onBackToLatest={backToLatest} onRetry={onRetry} />;
  return (
    <>
      <ArtifactFindBar />
      {newer && !switching && failedVersion === null && !following
        ? <ArtifactNewVersionNotice id={data.card.id} newer={newer} onViewLatest={showLatest} waiting={pinnedNotice} />
        : pinnedNotice}
      <SurfaceBody switching={switching} />
      <ArtifactVersionHistorySheet data={data} open={versionsOpen && phone} onOpenChange={setVersionsOpen} onPick={pickVersion} />
      <ArtifactShareSheet />
      <ArtifactViewerDialogs data={data} actions={actions} finalFocus={resolveFinalFocus} menuFocus={menuRef} />
    </>
  );
}

/** Narrower than this, a measured surface's comment list covers the content instead of sitting beside it. */
const COMMENTS_BESIDE_MIN_WIDTH = 720;

function useNarrowerThan(element: HTMLElement | null, width: number, measure: boolean): boolean {
  const [narrow, setNarrow] = useState(true);
  useLayoutEffect(() => {
    if (!element || !measure) return;
    const update = () => setNarrow(element.getBoundingClientRect().width < width);
    update();
    const Observer = resizeObserverOf(element);
    if (!Observer) return;
    const observer = new Observer(update);
    observer.observe(element);
    return () => observer.disconnect();
  }, [element, width, measure]);
  return measure && narrow;
}

/** The content and, when it is open, the comment list (or comment mode's review) as `fit` says; a marker's card and comment mode's layer. */
function SurfaceBody({ switching }: { switching: boolean }) {
  const { formatMessage } = useIntl();
  const { data, kind, phone, talkBar, fit, filesOpen, closeFiles, filesJump, openFile, pageRef } = useSurface();
  const comments = useArtifactComments();
  const download = useArtifactDownload(data);
  const downloadAll = download?.all ? download.download : null;
  const [element, setElement] = useState<HTMLDivElement | null>(null);
  // The content's box beside the margin (or the list): the frame fills it. Doesn't display well here measures it.
  const [page, setPage] = useState<HTMLDivElement | null>(null);
  useLayoutEffect(() => { pageRef.current = page; }, [pageRef, page]);
  const cover = useNarrowerThan(element, COMMENTS_BESIDE_MIN_WIDTH, fit === "measure");
  const listOpen = comments?.panelOpen ?? false;
  // Comment mode's review (C) takes the list's place; on a phone it is a bottom sheet (ArtifactReviewLayer).
  const reviewing = useArtifactReview()?.status === "reviewing" && !phone;
  const column = (listOpen || reviewing || filesOpen) && fit !== "sheet";
  // A Markdown file's comments as cards in a margin beside it (#proj-workspace:#152, mockup v8):
  // on a desktop with measured room (raft-ui useCommentMarginFits: from 768 px with a mouse, the viewer
  // at least 784 px wide; never without matchMedia, measured once without ResizeObserver), while the
  // list or comment mode's review isn't the side column (one or the other), and only where some
  // thread or draft is on a passage. Never without ResizeObserver either, whatever that measure says:
  // raft-ui's CommentMargin measures each card with one (and would throw), and the margin asks for
  // its places only as the page beside it gets a size (ArtifactMarkdownMargin), so its cards would
  // wait forever. Without it the page's own markers show the threads, as on a narrow viewer.
  const fits = useCommentMarginFits(element) && typeof ResizeObserver !== "undefined";
  // Only threads and drafts whose passage the page still has: no empty margin when all are gone.
  const marginEntries = useMarginEntries(comments);
  const orphaned = useMarginOrphaned();
  const onPage = marginEntries.some((entry) => !orphaned.has(entry.id));
  const shownPath = comments?.shownPath ?? null, shownEntry = shownPath === (data.files.find((f) => f.entry) ?? data.files[0])?.path;
  const margin = Boolean(comments) && !phone && fit !== "sheet" && !column && fits && !switching
    && shownPath !== null && artifactFileType(shownPath).kind === "markdown" && onPage && shownEntry;
  // The margin paints the page's own ground (the sidebar's under a card, or the canvas: the frame's
  // width decides, artifactPageGround), and its cards keep `layer-card`, as the page's document does.
  const ground = useMarkdownPageGround(page, margin);
  const setMarginShown = comments?.margin.setShown;
  useLayoutEffect(() => {
    if (!setMarginShown) return;
    setMarginShown(margin);
  }, [setMarginShown, margin]);
  useEffect(() => () => setMarginShown?.(false), [setMarginShown]);
  // The element that handles Esc: where comment mode's box gives focus when it closes, and what a marker's card stays within.
  const surfaceElement = useCallback(() => element?.closest<HTMLElement>("[data-artifact-focus]") ?? null, [element]);
  const boundary = surfaceElement();
  // `data-find-offered`: whether Find in page is offered here yet (a framed page's lazily loaded frame
  // registers its find target once it mounts, artifactFind `offered`), so a test waits for the frame's
  // find target to settle rather than racing the frame. Read nowhere else.
  const findOffered = useArtifactFind()?.offered ?? false;
  const cut = useShownCutsAtClipEdge(data) && !switching && !column && !margin; // Alone in the body: no splash or side column.
  const frameHost = useFrameHost();
  const parentSlot = useArtifactFrameHostSlot();
  const liftOverlays = frameHost !== null && parentSlot.layer === "cover";
  const floatingControls = useMemo(
    () => (
      <>
        {/* Comment mode's and the drafts' bar (desktop), and a touch selection's Comment toolbar (#423, #366). */}
        <ArtifactReviewBar kind={data.card.kind} hidden={talkBar} />
        <ArtifactTouchSelectionToolbar talkBar={talkBar} />
      </>
    ),
    [data.card.kind, talkBar],
  );
  const frameSlotState = useMemo(
    () => ({
      layer: parentSlot.layer,
      occluded: parentSlot.occluded || Boolean(column && cover),
      overlay: liftOverlays ? floatingControls : parentSlot.overlay,
    }),
    [column, cover, floatingControls, liftOverlays, parentSlot.layer, parentSlot.occluded, parentSlot.overlay],
  );
  return (
    <div ref={setElement} className="relative flex min-h-0 flex-1" data-comments={column ? (cover ? "cover" : "beside") : undefined} data-find-offered={findOffered} data-clip-edge={cut ? "cut" : undefined} data-testid={`artifact-${kind}-layout`}>
      {/* The content the comment list beside it takes its width from (ColumnResizeHandle MAIN_COLUMN_ATTRIBUTE), and under its box "Linked from"'s strip, outside a frame. */}
      <div className="flex min-h-0 min-w-0 flex-1 flex-col" inert={(column && cover) || undefined} data-main-column="">
        <div ref={setPage} className="relative flex min-h-0 min-w-0 flex-1 flex-col" data-testid={`artifact-${kind}-body`}>
          {/* Another version loading: the opening's splash (the shell's ArtifactSplashScope counts from the pick). */}
          <ArtifactFrameHostContext.Provider value={frameSlotState}>
            {switching ? <ArtifactLoadingArea kind={data.card.kind} testId={`artifact-${kind}-switching`} /> : <ArtifactContent data={data} onOpenFile={openFile} />}
          </ArtifactFrameHostContext.Provider>
          {liftOverlays ? null : floatingControls}
        </div>
        {switching ? null : <ArtifactBacklinksFoot hideStrip={talkBar} />}
        {switching ? null : <ArtifactPhoneTalkBar author={data.card.author} variant="page" />}
      </div>
      {margin ? (
        // Beside the page, sharing ArtifactSideColumn's resize handle and persisted width (#proj-workspace:#447).
        <ArtifactSideColumn
          id={`artifact-${kind}-margin`}
          cover={false}
          borderless
          className={PAGE_GROUND_CLASS[ground]}
          ariaLabel={formatMessage({ id: "artifacts.comments.margin.label" })}
          dataGround={ground}
        >
          <ArtifactMarkdownMargin page={page} />
        </ArtifactSideColumn>
      ) : null}
      {column && filesOpen ? (
        // The Files panel in the comment list's place (one of the two at a time), over comment mode's review too.
        <ArtifactSideColumn id={filesPanelId(kind)} cover={cover}>
          <ArtifactFilesPanel data={data} onClose={closeFiles} onDownloadAll={downloadAll} jump={filesJump} />
        </ArtifactSideColumn>
      ) : column ? (
        // Beside the content, its width dragged on its seam (ArtifactSideColumn); or over it where narrow.
        <ArtifactSideColumn id={commentsPanelId(kind)} cover={cover}>
          {/* Show All Comments in C puts the list over the pending review until it is closed. */}
          {reviewing && !listOpen ? <ArtifactReviewPanel /> : <ArtifactCommentsPanel />}
        </ArtifactSideColumn>
      ) : null}
      {fit === "sheet" ? <CommentsSheet /> : null}
      {fit === "sheet" ? <FilesSheet downloadAll={downloadAll} /> : null}
      <ArtifactReviewLayer viewer={surfaceElement} />
      <ArtifactPhoneTalkComposer author={data.card.author} viewer={surfaceElement} />
      <ArtifactCommentBubble boundary={boundary} />
    </div>
  );
}

/** The Files panel as a bottom sheet (a phone), as the comment list is there. */
function FilesSheet({ downloadAll }: { downloadAll: (() => void) | null }) {
  const { formatMessage } = useIntl();
  const { data, kind, filesOpen, setFilesOpen, filesJump } = useSurface();
  // The sheet gives focus back itself (to ⋯, which opened it), so closing it only closes it.
  const close = useCallback(() => setFilesOpen(false), [setFilesOpen]);
  const change = useCallback((open: boolean) => {
    if (!open) close();
  }, [close]);
  const onKeyDown = useCallback((event: KeyboardEvent<HTMLDivElement>) => {
    if (event.key !== "Escape" || isInputMethodKey(event)) return;
    // Esc closes the sheet only, not the viewer behind it (as the comment sheet's).
    event.stopPropagation();
    if (event.defaultPrevented) return;
    event.preventDefault();
    close();
  }, [close]);
  return (
    <Drawer open={filesOpen} onOpenChange={change}>
      {/* The panel's own header (title, ×) is the sheet's: no DrawerHeader over it. */}
      <DrawerContent aria-label={formatMessage({ id: "artifacts.files.title" })} onKeyDown={onKeyDown} data-testid={`${filesPanelId(kind)}-sheet`}>
        <div className="flex max-h-[max(70dvh,15rem)] min-h-0 flex-col">
          <ArtifactFilesPanel data={data} onClose={close} onDownloadAll={downloadAll} jump={filesJump} closeOnOpen />
        </div>
      </DrawerContent>
    </Drawer>
  );
}

/** The comment list as a bottom sheet (a phone), as a document's comments are there. */
function CommentsSheet() {
  const { formatMessage } = useIntl();
  const { kind, talkBar } = useSurface();
  const comments = useArtifactComments();
  const setPanelOpen = comments?.setPanelOpen;
  // The sheet gives focus back itself (to the toggle that had it), so closing it only closes it.
  const close = useCallback(() => setPanelOpen?.(false), [setPanelOpen]);
  const change = useCallback((open: boolean) => {
    if (!open) close();
  }, [close]);
  const onKeyDown = useCallback((event: KeyboardEvent<HTMLDivElement>) => {
    if (event.key !== "Escape" || isInputMethodKey(event)) return;
    // Esc the list took (the @ picker, reply or edit mode) stays there; any other closes the sheet.
    event.stopPropagation();
    if (event.defaultPrevented) return;
    event.preventDefault();
    close();
  }, [close]);
  const { sheetRef, initialFocus } = useListComposeFocus();
  const open = comments?.panelOpen ?? false;
  // With the on-screen keyboard up it sits on the keyboard and fits what is left, as a card's sheet
  // does (ArtifactCardShell): its list shrinks, so its own header stays on screen and its box, at
  // the list's foot, stays above the keyboard (Lagoon, #proj-workspace:#343). Held where it was
  // through its way out (`shown`).
  const [shown, setShown] = useState(false);
  const keyboard = useSoftKeyboardBox(open || shown, !open);
  const keyboardStyle = useMemo(() => keyboardSheetStyle(keyboard), [keyboard]);
  const up = keyboard !== null;
  return (
    <Drawer open={open} onOpenChange={change} onOpenChangeComplete={setShown}>
      {/* The list's own header (title, ×) is the sheet's: no DrawerHeader over it. */}
      <DrawerContent
        aria-label={formatMessage({ id: "artifacts.comments.title" })}
        initialFocus={talkBar ? false : initialFocus}
        onKeyDown={onKeyDown}
        data-testid={`${commentsPanelId(kind)}-sheet`}
        data-above-keyboard={up || undefined}
        style={keyboardStyle}
      >
        {/*
          70dvh while the keyboard is down; with it up, shrunk to the sheet's capped height (min-h-0). Never less than
          the sheet's own least height (raft-ui's 16rem, less its 1rem handle): in a short viewport, a phone on its
          side or a page the keyboard resized (Android), 70dvh alone ends above the sheet's foot, a blank band under
          a list squeezed to nothing (#proj-workspace:#403). A height, not a flex basis: the panel fills it by
          `height: 100%`, which needs a definite height in every engine.
        */}
        <div ref={sheetRef} className="flex h-[max(70dvh,15rem)] min-h-0 flex-col">
          <ArtifactCommentsPanel onClose={close} />
        </div>
      </DrawerContent>
    </Drawer>
  );
}
