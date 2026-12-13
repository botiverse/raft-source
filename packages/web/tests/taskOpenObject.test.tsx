// Every way of opening a task goes through openObject (#proj-workspace:#474):
// the task's opener (components/task/openTaskObject.ts) opens the task dialog
// with the same arguments today's call sites passed, with workspace_tabs_v0
// off and on (Phase 1: no shell yet, so on is today's open too), and the
// address's `?task=<ch>:task:<id>` opens it in both states.
import assert from "node:assert/strict";
import { act, renderHook } from "@testing-library/react";
import { afterEach, beforeEach, test, vi } from "vitest";

const flags = vi.hoisted(() => ({ tabsOn: false }));
// The dialog slot's write, recorded and still done (the store's state is what the dialog reads).
vi.mock("../src/store/threadStore", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/store/threadStore")>();
  return { ...actual, openTaskConversationSlot: vi.fn(actual.openTaskConversationSlot) };
});
vi.mock("../src/store/serverFeatureFlags", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/store/serverFeatureFlags")>();
  return {
    ...actual,
    readServerFeatureFlag: (serverId: string | undefined, key: string) =>
      key === actual.WORKSPACE_TABS_FLAG_KEY ? flags.tabsOn : actual.readServerFeatureFlag(serverId, key),
  };
});

import { taskObjectRef, taskObjectRefOf } from "../src/components/task/openTaskObject";
import { useOpenTask } from "../src/components/task/useOpenTask";
import { syncRightPanelStoresFromSearch } from "../src/components/layout/rightPanelUrlSync";
import { useLegacyTaskPanelStore } from "../src/store/legacyTaskPanelStore";
import { useProfileStore } from "../src/store/profileStore";
import { useTaskStore } from "../src/store/taskStore";
import type { Task } from "../src/store/taskStore";
import { openTaskConversationSlot, useThreadStore } from "../src/store/threadStore";
import { openObject } from "../src/workspace/openObject";
import { isWorkspaceTabsOn } from "../src/workspace/workspaceTabsFlag";

const initialThreadState = useThreadStore.getState();
const initialTaskState = useTaskStore.getState();

function makeTask(overrides: Partial<Task> & Pick<Task, "id">): Task {
  return {
    messageId: overrides.id,
    channelId: "ch-1",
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

const v2 = makeTask({ id: "task-7", conversationChannelId: "conv-7", conversationAnchored: true, isLegacy: false });
const joint = makeTask({ id: "task-j", channelType: "joint", conversationChannelId: "conv-canonical", isLegacy: false });
const legacy = makeTask({ id: "task-legacy", isLegacy: true });

const openTaskConversation = vi.mocked(openTaskConversationSlot);
let closeProfile: ReturnType<typeof vi.fn>;
let closeLegacyTask: ReturnType<typeof vi.fn>;

beforeEach(() => {
  useThreadStore.setState(initialThreadState, true);
  useTaskStore.setState(initialTaskState, true);
  openTaskConversation.mockClear();
  closeProfile = vi.fn();
  closeLegacyTask = vi.fn();
  useProfileStore.setState({ closeProfile } as never);
  useLegacyTaskPanelStore.setState({ task: null, closeLegacyTask } as never);
});

afterEach(() => {
  vi.clearAllMocks();
  flags.tabsOn = false;
});

for (const tabsOn of [false, true]) {
  const state = tabsOn ? "on" : "off";

  test(`tabs ${state}: from a message or a panel, the dialog opens and a profile / legacy panel over the slot closes`, () => {
    flags.tabsOn = tabsOn;
    assert.equal(isWorkspaceTabsOn(), tabsOn);
    for (const from of ["conversation", "panel"] as const) {
      openTaskConversation.mockClear();
      closeProfile.mockClear();
      assert.equal(openObject(taskObjectRefOf(v2), { from }), true);
      assert.deepEqual(openTaskConversation.mock.calls[0]?.[0], {
        taskId: "task-7", parentChannelId: "ch-1", conversationChannelId: "conv-7", focusedMessageId: null,
      });
      assert.equal(closeProfile.mock.calls.length, 1, from);
    }
    assert.equal(useThreadStore.getState().taskModal?.taskId, "task-7");
  });

  test(`tabs ${state}: a list row opens the dialog only, focused where the row says`, () => {
    flags.tabsOn = tabsOn;
    for (const list of ["activity", "search", "tasks"] as const) {
      openTaskConversation.mockClear();
      openObject(taskObjectRef({ taskId: "task-7", channelId: "ch-1", conversationChannelId: "conv-7", focusedMessageId: "m-3" }), { from: "list", list });
      assert.deepEqual(openTaskConversation.mock.calls[0]?.[0], {
        taskId: "task-7", parentChannelId: "ch-1", conversationChannelId: "conv-7", focusedMessageId: "m-3",
      }, list);
    }
    assert.equal(closeProfile.mock.calls.length, 0, "a list's surface does its own closing");
    assert.equal(closeLegacyTask.mock.calls.length, 0);
  });

  test(`tabs ${state}: the address's ?task=<ch>:task:<id> opens the task's dialog, on the message it names`, () => {
    flags.tabsOn = tabsOn;
    syncRightPanelStoresFromSearch("?task=ch-1:task:task-7&msg=m-9");
    const call = openTaskConversation.mock.calls[0]?.[0] as { taskId: string; parentChannelId: string; focusedMessageId: string | null } | undefined;
    assert.equal(call?.taskId, "task-7");
    assert.equal(call?.parentChannelId, "ch-1");
    assert.equal(call?.focusedMessageId, "m-9");
    assert.equal(useThreadStore.getState().taskModal?.taskId, "task-7");
  });
}

test("a joint channel's task leaves its conversation to the dialog (the canonical id is not the local one)", () => {
  assert.equal(taskObjectRefOf(joint).conversationChannelId, undefined);
  openObject(taskObjectRefOf(joint), { from: "conversation" });
  assert.equal((openTaskConversation.mock.calls[0]?.[0] as { conversationChannelId: string | null }).conversationChannelId, null);
});

test("a task's ref carries only what is known: no empty conversation or focus", () => {
  assert.deepEqual(taskObjectRef({ taskId: "t", channelId: "c", conversationChannelId: null, focusedMessageId: null }), {
    kind: "task", taskId: "t", channelId: "c",
  });
});

test("useOpenTask: a v2 task opens its dialog, a legacy orphan its read-only panel, both through openObject", () => {
  const closeThread = vi.fn();
  useThreadStore.setState({ closeThread } as never);
  useTaskStore.setState({ tasksByChannelId: { "ch-1": [v2, legacy] } });
  const { result } = renderHook(() => useOpenTask("panel"));

  act(() => result.current(v2));
  assert.equal(openTaskConversation.mock.calls.length, 1);
  assert.equal(useLegacyTaskPanelStore.getState().task, null);

  act(() => result.current(legacy));
  assert.equal(openTaskConversation.mock.calls.length, 1, "a legacy orphan has no conversation to open");
  assert.equal(useLegacyTaskPanelStore.getState().task, legacy);
  assert.equal(closeThread.mock.calls.length, 1, "the side thread over the slot closes, as before");
  assert.equal(closeProfile.mock.calls.length, 2);
});

test("a legacy orphan the app does not hold yet (a resolved #7) is read with its channel's list, then opened", async () => {
  useTaskStore.setState({ tasksByChannelId: {}, serverTasks: [], tasks: [] });
  const loadTasks = vi.fn(async (channelId: string) => {
    useTaskStore.setState({ tasksByChannelId: { [channelId]: [legacy] } });
  });
  useTaskStore.setState({ loadTasks } as never);

  assert.equal(openObject(taskObjectRefOf(legacy), { from: "conversation" }), true);
  assert.deepEqual(loadTasks.mock.calls[0], ["ch-1"]);
  assert.equal(useLegacyTaskPanelStore.getState().task, null, "not before its list is read");
  await Promise.resolve();
  await Promise.resolve();
  assert.equal(useLegacyTaskPanelStore.getState().task, legacy);
});

test("the address's ?legacyTask=<ch>:<id> opens the legacy panel through openObject, closing nothing", () => {
  useTaskStore.setState({ tasksByChannelId: { "ch-1": [legacy] } });
  syncRightPanelStoresFromSearch("?legacyTask=ch-1:task-legacy");
  assert.equal(useLegacyTaskPanelStore.getState().task, legacy);
  assert.equal(closeProfile.mock.calls.length, 0);
});

test("a legacy orphan's ref says so; a v2 task's does not", () => {
  assert.equal(taskObjectRefOf(legacy).legacy, true);
  assert.equal("legacy" in taskObjectRefOf(v2), false);
});

// The funnel is held by the app lint (no-restricted-imports in .oxlintrc.json):
// the two writes that show a task are module functions only the opener may
// import, not store actions any holder of the store's state could call.
test("showing a task is not a store action", () => {
  assert.equal("openTaskConversation" in useThreadStore.getState(), false);
  assert.equal("openLegacyTask" in useLegacyTaskPanelStore.getState(), false);
});
