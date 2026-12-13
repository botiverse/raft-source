import assert from "node:assert/strict";
import { vi } from "vitest";
import {
  VOICE_DICTATION_CLICK_SUPPRESSION_MS,
  VOICE_DICTATION_HOLD_THRESHOLD_MS,
  VoiceDictationButtonGesture,
} from "../voiceDictationGesture";
import type { VoiceDictationGestureMode } from "../voiceDictationGesture";

function createHarness(holdThresholdMs = VOICE_DICTATION_HOLD_THRESHOLD_MS) {
  let active = false;
  let starts = 0;
  let stops = 0;
  const modes: VoiceDictationGestureMode[] = [];

  const gesture = new VoiceDictationButtonGesture({
    holdThresholdMs,
    isActive: () => active,
    onStart: () => {
      starts += 1;
      active = true;
    },
    onStop: () => {
      stops += 1;
      active = false;
    },
    onModeChange: (mode) => modes.push(mode),
  });

  return {
    gesture,
    modes,
    setActive: (next: boolean) => { active = next; },
    get starts() { return starts; },
    get stops() { return stops; },
    get active() { return active; },
  };
}

test("short press (< threshold) locks into continuous mode and second tap stops cleanly without click double-toggle", () => {
  vi.useFakeTimers();
  try {
    const h = createHarness(350);

    // First quick tap
    assert.equal(h.gesture.handlePointerDown({ button: 0, pointerId: 1 }), true);
    assert.equal(h.starts, 1);
    assert.equal(h.gesture.getMode(), "pending_hold");

    vi.advanceTimersByTime(120);
    h.gesture.handlePointerUp({ pointerId: 1 });
    assert.equal(h.gesture.getMode(), "locked");
    assert.equal(h.stops, 0);

    // Browser's trailing synthetic click after pointerup must NOT stop the session.
    h.gesture.handleClick();
    assert.equal(h.gesture.getMode(), "locked");
    assert.equal(h.stops, 0);

    // Second tap stops continuous dictation.
    assert.equal(h.gesture.handlePointerDown({ button: 0, pointerId: 2 }), true);
    assert.equal(h.starts, 1);
    assert.equal(h.stops, 0);
    h.gesture.handlePointerUp({ pointerId: 2 });
    h.gesture.handleClick();
    assert.equal(h.stops, 1);
    assert.equal(h.gesture.getMode(), "idle");
  } finally {
    vi.useRealTimers();
  }
});

test("press and hold (>= threshold) enters holding push-to-talk mode and stops on release", () => {
  vi.useFakeTimers();
  try {
    const h = createHarness(350);

    h.gesture.handlePointerDown({ button: 0, pointerId: 1 });
    assert.equal(h.starts, 1);
    assert.equal(h.gesture.getMode(), "pending_hold");

    vi.advanceTimersByTime(350);
    assert.equal(h.gesture.getMode(), "holding");
    assert.equal(h.stops, 0);

    h.gesture.handlePointerUp({ pointerId: 1 });
    h.gesture.handleClick();
    assert.equal(h.stops, 1);
    assert.equal(h.gesture.getMode(), "idle");
    assert.deepEqual(h.modes, ["pending_hold", "holding", "idle"]);
  } finally {
    vi.useRealTimers();
  }
});

test("pointercancel during pending_hold (e.g. mic permission dialog) keeps locked mode, while pointercancel during holding stops", () => {
  vi.useFakeTimers();
  try {
    const h = createHarness(350);

    // Permission dialog interrupts initial press before hold threshold -> stay locked
    h.gesture.handlePointerDown({ button: 0, pointerId: 1 });
    vi.advanceTimersByTime(100);
    h.gesture.handlePointerCancel({ pointerId: 1 });
    assert.equal(h.gesture.getMode(), "locked");
    assert.equal(h.stops, 0);

    // Stop and start a push-to-talk hold -> pointercancel stops so mic isn't left stuck
    h.gesture.handlePointerDown({ button: 0, pointerId: 2 });
    h.gesture.handlePointerUp({ pointerId: 2 });
    h.gesture.handleClick();
    assert.equal(h.stops, 1);

    h.gesture.handlePointerDown({ button: 0, pointerId: 3 });
    vi.advanceTimersByTime(400);
    assert.equal(h.gesture.getMode(), "holding");
    h.gesture.handlePointerCancel({ pointerId: 3 });
    assert.equal(h.stops, 2);
    assert.equal(h.gesture.getMode(), "idle");
  } finally {
    vi.useRealTimers();
  }
});

test("keyboard click toggles start/stop cleanly and right-click / non-primary pointers are ignored", () => {
  const h = createHarness(350);

  assert.equal(h.gesture.handlePointerDown({ button: 2, pointerId: 1 }), false);
  assert.equal(h.gesture.handlePointerDown({ button: 0, isPrimary: false, pointerId: 2 }), false);
  assert.equal(h.starts, 0);

  h.gesture.handleClick();
  assert.equal(h.starts, 1);
  assert.equal(h.gesture.getMode(), "locked");

  h.gesture.handleClick();
  assert.equal(h.stops, 1);
  assert.equal(h.gesture.getMode(), "idle");
});

test("external session end resets gesture mode back to idle cleanly", () => {
  vi.useFakeTimers();
  try {
    const h = createHarness(350);
    h.gesture.handlePointerDown({ button: 0, pointerId: 1 });
    vi.advanceTimersByTime(400);
    assert.equal(h.gesture.getMode(), "holding");

    h.setActive(false);
    h.gesture.syncSessionInactive();
    assert.equal(h.gesture.getMode(), "idle");

    // Releasing after external end does not trigger a spurious extra stop
    h.gesture.handlePointerUp({ pointerId: 1 });
    assert.equal(h.stops, 0);
  } finally {
    vi.useRealTimers();
  }
});

test("releasing off-target (no trailing click) resets click suppression after the bounded window so a later keyboard click still works", () => {
  vi.useFakeTimers();
  try {
    const h = createHarness(350);
    h.gesture.handlePointerDown({ button: 0, pointerId: 1 });
    vi.advanceTimersByTime(400);
    // Pointer dragged off button before release -> pointerup fires, browser emits no click.
    h.gesture.handlePointerUp({ pointerId: 1 });
    assert.equal(h.stops, 1);

    // Delayed trailing click within the suppression window (e.g. Electron/macOS) is swallowed.
    vi.advanceTimersByTime(50);
    h.gesture.handleClick();
    assert.equal(h.starts, 1);

    // Second release off-target without any trailing click: once the suppression window expires,
    // a keyboard Enter click starts dictation cleanly.
    h.gesture.handlePointerDown({ button: 0, pointerId: 2 });
    vi.advanceTimersByTime(400);
    h.gesture.handlePointerUp({ pointerId: 2 });
    assert.equal(h.stops, 2);

    vi.advanceTimersByTime(VOICE_DICTATION_CLICK_SUPPRESSION_MS);
    h.gesture.handleClick();
    assert.equal(h.starts, 3);
    assert.equal(h.gesture.getMode(), "locked");
  } finally {
    vi.useRealTimers();
  }
});

test("pointer-driven clicks (detail > 0) are ignored even past the suppression window while keyboard clicks (detail === 0) toggle cleanly", () => {
  vi.useFakeTimers();
  try {
    const h = createHarness(350);

    // Short tap locks continuous dictation; main-thread stall delays synthetic click past 400 ms.
    h.gesture.handlePointerDown({ button: 0, pointerId: 1 });
    vi.advanceTimersByTime(80);
    h.gesture.handlePointerUp({ pointerId: 1 });
    assert.equal(h.starts, 1);
    assert.equal(h.gesture.getMode(), "locked");

    vi.advanceTimersByTime(VOICE_DICTATION_CLICK_SUPPRESSION_MS + 250);
    h.gesture.handleClick({ detail: 1 });
    assert.equal(h.stops, 0);
    assert.equal(h.gesture.getMode(), "locked");

    // Keyboard activation (detail === 0) still stops and restarts cleanly.
    h.gesture.handleClick({ detail: 0 });
    assert.equal(h.stops, 1);
    assert.equal(h.gesture.getMode(), "idle");

    // Pointer click while idle (e.g. delayed trailing click after stop) must never restart dictation.
    h.gesture.handleClick({ detail: 1 });
    assert.equal(h.starts, 1);
    assert.equal(h.gesture.getMode(), "idle");

    h.gesture.handleClick({ detail: 0 });
    assert.equal(h.starts, 2);
    assert.equal(h.gesture.getMode(), "locked");
  } finally {
    vi.useRealTimers();
  }
});

test("toggle() starts and stops locked dictation even within a preceding pointer click-suppression window", () => {
  vi.useFakeTimers();
  try {
    const h = createHarness(350);

    // Pointer tap starts locked dictation and arms the 200 ms trailing-click suppression window.
    h.gesture.handlePointerDown({ button: 0, pointerId: 1 });
    vi.advanceTimersByTime(60);
    h.gesture.handlePointerUp({ pointerId: 1 });
    assert.equal(h.starts, 1);
    assert.equal(h.gesture.getMode(), "locked");

    // Keyboard shortcut pressed 40 ms later must stop immediately rather than being swallowed.
    vi.advanceTimersByTime(40);
    h.gesture.toggle();
    assert.equal(h.stops, 1);
    assert.equal(h.gesture.getMode(), "idle");

    // Trailing synthetic pointer click arriving inside the still-armed 200 ms window must remain suppressed.
    vi.advanceTimersByTime(20);
    h.gesture.handleClick();
    assert.equal(h.starts, 1, "trailing synthetic click must not accidentally restart dictation");
    assert.equal(h.gesture.getMode(), "idle");

    // Pressing again starts locked dictation cleanly.
    h.gesture.toggle();
    assert.equal(h.starts, 2);
    assert.equal(h.gesture.getMode(), "locked");
  } finally {
    vi.useRealTimers();
  }
});

test("synchronous start refusal (isActive stays false) resets gesture cleanly to idle across pointer, startLocked, click, and toggle (#wg-live:#52)", () => {
  vi.useFakeTimers();
  try {
    let starts = 0;
    const modes: VoiceDictationGestureMode[] = [];
    const gesture = new VoiceDictationButtonGesture({
      holdThresholdMs: 350,
      isActive: () => false,
      onStart: () => { starts += 1; },
      onStop: () => undefined,
      onModeChange: (mode) => modes.push(mode),
    });

    assert.equal(gesture.handlePointerDown({ button: 0, pointerId: 1 }), false);
    assert.equal(gesture.getMode(), "idle");
    vi.advanceTimersByTime(400);
    assert.equal(gesture.getMode(), "idle");

    gesture.startLocked();
    assert.equal(gesture.getMode(), "idle");

    gesture.handleClick({ detail: 0 });
    assert.equal(gesture.getMode(), "idle");

    gesture.toggle();
    assert.equal(gesture.getMode(), "idle");

    assert.equal(starts, 4);
    assert.equal(modes.at(-1), "idle");
  } finally {
    vi.useRealTimers();
  }
});
