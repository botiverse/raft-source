import assert from "node:assert/strict";

import { createDismissLayer, SAME_MARK_MS } from "../src/apps/artifacts/artifactDismissLayer";
import type { Dismissable, DismissBy, DismissLayer } from "../src/apps/artifacts/artifactDismissLayer";
import {
  ARTIFACT_DISMISS_SURFACES,
  bubbleSurface,
  dismissPolicy,
  draftViewSurface,
  selectionSurface,
  surfaceEntry,
} from "../src/apps/artifacts/artifactDismissSurfaces";
import type { ArtifactDismissSurface } from "../src/apps/artifacts/artifactDismissSurfaces";
import { dismissalHearsLeave } from "../src/apps/artifacts/artifactPageSignals";
import type { ExternalLeave } from "../src/utils/externalLeave";

// How every Artifact comment card and box goes away (artifactDismissLayer), for every surface in
// ARTIFACT_DISMISS_SURFACES. xxchan (#proj-workspace:31cc7fb8): comment cards that wouldn't go
// away on a press in the page, because hearing it was an opt-in flag left off (#16228). An external
// press now closes every empty surface but those that name a reason.
//
// EXPECTED is written out here, apart from the registry: the registry must equal it, so a changed
// policy (a Reply box that a press closes over typed words, a card that stops hearing presses)
// fails until this table is changed with it, in review. A surface added to the registry without
// a row fails too. The behaviour cases then drive the real layer with the real entry
// (`surfaceEntry`, what useDismissable puts on it) for every surface.

const SURFACES = Object.keys(ARTIFACT_DISMISS_SURFACES) as ArtifactDismissSurface[];
const TYPED = "[data-artifact-typed]";
const MARK = "mark-1";

interface Expected {
  card: boolean;
  mark: boolean;
  presses: boolean;
  /** An external press closes it while empty (the default), or not (an opt-out with a reason, or no presses at all). */
  externalPress: boolean;
  inFlow: boolean;
  pressKeepsWords: boolean;
}

const EXPECTED: Record<string, Expected> = {
  "thread-card": { card: true, mark: true, presses: true, externalPress: true, inFlow: false, pressKeepsWords: false },
  "margin-thread-card": { card: true, mark: true, presses: true, externalPress: true, inFlow: true, pressKeepsWords: false },
  "compose-card": { card: true, mark: false, presses: true, externalPress: true, inFlow: false, pressKeepsWords: false },
  "selection-composer": { card: true, mark: false, presses: true, externalPress: true, inFlow: false, pressKeepsWords: true },
  "selection-bar": { card: true, mark: false, presses: true, externalPress: true, inFlow: true, pressKeepsWords: true },
  "page-button-box": { card: true, mark: false, presses: true, externalPress: true, inFlow: false, pressKeepsWords: false },
  "draft-view": { card: true, mark: true, presses: true, externalPress: true, inFlow: false, pressKeepsWords: false },
  sheet: { card: true, mark: false, presses: true, externalPress: false, inFlow: false, pressKeepsWords: true },
  "inline-box": { card: false, mark: false, presses: true, externalPress: true, inFlow: true, pressKeepsWords: false },
  "attachment-thread-card": { card: true, mark: false, presses: true, externalPress: true, inFlow: true, pressKeepsWords: false },
  "attachment-compose-card": { card: true, mark: false, presses: true, externalPress: true, inFlow: true, pressKeepsWords: false },
  "find-bar": { card: false, mark: false, presses: false, externalPress: false, inFlow: false, pressKeepsWords: false },
};

const expected = (surface: ArtifactDismissSurface): Expected => {
  const row = EXPECTED[surface];
  assert.ok(row, `${surface}: no row in EXPECTED`);
  return row;
};
const withFlag = (flag: keyof Expected, value = true) => SURFACES.filter((surface) => dismissPolicyFlag(surface, flag) === value).sort();
function dismissPolicyFlag(surface: ArtifactDismissSurface, flag: keyof Expected): boolean {
  const policy = dismissPolicy(surface);
  if (flag === "externalPress") return policy.presses && policy.externalPress?.close !== false;
  return policy[flag];
}

interface Opened {
  entry: Dismissable;
  closes: DismissBy[];
  type: (typed: boolean) => void;
  remove: () => void;
}

/** A node of Raft's document outside every surface, as a click's target. */
const outside = { nodeType: 1, closest: () => null };
const event = (init: { defaultPrevented?: boolean } = {}) => ({ target: outside, defaultPrevented: init.defaultPrevented ?? false }) as unknown as Event;

/** One surface opened on `layer` through its real entry (`surfaceEntry`), drawn on a fake element that may hold typed words. */
function open(layer: DismissLayer, surface: ArtifactDismissSurface, options: { removeOnClose?: boolean } = {}): Opened {
  let typed = false;
  const closes: DismissBy[] = [];
  let remove = () => {};
  const element = {
    matches: () => false,
    querySelector: (selector: string) => (selector === TYPED && typed ? {} : null),
    contains: (node: unknown) => node === element,
  } as unknown as Element;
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
  remove = layer.add(entry);
  return { entry, closes, type: (next) => { typed = next; }, remove };
}

/** A press outside it in Raft: the layer's own click for what is in the page's flow, a Popover's or sheet's `outside-press` otherwise. */
function pressOutside(layer: DismissLayer, opened: Opened) {
  if (opened.entry.inFlow) layer.press(event());
  else layer.signal(opened.entry, "press", event());
}

/** Raft's own Esc: the surface's handler for the card on top, the box's own handler otherwise. */
function raftEscape(layer: DismissLayer, opened: Opened, init: { defaultPrevented?: boolean } = {}) {
  return opened.entry.card ? layer.escape(event(init)) : layer.signal(opened.entry, "escape", event(init));
}

const hearsPresses = (surface: ArtifactDismissSurface) => expected(surface).presses;
const hearsExternalPress = (surface: ArtifactDismissSurface) => expected(surface).externalPress;

describe("the registry", () => {
  it("is the table written out here, surface for surface", () => {
    assert.deepEqual(SURFACES.slice().sort(), Object.keys(EXPECTED).sort(), "a surface and its row come together");
    for (const surface of SURFACES) {
      const actual = Object.fromEntries((Object.keys(EXPECTED[surface]) as Array<keyof Expected>).map((flag) => [flag, dismissPolicyFlag(surface, flag)]));
      assert.deepEqual(actual, expected(surface), surface);
    }
  });

  it("has exactly the agreed exceptions", () => {
    assert.deepEqual(withFlag("pressKeepsWords"), ["selection-bar", "selection-composer", "sheet"], "a press closes it over typed words (its close keeps them)");
    assert.deepEqual(withFlag("presses", false), ["find-bar"], "no press reaches it");
    assert.deepEqual(withFlag("externalPress", false), ["find-bar", "sheet"], "an external press leaves it");
    const optedOut = SURFACES.filter((surface) => dismissPolicy(surface).externalPress?.close === false);
    assert.deepEqual(optedOut, ["sheet"], "only a surface that hears presses opts out by name");
    for (const surface of optedOut) {
      const external = dismissPolicy(surface).externalPress;
      assert.ok(external && !external.close && external.reason.trim().length > 0, `${surface}: an opt-out needs a reason`);
    }
  });

  it("is what each component picks", () => {
    assert.equal(bubbleSurface(false, "t1", false), "thread-card");
    assert.equal(bubbleSurface(false, "t1", true), "margin-thread-card");
    assert.equal(bubbleSurface(false, null, false), "compose-card");
    assert.equal(bubbleSurface(true, "t1", false), "sheet");
    assert.equal(bubbleSurface(true, null, false), "sheet");
    assert.equal(selectionSurface(false, true), "selection-composer");
    assert.equal(selectionSurface(false, false), "page-button-box");
    assert.equal(selectionSurface(true, true), "sheet");
    assert.equal(selectionSurface(true, false), "sheet");
    assert.equal(selectionSurface(true, true, true), "selection-bar");
    assert.equal(selectionSurface(false, true, true), "selection-bar");
    assert.equal(draftViewSurface(false), "draft-view");
    assert.equal(draftViewSurface(true), "sheet");
  });
});

// The guard that keeps a card closed when the press that closed it was on its own marker must not
// outlive a close or an open by the keyboard. Closing a card by Esc can move the focus into the
// page's frame (back to the card's marker), which a Popover of Raft's hears as a press there (its
// window's blur), re-entering the layer with that same card: the record made then swallowed the
// person's next press on that marker.
describe("the same-marker guard after the keyboard", () => {
  let layer: DismissLayer;
  beforeEach(() => {
    layer = createDismissLayer(() => 0);
  });

  /** A card for MARK whose close by Esc moves the focus into the page's frame, heard as this window's blur while it is still on the layer. */
  function openBlurringOnEsc(surface: ArtifactDismissSurface) {
    const closes: DismissBy[] = [];
    const element = { matches: () => false, querySelector: () => null, contains: () => false } as unknown as Element;
    const entry = surfaceEntry({
      current: {
        surface,
        mark: MARK,
        element: () => element,
        close: (by) => {
          if (by !== "closed") closes.push(by);
          if (by === "escape") layer.externalBlur(event());
        },
      },
    });
    layer.add(entry);
    return { entry, closes };
  }

  it.each(["thread-card", "draft-view"] as const)("%s: closed by Raft's Esc, its marker's next press opens it", (surface) => {
    const { closes } = openBlurringOnEsc(surface);
    assert.equal(layer.escape(event()), true);
    assert.equal(closes[0], "escape");
    assert.equal(layer.sameMarkAgain(MARK), false, "the marker's `activated` is a press of its own");
  });

  it("margin-thread-card: closed by its own Esc handler, its marker's next press opens it", () => {
    const { entry, closes } = openBlurringOnEsc("margin-thread-card");
    assert.equal(layer.signal(entry, "escape", event()), true);
    assert.equal(closes[0], "escape");
    assert.equal(layer.sameMarkAgain(MARK), false);
  });

  it("a card opened again (by the keyboard: no press in the page first) forgets the press that closed it", () => {
    open(layer, "thread-card");
    layer.externalPress();
    open(layer, "thread-card");
    assert.equal(layer.sameMarkAgain(MARK), false, "Enter on its marker afterwards is heard");
  });

  it("still keeps closed the card whose own marker the press was on", () => {
    open(layer, "thread-card");
    layer.externalPress();
    assert.equal(layer.sameMarkAgain(MARK), true);
  });
});

// One press in the page is heard twice when the focus comes from Raft's document: as the page's
// own report (`externalPress`, Porthole's `onPress`), and as this window's blur, which a raft-ui
// Popover takes as a press outside it (`externalBlur`, raft-design #1405). Either can come first.
describe("one press in the page, heard as the page's report and as this window's blur", () => {
  let now = 0;
  let layer: DismissLayer;
  beforeEach(() => {
    now = 0;
    layer = createDismissLayer(() => now);
  });

  it("the report first: the blur after it (a slow close render later) is the same press, and a later card still closes on a blur", () => {
    const opened = open(layer, "thread-card");
    layer.externalPress();
    now += 500;
    layer.externalBlur(event());
    assert.deepEqual(opened.closes, ["externalPress"], "closed once, by the report");
    assert.equal(layer.sameMarkAgain(MARK), true, "the record of the card it closed is kept for its marker's word");
    opened.remove();

    const next = open(layer, "thread-card", { removeOnClose: true });
    layer.externalBlur(event());
    assert.deepEqual(next.closes, ["externalPress"]);
    assert.equal(layer.sameMarkAgain(MARK), true);
  });

  it("the blur first: the report after it (a slow close render later) is the same press", () => {
    const opened = open(layer, "thread-card");
    layer.externalBlur(event());
    now += 500;
    layer.externalPress();
    assert.deepEqual(opened.closes, ["externalPress"], "closed once, by the blur");
    assert.equal(layer.sameMarkAgain(MARK), true);
  });

  it("one blur said by two open Popovers is heard once", () => {
    const opened = open(layer, "thread-card");
    const blur = event();
    layer.externalBlur(blur);
    layer.externalBlur(blur);
    now += 300;
    layer.externalPress();
    assert.deepEqual(opened.closes, ["externalPress"], "the card still on the layer is closed once, by neither Popover's word nor the report again");
    assert.equal(layer.sameMarkAgain(MARK), true);
  });

  it("only one report is the blur's own press: the next press, on that marker, opens its card at once", () => {
    // Press 1, on blank ground in the page: the blur and the report, no `activated`.
    open(layer, "thread-card", { removeOnClose: true });
    layer.externalBlur(event());
    now += 200;
    layer.externalPress();
    // Press 2 (10 ms later, well within SAME_MARK_MS), on the marker, the focus already in the frame.
    now += 10;
    layer.externalPress();
    assert.equal(layer.sameMarkAgain(MARK), false);
  });

  it("two reports are two presses", () => {
    open(layer, "thread-card", { removeOnClose: true });
    layer.externalPress();
    now += 10;
    layer.externalPress();
    assert.equal(layer.sameMarkAgain(MARK), false);
  });

  it("a card opening ends the pairing, so a report closes the card just opened", () => {
    open(layer, "thread-card", { removeOnClose: true });
    layer.externalBlur(event());
    now += 200;
    const second = open(layer, "thread-card", { removeOnClose: true });
    layer.externalPress();
    assert.deepEqual(second.closes, ["externalPress"]);
  });

  it("Raft's Esc ends the pairing with the record, so the next report closes what is still open", () => {
    const inline = open(layer, "inline-box", { removeOnClose: true });
    inline.type(true);
    const closes: DismissBy[] = [];
    let removeFirst = () => {};
    const element = { matches: () => false, querySelector: () => null, contains: () => false } as unknown as Element;
    const first = surfaceEntry({
      current: {
        surface: "thread-card",
        mark: MARK,
        element: () => element,
        close: (by) => {
          if (by !== "closed") closes.push(by);
          removeFirst();
          if (by === "escape") layer.externalBlur(event());
        },
      },
    });
    removeFirst = layer.add(first);

    assert.equal(layer.escape(event()), true);
    assert.deepEqual(closes, ["escape"]);
    inline.type(false);
    now += 200;
    layer.externalPress();
    assert.deepEqual(inline.closes, ["externalPress"]);
  });
});

// A blur no press comes with: the focus went into the page by Tab, or by a press in a frame inside
// the page, which the page does not report. The Popover card closes on it (raft-ui), and the layer
// waits for that press's report no longer than for a marker's word (SAME_MARK_MS).
describe("this window's blur with no press reported after it", () => {
  let now = 0;
  let layer: DismissLayer;
  beforeEach(() => {
    now = 0;
    layer = createDismissLayer(() => now);
  });

  it("closes the card, and a later press on that card's marker opens it again", () => {
    const opened = open(layer, "thread-card", { removeOnClose: true });
    layer.externalBlur(event());
    assert.deepEqual(opened.closes, ["externalPress"]);
    now += SAME_MARK_MS;
    layer.externalPress();
    assert.equal(layer.sameMarkAgain(MARK), false, "that press is its own, not the blur's");
  });

  it("is not waited on by a later press: that press closes what is open, and pairs with its own blur", () => {
    // A card holding typed words stays through the blur that closes the empty one beside it.
    const kept = open(layer, "thread-card");
    kept.type(true);
    const empty = open(layer, "draft-view", { removeOnClose: true });
    layer.externalBlur(event());
    assert.deepEqual(empty.closes, ["externalPress"]);
    assert.deepEqual(kept.closes, []);

    // Long after, its words gone, a press in the page (the focus back in Raft meanwhile, by the
    // keyboard): the report, then that press's own blur, the card still on the layer.
    now += SAME_MARK_MS;
    kept.type(false);
    layer.externalPress();
    assert.deepEqual(kept.closes, ["externalPress"], "the report is a press of its own, not the old blur's");
    layer.externalBlur(event());
    assert.deepEqual(kept.closes, ["externalPress"], "closed once: the blur is that report's press");
    assert.equal(layer.sameMarkAgain(MARK), true, "and its marker, pressed, leaves it closed");
  });

  it("is still the press of a report that comes within SAME_MARK_MS", () => {
    open(layer, "thread-card", { removeOnClose: true });
    layer.externalBlur(event());
    now += SAME_MARK_MS - 1;
    layer.externalPress();
    assert.equal(layer.sameMarkAgain(MARK), true);
  });
});

describe("what the layer hears of an external leave", () => {
  const frameIn = (artifact: boolean) => ({ closest: (selector: string) => (artifact && selector === "[data-artifact-frame]" ? {} : null) }) as unknown as Element;
  const browserIn = (native: boolean) => ({ closest: (selector: string) => (native && selector === "[data-native-browser]" ? {} : null) }) as unknown as Element;
  const leave = (init: Partial<ExternalLeave>): ExternalLeave => ({ area: "artifact-frame", kind: "press", host: null, view: {} as Window, ...init });

  it("takes the Artifact's page, presses in Desktop's native browser view, and nothing else", () => {
    assert.equal(dismissalHearsLeave(leave({ host: frameIn(true) })), true, "a press from an Artifact's frame");
    assert.equal(dismissalHearsLeave(leave({ kind: "escape", host: frameIn(true) })), true, "Esc from an Artifact's frame");
    assert.equal(dismissalHearsLeave(leave({ kind: "escape" })), true, "no frame named (`cancelled`)");
    assert.equal(dismissalHearsLeave(leave({ host: frameIn(false) })), false, "another iframe (a PDF, a preview)");
    assert.equal(dismissalHearsLeave(leave({ area: "native-browser", kind: "press", host: browserIn(true) })), true, "a press in Desktop's native browser view");
    assert.equal(dismissalHearsLeave(leave({ area: "native-browser", kind: "press", host: browserIn(false) })), false, "native-browser naming an unrelated element");
    assert.equal(dismissalHearsLeave(leave({ area: "native-browser", kind: "escape", host: browserIn(true) })), false, "native-browser Esc stays with the browser page");
  });
});

describe.each(SURFACES)("%s", (surface) => {
  let now = 0;
  let layer: DismissLayer;
  beforeEach(() => {
    now = 0;
    layer = createDismissLayer(() => now);
  });

  it("closes on a press outside in Raft while empty (unless it hears no presses)", () => {
    const opened = open(layer, surface);
    assert.equal(opened.entry.inFlow, expected(surface).inFlow, "drawn in the flow: the layer's own click");
    pressOutside(layer, opened);
    assert.deepEqual(opened.closes, hearsPresses(surface) ? ["press"] : []);
  });

  it("closes on an external press while empty, unless it opts out", () => {
    const opened = open(layer, surface);
    layer.externalPress();
    assert.deepEqual(opened.closes, hearsExternalPress(surface) ? ["externalPress"] : []);
  });

  it("closes on an external Esc while empty", () => {
    const opened = open(layer, surface);
    assert.equal(layer.externalEscape(), true);
    assert.deepEqual(opened.closes, ["externalEscape"]);
  });

  it("closes on Raft's Esc while empty", () => {
    const opened = open(layer, surface);
    assert.equal(raftEscape(layer, opened), true);
    assert.deepEqual(opened.closes, ["escape"]);
  });

  it("with typed words, only Raft's Esc closes it (a press too where closing keeps the words)", () => {
    const opened = open(layer, surface);
    opened.type(true);
    const keeps = expected(surface).pressKeepsWords;
    pressOutside(layer, opened);
    assert.deepEqual(opened.closes, hearsPresses(surface) && keeps ? ["press"] : [], "a press outside in Raft");
    opened.closes.length = 0;
    layer.externalPress();
    assert.deepEqual(opened.closes, hearsExternalPress(surface) && keeps ? ["externalPress"] : [], "an external press");
    opened.closes.length = 0;
    assert.equal(layer.externalEscape(), true, "an external Esc is its to answer");
    assert.deepEqual(opened.closes, [], "an external Esc never closes typed words");
    assert.equal(raftEscape(layer, opened), true);
    assert.deepEqual(opened.closes, ["escape"], "Raft's Esc closes it, the words kept by its close");
  });

  it("ignores an Esc something inside already took", () => {
    const opened = open(layer, surface);
    assert.equal(raftEscape(layer, opened, { defaultPrevented: true }), false);
    assert.deepEqual(opened.closes, []);
  });

  it("is one card at a time (a card holding typed words stays)", () => {
    const first = open(layer, surface);
    open(layer, "thread-card");
    assert.deepEqual(first.closes, expected(surface).card ? ["replaced"] : [], "another card opening");
    const held = open(layer, surface);
    held.type(true);
    open(layer, "draft-view");
    assert.deepEqual(held.closes, [], "typed words keep it open");
  });

  it("stays closed when the external press that closed it was on its own marker", () => {
    const opened = open(layer, surface);
    layer.externalPress();
    const guarded = hearsExternalPress(surface) && expected(surface).mark;
    assert.equal(layer.sameMarkAgain(MARK), guarded, "the marker's `activated` from that press");
    assert.equal(layer.sameMarkAgain(MARK), false, "once");
    if (!guarded) return;
    assert.deepEqual(opened.closes, ["externalPress"]);
    const again = open(layer, surface);
    layer.externalPress();
    now += SAME_MARK_MS;
    assert.equal(layer.sameMarkAgain(MARK), false, "a later `activated` is a press of its own");
    assert.deepEqual(again.closes, ["externalPress"]);
  });
});
