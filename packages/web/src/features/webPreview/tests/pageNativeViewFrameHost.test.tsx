// A native view is not the shell's to unload (raft-design tabs-and-panes.md "Moving never reloads"; workspace/tabModule.ts
// TabBackground, #proj-workspace:#479 PR 3): Raft Desktop's page views register no entry in the shared fixed iframe
// host layer, so FrameHost's hidden-entry limit can never evict them, and a page tab's keepLoaded means nothing for
// them. Both of a page tab's native bodies are checked: the built-in browser's tab (BrowserTabPage, today's Raft
// Desktop) and an older shell's one view (WebPreviewPageBody's SiteFrame returns its placeholder before any
// HostedFramePortal). The web's iframe through the same body is an entry, and the limit does unload it.
import "../../../../tests/helpers/domSetup";
import "../../../../tests/helpers/installResizeObserver";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import type { ReactNode } from "react";
import type { DesktopWebPreviewBridge, DesktopWebPreviewTabsBridge } from "@botiverse/raft-shared";
import { afterEach, expect, test, vi } from "vitest";

import { FrameHostLayer, FrameHostProvider, getActiveFrameHostController } from "../../../components/layout/frameHost";
import { BrowserTabPage } from "../BrowserTabPage";
import type { BrowserTab } from "../browserTabsStore";
import { WebPreviewPageBody } from "../WebPreviewPageBody";
import { TestIntlProvider } from "../../../../tests/helpers/intl";

const URL_A = "https://example.com/docs";

function nativeBridge(): DesktopWebPreviewBridge {
  return {
    open: vi.fn(),
    close: vi.fn(),
    setBounds: vi.fn(),
    back: vi.fn(),
    forward: vi.fn(),
    reload: vi.fn(),
    setVisible: vi.fn(async () => null),
    onState: () => () => {},
  };
}

function tabsBridge(): DesktopWebPreviewTabsBridge {
  return {
    open: vi.fn(),
    activate: vi.fn(),
    close: vi.fn(),
    closeAll: vi.fn(),
    back: vi.fn(),
    forward: vi.fn(),
    reload: vi.fn(),
    setBounds: vi.fn(),
    setVisible: vi.fn(async () => null),
    onState: () => () => {},
  };
}

const BROWSER_TAB: BrowserTab = {
  id: "b1",
  url: URL_A,
  askedUrl: null,
  navigation: 0,
  title: "Docs",
  canGoBack: false,
  canGoForward: false,
  loading: false,
  blocked: null,
  blockedDismissedAt: 0,
};

/**
 * `children` in the workspace row under a frame host whose limit is 0 hidden: in jsdom no slot has a box, so every
 * frame entry is hidden, and one that isn't busy is unloaded at once.
 */
function renderInRow(children: ReactNode) {
  return render(
    <TestIntlProvider>
      <FrameHostProvider maxHiddenEntries={0}>
        <div className="thread-layout-container relative">
          {children}
          <FrameHostLayer />
        </div>
      </FrameHostProvider>
    </TestIntlProvider>,
  );
}

function body(native: DesktopWebPreviewBridge | null) {
  return <WebPreviewPageBody url={URL_A} title="example.com" framed width="desktop" reloads={0} native={native} layer="base" onOpen={() => {}} />;
}

/** Lets FrameHost's scheduled eviction (a microtask) run. */
async function settle() {
  await act(async () => {
    await Promise.resolve();
    await Promise.resolve();
  });
}

afterEach(() => {
  cleanup();
});

test("the built-in browser's tab (a page tab in Raft Desktop) registers no frame host entry, shown or hidden", async () => {
  const bridge = tabsBridge();
  const view = renderInRow(<BrowserTabPage bridge={bridge} conversationId="page:t1" tab={BROWSER_TAB} shown />);
  await settle();
  expect(getActiveFrameHostController()?.getEntryIds()).toEqual([]);
  expect(screen.getByTestId("web-preview-native")).toBeTruthy();
  view.rerender(
    <TestIntlProvider>
      <FrameHostProvider maxHiddenEntries={0}>
        <div className="thread-layout-container relative">
          <BrowserTabPage bridge={bridge} conversationId="page:t1" tab={BROWSER_TAB} shown={false} />
          <FrameHostLayer />
        </div>
      </FrameHostProvider>
    </TestIntlProvider>,
  );
  await settle();
  expect(getActiveFrameHostController()?.getEntryIds()).toEqual([]);
  expect(document.querySelector("iframe")).toBeNull();
  expect(bridge.close).not.toHaveBeenCalled();
});

test("an older shell's one native view registers no frame host entry: nothing for the limit to unload", async () => {
  const bridge = nativeBridge();
  renderInRow(body(bridge));
  await settle();
  expect(getActiveFrameHostController()?.getEntryIds()).toEqual([]);
  expect(document.querySelector("[data-frame-host-entry]")).toBeNull();
  expect(document.querySelector("iframe")).toBeNull();
  expect(screen.getByTestId("web-preview-native")).toBeTruthy();
  expect(bridge.open).toHaveBeenCalledWith(URL_A);
  expect(bridge.close).not.toHaveBeenCalled();
});

test("the web's iframe through the same body is an entry under the limit: kept while on its first load, unloaded after", async () => {
  renderInRow(body(null));
  const controller = getActiveFrameHostController()!;
  const ids = controller.getEntryIds();
  expect(ids).toHaveLength(1);
  const id = ids[0]!;
  expect(id).toMatch(/^web:https:\/\/example\.com\/docs#0:/);
  // Busy (its first load): not counted, so a limit of 0 keeps it.
  await settle();
  expect(controller.getEntrySnapshot(id)?.busy).toBe(true);
  const frame = document.querySelector<HTMLIFrameElement>("[data-frame-host-layer] iframe");
  expect(frame).not.toBeNull();
  // Loaded: no longer busy, hidden (no box in jsdom), over the limit: unloaded.
  fireEvent.load(frame!);
  await settle();
  expect(controller.hasEntry(id)).toBe(false);
  expect(document.querySelector("iframe")).toBeNull();
});
