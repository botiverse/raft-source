import assert from "node:assert/strict";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { MemoryRouter, useLocation } from "react-router-dom";

import { TaskConversationBar, TaskSourceProperty } from "../src/components/task/TaskConversationDialog";
import TaskSourceRow from "../src/components/task/TaskSourceRow";
import { markHiddenForMe, useLocalMessageDeletes } from "../src/components/message/localMessageDeletes";
import { useMessageStore } from "../src/store/messageStore";
import type { Message } from "../src/store/messageStore";
import { useChannelStore } from "../src/store/channelStore";
import { useServerStore } from "../src/store/serverStore";
import type { Task } from "../src/store/taskStore";
import { TestIntlProvider } from "./helpers/intl";

// The task dialog's bar names the task by its ref (`#video-production:#24`): its place is a link, as a thread head's
// channel name is, and does what View in Channel does — the dialog closes and the person lands in the channel.

const TASK = {
  id: "task-24",
  taskNumber: 24,
  title: "Cut the launch video",
  status: "done",
  channelId: "ch-video",
  channelName: "video-production",
  channelType: "channel",
  sourceMessageId: null,
  hostMessageId: null,
  createdByType: "human",
  createdById: "u1",
} as unknown as Task;

function Location() {
  const location = useLocation();
  return <div data-testid="location">{location.pathname}</div>;
}

function renderBar(task: Task, onLeave: () => void, headInView = true, panel?: { open: boolean; onOpenChange: (open: boolean) => void; start: () => void }) {
  return render(
    <TestIntlProvider>
      <MemoryRouter initialEntries={["/s/acme/tasks"]}>
        <TaskConversationBar
          task={task}
          conversationChannelId={null}
          onClose={() => {}}
          onLeave={onLeave}
          mobile={false}
          searchCommandRef={{ current: null }}
          startCommandRef={{ current: panel?.start ?? null }}
          headInView={headInView}
          headPanelOpen={panel?.open ?? false}
          onHeadPanelOpenChange={panel?.onOpenChange ?? (() => {})}
          onOpenProfile={() => {}}
        />
        <Location />
      </MemoryRouter>
    </TestIntlProvider>,
  );
}

beforeEach(() => {
  useServerStore.setState({ current: { slug: "acme" } } as never);
});
afterEach(() => {
  cleanup();
});

test("the ref's channel name is a button that closes the dialog and opens the channel", () => {
  let left = 0;
  renderBar(TASK, () => { left += 1; });

  assert.equal(screen.getByTestId("task-modal-bar-ref").textContent, "#video-production:#24");
  const link = screen.getByTestId("task-modal-bar-channel-link");
  assert.equal(link.tagName, "BUTTON");
  assert.equal(link.textContent, "#video-production");

  fireEvent.click(link);
  assert.equal(left, 1, "opening the channel leaves the dialog");
  assert.equal(screen.getByTestId("location").textContent, "/s/acme/channel/ch-video");
});

test("focus reaches the summary before the channel link, as the desktop bar reads (label, then the ref)", () => {
  // The head scrolled away: the label is the summary button, which pulls the head down.
  renderBar(TASK, () => {}, false);
  const summary = screen.getByTestId("task-modal-bar-summary");
  const link = screen.getByTestId("task-modal-bar-channel-link");
  assert.ok(summary.compareDocumentPosition(link) & Node.DOCUMENT_POSITION_FOLLOWING, "the summary leads the DOM, so Tab reaches it first");
});

test("a DM task's place is a link to the DM", () => {
  useChannelStore.setState({ dmChannels: [{ id: "dm-cody", name: "dm-cody", type: "dm", peerName: "cody" }] } as never);
  const dmTask = { ...TASK, channelId: "dm-cody", channelName: null, channelType: "dm" } as unknown as Task;
  let left = 0;
  renderBar(dmTask, () => { left += 1; });

  const link = screen.getByTestId("task-modal-bar-channel-link");
  assert.equal(link.textContent, "dm:@cody");
  assert.equal(screen.getByTestId("task-modal-bar-ref").textContent, "dm:@cody:#24");
  fireEvent.click(link);
  assert.equal(left, 1);
  assert.equal(screen.getByTestId("location").textContent, "/s/acme/dm/dm-cody");
});

test("a ref without its place (the DM's peer not loaded yet) is plain text", () => {
  useChannelStore.setState({ dmChannels: [] } as never);
  renderBar({ ...TASK, channelId: "dm-cody", channelName: null, channelType: "dm" } as unknown as Task, () => {});
  assert.ok(screen.queryByTestId("task-modal-bar-channel-link") === null, "no channel link without a place");
  assert.equal(screen.getByTestId("task-modal-bar-ref").textContent, "#24");
});

test("the pulled-down head's Back to the top closes the panel and scrolls the conversation to its start (#proj-mobile:e5d7dd27)", async () => {
  const events: string[] = [];
  renderBar(TASK, () => {}, false, {
    open: true,
    onOpenChange: (open) => events.push(open ? "open" : "close"),
    start: () => events.push("start"),
  });
  const top = await screen.findByTestId("task-head-pull-down-top");
  assert.equal(top.getAttribute("aria-label"), "Back to the top");
  fireEvent.click(top);
  assert.deepEqual(events, ["close", "start"]);
});

test("a task's source deleted for me (#proj-chat:#65): the store still holds it, but both source rows read the one muted line, without its author, words or time", () => {
  const source = {
    id: "msg-src", channelId: "ch-video", senderType: "user", senderId: "u2", senderName: "Lin Zhou",
    content: "the words I deleted", createdAt: "2026-11-28T09:15:00.000Z",
  } as unknown as Message;
  const task = { ...TASK, sourceMessageId: "msg-src", sourceRecorded: true } as unknown as Task;
  const renderSources = () => render(
    <TestIntlProvider>
      <MemoryRouter initialEntries={["/s/acme/tasks"]}>
        <TaskSourceProperty task={task} onLeave={() => {}} />
        <TaskSourceRow task={task} />
      </MemoryRouter>
    </TestIntlProvider>,
  );
  const assertHidden = (label: string) => {
    const rows = screen.getAllByTestId("task-modal-source");
    assert.equal(rows.length, 2, label);
    for (const row of rows) {
      const text = row.textContent ?? "";
      assert.ok(text.includes("You deleted this message (only for you)"), `${label}: ${text}`);
      assert.ok(!text.includes("the words I deleted"), `${label}: no words`);
      assert.ok(!text.includes("Lin Zhou"), `${label}: no author`);
    }
    assert.ok(screen.queryByTestId("task-modal-source-time") === null, `${label}: no time`);
  };
  try {
    useMessageStore.setState({ channelMessages: { "ch-video": [source] } } as never);
    renderSources();
    assert.ok((screen.getAllByTestId("task-modal-source")[0]?.textContent ?? "").includes("the words I deleted"), "shown before");
    cleanup();

    // Deleted for me on this device (waiting for its Undo, or sent).
    markHiddenForMe("msg-src");
    renderSources();
    assertHidden("hidden here");
    cleanup();

    // The server's placeholder after the next read.
    useLocalMessageDeletes.setState({ forEveryone: {}, hiddenForMe: {}, rowToast: {} });
    useMessageStore.setState({ channelMessages: { "ch-video": [{ id: "msg-src", channelId: "ch-video", createdAt: source.createdAt, hiddenForMe: true, content: "" }] } } as never);
    renderSources();
    assertHidden("the server's placeholder");
  } finally {
    useLocalMessageDeletes.setState({ forEveryone: {}, hiddenForMe: {}, rowToast: {} });
    useMessageStore.setState({ channelMessages: {} } as never);
  }
});
