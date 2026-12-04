import "./helpers/domSetup";

import assert from "node:assert/strict";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { createElement } from "react";
import { MemoryRouter } from "react-router-dom";
import { vi } from "vitest";

import ConnectedMessageItem from "../src/components/message/MessageItem";
import { SENDER_MENTION_INSERT_EVENT } from "../src/components/message/senderMentionInsert";
import { ROW_HOVER_PORTAL_DWELL_MS } from "../src/components/message/useRowHoverActivation";
import type { Message } from "../src/store/messageStore";
import { useAuthStore } from "../src/store/authStore";
import { useServerStore } from "../src/store/serverStore";
import { TestIntlProvider } from "./helpers/intl";

const BASE_MESSAGE: Message = {
  id: "msg-p2-1",
  channelId: "ch-1",
  senderId: "u-sender",
  senderType: "user",
  senderName: "alice",
  senderDisplayName: "Alice",
  content: "Hello lazy row chrome",
  createdAt: "2026-11-23T04:00:00.000Z",
  updatedAt: "2026-11-23T04:00:00.000Z",
  reactions: [
    {
      emoji: "👍",
      count: 1,
      reactorIds: ["u-sender"],
      reactorNames: ["Alice"],
    },
  ],
} as unknown as Message;

beforeEach(() => {
  vi.useFakeTimers();
  useAuthStore.setState({
    user: { id: "u-viewer", name: "viewer", displayName: "Viewer", email: "v@example.com", emailVerified: true },
  } as never);
  useServerStore.setState({
    current: { id: "srv-1", slug: "acme", name: "Acme", role: "member" },
    members: [
      { userId: "u-sender", name: "alice", displayName: "Alice", role: "member", avatarUrl: null },
      { userId: "u-viewer", name: "viewer", displayName: "Viewer", role: "member", avatarUrl: null },
    ],
  } as never);
});

afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

function renderRow(
  message: Message = BASE_MESSAGE,
  extraProps: Partial<Parameters<typeof ConnectedMessageItem>[0]> = {},
) {
  return render(
    createElement(
      TestIntlProvider,
      null,
      createElement(
        MemoryRouter,
        { initialEntries: ["/s/acme/channel/ch-1"] },
        createElement(ConnectedMessageItem, {
          message,
          channels: [],
          mentionMap: new Map(),
          ...extraProps,
        }),
      ),
    ),
  );
}

function rowBodyTooltipCount(row: HTMLElement): number {
  return Array.from(row.querySelectorAll("[data-base-ui-tooltip-trigger]"))
    .filter((el) => !el.closest('[data-message-affordance="toolbar"]'))
    .length;
}

test("unhovered message row skips MessageHoverToolbar, Tooltip triggers, and PreviewCard until mouse hover dwell", () => {
  const view = renderRow();
  const row = view.container.querySelector<HTMLElement>(`#message-${BASE_MESSAGE.id}`);
  assert.ok(row !== null, "message row rendered");

  // Unhovered: no hover toolbar and no Base UI tooltip / preview-card trigger attributes mounted.
  assert.ok(row.querySelector('[data-message-affordance="toolbar"]') === null, "hover toolbar is lazy before pointerenter");
  assert.ok(row.querySelector('[data-testid="message-toolbar-focus-proxy"]') !== null, "keyboard focus proxy stands in for toolbar");
  assert.equal(rowBodyTooltipCount(row), 0, "no eager row-body TooltipTrigger mounted");
  assert.equal(row.querySelectorAll('[data-slot="preview-card-trigger"]').length, 0, "no eager PreviewCardTrigger mounted");

  // Mouse enters the row -> sibling hover toolbar mounts immediately; row-body portals wait for brief dwell.
  fireEvent.pointerEnter(row, { pointerType: "mouse", buttons: 0 });
  assert.ok(row.querySelector('[data-message-affordance="toolbar"]') !== null, "hover toolbar mounts immediately on mouse enter");
  assert.ok(row.querySelector('[data-testid="message-toolbar-focus-proxy"]') === null, "proxy unmounts once toolbar mounts");
  assert.equal(rowBodyTooltipCount(row), 0, "row-body portals wait for dwell to prevent mid-click remount");

  // After hover dwell -> row-body tooltips & preview-card triggers mount cleanly.
  act(() => {
    vi.advanceTimersByTime(ROW_HOVER_PORTAL_DWELL_MS);
  });
  assert.ok(rowBodyTooltipCount(row) > 0, "row-body RUI tooltips mount after row hover dwell");
  assert.ok(row.querySelector('[data-message-affordance="reaction"]') !== null, "reaction action present in toolbar");
  assert.ok(row.querySelector('[data-message-affordance="thread"]') !== null, "reply-in-thread action present in toolbar");
  assert.ok(row.querySelector('[data-message-affordance="bookmark"]') !== null, "bookmark action present in toolbar");
});

test("rapid pointer sweep across a row mounts zero row-body Tooltip/PreviewCard portals", () => {
  const view = renderRow();
  const row = view.container.querySelector<HTMLElement>(`#message-${BASE_MESSAGE.id}`)!;

  fireEvent.pointerEnter(row, { pointerType: "mouse", buttons: 0 });
  act(() => {
    vi.advanceTimersByTime(ROW_HOVER_PORTAL_DWELL_MS - 10);
  });
  fireEvent.pointerLeave(row, { pointerType: "mouse" });
  act(() => {
    vi.advanceTimersByTime(ROW_HOVER_PORTAL_DWELL_MS * 2);
  });

  assert.equal(rowBodyTooltipCount(row), 0, "rapid sweep cancels row-body portal dwell cleanly");
  assert.equal(row.querySelectorAll('[data-slot="preview-card-trigger"]').length, 0, "rapid sweep mounts zero preview cards");
});

test("fast move-and-click onto an interactive row button never remounts mid-press or swallows click", () => {
  const onMention = vi.fn();
  window.addEventListener(SENDER_MENTION_INSERT_EVENT, onMention);
  try {
    const view = renderRow(BASE_MESSAGE);
    const row = view.container.querySelector<HTMLElement>(`#message-${BASE_MESSAGE.id}`)!;
    const senderBefore = screen.getByTestId(`message-sender-mention-${BASE_MESSAGE.id}`);

    fireEvent.pointerEnter(row, { pointerType: "mouse", buttons: 0 });
    // Immediate pointerdown before dwell expires cancels portal wrapping until pointerup.
    fireEvent.pointerDown(senderBefore, { pointerType: "mouse", buttons: 1 });
    act(() => {
      vi.advanceTimersByTime(ROW_HOVER_PORTAL_DWELL_MS * 2);
    });

    const senderDuringPress = screen.getByTestId(`message-sender-mention-${BASE_MESSAGE.id}`);
    assert.ok(senderDuringPress === senderBefore, "sender button DOM node stays identical through pointerdown so click never drops");
    assert.equal(rowBodyTooltipCount(row), 0, "row-body hover portals stay deferred while pointer button is down");

    fireEvent.pointerUp(window, { pointerType: "mouse" });
    fireEvent.click(senderDuringPress);
    assert.equal(onMention.mock.calls.length, 1, "click handler fires cleanly without miss-click");
  } finally {
    window.removeEventListener(SENDER_MENTION_INSERT_EVENT, onMention);
  }
});

test("touch tap and text drag across a row never mount hover portals or remount buttons", () => {
  const view = renderRow();
  const row = view.container.querySelector<HTMLElement>(`#message-${BASE_MESSAGE.id}`)!;
  const senderBefore = screen.getByTestId(`message-sender-mention-${BASE_MESSAGE.id}`);

  // Touch tap + synthetic compatibility mouseEnter within 500ms must stay portal-free.
  fireEvent.pointerEnter(row, { pointerType: "touch" });
  fireEvent.mouseEnter(row);
  fireEvent.pointerDown(senderBefore, { pointerType: "touch" });
  act(() => {
    vi.advanceTimersByTime(ROW_HOVER_PORTAL_DWELL_MS * 2);
  });
  fireEvent.pointerUp(window, { pointerType: "touch" });
  act(() => {
    vi.advanceTimersByTime(ROW_HOVER_PORTAL_DWELL_MS * 2);
  });
  assert.ok(screen.getByTestId(`message-sender-mention-${BASE_MESSAGE.id}`) === senderBefore, "touch tap never remounts button");
  assert.equal(row.querySelectorAll("[data-base-ui-tooltip-trigger]").length, 0, "touch tap mounts zero hover portals");

  // Mouse drag selection across row (buttons === 1) must not mount toolbar or portals mid-drag.
  act(() => {
    vi.advanceTimersByTime(600);
  });
  fireEvent.pointerEnter(row, { pointerType: "mouse", buttons: 1 });
  act(() => {
    vi.advanceTimersByTime(ROW_HOVER_PORTAL_DWELL_MS * 2);
  });
  assert.ok(row.querySelector('[data-message-affordance="toolbar"]') === null, "mouse drag does not mount toolbar mid-selection");
  assert.equal(row.querySelectorAll("[data-base-ui-tooltip-trigger]").length, 0, "mouse drag does not mount portals mid-selection");
});

test("keyboard Tab onto focus proxy mounts MessageHoverToolbar and moves focus to its first action button", () => {
  const view = renderRow();
  const row = view.container.querySelector<HTMLElement>(`#message-${BASE_MESSAGE.id}`)!;
  const proxy = screen.getByTestId("message-toolbar-focus-proxy");

  fireEvent.focus(proxy);

  const toolbar = row.querySelector<HTMLElement>('[data-message-affordance="toolbar"]');
  assert.ok(toolbar !== null, "toolbar mounted via keyboard focus proxy");
  const firstButton = toolbar.querySelector<HTMLButtonElement>("button:not(:disabled)");
  assert.ok(firstButton !== null, "first toolbar button exists");
  assert.ok(document.activeElement === firstButton, "focus transfers immediately to first toolbar action button");
});

test("keyboard focus on sender name button keeps focus intact without remounting interactive children", () => {
  const view = renderRow();
  const row = view.container.querySelector<HTMLElement>(`#message-${BASE_MESSAGE.id}`)!;
  const senderButton = screen.getByTestId(`message-sender-mention-${BASE_MESSAGE.id}`);

  senderButton.focus();
  fireEvent.focus(senderButton);

  assert.ok(document.activeElement === senderButton, "sender button retains focus and is not remounted by focus-activated portals");
  assert.ok(row.querySelector('[data-message-affordance="toolbar"]') !== null, "row focus still activates MessageHoverToolbar");
});
