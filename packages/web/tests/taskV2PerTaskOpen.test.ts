// Task v2: a `#channel:#7` ref to any non-legacy task opens its task dialog,
// keyed by the task: a task made the v2 way (its `messageId` is only the task
// id, a compatibility fallback, so opening it as a message thread would land
// on a message that does not exist) and a pre-v2 task alike (its conversation
// is created on its first send). A legacy orphan keeps the read-only panel.

import assert from "node:assert/strict";
import { vi } from "vitest";

import api from "../src/api/client";
import type { Task } from "../src/store/taskStore";
import { useThreadStore } from "../src/store/threadStore";
import { useLegacyTaskPanelStore } from "../src/store/legacyTaskPanelStore";
import { useTaskStore } from "../src/store/taskStore";
import { openTaskByChannelNumber } from "../src/utils/openTaskRef";
import type { OpenTaskRefDeps } from "../src/utils/openTaskRef";
import "../src/components/task/openTaskObject";

const slot = vi.hoisted(() => ({ conversations: [] as string[], legacy: [] as string[] }));
vi.mock("../src/store/threadStore", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/store/threadStore")>();
  return {
    ...actual,
    openTaskConversationSlot: (request: Parameters<typeof actual.openTaskConversationSlot>[0]) => {
      slot.conversations.push(request.taskId);
      actual.openTaskConversationSlot(request);
    },
  };
});
vi.mock("../src/store/legacyTaskPanelStore", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/store/legacyTaskPanelStore")>();
  return {
    ...actual,
    openLegacyTaskPanel: (task: Parameters<typeof actual.openLegacyTaskPanel>[0]) => {
      slot.legacy.push(task.id);
      actual.openLegacyTaskPanel(task);
    },
  };
});
import { formatTaskConversationParam } from "../src/utils/taskConversation";

const CHANNEL_ID = "channel-1";
const originalGet = api.get.bind(api);
const initialThreadState = useThreadStore.getState();

const initialLegacyPanelState = useLegacyTaskPanelStore.getState();
const initialTaskState = useTaskStore.getState();

afterEach(() => {
  api.get = originalGet;
  useThreadStore.setState(initialThreadState, true);
  useLegacyTaskPanelStore.setState(initialLegacyPanelState, true);
  useTaskStore.setState(initialTaskState, true);
});

function makeTask(overrides: Partial<Task> & Pick<Task, "id">): Task {
  return {
    messageId: overrides.id,
    channelId: CHANNEL_ID,
    channelType: "channel",
    taskNumber: 7,
    title: "Ship it",
    status: "todo",
    createdById: "user-1",
    createdByType: "user",
    createdAt: "2026-10-01T00:00:00.000Z",
    updatedAt: "2026-10-01T00:00:00.000Z",
    ...overrides,
  };
}

// The shapes the server's enrichTaskRows sends.
const v2WithConversation = makeTask({
  id: "task-v2", messageId: "task-v2", hostMessageId: null, sourceMessageId: "source-1",
  conversationAnchored: true, conversationChannelId: "conv-1", isLegacy: false,
});
const v2Lazy = makeTask({
  id: "task-lazy", messageId: "task-lazy", hostMessageId: null, sourceMessageId: null,
  conversationAnchored: true, conversationChannelId: null, isLegacy: false,
});
const preV2 = makeTask({
  id: "task-old", messageId: "host-1", hostMessageId: "host-1", sourceMessageId: "host-1",
  conversationAnchored: false, conversationChannelId: null, isLegacy: false,
});
const legacyOrphan = makeTask({ id: "task-legacy", messageId: "task-legacy", isLegacy: true });
// An older server's DTO: none of the task v2 fields.
const oldServerShape = makeTask({ id: "task-older", messageId: "host-3" });

function recordingDeps() {
  const calls = { conversations: [] as string[], legacy: [] as string[], tabs: [] as string[] };
  const deps: OpenTaskRefDeps = {
    closeProfile: () => {},
    toChannelTasks: (channelId) => { calls.tabs.push(channelId); },
  };
  // Every task opens through openObject (the task's opener): recorded at the dialog slot's and the legacy panel's writes.
  slot.conversations = calls.conversations;
  slot.legacy = calls.legacy;
  return { calls, deps };
}

function serveTask(task: Task): string[] {
  const urls: string[] = [];
  api.get = (async (url: string) => {
    urls.push(url);
    return { data: { task } };
  }) as typeof api.get;
  return urls;
}

test("a `#channel:#7` ref to a v2 task opens the task dialog keyed by the task, not a thread on its id", async () => {
  const urls = serveTask(v2WithConversation);
  const { calls, deps } = recordingDeps();

  await openTaskByChannelNumber(deps, CHANNEL_ID, 7);

  assert.deepEqual(urls, [`/tasks/channel/${CHANNEL_ID}/number/7`]);
  assert.deepEqual(calls.conversations, ["task-v2"]);
  const slot = useThreadStore.getState().taskModal;
  assert.equal(slot?.taskId, "task-v2");
  assert.equal(slot?.parentMessageId, null);
  assert.equal(slot?.parentChannelId, CHANNEL_ID);
  assert.equal(slot?.threadChannelId, "conv-1");
  // The slot's deep link (main window and pop-out) is the task-keyed form.
  assert.equal(formatTaskConversationParam(slot?.parentChannelId ?? "", slot?.taskId ?? ""), `${CHANNEL_ID}:task:task-v2`);
});

test("a ref to a v2 task with no conversation yet opens its (empty) dialog", async () => {
  serveTask(v2Lazy);
  const { calls, deps } = recordingDeps();

  await openTaskByChannelNumber(deps, CHANNEL_ID, 7);

  assert.deepEqual(calls.conversations, ["task-lazy"]);
  assert.equal(useThreadStore.getState().taskModal?.threadChannelId, null);
});

test("a pre-v2 task opens its dialog; a legacy orphan keeps the read-only panel", async () => {
  for (const task of [preV2, oldServerShape]) {
    serveTask(task);
    const { calls, deps } = recordingDeps();
    await openTaskByChannelNumber(deps, CHANNEL_ID, 7);
    assert.deepEqual(calls.conversations, [task.id], task.id);
  }

  serveTask(legacyOrphan);
  // Its channel's list holds it (the panel shows the whole task; one not held yet is read with that list first).
  useTaskStore.setState({ tasksByChannelId: { [CHANNEL_ID]: [legacyOrphan] } });
  const { calls, deps } = recordingDeps();
  await openTaskByChannelNumber(deps, CHANNEL_ID, 7);
  assert.deepEqual(calls.legacy, ["task-legacy"]);
  assert.deepEqual(calls.tabs, [CHANNEL_ID]);
  assert.deepEqual(calls.conversations, []);
});
