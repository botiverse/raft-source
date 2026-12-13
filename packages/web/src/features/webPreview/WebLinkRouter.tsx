import { useEffect, useLayoutEffect, useRef } from "react";
import { useInRouterContext } from "react-router-dom";

import { useRaftPermalinkHostnames } from "../../store/raftAppHosts";
import { useServerStore } from "../../store/serverStore";
import { openObject } from "../../workspace/openObject";
import { desktopWebPreviewView } from "./useWebPreview";
import { WebLinkChoiceDialog } from "./WebLinkChoiceDialog";
import { INSTALLED_APPS_REFRESH_MS, loadInstalledApps } from "./installedApps";
import { useAppLinkElsewhere } from "../../components/layout/railPlaceActions";
import { answerWebLinkChoice, useWebLinkChoiceStore } from "./pageLinkOpener";
import { offerWebLinkMenu, setAppLinkElsewhere } from "./webLinkOpen";
import { webLinkOf } from "./webLinkRouting";

/**
 * Where every content link in Raft's own UI is caught (webLinkRouting.ts):
 * one listener on the document for a click and a middle click on a marked
 * link, which hands it to openObject (`from: "conversation"`, the click as
 * its trigger); the page opener (pageLinkOpener.ts) decides, by the rules of
 * How web links open, and in a browser leaves it to the anchor. In Raft
 * Desktop with its built-in browser, a right-click offers the shell's
 * native menu's Open in Raft too. Mounted once, by the layout.
 *
 * It runs after the components' own handlers (React's are on its root, below
 * the document): a link whose own handler already took the event (an
 * Artifact opened in place, a card button's authored rule) is left to it.
 */
export function WebLinkRouter() {
  const view = desktopWebPreviewView();
  const raftHostnames = useRaftPermalinkHostnames();
  const asking = useWebLinkChoiceStore((state) => state.asking);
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

  // The question lives as long as the router does, as its own state did.
  useEffect(() => () => useWebLinkChoiceStore.setState({ asking: null }), []);

  useEffect(() => {
    // Every activation of a content link opens through openObject; the page opener takes it or leaves it to the anchor.
    const onActivate = (event: MouseEvent) => {
      if (event.defaultPrevented) return;
      const anchor = webLinkOf(event.target);
      if (!anchor) return;
      openObject({ kind: "page", url: anchor.href }, { from: "conversation", trigger: event, triggerEl: anchor });
    };
    document.addEventListener("click", onActivate);
    document.addEventListener("auxclick", onActivate);
    return () => {
      document.removeEventListener("click", onActivate);
      document.removeEventListener("auxclick", onActivate);
    };
  }, []);

  useEffect(() => {
    if (!view) return;
    // Not prevented: the shell's native menu follows, with Open in Raft for this link.
    const onContextMenu = (event: MouseEvent) => {
      const anchor = webLinkOf(event.target);
      if (anchor) offerWebLinkMenu(view, anchor.href, anchor, hosts.current);
    };
    document.addEventListener("contextmenu", onContextMenu);
    return () => document.removeEventListener("contextmenu", onContextMenu);
  }, [view]);

  return (
    <>
      {view && inRouter ? <AppLinkElsewhereHost /> : null}
      {asking ? <WebLinkChoiceDialog onChoose={answerWebLinkChoice} onDismiss={dismissWebLinkChoice} /> : null}
    </>
  );
}

/**
 * Where an App's link opens in Raft Desktop when no conversation on screen can take its tab (openAppInRaft,
 * useAppLinkElsewhere): set while the router (the layout's) is there to go to the App's page or a conversation.
 */
function AppLinkElsewhereHost() {
  const elsewhere = useAppLinkElsewhere();
  // Before paint: the App links on screen drop their ↗ in the same frame (useOpensInRaft).
  useLayoutEffect(() => setAppLinkElsewhere(elsewhere), [elsewhere]);
  return null;
}

/** The question dismissed (Esc or ×): the system browser this time, asked again next time (answerWebLinkChoice). */
function dismissWebLinkChoice() {
  answerWebLinkChoice(null);
}
