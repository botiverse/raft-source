// DOM behavior tests for Desktop webPreview native-browser external-leave wiring (#proj-workspace:#385).
// Run with RAFT_WEB_TEST_DOM=1.
import "./helpers/domSetup";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { act, cleanup, render } from "@testing-library/react";
import type { DesktopWebPreviewLeaveKind, DesktopWebPreviewTabsBridge } from "@botiverse/raft-shared";

import { surfaceEntry } from "../src/apps/artifacts/artifactDismissSurfaces";
import type { ArtifactDismissSurface } from "../src/apps/artifacts/artifactDismissSurfaces";
import type { DismissBy } from "../src/apps/artifacts/artifactDismissLayer";
import { openDismissable } from "../src/apps/artifacts/useArtifactDismiss";
import { DesktopBrowserView } from "../src/features/webPreview/DesktopBrowserView";
import { pushShortcutLayer } from "../src/features/shortcuts/dispatcher";
import { onExternalLeave } from "../src/utils/externalLeave";
import type { ExternalLeave } from "../src/utils/externalLeave";

let leaveHandlers = new Set<(kind: DesktopWebPreviewLeaveKind) => void>();
const openedSurfaces: Array<() => void> = [];

function emitDesktopBrowserPress() {
  for (const fn of [...leaveHandlers]) fn("press");
}

function makeTabsBridge(): DesktopWebPreviewTabsBridge {
  return {
    open: vi.fn(),
    activate: vi.fn(),
    close: vi.fn(),
    closeAll: vi.fn(),
    back: vi.fn(),
    forward: vi.fn(),
    reload: vi.fn(),
    setBounds: vi.fn(),
    setVisible: vi.fn(async () => null),
    capture: vi.fn(async () => null),
    onState: vi.fn(() => () => {}),
  };
}

function openSurface(surface: ArtifactDismissSurface, typed = false) {
  const closes: DismissBy[] = [];
  const el = document.createElement("div");
  if (typed) el.setAttribute("data-artifact-typed", "");
  document.body.append(el);
  let stop = () => {};
  let closed = false;
  const remove = () => {
    if (closed) return;
    closed = true;
    stop();
    el.remove();
  };
  const entry = surfaceEntry({
    current: {
      surface,
      mark: null,
      element: () => el,
      close: (by) => {
        if (by !== "closed") {
          closes.push(by);
          remove();
        }
      },
    },
  });
  stop = openDismissable(entry, document);
  openedSurfaces.push(remove);
  return { closes, remove };
}

beforeEach(() => {
  leaveHandlers = new Set();
  (window as unknown as { raftDesktop?: unknown }).raftDesktop = {
    isDesktop: true,
    facts: { canOpenNewWindow: false, objectWindows: true },
    webPreview: {
      onLeave: (handler: (kind: DesktopWebPreviewLeaveKind) => void) => {
        leaveHandlers.add(handler);
        return () => leaveHandlers.delete(handler);
      },
    },
  };
});

afterEach(() => {
  cleanup();
  for (const remove of openedSurfaces.splice(0)) remove();
  delete (window as unknown as { raftDesktop?: unknown }).raftDesktop;
});

it("DesktopBrowserView emits reported native-browser press leaves that close empty cards while sparing typed cards and modal layers (#385)", () => {
  const seen: ExternalLeave[] = [];
  const offSeen = onExternalLeave((leave) => {
    seen.push(leave);
  });

  const view = render(
    <DesktopBrowserView
      bridge={makeTabsBridge()}
      conversationId="conv-1"
      tabId="tab-1"
      title="Example"
    />,
  );

  const typedArtifactCard = openSurface("thread-card", true);
  const emptyAttachmentCard = openSurface("attachment-thread-card", false);

  act(() => {
    emitDesktopBrowserPress();
  });

  expect(seen.length).toBe(1);
  expect(seen[0]?.area).toBe("native-browser");
  expect(seen[0]?.kind).toBe("press");
  expect(seen[0]?.host?.hasAttribute("data-native-browser")).toBe(true);
  expect(emptyAttachmentCard.closes).toEqual(["externalPress"]);
  expect(typedArtifactCard.closes).toEqual([]);

  // While a modal layer is open in the same document, a press in the native browser closes nothing underneath.
  const emptyBehindModal = openSurface("inline-box", false);
  const popModal = pushShortcutLayer("dialog", { modal: true, doc: document });
  try {
    act(() => {
      emitDesktopBrowserPress();
    });
    expect(emptyBehindModal.closes).toEqual([]);
  } finally {
    popModal();
  }

  // Unmounting the placeholder unsubscribes from raftDesktop.webPreview.onLeave.
  view.unmount();
  expect(leaveHandlers.size).toBe(0);
  offSeen();
});
