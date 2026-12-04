import "./helpers/domSetup";
import assert from "node:assert/strict";
import { afterEach, beforeAll, beforeEach, test, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";

import api from "../src/api/client";
import { syncRightPanelStoresFromSearch } from "../src/components/layout/rightPanelUrlSync";
import { loadForwardedBundleRouteCard } from "../src/components/message/forwardedBundleRouteCardChunk";
import MessageItem from "../src/components/message/MessageItem";
import { OpenThreadContext } from "../src/components/message/threadUnreadHold";
import { EvidenceChip } from "../src/raftbench/EvidenceChip";
import { useChannelStore } from "../src/store/channelStore";
import type { Channel } from "../src/store/channelStore";
import type { Message } from "../src/store/messageStore";
import { useServerStore } from "../src/store/serverStore";
import { isSubConversationChannel, useThreadStore } from "../src/store/threadStore";
import { TestIntlProvider } from "./helpers/intl";

const originalChannels = useChannelStore.getState();
const originalServer = useServerStore.getState();
const originalThread = useThreadStore.getState();
const originalApiGet = api.get.bind(api);
const originalApiPost = api.post.bind(api);

function makeChannel(id: string, type: string, extra: Record<string, unknown> = {}): Channel {
  return {
    id,
    name: id,
    description: null,
    type,
    createdAt: "2026-11-20T00:00:00.000Z",
    ...extra,
  } as unknown as Channel;
}

function makeMessage(overrides: Partial<Message> = {}): Message {
  return {
    id: "msg-reply-1",
    channelId: "ch-task-conv",
    senderType: "user",
    senderId: "user-1",
    content: "reply inside task conversation",
    createdAt: "2026-11-20T09:00:00.000Z",
    updatedAt: "2026-11-20T09:00:00.000Z",
    reactions: [],
    attachments: [],
    mentions: [],
    ...overrides,
  } as Message;
}

beforeAll(async () => {
  await loadForwardedBundleRouteCard();
});

beforeEach(() => {
  useServerStore.setState({
    current: { id: "srv-1", slug: "raft", name: "Raft" } as never,
    serverEpoch: 1,
  });
  useChannelStore.setState({
    channels: [
      makeChannel("ch-general", "channel"),
      makeChannel("ch-thread-1", "thread", { parentChannelId: "ch-general", parentMessageId: "parent-1" }),
      makeChannel("ch-task-conv", "task", { parentChannelId: "ch-general", taskId: "task-1" }),
    ],
    dmChannels: [],
  });
  useThreadStore.setState({
    openParentChannelId: null,
    openParentMessageId: null,
    openThreadChannelId: null,
    openServerSlug: null,
    openThreadError: null,
    openThreadLoading: false,
    taskModal: null,
    summaries: {},
    followedThreads: [],
  });
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  api.get = originalApiGet;
  api.post = originalApiPost;
  useChannelStore.setState(originalChannels, true);
  useServerStore.setState(originalServer, true);
  useThreadStore.setState(originalThread, true);
});

test("threadStore refuses opening or creating nested threads under thread or task conversations", async () => {
  const getSpy = vi.fn();
  const postSpy = vi.fn();
  api.get = getSpy as unknown as typeof api.get;
  api.post = postSpy as unknown as typeof api.post;

  assert.equal(isSubConversationChannel("ch-general"), false);
  assert.equal(isSubConversationChannel("ch-thread-1"), true);
  assert.equal(isSubConversationChannel("ch-task-conv"), true);

  // Even a thread channel ID known only via threadStore summaries is recognized.
  useThreadStore.setState({
    summaries: {
      "parent-1": {
        threadChannelId: "ch-summary-only-thread",
        replyCount: 1,
        lastReplyAt: "2026-11-20T09:00:00.000Z",
        participantIds: [],
        unreadCount: 0,
        firstUnreadMessageId: null,
      },
    },
  });
  assert.equal(isSubConversationChannel("ch-summary-only-thread"), true);

  await useThreadStore.getState().openThread({ parentChannelId: "ch-thread-1", parentMessageId: "reply-1" });
  await useThreadStore.getState().openThread({ parentChannelId: "ch-task-conv", parentMessageId: "reply-2" });
  await useThreadStore.getState().openThread({ parentChannelId: "ch-summary-only-thread", parentMessageId: "reply-3" });
  await useThreadStore.getState().openTaskModal({ parentChannelId: "ch-thread-1", parentMessageId: "reply-1" });

  assert.equal(useThreadStore.getState().openParentMessageId, null);
  assert.equal(useThreadStore.getState().taskModal, null);
  assert.equal(getSpy.mock.calls.length, 0);

  // Force-seeded store state still refuses nested thread creation POSTs.
  useThreadStore.setState({
    openParentChannelId: "ch-thread-1",
    openParentMessageId: "reply-1",
    openThreadChannelId: null,
    taskModal: {
      parentChannelId: "ch-task-conv",
      parentMessageId: "reply-2",
      threadChannelId: null,
      serverSlug: "raft",
      focusedMessageId: null,
      focusNonce: 1,
      loading: false,
      error: null,
    },
  });
  await assert.rejects(
    () => useThreadStore.getState().ensureOpenThreadChannel(),
    /Cannot create a thread inside a thread or task conversation/,
  );
  await assert.rejects(
    () => useThreadStore.getState().ensureTaskModalThreadChannel(),
    /Cannot create a thread inside a thread or task conversation/,
  );
  assert.equal(postSpy.mock.calls.length, 0);
});

test("threadStore treats server 400 nested_thread_unsupported as permanent unavailable without retry", async () => {
  api.get = (async () => {
    throw { response: { status: 400, data: { code: "nested_thread_unsupported", error: "Cannot create a thread inside a thread" } } };
  }) as unknown as typeof api.get;

  await useThreadStore.getState().openThread({
    parentChannelId: "unknown-thread-id-not-in-store",
    parentMessageId: "reply-9",
  });
  assert.deepEqual(useThreadStore.getState().openThreadError, {
    parentChannelId: "unknown-thread-id-not-in-store",
    parentMessageId: "reply-9",
    unavailable: true,
    unresolved: true,
  });
});

test("rightPanelUrlSync ignores ?thread= and ?task= targeting a thread or task conversation", () => {
  const getSpy = vi.fn();
  api.get = getSpy as unknown as typeof api.get;

  // Seed a currently open valid thread; a nested ?thread= param closes it rather than opening nested.
  useThreadStore.setState({
    openParentChannelId: "ch-general",
    openParentMessageId: "parent-1",
    openThreadChannelId: "ch-thread-1",
  });
  syncRightPanelStoresFromSearch("?thread=ch-thread-1:reply-1");
  assert.equal(useThreadStore.getState().openParentMessageId, null);

  syncRightPanelStoresFromSearch("?thread=ch-task-conv:reply-2");
  assert.equal(useThreadStore.getState().openParentMessageId, null);

  syncRightPanelStoresFromSearch("?task=ch-thread-1:reply-1");
  assert.equal(useThreadStore.getState().taskModal, null);
  assert.equal(getSpy.mock.calls.length, 0);
});

test("EvidenceChip refuses to open a nested thread when channelId is a thread or task conversation", async () => {
  const openThreadSpy = vi.fn();
  useThreadStore.setState({ openThread: openThreadSpy as never });

  render(
    <TestIntlProvider>
      <EvidenceChip target="#thread-fc8d488f" messageId="12345678-1111-2222-3333-444444444444" channelId="ch-thread-1" />
    </TestIntlProvider>,
  );

  const link = screen.getByRole("link");
  fireEvent.click(link);
  await waitFor(() => {
    assert.ok(screen.queryByRole("link") === null, "chip becomes muted/unavailable after refusing nested thread");
  });
  assert.equal(openThreadSpy.mock.calls.length, 0);
});

test("MessageItem inside a task conversation never offers a reply's own Follow thread action", () => {
  const msg = makeMessage({ id: "task-msg-1", channelId: "ch-task-conv" });
  render(
    <MemoryRouter>
      <TestIntlProvider>
        <OpenThreadContext.Provider value={{ threadChannelId: "ch-task-conv", parentMessageId: null }}>
          <MessageItem
            message={msg}
            channels={useChannelStore.getState().channels}
            parentChannelId="ch-general"
            hideThreadActions
            showThreadFollowAction
            threadSummary={{
              threadChannelId: "legacy-nested-thread",
              replyCount: 2,
              lastReplyAt: "2026-11-20T09:05:00.000Z",
              participantIds: ["user-1"],
              unreadCount: 0,
              firstUnreadMessageId: null,
            }}
          />
        </OpenThreadContext.Provider>
      </TestIntlProvider>
    </MemoryRouter>,
  );

  const row = screen.getByText("reply inside task conversation");
  fireEvent.contextMenu(row);
  assert.ok(screen.queryByText("Follow thread") === null, "own Follow thread must not appear inside a task conversation");
  assert.ok(screen.queryByText("Reply in thread") === null, "Reply in thread must not appear inside a task conversation");
});

test("forwarded thread source without canonicalTarget resolves thread parent via channel identity instead of nesting on the reply", async () => {
  const openThreadSpy = vi.fn().mockResolvedValue(undefined);
  useThreadStore.setState({ openThread: openThreadSpy as never });

  api.get = (async (url: string) => {
    if (url.startsWith("/messages/context/reply-77")) {
      return { data: { canonicalTarget: null } };
    }
    if (url === "/channels/ch-thread-1") {
      return {
        data: {
          id: "ch-thread-1",
          type: "thread",
          parentChannelId: "ch-general",
          parentMessageId: "parent-1",
        },
      };
    }
    throw new Error(`Unexpected GET ${url}`);
  }) as unknown as typeof api.get;

  const forwardedMsg = makeMessage({
    id: "fwd-msg-1",
    channelId: "ch-general",
    content: "Forwarded bundle",
    actionMetadata: {
      kind: "forwarded-bundle",
      version: 1,
      forwardedItems: [
        {
          sourceMessageId: "reply-77",
          sourceThreadId: "ch-thread-1",
          parentChannelId: "ch-general",
          sourceTargetId: "ch-thread-1",
          sourceTargetSnapshot: {
            id: "ch-thread-1",
            type: "thread",
            label: "#general",
            labelVisibility: "public",
          },
          provenanceState: "available",
          sourceAuthorSnapshot: { type: "user", id: "user-2", name: "Alice" },
          sourceCreatedAt: "2026-11-20T08:00:00.000Z",
          contentSnapshot: "Original thread reply text",
        },
      ],
    },
  } as Partial<Message>);

  render(
    <MemoryRouter>
      <TestIntlProvider>
        <MessageItem
          message={forwardedMsg}
          channels={useChannelStore.getState().channels}
          parentChannelId="ch-general"
          onOpenThread={openThreadSpy}
        />
      </TestIntlProvider>
    </MemoryRouter>,
  );

  const sourceButton = screen.getByTestId("forwarded-bundle-source-label");
  fireEvent.click(sourceButton);

  await waitFor(() => {
    assert.equal(openThreadSpy.mock.calls.length, 1);
  });
  assert.deepEqual(openThreadSpy.mock.calls[0]?.[0], {
    parentChannelId: "ch-general",
    parentMessageId: "parent-1",
    focusedMessageId: "reply-77",
    initialThreadChannelId: "ch-thread-1",
  });
});

test("forwarded thread source without canonicalTarget or resolvable thread parent never opens a nested thread on the reply", async () => {
  const openThreadSpy = vi.fn().mockResolvedValue(undefined);
  useThreadStore.setState({ openThread: openThreadSpy as never });

  let channelFetchCalled = false;
  api.get = (async (url: string) => {
    if (url.startsWith("/messages/context/reply-88")) {
      return { data: { canonicalTarget: null } };
    }
    if (url === "/channels/ch-thread-missing") {
      channelFetchCalled = true;
      throw { response: { status: 404 } };
    }
    throw new Error(`Unexpected GET ${url}`);
  }) as unknown as typeof api.get;

  const forwardedMsg = makeMessage({
    id: "fwd-msg-2",
    channelId: "ch-general",
    content: "Forwarded bundle",
    actionMetadata: {
      kind: "forwarded-bundle",
      version: 1,
      forwardedItems: [
        {
          sourceMessageId: "reply-88",
          sourceThreadId: "ch-thread-missing",
          parentChannelId: "ch-general",
          sourceTargetId: "ch-thread-missing",
          sourceTargetSnapshot: {
            id: "ch-thread-missing",
            type: "thread",
            label: "#general",
            labelVisibility: "public",
          },
          provenanceState: "available",
          sourceAuthorSnapshot: { type: "user", id: "user-2", name: "Alice" },
          sourceCreatedAt: "2026-11-20T08:00:00.000Z",
          contentSnapshot: "Missing thread reply text",
        },
      ],
    },
  } as Partial<Message>);

  render(
    <MemoryRouter>
      <TestIntlProvider>
        <MessageItem
          message={forwardedMsg}
          channels={useChannelStore.getState().channels}
          parentChannelId="ch-general"
          onOpenThread={openThreadSpy}
        />
      </TestIntlProvider>
    </MemoryRouter>,
  );

  fireEvent.click(screen.getByTestId("forwarded-bundle-source-label"));
  await waitFor(() => {
    assert.equal(channelFetchCalled, true);
  });
  assert.equal(openThreadSpy.mock.calls.length, 0);
});
