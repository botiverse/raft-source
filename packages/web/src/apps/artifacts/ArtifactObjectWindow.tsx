import { useCallback, useEffect, useEffectEvent, useMemo, useState } from "react";
import { useLocation, useNavigate } from "react-router-dom";
import type { ArtifactKind } from "@botiverse/raft-shared";

import {
  ObjectWindowOtherServerPlaceholder,
  isObjectWindowServerLive,
  openObjectWindowInMain,
  raiseMainWindow,
  registerObjectWindowKind,
  resetObjectWindowPinchZoom,
  resolveObjectWindowMainServer,
  setObjectWindowTitle,
  useObjectWindow,
  useObjectWindowEdge,
  useObjectWindowServer,
} from "../../features/objectWindows";
import type { ObjectWindowRenderProps } from "../../features/objectWindows";
import { useServerStore } from "../../store/serverStore";
import { useArtifactsAppName } from "./ArtifactLinkPreview";
import { artifactOpenPath } from "./artifactLinks";
import type { ArtifactLinkTarget } from "./artifactLinks";
import { artifactCardSeed } from "./artifactOpenIntent";
import { ARTIFACT_OBJECT_WINDOW_KIND, artifactMainWindowReturn, artifactWindowOriginOf, artifactWindowPayloadOf, registerArtifactWindowOrigin } from "./artifactWindowOpening";
import { ArtifactWindowFrameBar } from "./ArtifactWindowFrameBar";
import { openArtifact } from "./artifactOpenEarly";
import { artifactSource } from "./artifactSource";
import { DeferredArtifactViewer } from "./ArtifactSideViewerHost";

/**
 * The version each Artifact window shows now, by its payload (the store's object: the same across a reload, another
 * on a replacement): a version picked in the window (its history, Back to Latest; null: the latest) is what Open in
 * main window opens, not the one it was opened at (read before the window closes). Forgotten as the window's view
 * goes.
 */
const shownVersions = new WeakMap<object, number | null>();
/** The key of a payload that is no object (never an Artifact window's: it draws nothing). */
const NO_PAYLOAD = {};

/**
 * The server whose Artifacts home the main window opens it in, as the canonical link's page decides it
 * (ArtifactPermalink): `open`'s `opensIn`, the Artifact's own server, for a member reading it there (its answer's
 * frame ticket kept for the viewer about to open, artifactOpenEarly); a public one read as an outsider, here; `open`'s
 * one 404, for an Artifact of a joint channel the reader sees from another of their servers, where `locate` finds it
 * seen from. The current server when nothing else is known.
 */
async function mainServerSlug(target: ArtifactLinkTarget, ownerServer?: { id: string; slug: string } | null): Promise<string | null> {
  const current = useServerStore.getState().current;
  const fallback = ownerServer?.slug ?? current?.slug ?? null;
  try {
    const { opensIn } = await openArtifact(target);
    return opensIn?.slug ?? fallback;
  } catch (error) {
    const locateServer = ownerServer ?? (current ? { id: current.id, slug: current.slug } : null);
    if (!locateServer) return fallback;
    // refusal-ok: only open's neutral 404 asks where the Artifact lives.
    if ((error as { status?: unknown } | null)?.status !== 404) return fallback;
    try {
      const location = await artifactSource().locate(target.id, locateServer);
      return location.serverArtifactsOff ? fallback : location.serverSlug;
    } catch {
      return fallback;
    }
  }
}

/** Whether `pathname` (`/s/<slug>/…`) is a page of a server the reader is still in: an origin on a server they left goes to the Artifacts home instead. */
function isReadersServerPage(pathname: string): boolean {
  const slug = pathname.split("/")[2];
  if (!slug) return false;
  let decoded: string;
  try {
    decoded = decodeURIComponent(slug);
  } catch {
    return false;
  }
  return useServerStore.getState().servers.some((server) => server.slug === decoded);
}

/**
 * Registers the Artifact kind of object window (#337 PR3): what its window
 * draws (ArtifactWindowView), and Open in main window (its head's button and
 * Window › Open in Main Window), which raises the main window and shows the
 * Artifact there, at the version the window shows. Mounted once at the
 * authenticated shell level beside ObjectWindowsHost (above `MainLayout`, so
 * it stays open across server switches; core imports no app). Renders nothing.
 *
 * Open in main window returns the Artifact to where it was opened from
 * (xxchan 11-21, #proj-workspace:#353): this registers the main window's
 * page as its router has it (registerArtifactWindowOrigin), which a window
 * keeps as it opens (its payload's `origin`), and Open in main window opens
 * the Artifact over that page (artifactMainWindowReturn: `?artifact=`,
 * `&version=` when pinned, `&from=other`), as that page opens it: beside its
 * conversation, the shell's card, Activity's or Search's slot, the Artifacts
 * home's viewer. In place of the entry on screen where the main window is on
 * that page still (it opens there again), else a new entry, so Back returns
 * to where the reader was. An origin on a server the reader is no longer in
 * opens it as a window without one does (below); a conversation gone since
 * (deleted or left) shows as its page does, its own not-found state. A window that keeps no origin (opened before windows kept one, or
 * from a page outside a server's) opens it as before: the Artifacts home's
 * viewer (`?artifact=`, `&version=` when pinned: its full-window viewer,
 * Remy's design: "the main window opens it where it opens there") of the
 * server it opens in (mainServerSlug).
 */
export function ArtifactObjectWindows() {
  const navigate = useNavigate();
  const location = useLocation();
  // The main window's page, read when a window opens (an opener's click) and at Open in main window: the latest.
  const mainPage = useEffectEvent(() => artifactWindowOriginOf(location.pathname, location.search));
  const openInMain = useEffectEvent((payload: unknown) => {
    // Read now, with the window and its view still there (openObjectWindowInMain closes it once this returns).
    const artifact = artifactWindowPayloadOf(payload);
    if (!artifact) return;
    const known = typeof payload === "object" && payload !== null && shownVersions.has(payload);
    const target = { id: artifact.target.id, version: known ? shownVersions.get(payload as object) ?? null : artifact.target.version };
    const { accessible, server: targetServer } = resolveObjectWindowMainServer(payload);
    void raiseMainWindow();
    if (!accessible) return;
    const back = artifactMainWindowReturn(artifact.origin, target, mainPage());
    if (back && isReadersServerPage(back.pathname)) {
      void navigate({ pathname: back.pathname, search: back.search }, { replace: back.replace });
      return;
    }
    void mainServerSlug(target, targetServer ? { id: targetServer.id, slug: targetServer.slug } : null).then((slug) => {
      // `from=other`: not a search hit (the address's default); the window's own opening was counted already.
      if (slug) void navigate(`/s/${encodeURIComponent(slug)}${artifactOpenPath(target.id, target.version, "other")}`);
    });
  });
  useEffect(() => registerArtifactWindowOrigin(() => mainPage()), []);
  useEffect(() => registerObjectWindowKind<unknown>(ARTIFACT_OBJECT_WINDOW_KIND, ArtifactWindowView, {
    openInMain: (payload) => openInMain(payload),
    // Trackpad pinch zooms the Artifact as in Chrome; only here, never in the main window (xxchan, #proj-workspace:#359).
    pinchZoom: true,
  }), []);
  return null;
}

/**
 * An Artifact's object window: the viewer the main window shows (the same
 * component, its comments, versions, find and ⋯), filling the window, in its
 * window mode (ArtifactViewer `inWindow`): a frame bar of its own is the
 * window's title bar (ArtifactWindowFrameBar: clear of the traffic lights or
 * the caption buttons, the drag region), its head under it the tool row, with
 * Copy link, ⋯ (Open in system browser its first item) and Open in main
 * window in place of Expand and Close (the window's own close or ⌘W closes
 * it, never Esc). Its links and its navigation act in the main window
 * (features/objectWindows); the window keeps its Artifact. The window's title
 * is the Artifact's once it has loaded (the app's name for one it can't show). Mounted once by the
 * user-scoped `AppObjectWindows` wrapper (above `MainLayout`, so it stays open
 * across server switches; core imports no app). Renders nothing.
 */
function ArtifactWindowView({ name, payload, server, close }: ObjectWindowRenderProps<unknown>) {
  const artifact = useMemo(() => artifactWindowPayloadOf(payload), [payload]);
  const objectWindow = useObjectWindow();
  const {
    isOtherServer,
    serverName: ownerServerName,
    canSwitch: canSwitchToOwner,
    switchToServer: handleSwitchToOwnerServer,
  } = useObjectWindowServer(server);

  const openInMain = useCallback(() => openObjectWindowInMain(name), [name]);
  const inWindow = useMemo(() => ({ onOpenInMain: openInMain }), [openInMain]);
  // Its title: the Artifact's once loaded; the app's name for one that can't be shown (never the one it showed
  // before). Preserved across server switches away from the Artifact's server so the frame bar never blanks out.
  const appName = useArtifactsAppName();
  const seed = useMemo(() => (artifact ? artifactCardSeed(artifact.target) : null), [artifact]);
  const [cachedFrame, setCachedFrame] = useState<{ title: string | null; kind: ArtifactKind | null }>(() => ({
    title: seed?.title ?? (objectWindow?.doc.title && objectWindow.doc.title !== document.title ? objectWindow.doc.title : null),
    kind: seed?.kind ?? null,
  }));
  const [activeVersion, setActiveVersion] = useState<number | null>(() => artifact?.target.version ?? null);
  const effectiveTarget = useMemo(
    () => (artifact ? { id: artifact.target.id, version: activeVersion } : null),
    [activeVersion, artifact],
  );
  const showTitle = useCallback((title: string | null) => {
    if (!isObjectWindowServerLive(server)) return;
    setObjectWindowTitle(name, title ?? appName, payload);
    setCachedFrame((prev) => (prev.title === title ? prev : { ...prev, title }));
  }, [name, appName, payload, server]);
  const showKind = useCallback((kind: ArtifactKind | null) => {
    if (!isObjectWindowServerLive(server)) return;
    setCachedFrame((prev) => (prev.kind === kind ? prev : { ...prev, kind }));
  }, [server]);
  const keyed: object = typeof payload === "object" && payload !== null ? payload : NO_PAYLOAD;
  // Forgotten as this view goes (a reload's view shows the payload's version again); read before that by Open in main
  // window, which closes the window first.
  useEffect(() => () => {
    shownVersions.delete(keyed);
  }, [keyed]);
  const showVersion = useCallback((version: number | null) => {
    shownVersions.set(keyed, version);
    setActiveVersion(version);
    resetObjectWindowPinchZoom(name, payload);
  }, [keyed, name, payload]);
  const fallbackWindowObject = useMemo(
    () => (cachedFrame.title || cachedFrame.kind ? { title: cachedFrame.title, kind: cachedFrame.kind } : null),
    [cachedFrame.kind, cachedFrame.title],
  );
  const edge = useObjectWindowEdge();
  if (!artifact || !effectiveTarget) return null;
  return (
    <div className="relative isolate flex h-dvh min-h-0 flex-col bg-layer-canvas" data-testid="artifact-object-window">
      {isOtherServer && server ? (
        <>
          <ArtifactWindowFrameBar title={cachedFrame.title ?? appName} kind={cachedFrame.kind} />
          <ObjectWindowOtherServerPlaceholder
            kind="artifact"
            serverName={ownerServerName || server.name}
            canSwitch={canSwitchToOwner}
            onSwitch={handleSwitchToOwnerServer}
          />
        </>
      ) : (
        <DeferredArtifactViewer
          target={effectiveTarget}
          source={artifact.source}
          expanded
          covering={false}
          onClose={close}
          onShownTitle={showTitle}
          onShownKind={showKind}
          fallbackWindowObject={fallbackWindowObject}
          onShowVersion={showVersion}
          inWindow={inWindow}
        />
      )}
      {/* Linux / Windows 10: the window's own 1px edge, over the content, under the window controls (objectWindowEdge). */}
      {edge ? <div aria-hidden className="pointer-events-none absolute inset-0 z-raised border border-line-seam" data-testid="artifact-object-window-edge" /> : null}
    </div>
  );
}
