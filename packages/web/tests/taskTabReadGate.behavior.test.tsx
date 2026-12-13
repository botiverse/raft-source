import assert from "node:assert/strict";
import { cleanup, fireEvent, renderHook } from "@testing-library/react";
import type { ReactNode } from "react";

import { useOpenThreadReadAgain } from "../src/features/thread/useOpenThreadReadAgain";
import { TaskSurfaceContext } from "../src/features/thread/taskSurface";
import { createTaskTabSurface } from "../src/features/thread/taskTabSurface";
import { hasReadyOpenThreadPanel } from "../src/store/openThreadReadSaved";

// A task tab kept mounted while hidden is not seen (taskSurface.ts `isShown`): its thread panel stays registered but is
// never the panel at its bottom that saves a read; shown again, it is. The dialog's slot (no isShown) reads as before.

const originalHasFocus = document.hasFocus.bind(document);

beforeEach(() => {
  // The window is in use (focused, visible, a press in it), as inboxUndercount's `inUse`.
  document.hasFocus = () => true;
  Object.defineProperty(document, "visibilityState", { value: "visible", configurable: true });
  fireEvent.pointerDown(document.body);
});

afterEach(() => {
  cleanup();
  document.hasFocus = originalHasFocus;
});

function mountPanel(surface?: ReturnType<typeof createTaskTabSurface>) {
  const wrapper = ({ children }: { children: ReactNode }) => (surface ? <TaskSurfaceContext value={surface}>{children}</TaskSurfaceContext> : <>{children}</>);
  return renderHook(() => useOpenThreadReadAgain({
    threadChannelId: "conv-gate",
    parentMessageId: null,
    isNearBottomRef: { current: true },
    hasNewerRef: { current: false },
  }), { wrapper });
}

test("a hidden tab's panel is never ready to read; shown, it is", () => {
  const surface = createTaskTabSurface({ taskId: "task-1", parentChannelId: "ch-1", conversationChannelId: "conv-gate" }, 1, "acme", false);
  mountPanel(surface);
  assert.equal(hasReadyOpenThreadPanel("conv-gate"), false);
  surface.setShown(true);
  assert.equal(hasReadyOpenThreadPanel("conv-gate"), true);
  surface.setShown(false);
  assert.equal(hasReadyOpenThreadPanel("conv-gate"), false);
  cleanup();
  mountPanel();
  assert.equal(hasReadyOpenThreadPanel("conv-gate"), true, "the dialog's slot reads as before");
});
