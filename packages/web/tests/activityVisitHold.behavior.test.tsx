import assert from "node:assert/strict";
import { cleanup, renderHook } from "@testing-library/react";
import { useActivityVisitSurface } from "../src/components/thread/activityVisit";
import { heldAutoReadId, holdAutoRead, releaseAutoRead } from "../src/store/autoReadHold";

let pane: HTMLElement;

beforeEach(() => {
  pane = document.createElement("div");
  pane.setAttribute("data-activity-detail", "");
  pane.appendChild(document.createElement("p"));
  document.body.appendChild(pane);
  renderHook(() => useActivityVisitSurface());
});

afterEach(() => {
  releaseAutoRead({ read: false });
  cleanup();
  pane.remove();
});

function inPane(type: "wheel" | "touchstart" | "pointerdown") {
  pane.firstElementChild!.dispatchEvent(new window.Event(type, { bubbles: true }));
}

test("a thread marked unread in Activity's detail pane stays unread while the person scrolls it", () => {
  let reads = 0;
  holdAutoRead("thread-1", { read: () => { reads += 1; }, manual: true });
  inPane("wheel");
  inPane("touchstart");
  assert.equal(heldAutoReadId(), "thread-1");
  assert.equal(reads, 0);
  inPane("pointerdown");
  assert.equal(heldAutoReadId(), null, "a click in it is acting in it");
  assert.equal(reads, 1);
});

test("a conversation Activity reopened on its own is read by a scroll in its detail pane", () => {
  let reads = 0;
  holdAutoRead("reopened", { read: () => { reads += 1; } });
  inPane("wheel");
  assert.equal(heldAutoReadId(), null);
  assert.equal(reads, 1);
});

function pointerDownInPane(pointerType: "touch" | "mouse") {
  const event = new window.Event("pointerdown", { bubbles: true });
  Object.defineProperty(event, "pointerType", { value: pointerType });
  pane.firstElementChild!.dispatchEvent(event);
}

test("a swipe (touch pointerdown) on a thread marked unread does not read it; the tap's click does", () => {
  let reads = 0;
  holdAutoRead("thread-1", { read: () => { reads += 1; }, manual: true });
  pointerDownInPane("touch");
  assert.equal(heldAutoReadId(), "thread-1");
  assert.equal(reads, 0);
  pane.firstElementChild!.dispatchEvent(new window.MouseEvent("click", { bubbles: true }));
  assert.equal(heldAutoReadId(), null);
  assert.equal(reads, 1);
});

test("Activity's own reopen hold still ends on a touch pointerdown", () => {
  let reads = 0;
  holdAutoRead("reopened", { read: () => { reads += 1; } });
  pointerDownInPane("touch");
  assert.equal(heldAutoReadId(), null);
  assert.equal(reads, 1);
});
