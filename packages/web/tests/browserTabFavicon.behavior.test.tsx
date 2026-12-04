// A built-in browser tab's favicon (#proj-workspace:#420): Raft Desktop reports the page's own icon as a PNG data URL
// on the tab's state (`favicon`), and the tab shows it, in the row, on a pinned tab and in More tabs; a report without
// one (an older shell, a page with none) keeps the globe; anything but a PNG data URL is never shown; an installed
// App's registered icon comes first. Needs a DOM: run with RAFT_WEB_TEST_DOM=1.
import "./helpers/domSetup";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { act } from "react";
import { afterEach, beforeEach, expect, it } from "vitest";
import type { DesktopWebPreviewTabList, DesktopWebPreviewTabsBridge, DesktopWebPreviewTabState } from "@botiverse/raft-shared";

import { TestIntlProvider } from "./helpers/intl";
import { BrowserTabStrip } from "../src/features/webPreview/BrowserTabStrip";
import { browserTabFavicon } from "../src/features/webPreview/browserTabIcons";
import { browserOf, mirrorBrowserTabsList, useBrowserTabsStore } from "../src/features/webPreview/browserTabsStore";
import { resetInstalledApps, useInstalledAppsStore } from "../src/features/webPreview/installedApps";

const PNG = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==";
const OTHER_PNG = "data:image/png;base64,iVBORw0KGgo=";
const VAULT = "https://vault.example.test";
const VAULT_ICON = "/api/integration-logos/vault/abc.webp";

const listed = (id: string, url: string) => ({ id, url, title: `Page ${id}`, loading: false });
let list: DesktopWebPreviewTabList;
let changed: ((list: DesktopWebPreviewTabList) => void) | null = null;

function shell(): DesktopWebPreviewTabsBridge {
  return {
    open: () => {}, activate: () => {}, close: () => {}, closeAll: () => {}, back: () => {}, forward: () => {}, reload: () => {}, setBounds: () => {}, setVisible: async () => null,
    onState: () => () => {},
    list: { get: async () => list, dispatch: async () => list, present: () => {}, onChange: (fn) => { changed = fn; return () => { changed = null; }; }, pins: true },
  };
}

function Strip({ bridge, shown }: { bridge: DesktopWebPreviewTabsBridge; shown?: number }) {
  const browser = useBrowserTabsStore((s) => browserOf(s, "c1"));
  if (!browser) return null;
  return <BrowserTabStrip bridge={bridge} conversationId="c1" tabs={browser.tabs} activeId={browser.activeId} tabsShown={shown ?? browser.tabs.length} measureFront={() => {}} />;
}

async function strip(shown?: number) {
  const bridge = shell();
  mirrorBrowserTabsList(bridge.list!, "user-1");
  render(<TestIntlProvider><Strip bridge={bridge} shown={shown} /></TestIntlProvider>);
  await screen.findAllByTestId("web-preview-tab-slot");
}

/** What the shell reports for the tab's page. */
function report(tabId: string, url: string, extra: Partial<DesktopWebPreviewTabState> = {}) {
  const state: DesktopWebPreviewTabState = { tabId, url, title: `Page ${tabId}`, canGoBack: false, canGoForward: false, loading: false, blocked: null, ...extra };
  act(() => useBrowserTabsStore.getState().applyState("c1", state));
}

/** What the tab's icon shows: an image once it has loaded (its fallback gone), else what its fallback shows. */
function iconOf(slot: Element): string {
  const box = slot.querySelector('[data-testid="web-preview-tab-icon-image"]');
  if (!box) return slot.querySelector("svg.lucide-laptop") ? "laptop" : slot.querySelector("svg.lucide-globe") ? "globe" : "none";
  const image = box.querySelector<HTMLImageElement>(":scope > img");
  const fallback = box.querySelector(":scope > span");
  if (image && !image.hidden && !fallback) return `${box.getAttribute("data-icon")} ${image.getAttribute("src")}`;
  return fallback ? iconOf(fallback) : "none";
}

/** The images of `kind` in `element` finish loading, or fail (jsdom never loads an image). */
function settle(element: Element, kind: "app" | "favicon", outcome: "load" | "error" = "load") {
  for (const image of element.querySelectorAll(`[data-icon="${kind}"] > img`)) act(() => { fireEvent[outcome](image); });
}
const slot = (tabId: string) => document.querySelector<HTMLElement>(`[data-tab-id="${tabId}"]`)!;

beforeEach(() => {
  mirrorBrowserTabsList(null, null);
  useBrowserTabsStore.setState({ browsers: {}, pinnedOnly: null, addressFocus: {} });
  list = {
    browsers: [{ owner: "c1", activeId: "site", tabs: [listed("site", "https://video.example/watch"), listed("bare", "https://plain.example/"), listed("app", `${VAULT}/notes`), listed("local", "http://localhost:5173/")] }],
    pinned: { tabs: [listed("p1", "https://video.example/")], activeId: "p1", open: true },
  };
});
afterEach(() => {
  cleanup();
  resetInstalledApps();
});

it("only a PNG data URL is a favicon: never an address, another type, or an over-long one", () => {
  expect(browserTabFavicon(PNG)).toBe(PNG);
  expect(browserTabFavicon("https://video.example/favicon.ico")).toBeNull();
  expect(browserTabFavicon("data:image/svg+xml;base64,PHN2Zz4=")).toBeNull();
  expect(browserTabFavicon('data:image/png;base64,AAAA"><script>')).toBeNull();
  expect(browserTabFavicon(`data:image/png;base64,${"A".repeat(70_000)}`)).toBeNull();
  expect(browserTabFavicon(null)).toBeNull();
  expect(browserTabFavicon(7)).toBeNull();
});

it("a tab whose shell reports a favicon shows it, a pinned tab too; a report without one, or a shell before favicons, keeps the globe", async () => {
  await strip();
  expect(iconOf(slot("site"))).toBe("globe");
  report("site", "https://video.example/watch", { favicon: PNG });
  report("p1", "https://video.example/", { favicon: PNG });
  // No favicon field (an older shell), null (none), and a refused value.
  report("bare", "https://plain.example/");
  report("local", "http://localhost:5173/", { favicon: "http://localhost:5173/favicon.ico" });
  expect(iconOf(slot("site"))).toBe("globe"); // until it has loaded
  settle(document.body, "favicon");
  expect(iconOf(slot("site"))).toBe(`favicon ${PNG}`);
  expect(iconOf(slot("p1"))).toBe(`favicon ${PNG}`);
  expect(iconOf(slot("bare"))).toBe("globe");
  expect(iconOf(slot("local"))).toBe("laptop");
  // The page has none any more: the globe again.
  report("site", "https://video.example/watch", { favicon: null });
  expect(iconOf(slot("site"))).toBe("globe");
  // A favicon that does not load: the globe.
  report("site", "https://video.example/watch", { favicon: OTHER_PNG });
  settle(slot("site"), "favicon", "error");
  expect(iconOf(slot("site"))).toBe("globe");
});

it("the tab moves to another site: its icon goes with the list's new address, until the shell reports the new page's", async () => {
  await strip();
  report("site", "https://video.example/watch", { favicon: PNG });
  settle(slot("site"), "favicon");
  // Another page of the same site keeps it.
  list = { ...list, browsers: [{ ...list.browsers[0]!, tabs: [listed("site", "https://video.example/watch?v=2"), ...list.browsers[0]!.tabs.slice(1)] }] };
  act(() => changed!(list));
  expect(iconOf(slot("site"))).toBe(`favicon ${PNG}`);
  list = { ...list, browsers: [{ ...list.browsers[0]!, tabs: [listed("site", "https://elsewhere.example/"), ...list.browsers[0]!.tabs.slice(1)] }] };
  act(() => changed!(list));
  expect(iconOf(slot("site"))).toBe("globe");
});

it("an installed App's registered icon comes before its page's favicon; if it fails, the favicon", async () => {
  useInstalledAppsStore.setState({ serverId: "s1", origins: [VAULT], icons: { [VAULT]: VAULT_ICON } });
  await strip();
  report("app", `${VAULT}/notes`, { favicon: PNG });
  settle(slot("app"), "favicon");
  settle(slot("app"), "app");
  expect(iconOf(slot("app"))).toBe(`app ${VAULT_ICON}`);
  // The App's icon fails: its page's favicon, once that has loaded.
  settle(slot("app"), "app", "error");
  expect(iconOf(slot("app"))).toBe("globe");
  settle(slot("app"), "favicon");
  expect(iconOf(slot("app"))).toBe(`favicon ${PNG}`);
});

it("More tabs shows a tab's favicon too", async () => {
  await strip(2);
  report("bare", "https://plain.example/", { favicon: PNG });
  await act(async () => { fireEvent.click(screen.getByTestId("web-preview-more-tabs")); });
  const items = await screen.findAllByTestId("web-preview-more-tab");
  for (const item of items) settle(item, "favicon");
  expect(items.map(iconOf)).toEqual([`favicon ${PNG}`, "globe", "laptop"]);
});
