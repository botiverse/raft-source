import { useLayoutEffect, useState } from "react";
import type { RefObject } from "react";

import { useRaftPermalinkHostnames } from "../../store/raftAppHosts";
import { useInstalledAppFor } from "./installedApps";
import { useRailPlacesStore } from "../../store/railPlacesStore";
import { opensAsAppTab, useAppLinkElsewhereStore } from "./webLinkOpen";

/**
 * Whether a plain click on the link in `ref` opens `href` in Raft as an App's tab (opensAsAppTab): a link to an App
 * installed on this Server, or `appLink` (a card's own App link, `appTabLinkProps`). Such a link has no ↗ and no
 * "(opens in a new tab)": the person doesn't leave Raft. Everywhere else (the web; no conversation to open beside and
 * no App's page or conversation opened last to open it in) it stays a link that leaves Raft. Asked once the link is on
 * the page, again when where it can open changes, and when it is pointed at or focused, so the mark is right by the
 * time someone reaches it.
 */
export function useOpensAsAppTab(href: string | null | undefined, ref: RefObject<HTMLElement | null>, { appLink = false }: { appLink?: boolean } = {}): boolean {
  const installed = useInstalledAppFor(href) !== null;
  const raftHostnames = useRaftPermalinkHostnames();
  // Where it opens with no conversation to put it beside (AppLinkElsewhere) follows these: asked again when they change.
  const elsewhere = useAppLinkElsewhereStore((state) => state.elsewhere);
  const places = useRailPlacesStore((state) => state.snapshot);
  const app = Boolean(href) && (appLink || installed);
  const [opens, setOpens] = useState(false);
  useLayoutEffect(() => {
    const element = ref.current;
    const check = () => setOpens(app && href ? opensAsAppTab(href, element, raftHostnames) : false);
    check();
    if (!app || !element) return;
    element.addEventListener("pointerenter", check);
    element.addEventListener("focus", check);
    return () => {
      element.removeEventListener("pointerenter", check);
      element.removeEventListener("focus", check);
    };
  }, [app, elsewhere, href, places, raftHostnames, ref]);
  return opens;
}
