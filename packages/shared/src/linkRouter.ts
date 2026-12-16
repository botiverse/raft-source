// The one rule of where a link opens (#proj-workspace:#293). Every link
// activation asks routeLink, on both sides: Raft's own UI (the web renderer:
// a link in a message, a chip, a card, a description) and a page inside Raft
// Desktop's built-in browser (the main process: a click, target=_blank,
// window.open, a redirect). Pure: the callers find out what was clicked and
// carry the outcome out; nothing here opens anything.
//
// From Raft's own UI it answers one question, "in Raft or the system browser"
// (#proj-workspace:#506): whatever the answer, how a page opened in Raft is laid
// out (a workspace tab, or beside the conversation) is the caller's, and never
// reads the preference.
//
// The table is the spec; linkRouter.test.ts walks all of it.
import { isRaftAppHostname } from "./raftPermalinks";

/**
 * What the address is:
 * - `web`: an http(s) page outside Raft, which the built-in browser may show;
 * - `raft-app`: an http(s) page of a Raft App installed on this Server (its
 *   origin one of the App origins the caller passes): a web page, except that
 *   a plain click opens it in Raft whatever the preference;
 * - `raft-site`: a page of Raft's own public site (RAFT_SITE_HOSTNAMES: its
 *   docs and help, pricing and billing, terms and privacy, downloads): from
 *   Raft's own UI it goes to the system browser, outside How web links open;
 *   from a page in the built-in browser it is a web page like any other;
 * - `web-credentials`: an http(s) address carrying a user or password, which
 *   it never shows;
 * - `raft`: a page on one of Raft's own hosts (the app, its API, the fixed
 *   Raft hosts): it opens in the app, never in a browser tab;
 * - `scheme`: mailto:, tel:, a custom protocol: another application's;
 * - `unsafe`: javascript:, data:, blob:, file:, about:, the app's own
 *   schemes, or not an address at all.
 */
export type LinkTarget = "web" | "raft-app" | "raft-site" | "web-credentials" | "raft" | "scheme" | "unsafe";

/**
 * What the person (or the page) asked for:
 * - `plain`: an ordinary activation;
 * - `new-tab`: a middle click, "Open link in new tab"; on a page also Ctrl/Cmd-click (in Raft's own UI that is `browser`);
 * - `new-window`: Shift-click, target=_blank, window.open;
 * - `beside` / `browser`: the menu's explicit choice; `browser` also Cmd/Ctrl- or Option/Alt-click in Raft's own UI.
 */
export type LinkIntent = "plain" | "new-tab" | "new-window" | "beside" | "browser";

/** Where the link is: Raft's own UI, or a page shown in a built-in browser tab. */
export type LinkOrigin = "shell" | "page";

/** Settings › Appearance › How web links open; null until it is chosen. */
export type LinkPreference = "beside" | "browser" | null;

export interface LinkRequest {
  target: LinkTarget;
  intent: LinkIntent;
  origin: LinkOrigin;
  preference: LinkPreference;
  /**
   * Raft can show this address: Raft Desktop with its built-in browser. False
   * in a web browser (and, from a page, on a shell with one page and no tabs).
   * Never whether a conversation is on screen to open it beside: that is the
   * layout's, decided after "in Raft".
   */
  browser: boolean;
}

export type LinkOutcome =
  /** Nothing of the router's: the link does what it did before (its own anchor, the platform's new tab, the shell's own-page and scheme handling). */
  | { kind: "default" }
  /**
   * In Raft: from a page, a tab of the built-in browser, the one it is in, a new one in front, or a new one behind;
   * from Raft's own UI, in front or behind, laid out by the caller (a workspace tab, or beside the conversation).
   */
  | { kind: "browser-tab"; where: "current" | "new-foreground" | "new-background" }
  /** Hand it to the system browser. */
  | { kind: "system-browser" }
  /** The first-time question (Open links in Raft?), then again with the answer. From Raft's own UI only. */
  | { kind: "ask-first" }
  /** Refused where it was asked, and said so on the tab: a Raft page (it opens in the app) or another application's link. */
  | { kind: "refuse-visible"; reason: "raft" | "scheme" }
  /** Dropped: an address nothing may open. */
  | { kind: "drop" };

const DEFAULT: LinkOutcome = { kind: "default" };
const tab = (where: "current" | "new-foreground" | "new-background"): LinkOutcome => ({ kind: "browser-tab", where });

export function routeLink({ target, intent, origin, preference, browser }: LinkRequest): LinkOutcome {
  if (target === "unsafe") return { kind: "drop" };
  // Cmd/Ctrl/Alt-click, a menu's Open in Browser: any link the system browser can open goes there, before anything
  // about what it is, Raft's own pages included (raft-design navigation.md, How links open, step 1; #proj-workspace:#514).
  // Never an address with credentials (nothing opens it), nor another application's link (its own handler). In Raft's
  // own UI where Raft can't show a page (a web browser), the link's own way: that browser's own Cmd-click.
  if (intent === "browser" && target !== "web-credentials" && target !== "scheme") return origin === "page" || browser ? { kind: "system-browser" } : DEFAULT;
  if (origin === "page") {
    // A page inside a browser tab: the person already chose the built-in browser, so the preference is not asked.
    // An App's page or Raft's site is a web page here: the page side has neither rule.
    if (target === "raft") return { kind: "refuse-visible", reason: "raft" };
    if (target === "scheme") return { kind: "refuse-visible", reason: "scheme" };
    if (target === "web-credentials") return { kind: "drop" };
    if (!browser) return { kind: "system-browser" };
    if (intent === "plain") return tab("current");
    return tab(intent === "new-tab" ? "new-background" : "new-foreground");
  }
  // Raft's own UI. Its own pages, other applications' links and anything the browser can't take keep their own way.
  if (target !== "web" && target !== "raft-app" && target !== "raft-site") return DEFAULT;
  // Raft can't show it here (a web browser): the link's own way, whatever the click (a Cmd-click the browser's own).
  if (!browser) return DEFAULT;
  // The menu's Open in Raft: asked for by name, in Raft.
  if (intent === "beside") return tab("new-foreground");
  // Raft's own site (docs, billing, terms, downloads): the system browser, never by the preference, never asked.
  if (target === "raft-site") return { kind: "system-browser" };
  // An App installed on this Server, plainly clicked: in Raft whatever the preference (its Log in with Raft needs it).
  if (target === "raft-app" && intent === "plain") return tab("new-foreground");
  if (preference === "browser") return DEFAULT;
  // Not chosen yet: the first web link clicked asks, however it is clicked.
  if (preference === null) return { kind: "ask-first" };
  return tab(intent === "new-tab" ? "new-background" : "new-foreground");
}

/**
 * The page side's rule (origin "page"): what a page in a built-in browser tab may do with `url` (a navigation or a
 * redirect `plain`, a window `new-tab` / `new-window`, a menu's ask). Desktop main's one entry to routeLink: the page
 * side has neither the App rule (no App origins) nor How web links open (the person already chose the built-in
 * browser), so nothing there passes, or reads, a preference. `browser`: the page's owner can open a tab.
 */
export function routePageLink(url: unknown, intent: LinkIntent, raftHostnames: readonly string[], browser: boolean): LinkOutcome {
  return routeLink({ target: classifyLinkTarget(url, raftHostnames), intent, origin: "page", preference: null, browser });
}

/**
 * Whether `url` is a page of the Raft App on `appOrigin`: classifyLinkTarget's `raft-app` for that one App (its exact
 * origin; never with credentials, never a Raft host). Where a tab of the App keeps to the App (desktop rule 3), and
 * whether a link leaves it, read from the one classification.
 */
export function isRaftAppPageOf(url: unknown, appOrigin: string, raftHostnames: readonly string[] = []): boolean {
  return classifyLinkTarget(url, raftHostnames, [appOrigin]) === "raft-app";
}

/**
 * Raft's own public site: its home, pricing and downloads, terms and privacy (raft.build), its docs and help
 * (docs.raft.build). Never one of its subdomains beyond these: an App may live on one (deck.raft.build).
 */
export const RAFT_SITE_HOSTNAMES: readonly string[] = ["raft.build", "www.raft.build", "docs.raft.build"];

const UNSAFE_SCHEMES = new Set(["javascript", "data", "blob", "file", "about", "app", "raft", "chrome", "devtools", "view-source", "vbscript", "filesystem"]);

/**
 * What `url` is (LinkTarget). `raftHostnames`: this deployment's own hosts, beside the fixed Raft hosts.
 * `appOrigins`: the origins of the Raft Apps installed on this Server that open in Raft here (none where the caller
 * has no App rule, such as a page in the built-in browser); an address on exactly one of them is `raft-app`.
 */
export function classifyLinkTarget(url: unknown, raftHostnames: readonly string[] = [], appOrigins: readonly string[] = []): LinkTarget {
  if (typeof url !== "string" || url.length === 0) return "unsafe";
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return "unsafe";
  }
  const scheme = parsed.protocol.slice(0, -1).toLowerCase();
  if (scheme === "http" || scheme === "https") {
    if (!parsed.hostname) return "unsafe";
    if (isRaftAppHostname(parsed.hostname, raftHostnames)) return "raft";
    if (parsed.username || parsed.password) return "web-credentials";
    if (appOrigins.includes(parsed.origin)) return "raft-app";
    return RAFT_SITE_HOSTNAMES.includes(parsed.hostname.toLowerCase().replace(/\.+$/, "")) ? "raft-site" : "web";
  }
  return UNSAFE_SCHEMES.has(scheme) ? "unsafe" : "scheme";
}

/**
 * Whether `url` is Raft's own sign-in for another site (Login with Raft): the
 * API's OAuth authorize endpoint (also under a Server's own issuer,
 * `/oidc/<server>/api/oauth/authorize`) or the app's consent page it
 * redirects to (`/login-with-raft/...`, also under its older names
 * `/login-with-slock/...` and `/login-with-slock-human/...`). The path is read as the server's router reads it (Express:
 * letters in either case, one trailing slash or none), so another spelling
 * of the same endpoint is the same refusal; the Server segment is not
 * interpreted. This only names the refusal: what the desktop takes as a
 * sign-in request is its own, exact rule (webPreviewRaftSignInRules.ts
 * raftAuthorizeRequest).
 * A page in a browser tab reaches it by a navigation or a redirect, which the
 * built-in browser refuses like any Raft page; this is the one place that
 * tells that refusal apart, so the tab can say what happened, and so a later
 * change can complete the sign-in in the app instead (the hook that work
 * plugs into: keep the name).
 */
export function isRaftAuthorizeUrl(url: unknown, raftHostnames: readonly string[] = []): boolean {
  if (classifyLinkTarget(url, raftHostnames) !== "raft") return false;
  // One trailing slash is the same route; a second is not (Express answers 404).
  // (No lookbehind: Safari < 16.4 cannot parse one, docs/frontend/browser-support.md.)
  const pathname = new URL(url as string).pathname.replace(/([^/])\/$/, "$1").toLowerCase();
  if (/^\/oidc\/[^/]+\/api\/oauth\/authorize$/.test(pathname)) return true;
  if (pathname === "/api/oauth/authorize" || pathname === "/oauth/authorize") return true;
  // The consent page and its two older names (packages/web App.tsx routes all three to it).
  return /^\/login-with-(?:raft|slock|slock-human)(?:\/|$)/.test(pathname);
}
