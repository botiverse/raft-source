import "../../../../tests/helpers/domSetup";
import assert from "node:assert/strict";
import { registerComposerFocusTarget } from "../../../components/message/composerFocusRequest";
import { completeComposerHandoff, handOffFocusToComposer, resetComposerHandoff } from "../searchComposerHandoff";

// #triage:#579: a hit opened from the ⌘K search overlay hands focus to the
// composer's field of the conversation it opens, once the overlay is gone,
// also when that conversation was already on screen (its autofocus does not
// run again) and for a thread whose composer is drawn after the channel's.

const originalMatchMedia = window.matchMedia;
const cleanups: Array<() => void> = [];

function pointer(hover: boolean) {
  window.matchMedia = ((query: string) => ({
    matches: hover && query.includes("hover: hover"),
    media: query, onchange: null,
    addListener() {}, removeListener() {}, addEventListener() {}, removeEventListener() {}, dispatchEvent: () => false,
  })) as typeof window.matchMedia;
}

function composer(channelId: string): HTMLTextAreaElement {
  const frame = document.createElement("div");
  frame.tabIndex = -1;
  const field = document.createElement("textarea");
  frame.append(field);
  document.body.append(frame);
  cleanups.push(registerComposerFocusTarget(channelId, () => frame));
  return field;
}

function nextFrame(): Promise<void> {
  return new Promise((resolve) => window.requestAnimationFrame(() => resolve()));
}

function focusedIs(el: Element): boolean {
  return document.activeElement === el;
}

beforeEach(() => { pointer(true); });
afterEach(() => {
  vi.restoreAllMocks();
  resetComposerHandoff();
  window.matchMedia = originalMatchMedia;
  for (const cleanup of cleanups.splice(0)) cleanup();
  (document.activeElement as HTMLElement | null)?.blur?.();
  document.body.replaceChildren();
});

test("a hit in the conversation already on screen focuses its composer's field after the overlay closes", async () => {
  const field = composer("c1");
  handOffFocusToComposer("c1");
  completeComposerHandoff(true);
  await nextFrame();
  assert.equal(focusedIs(field), true);
});

test("a thread hit moves focus from the channel's composer to the thread's once that is drawn", async () => {
  const channelField = composer("c1");
  channelField.focus();
  handOffFocusToComposer("t1");
  completeComposerHandoff(true);
  await nextFrame();
  const threadField = composer("t1");
  assert.equal(focusedIs(threadField), true);
});

test("Esc or the scrim (not opened) leaves focus alone", async () => {
  const field = composer("c1");
  handOffFocusToComposer("c1");
  completeComposerHandoff(false);
  await nextFrame();
  assert.equal(focusedIs(field), false);
});

test("a press of the person's own before the composer is drawn keeps focus where they put it", async () => {
  const other = document.createElement("input");
  document.body.append(other);
  handOffFocusToComposer("c2");
  completeComposerHandoff(true);
  await nextFrame();
  other.dispatchEvent(new window.Event("pointerdown", { bubbles: true }));
  other.focus();
  const field = composer("c2");
  assert.equal(focusedIs(field), false);
  assert.equal(focusedIs(other), true);
});

test("a touch screen keeps the composer's own rule (no keyboard popped)", async () => {
  pointer(false);
  const field = composer("c1");
  handOffFocusToComposer("c1");
  completeComposerHandoff(true);
  await nextFrame();
  assert.equal(focusedIs(field), false);
});

test("a hand-off older than the overlay's close (no overlay followed it) does nothing", async () => {
  const field = composer("c1");
  const now = Date.now();
  const clock = vi.spyOn(Date, "now").mockReturnValue(now);
  handOffFocusToComposer("c1");
  clock.mockReturnValue(now + 5_000);
  completeComposerHandoff(true);
  await nextFrame();
  assert.equal(focusedIs(field), false);
});

test("an overlay that opens drops a hand-off left by a search without one", async () => {
  const field = composer("c1");
  handOffFocusToComposer("c1");
  resetComposerHandoff();
  completeComposerHandoff(true);
  await nextFrame();
  assert.equal(focusedIs(field), false);
});

test("typing in the channel's composer before the thread's is drawn keeps focus there", async () => {
  const channelField = composer("c1");
  channelField.focus();
  handOffFocusToComposer("t1");
  completeComposerHandoff(true);
  await nextFrame();
  channelField.dispatchEvent(new window.KeyboardEvent("keydown", { key: "a", bubbles: true }));
  const threadField = composer("t1");
  assert.equal(focusedIs(threadField), false);
  assert.equal(focusedIs(channelField), true);
});

test("a thread composer drawn under a pending id answers once its real id registers", async () => {
  composer("c1").focus();
  handOffFocusToComposer("t1");
  completeComposerHandoff(true);
  await nextFrame();
  const pendingField = composer("pending-thread:k");
  assert.equal(focusedIs(pendingField), false);
  const threadField = composer("t1");
  assert.equal(focusedIs(threadField), true);
});
