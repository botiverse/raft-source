// A workspace tab's scroll offsets as its body stops showing and shows again (#proj-workspace:#479;
// workspace/shell/tabElements.ts, layPaneTabs and keepScrollOffsets as ShellPane calls them): a scroller that was at
// its end comes back at its new end (rows came while it was out of sight), written in the same call that shows it, so
// the browser's scroll event already finds it there; one scrolled midway gets its old offset, as before. The stand-in
// scroller does what a browser does: no offset to read or set while hidden (it shows its own again after), none kept
// out of the document, and a set clamped to its scroll range.
import "./helpers/domSetup";
import { afterEach, beforeEach, expect, test, vi } from "vitest";

import { asTabId } from "../src/workspace/tabId";
import type { TabId } from "../src/workspace/tabId";
import { forgetTabElements, keepScrollOffsets, layPaneTabs, tabElementsOf } from "../src/workspace/shell/tabElements";

function laidOut(element: Element): boolean {
  if (!element.isConnected) return false;
  for (let node: Element | null = element; node; node = node.parentElement) {
    if ((node as HTMLElement).hidden) return false;
  }
  return true;
}

class TestScroller extends HTMLElement {
  disconnects = 0;
  /** Every offset written to it while it could take one, in order. */
  writes: number[] = [];
  #top = 0;
  #height = 0;
  #client = 0;
  get scrollHeight() {
    return this.#height;
  }
  set scrollHeight(value: number) {
    this.#height = value;
    this.#top = Math.min(this.#top, Math.max(0, this.#height - this.#client));
  }
  get clientHeight() {
    return this.#client;
  }
  set clientHeight(value: number) {
    this.#client = value;
    this.#top = Math.min(this.#top, Math.max(0, this.#height - this.#client));
  }
  get scrollTop() {
    return laidOut(this) ? this.#top : 0;
  }
  set scrollTop(value: number) {
    if (!laidOut(this)) return;
    this.writes.push(value);
    this.#top = Math.max(0, Math.min(value, this.#height - this.#client));
  }
  disconnectedCallback() {
    this.#top = 0;
    this.disconnects += 1;
  }
}
if (!customElements.get("test-tab-scroller")) customElements.define("test-tab-scroller", TestScroller);

const a = asTabId("tab-elements-a");
const b = asTabId("tab-elements-b");
let frames: FrameRequestCallback[] = [];

beforeEach(() => {
  frames = [];
  vi.spyOn(window, "requestAnimationFrame").mockImplementation((callback) => {
    frames.push(callback);
    return frames.length;
  });
});

afterEach(() => {
  forgetTabElements(a);
  forgetTabElements(b);
  document.body.replaceChildren();
  vi.restoreAllMocks();
});

/** A pane's two slots, as ShellPane renders them. */
function paneSlots() {
  const toolRow = document.createElement("div");
  const body = document.createElement("div");
  document.body.append(toolRow, body);
  return { toolRow, body };
}

/** The pane's slots go (PaneGrid lays its column out anew: split down, maximize, restore): ShellPane's cleanup, then React removes them. */
function rebuild(slots: { toolRow: HTMLElement; body: HTMLElement }) {
  keepScrollOffsets(slots.body);
  slots.toolRow.remove();
  slots.body.remove();
  return paneSlots();
}

function scrollerIn(tabId: TabId, scrollHeight: number, clientHeight: number): TestScroller {
  const box = document.createElement("test-tab-scroller") as TestScroller;
  box.scrollHeight = scrollHeight;
  box.clientHeight = clientHeight;
  tabElementsOf(tabId).body.append(box);
  return box;
}

const runFrames = () => {
  const due = frames;
  frames = [];
  for (const frame of due) frame(0);
};

test("at its end behind another tab, rows added meanwhile: shown again, it is at its new end in that same call", () => {
  const slots = paneSlots();
  layPaneTabs(slots.toolRow, slots.body, [a, b], a);
  const box = scrollerIn(a, 2000, 500);
  box.scrollTop = 1500;
  layPaneTabs(slots.toolRow, slots.body, [a, b], b);
  expect(box.scrollTop).toBe(0);
  // Two replies come while it is behind.
  box.scrollHeight = 2600;
  box.writes = [];
  layPaneTabs(slots.toolRow, slots.body, [a, b], a);
  // The browser gave it back its old offset (hidden, never detached); the end is written over it before any frame.
  expect(box.scrollTop).toBe(2100);
  expect(box.writes).toEqual([2600]);
  runFrames();
  expect(box.scrollTop).toBe(2100);
});

test("at its end, its pane rebuilt while it is behind (split down), rows added: shown again, at its new end; also rebuilt while shown", () => {
  let slots = paneSlots();
  layPaneTabs(slots.toolRow, slots.body, [a, b], a);
  const box = scrollerIn(a, 2000, 500);
  box.scrollTop = 1500;
  layPaneTabs(slots.toolRow, slots.body, [a, b], b);
  slots = rebuild(slots);
  expect(box.disconnects).toBe(1);
  box.scrollHeight = 2600;
  layPaneTabs(slots.toolRow, slots.body, [a, b], b);
  box.writes = [];
  layPaneTabs(slots.toolRow, slots.body, [a, b], a);
  expect(box.scrollTop).toBe(2100);
  expect(box.writes).toEqual([2600]);

  // Shown as its pane is rebuilt: kept as the slot goes, at its end again once laid into the new one.
  slots = rebuild(slots);
  expect(box.disconnects).toBe(2);
  box.scrollHeight = 3000;
  box.writes = [];
  layPaneTabs(slots.toolRow, slots.body, [a, b], a);
  expect(box.scrollTop).toBe(2500);
  expect(box.writes).toEqual([3000]);
});

test("scrolled midway, rows added: it gets its old offset back, behind another tab and after a rebuild", () => {
  let slots = paneSlots();
  layPaneTabs(slots.toolRow, slots.body, [a, b], a);
  const box = scrollerIn(a, 2000, 500);
  box.scrollTop = 600;
  layPaneTabs(slots.toolRow, slots.body, [a, b], b);
  box.scrollHeight = 2600;
  box.writes = [];
  layPaneTabs(slots.toolRow, slots.body, [a, b], a);
  // Hidden, never detached: the browser's own offset stands, nothing is written.
  expect(box.scrollTop).toBe(600);
  expect(box.writes).toEqual([]);

  layPaneTabs(slots.toolRow, slots.body, [a, b], b);
  slots = rebuild(slots);
  box.scrollHeight = 3000;
  layPaneTabs(slots.toolRow, slots.body, [a, b], b);
  layPaneTabs(slots.toolRow, slots.body, [a, b], a);
  expect(box.scrollTop).toBe(600);
  expect(frames).toHaveLength(0);
});

test("one that doesn't overflow isn't at an end: it stays at the top as rows come", () => {
  const slots = paneSlots();
  layPaneTabs(slots.toolRow, slots.body, [a, b], a);
  const box = scrollerIn(a, 300, 500);
  layPaneTabs(slots.toolRow, slots.body, [a, b], b);
  box.scrollHeight = 900;
  layPaneTabs(slots.toolRow, slots.body, [a, b], a);
  expect(box.scrollTop).toBe(0);
  expect(box.writes).toEqual([]);
});

test("at its end, its size still settling as it shows: the end is written at once and again in the next frame, unless it moved", () => {
  let slots = paneSlots();
  layPaneTabs(slots.toolRow, slots.body, [a, b], a);
  const box = scrollerIn(a, 2000, 500);
  box.scrollTop = 1500;
  slots = rebuild(slots);
  box.scrollHeight = 2600;
  // The new cell is laid out taller first, then settles to its height in its own layout effect.
  box.clientHeight = 800;
  box.writes = [];
  layPaneTabs(slots.toolRow, slots.body, [a, b], a);
  expect(box.scrollTop).toBe(1800);
  expect(box.writes).toEqual([2600]);
  box.clientHeight = 500;
  expect(box.scrollTop).toBe(1800);
  runFrames();
  expect(box.scrollTop).toBe(2100);

  // Moved before the frame (a timeline placing its rows, a hand): the frame leaves it where it is.
  slots = rebuild(slots);
  box.clientHeight = 800;
  layPaneTabs(slots.toolRow, slots.body, [a, b], a);
  box.clientHeight = 500;
  box.scrollTop = 900;
  runFrames();
  expect(box.scrollTop).toBe(900);
});

test("shown with no layPaneTabs to put its offsets back (a hidden column shown again), then scrolled: it keeps where it was scrolled to", () => {
  const slots = paneSlots();
  layPaneTabs(slots.toolRow, slots.body, [a, b], a);
  const box = scrollerIn(a, 2000, 500);
  box.scrollTop = 1500;
  layPaneTabs(slots.toolRow, slots.body, [a, b], b);
  // It comes to the front while its column is hidden: its offsets wait.
  slots.body.hidden = true;
  layPaneTabs(slots.toolRow, slots.body, [a, b], a);
  // The column shows again without a new layout, and the reader scrolls up.
  slots.body.hidden = false;
  box.scrollTop = 700;
  layPaneTabs(slots.toolRow, slots.body, [a, b], b);
  layPaneTabs(slots.toolRow, slots.body, [a, b], a);
  expect(box.scrollTop).toBe(700);
});
