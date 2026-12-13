import { create } from "zustand";
import type { LinkIntent } from "@botiverse/raft-shared";

import { raftPermalinkHostnames } from "../../store/raftAppHosts";
import { readWebLinkOpenPreference, writeWebLinkOpenPreference } from "../../store/webLinkOpenPreference";
import type { WebLinkOpenPreference } from "../../store/webLinkOpenPreference";
import { getDesktopBridge } from "../../utils/desktopBridge";
import { isHTMLElementNode } from "../../utils/ownerDocument";
import { openObject, registerPageOpenDecision } from "../../workspace/openObject";
import type { OpenOptions, PageObjectRef } from "../../workspace/openObject";
import { mouseTriggerOf, startedInObjectWindow, triggerElementOf } from "../../workspace/legacyOpeners/triggerElement";
import { usableRailAppOn } from "../../store/railPlacesStore";
import { useServerStore } from "../../store/serverStore";
import { registerFrameLinkDecision } from "./frameLinks";
import type { FrameLinkOptions } from "./frameLinks";
import { raftAppOriginOf, raftAppOriginsFor } from "./installedApps";
import { registerPageLinkOpener } from "./pageOpener";
import { isPlainClick, openAppInRaft, openCardLinkBeside, openWebLinkBehind, openWebLinkBeside } from "./webLinkOpen";
import { BESIDE_LINK_ATTRIBUTE, linkIntentOf, PAGE_LINK_MENU, routeShellLink, WEB_LINK_ATTRIBUTE } from "./webLinkRouting";
import { openWebPreviewInNewTab } from "./webPreviewStore";
import { openInSystemBrowser } from "../objectWindows/systemBrowser";

/**
 * How a page opens from a link, in two layers (#proj-workspace:#506):
 *
 * 1. Where (decideWebLinkOpen, registered with openObject when this module loads, so it runs for every page open
 *    first, workspace_tabs_v0 on or off): a content link (`webLinkProps`: a message's link, a card's or an action
 *    card's button, an App's homepage on the App pages, an agent's App row) opens in Raft or in the system browser,
 *    by the one rule (routeLink, through routeShellLink): Cmd/Ctrl/Option-click and Raft's own site
 *    to the system browser; an installed App's link (`appTabLinkProps`, or an App installed on this Server), plainly
 *    clicked, in Raft; else as How web links open says, and until it is chosen the first-time question, for a plain,
 *    middle or Shift click alike. The native link menu's Open in Raft (the only open of a content link without a
 *    click) is asked for by name: in Raft, never asked. Outside Raft Desktop, the link's own way. A link out of an
 *    App's page (a page's request, `leavesApp`) is decided the same way, by its own click (behind or not): another
 *    App installed here is its rule's (browserViews, railAppTabs), any other site by How web links open. A link in
 *    an object window (Raft Desktop; its own document) has nothing beside it to lay a page out in Raft: the system
 *    browser, whatever the click or the setting, never asked and nothing recorded (the layout fallback, decided here
 *    once for every entry: a marked link the window's own routing hands over, a card button's own click).
 * 2. How it is laid out, "in Raft" only (`opts.inRaft`), never reading the setting: with workspace_tabs_v0 on, the
 *    shell's router (a workspace tab, in front or behind); else, or where the shell leaves it, the legacy opener
 *    below: beside the conversation (an App's link as the App's tab, openAppInRaft), behind for a middle click, and
 *    where no conversation on screen can take it, the system browser (a layout fallback, as before).
 *
 * A link out of a frame Raft doesn't trust (an Artifact's page, an HTML attachment's preview) is decided by the same
 * rule for a plain click in frameLinks.ts (no App origins, only on a real activation in the main window), then laid
 * out here as any open in Raft.
 *
 * Outside Raft Desktop, a card's button that says `open: "beside"` (`besideLinkProps`) opens in the frame beside the
 * conversation, the web's own; any other link that isn't marked keeps its own way (false: its `<a href>` navigates).
 */

/** A content link whose first click asks How web links open (not chosen yet): the question WebLinkRouter shows. */
export interface WebLinkAsking {
  href: string;
  /** The link clicked; null for a link out of an App's page (a page's request has no element in Raft's UI). */
  element: HTMLElement | null;
  /** How it was clicked: the answer opens it the same way (a middle click behind). */
  intent: LinkIntent;
  /** The open it asked for, without its click (gone by the answer): laid out with these once answered "in Raft". */
  opts: OpenOptions;
  /** False for a frame's link (frameLinks): the answer is decided with no App origins, as the question was. */
  appRule?: false;
}

export const useWebLinkChoiceStore = create<{ asking: WebLinkAsking | null }>(() => ({ asking: null }));

/**
 * Where a content link clicked with `intent` opens, by the person's choice `preference` (routeShellLink). `appRule`
 * false: no App origins (a frame's link, frameLinks).
 */
function decideContentLink(href: string, link: HTMLElement | null, intent: LinkIntent, preference: WebLinkOpenPreference | null, appRule = true) {
  const view = getDesktopBridge()?.webPreview ?? null;
  // An App's link opens in Raft only on a shell that keeps the tab list (it opens as the App's tab there).
  const appOrigins = appRule && view?.tabs?.list ? raftAppOriginsFor(href, link) : [];
  return routeShellLink(href, intent, preference, { raftHostnames: raftPermalinkHostnames(), appOrigins, browser: view !== null });
}

/**
 * A link out of an App's page (the shell's `open-tab` with `outsideApp`, #proj-workspace:#506; raft-design
 * navigation.md desktop rules 3 and 5): a link to another App installed here is the App's rule, laid out by the
 * request's opener (browserViews openOutsideApp, railAppTabs openRailAppRequest), so it goes on unchanged; any other
 * site is decided as a content link clicked the same way (behind or not), by How web links open, asked until chosen.
 * There is no anchor to fall back to: the system browser is opened here (true).
 */
function decideLinkOutOfApp(href: string, opts: OpenOptions): boolean | OpenOptions {
  const view = getDesktopBridge()?.webPreview ?? null;
  if (!view || (view.tabs?.list && raftAppOriginOf(href))) return opts;
  const intent: LinkIntent = opts.background ? "new-tab" : "plain";
  const { target, outcome } = decideContentLink(href, null, intent, readWebLinkOpenPreference());
  if (target !== "web" && target !== "raft-site") return opts;
  switch (outcome.kind) {
    case "browser-tab":
      return { ...opts, inRaft: { background: outcome.where === "new-background", app: false } };
    case "ask-first":
      useWebLinkChoiceStore.setState({ asking: { href, element: null, intent, opts } });
      return true;
    default:
      openWebPreviewInNewTab(href);
      return true;
  }
}

/**
 * openObject's decision for a page (registerPageOpenDecision): for a content link, layer 1 (see the file comment).
 * Anything else, and a link already decided (`inRaft`), goes on unchanged.
 */
export function decideWebLinkOpen(ref: PageObjectRef, opts: OpenOptions): boolean | OpenOptions {
  const href = ref.url;
  if (!opts.inRaft && href && opts.from === "page" && opts.pageAction === "link" && opts.leavesApp) return decideLinkOutOfApp(href, opts);
  const el = triggerElementOf(opts);
  if (opts.inRaft || !href || !isHTMLElementNode(el) || !el.hasAttribute(WEB_LINK_ATTRIBUTE)) return opts;
  // No click: the native link menu's Open in Raft, picked (offerWebLinkMenu).
  const click = mouseTriggerOf(opts);
  const intent: LinkIntent | null = opts.trigger ? (click ? linkIntentOf(click) : null) : "beside";
  // Not an activation (a right-button auxclick; WebLinkRouter sends only clicks and auxclicks, a key's Enter included):
  // nothing to decide, and neither the shell nor the legacy opener opens it.
  if (!intent) return opts;
  const { target, outcome } = decideContentLink(href, el, intent, readWebLinkOpenPreference());
  // Raft's own pages open as themselves (an Artifact as its tab, the rest their way), except with Cmd/Ctrl/Alt: the
  // system browser, as every link (routeLink checks that first; #proj-workspace:#514), on the link's own address. A
  // shell with no system browser call: as before.
  if (target === "raft") return outcome.kind === "system-browser" && openInSystemBrowser(href) ? true : opts;
  // Another application's link (mailto:), an address nothing opens here (a relative link in an agent's file, resolved
  // against app://): never a page, in a tab or beside; the link's own way (the shell hands mailto: to the system).
  if (target !== "web" && target !== "raft-app" && target !== "raft-site") return false;
  // An object window: no conversation beside it and no workspace tab, so nothing there can lay a page out in Raft,
  // and the question would open in the main window, away from the click. The system browser, never asked, nothing
  // recorded (as with no conversation on screen, tabs off). Where Raft can't show it (no built-in browser), the link's own way.
  if (startedInObjectWindow(opts) && getDesktopBridge()?.webPreview) {
    openWebPreviewInNewTab(href);
    return true;
  }
  switch (outcome.kind) {
    case "browser-tab":
      // An App's page as the App's (its sign-in): a plain click (the App rule), or the menu's Open in Raft on its link.
      return { ...opts, inRaft: { background: outcome.where === "new-background", app: target === "raft-app" && (intent === "plain" || intent === "beside") } };
    case "ask-first": {
      const asked: OpenOptions = { ...opts };
      delete asked.trigger;
      useWebLinkChoiceStore.setState({ asking: { href, element: el, intent, opts: asked } });
      return true;
    }
    case "system-browser":
      openWebPreviewInNewTab(href);
      return true;
    default:
      // The system browser by the link's own target=_blank (How web links open says Browser), or a browser's new tab.
      return false;
  }
}

/** An address on one of this Server's Apps' origins: a page tab in Raft would be the App's, signed in. */
function isAppAddress(href: string): boolean {
  if (raftAppOriginOf(href)) return true;
  const serverId = useServerStore.getState().current?.id;
  return serverId ? usableRailAppOn(serverId, href) !== null : false;
}

/**
 * A web link a frame asked for (frameLinks, registered there): an Artifact's page or an HTML attachment's preview,
 * with a real activation in the main window of Raft Desktop, after its surface's checks. The one decision for a plain
 * click with no App origins: In Raft as a page (`inRaft`, laid out by layer 2 from the frame's element), not chosen
 * yet the first-time question (no element), else false: the system browser. An address on an installed App's origin
 * is false too: in Raft, the layout would give it the App's identity (placePageOpen, pageTabKeyOf).
 */
export function decideFrameLink(href: string, { source, triggerEl }: FrameLinkOptions): boolean {
  if (isAppAddress(href)) return false;
  const { outcome } = routeShellLink(href, "plain", readWebLinkOpenPreference(), { raftHostnames: raftPermalinkHostnames(), appOrigins: [], browser: Boolean(getDesktopBridge()?.webPreview) });
  const opts: OpenOptions = { from: "conversation", analyticsSource: source, triggerEl: triggerEl ?? null };
  switch (outcome.kind) {
    case "browser-tab":
      return openObject({ kind: "page", url: href }, { ...opts, inRaft: { background: false, app: false } });
    case "ask-first":
      useWebLinkChoiceStore.setState({ asking: { href, element: null, intent: "plain", opts, appRule: false } });
      return true;
    default:
      return false;
  }
}

/**
 * The question answered (`preference`) or dismissed (null, Esc or ×): the link it asked about opens now. Answered:
 * remembered, then the same decision with the answer, and in Raft laid out as any open in Raft (a workspace tab with
 * workspace_tabs_v0 on, else beside the conversation). Dismissed: the system browser this time, asked again next time.
 */
export function answerWebLinkChoice(preference: WebLinkOpenPreference | null): void {
  const link = useWebLinkChoiceStore.getState().asking;
  useWebLinkChoiceStore.setState({ asking: null });
  if (!link) return;
  if (preference === null) {
    openWebPreviewInNewTab(link.href);
    return;
  }
  writeWebLinkOpenPreference(preference);
  const { outcome } = decideContentLink(link.href, link.element, link.intent, preference, link.appRule ?? true);
  // A frame's link to an App installed while it asked: as decideFrameLink, never laid out as the App's (Remy 31b21874).
  if (outcome.kind !== "browser-tab" || (link.appRule === false && isAppAddress(link.href))) {
    openWebPreviewInNewTab(link.href);
    return;
  }
  const inRaft = { background: outcome.where === "new-background", app: false };
  const opts: OpenOptions = link.element ? { ...link.opts, triggerEl: link.element, inRaft } : { ...link.opts, inRaft };
  if (!openObject({ kind: "page", url: link.href }, opts)) openWebPreviewInNewTab(link.href);
}

/**
 * A content link decided "in Raft" (`inRaft`), laid out with workspace_tabs_v0 off (or where the shell leaves it):
 * an installed App's link as the App's tab (openAppInRaft), else beside the conversation, behind for a middle click;
 * where nothing on screen can take it, the system browser.
 */
function layOutContentLink(href: string, link: HTMLElement | null, inRaft: NonNullable<OpenOptions["inRaft"]>, opts: OpenOptions): true {
  const hosts = raftPermalinkHostnames();
  if (inRaft.app) {
    if (!openAppInRaft(href, link, hosts)) openWebPreviewInNewTab(href);
  } else if (inRaft.background) {
    openWebLinkBehind(href, link, hosts);
  } else {
    openWebLinkBeside(href, link, hosts, opts.analyticsSource === PAGE_LINK_MENU ? "link_menu" : "content_link");
  }
  return true;
}

/**
 * A link that opens a page by its own click (not a content link): outside Raft Desktop, a card button that says
 * `open: "beside"` (`besideLinkProps`), plainly clicked, in the frame beside the conversation, dismissing what covers
 * it. In Raft Desktop every card button is a content link (MessageCardBody), decided above.
 */
function openOwnLink(href: string, link: HTMLElement | null, opts: OpenOptions): boolean {
  const click = mouseTriggerOf(opts);
  if (!link || !click || !isPlainClick(click) || !link.hasAttribute(BESIDE_LINK_ATTRIBUTE)) return false;
  return openCardLinkBeside(href, link, raftPermalinkHostnames(), Boolean(getDesktopBridge()?.webPreview));
}

/**
 * A page opened from a link (see the file comment): one a link decision sent to Raft (`inRaft`: a content link, or a
 * frame's link, frameLinks, whose trigger is Raft's own element the link came through) laid out; a content link it
 * didn't, the link's own way.
 */
export function openPageFromLink(ref: PageObjectRef, opts: OpenOptions): boolean {
  const href = ref.url;
  if (!href) return false;
  const el = triggerElementOf(opts);
  const link = isHTMLElementNode(el) ? el : null;
  if (opts.inRaft) return layOutContentLink(href, link, opts.inRaft, opts);
  if (link?.hasAttribute(WEB_LINK_ATTRIBUTE)) return false;
  return openOwnLink(href, link, opts);
}

registerPageLinkOpener(openPageFromLink);
registerPageOpenDecision(decideWebLinkOpen);
registerFrameLinkDecision(decideFrameLink);
