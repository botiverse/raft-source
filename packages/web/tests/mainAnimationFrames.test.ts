// #proj-workspace:#517: the Artifact window's ⋯ did nothing in macOS full screen. An object window's document is
// driven by the main page's code, whose requestAnimationFrame is the main page's: hidden behind the full-screen window
// (another Space), its frames stop, and Base UI opens a menu a frame after the press on its trigger. While the main
// page is hidden and an object window is visible, the main page's frames come from that window's
// (features/objectWindows/mainAnimationFrames.ts). The router on its own here; with the object-window store and a real
// menu in objectWindowStore.test.tsx.
import assert from "node:assert/strict";
import { vi } from "vitest";
import { createAnimationFrameRouter, FRAME_WATCHDOG_MS, ROUTED_FRAME_FIRST_ID } from "../src/features/objectWindows/mainAnimationFrames";
import type { FrameSourceWindow, MainFrames } from "../src/features/objectWindows/mainAnimationFrames";

/** A window whose frames come only when the test runs them. */
class FakeFrames {
  next = 1;
  readonly waiting = new Map<number, FrameRequestCallback>();
  request = (callback: FrameRequestCallback) => {
    const handle = this.next;
    this.next += 1;
    this.waiting.set(handle, callback);
    return handle;
  };
  cancel = (handle: number) => {
    this.waiting.delete(handle);
  };
  run(time: number) {
    const due = [...this.waiting.values()];
    this.waiting.clear();
    for (const callback of due) callback(time);
  }
}

function fakeMain(visible: () => boolean, now = 5_000) {
  const frames = new FakeFrames();
  const timers = new Map<number, { callback: () => void; ms: number }>();
  let nextTimer = 1;
  const main: MainFrames = {
    request: frames.request,
    cancel: frames.cancel,
    visible,
    now: () => now,
    later: (callback, ms) => {
      const handle = nextTimer;
      nextTimer += 1;
      timers.set(handle, { callback, ms });
      return handle;
    },
    cancelLater: (handle) => { timers.delete(handle as number); },
  };
  /** The main page's timers come due. */
  const elapse = () => {
    const due = [...timers.values()];
    timers.clear();
    for (const timer of due) timer.callback();
  };
  return { frames, main, timers, elapse };
}

function fakeWindow(state: { visibility: DocumentVisibilityState; closed?: boolean }) {
  const frames = new FakeFrames();
  const win: FrameSourceWindow = {
    get closed() { return state.closed === true; },
    document: { get visibilityState() { return state.visibility; } },
    requestAnimationFrame: frames.request,
    cancelAnimationFrame: frames.cancel,
  };
  return { frames, win };
}

test("with the main page visible, a frame is the main page's own, with its own timestamp", () => {
  const { frames: mainFrames, main } = fakeMain(() => true);
  const child = fakeWindow({ visibility: "visible" });
  const router = createAnimationFrameRouter(main, () => [child.win]);
  const seen: number[] = [];
  const id = router.request((time) => seen.push(time));
  assert.ok(id >= ROUTED_FRAME_FIRST_ID, "a routed id, never one a native requestAnimationFrame hands out");
  assert.equal(child.frames.waiting.size, 0);
  mainFrames.run(16);
  assert.deepEqual(seen, [16]);
});

test("with the main page hidden, a frame comes from the visible object window, on the main page's clock", () => {
  const { frames: mainFrames, main } = fakeMain(() => false, 7_000);
  const hiddenChild = fakeWindow({ visibility: "hidden" });
  const child = fakeWindow({ visibility: "visible" });
  const router = createAnimationFrameRouter(main, () => [hiddenChild.win, child.win]);
  const seen: number[] = [];
  router.request((time) => seen.push(time));
  assert.equal(mainFrames.waiting.size, 0, "not left on the hidden main page's frames");
  assert.equal(hiddenChild.frames.waiting.size, 0);
  child.frames.run(3);
  assert.deepEqual(seen, [7_000], "performance.now() of the main page, not the other document's timeline");
});

test("cancel cancels a frame wherever it waits", () => {
  let mainVisible = false;
  const { frames: mainFrames, main } = fakeMain(() => mainVisible);
  const child = fakeWindow({ visibility: "visible" });
  const router = createAnimationFrameRouter(main, () => [child.win]);
  const callback = vi.fn();
  router.cancel(router.request(callback));
  mainVisible = true;
  router.cancel(router.request(callback));
  child.frames.run(1);
  mainFrames.run(1);
  assert.equal(callback.mock.calls.length, 0);
  assert.equal(child.frames.waiting.size + mainFrames.waiting.size, 0);
});

test("a frame waiting on a window that stops ticking moves to the one that ticks", () => {
  let mainVisible = false;
  const childState: { visibility: DocumentVisibilityState; closed?: boolean } = { visibility: "visible" };
  const { frames: mainFrames, main } = fakeMain(() => mainVisible);
  const child = fakeWindow(childState);
  const router = createAnimationFrameRouter(main, () => [child.win]);
  const callback = vi.fn();
  router.request(callback);
  assert.equal(child.frames.waiting.size, 1);

  // The object window closed (or hid): its frame never comes, so the main page's waits instead.
  childState.closed = true;
  router.reroute();
  assert.equal(child.frames.waiting.size, 0);
  assert.equal(mainFrames.waiting.size, 1);
  mainFrames.run(9);
  assert.equal(callback.mock.calls.length, 1, "runs once");

  // The main page showing again takes back what waits on a window.
  childState.closed = false;
  router.request(callback);
  assert.equal(child.frames.waiting.size, 1);
  mainVisible = true;
  router.reroute();
  assert.equal(child.frames.waiting.size, 0);
  assert.equal(mainFrames.waiting.size, 1);
});

test("a frame a window never runs (destroyed without a pagehide) is asked for again once the watchdog comes due", () => {
  const childState: { visibility: DocumentVisibilityState; closed?: boolean } = { visibility: "visible" };
  const { frames: mainFrames, main, timers, elapse } = fakeMain(() => false);
  const child = fakeWindow(childState);
  const router = createAnimationFrameRouter(main, () => [child.win]);
  const callback = vi.fn();
  router.request(callback);
  assert.deepEqual([...timers.values()].map((timer) => timer.ms), [FRAME_WATCHDOG_MS]);

  // Gone without telling anyone: no reroute.
  childState.closed = true;
  elapse();
  assert.equal(mainFrames.waiting.size, 1, "the main page's own frame now");
  mainFrames.run(4);
  assert.equal(callback.mock.calls.length, 1);
  child.frames.run(5);
  assert.equal(callback.mock.calls.length, 1, "the lost frame, if it ever came, runs nothing");
  assert.equal(timers.size, 0, "no watchdog left");
});

test("a frame run in time leaves no watchdog behind", () => {
  const { main, timers } = fakeMain(() => false);
  const child = fakeWindow({ visibility: "visible" });
  const router = createAnimationFrameRouter(main, () => [child.win]);
  router.request(() => {});
  child.frames.run(1);
  assert.equal(timers.size, 0);
});

test("a native frame's id (from before the routing) is cancelled on the main page", () => {
  const { frames: mainFrames, main } = fakeMain(() => true);
  const router = createAnimationFrameRouter(main, () => []);
  const nativeId = mainFrames.request(() => {});
  router.cancel(nativeId);
  assert.equal(mainFrames.waiting.size, 0);
});
