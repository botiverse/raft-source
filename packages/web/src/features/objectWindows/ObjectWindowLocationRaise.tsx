import { useEffect } from "react";
import { useLocation } from "react-router-dom";
import { resolveViewOwnServer, shouldActivateServerView } from "../../host/serverViews";
import { useServerStore } from "../../store/serverStore";
import { serverSlugOfPath } from "../../utils/serverSlugOfPath";
import { takeObjectWindowNavigationIntent } from "./objectWindowLinkRouting";
import { focusMainWindowWithoutViewRaise, raiseMainWindow } from "./raiseMainWindow";

/**
 * A main-router navigation started in an object window (a Link or a button
 * in its object: the portal shares the main window's router; a press there
 * notes the intent, objectWindowLinkRouting.ts) brings the main window
 * forward, where the page changed. A navigation of the main page's own (a
 * redirect, a replace, a socket-driven move) raises nothing. Mounted once by
 * ObjectWindowsHost, for the authenticated shell's life.
 */
export function ObjectWindowLocationRaise() {
  const { key, pathname } = useLocation();
  useEffect(() => {
    if (!takeObjectWindowNavigationIntent()) return;
    const slug = serverSlugOfPath(pathname);
    if (slug) {
      const { servers, current } = useServerStore.getState();
      const target = servers.find((s) => s.slug === slug);
      const own = resolveViewOwnServer(servers, current);
      if (target && shouldActivateServerView(target.id, own?.id ?? null)) {
        focusMainWindowWithoutViewRaise();
        return;
      }
    }
    void raiseMainWindow();
  }, [key, pathname]);
  return null;
}
