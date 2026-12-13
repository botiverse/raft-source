import assert from "node:assert/strict";
import "./helpers/domSetup";
import { act, cleanup, fireEvent, render, within } from "@testing-library/react";
import { MemoryRouter, Route, Routes, useLocation } from "react-router-dom";
import { buildActionCardPresentation, buildQuestionAskCard } from "@botiverse/raft-shared";
import type { ActionCardMetadata, QuestionAskAction } from "@botiverse/raft-shared";
import api from "../src/api/client";
import LocalizedToastProvider from "../src/components/LocalizedToastProvider";
import { ActionCard } from "../src/components/actions/ActionCard";
import { QUESTION_SUBMIT_UNDO_MS } from "../src/components/actions/questionSubmitUndo";
import { en } from "../src/i18n/messages/en";
import { zhCn } from "../src/i18n/messages/zh-cn";
import type { Locale } from "../src/i18n/locale";
import { useAuthStore } from "../src/store/authStore";
import { isRegressingActionCardState } from "../src/store/messageCardRevision";
import { useChannelStore } from "../src/store/channelStore";
import { resetServerFeatureFlagsForTests, resolveServerFeatureFlagsForTests } from "../src/store/serverFeatureFlags";
import { useServerStore } from "../src/store/serverStore";
import type { Server, ServerMember } from "../src/store/serverStore";
import { TestIntlProvider } from "./helpers/intl";

// A question card (`question:ask`) can be closed without answering by whoever
// may answer it: the × at the header's end, shown only on a card whose server
// says it can be closed (`answererCanClose`; an older server sends none) and only to a
// viewer who may answer. The close waits for the same Undo as an answer
// (questionSubmitUndo.ts) before one POST /actions/:id/close goes. A closed
// card reads "{name} closed this question.", drawn as the other ended states are; it
// reaches a person's client as `expired` with who closed it (the released
// mobile apps draw a state they do not know as still open), and is told from
// a card that expired by that.
const channelId = "channel-1";
const messageId = "message-1";
const SERVER_ID = "server-1";
const MEI = "11111111-1111-4111-8111-111111111111";
const ADA = "22222222-2222-4222-8222-222222222222";
const AGENT = "33333333-3333-4333-8333-333333333333";

function member(userId: string, name: string, displayName: string): ServerMember {
  return { userId, name, displayName, role: "member", email: null, description: null, avatarUrl: null, joinedAt: "2026-01-01T00:00:00Z" };
}

const ACTION: QuestionAskAction = {
  type: "question:ask",
  addressee: { kind: "user", userId: MEI, handle: "mei" },
  expiresInMinutes: 60,
  expiresAt: "2999-01-01T00:00:00.000Z",
  questions: [{ id: "window", kind: "single", text: "Which window?", options: [{ value: "tue", label: "Tue 10:00" }, { value: "wed", label: "Wed 15:00" }] }],
};

/** A question card as the server serves it; `answererCanClose` only where a test says the server sent it. */
function cardMetadata(overrides: Partial<ActionCardMetadata> = {}, action: QuestionAskAction = ACTION): ActionCardMetadata {
  return {
    kind: "action-card",
    sourceServerId: SERVER_ID as ActionCardMetadata["sourceServerId"],
    state: "prepared",
    confirmationVersion: 1,
    requesterAgentId: AGENT,
    action,
    presentation: { ...buildActionCardPresentation(action), card: buildQuestionAskCard(action, { requesterAgentId: AGENT }) as never },
    ...overrides,
  };
}

function seed(viewerId: string) {
  useAuthStore.setState({ user: { id: viewerId } } as never);
  useChannelStore.setState({ channels: [{ id: channelId, name: "general", type: "channel", joined: true, archivedAt: null }], dmChannels: [] } as never);
  useServerStore.setState({
    current: { id: SERVER_ID, slug: "acme", name: "Acme", plan: "pro", role: "member", ownerId: ADA } as Server,
    members: [member(MEI, "mei", "Mei Lin"), member(ADA, "ada", "Ada")],
    loadMembers: async () => {},
  });
  resolveServerFeatureFlagsForTests(SERVER_ID);
}

function renderCard(metadata: ActionCardMetadata, locale?: Locale) {
  return render(
    <TestIntlProvider locale={locale}>
      <LocalizedToastProvider>
        <MemoryRouter initialEntries={["/s/acme/c/general"]}>
          <ActionCard messageId={messageId} metadata={metadata} channelId={channelId} />
        </MemoryRouter>
      </LocalizedToastProvider>
    </TestIntlProvider>,
  );
}

const closeButton = (container: HTMLElement) => container.querySelector<HTMLButtonElement>("[data-action-card-close]");
const hasClose = (container: HTMLElement) => closeButton(container) !== null;
/** The "Closed · Undo" row's text while the close waits, or null. */
const undoRow = (container: HTMLElement) => container.querySelector<HTMLElement>("[data-question-submit-waiting]")?.textContent ?? null;
const statusLine = (container: HTMLElement) => container.querySelector("[data-action-card-status-line]")?.textContent ?? null;

/** Every POST the card makes, answered by `answer`. */
function recordPosts(answer: (url: string) => unknown = () => ({ data: null })): string[] {
  const posted: string[] = [];
  vi.spyOn(api, "post").mockImplementation(async (url: string) => {
    posted.push(url);
    return answer(url);
  });
  return posted;
}

const initialAuthState = useAuthStore.getState();

beforeEach(() => {
  vi.useFakeTimers();
});

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  useAuthStore.setState(initialAuthState, true);
  useChannelStore.setState({ channels: [], dmChannels: [] } as never);
  useServerStore.setState(useServerStore.getInitialState(), true);
  resetServerFeatureFlagsForTests();
});

test("the × shows only where the server says the card can be closed, to who may answer it, while it is open", () => {
  seed(MEI);
  // The person asked, on a card its server says can be closed.
  const open = renderCard(cardMetadata({ answererCanClose: true }));
  const button = closeButton(open.container);
  assert.ok(button, "the person asked gets the ×");
  assert.equal(button.getAttribute("aria-label"), en["common.close"]);
  assert.equal(button.disabled, false);
  // The header's last control, after its title: the top right of the card.
  const header = open.container.querySelector('[data-slot="message-embed-header"]')!;
  assert.ok(button.parentElement === header, "in the header");
  assert.ok([...header.querySelectorAll("button")].at(-1) === button, "its last control");
  assert.ok(open.container.querySelector("[data-action-card-title]")!.compareDocumentPosition(button) & Node.DOCUMENT_POSITION_FOLLOWING);
  // A raft-ui row action (icon-sm: 28px, its hit area reaching 44px with every pointer), always shown: no hover-only reveal.
  assert.equal(button.getAttribute("data-slot"), "button");
  assert.match(button.className, /\bsize-row-action\b/);
  assert.match(button.className, /\bafter:absolute\b/);
  assert.doesNotMatch(button.className, /opacity-0|group-hover|invisible/);
  open.unmount();

  // A server that predates closing sends no `answererCanClose`: no ×, so no button that would fail.
  assert.equal(hasClose(renderCard(cardMetadata()).container), false);
  cleanup();
  // Not while it is anything but open, whatever was served.
  for (const state of ["executed", "closed", "withdrawn", "expired", "frozen", "reconfirm_required"] as const) {
    assert.equal(hasClose(renderCard(cardMetadata({ answererCanClose: true, state })).container), false, state);
    cleanup();
  }
  // Past the deadline the server served: its expiry is soft (#triage:#763), so it can still be closed, as answered.
  assert.equal(hasClose(renderCard(cardMetadata({ answererCanClose: true, expiresAt: "2001-01-01T00:00:00.000Z" })).container), true);
  cleanup();
  // Another type of card never has it.
  const create = { type: "channel:create", name: "launch" } as const;
  assert.equal(hasClose(renderCard({ ...cardMetadata({ answererCanClose: true }), action: create, presentation: buildActionCardPresentation(create) }).container), false);
  cleanup();

  // Someone else than the person asked reads the card: no ×.
  seed(ADA);
  const other = renderCard(cardMetadata({ answererCanClose: true }));
  assert.equal(hasClose(other.container), false);
  // The action row names whom it waits on, so the line says only the time left (questionCardFrame.behavior.test.tsx).
  assert.match(statusLine(other.container) ?? "", /^[\d,]+ days left$/);
  other.unmount();
  // A card asked of anyone: whoever may answer it may close it.
  assert.equal(hasClose(renderCard(cardMetadata({ answererCanClose: true }, { ...ACTION, addressee: { kind: "anyone" } })).container), true);
});

test("closing waits for the same Undo as an answer: nothing is sent while it waits, Undo takes it back, and then one close goes", async () => {
  seed(MEI);
  const closed = cardMetadata({ state: "expired", closedAt: "2026-11-23T10:00:00.000Z", closedBy: { userId: MEI, handle: "mei" } });
  const posted = recordPosts(() => ({ data: { messageId, metadata: closed } }));
  const { container } = renderCard(cardMetadata({ answererCanClose: true }));
  const card = within(container);

  fireEvent.click(closeButton(container)!);
  // "Closed · Undo" takes the ×'s place; the card is not answered meanwhile.
  assert.match(undoRow(container) ?? "", /^Closed.*Undo$/, "the Undo row is shown");
  // #710 item 14: Undo is the step on "Closed": an outline Button right after it, no dot between.
  const undoButton = card.getByRole("button", { name: "Undo" });
  assert.ok(undoButton.className.split(" ").includes("border-line-strong"), "Undo is an outline Button");
  assert.ok(container.querySelector("[data-question-submit-dot]") === null, "no dot between the state and its step");
  assert.equal(hasClose(container), false);
  assert.equal(container.querySelector("[data-question-submit-status]")?.textContent, "Closed", "said aloud");
  for (const radio of card.getAllByRole("radio")) assert.equal(radio.getAttribute("aria-disabled"), "true");
  act(() => { vi.advanceTimersByTime(QUESTION_SUBMIT_UNDO_MS - 100); });
  assert.deepEqual(posted, [], "nothing is sent while it waits");

  // Undo: back to the open card, and nothing is ever sent.
  fireEvent.click(card.getByRole("button", { name: "Undo" }), { detail: 1 });
  assert.equal(undoRow(container), null);
  assert.equal(hasClose(container), true, "the × is back");
  act(() => { vi.advanceTimersByTime(QUESTION_SUBMIT_UNDO_MS * 3); });
  assert.deepEqual(posted, []);

  // Closed and left alone: after the answer's own wait, one request.
  fireEvent.click(closeButton(container)!);
  act(() => { vi.advanceTimersByTime(QUESTION_SUBMIT_UNDO_MS - 1); });
  assert.deepEqual(posted, []);
  await act(async () => { await vi.advanceTimersByTimeAsync(1); });
  assert.deepEqual(posted, [`/actions/${messageId}/close`]);
  await act(async () => { await vi.advanceTimersByTimeAsync(QUESTION_SUBMIT_UNDO_MS * 3); });
  assert.equal(posted.length, 1, "once");
});

test("leaving the page while the close waits sends it at once, as a request that outlives the page", async () => {
  seed(MEI);
  const posted = recordPosts();
  const closed = cardMetadata({ state: "expired", closedAt: "2026-11-23T10:00:00.000Z", closedBy: { userId: MEI, handle: "mei" } });
  const sent: Array<{ url: string; init: RequestInit }> = [];
  vi.stubGlobal("fetch", async (url: unknown, init: RequestInit) => {
    sent.push({ url: String(url), init });
    return new Response(JSON.stringify({ messageId, metadata: closed }), { status: 200, headers: { "Content-Type": "application/json" } });
  });
  const { container } = renderCard(cardMetadata({ answererCanClose: true }));
  fireEvent.click(closeButton(container)!);
  await act(async () => {
    window.dispatchEvent(new window.Event("pagehide"));
    await vi.advanceTimersByTimeAsync(0);
  });
  assert.equal(sent.length, 1);
  assert.match(sent[0]!.url, new RegExp(`/actions/${messageId}/close$`));
  assert.equal(sent[0]!.init.method, "POST");
  assert.equal(sent[0]!.init.keepalive, true);
  // Taken before it was sent: the wait's own timer sends nothing more.
  await act(async () => { await vi.advanceTimersByTimeAsync(QUESTION_SUBMIT_UNDO_MS * 3); });
  assert.equal(sent.length, 1);
  assert.deepEqual(posted, []);
});

test("a close the server refuses says why in its words; answered first, nothing is said (the card it sent is applied)", async () => {
  seed(MEI);
  const refusal = (status: number, data: Record<string, unknown>) => Object.assign(new Error("Request failed"), { response: { status, data } });
  const press = async (container: HTMLElement) => {
    fireEvent.click(closeButton(container)!);
    await act(async () => { await vi.advanceTimersByTimeAsync(QUESTION_SUBMIT_UNDO_MS); });
  };
  const withdrawn = "This question was already withdrawn; it was not closed";
  vi.spyOn(api, "post").mockRejectedValue(refusal(409, { error: withdrawn, errorCode: "QUESTION_WITHDRAWN" }));
  const first = renderCard(cardMetadata({ answererCanClose: true }));
  await press(first.container);
  assert.ok(within(first.container).getByText(withdrawn));
  first.unmount();

  vi.restoreAllMocks();
  const answered = cardMetadata({ state: "executed", executedByUserName: "Ada" });
  vi.spyOn(api, "post").mockRejectedValue(refusal(409, { error: "This question was already answered; it was not closed", errorCode: "ALREADY_EXECUTED", metadata: answered }));
  const second = renderCard(cardMetadata({ answererCanClose: true }));
  await press(second.container);
  assert.equal(within(second.container).queryAllByText(/was already answered/).length, 0);
});

test("a card that ended while its close waited is not closed: nothing is sent", async () => {
  seed(MEI);
  const posted = recordPosts();
  const view = renderCard(cardMetadata({ answererCanClose: true }));
  fireEvent.click(closeButton(view.container)!);
  // Answered by someone else meanwhile (the update reaches the card as its metadata).
  view.rerender(
    <TestIntlProvider>
      <LocalizedToastProvider>
        <MemoryRouter initialEntries={["/s/acme/c/general"]}>
          <ActionCard messageId={messageId} metadata={cardMetadata({ state: "executed", executedByUserName: "Ada" })} channelId={channelId} />
        </MemoryRouter>
      </LocalizedToastProvider>
    </TestIntlProvider>,
  );
  assert.equal(undoRow(view.container), null, "no Undo on a card that ended");
  await act(async () => { await vi.advanceTimersByTimeAsync(QUESTION_SUBMIT_UNDO_MS * 2); });
  assert.deepEqual(posted, []);
});

test("a closed card, served expired with who closed it, reads \"{name} closed this question.\" under its title, drawn as the other ended states are; a card that expired keeps the expired line", () => {
  seed(ADA);
  // As the server serves it to a person's client: `expired`, with `closedAt` and `closedBy`.
  const closed = (closedBy: { userId: string; handle: string }, state: "expired" | "closed" = "expired") =>
    cardMetadata({ state, closedAt: "2026-11-23T10:00:00.000Z", closedBy });
  // A card nobody answered in time: no one closed it.
  const expired = renderCard(cardMetadata({ state: "expired" }));
  assert.equal(statusLine(expired.container), "Mei Lin didn't answer within 1 hour. Someone was told.");
  assert.equal(expired.container.querySelector('[data-slot="badge"]')?.textContent, "Expired");
  expired.unmount();
  // The stored state itself, should the server ever serve it: the same card.
  const literal = renderCard(closed({ userId: MEI, handle: "mei" }, "closed"));
  assert.equal(statusLine(literal.container), "Mei Lin closed this question.");
  assert.equal(literal.container.querySelector('[data-slot="badge"]')?.textContent, "Closed");
  literal.unmount();
  const view = renderCard(closed({ userId: MEI, handle: "mei" }));
  // The name as this viewer knows the person, never the stored handle.
  assert.equal(statusLine(view.container), "Mei Lin closed this question.");
  const line = view.container.querySelector("[data-action-card-status-line]")!;
  assert.equal(view.container.querySelector('[data-slot="badge"]')?.textContent, "Closed");
  assert.equal(view.container.querySelector('[data-slot="badge"]')?.getAttribute("data-variant"), "muted");
  // Ended: nothing to press but the fold, and no ×.
  assert.equal(hasClose(view.container), false);
  assert.equal(view.container.querySelectorAll("[data-action-card-inline-submit], [data-action-card-button]").length, 0);
  assert.ok(within(view.container).getByRole("button", { name: en["actionCard.toggleDetails"] }));

  // The same component, slot and ink as a withdrawn card's line: only the words differ.
  const withdrawn = renderCard(cardMetadata({ state: "withdrawn", withdrawnAt: "2026-11-23T10:00:00.000Z" }));
  const withdrawnLine = withdrawn.container.querySelector("[data-action-card-status-line]")!;
  assert.equal(line.tagName, withdrawnLine.tagName);
  assert.equal(line.className, withdrawnLine.className);
  assert.equal(line.getAttribute("data-slot"), withdrawnLine.getAttribute("data-slot"));
  assert.equal(line.getAttribute("data-why"), withdrawnLine.getAttribute("data-why"));
  assert.equal(withdrawn.container.querySelector('[data-slot="badge"]')?.className, view.container.querySelector('[data-slot="badge"]')?.className);
  cleanup();

  // Someone who is no longer a member here: the handle the server stored.
  assert.equal(statusLine(renderCard(closed({ userId: "44444444-4444-4444-8444-444444444444", handle: "lin" })).container), "lin closed this question.");
  cleanup();
  // 「{name} 关闭了问题。」
  assert.equal(statusLine(renderCard(closed({ userId: MEI, handle: "mei" }), "zh-cn").container), "Mei Lin 关闭了问题。");
  assert.equal(zhCn["actionCard.question.closedLine"], "{person} 关闭了问题。");
});

test("a closed card is ended for the message store too: an older open copy never reopens it", () => {
  const copy = (state: string) => ({ kind: "action-card", state });
  assert.equal(isRegressingActionCardState(copy("closed"), copy("prepared")), true);
  assert.equal(isRegressingActionCardState(copy("prepared"), copy("closed")), false);
});

// #triage:#672: a card its agent withdrew as handled by a person's message says so and links that message,
// instead of only "{agent} withdrew this question."; a card withdrawn without one is as before.
test("a card withdrawn as handled by a person's message reads \"Handled via {name}'s message.\", linked to it (beside the card or in its thread); badge Handled", () => {
  seed(ADA);
  const handled = (handledBy: NonNullable<ActionCardMetadata["handledBy"]>) =>
    cardMetadata({ state: "withdrawn", withdrawnAt: "2026-11-27T10:00:00.000Z", handledBy });
  let location = "";
  function Probe() {
    const here = useLocation();
    location = `${here.pathname}${here.search}`;
    return null;
  }
  const renderAt = (metadata: ActionCardMetadata, locale?: Locale) => render(
    <TestIntlProvider locale={locale}>
      <LocalizedToastProvider>
        <MemoryRouter initialEntries={["/s/acme/channel/channel-1"]}>
          <Routes><Route path="*" element={<><ActionCard messageId={messageId} metadata={metadata} channelId={channelId} /><Probe /></>} /></Routes>
        </MemoryRouter>
      </LocalizedToastProvider>
    </TestIntlProvider>,
  );
  const beside = renderAt(handled({ messageId: "message-2", userId: MEI, handle: "mei", inCardThread: false }));
  assert.equal(statusLine(beside.container), "Handled via Mei Lin's message.");
  assert.equal(beside.container.querySelector('[data-slot="badge"]')?.textContent, "Handled");
  act(() => { fireEvent.click(within(beside.container).getByTestId("question-card-handled-by")); });
  assert.equal(location, "/s/acme/channel/channel-1?msg=message-2");
  beside.unmount();
  const inThread = renderAt(handled({ messageId: "message-3", userId: MEI, handle: "mei", inCardThread: true }));
  act(() => { fireEvent.click(within(inThread.container).getByTestId("question-card-handled-by")); });
  assert.equal(location, `/s/acme/channel/channel-1?msg=message-3&thread=${encodeURIComponent("channel-1:message-1")}`);
  inThread.unmount();
  // 「已按 Mei Lin 的消息处理。」; someone no longer a member: the stored handle.
  assert.equal(statusLine(renderAt(handled({ messageId: "message-2", userId: MEI, handle: "mei", inCardThread: false }), "zh-cn").container), "已按 Mei Lin 的消息处理。");
  cleanup();
  assert.equal(statusLine(renderAt(handled({ messageId: "message-2", userId: "44444444-4444-4444-8444-444444444444", handle: "lin", inCardThread: false })).container), "Handled via lin's message.");
  cleanup();
  // Withdrawn without it: as before.
  const plain = renderAt(cardMetadata({ state: "withdrawn", withdrawnAt: "2026-11-27T10:00:00.000Z" }));
  assert.equal(plain.container.querySelector('[data-slot="badge"]')?.textContent, "Withdrawn");
  assert.equal(within(plain.container).queryByTestId("question-card-handled-by") === null, true);
});
