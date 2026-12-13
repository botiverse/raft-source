import { webPreviewUrl } from "./webPreviewAddress";

/**
 * Which page a page tab is (the page module, workspace tabs; design 第 9.1 版 / artifact v16, module table, row
 * "同一个对象"): the one place that decides it, so the open question S5 (one "page" kind for an App and a web page)
 * changes this file only.
 *
 * - An App: one tab per App, by its client id; every page of the App is in that one tab. Raft Desktop only: on
 *   the web there are no App tabs (an App opens in a new browser tab there, as today).
 * - A web page: one tab per address, normalized (normalizePageUrl).
 *
 * Keys: `app:<client id>` and `url:<address>` (tabModule.ts; the shell puts the kind before them, `page:`).
 *
 * Decided once, from what was opened (the tab's ref: its address, or an App's client id), and kept with the tab: a
 * page moving on never changes which tab it is (Kirby, review of slock#17444). An address is an App's only where
 * its origin is one of this server's installed Apps the viewer can use (`appOn`), never because a caller says so: a
 * client id the caller passes is a hint for an App known before its address (the rail), checked against the
 * address when there is one.
 *
 * When an App tab "leaves" its App (Raft Desktop; design: an App tab stays on its own origin, another origin opens
 * as a new web tab, the App tab stays): only a link or window the page opens to another origin, as the shell
 * decides it (appTabLeaves, `leavesApp` on the request). The page's own navigations never do: a redirect chain or a
 * sign-in that goes round another origin (GitHub, Raft) and back stays in the App tab, which stays the App's, its
 * name and icon on the tab, while it is there. So nothing here follows where the page is now.
 *
 * Light on purpose (no store): browserViews and the node unit tests may load it.
 */
export type PageIdentity =
  | { kind: "app"; key: string; clientId: string }
  | { kind: "site"; key: string; url: string };

/** Where the page is shown: Raft Desktop's built-in browser, or the web's frame. */
export type PageSurface = "desktop" | "web";

/** The installed App (this server's, usable by the viewer) whose origin is `origin`, or null. */
export type PageAppLookup = (origin: string) => { clientId: string } | null;

/**
 * The address a web page tab is known by: http(s) only, no credentials, the fragment dropped (the same document);
 * otherwise as WHATWG parses it (host lower-cased, default port dropped, punycode). Null for anything else.
 */
export function normalizePageUrl(href: string | null | undefined): string | null {
  const url = webPreviewUrl(href);
  if (!url || url.username || url.password) return null;
  url.hash = "";
  return url.href;
}

// A client id is the App's oauth_clients.id, a UUID: case carries nothing, and the App page's route lower-cases it
// too (RailAppRoute), so one App is one key however a link spells it.
function appIdentity(clientId: string): PageIdentity {
  const id = clientId.toLowerCase();
  return { kind: "app", key: `app:${id}`, clientId: id };
}

/**
 * The identity of the page a tab opens (its ref): the App on the address's origin, or the App `clientId` where
 * there is no address yet; else the web page at the address. On the web never an App (no App tabs there). Null
 * where it is neither an App nor an address a page tab shows.
 */
export function pageIdentityOf(
  ref: { url?: string | null; clientId?: string | null },
  { surface, appOn }: { surface: PageSurface; appOn: PageAppLookup },
): PageIdentity | null {
  const url = ref.url ? normalizePageUrl(ref.url) : null;
  if (surface === "desktop") {
    if (url) {
      const app = appOn(new URL(url).origin);
      if (app) return appIdentity(app.clientId);
    } else if (ref.clientId && !ref.url) {
      return appIdentity(ref.clientId);
    }
  }
  return url ? { kind: "site", key: `url:${url}`, url } : null;
}

/** Whether two identities are the same page (one tab). */
export function samePage(a: PageIdentity | null, b: PageIdentity | null): boolean {
  return a !== null && b !== null && a.key === b.key;
}

/**
 * The open tab that already shows `identity` (focus it instead of opening another), or undefined. `open` is in the
 * caller's order; the first match wins. `identityOf` reads the identity each tab was opened with.
 */
export function findOpenPage<T>(open: readonly T[], identity: PageIdentity | null, identityOf: (tab: T) => PageIdentity | null): T | undefined {
  if (!identity) return undefined;
  return open.find((tab) => samePage(identityOf(tab), identity));
}
