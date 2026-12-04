import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { useInRouterContext } from "react-router-dom";

import { useRaftPermalinkHostnames } from "../../store/raftAppHosts";
import { useServerStore } from "../../store/serverStore";
import { readWebLinkOpenPreference, writeWebLinkOpenPreference } from "../../store/webLinkOpenPreference";
import type { WebLinkOpenPreference } from "../../store/webLinkOpenPreference";
import { desktopWebPreviewView } from "./useWebPreview";
import { WebLinkChoiceDialog } from "./WebLinkChoiceDialog";
import { INSTALLED_APPS_REFRESH_MS, installedAppFor, loadInstalledApps } from "./installedApps";
import { useAppLinkElsewhere } from "../../components/layout/railPlaceActions";
import { canOpenWebLinkBeside, offerWebLinkMenu, openAppInRaft, openWebLinkBehind, openWebLinkBeside, setAppLinkElsewhere } from "./webLinkOpen";
import { APP_TAB_LINK_ATTRIBUTE, linkIntentOf, routeShellLink, webLinkOf } from "./webLinkRouting";
import { openWebPreviewInNewTab, webPreviewTarget } from "./webPreviewStore";

/**
 * Where every content link in Raft's own UI is decided (webLinkRouting.ts):
 * one listener on the document for a click, a middle click and a right-click
 * on a marked link, in Raft Desktop with its built-in browser; elsewhere it
 * does nothing and every link is the anchor it was. Mounted once, by the
 * layout.
 *
 * It runs after the components' own handlers (React's are on its root, below
 * the document): a link whose own handler already took the event (an
 * Artifact opened in place, a card button's authored rule) is left to it.
 */
export function WebLinkRouter() {
  const view = desktopWebPreviewView();
  const raftHostnames = useRaftPermalinkHostnames();
  const [asking, setAsking] = useState<{ href: string; element: HTMLAnchorElement } | null>(null);
  const hosts = useRef(raftHostnames);
  hosts.current = raftHostnames;
  const serverId = useServerStore((state) => state.current?.id ?? null);
  const inRouter = useInRouterContext();

  // The Apps installed on this Server, whose links open as their App's tab (installedApps.ts): read here, in Raft
  // Desktop only, again on a Server switch and when the window comes back after a while.
  useEffect(() => {
    if (!view || !serverId) return;
    void loadInstalledApps(serverId);
    const onFocus = () => void loadInstalledApps(serverId, { maxAgeMs: INSTALLED_APPS_REFRESH_MS });
    window.addEventListener("focus", onFocus);
    return () => window.removeEventListener("focus", onFocus);
  }, [view, serverId]);

  useEffect(() => {
    if (!view) return;
    const onActivate = (event: MouseEvent) => {
      if (event.defaultPrevented) return;
      const anchor = webLinkOf(event.target);
      const intent = linkIntentOf(event);
      if (!anchor || !intent) return;
      const href = anchor.href;
      // A Raft App's link (a card Raft got for it, or any link to an App installed on this Server), plainly clicked,
      // on a shell that keeps the tab list: in Raft, never by How web links open (the system browser can neither tell
      // the App it is opened from Raft nor take its Log in with Raft): beside the conversation as that App's tab, else
      // the App's page in the main area or its tab beside the conversation opened last (openAppInRaft). Only where
      // none of those can, the system browser.
      const appLink = anchor.hasAttribute(APP_TAB_LINK_ATTRIBUTE) || installedAppFor(href) !== null;
      if (intent === "plain" && appLink && view.tabs?.list && webPreviewTarget(href, hosts.current)) {
        event.preventDefault();
        if (!openAppInRaft(href, anchor, hosts.current)) openWebPreviewInNewTab(href);
        return;
      }
      const outcome = routeShellLink(href, intent, readWebLinkOpenPreference(), hosts.current, canOpenWebLinkBeside(href, anchor, hosts.current));
      if (outcome.kind === "default" || outcome.kind === "refuse-visible") return;
      event.preventDefault();
      if (outcome.kind === "ask-first") setAsking({ href, element: anchor });
      else if (outcome.kind === "browser-tab" && outcome.where === "new-background") openWebLinkBehind(href, anchor, hosts.current);
      else if (outcome.kind === "browser-tab") openWebLinkBeside(href, anchor, hosts.current);
      else if (outcome.kind === "system-browser") openWebPreviewInNewTab(href);
    };
    // Not prevented: the shell's native menu follows, with Open Beside for this link.
    const onContextMenu = (event: MouseEvent) => {
      const anchor = webLinkOf(event.target);
      if (anchor) offerWebLinkMenu(view, anchor.href, anchor, hosts.current);
    };
    document.addEventListener("click", onActivate);
    document.addEventListener("auxclick", onActivate);
    document.addEventListener("contextmenu", onContextMenu);
    return () => {
      document.removeEventListener("click", onActivate);
      document.removeEventListener("auxclick", onActivate);
      document.removeEventListener("contextmenu", onContextMenu);
    };
  }, [view]);

  const handleChoose = useCallback((preference: WebLinkOpenPreference) => {
    const link = asking;
    setAsking(null);
    if (!link) return;
    writeWebLinkOpenPreference(preference);
    // The same link again, now with the answer.
    const outcome = routeShellLink(link.href, "plain", preference, hosts.current, canOpenWebLinkBeside(link.href, link.element, hosts.current));
    if (outcome.kind === "browser-tab") openWebLinkBeside(link.href, link.element, hosts.current);
    else openWebPreviewInNewTab(link.href);
  }, [asking]);
  // Dismissed (Esc or ×): the system browser this time, asked again next time.
  const handleDismiss = useCallback(() => {
    const link = asking;
    setAsking(null);
    if (link) openWebPreviewInNewTab(link.href);
  }, [asking]);

  return (
    <>
      {view && inRouter ? <AppLinkElsewhereHost /> : null}
      {asking ? <WebLinkChoiceDialog onChoose={handleChoose} onDismiss={handleDismiss} /> : null}
    </>
  );
}

/**
 * Where an App's link opens in Raft Desktop when no conversation on screen can take its tab (openAppInRaft,
 * useAppLinkElsewhere): set while the router (the layout's) is there to go to the App's page or a conversation.
 */
function AppLinkElsewhereHost() {
  const elsewhere = useAppLinkElsewhere();
  // Before paint: the App links on screen drop their ↗ in the same frame (useOpensAsAppTab).
  useLayoutEffect(() => setAppLinkElsewhere(elsewhere), [elsewhere]);
  return null;
}
