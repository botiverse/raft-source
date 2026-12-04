// A tab whose page is loading says so in the strip (#proj-workspace:#295): raft-ui's Spinner in the icon's place,
// once the load has gone on for TAB_SPINNER_DELAY_MS (#proj-workspace:#436): a shorter one shows nothing.
// Needs a DOM: run with RAFT_WEB_TEST_DOM=1.
import "./helpers/domSetup";
import { act, cleanup, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

import { TestIntlProvider } from "./helpers/intl";
import { BrowserTabStrip } from "../src/features/webPreview/BrowserTabStrip";
import { TAB_SPINNER_DELAY_MS } from "../src/features/webPreview/useTabSpinner";
import type { BrowserTab } from "../src/features/webPreview/browserTabsStore";

const tab = (id: string, loading: boolean, loadStart?: number): BrowserTab => ({
  id, url: `https://example.com/${id}`, askedUrl: null, navigation: 0, title: `Page ${id}`, canGoBack: false, canGoForward: false, loading, blocked: null, blockedDismissedAt: 0,
  ...(loadStart === undefined ? null : { loadStart }),
});

const strip = (tabs: BrowserTab[]) => (
  <TestIntlProvider>
    <BrowserTabStrip bridge={{} as never} conversationId="c1" tabs={tabs} activeId="a" tabsShown={tabs.length} measureFront={() => {}} />
  </TestIntlProvider>
);

const spinnerOf = (index: number) => screen.getAllByTestId("web-preview-tab-slot")[index]!.querySelector('[data-testid="web-preview-tab-loading"]');

beforeEach(() => {
  vi.useFakeTimers();
});

afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

it("shows the spinner on the tab that is loading, and only there, once the load has gone on a while; the title and the close button stay", () => {
  render(strip([tab("a", false), tab("b", true)]));
  const [idle, loading] = screen.getAllByTestId("web-preview-tab-slot");
  expect(spinnerOf(1)).toBeNull();
  expect(loading!.querySelector('[role="tab"]')!.getAttribute("aria-busy")).toBe("true");
  act(() => {
    vi.advanceTimersByTime(TAB_SPINNER_DELAY_MS);
  });
  expect(idle!.querySelector('[data-testid="web-preview-tab-loading"]')).toBeNull();
  expect(idle!.querySelector('[role="tab"]')!.getAttribute("aria-busy")).toBeNull();
  expect(spinnerOf(1)).not.toBeNull();
  expect(loading!.textContent).toContain("Page b");
  expect(loading!.querySelector('[data-testid="web-preview-tab-close"]')).not.toBeNull();
});

it("a load shorter than the delay never shows the spinner; one that ends after it puts the icon back at once", () => {
  const { rerender } = render(strip([tab("a", true, 1)]));
  act(() => {
    vi.advanceTimersByTime(TAB_SPINNER_DELAY_MS - 1);
  });
  rerender(strip([tab("a", false, 1)]));
  act(() => {
    vi.advanceTimersByTime(TAB_SPINNER_DELAY_MS);
  });
  expect(spinnerOf(0)).toBeNull();
  rerender(strip([tab("a", true, 2)]));
  act(() => {
    vi.advanceTimersByTime(TAB_SPINNER_DELAY_MS);
  });
  expect(spinnerOf(0)).not.toBeNull();
  rerender(strip([tab("a", false, 2)]));
  expect(spinnerOf(0)).toBeNull();
});

it("a new document started during the delay times it again; one started while the spinner shows keeps it on", () => {
  const { rerender } = render(strip([tab("a", true, 1)]));
  act(() => {
    vi.advanceTimersByTime(TAB_SPINNER_DELAY_MS - 50);
  });
  rerender(strip([tab("a", true, 2)]));
  act(() => {
    vi.advanceTimersByTime(TAB_SPINNER_DELAY_MS - 50);
  });
  expect(spinnerOf(0)).toBeNull();
  act(() => {
    vi.advanceTimersByTime(50);
  });
  expect(spinnerOf(0)).not.toBeNull();
  rerender(strip([tab("a", true, 3)]));
  expect(spinnerOf(0)).not.toBeNull();
});
