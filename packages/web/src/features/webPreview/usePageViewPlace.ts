import { useCallback, useEffect, useSyncExternalStore } from "react";

import { pageViewPlaceOf, pageViewShowsIn, showPageViewIn, subscribePageViewPlace } from "./pageViewPlace";
import type { PageViewPlace } from "./pageViewPlace";

/**
 * A place that shows `owner`'s page (the App in the main area, a page tab): while `claim` (mounted and on screen) it
 * takes the page (pageViewPlace: the last place to take it shows it); returns whether the page shows here now. Before
 * anyone took it (the first render), it shows wherever it is asked for, as before there were two places.
 */
export function usePageViewShowsIn(owner: string, place: PageViewPlace, claim = true): boolean {
  const tabId = place.at === "tab" ? place.tabId : null;
  useEffect(() => {
    if (!claim) return;
    return showPageViewIn(owner, tabId === null ? { at: "main" } : { at: "tab", tabId });
  }, [claim, owner, tabId]);
  const read = useCallback(() => {
    const here: PageViewPlace = tabId === null ? { at: "main" } : { at: "tab", tabId };
    return pageViewPlaceOf(owner) === null ? claim : pageViewShowsIn(owner, here);
  }, [claim, owner, tabId]);
  return useSyncExternalStore(subscribePageViewPlace, read, read);
}
