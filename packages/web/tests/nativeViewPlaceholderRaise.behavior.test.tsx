// The overlay rule where the shell raises the page instead of hiding the view (#proj-desktop:#16 PR 3): the web cuts
// a hole in its own layers over the placeholder first (nativeViewHole.ts), asks for the raise once that is painted,
// and closes the hole only after the shell lowered the page again. Shells without `raisesPage` keep the still
// (nativeViewPlaceholderStill.behavior.test.tsx).
import assert from "node:assert/strict";
import { act, cleanup, renderHook } from "@testing-library/react";
import { afterEach, beforeEach, test, vi } from "vitest";

const overlay = vi.hoisted(() => ({ covered: false }));
vi.mock("../src/features/webPreview/webPreviewOverlays", () => ({ useOverlayCovers: () => overlay.covered }));

import { useNativeViewPlaceholder } from "../src/features/webPreview/useNativeViewPlaceholder";

let frames: Array<FrameRequestCallback> = [];
const realRequestAnimationFrame = globalThis.requestAnimationFrame;
let root: HTMLElement;

beforeEach(() => {
  overlay.covered = false;
  frames = [];
  globalThis.requestAnimationFrame = (callback: FrameRequestCallback) => frames.push(callback);
  root = document.createElement("div");
  root.id = "root";
  document.body.append(root);
});

afterEach(() => {
  cleanup();
  globalThis.requestAnimationFrame = realRequestAnimationFrame;
  root.remove();
  document.documentElement.removeAttribute("data-native-view-hole");
});

async function flush(): Promise<void> {
  await act(async () => {
    for (let i = 0; i < 5; i += 1) await Promise.resolve();
  });
}

async function runFrames(): Promise<void> {
  while (frames.length) {
    const pending = frames;
    frames = [];
    await act(async () => {
      for (const frame of pending) frame(0);
    });
    await flush();
  }
}

const holeOpen = () => document.documentElement.hasAttribute("data-native-view-hole");

function setup(options: { native?: boolean; covered?: boolean } = {}) {
  overlay.covered = options.covered === true;
  const element = document.createElement("div");
  element.getBoundingClientRect = () => ({ left: 400, top: 100, right: 700, bottom: 400, width: 300, height: 300, x: 400, y: 100, toJSON: () => ({}) }) as DOMRect;
  root.append(element);
  const calls: string[] = [];
  let lower: (() => void) | null = null;
  const view = {
    raisesPage: true as const,
    setBounds: () => {},
    setVisible: (visible: boolean, options?: { snapshot?: boolean; raise?: boolean }) => {
      calls.push(`setVisible:${visible}${options?.raise ? ":raise" : ""}${options?.snapshot === false ? ":no-snapshot" : ""}${holeOpen() ? " (hole)" : ""}`);
      // Showing resolves once main has lowered the page: held until `lowered()`.
      return visible ? new Promise<null>((resolve) => { lower = () => resolve(null); }) : Promise.resolve(null);
    },
    capture: async () => { calls.push("capture"); return "data:image/jpeg;base64,AAAA"; },
  };
  const hook = renderHook(({ native }) => useNativeViewPlaceholder({ current: element }, view, "", native), { initialProps: { native: options.native ?? true } });
  const lowered = async () => {
    lower?.();
    lower = null;
    await flush();
  };
  return { calls, hook, lowered, element };
}

test("covered: the hole is cut first, painted, then the page is raised; no still, nothing captured", async () => {
  const { calls, hook, lowered } = setup();
  await lowered();
  calls.length = 0;
  overlay.covered = true;
  hook.rerender({ native: true });
  await flush();
  assert.equal(holeOpen(), true, "cut while the view still lies above it");
  assert.match(root.style.cssText, /mask/, "#root is masked");
  assert.deepEqual(calls, [], "the raise waits for the hole to be painted");
  await runFrames();
  assert.deepEqual(calls, ["setVisible:false:raise (hole)"]);
  assert.equal(hook.result.current.snapshot, null);
  assert.equal(hook.result.current.covered, true);

  // Uncovered: the page goes down first; the hole closes only once it has.
  overlay.covered = false;
  hook.rerender({ native: true });
  await flush();
  assert.deepEqual(calls.slice(1), ["setVisible:true (hole)"]);
  assert.equal(holeOpen(), true, "still cut while the page may be above the view");
  await lowered();
  assert.equal(holeOpen(), false);
  assert.doesNotMatch(root.style.cssText, /mask/);
});

test("an overlay gone before the hole was painted never raises the page", async () => {
  const { calls, hook, lowered } = setup();
  await lowered();
  calls.length = 0;
  overlay.covered = true;
  hook.rerender({ native: true });
  await flush();
  overlay.covered = false;
  hook.rerender({ native: true });
  await runFrames();
  await lowered();
  assert.deepEqual(calls, ["setVisible:true (hole)"]);
  assert.equal(holeOpen(), false);
});

test("covered again before the page came down: the hole stays", async () => {
  const { calls, hook, lowered } = setup();
  await lowered();
  calls.length = 0;
  overlay.covered = true;
  hook.rerender({ native: true });
  await runFrames();
  overlay.covered = false;
  hook.rerender({ native: true });
  await flush();
  overlay.covered = true;
  hook.rerender({ native: true });
  await runFrames();
  await lowered();
  assert.equal(holeOpen(), true, "the late answer to the show does not close the new hole");
  assert.deepEqual(calls, ["setVisible:false:raise (hole)", "setVisible:true (hole)", "setVisible:false:raise (hole)"]);
});

test("mounted covered: hole and raise at once, no capture", async () => {
  const { calls } = setup({ covered: true });
  await runFrames();
  assert.deepEqual(calls, ["setVisible:false:raise (hole)"]);
});

test("no view under the placeholder (an empty tab): raised, but no hole over its own content", async () => {
  const { calls, hook, lowered } = setup({ native: false });
  await lowered();
  calls.length = 0;
  overlay.covered = true;
  hook.rerender({ native: false });
  await runFrames();
  assert.deepEqual(calls, ["setVisible:false:raise"]);
  assert.equal(holeOpen(), false);
  // The tab gets a page under the overlay: the hole is cut then.
  hook.rerender({ native: true });
  await runFrames();
  assert.equal(holeOpen(), true);
});

test("unmounted while raised: the hole goes, and the view hides (which lowers the page)", async () => {
  const { calls, hook, lowered } = setup();
  await lowered();
  calls.length = 0;
  overlay.covered = true;
  hook.rerender({ native: true });
  await runFrames();
  hook.unmount();
  await flush();
  assert.equal(holeOpen(), false);
  assert.deepEqual(calls, ["setVisible:false:raise (hole)", "setVisible:false:no-snapshot"]);
});

test("unmounted uncovered: nothing more is asked", async () => {
  const { calls, hook, lowered } = setup();
  await lowered();
  calls.length = 0;
  hook.unmount();
  await flush();
  assert.deepEqual(calls, []);
});
