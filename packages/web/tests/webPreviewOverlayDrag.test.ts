// The overlay rule while something is dragged (#proj-workspace:4a79be72 msg 192a1b9a): a dragged tab's floating copy
// (raft-ui DragLift) was drawn under a page tab's native view on Raft Desktop. While one is up, every view counts as
// covered, wherever the copy is.
import "./helpers/domSetup";
import assert from "node:assert/strict";
import { afterEach, test } from "vitest";

import { overlayCovers } from "../src/features/webPreview/webPreviewOverlayDom";

function placeholder(): HTMLElement {
  const element = document.createElement("div");
  element.getBoundingClientRect = () => ({ left: 100, top: 100, right: 500, bottom: 400, width: 400, height: 300, x: 100, y: 100, toJSON: () => ({}) });
  document.body.append(element);
  return element;
}

afterEach(() => {
  document.body.replaceChildren();
});

test("a drag in progress covers every view, even where its copy is not over it; it ends, they show again", () => {
  const target = placeholder();
  assert.equal(overlayCovers(target), false);
  const portal = document.createElement("div");
  portal.dataset.slot = "drag-lift-portal";
  const lift = document.createElement("div");
  lift.dataset.slot = "drag-lift";
  // Far from the view, and measured as nothing (jsdom): it still counts.
  portal.append(lift);
  document.body.append(portal);
  assert.equal(overlayCovers(target), true);
  portal.remove();
  assert.equal(overlayCovers(target), false);
});

test("a view not laid out (no box) is never covered, drag or not", () => {
  const target = document.createElement("div");
  document.body.append(target);
  const lift = document.createElement("div");
  lift.dataset.slot = "drag-lift";
  document.body.append(lift);
  assert.equal(overlayCovers(target), false);
});
