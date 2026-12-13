// DOM nodes never go to node:assert as values (tests/assertionNullCompareGuard.test.ts).
// Activity's "To answer" rows (#triage:#654, features/thread/ToAnswerList.tsx): who asks, where, the first
// question, its kind, asked of you or of anyone, further questions; a row that ended says who answered;
// an empty list says why.
// A press opens the card in Activity's detail slot, as an ordinary Activity row opens its conversation
// (#triage:#759): beside the list a single click after 220ms, a double click goes to the card's page,
// on a phone at once; the row looks open while its slot is shown.
// A row's menu (ToAnswerRowMenu.tsx): a right-click or a long press opens it, as the other Activity rows
// open theirs: Open, Copy link (the card's message permalink) and, on a question card, Close card. Closing
// waits for the card's Undo ("Closed · Undo" in the row, QUESTION_SUBMIT_UNDO_MS) before one
// POST /actions/:id/close; Undo sends nothing; while it is out the row says "Closed"; once answered the row
// ends Closed as the list's other rows end. Nothing is sent for a card that ended or left the list meanwhile.
import assert from "node:assert/strict";
import "./helpers/domSetup";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { MemoryRouter, useLocation } from "react-router-dom";
import { ACTION_CARD_ALREADY_EXECUTED_ERROR_CODE, ACTION_CARD_ALREADY_EXECUTED_STATUS } from "@botiverse/raft-shared";
import type { ToAnswerItem } from "@botiverse/raft-shared";

import api from "../src/api/client";
import { QUESTION_SUBMIT_UNDO_MS } from "../src/components/actions/questionSubmitUndo";
import { ToAnswerList } from "../src/features/thread/ToAnswerList";
import { useAgentStore } from "../src/store/agentStore";
import type { Agent } from "../src/store/agentStore";
import { useChannelStore } from "../src/store/channelStore";
import { useSearchContentStore } from "../src/store/searchContentStore";
import { useServerStore } from "../src/store/serverStore";
import { useThreadStore } from "../src/store/threadStore";
import type { Server } from "../src/store/serverStore";
import { endToAnswerRow, resetToAnswerStore, useToAnswerStore } from "../src/store/toAnswerStore";
import type { ToAnswerEnded } from "../src/store/toAnswerStore";
import { TestIntlProvider } from "./helpers/intl";

const SERVER_ID = "server-1";
const now = Date.now();
const item = (messageId: string, overrides: Partial<ToAnswerItem> = {}): ToAnswerItem => ({
  messageId,
  kind: "question",
  addressee: "you",
  conversation: { id: "chan-1", type: "channel", name: "proj-mobile" },
  requester: { type: "agent", id: "agent-1", name: "Lagoon" },
  text: "Where should an iOS push land when tapped?",
  moreQuestions: 0,
  createdAt: new Date(now - 3 * 60_000).toISOString(),
  expiresAt: null,
  ...overrides,
});

let location = "";
function LocationProbe() {
  const current = useLocation();
  location = `${current.pathname}${current.search}`;
  return null;
}

/** The list as ThreadsInbox gives it: its rows and their ends from the store. */
function ConnectedList() {
  const items = useToAnswerStore((s) => s.items);
  const ended = useToAnswerStore((s) => s.ended);
  return <ToAnswerList items={items} ended={ended} status="loaded" phone={false} onRetry={() => {}} />;
}

function renderList(items: ToAnswerItem[], ended: Record<string, ToAnswerEnded> = {}) {
  useToAnswerStore.setState({ serverId: SERVER_ID, items, count: items.length, status: "loaded", ended });
  return render(
    <MemoryRouter initialEntries={["/s/acme/activity"]}>
      <LocationProbe />
      <TestIntlProvider>
        <ConnectedList />
      </TestIntlProvider>
    </MemoryRouter>,
  );
}

/** The card POSTs made (other requests, such as feature flags, are left out); each answered by `answer`. */
function recordPosts(answer: () => Promise<unknown> = async () => ({ data: { messageId: "m1", metadata: null } })): string[] {
  const posted: string[] = [];
  vi.spyOn(api, "post").mockImplementation(async (url: string) => {
    if (!url.startsWith("/actions/")) return { data: null };
    posted.push(url);
    return answer();
  });
  return posted;
}

async function openMenuByRightClick(row: HTMLElement): Promise<HTMLElement> {
  fireEvent.contextMenu(row, { clientX: 40, clientY: 40 });
  return waitFor(() => screen.getByTestId("to-answer-context-menu"));
}

/** Opens the row's menu and chooses Close card, the wait's timers faked from then on. */
async function startClose(messageId: string) {
  const menu = await openMenuByRightClick(rowOf(messageId));
  vi.useFakeTimers();
  fireEvent.click(within(menu).getByTestId("to-answer-ctx-close-card"));
}

const menuLabels = (menu: HTMLElement) => within(menu).getAllByRole("menuitem").map((el) => el.textContent?.trim() ?? "");
const rowOf = (messageId: string) => document.querySelector<HTMLElement>(`[data-testid="to-answer-row"][data-message-id="${messageId}"]`)!;

beforeEach(() => {
  useServerStore.setState({ current: { id: SERVER_ID, slug: "acme", name: "Acme", plan: "pro", role: "member", ownerId: "u-0" } as Server });
  useChannelStore.setState({ channels: [{ id: "chan-1", name: "proj-mobile", type: "channel", joined: true, archivedAt: null }], dmChannels: [] } as never);
});

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  resetToAnswerStore();
  useSearchContentStore.setState({ slot: null });
  useChannelStore.setState({ channels: [], dmChannels: [] } as never);
  useServerStore.setState(useServerStore.getInitialState(), true);
});

test("rows: requester, where, first question, kind and addressee badges, further questions; an ended row says who answered", () => {
  renderList([
    item("m1"),
    item("m2", {
      kind: "confirm",
      addressee: "anyone",
      requester: { type: "agent", id: "agent-2", name: "Reef" },
      text: "OK to submit 1.4.2 for review?",
      conversation: { id: "thread-1", type: "thread", name: "thread-abc", parent: { id: "chan-2", type: "channel", name: "wg-mobile-sync" }, parentMessageId: "p1" },
    }),
    item("m3", { addressee: "anyone", moreQuestions: 2, conversation: { id: "dm-1", type: "dm", name: "dm-x" } }),
  ], { m2: { state: "executed", byName: "AndyLok" } });
  const rows = screen.getAllByTestId("to-answer-row");
  assert.equal(rows.length, 3);
  const [first, second, third] = rows;
  assert.match(first!.textContent ?? "", /Lagoon/);
  assert.match(within(first!).getByTestId("to-answer-where").textContent ?? "", /proj-mobile/);
  assert.equal(within(first!).getByTestId("to-answer-body").textContent, "Where should an iOS push land when tapped?");
  assert.match(first!.textContent ?? "", /Question/);
  assert.equal(within(first!).queryByTestId("to-answer-you") !== null, true);

  assert.equal(second!.getAttribute("data-ended"), "executed");
  assert.match(within(second!).getByTestId("to-answer-body").textContent ?? "", /Answered by AndyLok/);
  assert.match(within(second!).getByTestId("to-answer-where").textContent ?? "", /#wg-mobile-sync · Thread/);
  assert.match(second!.textContent ?? "", /Confirm/);
  assert.equal(within(second!).queryByTestId("to-answer-anyone") !== null, true);

  assert.match(within(third!).getByTestId("to-answer-where").textContent ?? "", /Direct message/);
  assert.match(third!.textContent ?? "", /\+2 more/);
});

test("a card in an agent's Lounge names the Lounge after its agent, never its slug (#triage:#789)", () => {
  // Neither Lounge is in the stores: the server's names are their reserved slugs.
  useAgentStore.setState({ agents: [{ id: "ab12cd34-0000-4000-8000-000000000001", name: "kirby", displayName: "Kirby", status: "active", createdAt: "2026-11-01T00:00:00.000Z" } as Agent] });
  try {
    renderList([
      item("m1", { conversation: { id: "lounge-1", type: "channel", name: "_lounge-kirby-ab12" } }),
      item("m2", { conversation: { id: "thread-1", type: "thread", name: "thread-abc", parent: { id: "lounge-2", type: "channel", name: "_lounge-gone-ff00" }, parentMessageId: "p1" } }),
    ]);
    const [lounge, thread] = screen.getAllByTestId("to-answer-row").map((row) => within(row).getByTestId("to-answer-where").textContent ?? "");
    assert.equal(lounge, "Kirby's Lounge");
    assert.match(thread!, /^Lounge · Thread/, "an agent this client doesn't have: the bare Lounge");
    assert.doesNotMatch(`${lounge} ${thread}`, /_lounge|#/);
  } finally {
    useAgentStore.setState({ agents: [] });
  }
});

test("an empty list says nothing waits and why", () => {
  renderList([]);
  assert.match(screen.getByTestId("to-answer-empty").textContent ?? "", /No cards are waiting on you/);
});

test("a right-click opens the row's menu: Open, Copy link and, on a question card, Close card; Open opens the card in the detail slot", async () => {
  renderList([item("m1")]);
  const menu = await openMenuByRightClick(rowOf("m1"));
  assert.deepEqual(menuLabels(menu), ["Open", "Copy link", "Close card"]);
  fireEvent.click(within(menu).getByTestId("to-answer-ctx-open"));
  await waitFor(() => assert.ok(screen.queryByTestId("to-answer-context-menu") === null, "the menu closed"));
  await waitFor(() => assert.deepEqual(useSearchContentStore.getState().slot, { kind: "channel", id: "chan-1", messageId: "m1" }));
  assert.equal(location, "/s/acme/activity");
});

const openTrigger = (messageId: string) => within(rowOf(messageId)).getByTestId("to-answer-open");

test("a click opens the card in Activity's detail slot as an ordinary row does, and stays in Activity; the row looks open", async () => {
  renderList([item("m1"), item("m3", { conversation: { id: "dm-1", type: "dm", name: "dm-x" } })]);
  vi.useFakeTimers();
  fireEvent.click(openTrigger("m1"), { detail: 1 });
  // Not before the double-click window ends, as an ordinary row.
  assert.equal(useSearchContentStore.getState().slot, null);
  await act(async () => { vi.advanceTimersByTime(220); });
  vi.useRealTimers();
  await waitFor(() => assert.deepEqual(useSearchContentStore.getState().slot, { kind: "channel", id: "chan-1", messageId: "m1" }));
  assert.equal(location, "/s/acme/activity");
  await waitFor(() => assert.equal(openTrigger("m1").getAttribute("aria-current"), "true"));
  assert.equal(openTrigger("m3").getAttribute("aria-current"), null);

  // A DM's card opens as a DM; the open look moves with it.
  vi.useFakeTimers();
  fireEvent.click(openTrigger("m3"), { detail: 1 });
  await act(async () => { vi.advanceTimersByTime(220); });
  vi.useRealTimers();
  await waitFor(() => assert.deepEqual(useSearchContentStore.getState().slot, { kind: "dm", id: "dm-1", messageId: "m3" }));
  await waitFor(() => assert.equal(openTrigger("m3").getAttribute("aria-current"), "true"));
  assert.equal(openTrigger("m1").getAttribute("aria-current"), null);
  // Another conversation shown in the slot: no row looks open.
  act(() => { useSearchContentStore.setState({ slot: { kind: "channel", id: "chan-9" } }); });
  assert.equal(openTrigger("m3").getAttribute("aria-current"), null);
});

test("a thread's card opens the thread itself in the slot, at the card", async () => {
  const openThread = vi.spyOn(useThreadStore.getState(), "openThread").mockResolvedValue(undefined);
  useThreadStore.setState({ openThread });
  renderList([item("m2", { conversation: { id: "thread-1", type: "thread", name: "thread-abc", parent: { id: "chan-2", type: "channel", name: "wg" }, parentMessageId: "p1" } })]);
  vi.useFakeTimers();
  fireEvent.click(openTrigger("m2"), { detail: 1 });
  await act(async () => { vi.advanceTimersByTime(220); });
  vi.useRealTimers();
  await waitFor(() => assert.deepEqual(useSearchContentStore.getState().slot, { kind: "thread", id: "thread-1", messageId: "m2" }));
  assert.deepEqual(openThread.mock.calls[0]![0], { parentChannelId: "chan-2", parentMessageId: "p1", focusedMessageId: "m2", initialThreadChannelId: "thread-1" });
  assert.equal(location, "/s/acme/activity");
});

test("a task conversation's card opens its task in the slot (looked up first)", async () => {
  vi.spyOn(api, "get").mockImplementation(async (url: string) => ({
    data: url === "/channels/task-conv-1" ? { type: "task", parentChannelId: "chan-1", taskId: "task-1" } : null,
  }));
  renderList([item("m4", { conversation: { id: "task-conv-1", type: "task", name: "task-1", parent: { id: "chan-1", type: "channel", name: "proj-mobile" } } })]);
  const menu = await openMenuByRightClick(rowOf("m4"));
  fireEvent.click(within(menu).getByTestId("to-answer-ctx-open"));
  await waitFor(() => assert.deepEqual(useSearchContentStore.getState().slot, { kind: "task", id: "task-1" }));
  assert.equal(location, "/s/acme/activity");
  await waitFor(() => assert.equal(openTrigger("m4").getAttribute("aria-current"), "true"));
});

test("a double click goes to the card in its conversation, and the single click opens nothing", async () => {
  renderList([item("m1")]);
  vi.useFakeTimers();
  fireEvent.click(openTrigger("m1"), { detail: 1 });
  fireEvent.click(openTrigger("m1"), { detail: 2 });
  await act(async () => { vi.advanceTimersByTime(500); });
  vi.useRealTimers();
  await waitFor(() => assert.match(location, /\/channel\/chan-1\?msg=m1/));
  assert.equal(useSearchContentStore.getState().slot, null);
});

test("a double click on a task's card opens its task in the slot and stays in Activity, as an ordinary task row", async () => {
  vi.spyOn(api, "get").mockImplementation(async (url: string) => ({
    data: url === "/channels/task-conv-1" ? { type: "task", parentChannelId: "chan-1", taskId: "task-1" } : null,
  }));
  renderList([item("m4", { conversation: { id: "task-conv-1", type: "task", name: "task-1" } })]);
  fireEvent.click(openTrigger("m4"), { detail: 1 });
  fireEvent.click(openTrigger("m4"), { detail: 2 });
  await waitFor(() => assert.deepEqual(useSearchContentStore.getState().slot, { kind: "task", id: "task-1" }));
  assert.equal(location, "/s/acme/activity");
});

test("a task's card still being looked up opens nothing once another card was opened", async () => {
  let answer!: () => void;
  vi.spyOn(api, "get").mockImplementation((url: string) => new Promise((resolve) => {
    answer = () => resolve({ data: url === "/channels/task-conv-1" ? { type: "task", parentChannelId: "chan-1", taskId: "task-1" } : null });
  }));
  renderList([item("m4", { conversation: { id: "task-conv-1", type: "task", name: "task-1" } }), item("m1")]);
  fireEvent.click(within(await openMenuByRightClick(rowOf("m4"))).getByTestId("to-answer-ctx-open"));
  await waitFor(() => assert.ok(screen.queryByTestId("to-answer-context-menu") === null));
  fireEvent.click(within(await openMenuByRightClick(rowOf("m1"))).getByTestId("to-answer-ctx-open"));
  await waitFor(() => assert.deepEqual(useSearchContentStore.getState().slot, { kind: "channel", id: "chan-1", messageId: "m1" }));
  await act(async () => { answer(); await Promise.resolve(); });
  assert.deepEqual(useSearchContentStore.getState().slot, { kind: "channel", id: "chan-1", messageId: "m1" });
});

test("on a phone a tap opens the card in the slot at once, as an ordinary row", async () => {
  const previous = window.matchMedia;
  window.matchMedia = ((query: string) => ({ matches: false, media: query, addEventListener() {}, removeEventListener() {} })) as never;
  try {
    renderList([item("m1")]);
    fireEvent.click(openTrigger("m1"), { detail: 1 });
    await waitFor(() => assert.deepEqual(useSearchContentStore.getState().slot, { kind: "channel", id: "chan-1", messageId: "m1" }));
    assert.equal(location, "/s/acme/activity");
  } finally {
    window.matchMedia = previous;
  }
});

test("Close card is not offered on a request card (it can't be closed)", async () => {
  renderList([item("r1", { kind: "request", text: null, request: { title: { key: "request.title", text: { en: "Connect GitHub" } } } })]);
  const menu = await openMenuByRightClick(rowOf("r1"));
  assert.deepEqual(menuLabels(menu), ["Open", "Copy link"]);
});

test("Copy link copies the card's message permalink: a thread reply's in its parent channel with the thread open", async () => {
  const writeText = vi.fn(async (_text: string) => {});
  vi.stubGlobal("navigator", { ...navigator, clipboard: { writeText } });
  renderList([item("m2", { conversation: { id: "thread-1", type: "thread", name: "thread-abc", parent: { id: "chan-2", type: "channel", name: "wg" }, parentMessageId: "p1" } })]);
  const menu = await openMenuByRightClick(rowOf("m2"));
  fireEvent.click(within(menu).getByTestId("to-answer-ctx-copy-link"));
  await waitFor(() => assert.equal(writeText.mock.calls.length, 1));
  const url = writeText.mock.calls[0]![0];
  assert.ok(url.endsWith("/s/acme/channel/chan-2?msg=m2&thread=chan-2%3Ap1"), url);
});

test("Close card: the row says \"Closed · Undo\" and sends nothing until the wait ends; then one close, \"Closed\" while it is out, and the row ends Closed", async () => {
  let answer!: () => void;
  const posted = recordPosts(() => new Promise((resolve) => { answer = () => resolve({ data: { messageId: "m1", metadata: null } }); }));
  renderList([item("m1")]);
  await startClose("m1");
  const waiting = rowOf("m1").querySelector<HTMLElement>("[data-question-submit-waiting]");
  assert.ok(waiting !== null, "the row shows Closed · Undo");
  assert.match(waiting!.textContent ?? "", /Closed\s*Undo/);
  // Still listed, not ended.
  assert.equal(rowOf("m1").getAttribute("data-ended"), null);
  await act(async () => { vi.advanceTimersByTime(QUESTION_SUBMIT_UNDO_MS - 1); });
  assert.deepEqual(posted, []);
  await act(async () => { vi.advanceTimersByTime(1); });
  assert.deepEqual(posted, ["/actions/m1/close"]);
  // While the close is out: "Closed", no Undo, and the menu offers no second Close.
  assert.ok(rowOf("m1").querySelector("[data-question-submit-waiting]") === null, "no Undo once sent");
  assert.equal(rowOf("m1").querySelector("[data-to-answer-close-sending]")?.textContent, "Closed");
  vi.useRealTimers();
  const menu = await openMenuByRightClick(rowOf("m1"));
  assert.deepEqual(menuLabels(menu), ["Open", "Copy link"]);
  fireEvent.keyDown(document.body, { key: "Escape" });
  await act(async () => { answer(); await Promise.resolve(); });
  assert.deepEqual(useToAnswerStore.getState().ended.m1, { state: "closed" });
  assert.equal(rowOf("m1").getAttribute("data-ended"), "closed");
  assert.match(within(rowOf("m1")).getByTestId("to-answer-body").textContent ?? "", /^Closed$/);
});

test("Undo takes the close back: nothing is sent, the row stays", async () => {
  const posted = recordPosts();
  renderList([item("m1")]);
  const menu = await openMenuByRightClick(rowOf("m1"));
  vi.useFakeTimers();
  fireEvent.click(within(menu).getByTestId("to-answer-ctx-close-card"));
  const undo = rowOf("m1").querySelector<HTMLButtonElement>("[data-question-submit-undo]");
  assert.equal(undo !== null, true);
  fireEvent.click(undo!, { detail: 1 });
  assert.ok(rowOf("m1").querySelector("[data-question-submit-waiting]") === null, "Undo takes Closed · Undo away");
  await act(async () => { vi.advanceTimersByTime(QUESTION_SUBMIT_UNDO_MS * 2); });
  assert.deepEqual(posted, []);
  assert.equal(useToAnswerStore.getState().ended.m1, undefined);
});

test("a long press opens the menu and does not also open the row", async () => {
  renderList([item("m1")]);
  vi.useFakeTimers();
  const row = rowOf("m1");
  fireEvent.touchStart(row, { touches: [{ clientX: 30, clientY: 30 }] });
  await act(async () => { vi.advanceTimersByTime(600); });
  fireEvent.touchEnd(row);
  // The click a touch ends with lands on the row's trigger.
  fireEvent.click(within(row).getByTestId("to-answer-open"));
  vi.useRealTimers();
  await waitFor(() => screen.getByTestId("to-answer-context-menu"));
  await act(async () => { await Promise.resolve(); });
  assert.equal(location, "/s/acme/activity");
});

test("a card that ends during the wait is not closed: nothing is sent", async () => {
  const posted = recordPosts();
  renderList([item("m1")]);
  await startClose("m1");
  act(() => { endToAnswerRow("m1", { state: "withdrawn" }); });
  await act(async () => { vi.advanceTimersByTime(QUESTION_SUBMIT_UNDO_MS); });
  assert.deepEqual(posted, []);
  assert.deepEqual(useToAnswerStore.getState().ended.m1, { state: "withdrawn" });
});

test("a row the list drops while its close waits (a refetch, sign-out) sends nothing as it goes", async () => {
  const posted = recordPosts();
  renderList([item("m1"), item("m2")]);
  await startClose("m1");
  act(() => { useToAnswerStore.setState({ items: [item("m2")] }); });
  assert.ok(rowOf("m1") === null, "the row left");
  await act(async () => { vi.advanceTimersByTime(QUESTION_SUBMIT_UNDO_MS); });
  assert.deepEqual(posted, []);
});

test("a close refused as already answered ends the row answered, by the name the card has", async () => {
  const posted = recordPosts(async () => {
    throw {
      response: {
        status: ACTION_CARD_ALREADY_EXECUTED_STATUS,
        data: { errorCode: ACTION_CARD_ALREADY_EXECUTED_ERROR_CODE, metadata: { kind: "action-card", state: "executed", executedByUserName: "AndyLok" } },
      },
    };
  });
  renderList([item("m1")]);
  await startClose("m1");
  await act(async () => { vi.advanceTimersByTime(QUESTION_SUBMIT_UNDO_MS); });
  await act(async () => { await Promise.resolve(); });
  assert.deepEqual(posted, ["/actions/m1/close"]);
  assert.deepEqual(useToAnswerStore.getState().ended.m1, { state: "executed", byName: "AndyLok" });
  assert.match(within(rowOf("m1")).getByTestId("to-answer-body").textContent ?? "", /Answered by AndyLok/);
});

test("a close on a card answered meanwhile (200 alreadyEnded, schemaVersion 11) ends the row answered, not Closed", async () => {
  const posted = recordPosts(async () => ({ data: { messageId: "m1", alreadyEnded: true, metadata: { kind: "action-card", state: "executed", executedByUserName: "AndyLok" } } }));
  renderList([item("m1")]);
  await startClose("m1");
  await act(async () => { vi.advanceTimersByTime(QUESTION_SUBMIT_UNDO_MS); });
  await act(async () => { await Promise.resolve(); });
  assert.deepEqual(posted, ["/actions/m1/close"]);
  assert.deepEqual(useToAnswerStore.getState().ended.m1, { state: "executed", byName: "AndyLok" });
  assert.match(within(rowOf("m1")).getByTestId("to-answer-body").textContent ?? "", /Answered by AndyLok/);
});
