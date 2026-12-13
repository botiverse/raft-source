import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, test, vi } from "vitest";

import {
  createMachineUpdatedDispatcher,
  createRecoveryMachineAgentThrottle,
  MACHINE_UPDATED_DEBOUNCE_MS,
  RECOVERY_MACHINE_AGENT_MIN_INTERVAL_MS,
} from "../src/store/machineAgentRecoveryGate";

describe("createRecoveryMachineAgentThrottle", () => {
  test("cools down repeated focus reloads for the same server within 60s, but allows server switch, expiry, and force (online)", () => {
    let now = 1_000_000;
    let reloads = 0;
    const throttle = createRecoveryMachineAgentThrottle(
      () => { reloads += 1; },
      RECOVERY_MACHINE_AGENT_MIN_INTERVAL_MS,
      () => now,
    );

    assert.equal(throttle.request("srv-1"), true);
    assert.equal(reloads, 1);

    // Repeated focus within 60s on the same server skips.
    now += RECOVERY_MACHINE_AGENT_MIN_INTERVAL_MS - 1;
    assert.equal(throttle.request("srv-1"), false);
    assert.equal(reloads, 1);

    // Force (e.g. browser `online`) bypasses the cooldown.
    assert.equal(throttle.request("srv-1", true), true);
    assert.equal(reloads, 2);

    // Switching to another server reloads immediately.
    now += 1_000;
    assert.equal(throttle.request("srv-2"), true);
    assert.equal(reloads, 3);

    // Once the cooldown expires, same server reloads again.
    now += RECOVERY_MACHINE_AGENT_MIN_INTERVAL_MS;
    assert.equal(throttle.request("srv-2"), true);
    assert.equal(reloads, 4);
  });

  test("noteReloaded suppresses an immediate redundant focus reload for that server", () => {
    let now = 5_000_000;
    let reloads = 0;
    const throttle = createRecoveryMachineAgentThrottle(
      () => { reloads += 1; },
      RECOVERY_MACHINE_AGENT_MIN_INTERVAL_MS,
      () => now,
    );

    throttle.noteReloaded("srv-1");
    now += 5_000;
    assert.equal(throttle.request("srv-1"), false);
    assert.equal(reloads, 0);

    now += RECOVERY_MACHINE_AGENT_MIN_INTERVAL_MS;
    assert.equal(throttle.request("srv-1"), true);
    assert.equal(reloads, 1);
  });
});

describe("createMachineUpdatedDispatcher", () => {
  let visibilityState: DocumentVisibilityState = "visible";
  const listeners = new Set<(event: Event) => void>();
  const originalDocument = globalThis.document;

  beforeEach(() => {
    vi.useFakeTimers();
    visibilityState = "visible";
    listeners.clear();
    Object.defineProperty(globalThis, "document", {
      configurable: true,
      value: {
        get visibilityState() { return visibilityState; },
        addEventListener(type: string, fn: (event: Event) => void) {
          if (type === "visibilitychange") listeners.add(fn);
        },
        removeEventListener(type: string, fn: (event: Event) => void) {
          if (type === "visibilitychange") listeners.delete(fn);
        },
      },
    });
  });

  afterEach(() => {
    vi.useRealTimers();
    if (originalDocument === undefined) {
      delete (globalThis as { document?: unknown }).document;
    } else {
      Object.defineProperty(globalThis, "document", { configurable: true, value: originalDocument });
    }
  });

  const emitVisibility = (next: DocumentVisibilityState) => {
    visibilityState = next;
    for (const listener of [...listeners]) listener(new Event("visibilitychange"));
  };

  test("coalesces bursty visible machine:updated events into one debounced reload", () => {
    let runs = 0;
    const dispatcher = createMachineUpdatedDispatcher(() => { runs += 1; });
    try {
      dispatcher.trigger();
      vi.advanceTimersByTime(MACHINE_UPDATED_DEBOUNCE_MS - 50);
      dispatcher.trigger();
      dispatcher.trigger();
      assert.equal(runs, 0, "not fired until debounce window settles");
      vi.advanceTimersByTime(MACHINE_UPDATED_DEBOUNCE_MS);
      assert.equal(runs, 1, "burst coalesced into a single reload");
    } finally {
      dispatcher.dispose();
    }
  });

  test("defers machine:updated reloads while hidden and flushes once when the page becomes visible", () => {
    let runs = 0;
    const dispatcher = createMachineUpdatedDispatcher(() => { runs += 1; });
    try {
      visibilityState = "hidden";
      dispatcher.trigger();
      dispatcher.trigger();
      vi.advanceTimersByTime(MACHINE_UPDATED_DEBOUNCE_MS * 10);
      assert.equal(runs, 0, "no reload while hidden");

      emitVisibility("visible");
      assert.equal(runs, 1, "one reload when page returns to visible");

      // A subsequent visibility toggle without new events does not re-run.
      emitVisibility("hidden");
      emitVisibility("visible");
      assert.equal(runs, 1);
    } finally {
      dispatcher.dispose();
    }
  });

  test("dispose cancels pending debounce and visibility listeners", () => {
    let runs = 0;
    const dispatcher = createMachineUpdatedDispatcher(() => { runs += 1; });
    dispatcher.trigger();
    dispatcher.dispose();
    vi.advanceTimersByTime(MACHINE_UPDATED_DEBOUNCE_MS * 2);
    assert.equal(runs, 0);
  });
});
