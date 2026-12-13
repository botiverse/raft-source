import { ACTIVE_INPUT_WINDOW_MS } from "@botiverse/raft-shared";
import { runSeenReadCatchUp } from "./seenReadCatchUp";
import { getDesktopBridge } from "../utils/desktopBridge";

export interface ReadVisibilityDocument {
  visibilityState?: DocumentVisibilityState;
  hasFocus?: () => boolean;
}

export interface ReadVisibilityStorage {
  getItem: (key: string) => string | null;
  setItem: (key: string, value: string) => void;
  removeItem?: (key: string) => void;
}

const AUTO_READ_ACTIVE_TAB_STORAGE_KEY = "slock_auto_read_active_tab_id";
const AUTO_READ_TAB_ID = (() => {
  if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") {
    return crypto.randomUUID();
  }
  return `tab-${Date.now()}-${Math.random().toString(36).slice(2)}`;
})();

let explicitAutoReadUserActivityAt = 0;

function getReadVisibilityStorage(): ReadVisibilityStorage | undefined {
  if (typeof window === "undefined") return undefined;
  try {
    return window.localStorage;
  } catch {
    return undefined;
  }
}

export function markCurrentBrowserTabActiveForAutoRead(
  storage: ReadVisibilityStorage | undefined = getReadVisibilityStorage(),
): void {
  try {
    storage?.setItem(AUTO_READ_ACTIVE_TAB_STORAGE_KEY, AUTO_READ_TAB_ID);
  } catch {
    // If localStorage is unavailable, fall back to single-tab behavior.
  }
}

export function isCurrentBrowserTabActiveForAutoRead(
  storage: ReadVisibilityStorage | undefined = getReadVisibilityStorage(),
): boolean {
  if (!storage) return true;
  try {
    return storage.getItem(AUTO_READ_ACTIVE_TAB_STORAGE_KEY) === AUTO_READ_TAB_ID;
  } catch {
    return true;
  }
}

export function releaseCurrentBrowserTabForAutoRead(
  storage: ReadVisibilityStorage | undefined = getReadVisibilityStorage(),
): void {
  try {
    if (storage?.getItem(AUTO_READ_ACTIVE_TAB_STORAGE_KEY) !== AUTO_READ_TAB_ID) return;
    if (typeof storage.removeItem === "function") {
      storage.removeItem(AUTO_READ_ACTIVE_TAB_STORAGE_KEY);
    } else {
      storage?.setItem(AUTO_READ_ACTIVE_TAB_STORAGE_KEY, "");
    }
  } catch {
    // If localStorage is unavailable, fall back to single-tab behavior.
  }
}

/**
 * Raft Desktop's one page per server: false while this page is staged behind the one in front (warming, or being
 * repainted before a switch). Such a page is `visible` to Chromium, so visibility alone would let it auto-read.
 * True everywhere the host says nothing (browsers, older shells, the flag off).
 */
export function isHostPageInForeground(): boolean {
  const views = getDesktopBridge()?.serverViews;
  if (!views || typeof views.isForeground !== "function") return true;
  try {
    return views.isForeground() !== false;
  } catch {
    return true;
  }
}

export function rememberExplicitAutoReadUserActivity(): void {
  explicitAutoReadUserActivityAt = Date.now();
}

export function forgetExplicitAutoReadUserActivity(): void {
  explicitAutoReadUserActivityAt = 0;
}

export function hasRecentExplicitAutoReadUserActivity(now = Date.now()): boolean {
  return explicitAutoReadUserActivityAt > 0
    && now - explicitAutoReadUserActivityAt < ACTIVE_INPUT_WINDOW_MS;
}

/** Per-companion-document (object window) explicit user input timestamps. */
const companionActivityByDoc = new WeakMap<ReadVisibilityDocument, number>();

export function rememberDocumentAutoReadActivity(
  doc: ReadVisibilityDocument | undefined,
  now = Date.now(),
): void {
  if (!doc) return;
  companionActivityByDoc.set(doc, now);
}

export function forgetDocumentAutoReadActivity(doc: ReadVisibilityDocument | undefined): void {
  if (!doc) return;
  companionActivityByDoc.delete(doc);
}

export function hasRecentDocumentAutoReadActivity(
  doc: ReadVisibilityDocument | undefined,
  now = Date.now(),
): boolean {
  if (!doc) return false;
  const lastAt = companionActivityByDoc.get(doc) ?? 0;
  return lastAt > 0 && now - lastAt < ACTIVE_INPUT_WINDOW_MS;
}

export function isCompanionDocumentVisibleAndFocused(
  doc: ReadVisibilityDocument | undefined,
): boolean {
  if (!doc) return true;
  if (doc.visibilityState && doc.visibilityState !== "visible") return false;
  if (typeof doc.hasFocus === "function" && !doc.hasFocus()) return false;
  return true;
}

/**
 * Installs visibility/focus and user-input listeners on a companion object
 * window (`features/objectWindows`) so unread auto-read and catch-up strictly
 * follow whether THAT window is visible, focused, and actively in use.
 */
export function attachAutoReadDocument(win: Window, doc: Document): () => void {
  const onFocusOrVisible = () => {
    if (isCompanionDocumentVisibleAndFocused(doc)) {
      runSeenReadCatchUp();
    }
  };
  const onUserInput = () => {
    if (isCompanionDocumentVisibleAndFocused(doc)) {
      rememberDocumentAutoReadActivity(doc);
      runSeenReadCatchUp();
    }
  };
  let lastContinuousInputAt = 0;
  const onContinuousInput = () => {
    const now = Date.now();
    if (now - lastContinuousInputAt < 1_000) return;
    lastContinuousInputAt = now;
    onUserInput();
  };
  const onBlurOrHidden = () => {
    if (!isCompanionDocumentVisibleAndFocused(doc)) {
      forgetDocumentAutoReadActivity(doc);
    }
  };
  win.addEventListener("focus", onFocusOrVisible, true);
  win.addEventListener("blur", onBlurOrHidden, true);
  doc.addEventListener("visibilitychange", onFocusOrVisible, true);
  doc.addEventListener("visibilitychange", onBlurOrHidden, true);
  doc.addEventListener("pointerdown", onUserInput, true);
  // keydown-global-exempt: records the actively used companion window for unread auto-read gating, does not move focus
  doc.addEventListener("keydown", onUserInput, true);
  doc.addEventListener("wheel", onContinuousInput, { capture: true, passive: true });
  doc.addEventListener("touchstart", onContinuousInput, { capture: true, passive: true });
  onFocusOrVisible();
  return () => {
    win.removeEventListener("focus", onFocusOrVisible, true);
    win.removeEventListener("blur", onBlurOrHidden, true);
    doc.removeEventListener("visibilitychange", onFocusOrVisible, true);
    doc.removeEventListener("visibilitychange", onBlurOrHidden, true);
    doc.removeEventListener("pointerdown", onUserInput, true);
    doc.removeEventListener("keydown", onUserInput, true);
    doc.removeEventListener("wheel", onContinuousInput, { capture: true });
    doc.removeEventListener("touchstart", onContinuousInput, { capture: true });
    forgetDocumentAutoReadActivity(doc);
  };
}

// Raft Desktop's one page per server: brought to the front (its focus event may have come first and been refused
// by isHostPageInForeground), this page claims auto-read and reads what is in view, as messageStore's focus
// handler would; sent behind, it stops. Absent outside the desktop shell and on older shells.
if (typeof window !== "undefined" && typeof document !== "undefined") {
  getDesktopBridge()?.serverViews?.onForegroundChange?.((foreground) => {
    if (!foreground) {
      forgetExplicitAutoReadUserActivity();
      releaseCurrentBrowserTabForAutoRead();
      return;
    }
    if (document.visibilityState !== "visible" || (typeof document.hasFocus === "function" && !document.hasFocus())) return;
    markCurrentBrowserTabActiveForAutoRead();
    runSeenReadCatchUp();
  });
}
