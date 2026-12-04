import assert from "node:assert/strict";
import {
  addSidebarSelectionKey,
  extendSidebarSelection,
  isSidebarSelecting,
  orderedSidebarSelection,
  SIDEBAR_SELECTION_OFF,
  sidebarRowClickIntent,
  sidebarSectionSelection,
  sidebarSelectionForServer,
  sidebarSelectionRun,
  sidebarVisibleRowOrder,
  startSidebarSelection,
  toggleSidebarSectionSelection,
  toggleSidebarSelectionKey,
} from "../src/features/sidebar/selection/sidebarSelection";

// The sidebar's multi-select mode as data (task #376): what is ticked, where a
// Shift-click's run starts, and what a click on a row means.

const SECTIONS = [
  { rows: ["channel:pinned-1"], collapsed: false },
  { rows: ["channel:gtm-1", "channel:gtm-2"], collapsed: true },
  { rows: ["channel:a", "channel:b", "channel:c", "channel:d"], collapsed: false },
  { rows: ["channel:dm-1", "agent:nova"], collapsed: false },
];
const ORDER = sidebarVisibleRowOrder(SECTIONS);
const keys = (state: { keys: ReadonlySet<string> }) => [...state.keys].sort();
const plain = { button: 0, metaKey: false, ctrlKey: false, shiftKey: false, altKey: false };

test("the rows on screen are the open sections' rows, top to bottom", () => {
  assert.deepEqual(ORDER, ["channel:pinned-1", "channel:a", "channel:b", "channel:c", "channel:d", "channel:dm-1", "agent:nova"]);
});

test("starting from a row ticks it; starting from a section ticks nothing", () => {
  const fromRow = startSidebarSelection("server-1", "channel:b");
  assert.equal(isSidebarSelecting(fromRow), true);
  assert.deepEqual(keys(fromRow), ["channel:b"]);
  assert.equal(fromRow.anchor, "channel:b");
  assert.equal(fromRow.origin, "channel:b");
  const fromSection = startSidebarSelection("server-1", null, "channel:a");
  assert.equal(isSidebarSelecting(fromSection), true);
  assert.deepEqual(keys(fromSection), []);
  assert.equal(fromSection.anchor, null);
  assert.equal(fromSection.origin, "channel:a", "focus still has a row to go back to");
});

test("a click ticks a row and clears it again, and moves the run's start", () => {
  let state = startSidebarSelection("server-1", "channel:a");
  state = toggleSidebarSelectionKey(state, "channel:c");
  assert.deepEqual(keys(state), ["channel:a", "channel:c"]);
  assert.equal(state.anchor, "channel:c");
  state = toggleSidebarSelectionKey(state, "channel:a");
  assert.deepEqual(keys(state), ["channel:c"]);
  assert.equal(state.anchor, "channel:a");
  assert.equal(state.origin, "channel:a", "where the selection started stays");
  assert.equal(toggleSidebarSelectionKey(SIDEBAR_SELECTION_OFF, "channel:a"), SIDEBAR_SELECTION_OFF, "nothing ticks outside the mode");
});

test("a Shift-click ticks the run from the row toggled last, in the order on screen, either way", () => {
  assert.deepEqual(sidebarSelectionRun(ORDER, "channel:b", "channel:dm-1"), ["channel:b", "channel:c", "channel:d", "channel:dm-1"]);
  assert.deepEqual(sidebarSelectionRun(ORDER, "channel:dm-1", "channel:b"), ["channel:b", "channel:c", "channel:d", "channel:dm-1"]);
  assert.deepEqual(sidebarSelectionRun(ORDER, null, "channel:b"), ["channel:b"]);
  assert.deepEqual(sidebarSelectionRun(ORDER, "channel:gone", "channel:b"), ["channel:b"], "a start that left the screen gives just the row");

  // Shift-click enters with the row; the second Shift-click selects the run to it.
  let state = startSidebarSelection("server-1", "channel:pinned-1");
  state = extendSidebarSelection(state, ORDER, "channel:b");
  assert.deepEqual(keys(state), ["channel:a", "channel:b", "channel:pinned-1"], "across sections, skipping the folded one's rows");
  assert.equal(state.anchor, "channel:b");
  // Rows ticked before stay ticked.
  state = toggleSidebarSelectionKey(state, "agent:nova");
  state = extendSidebarSelection(state, ORDER, "channel:d");
  assert.deepEqual(keys(state), ["agent:nova", "channel:a", "channel:b", "channel:d", "channel:dm-1", "channel:pinned-1"]);
});

test("Shift+arrow ticks the row it lands on and never clears one", () => {
  let state = startSidebarSelection("server-1", "channel:a");
  state = addSidebarSelectionKey(state, "channel:b");
  state = addSidebarSelectionKey(state, "channel:b");
  assert.deepEqual(keys(state), ["channel:a", "channel:b"]);
  assert.equal(state.anchor, "channel:b");
});

test("a section's box: all from none, clear from some or all", () => {
  const rows = SECTIONS[2].rows;
  let state = startSidebarSelection("server-1", "channel:dm-1");
  assert.equal(sidebarSectionSelection(state.keys, rows), "none");
  state = toggleSidebarSectionSelection(state, rows);
  assert.equal(sidebarSectionSelection(state.keys, rows), "all");
  assert.deepEqual(keys(state), ["channel:a", "channel:b", "channel:c", "channel:d", "channel:dm-1"], "other sections' rows stay");
  state = toggleSidebarSelectionKey(state, "channel:b");
  assert.equal(sidebarSectionSelection(state.keys, rows), "some");
  state = toggleSidebarSectionSelection(state, rows);
  assert.equal(sidebarSectionSelection(state.keys, rows), "none", "a partial selection is cleared, never swapped for everything");
  assert.deepEqual(keys(state), ["channel:dm-1"]);
  assert.equal(toggleSidebarSectionSelection(state, []), state, "an empty section changes nothing");
});

test("a selection is its server's: another server has none", () => {
  const state = toggleSidebarSelectionKey(startSidebarSelection("server-1", "channel:a"), "channel:b");
  assert.equal(sidebarSelectionForServer(state, "server-1"), state);
  const other = sidebarSelectionForServer(state, "server-2");
  assert.equal(other, SIDEBAR_SELECTION_OFF);
  assert.equal(isSidebarSelecting(other), false);
  assert.equal(other.keys.size, 0);
  assert.equal(sidebarSelectionForServer(state, undefined), SIDEBAR_SELECTION_OFF, "no server, no selection");
  assert.equal(sidebarSelectionForServer(SIDEBAR_SELECTION_OFF, null), SIDEBAR_SELECTION_OFF);
});

test("an action takes the ticked rows in the sidebar's order, folded sections' included; a row that is gone is not among them", () => {
  const ticked = new Set(["agent:nova", "channel:gtm-2", "channel:c", "channel:a", "channel:left-elsewhere"]);
  assert.deepEqual(orderedSidebarSelection(ticked, SECTIONS), ["channel:gtm-2", "channel:a", "channel:c", "agent:nova"]);
});

test("outside the mode only a plain Shift-click starts it", () => {
  assert.equal(sidebarRowClickIntent(plain, false, false), "open");
  assert.equal(sidebarRowClickIntent({ ...plain, shiftKey: true }, false, false), "enter");
  assert.equal(sidebarRowClickIntent({ ...plain, shiftKey: true, button: 1 }, false, false), "open");
  assert.equal(sidebarRowClickIntent({ ...plain, shiftKey: true, altKey: true }, false, false), "open");
});

test("⌘/Ctrl-click is Open in new window and never ticks a row, with or without ⌥ or Shift", () => {
  for (const selecting of [false, true]) {
    for (const reserved of [{ metaKey: true }, { ctrlKey: true }, { metaKey: true, altKey: true }, { ctrlKey: true, altKey: true }, { metaKey: true, shiftKey: true }]) {
      const intent = sidebarRowClickIntent({ ...plain, ...reserved }, selecting, false);
      assert.ok(intent === "open" || intent === "ignore", `${JSON.stringify(reserved)} selecting=${selecting} gave ${intent}`);
    }
  }
  // While selecting it opens only when it really opens a window; otherwise the row neither ticks nor navigates.
  assert.equal(sidebarRowClickIntent({ ...plain, metaKey: true }, true, true), "open");
  assert.equal(sidebarRowClickIntent({ ...plain, metaKey: true }, true, false), "ignore");
  assert.equal(sidebarRowClickIntent({ ...plain, metaKey: true }, false, false), "open", "outside the mode the row's own click is untouched");
});

test("while selecting a click ticks and a Shift-click extends: no click opens a row", () => {
  assert.equal(sidebarRowClickIntent(plain, true, false), "toggle");
  assert.equal(sidebarRowClickIntent({ ...plain, shiftKey: true }, true, false), "range");
  assert.equal(sidebarRowClickIntent({ ...plain, altKey: true }, true, false), "toggle");
});
