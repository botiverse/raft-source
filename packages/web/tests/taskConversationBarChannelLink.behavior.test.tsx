import assert from "node:assert/strict";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { MemoryRouter, useLocation } from "react-router-dom";

import { TaskConversationBar } from "../src/components/task/TaskConversationDialog";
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

function renderBar(task: Task, onLeave: () => void, headInView = true) {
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
          headInView={headInView}
          headPanelOpen={false}
          onHeadPanelOpenChange={() => {}}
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
