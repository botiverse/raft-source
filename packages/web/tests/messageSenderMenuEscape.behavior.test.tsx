// DOM nodes never go to node:assert as values (tests/assertionNullCompareGuard.test.ts).
// A message's sender-name menu (right click on the name: Copy name / handle) closes on Esc. It is an
// raft-ui ContextMenu whose own Esc is cancelled for MessageItem to own, so it needs a layer of its
// own; with none, Esc did nothing (dismiss audit, PR 6).
import "./helpers/domSetup";
import assert from "node:assert/strict";
import { afterEach, beforeEach, test } from "vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";

import MessageItem from "../src/components/message/MessageItem";
import { useChannelStore } from "../src/store/channelStore";
import type { Channel } from "../src/store/channelStore";
import type { Message } from "../src/store/messageStore";
import { useServerStore } from "../src/store/serverStore";
import { TestIntlProvider } from "./helpers/intl";

const general = { id: "ch-general", name: "general", description: null, type: "channel", createdAt: "2026-11-20T00:00:00.000Z" } as unknown as Channel;
const message = {
  id: "msg-1",
  channelId: "ch-general",
  senderType: "user",
  senderId: "user-1",
  senderName: "Ann",
  content: "hello",
  createdAt: "2026-11-20T09:00:00.000Z",
  updatedAt: "2026-11-20T09:00:00.000Z",
  reactions: [],
  attachments: [],
  mentions: [],
} as unknown as Message;

beforeEach(() => {
  useServerStore.setState({ current: { id: "srv-1", slug: "raft", name: "Raft" } as never, serverEpoch: 1 });
  useChannelStore.setState({ channels: [general], dmChannels: [] });
});

afterEach(() => {
  cleanup();
});

test("Esc closes a message's sender-name menu", () => {
  render(
    <MemoryRouter>
      <TestIntlProvider>
        <MessageItem message={message} channels={[general]} mentionMap={new Map()} />
      </TestIntlProvider>
    </MemoryRouter>,
  );
  fireEvent.contextMenu(screen.getAllByText("Ann")[0]!);
  assert.equal(screen.queryByRole("menu", { name: "Sender context menu" }) !== null, true, "the menu opened");

  fireEvent.keyDown(document.body, { key: "Escape" });
  assert.equal(screen.queryByRole("menu", { name: "Sender context menu" }) === null, true, "Esc closed it");
});
