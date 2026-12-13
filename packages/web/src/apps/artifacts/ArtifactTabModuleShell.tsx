import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { asArtifactId } from "@botiverse/raft-shared";
import type { ArtifactId } from "@botiverse/raft-shared";

import type { TabContentProps, TabProviderProps, TabToolRowProps } from "../../workspace/tabModule";
import { trackArtifactOpened } from "./artifactAnalytics";
import { ArtifactLoadingArea } from "./ArtifactLoadingSplash";
import { artifactCardSeed, prefetchArtifactContentDns } from "./artifactOpenIntent";
import { useArtifactViewer } from "./artifactSource";
import {
  ArtifactTabContext,
  createArtifactTabLiveStore,
  createExternalValueStore,
  useArtifactTabContext,
} from "./artifactTabContext";
import type {
  ArtifactTabContextValue,
  ArtifactTabStatus,
  ArtifactTabViewsExports,
} from "./artifactTabContext";
import { loadArtifactFrame, loadArtifactTabViews, loadedArtifactTabViews } from "./artifactViewerChunk";

interface ShownSelection {
  openSeq: number;
  version: number | null | undefined;
  attempt: number;
}

interface ShownFileSelection {
  openSeq: number;
  path: string | null;
}

interface ViewsLoadState {
  views: ArtifactTabViewsExports | null;
  failedAttempt: number | null;
}

const NOOP = () => {};

function ArtifactTabInvalidProvider({ children }: { children: TabProviderProps<"artifact">["children"] }) {
  const [liveStore] = useState(createArtifactTabLiveStore);
  const [surfaceSnapshotStore] = useState(() => createExternalValueStore<unknown>(null));
  const contentElRef = useRef<HTMLDivElement | null>(null);
  const toolRowElRef = useRef<HTMLDivElement | null>(null);
  const contextValue = useMemo<ArtifactTabContextValue>(
    () => ({
      status: "unavailable",
      data: null,
      seed: null,
      switching: false,
      failedVersion: null,
      retry: NOOP,
      views: null,
      viewsFailed: false,
      retryViews: NOOP,
      liveStore,
      surfaceSnapshotStore,
      contentElRef,
      toolRowElRef,
    }),
    [liveStore, surfaceSnapshotStore],
  );
  return (
    <ArtifactTabContext.Provider value={contextValue}>
      {children}
    </ArtifactTabContext.Provider>
  );
}

function ArtifactTabLoadedProvider({
  validId,
  tab,
  children,
}: {
  validId: ArtifactId;
  tab: TabProviderProps<"artifact">["tab"];
  children: TabProviderProps<"artifact">["children"];
}) {
  const refVersion = tab.ref.version ?? null;
  const refFile = tab.ref.file ?? null;

  const [liveStore] = useState(createArtifactTabLiveStore);
  const [surfaceSnapshotStore] = useState(() => createExternalValueStore<unknown>(null));
  const contentElRef = useRef<HTMLDivElement | null>(null);
  const toolRowElRef = useRef<HTMLDivElement | null>(null);

  const [shown, setShown] = useState<ShownSelection>(() => ({
    openSeq: tab.openSeq,
    version: undefined,
    attempt: 0,
  }));
  const [fileSel, setFileSel] = useState<ShownFileSelection>(() => ({
    openSeq: tab.openSeq,
    path: refFile,
  }));
  const [closedBySelf, setClosedBySelf] = useState(false);
  const [viewsLoad, setViewsLoad] = useState<ViewsLoadState>(() => ({
    views: loadedArtifactTabViews() ?? null,
    failedAttempt: null,
  }));
  const [viewsAttempt, setViewsAttempt] = useState(0);
  const views = viewsLoad.views;
  const viewsFailed = views === null && viewsLoad.failedAttempt === viewsAttempt;

  const activeShown = shown.openSeq === tab.openSeq ? shown : null;
  const shownVersion = activeShown && activeShown.version !== undefined ? activeShown.version : refVersion;
  const attempt = activeShown?.attempt ?? 0;
  const shownPath = fileSel.openSeq === tab.openSeq ? fileSel.path : refFile;

  const target = useMemo(
    () => ({ id: validId, version: shownVersion }),
    [validId, shownVersion],
  );
  const result = useArtifactViewer(target, attempt);
  const seed = useMemo(() => artifactCardSeed(target), [target]);

  useEffect(() => {
    prefetchArtifactContentDns(validId);
  }, [validId]);

  useEffect(() => {
    if (views) return;
    let cancelled = false;
    void loadArtifactTabViews().then(
      (mod) => {
        if (!cancelled) setViewsLoad({ views: mod, failedAttempt: null });
      },
      () => {
        if (!cancelled) setViewsLoad({ views: null, failedAttempt: viewsAttempt });
      },
    );
    void loadArtifactFrame().catch(() => {});
    return () => { cancelled = true; };
  }, [views, viewsAttempt]);

  const data = result.status === "ok" ? result.data : null;
  const switching = result.status === "ok" && result.switching;
  const failedVersion = result.status === "ok" && result.failed ? (shownVersion ?? "latest") : null;

  const trackedOpenRef = useRef(false);
  useEffect(() => {
    if (!data || trackedOpenRef.current) return;
    trackedOpenRef.current = true;
    trackArtifactOpened(data, "other", tab.layout === "phone" ? "phone" : tab.maximized ? "maximized" : "side");
  }, [data, tab.layout, tab.maximized]);

  const pickVersion = useCallback((version: number | null) => {
    setShown({ openSeq: tab.openSeq, version, attempt: 0 });
  }, [tab.openSeq]);

  const showLatest = useCallback(() => {
    setShown({ openSeq: tab.openSeq, version: null, attempt: shownVersion === null ? attempt + 1 : 0 });
  }, [attempt, shownVersion, tab.openSeq]);

  const retry = useCallback(() => {
    setShown({ openSeq: tab.openSeq, version: shownVersion, attempt: attempt + 1 });
  }, [attempt, shownVersion, tab.openSeq]);

  const retryViews = useCallback(() => {
    setViewsAttempt((n) => n + 1);
  }, []);

  const handleShowFile = useCallback((path: string | null) => {
    setFileSel({ openSeq: tab.openSeq, path });
  }, [tab.openSeq]);

  const handleDeleted = useCallback(() => {
    setClosedBySelf(true);
  }, []);

  const status: ArtifactTabStatus = closedBySelf
    ? "closed"
    : result.status === "unavailable"
      ? (result.transientError ? "failed" : "unavailable")
      : data
        ? "ready"
        : "loading";

  const contextValue = useMemo<ArtifactTabContextValue>(
    () => ({
      status,
      data,
      seed,
      switching,
      failedVersion,
      retry,
      views,
      viewsFailed,
      retryViews,
      liveStore,
      surfaceSnapshotStore,
      contentElRef,
      toolRowElRef,
    }),
    [status, data, seed, switching, failedVersion, retry, views, viewsFailed, retryViews, liveStore, surfaceSnapshotStore],
  );

  const shownKey = `${shownVersion ?? "latest"}#${attempt}`;
  const SurfaceRuntime = data && views && status === "ready" ? views.ArtifactTabSurfaceRuntime : null;

  // Keep `{children}` at fixed child index 1 for the entire life of the tab so the shell's children
  // never unmount or remount across `loading -> ready -> closed`. `SurfaceRuntime` mounts at index 0
  // and mirrors its single `ArtifactSurfaceProvider` context bundle into `surfaceSnapshotStore`, which
  // `ToolRow` and `Content` replay directly at the shell's own React positions (no portals).
  return (
    <ArtifactTabContext.Provider value={contextValue}>
      {SurfaceRuntime && data ? (
        <SurfaceRuntime
          tab={tab}
          data={data}
          shownKey={shownKey}
          shownPath={shownPath}
          onShowFile={handleShowFile}
          onDeleted={handleDeleted}
          onPickVersion={pickVersion}
          onShowLatest={showLatest}
        />
      ) : null}
      {children}
    </ArtifactTabContext.Provider>
  );
}

/**
 * Lightweight per-tab Provider kept in the workspace module registry without pulling `ArtifactSurface`
 * or `Porthole` into the first-screen bundle (`ArtifactTabViews` loads via `deferredModule`).
 */
export function ArtifactTabProvider({ tab, children }: TabProviderProps<"artifact">) {
  const rawId = tab.ref.artifactId.trim();
  if (!rawId) {
    return <ArtifactTabInvalidProvider>{children}</ArtifactTabInvalidProvider>;
  }
  return (
    <ArtifactTabLoadedProvider validId={asArtifactId(rawId)} tab={tab}>
      {children}
    </ArtifactTabLoadedProvider>
  );
}

/** (2) Renders the Artifact tab's second row directly inside the shell's React tree (no portal). */
export function ArtifactTabToolRowSlot(props: TabToolRowProps<"artifact">) {
  const { views } = useArtifactTabContext();
  if (!views) return null;
  const Row = views.ArtifactTabToolRowView;
  return <Row {...props} />;
}

/** (8)/(9) Renders the Artifact tab's body directly inside the shell's React tree (no portal). */
export function ArtifactTabContentSlot(props: TabContentProps<"artifact">) {
  const { views, data, seed } = useArtifactTabContext();
  if (!views || !data) {
    return <ArtifactLoadingArea kind={seed?.kind ?? null} testId="artifact-tab-loading" />;
  }
  const Body = views.ArtifactTabContent;
  return <Body {...props} />;
}
