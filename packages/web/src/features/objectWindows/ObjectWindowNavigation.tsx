import { useEffect, useEffectEvent } from "react";
import { useNavigate } from "react-router-dom";
import {
  activateServerView,
  getPinnedServerViewId,
  resolveViewOwnServer,
  shouldActivateServerView,
} from "../../host/serverViews";
import { useServerStore } from "../../store/serverStore";
import { serverSlugOfPath } from "../../utils/serverSlugOfPath";
import { installObjectWindowLinkRouting, takeObjectWindowNavigationIntent } from "./objectWindowLinkRouting";
import { focusMainWindowWithoutViewRaise, raiseMainWindow } from "./raiseMainWindow";

/**
 * Links in an object window act on the main window (objectWindowLinkRouting.ts):
 * an unhandled click on a link to this app's own page navigates the main
 * window there and raises it. Cross-server `/s/<slug>/…` links under desktop
 * `serverViews` delegate to the target server view and focus `mainWindow`
 * without pulling the originating server view back to the front.
 */
export function ObjectWindowNavigation({ doc }: { doc: Document }) {
  const navigate = useNavigate();
  const navigateOrDelegate = useEffectEvent((path: string): boolean => {
    const slug = serverSlugOfPath(path);
    if (slug) {
      const { servers, current } = useServerStore.getState();
      const target = servers.find((s) => s.slug === slug);
      const own = resolveViewOwnServer(servers, current);
      if (target && shouldActivateServerView(target.id, own?.id ?? null)) {
        takeObjectWindowNavigationIntent();
        void activateServerView(target, path).then((handled) => {
          if (handled) {
            focusMainWindowWithoutViewRaise();
            return;
          }
          if (getPinnedServerViewId() === null) {
            void navigate(path);
            void raiseMainWindow();
          }
        });
        return true;
      }
    }
    void navigate(path);
    return false;
  });

  useEffect(() => installObjectWindowLinkRouting(doc, {
    navigate: (path) => navigateOrDelegate(path),
    raiseMain: () => { void raiseMainWindow(); },
    appHref: () => window.location.href,
  }), [doc]);

  return null;
}
