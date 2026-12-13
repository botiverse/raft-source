import { useLayoutEffect, useState } from "react";
import type { RefObject } from "react";

import { useRaftPermalinkHostnames } from "../../store/raftAppHosts";
import { useWebLinkOpenPreference } from "../../store/webLinkOpenPreference";
import { useInstalledAppsStore } from "./installedApps";
import { useRailPlacesStore } from "../../store/railPlacesStore";
import { opensInRaft, useAppLinkElsewhereStore } from "./webLinkOpen";

/**
 * Whether a plain click on the link in `ref` opens `href` in Raft (opensInRaft: the one link decision, then whether
 * the layout can take it): an App installed on this Server, `appLink` (a card's own App link, `appTabLinkProps`), or
 * another site where How web links open says In Raft. Such a link has no ↗ and no "(opens in a new tab)": the person
 * doesn't leave Raft. Everywhere else (the web; the system browser by the setting, or not chosen yet; nowhere on screen
 * to lay it out) it stays a link that leaves Raft. Asked once the link is on the page, again when what it depends on
 * changes, and when it is pointed at or focused, so the mark is right by the time someone reaches it.
 */
export function useOpensInRaft(href: string | null | undefined, ref: RefObject<HTMLElement | null>, { appLink = false }: { appLink?: boolean } = {}): boolean {
  const raftHostnames = useRaftPermalinkHostnames();
  // What the answer follows: asked again when any of these change.
  const preference = useWebLinkOpenPreference();
  const origins = useInstalledAppsStore((state) => state.origins);
  const elsewhere = useAppLinkElsewhereStore((state) => state.elsewhere);
  const places = useRailPlacesStore((state) => state.snapshot);
  const [opens, setOpens] = useState(false);
  useLayoutEffect(() => {
    const element = ref.current;
    const check = () => setOpens(href ? opensInRaft(href, element, raftHostnames, { appLink }) : false);
    check();
    if (!href || !element) return;
    element.addEventListener("pointerenter", check);
    element.addEventListener("focus", check);
    return () => {
      element.removeEventListener("pointerenter", check);
      element.removeEventListener("focus", check);
    };
  }, [appLink, elsewhere, href, origins, places, preference, raftHostnames, ref]);
  return opens;
}
