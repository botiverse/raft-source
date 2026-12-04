// DOM nodes never go to node:assert as values (tests/assertionNullCompareGuard.test.ts).
import assert from "node:assert/strict";
import "./helpers/domSetup";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { ContextMenu, ContextMenuContent, ContextMenuItem } from "@botiverse/raft-ui";
import type { PopoverContentProps } from "@botiverse/raft-ui";

import { capturePointAnchor } from "../src/components/ui/popupAnchor";
import {
  ANCHORED_MENU_CLASS,
  cancelUnmanagedPopoverDismiss,
  useAnchorHiddenCloseRef,
} from "../src/components/ui/useAnchorHiddenClose";

// The lifecycle every anchored menu shares (sidebar, Activity, message, sender, search): a raft-ui
// ContextMenu whose open state the caller holds (`cancelUnmanagedPopoverDismiss`), closed by
// `useAnchorHiddenCloseRef` when its anchor scrolls out of view or leaves the document.

const origClientWidth = Object.getOwnPropertyDescriptor(HTMLElement.prototype, "clientWidth");
const origClientHeight = Object.getOwnPropertyDescriptor(HTMLElement.prototype, "clientHeight");

function setDocumentViewport(width: number, height: number) {
  Object.defineProperty(document.documentElement, "clientWidth", { configurable: true, value: width });
  Object.defineProperty(document.documentElement, "clientHeight", { configurable: true, value: height });
}

afterEach(() => {
  cleanup();
  delete (document.documentElement as unknown as Record<string, unknown>).clientWidth;
  delete (document.documentElement as unknown as Record<string, unknown>).clientHeight;
  if (origClientWidth) Object.defineProperty(HTMLElement.prototype, "clientWidth", origClientWidth);
  if (origClientHeight) Object.defineProperty(HTMLElement.prototype, "clientHeight", origClientHeight);
});

function TestMenu({ anchor, onAnchorHidden, testId = "test-anchored-menu" }: {
  anchor: PopoverContentProps["anchor"];
  onAnchorHidden?: () => void;
  testId?: string;
}) {
  const anchorHiddenRef = useAnchorHiddenCloseRef(anchor, onAnchorHidden);
  return (
    <ContextMenu open onOpenChange={cancelUnmanagedPopoverDismiss}>
      <ContextMenuContent
        ref={anchorHiddenRef}
        anchor={anchor}
        aria-label="Test menu"
        data-testid={testId}
        className={ANCHORED_MENU_CLASS}
      >
        <ContextMenuItem>Action</ContextMenuItem>
      </ContextMenuContent>
    </ContextMenu>
  );
}

test("an anchored ContextMenu is a menu, lets Escape through, and closes on anchor hidden, detach or a swap to a detached anchor", async () => {
  let hiddenCalls = 0;
  const host = document.createElement("div");
  document.body.appendChild(host);
  const anchor = capturePointAnchor(120, 180, host);

  const view = render(<TestMenu anchor={anchor} onAnchorHidden={() => { hiddenCalls += 1; }} />);

  await waitFor(() => {
    const popup = screen.queryByTestId("test-anchored-menu");
    assert.equal(popup !== null, true);
    assert.equal(popup?.getAttribute("data-slot"), "context-menu-content");
    assert.equal(popup?.getAttribute("role"), "menu", "role='menu', never role='dialog'");
    assert.equal(screen.queryByRole("dialog") === null, true);
  });

  // Base UI's own dismiss must NOT preventDefault or stopPropagation on Escape, so
  // caller-owned shortcut layers and enclosing overlays still receive Escape cleanly.
  let docSawEscape = false;
  let docEscapePrevented = true;
  const onDocKeyDown = (event: KeyboardEvent) => {
    if (event.key !== "Escape") return;
    docSawEscape = true;
    docEscapePrevented = event.defaultPrevented;
  };
  document.addEventListener("keydown", onDocKeyDown);
  try {
    const item = screen.getByRole("menuitem", { name: "Action" });
    item.focus();
    fireEvent.keyDown(item, { key: "Escape" });
  } finally {
    document.removeEventListener("keydown", onDocKeyDown);
  }
  assert.equal(docSawEscape, true, "Escape bubbles to document listeners");
  assert.equal(docEscapePrevented, false, "Escape is not defaultPrevented by Base UI's dismiss");
  assert.equal(screen.queryByTestId("test-anchored-menu") !== null, true, "the menu stays open: its caller closes it");

  // In the default 0x0 jsdom viewport, data-anchor-hidden does not falsely close the menu.
  const positioner = screen.getByTestId("test-anchored-menu").parentElement!;
  act(() => {
    positioner.setAttribute("data-anchor-hidden", "");
  });
  await act(async () => { await Promise.resolve(); });
  assert.equal(hiddenCalls, 0, "0x0 jsdom viewport ignores Floating UI initial data-anchor-hidden");

  // Inside a real laid-out viewport, data-anchor-hidden triggers onAnchorHidden.
  setDocumentViewport(1280, 800);
  act(() => {
    positioner.removeAttribute("data-anchor-hidden");
    positioner.setAttribute("data-anchor-hidden", "");
  });
  await waitFor(() => {
    assert.equal(hiddenCalls, 1, "real viewport closes menu when anchor hides");
  });

  // Clear manual data-anchor-hidden before testing anchor swap lifecycle.
  act(() => {
    positioner.removeAttribute("data-anchor-hidden");
  });

  // Swapping anchor from element `host` to a fixed-point anchor (no contextElement)
  // clears trackedElement so detaching `host` afterward does NOT falsely dismiss.
  let swapCalls = 0;
  const swapAnchorA = capturePointAnchor(40, 60, host);
  const fixedAnchor = capturePointAnchor(90, 90, null);
  view.rerender(<TestMenu anchor={swapAnchorA} onAnchorHidden={undefined} />);
  // Transition onAnchorHidden from undefined -> callback + swap to fixedAnchor.
  view.rerender(<TestMenu anchor={fixedAnchor} onAnchorHidden={() => { swapCalls += 1; }} />);
  act(() => {
    host.remove();
  });
  await act(async () => { await Promise.resolve(); });
  assert.equal(swapCalls, 0, "detaching previous anchor does not dismiss after swap to fixed-point anchor");

  // Swapping to an already-detached element anchor immediately dismisses.
  const detachedEl = document.createElement("div");
  view.rerender(<TestMenu anchor={detachedEl} onAnchorHidden={() => { swapCalls += 1; }} />);
  await waitFor(() => {
    assert.equal(swapCalls, 1, "swapping to an already-detached element immediately closes");
  });
  view.unmount();

  // Separate mount: removing the anchor's DOM node WITHOUT any scroll/resize event closes immediately.
  let detachCalls = 0;
  const row = document.createElement("div");
  document.body.appendChild(row);
  const detachAnchor = capturePointAnchor(40, 60, row);
  const view2 = render(
    <TestMenu anchor={detachAnchor} onAnchorHidden={() => { detachCalls += 1; }} testId="test-detach-menu" />,
  );
  await waitFor(() => {
    assert.equal(screen.queryByTestId("test-detach-menu") !== null, true);
  });
  act(() => {
    row.remove();
  });
  await waitFor(() => {
    assert.equal(detachCalls, 1, "detaching contextElement closes menu immediately without scroll");
  });
  view2.unmount();
});
