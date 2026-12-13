import { useEffect } from "react";
import { emitHostEvent, hasRaftHostCapability } from "../../embed/hostBridge";

export const VIEWPORT_ORIENTATION_CAPABILITY = "viewport:orientation";
export const ORIENTATION_QUERY_TYPE = "raft:orientation-query";
export const ORIENTATION_CAPABILITY_TYPE = "raft:orientation-capability";
export const VIEWPORT_ORIENTATION_TYPE = "raft:viewport-orientation";

export type ArtifactOrientation = "landscape" | "auto";

/**
 * Only Markdown Artifacts may drive the native phone orientation bridge:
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
 * Bridges controlled viewport-orientation requests between a Markdown Artifact
 * iframe (`*.w.raftusercontent.com`) and the native mobile shell's `window.RaftHost`
 * (`viewport:orientation`). Only active when the host explicitly advertises
 * `"viewport:orientation"` in `window.RaftHost.capabilities`; resets to `"auto"`
 * on pagehide, occlusion, or teardown.
 */
export function attachArtifactOrientationBridge(
  root: HTMLElement,
  ownerWindow: Window,
  deps: OrientationBridgeDeps = {},
): () => void {
  const hasCapability = deps.hasCapability ?? hasRaftHostCapability;
  const emit = deps.emit ?? ((orientation: ArtifactOrientation) => emitHostEvent("viewport:orientation", { orientation }));
  const supported = hasCapability(VIEWPORT_ORIENTATION_CAPABILITY);
  let locked = false;

  const advertise = () => {
    const frame = contentFrameOf(root);
    if (!frame) return;
    frame.win.postMessage({ type: ORIENTATION_CAPABILITY_TYPE, supported }, frame.origin);
  };

  const resetIfLocked = () => {
    if (!locked) return;
    locked = false;
    emit("auto");
  };

  const onVisibilityChange = () => {
    // Native mobile shells reset orientation to "auto" when hiding a cached
    // viewer page; re-assert landscape when the page becomes visible again.
    if (ownerWindow.document.visibilityState === "visible" && supported && locked) {
      emit("landscape");
    }
  };

  const onPageShow = () => {
    if (!supported) return;
    if (locked) {
      emit("landscape");
    } else {
      advertise();
    }
  };

  const onMessage = (event: MessageEvent) => {
    const frame = contentFrameOf(root);
    if (!frame || event.source !== frame.win || event.origin !== frame.origin) return;
    const data = event.data;
    if (!data || typeof data !== "object") return;
    const type = (data as { type?: unknown }).type;
    if (type === ORIENTATION_QUERY_TYPE) {
      // A fresh iframe load (version update / retry) resets page-side state to
      // portrait, so release any stale native landscape lock held for the old page.
      resetIfLocked();
      frame.win.postMessage({ type: ORIENTATION_CAPABILITY_TYPE, supported }, frame.origin);
      return;
    }
    if (type === VIEWPORT_ORIENTATION_TYPE && supported) {
      const raw = (data as { orientation?: unknown }).orientation;
      const orientation: ArtifactOrientation = raw === "landscape" ? "landscape" : "auto";
      locked = orientation === "landscape";
      emit(orientation);
    }
  };

  ownerWindow.addEventListener("message", onMessage);
  ownerWindow.addEventListener("pagehide", resetIfLocked);
  ownerWindow.addEventListener("pageshow", onPageShow);
  ownerWindow.document.addEventListener("visibilitychange", onVisibilityChange);
  advertise();

  return () => {
    ownerWindow.removeEventListener("message", onMessage);
    ownerWindow.removeEventListener("pagehide", resetIfLocked);
    ownerWindow.removeEventListener("pageshow", onPageShow);
    ownerWindow.document.removeEventListener("visibilitychange", onVisibilityChange);
    resetIfLocked();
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
