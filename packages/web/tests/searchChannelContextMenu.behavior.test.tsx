// DOM nodes never go to node:assert as values (tests/assertionNullCompareGuard.test.ts).
import assert from "node:assert/strict";
import "./helpers/domSetup";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";

import { TestIntlProvider } from "./helpers/intl";
import { capturePointAnchor } from "../src/components/ui/popupAnchor";
import { SearchChannelContextMenu } from "../src/features/search/SearchChannelContextMenu";
import type { SearchEntityResult } from "../src/features/search/searchEntities";

// The search page's channel menu is a raft-ui ContextMenu whose open state
// MessageSearchPage holds (opened at the right-click, closed by its
// DismissBackdrop, Esc on the menu and its anchor going).

afterEach(() => {
  cleanup();
});

test("SearchChannelContextMenu is a raft-ui ContextMenu: focuses its first item, closes on Escape/backdrop/detach without scroll, and invokes onOpen", async () => {
  const row = document.createElement("div");
  document.body.appendChild(row);
  let closed = 0;
  let opened = 0;
  const result: SearchEntityResult = {
    key: "channel:ch-1",
    type: "channel",
    title: "general",
    channelId: "ch-1",
  };
  const view = render(
    <TestIntlProvider>
      <SearchChannelContextMenu
        menu={{ result, anchor: capturePointAnchor(100, 120, row) }}
        onClose={() => { closed += 1; }}
        onOpen={() => { opened += 1; }}
      />
    </TestIntlProvider>,
  );

  await waitFor(() => {
    const menu = screen.queryByRole("menu");
    assert.equal(menu !== null, true);
    assert.equal(menu?.getAttribute("data-slot"), "context-menu-content");
    const firstItem = menu?.querySelector("[role='menuitem']");
    assert.equal(document.activeElement === firstItem, true, "focuses the first menu item on mount");
  });

  fireEvent.click(screen.getByRole("menuitem"));
  assert.equal(opened, 1);

  fireEvent.keyDown(screen.getByRole("menu"), { key: "Escape" });
  assert.equal(closed, 1);

  const backdrop = document.querySelector('[data-slot="dismiss-backdrop"]');
  assert.equal(backdrop !== null, true);
  fireEvent.click(backdrop!);
  assert.equal(closed, 2);

  act(() => {
    row.remove();
  });
  await waitFor(() => {
    assert.equal(closed, 3, "detaching anchored row closes SearchChannelContextMenu without scroll");
  });
  view.unmount();
});
