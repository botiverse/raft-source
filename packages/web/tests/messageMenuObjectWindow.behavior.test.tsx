// A message in an object window (a Chat or Thread window, features/objectWindows): the main window's code draws it
// into another window's document, so the nodes its handlers get as event targets are another realm's, and
// `target instanceof Node` / `Element` / `HTMLElement` is false for every one of them. The row's handlers asked
// exactly that before they acted, so in a Chat window a right-click opened no menu, press and hold opened none, and
// select mode's click selected nothing. They ask the cross-window helpers now (utils/ownerDocument.ts). The menu's
// Copy items wrote to the main window's clipboard, which a browser refuses while another window has the focus, and
// the hold was timed by the main window, whose timers are slowed while it is hidden: both are that window's own now.
// In the main window too, the menu keeps its own keys: Esc closes the menu only, not the panel it was opened in
// (#triage:#727).
import "./helpers/domSetup";
import assert from "node:assert/strict";
import { afterEach, beforeEach, test, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { createPortal } from "react-dom";
import { MemoryRouter } from "react-router-dom";
import { PortalContainerProvider, createToastManager } from "@botiverse/raft-ui";

import LocalizedToastProvider from "../src/components/LocalizedToastProvider";
import MessageItem from "../src/components/message/MessageItem";
import { attachShortcutDocument, pushShortcutLayer } from "../src/features/shortcuts/dispatcher";
import { useChannelStore } from "../src/store/channelStore";
import type { Channel } from "../src/store/channelStore";
import type { Message } from "../src/store/messageStore";
import { useSelectionStore } from "../src/store/selectionStore";
import { useServerStore } from "../src/store/serverStore";
import { OwnerDocumentContext } from "../src/utils/ownerDocument";
import type { OwnerWindow } from "../src/utils/ownerDocument";
import { TestIntlProvider } from "./helpers/intl";

const MENU = "Message context menu";
const general = { id: "ch-general", name: "general", description: null, type: "channel", createdAt: "2026-11-20T00:00:00.000Z" } as unknown as Channel;
const message = {
  id: "msg-1",
  channelId: "ch-general",
  senderType: "user",
  senderId: "user-1",
  senderName: "Ann",
  content: "hello from the chat window, see https://example.com/page",
  createdAt: "2026-11-20T09:00:00.000Z",
  updatedAt: "2026-11-20T09:00:00.000Z",
  reactions: [],
  attachments: [],
  mentions: [],
} as unknown as Message;

let iframe: HTMLIFrameElement | null = null;
let detachShortcuts: (() => void) | null = null;
let closePanelLayer: (() => void) | null = null;

beforeEach(() => {
  useServerStore.setState({ current: { id: "srv-1", slug: "raft", name: "Raft" } as never, serverEpoch: 1 });
  useChannelStore.setState({ channels: [general], dmChannels: [] });
});

afterEach(() => {
  closePanelLayer?.();
  closePanelLayer = null;
  cleanup();
  Reflect.deleteProperty(navigator, "clipboard");
  useSelectionStore.getState().exit();
  detachShortcuts?.();
  detachShortcuts = null;
  iframe?.remove();
  iframe = null;
});

/**
 * The message drawn in a second window as ObjectWindowsHost draws one: a portal from the main window's tree into
 * that window's document, its body the overlays' container, toasts of its own (a provider on its own manager; the
 * main window's is the app-wide one), its keys offered to the shortcut registry.
 */
function renderInObjectWindow() {
  iframe = document.createElement("iframe");
  document.body.append(iframe);
  const own = { doc: iframe.contentDocument!, win: iframe.contentWindow as OwnerWindow };
  assert.ok(own.win !== (window as unknown), "a second window");
  const root = own.doc.createElement("div");
  own.doc.body.append(root);
  detachShortcuts = attachShortcutDocument(own.doc);
  const toastManager = createToastManager();
  render(
    <MemoryRouter>
      <TestIntlProvider>
        <LocalizedToastProvider>
          {createPortal(
            <OwnerDocumentContext value={own}>
              <PortalContainerProvider container={own.doc.body}>
                <LocalizedToastProvider toastManager={toastManager} objectWindowDocument={own.doc}>
                  <MessageItem message={message} channels={[general]} mentionMap={new Map()} />
                </LocalizedToastProvider>
              </PortalContainerProvider>
            </OwnerDocumentContext>,
            root,
          )}
        </LocalizedToastProvider>
      </TestIntlProvider>
    </MemoryRouter>,
  );
  const page = within(own.doc.body);
  const text = page.getByText(/hello from the chat window/);
  assert.equal(text instanceof Element, false, "the row's nodes are another realm's: instanceof says no");
  return { own, page, text, menuOpen: () => page.queryByRole("menu", { name: MENU }) !== null };
}

// shortcut-test: message-menu:navigate
test("a right-click on a message in an object window opens its menu there, and the menu's keys work", () => {
  const { own, page, text, menuOpen } = renderInObjectWindow();
  assert.equal(menuOpen(), false);

  // fireEvent answers false when the handler called preventDefault: the app took the right-click.
  assert.equal(fireEvent.contextMenu(text, { clientX: 40, clientY: 20 }), false, "the browser's own menu is held back");
  assert.equal(menuOpen(), true, "the message menu opened");
  assert.equal(page.getAllByRole("menuitem").length > 0, true, "with its items, in the window the message is in");
  assert.equal(within(document.body).queryByRole("menu", { name: MENU }) === null, true, "not in the main window");

  // The arrows walk the items from the one focused in that window (not from the main window's focus).
  fireEvent.keyDown(own.doc.body, { key: "ArrowDown" });
  const first = own.doc.activeElement;
  assert.equal(first?.getAttribute("role"), "menuitem", "the first arrow focuses an item");
  fireEvent.keyDown(first!, { key: "ArrowDown" });
  const second = own.doc.activeElement;
  assert.equal(second?.getAttribute("role"), "menuitem");
  assert.equal(second !== first, true, "the next arrow moves on to the next item");
  fireEvent.keyDown(second!, { key: "End" });
  const last = own.doc.activeElement;
  assert.equal(last?.getAttribute("role"), "menuitem", "End focuses the last item");
  assert.equal(last !== first && last !== second, true, "End moves past the items the arrows reached");
  fireEvent.keyDown(last!, { key: "Home" });
  assert.ok(own.doc.activeElement === first, "Home goes back to the first item");

  fireEvent.keyDown(second!, { key: "Escape" });
  assert.equal(menuOpen(), false, "Esc in that window closes it");
});

/** A clipboard for `view` whose writeText is `writeText` (jsdom has none). */
function stubClipboard(view: Window, writeText: (text: string) => Promise<void>) {
  Object.defineProperty(view.navigator, "clipboard", { configurable: true, value: { writeText } });
}

test("Copy link in a message's menu there writes to that window's clipboard, and closes the menu", async () => {
  const { own, page, text, menuOpen } = renderInObjectWindow();
  const ownWrite = vi.fn(async (_text: string) => {});
  const mainWrite = vi.fn(async (_text: string) => {});
  stubClipboard(own.win, ownWrite);
  stubClipboard(window, mainWrite);

  fireEvent.contextMenu(text);
  fireEvent.click(page.getByRole("menuitem", { name: "Copy link" }));
  assert.equal(ownWrite.mock.calls.length, 1, "written in the window the click was in, within the click");
  assert.match(ownWrite.mock.calls[0]![0], /\/s\/raft\/.*msg-1/, "the message's link");
  assert.equal(mainWrite.mock.calls.length, 0, "not the main window's: it has no focus, so a browser refuses it");
  await waitFor(() => assert.equal(menuOpen(), false));
});

test("a copy the window refuses still closes the menu, and says so in that window", async () => {
  const { own, page, text, menuOpen } = renderInObjectWindow();
  stubClipboard(own.win, () => Promise.reject(new Error("NotAllowedError")));

  fireEvent.contextMenu(text);
  fireEvent.click(page.getByRole("menuitem", { name: "Copy Markdown" }));
  await waitFor(() => assert.equal(menuOpen(), false));
  // The window's own toasts (its provider's manager), not the app-wide ones the main window shows.
  // (The toast's title and its announcement both carry the text.)
  await waitFor(() => assert.equal(page.queryAllByText("Couldn't copy. Try again.").length > 0, true, "said where the copy was refused"));
  assert.equal(within(document.body).queryAllByText("Couldn't copy. Try again.").length, 0, "not in the main window");
});

test("a right-click on an external link in a message there keeps the browser's link menu", () => {
  const { page, menuOpen } = renderInObjectWindow();
  const link = page.getByRole("link", { name: /example\.com/ });
  assert.equal(link.getAttribute("target"), "_blank");

  assert.equal(fireEvent.contextMenu(link), true, "left to the browser");
  assert.equal(menuOpen(), false, "no message menu over the link's own");
});

test("press and hold on a message in an object window opens its menu", async () => {
  const { own, text, menuOpen } = renderInObjectWindow();
  const ownTimer = vi.spyOn(own.win, "setTimeout");

  fireEvent.touchStart(text, { touches: [{ clientX: 40, clientY: 20 }] });
  assert.equal(menuOpen(), false, "not before the hold");
  // The row's own hold is 500 ms, on that window's timer: the main window's is slowed while it is hidden.
  assert.equal(ownTimer.mock.calls.some((call) => call[1] === 500), true, "timed by the window the finger is in");
  await waitFor(() => assert.equal(menuOpen(), true), { timeout: 5000 });
  fireEvent.touchEnd(text);
  assert.equal(menuOpen(), true, "lifting the finger leaves it open");
});

test("in select mode a click on a message in an object window selects it", () => {
  useSelectionStore.getState().enter("ch-general");
  const { text } = renderInObjectWindow();
  assert.equal(useSelectionStore.getState().selectedIds.has("msg-1"), false);

  fireEvent.click(text);
  assert.equal(useSelectionStore.getState().selectedIds.has("msg-1"), true, "the row took the click");
  fireEvent.click(text);
  assert.equal(useSelectionStore.getState().selectedIds.has("msg-1"), false, "and takes it back");
});

test("in select mode a double or triple click selects no text", () => {
  useSelectionStore.getState().enter("ch-general");
  const { text } = renderInObjectWindow();
  // fireEvent returns false when the handler called preventDefault.
  assert.equal(fireEvent.mouseDown(text, { detail: 1 }), true, "a single press keeps the browser's default");
  assert.equal(fireEvent.mouseDown(text, { detail: 2 }), false, "a double click selects no word");
  assert.equal(fireEvent.mouseDown(text, { detail: 3 }), false, "a triple click selects no paragraph");
  assert.equal(fireEvent.mouseDown(text, { detail: 1, shiftKey: true }), false, "Shift extends no text selection");
});

/** The message in the main window, in a panel (a thread or task panel: sidePanelEscape.ts's layer) open before its menu. */
function renderMessageInPanel() {
  // The panel the message is shown in (a thread or task panel: sidePanelEscape.ts's layer), open before the menu.
  let panelEscapes = 0;
  closePanelLayer = pushShortcutLayer("panel", { onEscape: () => () => { panelEscapes += 1; } });
  render(
    <MemoryRouter>
      <TestIntlProvider>
        <LocalizedToastProvider>
          <MessageItem message={message} channels={[general]} mentionMap={new Map()} />
        </LocalizedToastProvider>
      </TestIntlProvider>
    </MemoryRouter>,
  );
  return {
    text: screen.getByText(/hello from the chat window/),
    menuOpen: () => screen.queryByRole("menu", { name: MENU }) !== null,
    panelEscapes: () => panelEscapes,
  };
}

// shortcut-test: message-menu:navigate
test("in a message's menu the arrows, End and Home move through its items; Esc closes the menu, not the panel", () => {
  const { text, menuOpen, panelEscapes } = renderMessageInPanel();
  fireEvent.contextMenu(text, { clientX: 40, clientY: 20 });
  assert.equal(menuOpen(), true, "the message menu opened");

  // Opened with the pointer, the focus is not on an item yet: the first arrow focuses one, wherever the focus is.
  act(() => { (document.activeElement as HTMLElement | null)?.blur(); });
  fireEvent.keyDown(document.body, { key: "ArrowDown" });
  const first = document.activeElement;
  assert.equal(first?.getAttribute("role"), "menuitem", "the first arrow focuses an item");
  fireEvent.keyDown(first!, { key: "ArrowDown" });
  const second = document.activeElement;
  assert.equal(second?.getAttribute("role"), "menuitem");
  assert.ok(second !== first, "the next arrow moves on to the next item");
  fireEvent.keyDown(second!, { key: "ArrowUp" });
  assert.ok(document.activeElement === first, "ArrowUp goes back");
  fireEvent.keyDown(first!, { key: "End" });
  const last = document.activeElement;
  assert.equal(last?.getAttribute("role"), "menuitem", "End focuses the last item");
  assert.ok(last !== first && last !== second, "End moves past the items the arrows reached");
  fireEvent.keyDown(last!, { key: "Home" });
  assert.ok(document.activeElement === first, "Home goes back to the first item");

  fireEvent.keyDown(document.activeElement!, { key: "Escape" });
  assert.equal(menuOpen(), false, "Esc closes the menu");
  assert.equal(panelEscapes(), 0, "and only the menu: the panel under it stays");

  fireEvent.keyDown(document.activeElement ?? document.body, { key: "Escape" });
  assert.equal(panelEscapes(), 1, "the next Esc is the panel's");
});
