import { classifyLinkTarget, routeLink } from "@botiverse/raft-shared";
import type { LinkIntent, LinkOutcome, LinkPreference } from "@botiverse/raft-shared";

/**
 * Raft's own UI's side of the link router (packages/shared linkRouter.ts,
 * origin "shell"; #proj-workspace:#293). A link to a page outside Raft that
 * a person reads in a conversation (a message's link, an App's chip, a card's
 * title or navigate button, a channel's description) is marked as one
 * (`webLinkProps`), and every activation of a marked link is decided in one
 * place (WebLinkRouter, a listener on the document), by the same rule: the
 * person's How web links open choice, the first-time question, the system
 * browser for Cmd/Ctrl-click (and Option/Alt-click), a new tab for a middle click.
 * No component decides for itself.
 *
 * A link that isn't marked is not content: the app's own chrome (billing,
 * setup, sign-in, docs) keeps opening outside, as it must.
 */
export const WEB_LINK_ATTRIBUTE = "data-web-link";

/** The props that mark an anchor as a content link the router decides for. */
export const webLinkProps = { [WEB_LINK_ATTRIBUTE]: "" } as const;

/**
 * A content link that is a Raft App's own, from a card Raft got for it (an App link card's chip, its block card's
 * title, a card's Open link or a navigate button on the card link's own origin): beside `webLinkProps`, it makes a
 * plain click in Raft Desktop open the App beside the conversation as an App tab (openAppBeside), whatever How web
 * links open says. Not on a link Raft has no card for (the consent question, connect_account), nor first-party chips.
 */
export const APP_TAB_LINK_ATTRIBUTE = "data-web-link-app";
export const appTabLinkProps = { [APP_TAB_LINK_ATTRIBUTE]: "" } as const;

/** Whether `href` is on `cardUrl`'s origin (a card's link that stays on the App's site). */
export function onCardOrigin(href: string, cardUrl: string): boolean {
  try {
    return new URL(href).origin === new URL(cardUrl).origin;
  } catch {
    return false;
  }
}

/**
 * What a pointer event on a link asks for, or null where the router leaves the event alone (other buttons).
 * As desktop apps do (VS Code, Slack): Cmd/Ctrl-click takes the link out to the system browser ("browser", as the
 * link menu's Open in Browser), a middle click opens it in a new built-in browser tab, Shift-click in a new window.
 * Option/Alt-click, the way out before (#proj-workspace:#352), still leads there too: left to Chromium it would
 * download the link (#proj-desktop:#34, artin).
 */
export function linkIntentOf(event: { type: string; button: number; metaKey: boolean; ctrlKey: boolean; shiftKey: boolean; altKey: boolean }): LinkIntent | null {
  if (event.type === "auxclick") return event.button === 1 ? "new-tab" : null;
  if (event.type !== "click" || event.button !== 0) return null;
  if (event.metaKey || event.ctrlKey || event.altKey) return "browser";
  return event.shiftKey ? "new-window" : "plain";
}

/** The marked link an event started in, or null. */
export function webLinkOf(target: EventTarget | null): HTMLAnchorElement | null {
  if (!(target instanceof Element)) return null;
  const anchor = target.closest<HTMLAnchorElement>(`a[${WEB_LINK_ATTRIBUTE}][href]`);
  return anchor && !anchor.hasAttribute("download") ? anchor : null;
}

/** The router's outcome for a marked link in Raft's own UI. `browser`: the built-in browser can open it beside its conversation. */
export function routeShellLink(href: string, intent: LinkIntent, preference: LinkPreference, raftHostnames: readonly string[], browser: boolean): LinkOutcome {
  return routeLink({ target: classifyLinkTarget(href, raftHostnames), intent, origin: "shell", preference, browser });
}
