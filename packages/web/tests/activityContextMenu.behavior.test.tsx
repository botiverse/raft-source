// DOM nodes never go to node:assert as values (tests/assertionNullCompareGuard.test.ts).
import assert from "node:assert/strict";
import "./helpers/domSetup";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";

import { TestIntlProvider } from "./helpers/intl";
import { capturePointAnchor } from "../src/components/ui/popupAnchor";
import { InboxContextMenu } from "../src/components/thread/InboxContextMenu";
import type { InboxItem } from "../src/store/inboxStore";

// The Activity row menu is a raft-ui ContextMenu whose open state ThreadsInbox
// holds (opened at the right-click or long press, closed by its
// DismissBackdrop, its Esc layer and each item's own action).

afterEach(() => {
  cleanup();
});

test("InboxContextMenu is a raft-ui ContextMenu: runs onDone + onClose, closes on Esc, and closes when its row detaches without scroll", async () => {
  const row = document.createElement("div");
  document.body.appendChild(row);
  let closed = 0;
  let doneItemId: string | null = null;
  const item = {
    kind: "channel",
    channelId: "ch-inbox-1",
    channelName: "general",
    channelType: "public",
    unreadCount: 0,
    hasMention: false,
    lastActivityAt: "2026-11-19T08:00:00.000Z",
    lastMessagePreview: "hello",
    lastMessageSenderId: "u1",
    lastMessageSenderName: "Alice",
    lastMessageSenderType: "user",
    latestDelegatedBy: null,
    latestRetracted: false,
  } as unknown as InboxItem;

  const view = render(
    <TestIntlProvider>
      <InboxContextMenu
        ctxMenu={{ anchor: capturePointAnchor(60, 80, row), item }}
        onClose={() => { closed += 1; }}
        onDone={(picked) => { doneItemId = picked.kind === "channel" ? picked.channelId : null; }}
        onUnfollow={() => {}}
      />
    </TestIntlProvider>,
  );

  await waitFor(() => {
    const menu = screen.queryByTestId("activity-context-menu");
    assert.equal(menu !== null, true);
    assert.equal(menu?.getAttribute("data-slot"), "context-menu-content");
    assert.equal(menu?.getAttribute("role"), "menu");
  });

  const menuItems = screen.getAllByRole("menuitem");
  const doneButton = menuItems.find((el) => /done/i.test(el.textContent ?? ""));
  assert.equal(doneButton !== undefined, true);
  fireEvent.click(doneButton!);
  assert.equal(doneItemId, "ch-inbox-1");
  assert.equal(closed, 1);

  // Esc closes it (the dismiss audit: it did nothing, the popover's own Esc being cancelled), with the focus on an
  // item or nowhere in particular.
  fireEvent.keyDown(menuItems[0]!, { key: "Escape" });
  assert.equal(closed, 2, "Esc on an item closes InboxContextMenu");
  fireEvent.keyDown(document.body, { key: "Escape" });
  assert.equal(closed, 3, "Esc with the focus on the page closes InboxContextMenu");

  act(() => {
    row.remove();
  });
  await waitFor(() => {
    assert.equal(closed, 4, "detaching anchored row closes InboxContextMenu without scroll");
  });
  view.unmount();
});
