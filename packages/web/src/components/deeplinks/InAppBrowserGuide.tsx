import { Suspense, lazy, useCallback, useState } from "react";
import { isRaftNativeWebView } from "../../embed/nativeWebView";
import { isElectronDesktopShell } from "../../utils/desktopShell";
import { isEmbeddedBrowserUserAgent } from "../../utils/embeddedBrowser";
import { detectDesktopOs } from "../../utils/desktopDownload";

// Loaded only inside a mobile chat app's in-app browser, keeping raft-ui Drawer
// and Steps out of the startup bundle on desktop and ordinary browsers.
const InAppBrowserGuideSheet = lazy(() => import("./InAppBrowserGuideSheet").then((mod) => ({ default: mod.InAppBrowserGuideSheet })));

/**
 * Deep links v1, frame a: a chat app's in-app browser (WeChat, QQ, Feishu,
 * DingTalk, ...) on a phone cannot hand a link to the Raft app; only its own
 * "···" menu can send the page to the system browser, which can. So the page
 * is covered by a guide that leads with the goal and points at that menu.
 *
 * Never in Raft's own apps: the Android app's WebView sends `; wv)` like any
 * in-app browser, and `isRaftNativeWebView()` tells Raft's own WebViews apart
 * (host-shell embeds, the `window.RaftHost` bridge, and native onboarding);
 * Raft Desktop is Electron.
 * Phones and tablets only: the desktop builds of Feishu, DingTalk and WeChat
 * have no "···" at the top right.
 */
export const IN_APP_BROWSER_GUIDE_DISMISSED_KEY = "raft_in_app_browser_guide_dismissed";

function readDismissed(): boolean {
  try {
    return window.sessionStorage.getItem(IN_APP_BROWSER_GUIDE_DISMISSED_KEY) === "1";
  } catch {
    return false;
  }
}

function writeDismissed(): void {
  try {
    window.sessionStorage.setItem(IN_APP_BROWSER_GUIDE_DISMISSED_KEY, "1");
  } catch {
    // Storage blocked: the guide still goes away for this page.
  }
}

type NavigatorLike = { userAgent?: string; platform?: string; maxTouchPoints?: number } | undefined;

/** A chat app's in-app browser on a phone or tablet, not one of Raft's own shells. */
export function isInAppBrowserGuideCandidate(
  nav: NavigatorLike = typeof navigator === "undefined" ? undefined : navigator,
): boolean {
  if (typeof window === "undefined" || !nav) return false;
  if (isRaftNativeWebView() || isElectronDesktopShell()) return false;
  if (detectDesktopOs(nav as Parameters<typeof detectDesktopOs>[0]) !== null) return false;
  return isEmbeddedBrowserUserAgent(nav.userAgent);
}

export default function InAppBrowserGuide() {
  const [candidate] = useState(() => isInAppBrowserGuideCandidate() && !readDismissed());
  if (!candidate) return null;
  return <InAppBrowserGuideGate />;
}

function InAppBrowserGuideGate() {
  const [open, setOpen] = useState(true);
  const dismiss = useCallback(() => {
    writeDismissed();
    setOpen(false);
  }, []);
  if (!open) return null;
  return (
    <Suspense fallback={null}>
      <InAppBrowserGuideSheet onContinue={dismiss} />
    </Suspense>
  );
}
