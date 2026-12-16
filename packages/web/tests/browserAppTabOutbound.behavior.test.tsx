// A Raft App's tab keeps to the App (DS navigation.md, "Keep a place to what it is"): the shell stops a link, a form
// or a window of the App's page that leaves the App's origin and asks for it as `open-tab` with `outsideApp`
// (apps/desktop webPreviewTabs.test.ts); the web opens it as How web links open says for another site, never in the
// App's tab: decided by the one link decision (pageLinkOpener, #proj-workspace:#506), the first-time question until
// it is chosen, then laid out here (workspace tabs off: a tab beside the conversation, after the App's). And the address row: every page shows its domain only; an installed App's page has no Open in browser.
// Needs a DOM: run with RAFT_WEB_TEST_DOM=1.
import "./helpers/domSetup";
import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { DesktopWebPreviewTabIntent, DesktopWebPreviewTabList, DesktopWebPreviewTabRequest, DesktopWebPreviewTabsBridge } from "@botiverse/raft-shared";

import { TestIntlProvider } from "./helpers/intl";
import { BrowserAddressBar } from "../src/features/webPreview/BrowserAddressBar";
import { BROWSER_MAX_TABS, mirrorBrowserTabsList, useBrowserTabsStore } from "../src/features/webPreview/browserTabsStore";
import type { BrowserTab } from "../src/features/webPreview/browserTabsStore";
import { attachBrowserViews } from "../src/features/webPreview/browserViews";
import { resetInstalledApps, useInstalledAppsStore } from "../src/features/webPreview/installedApps";
import { answerWebLinkChoice, useWebLinkChoiceStore } from "../src/features/webPreview/pageLinkOpener";
import { openWebPreviewBeside } from "../src/features/webPreview/webPreviewStore";
import { readWebLinkOpenPreference, writeWebLinkOpenPreference } from "../src/store/webLinkOpenPreference";

const conversation = "c1";
const APP_HOME = "https://app.example.com/home";
const OTHER = "https://other.example.com/page?q=1";
const settle = () => new Promise<void>((resolve) => setTimeout(resolve, 0));
const listOf = (count: number): DesktopWebPreviewTabList => ({
  browsers: [{
    owner: conversation,
    activeId: "m1",
    tabs: Array.from({ length: count }, (_, index) => ({ id: `m${index + 1}`, url: index === 0 ? APP_HOME : `https://example.com/${index}`, title: "", loading: false })),
  }],
});

/** A shell that keeps the list, with the App's tab (m1) in front; `ask` is a request from a tab's page. */
async function shell(count = 1) {
  const list = listOf(count);
  const intents: DesktopWebPreviewTabIntent[] = [];
  let handler: ((request: DesktopWebPreviewTabRequest) => void) | null = null;
  const tabs = {
    open: () => {}, activate: () => {}, close: () => {}, closeAll: () => {}, back: () => {}, forward: () => {}, reload: () => {}, setBounds: () => {}, setVisible: async () => null,
    onState: () => () => {},
    onRequest: (next: (request: DesktopWebPreviewTabRequest) => void) => { handler = next; return () => { handler = null; }; },
    list: {
      get: async () => list,
      dispatch: async (intent: DesktopWebPreviewTabIntent) => { intents.push(intent); return list; },
      present: () => {},
      onChange: () => () => {},
    },
  } satisfies DesktopWebPreviewTabsBridge;
  (window as unknown as { raftDesktop?: unknown }).raftDesktop = { isDesktop: true, webPreview: { tabs } };
  mirrorBrowserTabsList(tabs.list, "user-1");
  await settle();
  detach = attachBrowserViews(tabs, conversation);
  const ask = (url: string, more: { background?: boolean; outsideApp?: boolean } = {}) =>
    handler!({ type: "open-tab", url, background: more.background === true, openerTabId: "m1", ...(more.outsideApp === false ? null : { outsideApp: true }) });
  return { intents, ask };
}

let detach: (() => void) | null = null;
let opened: string[] = [];
const realOpen = window.open;

beforeEach(() => {
  mirrorBrowserTabsList(null, null);
  useBrowserTabsStore.setState({ browsers: {}, addressFocus: {} });
  resetInstalledApps();
  useInstalledAppsStore.setState({ serverId: "s1", origins: ["https://app.example.com", "https://notes.example.com"] });
  writeWebLinkOpenPreference(null);
  opened = [];
  window.open = ((url?: string | URL) => { opened.push(String(url)); return null; }) as typeof window.open;
});

afterEach(() => {
  detach?.();
  detach = null;
  cleanup();
  window.open = realOpen;
  writeWebLinkOpenPreference(null);
  useWebLinkChoiceStore.setState({ asking: null });
  delete (window as unknown as { raftDesktop?: unknown }).raftDesktop;
});

describe("a link out of a Raft App's tab", () => {
  it("opens as How web links open says for another site: a tab of its own beside the conversation, after the App's", async () => {
    writeWebLinkOpenPreference("beside");
    const { intents, ask } = await shell();
    ask(OTHER);
    ask("https://other.example.com/behind", { background: true });
    expect(intents).toEqual([
      { type: "open-tab", owner: conversation, url: OTHER, background: false, afterTabId: "m1" },
      { type: "open-tab", owner: conversation, url: "https://other.example.com/behind", background: true, afterTabId: "m1" },
    ]);
    expect(opened).toEqual([]);
  });

  it("not chosen yet: asks first and opens nothing; answered In Raft, a tab of its own after the App's, and remembered (before: a tab, never asked)", async () => {
    const { intents, ask } = await shell();
    ask(OTHER);
    expect(useWebLinkChoiceStore.getState().asking?.href).toBe(OTHER);
    expect(intents).toEqual([]);
    expect(opened).toEqual([]);
    answerWebLinkChoice("beside");
    expect(readWebLinkOpenPreference()).toBe("beside");
    expect(intents).toEqual([{ type: "open-tab", owner: conversation, url: OTHER, background: false, afterTabId: "m1" }]);
    expect(opened).toEqual([]);
  });

  it("not chosen yet, behind: answered In Raft, a tab behind; answered Use my browser or dismissed, the system browser", async () => {
    const { intents, ask } = await shell();
    ask(OTHER, { background: true });
    answerWebLinkChoice("beside");
    expect(intents).toEqual([{ type: "open-tab", owner: conversation, url: OTHER, background: true, afterTabId: "m1" }]);
    writeWebLinkOpenPreference(null);
    ask("https://other.example.com/two");
    answerWebLinkChoice(null);
    ask("https://other.example.com/three");
    answerWebLinkChoice("browser");
    expect(opened).toEqual(["https://other.example.com/two", "https://other.example.com/three"]);
    expect(intents).toHaveLength(1);
  });

  it("in the system browser where How web links open says so, and nothing changes in the App's tab", async () => {
    writeWebLinkOpenPreference("browser");
    const { intents, ask } = await shell();
    ask(OTHER);
    ask("https://other.example.com/behind", { background: true });
    expect(opened).toEqual([OTHER, "https://other.example.com/behind"]);
    expect(intents).toEqual([]);
  });

  it("an installed App's link opens as that App's tab, whatever How web links open says", async () => {
    writeWebLinkOpenPreference("browser");
    const { intents, ask } = await shell();
    ask("https://notes.example.com/n/1");
    // The page asked for it (byPage): a tab already on that address loads it again (#proj-workspace:#518).
    expect(intents).toEqual([{ type: "open", owner: conversation, url: "https://notes.example.com/n/1", app: { origin: "https://notes.example.com" }, byPage: true }]);
    expect(opened).toEqual([]);
  });

  it("with no room for another tab: the system browser, never the App's own tab", async () => {
    writeWebLinkOpenPreference("beside");
    const { intents, ask } = await shell(BROWSER_MAX_TABS);
    ask(OTHER);
    expect(opened).toEqual([OTHER]);
    expect(intents.filter((intent) => intent.type === "navigate")).toEqual([]);
    // An ordinary page's new tab at the cap is as before: the tab that asked takes it.
    ask("https://example.com/next", { outsideApp: false });
    expect(intents).toEqual([{ type: "navigate", owner: conversation, tabId: "m1", url: "https://example.com/next" }]);
  });

  it("an ordinary page's new tab is as before: a tab, whatever How web links open says", async () => {
    writeWebLinkOpenPreference("browser");
    const { intents, ask } = await shell();
    ask(OTHER, { outsideApp: false });
    expect(intents).toEqual([{ type: "open-tab", owner: conversation, url: OTHER, background: false, afterTabId: "m1" }]);
    expect(opened).toEqual([]);
  });
});

// cs98 (#proj-workspace:#518, Scout's repro): an App's page opened its sign-in page (another installed App's address)
// twice; the second time the tab already on it came to the front with its old page. An open a tab's page asked for
// says so (`byPage`), and the shell loads the address again in that tab; an open from Raft's own UI does not.
describe("cs98: an open a page asked for, of an address a tab already shows", () => {
  const SIGNIN = "https://dev.hachi.im/signin/raft";

  it("a page's window.open of an installed App's address, twice: both opens say the page asked (byPage), so the shell loads it again", async () => {
    useInstalledAppsStore.setState({ origins: ["https://app.example.com", "https://dev.hachi.im"] });
    writeWebLinkOpenPreference("beside");
    const { intents, ask } = await shell();
    ask(SIGNIN);
    ask(SIGNIN);
    const signIn = { type: "open", owner: conversation, url: SIGNIN, app: { origin: "https://dev.hachi.im" }, byPage: true };
    expect(intents).toEqual([signIn, signIn]);
    // One load, the shell's: no navigate sent beside the open.
    expect(intents.some((intent) => intent.type === "navigate")).toBe(false);
  });

  it("an open from Raft's own UI (a link in a message to the same address) does not say byPage: the tab only comes to the front", async () => {
    useInstalledAppsStore.setState({ origins: ["https://app.example.com", "https://dev.hachi.im"] });
    const { intents } = await shell();
    expect(openWebPreviewBeside(SIGNIN, null, null, [], true, { app: { origin: "https://dev.hachi.im" }, conversationId: conversation })).toBe(true);
    expect(intents).toEqual([{ type: "open", owner: conversation, url: SIGNIN, app: { origin: "https://dev.hachi.im" } }]);
  });
});

describe("the address row", () => {
  const tabOn = (url: string): BrowserTab => ({ id: "t1", url, askedUrl: null, navigation: 1, title: "", canGoBack: false, canGoForward: false, loading: false, blocked: null, blockedDismissedAt: 0 } as BrowserTab);
  const bar = (url: string) => render(<TestIntlProvider><BrowserAddressBar bridge={{} as DesktopWebPreviewTabsBridge} conversationId={conversation} tab={tabOn(url)} /></TestIntlProvider>);

  it("shows another site's domain only, the whole address as its tooltip, and Open in browser", () => {
    bar("https://docs.example.org/guide/start?x=1#top");
    expect(screen.getByTestId("web-preview-host").textContent).toBe("docs.example.org");
    expect(screen.getByTestId("web-preview-address").textContent).toBe("docs.example.org");
    expect(screen.getByTestId("web-preview-address").getAttribute("title")).toBe("https://docs.example.org/guide/start?x=1#top");
    expect(screen.queryByTestId("web-preview-open-tab")).not.toBeNull();
  });

  it("on an installed App's page: its domain only too, and no Open in browser (the system browser isn't signed in)", () => {
    bar("https://app.example.com/home?tab=2");
    expect(screen.queryByTestId("web-preview-open-tab")).toBeNull();
    expect(screen.getByTestId("web-preview-address").textContent).toBe("app.example.com");
    expect(screen.getByTestId("web-preview-address").getAttribute("title")).toBe("https://app.example.com/home?tab=2");
  });

  it("a subdomain of an installed App's host is another site: domain only, Open in browser", () => {
    bar("https://sub.app.example.com/home");
    expect(screen.queryByTestId("web-preview-open-tab")).not.toBeNull();
    expect(screen.getByTestId("web-preview-address").textContent).toBe("sub.app.example.com");
  });
});
