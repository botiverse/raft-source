import assert from "node:assert/strict";
import "./helpers/domSetup";
import { act } from "react";
import { cleanup, fireEvent, render, renderHook } from "@testing-library/react";

import { useAttachmentPreviewBridge } from "../src/components/message/attachmentPreviewBridge";
import type { ExternalLinkHotspot } from "../src/components/message/attachmentPreviewBridge";
import { HtmlPreviewBody } from "../src/components/message/attachmentPreviewSurfaces";
import { useWebLinkChoiceStore } from "../src/features/webPreview/pageLinkOpener";
import { WEB_LINK_OPEN_PREFERENCE_STORAGE_KEY } from "../src/store/webLinkOpenPreference";
import { stubDesktopWidth } from "./helpers/desktopWidth";
import { TestIntlProvider } from "./helpers/intl";

// HtmlPreviewBody's links as its bridge reports them (a fake bridge; the real one is tested above by its hook).
const fakeBridge = vi.hoisted(() => ({ links: null as null | ExternalLinkHotspot[] }));

vi.mock("../src/components/message/attachmentPreviewBridge", async (importOriginal) => {
  const original = await importOriginal<typeof import("../src/components/message/attachmentPreviewBridge")>();
  const state = { scrollX: 0, scrollY: 0, docWidth: 800, docHeight: 600, viewportWidth: 800, viewportHeight: 600 };
  return {
    ...original,
    useAttachmentPreviewBridge: () => fakeBridge.links === null ? original.useAttachmentPreviewBridge() : {
      iframeRef: { current: null },
      state,
      stateRef: { current: state },
      externalLinks: fakeBridge.links,
      externalLinksReady: true,
      scrollTo: () => {},
      scrollBy: () => {},
      describe: async () => null,
      locate: async () => null,
      buildSrc: (url: string) => url,
      activateDocument: () => {},
    },
  };
});

afterEach(() => {
  cleanup();
  fakeBridge.links = null;
  delete (window as { raftDesktop?: unknown }).raftDesktop;
  delete (window.navigator as { userActivation?: unknown }).userActivation;
  window.localStorage.removeItem(WEB_LINK_OPEN_PREFERENCE_STORAGE_KEY);
  useWebLinkChoiceStore.setState({ asking: null });
  vi.restoreAllMocks();
});

test("each iframe load receives a fresh parent-minted document epoch", () => {
  const messages: Array<Record<string, unknown>> = [];
  const { result } = renderHook(() => useAttachmentPreviewBridge());
  result.current.iframeRef.current = {
    contentWindow: {
      postMessage(message: Record<string, unknown>) {
        messages.push(message);
      },
    },
  } as unknown as HTMLIFrameElement;

  act(() => result.current.activateDocument());
  act(() => result.current.activateDocument());

  assert.equal(messages.length, 2);
  assert.equal(messages[0].type, "activate-document");
  assert.equal(messages[1].type, "activate-document");
  assert.equal(messages[0].nonce, messages[1].nonce, "the preview instance nonce remains stable");
  assert.equal(typeof messages[0].documentEpoch, "string");
  assert.equal(typeof messages[1].documentEpoch, "string");
  assert.notEqual(
    messages[0].documentEpoch,
    messages[1].documentEpoch,
    "a preview-lifetime epoch would let delayed old-document reports cross a self-navigation",
  );
});

describe("HtmlPreviewBody's links join the one link decision for a frame's link (#proj-workspace:#506)", () => {
  const SITE = "https://example.com/travel";
  let restoreWidth: () => void = () => {};
  beforeEach(() => {
    restoreWidth = stubDesktopWidth();
  });
  afterEach(() => restoreWidth());

  function renderPreview() {
    fakeBridge.links = [{ href: SITE, text: "Travel", rects: [{ x: 1, y: 2, w: 30, h: 10 }] }];
    render(
      <TestIntlProvider>
        <HtmlPreviewBody url="https://preview.example.test/a.html" filename="a.html" commentsEnabled={false} />
      </TestIntlProvider>,
    );
    return document.querySelector<HTMLButtonElement>(`[data-external-href="${SITE}"]`)!;
  }

  const fallback = () => document.querySelector('[data-message-affordance="attachment-preview-external-link-fallback"]');

  test("a browser keeps the about:blank reservation, and a blocked one shows the fallback button", () => {
    const open = vi.spyOn(window, "open").mockImplementation(() => null);
    fireEvent.click(renderPreview());
    assert.deepEqual(open.mock.calls, [["about:blank", "_blank"]]);
    assert.ok(fallback(), "the parent-owned fallback button");
  });

  test("Raft Desktop: no about:blank reservation (main denies it); the system browser with no opener, counted as opened", () => {
    (window as { raftDesktop?: unknown }).raftDesktop = { webPreview: {} };
    window.localStorage.setItem(WEB_LINK_OPEN_PREFERENCE_STORAGE_KEY, "browser");
    const open = vi.spyOn(window, "open").mockImplementation(() => null);
    fireEvent.click(renderPreview());
    assert.deepEqual(open.mock.calls, [[SITE, "_blank", "noopener,noreferrer"]]);
    assert.ok(fallback() === null, "no fallback button");
  });

  test("Raft Desktop: a click with a real activation and nothing chosen asks the first-time question", () => {
    (window as { raftDesktop?: unknown }).raftDesktop = { webPreview: {} };
    const open = vi.spyOn(window, "open").mockImplementation(() => null);
    fireEvent.click(renderPreview());
    assert.equal(useWebLinkChoiceStore.getState().asking?.href, SITE);
    assert.equal(open.mock.calls.length, 0);
    assert.ok(fallback() === null, "no fallback button");
  });

  test("Raft Desktop: without a real activation in the preview's window, the system browser, nothing asked", () => {
    (window as { raftDesktop?: unknown }).raftDesktop = { webPreview: {} };
    Object.defineProperty(window.navigator, "userActivation", { configurable: true, value: { isActive: false } });
    const open = vi.spyOn(window, "open").mockImplementation(() => null);
    fireEvent.click(renderPreview());
    assert.deepEqual(open.mock.calls, [[SITE, "_blank", "noopener,noreferrer"]]);
    assert.equal(useWebLinkChoiceStore.getState().asking, null);
  });
});
