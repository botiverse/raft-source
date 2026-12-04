// DMs without threads, a Lab (#proj-chat:#49, flag dm_main_timeline_lab_v0):
// in the viewer's DM with an agent, nothing on a message starts a thread reply
// (hover toolbar, context menu); an existing thread still opens from its
// replies badge. A DM with a person, and the flag off, are as before.
import "./helpers/domSetup";

import assert from "node:assert/strict";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { afterEach, test, vi } from "vitest";
import { DM_MAIN_TIMELINE_LAB_FEATURE_FLAG_KEY } from "@botiverse/raft-shared";

import MessageItem from "../src/components/message/MessageItem";
import { useAuthStore } from "../src/store/authStore";
import { useChannelStore } from "../src/store/channelStore";
import type { Message } from "../src/store/messageStore";
import { resetServerFeatureFlagsForTests, setServerFeatureFlagForTests } from "../src/store/serverFeatureFlags";
import { useServerStore } from "../src/store/serverStore";
import { useThreadStore } from "../src/store/threadStore";
import { TestIntlProvider } from "./helpers/intl";

const SERVER_ID = "srv-dmlab";
const AGENT_DM = "dm-agent-1";
const HUMAN_DM = "dm-human-1";
const originalThread = useThreadStore.getState();

afterEach(() => {
  cleanup();
  resetServerFeatureFlagsForTests();
  useThreadStore.setState(originalThread, true);
});

function seed(flag: boolean) {
  useAuthStore.setState({
    user: { id: "u-viewer", email: "v@example.com", name: "cindy", displayName: "Cindy" },
    initialized: true,
    loading: false,
  } as never);
  useServerStore.setState({
    current: { id: SERVER_ID, name: "Raft", slug: "raft", ownerId: "u-viewer", role: "owner", plan: "free" },
    members: [],
    serverEpoch: 1,
  } as never);
  useChannelStore.setState({
    channels: [],
    dmChannels: [
      { id: AGENT_DM, serverId: SERVER_ID, name: "scout", type: "dm", peerType: "agent", peerId: "a-scout", archived: false },
      { id: HUMAN_DM, serverId: SERVER_ID, name: "maya", type: "dm", peerType: "user", peerId: "u-maya", archived: false },
    ],
  } as never);
  setServerFeatureFlagForTests(SERVER_ID, DM_MAIN_TIMELINE_LAB_FEATURE_FLAG_KEY, flag);
}

function message(channelId: string, content: string): Message {
  return {
    id: `msg-${channelId}`,
    channelId,
    senderType: "user",
    senderId: "u-viewer",
    senderName: "cindy",
    senderDisplayName: "Cindy",
    messageType: "chat",
    content,
    createdAt: "2026-11-24T09:00:00.000Z",
    updatedAt: "2026-11-24T09:00:00.000Z",
    reactions: [],
    attachments: [],
    mentions: [],
  } as unknown as Message;
}

function renderMessage(msg: Message, extra: Record<string, unknown> = {}) {
  return render(
    <MemoryRouter initialEntries={[`/s/raft/dm/${msg.channelId}`]}>
      <TestIntlProvider>
        <MessageItem message={msg} channels={[]} mentionMap={new Map()} {...extra} />
      </TestIntlProvider>
    </MemoryRouter>,
  );
}

/** Whether the row offers Reply in thread: in its hover toolbar, and in its context menu. */
function replyInThreadOffered(view: ReturnType<typeof render>, msg: Message) {
  const row = view.container.querySelector<HTMLElement>(`#message-${msg.id}`);
  assert.ok(row);
  fireEvent.pointerEnter(row, { pointerType: "mouse", buttons: 0 });
  assert.ok(row.querySelector('[data-message-affordance="toolbar"]') !== null, "hover toolbar mounted");
  const toolbar = row.querySelector('[data-message-affordance="thread"]') !== null;
  fireEvent.contextMenu(screen.getByText(msg.content));
  const menu = screen.queryByText("Reply in thread") !== null;
  return { toolbar, menu };
}

test("flag on: a DM with an agent offers no Reply in thread, in the hover toolbar or the menu", () => {
  seed(true);
  const msg = message(AGENT_DM, "the venue, and the budget");
  assert.deepEqual(replyInThreadOffered(renderMessage(msg), msg), { toolbar: false, menu: false });
});

test("flag on: a DM with a person still offers Reply in thread", () => {
  seed(true);
  const msg = message(HUMAN_DM, "lunch tomorrow?");
  assert.deepEqual(replyInThreadOffered(renderMessage(msg), msg), { toolbar: true, menu: true });
});

test("flag off: a DM with an agent offers Reply in thread as before", () => {
  seed(false);
  const msg = message(AGENT_DM, "the venue, and the budget");
  assert.deepEqual(replyInThreadOffered(renderMessage(msg), msg), { toolbar: true, menu: true });
});

test("flag on: an existing thread in a DM with an agent still opens from its replies badge", () => {
  seed(true);
  const openThread = vi.fn().mockResolvedValue(undefined);
  useThreadStore.setState({ openThread: openThread as never });
  const msg = message(AGENT_DM, "the report");
  renderMessage(msg, {
    threadSummary: {
      threadChannelId: "thread-1",
      replyCount: 2,
      lastReplyAt: "2026-11-24T09:05:00.000Z",
      participantIds: ["u-viewer"],
      unreadCount: 0,
      firstUnreadMessageId: null,
    },
  });
  fireEvent.click(screen.getByTestId("message-thread-replies-badge"));
  assert.equal(openThread.mock.calls.length, 1, "the badge opens the thread");
});
