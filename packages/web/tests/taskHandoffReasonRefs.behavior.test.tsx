import assert from "node:assert/strict";
import "./helpers/domSetup";
import { cleanup, render, within } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { TASK_ASSIGNMENT_NOTICE_KIND } from "@botiverse/raft-shared";

import MessageItem from "../src/components/message/MessageItem";
import { loadTaskHandoffCard } from "../src/components/task/taskHandoffCardChunk";
import type { TaskHandoffTimeline } from "../src/components/task/taskHandoffNotice";
import { useAuthStore } from "../src/store/authStore";
import type { User } from "../src/store/authStore";
import type { Channel } from "../src/store/channelStore";
import type { Message } from "../src/store/messageStore";
import { useServerStore } from "../src/store/serverStore";
import type { Server } from "../src/store/serverStore";
import { useTaskStore } from "../src/store/taskStore";
import type { Task } from "../src/store/taskStore";
import { TestIntlProvider } from "./helpers/intl";

// A task handed to someone with a reason is a message of whoever made it, its
// body a card (TaskHandoffCard): to whom, which task, and the reason. The
// reason is drawn as a message body is: a thread ref, a #channel or an
// @mention in it opens what it names, as the same text in a message does.

beforeAll(() => loadTaskHandoffCard());

afterEach(() => {
  cleanup();
  useTaskStore.setState({ tasks: [] });
});

const OTTER = { type: "agent" as const, id: "agent-otter", name: "otter", displayName: "Otter" };
const XX = { type: "user" as const, id: "user-xx", name: "xxchan", displayName: "xxchan" };
const BOB = { type: "user" as const, id: "user-bob", name: "bob", displayName: "Bob" };

const lazyAgent: Channel = { id: "channel-lazy", name: "lazy_agent", description: null, type: "channel", createdAt: "2026-11-01T00:00:00.000Z" };
const channels = [lazyAgent];
const mentionMap = new Map();

beforeEach(() => {
  useAuthStore.setState({ user: { id: XX.id, name: XX.name, displayName: XX.displayName } as User, initialized: true, loading: false });
  useServerStore.setState({ current: { id: "server-1", name: "Server", slug: "server", role: "member" } as Server, members: [] });
});

function handoff(reason: string | null, extra: Record<string, unknown> = {}): Message {
  return {
    id: "system-1",
    channelId: "task-conversation",
    senderType: "user",
    senderId: "system",
    messageType: "system",
    content: `📌 Otter assigned #51 "Ship it" to @xxchan${reason ? `: ${reason}` : ""}`,
    createdAt: "2026-11-10T08:00:00.000Z",
    actionMetadata: { kind: TASK_ASSIGNMENT_NOTICE_KIND, taskNumber: 51, actor: OTTER, assignee: XX, ...(reason ? { reason } : {}), ...extra },
  };
}

function renderHandoff(reason: string | null, extra: Record<string, unknown> = {}, timeline?: TaskHandoffTimeline) {
  return render(
    <MemoryRouter>
      <TestIntlProvider>
        <MessageItem message={handoff(reason, extra)} mentionMap={mentionMap} channels={channels} hideThreadActions taskHandoffTimeline={timeline} />
      </TestIntlProvider>
    </MemoryRouter>,
  );
}

test("a thread ref and a #channel in a hand-off's reason are links, as in a message body", () => {
  const view = renderHandoff("Picked up from #lazy_agent:1448bf9f, see #lazy_agent for context.");
  const reason = view.getByTestId("task-handoff-reason");
  assert.ok(reason.textContent?.includes("Picked up from"), "the reason's words are there");

  const threadRef = within(reason).getByText("#lazy_agent:1448bf9f").closest("a");
  assert.ok(threadRef, "the thread ref is a link, not plain text");
  assert.equal(threadRef.getAttribute("href"), "#");

  const channelRef = within(reason).getByText("#lazy_agent").closest("a, button");
  assert.ok(channelRef, "the #channel ref is clickable");
  assert.ok(reason.querySelector("p p") === null, "no paragraph nested in a paragraph");
});

test("a hand-off is its actor's message: their name heads the row, the card says to whom and which task", () => {
  useTaskStore.setState({ tasks: [{ id: "task-51", channelId: "task-conversation", taskNumber: 51, title: "Ship it" } as Task] });
  const view = renderHandoff("Your call");
  assert.equal(view.getByTestId("task-handoff-actor-name").textContent, "Otter");
  assert.equal(view.getByTestId("task-handoff-title").textContent, "Assigned to xxchan");
  // The person reading is the yellow "you" sticker a mention of them is.
  assert.equal(within(view.getByTestId("task-handoff-title")).getByTestId("task-handoff-you").textContent, "xxchan");
  assert.equal(view.getByTestId("task-handoff-task").textContent, "#51 Ship it");
  assert.equal(view.getByTestId("task-handoff-card").getAttribute("aria-label"), "Otter assigned #51 to xxchan");
});

test("someone else's task moved reads as a reassignment; without the task, only its number", () => {
  const view = renderHandoff("Bob is out", { previousAssignee: BOB });
  assert.equal(view.getByTestId("task-handoff-title").textContent, "Reassigned from Bob to xxchan");
  assert.equal(view.getByTestId("task-handoff-task").textContent, "#51");
  assert.equal(view.getByTestId("task-handoff-card").getAttribute("aria-label"), "Otter reassigned #51 from Bob to xxchan");
});

test("a hand-off without a reason is the card's title and task alone", () => {
  const view = renderHandoff(null);
  assert.equal(view.getByTestId("task-handoff-title").textContent, "Assigned to xxchan");
  assert.equal(view.getByTestId("task-handoff-task").textContent, "#51");
  assert.ok(view.queryByTestId("task-handoff-reason") === null, "no reason section");
});

test("a hand-off back to whoever handed the task to its actor reads as assigned back", () => {
  const view = renderHandoff("Draft is up", {}, { previous: null, back: true });
  assert.equal(view.getByTestId("task-handoff-title").textContent, "Assigned back to xxchan");
  assert.equal(within(view.getByTestId("task-handoff-title")).getByTestId("task-handoff-you").textContent, "xxchan");
  assert.equal(view.getByTestId("task-handoff-card").getAttribute("aria-label"), "Otter assigned #51 back to xxchan");
});

test("a claim stays a one-line system event", () => {
  const view = renderHandoff(null, { assignee: OTTER });
  assert.ok(view.queryByTestId("task-handoff-card") === null, "no hand-off card");
  assert.ok(view.queryByTestId("task-handoff-message") === null, "not the actor's message");
});
