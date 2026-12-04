import assert from "node:assert/strict";
import { describe, test } from "vitest";

import {
  computeViewportIntersection,
  FrameHostController,
  getActiveFrameHostController,
  isHostedFrameVisible,
  pushActiveFrameHostController,
  suspendFramePointers,
} from "../src/components/layout/frameHostStore";
import type { FrameHostViewportRect, FrameSlotMeasurement } from "../src/components/layout/frameHostStore";

function vpRect(left: number, top: number, width: number, height: number): FrameHostViewportRect {
  return { left, top, right: left + width, bottom: top + height, width, height };
}

function slotAt(
  left: number,
  top: number,
  width: number,
  height: number,
  overrides: Partial<FrameSlotMeasurement> = {},
): FrameSlotMeasurement {
  return {
    rect: { left, top, width, height },
    viewportRect: vpRect(left, top, width, height),
    visible: true,
    interactive: true,
    layer: "base",
    ...overrides,
  };
}

describe("computeViewportIntersection", () => {
  const viewport = { width: 1200, height: 800 };
  const layer = vpRect(200, 0, 1000, 800);

  test("returns full ratio when slot is wholly inside viewport and layer", () => {
    const result = computeViewportIntersection(vpRect(300, 100, 400, 500), layer, viewport, 0.25);
    assert.equal(result.inViewport, true);
    assert.equal(result.visibleRatio, 1);
  });

  test("returns false when slot is scrolled completely out of viewport", () => {
    const result = computeViewportIntersection(vpRect(300, 900, 400, 500), layer, viewport, 0.25);
    assert.equal(result.inViewport, false);
    assert.equal(result.visibleRatio, 0);
  });

  test("respects visible area threshold when partially scrolled out of host layer", () => {
    // 100x400 inside layer out of 400x400 => 0.25 exact
    const atThreshold = computeViewportIntersection(vpRect(-100, 100, 400, 400), layer, viewport, 0.25);
    assert.equal(atThreshold.visibleRatio, 0.25);
    assert.equal(atThreshold.inViewport, true);

    // 99x400 inside layer out of 400x400 => 0.2475 < 0.25
    const belowThreshold = computeViewportIntersection(vpRect(-101, 100, 400, 400), layer, viewport, 0.25);
    assert.equal(belowThreshold.inViewport, false);
  });

  test("returns false for zero-dimension slots", () => {
    const result = computeViewportIntersection(vpRect(300, 100, 0, 500), layer, viewport, 0.25);
    assert.equal(result.inViewport, false);
    assert.equal(result.visibleRatio, 0);
  });
});

describe("FrameHostController", () => {
  function createController(options?: { maxHiddenEntries?: number; visibleThreshold?: number }) {
    const controller = new FrameHostController(options);
    // Stub a fake layer element with 1200x800 viewport bounds for pure unit tests.
    const fakeLayer = {
      getBoundingClientRect: () => vpRect(0, 0, 1200, 800),
      ownerDocument: { defaultView: { innerWidth: 1200, innerHeight: 800 } },
    } as unknown as HTMLElement;
    controller.setLayerElement(fakeLayer);
    return controller;
  }

  test("tracks viewport-gated visibility and document visibility separately", () => {
    const controller = createController();
    const seen: boolean[] = [];
    controller.registerEntry({
      id: "app:s1:stamp",
      onVisibilityChange: (state) => seen.push(state.visible),
    });

    assert.equal(controller.isVisible("app:s1:stamp"), false);

    // Mounted inside viewport => visible
    controller.registerSlot("app:s1:stamp", "slot-1", slotAt(100, 50, 500, 600));
    assert.equal(controller.isVisible("app:s1:stamp"), true);
    assert.equal(controller.getVisibility("app:s1:stamp").slotVisible, true);
    assert.equal(controller.getVisibility("app:s1:stamp").visibleRatio, 1);

    // Document hidden => visible=false, slotVisible stays true
    controller.setDocumentVisible(false);
    assert.equal(controller.isVisible("app:s1:stamp"), false);
    assert.equal(controller.getVisibility("app:s1:stamp").slotVisible, true);

    controller.setDocumentVisible(true);
    assert.equal(controller.isVisible("app:s1:stamp"), true);

    // Scrolled off-screen => visible=false and inViewport=false
    controller.registerSlot("app:s1:stamp", "slot-1", slotAt(100, 900, 500, 600));
    assert.equal(controller.isVisible("app:s1:stamp"), false);
    assert.equal(controller.getVisibility("app:s1:stamp").inViewport, false);
    assert.deepEqual(seen, [true, false, true, false]);
  });

  test("arbitrates multiple slots for the same id by most recently activated and supports claimSlot", () => {
    const controller = createController();
    controller.registerEntry({ id: "app:s1:notes" });

    controller.registerSlot("app:s1:notes", "rail-slot", slotAt(0, 0, 800, 600, { label: "Notes" }));
    assert.equal(controller.getVisibility("app:s1:notes").claimedSlotId, "rail-slot");
    assert.deepEqual(controller.getSlotClaimState("app:s1:notes", "rail-slot"), { claimedElsewhere: false });

    // Second visible slot opens in a channel tab => newer slot claims ownership
    controller.registerSlot("app:s1:notes", "channel-slot", slotAt(400, 0, 500, 600, { label: "#general" }));
    assert.equal(controller.getVisibility("app:s1:notes").claimedSlotId, "channel-slot");
    assert.deepEqual(controller.getSlotClaimState("app:s1:notes", "channel-slot"), { claimedElsewhere: false });
    assert.deepEqual(controller.getSlotClaimState("app:s1:notes", "rail-slot"), {
      claimedElsewhere: true,
      claimedByLabel: "#general",
    });

    // Clicking "Switch here" in rail-slot reclaims ownership
    controller.claimSlot("app:s1:notes", "rail-slot");
    assert.equal(controller.getVisibility("app:s1:notes").claimedSlotId, "rail-slot");
    assert.deepEqual(controller.getSlotClaimState("app:s1:notes", "channel-slot"), {
      claimedElsewhere: true,
      claimedByLabel: "Notes",
    });

    // Unmounting rail-slot automatically falls back to channel-slot
    controller.unregisterSlot("app:s1:notes", "rail-slot");
    assert.equal(controller.getVisibility("app:s1:notes").claimedSlotId, "channel-slot");
    assert.deepEqual(controller.getSlotClaimState("app:s1:notes", "channel-slot"), { claimedElsewhere: false });
  });

  test("evicts oldest hidden non-busy entries past maxHiddenEntries and calls onEvict", () => {
    const controller = createController({ maxHiddenEntries: 2 });
    const evicted: string[] = [];

    // Register 3 hidden entries: e1 (oldest), e2 (busy), e3 (newest)
    controller.registerEntry({ id: "e1", onEvict: (id) => evicted.push(id) });
    controller.registerEntry({ id: "e2", busy: true, onEvict: (id) => evicted.push(id) });
    controller.registerEntry({ id: "e3", onEvict: (id) => evicted.push(id) });
    // Only 2 non-busy hidden entries (e1, e3) => no eviction yet
    assert.deepEqual(evicted, []);

    // Register e4 (hidden) => 3 non-busy hidden entries > 2 => e1 evicted first (e2 protected by busy)
    controller.registerEntry({ id: "e4", onEvict: (id) => evicted.push(id) });
    controller.flushEvictions();
    assert.deepEqual(evicted, ["e1"]);
    assert.deepEqual(controller.getEntryIds(), ["e2", "e3", "e4"]);

    // Make e3 visible then hide it so e3 becomes fresher than e4
    controller.registerSlot("e3", "s-e3", slotAt(0, 0, 400, 400));
    assert.equal(controller.isVisible("e3"), true);
    controller.unregisterSlot("e3", "s-e3");

    // Clearing busy on e2 now leaves 3 non-busy hidden entries (e2 oldest, then e4, then e3) => e2 evicted
    controller.registerEntry({ id: "e2", busy: false, onEvict: (id) => evicted.push(id) });
    controller.flushEvictions();
    assert.deepEqual(evicted, ["e1", "e2"]);
    assert.deepEqual(controller.getEntryIds(), ["e3", "e4"]);
  });

  test("switching browser tabs (setDocumentVisible(false)) does not evict hidden entries or count on-screen slots as hidden", () => {
    const controller = createController({ maxHiddenEntries: 2 });
    const evicted: string[] = [];

    controller.registerEntry({ id: "bg-1", onEvict: (id) => evicted.push(id) });
    controller.registerEntry({ id: "bg-2", onEvict: (id) => evicted.push(id) });
    controller.registerSlot("active-1", "slot-active", slotAt(0, 0, 500, 500));
    controller.registerEntry({ id: "active-1", onEvict: (id) => evicted.push(id) });
    controller.flushEvictions();

    assert.equal(controller.isVisible("active-1"), true);
    assert.deepEqual(evicted, []);

    // Switch to another browser tab: documentVisible=false flips `visible` to false,
    // but `slotVisible` stays true so no LRU eviction occurs.
    controller.setDocumentVisible(false);
    controller.flushEvictions();
    assert.equal(controller.isVisible("active-1"), false);
    assert.equal(controller.getVisibility("active-1").slotVisible, true);
    assert.deepEqual(evicted, []);
    assert.deepEqual(controller.getEntryIds(), ["bg-1", "bg-2", "active-1"]);

    controller.setDocumentVisible(true);
    assert.equal(controller.isVisible("active-1"), true);
  });

  test("getFrameElement skips Porthole door iframes and returns null if no content iframe exists", () => {
    const controller = createController();
    controller.registerEntry({ id: "artifact:door-only" });
    const fakeContainer = {
      querySelector: (selector: string) =>
        selector === "iframe:not([data-porthole-door])" ? null : ({ tagName: "IFRAME" } as unknown as HTMLIFrameElement),
    } as unknown as HTMLElement;
    controller.setEntryContainer("artifact:door-only", fakeContainer);
    assert.equal(controller.getFrameElement("artifact:door-only"), null);
  });

  test("ref-counts suspendPointers and exposes active controller helpers", () => {
    const controller = createController();
    const pop = pushActiveFrameHostController(controller);
    try {
      assert.equal(getActiveFrameHostController(), controller);
      controller.registerEntry({ id: "artifact:a1" });
      controller.registerSlot("artifact:a1", "slot-1", slotAt(0, 0, 500, 500));
      assert.equal(isHostedFrameVisible("artifact:a1"), true);

      const resume1 = suspendFramePointers();
      const resume2 = suspendFramePointers();
      assert.equal(controller.arePointersSuspended(), true);
      resume1();
      assert.equal(controller.arePointersSuspended(), true);
      resume1(); // idempotent
      assert.equal(controller.arePointersSuspended(), true);
      resume2();
      assert.equal(controller.arePointersSuspended(), false);
    } finally {
      pop();
    }
    assert.equal(getActiveFrameHostController(), null);
  });
});
