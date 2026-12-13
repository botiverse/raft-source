import { registerLegacyOpener } from "../../workspace/openObject";
import type { OpenOptions, PageObjectRef } from "../../workspace/openObject";
import { asTabId } from "../../workspace/tabId";
import type { TabId } from "../../workspace/tabId";
import { useBrowserRecentStore } from "./browserRecentStore";
import { useBrowserTabsStore } from "./browserTabsStore";
import { raftAppOriginOf } from "./installedApps";
import { openWebPreviewInNewTab } from "./webPreviewStore";

/**
 * The page module's opener for openObject (`kind: "page"`, an App or a web page; workspace/openObject.ts): how a page
 * opens today, with `workspace_tabs_v0` off, for every place that opens one. Callers pass what was clicked (the ref,
 * where it came from, the raw click as `trigger`, the link as `triggerEl`) and decide nothing; the rules live in the
 * page module:
 *
 * - A link (`from: "conversation"` / `"panel"`): a content link's How web links open, modifier and App-link rules, a
 *   card button's, an App homepage's, the native link menu's Open in Raft: pageLinkOpener.ts, registered here when it
 *   loads (with the message and thread stores it needs, which this file keeps out of what the browser's views load).
 * - An App's place on the rail (`from: "rail"`): useOpenRailApp's rules, through the opener the rail registers here.
 * - The built-in browser's New Tab page (`from: "newTab"`): in place, in the tab it shows in (`openerTab`).
 * - A page's own Open in browser (`from: "page"`, `pageAction: "openInBrowser"`): the system browser.
 * - A new tab or window a tab's page asked for (`from: "page"`, `pageAction: "link"`, with the shell's `background`
 *   and `leavesApp`): the built-in browser's rules, through the opener browserViews registers here
 *   (it knows the browser on screen): a tab after the one that asked, a link out of an App's tab as How web links
 *   open says or as another App's tab or page, the system browser where nothing in Raft can take it.
 *
 * False wherever the app leaves the open to the link (a modified click on the rail, a web link outside Raft
 * Desktop): openObject then leaves the event alone. A part that isn't registered says so in development (as
 * openObject does for a kind with no opener) and opens nothing.
 */

/**
 * The opener tab of a page the built-in browser shows: its own tab id, as a TabId. Phase 1 has no shell tabs, so the
 * page module is where these ids come from (agreed with Kirby in #proj-workspace:#477); Phase 2 hands out the
 * shell's tab ids instead. A page with no tab (the frame beside a conversation) passes `openerTab: null`.
 */
export function openerTabOf(browserTabId: string): TabId {
  return asTabId(browserTabId);
}

type PageOpener = (ref: PageObjectRef, opts: OpenOptions) => boolean;

/** How a link opens a page (pageLinkOpener.ts); registered when it loads. */
let linkOpener: PageOpener | null = null;

export function registerPageLinkOpener(open: PageOpener): () => void {
  linkOpener = open;
  return () => {
    if (linkOpener === open) linkOpener = null;
  };
}

/** How a tab's page's request opens (browserViews, which knows the browser on screen); registered when it loads. */
let pageRequestOpener: PageOpener | null = null;

export function registerPageRequestOpener(open: PageOpener): () => void {
  pageRequestOpener = open;
  return () => {
    if (pageRequestOpener === open) pageRequestOpener = null;
  };
}

/** How an App's place on the rail opens (useRailPageOpener, once, from the rail, which holds the router). */
let railOpener: PageOpener | null = null;

/** Registers how an App's place on the rail opens; returns the unregister. */
export function registerRailPageOpener(open: PageOpener): () => void {
  railOpener = open;
  return () => {
    if (railOpener === open) railOpener = null;
  };
}

/** Says, in development, that a part of the page opener isn't registered; nothing opens. */
function missing(part: string, ref: PageObjectRef): false {
  if (import.meta.env.DEV) console.error(`openObject: no page ${part} opener registered`, ref);
  return false;
}

/** newTabData's originOf, repeated so this core imports no module that reads the rail places or the server's stores. */
function originOf(url: string): string | null {
  try {
    return new URL(url).origin;
  } catch {
    return null;
  }
}

/**
 * The New Tab page's App or recent page, opened in place in its tab (`openerTab`, of the browser `conversationId`):
 * an App (`app`) as the App's (its origin), a recent page as the App's where it was one when it was opened and its
 * App is still installed here. An explicit ask already in Raft (never the link decision's): the App check here only
 * says which identity the tab's navigation carries, layout, not where; it reads the one link classification
 * (raftAppOriginOf, `raft-app`; #proj-workspace:#506).
 */
function openOnNewTabPage(ref: PageObjectRef, href: string, opts: OpenOptions): boolean {
  const owner = opts.conversationId;
  const tabId = opts.openerTab;
  if (!owner || !tabId) return false;
  let origin: string | null = null;
  if (ref.app) origin = originOf(href);
  else {
    const page = useBrowserRecentStore.getState().pages.find((each) => each.url === href);
    const installed = page?.appOrigin ? raftAppOriginOf(href) : null;
    origin = installed && installed === page?.appOrigin ? installed : null;
  }
  useBrowserTabsStore.getState().navigate(owner, tabId, href, origin ? { app: { origin } } : undefined);
  return true;
}

/** Opens a page the way the app does today (see the file comment). */
export function openPageLegacy(ref: PageObjectRef, opts: OpenOptions): boolean {
  if (opts.from === "rail") return railOpener ? railOpener(ref, opts) : missing("rail", ref);
  const href = ref.url;
  if (!href) return false;
  if (opts.from === "newTab") return openOnNewTabPage(ref, href, opts);
  if (opts.from === "page") {
    switch (opts.pageAction) {
      case "link":
        return pageRequestOpener ? pageRequestOpener(ref, opts) : missing("request", ref);
      case "openInBrowser":
        openWebPreviewInNewTab(href);
        return true;
      default:
        if (import.meta.env.DEV) console.error(`openObject: unknown page action "${String(opts.pageAction)}"`, ref);
        return false;
    }
  }
  return linkOpener ? linkOpener(ref, opts) : missing("link", ref);
}

registerLegacyOpener("page", openPageLegacy);
