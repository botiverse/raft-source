import assert from "node:assert/strict";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { AxiosError } from "axios";
import { useEffect } from "react";
import type { ReactNode } from "react";
import { MemoryRouter } from "react-router-dom";

import api from "../src/api/client";
import { registerTaskTabModule } from "../src/components/task/taskTab/taskTabModule";
import { TaskConversationBar, TaskTabContent, TaskTabToolRow } from "../src/components/task/TaskConversationDialog";
import { dismissTaskConversationDialog } from "../src/components/task/taskConversationDialogChunk";
import { useTaskTabSurface } from "../src/components/task/taskTab/taskTabSurfaceContext";
import { useTaskConversationModelContext } from "../src/components/task/useTaskConversationModel";
import { TaskSurfaceContext, useTaskSurfaceAnchor } from "../src/features/thread/taskSurface";
import type { TaskEscapeHandler } from "../src/features/thread/taskSurface";
import { createTaskTabSurface } from "../src/features/thread/taskTabSurface";
import { registerThreadTabModule } from "../src/features/thread/threadTab/threadTabModule";
import { applyChannelScopeChange, clearChannelAccessLost, markChannelUnavailable, resetChannelAccessLoss } from "../src/store/channelAccessLoss";
import { useChannelStore } from "../src/store/channelStore";
import type { Channel } from "../src/store/channelStore";
import { useServerStore } from "../src/store/serverStore";
import { applyTaskDeleted } from "../src/store/taskRealtimeSync";
import { useTaskStore } from "../src/store/taskStore";
import type { Task } from "../src/store/taskStore";
import { useThreadStore } from "../src/store/threadStore";
import type { FollowedThread } from "../src/store/threadStore";
import { isConversationShownRead, liveReplyUnread } from "../src/store/visibleConversations";
import type { TaskObjectRef } from "../src/workspace/openObject";
import { asTabId } from "../src/workspace/tabId";
import { tabKeyOf, tabModuleFor } from "../src/workspace/tabModule";
import type { TabModule, TabState } from "../src/workspace/tabModule";
import { TestIntlProvider } from "./helpers/intl";

// The task's tab module (components/task/taskTab/taskTabModule.tsx), registered by registerTaskTabModule (the shell's module list): one
// tab per task, its label and availability live from the stores, what's new read once on screen, the same task opened
// again re-landing on its message, and its own surface (a stable one: the joint bind runs once, however often the
// shell renders it). Its row is today's task bar without the ref and the way out.

const TASK = {
  id: "task-24",
  taskNumber: 24,
  title: "Cut the launch video",
  status: "in_progress",
  channelId: "ch-video",
  channelName: "video-production",
  channelType: "channel",
  conversationChannelId: "conv-24",
  sourceMessageId: null,
  hostMessageId: null,
  createdByType: "human",
  createdById: "u1",
} as unknown as Task;

const originalGet = api.get.bind(api);
const originalPost = api.post.bind(api);

// As the shell's moduleList.ts does.
registerTaskTabModule();
registerThreadTabModule();

function taskModule(): TabModule<"task"> {
  const module = tabModuleFor("task");
  assert.ok(module, "registerTaskTabModule registers it");
  return module;
}

function tabState(over: Partial<TabState<"task">> = {}, ref: Partial<TaskObjectRef> = {}): TabState<"task"> {
  return {
    tabId: asTabId("tab-1"),
    ref: { kind: "task", taskId: TASK.id, channelId: TASK.channelId, conversationChannelId: "conv-24", ...ref },
    openSeq: 1,
    beside: false,
    front: true,
    visible: true,
    paneFocused: true,
    maximized: false,
    layout: "wide",
    ...over,
  };
}

function Probe({ tab }: { tab: TabState<"task"> }) {
  const module = taskModule();
  const label = module.useLabel(tab);
  const availability = module.useAvailability(tab);
  const fresh = module.useNew?.(tab) ?? null;
  const anchor = useTaskSurfaceAnchor();
  const surface = useTaskTabSurface();
  return (
    <div
      data-testid="probe"
      data-shown={surface.isShown() ? "yes" : "no"}
      data-title={label.source === "object" ? label.title ?? "" : ""}
      data-prefix={label.source === "object" ? label.prefix ?? "" : ""}
      data-state={availability.state}
      data-new={fresh?.count ?? ""}
      data-nonce={anchor?.focusNonce ?? ""}
      data-focus={anchor?.focusedMessageId ?? ""}
    />
  );
}

function Tab({ tab, children }: { tab: TabState<"task">; children?: ReactNode }) {
  const { Provider } = taskModule();
  assert.ok(Provider);
  return (
    <TestIntlProvider>
      <MemoryRouter>
        <Provider tab={tab}>
          <Probe tab={tab} />
          {children}
        </Provider>
      </MemoryRouter>
    </TestIntlProvider>
  );
}

const probe = () => screen.getByTestId("probe");

beforeEach(() => {
  useServerStore.setState({ current: { id: "server-1", slug: "acme" }, serverEpoch: 1 } as never);
  // A channel's task list that never answers: the task is loading until a test says otherwise.
  api.get = (() => new Promise(() => {})) as typeof api.get;
});

afterEach(() => {
  cleanup();
  api.get = originalGet;
  api.post = originalPost;
  useTaskStore.setState(useTaskStore.getInitialState(), true);
  useThreadStore.setState(useThreadStore.getInitialState(), true);
  useServerStore.setState(useServerStore.getInitialState(), true);
  resetChannelAccessLoss();
  useChannelStore.setState(useChannelStore.getInitialState(), true);
});

test("one tab per task, a legacy one too, where the rules put it", () => {
  const module = taskModule();
  assert.equal(module.key(tabState().ref), "task-24");
  assert.equal(module.key(tabState({}, { focusedMessageId: "reply-1" }).ref), "task-24", "the message to land on is not identity");
  assert.equal(tabKeyOf(tabState().ref), "task:task-24");
  assert.equal(module.placeOpen, undefined, "no exception: a legacy task (ref.legacy) opens as a tab too");
  assert.equal(module.objectMenu, undefined, "the row draws its own ⋯");
});

test("the label is the task's ref and title, ready once the task is known", () => {
  useTaskStore.setState({ tasks: [TASK] });
  render(<Tab tab={tabState()} />);
  assert.equal(probe().dataset.title, "Cut the launch video");
  assert.equal(probe().dataset.prefix, "#video-production:#24");
  assert.equal(probe().dataset.state, "ready");
  act(() => {
    useTaskStore.setState({ tasks: [{ ...TASK, title: "Cut the teaser" }] });
  });
  assert.equal(probe().dataset.title, "Cut the teaser", "live");
});

test("loading while its channel's tasks load; unavailable once they came without it", () => {
  // A live event for another task built the channel's list from that one task (upsertTask): not a read of the list.
  useTaskStore.setState({ tasksByChannelId: { "ch-video": [{ ...TASK, id: "task-9", taskNumber: 9 } as unknown as Task] } });
  render(<Tab tab={tabState()} />);
  assert.equal(probe().dataset.state, "loading");
  assert.equal(probe().dataset.title, "");
  act(() => {
    useTaskStore.setState({ tasksByChannelId: { "ch-video": [] }, loadedByChannelId: { "ch-video": true }, loadingByChannelId: { "ch-video": false } });
  });
  assert.equal(probe().dataset.state, "unavailable");
  assert.equal(probe().dataset.title, "", "the tab never reveals a task it can't open");
});

test("a list read again keeps the tab as it is: no loading look while it reads", async () => {
  // A channel of its own: taskStore's in-flight list reads (module-level) outlive the store's reset.
  const channelId = "ch-reread";
  const task = { ...TASK, channelId } as unknown as Task;
  const tab = tabState({}, { channelId });
  useTaskStore.setState({ tasksByChannelId: { [channelId]: [] }, loadedByChannelId: { [channelId]: true }, loadingByChannelId: { [channelId]: false } });
  render(<Tab tab={tab} />);
  assert.equal(probe().dataset.state, "unavailable");
  let answer: (value: unknown) => void = () => {};
  api.get = (() => new Promise<unknown>((resolve) => { answer = resolve; })) as unknown as typeof api.get;
  let read: Promise<void> = Promise.resolve();
  act(() => { read = useTaskStore.getState().loadTasks(channelId); });
  assert.equal(useTaskStore.getState().loadingByChannelId[channelId], true, "the list is being read again");
  assert.equal(probe().dataset.state, "unavailable", "read once: not back to loading");
  await act(async () => {
    answer({ data: { tasks: [task] } });
    await read;
  });
  assert.equal(probe().dataset.state, "ready", "the new read has the task");
});

function failedList(status: number, channelId = "ch-video") {
  const gets: string[] = [];
  api.get = (async (url: string) => {
    gets.push(url);
    throw Object.assign(new Error("failed"), { response: { status } });
  }) as typeof api.get;
  useTaskStore.setState({ loadedByChannelId: { [channelId]: true }, loadingByChannelId: { [channelId]: false } });
  return gets;
}

test("a refused channel list (403) is the can't-open look", async () => {
  const gets = failedList(403);
  render(<Tab tab={tabState()} />);
  await act(async () => {});
  assert.deepEqual(gets, ["/tasks/channel/ch-video"], "asked once, why");
  assert.equal(probe().dataset.state, "unavailable");
});

test("a list that failed otherwise (5xx) offers Try again, which reads it again", async () => {
  // A channel of its own: taskStore's in-flight list reads (module-level) outlive the store's reset, and an earlier
  // test's never-answered read of ch-video would be the one loadTasks waits on.
  const gets = failedList(503, "ch-retry");
  const task = { ...TASK, channelId: "ch-retry" } as unknown as Task;
  const tab = tabState({}, { channelId: "ch-retry" });
  const availability: { current: unknown } = { current: null };
  function Capture({ tab }: { tab: TabState<"task"> }) {
    availability.current = taskModule().useAvailability(tab);
    return null;
  }
  render(<Tab tab={tab}><Capture tab={tab} /></Tab>);
  await act(async () => {});
  assert.equal(probe().dataset.state, "actionable");
  assert.deepEqual(gets, ["/tasks/channel/ch-retry"]);

  api.get = (async (url: string) => {
    gets.push(url);
    return { data: { tasks: [task] } };
  }) as typeof api.get;
  const state = availability.current as { state: string; view?: (props: { closeTab: () => void }) => ReactNode };
  assert.ok(state.view);
  render(<TestIntlProvider>{state.view({ closeTab: () => {} })}</TestIntlProvider>);
  fireEvent.click(screen.getByTestId("task-tab-list-retry"));
  // Asked why (an answer), then the list read again (loadTasks): a few turns of the microtask queue.
  await waitFor(() => assert.equal(probe().dataset.state, "ready"));
  assert.deepEqual(gets, ["/tasks/channel/ch-retry", "/tasks/channel/ch-retry", "/tasks/channel/ch-retry"], "asked why, then the list read again");
});

test("a followed row known only by the task is read too, once on screen", () => {
  useTaskStore.setState({ tasks: [{ ...TASK, conversationChannelId: null } as unknown as Task] });
  const cleared: string[] = [];
  useThreadStore.setState({
    followedThreads: [{ threadChannelId: "conv-elsewhere", parentMessageId: "", parentChannelId: "ch-video", conversationKind: "task", taskId: "task-24", unreadCount: 1 } as unknown as FollowedThread],
    clearThreadUnread: (threadChannelId: string) => { cleared.push(threadChannelId); },
  });
  render(<Tab tab={tabState({}, { conversationChannelId: undefined })} />);
  assert.equal(probe().dataset.new, "1");
  assert.deepEqual(cleared, ["conv-elsewhere"]);
});

test("a task deleted elsewhere is the unavailable look, its title gone", () => {
  useTaskStore.setState({ tasks: [TASK] });
  render(<Tab tab={tabState()} />);
  act(() => {
    applyTaskDeleted({ channelId: "ch-video", taskId: "task-24", conversationChannelId: "conv-24" });
  });
  assert.equal(probe().dataset.state, "unavailable");
  assert.equal(probe().dataset.title, "");
});

test("what's new counts while hidden and is read once the tab is on screen", () => {
  useTaskStore.setState({ tasks: [TASK] });
  const cleared: string[] = [];
  useThreadStore.setState({
    followedThreads: [{ threadChannelId: "conv-24", parentMessageId: "", parentChannelId: "ch-video", conversationKind: "task", taskId: "task-24", unreadCount: 3 } as unknown as FollowedThread],
    clearThreadUnread: (threadChannelId: string) => { cleared.push(threadChannelId); },
  });
  const view = render(<Tab tab={tabState({ visible: false, front: false })} />);
  assert.equal(probe().dataset.new, "3");
  assert.deepEqual(cleared, []);
  assert.equal(isConversationShownRead("conv-24"), false, "hidden: replies count");
  assert.equal(probe().dataset.shown, "no", "hidden: its body's read paths wait");
  view.rerender(<Tab tab={tabState({ visible: true })} />);
  assert.deepEqual(cleared, ["conv-24"]);
  assert.equal(isConversationShownRead("conv-24"), true, "on screen: replies are read");
  // The surface learns it before paint (a layout effect); the probe reads it on its next render.
  view.rerender(<Tab tab={tabState({ visible: true })} />);
  assert.equal(probe().dataset.shown, "yes");
});

test("a conversation bound while the tab is in front is known as hidden once the tab is behind another", async () => {
  // QA T6's registry side (the read that was saved anyway: taskTabHiddenLiveReply): the task had no conversation when
  // its tab opened; its first reply made one while the tab was in front.
  useTaskStore.setState({ tasks: [{ ...TASK, conversationChannelId: null } as unknown as Task] });
  const view = render(<Tab tab={tabState({}, { conversationChannelId: undefined })} />);
  act(() => {
    useTaskStore.setState({ tasks: [TASK] });
  });
  await waitFor(() => assert.equal(isConversationShownRead("conv-24"), true, "bound and in front: read"));
  view.rerender(<Tab tab={tabState({ visible: false, front: false }, { conversationChannelId: undefined })} />);
  assert.equal(isConversationShownRead("conv-24"), false, "behind another tab: not read");
  assert.equal(liveReplyUnread("conv-24", { senderType: "agent", senderId: "agent-1" }), "unread", "a reply counts");
});

test("its channel lost while open (removed from a private channel): the can't-open look without a reload; back once re-added", async () => {
  // QA T4. The task store keeps the task; the channel's access mark (channelAccessLoss) is what the app learns.
  useTaskStore.setState({ tasks: [TASK] });
  render(<Tab tab={tabState()} />);
  assert.equal(probe().dataset.state, "ready");
  api.get = (async (url: string) => {
    if (url === "/channels/ch-video") {
      throw new AxiosError("Forbidden", "ERR_BAD_REQUEST", undefined, undefined, {
        status: 403, statusText: "Forbidden", headers: {}, config: {} as never,
        data: { code: "channel_access_lost", error: "You do not have access to this channel" },
      });
    }
    return new Promise(() => {});
  }) as typeof api.get;
  // The removal reaches the client as a sync scope change; the server's refusal of the channel marks it lost.
  act(() => {
    applyChannelScopeChange("ch-video", "removed");
  });
  await waitFor(() => assert.equal(probe().dataset.state, "unavailable"));
  assert.equal(probe().dataset.title, "", "the tab no longer names the task");
  act(() => {
    clearChannelAccessLost("ch-video");
  });
  assert.equal(probe().dataset.state, "ready", "re-added: the tab opens again");
  assert.equal(probe().dataset.title, "Cut the launch video");
});

const PRIVATE_VIDEO = { id: "ch-video", name: "video-production", type: "private" } as unknown as Channel;

function refuseChannel(refused: () => boolean): string[] {
  const asked: string[] = [];
  api.get = (async (url: string) => {
    if (url !== "/channels/ch-video") return new Promise(() => {});
    asked.push(url);
    if (!refused()) return { data: PRIVATE_VIDEO };
    throw new AxiosError("Not found", "ERR_BAD_REQUEST", undefined, undefined, {
      status: 404, statusText: "Not Found", headers: {}, config: {} as never, data: { error: "Channel not found" },
    });
  }) as typeof api.get;
  return asked;
}

test("its channel's row gone from the person's list (a reload after a removal, no sync replay): the tab asks, and is unavailable", async () => {
  useTaskStore.setState({ tasks: [TASK] });
  useChannelStore.setState({ channels: [PRIVATE_VIDEO], loading: false });
  const asked = refuseChannel(() => true);
  render(<Tab tab={tabState()} />);
  assert.equal(probe().dataset.state, "ready");
  assert.deepEqual(asked, [], "listed: nothing asked");
  act(() => {
    useChannelStore.setState({ channels: [] });
  });
  await waitFor(() => assert.equal(probe().dataset.state, "unavailable"));
  assert.deepEqual(asked, ["/channels/ch-video"]);
});

test("a server switch emptying the lists is no removal: nothing asked, the tab as it was", async () => {
  useTaskStore.setState({ tasks: [TASK] });
  useChannelStore.setState({ channels: [PRIVATE_VIDEO], loading: false });
  const asked = refuseChannel(() => true);
  render(<Tab tab={tabState()} />);
  // The server reset (channelStore's registerServerReset): every list emptied, loading again.
  await act(async () => {
    useChannelStore.setState({ channels: [], loading: true });
    await Promise.resolve();
  });
  assert.deepEqual(asked, []);
  assert.equal(probe().dataset.state, "ready");
});

test("a mark that is over (re-added while away) clears when the tab comes on screen again", async () => {
  useTaskStore.setState({ tasks: [TASK] });
  markChannelUnavailable("ch-video");
  let refused = true;
  const asked = refuseChannel(() => refused);
  const view = render(<Tab tab={tabState({ visible: false, front: false })} />);
  assert.equal(probe().dataset.state, "unavailable");
  assert.deepEqual(asked, [], "hidden: nothing asked");
  refused = false;
  view.rerender(<Tab tab={tabState({ visible: true })} />);
  await waitFor(() => assert.equal(probe().dataset.state, "ready"));
  assert.deepEqual(asked, ["/channels/ch-video"]);
});

test("the same task opened again lands on its message again, named by openSeq", () => {
  useTaskStore.setState({ tasks: [TASK] });
  const view = render(<Tab tab={tabState({}, { focusedMessageId: "reply-1" })} />);
  assert.equal(probe().dataset.nonce, "1");
  assert.equal(probe().dataset.focus, "reply-1");
  view.rerender(<Tab tab={tabState({ openSeq: 2 }, { focusedMessageId: "reply-1" })} />);
  assert.equal(probe().dataset.nonce, "2");
  assert.equal(probe().dataset.focus, "reply-1");
  view.rerender(<Tab tab={tabState({ openSeq: 3 }, { focusedMessageId: "reply-7" })} />);
  assert.equal(probe().dataset.nonce, "3");
  assert.equal(probe().dataset.focus, "reply-7");
});

test("the joint task's bind runs once, however often the shell renders the tab", async () => {
  const joint = { ...TASK, channelType: "joint", conversationChannelId: "conv-canonical" } as unknown as Task;
  useTaskStore.setState({ tasks: [joint] });
  const posts: string[] = [];
  api.post = (async (url: string) => {
    posts.push(url);
    return { data: { conversationChannelId: "conv-local" } };
  }) as typeof api.post;
  const view = render(<Tab tab={tabState({}, { conversationChannelId: undefined })} />);
  for (let i = 0; i < 3; i += 1) view.rerender(<Tab tab={tabState({}, { conversationChannelId: undefined })} />);
  await act(async () => {});
  assert.deepEqual(posts, ["/tasks/task-24/conversation"]);
});

// The key the shell hands a tab's Escape handlers.
const escapeKey = () => new KeyboardEvent("keydown", { key: "Escape" });

function OpenProfile({ onStack }: { onStack: (stack: TaskEscapeHandler[]) => void }) {
  const surface = useTaskTabSurface();
  const model = useTaskConversationModelContext();
  // As the tab's Content does with the shell's registerEscape.
  useEffect(() => {
    const stack: TaskEscapeHandler[] = [];
    onStack(stack);
    return surface.attachEscape((handler) => {
      stack.push(handler);
      return () => {
        stack.splice(stack.indexOf(handler), 1);
      };
    });
  }, [onStack, surface]);
  return (
    <button type="button" data-testid="open-profile" data-open={model?.profiles.profile ? "yes" : "no"} onClick={() => model?.profiles.open("agent", "agent-1")}>
      open
    </button>
  );
}

test("a profile open in the tab closes on the tab's Escape, never through the dialog's slot", () => {
  useTaskStore.setState({ tasks: [TASK] });
  let stack: TaskEscapeHandler[] = [];
  render(<Tab tab={tabState()}><OpenProfile onStack={(next) => { stack = next; }} /></Tab>);
  fireEvent.click(screen.getByTestId("open-profile"));
  assert.equal(screen.getByTestId("open-profile").dataset.open, "yes");
  assert.equal(stack.length, 1);

  // The dialog's Escape (MainLayout) closes the dialog: the tab's profile is not its first answer.
  useThreadStore.setState({ taskModal: { parentMessageId: null, taskId: "task-other", parentChannelId: "ch-video", threadChannelId: null, serverSlug: "acme", focusedMessageId: null, focusNonce: 0, loading: false, error: null } });
  act(() => dismissTaskConversationDialog());
  assert.equal(useThreadStore.getState().taskModal, null);
  assert.equal(screen.getByTestId("open-profile").dataset.open, "yes");

  let handled = false;
  act(() => { handled = stack[stack.length - 1]?.(escapeKey()) ?? false; });
  assert.equal(handled, true);
  assert.equal(screen.getByTestId("open-profile").dataset.open, "no");
  assert.equal(stack.length, 0, "a closed profile is no layer");
});

function renderBar({ inTab, mobile = false, headInView = true, panel, task = TASK }: {
  inTab: boolean;
  task?: Task;
  mobile?: boolean;
  headInView?: boolean;
  panel?: { open: boolean; onOpenChange: (open: boolean) => void };
}, surface = createTaskTabSurface({ taskId: TASK.id, parentChannelId: TASK.channelId }, 1, "acme")) {
  return render(
    <TestIntlProvider>
      <MemoryRouter>
        <TaskSurfaceContext value={surface}>
          <TaskConversationBar
            task={task}
            conversationChannelId={null}
            onClose={() => {}}
            onLeave={() => {}}
            mobile={mobile}
            inTab={inTab}
            searchCommandRef={{ current: null }}
            startCommandRef={{ current: null }}
            headInView={headInView}
            headPanelOpen={panel?.open ?? false}
            onHeadPanelOpenChange={panel?.onOpenChange ?? (() => {})}
            onOpenProfile={() => {}}
          />
        </TaskSurfaceContext>
      </MemoryRouter>
    </TestIntlProvider>,
  );
}

test("the tab's row is the task bar without the ref and the way out", () => {
  renderBar({ inTab: true });
  assert.ok(screen.getByTestId("task-modal-bar-label"));
  assert.ok(screen.queryByTestId("task-modal-bar-ref") === null, "the ref is the tab's label");
  assert.ok(screen.queryByTestId("task-modal-close") === null, "the tab has its own ×");
  cleanup();
  renderBar({ inTab: true, mobile: true });
  assert.ok(screen.queryByTestId("task-modal-mobile-back") === null);
  cleanup();
  renderBar({ inTab: false });
  assert.ok(screen.getByTestId("task-modal-bar-ref"), "the dialog's bar is unchanged");
  assert.ok(screen.getByTestId("task-modal-close"));
});

test("the pulled-down head closes on the tab's Escape", () => {
  const surface = createTaskTabSurface({ taskId: TASK.id, parentChannelId: TASK.channelId }, 1, "acme");
  const stack: TaskEscapeHandler[] = [];
  surface.attachEscape((handler) => {
    stack.push(handler);
    return () => {
      stack.splice(stack.indexOf(handler), 1);
    };
  });
  const changes: boolean[] = [];
  renderBar({ inTab: true, headInView: false, panel: { open: true, onOpenChange: (open) => changes.push(open) } }, surface);
  assert.equal(stack.length, 1);
  let handled = false;
  act(() => { handled = stack[0]?.(escapeKey()) ?? false; });
  assert.equal(handled, true);
  assert.deepEqual(changes, [false]);
});

// A legacy task (the old task list: no message, no conversation, and none is made for it), in its own channel: the
// channel list a test leaves in flight survives the store's reset (taskStore's inFlightChannelLoads).
const LEGACY = {
  ...TASK,
  id: "task-legacy-3",
  taskNumber: 3,
  title: "Old list item",
  status: "todo",
  channelId: "ch-legacy",
  channelName: "old-board",
  conversationChannelId: null,
  isLegacy: true,
} as unknown as Task;

async function overflowItems() {
  await act(async () => {
    fireEvent.click(screen.getByTestId("task-overflow-trigger"));
  });
  await screen.findByTestId("task-overflow-menu");
}

test("a legacy task's row has no Follow (it would ask for a conversation); the dialog's bar is unchanged", async () => {
  renderBar({ inTab: true, task: LEGACY });
  await overflowItems();
  assert.ok(screen.queryByTestId("task-overflow-follow-action") === null, "no Follow");
  assert.ok(screen.queryByTestId("task-overflow-search") === null, "no Search in Task");
  assert.ok(screen.getByTestId("task-overflow-view-in-channel"), "View in Channel, as for any task");
  cleanup();
  renderBar({ inTab: true });
  await overflowItems();
  assert.ok(screen.getByTestId("task-overflow-follow-action"), "a task v2 task's row keeps Follow");
  cleanup();
  renderBar({ inTab: false, task: LEGACY });
  await overflowItems();
  assert.ok(screen.getByTestId("task-overflow-follow-action"), "the dialog's bar is not changed");
});

test("a legacy task opens as a tab: its row, its head and one line, no discussion, nothing asked of the server for one", async () => {
  const gets: string[] = [];
  const posts: string[] = [];
  api.get = ((url: string) => {
    gets.push(url);
    return new Promise(() => {});
  }) as typeof api.get;
  api.post = ((url: string) => {
    posts.push(url);
    return new Promise(() => {});
  }) as typeof api.post;
  useTaskStore.setState({ tasks: [LEGACY] });
  const tab = tabState({}, { taskId: LEGACY.id, channelId: LEGACY.channelId, conversationChannelId: undefined, legacy: true });
  render(
    <Tab tab={tab}>
      <TaskTabToolRow tab={tab} handFocus={() => {}} />
      <TaskTabContent tab={tab} registerEscape={() => () => {}} forwardEscape={() => {}} focusPane={() => {}} />
    </Tab>,
  );
  assert.equal(probe().dataset.state, "ready");
  assert.equal(probe().dataset.title, "Old list item");
  assert.equal(probe().dataset.prefix, "#old-board:#3");
  assert.equal(probe().dataset.new, "", "nothing new: no conversation");
  assert.ok(screen.getByTestId("task-modal-bar-label"), "the row is the task bar");
  assert.ok(await screen.findByText("This task is from the old task list and has no discussion"));
  assert.ok(screen.getByTestId("task-conversation-head"), "today's head");
  assert.ok(screen.queryByTestId("task-conversation-empty") === null, "not the empty discussion of a task v2 task");
  assert.ok(screen.queryByRole("textbox") === null, "no composer");
  assert.ok(screen.queryByText("History") === null, "no History: the server has none for a legacy task");
  assert.ok(!gets.some((url) => url.includes("/history")), "no history read");
  assert.ok(!posts.some((url) => url.includes("/conversation")), "no conversation asked for");
});

/** What the tab's body decides from: whether its task is (still) legacy, and the conversation bound on its surface. */
function ModelProbe() {
  const model = useTaskConversationModelContext();
  return <div data-testid="model" data-legacy={model?.task?.isLegacy ? "yes" : "no"} data-conversation={model?.conversationChannelId ?? ""} />;
}

test("a status change gives a legacy task a conversation: its tab then reads as any task's, Follow back", async () => {
  const legacy = { ...LEGACY, id: "task-legacy-9", taskNumber: 9, channelId: "ch-legacy-flip" } as unknown as Task;
  useTaskStore.setState({ tasks: [legacy] });
  const tab = tabState({}, { taskId: legacy.id, channelId: legacy.channelId, conversationChannelId: undefined, legacy: true });
  render(
    <Tab tab={tab}>
      <TaskTabToolRow tab={tab} handFocus={() => {}} />
      <ModelProbe />
    </Tab>,
  );
  assert.equal(screen.getByTestId("model").dataset.legacy, "yes");
  assert.equal(screen.getByTestId("model").dataset.conversation, "");

  // The server's task:updated after the write, while the tab is open: the task has its conversation, no longer legacy.
  act(() => {
    useTaskStore.getState().upsertTask({ ...legacy, status: "in_progress", isLegacy: false, conversationChannelId: "conv-legacy-9" } as Task);
  });
  assert.equal(screen.getByTestId("model").dataset.legacy, "no", "the body shows the discussion (TaskTabContent's `legacy`)");
  await waitFor(() => assert.equal(screen.getByTestId("model").dataset.conversation, "conv-legacy-9", "the conversation is bound"));
  await overflowItems();
  assert.ok(screen.getByTestId("task-overflow-follow-action"), "Follow is back");
});

// ---------------------------------------------------------------- the thread tab: the same channel access

// The thread's tab module (features/thread/threadTab/threadTabModule.tsx) reads its channel's access as the task tab
// does (workspace/tabChannelAccess.ts; QA F4, #proj-workspace:#493): removed from a private channel, a thread tab shows
// the one can't-open look, live and after a reload; it never goes on showing the replies it had.

const PRIVATE_THREAD_CHANNEL = { id: "ch-private", name: "launch-private", type: "private" } as unknown as Channel;

function threadModule(): TabModule<"thread"> {
  const module = tabModuleFor("thread");
  assert.ok(module, "registerThreadTabModule registers it");
  return module;
}

function threadTabState(): TabState<"thread"> {
  return {
    tabId: asTabId("tab-thread"),
    ref: { kind: "thread", parentMessageId: "msg-root", channelId: PRIVATE_THREAD_CHANNEL.id, threadChannelId: "th-root" },
    openSeq: 1,
    beside: false,
    front: true,
    visible: true,
    paneFocused: true,
    maximized: false,
    layout: "wide",
  };
}

function ThreadProbe({ tab }: { tab: TabState<"thread"> }) {
  const availability = threadModule().useAvailability(tab);
  return <div data-testid="thread-probe" data-state={availability.state} />;
}

function ThreadTab({ tab }: { tab: TabState<"thread"> }) {
  const { Provider } = threadModule();
  assert.ok(Provider);
  return (
    <TestIntlProvider>
      <MemoryRouter>
        <Provider tab={tab}>
          <ThreadProbe tab={tab} />
        </Provider>
      </MemoryRouter>
    </TestIntlProvider>
  );
}

const threadState = () => screen.getByTestId("thread-probe").dataset.state;

/** `GET /channels/ch-private` refused (403, as for an ex-member); every other read never answers. */
function refuseThreadChannel(): string[] {
  const asked: string[] = [];
  api.get = (async (url: string) => {
    if (url !== `/channels/${PRIVATE_THREAD_CHANNEL.id}`) return new Promise(() => {});
    asked.push(url);
    throw new AxiosError("Forbidden", "ERR_BAD_REQUEST", undefined, undefined, {
      status: 403, statusText: "Forbidden", headers: {}, config: {} as never,
      data: { code: "channel_access_lost", error: "You do not have access to this channel" },
    });
  }) as typeof api.get;
  return asked;
}

test("a thread tab removed from its private channel while open: the can't-open look without a reload; back once re-added", async () => {
  useChannelStore.setState({ channels: [PRIVATE_THREAD_CHANNEL], loading: false });
  refuseThreadChannel();
  render(<ThreadTab tab={threadTabState()} />);
  assert.equal(threadState(), "ready");
  // The removal reaches the client as a sync scope change; the server's refusal of the channel marks it lost.
  act(() => {
    applyChannelScopeChange(PRIVATE_THREAD_CHANNEL.id, "removed");
  });
  await waitFor(() => assert.equal(threadState(), "unavailable"));
  act(() => {
    clearChannelAccessLost(PRIVATE_THREAD_CHANNEL.id);
  });
  assert.equal(threadState(), "ready", "re-added: the tab opens again");
});

test("a thread tab whose channel's row is gone from the list (a reload of the list after a removal): it asks, and is unavailable", async () => {
  useChannelStore.setState({ channels: [PRIVATE_THREAD_CHANNEL], loading: false });
  const asked = refuseThreadChannel();
  render(<ThreadTab tab={threadTabState()} />);
  assert.deepEqual(asked, [], "listed: nothing asked");
  act(() => {
    useChannelStore.setState({ channels: [] });
  });
  await waitFor(() => assert.equal(threadState(), "unavailable"));
  assert.deepEqual(asked, [`/channels/${PRIVATE_THREAD_CHANNEL.id}`]);
});

test("a thread tab opened after a reload on a channel the loaded list doesn't have: it asks once, and is unavailable", async () => {
  useChannelStore.setState({ channels: [], loading: true });
  const asked = refuseThreadChannel();
  render(<ThreadTab tab={threadTabState()} />);
  assert.deepEqual(asked, [], "the list still loading: nothing asked");
  act(() => {
    useChannelStore.setState({ loading: false });
  });
  await waitFor(() => assert.equal(threadState(), "unavailable"));
  assert.deepEqual(asked, [`/channels/${PRIVATE_THREAD_CHANNEL.id}`]);
});
