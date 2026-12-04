// DOM nodes never go to node:assert as values (lint: raft-test/no-dom-node-in-assert).
// A floating surface that closes gives the focus back to what it was opened for. The picker of every emoji (Add
// reaction at the end of the quick reactions, in a message's menu and in its reaction bar) is opened for a message,
// and the menu or bar that launched it is gone by then, so that is the message's row, in the window the row is in.
// The picker's search field takes the focus as it opens, so a picker that closes without handing it on leaves the
// focus on <body>: the next key acts on nothing (in the thread panel the next Esc doesn't close the thread). That is
// what a picker opened with the mouse did: only one opened from the keyboard recorded where to go back to.
// Esc, and an emoji chosen from the keyboard, hand the focus back. A pointer (an emoji clicked, a press outside)
// moves none: it must not leave a visible focus on a row.
import "./helpers/domSetup";
import assert from "node:assert/strict";
import { afterEach, beforeEach, test, vi } from "vitest";
import { act, cleanup, fireEvent, render, waitFor, within } from "@testing-library/react";
import type { ReactNode } from "react";
import { createPortal } from "react-dom";
import { MemoryRouter } from "react-router-dom";
import { PortalContainerProvider, createToastManager } from "@botiverse/raft-ui";

import LocalizedToastProvider from "../src/components/LocalizedToastProvider";
import MessageItem from "../src/components/message/MessageItem";
import { attachShortcutDocument } from "../src/features/shortcuts/dispatcher";
import { useChannelStore } from "../src/store/channelStore";
import type { Channel } from "../src/store/channelStore";
import type { Message } from "../src/store/messageStore";
import { useServerStore } from "../src/store/serverStore";
import { OwnerDocumentContext } from "../src/utils/ownerDocument";
import type { OwnerWindow } from "../src/utils/ownerDocument";
import { TestIntlProvider } from "./helpers/intl";

const MENU = "Message context menu";
const ADD_REACTION = "Add reaction";
const TEXT = "the message to react to";
const PICKER = "[data-message-affordance='reaction-emoji-picker']";
const general = { id: "ch-general", name: "general", description: null, type: "channel", createdAt: "2026-11-20T00:00:00.000Z" } as unknown as Channel;
const message = {
  id: "msg-1",
  channelId: "ch-general",
  senderType: "user",
  senderId: "user-1",
  senderName: "Ann",
  content: TEXT,
  createdAt: "2026-11-20T09:00:00.000Z",
  updatedAt: "2026-11-20T09:00:00.000Z",
  reactions: [],
  attachments: [],
  mentions: [],
} as unknown as Message;

let iframe: HTMLIFrameElement | null = null;
let detachShortcuts: (() => void) | null = null;

beforeEach(() => {
  useServerStore.setState({ current: { id: "srv-1", slug: "raft", name: "Raft" } as never, serverEpoch: 1 });
  useChannelStore.setState({ channels: [general], dmChannels: [] });
});

afterEach(() => {
  cleanup();
  detachShortcuts?.();
  detachShortcuts = null;
  iframe?.remove();
  iframe = null;
  vi.unstubAllGlobals();
});

/** The message, and a composer beside it, in the main window. */
function renderInMainWindow() {
  render(
    <MemoryRouter>
      <TestIntlProvider>
        <LocalizedToastProvider>
          <MessageItem message={message} channels={[general]} mentionMap={new Map()} />
          <textarea aria-label="Composer" />
        </LocalizedToastProvider>
      </TestIntlProvider>
    </MemoryRouter>,
  );
  return surface(document);
}

/** The message drawn in a second window as ObjectWindowsHost draws one (messageMenuObjectWindow.behavior). */
function renderInObjectWindow() {
  iframe = document.createElement("iframe");
  document.body.append(iframe);
  const own = { doc: iframe.contentDocument!, win: iframe.contentWindow as OwnerWindow };
  assert.ok(own.win !== (window as unknown), "a second window");
  const root = own.doc.createElement("div");
  own.doc.body.append(root);
  detachShortcuts = attachShortcutDocument(own.doc);
  const toastManager = createToastManager();
  const inOwnWindow = (children: ReactNode) => createPortal(
    <OwnerDocumentContext value={own}>
      <PortalContainerProvider container={own.doc.body}>
        <LocalizedToastProvider toastManager={toastManager} objectWindowDocument={own.doc}>{children}</LocalizedToastProvider>
      </PortalContainerProvider>
    </OwnerDocumentContext>,
    root,
  );
  render(
    <MemoryRouter>
      <TestIntlProvider>
        <LocalizedToastProvider>
          {inOwnWindow(<MessageItem message={message} channels={[general]} mentionMap={new Map()} />)}
        </LocalizedToastProvider>
      </TestIntlProvider>
    </MemoryRouter>,
  );
  return surface(own.doc);
}

function surface(doc: Document) {
  const page = within(doc.body);
  const row = page.getByText(TEXT).closest<HTMLElement>("[data-message-item]");
  assert.ok(row !== null, "the message's row");
  return {
    doc,
    page,
    row,
    text: page.getByText(TEXT),
    pickerOpen: () => page.queryByRole("dialog", { name: ADD_REACTION }) !== null,
  };
}

/** What a mouse click is to the page: the press focuses the button, then the click, with a click count (`detail`; 0 is Enter or Space). */
function clickWithMouse(button: HTMLElement) {
  button.focus();
  fireEvent.click(button, { detail: 1 });
}

/**
 * Right-click the message, then click Add reaction in its menu. Resolves with the picker's search field once the
 * picker has loaded and the field has taken the focus, as it does in a browser.
 */
async function openPickerFromMenuWithMouse({ doc, page, text, pickerOpen }: ReturnType<typeof surface>) {
  fireEvent.contextMenu(text, { clientX: 40, clientY: 20 });
  assert.equal(page.queryByRole("menu", { name: MENU }) !== null, true, "the message menu opened");
  clickWithMouse(page.getByRole("menuitem", { name: ADD_REACTION }));
  assert.equal(page.queryByRole("menu", { name: MENU }) === null, true, "the menu is gone");
  assert.equal(pickerOpen(), true, "the picker opened in its place");
  const search = await page.findByPlaceholderText("Search emoji", {}, { timeout: 15000 });
  await waitFor(() => assert.ok(doc.activeElement === search, "the picker's search field took the focus"));
  return search;
}

/**
 * jsdom lays nothing out, and the picker draws only the emoji categories its IntersectionObserver reports in view.
 * Report the picker's first category with emoji in it (the library's `data-name`), and nothing else on the page (a
 * message's own observers stay unobserved, as in domSetup).
 */
function showThePickersFirstCategory() {
  class FirstCategoryInView {
    private readonly report: IntersectionObserverCallback;
    constructor(report: IntersectionObserverCallback) {
      this.report = report;
    }
    observe(target: Element) {
      if (!target.closest(PICKER) || target.getAttribute("data-name") !== "smileys_people") return;
      const entry = { target, intersectionRatio: 1, isIntersecting: true } as IntersectionObserverEntry;
      queueMicrotask(() => act(() => this.report([entry], this as unknown as IntersectionObserver)));
    }
    unobserve() {}
    disconnect() {}
    takeRecords(): IntersectionObserverEntry[] { return []; }
  }
  vi.stubGlobal("IntersectionObserver", FirstCategoryInView);
}

/** An emoji of the open picker (`.epr-emoji`: the library's class, as EmojiPickerPanel styles it). */
function pickerEmoji(doc: Document): Promise<HTMLElement> {
  return waitFor(() => {
    const found = doc.querySelector<HTMLElement>(`${PICKER} button.epr-emoji`);
    assert.ok(found !== null, "the picker's emoji");
    return found;
  });
}

test("Esc on the picker opened with the mouse from a message's menu gives the focus back to the message", async () => {
  const main = renderInMainWindow();
  const search = await openPickerFromMenuWithMouse(main);

  fireEvent.keyDown(search, { key: "Escape" });
  assert.equal(main.pickerOpen(), false, "Esc closed the picker");
  assert.ok(document.activeElement !== document.body, "the focus is not left on <body>");
  assert.ok(document.activeElement === main.row, "it is on the message the picker was opened for");
});

test("in an object window too: the focus goes to the message in that window", async () => {
  const own = renderInObjectWindow();
  assert.equal(own.row instanceof HTMLElement, false, "the row is another realm's node");
  const search = await openPickerFromMenuWithMouse(own);

  fireEvent.keyDown(search, { key: "Escape" });
  assert.equal(own.pickerOpen(), false, "Esc closed the picker");
  assert.ok(own.doc.activeElement === own.row, "the focus is on the message, in the window it is in");
  assert.equal(document.querySelector(PICKER) === null, true, "the picker was never in the main window");
  const mainFocus = document.activeElement;
  assert.ok(mainFocus === document.body || mainFocus === iframe, "and nothing of the main window took the focus");
});

test("in an object window, focus in a text field of that window stays there when Esc closes the picker", async () => {
  const own = renderInObjectWindow();
  await openPickerFromMenuWithMouse(own);
  // That window's own field (another realm's textarea), as its composer is.
  const composer = own.doc.createElement("textarea");
  own.doc.body.append(composer);
  composer.focus();

  fireEvent.keyDown(composer, { key: "Escape" });
  assert.equal(own.pickerOpen(), false, "Esc closed the picker");
  assert.ok(own.doc.activeElement === composer, "the field kept the focus");
  composer.remove();
});

// The toolbar's More button, reached with the keyboard, opens the menu under itself; Add reaction there opens the
// picker; Esc hands the focus back to the button. The button takes focus as it is: it must not be given
// `tabindex="-1"` (what the row needs), which would take it out of the Tab order.
test("Esc on the picker opened by key from the toolbar's More menu gives the focus back to More, still in the Tab order", async () => {
  const main = renderInMainWindow();
  // The row's toolbar mounts once the pointer or the focus is on the row. jsdom has no Tab, so the test puts the
  // focus on the button itself.
  fireEvent.pointerEnter(main.row);
  const more = await main.page.findByRole("button", { name: "More actions" });
  assert.equal(more.hasAttribute("tabindex"), false, "the button has no tabindex of its own");
  assert.equal(more.tabIndex, 0, "it is in the Tab order");
  // Enter on the focused button: a click no pointer made (`detail` 0).
  more.focus();
  fireEvent.click(more, { detail: 0 });
  const addReaction = main.page.getByRole("menuitem", { name: ADD_REACTION });
  addReaction.focus();
  fireEvent.click(addReaction, { detail: 0 });
  const search = await main.page.findByPlaceholderText("Search emoji", {}, { timeout: 15000 });
  await waitFor(() => assert.ok(document.activeElement === search, "the picker's search field took the focus"));

  fireEvent.keyDown(search, { key: "Escape" });
  assert.equal(main.pickerOpen(), false, "Esc closed the picker");
  assert.ok(document.activeElement === more, "the focus is back on the More button");
  assert.equal(more.isConnected, true, "which is still on the page");
  assert.equal(more.hasAttribute("tabindex"), false, "and was given no tabindex");
  assert.equal(more.tabIndex, 0, "so Tab still reaches it");
});

test("Esc on the picker opened with the mouse from the reaction bar gives the focus back to the message too", async () => {
  // The bar tells the other messages' bars it opened with a CustomEvent on the window; Node's own global CustomEvent
  // is not one jsdom's window takes.
  vi.stubGlobal("CustomEvent", window.CustomEvent);
  const main = renderInMainWindow();
  // The pointer comes onto the row (its toolbar mounts), then rests on the toolbar's reaction button: the bar opens.
  fireEvent.pointerEnter(main.row);
  const reaction = await waitFor(() => {
    const found = main.row.querySelector<HTMLElement>("[data-message-affordance='reaction']");
    assert.ok(found !== null, "the toolbar's reaction button");
    return found;
  });
  fireEvent.pointerEnter(reaction);
  const bar = await main.page.findByRole("toolbar", { name: ADD_REACTION });
  clickWithMouse(within(bar).getByRole("button", { name: ADD_REACTION }));
  assert.equal(main.page.queryByRole("toolbar", { name: ADD_REACTION }) === null, true, "the bar is gone");
  const search = await main.page.findByPlaceholderText("Search emoji", {}, { timeout: 15000 });
  await waitFor(() => assert.ok(document.activeElement === search, "the picker's search field took the focus"));

  fireEvent.keyDown(search, { key: "Escape" });
  assert.equal(main.pickerOpen(), false, "Esc closed the picker");
  assert.ok(document.activeElement === main.row, "the focus is on the message the picker was opened for");
});

/** Every focus the row is given from now on: the options of each `focus()` call. */
function watchRowFocus(row: HTMLElement): (FocusOptions | undefined)[] {
  const calls: (FocusOptions | undefined)[] = [];
  const focusRow = row.focus.bind(row);
  row.focus = (options?: FocusOptions) => {
    calls.push(options);
    focusRow(options);
  };
  return calls;
}

test("an emoji chosen from the keyboard gives the focus back to the message, without scrolling to it", async () => {
  showThePickersFirstCategory();
  const main = renderInMainWindow();
  await openPickerFromMenuWithMouse(main);
  const emoji = await pickerEmoji(main.doc);
  const rowFocus = watchRowFocus(main.row);

  // A click no pointer made (`detail` 0): what Enter on a focused emoji is to the page, and what the picker does
  // itself for Enter in its search field (it calls `click()` on the first emoji in view; jsdom lays nothing out, so
  // it finds none in view here, and the test makes that same call).
  act(() => emoji.click());
  assert.equal(main.pickerOpen(), false, "choosing closed the picker");
  assert.ok(document.activeElement === main.row, "the focus is on the message the reaction is for");
  assert.deepEqual(rowFocus, [{ preventScroll: true }], "focused in place: the conversation does not scroll");
});

test("an emoji chosen with the mouse moves no focus: the row gets none", async () => {
  showThePickersFirstCategory();
  const main = renderInMainWindow();
  await openPickerFromMenuWithMouse(main);
  const rowFocus = watchRowFocus(main.row);

  clickWithMouse(await pickerEmoji(main.doc));
  assert.equal(main.pickerOpen(), false, "choosing closed the picker");
  assert.deepEqual(rowFocus, [], "the row was given no focus: a pointer puts no visible focus on a message");
  // The press focused the emoji, which went with the picker: the focus is on the page, as after any pointer action.
  assert.ok(document.activeElement === document.body, "the focus is where the closed picker left it");
});

test("a press outside the picker closes it and hands the focus to nothing", async () => {
  const main = renderInMainWindow();
  const search = await openPickerFromMenuWithMouse(main);
  let rowFocused = 0;
  main.row.addEventListener("focus", () => { rowFocused += 1; });

  const backdrop = main.doc.querySelector<HTMLElement>("[data-slot='dismiss-backdrop']");
  assert.ok(backdrop !== null, "the picker's backdrop, over the page");
  // The press lands on the backdrop, which takes no focus: the browser takes it from the search field.
  search.blur();
  fireEvent.click(backdrop, { detail: 1 });
  assert.equal(main.pickerOpen(), false, "the press closed the picker");
  assert.equal(rowFocused, 0, "and moved no focus: a press is the person moving on");
});

// The picker's field holds the focus as a rule. When a text field outside it does instead (the composer took it
// while the picker was up), the focus is somewhere the person types, and closing the picker leaves it there.
test("focus that is in the composer, not in the picker, stays there when Esc closes the picker", async () => {
  const main = renderInMainWindow();
  await openPickerFromMenuWithMouse(main);
  const composer = main.page.getByLabelText<HTMLTextAreaElement>("Composer");
  composer.focus();

  fireEvent.keyDown(composer, { key: "Escape" });
  assert.equal(main.pickerOpen(), false, "Esc closed the picker");
  assert.ok(document.activeElement === composer, "the composer kept the focus");
});

test("and when an emoji is chosen with no pointer", async () => {
  showThePickersFirstCategory();
  const main = renderInMainWindow();
  await openPickerFromMenuWithMouse(main);
  const composer = main.page.getByLabelText<HTMLTextAreaElement>("Composer");
  composer.focus();

  // A click no pointer made (detail 0), as an assistive tool's activation is.
  fireEvent.click(await pickerEmoji(main.doc), { detail: 0 });
  assert.equal(main.pickerOpen(), false, "choosing closed the picker");
  assert.ok(document.activeElement === composer, "the composer kept the focus");
});
