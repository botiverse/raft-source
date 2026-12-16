import { useEffect } from "react";
import { emitHostEvent, hasRaftHostCapability, RAFT_HOST_BACK_EVENT } from "../../embed/hostBridge";

export const VIEWPORT_ORIENTATION_CAPABILITY = "viewport:orientation";
export const BACK_INTERCEPT_CAPABILITY = "navigation:back-intercept";
export const ORIENTATION_QUERY_TYPE = "raft:orientation-query";
export const ORIENTATION_CAPABILITY_TYPE = "raft:orientation-capability";
export const VIEWPORT_ORIENTATION_TYPE = "raft:viewport-orientation";
export const OVERLAY_STATE_TYPE = "raft:overlay-state";
export const TABLE_VIEWER_STATE_TYPE = "raft:table-viewer-state";
export const HOST_BACK_REQUEST_TYPE = "raft:host-back";
export const HOST_BACK_RESULT_TYPE = "raft:host-back-result";

export type ArtifactOrientation = "landscape" | "auto";

export interface HostBackResult {
  readonly id: string;
  readonly handled: boolean;
}

/**
 * Only Markdown Artifacts may drive the native phone viewport/back bridge:
 * agent-authored HTML Artifacts stay isolated from `window.RaftHost`.
 */
export function isArtifactOrientationBridgeEnabled(input: {
  readonly kind: string;
  readonly ready: boolean;
  readonly occluded: boolean;
}): boolean {
  return input.kind === "markdown" && input.ready && !input.occluded;
}

interface OrientationBridgeDeps {
  readonly hasCapability?: (capability: string) => boolean;
  readonly emit?: (orientation: ArtifactOrientation) => void;
  readonly emitBackIntercept?: (active: boolean) => void;
  readonly emitBackResult?: (result: HostBackResult) => void;
}

function frameOriginOf(src: string | null | undefined): string | null {
  if (!src) return null;
  try {
    const parsed = new URL(src);
    return parsed.protocol === "https:" || parsed.protocol === "http:" ? parsed.origin : null;
  } catch {
    return null;
  }
}

function contentFrameOf(root: HTMLElement): { readonly iframe: HTMLIFrameElement; readonly win: Window; readonly origin: string } | null {
  const iframe = root.querySelector<HTMLIFrameElement>("iframe:not([data-porthole-door])");
  const win = iframe?.contentWindow;
  if (!iframe || !win) return null;
  const origin = frameOriginOf(iframe.getAttribute("src") || iframe.src);
  if (!origin) return null;
  return { iframe, win, origin };
}

/**
 * Bridges controlled viewport-orientation and back-intercept requests between a
 * Markdown Artifact iframe (`*.w.raftusercontent.com`) and the native mobile shell's
 * `window.RaftHost` (`viewport:orientation` / `navigation:back-intercept`).
 * Each capability is gated on `window.RaftHost.capabilities`; both reset cleanly
 * on iframe reload, pagehide, occlusion, or teardown.
 */
export function attachArtifactOrientationBridge(
  root: HTMLElement,
  ownerWindow: Window,
  deps: OrientationBridgeDeps = {},
): () => void {
  const hasCapability = deps.hasCapability ?? hasRaftHostCapability;
  const emit = deps.emit ?? ((orientation: ArtifactOrientation) => emitHostEvent("viewport:orientation", { orientation }));
  const emitBackIntercept = deps.emitBackIntercept
    ?? ((active: boolean) => emitHostEvent("navigation:back-intercept", { active }));
  const emitBackResult = deps.emitBackResult
    ?? ((result: HostBackResult) => emitHostEvent("navigation:back-result", { id: result.id, handled: result.handled }));
  const supported = hasCapability(VIEWPORT_ORIENTATION_CAPABILITY);
  const backInterceptSupported = hasCapability(BACK_INTERCEPT_CAPABILITY);
  let locked = false;
  let backInterceptActive = false;
  const pendingBackIds = new Set<string>();

  const advertise = () => {
    const frame = contentFrameOf(root);
    if (!frame) return;
    frame.win.postMessage(
      { type: ORIENTATION_CAPABILITY_TYPE, supported, backIntercept: backInterceptSupported },
      frame.origin,
    );
  };

  const resetIfLocked = () => {
    if (!locked) return;
    locked = false;
    emit("auto");
  };

  const resetBackInterceptIfActive = () => {
    if (!backInterceptActive) return;
    backInterceptActive = false;
    emitBackIntercept(false);
  };

  const flushPendingBackResults = () => {
    if (pendingBackIds.size === 0) return;
    for (const id of pendingBackIds) {
      emitBackResult({ id, handled: false });
    }
    pendingBackIds.clear();
  };

  const resetAll = () => {
    resetIfLocked();
    resetBackInterceptIfActive();
    flushPendingBackResults();
  };

  const onVisibilityChange = () => {
    // Native mobile shells reset orientation/overlay state when hiding a cached
    // viewer page; re-assert active locks when the page becomes visible again.
    if (ownerWindow.document.visibilityState !== "visible") return;
    if (supported && locked) {
      emit("landscape");
    }
    if (backInterceptSupported && backInterceptActive) {
      emitBackIntercept(true);
    }
  };

  const onPageShow = () => {
    if (!supported && !backInterceptSupported) return;
    let resynced = false;
    if (supported && locked) {
      emit("landscape");
      resynced = true;
    }
    if (backInterceptSupported && backInterceptActive) {
      emitBackIntercept(true);
      resynced = true;
    }
    if (!resynced) {
      advertise();
    }
  };

  const onHostBack = (event: Event) => {
    if (!backInterceptSupported) return;
    const detail = (event as CustomEvent<unknown>).detail;
    const rawId = detail && typeof detail === "object" ? (detail as { id?: unknown }).id : undefined;
    const id = typeof rawId === "string" && rawId.length > 0 ? rawId : null;
    if (!backInterceptActive) {
      if (id !== null) emitBackResult({ id, handled: false });
      return;
    }
    const frame = contentFrameOf(root);
    if (!frame) {
      resetBackInterceptIfActive();
      if (id !== null) emitBackResult({ id, handled: false });
      return;
    }
    if (id !== null) pendingBackIds.add(id);
    frame.win.postMessage({ type: HOST_BACK_REQUEST_TYPE, id }, frame.origin);
  };

  const onMessage = (event: MessageEvent) => {
    const frame = contentFrameOf(root);
    if (!frame || event.source !== frame.win || event.origin !== frame.origin) return;
    const data = event.data;
    if (!data || typeof data !== "object") return;
    const type = (data as { type?: unknown }).type;
    if (type === ORIENTATION_QUERY_TYPE) {
      // A fresh iframe load (version update / retry) resets page-side state to
      // portrait and closed overlays, so release any stale native locks.
      resetAll();
      frame.win.postMessage(
        { type: ORIENTATION_CAPABILITY_TYPE, supported, backIntercept: backInterceptSupported },
        frame.origin,
      );
      return;
    }
    if (type === VIEWPORT_ORIENTATION_TYPE && supported) {
      const raw = (data as { orientation?: unknown }).orientation;
      const orientation: ArtifactOrientation = raw === "landscape" ? "landscape" : "auto";
      locked = orientation === "landscape";
      emit(orientation);
      return;
    }
    if ((type === OVERLAY_STATE_TYPE || type === TABLE_VIEWER_STATE_TYPE) && backInterceptSupported) {
      const nextActive = Boolean((data as { open?: unknown }).open);
      if (nextActive !== backInterceptActive) {
        backInterceptActive = nextActive;
        emitBackIntercept(nextActive);
      }
      return;
    }
    if (type === HOST_BACK_RESULT_TYPE && backInterceptSupported) {
      const rawId = (data as { id?: unknown }).id;
      if (typeof rawId !== "string" || !pendingBackIds.has(rawId)) return;
      pendingBackIds.delete(rawId);
      emitBackResult({ id: rawId, handled: Boolean((data as { handled?: unknown }).handled) });
    }
  };

  ownerWindow.addEventListener("message", onMessage);
  ownerWindow.addEventListener(RAFT_HOST_BACK_EVENT, onHostBack);
  ownerWindow.addEventListener("pagehide", resetAll);
  ownerWindow.addEventListener("pageshow", onPageShow);
  ownerWindow.document.addEventListener("visibilitychange", onVisibilityChange);
  advertise();

  return () => {
    ownerWindow.removeEventListener("message", onMessage);
    ownerWindow.removeEventListener(RAFT_HOST_BACK_EVENT, onHostBack);
    ownerWindow.removeEventListener("pagehide", resetAll);
    ownerWindow.removeEventListener("pageshow", onPageShow);
    ownerWindow.document.removeEventListener("visibilitychange", onVisibilityChange);
    resetAll();
  };
}

export function useArtifactOrientationBridge(
  root: HTMLElement | null,
  ownerWindow: Window | null,
  active: boolean,
): void {
  useEffect(() => {
    if (!active || !root || !ownerWindow) return;
    return attachArtifactOrientationBridge(root, ownerWindow);
  }, [active, root, ownerWindow]);
}
