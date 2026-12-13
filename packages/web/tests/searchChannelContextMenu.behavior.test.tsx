// DOM nodes never go to node:assert as values (tests/assertionNullCompareGuard.test.ts).
import assert from "node:assert/strict";
import "./helpers/domSetup";
import "./helpers/installResizeObserver";
import { onTestFinished } from "vitest";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";

import { Dialog, DialogContent, DialogTitle } from "@botiverse/raft-ui";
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

// A DismissBackdrop and the menu it belongs to are both on the popup layer
// (z-popup, == z-dialog), so the DOM order decides which is on top. Inside a
// raft-ui Dialog (the task dialog's conversation) Base UI puts the menu in the
// dialog's portal node, not the body: the backdrop must go there too, before
// the menu, or it covers the menu and no item can be hovered or clicked.
// jsdom cannot hit-test, so this checks the structure that decides it.

const overlayResult: SearchEntityResult = {
  key: "channel:ch-1",
  type: "channel",
  title: "general",
  channelId: "ch-1",
};

function overlayMenuAt(row: HTMLElement) {
  return { result: overlayResult, anchor: capturePointAnchor(100, 120, row) };
}

async function backdropAndMenu() {
  return waitFor(() => {
    const backdrop = document.querySelector<HTMLElement>('[data-slot="dismiss-backdrop"]');
    const menu = document.querySelector<HTMLElement>('[role="menu"]');
    const menuPortal = menu?.closest<HTMLElement>('[data-slot="context-menu-portal"]');
    assert.ok(backdrop, "the dismiss backdrop is rendered");
    assert.ok(menuPortal, "the menu is rendered in its portal");
    return { backdrop, menuPortal };
  });
}

test("inside a raft-ui Dialog, the DismissBackdrop is in the dialog's portal node with the menu, before it", async () => {
  let closed = 0;
  const row = makeRow();
  render(
    <TestIntlProvider>
      <Dialog open>
        <DialogContent>
          <DialogTitle>Task</DialogTitle>
          <RowMenu row={row} onClose={() => { closed += 1; }} />
        </DialogContent>
      </Dialog>
    </TestIntlProvider>,
  );
  const { backdrop, menuPortal } = await backdropAndMenu();
  const dialogPortal = document.querySelector<HTMLElement>('[data-slot="dialog-portal"]');
  assert.ok(dialogPortal, "the dialog is rendered in its portal");
  assert.equal(backdrop.parentElement === dialogPortal, true, "the backdrop is in the dialog's portal node");
  assert.equal(menuPortal.parentElement === dialogPortal, true, "the menu's portal is in the dialog's portal node");
  assert.equal(
    Boolean(backdrop.compareDocumentPosition(menuPortal) & Node.DOCUMENT_POSITION_FOLLOWING),
    true,
    "the menu comes after the backdrop, so it paints over it",
  );

  // The backdrop still dismisses, right click included (trapContextMenu).
  const event = new MouseEvent("contextmenu", { bubbles: true, cancelable: true });
  backdrop.dispatchEvent(event);
  assert.equal(event.defaultPrevented, true);
  assert.equal(closed, 1);
  fireEvent.click(backdrop);
  assert.equal(closed, 2);
});

test("outside any overlay, the DismissBackdrop stays in the body, before the menu", async () => {
  const row = makeRow();
  render(
    <TestIntlProvider>
      <RowMenu row={row} onClose={() => {}} />
    </TestIntlProvider>,
  );
  const { backdrop, menuPortal } = await backdropAndMenu();
  assert.equal(backdrop.parentElement === document.body, true, "the backdrop is in the body");
  assert.equal(menuPortal.parentElement === document.body, true, "the menu's portal is in the body");
  assert.equal(Boolean(backdrop.compareDocumentPosition(menuPortal) & Node.DOCUMENT_POSITION_FOLLOWING), true);
});

function RowMenu({ row, onClose }: { row: HTMLElement; onClose: () => void }) {
  return <SearchChannelContextMenu menu={overlayMenuAt(row)} onClose={onClose} onOpen={() => {}} />;
}

/** The row the menu is anchored to, made once per test and removed after it. */
function makeRow(): HTMLElement {
  const row = document.createElement("div");
  document.body.appendChild(row);
  onTestFinished(() => row.remove());
  return row;
}

test("the search's Scope is a TagFilter: a tag per scope, the trigger naming them all, no search row", async () => {
  const { SearchScopeFilter } = await import("../src/features/search/SearchScopeFilter");
  const { en } = await import("../src/i18n/messages/en");
  const changes: string[][] = [];
  render(
    <TestIntlProvider>
      <SearchScopeFilter scopes={["humans", "agents"]} onChange={(next) => { changes.push(next); }} open onOpenChange={() => {}} />
    </TestIntlProvider>,
  );
  const trigger = screen.getByTestId("search-filter-scope-trigger");
  assert.equal(trigger.getAttribute("aria-label"), `${en["search.scope"]}: ${en["search.scopeHumans"]}, ${en["search.scopeAgents"]}`);
  assert.ok(screen.getByRole("button", { name: `Remove ${en["search.scopeHumans"]}` }));
  await waitFor(() => screen.getByRole("option", { name: en["search.scopeMe"] }));
  assert.ok(screen.queryByPlaceholderText(en["ui.tagFilter.searchPlaceholder"]) === null, "three scopes: no search");
  fireEvent.click(screen.getByRole("button", { name: `Clear ${en["search.scope"]}` }));
  assert.deepEqual(changes.at(-1), []);
});
