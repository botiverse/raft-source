import "./helpers/domSetup";
import assert from "node:assert/strict";
import { afterEach, beforeEach, test, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";

import MessageItem from "../src/components/message/MessageItem";
import { MessageActionSheet } from "../src/components/message/MessageActionSheet";
import {
  LONG_PRESS_HOLD_MS,
  MESSAGE_ACTION_SHEET_COMPACT_MAX_FRACTION,
  MESSAGE_ACTION_SHEET_FULL_SNAP,
  MESSAGE_ACTION_SHEET_TAP_CONFIRM_MS,
  isLongPressMoveBeyondTolerance,
  messageActionSheetCompactSnapPoint,
  selectedTextInTextarea,
} from "../src/components/message/messageActionSheetModel";
import type { MessageActionSheetProps } from "../src/components/message/messageActionSheetModel";
import { SELECTED_TEXT_QUOTE_EVENT } from "../src/components/message/selectedTextQuote";
import type { SelectedTextQuoteDetail } from "../src/components/message/selectedTextQuote";
import { PHONE_MEDIA_QUERY } from "../src/components/ui/NarrowDialog";
import { useChannelStore } from "../src/store/channelStore";
import type { Channel } from "../src/store/channelStore";
import { useMessageStore } from "../src/store/messageStore";
import type { Message } from "../src/store/messageStore";
import { useServerStore } from "../src/store/serverStore";
import { MESSAGE_EDIT_DELETE_FEATURE_FLAG_KEY } from "@botiverse/raft-shared";
import api from "../src/api/client";
import LocalizedToastProvider from "../src/components/LocalizedToastProvider";
import { useAuthStore } from "../src/store/authStore";
import { ConversationMessageInput } from "../src/features/composer/ConversationMessageInput";
import { endMessageEdit, useMessageEditStore } from "../src/store/messageEditStore";
import { applyLocalMessagePatch } from "../src/store/messageUpdatedApply";
import { useLocalMessageDeletes } from "../src/components/message/localMessageDeletes";
import { MESSAGE_DELETE_UNDO_MS, flushMessageDelete, isMessageDeletePending, startMessageDelete, undoAllMessageDeletes, undoMessageDelete } from "../src/components/message/messageDeleteUndo";
import type { ToastCommands } from "@botiverse/raft-ui";
import { resetServerFeatureFlagsForTests, setServerFeatureFlagForTests } from "../src/store/serverFeatureFlags";
import { TestIntlProvider } from "./helpers/intl";

const general = {
  id: "ch-general",
  name: "general",
  description: null,
  type: "channel",
  createdAt: "2026-11-28T00:00:00.000Z",
} as unknown as Channel;

const baseMessage = {
  id: "msg-sheet-1",
  channelId: "ch-general",
  senderType: "user",
  senderId: "user-1",
  senderName: "Artea",
  content: "Mobile web message actions should feel crisp and native on touch screens.",
  createdAt: "2026-11-28T09:15:00.000Z",
  updatedAt: "2026-11-28T09:15:00.000Z",
  reactions: [],
  attachments: [],
  mentions: [],
} as unknown as Message;

const originalMatchMedia = window.matchMedia;

function setPhoneViewport(isPhone: boolean) {
  window.matchMedia = ((query: string) => ({
    matches: query === PHONE_MEDIA_QUERY ? isPhone : false,
    media: query,
    onchange: null,
    addEventListener: () => {},
    removeEventListener: () => {},
    addListener: () => {},
    removeListener: () => {},
    dispatchEvent: () => false,
  })) as typeof window.matchMedia;
}

function renderMessageRow() {
  const view = render(
    <MemoryRouter>
      <TestIntlProvider>
        <MessageItem message={baseMessage} channels={[general]} mentionMap={new Map()} />
      </TestIntlProvider>
    </MemoryRouter>,
  );
  const row = view.container.querySelector<HTMLElement>(`#message-${baseMessage.id}`);
  assert.ok(row, "message row mounted");
  return { row };
}

beforeEach(() => {
  useServerStore.setState({ current: { id: "srv-1", slug: "raft", name: "Raft" } as never, serverEpoch: 1 });
  useChannelStore.setState({ channels: [general], dmChannels: [] });
});

afterEach(() => {
  cleanup();
  window.matchMedia = originalMatchMedia;
  vi.restoreAllMocks();
});

test("isLongPressMoveBeyondTolerance honours the 10px threshold", () => {
  assert.equal(isLongPressMoveBeyondTolerance({ x: 100, y: 100 }, { x: 100, y: 100 }), false);
  assert.equal(isLongPressMoveBeyondTolerance({ x: 100, y: 100 }, { x: 106, y: 108 }), false);
  assert.equal(isLongPressMoveBeyondTolerance({ x: 100, y: 100 }, { x: 110, y: 100 }), false);
  assert.equal(isLongPressMoveBeyondTolerance({ x: 100, y: 100 }, { x: 107, y: 108 }), true);
  assert.equal(isLongPressMoveBeyondTolerance({ x: 100, y: 100 }, { x: 100, y: 111 }), true);
});

test("selectedTextInTextarea returns non-whitespace slice or empty string", () => {
  const area = document.createElement("textarea");
  area.value = "hello   world";
  area.selectionStart = 0;
  area.selectionEnd = 0;
  assert.equal(selectedTextInTextarea(area), "");
  area.selectionStart = 5;
  area.selectionEnd = 8;
  assert.equal(selectedTextInTextarea(area), "");
  area.selectionStart = 0;
  area.selectionEnd = 5;
  assert.equal(selectedTextInTextarea(area), "hello");
});

test("phone long-press tolerates <=10px jitter and opens the bottom sheet at Compact instead of ContextMenu", async () => {
  setPhoneViewport(true);
  const { row } = renderMessageRow();

  fireEvent.touchStart(row, { touches: [{ clientX: 80, clientY: 120 }] });
  // Natural finger tremor within 10px tolerance (distance = 5px) must NOT cancel long press.
  fireEvent.touchMove(row, { touches: [{ clientX: 83, clientY: 124 }] });

  await act(() => new Promise((resolve) => setTimeout(resolve, LONG_PRESS_HOLD_MS + 120)));

  const sheet = await waitFor(() => screen.getByTestId("message-action-sheet"));
  assert.equal(sheet.getAttribute("data-sheet-view"), "actions");
  assert.equal(sheet.getAttribute("data-sheet-snap"), String(MESSAGE_ACTION_SHEET_COMPACT_MAX_FRACTION));
  assert.ok(screen.queryByRole("menu", { name: "Message context menu" }) === null, "floating context menu stays shut");

  // Lifting the finger right after opening keeps the sheet open.
  fireEvent.touchEnd(row, { changedTouches: [{ clientX: 83, clientY: 124 }] });
  assert.ok(screen.getByTestId("message-action-sheet"));
});

test("phone touch movement beyond 10px or a second finger cancels the long-press timer", async () => {
  setPhoneViewport(true);
  const { row } = renderMessageRow();

  // Case 1: scroll drag (> 10px).
  fireEvent.touchStart(row, { touches: [{ clientX: 80, clientY: 120 }] });
  fireEvent.touchMove(row, { touches: [{ clientX: 80, clientY: 136 }] });
  await act(() => new Promise((resolve) => setTimeout(resolve, LONG_PRESS_HOLD_MS + 80)));
  assert.ok(screen.queryByTestId("message-action-sheet") === null, "drag cancels long press");
  fireEvent.touchEnd(row, { changedTouches: [{ clientX: 80, clientY: 136 }] });

  // Case 2: multi-touch pinch.
  fireEvent.touchStart(row, { touches: [{ clientX: 80, clientY: 120 }] });
  fireEvent.touchMove(row, {
    touches: [
      { clientX: 80, clientY: 120 },
      { clientX: 140, clientY: 120 },
    ],
  });
  await act(() => new Promise((resolve) => setTimeout(resolve, LONG_PRESS_HOLD_MS + 80)));
  assert.ok(screen.queryByTestId("message-action-sheet") === null, "pinch cancels long press");
});

test("in-sheet morph: Select text enters unselected/disabled, tracks selection, quotes partial, and Back restores snap", async () => {
  const onClose = vi.fn();
  const onSelectTextOpened = vi.fn();
  const quotedDetails: SelectedTextQuoteDetail[] = [];
  const onQuoteEvent = (event: Event) => {
    quotedDetails.push((event as CustomEvent<SelectedTextQuoteDetail>).detail);
  };
  window.addEventListener(SELECTED_TEXT_QUOTE_EVENT, onQuoteEvent);

  try {
    render(
      <TestIntlProvider>
        <MessageActionSheet
          open
          initialView="actions"
          openedAtMs={Date.now() - 1000}
          onClose={onClose}
          onClosed={() => {}}
          showQuickReactions
          onQuickReact={() => {}}
          onEmojiPickerOpened={() => {}}
          onEmojiPicked={() => {}}
          showThreadSection
          showReplyInThread
          onReplyInThread={() => {}}
          showOwnThreadFollow={false}
          threadFollowed={false}
          onToggleOwnThreadFollow={() => {}}
          enclosingThreadFollowed={null}
          enclosingThreadFollowDisabled={false}
          onToggleEnclosingThreadFollow={() => {}}
          showMarkThreadUnread={false}
          onMarkThreadUnread={() => {}}
          showTaskSection
          linkedTaskStatus={null}
          onToggleTaskDone={() => {}}
          onCreateTask={() => {}}
          showQuote
          onQuoteWholeMessage={() => {}}
          onCopyMarkdown={() => {}}
          onCopyLink={() => {}}
          showForward
          onForward={() => {}}
          canSelectText
          onSelectTextOpened={onSelectTextOpened}
          showSelectMessage
          onSelectMessage={() => {}}
          isSaved={false}
          onToggleSave={() => {}}
          showManualTranslation
          manualTranslationPending={false}
          onManualTranslate={() => {}}
          viewContextAgentId={null}
          onViewContext={() => {}}
          showDelete={false}
          onDelete={() => {}}
          showEdit={false}
          onEdit={() => {}}
          senderName="Artea"
          time="09:15"
          markdown={baseMessage.content}
          quoteChannelId="ch-general"
          messageId={baseMessage.id}
          senderType="user"
          createdAt={baseMessage.createdAt}
        />
      </TestIntlProvider>,
    );

    const sheet = screen.getByTestId("message-action-sheet");
    assert.equal(sheet.getAttribute("data-sheet-view"), "actions");
    assert.equal(sheet.getAttribute("data-sheet-snap"), String(MESSAGE_ACTION_SHEET_COMPACT_MAX_FRACTION));

    // Morph in-place to Select text -> Full snap, single drawer, zero overlap.
    fireEvent.click(screen.getByTestId("message-sheet-select-text"));
    assert.equal(onSelectTextOpened.mock.calls.length, 1);
    assert.equal(sheet.getAttribute("data-sheet-view"), "select-text");
    assert.equal(sheet.getAttribute("data-sheet-snap"), String(MESSAGE_ACTION_SHEET_FULL_SNAP));

    const copyBtn = screen.getByTestId("message-sheet-select-copy") as HTMLButtonElement;
    const quoteBtn = screen.getByTestId("message-sheet-select-quote") as HTMLButtonElement;
    assert.equal(copyBtn.disabled, true, "Copy stays disabled with no text selected");
    assert.equal(quoteBtn.disabled, true, "Quote stays disabled with no text selected");

    // Back restores the previous Actions snap point (Compact).
    fireEvent.click(screen.getByTestId("message-sheet-back"));
    assert.equal(sheet.getAttribute("data-sheet-view"), "actions");
    assert.equal(sheet.getAttribute("data-sheet-snap"), String(MESSAGE_ACTION_SHEET_COMPACT_MAX_FRACTION));

    // Re-enter Select text, highlight a passage, verify live count & Quote event.
    fireEvent.click(screen.getByTestId("message-sheet-select-text"));
    await act(async () => {});
    const textarea = document.querySelector<HTMLTextAreaElement>("[data-message-select-text-body='true']");
    assert.ok(textarea, "select-text textarea present");
    textarea.focus();
    textarea.setSelectionRange(0, 10);
    fireEvent.select(textarea);

    await waitFor(() => {
      assert.equal((screen.getByTestId("message-sheet-select-copy") as HTMLButtonElement).disabled, false);
      assert.equal((screen.getByTestId("message-sheet-select-quote") as HTMLButtonElement).disabled, false);
      assert.ok(screen.getByText("10 characters selected"));
    });

    fireEvent.click(screen.getByTestId("message-sheet-select-quote"));
    assert.equal(quotedDetails.length, 1);
    assert.equal(quotedDetails[0]!.rawText, "Mobile web");
    assert.equal(quotedDetails[0]!.quote, "> Mobile web");
    assert.equal(quotedDetails[0]!.source?.isPartial, true);
    assert.equal(onClose.mock.calls.length, 1);
  } finally {
    window.removeEventListener(SELECTED_TEXT_QUOTE_EVENT, onQuoteEvent);
  }
});

test("in-sheet morph: More emojis shows Back from actions and hides Back when opened directly", () => {
  const onEmojiPickerOpened = vi.fn();
  const baseProps = {
    open: true,
    openedAtMs: Date.now() - 1000,
    onClose: () => {},
    onClosed: () => {},
    showQuickReactions: true,
    onQuickReact: () => {},
    onEmojiPickerOpened,
    onEmojiPicked: () => {},
    showThreadSection: false,
    showReplyInThread: false,
    onReplyInThread: () => {},
    showOwnThreadFollow: false,
    threadFollowed: false,
    onToggleOwnThreadFollow: () => {},
    enclosingThreadFollowed: null,
    enclosingThreadFollowDisabled: false,
    onToggleEnclosingThreadFollow: () => {},
    showMarkThreadUnread: false,
    onMarkThreadUnread: () => {},
    showTaskSection: false,
    linkedTaskStatus: null,
    onToggleTaskDone: () => {},
    onCreateTask: () => {},
    showQuote: true,
    onQuoteWholeMessage: () => {},
    onCopyMarkdown: () => {},
    onCopyLink: () => {},
    showForward: false,
    onForward: () => {},
    canSelectText: true,
    onSelectTextOpened: () => {},
    showSelectMessage: false,
    onSelectMessage: () => {},
    isSaved: false,
    onToggleSave: () => {},
    showManualTranslation: false,
    manualTranslationPending: false,
    onManualTranslate: () => {},
    viewContextAgentId: null,
    onViewContext: () => {},
    showDelete: false,
    onDelete: () => {},
    showEdit: false,
    onEdit: () => {},
    senderName: "Artea",
    time: "09:15",
    markdown: baseMessage.content,
    quoteChannelId: "ch-general",
  } as const;

  const { unmount } = render(
    <TestIntlProvider>
      <MessageActionSheet {...baseProps} initialView="actions" />
    </TestIntlProvider>,
  );
  const sheet = screen.getByTestId("message-action-sheet");
  fireEvent.click(screen.getByRole("button", { name: "Add reaction" }));
  assert.equal(onEmojiPickerOpened.mock.calls.length, 1);
  assert.equal(sheet.getAttribute("data-sheet-view"), "emoji-picker");
  assert.equal(sheet.getAttribute("data-sheet-snap"), String(MESSAGE_ACTION_SHEET_FULL_SNAP));
  assert.ok(screen.getByTestId("message-sheet-back"), "Back shown when entered from actions");
  fireEvent.click(screen.getByTestId("message-sheet-back"));
  assert.equal(sheet.getAttribute("data-sheet-view"), "actions");
  assert.equal(sheet.getAttribute("data-sheet-snap"), String(MESSAGE_ACTION_SHEET_COMPACT_MAX_FRACTION));
  unmount();

  // Direct entry (e.g. tapping the reaction chip bar's `+` button on phone).
  render(
    <TestIntlProvider>
      <MessageActionSheet {...baseProps} initialView="emoji-picker" />
    </TestIntlProvider>,
  );
  assert.equal(screen.getByTestId("message-action-sheet").getAttribute("data-sheet-view"), "emoji-picker");
  assert.equal(screen.getByTestId("message-action-sheet").getAttribute("data-sheet-snap"), String(MESSAGE_ACTION_SHEET_FULL_SNAP));
  assert.ok(screen.queryByTestId("message-sheet-back") === null, "No Back button on direct emoji-picker open");
});

function sheetProps(overrides: Partial<MessageActionSheetProps> = {}): MessageActionSheetProps {
  return {
    open: true,
    initialView: "actions",
    openedAtMs: Date.now() - 1000,
    onClose: () => {},
    onClosed: () => {},
    showQuickReactions: true,
    onQuickReact: () => {},
    onEmojiPickerOpened: () => {},
    onEmojiPicked: () => {},
    showThreadSection: true,
    showReplyInThread: true,
    onReplyInThread: () => {},
    showOwnThreadFollow: false,
    threadFollowed: false,
    onToggleOwnThreadFollow: () => {},
    enclosingThreadFollowed: null,
    enclosingThreadFollowDisabled: false,
    onToggleEnclosingThreadFollow: () => {},
    showMarkThreadUnread: false,
    onMarkThreadUnread: () => {},
    showTaskSection: true,
    linkedTaskStatus: null,
    onToggleTaskDone: () => {},
    onCreateTask: () => {},
    showQuote: true,
    onQuoteWholeMessage: () => {},
    onCopyMarkdown: () => {},
    onCopyLink: () => {},
    showForward: true,
    onForward: () => {},
    canSelectText: true,
    onSelectTextOpened: () => {},
    showSelectMessage: true,
    onSelectMessage: () => {},
    isSaved: false,
    onToggleSave: () => {},
    showManualTranslation: false,
    manualTranslationPending: false,
    onManualTranslate: () => {},
    viewContextAgentId: null,
    onViewContext: () => {},
    showDelete: false,
    onDelete: () => {},
    showEdit: false,
    onEdit: () => {},
    senderName: "Artea",
    time: "09:15",
    markdown: baseMessage.content,
    quoteChannelId: "ch-general",
    ...overrides,
  };
}

function renderSheet(overrides: Partial<MessageActionSheetProps> = {}) {
  const props = sheetProps(overrides);
  const view = render(
    <TestIntlProvider>
      <MessageActionSheet {...props} />
    </TestIntlProvider>,
  );
  const rerender = (next: Partial<MessageActionSheetProps>) => view.rerender(
    <TestIntlProvider>
      <MessageActionSheet {...props} {...next} />
    </TestIntlProvider>,
  );
  return { sheet: screen.getByTestId("message-action-sheet"), rerender };
}

/** The tap-confirm hold runs on a fake clock: real timers would race the assertions on a busy runner. */
function holdClock() {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  return {
    advance: (ms: number) => act(() => {
      vi.advanceTimersByTime(ms);
    }),
    restore: () => vi.useRealTimers(),
  };
}

function setReducedMotion(reduce: boolean) {
  window.matchMedia = ((query: string) => ({
    matches: query === "(prefers-reduced-motion: reduce)" ? reduce : false,
    media: query,
    onchange: null,
    addEventListener: () => {},
    removeEventListener: () => {},
    addListener: () => {},
    removeListener: () => {},
    dispatchEvent: () => false,
  })) as typeof window.matchMedia;
}

const ROW_TOP_PX = 60; // the grab handle and the quick reactions above the rows
const ROW_PX = 48;
const ROW_GAP_PX = 2;

/**
 * jsdom has no layout: lay the sheet out as a 844px-tall phone would, its
 * action rows 48px tall and 2px apart from 60px under the sheet's top edge.
 * jsdom reads the body's and the safe area's padding as 0; the browser shots
 * measure them.
 */
function layOutSheet() {
  Object.defineProperty(window, "innerHeight", { configurable: true, value: 844 });
  const box = (top: number, bottom: number) => (
    { top, bottom, left: 0, right: 390, width: 390, height: bottom - top, x: 0, y: top, toJSON: () => ({}) } as DOMRect
  );
  vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function rect(this: HTMLElement) {
    const list = this.closest<HTMLElement>("[data-testid='message-sheet-actions-list']");
    const rows = list ? Array.from(list.querySelectorAll<HTMLElement>("[data-slot='list-row']")) : [];
    const rowTop = (index: number) => ROW_TOP_PX + index * (ROW_PX + ROW_GAP_PX);
    if (this.dataset.testid === "message-sheet-actions-list") return box(ROW_TOP_PX, rowTop(rows.length - 1) + ROW_PX);
    const index = rows.indexOf(this);
    if (index >= 0) return box(rowTop(index), rowTop(index) + ROW_PX);
    return box(0, 0);
  });
}

test("Compact fits the actions: their own height, or under 66% with the last row cut in half", () => {
  const rows = (count: number) => Array.from({ length: count }, (_, index) => ROW_TOP_PX + index * (ROW_PX + ROW_GAP_PX) + ROW_PX / 2);
  const fit = (contentPx: number, count: number, viewportPx = 844) => ({ contentPx, rowMidsPx: rows(count), viewportPx });
  assert.equal(messageActionSheetCompactSnapPoint(fit(412.3, 7)), "413px", "a menu that fits opens at its height");
  // 11 rows end at 608 > 557 (66% of 844): the last middle under 557 is row 10's, at 534.
  assert.equal(messageActionSheetCompactSnapPoint(fit(608, 11)), "534px", "a long menu stops mid-row under the cap");
  // 375x667: cap 440; row 8's middle is at 434.
  assert.equal(messageActionSheetCompactSnapPoint(fit(560, 10, 667)), "434px", "small phone: mid-row under 440");
  assert.equal(messageActionSheetCompactSnapPoint(null), MESSAGE_ACTION_SHEET_COMPACT_MAX_FRACTION, "unmeasured: the cap");

  const innerHeight = Object.getOwnPropertyDescriptor(window, "innerHeight");
  try {
    layOutSheet();
    // 9 rows (no Edit or Delete): 60 + 9 × 50 − 2 = 508, under 557.
    const short = renderSheet();
    assert.equal(short.sheet.getAttribute("data-sheet-snap"), "508px", "9 actions show whole, at their own height");
    cleanup();

    // 11 rows (your own message, Edit and Delete): 608, over 557.
    const long = renderSheet({ showDelete: true, showEdit: true });
    const snap = long.sheet.getAttribute("data-sheet-snap");
    assert.equal(snap, "534px", "a long menu opens under 66%, cut in the middle of a row, and drags up");
    const cut = Number.parseFloat(snap!);
    const cutRow = Array.from(long.sheet.querySelectorAll<HTMLElement>("[data-slot='list-row']"))
      .map((row) => row.getBoundingClientRect())
      .find((box) => box.top < cut && box.bottom > cut);
    assert.ok(cutRow, "the cut lands on a row, not between two");
    const shown = (cut - cutRow.top) / (cutRow.bottom - cutRow.top);
    assert.ok(shown >= 0.4 && shown <= 0.6, `about half the last row shows (${shown})`);
    cleanup();

    const full = renderSheet({ initialDetent: "full" });
    assert.equal(full.sheet.getAttribute("data-sheet-snap"), String(MESSAGE_ACTION_SHEET_FULL_SNAP), "the top detent is the sheet's 82dvh");
  } finally {
    if (innerHeight) Object.defineProperty(window, "innerHeight", innerHeight);
  }
});

test("the sheet slides in from below to Compact: its first frame is the closed one, never Full", async () => {
  // The popup is 82dvh of an 844px window (692px) in a viewport as tall as
  // the window; Compact for 9 actions is 508px, so 184px of the popup sits
  // under the window's edge.
  const POPUP_PX = 692;
  const innerHeight = Object.getOwnPropertyDescriptor(window, "innerHeight");
  const offsetHeight = Object.getOwnPropertyDescriptor(HTMLElement.prototype, "offsetHeight");
  try {
    layOutSheet();
    Object.defineProperty(HTMLElement.prototype, "offsetHeight", {
      configurable: true,
      get(this: HTMLElement) {
        if (this.dataset.testid === "message-action-sheet") return POPUP_PX;
        if (this.dataset.slot === "drawer-viewport") return 844;
        return 0;
      },
    });
    // The sheet mounts open, one per long-press; what React commits before the
    // first animation frame is what the first painted frame shows.
    const { sheet } = renderSheet();
    assert.equal(sheet.getAttribute("data-sheet-snap"), "508px", "Compact is measured before the first frame");
    assert.ok(
      sheet.hasAttribute("data-starting-style"),
      "the first frame is the drawer's closed state, under the window's edge (a sheet without it shows at Full and drops to Compact)",
    );
    assert.equal(sheet.style.getPropertyValue("--drawer-snap-point-offset"), `${POPUP_PX - 508}px`, "the slide-in ends at Compact");

    await act(() => new Promise<void>((resolve) => requestAnimationFrame(() => resolve())));
    await waitFor(() => assert.ok(!sheet.hasAttribute("data-starting-style"), "the slide-in starts"));
    assert.equal(sheet.style.getPropertyValue("--drawer-snap-point-offset"), `${POPUP_PX - 508}px`, "and rests at Compact");
    assert.equal(sheet.getAttribute("data-sheet-snap"), "508px");
  } finally {
    if (innerHeight) Object.defineProperty(window, "innerHeight", innerHeight);
    if (offsetHeight) Object.defineProperty(HTMLElement.prototype, "offsetHeight", offsetHeight);
  }
});

test("a tapped row ticks, holds its press 75ms, then runs its action once; other taps meanwhile do nothing", () => {
  const onToggleSave = vi.fn();
  const onForward = vi.fn();
  const vibrate = vi.fn(() => true);
  Object.defineProperty(navigator, "vibrate", { configurable: true, value: vibrate });
  const clock = holdClock();
  try {
    renderSheet({ onToggleSave, onForward });
    const save = screen.getByTestId("message-sheet-save");
    fireEvent.click(save);
    assert.deepEqual(vibrate.mock.calls, [[10]], "a light tick on the tap");
    assert.equal(onToggleSave.mock.calls.length, 0, "the action waits out the hold");
    assert.ok(save.hasAttribute("data-pressing"), "the tapped row holds its press fill");

    // A double tap, and a tap on another row, during the hold.
    fireEvent.click(save);
    fireEvent.click(screen.getByTestId("message-context-forward"));
    clock.advance(MESSAGE_ACTION_SHEET_TAP_CONFIRM_MS - 1);
    assert.equal(onToggleSave.mock.calls.length, 0, "still holding at 74ms");

    clock.advance(1);
    assert.equal(onToggleSave.mock.calls.length, 1, "runs once at 75ms");
    clock.advance(500);
    assert.equal(onToggleSave.mock.calls.length, 1, "and only once");
    assert.equal(onForward.mock.calls.length, 0, "the second row's tap was ignored");
    assert.equal(vibrate.mock.calls.length, 1, "one tick");
  } finally {
    clock.restore();
    Reflect.deleteProperty(navigator, "vibrate");
  }
});

for (const copy of [
  { row: "message-sheet-copy-markdown", prop: "onCopyMarkdown" },
  { row: "message-sheet-copy-link", prop: "onCopyLink" },
] as const) {
  test(`${copy.row}: the copy starts inside the tap (a browser may refuse a later clipboard write); only the close waits 75ms`, () => {
    const onCopy = vi.fn();
    const onClose = vi.fn();
    const onToggleSave = vi.fn();
    const clock = holdClock();
    try {
      renderSheet({ [copy.prop]: onCopy, onClose, onToggleSave });
      const row = screen.getByTestId(copy.row);
      fireEvent.click(row);
      assert.equal(onCopy.mock.calls.length, 1, "copied in the tap, before any timer runs");
      assert.equal(onClose.mock.calls.length, 0, "the sheet stays for the hold");
      assert.ok(row.hasAttribute("data-pressing"), "the row stays lit");

      fireEvent.click(row);
      fireEvent.click(screen.getByTestId("message-sheet-save"));
      clock.advance(MESSAGE_ACTION_SHEET_TAP_CONFIRM_MS - 1);
      assert.equal(onClose.mock.calls.length, 0, "still holding at 74ms");
      clock.advance(1);
      assert.equal(onClose.mock.calls.length, 1, "the sheet closes at 75ms");
      clock.advance(500);
      assert.equal(onCopy.mock.calls.length, 1, "one copy");
      assert.equal(onToggleSave.mock.calls.length, 0, "the other row's tap was ignored");
    } finally {
      clock.restore();
    }
  });
}

test("with reduced motion a copy closes the sheet at once", () => {
  setReducedMotion(true);
  const onCopyLink = vi.fn();
  const onClose = vi.fn();
  renderSheet({ onCopyLink, onClose });
  fireEvent.click(screen.getByTestId("message-sheet-copy-link"));
  assert.equal(onCopyLink.mock.calls.length, 1);
  assert.equal(onClose.mock.calls.length, 1);
});

test("on a message, the phone sheet's Copy Markdown and Copy link write the clipboard inside the tap", async () => {
  setPhoneViewport(true);
  const writeText = vi.fn(() => Promise.resolve());
  Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText } });
  try {
    for (const rowId of ["message-sheet-copy-markdown", "message-sheet-copy-link"]) {
      cleanup();
      writeText.mockClear();
      const { row } = renderMessageRow();
      fireEvent.touchStart(row, { touches: [{ clientX: 80, clientY: 120 }] });
      await act(() => new Promise((resolve) => setTimeout(resolve, LONG_PRESS_HOLD_MS + 120)));
      fireEvent.touchEnd(row, { changedTouches: [{ clientX: 80, clientY: 120 }] });
      await waitFor(() => screen.getByTestId(rowId));
      const clock = holdClock();
      try {
        fireEvent.click(screen.getByTestId(rowId));
        assert.equal(writeText.mock.calls.length, 1, `${rowId}: written before the 75ms hold runs out`);
        const text = String((writeText.mock.calls[0] as unknown[])[0]);
        assert.ok(
          rowId === "message-sheet-copy-markdown" ? text === baseMessage.content : text.includes(baseMessage.id),
          `${rowId}: the right text (${text})`,
        );
      } finally {
        clock.restore();
      }
    }
  } finally {
    Reflect.deleteProperty(navigator, "clipboard");
  }
});

test("a browser that can't vibrate, or throws, still runs the action", () => {
  const onToggleSave = vi.fn();
  Object.defineProperty(navigator, "vibrate", {
    configurable: true,
    value: () => {
      throw new Error("blocked");
    },
  });
  const clock = holdClock();
  try {
    renderSheet({ onToggleSave });
    fireEvent.click(screen.getByTestId("message-sheet-save"));
    clock.advance(MESSAGE_ACTION_SHEET_TAP_CONFIRM_MS);
    assert.equal(onToggleSave.mock.calls.length, 1);
  } finally {
    clock.restore();
    Reflect.deleteProperty(navigator, "vibrate");
  }
});

test("with reduced motion a tap ticks and runs at once, with no hold", () => {
  setReducedMotion(true);
  const onForward = vi.fn();
  const vibrate = vi.fn(() => true);
  Object.defineProperty(navigator, "vibrate", { configurable: true, value: vibrate });
  try {
    renderSheet({ onForward });
    const forward = screen.getByTestId("message-context-forward");
    fireEvent.click(forward);
    assert.equal(vibrate.mock.calls.length, 1);
    assert.equal(onForward.mock.calls.length, 1, "no 75ms hold");
  } finally {
    Reflect.deleteProperty(navigator, "vibrate");
  }
});

test("dismissing the sheet during the hold drops the action", () => {
  const onToggleSave = vi.fn();
  const clock = holdClock();
  try {
    const { rerender } = renderSheet({ onToggleSave });
    fireEvent.click(screen.getByTestId("message-sheet-save"));
    rerender({ open: false });
    clock.advance(MESSAGE_ACTION_SHEET_TAP_CONFIRM_MS + 30);
    assert.equal(onToggleSave.mock.calls.length, 0);
  } finally {
    clock.restore();
  }
});

test("an action that puts the caret in a field (Edit) runs inside the tap, its row lit as the sheet goes", () => {
  // iOS raises the keyboard only for a focus made during the tap itself.
  const onEdit = vi.fn();
  renderSheet({ showDelete: true, showEdit: true, onEdit });
  const edit = screen.getByTestId("message-sheet-edit");
  fireEvent.click(edit);
  assert.equal(onEdit.mock.calls.length, 1, "no hold before a focus");
  assert.ok(edit.hasAttribute("data-pressing"), "the tapped row stays lit while the sheet closes");
});

test("Select text changes the sheet in place: no hold", () => {
  const onSelectTextOpened = vi.fn();
  const { sheet } = renderSheet({ onSelectTextOpened });
  fireEvent.click(screen.getByTestId("message-sheet-select-text"));
  assert.equal(onSelectTextOpened.mock.calls.length, 1);
  assert.equal(sheet.getAttribute("data-sheet-view"), "select-text");
});

test("a finger's press shows on touch-down and clears when the finger moves to scroll", () => {
  renderSheet();
  const row = screen.getByTestId("message-sheet-copy-link");
  fireEvent.pointerDown(row, { pointerId: 7, pointerType: "touch", isPrimary: true, clientX: 100, clientY: 300 });
  assert.ok(row.hasAttribute("data-pressing"), "pressed at touch-down, not after the browser's :active delay");
  fireEvent.pointerMove(row, { pointerId: 7, pointerType: "touch", isPrimary: true, clientX: 100, clientY: 306 });
  assert.ok(row.hasAttribute("data-pressing"), "6px is still a tap");
  fireEvent.pointerMove(row, { pointerId: 7, pointerType: "touch", isPrimary: true, clientX: 100, clientY: 318 });
  assert.ok(!row.hasAttribute("data-pressing"), "18px is a scroll: the press clears");
  fireEvent.pointerUp(row, { pointerId: 7, pointerType: "touch", isPrimary: true, clientX: 100, clientY: 318 });
});

test("desktop viewport keeps ContextMenu on right-click and never mounts MessageActionSheet", () => {
  setPhoneViewport(false);
  const { row } = renderMessageRow();

  fireEvent.contextMenu(row, { clientX: 120, clientY: 80 });
  assert.ok(screen.getByRole("menu", { name: "Message context menu" }));
  assert.ok(screen.queryByTestId("message-action-sheet") === null);
});

test("Select text survives touch selection collapse between footer pointerdown and click, and clears on outside blur", async () => {
  const onClose = vi.fn();
  const quotedDetails: SelectedTextQuoteDetail[] = [];
  const onQuoteEvent = (event: Event) => {
    quotedDetails.push((event as CustomEvent<SelectedTextQuoteDetail>).detail);
  };
  window.addEventListener(SELECTED_TEXT_QUOTE_EVENT, onQuoteEvent);

  try {
    render(
      <TestIntlProvider>
        <MessageActionSheet
          open
          initialView="select-text"
          openedAtMs={Date.now() - 1000}
          onClose={onClose}
          onClosed={() => {}}
          showQuickReactions={false}
          onQuickReact={() => {}}
          onEmojiPickerOpened={() => {}}
          onEmojiPicked={() => {}}
          showThreadSection={false}
          showReplyInThread={false}
          onReplyInThread={() => {}}
          showOwnThreadFollow={false}
          threadFollowed={false}
          onToggleOwnThreadFollow={() => {}}
          enclosingThreadFollowed={null}
          enclosingThreadFollowDisabled={false}
          onToggleEnclosingThreadFollow={() => {}}
          showMarkThreadUnread={false}
          onMarkThreadUnread={() => {}}
          showTaskSection={false}
          linkedTaskStatus={null}
          onToggleTaskDone={() => {}}
          onCreateTask={() => {}}
          showQuote
          onQuoteWholeMessage={() => {}}
          onCopyMarkdown={() => {}}
          onCopyLink={() => {}}
          showForward={false}
          onForward={() => {}}
          canSelectText
          onSelectTextOpened={() => {}}
          showSelectMessage={false}
          onSelectMessage={() => {}}
          isSaved={false}
          onToggleSave={() => {}}
          showManualTranslation={false}
          manualTranslationPending={false}
          onManualTranslate={() => {}}
          viewContextAgentId={null}
          onViewContext={() => {}}
          showDelete={false}
          onDelete={() => {}}
          showEdit={false}
          onEdit={() => {}}
          senderName="Artea"
          time="09:15"
          markdown={baseMessage.content}
          quoteChannelId="ch-general"
          messageId={baseMessage.id}
          senderType="user"
          createdAt={baseMessage.createdAt}
        />
      </TestIntlProvider>,
    );

    await act(async () => {});
    const textarea = document.querySelector<HTMLTextAreaElement>("[data-message-select-text-body='true']");
    assert.ok(textarea);
    textarea.focus();
    textarea.setSelectionRange(0, 10);
    fireEvent.select(textarea);
    await waitFor(() => assert.equal((screen.getByTestId("message-sheet-select-quote") as HTMLButtonElement).disabled, false));

    // Blur outside the footer resets selection state & disables Copy/Quote.
    fireEvent.blur(textarea);
    await waitFor(() => assert.equal((screen.getByTestId("message-sheet-select-quote") as HTMLButtonElement).disabled, true));

    // Re-select, then simulate iOS/Android collapsing selection on pointerdown + pointerup + delayed click.
    textarea.focus();
    textarea.setSelectionRange(0, 10);
    fireEvent.select(textarea);
    await waitFor(() => assert.equal((screen.getByTestId("message-sheet-select-quote") as HTMLButtonElement).disabled, false));

    const quoteBtn = screen.getByTestId("message-sheet-select-quote") as HTMLButtonElement;
    fireEvent.pointerDown(quoteBtn);
    textarea.setSelectionRange(0, 0);
    fireEvent.blur(textarea);
    document.dispatchEvent(new window.Event("selectionchange"));
    fireEvent.pointerUp(quoteBtn);
    await act(() => new Promise((resolve) => setTimeout(resolve, 20)));
    assert.equal(quoteBtn.disabled, false, "Quote remains enabled during in-footer tap grace window despite touch collapse");
    fireEvent.click(quoteBtn);
    assert.equal(quotedDetails.length, 1);
    assert.equal(quotedDetails[0]!.rawText, "Mobile web");
    assert.equal(onClose.mock.calls.length, 1);
  } finally {
    window.removeEventListener(SELECTED_TEXT_QUOTE_EVENT, onQuoteEvent);
  }
});

test("re-tapping Copy while showing Copied after selection clears does not clobber clipboard with empty text", async () => {
  const writes: string[] = [];
  Object.defineProperty(navigator, "clipboard", {
    configurable: true,
    value: {
      writeText: async (text: string) => {
        writes.push(text);
      },
    },
  });

  try {
    render(
      <TestIntlProvider>
        <MessageActionSheet
          open
          initialView="select-text"
          openedAtMs={Date.now() - 1000}
          onClose={() => {}}
          onClosed={() => {}}
          showQuickReactions={false}
          onQuickReact={() => {}}
          onEmojiPickerOpened={() => {}}
          onEmojiPicked={() => {}}
          showThreadSection={false}
          showReplyInThread={false}
          onReplyInThread={() => {}}
          showOwnThreadFollow={false}
          threadFollowed={false}
          onToggleOwnThreadFollow={() => {}}
          enclosingThreadFollowed={null}
          enclosingThreadFollowDisabled={false}
          onToggleEnclosingThreadFollow={() => {}}
          showMarkThreadUnread={false}
          onMarkThreadUnread={() => {}}
          showTaskSection={false}
          linkedTaskStatus={null}
          onToggleTaskDone={() => {}}
          onCreateTask={() => {}}
          showQuote={false}
          onQuoteWholeMessage={() => {}}
          onCopyMarkdown={() => {}}
          onCopyLink={() => {}}
          showForward={false}
          onForward={() => {}}
          canSelectText
          onSelectTextOpened={() => {}}
          showSelectMessage={false}
          onSelectMessage={() => {}}
          isSaved={false}
          onToggleSave={() => {}}
          showManualTranslation={false}
          manualTranslationPending={false}
          onManualTranslate={() => {}}
          viewContextAgentId={null}
          onViewContext={() => {}}
          showDelete={false}
          onDelete={() => {}}
          showEdit={false}
          onEdit={() => {}}
          senderName="Artea"
          time="09:15"
          markdown={baseMessage.content}
          quoteChannelId="ch-general"
        />
      </TestIntlProvider>,
    );

    await act(async () => {});
    const textarea = document.querySelector<HTMLTextAreaElement>("[data-message-select-text-body='true']");
    assert.ok(textarea);
    textarea.focus();
    textarea.setSelectionRange(0, 10);
    fireEvent.select(textarea);
    const copyBtn = screen.getByTestId("message-sheet-select-copy") as HTMLButtonElement;
    await waitFor(() => assert.equal(copyBtn.disabled, false));

    fireEvent.pointerDown(copyBtn);
    textarea.setSelectionRange(0, 0);
    fireEvent.blur(textarea);
    fireEvent.click(copyBtn);
    await waitFor(() => assert.equal(writes.length, 1));
    assert.equal(writes[0], "Mobile web");

    // Once selection clears after the grace window, Copy remains visible in "Copied" state
    // but a second tap must NOT overwrite the clipboard with "".
    fireEvent.pointerCancel(window);
    await waitFor(() => assert.equal(copyBtn.disabled, false));
    fireEvent.click(copyBtn);
    await act(() => new Promise((resolve) => setTimeout(resolve, 20)));
    assert.equal(writes.length, 1, "second tap during Copied with no selection must not write empty string");
  } finally {
    Reflect.deleteProperty(navigator, "clipboard");
  }
});

test("dismissing Actions sheet from Full keeps the Full snap point instead of snapping to Compact mid-exit", () => {
  const onClose = vi.fn();
  render(
    <TestIntlProvider>
      <MessageActionSheet
        open
        initialView="actions"
        initialDetent="full"
        openedAtMs={Date.now() - 1000}
        onClose={onClose}
        onClosed={() => {}}
        showQuickReactions={false}
        onQuickReact={() => {}}
        onEmojiPickerOpened={() => {}}
        onEmojiPicked={() => {}}
        showThreadSection={false}
        showReplyInThread={false}
        onReplyInThread={() => {}}
        showOwnThreadFollow={false}
        threadFollowed={false}
        onToggleOwnThreadFollow={() => {}}
        enclosingThreadFollowed={null}
        enclosingThreadFollowDisabled={false}
        onToggleEnclosingThreadFollow={() => {}}
        showMarkThreadUnread={false}
        onMarkThreadUnread={() => {}}
        showTaskSection={false}
        linkedTaskStatus={null}
        onToggleTaskDone={() => {}}
        onCreateTask={() => {}}
        showQuote={false}
        onQuoteWholeMessage={() => {}}
        onCopyMarkdown={() => {}}
        onCopyLink={() => {}}
        showForward={false}
        onForward={() => {}}
        canSelectText={false}
        onSelectTextOpened={() => {}}
        showSelectMessage={false}
        onSelectMessage={() => {}}
        isSaved={false}
        onToggleSave={() => {}}
        showManualTranslation={false}
        manualTranslationPending={false}
        onManualTranslate={() => {}}
        viewContextAgentId={null}
        onViewContext={() => {}}
        senderName="Artea"
        time="09:15"
        markdown={baseMessage.content}
        quoteChannelId="ch-general"
      />
    </TestIntlProvider>,
  );

  const sheet = screen.getByTestId("message-action-sheet");
  assert.equal(sheet.getAttribute("data-sheet-snap"), String(MESSAGE_ACTION_SHEET_FULL_SNAP));
  fireEvent.keyDown(sheet, { key: "Escape" });
  assert.equal(onClose.mock.calls.length, 1);
  assert.equal(
    sheet.getAttribute("data-sheet-snap"),
    String(MESSAGE_ACTION_SHEET_FULL_SNAP),
    "synchronous Base UI close-reset snap must not jump back to Compact during dismissal",
  );
});

test("Select text hides Quote for non-quotable messages, prevents double-fire, and clears mount-while-closing", () => {
  const onCopyMarkdown = vi.fn();
  const onClosed = vi.fn();

  const { unmount } = render(
    <TestIntlProvider>
      <MessageActionSheet
        open
        initialView="select-text"
        openedAtMs={Date.now() - 1000}
        onClose={() => {}}
        onClosed={() => {}}
        showQuickReactions={false}
        onQuickReact={() => {}}
        onEmojiPickerOpened={() => {}}
        onEmojiPicked={() => {}}
        showThreadSection={false}
        showReplyInThread={false}
        onReplyInThread={() => {}}
        showOwnThreadFollow={false}
        threadFollowed={false}
        onToggleOwnThreadFollow={() => {}}
        enclosingThreadFollowed={null}
        enclosingThreadFollowDisabled={false}
        onToggleEnclosingThreadFollow={() => {}}
        showMarkThreadUnread={false}
        onMarkThreadUnread={() => {}}
        showTaskSection={false}
        linkedTaskStatus={null}
        onToggleTaskDone={() => {}}
        onCreateTask={() => {}}
        showQuote={false}
        onQuoteWholeMessage={() => {}}
        onCopyMarkdown={onCopyMarkdown}
        onCopyLink={() => {}}
        showForward={false}
        onForward={() => {}}
        canSelectText
        onSelectTextOpened={() => {}}
        showSelectMessage={false}
        onSelectMessage={() => {}}
        isSaved={false}
        onToggleSave={() => {}}
        showManualTranslation={false}
        manualTranslationPending={false}
        onManualTranslate={() => {}}
        viewContextAgentId={null}
        onViewContext={() => {}}
        senderName="Artea"
        time="09:15"
        markdown={baseMessage.content}
        quoteChannelId="ch-general"
      />
    </TestIntlProvider>,
  );
  assert.ok(screen.queryByTestId("message-sheet-select-quote") === null, "Quote hidden when showQuote is false");
  unmount();

  // Double-clicking an action row only fires once.
  const { unmount: unmountActions } = render(
    <TestIntlProvider>
      <MessageActionSheet
        open
        initialView="actions"
        openedAtMs={Date.now() - 1000}
        onClose={() => {}}
        onClosed={() => {}}
        showQuickReactions={false}
        onQuickReact={() => {}}
        onEmojiPickerOpened={() => {}}
        onEmojiPicked={() => {}}
        showThreadSection={false}
        showReplyInThread={false}
        onReplyInThread={() => {}}
        showOwnThreadFollow={false}
        threadFollowed={false}
        onToggleOwnThreadFollow={() => {}}
        enclosingThreadFollowed={null}
        enclosingThreadFollowDisabled={false}
        onToggleEnclosingThreadFollow={() => {}}
        showMarkThreadUnread={false}
        onMarkThreadUnread={() => {}}
        showTaskSection={false}
        linkedTaskStatus={null}
        onToggleTaskDone={() => {}}
        onCreateTask={() => {}}
        showQuote={false}
        onQuoteWholeMessage={() => {}}
        onCopyMarkdown={onCopyMarkdown}
        onCopyLink={() => {}}
        showForward={false}
        onForward={() => {}}
        canSelectText={false}
        onSelectTextOpened={() => {}}
        showSelectMessage={false}
        onSelectMessage={() => {}}
        isSaved={false}
        onToggleSave={() => {}}
        showManualTranslation={false}
        manualTranslationPending={false}
        onManualTranslate={() => {}}
        viewContextAgentId={null}
        onViewContext={() => {}}
        senderName="Artea"
        time="09:15"
        markdown={baseMessage.content}
        quoteChannelId="ch-general"
      />
    </TestIntlProvider>,
  );
  const copyRow = screen.getByTestId("message-sheet-copy-markdown");
  const clock = holdClock();
  try {
    fireEvent.click(copyRow);
    fireEvent.click(copyRow);
    clock.advance(MESSAGE_ACTION_SHEET_TAP_CONFIRM_MS);
  } finally {
    clock.restore();
  }
  assert.equal(onCopyMarkdown.mock.calls.length, 1, "action row only commits once");
  unmountActions();

  // Mounting already closed (closed before lazy chunk finished loading) invokes onClosed.
  render(
    <TestIntlProvider>
      <MessageActionSheet
        open={false}
        initialView="actions"
        openedAtMs={Date.now() - 1000}
        onClose={() => {}}
        onClosed={onClosed}
        showQuickReactions={false}
        onQuickReact={() => {}}
        onEmojiPickerOpened={() => {}}
        onEmojiPicked={() => {}}
        showThreadSection={false}
        showReplyInThread={false}
        onReplyInThread={() => {}}
        showOwnThreadFollow={false}
        threadFollowed={false}
        onToggleOwnThreadFollow={() => {}}
        enclosingThreadFollowed={null}
        enclosingThreadFollowDisabled={false}
        onToggleEnclosingThreadFollow={() => {}}
        showMarkThreadUnread={false}
        onMarkThreadUnread={() => {}}
        showTaskSection={false}
        linkedTaskStatus={null}
        onToggleTaskDone={() => {}}
        onCreateTask={() => {}}
        showQuote={false}
        onQuoteWholeMessage={() => {}}
        onCopyMarkdown={() => {}}
        onCopyLink={() => {}}
        showForward={false}
        onForward={() => {}}
        canSelectText={false}
        onSelectTextOpened={() => {}}
        showSelectMessage={false}
        onSelectMessage={() => {}}
        isSaved={false}
        onToggleSave={() => {}}
        showManualTranslation={false}
        manualTranslationPending={false}
        onManualTranslate={() => {}}
        viewContextAgentId={null}
        onViewContext={() => {}}
        senderName="Artea"
        time="09:15"
        markdown={baseMessage.content}
        quoteChannelId="ch-general"
      />
    </TestIntlProvider>,
  );
  assert.equal(onClosed.mock.calls.length, 1);
});

test("delayed Android Chrome contextmenu after >10px touch drag stays swallowed and never opens desktop ContextMenu", () => {
  setPhoneViewport(true);
  const { row } = renderMessageRow();

  fireEvent.touchStart(row, { touches: [{ clientX: 80, clientY: 120 }] });
  fireEvent.touchMove(row, { touches: [{ clientX: 80, clientY: 140 }] });
  fireEvent.contextMenu(row, { clientX: 80, clientY: 140 });
  assert.ok(screen.queryByRole("menu", { name: "Message context menu" }) === null, "no desktop fallback during active touch drag");
  assert.ok(screen.queryByTestId("message-action-sheet") === null, "sheet stays closed after drag cancel");
  fireEvent.touchEnd(row, { changedTouches: [{ clientX: 80, clientY: 140 }] });
});

// ---- Delete a message (#proj-chat:#55, #65) ------------------------------------
// With message_edit_delete_v0 on, the menu (right-click / toolbar ⋯) and the
// phone sheet offer Delete on every message one can see. On the viewer's own
// message within its server window (`mutableUntil`) the confirm chooses:
// Delete for everyone (chosen first) or Delete for me. On anyone else's
// message, or one's own past the window, it is Delete for me alone. The
// request goes once the Undo toast's wait ends; a refusal puts the row back
// with a toast. A deleted message's line is worded by who deleted it.

const OWN_OPEN = { ...baseMessage, mutableUntil: "2999-01-01T00:00:00.000Z" } as unknown as Message;

const NO_MENTIONS = new Map();

/** The row as a conversation's list renders it: from the message store, so a local patch shows. */
function StoreRow({ id, channelId, composerChannelId }: { id: string; channelId: string; composerChannelId?: string }) {
  const message = useMessageStore((state) => state.channelMessages[channelId]?.find((m) => m.id === id));
  return message ? <MessageItem message={message} channels={[general]} mentionMap={NO_MENTIONS} mentionComposerChannelId={composerChannelId} /> : null;
}

function renderOwnRow(message: Message, { flag = true }: { flag?: boolean } = {}) {
  useAuthStore.setState({ user: { id: "user-1" } } as never);
  setServerFeatureFlagForTests("srv-1", MESSAGE_EDIT_DELETE_FEATURE_FLAG_KEY, flag);
  useMessageStore.setState({ channelMessages: { [message.channelId]: [message] } });
  const view = render(
    <MemoryRouter>
      <TestIntlProvider>
        <LocalizedToastProvider>
          <StoreRow id={message.id} channelId={message.channelId} />
        </LocalizedToastProvider>
      </TestIntlProvider>
    </MemoryRouter>,
  );
  const row = view.container.querySelector<HTMLElement>(`#message-${message.id}`);
  assert.ok(row, "message row mounted");
  return { row };
}

function openDesktopMenu(row: HTMLElement) {
  setPhoneViewport(false);
  fireEvent.contextMenu(row.querySelector("[data-message-id]") ?? row, { clientX: 40, clientY: 20 });
  return screen.getByRole("menu", { name: "Message context menu" });
}

afterEach(() => {
  // A delete still waiting for its Undo is dropped, not sent into the next test.
  undoMessageDelete(OWN_OPEN.id);
  useLocalMessageDeletes.setState({ forEveryone: {}, hiddenForMe: {}, rowToast: {} });
  resetServerFeatureFlagsForTests();
  useAuthStore.setState(useAuthStore.getInitialState(), true);
  useMessageStore.setState(useMessageStore.getInitialState(), true);
});

/** The confirm on your own message within its window: a choice, Delete for everyone chosen first. */
const CHOOSE_TITLE = "Delete this message?";
/** The confirm with Delete for me alone: someone else's message, or yours past its window. */
const FOR_ME_TITLE = "Delete this message for you only?";

function isChecked(radio: HTMLElement): boolean {
  return radio.getAttribute("aria-checked") === "true";
}

/** Confirms Delete for everyone (the default choice), then lets the Undo toast's wait end (#proj-chat:#65): the request goes. */
async function confirmDelete(row: HTMLElement) {
  fireEvent.click(within(openDesktopMenu(row)).getByRole("menuitem", { name: "Delete" }));
  const dialog = await waitFor(() => screen.getByRole("dialog", { name: CHOOSE_TITLE }));
  assert.ok(isChecked(within(dialog).getByRole("radio", { name: "Delete for everyone" })), "for everyone is the choice confirmed");
  fireEvent.click(within(dialog).getByRole("button", { name: "Delete" }));
  act(() => flushMessageDelete(OWN_OPEN.id));
}

test("Delete on your own message opens the confirm (focus on Cancel); confirming deletes it, with no count of agents that may have seen it", async () => {
  const remove = vi.spyOn(api, "delete").mockResolvedValue({
    data: { messageId: OWN_OPEN.id, deletedAt: "2026-11-28T09:16:00.000Z", deletedBy: "author", readBefore: { agents: 2 }, mutationWindowMs: 120_000 },
  } as never);
  const hide = vi.spyOn(api, "put");
  const { row } = renderOwnRow(OWN_OPEN);
  const menu = openDesktopMenu(row);
  fireEvent.click(within(menu).getByRole("menuitem", { name: "Delete" }));

  const dialog = await waitFor(() => screen.getByRole("dialog", { name: CHOOSE_TITLE }));
  // Two ways, Delete for everyone chosen first (within two minutes people mostly want it back).
  const everyone = within(dialog).getByRole("radio", { name: "Delete for everyone" });
  const forMe = within(dialog).getByRole("radio", { name: "Delete for me" });
  assert.ok(isChecked(everyone), "Delete for everyone is chosen first");
  assert.ok(!isChecked(forMe));
  assert.match(dialog.textContent ?? "", /Everyone will see “Artea deleted a message” in its place/);
  await waitFor(() => assert.equal(document.activeElement?.textContent, "Cancel", "Enter right after it opens doesn't delete"));
  assert.equal(remove.mock.calls.length, 0, "nothing is sent before the confirm");

  fireEvent.click(within(dialog).getByRole("button", { name: "Delete" }));
  await waitFor(() => assert.ok(screen.queryByRole("dialog", { name: CHOOSE_TITLE }) === null, "the confirm closed"));
  // Undo (#proj-chat:#65): the row reads deleted here at once; nothing goes until the toast's wait ends.
  await waitFor(() => screen.getByText("You deleted this message"));
  await waitFor(() => screen.getByRole("button", { name: "Undo" }));
  assert.ok(isMessageDeletePending(OWN_OPEN.id));
  assert.equal(remove.mock.calls.length, 0, "nothing is sent while Undo is offered");
  act(() => flushMessageDelete(OWN_OPEN.id));
  await waitFor(() => assert.equal(remove.mock.calls.length, 1));
  assert.equal(remove.mock.calls[0]?.[0], `/messages/${OWN_OPEN.id}`);
  const stored = useMessageStore.getState().channelMessages[OWN_OPEN.channelId]?.[0];
  assert.equal(stored?.deletedAt, "2026-11-28T09:16:00.000Z", "the store holds the server's deletedAt");
  await waitFor(() => screen.getByText("You deleted this message"));
  // The server still notifies those agents; the author isn't told how many (Artea, #proj-chat:a9739133).
  assert.ok(screen.queryByText(/may have seen/) === null, "no receipt toast");
  assert.equal(hide.mock.calls.length, 0, "not hidden for me as well");
});

test("choosing Delete for me in your own message's confirm hides it on your side only (#proj-chat:#65)", async () => {
  const remove = vi.spyOn(api, "delete");
  const hide = vi.spyOn(api, "put").mockResolvedValue({ data: { messageId: OWN_OPEN.id, channelId: OWN_OPEN.channelId, hidden: true } } as never);
  const { row } = renderOwnRow(OWN_OPEN);
  fireEvent.click(within(openDesktopMenu(row)).getByRole("menuitem", { name: "Delete" }));
  const dialog = await waitFor(() => screen.getByRole("dialog", { name: CHOOSE_TITLE }));
  fireEvent.click(within(dialog).getByRole("radio", { name: "Delete for me" }));
  await waitFor(() => assert.ok(isChecked(within(dialog).getByRole("radio", { name: "Delete for me" }))));
  assert.ok(!isChecked(within(dialog).getByRole("radio", { name: "Delete for everyone" })));
  // The text under the choice says what the chosen one does.
  assert.equal(screen.getByTestId("message-delete-scope-body").textContent, "It's removed only on your side. Others still see it, and agents aren't affected.");
  fireEvent.click(within(dialog).getByRole("button", { name: "Delete" }));
  await waitFor(() => assert.ok(screen.queryByRole("dialog", { name: CHOOSE_TITLE }) === null, "the confirm closed"));
  await waitFor(() => screen.getByText("You deleted this message (only for you)"));
  await waitFor(() => screen.getByText("Deleted for you"));
  assert.equal(hide.mock.calls.length, 0, "nothing is sent while Undo is offered");
  act(() => flushMessageDelete(OWN_OPEN.id));
  await waitFor(() => assert.equal(hide.mock.calls.length, 1));
  assert.equal(hide.mock.calls[0]?.[0], `/messages/${OWN_OPEN.id}/hidden`);
  assert.equal(remove.mock.calls.length, 0, "not deleted for everyone");
  assert.ok(!useMessageStore.getState().channelMessages[OWN_OPEN.channelId]?.[0]?.deletedAt, "others still see it");
});

test("Undo puts the row back with the focus on it, not lost to the page with its toast (#proj-chat:#65)", async () => {
  const remove = vi.spyOn(api, "delete");
  const { row } = renderOwnRow(OWN_OPEN);
  fireEvent.click(within(openDesktopMenu(row)).getByRole("menuitem", { name: "Delete" }));
  const dialog = await waitFor(() => screen.getByRole("dialog", { name: CHOOSE_TITLE }));
  fireEvent.click(within(dialog).getByRole("button", { name: "Delete" }));
  const undo = await waitFor(() => screen.getByRole("button", { name: "Undo" }));
  // A keyboard user reached the toast and presses its Undo.
  undo.focus();
  fireEvent.click(undo);
  await waitFor(() => assert.ok(screen.queryByText("You deleted this message") === null, "the row is back"));
  await waitFor(() => assert.equal(document.activeElement?.id, `message-${OWN_OPEN.id}`, "focus is on the row"));
  assert.equal(remove.mock.calls.length, 0, "nothing was sent");
});

test("Undo of several puts focus on the newest restored row that shows, not on the page when the newest doesn't (#proj-chat:#65)", async () => {
  const toast = { info: () => "undo", warning: () => "", error: () => "", success: () => "", add: () => "", dismiss: () => {} } as unknown as ToastCommands;
  const context = { toast, formatMessage: ((descriptor: { id: string }) => descriptor.id) as never };
  const message = (id: string) => ({ ...OWN_OPEN, id }) as Message;
  const row = (id: string) => {
    const element = document.createElement("div");
    element.id = `message-${id}`;
    document.body.append(element);
    return element;
  };
  const rows: HTMLElement[] = [];
  try {
    // Both show again: the newest takes focus.
    rows.push(row("undo-old"), row("undo-new"));
    startMessageDelete(message("undo-old"), "everyone", context);
    startMessageDelete(message("undo-new"), "everyone", context);
    (document.activeElement as HTMLElement | null)?.blur();
    undoAllMessageDeletes();
    await waitFor(() => assert.equal(document.activeElement?.id, "message-undo-new"));

    // The newest doesn't show (its list scrolled away): the next newest that does takes focus.
    rows.pop()?.remove();
    (document.activeElement as HTMLElement | null)?.blur();
    startMessageDelete(message("undo-old"), "everyone", context);
    startMessageDelete(message("undo-new"), "me", context);
    undoAllMessageDeletes();
    await waitFor(() => assert.equal(document.activeElement?.id, "message-undo-old", "not left on the page"));
  } finally {
    for (const element of rows) element.remove();
  }
});

test("a keyboard user on the toast's Undo keeps the delete waiting past the toast's time: the toast's own timer is the wait, and it pauses (#proj-chat:#65)", async () => {
  const remove = vi.spyOn(api, "delete");
  // Focus reached with the keyboard is focus-visible in a browser, which is when the toast pauses; jsdom keeps no such modality.
  const matches = Element.prototype.matches;
  const focusVisible = vi.spyOn(Element.prototype, "matches").mockImplementation(function (this: Element, selector: string) {
    return selector === ":focus-visible" ? this === document.activeElement : matches.call(this, selector);
  });
  try {
    const { row } = renderOwnRow(OWN_OPEN);
    fireEvent.click(within(openDesktopMenu(row)).getByRole("menuitem", { name: "Delete" }));
    const dialog = await waitFor(() => screen.getByRole("dialog", { name: CHOOSE_TITLE }));
    fireEvent.click(within(dialog).getByRole("button", { name: "Delete" }));
    const undo = await waitFor(() => screen.getByRole("button", { name: "Undo" }));
    act(() => undo.focus());
    await act(() => new Promise((resolve) => setTimeout(resolve, MESSAGE_DELETE_UNDO_MS + 300)));
    assert.ok(isMessageDeletePending(OWN_OPEN.id), "still waiting while Undo has focus");
    assert.ok(screen.getByRole("button", { name: "Undo" }), "and Undo is still there");
    assert.equal(remove.mock.calls.length, 0, "nothing sent");
  } finally {
    focusVisible.mockRestore();
  }
});

test("any other refusal closes the confirm with the generic failure; the message stays", async () => {
  vi.spyOn(api, "delete").mockRejectedValue(Object.assign(new Error("404"), {
    isAxiosError: true,
    response: { status: 404, data: { code: "message_not_found", error: "not found" } },
  }));
  const { row } = renderOwnRow(OWN_OPEN);
  await confirmDelete(row);
  await waitFor(() => assert.ok(screen.getAllByText("Couldn't delete the message. Try again.").length > 0));
  await waitFor(() => assert.ok(screen.queryByRole("dialog", { name: CHOOSE_TITLE }) === null, "the confirm closed"));
  assert.ok(!useMessageStore.getState().channelMessages[OWN_OPEN.channelId]?.[0]?.deletedAt, "not deleted");
  assert.ok(screen.queryByText("You deleted this message") === null);
  // Focus that fell to the page while the row was gone goes back to it.
  await waitFor(() => assert.equal(document.activeElement?.id, `message-${OWN_OPEN.id}`));
});

test("a delete past the window closes the confirm with its own toast", async () => {
  vi.spyOn(api, "delete").mockRejectedValue(Object.assign(new Error("409"), {
    isAxiosError: true,
    response: { status: 409, data: { code: "message_mutation_window_expired", error: "expired" } },
  }));
  // Sent 110 s ago with a 2-minute window: the menu still offers Delete; the server says it's too late.
  const sentMs = Date.now() - 110_000;
  const { row } = renderOwnRow({
    ...OWN_OPEN,
    createdAt: new Date(sentMs).toISOString(),
    mutableUntil: new Date(sentMs + 120_000).toISOString(),
  } as unknown as Message);
  await confirmDelete(row);
  await waitFor(() => screen.getByText("Sent more than 2 minutes ago, so it can't be deleted"));
  await waitFor(() => assert.ok(screen.queryByRole("dialog", { name: CHOOSE_TITLE }) === null, "the confirm closed"));
});

const SOMEONE_ELSES = { ...OWN_OPEN, senderId: "user-2" } as unknown as Message;
const OWN_PAST_WINDOW = { ...OWN_OPEN, mutableUntil: "2000-01-01T00:00:00.000Z" } as unknown as Message;

test("Delete is not offered with the flag off", () => {
  for (const message of [OWN_OPEN, SOMEONE_ELSES, OWN_PAST_WINDOW]) {
    const { row } = renderOwnRow(message, { flag: false });
    const menu = openDesktopMenu(row);
    assert.ok(within(menu).queryByRole("menuitem", { name: "Delete" }) === null, message.senderId);
    cleanup();
  }
});

test("on someone else's message, or yours past the window, Delete offers Delete for me alone and hides it on your side (#proj-chat:#65)", async () => {
  const remove = vi.spyOn(api, "delete");
  const hide = vi.spyOn(api, "put").mockResolvedValue({ data: { messageId: OWN_OPEN.id, channelId: OWN_OPEN.channelId, hidden: true } } as never);
  for (const [label, message] of [["someone else's", SOMEONE_ELSES], ["past the window", OWN_PAST_WINDOW]] as const) {
    const { row } = renderOwnRow(message);
    const menu = openDesktopMenu(row);
    assert.ok(within(menu).queryByRole("menuitem", { name: "Edit" }) === null, `${label}: no Edit`);
    fireEvent.click(within(menu).getByRole("menuitem", { name: "Delete" }));
    const dialog = await waitFor(() => screen.getByRole("dialog", { name: FOR_ME_TITLE }));
    // One way, so no choice.
    assert.equal(within(dialog).queryAllByRole("radio").length, 0, `${label}: no radios`);
    assert.match(dialog.textContent ?? "", /Others still see it, and agents aren't affected\./);
    assert.ok(!/Everyone will see/.test(dialog.textContent ?? ""), `${label}: nothing about deleting for everyone`);
    await waitFor(() => assert.equal(document.activeElement?.textContent, "Cancel", `${label}: Enter right after it opens doesn't delete`));

    const sentBefore = hide.mock.calls.length;
    fireEvent.click(within(dialog).getByRole("button", { name: "Delete" }));
    await waitFor(() => assert.ok(screen.queryByRole("dialog", { name: FOR_ME_TITLE }) === null, `${label}: the confirm closed`));
    await waitFor(() => screen.getByText("You deleted this message (only for you)"));
    await waitFor(() => screen.getByText("Deleted for you"));
    await waitFor(() => screen.getByRole("button", { name: "Undo" }));
    assert.equal(hide.mock.calls.length, sentBefore, `${label}: nothing is sent while Undo is offered`);
    act(() => flushMessageDelete(OWN_OPEN.id));
    await waitFor(() => assert.equal(hide.mock.calls.length, sentBefore + 1));
    assert.equal(hide.mock.calls[sentBefore]?.[0], `/messages/${OWN_OPEN.id}/hidden`, label);
    cleanup();
    useLocalMessageDeletes.setState({ forEveryone: {}, hiddenForMe: {}, rowToast: {} });
  }
  assert.equal(remove.mock.calls.length, 0, "never deleted for everyone");
});

test("phone: the long-press sheet offers Delete and it opens the same confirm", async () => {
  setPhoneViewport(true);
  for (const [message, title] of [[OWN_OPEN, CHOOSE_TITLE], [SOMEONE_ELSES, FOR_ME_TITLE]] as const) {
    const { row } = renderOwnRow(message);
    fireEvent.touchStart(row, { touches: [{ clientX: 80, clientY: 120 }] });
    await act(() => new Promise((resolve) => setTimeout(resolve, LONG_PRESS_HOLD_MS + 120)));
    fireEvent.touchEnd(row, { changedTouches: [{ clientX: 80, clientY: 120 }] });
    const item = await waitFor(() => screen.getByTestId("message-sheet-delete"));
    await act(() => new Promise((resolve) => setTimeout(resolve, 600)));
    fireEvent.click(item);
    await waitFor(() => screen.getByRole("dialog", { name: title }));
    cleanup();
  }
});

test("a deleted message reads by who deleted it, and \"(edited)\" follows an edited message's time", () => {
  renderOwnRow({ ...OWN_OPEN, deletedAt: "2026-11-28T09:16:00.000Z" } as Message);
  assert.ok(screen.getByText("You deleted this message"), "the author's own view");
  cleanup();
  renderOwnRow({ ...OWN_OPEN, senderId: "user-2", deletedAt: "2026-11-28T09:16:00.000Z", deletedBy: "author" } as unknown as Message);
  assert.ok(screen.getByText("Artea deleted a message"), "everyone else's view");
  cleanup();
  renderOwnRow({
    ...OWN_OPEN,
    deletedAt: "2026-11-28T09:16:00.000Z",
    delegatedBy: { id: "agent-1", name: "Friday", avatarUrl: null, deleted: false },
  } as unknown as Message);
  assert.ok(screen.getByText("This message was retracted."), "RFC 077's line stays as it was");
  cleanup();
  renderOwnRow({ ...OWN_OPEN, editedAt: "2026-11-28T09:16:00.000Z" } as unknown as Message);
  assert.ok(screen.getByTestId(`message-edited-${OWN_OPEN.id}`).textContent === "(edited)");
});

test("with the flag off a deleted message keeps RFC 077's line and no \"(edited)\" shows", () => {
  renderOwnRow({ ...OWN_OPEN, deletedAt: "2026-11-28T09:16:00.000Z", deletedBy: "author" } as unknown as Message, { flag: false });
  assert.ok(screen.getByText("This message was retracted."));
  assert.ok(screen.queryByText("You deleted this message") === null);
  cleanup();
  renderOwnRow({ ...OWN_OPEN, editedAt: "2026-11-28T09:16:00.000Z" } as unknown as Message, { flag: false });
  assert.ok(screen.queryByTestId(`message-edited-${OWN_OPEN.id}`) === null);
});

// ---- Edit your own message (#proj-chat:#55, design 2b) ------------------------
// Edit sits beside Delete on the same messages. A desktop edits in place in a
// real composer; a phone in the conversation's bottom composer under an
// "Editing" bar. Save sends the revision the edit was made from; refusals
// keep the box (another device's edit) or end the edit, the text going to the
// bottom composer with a notice.

const EDIT_UNTIL = "2999-01-01T00:00:00.000Z";

function answerEditStart(content: string, bodyRevision = "1") {
  return vi.spyOn(api, "get").mockImplementation((async (url: string) => (
    url.endsWith(`/messages/${OWN_OPEN.id}/edit`)
      ? { data: { content, bodyRevision, mutableUntil: EDIT_UNTIL } }
      : { data: {} }
  )) as never);
}

function rejectWith(status: number, data: Record<string, unknown>) {
  return Object.assign(new Error(String(status)), { isAxiosError: true, response: { status, data, headers: {} } });
}

/** The row and, under it, the conversation's own composer (where unsaved text goes). */
function renderOwnRowWithComposer(message: Message) {
  useAuthStore.setState({ user: { id: "user-1", composerSendKey: "enter" } } as never);
  setServerFeatureFlagForTests("srv-1", MESSAGE_EDIT_DELETE_FEATURE_FLAG_KEY, true);
  useMessageStore.setState({ channelMessages: { [message.channelId]: [message] } });
  const view = render(
    <MemoryRouter>
      <TestIntlProvider>
        <LocalizedToastProvider>
          <StoreRow id={message.id} channelId={message.channelId} />
          <div data-testid="bottom-composer">
            <ConversationMessageInput channelId={message.channelId} channelName="general" />
          </div>
        </LocalizedToastProvider>
      </TestIntlProvider>
    </MemoryRouter>,
  );
  const row = view.container.querySelector<HTMLElement>(`#message-${message.id}`);
  assert.ok(row, "message row mounted");
  return { row };
}

function inlineEditBox() {
  return within(screen.getByTestId(`message-edit-inline-${OWN_OPEN.id}`)).getByRole("textbox") as HTMLTextAreaElement;
}

async function openInlineEdit(row: HTMLElement) {
  fireEvent.click(within(openDesktopMenu(row)).getByRole("menuitem", { name: "Edit" }));
  return waitFor(() => inlineEditBox());
}

function saveButton() {
  return within(screen.getByTestId(`message-edit-inline-${OWN_OPEN.id}`)).getByRole("button", { name: "Save" });
}

function saveDisabled() {
  const button = saveButton();
  return button.hasAttribute("disabled") || button.getAttribute("aria-disabled") === "true";
}

afterEach(() => {
  endMessageEdit();
  useMessageEditStore.setState({ session: null, handoffs: {} });
});

test("desktop: Edit turns the text into a filled-in composer; Save waits for the server's revision, then saves from it", async () => {
  answerEditStart(OWN_OPEN.content);
  const patch = vi.spyOn(api, "patch").mockResolvedValue({
    data: { messageId: OWN_OPEN.id, bodyRevision: "2", editedAt: "2026-11-28T09:16:00.000Z", readBefore: { agents: 1 } },
  } as never);
  const { row } = renderOwnRowWithComposer(OWN_OPEN);
  const box = await openInlineEdit(row);
  assert.equal(box.value, OWN_OPEN.content, "filled with the message's text");
  await waitFor(() => assert.equal(saveDisabled(), false, "Save once the revision is in"));

  fireEvent.change(box, { target: { value: "Mobile web actions should feel native." } });
  fireEvent.keyDown(box, { key: "Enter" });
  await waitFor(() => assert.equal(patch.mock.calls.length, 1));
  const [url, body] = patch.mock.calls[0] as [string, { content: string; expectedRevision: string; requestId: string }];
  assert.equal(url, `/messages/${OWN_OPEN.id}`);
  assert.equal(body.content, "Mobile web actions should feel native.");
  assert.equal(body.expectedRevision, "1");
  assert.ok(body.requestId.length > 0, "a request id makes a retry safe");

  await waitFor(() => assert.ok(screen.queryByTestId(`message-edit-inline-${OWN_OPEN.id}`) === null, "the box closed"));
  assert.equal(useMessageStore.getState().channelMessages[OWN_OPEN.channelId]?.[0]?.content, "Mobile web actions should feel native.");
  await waitFor(() => screen.getByTestId(`message-edited-${OWN_OPEN.id}`));
  assert.ok(screen.queryByText(/may have seen the old text/) === null, "no receipt toast (Artea, #proj-chat:a9739133)");
});

test("desktop: Esc cancels without saving", async () => {
  answerEditStart(OWN_OPEN.content);
  const patch = vi.spyOn(api, "patch");
  const { row } = renderOwnRowWithComposer(OWN_OPEN);
  const box = await openInlineEdit(row);
  fireEvent.change(box, { target: { value: "changed my mind" } });
  fireEvent.keyDown(box, { key: "Escape" });
  await waitFor(() => assert.ok(screen.queryByTestId(`message-edit-inline-${OWN_OPEN.id}`) === null));
  assert.equal(patch.mock.calls.length, 0);
  assert.ok(screen.getByText(OWN_OPEN.content), "the message as it was");
});

test("desktop: while editing in place the row has no hover toolbar, and the line under the box cancels or saves with a mouse", async () => {
  answerEditStart(OWN_OPEN.content);
  const patch = vi.spyOn(api, "patch").mockResolvedValue({
    data: { messageId: OWN_OPEN.id, bodyRevision: "2", editedAt: "2026-11-28T09:16:00.000Z", readBefore: { agents: 0 } },
  } as never);
  const { row } = renderOwnRowWithComposer(OWN_OPEN);
  fireEvent.pointerEnter(row, { pointerType: "mouse", buttons: 0 });
  assert.ok(row.querySelector('[data-message-affordance="toolbar"]') !== null, "the toolbar shows on hover before editing");

  let box = await openInlineEdit(row);
  fireEvent.pointerEnter(row, { pointerType: "mouse", buttons: 0 });
  assert.ok(row.querySelector('[data-message-affordance="toolbar"]') === null, "no toolbar over the editor");
  const hint = screen.getByTestId(`message-edit-hint-${OWN_OPEN.id}`);
  assert.equal(hint.textContent, "Esc to cancel · Enter to save");

  fireEvent.change(box, { target: { value: "changed my mind" } });
  fireEvent.click(within(hint).getByRole("button", { name: "cancel" }));
  await waitFor(() => assert.ok(screen.queryByTestId(`message-edit-inline-${OWN_OPEN.id}`) === null, "cancel closed the box"));
  assert.equal(patch.mock.calls.length, 0, "cancel saved nothing");

  box = await openInlineEdit(row);
  await waitFor(() => assert.equal(saveDisabled(), false));
  fireEvent.change(box, { target: { value: "Saved with the mouse." } });
  fireEvent.click(within(screen.getByTestId(`message-edit-hint-${OWN_OPEN.id}`)).getByRole("button", { name: "save" }));
  await waitFor(() => assert.equal(patch.mock.calls.length, 1));
  assert.equal((patch.mock.calls[0] as [string, { content: string }])[1].content, "Saved with the mouse.");
  await waitFor(() => assert.ok(screen.queryByTestId(`message-edit-inline-${OWN_OPEN.id}`) === null, "save closed the box"));
});

test("the server's newer text replaces an untouched box silently", async () => {
  answerEditStart("Newer text from another device", "3");
  const { row } = renderOwnRowWithComposer(OWN_OPEN);
  await openInlineEdit(row);
  await waitFor(() => assert.equal(inlineEditBox().value, "Newer text from another device"));
  assert.ok(screen.queryByTestId("message-edit-conflict") === null, "no notice when nothing was typed");
});

test("past the window, Save ends the edit and the text goes to the bottom composer with its notice", async () => {
  answerEditStart(OWN_OPEN.content);
  vi.spyOn(api, "patch").mockRejectedValue(rejectWith(409, { code: "message_mutation_window_expired" }));
  const sentMs = Date.now() - 60_000;
  const message = { ...OWN_OPEN, createdAt: new Date(sentMs).toISOString(), mutableUntil: new Date(sentMs + 120_000).toISOString() } as unknown as Message;
  useMessageStore.setState({ drafts: { [message.channelId]: "my earlier draft" } } as never);
  const { row } = renderOwnRowWithComposer(message);
  const box = await openInlineEdit(row);
  await waitFor(() => assert.equal(saveDisabled(), false));
  fireEvent.change(box, { target: { value: "too late edit" } });
  fireEvent.keyDown(box, { key: "Enter" });

  await waitFor(() => assert.ok(screen.queryByTestId(`message-edit-inline-${OWN_OPEN.id}`) === null, "the box closed"));
  const composer = within(screen.getByTestId("bottom-composer")).getByRole("textbox") as HTMLTextAreaElement;
  await waitFor(() => assert.equal(composer.value, "too late edit\n\nmy earlier draft", "edited text first, the draft kept after a blank line"));
  screen.getByText("Sent more than 2 minutes ago, so it can't be edited. Your edited text is in the box, to send as a new message.");
  assert.ok(screen.getByText(OWN_OPEN.content), "the message unchanged");
});

test("another device's edit: Save shows the conflict notice; See current version takes its text", async () => {
  answerEditStart(OWN_OPEN.content);
  vi.spyOn(api, "patch").mockRejectedValue(rejectWith(409, { code: "message_revision_conflict", bodyRevision: "2", content: "their version" }));
  const { row } = renderOwnRowWithComposer(OWN_OPEN);
  const box = await openInlineEdit(row);
  await waitFor(() => assert.equal(saveDisabled(), false));
  fireEvent.change(box, { target: { value: "my version" } });
  fireEvent.keyDown(box, { key: "Enter" });

  const notice = await waitFor(() => screen.getByTestId("message-edit-conflict"));
  assert.match(notice.textContent ?? "", /This message was just edited on another device\./);
  assert.equal(inlineEditBox().value, "my version", "the box stays with your text");
  fireEvent.click(within(notice).getByRole("button", { name: "See current version" }));
  await waitFor(() => assert.equal(inlineEditBox().value, "their version"));
  assert.ok(screen.queryByTestId("message-edit-conflict") === null);
});

test("another device's edit: Overwrite with mine saves your text over the newer revision", async () => {
  answerEditStart(OWN_OPEN.content);
  const patch = vi.spyOn(api, "patch")
    .mockRejectedValueOnce(rejectWith(409, { code: "message_revision_conflict", bodyRevision: "2", content: "their version" }))
    .mockResolvedValueOnce({
      data: { messageId: OWN_OPEN.id, bodyRevision: "3", editedAt: "2026-11-28T09:16:00.000Z", readBefore: { agents: 0 } },
    } as never);
  const { row } = renderOwnRowWithComposer(OWN_OPEN);
  const box = await openInlineEdit(row);
  await waitFor(() => assert.equal(saveDisabled(), false));
  fireEvent.change(box, { target: { value: "my version" } });
  fireEvent.keyDown(box, { key: "Enter" });

  const notice = await waitFor(() => screen.getByTestId("message-edit-conflict"));
  assert.equal(saveDisabled(), true, "Save waits for the notice to be settled");
  fireEvent.click(within(notice).getByRole("button", { name: "Overwrite with mine" }));
  await waitFor(() => assert.equal(patch.mock.calls.length, 2));
  const body = patch.mock.calls[1]?.[1] as { content: string; expectedRevision: string };
  assert.equal(body.content, "my version");
  assert.equal(body.expectedRevision, "2", "saved over the revision the notice showed");
  await waitFor(() => assert.ok(screen.queryByTestId(`message-edit-inline-${OWN_OPEN.id}`) === null, "the box closed"));
  assert.equal(useMessageStore.getState().channelMessages[OWN_OPEN.channelId]?.[0]?.content, "my version");
});

test("a retry of the same save keeps its requestId; changed text is a new attempt", async () => {
  answerEditStart(OWN_OPEN.content);
  const patch = vi.spyOn(api, "patch")
    .mockRejectedValueOnce(Object.assign(new Error("Network Error"), { isAxiosError: true }))
    .mockRejectedValueOnce(Object.assign(new Error("Network Error"), { isAxiosError: true }))
    .mockResolvedValue({ data: { messageId: OWN_OPEN.id, bodyRevision: "2", editedAt: "2026-11-28T09:15:30.000Z", readBefore: { agents: 0 } } } as never);
  const { row } = renderOwnRowWithComposer(OWN_OPEN);
  const box = await openInlineEdit(row);
  await waitFor(() => assert.equal(saveDisabled(), false));
  fireEvent.change(box, { target: { value: "lost answer" } });
  fireEvent.keyDown(box, { key: "Enter" });
  await waitFor(() => assert.equal(patch.mock.calls.length, 1));
  await waitFor(() => assert.equal(saveDisabled(), false));
  fireEvent.keyDown(inlineEditBox(), { key: "Enter" });
  await waitFor(() => assert.equal(patch.mock.calls.length, 2));
  await waitFor(() => assert.equal(saveDisabled(), false));
  fireEvent.change(inlineEditBox(), { target: { value: "lost answer, then changed" } });
  fireEvent.keyDown(inlineEditBox(), { key: "Enter" });
  await waitFor(() => assert.equal(patch.mock.calls.length, 3));
  const ids = patch.mock.calls.map((call) => (call[1] as { requestId: string }).requestId);
  assert.equal(ids[1], ids[0], "the retry is the same attempt");
  assert.notEqual(ids[2], ids[1], "changed text is a new attempt");
  await waitFor(() => assert.ok(screen.queryByTestId(`message-edit-inline-${OWN_OPEN.id}`) === null, "the box closed"));
});

test("too fast: the box stays with the server's wait", async () => {
  answerEditStart(OWN_OPEN.content);
  vi.spyOn(api, "patch").mockRejectedValue(Object.assign(new Error("429"), {
    isAxiosError: true,
    response: { status: 429, data: { code: "rate_limited" }, headers: { "retry-after": "30" } },
  }));
  const { row } = renderOwnRowWithComposer(OWN_OPEN);
  const box = await openInlineEdit(row);
  await waitFor(() => assert.equal(saveDisabled(), false));
  fireEvent.change(box, { target: { value: "edited too fast" } });
  fireEvent.keyDown(box, { key: "Enter" });
  await waitFor(() => screen.getByText("You're editing too fast. Save again in 30 seconds."));
  assert.equal(inlineEditBox().value, "edited too fast", "the box stays with your text");
});

test("the same message in two places (the channel and its thread): one edit box, where Edit was chosen; no Edit or Delete while editing", async () => {
  answerEditStart(OWN_OPEN.content);
  const { row } = renderOwnRowWithComposer(OWN_OPEN);
  const { container } = render(
    <MemoryRouter>
      <TestIntlProvider>
        <LocalizedToastProvider>
          <StoreRow id={OWN_OPEN.id} channelId={OWN_OPEN.channelId} composerChannelId="thread-of-it" />
        </LocalizedToastProvider>
      </TestIntlProvider>
    </MemoryRouter>,
  );
  await openInlineEdit(row);
  await waitFor(() => assert.equal(saveDisabled(), false));
  assert.equal(screen.getAllByTestId(`message-edit-inline-${OWN_OPEN.id}`).length, 1, "one box");
  const otherRow = container.querySelector<HTMLElement>(`#message-${OWN_OPEN.id}`);
  assert.ok(otherRow);
  const menu = openDesktopMenu(otherRow);
  assert.ok(within(menu).queryByRole("menuitem", { name: "Edit" }) === null, "no Edit while editing");
  assert.ok(within(menu).queryByRole("menuitem", { name: "Delete" }) === null, "no Delete while editing");
});

test("deleted on another device while a save is on its way: the text being saved goes to the bottom composer", async () => {
  answerEditStart(OWN_OPEN.content);
  let refuse: (error: unknown) => void = () => {};
  vi.spyOn(api, "patch").mockImplementation((() => new Promise((_, reject) => { refuse = reject; })) as never);
  const { row } = renderOwnRowWithComposer(OWN_OPEN);
  const box = await openInlineEdit(row);
  await waitFor(() => assert.equal(saveDisabled(), false));
  fireEvent.change(box, { target: { value: "saved too late" } });
  fireEvent.keyDown(box, { key: "Enter" });
  await waitFor(() => assert.equal(saveDisabled(), true, "Save waits while one is on its way"));
  act(() => {
    applyLocalMessagePatch({ id: OWN_OPEN.id, channelId: OWN_OPEN.channelId, deletedAt: "2026-11-28T09:16:00.000Z", content: "" } as never, { expectHit: false });
  });
  await act(async () => refuse(rejectWith(409, { code: "message_deleted" })));
  const composer = within(screen.getByTestId("bottom-composer")).getByRole("textbox") as HTMLTextAreaElement;
  await waitFor(() => assert.equal(composer.value, "saved too late"));
  screen.getByText("This message was deleted on another device. Your edited text is in the box.");
});

test("deleted on another device while a save is on its way after more typing: the newer text goes to the bottom composer", async () => {
  answerEditStart(OWN_OPEN.content);
  let refuse: (error: unknown) => void = () => {};
  vi.spyOn(api, "patch").mockImplementation((() => new Promise((_, reject) => { refuse = reject; })) as never);
  const { row } = renderOwnRowWithComposer(OWN_OPEN);
  const box = await openInlineEdit(row);
  await waitFor(() => assert.equal(saveDisabled(), false));
  fireEvent.change(box, { target: { value: "version B" } });
  fireEvent.keyDown(box, { key: "Enter" });
  await waitFor(() => assert.equal(saveDisabled(), true, "Save waits while one is on its way"));
  fireEvent.change(inlineEditBox(), { target: { value: "version C" } });
  act(() => {
    applyLocalMessagePatch({ id: OWN_OPEN.id, channelId: OWN_OPEN.channelId, deletedAt: "2026-11-28T09:16:00.000Z", content: "" } as never, { expectHit: false });
  });
  await act(async () => refuse(rejectWith(409, { code: "message_deleted" })));
  const composer = within(screen.getByTestId("bottom-composer")).getByRole("textbox") as HTMLTextAreaElement;
  await waitFor(() => assert.equal(composer.value, "version C"));
  screen.getByText("This message was deleted on another device. Your edited text is in the box.");
});

test("deleted on another device with the box untouched: the edit just closes, nothing handed over", async () => {
  answerEditStart(OWN_OPEN.content);
  const { row } = renderOwnRowWithComposer(OWN_OPEN);
  await openInlineEdit(row);
  await waitFor(() => assert.equal(saveDisabled(), false));
  act(() => {
    applyLocalMessagePatch({ id: OWN_OPEN.id, channelId: OWN_OPEN.channelId, deletedAt: "2026-11-28T09:16:00.000Z", content: "" } as never, { expectHit: false });
  });
  await waitFor(() => assert.ok(screen.queryByTestId(`message-edit-inline-${OWN_OPEN.id}`) === null));
  const composer = within(screen.getByTestId("bottom-composer")).getByRole("textbox") as HTMLTextAreaElement;
  assert.equal(composer.value, "");
  assert.ok(screen.queryByTestId("composer-handoff-notice") === null, "no notice");
});

test("another device's edit arriving while the box is open shows the notice at once", async () => {
  answerEditStart(OWN_OPEN.content);
  const { row } = renderOwnRowWithComposer(OWN_OPEN);
  await openInlineEdit(row);
  await waitFor(() => assert.equal(saveDisabled(), false));
  act(() => {
    applyLocalMessagePatch({ id: OWN_OPEN.id, channelId: OWN_OPEN.channelId, content: "edited elsewhere", bodyRevision: "2" } as never, { expectHit: false });
  });
  await waitFor(() => screen.getByTestId("message-edit-conflict"));
});

test("no longer allowed to post: the edit ends with a toast that can copy the typed text", async () => {
  answerEditStart(OWN_OPEN.content);
  vi.spyOn(api, "patch").mockRejectedValue(rejectWith(403, { code: "channel_read_only" }));
  const { row } = renderOwnRowWithComposer(OWN_OPEN);
  const box = await openInlineEdit(row);
  await waitFor(() => assert.equal(saveDisabled(), false));
  fireEvent.change(box, { target: { value: "edited but read-only" } });
  fireEvent.keyDown(box, { key: "Enter" });
  await waitFor(() => assert.ok(screen.getAllByText("You can't post here now, so your edit wasn't saved.").length > 0));
  screen.getByRole("button", { name: "Copy edited text" });
  assert.ok(screen.queryByTestId(`message-edit-inline-${OWN_OPEN.id}`) === null, "the box closed");
});

test("no longer allowed to post, refused after more was typed while saving: Copy copies the newer text", async () => {
  answerEditStart(OWN_OPEN.content);
  let refuse: (error: unknown) => void = () => {};
  vi.spyOn(api, "patch").mockImplementation((() => new Promise((_, reject) => { refuse = reject; })) as never);
  const writes: string[] = [];
  Object.defineProperty(navigator, "clipboard", {
    configurable: true,
    value: { writeText: async (text: string) => { writes.push(text); } },
  });
  try {
    const { row } = renderOwnRowWithComposer(OWN_OPEN);
    const box = await openInlineEdit(row);
    await waitFor(() => assert.equal(saveDisabled(), false));
    fireEvent.change(box, { target: { value: "version B" } });
    fireEvent.keyDown(box, { key: "Enter" });
    await waitFor(() => assert.equal(saveDisabled(), true, "Save waits while one is on its way"));
    fireEvent.change(inlineEditBox(), { target: { value: "version C" } });
    await act(async () => refuse(rejectWith(403, { code: "channel_read_only" })));
    await waitFor(() => assert.ok(screen.getAllByText("You can't post here now, so your edit wasn't saved.").length > 0));
    assert.ok(screen.queryByTestId(`message-edit-inline-${OWN_OPEN.id}`) === null, "the box closed");
    fireEvent.click(screen.getByRole("button", { name: "Copy edited text" }));
    await waitFor(() => assert.deepEqual(writes, ["version C"]));
  } finally {
    Reflect.deleteProperty(navigator, "clipboard");
  }
});

function holdEditStart() {
  let refuse: (error: unknown) => void = () => {};
  vi.spyOn(api, "get").mockImplementation((async (url: string) => {
    if (url.endsWith("/edit")) return new Promise((_resolve, reject) => { refuse = reject; });
    return { data: {} };
  }) as never);
  return { refuse: (error: unknown) => refuse(error) };
}

test("refused at open as read-only with the box untouched: the edit ends with the plain toast, no copy", async () => {
  const start = holdEditStart();
  const { row } = renderOwnRowWithComposer(OWN_OPEN);
  await openInlineEdit(row);
  await act(async () => { start.refuse(rejectWith(403, { code: "channel_read_only" })); });
  await waitFor(() => assert.ok(screen.getAllByText("You can't post here now.").length > 0));
  assert.ok(screen.queryByText("You can't post here now, so your edit wasn't saved.") === null);
  assert.ok(screen.queryByRole("button", { name: "Copy edited text" }) === null, "no copy button");
  assert.ok(screen.queryByTestId(`message-edit-inline-${OWN_OPEN.id}`) === null, "the box closed");
});

test("refused at open as read-only after typing while it was answered: the unsaved toast can copy the typed text", async () => {
  const start = holdEditStart();
  const { row } = renderOwnRowWithComposer(OWN_OPEN);
  const box = await openInlineEdit(row);
  fireEvent.change(box, { target: { value: "typed before the answer" } });
  await act(async () => { start.refuse(rejectWith(403, { code: "channel_read_only" })); });
  await waitFor(() => assert.ok(screen.getAllByText("You can't post here now, so your edit wasn't saved.").length > 0));
  screen.getByRole("button", { name: "Copy edited text" });
  assert.ok(screen.queryByTestId(`message-edit-inline-${OWN_OPEN.id}`) === null, "the box closed");
});

const NETWORK_ERROR = () => Object.assign(new Error("Network Error"), { isAxiosError: true });

/** Save `text`, its answer lost; the box is back with it. */
async function saveWithLostAnswer(row: HTMLElement, text: string) {
  const box = await openInlineEdit(row);
  await waitFor(() => assert.equal(saveDisabled(), false));
  fireEvent.change(box, { target: { value: text } });
  fireEvent.keyDown(box, { key: "Enter" });
  await waitFor(() => assert.equal(inlineEditBox().value, text, "the box is back with the text"));
  await waitFor(() => assert.equal(saveDisabled(), false));
}

function echo(content: string, bodyRevision: string) {
  act(() => {
    applyLocalMessagePatch(
      { id: OWN_OPEN.id, channelId: OWN_OPEN.channelId, content, bodyRevision, editedAt: "2026-11-28T09:16:00.000Z" } as never,
      { expectHit: false },
    );
  });
}

test("a lost save's late echo with the box still holding its text closes the edit", async () => {
  answerEditStart(OWN_OPEN.content);
  vi.spyOn(api, "patch").mockRejectedValueOnce(NETWORK_ERROR());
  const { row } = renderOwnRowWithComposer(OWN_OPEN);
  await saveWithLostAnswer(row, "landed after all");
  echo("landed after all", "2");
  await waitFor(() => assert.ok(screen.queryByTestId(`message-edit-inline-${OWN_OPEN.id}`) === null, "the box closed"));
  assert.ok(screen.queryByTestId("message-edit-conflict") === null, "no conflict notice");
});

test("a lost save's late echo after more typing keeps the newer text, made from the saved revision, no conflict", async () => {
  answerEditStart(OWN_OPEN.content);
  const patch = vi.spyOn(api, "patch")
    .mockRejectedValueOnce(NETWORK_ERROR())
    .mockResolvedValue({ data: { messageId: OWN_OPEN.id, bodyRevision: "3", editedAt: "2026-11-28T09:17:00.000Z", readBefore: { agents: 0 } } } as never);
  const { row } = renderOwnRowWithComposer(OWN_OPEN);
  await saveWithLostAnswer(row, "version B");
  fireEvent.change(inlineEditBox(), { target: { value: "version C" } });
  echo("version B", "2");

  assert.equal(useMessageStore.getState().channelMessages[OWN_OPEN.channelId]?.[0]?.content, "version B", "the message says B");
  screen.getByTestId(`message-edited-${OWN_OPEN.id}`);
  assert.equal(inlineEditBox().value, "version C", "the box keeps C");
  assert.ok(screen.queryByTestId("message-edit-conflict") === null, "no conflict notice: B was ours");
  assert.equal(saveDisabled(), false);

  fireEvent.keyDown(inlineEditBox(), { key: "Enter" });
  await waitFor(() => assert.equal(patch.mock.calls.length, 2));
  const [first, second] = patch.mock.calls.map((call) => call[1] as { content: string; expectedRevision: string; requestId: string });
  assert.equal(second?.content, "version C");
  assert.equal(second?.expectedRevision, "2", "made from B's revision");
  assert.notEqual(second?.requestId, first?.requestId, "a new attempt");
  await waitFor(() => assert.ok(screen.queryByTestId(`message-edit-inline-${OWN_OPEN.id}`) === null, "the box closed"));
});

test("after a lost save, another text at a newer revision is another device's edit: the conflict notice", async () => {
  answerEditStart(OWN_OPEN.content);
  vi.spyOn(api, "patch").mockRejectedValueOnce(NETWORK_ERROR());
  const { row } = renderOwnRowWithComposer(OWN_OPEN);
  await saveWithLostAnswer(row, "version B");
  fireEvent.change(inlineEditBox(), { target: { value: "version C" } });
  echo("edited elsewhere", "2");
  await waitFor(() => screen.getByTestId("message-edit-conflict"));
  assert.equal(inlineEditBox().value, "version C");
});

test("a save answered after more was typed in the box keeps that text, made from the saved revision", async () => {
  answerEditStart(OWN_OPEN.content);
  let answer: (value: unknown) => void = () => {};
  const patch = vi.spyOn(api, "patch")
    .mockImplementationOnce((() => new Promise((resolve) => { answer = resolve; })) as never)
    .mockResolvedValue({ data: { messageId: OWN_OPEN.id, bodyRevision: "3", editedAt: "2026-11-28T09:17:00.000Z", readBefore: { agents: 0 } } } as never);
  const { row } = renderOwnRowWithComposer(OWN_OPEN);
  const box = await openInlineEdit(row);
  await waitFor(() => assert.equal(saveDisabled(), false));
  fireEvent.change(box, { target: { value: "version B" } });
  fireEvent.keyDown(box, { key: "Enter" });
  await waitFor(() => assert.equal(saveDisabled(), true, "Save waits while one is on its way"));
  fireEvent.change(inlineEditBox(), { target: { value: "typed while saving" } });
  await act(async () => answer({ data: { messageId: OWN_OPEN.id, bodyRevision: "2", editedAt: "2026-11-28T09:16:00.000Z", readBefore: { agents: 0 } } }));

  await waitFor(() => assert.equal(saveDisabled(), false));
  assert.equal(inlineEditBox().value, "typed while saving", "the box keeps what was typed");
  assert.equal(useMessageStore.getState().channelMessages[OWN_OPEN.channelId]?.[0]?.content, "version B");
  assert.ok(screen.queryByTestId("message-edit-conflict") === null);
  fireEvent.keyDown(inlineEditBox(), { key: "Enter" });
  await waitFor(() => assert.equal(patch.mock.calls.length, 2));
  const second = patch.mock.calls[1]?.[1] as { content: string; expectedRevision: string };
  assert.equal(second.content, "typed while saving");
  assert.equal(second.expectedRevision, "2", "made from the saved revision");
});

test("a message the server won't edit closes the box with a toast", async () => {
  vi.spyOn(api, "get").mockImplementation((async (url: string) => {
    if (url.endsWith("/edit")) throw rejectWith(409, { code: "edit_unavailable" });
    return { data: {} };
  }) as never);
  const { row } = renderOwnRowWithComposer(OWN_OPEN);
  fireEvent.click(within(openDesktopMenu(row)).getByRole("menuitem", { name: "Edit" }));
  await waitFor(() => assert.ok(screen.getAllByText("This message can't be edited").length > 0));
  assert.ok(screen.queryByTestId(`message-edit-inline-${OWN_OPEN.id}`) === null);
});

test("phone: the sheet's Edit turns the bottom composer into the edit, × gives the draft back", async () => {
  answerEditStart(OWN_OPEN.content);
  useMessageStore.setState({ drafts: { [OWN_OPEN.channelId]: "half-written reply" } } as never);
  setPhoneViewport(true);
  const { row } = renderOwnRowWithComposer(OWN_OPEN);
  fireEvent.touchStart(row, { touches: [{ clientX: 80, clientY: 120 }] });
  await act(() => new Promise((resolve) => setTimeout(resolve, LONG_PRESS_HOLD_MS + 120)));
  fireEvent.touchEnd(row, { changedTouches: [{ clientX: 80, clientY: 120 }] });
  const item = await waitFor(() => screen.getByTestId("message-sheet-edit"));
  await act(() => new Promise((resolve) => setTimeout(resolve, 600)));
  fireEvent.click(item);

  const bar = await waitFor(() => screen.getByTestId("message-edit-bar"));
  assert.match(bar.textContent ?? "", /Editing/);
  const composer = within(screen.getByTestId("bottom-composer")).getByRole("textbox") as HTMLTextAreaElement;
  assert.equal(composer.value, OWN_OPEN.content, "the bottom composer holds the message's text");
  fireEvent.click(screen.getByRole("button", { name: "Cancel edit" }));
  await waitFor(() => assert.ok(screen.queryByTestId("message-edit-bar") === null));
  const restored = within(screen.getByTestId("bottom-composer")).getByRole("textbox") as HTMLTextAreaElement;
  assert.equal(restored.value, "half-written reply", "the draft as it was");
});

test("Edit is not offered with the flag off, on a delegated message, past the window, or after ten edits", () => {
  for (const [label, message, flag] of [
    ["flag off", OWN_OPEN, false],
    ["sent by your assistant", { ...OWN_OPEN, delegatedBy: { id: "agent-1", name: "Friday", avatarUrl: null, deleted: false } }, true],
    ["past the window", { ...OWN_OPEN, mutableUntil: "2000-01-01T00:00:00.000Z" }, true],
    ["edited ten times", { ...OWN_OPEN, bodyRevision: "11" }, true],
  ] as const) {
    const { row } = renderOwnRow(message as unknown as Message, { flag });
    const menu = openDesktopMenu(row);
    assert.ok(within(menu).queryByRole("menuitem", { name: "Edit" }) === null, label);
    cleanup();
  }
});
