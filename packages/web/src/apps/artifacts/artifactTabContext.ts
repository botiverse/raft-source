import { createContext, createElement, useCallback, useContext, useSyncExternalStore } from "react";
import type { ComponentType, RefObject } from "react";
import { useIntl } from "react-intl";
import { FileText } from "lucide-react";
import { isArtifactFramedKind } from "@botiverse/raft-shared";
import type { ArtifactCard, ArtifactViewerData } from "@botiverse/raft-shared";

import type {
  TabAvailability,
  TabBackground,
  TabContentProps,
  TabLabel,
  TabNew,
  TabState,
  TabToolRowProps,
} from "../../workspace/tabModule";
import { artifactKindIcon } from "./ArtifactCardParts";

export type ArtifactTabStatus = "loading" | "ready" | "unavailable" | "failed" | "closed";

/** Live signals synced from inside `ArtifactSurfaceProvider` for the tab's hooks. */
export interface ArtifactTabLiveState {
  /** Live title (reflects in-place renames immediately). */
  title: string;
  /** Number of new comments posted by others while this tab was hidden (`!tab.visible`). */
  unreadComments: number;
  /** Whether a newer version was published while this tab was hidden (`!tab.visible`). */
  hasNewerVersion: boolean;
  /** True while the framed page is still starting or the reader is in active comment review mode. */
  keepLoaded: boolean;
}

export interface ExternalValueStore<T> {
  get: () => T;
  set: (next: T) => void;
  subscribe: (listener: () => void) => () => void;
}

export function createExternalValueStore<T>(
  initial: T,
  isEqual: (a: T, b: T) => boolean = Object.is,
): ExternalValueStore<T> {
  let current = initial;
  const listeners = new Set<() => void>();
  return {
    get: () => current,
    set: (next) => {
      if (isEqual(current, next)) return;
      current = next;
      for (const listener of [...listeners]) listener();
    },
    subscribe: (listener) => {
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
  };
}

export function createArtifactTabLiveStore(): ExternalValueStore<ArtifactTabLiveState | null> {
  return createExternalValueStore<ArtifactTabLiveState | null>(null, (a, b) => (
    a === b
    || (
      a !== null
      && b !== null
      && a.title === b.title
      && a.unreadComments === b.unreadComments
      && a.hasNewerVersion === b.hasNewerVersion
      && a.keepLoaded === b.keepLoaded
    )
  ));
}

/** Lazy-loaded tab view components (`ArtifactTabViews.tsx`), kept out of the first-screen bundle. */
export interface ArtifactTabViewsExports {
  ArtifactTabSurfaceRuntime: ComponentType<{
    tab: TabState<"artifact">;
    data: ArtifactViewerData;
    shownKey: string;
    shownPath: string | null;
    onShowFile: (path: string | null) => void;
    onDeleted: () => void;
    onPickVersion: (version: number | null) => void;
    onShowLatest: () => void;
  }>;
  ArtifactTabToolRowView: ComponentType<TabToolRowProps<"artifact">>;
  ArtifactTabContent: ComponentType<TabContentProps<"artifact">>;
  ArtifactTabFailedView: ComponentType<{ onRetry: () => void }>;
}

export interface ArtifactTabContextValue {
  status: ArtifactTabStatus;
  data: ArtifactViewerData | null;
  seed: ArtifactCard | null;
  switching: boolean;
  failedVersion: number | "latest" | null;
  retry: () => void;
  views: ArtifactTabViewsExports | null;
  viewsFailed: boolean;
  retryViews: () => void;
  liveStore: ExternalValueStore<ArtifactTabLiveState | null>;
  /** Opaque snapshot of the single `ArtifactSurfaceProvider` context bundle, replayed directly inside `ToolRow` and `Content`. */
  surfaceSnapshotStore: ExternalValueStore<unknown>;
  /** Content container DOM element for per-pane Porthole `ownsHost` dismissal scoping. */
  contentElRef: RefObject<HTMLDivElement | null>;
  /** Tool-row container DOM element so Esc closing Comments returns focus to the Comments toggle inside `ToolRow`. */
  toolRowElRef: RefObject<HTMLDivElement | null>;
}

export const ArtifactTabContext = createContext<ArtifactTabContextValue | null>(null);

export function useArtifactTabContext(): ArtifactTabContextValue {
  const ctx = useContext(ArtifactTabContext);
  if (!ctx) throw new Error("Artifact tab hooks and views must render inside ArtifactTabProvider");
  return ctx;
}

function useArtifactTabLive(): ArtifactTabLiveState | null {
  const { liveStore } = useArtifactTabContext();
  return useSyncExternalStore(liveStore.subscribe, liveStore.get, liveStore.get);
}

/** (1) Tab label: kind icon + live title, hiding title & kind while unavailable or closed (F11). */
export function useArtifactTabLabel(_tab: TabState<"artifact">): TabLabel {
  const { status, data, seed } = useArtifactTabContext();
  const live = useArtifactTabLive();
  if (status === "unavailable" || status === "closed") {
    return { source: "object", icon: createElement(FileText), title: null };
  }
  const kind = data?.card.kind ?? seed?.kind ?? null;
  const title = live?.title ?? data?.card.title ?? seed?.title ?? null;
  return {
    source: "object",
    icon: kind ? artifactKindIcon(kind) : createElement(FileText),
    title,
  };
}

/** (2) Second row is shown once the Artifact surface and tab views chunk are mounted and available. */
export function useArtifactTabHasToolRow(_tab: TabState<"artifact">): boolean {
  const { status, data, views } = useArtifactTabContext();
  return status === "ready" && data !== null && views !== null;
}

/** (4) Background unread indicator: comment count wins over newer-version dot; cleared when visible. */
export function useArtifactTabNew(tab: TabState<"artifact">): TabNew {
  const { status } = useArtifactTabContext();
  const live = useArtifactTabLive();
  if (tab.visible || status !== "ready" || !live) return null;
  if (live.unreadComments > 0) return { count: live.unreadComments };
  if (live.hasNewerVersion) return { dot: true };
  return null;
}

/** (5) Availability: F11 neutral unavailable, actionable Retry on load failure, closed on self-delete. */
export function useArtifactTabAvailability(_tab: TabState<"artifact">): TabAvailability {
  const { formatMessage } = useIntl();
  const { status, views, viewsFailed, retry, retryViews } = useArtifactTabContext();
  const handleRetry = useCallback(() => {
    if (viewsFailed) retryViews();
    else retry();
  }, [retry, retryViews, viewsFailed]);

  if (status === "closed") return { state: "closed" };
  if (status === "unavailable") {
    return { state: "unavailable", message: formatMessage({ id: "artifacts.viewer.unavailableTitle" }) };
  }
  if (status === "failed" || viewsFailed) {
    return {
      state: "actionable",
      view: () => (views
        ? createElement(views.ArtifactTabFailedView, { onRetry: handleRetry })
        : createElement("div", { className: "flex flex-1 items-center justify-center p-6", "data-testid": "artifact-tab-failed" },
            createElement("button", { type: "button", onClick: handleRetry, "data-testid": "artifact-tab-retry" }, formatMessage({ id: "artifacts.frame.retry" })),
          )),
    };
  }
  if (status === "loading" || !views) return { state: "loading" };
  return { state: "ready" };
}

/**
 * (7) Background persistence: returns `null` until both the tab views chunk and the Artifact's kind are known
 * (including while `failed`/`viewsFailed` before a retry succeeds, so the shell never prematurely locks a framed
 * Artifact into `inline`), then `fixed` for Porthole-framed kinds (HTML/Markdown/PDF) and `inline` for
 * native-drawn kinds (image/csv/text/other) or terminal states (`closed`, `unavailable`).
 */
export function useArtifactTabBackground(_tab: TabState<"artifact">): TabBackground | null {
  const { status, data, views, viewsFailed } = useArtifactTabContext();
  const live = useArtifactTabLive();
  if (status === "closed" || status === "unavailable") {
    return { layer: "inline" };
  }
  if (status === "failed" || viewsFailed || !views || !data) return null;
  if (isArtifactFramedKind(data.card.kind)) {
    return { layer: "fixed", keepLoaded: live?.keepLoaded ?? true };
  }
  return { layer: "inline" };
}

/**
 * Returns true when `host` (a cross-origin Artifact frame root) belongs to this tab's `container`,
 * either rendered inline inside `container` or portaled into `<FrameHostLayer>` under a matching
 * `[data-frame-host-entry]` whose `[data-frame-slot]` sits inside `container`.
 */
export function artifactHostBelongsToContainer(container: Element | null, host: Element | null): boolean {
  if (!container || !host) return false;
  if (container.contains(host)) return true;
  const entryId = host.closest("[data-frame-host-entry]")?.getAttribute("data-frame-host-entry");
  if (!entryId) return false;
  for (const slot of container.querySelectorAll("[data-frame-slot]")) {
    if (slot.getAttribute("data-frame-slot") === entryId) return true;
  }
  return false;
}
