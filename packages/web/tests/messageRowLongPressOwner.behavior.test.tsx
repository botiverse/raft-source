// A long press belongs to the layer that owns it (raft-ui 0.104.0, DS Tooltip › Touch screens). A message row
// owns its long press: holding it opens the message menu, and the tooltips inside leave the hold to it. A card
// button disabled with a reason takes the hold back (`openOnLongPress`), so its reason shows on a phone: that hold
// opens the reason, never the message menu as well. Without the row's owner mark, a hold on any tooltip trigger in
// the row opened both; without `openOnLongPress` (or with the row arming its timer anyway) the reason never showed
// alone.
import "./helpers/domSetup";
import assert from "node:assert/strict";
import { afterEach, beforeAll, beforeEach, test } from "vitest";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { LONG_PRESS_OWNER_ATTRIBUTE, TOOLTIP_LONG_PRESS_ATTRIBUTE } from "@botiverse/raft-ui";
import { MESSAGE_CARD_KIND } from "@botiverse/raft-shared";

import { loadMessageCardBody } from "../src/components/message/messageCardBodyChunk";
import MessageItem from "../src/components/message/MessageItem";
import { useChannelStore } from "../src/store/channelStore";
import type { Channel } from "../src/store/channelStore";
import type { Message } from "../src/store/messageStore";
import { useServerStore } from "../src/store/serverStore";
import { TestIntlProvider } from "./helpers/intl";

const MENU = "Message context menu";
const REASON = "Update Raft to use this button";
const general = { id: "ch-general", name: "general", description: null, type: "channel", createdAt: "2026-11-20T00:00:00.000Z" } as unknown as Channel;
const card = {
  version: 1,
  root: "row",
  elements: {
    row: { type: "Stack", props: {}, children: ["approve"] },
    approve: { type: "Button", props: { label: "Approve", action: { kind: "navigate", url: "https://example.test/approve" }, disabledReason: REASON } },
  },
};
const message = {
  id: "msg-card",
  channelId: "ch-general",
  senderType: "user",
  senderId: "user-1",
  senderName: "Ann",
  content: "An approval card",
  createdAt: "2026-11-20T09:00:00.000Z",
  updatedAt: "2026-11-20T09:00:00.000Z",
  reactions: [],
  attachments: [],
  mentions: [],
  actionMetadata: { kind: MESSAGE_CARD_KIND, revision: 1, updatedAt: "2026-11-20T09:00:00.000Z", card },
} as unknown as Message;

beforeAll(async () => {
  await loadMessageCardBody();
});

beforeEach(() => {
  useServerStore.setState({ current: { id: "srv-1", slug: "raft", name: "Raft" } as never, serverEpoch: 1 });
  useChannelStore.setState({ channels: [general], dmChannels: [] });
});

afterEach(() => {
  cleanup();
});

function renderRow() {
  const view = render(
    <MemoryRouter>
      <TestIntlProvider>
        <MessageItem message={message} channels={[general]} mentionMap={new Map()} />
      </TestIntlProvider>
    </MemoryRouter>,
  );
  const row = view.container.querySelector<HTMLElement>(`#message-${message.id}`);
  assert.ok(row, "the message row");
  return { row, menuOpen: () => screen.queryByRole("menu", { name: MENU }) !== null };
}

/** A finger going down on `target` as a phone sends it: the pointer first, then the touch. */
function fingerDown(target: Element) {
  fireEvent.pointerDown(target, { pointerType: "touch", pointerId: 1, isPrimary: true, clientX: 40, clientY: 20 });
  fireEvent.touchStart(target, { touches: [{ clientX: 40, clientY: 20 }] });
}

function fingerUp(target: Element) {
  fireEvent.pointerUp(target, { pointerType: "touch", pointerId: 1, isPrimary: true, clientX: 40, clientY: 20 });
  fireEvent.touchEnd(target, { changedTouches: [{ clientX: 40, clientY: 20 }] });
}

/** Past the design system's 500ms long press, on real timers (the row's and the tooltip's). */
async function holdPastLongPress() {
  await act(() => new Promise((resolve) => setTimeout(resolve, 700)));
}

test("the message row owns its long press", () => {
  const { row } = renderRow();
  assert.equal(row.hasAttribute(LONG_PRESS_OWNER_ATTRIBUTE), true);
});

test("a hold on a card button disabled with a reason opens the reason, not the message menu", async () => {
  const { menuOpen } = renderRow();
  const button = screen.getByRole("button", { name: "Approve" });
  assert.equal(button.getAttribute("aria-disabled"), "true");
  assert.equal(button.hasAttribute("disabled"), false, "focusable when disabled: it still takes the touch");
  assert.equal(button.hasAttribute(TOOLTIP_LONG_PRESS_ATTRIBUTE), true, "the button takes the hold back from the row");

  fingerDown(button);
  await holdPastLongPress();
  await waitFor(() => assert.equal(button.hasAttribute("data-popup-open"), true, "the reason's tooltip opened"));
  assert.equal(screen.getAllByText(REASON).some((node) => node.closest("[data-slot='tooltip-content'], [role='tooltip']") !== null), true, "showing the reason");
  assert.equal(menuOpen(), false, "the message menu stayed shut");
  fingerUp(button);
  assert.equal(menuOpen(), false);
});

test("a hold on the row itself still opens the message menu", async () => {
  const { row, menuOpen } = renderRow();
  const body = screen.getByText(/Approve/).closest("[data-message-card]") ?? row;
  // On the card's frame, outside the button: the row's hold, as before.
  fingerDown(body);
  await waitFor(() => assert.equal(menuOpen(), true), { timeout: 5000 });
  fingerUp(body);
  assert.equal(menuOpen(), true, "lifting the finger leaves it open");
  // The open menu is a raft-ui ContextMenu, modal for assistive technology: the page under it is aria-hidden.
  assert.equal(screen.getByRole("button", { name: "Approve", hidden: true }).hasAttribute("data-popup-open"), false, "no tooltip with it");
});
