import assert from "node:assert/strict";
import { vi } from "vitest";

import type { DismissBy } from "../src/apps/artifacts/artifactDismissLayer";
import { surfaceEntry } from "../src/apps/artifacts/artifactDismissSurfaces";
import type { ArtifactDismissSurface } from "../src/apps/artifacts/artifactDismissSurfaces";
import { emitExternalLeave } from "../src/utils/externalLeave";
import { dismissLayerOf, escapeTopCard, openDismissable, sameMarkAgain } from "../src/apps/artifacts/useArtifactDismiss";

// The dismissal layer was one for the whole app (#16257's audit), so a card opening in an object
// window (#337 PR3) closed the main window's, Raft's Esc in one window closed the other's top card,
// and a press or an Esc in one window's Artifact page closed cards in every window. Now each
// document has its own layer (useArtifactDismiss `dismissLayerOf`). Pure logic: two fake windows,
// each a document with its listeners recorded, driven through `openDismissable` (what
// useDismissable does as a surface opens) and the module's own entry points.

const MARK = "mark-1";

interface FakeWindow {
  doc: Document;
  view: Window;
  /** A node of this window's document outside every surface. */
  node: Node;
  /** Fire a click in this window's document, as the browser would to its capture listeners. */
  click: () => void;
  /** How many click listeners its document has. */
  listeners: () => number;
}

function fakeWindow(): FakeWindow {
  const clicks: Array<(event: Event) => void> = [];
  const doc = {
    nodeType: 9,
    activeElement: null,
    addEventListener: (type: string, listener: (event: Event) => void) => {
      if (type === "click") clicks.push(listener);
    },
    removeEventListener: (type: string, listener: (event: Event) => void) => {
      const index = clicks.indexOf(listener);
      if (type === "click" && index >= 0) clicks.splice(index, 1);
    },
  } as unknown as Document & { defaultView: Window & typeof globalThis };
  // No listeners of its own: the layer listens on a document, never on a window.
  const view = { document: doc } as unknown as Window & typeof globalThis;
  doc.defaultView = view;
  const node = { nodeType: 1, ownerDocument: doc, closest: () => null } as unknown as Node;
  return {
    doc,
    view,
    node,
    click: () => {
      const event = { target: node, defaultPrevented: false } as unknown as Event;
      for (const listener of [...clicks]) listener(event);
    },
    listeners: () => clicks.length,
  };
}

const opened: Array<() => void> = [];
/** Each surface's removal, by what `openIn` returned for it. */
const removals = new WeakMap<DismissBy[], () => void>();
afterEach(() => {
  for (const remove of opened.splice(0)) remove();
});

/** One surface open in `win` through its real entry, drawn on an element that holds nothing of the window's. */
function openIn(win: FakeWindow, surface: ArtifactDismissSurface, options: { removeOnClose?: boolean } = {}) {
  const closes: DismissBy[] = [];
  const element = { matches: () => false, querySelector: () => null, contains: () => false } as unknown as Element;
  let remove = () => {};
  const entry = surfaceEntry({
    current: {
      surface,
      mark: MARK,
      element: () => element,
      close: (by) => {
        if (by !== "closed") closes.push(by);
        if (options.removeOnClose) remove();
      },
    },
  });
  const removal = openDismissable(entry, win.doc);
  let removed = false;
  remove = () => {
    if (!removed) removal();
    removed = true;
  };
  opened.push(remove);
  removals.set(closes, remove);
  return closes;
}

const pageLeave = (win: FakeWindow, kind: "press" | "escape") => emitExternalLeave({ area: "artifact-frame", kind, host: null, view: win.view });

describe("one dismissal layer per window", () => {
  it("a card opening in one window leaves the other window's card open", () => {
    const main = fakeWindow();
    const other = fakeWindow();
    const mainCard = openIn(main, "thread-card");
    openIn(other, "thread-card");
    assert.deepEqual(mainCard, [], "one card at a time is within a window");
  });

  it("Raft's Esc closes the card on top of its own window's layer", () => {
    const main = fakeWindow();
    const other = fakeWindow();
    const otherCard = openIn(other, "thread-card");
    const mainCard = openIn(main, "thread-card");
    assert.equal(escapeTopCard({ target: other.node, defaultPrevented: false } as unknown as Event), true);
    assert.deepEqual(otherCard, ["escape"], "the Esc's window");
    assert.deepEqual(mainCard, [], "never another window's, opened later");
  });

  it("an Esc in one window's Artifact page closes only what is open in that window", () => {
    const main = fakeWindow();
    const other = fakeWindow();
    const mainCard = openIn(main, "thread-card");
    const otherCard = openIn(other, "thread-card");
    assert.equal(pageLeave(main, "escape"), true);
    assert.deepEqual(mainCard, ["externalEscape"]);
    assert.deepEqual(otherCard, []);
  });

  it("a press in one window's Artifact page closes only that window's cards and boxes", () => {
    const main = fakeWindow();
    const other = fakeWindow();
    const mainCard = openIn(main, "thread-card");
    const otherBox = openIn(other, "inline-box");
    pageLeave(main, "press");
    assert.deepEqual(mainCard, ["externalPress"]);
    assert.deepEqual(otherBox, [], "another window's empty Reply box stays");
  });

  it("a click in one window closes only what is drawn in that window's flow", () => {
    const main = fakeWindow();
    const other = fakeWindow();
    const mainCard = openIn(main, "margin-thread-card");
    const otherCard = openIn(other, "attachment-thread-card");
    other.click();
    assert.deepEqual(otherCard, ["press"]);
    assert.deepEqual(mainCard, []);
  });

  it("a document is listened to once while anything is open in it, and no longer after", () => {
    const main = fakeWindow();
    const card = openIn(main, "margin-thread-card");
    const box = openIn(main, "inline-box");
    assert.equal(main.listeners(), 1, "one click listener for the document");
    removals.get(card)!();
    assert.equal(main.listeners(), 1, "still something open");
    removals.get(box)!();
    assert.equal(main.listeners(), 0, "unwired after its last surface closes");
  });

  it("the same-marker guard is the window's whose page was pressed", () => {
    const main = fakeWindow();
    const other = fakeWindow();
    openIn(main, "thread-card");
    openIn(other, "thread-card");
    pageLeave(main, "press");
    assert.equal(sameMarkAgain(MARK, other.doc), false, "another window's marker isn't that press");
    assert.equal(sameMarkAgain(MARK, main.doc), true, "the pressed window's marker stays closed");
  });

  it("after the last card closes on a blank-ground press, pressing the same marker within 600 ms reopens it without clearing another window's guard", () => {
    vi.useFakeTimers();
    try {
      const main = fakeWindow();
      const other = fakeWindow();
      const mainCard = openIn(main, "thread-card", { removeOnClose: true });
      const otherCard = openIn(other, "thread-card", { removeOnClose: true });

      // Blank-ground presses in both windows close and unmount both cards (zero surfaces left open).
      pageLeave(main, "press");
      pageLeave(other, "press");
      assert.deepEqual(mainCard, ["externalPress"]);
      assert.deepEqual(otherCard, ["externalPress"]);

      // 600 ms later (< SAME_MARK_MS = 1000 ms), the person clicks the marker in `main` (`press` then `activated`).
      vi.advanceTimersByTime(600);
      pageLeave(main, "press");
      assert.equal(sameMarkAgain(MARK, main.doc), false, "main's marker press is heard and reopens its card");
      assert.equal(sameMarkAgain(MARK, other.doc), true, "other window's guard was not cleared by main's press");
    } finally {
      vi.useRealTimers();
    }
  });

  it("pressing an open card's own marker closes it and keeps it closed in both blur-first (Firefox) and press-first (Chromium) orders", () => {
    vi.useFakeTimers();
    try {
      const main = fakeWindow();

      // Firefox order: window blur closes and unmounts the card first, then `press`, then `activated`.
      const ffCard = openIn(main, "thread-card", { removeOnClose: true });
      dismissLayerOf(main.doc).externalBlur({ type: "blur" } as Event);
      assert.deepEqual(ffCard, ["externalPress"], "blur closed and unmounted the card");
      vi.advanceTimersByTime(15);
      pageLeave(main, "press");
      assert.equal(sameMarkAgain(MARK, main.doc), true, "Firefox: stays closed on `activated`");

      // Chromium order: `press` closes and unmounts the card first, then window blur, then `activated`.
      const crCard = openIn(main, "thread-card", { removeOnClose: true });
      pageLeave(main, "press");
      assert.deepEqual(crCard, ["externalPress"], "press closed and unmounted the card");
      vi.advanceTimersByTime(15);
      dismissLayerOf(main.doc).externalBlur({ type: "blur" } as Event);
      assert.equal(sameMarkAgain(MARK, main.doc), true, "Chromium: stays closed on `activated`");
    } finally {
      vi.useRealTimers();
    }
  });
});
