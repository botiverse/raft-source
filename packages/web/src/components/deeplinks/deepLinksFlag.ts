import { useCallback, useEffect, useSyncExternalStore } from "react";
import { useLocation } from "react-router-dom";
import { isMessageLinkLanding, noteMessageLinkLocation, parseMessageLink } from "../../utils/messageLinkLanding";
import type { MessageLinkTarget } from "../../utils/messageLinkLanding";
import { isAppClaimedPath } from "../../utils/appClaimedPath";
import { offersDesktopAppInThisWindow } from "../../utils/desktopAppLink";
import { isIosUserAgent, isPhoneBrowser } from "../../utils/openInAppLink";
import { isComingBackToWeb, notePageLocation, pageLandingAt, subscribePageLanding } from "../../utils/pageLanding";
import type { PageLanding } from "../../utils/pageLanding";

/**
 * The message link this page landed on (from a link, a fresh load or Raft
 * Desktop's raft:// hand-off). Null for any other address, including one the
 * app wrote itself.
 */
export function landedMessageLink(pathname: string, search: string): MessageLinkTarget | null {
  return isMessageLinkLanding(pathname, search) ? parseMessageLink(pathname, search) : null;
}

/**
 * The workspace layout reports each location it shows, so a landed message
 * link counts once: after the app moves on, coming back to that address
 * (Chat's remembered tab, History, the sidebar) is not a landing again.
 */
export function useMessageLinkLandingLifetime(pathname: string, search: string): void {
  useEffect(() => {
    noteMessageLinkLocation(pathname, search);
  }, [pathname, search]);
}

/**
 * The address this browser landed on (any page, utils/pageLanding.ts), while
 * the app still shows that page: what the open-in-app offers are about. Null
 * once the person has gone elsewhere, and for an address the app wrote itself.
 */
export function usePageLanding(): PageLanding | null {
  const { pathname } = useLocation();
  const read = useCallback(() => pageLandingAt(pathname), [pathname]);
  return useSyncExternalStore(subscribePageLanding, read, read);
}

/**
 * Raft Desktop's banner is about this landing: a computer's browser tab (not
 * the web app installed as a window), opened from outside, on an address
 * Raft Desktop takes, and not someone coming back to the web app from a
 * bookmark (utils/pageLanding.ts isComingBackToWeb).
 */
export function landingOffersDesktopApp(landing: PageLanding): boolean {
  return landing.fromOutside && !isComingBackToWeb(landing) && isAppClaimedPath(landing.pathname, "desktop") && offersDesktopAppInThisWindow();
}

/** The phone's offer is about this landing: a phone's browser, on an address its app takes. */
export function landingOffersPhoneApp(landing: PageLanding): boolean {
  return isPhoneBrowser() && isAppClaimedPath(landing.pathname, isIosUserAgent(navigator.userAgent) ? "ios" : "android", landing.search);
}

/**
 * While an open-in-app offer is about the page a link landed on, the
 * announcement dialog waits (#proj-mobile:#128, InNOut on 1.23.0): a phone
 * that came from a link got "Open in the Raft app" and "Raft is better in the
 * app" at once, the dialog's scrim over the row's Open. One app prompt at a
 * time: the one about the link. A landing no offer is about (a computer
 * coming back from a bookmark, a page no app takes) holds nothing. Once the
 * person moves on the landing is spent and announcements show as before.
 */
export function useLandingHoldsAnnouncements(): boolean {
  const landing = usePageLanding();
  return landing !== null && (landingOffersDesktopApp(landing) || landingOffersPhoneApp(landing));
}

/** The offers' strip reports each page the workspace shows, so a landing is spent once the app moves on from it. */
export function usePageLandingLifetime(): void {
  const { pathname } = useLocation();
  useEffect(() => {
    notePageLocation(pathname);
  }, [pathname]);
}

/** The conversation itself, without the link's `msg` / `thread`: where Back goes when the message can't be shown. */
export function conversationPathOf(target: MessageLinkTarget): string {
  return `/s/${encodeURIComponent(target.serverSlug)}/${target.routeKind}/${encodeURIComponent(target.channelId)}`;
}

/** The server's start, for a conversation that can't be shown at all. */
export function serverPathOf(target: MessageLinkTarget): string {
  return `/s/${encodeURIComponent(target.serverSlug)}`;
}
