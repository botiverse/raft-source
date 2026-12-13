import assert from "node:assert/strict";
import { act, cleanup, render, screen } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { currentTimeMs } from "@botiverse/raft-shared";
import type { TaskWaitingOnYou } from "@botiverse/raft-shared";

import { InboxRow } from "../src/features/thread/InboxRow";
import { taskWaitingDetail } from "../src/features/thread/taskWaitingDetail";
import { useAuthStore } from "../src/store/authStore";
import { useChannelStore } from "../src/store/channelStore";
import type { Channel } from "../src/store/channelStore";
import type { ConversationInboxItem, InboxItem } from "../src/store/inboxStore";
import { useTaskStore } from "../src/store/taskStore";
import type { Task } from "../src/store/taskStore";
import { normalizeTaskConversationRow } from "../src/utils/taskConversation";
import { mergedMessages } from "../src/i18n/messages";
import { TestIntlProvider } from "./helpers/intl";

// "Waiting on you" on a task's Activity row (slock #16759, task_waiting_on_you_v0):
// the row's status chip says "Waiting on you" instead of the status name while
// the server's `waiting` is there, in the status's colour, with the status,
// who handed the task over, when and why in its tooltip; it is state, not
// activity, so the row's title, preview, time and unread stay as they are; and
// the chip says the status again when `waiting` goes, or when the live task no
// longer waits on the person.

const ME = "user-me";
const TWO_HOURS_AGO = () => new Date(currentTimeMs() - 2 * 60 * 60 * 1000).toISOString();

function channel(over: Partial<Channel> = {}): Channel {
  return { id: "channel-1", serverId: "server-1", name: "launch-week", description: null, type: "channel", createdAt: "2026-11-01T00:00:00.000Z", joined: true, ...over };
}

function task(over: Partial<Task> = {}): Task {
  return {
    id: "task-7", messageId: "anchor-7", channelId: "channel-1", taskNumber: 7, title: "Ship the release notes",
    status: "in_progress", claimedByType: "user", claimedById: ME, claimedByName: "Me", conversationChannelId: "task-conv-7",
    createdById: "user-bugen", createdByType: "user", createdAt: "2026-11-20T00:00:00.000Z", updatedAt: "2026-11-20T00:00:00.000Z",
    ...over,
  } as Task;
}

/** A served task row (`kind: "task"`), folded the way the store folds it. */
function taskRow(waiting?: unknown, taskStatus = "in_progress"): ConversationInboxItem {
  return normalizeTaskConversationRow({
    kind: "task",
    threadChannelId: "task-conv-7",
    parentMessageId: null,
    parentChannelId: "channel-1",
    parentChannelName: "launch-week",
    parentChannelType: "channel",
    parentMessagePreview: "Ship the release notes",
    parentMessageSenderType: "user",
    parentMessageSenderId: "",
    latestActivityPreview: "I'll take a look tomorrow",
    latestActivitySenderType: "user",
    latestActivitySenderId: "user-bugen",
    latestActivitySenderName: "Bugen",
    latestActivityMessageId: "m-9",
    latestActivitySeq: "9",
    firstUnreadMessageId: null,
    firstMentionMessageId: null,
    replyCount: 3,
    lastActivityAt: "2026-11-20T08:00:00.000Z",
    lastReplyAt: "2026-11-20T08:00:00.000Z",
    unreadCount: 0,
    hasMention: false,
    taskId: "task-7",
    taskNumber: 7,
    taskTitle: "Ship the release notes",
    taskStatus,
    taskClaimedByName: "Me",
    ...(waiting === undefined ? {} : { waiting }),
  }) as unknown as ConversationInboxItem;
}

const assigned = (over: Partial<TaskWaitingOnYou> = {}): TaskWaitingOnYou => ({
  since: TWO_HOURS_AGO(),
  via: "assign",
  assignedBy: { type: "user", id: "user-bugen", name: "Bugen" },
  reason: "You know the release script best",
  ...over,
});

const noop = () => {};

function rowView(item: InboxItem) {
  return (
    <MemoryRouter>
      <TestIntlProvider>
        <InboxRow item={item as ConversationInboxItem} filter="all" searchQuery="" onOpen={noop} onDone={noop} onContextMenu={noop} onLongPress={noop} />
      </TestIntlProvider>
    </MemoryRouter>
  );
}

function rowText() {
  return {
    title: screen.getByTestId("conversation-card-primary").textContent,
    body: screen.getByTestId("conversation-card-body").textContent,
    time: screen.getByTestId("conversation-card-time-words").textContent,
  };
}

const chip = () => screen.getByTestId("conversation-card-task-badge");
/** The chip as seen: its visible words (the hidden name aside). */
const chipLabel = () => {
  const seen = chip().cloneNode(true) as HTMLElement;
  for (const hidden of seen.querySelectorAll(".sr-only")) hidden.remove();
  return seen.textContent ?? "";
};

beforeEach(() => {
  useAuthStore.setState({ user: { id: ME, email: "me@example.com", name: "me", displayName: "Me" } } as never);
  useChannelStore.setState({ channels: [channel()], dmChannels: [], loungeChannels: [], channelActivity: {} });
  useTaskStore.setState({ tasks: [], serverTasks: [], tasksByChannelId: { "channel-1": [task()] }, loadedByChannelId: { "channel-1": true } } as never);
});

afterEach(() => {
  cleanup();
  useAuthStore.setState({ user: null } as never);
  useTaskStore.setState({ tasks: [], serverTasks: [], tasksByChannelId: {}, loadedByChannelId: {} } as never);
});

test("a task row with `waiting`: its status chip says Waiting on you, in the status's colour, named in the row's trigger", () => {
  render(rowView(taskRow(assigned())));
  assert.equal(screen.getAllByTestId("conversation-card-task-badge").length, 1, "one chip, no second mark");
  assert.ok(screen.queryByTestId("conversation-card-waiting") === null, "no separate mark");
  assert.equal(chipLabel(), "Waiting on you");
  assert.equal(chip().getAttribute("data-status"), "in_progress", "the status stays in the chip's colour");
  assert.equal(chip().getAttribute("data-waiting"), "assign");
  // The tooltip's words are in the chip as hidden text, so the trigger reads them too.
  assert.match(chip().textContent ?? "", /Waiting on you, In progress · Bugen assigned it to you · 2h ago · You know the release script best/);
  const labelledBy = screen.getByTestId("inbox-row-open").getAttribute("aria-labelledby")?.split(" ") ?? [];
  assert.ok(chip().id && labelledBy.includes(chip().id), "the row's trigger names the chip");
  // The row's accessible name says both, so the status the colour carries is still heard.
  const trigger = screen.getByTestId("inbox-row-open");
  const role = trigger.getAttribute("role") ?? (trigger.tagName === "A" ? "link" : "button");
  assert.ok(screen.getByRole(role, { name: /Waiting on you, In progress · Bugen assigned it to you · 2h ago/ }) === trigger, "the row's name says Waiting on you and the status");
  // Where its word would leave the message no room (or under a 360px row) the chip is its pixel: same words.
  const pixel = chip().parentElement?.querySelector("[data-slot='inbox-item-status-pixel']");
  assert.match(pixel?.getAttribute("aria-label") ?? "", /^Waiting on you, In progress · Bugen assigned it to you/);
});

test("the tooltip leads with the status, then who, when and why for each way the task came", () => {
  const en = mergedMessages("en");
  const formatMessage = ((descriptor: { id: string }, values?: Record<string, string>) =>
    (en[descriptor.id as keyof typeof en] as string).replace(/\{(\w+)\}/g, (_, key: string) => values?.[key] ?? "")) as never;
  const line = (waiting: TaskWaitingOnYou, status = "In progress") => taskWaitingDetail(formatMessage, "en", waiting, status);
  assert.equal(line(assigned()), "In progress · Bugen assigned it to you · 2h ago · You know the release script best");
  assert.equal(line(assigned({ reason: "Long reason cut by the server", reasonTruncated: true })), "In progress · Bugen assigned it to you · 2h ago · Long reason cut by the server…");
  assert.equal(line(assigned({ reason: null })), "In progress · Bugen assigned it to you · 2h ago");
  // The assigner is gone (no name): no name, no blank.
  assert.equal(line(assigned({ assignedBy: { type: "agent", id: "agent-1", name: null } })), "In progress · Assigned to you · 2h ago · You know the release script best");
  assert.equal(line({ since: TWO_HOURS_AGO(), via: "claim", assignedBy: null, reason: null }, "Todo"), "Todo · You took it · 2h ago");
  assert.equal(line({ since: TWO_HOURS_AGO(), via: "system", assignedBy: null, reason: null }), "In progress · Assigned to you · 2h ago");
});

test("the row's chip carries the tooltip's words for each `via`", () => {
  const view = render(rowView(taskRow(assigned({ reason: "Long reason cut by the server", reasonTruncated: true }))));
  assert.match(chip().textContent ?? "", /In progress · Bugen assigned it to you · 2h ago · Long reason cut by the server…$/);
  act(() => useTaskStore.setState({ tasksByChannelId: { "channel-1": [task({ status: "todo" })] } } as never));
  view.rerender(rowView(taskRow({ since: TWO_HOURS_AGO(), via: "claim", assignedBy: null, reason: null }, "todo")));
  assert.equal(chip().getAttribute("data-status"), "todo");
  assert.match(chip().textContent ?? "", /Waiting on you, Todo · You took it · 2h ago$/);
  act(() => useTaskStore.setState({ tasksByChannelId: { "channel-1": [task()] } } as never));
  view.rerender(rowView(taskRow({ since: TWO_HOURS_AGO(), via: "system", assignedBy: null, reason: null })));
  assert.match(chip().textContent ?? "", /Waiting on you, In progress · Assigned to you · 2h ago$/);
});

test("zh-cn: 等你处理, the tooltip led by the status", () => {
  render(
    <MemoryRouter>
      <TestIntlProvider locale="zh-cn">
        <InboxRow item={taskRow(assigned({ reason: "你最熟悉发布脚本" }))} filter="all" searchQuery="" onOpen={noop} onDone={noop} onContextMenu={noop} onLongPress={noop} />
      </TestIntlProvider>
    </MemoryRouter>,
  );
  assert.equal(chipLabel(), "等你处理");
  const trigger = screen.getByTestId("inbox-row-open");
  const role = trigger.getAttribute("role") ?? (trigger.tagName === "A" ? "link" : "button");
  assert.ok(screen.getByRole(role, { name: /等你处理，进行中 · Bugen 派给你/ }) === trigger, "the row's name says 等你处理 and the status");
  assert.match(chip().textContent ?? "", /进行中 · Bugen 派给你 · 2 小时前 · 你最熟悉发布脚本/);
});

test("it is state, not activity: the row's title, preview, time and unread are the same with or without it", () => {
  const view = render(rowView(taskRow()));
  assert.equal(chipLabel(), "In progress", "no `waiting`: the status name");
  const without = rowText();
  view.rerender(rowView(taskRow(assigned())));
  assert.equal(chipLabel(), "Waiting on you");
  assert.deepEqual(rowText(), without);
  assert.equal(screen.getByTestId("inbox-row").hasAttribute("data-unread"), false, "it adds no unread");
});

test("the chip says the status again when the row's `waiting` goes (done, closed, backlog, reassigned: the server leaves it out)", () => {
  const view = render(rowView(taskRow(assigned())));
  assert.equal(chipLabel(), "Waiting on you");
  view.rerender(rowView(taskRow()));
  assert.equal(chipLabel(), "In progress");
  assert.equal(chip().hasAttribute("data-waiting"), false);
});

test("the chip follows the live task in place: done, or handed to someone else, puts the status back with no read", () => {
  render(rowView(taskRow(assigned())));
  assert.equal(chipLabel(), "Waiting on you");
  act(() => useTaskStore.getState().upsertTask(task({ status: "done" })));
  assert.equal(chipLabel(), "Done", "done: the live status's name again");
  act(() => useTaskStore.getState().upsertTask(task({ status: "todo" })));
  assert.equal(chipLabel(), "Waiting on you", "reopened, still mine: the row's state shows again");
  act(() => useTaskStore.getState().upsertTask(task({ claimedById: "user-other", claimedByName: "Other" })));
  assert.equal(chipLabel(), "In progress", "handed to someone else");
  act(() => useTaskStore.getState().upsertTask(task({ status: "backlog" })));
  assert.equal(chip().hasAttribute("data-waiting"), false, "backlog");
});

test("a muted channel's task row says it in the same chip, with nothing of its own", () => {
  useChannelStore.setState({ channels: [channel({ activityMuted: true } as Partial<Channel>)] });
  render(rowView(taskRow(assigned())));
  assert.equal(chipLabel(), "Waiting on you");
  assert.equal(chip().getAttribute("data-status"), "in_progress");
  assert.ok(screen.getByTestId("conversation-card-muted"), "the row is the muted row it was");
});

test("a muted row with unread from before the mute shows that count in grey beside the bell, not the pink badge", () => {
  useChannelStore.setState({ channels: [channel({ activityMuted: true } as Partial<Channel>)] });
  const view = render(rowView({ ...taskRow(), unreadCount: 3 } as ConversationInboxItem));
  assert.ok(screen.getByTestId("conversation-card-muted"));
  assert.equal(screen.getByTestId("conversation-card-muted-count").textContent, "3", "the red dot's unread can be traced to this row (#triage:#807)");
  assert.ok(screen.queryByTestId("conversation-card-new-badge") === null, "still quiet: no pink badge");
  view.rerender(rowView(taskRow()));
  assert.ok(screen.queryByTestId("conversation-card-muted-count") === null, "read: the bell alone");
});

test("a malformed `waiting` leaves the status name", () => {
  render(rowView(taskRow({ since: "not a date", via: "assign", assignedBy: null, reason: null })));
  assert.equal(chipLabel(), "In progress");
  cleanup();
  render(rowView(taskRow({ since: TWO_HOURS_AGO(), via: "teleport", assignedBy: null, reason: null })));
  assert.equal(chipLabel(), "In progress");
});
