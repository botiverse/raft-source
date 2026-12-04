import "./helpers/domSetup";

import assert from "node:assert/strict";
import { act, cleanup, render } from "@testing-library/react";
import { createElement, useRef, useState } from "react";
import { vi } from "vitest";

import { useRowPlan } from "../src/components/layout/rowLayout";
import type { LiveRowResizeHandler } from "../src/components/layout/rowLayout";
import { useSideRoom } from "../src/components/task/useSideRoom";
import { markClipped } from "../src/components/ui/rowSeams";
import api from "../src/api/client";
import { MessageInput } from "../src/features/composer/MessageInput";
import { TestIntlProvider } from "./helpers/intl";

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

test("markClipped clears clip attributes without forcing layout when contentMin is undefined", () => {
  const column = document.createElement("div");
  column.setAttribute("data-clipped", "");
  column.style.setProperty("--clip-width", "240px");
  column.style.setProperty("--content-min", "360px");
  const getRect = vi.fn(() => {
    throw new Error("getBoundingClientRect must not run during unmount cleanup");
  });
  Object.defineProperty(column, "getBoundingClientRect", { configurable: true, value: getRect });

  markClipped(column, null, undefined);

  assert.equal(getRect.mock.calls.length, 0);
  assert.equal(column.hasAttribute("data-clipped"), false);
  assert.equal(column.style.getPropertyValue("--clip-width"), "");
  assert.equal(column.style.getPropertyValue("--content-min"), "");
});

test("useSideRoom and useRowPlan never read row.getBoundingClientRect during React render", () => {
  const rectCalls: string[] = [];
  let phase: "render" | "effect" = "effect";

  const row = document.createElement("div");
  Object.defineProperty(row, "getBoundingClientRect", {
    configurable: true,
    value: () => {
      rectCalls.push(phase);
      return { top: 0, left: 0, right: 1200, bottom: 800, width: 1200, height: 800, x: 0, y: 0, toJSON: () => ({}) };
    },
  });
  document.body.appendChild(row);

  function Harness() {
    phase = "render";
    const liveResize = useRef<LiveRowResizeHandler | null>(null);
    const room = useSideRoom(row, null, liveResize);
    const plan = useRowPlan({
      active: room.rowWidth > 0,
      available: room.rowWidth,
      columns: [],
      thread: false,
      forceFold: false,
      threadExpanded: false,
    }, row);
    const [tick, setTick] = useState(0);
    phase = "effect";
    return createElement(
      "button",
      { type: "button", "data-testid": "rerender", "data-has-plan": plan ? "yes" : "no", onClick: () => setTick((n) => n + 1) },
      String(tick),
    );
  }

  try {
    const view = render(createElement(Harness));
    assert.equal(rectCalls.includes("render"), false, "no getBoundingClientRect calls during render");
    assert.equal(rectCalls.length > 0, true, "row still measured synchronously in useLayoutEffect");
    assert.equal(view.getByTestId("rerender").getAttribute("data-has-plan"), "yes");
  } finally {
    row.remove();
  }
});

test("MessageInput defers initial boot autoFocus 1 rAF, keeps channel switches and thread opens immediate, and respects user focus", () => {
  const rafQueue: FrameRequestCallback[] = [];
  const origRaf = window.requestAnimationFrame;
  const origCancel = window.cancelAnimationFrame;
  const origMatchMedia = window.matchMedia;
  window.matchMedia = (() => ({
    matches: true,
    media: "(hover: hover)",
    onchange: null,
    addListener: () => {},
    removeListener: () => {},
    addEventListener: () => {},
    removeEventListener: () => {},
    dispatchEvent: () => false,
  })) as unknown as typeof window.matchMedia;
  window.requestAnimationFrame = (cb: FrameRequestCallback) => {
    rafQueue.push(cb);
    return rafQueue.length;
  };
  window.cancelAnimationFrame = (id: number) => {
    rafQueue[id - 1] = () => {};
  };

  vi.spyOn(api, "get").mockResolvedValue({ data: { members: [], agents: [], humans: [], externalMembers: [] } } as never);
  try {
    // Initial boot mount (deferUntilFirstPage): defers focus 1 rAF past first paint.
    const view = render(
      createElement(
        TestIntlProvider,
        null,
        createElement(MessageInput, {
          channelId: "ch-1",
          channelName: "#general",
          autoFocus: true,
          deferUntilFirstPage: true,
        }),
      ),
    );
    const textarea = view.getByTestId("composer-textarea");
    assert.ok(document.activeElement !== textarea, "initial boot autoFocus waits for next rAF");
    assert.equal(rafQueue.length > 0, true);

    act(() => {
      while (rafQueue.length > 0) rafQueue.shift()!(16);
    });
    assert.ok(document.activeElement === textarea, "composer receives focus on the next frame");

    // Subsequent channel switch on the same composer focuses synchronously (no dropped first char).
    textarea.blur();
    rafQueue.length = 0;
    view.rerender(
      createElement(
        TestIntlProvider,
        null,
        createElement(MessageInput, {
          channelId: "ch-2",
          channelName: "#random",
          autoFocus: true,
          deferUntilFirstPage: true,
        }),
      ),
    );
    assert.ok(document.activeElement === textarea, "channel switch focuses synchronously without waiting for rAF");

    cleanup();
    rafQueue.length = 0;

    // Thread / modal composer (deferUntilFirstPage=false): focuses synchronously on mount.
    const threadView = render(
      createElement(
        TestIntlProvider,
        null,
        createElement(MessageInput, {
          channelId: "thread-1",
          channelName: "#general",
          autoFocus: true,
        }),
      ),
    );
    assert.ok(document.activeElement === threadView.getByTestId("composer-textarea"), "thread composer focuses synchronously");

    cleanup();
    rafQueue.length = 0;

    // If user focuses another control before initial rAF fires, deferred autoFocus must not steal focus.
    const otherInput = document.createElement("input");
    document.body.appendChild(otherInput);
    try {
      const view2 = render(
        createElement(
          TestIntlProvider,
          null,
          createElement(MessageInput, {
            channelId: "ch-3",
            channelName: "#general",
            autoFocus: true,
            deferUntilFirstPage: true,
          }),
        ),
      );
      otherInput.focus();
      act(() => {
        while (rafQueue.length > 0) rafQueue.shift()!(32);
      });
      assert.ok(document.activeElement === otherInput, "focus stays on user-focused input");
      assert.ok(document.activeElement !== view2.getByTestId("composer-textarea"), "deferred autoFocus does not steal focus");
    } finally {
      otherInput.remove();
    }
  } finally {
    window.requestAnimationFrame = origRaf;
    window.cancelAnimationFrame = origCancel;
    window.matchMedia = origMatchMedia;
  }
});
