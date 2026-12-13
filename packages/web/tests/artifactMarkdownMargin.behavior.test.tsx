// #triage:#558: Markdown Artifact margin comments lift bottom-clustered collapsed cards into view,
// scroll dense clusters by wheel, and forward unconsumed wheel deltas to the Markdown content
// iframe with its exact origin so the right margin is never a scroll dead zone.
import assert from "node:assert/strict";
import "./helpers/domSetup";
import { cleanup, render } from "@testing-library/react";
import type { ArtifactComment } from "@botiverse/raft-shared";

import { TestIntlProvider } from "./helpers/intl";
import { NO_MARGIN_PLACES, marginPlacesStore } from "../src/apps/artifacts/artifactMarginPlaces";

const commentsSlot = vi.hoisted(() => ({ current: null as null | Record<string, unknown> }));
vi.mock("../src/apps/artifacts/artifactCommentsContextRef", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/apps/artifacts/artifactCommentsContextRef")>()),
  useArtifactComments: () => commentsSlot.current,
}));
vi.mock("../src/apps/artifacts/artifactReviewContextRef", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/apps/artifacts/artifactReviewContextRef")>()),
  useArtifactReview: () => null,
}));

const { ArtifactMarkdownMargin } = await import("../src/apps/artifacts/ArtifactMarkdownMargin");
const { ArtifactSideColumn } = await import("../src/apps/artifacts/ArtifactSideColumn");
const { commitColumnWidth, resetColumnWidth } = await import("../src/store/columnWidthStore");

function makeComment(id: string, body: string): ArtifactComment {
  return {
    id,
    artifactId: "pt_test",
    version: 1,
    replyTo: null,
    target: {
      scope: "file",
      path: "doc.md",
      anchor: { type: "annotation", data: { kind: "text", selectors: [{ type: "TextQuoteSelector", exact: body }], label: body } },
    },
    body: [{ type: "text", text: body }],
    author: { id: "u1", type: "human", name: "Artea", displayName: "Artea", avatarUrl: null },
    createdAt: "2026-11-20T12:00:00Z",
    updatedAt: null,
    deletedAt: null,
    resolvedAt: null,
    resolvedBy: null,
  } as unknown as ArtifactComment;
}

function makeHostPage(iframeSrc: string) {
  const page = document.createElement("div");
  const door = document.createElement("iframe");
  door.setAttribute("data-porthole-door", "");
  door.setAttribute("src", "https://door.example/");
  const iframe = document.createElement("iframe");
  iframe.setAttribute("src", iframeSrc);
  const posted: Array<{ data: unknown; origin: string }> = [];
  Object.defineProperty(iframe, "contentWindow", {
    configurable: true,
    value: {
      postMessage: (data: unknown, origin: string) => {
        posted.push({ data, origin });
      },
    },
  });
  page.append(door, iframe);
  document.body.append(page);
  return { page, posted };
}

function mockLayout(
  column: HTMLElement,
  hostHeight: number,
  cards: Array<{ id: string; dataTop: number; height: number }>,
) {
  Object.defineProperty(column, "clientHeight", { configurable: true, value: hostHeight });
  column.getBoundingClientRect = () => ({
    x: 0, y: 0, top: 0, left: 0, right: 304, bottom: hostHeight, width: 304, height: hostHeight,
    toJSON: () => ({}),
  });
  for (const spec of cards) {
    const item = column.querySelector<HTMLElement>(`[data-slot='comment-margin-item'][data-margin-id='${spec.id}']`);
    assert.ok(item, `item ${spec.id}`);
    item.dataset.top = String(spec.dataTop);
    Object.defineProperty(item, "offsetHeight", { configurable: true, value: spec.height });
  }
}

function parseTranslateY(element: HTMLElement): number {
  const match = /translateY\(([-\d.]+)px\)/.exec(element.style.transform);
  assert.ok(match, `expected translateY transform, got "${element.style.transform}"`);
  return Number(match[1]);
}

describe("ArtifactMarkdownMargin scroll and bottom-overflow handling", () => {
  afterEach(() => {
    cleanup();
    commentsSlot.current = null;
    document.body.innerHTML = "";
  });

  it("lifts bottom-clustered collapsed cards into view and forwards wheel deltas to the content iframe", () => {
    const store = marginPlacesStore();
    store.set({
      ...NO_MARGIN_PLACES,
      tops: new Map([["c1", 2_740], ["c2", 2_766], ["c3", 2_792]]),
      scrollY: 2_000,
      ref: "c1",
    }, 0);
    commentsSlot.current = {
      comments: [makeComment("c1", "one"), makeComment("c2", "two"), makeComment("c3", "three")],
      hasEarlier: false,
      shownPath: "doc.md",
      framePage: { path: "doc.md", of: () => "doc.md", onPage: () => {}, onInitialized: () => {} },
      bubble: null,
      activeThreadId: null,
      viewer: null,
      margin: { shown: true, setShown: () => {}, requestRefresh: () => {}, places: store },
    };

    const { page, posted } = makeHostPage("https://w-abc.content.raft.build/_raft/open?ticket=t1");
    const { getByTestId } = render(
      <TestIntlProvider>
        <ArtifactMarkdownMargin page={page} />
      </TestIntlProvider>,
    );
    const column = getByTestId("artifact-markdown-margin");
    const shift = column.firstElementChild as HTMLElement;
    // Stacked downward from floor=2740 (unlifted viewport tops: 740, 832, 908; bottoms: 824, 900, 976).
    mockLayout(column, 900, [
      { id: "c1", dataTop: 0, height: 84 },
      { id: "c2", dataTop: 92, height: 68 },
      { id: "c3", dataTop: 168, height: 68 },
    ]);
    // Trigger store update so placeColumn measures the mocked card geometry.
    store.refreshed();

    // Unlifted baseY = 2740 - 2000 = 740; card 3 bottom = 740 + 168 + 68 = 976; lifted by 976 - 892 = 84 -> y = 656.
    assert.equal(parseTranslateY(shift), 656);

    // Wheel over the margin forwards 100% to the content iframe with its exact origin.
    const wheel = new WheelEvent("wheel", { deltaY: 120, cancelable: true, bubbles: true });
    column.dispatchEvent(wheel);
    assert.equal(wheel.defaultPrevented, true);
    assert.deepEqual(posted, [{ data: { type: "raft:margin-wheel", deltaY: 120 }, origin: "https://w-abc.content.raft.build" }]);

    // Pinch-zoom and horizontal-dominant swipes are not intercepted.
    const pinch = new WheelEvent("wheel", { deltaY: -40, ctrlKey: true, cancelable: true, bubbles: true });
    column.dispatchEvent(pinch);
    assert.equal(pinch.defaultPrevented, false);
    const swipe = new WheelEvent("wheel", { deltaX: 80, deltaY: 10, cancelable: true, bubbles: true });
    column.dispatchEvent(swipe);
    assert.equal(swipe.defaultPrevented, false);
    assert.equal(posted.length, 1);
  });

  it("scrolls dense overflowing margin cards first and forwards only the remaining wheel delta", () => {
    const store = marginPlacesStore();
    store.set({
      ...NO_MARGIN_PLACES,
      tops: new Map([["c1", 200], ["c2", 240]]),
      scrollY: 0,
      ref: "c1",
    }, 0);
    commentsSlot.current = {
      comments: [makeComment("c1", "first"), makeComment("c2", "second")],
      hasEarlier: false,
      shownPath: "doc.md",
      framePage: { path: "doc.md", of: () => "doc.md", onPage: () => {}, onInitialized: () => {} },
      bubble: null,
      activeThreadId: null,
      viewer: null,
      margin: { shown: true, setShown: () => {}, requestRefresh: () => {}, places: store },
    };

    const { page, posted } = makeHostPage("https://w-abc.content.raft.build/doc.html");
    const { getByTestId } = render(
      <TestIntlProvider>
        <ArtifactMarkdownMargin page={page} />
      </TestIntlProvider>,
    );
    const column = getByTestId("artifact-markdown-margin");
    const shift = column.firstElementChild as HTMLElement;
    // Card 1 at 200..400, card 2 pushed to 408..1292 -> baseLift caps at 192 (card 1 top = 8, card 2 bottom = 1100; overhang = 208).
    mockLayout(column, 900, [
      { id: "c1", dataTop: 0, height: 200 },
      { id: "c2", dataTop: 208, height: 884 },
    ]);
    store.refreshed();
    assert.equal(parseTranslateY(shift), 8);

    // First wheel (+120) is fully consumed by the margin: shift moves to 8 - 120 = -112, nothing forwarded.
    const w1 = new WheelEvent("wheel", { deltaY: 120, cancelable: true, bubbles: true });
    column.dispatchEvent(w1);
    assert.equal(w1.defaultPrevented, true);
    assert.equal(parseTranslateY(shift), -112);
    assert.equal(posted.length, 0);

    // Second wheel (+120) consumes the remaining 88px (shift = -200) and forwards +32px to the frame.
    const w2 = new WheelEvent("wheel", { deltaY: 120, cancelable: true, bubbles: true });
    column.dispatchEvent(w2);
    assert.equal(w2.defaultPrevented, true);
    assert.equal(parseTranslateY(shift), -200);
    assert.deepEqual(posted, [{ data: { type: "raft:margin-wheel", deltaY: 32 }, origin: "https://w-abc.content.raft.build" }]);
  });

  it("mounts inside ArtifactSideColumn sharing the artifactComments resize handle and persisted width", () => {
    resetColumnWidth("artifactComments");
    const { getByTestId, rerender } = render(
      <TestIntlProvider>
        <ArtifactSideColumn id="artifact-page-margin" cover={false} borderless ariaLabel="Comments in margin" dataGround="canvas">
          <div data-testid="margin-inner" />
        </ArtifactSideColumn>
      </TestIntlProvider>,
    );
    const aside = getByTestId("artifact-page-margin");
    assert.equal(aside.getAttribute("data-ground"), "canvas");
    assert.equal(aside.getAttribute("aria-label"), "Comments in margin");
    assert.ok(aside.style.width.includes("340px"), `default artifactComments width: ${aside.style.width}`);
    assert.ok(aside.querySelector("[role='separator']") !== null, "mounts shared ColumnResizeHandle");

    commitColumnWidth("artifactComments", 460);
    rerender(
      <TestIntlProvider>
        <ArtifactSideColumn id="artifact-page-margin" cover={false} borderless ariaLabel="Comments in margin" dataGround="canvas">
          <div data-testid="margin-inner" />
        </ArtifactSideColumn>
      </TestIntlProvider>,
    );
    assert.ok(aside.style.width.includes("460px"), `resized width persists: ${aside.style.width}`);
    resetColumnWidth("artifactComments");
  });
});
