import { classifyLinkTarget, routeLink } from "@botiverse/raft-shared";
import type { LinkIntent, LinkOutcome, LinkPreference, LinkTarget } from "@botiverse/raft-shared";

/**
 * Raft's own UI's side of the link router (packages/shared linkRouter.ts,
 * origin "shell"; #proj-workspace:#293). A link to a page outside Raft that
 * a person reads in a conversation (a message's link, an App's chip, a card's
 * title or navigate button, a channel's description) is marked as one
 * (`webLinkProps`), and every activation of a marked link is decided in one
 * place (WebLinkRouter, a listener on the document, then openObject's link
 * decision, pageLinkOpener.ts), by the same rule: in Raft or the system
 * browser as the person's How web links open says, the first-time question
 * until it is chosen, the system browser for Cmd/Ctrl-click (and
 * Option/Alt-click), and an installed App's link, plainly clicked, in Raft.
 * Where in Raft (a workspace tab, or beside the conversation) is layout,
 * decided after. No component decides for itself.
 *
 * A link that isn't marked is not content: the app's own chrome (billing,
 * setup, sign-in, docs) keeps opening outside, as it must.
 */
export const WEB_LINK_ATTRIBUTE = "data-web-link";

/** The props that mark an anchor as a content link the router decides for. */
export const webLinkProps = { [WEB_LINK_ATTRIBUTE]: "" } as const;

/**
 * A content link that is a Raft App's own, from a card Raft got for it (an App link card's chip, its block card's
 * title, a card's Open link or a navigate button on the card link's own origin): beside `webLinkProps`, it makes the
 * link an installed App's (installedApps raftAppOriginsFor), so a plain click in Raft Desktop opens the App in Raft
 * whatever How web links open says (a workspace tab with workspace tabs on, else its tab beside the conversation).
 * Not on a link Raft has no card for (the consent question, connect_account), nor first-party chips.
 */
export const APP_TAB_LINK_ATTRIBUTE = "data-web-link-app";
export const appTabLinkProps = { [APP_TAB_LINK_ATTRIBUTE]: "" } as const;

/**
 * A card's button whose page opens beside the conversation on a plain click in a browser (MessageCardBody: the card's
 * `open: "beside"`, the web's sandboxed frame), not a content link: the page opener (pageLinkOpener.ts) opens it there
 * where it can, and leaves it to its `<a href>` where it can't. In Raft Desktop a card's button is a content link
 * (`webLinkProps`) instead, by How web links open (#proj-workspace:#506).
 */
export const BESIDE_LINK_ATTRIBUTE = "data-web-link-beside";
export const besideLinkProps = { [BESIDE_LINK_ATTRIBUTE]: "" } as const;

/** openObject's `analyticsSource` (a label only) for the native link menu's Open in Raft (offerWebLinkMenu; web_preview_opened's `link_menu`). */
export const PAGE_LINK_MENU = "link_menu";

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
 * link menu's Open in Browser), a middle click opens it behind ("new-tab"), Shift-click in front ("new-window"); in
 * Raft, a workspace tab with workspace tabs on, else a tab of the built-in browser beside the conversation.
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

/**
 * The router's answer for a marked link in Raft's own UI: what the address is, and in Raft or not. `browser`: Raft can
 * show the address (Raft Desktop's built-in browser), never whether a conversation is on screen. `appOrigins`: the
 * installed Apps whose links open in Raft here (installedApps raftAppOriginsFor).
 */
export function routeShellLink(
  href: string,
  intent: LinkIntent,
  preference: LinkPreference,
  { raftHostnames, appOrigins = [], browser }: { raftHostnames: readonly string[]; appOrigins?: readonly string[]; browser: boolean },
): { target: LinkTarget; outcome: LinkOutcome } {
  const target = classifyLinkTarget(href, raftHostnames, appOrigins);
  return { target, outcome: routeLink({ target, intent, origin: "shell", preference, browser }) };
}
