import { useCallback, useContext, useEffect, useEffectEvent, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import type { ContextType, ReactNode } from "react";
import { useIntl } from "react-intl";
import { FileX, RefreshCw } from "lucide-react";
import { Button } from "@botiverse/raft-ui";
import { asArtifactCommentId } from "@botiverse/raft-shared";
import type { ArtifactComment, ArtifactViewerData } from "@botiverse/raft-shared";

import EmptyState from "../../components/ui/EmptyState";
import { isModalLayerOpen } from "../../features/shortcuts";
import { onExternalLeave } from "../../utils/externalLeave";
import { docOf, isElementNode } from "../../utils/ownerDocument";
import type { TabContentProps, TabState, TabToolRowProps } from "../../workspace/tabModule";
import { ArtifactCommentsContextReplay, useArtifactComments } from "./ArtifactCommentsContext";
import type { ArtifactCommentsState } from "./ArtifactCommentsContext";
import { ArtifactFrameHostContext, useArtifactFrameHostSlot } from "./artifactFrameHostContext";
import {
  ArtifactFindContext,
  ArtifactFindFrameContext,
  useArtifactFind,
  useArtifactFindBodyShortcut,
  useArtifactFindFrameBridge,
  useArtifactFindKeyDown,
} from "./artifactFind";
import { ArtifactListComposeContext } from "./artifactListCompose";
import { ArtifactLoadingArea, ArtifactSplashScope } from "./ArtifactLoadingSplash";
import { ArtifactPageForkContext } from "./artifactPageForkContext";
import { ArtifactPhoneTalkContext } from "./artifactPhoneTalkContext";
import { ArtifactReviewContextReplay, useArtifactReview } from "./ArtifactReviewContext";
import { ArtifactShownFileContext } from "./artifactShownFile";
import { ArtifactShownFileProvider } from "./ArtifactShownFileProvider";
import { useArtifactNewerVersion } from "./artifactSource";
import { SplashScopeContext } from "./artifactSplash";
import { ArtifactSurfaceMain, ArtifactSurfaceProvider, useArtifactSurface } from "./ArtifactSurface";
import { ArtifactSurfaceContext } from "./artifactSurfaceContext";
import type { ArtifactSurfaceState } from "./artifactSurfaceContext";
import { ArtifactTabToolRow } from "./ArtifactTabToolRow";
import type { ArtifactTabLiveState } from "./artifactTabContext";
import { artifactHostBelongsToContainer, useArtifactTabContext } from "./artifactTabContext";
import type { ArtifactCommentsOpening } from "./artifactViewerStore";
import { ArtifactBacklinksContext, useArtifactBacklinksHere } from "./useArtifactBacklinks";
import {
  ArtifactDismissScopeProvider,
  escapeTopCardInScope,
  useArtifactDismissScope,
} from "./useArtifactDismiss";
import type { ArtifactDismissScope } from "./useArtifactDismiss";

interface ArtifactSurfaceSnapshot {
  dismissScope: ArtifactDismissScope | null;
  splashScope: ContextType<typeof SplashScopeContext>;
  shownFile: ContextType<typeof ArtifactShownFileContext>;
  comments: ArtifactCommentsState | null;
  listCompose: ContextType<typeof ArtifactListComposeContext>;
  review: ReturnType<typeof useArtifactReview>;
  surface: ArtifactSurfaceState | null;
  find: ReturnType<typeof useArtifactFind>;
  findFrame: ReturnType<typeof useArtifactFindFrameBridge>;
  backlinks: ReturnType<typeof useArtifactBacklinksHere>;
  phoneTalk: ContextType<typeof ArtifactPhoneTalkContext>;
  pageFork: ContextType<typeof ArtifactPageForkContext>;
}

function sameCommentIdSet(seen: ReadonlySet<string> | null, comments: readonly ArtifactComment[]): boolean {
  if (!seen || seen.size !== comments.length) return false;
  for (const comment of comments) {
    if (!seen.has(comment.id)) return false;
  }
  return true;
}

function ArtifactTabSurfaceCapture({ tab }: { tab: TabState<"artifact"> }) {
  const { liveStore, surfaceSnapshotStore } = useArtifactTabContext();

  const dismissScope = useArtifactDismissScope();
  const splashScope = useContext(SplashScopeContext);
  const shownFile = useContext(ArtifactShownFileContext);
  const comments = useArtifactComments();
  const listCompose = useContext(ArtifactListComposeContext);
  const review = useArtifactReview();
  const surface = useContext(ArtifactSurfaceContext);
  const find = useArtifactFind();
  const findFrame = useArtifactFindFrameBridge();
  const backlinks = useArtifactBacklinksHere();
  const phoneTalk = useContext(ArtifactPhoneTalkContext);
  const pageFork = useContext(ArtifactPageForkContext);

  const snapshot = useMemo<ArtifactSurfaceSnapshot>(
    () => ({
      dismissScope,
      splashScope,
      shownFile,
      comments,
      listCompose,
      review,
      surface,
      find,
      findFrame,
      backlinks,
      phoneTalk,
      pageFork,
    }),
    [dismissScope, splashScope, shownFile, comments, listCompose, review, surface, find, findFrame, backlinks, phoneTalk, pageFork],
  );

  // Sync synchronously in layout phase (index 0 commits before `{children}` at index 1) so ToolRow and Content
  // see the live context bundle before first paint with zero portals and zero remounts of shell children.
  useLayoutEffect(() => {
    surfaceSnapshotStore.set(snapshot);
  }, [surfaceSnapshotStore, snapshot]);

  useLayoutEffect(() => () => {
    surfaceSnapshotStore.set(null);
  }, [surfaceSnapshotStore]);

  const card = surface?.data.card;
  const newer = useArtifactNewerVersion(card ?? { id: tab.ref.artifactId as ArtifactViewerData["card"]["id"], latestVersion: 0 });

  // Initialize `newerVersion` to `card.latestVersion` so a tab opened in the background pinned
  // to an older version never reports a false dot until a version strictly newer than what it loaded arrives.
  const [seen, setSeen] = useState<{
    commentIds: ReadonlySet<string> | null;
    newerVersion: number;
  }>(() => ({ commentIds: null, newerVersion: card?.latestVersion ?? 0 }));

  const commentList = comments?.comments ?? null;
  const viewer = comments?.viewer ?? null;
  const pageShown = comments?.pageShown ?? true;
  const reviewing = review?.status === "reviewing";
  const newerVersion = newer?.version ?? null;
  const baseLatest = card?.latestVersion ?? 0;
  const effectiveLatest = newerVersion !== null ? Math.max(baseLatest, newerVersion) : baseLatest;
  const title = card?.title ?? "";

  const needInitialSeenComments = seen.commentIds === null && commentList !== null;
  const needVisibleSync = tab.visible && (
    seen.newerVersion < effectiveLatest
    || (commentList !== null && !sameCommentIdSet(seen.commentIds, commentList))
  );
  if (needInitialSeenComments || needVisibleSync) {
    setSeen({
      commentIds: commentList !== null ? new Set(commentList.map((c) => c.id)) : seen.commentIds,
      newerVersion: tab.visible ? Math.max(seen.newerVersion, effectiveLatest) : seen.newerVersion,
    });
  }

  let unreadComments = 0;
  if (!tab.visible && commentList !== null && seen.commentIds !== null) {
    for (const comment of commentList) {
      if (seen.commentIds.has(comment.id)) continue;
      if (viewer && comment.author.type === viewer.type && comment.author.id === viewer.id) continue;
      unreadComments += 1;
    }
  }
  const hasNewerVersion = !tab.visible && newerVersion !== null && newerVersion > seen.newerVersion;
  const keepLoaded = !pageShown || reviewing;

  const liveValue = useMemo<ArtifactTabLiveState>(
    () => ({ title, unreadComments, hasNewerVersion, keepLoaded }),
    [title, unreadComments, hasNewerVersion, keepLoaded],
  );

  useEffect(() => {
    liveStore.set(liveValue);
  }, [liveStore, liveValue]);

  useEffect(() => () => {
    liveStore.set(null);
  }, [liveStore]);

  return null;
}

function useSurfaceSnapshot(): ArtifactSurfaceSnapshot | null {
  const { surfaceSnapshotStore } = useArtifactTabContext();
  return useSyncExternalStore(
    surfaceSnapshotStore.subscribe,
    surfaceSnapshotStore.get,
    surfaceSnapshotStore.get,
  ) as ArtifactSurfaceSnapshot | null;
}

function ArtifactTabSurfaceReplay({ snapshot, children }: { snapshot: ArtifactSurfaceSnapshot; children: ReactNode }) {
  return (
    <ArtifactDismissScopeProvider value={snapshot.dismissScope}>
      <SplashScopeContext.Provider value={snapshot.splashScope}>
        <ArtifactShownFileContext.Provider value={snapshot.shownFile}>
          <ArtifactCommentsContextReplay value={snapshot.comments}>
            <ArtifactListComposeContext.Provider value={snapshot.listCompose}>
              <ArtifactReviewContextReplay value={snapshot.review}>
                <ArtifactSurfaceContext.Provider value={snapshot.surface}>
                  <ArtifactFindContext value={snapshot.find}>
                    <ArtifactFindFrameContext value={snapshot.findFrame}>
                      <ArtifactBacklinksContext.Provider value={snapshot.backlinks}>
                        <ArtifactPhoneTalkContext.Provider value={snapshot.phoneTalk}>
                          <ArtifactPageForkContext.Provider value={snapshot.pageFork}>
                            {children}
                          </ArtifactPageForkContext.Provider>
                        </ArtifactPhoneTalkContext.Provider>
                      </ArtifactBacklinksContext.Provider>
                    </ArtifactFindFrameContext>
                  </ArtifactFindContext>
                </ArtifactSurfaceContext.Provider>
              </ArtifactReviewContextReplay>
            </ArtifactListComposeContext.Provider>
          </ArtifactCommentsContextReplay>
        </ArtifactShownFileContext.Provider>
      </SplashScopeContext.Provider>
    </ArtifactDismissScopeProvider>
  );
}

/** (2) Workspace tab second row: rendered directly at the shell's position (no portal), sharing the tab's single surface state. */
export function ArtifactTabToolRowView({ tab, handFocus }: TabToolRowProps<"artifact">) {
  const { toolRowElRef } = useArtifactTabContext();
  const snapshot = useSurfaceSnapshot();
  const rowRef = useRef<HTMLDivElement | null>(null);
  const setRowEl = useCallback((el: HTMLDivElement | null) => {
    rowRef.current = el;
    toolRowElRef.current = el;
  }, [toolRowElRef]);

  useEffect(() => () => {
    if (toolRowElRef.current === rowRef.current) {
      toolRowElRef.current = null;
    }
  }, [toolRowElRef]);

  if (!snapshot?.surface) return null;
  return (
    <ArtifactTabSurfaceReplay snapshot={snapshot}>
      <div ref={setRowEl} className="contents">
        <ArtifactTabToolRow maximized={tab.maximized} onHandFocus={handFocus} />
      </div>
    </ArtifactTabSurfaceReplay>
  );
}

function ArtifactTabContentInner({
  tab,
  registerEscape,
  forwardEscape,
  focusPane,
  dismissScopeId,
}: TabContentProps<"artifact"> & { dismissScopeId: symbol }) {
  const { data, seed, switching, failedVersion, retry, contentElRef, toolRowElRef } = useArtifactTabContext();
  const [containerEl, setContainerEl] = useState<HTMLDivElement | null>(null);
  const containerRef = useRef<HTMLDivElement | null>(null);
  const setContainer = useCallback((el: HTMLDivElement | null) => {
    containerRef.current = el;
    contentElRef.current = el;
    setContainerEl(el);
  }, [contentElRef]);

  useEffect(() => () => {
    if (contentElRef.current === containerRef.current) {
      contentElRef.current = null;
    }
  }, [contentElRef]);

  const surface = useArtifactSurface();
  const comments = useArtifactComments();
  const review = useArtifactReview();
  const find = useArtifactFind();
  const backlinks = useArtifactBacklinksHere();
  const findKeyDown = useArtifactFindKeyDown();

  useArtifactFindBodyShortcut(tab.paneFocused && tab.visible ? containerEl : null);

  // Matches `useArtifactSurfaceKeyDown` (`ArtifactSurface.tsx`) step-for-step, scoped strictly to this pane:
  // 1. Find bar -> 2. Top dismissable card of THIS pane -> 3. Focused Comments panel -> 4. Focused Files panel
  // -> 5. Focused Backlinks section -> 6. Comment mode -> unhandled (`false`, falls through to the tab shell).
  // The shell skips defaultPrevented and IME keys before calling; still guard modal layers and IME directly
  // (swallowing IME Escape with `true` so nothing outside the module reacts to it either).
  const handleEscape = useEffectEvent((event: KeyboardEvent): boolean => {
    if (event.isComposing || event.keyCode === 229) return true;
    if (event.defaultPrevented) return false;
    const container = containerRef.current;
    if (container && isModalLayerOpen(docOf(container))) return false;
    if (find?.open) {
      container?.focus({ preventScroll: true });
      find.close();
      return true;
    }
    if (container && escapeTopCardInScope(docOf(container), dismissScopeId, event)) {
      return true;
    }
    // Prefer the key event's target (real keydown in pane); fall back to activeElement when synthetic (forwardEscape).
    const active = isElementNode(event.target) && container?.contains(event.target)
      ? event.target
      : (container ? docOf(container).activeElement : null);
    if (
      comments?.panelOpen
      && isElementNode(active)
      && container?.contains(active)
      && active.closest("[data-testid='artifact-comments-panel']")
    ) {
      // Comments toggle lives inside ToolRow; pass its root so focus returns to the toggle (falling back to ⋯).
      surface.closeComments(toolRowElRef.current ?? container);
      return true;
    }
    if (
      surface.filesOpen
      && isElementNode(active)
      && container?.contains(active)
      && active.closest("[data-testid='artifact-files-panel']")
    ) {
      surface.closeFiles();
      return true;
    }
    if (
      backlinks?.open
      && !backlinks.phone
      && isElementNode(active)
      && container?.contains(active)
      && active.closest("[data-testid='artifact-backlinks-section']")
    ) {
      backlinks.setOpen(false);
      backlinks.strip()?.focus();
      return true;
    }
    if (review?.handleEscape()) {
      return true;
    }
    return false;
  });

  useEffect(() => registerEscape((event) => handleEscape(event)), [registerEscape]);

  // Registered once when Content mounts (before any popover/card opens), so LIFO `onExternalLeave`
  // lets open popovers/bubbles of THIS pane consume Porthole Escape first and only forwards truly unconsumed Escape.
  useEffect(() => onExternalLeave((leave) => {
    if (leave.area !== "artifact-frame") return false;
    const container = containerRef.current;
    if (!container || !leave.host || !artifactHostBelongsToContainer(container, leave.host)) return false;
    if (leave.kind === "press") {
      focusPane();
      return false;
    }
    if (leave.kind === "escape") {
      forwardEscape();
      return true;
    }
    return false;
  }), [focusPane, forwardEscape]);

  const parentFrameSlot = useArtifactFrameHostSlot();
  const tabFrameSlot = useMemo(
    () => ({
      ...parentFrameSlot,
      occluded: parentFrameSlot.occluded || !tab.visible,
    }),
    [parentFrameSlot, tab.visible],
  );

  if (!data) {
    return <ArtifactLoadingArea kind={seed?.kind ?? null} testId="artifact-tab-loading" />;
  }

  return (
    <div
      ref={setContainer}
      tabIndex={-1}
      data-artifact-focus=""
      data-testid="artifact-tab-content"
      onKeyDown={findKeyDown}
      className="flex min-h-0 flex-1 flex-col outline-none"
    >
      <ArtifactFrameHostContext.Provider value={tabFrameSlot}>
        <ArtifactSurfaceMain switching={switching} failedVersion={failedVersion} onRetry={retry} />
      </ArtifactFrameHostContext.Provider>
    </div>
  );
}

/** (8)/(9) Workspace tab body: rendered directly at the shell's position (no portal), sharing the tab's single surface state. */
export function ArtifactTabContent(props: TabContentProps<"artifact">) {
  const { seed } = useArtifactTabContext();
  const snapshot = useSurfaceSnapshot();
  if (!snapshot?.surface || !snapshot.dismissScope) {
    return <ArtifactLoadingArea kind={seed?.kind ?? null} testId="artifact-tab-loading" />;
  }
  return (
    <ArtifactTabSurfaceReplay snapshot={snapshot}>
      <ArtifactTabContentInner {...props} dismissScopeId={snapshot.dismissScope.id} />
    </ArtifactTabSurfaceReplay>
  );
}

/**
 * Headless sibling runtime mounted inside `ArtifactTabProvider` once viewer data is ready, owning
 * the tab's single `ArtifactSurfaceProvider` (comments, comment mode, find bar, files panel, backlinks,
 * version notices, phone talk bar, dialogs) and mirroring its context bundle to `ToolRow` and `Content`
 * without portals and without remounting the shell's `children`.
 */
export function ArtifactTabSurfaceRuntime({
  tab,
  data,
  shownKey,
  shownPath,
  onShowFile,
  onDeleted,
  onPickVersion,
  onShowLatest,
}: {
  tab: TabState<"artifact">;
  data: ArtifactViewerData;
  shownKey: string;
  shownPath: string | null;
  onShowFile: (path: string | null) => void;
  onDeleted: () => void;
  onPickVersion: (version: number | null) => void;
  onShowLatest: () => void;
}) {
  const { contentElRef } = useArtifactTabContext();
  const [dismissScope] = useState<ArtifactDismissScope>(() => ({
    id: Symbol("artifact-tab-dismiss"),
    ownsHost: (host) => artifactHostBelongsToContainer(contentElRef.current, host),
  }));

  const phone = tab.layout === "phone";
  // Match today's `openArtifactLegacy` (`artifactLegacyOpener.ts:107`): open the comment list when
  // either `openComments` or `commentId` is set, focusing `commentId` when provided.
  const listOn = useMemo<ArtifactCommentsOpening | null>(
    () => (tab.openSeq >= 0 && (tab.ref.openComments || tab.ref.commentId !== undefined)
      ? { at: tab.ref.commentId ? asArtifactCommentId(tab.ref.commentId) : null }
      : null),
    [tab.openSeq, tab.ref.commentId, tab.ref.openComments],
  );
  const splashKey = `${tab.tabId}#${shownKey}`;

  return (
    <ArtifactDismissScopeProvider value={dismissScope}>
      <ArtifactSplashScope openingKey={splashKey} size="side">
        <ArtifactShownFileProvider path={shownPath} onShow={onShowFile}>
          <ArtifactSurfaceProvider
            data={data}
            shownKey={shownKey}
            onDeleted={onDeleted}
            kind="viewer"
            phone={phone}
            fit={phone ? "sheet" : "measure"}
            onPickVersion={onPickVersion}
            onShowLatest={onShowLatest}
            listOn={listOn}
          >
            <ArtifactTabSurfaceCapture tab={tab} />
          </ArtifactSurfaceProvider>
        </ArtifactShownFileProvider>
      </ArtifactSplashScope>
    </ArtifactDismissScopeProvider>
  );
}

/** Actionable retry view when an Artifact fails to load (network/transient error). */
export function ArtifactTabFailedView({ onRetry }: { onRetry: () => void }) {
  const { formatMessage } = useIntl();
  return (
    <div className="flex min-h-0 flex-1 items-center justify-center p-6" data-testid="artifact-tab-failed">
      <EmptyState
        icon={<FileX size={36} />}
        title={formatMessage({ id: "artifacts.frame.failedTitle" })}
        action={(
          <Button type="button" variant="outline" size="md" onClick={onRetry} data-testid="artifact-tab-retry">
            <RefreshCw />
            {formatMessage({ id: "artifacts.frame.retry" })}
          </Button>
        )}
      />
    </div>
  );
}
