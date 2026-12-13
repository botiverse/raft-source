// DOM nodes never go to node:assert as values (tests/assertionNullCompareGuard.test.ts).
// The page opened beside a conversation (WebPreviewPanel, the frame branch) lives in the shared fixed iframe host
// layer (#proj-workspace:#467, #470): the side area moves the card's host element between its places (beside, floating
// or covering, expanded; ChannelSideArea's SideArtifactPortal), and a moved iframe reloads. Here the frame must stay
// the same element in the layer while the card expands, collapses, covers and uncovers, and while the width changes;
// it paints at the cover tier while covering; it is busy until its first load; Refresh and Close end its entry;
// Escape and the foot's "open in a new tab" line still work; outside the provider it renders inline.
import assert from "node:assert/strict";
import "../../../../tests/helpers/domSetup";
import "../../../../tests/helpers/installResizeObserver";
import { act, cleanup, fireEvent, render, renderHook, screen } from "@testing-library/react";
import { useLayoutEffect, useState } from "react";
import { createPortal } from "react-dom";
import { afterEach, beforeEach, test, vi } from "vitest";

import { FrameHostLayer, FrameHostProvider, getActiveFrameHostController, getHostedFrameElement, isHostedFrameVisible } from "../../../components/layout/frameHost";
import { WebPreviewPanel } from "../WebPreviewPanel";
import { PAGE_FIRST_LOAD_BUSY_MS, useFirstLoadBusy } from "../pageFrames";
import { useWebPreviewStore } from "../webPreviewStore";
import { TestIntlProvider } from "../../../../tests/helpers/intl";

const URL_A = "https://example.com/docs?q=1";
const CONVERSATION = "c1";

type Place = "beside" | "float" | "overlay" | "expanded";

function mockRect(element: Element, left: number, top: number, width: number, height: number): void {
  Object.defineProperty(element, "getBoundingClientRect", {
    configurable: true,
    value: () => ({ left, top, right: left + width, bottom: top + height, width, height, x: left, y: top, toJSON: () => ({}) }),
  });
}

/** As useWebPreviewSideCard renders the card: covering on overlay, the cover tier on overlay and float. */
function Card({ place }: { place: Place }) {
  const page = useWebPreviewStore((s) => s.page);
  if (!page) return null;
  return <WebPreviewPanel key={page.url} page={page} covering={place === "overlay"} frameLayer={place === "overlay" || place === "float" ? "cover" : "base"} />;
}

/** As ChannelSideArea's SideArtifactPortal: one host element, moved between the area's places (appendChild), so the card never remounts. */
function MovedCard({ place }: { place: Place }) {
  const [host] = useState(() => document.createElement("div"));
  useLayoutEffect(() => {
    const target = document.querySelector(`[data-place="${place === "expanded" ? "expanded" : place === "beside" ? "beside" : "float"}"]`);
    target?.appendChild(host);
  }, [host, place]);
  return createPortal(<Card place={place} />, host);
}

function Workspace({ place }: { place: Place }) {
  return (
    <TestIntlProvider>
      <FrameHostProvider>
        <div className="thread-layout-container relative" data-testid="workspace-row">
          <div data-place="beside" />
          <div data-place="float" />
          <div data-place="expanded" />
          <MovedCard place={place} />
          <FrameHostLayer />
        </div>
      </FrameHostProvider>
    </TestIntlProvider>
  );
}

function frame(): HTMLIFrameElement {
  return screen.getByTestId("web-preview-frame") as HTMLIFrameElement;
}

function slotId(): string {
  return screen.getByTestId("web-preview-frame-slot").getAttribute("data-frame-slot")!;
}

function entry(): HTMLElement | null {
  return document.querySelector<HTMLElement>("[data-frame-host-entry]");
}

function layer(): HTMLElement {
  return document.querySelector<HTMLElement>("[data-frame-host-layer]")!;
}

/** Lays the slot out where the card is now and lets the slot report it. */
function layOut(left: number, width: number) {
  mockRect(layer(), 0, 0, 1200, 800);
  mockRect(screen.getByTestId("web-preview-frame-slot"), left, 48, width, 700);
  act(() => {
    window.dispatchEvent(new window.Event("resize"));
  });
}

beforeEach(() => {
  useWebPreviewStore.setState({ page: null, width: "desktop", reloads: 0 });
  act(() => useWebPreviewStore.getState().open({ url: URL_A, conversationId: CONVERSATION }));
});

afterEach(() => {
  cleanup();
  useWebPreviewStore.setState({ page: null, width: "desktop", reloads: 0 });
});

test("the frame is hosted in the layer, a slot in the panel, and stays the same element through expand, collapse, cover and uncover", () => {
  const { rerender } = render(<Workspace place="beside" />);
  layOut(600, 480);
  const panel = screen.getByTestId("web-preview");
  const before = frame();
  const id = slotId();
  assert.match(id, /^web:https:\/\/example\.com\/docs\?q=1#0:/);
  assert.ok(layer().contains(before), "the iframe is in the fixed host layer");
  assert.ok(!panel.contains(before), "not in the panel, which moves");
  assert.ok(panel.contains(screen.getByTestId("web-preview-frame-slot")), "the panel holds only its slot");
  assert.ok(getHostedFrameElement(id) === before, "getHostedFrameElement finds the page's iframe");
  assert.equal(isHostedFrameVisible(id), true);
  assert.equal(entry()!.style.zIndex, "var(--z-index-raised)");
  assert.equal(entry()!.style.transform, "translate3d(600px, 48px, 0)");
  const parentBefore = before.parentElement;
  const contentWindow = before.contentWindow;

  // Expanded over the row, then back beside.
  for (const place of ["expanded", "beside"] as const) {
    rerender(<Workspace place={place} />);
    layOut(place === "expanded" ? 0 : 600, place === "expanded" ? 1200 : 480);
    assert.ok(frame() === before, `the iframe is not recreated (${place})`);
    assert.ok(frame().parentElement === parentBefore, `nor reparented (${place})`);
    assert.ok(frame().contentWindow === contentWindow, `its window is the same (${place})`);
    assert.equal(slotId(), id, `one hosted entry for the panel (${place})`);
    assert.equal(entry()!.style.zIndex, "var(--z-index-raised)", `the base tier (${place})`);
  }
  assert.equal(entry()!.style.transform, "translate3d(600px, 48px, 0)");

  // Covering the conversation (a narrow panel, a phone) and floating over it: the cover tier; then beside again.
  for (const place of ["overlay", "float", "beside"] as const) {
    rerender(<Workspace place={place} />);
    layOut(place === "beside" ? 600 : 0, place === "beside" ? 480 : 1200);
    assert.ok(frame() === before, `the iframe is not recreated (${place})`);
    assert.ok(frame().parentElement === parentBefore, `nor reparented (${place})`);
    assert.equal(slotId(), id, `one hosted entry for the panel (${place})`);
    assert.equal(entry()!.style.zIndex, place === "beside" ? "var(--z-index-raised)" : "var(--z-index-cover)", `its tier (${place})`);
    assert.equal(screen.queryByTestId("web-preview-back") !== null, place === "overlay", `covering, Back instead of Close (${place})`);
  }
  assert.equal(document.querySelectorAll("[data-frame-host-entry]").length, 1);
});

test("phone width: the 390px box is hosted with the frame, and the frame survives the width toggle and covering", () => {
  const { rerender } = render(<Workspace place="beside" />);
  layOut(600, 480);
  const before = frame();
  fireEvent.click(screen.getByTestId("web-preview-width"));
  assert.equal(useWebPreviewStore.getState().width, "phone");
  const phone = screen.getByTestId("web-preview-phone");
  assert.ok(entry()!.contains(phone), "the phone box is in the hosted entry");
  assert.ok(phone.contains(frame()), "with the frame in it");
  assert.ok(frame() === before, "the width toggle keeps the frame");
  // Covering shows the desktop width: the same frame, no phone box.
  rerender(<Workspace place="overlay" />);
  assert.ok(screen.queryByTestId("web-preview-phone") === null, "covering shows no phone box");
  assert.ok(frame() === before, "covering keeps the frame");
  rerender(<Workspace place="beside" />);
  assert.ok(screen.getByTestId("web-preview-phone").contains(frame()));
  assert.ok(frame() === before, "uncovering keeps the frame");
});

test("busy until the page's first load; Refresh is a new frame and a new entry; Close ends the entry", () => {
  render(<Workspace place="beside" />);
  layOut(600, 480);
  const first = slotId();
  const controller = getActiveFrameHostController()!;
  assert.equal(controller.getEntrySnapshot(first)?.busy, true, "busy before the first load");
  fireEvent.load(frame());
  assert.equal(controller.getEntrySnapshot(first)?.busy, false, "settled once loaded");

  const before = frame();
  fireEvent.click(screen.getByTestId("web-preview-refresh"));
  const second = slotId();
  assert.notEqual(second, first, "Refresh is a new hosted id");
  assert.match(second, /#1:/);
  assert.ok(frame() !== before, "and a new frame");
  assert.equal(controller.hasEntry(first), false, "the old entry is gone");
  assert.equal(controller.getEntrySnapshot(second)?.busy, true, "busy again until it loads");
  assert.equal(document.querySelectorAll("[data-frame-host-entry]").length, 1);

  // Close (a page, or an App's page, that closes because it can't be used any more goes the same way: the card unmounts).
  act(() => useWebPreviewStore.getState().close());
  assert.ok(screen.queryByTestId("web-preview") === null, "the panel closed");
  assert.equal(controller.hasEntry(second), false, "the entry unregisters with its owner");
  assert.ok(entry() === null, "no hosted entry is left");
  assert.ok(document.querySelector("iframe") === null, "no iframe is left");
});

test("a page whose first load never comes stops being busy after PAGE_FIRST_LOAD_BUSY_MS, so the layer may unload it (#470 follow-up)", () => {
  vi.useFakeTimers();
  try {
    render(<Workspace place="beside" />);
    layOut(600, 480);
    const id = slotId();
    const controller = getActiveFrameHostController()!;
    assert.equal(controller.getEntrySnapshot(id)?.busy, true, "busy while the first load is on the way");
    act(() => vi.advanceTimersByTime(PAGE_FIRST_LOAD_BUSY_MS - 1));
    assert.equal(controller.getEntrySnapshot(id)?.busy, true, "still busy just before it gives up");
    act(() => vi.advanceTimersByTime(1));
    assert.equal(controller.getEntrySnapshot(id)?.busy, false, "no longer busy: it gave up on the load");
    // A load that comes after all changes nothing.
    fireEvent.load(frame());
    assert.equal(controller.getEntrySnapshot(id)?.busy, false);
  } finally {
    vi.useRealTimers();
  }
});

test("an evicted frame isn't busy until it comes back; the fresh frame gets the whole PAGE_FIRST_LOAD_BUSY_MS from then (#479)", () => {
  vi.useFakeTimers();
  try {
    const { result } = renderHook(() => useFirstLoadBusy("web:https://example.com/#0:r1"));
    const frameEl = document.createElement("iframe");
    act(() => result.current.frameRef(frameEl));
    assert.equal(result.current.busy, true, "busy on its first load");
    act(() => result.current.onLoad());
    assert.equal(result.current.busy, false, "settled once loaded");

    // Evicted: no frame, so nothing to keep and no timer running, however long its tab stays hidden.
    act(() => result.current.frameRef(null));
    act(() => result.current.onEvict());
    assert.equal(result.current.busy, false, "not busy while evicted");
    act(() => vi.advanceTimersByTime(PAGE_FIRST_LOAD_BUSY_MS * 3));

    // Its tab shows again: the fresh frame mounts and is busy, with the whole wait from now.
    act(() => result.current.frameRef(document.createElement("iframe")));
    assert.equal(result.current.busy, true, "the fresh frame is busy on its load");
    act(() => vi.advanceTimersByTime(PAGE_FIRST_LOAD_BUSY_MS - 1));
    assert.equal(result.current.busy, true, "still busy just before it gives up");
    act(() => vi.advanceTimersByTime(1));
    assert.equal(result.current.busy, false, "gave up a whole wait after it came back");

    // A frame mounting again without an eviction (no reload) changes nothing.
    act(() => result.current.frameRef(document.createElement("iframe")));
    assert.equal(result.current.busy, false);
  } finally {
    vi.useRealTimers();
  }
});

test("Escape from the hosted page's box still closes the panel, and the foot's line opens the page in a new tab", () => {
  render(<Workspace place="beside" />);
  layOut(600, 480);
  const link = screen.getByTestId("web-preview-hint-open");
  assert.ok(screen.getByTestId("web-preview").contains(link), "the foot line stays in the panel");
  assert.equal(link.getAttribute("href"), URL_A);
  assert.equal(link.getAttribute("target"), "_blank");
  assert.equal(link.getAttribute("rel"), "noopener noreferrer");
  // The hosted box is portalled: its key events still reach the panel through React's tree.
  fireEvent.keyDown(frame(), { key: "Escape" });
  assert.equal(useWebPreviewStore.getState().page, null);
  assert.ok(screen.queryByTestId("web-preview") === null, "Escape closed the panel");
  assert.ok(entry() === null, "no hosted entry is left");
});

test("outside the workspace's frame host (no provider) the frame renders inline in the panel, as before", () => {
  const page = useWebPreviewStore.getState().page!;
  render(
    <TestIntlProvider>
      <WebPreviewPanel page={page} covering={false} />
    </TestIntlProvider>,
  );
  assert.ok(screen.getByTestId("web-preview").contains(frame()));
  assert.ok(screen.queryByTestId("web-preview-frame-slot") === null, "no slot without a frame host");
  assert.equal(frame().getAttribute("sandbox"), "allow-scripts allow-same-origin allow-forms allow-popups allow-popups-to-escape-sandbox allow-downloads");
  assert.equal(frame().getAttribute("referrerpolicy"), "strict-origin");
  assert.equal(frame().getAttribute("allow"), "");
});
