// A built-in browser tab's icon (#proj-workspace:#420): an installed App's page shows the App's registered icon, in
// the row, on a pinned tab and in More tabs; an icon that doesn't load, and any other page, keep the globe (the
// laptop for a local page). Needs a DOM: run with RAFT_WEB_TEST_DOM=1.
import "./helpers/domSetup";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, expect, it } from "vitest";

import { TestIntlProvider } from "./helpers/intl";
import { BrowserTabStrip } from "../src/features/webPreview/BrowserTabStrip";
import type { BrowserTab } from "../src/features/webPreview/browserTabsStore";
import { resetInstalledApps, useInstalledAppsStore } from "../src/features/webPreview/installedApps";

const VAULT = "https://vault.example.test";
const VAULT_ICON = "/api/integration-logos/vault/abc.webp";

const tab = (id: string, url: string | null, extra: Partial<BrowserTab> = {}): BrowserTab => ({
  id, url, askedUrl: null, navigation: 0, title: `Page ${id}`, canGoBack: false, canGoForward: false, loading: false, blocked: null, blockedDismissedAt: 0, ...extra,
});

function strip(tabs: BrowserTab[], tabsShown = tabs.length) {
  return render(
    <TestIntlProvider>
      <BrowserTabStrip bridge={{} as never} conversationId="c1" tabs={tabs} activeId={tabs[0]!.id} tabsShown={tabsShown} measureFront={() => {}} />
    </TestIntlProvider>,
  );
}

/** What the tab's icon shows: the App's image once loaded, else the laptop or the globe (also while the image loads). */
function iconOf(slot: Element): string {
  const image = slot.querySelector<HTMLImageElement>('[data-testid="web-preview-tab-icon-image"] img:not([hidden])');
  const fallback = slot.querySelector("svg.lucide-laptop") ? "laptop" : slot.querySelector("svg.lucide-globe") ? "globe" : null;
  if (image && !fallback) return `image ${image.getAttribute("src")}`;
  return fallback ?? "none";
}

/** The App icons in `slots` finish loading (jsdom never loads an image). */
function loadImages(...slots: Element[]) {
  for (const slot of slots) for (const image of slot.querySelectorAll('[data-testid="web-preview-tab-icon-image"] img')) fireEvent.load(image);
}

const slotIcons = () => screen.getAllByTestId("web-preview-tab-slot").map((slot) => [slot.getAttribute("data-tab-id"), iconOf(slot)]);

beforeEach(() => {
  useInstalledAppsStore.setState({ serverId: "s1", origins: [VAULT, "https://plain.example.test"], icons: { [VAULT]: VAULT_ICON } });
});

afterEach(() => {
  cleanup();
  resetInstalledApps();
});

it("an installed App's tab shows its registered icon; another site the globe, a local page the laptop, a new tab the globe", () => {
  strip([
    tab("app", `${VAULT}/notes/1`),
    tab("plain", "https://plain.example.test/"),
    tab("site", "https://www.youtube.com/watch?v=1"),
    tab("local", "http://localhost:5173/"),
    tab("new", null),
    tab("pinned", `${VAULT}/`, { pinned: true }),
  ]);
  // Until the App's icon has loaded, its tab keeps the globe: never a blank square.
  expect(slotIcons().filter(([id]) => id === "app" || id === "pinned")).toEqual([["pinned", "globe"], ["app", "globe"]]);
  loadImages(...screen.getAllByTestId("web-preview-tab-slot"));
  // Pinned tabs lead the row.
  expect(slotIcons()).toEqual([
    ["pinned", `image ${VAULT_ICON}`],
    ["app", `image ${VAULT_ICON}`],
    // An App without a registered icon.
    ["plain", "globe"],
    ["site", "globe"],
    ["local", "laptop"],
    ["new", "globe"],
  ]);
});

it("an App icon that doesn't load keeps the globe (the laptop for a local App)", () => {
  useInstalledAppsStore.setState({ origins: [VAULT, "http://localhost:5173"], icons: { [VAULT]: VAULT_ICON, "http://localhost:5173": VAULT_ICON } });
  strip([tab("app", `${VAULT}/notes/1`), tab("local", "http://localhost:5173/")]);
  const slots = screen.getAllByTestId("web-preview-tab-slot");
  for (const slot of slots) fireEvent.error(slot.querySelector('[data-testid="web-preview-tab-icon-image"] img')!);
  expect(slots.map(iconOf)).toEqual(["globe", "laptop"]);
});

it("the icon follows the installed Apps: none known yet, the globe; read, the App's icon", () => {
  useInstalledAppsStore.setState({ origins: [], icons: {} });
  strip([tab("app", `${VAULT}/notes/1`)]);
  expect(slotIcons()).toEqual([["app", "globe"]]);
  act(() => useInstalledAppsStore.setState({ origins: [VAULT], icons: { [VAULT]: VAULT_ICON } }));
  loadImages(...screen.getAllByTestId("web-preview-tab-slot"));
  expect(slotIcons()).toEqual([["app", `image ${VAULT_ICON}`]]);
});

it("More tabs shows each tab's icon too", async () => {
  strip([tab("front", "https://plain.example.test/"), tab("app", `${VAULT}/`), tab("local", "http://localhost:5173/")], 1);
  await act(async () => { fireEvent.click(screen.getByTestId("web-preview-more-tabs")); });
  const items = await screen.findAllByTestId("web-preview-more-tab");
  expect(items.map(iconOf)).toEqual(["globe", "laptop"]);
  // The fallback inside the icon's box keeps the icon's size (a menu item's `[&>svg]:size-4` does not reach it).
  expect(items[0]!.querySelector("svg.lucide-globe")!.getAttribute("class")).toContain("size-4");
  loadImages(...items);
  expect(items.map(iconOf)).toEqual([`image ${VAULT_ICON}`, "laptop"]);
});
