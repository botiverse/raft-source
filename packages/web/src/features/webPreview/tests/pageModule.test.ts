// The page module's pure parts (design 第 9.1 版 / artifact v16, module table, column "页面（App / 网页）"): which page a tab is (one per App, one per address; the
// web has no App tabs), what a can't-open state offers, and the answers the shell's registration asks.
import assert from "node:assert/strict";
import { beforeEach, describe, test } from "vitest";

import { appNotInstalledState, pageCantOpenActions, pageCantOpenClearsContent } from "../pageCantOpen";
import { findOpenPage, normalizePageUrl, pageIdentityOf, samePage } from "../pageIdentity";
import type { PageIdentity } from "../pageIdentity";
import { isPageTabOwner, railBrowserOwner } from "@botiverse/raft-shared";

import { pageAvailability, pageBackground, pageLabel, pagePlacement, pageTabBrowserOwner, pageTabKey, pageTabView } from "../pageTabAdapter";
import type { PageTabFacts } from "../pageTabAdapter";
import { pageRequestRule, pageViewPlaceOf, pageViewShowsIn, resetPageViewPlacesForTests, showPageViewIn } from "../pageViewPlace";

const BOARD_ORIGIN = "https://board.acme.app";
const appOn = (origin: string) => (origin === BOARD_ORIGIN ? { clientId: "Board-Client" } : null);

describe("page identity", () => {
  test("Raft Desktop: an installed App's origin is the App, by client id, whatever page of it", () => {
    const home = pageIdentityOf({ url: `${BOARD_ORIGIN}/` }, { surface: "desktop", appOn });
    const deep = pageIdentityOf({ url: `${BOARD_ORIGIN}/boards/7?x=1#top` }, { surface: "desktop", appOn });
    assert.deepEqual(home, { kind: "app", key: "app:board-client", clientId: "board-client" });
    assert.ok(samePage(home, deep), "every page of the App is the one tab");
  });

  test("Raft Desktop: a client id the caller passes is a hint; the address decides", () => {
    const other = pageIdentityOf({ url: "https://tools.globex.app/", clientId: "board-client" }, { surface: "desktop", appOn });
    assert.equal(other?.kind, "site", "an origin that isn't an installed App here is a web page, never the hinted App");
    const railOnly = pageIdentityOf({ clientId: "Board-Client" }, { surface: "desktop", appOn });
    assert.equal(railOnly?.key, "app:board-client", "an App known before its address (the rail)");
  });

  test("the web has no App tabs: an App's origin is a web page there, and a bare client id is nothing", () => {
    const page = pageIdentityOf({ url: `${BOARD_ORIGIN}/boards/7` }, { surface: "web", appOn });
    assert.deepEqual(page, { kind: "site", key: `url:${BOARD_ORIGIN}/boards/7`, url: `${BOARD_ORIGIN}/boards/7` });
    assert.equal(pageIdentityOf({ clientId: "board-client" }, { surface: "web", appOn }), null);
  });

  test("a web page is one tab per normalized address", () => {
    assert.equal(normalizePageUrl("HTTPS://Vite.DEV:443/guide#intro"), "https://vite.dev/guide");
    assert.equal(normalizePageUrl("https://user:pw@vite.dev/"), null, "no credentials");
    assert.equal(normalizePageUrl("javascript:alert(1)"), null);
    assert.equal(normalizePageUrl("https://xn--fsqu00a.xn--0zwm56d/"), "https://xn--fsqu00a.xn--0zwm56d/");
    const a = pageIdentityOf({ url: "https://vite.dev/guide#a" }, { surface: "web", appOn });
    const b = pageIdentityOf({ url: "https://vite.dev/guide" }, { surface: "desktop", appOn });
    const c = pageIdentityOf({ url: "https://vite.dev/config" }, { surface: "desktop", appOn });
    assert.ok(samePage(a, b));
    assert.ok(!samePage(b, c));
    assert.ok(!samePage(null, null));
  });

  test("an App's client id is one key however it is spelled (a UUID; the App page's route lower-cases it too)", () => {
    const upper = pageIdentityOf({ clientId: "0F3A-B2" }, { surface: "desktop", appOn });
    const lower = pageIdentityOf({ clientId: "0f3a-b2" }, { surface: "desktop", appOn });
    assert.ok(samePage(upper, lower));
  });

  test("dedupe: the open tab showing the same page is found (focus it), the first in order", () => {
    const tabs = [
      { id: "t1", url: "https://vite.dev/" },
      { id: "t2", url: `${BOARD_ORIGIN}/a` },
      { id: "t3", url: `${BOARD_ORIGIN}/b` },
    ];
    const identityOf = (tab: { url: string }) => pageIdentityOf({ url: tab.url }, { surface: "desktop", appOn });
    const board = pageIdentityOf({ clientId: "board-client" }, { surface: "desktop", appOn });
    assert.equal(findOpenPage(tabs, board, identityOf)?.id, "t2");
    assert.equal(findOpenPage(tabs, pageIdentityOf({ url: "https://vite.dev/#x" }, { surface: "desktop", appOn }), identityOf)?.id, "t1");
    assert.equal(findOpenPage(tabs, null, identityOf), undefined);
  });
});

describe("can't open", () => {
  test("not installed here: only a published global App says so; Install for a server admin, else ask one", () => {
    assert.deepEqual(appNotInstalledState({ appType: "third_party_global" }, { serverAdmin: true }), { kind: "appNotInstalled", install: "install" });
    assert.deepEqual(appNotInstalledState({ appType: "third_party_global" }, { serverAdmin: false }), { kind: "appNotInstalled", install: "askAdmin" });
    assert.equal(appNotInstalledState({ appType: "server_local" }, { serverAdmin: true }), null, "another server's own App is a plain web page");
    assert.equal(appNotInstalledState({ appType: null }, { serverAdmin: true }), null);
  });

  test("each state's actions, main action first", () => {
    assert.deepEqual(pageCantOpenActions({ kind: "appGone", reason: "uninstalled" }), ["closeTab"]);
    assert.deepEqual(pageCantOpenActions({ kind: "appNotInstalled", install: "askAdmin" }), ["askAdmin", "openAsWebPage"]);
    assert.deepEqual(pageCantOpenActions({ kind: "appDown", hasHomepage: false }), ["retry"]);
    assert.deepEqual(pageCantOpenActions({ kind: "appDown", hasHomepage: true }), ["retry", "openWebsite"]);
    assert.deepEqual(pageCantOpenActions({ kind: "siteBlocked" }), ["openInBrowser"]);
    assert.deepEqual(pageCantOpenActions({ kind: "siteDown" }), ["retry"]);
  });

  test("uninstalled or revoked: the content goes at once; nothing else clears it", () => {
    assert.equal(pageCantOpenClearsContent({ kind: "appGone", reason: "revoked" }), true);
    assert.equal(pageCantOpenClearsContent({ kind: "appDown", hasHomepage: true }), false);
    assert.equal(pageCantOpenClearsContent({ kind: "siteDown" }), false);
  });
});

describe("the shell's answers (registered through tabModule.ts: pageTabModule.tsx)", () => {
  const boardIdentity: PageIdentity = { kind: "app", key: "app:board-client", clientId: "board-client" };
  const board: PageTabFacts = {
    identity: boardIdentity,
    surface: "desktop",
    app: { name: "Board", iconUrl: "https://cdn/board.png", homepageUrl: `${BOARD_ORIGIN}/` },
    url: `${BOARD_ORIGIN}/boards/7`,
    pageTitle: "Sprint board",
    signInWaiting: false,
    firstLoadBusy: false,
    cantOpen: null,
  };
  const site: PageTabFacts = {
    identity: { kind: "site", key: "url:http://oncall.acme.internal/", url: "http://oncall.acme.internal/" },
    surface: "desktop",
    app: null,
    url: "http://oncall.acme.internal/",
    pageTitle: "On-call",
    signInWaiting: false,
    firstLoadBusy: false,
    cantOpen: null,
  };

  test("key: app:<client id> or url:<address> (the shell puts page: before it); a ref that is neither keeps its own address", () => {
    assert.equal(pageTabKey(boardIdentity, { url: `${BOARD_ORIGIN}/boards/7` }), "app:board-client");
    assert.equal(pageTabKey(site.identity, { url: "http://oncall.acme.internal/#x" }), "url:http://oncall.acme.internal/");
    assert.equal(pageTabKey(null, { url: "about:blank" }), "url:about:blank");
    assert.notEqual(pageTabKey(null, { url: "about:blank" }), pageTabKey(null, { url: "about:srcdoc" }), "never merged into one tab");
  });

  test("dedupe: every page of an App is one key; one web address (its fragment dropped) is one key", () => {
    const key = (url: string, surface: "desktop" | "web" = "desktop") => pageTabKey(pageIdentityOf({ url }, { surface, appOn }), { url });
    assert.equal(key(`${BOARD_ORIGIN}/a`), key(`${BOARD_ORIGIN}/b?x=1`));
    assert.equal(pageTabKey(pageIdentityOf({ clientId: "Board-Client" }, { surface: "desktop", appOn }), {}), key(`${BOARD_ORIGIN}/`), "the rail's client id and a link to the App: one tab");
    assert.equal(key("https://vite.dev/guide#a", "web"), key("https://vite.dev/guide"));
    assert.notEqual(key("https://vite.dev/guide"), key("https://vite.dev/config"));
    assert.equal(key(`${BOARD_ORIGIN}/a`, "web"), `url:${BOARD_ORIGIN}/a`, "the web has no App tabs");
  });

  test("label: an App by its registered name and icon (never the page's title), the key while sign-in waits", () => {
    assert.deepEqual(pageLabel(board), { source: "app", icon: "https://cdn/board.png", title: "Board", waitingSignIn: false });
    assert.equal((pageLabel({ ...board, signInWaiting: true }) as { waitingSignIn: boolean }).waitingSignIn, true);
  });

  test("label: a web page by its host (never the whole address), Not secure on http, with its own title", () => {
    assert.deepEqual(pageLabel(site), { source: "site", icon: null, title: "oncall.acme.internal", pageTitle: "On-call", insecure: true });
    // The page shown now, not the address the tab opened on; no title yet: none.
    assert.deepEqual(pageLabel({ ...site, url: "https://elsewhere.example:8443/a?b=1", pageTitle: "" }), { source: "site", icon: null, title: "elsewhere.example:8443", pageTitle: null, insecure: false });
  });

  test("the web never shows an App: an App identity there draws as a web page", () => {
    assert.equal(pageLabel({ ...board, surface: "web" }).source, "site");
  });

  test("row and body: today's for the surface (b350fffb); an App tab has the built-in browser's too", () => {
    assert.equal(pageTabView({ surface: "desktop", nativeView: true }), "browser");
    assert.equal(pageTabView({ surface: "web", nativeView: false }), "frame");
    assert.equal(pageTabView({ surface: "web", nativeView: true }), "nativeView", "an older Raft Desktop with the one native view");
  });

  test("availability: ready; every can't-open state is actionable; uninstalled/revoked clears the content", () => {
    assert.deepEqual(pageAvailability(board), { state: "ready" });
    assert.deepEqual(pageAvailability({ cantOpen: { kind: "appGone", reason: "uninstalled" } }), {
      state: "actionable",
      cantOpen: { kind: "appGone", reason: "uninstalled" },
      actions: ["closeTab"],
      clear: true,
    });
    assert.deepEqual(pageAvailability({ cantOpen: { kind: "appDown", hasHomepage: true } }), {
      state: "actionable",
      cantOpen: { kind: "appDown", hasHomepage: true },
      actions: ["retry", "openWebsite"],
      clear: false,
    });
  });

  test("background: fixed; a web page's frame kept loaded during its first load, never once uninstalled; a native view states nothing", () => {
    const frame = { ...board, view: "frame" as const };
    assert.deepEqual(pageBackground(frame), { mode: "fixed", keepLoaded: false });
    assert.deepEqual(pageBackground({ ...frame, firstLoadBusy: true }), { mode: "fixed", keepLoaded: true });
    assert.deepEqual(pageBackground({ ...frame, firstLoadBusy: true, cantOpen: { kind: "appGone", reason: "revoked" } }), { mode: "fixed", keepLoaded: false });
    // Raft Desktop: native views are not in the frame layer, so no keepLoaded, whatever their state.
    assert.deepEqual(pageBackground({ ...board, view: "browser", firstLoadBusy: true }), { mode: "fixed" });
    assert.deepEqual(pageBackground({ ...board, view: "nativeView", firstLoadBusy: true }), { mode: "fixed" });
  });

  test("owner: an App tab and the App in the main area share the rail's browser; a web page tab has its own, by its tab", () => {
    const owner = pageTabBrowserOwner(boardIdentity, { serverId: "s1", tabId: "t1" });
    assert.equal(owner, railBrowserOwner("s1", "board-client"), "the same object: one browser view per App");
    assert.equal(pageTabBrowserOwner(boardIdentity, { serverId: "s1", tabId: "t2" }), owner, "whichever tab");
    assert.equal(pageTabBrowserOwner(site.identity, { serverId: "s1", tabId: "t1" }), "page:t1");
    assert.notEqual(pageTabBrowserOwner(site.identity, { serverId: "s1", tabId: "t2" }), "page:t1");
    assert.ok(isPageTabOwner("page:t1"));
    assert.ok(!isPageTabOwner(owner));
    assert.ok(!isPageTabOwner("4b9f0c1e-1111-4222-8333-944455556666"), "a conversation's");
  });

  test("where it opens: the rail's App in the main area; an App shown there goes there; an older Raft Desktop has no App tabs", () => {
    const app = { app: true, surface: "desktop" as const, appShownInMain: false, browser: false };
    assert.deepEqual(pagePlacement(app, { from: "rail" }), { at: "main" });
    assert.equal(pagePlacement(app, { from: "conversation" }), null, "a tab, by the shell's rules");
    assert.deepEqual(pagePlacement({ ...app, appShownInMain: true }, { from: "conversation" }), { at: "main" }, "never shown twice");
    assert.deepEqual(pagePlacement({ ...app, surface: "web" }, { from: "rail" }), { at: "elsewhere" });
    assert.deepEqual(pagePlacement({ ...app, surface: "web" }, { from: "conversation" }), { at: "elsewhere" });
    assert.equal(pagePlacement({ app: false, surface: "web", appShownInMain: false, browser: false }, { from: "conversation" }), null, "an older Raft Desktop: a web page is a tab");
    assert.deepEqual(pagePlacement({ app: false, surface: "desktop", appShownInMain: false, browser: false }, { from: "page", openerTab: null, pageAction: "openInBrowser" }), { at: "elsewhere" });
  });

  test("layout only: where a page opens never depends on How web links open, which the link decision read before (#proj-workspace:#506)", () => {
    const site = { app: false, surface: "desktop" as const, appShownInMain: false, browser: false };
    for (const opts of [{ from: "conversation" }, { from: "panel" }, { from: "conversation", asTab: true }, { from: "newTab" }] as const) {
      assert.equal(pagePlacement(site, opts), null, `${opts.from}: a tab`);
    }
    // A web link decided "in Raft" (inRaft), in front or behind: a tab either way, never `elsewhere`.
    assert.equal(pagePlacement(site, { from: "conversation", inRaft: { background: false, app: false } }), null);
    assert.equal(pagePlacement(site, { from: "conversation", inRaft: { background: true, app: false } }), null);
  });

  test("in a browser no page is a tab, another site's or an App's, from anywhere (#proj-workspace:#499)", () => {
    const site = { app: false, surface: "web" as const, appShownInMain: false, browser: true };
    for (const opts of [{ from: "conversation" }, { from: "panel" }, { from: "newTab" }, { from: "conversation", asTab: true }] as const) {
      assert.deepEqual(pagePlacement(site, opts), { at: "elsewhere" }, opts.from);
    }
    assert.deepEqual(pagePlacement({ ...site, app: true }, { from: "rail" }), { at: "elsewhere" });
  });
});

describe("one view per page (pageViewPlace)", () => {
  const owner = railBrowserOwner("s1", "board-client");
  beforeEach(() => resetPageViewPlacesForTests());

  test("the last place that showed it shows it; taking it back gives it to the place before", () => {
    assert.equal(pageViewPlaceOf(owner), null);
    const main = showPageViewIn(owner, { at: "main" });
    assert.ok(pageViewShowsIn(owner, { at: "main" }));
    const tab = showPageViewIn(owner, { at: "tab", tabId: "t1" });
    assert.ok(pageViewShowsIn(owner, { at: "tab", tabId: "t1" }));
    assert.ok(!pageViewShowsIn(owner, { at: "main" }), "never two places at once");
    assert.ok(!pageViewShowsIn(owner, { at: "tab", tabId: "t2" }));
    tab();
    assert.ok(pageViewShowsIn(owner, { at: "main" }));
    main();
    assert.equal(pageViewPlaceOf(owner), null);
  });

  test("a page's request follows where it shows: the App in the main area keeps the rail's rules, an App tab a tab's", () => {
    assert.deepEqual(pageRequestRule(owner), { rule: "railApp" }, "shown nowhere yet (workspace tabs off): today's");
    const main = showPageViewIn(owner, { at: "main" });
    assert.deepEqual(pageRequestRule(owner), { rule: "railApp" });
    const tab = showPageViewIn(owner, { at: "tab", tabId: "t1" });
    assert.deepEqual(pageRequestRule(owner), { rule: "workspaceTab", tabId: "t1" });
    tab();
    assert.deepEqual(pageRequestRule(owner), { rule: "railApp" });
    main();
  });

  test("a web page tab's browser is always a tab's; a conversation's keeps its strip", () => {
    assert.deepEqual(pageRequestRule("page:t9"), { rule: "workspaceTab", tabId: null });
    const tab = showPageViewIn("page:t9", { at: "tab", tabId: "t9" });
    assert.deepEqual(pageRequestRule("page:t9"), { rule: "workspaceTab", tabId: "t9" });
    tab();
    assert.deepEqual(pageRequestRule("4b9f0c1e-1111-4222-8333-944455556666"), { rule: "conversation" });
  });
});
