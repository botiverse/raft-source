// DOM nodes never go to node:assert as values (tests/assertionNullCompareGuard.test.ts).
// Activity's "To answer" rows (#triage:#654, features/thread/ToAnswerList.tsx): who asks, where, the first
// question, its kind, asked of you or of anyone, further questions; a row that ended says who answered;
// an empty list says why.
import assert from "node:assert/strict";
import "./helpers/domSetup";
import { cleanup, render, screen, within } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import type { ToAnswerItem } from "@botiverse/raft-shared";

import { TestIntlProvider } from "./helpers/intl";
import { ToAnswerList } from "../src/features/thread/ToAnswerList";

afterEach(() => {
  cleanup();
});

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

function renderList(items: ToAnswerItem[], ended: Record<string, { state: string; byName?: string }> = {}) {
  return render(
    <MemoryRouter>
      <TestIntlProvider>
        <ToAnswerList items={items} ended={ended} status="loaded" phone={false} onRetry={() => {}} />
      </TestIntlProvider>
    </MemoryRouter>,
  );
}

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

test("an empty list says nothing waits and why", () => {
  renderList([]);
  assert.match(screen.getByTestId("to-answer-empty").textContent ?? "", /No cards are waiting on you/);
});
