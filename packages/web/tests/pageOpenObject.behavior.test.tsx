// Every place that opens a page (an App or a web page) opens it through openObject (#proj-workspace:#477), and the
// page opener registered for `kind: "page"` (features/webPreview/pageOpener.ts, its link rules in pageLinkOpener.ts) is what opens it today: a content
// link (WebLinkRouter) and its native menu's Open in Raft, an App's homepage on the App pages and on an agent's App
// row, an App's place on the rail, a refusal's buttons in the built-in browser. The callers decide nothing; with
// `workspace_tabs_v0` off what happens is today's (appLinkInRaft, railAppPage, webLinkModalDismiss cover that, and
// the outcomes below: the first-time question, a rail App page's requests).
import { act, cleanup, render, renderHook, screen, within } from "@testing-library/react";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import type { MockInstance } from "vitest";
import type { MouseEvent as ReactMouseEvent } from "react";
import type { ReactNode } from "react";
import { MemoryRouter } from "react-router-dom";
import { asChannelId } from "@botiverse/raft-shared";
import { railBrowserOwner } from "@botiverse/raft-shared";
import type { DesktopWebPreviewBridge, DesktopWebPreviewTabIntent, DesktopWebPreviewTabList, DesktopWebPreviewTabRequest, DesktopWebPreviewTabsBridge } from "@botiverse/raft-shared";

import { AgentViewServiceLink } from "../src/components/agent/AgentViewServiceLink";
import { MessageCardBody } from "../src/components/message/MessageCardBody";
import { useOpenRailApp } from "../src/components/layout/railPlaceActions";
import { ConnectedAppUrlLink } from "../src/features/apps/connected-apps/ConnectedAppUrlLink";
import { BrowserBlockedNotice } from "../src/features/webPreview/BrowserBlockedNotice";
import type { BrowserTab } from "../src/features/webPreview/browserTabsStore";
import { mirrorBrowserTabsList, useBrowserTabsStore } from "../src/features/webPreview/browserTabsStore";
import { attachBrowserViews } from "../src/features/webPreview/browserViews";
import { useBrowserRecentStore } from "../src/features/webPreview/browserRecentStore";
import { installObjectWindowLinkRouting } from "../src/features/objectWindows/objectWindowLinkRouting";
import { resetInstalledApps, useInstalledAppsStore } from "../src/features/webPreview/installedApps";
import { decideWebLinkOpen, openPageFromLink, useWebLinkChoiceStore } from "../src/features/webPreview/pageLinkOpener";
import { openPageLegacy, registerPageLinkOpener, registerRailPageOpener } from "../src/features/webPreview/pageOpener";
import { setRailAppPageOpener } from "../src/features/webPreview/railAppTabs";
import { WebLinkRouter } from "../src/features/webPreview/WebLinkRouter";
import { offerWebLinkMenu } from "../src/features/webPreview/webLinkOpen";
import { appTabLinkProps, PAGE_LINK_MENU, webLinkProps } from "../src/features/webPreview/webLinkRouting";
import { useWebPreviewStore, WEB_PREVIEW_HOST_ATTRIBUTE } from "../src/features/webPreview/webPreviewStore";
import { useServerStore } from "../src/store/serverStore";
import { readWebLinkOpenPreference, writeWebLinkOpenPreference } from "../src/store/webLinkOpenPreference";
import { openObject, registerLegacyOpener, registerPageOpenDecision } from "../src/workspace/openObject";
import type { OpenOptions, PageObjectRef } from "../src/workspace/openObject";
import { asTabId } from "../src/workspace/tabId";
import { TestIntlProvider } from "./helpers/intl";

type Call = { ref: PageObjectRef; opts: OpenOptions };

const calls: Call[] = [];
const cleanups: Array<() => void> = [];

/** Records every page openObject gets, in place of the page opener (a later registration replaces it), and takes none. */
function recordPages() {
  registerLegacyOpener("page", (ref, opts) => {
    calls.push({ ref, opts });
    return false;
  });
  cleanups.push(() => registerLegacyOpener("page", openPageLegacy));
}

/** A content link (`webLinkProps`) in a conversation on screen (`c-1`). */
function contentLink(href: string): HTMLAnchorElement {
  const host = document.createElement("div");
  host.setAttribute(WEB_PREVIEW_HOST_ATTRIBUTE, "c-1");
  const link = document.createElement("a");
  link.href = href;
  link.target = "_blank";
  for (const name of Object.keys(webLinkProps)) link.setAttribute(name, "");
  host.append(link);
  document.body.append(host);
  return link;
}

function withIntl(children: ReactNode) {
  return <MemoryRouter><TestIntlProvider>{children}</TestIntlProvider></MemoryRouter>;
}

function click(element: Element, init: MouseEventInit = {}, type = "click"): MouseEvent {
  const event = new MouseEvent(type, { bubbles: true, cancelable: true, button: 0, ...init });
  act(() => {
    element.dispatchEvent(event);
  });
  return event;
}

let open: MockInstance<typeof window.open>;

beforeEach(() => {
  calls.length = 0;
  open = vi.spyOn(window, "open").mockReturnValue(null);
});

afterEach(() => {
  cleanup();
  while (cleanups.length > 0) cleanups.pop()?.();
  open.mockRestore();
  document.body.replaceChildren();
  delete (window as unknown as { raftDesktop?: unknown }).raftDesktop;
  useServerStore.setState(useServerStore.getInitialState(), true);
  writeWebLinkOpenPreference(null);
  act(() => useWebPreviewStore.getState().close());
  vi.restoreAllMocks();
});

test("a content link, plainly clicked, Cmd-clicked or middle-clicked, goes to openObject from the conversation, the click and the link with it", () => {
  recordPages();
  // Every page open is decided first (pageLinkOpener decideWebLinkOpen); here it lets each through, to be recorded.
  registerPageOpenDecision((_ref, opts) => opts);
  cleanups.push(() => registerPageOpenDecision(decideWebLinkOpen));
  render(<WebLinkRouter />);
  const link = document.createElement("a");
  link.href = "https://example.com/a";
  link.target = "_blank";
  for (const name of Object.keys(webLinkProps)) link.setAttribute(name, "");
  document.body.append(link);
  const plain = click(link);
  const cmd = click(link, { metaKey: true });
  const middle = click(link, { button: 1 }, "auxclick");
  expect(calls.map((call) => call.ref)).toEqual([
    { kind: "page", url: "https://example.com/a" },
    { kind: "page", url: "https://example.com/a" },
    { kind: "page", url: "https://example.com/a" },
  ]);
  expect(calls.map((call) => call.opts.from)).toEqual(["conversation", "conversation", "conversation"]);
  expect(calls.every((call) => call.opts.triggerEl === link)).toBe(true);
  expect(calls[0]!.opts.trigger === plain && calls[1]!.opts.trigger === cmd && calls[2]!.opts.trigger === middle).toBe(true);
  // The opener took none of them: each is the link's own.
  expect([plain, cmd, middle].some((event) => event.defaultPrevented)).toBe(false);
});

test("a link that isn't a content link is not the router's to open", () => {
  recordPages();
  render(<WebLinkRouter />);
  const link = document.createElement("a");
  link.href = "https://example.com/plain";
  link.target = "_blank";
  document.body.append(link);
  click(link);
  expect(calls).toEqual([]);
});

test("the native link menu's Open in Raft goes to openObject with the link it was offered for, with or without a conversation on screen (#proj-workspace:#506)", () => {
  recordPages();
  let pick: ((url: string) => void) | null = null;
  const bridge = {
    offerLinkMenu: vi.fn(),
    onOpenLinkBeside: (handler: (url: string) => void) => {
      pick = handler;
      return () => {};
    },
  } as unknown as DesktopWebPreviewBridge;
  // No conversation on screen (Activity, search): still offered; where it lays out is the layout's.
  const link = document.createElement("a");
  link.href = "https://example.com/menu";
  document.body.append(link);
  offerWebLinkMenu(bridge, link.href, link, ["app.raft.build"]);
  expect(pick).not.toBeNull();
  act(() => pick!("https://example.com/menu"));
  expect(calls.map((call) => [call.ref, call.opts.from, call.opts.analyticsSource])).toEqual([
    [{ kind: "page", url: "https://example.com/menu" }, "conversation", PAGE_LINK_MENU],
  ]);
  expect(calls[0]!.opts.triggerEl === link).toBe(true);
});

test("an App's homepage on the App pages and on an agent's App row is a content link that goes to openObject from a panel, with the click (#proj-workspace:#506)", () => {
  recordPages();
  // Decided first (pageLinkOpener decideWebLinkOpen, which reads the link's marker); here it lets each through, to be recorded.
  registerPageOpenDecision((_ref, opts) => opts);
  cleanups.push(() => registerPageOpenDecision(decideWebLinkOpen));
  render(withIntl(
    <>
      <ConnectedAppUrlLink url="https://deck.example.test/home" label="deck.example.test" />
      <AgentViewServiceLink href="https://notes.example.test/" label="Notes" />
    </>,
  ));
  const appLink = document.querySelector<HTMLAnchorElement>('a[href="https://deck.example.test/home"]')!;
  const serviceLink = document.querySelector<HTMLAnchorElement>('a[href="https://notes.example.test/"]')!;
  expect(appLink.hasAttribute("data-web-link") && serviceLink.hasAttribute("data-web-link"), "both are web links, decided by the one decision").toBe(true);
  click(appLink);
  click(serviceLink, { metaKey: true });
  expect(calls.map((call) => [call.ref, call.opts.from])).toEqual([
    [{ kind: "page", url: "https://deck.example.test/home" }, "panel"],
    [{ kind: "page", url: "https://notes.example.test/" }, "panel"],
  ]);
  expect(calls.every((call) => call.opts.trigger !== undefined)).toBe(true);
});

test("a refusal's buttons in the built-in browser go to openObject from the page, its tab the opener, to the system browser", () => {
  recordPages();
  const tab = { id: "t7", url: "https://site.example/page", askedUrl: null } as BrowserTab;
  const { rerender } = render(withIntl(
    <BrowserBlockedNotice conversationId="c-1" tab={tab} blocked={{ url: "https://pop.example/up", reason: "popup", at: 1 }} />,
  ));
  act(() => screen.getByTestId("web-preview-blocked-action").click());
  rerender(withIntl(
    <BrowserBlockedNotice conversationId="c-1" tab={tab} blocked={{ url: "https://files.example/a.zip", reason: "download", at: 2 }} />,
  ));
  act(() => screen.getByTestId("web-preview-blocked-action").click());
  expect(calls.map((call) => [call.ref, call.opts])).toEqual([
    [{ kind: "page", url: "https://site.example/page" }, { from: "page", openerTab: asTabId("t7"), pageAction: "openInBrowser" }],
    [{ kind: "page", url: "https://files.example/a.zip" }, { from: "page", openerTab: asTabId("t7"), pageAction: "openInBrowser" }],
  ]);
});

test("an App's place on the rail goes to openObject from the rail, the App known by its clientId", () => {
  recordPages();
  const { result } = renderHook(() => useOpenRailApp(), { wrapper: ({ children }) => <MemoryRouter>{children}</MemoryRouter> });
  const event = { button: 0, metaKey: false, ctrlKey: false, shiftKey: false, altKey: false, preventDefault: vi.fn() } as unknown as ReactMouseEvent<HTMLElement>;
  act(() => result.current(event, { clientId: "deck", name: "Deck", iconUrl: null, homepageUrl: "https://deck.example.test/home" }));
  expect(calls.map((call) => [call.ref, call.opts.from])).toEqual([
    [{ kind: "page", url: "https://deck.example.test/home", app: { clientId: "deck" } }, "rail"],
  ]);
  expect(calls[0]!.opts.trigger === event).toBe(true);
});

test("the page opener: a page's Open in browser opens the system browser", () => {
  expect(openPageLegacy({ kind: "page", url: "https://site.example/x" }, { from: "page", openerTab: asTabId("t1"), pageAction: "openInBrowser" })).toBe(true);
  expect(open).toHaveBeenCalledWith("https://site.example/x", "_blank", "noopener,noreferrer");
});

test("the page opener: the rail's opener answers for an App's place; with none registered it says so and opens nothing", () => {
  const error = vi.spyOn(console, "error").mockImplementation(() => {});
  const rail = vi.fn(() => true);
  const unregister = registerRailPageOpener(rail);
  const ref: PageObjectRef = { kind: "page", url: "https://deck.example.test/home", app: { clientId: "deck" } };
  expect(openPageLegacy(ref, { from: "rail" })).toBe(true);
  expect(rail).toHaveBeenCalledTimes(1);
  unregister();
  expect(openPageLegacy(ref, { from: "rail" })).toBe(false);
  expect(error).toHaveBeenCalledTimes(1);
});

test("the page opener: pageLinkOpener registers the link rules when it loads; without them it says so", () => {
  const error = vi.spyOn(console, "error").mockImplementation(() => {});
  const link = contentLink("https://example.com/b");
  // In a browser a content link is the link's own: the link rules answered (no "not registered").
  expect(openPageLegacy({ kind: "page", url: link.href }, { from: "conversation", trigger: new MouseEvent("click", { button: 0 }), triggerEl: link })).toBe(false);
  expect(error).not.toHaveBeenCalled();
  const unregister = registerPageLinkOpener(() => true);
  unregister();
  cleanups.push(() => registerPageLinkOpener(openPageFromLink));
  expect(openPageLegacy({ kind: "page", url: link.href }, { from: "conversation", triggerEl: link })).toBe(false);
  expect(error).toHaveBeenCalledTimes(1);
});

test("the page opener: the New Tab page's App opens in place in its tab, as the App's", () => {
  const navigate = vi.fn();
  const original = useBrowserTabsStore.getState().navigate;
  useBrowserTabsStore.setState({ navigate } as never);
  cleanups.push(() => useBrowserTabsStore.setState({ navigate: original } as never));
  const opened = openPageLegacy(
    { kind: "page", url: "https://deck.example.test/home", app: { clientId: "deck" } },
    { from: "newTab", conversationId: asChannelId("c-1"), openerTab: asTabId("t3") },
  );
  expect(opened).toBe(true);
  expect(navigate).toHaveBeenCalledWith("c-1", "t3", "https://deck.example.test/home", { app: { origin: "https://deck.example.test" } });
});

test("the page opener: a modified click on a link that isn't a content link is the link's own", () => {
  const other = document.createElement("a");
  other.href = "https://example.com/c";
  document.body.append(other);
  expect(openPageLegacy({ kind: "page", url: other.href }, { from: "panel", trigger: new MouseEvent("click", { button: 0, metaKey: true }), triggerEl: other })).toBe(false);
});

test("in Raft Desktop, a content link before How web links open was chosen asks first: Beside is remembered and opens it beside; dismissed, the system browser", () => {
  (window as unknown as { raftDesktop?: unknown }).raftDesktop = { isDesktop: true, webPreview: {} };
  writeWebLinkOpenPreference(null);
  render(withIntl(<WebLinkRouter />));
  const link = contentLink("https://example.com/ask");
  expect(click(link).defaultPrevented).toBe(true);
  act(() => screen.getByTestId("web-link-choice-beside").click());
  expect(readWebLinkOpenPreference()).toBe("beside");
  expect(useWebPreviewStore.getState().page).toEqual({ url: "https://example.com/ask", conversationId: "c-1" });
  expect(screen.queryByTestId("web-link-choice-dialog")).toBeNull();
  expect(open).not.toHaveBeenCalled();
  // Not chosen again: the question again, this time closed (×): the system browser, and nothing remembered.
  writeWebLinkOpenPreference(null);
  act(() => useWebPreviewStore.getState().close());
  expect(click(link).defaultPrevented).toBe(true);
  const dialog = screen.getByTestId("web-link-choice-dialog");
  const close = within(dialog).getAllByRole("button").find((button) => !button.hasAttribute("data-testid"))!;
  act(() => close.click());
  expect(open).toHaveBeenCalledWith("https://example.com/ask", "_blank", "noopener,noreferrer");
  expect(readWebLinkOpenPreference()).toBeNull();
  expect(useWebPreviewStore.getState().page).toBeNull();
});

test("a rail App page's requests (attachBrowserViews with a rail-owned browser): a link out of the App opens another App's page or the system browser; a window without the tab that asked, the system browser", async () => {
  const SERVER = "11111111-1111-4111-8111-111111111111";
  const RAIL = railBrowserOwner(SERVER, "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa");
  const list: DesktopWebPreviewTabList = { browsers: [{ owner: RAIL, activeId: "r1", tabs: [{ id: "r1", url: "https://deck.example.test/home", title: "", loading: false }] }] };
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
  useInstalledAppsStore.setState({ serverId: SERVER, origins: ["https://deck.example.test", "https://notes.example.test"], icons: {} });
  const appPages: string[] = [];
  cleanups.push(setRailAppPageOpener((url) => {
    appPages.push(url);
    return true;
  }));
  mirrorBrowserTabsList(tabs.list, "user-1");
  await act(async () => {
    await new Promise<void>((resolve) => setTimeout(resolve, 0));
  });
  const detach = attachBrowserViews(tabs, RAIL);
  cleanups.push(() => {
    detach();
    mirrorBrowserTabsList(null, null);
    useBrowserTabsStore.setState({ browsers: {}, addressFocus: {} });
    resetInstalledApps();
  });
  const ask = (request: Partial<DesktopWebPreviewTabRequest>) => act(() => handler!({ type: "open-tab", background: false, ...request } as DesktopWebPreviewTabRequest));
  // A link out of the App to another site: the system browser (no conversation for a tab beside it).
  ask({ url: "https://elsewhere.example/a", openerTabId: "r1", outsideApp: true });
  // A link out of the App to another installed App: that App's page in the main area.
  ask({ url: "https://notes.example.test/n/1", openerTabId: "r1", outsideApp: true });
  // A window of the App's own page, from a request that doesn't say which tab asked: the system browser.
  ask({ url: "https://deck.example.test/other" });
  // The same with the tab that asked: the App's page goes there.
  ask({ url: "https://deck.example.test/next", openerTabId: "r1" });
  expect(open.mock.calls).toEqual([
    ["https://elsewhere.example/a", "_blank", "noopener,noreferrer"],
    ["https://deck.example.test/other", "_blank", "noopener,noreferrer"],
  ]);
  expect(appPages).toEqual(["https://notes.example.test/n/1"]);
  expect(intents.filter((intent) => intent.type === "navigate")).toEqual([{ type: "navigate", owner: RAIL, tabId: "r1", url: "https://deck.example.test/next" }]);
});

test("the page opener: the New Tab page's recent page opens as its App only while that App is still installed here, by the one classification (#proj-workspace:#506)", () => {
  const navigate = vi.fn();
  const original = useBrowserTabsStore.getState().navigate;
  useBrowserTabsStore.setState({ navigate } as never);
  useBrowserRecentStore.setState({ serverId: "s-1", pages: [
    { url: "https://deck.example.test/board", title: "Board", appOrigin: "https://deck.example.test" },
    { url: "https://gone.example.test/x", title: "Gone", appOrigin: "https://gone.example.test" },
    { url: "https://deck.example.test/plain", title: "Plain" },
  ] } as never);
  useInstalledAppsStore.setState({ serverId: "s-1", origins: ["https://deck.example.test"], icons: {} });
  cleanups.push(() => {
    useBrowserTabsStore.setState({ navigate: original } as never);
    useBrowserRecentStore.setState({ serverId: null, pages: [] });
    resetInstalledApps();
  });
  const at = { from: "newTab" as const, conversationId: asChannelId("c-1"), openerTab: asTabId("t3") };
  for (const url of ["https://deck.example.test/board", "https://gone.example.test/x", "https://deck.example.test/plain"]) openPageLegacy({ kind: "page", url }, at);
  expect(navigate.mock.calls).toEqual([
    ["c-1", "t3", "https://deck.example.test/board", { app: { origin: "https://deck.example.test" } }],
    // Its App is no longer installed: a web page now.
    ["c-1", "t3", "https://gone.example.test/x", undefined],
    // Never an App's when it wasn't one as it was opened.
    ["c-1", "t3", "https://deck.example.test/plain", undefined],
  ]);
});

/** A content link in an object window: a document of its own, which the main window's WebLinkRouter never hears. */
function objectWindowLink(href: string, { app = false } = {}): { link: HTMLAnchorElement; doc: Document } {
  const frame = document.createElement("iframe");
  document.body.append(frame);
  const doc = frame.contentDocument!;
  const link = doc.createElement("a");
  link.href = href;
  link.target = "_blank";
  for (const name of Object.keys({ ...webLinkProps, ...(app ? appTabLinkProps : null) })) link.setAttribute(name, "");
  doc.body.append(link);
  return { link, doc };
}

test("in an object window, a web link goes to the system browser whatever the setting and the click: never asked, nothing recorded (#proj-workspace:#506, E38)", () => {
  (window as unknown as { raftDesktop?: unknown }).raftDesktop = { isDesktop: true, webPreview: { tabs: { list: {} } } };
  useInstalledAppsStore.setState({ serverId: "s-1", origins: ["https://deck.example.test"], icons: {} });
  cleanups.push(resetInstalledApps);
  const site = objectWindowLink("https://example.com/in-window");
  const app = objectWindowLink("https://deck.example.test/board", { app: true });
  const view = site.doc.defaultView!;
  const clicks: Array<[string, MouseEventInit]> = [["click", {}], ["auxclick", { button: 1 }], ["click", { shiftKey: true }], ["click", { metaKey: true }]];
  for (const preference of [null, "beside", "browser"] as const) {
    writeWebLinkOpenPreference(preference);
    for (const { link } of [site, app]) {
      for (const [type, init] of clicks) {
        open.mockClear();
        const event = new view.MouseEvent(type, { bubbles: true, cancelable: true, button: 0, ...init });
        expect(openObject({ kind: "page", url: link.href }, { from: "conversation", trigger: event, triggerEl: link }), `${String(preference)} ${link.href} ${type}`).toBe(true);
        expect(event.defaultPrevented).toBe(true);
        expect(open.mock.calls).toEqual([[link.href, "_blank", "noopener,noreferrer"]]);
      }
      // The link menu's Open in Raft, should it be offered there: the same.
      open.mockClear();
      expect(openObject({ kind: "page", url: link.href }, { from: "conversation", triggerEl: link, analyticsSource: PAGE_LINK_MENU })).toBe(true);
      expect(open.mock.calls).toEqual([[link.href, "_blank", "noopener,noreferrer"]]);
    }
    expect(useWebLinkChoiceStore.getState().asking, "never asked").toBeNull();
    expect(readWebLinkOpenPreference(), "nothing recorded").toBe(preference);
  }
  expect(useWebPreviewStore.getState().page, "nothing beside a conversation").toBeNull();
});

test("in an object window, a card's button and a message's link (the window's own routing) and an App page's link (its own click) reach the same decision once: the system browser, never asked (E38)", () => {
  (window as unknown as { raftDesktop?: unknown }).raftDesktop = { isDesktop: true, webPreview: {} };
  writeWebLinkOpenPreference(null);
  const frame = document.createElement("iframe");
  document.body.append(frame);
  const doc = frame.contentDocument!;
  const view = doc.defaultView!;
  // The window's own routing, as ObjectWindowNavigation installs it, before anything is clicked.
  cleanups.push(installObjectWindowLinkRouting(doc, {
    navigate: () => false,
    raiseMain: () => {},
    appHref: () => "app://raft/s/hq",
    openWebLink: (anchor, event) => {
      openObject({ kind: "page", url: anchor.href }, { from: "conversation", trigger: event, triggerEl: anchor });
    },
  }));
  const container = doc.body.appendChild(doc.createElement("div"));
  const button = { type: "Button" as const, props: { label: "Guide", action: { kind: "navigate" as const, url: "https://guide.example.test/start" } } };
  render(withIntl(
    <>
      <MessageCardBody read={{ card: { version: 1 as const, root: "guide", elements: { guide: button } }, revision: 1, updatedAt: null, acting: null }} />
      <ConnectedAppUrlLink url="https://privacy.example.test/policy" label="privacy.example.test" />
      <a href="https://example.com/message" target="_blank" rel="noopener noreferrer" {...webLinkProps}>message</a>
    </>,
  ), { container });
  for (const href of ["https://guide.example.test/start", "https://privacy.example.test/policy", "https://example.com/message"]) {
    open.mockClear();
    const event = new view.MouseEvent("click", { bubbles: true, cancelable: true, button: 0 });
    act(() => {
      doc.querySelector(`a[href="${href}"]`)!.dispatchEvent(event);
    });
    expect(event.defaultPrevented, href).toBe(true);
    expect(open.mock.calls, `${href}: once, to the system browser`).toEqual([[href, "_blank", "noopener,noreferrer"]]);
  }
  expect(useWebLinkChoiceStore.getState().asking).toBeNull();
  expect(readWebLinkOpenPreference()).toBeNull();
});
