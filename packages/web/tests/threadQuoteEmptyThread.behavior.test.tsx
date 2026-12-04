import assert from "node:assert/strict";
import "./helpers/domSetup";
import { cleanup, fireEvent, render, renderHook, screen, waitFor, within } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import type { IntlShape } from "react-intl";

import api from "../src/api/client";
import MessageItem from "../src/components/message/MessageItem";
import { OpenThreadContext } from "../src/components/message/threadUnreadHold";
import { MessageInput } from "../src/features/composer/MessageInput";
import { useComposerQuoteStore } from "../src/features/composer/composerQuoteStore";
import { clearDraftPendingFilesForTests, clearFailedSendMentionsForTests } from "../src/features/composer/draftPendingFilesCache";
import { useThreadTimelineRows } from "../src/features/thread/useThreadTimelineRows";
import { useAuthStore } from "../src/store/authStore";
import { useChannelStore } from "../src/store/channelStore";
import type { Message } from "../src/store/messageStore";
import { useServerStore } from "../src/store/serverStore";
import { TestIntlProvider } from "./helpers/intl";
import { resetUploadCapability, withUploadCapability } from "./helpers/uploadCapability";

// cs43: in a thread nobody has replied to yet (no thread conversation exists),
// Quote on the thread's first message landed in the channel composer behind
// the panel instead of the thread composer (`pending-thread:<parent id>`).

const CHANNEL_ID = "chan-cs43";
const SERVER_ID = "srv-cs43";
const PARENT_ID = "parent-cs43";
const originalApiGet = api.get;
const TIMELINE_CHANNELS = [{ id: CHANNEL_ID, name: "general", description: null, type: "channel" as const, createdAt: "2026-11-01T00:00:00.000Z" }];

afterEach(() => {
  cleanup();
  api.get = originalApiGet;
  useComposerQuoteStore.getState().clearAll();
  clearDraftPendingFilesForTests();
  clearFailedSendMentionsForTests();
  resetUploadCapability();
});

const PARENT: Message = {
  id: PARENT_ID,
  channelId: CHANNEL_ID,
  senderType: "user",
  senderId: "user-2",
  senderName: "peer",
  senderDisplayName: "Peer",
  messageType: "chat",
  content: "Can we ship this today?",
  createdAt: "2026-11-25T07:00:00.000Z",
};
const NO_MENTIONS = new Map();
const CHANNEL_ROUTE = [`/s/raft/channel/${CHANNEL_ID}`];
const EMPTY_THREAD = { threadChannelId: null, parentMessageId: PARENT_ID };

function seedStores() {
  api.get = withUploadCapability((async () => ({ data: [] })) as unknown as typeof api.get);
  useAuthStore.setState({
    user: { id: "user-1", email: "u@example.com", name: "artea", displayName: "Artea", composerSendKey: "enter" },
    initialized: true,
    loading: false,
  } as never);
  useServerStore.setState({
    current: { id: SERVER_ID, name: "Raft", slug: "raft", ownerId: "user-1", role: "owner", plan: "free" },
    members: [],
    serverEpoch: 1,
  } as never);
  useChannelStore.setState({
    channels: [{ id: CHANNEL_ID, serverId: SERVER_ID, name: "general", type: "channel", archived: false }],
    dmChannels: [],
  } as never);
}

function threadComposerTarget(threadChannelId: string | null): string | undefined {
  const formatMessage = (({ id }: { id: string }) => id) as IntlShape["formatMessage"];
  const { result } = renderHook(() => useThreadTimelineRows({
    messages: [], formatMessage, agentById: new Map(), memberById: new Map(), currentUser: null, currentServer: null,
    threadChannelId, conversationKey: PARENT_ID, parentChannelId: CHANNEL_ID, parentMessageId: PARENT_ID, parentRouteKind: "channel",
    hasMore: false, hasNewer: false, historyLimited: false, loadingOlder: false, loadingNewer: false, showsHiddenTarget: false,
    activeThreadSearchMessageId: null, threadSearchQuery: "", canReactToThread: true, channels: [], externalById: new Map(),
    mentionMap: new Map(), locatedReplyId: null, onOpenProfile: undefined, parentSlot: null, parentSlotHost: document.createElement("div"),
    displayedParentMessageWithThreadId: null, displayedParentTask: null, parentSourceTasks: [], displayedParentThreadSummary: undefined,
    showComposer: true, typingChannelId: null, threadSelectScopedHere: false,
  }), { wrapper: ({ children }) => <TestIntlProvider>{children}</TestIntlProvider> });
  const target = result.current.threadMentionComposerChannelId;
  cleanup();
  return target;
}

test("thread rows target the pending-thread composer before the first reply, the thread's own once it exists", () => {
  seedStores();
  assert.equal(threadComposerTarget(null), `pending-thread:${PARENT_ID}`);
  assert.equal(threadComposerTarget("thread-chan-1"), "thread-chan-1");
});

test("Quote on the first message of an empty thread lands in the thread composer, not the channel composer", async () => {
  seedStores();
  const target = threadComposerTarget(null);
  assert.ok(target);

  render(
    <MemoryRouter initialEntries={CHANNEL_ROUTE}>
      <TestIntlProvider>
        <div data-testid="channel-composer">
          <MessageInput channelId={CHANNEL_ID} channelName="general" />
        </div>
        <OpenThreadContext.Provider value={EMPTY_THREAD}>
          <MessageItem
            message={PARENT}
            mentionMap={NO_MENTIONS}
            channels={TIMELINE_CHANNELS}
            mentionComposerChannelId={target}
            hideThreadActions
            showThreadFollowAction
          />
          <div data-testid="thread-composer">
            <MessageInput channelId={target!} channelName="thread" />
          </div>
        </OpenThreadContext.Provider>
      </TestIntlProvider>
    </MemoryRouter>,
  );

  fireEvent.contextMenu(screen.getByText("Can we ship this today?"));
  fireEvent.click(await screen.findByTestId("message-context-quote"));

  await waitFor(() => {
    assert.ok(within(screen.getByTestId("thread-composer")).getByTestId("composer-quote-bar"));
  });
  assert.ok(within(screen.getByTestId("channel-composer")).queryByTestId("composer-quote-bar") === null, "channel composer gets no quote");
});
