/**
 * An Activity row on a touch screen has no Mark as Done at rest, at any width
 * (artin, #proj-mobile:#481; the web follows, raft-design patterns/lists.md):
 * the left swipe and the press-and-hold menu carry it, and the row's button
 * stays for screen readers and keyboards, visually hidden. With a mouse the
 * hover-revealed ghost button is unchanged.
 *
 * jsdom evaluates no media queries, so the CSS half (which button shows, and
 * the content's end room) is checked by the classes that pick it; the swipe
 * half follows the `(pointer: coarse)` query, mocked here, and not the width.
 */
// DOM nodes never go to node:assert as values (tests/assertionNullCompareGuard.test.ts).
import "./helpers/domSetup";
import "./helpers/installResizeObserver";
import assert from "node:assert/strict";
import { act, cleanup, render, screen } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { vi } from "vitest";

vi.mock("../src/api/socket", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/api/socket")>();
  const socket = { on: () => socket, off: () => socket, emit: () => socket, connected: false };
  return { ...actual, getSocket: () => socket, connectSocket: () => {}, disconnectSocket: () => {} };
});

const { default: api } = await import("../src/api/client");
const { ThreadsInbox } = await import("../src/features/thread/ThreadsInbox");
const { useAuthStore } = await import("../src/store/authStore");
import type { User } from "../src/store/authStore";
const { useChannelStore } = await import("../src/store/channelStore");
import type { Channel } from "../src/store/channelStore";
const { DEFAULT_SIDEBAR_ORDER } = await import("../src/store/events/serverEvents");
const { cancelInboxBackgroundRefresh, useInboxStore } = await import("../src/store/inboxStore");
import type { InboxItem } from "../src/store/inboxStore";
const { useServerStore } = await import("../src/store/serverStore");
const { TestIntlProvider } = await import("./helpers/intl");

const originalApi = { get: api.get, post: api.post };
const originalMatchMedia = window.matchMedia;

const CHANNEL: Channel = {
  id: "ch-2", serverId: "server-1", name: "design", description: null, type: "channel", joined: true,
  activityMuteSupported: false, createdAt: "2026-11-22T00:00:00.000Z",
};

const CHANNEL_ITEM: InboxItem = {
  kind: "channel",
  channelId: "ch-2",
  channelName: "design",
  channelType: "channel",
  lastMessageId: "msg-ch2",
  latestActivitySeq: "10",
  firstUnreadMessageId: "msg-ch2",
  firstMentionMessageId: null,
  unreadCount: 1,
  hasMention: false,
  lastMessageAt: "2026-11-22T12:06:00.000Z",
  lastMessagePreview: "design note",
  lastMessageSenderId: "user-alice",
  lastMessageSenderName: "Alice",
  lastMessageSenderType: "user",
  latestDelegatedBy: null,
  latestRetracted: false,
} as unknown as InboxItem;

const OBJECT_ITEM = {
  kind: "object",
  objectKind: "artifact",
  objectId: "art-1",
  summary: null,
  home: { kind: "server" },
  latestEvent: { eventKind: "created", reason: "following", actor: { type: "user", id: "user-alice", name: "Alice" }, at: "2026-11-22T12:04:00.000Z" },
  preview: null,
  target: null,
  unreadCount: 1,
  hasMention: false,
  isFollowing: true,
  lastActivityAt: "2026-11-22T12:04:00.000Z",
  doneFrontierSeq: "1",
} as unknown as InboxItem;

/** A wide window (a tablet, a desktop): touch or a mouse. */
function installWideMatchMedia(coarse: boolean) {
  window.matchMedia = ((query: string) => ({
    matches: query.includes("min-width: 1024px") || query.includes("min-width: 768px") || (coarse && query.includes("pointer: coarse")) || (!coarse && query.includes("pointer: fine")),
    media: query,
    onchange: null,
    addEventListener: () => {},
    removeEventListener: () => {},
    addListener: () => {},
    removeListener: () => {},
    dispatchEvent: () => false,
  })) as unknown as typeof window.matchMedia;
}

beforeEach(() => {
  Object.assign(api, {
    get: async () => ({ data: {}, headers: {} }),
    post: async () => ({ data: {}, headers: {} }),
  });
  useAuthStore.setState({ user: { id: "user-me", name: "me", displayName: "Me" } as User, accessToken: "token", refreshToken: "refresh", initialized: true, loading: false });
  useServerStore.setState({
    current: { id: "server-1", name: "Server 1", slug: "server-1", ownerId: "user-me", role: "member", plan: "free", hideHumansFromMembers: false, createdAt: "2026-11-22T00:00:00.000Z" },
    servers: [],
    members: [],
    sidebarOrder: { ...DEFAULT_SIDEBAR_ORDER },
  } as never);
  useChannelStore.setState({ channels: [CHANNEL], dmChannels: [], loungeChannels: [], channelActivity: {}, loading: false, dmsLoading: false } as never);
  useInboxStore.setState({
    items: [CHANNEL_ITEM, OBJECT_ITEM],
    groups: [],
    filter: "all",
    scope: null,
    channelFilterId: null,
    loading: false,
    loadingMore: false,
    hasMore: false,
    loaded: true,
    totalCount: 1,
    totalUnreadCount: 1,
    activeUnreadCount: 1,
    objectCount: 1,
    objectUnreadCount: 1,
    loadInbox: async () => {},
  } as never);
});

afterEach(() => {
  cleanup();
  cancelInboxBackgroundRefresh();
  Object.assign(api, originalApi);
  window.matchMedia = originalMatchMedia;
  useInboxStore.setState(useInboxStore.getInitialState(), true);
  useChannelStore.setState({ channels: [], dmChannels: [], loungeChannels: [] } as never);
  useServerStore.setState({ current: null, servers: [], members: [], sidebarOrder: DEFAULT_SIDEBAR_ORDER } as never);
});

async function renderInbox() {
  await act(async () => {
    render(
      <MemoryRouter initialEntries={["/s/server-1/activity"]}>
        <ThreadsInbox />
      </MemoryRouter>,
      { wrapper: TestIntlProvider },
    );
  });
  const rows = screen.getAllByTestId("inbox-row");
  assert.equal(rows.length, 2, "a conversation row and an object row");
  return rows;
}

function classOf(row: HTMLElement, testId: string): string {
  const element = row.querySelector(`[data-testid="${testId}"]`);
  assert.equal(element !== null, true, `${testId} is in the row`);
  return element?.getAttribute("class") ?? "";
}

test("a wide touch screen: every Activity row swipes, and its Done is hidden at rest for screen readers and keyboards", async () => {
  installWideMatchMedia(true);
  const rows = await renderInbox();
  for (const row of rows) {
    assert.equal(row.querySelector('[data-testid="inbox-row-swipe-actions"]') !== null, true, "the left swipe's buttons, not only on a phone");
    assert.equal(row.querySelector('[data-testid="inbox-row-swipe-done"]') !== null, true, "the swipe uncovers Done");
    // The ghost hover button is gone on a touch screen; the touch one is visually hidden there.
    assert.match(classOf(row, "conversation-card-actions"), /(^|\s)pointer-coarse:hidden(\s|$)/);
    const touch = classOf(row, "conversation-card-actions-touch");
    assert.match(touch, /(^|\s)sr-only(\s|$)/);
    assert.match(touch, /(^|\s)pointer-coarse:flex(\s|$)/);
    assert.match(touch, /(^|\s)hidden(\s|$)/, "not shown with a mouse");
    assert.match(row.querySelector('[data-testid="inbox-row-done-touch"]')?.getAttribute("aria-label") ?? "", /\S/, "named for screen readers");
    // No room kept for a resting button: the time ends on the content's edge.
    assert.match(classOf(row, "conversation-card-content"), /pointer-coarse:\[--inbox-item-actions-room:0px\]/);
  }
});

test("a mouse, at any width: no swipe, and the hover-revealed ghost Done is unchanged", async () => {
  installWideMatchMedia(false);
  const rows = await renderInbox();
  for (const row of rows) {
    assert.equal(row.querySelector('[data-testid="inbox-row-swipe-actions"]') === null, true, "no swipe");
    const actions = row.querySelector('[data-testid="conversation-card-actions"]');
    assert.equal(actions?.getAttribute("data-reveal"), "hover");
    assert.equal(actions?.querySelector('[data-testid="inbox-row-done"]') != null, true, "the ghost Done");
  }
});
