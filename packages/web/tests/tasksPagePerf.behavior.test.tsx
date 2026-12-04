import "./helpers/domSetup";
import "./helpers/installResizeObserver";
import assert from "node:assert/strict";
import { act, cleanup, fireEvent, render, waitFor } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { vi } from "vitest";

vi.mock("../src/api/socket", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/api/socket")>();
  const socket = { on: () => socket, off: () => socket, emit: () => socket, connected: false };
  return {
    ...actual,
    getSocket: () => socket,
    connectSocket: () => {},
    disconnectSocket: () => {},
  };
});

const { default: api } = await import("../src/api/client");
const { __resetBootTimingForTest, markBootMilestone, startBootTiming } = await import("../src/boot/bootTiming");
const { __resetDeferredUiForTest, afterFirstScreen, armFirstScreenGate } = await import("../src/boot/deferredUi");
const { useAuthStore } = await import("../src/store/authStore");
const { useServerStore } = await import("../src/store/serverStore");
const { useTaskStore } = await import("../src/store/taskStore");
const { useTasksPageStore } = await import("../src/store/tasksPageStore");
const { default: TaskChipList } = await import("../src/components/task/TaskChipList");
const { TasksPage } = await import("../src/components/task/tasksPage/TasksPage");
const { lanePageSizeFor, LANE_PAGE_SIZE, SUMMARY_LANE_PAGE_SIZE } = await import("../src/components/task/tasksPage/tasksPageModel");
const { TasksPageShownContext } = await import("../src/components/task/tasksPage/tasksPageShown");
const { TestIntlProvider } = await import("./helpers/intl");
import type { Task } from "../src/store/taskStore";

function makeTask(id: string, num: number): Task {
  const now = "2026-11-23T12:00:00.000Z";
  return {
    id,
    messageId: `msg-${id}`,
    channelId: "ch-1",
    channelName: "general",
    channelType: "channel",
    taskNumber: num,
    title: `Task ${num}`,
    description: null,
    status: "todo",
    createdByType: "user",
    createdById: "user-2",
    createdByName: "Bob",
    claimedByType: "user",
    claimedById: "user-2",
    claimedByName: "Bob",
    claimedAt: now,
    completedAt: null,
    createdAt: now,
    updatedAt: now,
    lastActivityAt: now,
    activityAt: now,
    revision: 1,
    isLegacy: false,
    source: "tasks",
    sourceMessageId: null,
    sourceRecorded: false,
    conversationReplyCount: 0,
  };
}

const originalApiGet = api.get;

afterEach(() => {
  cleanup();
  api.get = originalApiGet;
  __resetBootTimingForTest();
  __resetDeferredUiForTest();
  useTasksPageStore.getState().reset();
  useTaskStore.setState({ serverTasks: [], liveRevision: 0 });
});

test("lanePageSizeFor uses 40 rows for summary list lanes and 20 for full board lanes", () => {
  assert.equal(LANE_PAGE_SIZE, 20);
  assert.equal(SUMMARY_LANE_PAGE_SIZE, 40);
  assert.equal(lanePageSizeFor("summary"), 40);
  assert.equal(lanePageSizeFor("full"), 20);
});

test("TaskChipList memoizes existing rows when appending a new page", () => {
  const page1 = [makeTask("t-1", 1), makeTask("t-2", 2)];
  const page2 = [...page1, makeTask("t-3", 3)];
  const renderCounts = new Map<string, number>();
  const renderTime = (task: Task) => {
    renderCounts.set(task.id, (renderCounts.get(task.id) ?? 0) + 1);
    return <span>1m</span>;
  };
  const onOpenTask = () => {};
  const selection = {
    selecting: false,
    isSelected: () => false,
    onSelect: () => {},
  };

  const { rerender } = render(
    <TestIntlProvider>
      <TaskChipList
        tasks={page1}
        onOpenTask={onOpenTask}
        variant="page"
        showChannel
        showAssignee
        renderTime={renderTime}
        selection={selection}
      />
    </TestIntlProvider>,
  );
  assert.equal(renderCounts.get("t-1"), 1);
  assert.equal(renderCounts.get("t-2"), 1);

  rerender(
    <TestIntlProvider>
      <TaskChipList
        tasks={page2}
        onOpenTask={onOpenTask}
        variant="page"
        showChannel
        showAssignee
        renderTime={renderTime}
        selection={selection}
      />
    </TestIntlProvider>,
  );

  assert.equal(renderCounts.get("t-1"), 1, "existing row t-1 must not re-render when page 2 appends");
  assert.equal(renderCounts.get("t-2"), 1, "existing row t-2 must not re-render when page 2 appends");
  assert.equal(renderCounts.get("t-3"), 1, "newly appended row t-3 renders once");
});

test("SelectableTaskRow defers mounting Base UI Checkbox until hover, focus, or selection", () => {
  const tasks = [makeTask("t-1", 1), makeTask("t-2", 2)];
  const selectedIds: string[] = [];
  const onSelect = (task: Task) => {
    selectedIds.push(task.id);
  };
  const { container, getAllByTestId, rerender } = render(
    <TestIntlProvider>
      <TaskChipList
        tasks={tasks}
        onOpenTask={() => {}}
        variant="page"
        selection={{ selecting: false, isSelected: () => false, onSelect }}
      />
    </TestIntlProvider>,
  );

  // Idle rows expose accessible checkboxes without mounting Base UI Checkbox indicators.
  assert.equal(container.querySelectorAll('[data-slot="message-multi-select-checkbox"]').length, 0);
  const boxes = getAllByTestId("tasks-page-row-select");
  assert.equal(boxes.length, 2);
  assert.equal(boxes[0]!.getAttribute("role"), "checkbox");
  assert.equal(boxes[0]!.getAttribute("aria-checked"), "false");

  // Hovering a row mounts the real raft-ui checkbox for that row only.
  fireEvent.pointerEnter(getAllByTestId("tasks-page-row")[0]!);
  assert.equal(container.querySelectorAll('[data-slot="message-multi-select-checkbox"]').length, 1);

  // Clicking the deferred checkbox on row 2 directly invokes onSelect.
  fireEvent.click(getAllByTestId("tasks-page-row-select")[1]!);
  assert.deepEqual(selectedIds, ["t-2"]);

  // Entering select mode mounts the real raft-ui checkbox on every row.
  rerender(
    <TestIntlProvider>
      <TaskChipList
        tasks={tasks}
        onOpenTask={() => {}}
        variant="page"
        selection={{ selecting: true, isSelected: (id) => id === "t-2", onSelect }}
      />
    </TestIntlProvider>,
  );
  assert.equal(container.querySelectorAll('[data-slot="message-multi-select-checkbox"]').length, 2);
});

test("TasksPage fetches list rows in parallel with counts, opens first-screen gate, keeps doneSince across tab switch, and skips empty refetch on liveRevision", async () => {
  useAuthStore.setState({ user: { id: "user-1", name: "artea", displayName: "Artea" } as never });
  useServerStore.setState({ current: { id: "srv-1", slug: "acme", name: "Acme", role: "owner" } as never });
  __resetDeferredUiForTest();
  armFirstScreenGate();

  const bootEvents: Array<Record<string, unknown>> = [];
  __resetBootTimingForTest((_name, attrs) => {
    bootEvents.push(attrs);
  });
  startBootTiming({ pathname: "/s/acme/tasks", search: "?tab=all" });
  markBootMilestone("frame");
  assert.equal(bootEvents.length, 0, "direct /tasks boot must not report content_ms at frame before data settles");

  let firstScreenOpened = false;
  afterFirstScreen(() => { firstScreenOpened = true; });

  const requestedUrls: string[] = [];
  const pendingCountsResolvers: Array<() => void> = [];
  const task1 = makeTask("t-100", 100);

  api.get = vi.fn((url: string) => {
    requestedUrls.push(url);
    if (url.startsWith("/tasks/server/counts")) {
      const isMine = url.includes("relation=");
      return new Promise((resolve) => {
        pendingCountsResolvers.push(() => resolve({
          data: {
            counts: isMine
              ? { backlog: 0, todo: 0, in_progress: 0, done: 0, closed: 0 }
              : { backlog: 0, todo: 1, in_progress: 0, done: 0, closed: 0 },
            relations: { assigned_to_me: 0, created_by_me: 0, from_my_message: 0 },
          },
        }));
      });
    }
    if (url.startsWith("/tasks/server?")) {
      const isMine = url.includes("relation=");
      return Promise.resolve({
        data: { tasks: isMine ? [] : [task1], next_cursor: null },
      });
    }
    return Promise.resolve({ data: {} });
  }) as typeof api.get;

  const { getByTestId } = render(
    <TestIntlProvider>
      <MemoryRouter initialEntries={["/s/acme/tasks?tab=all"]}>
        <TasksPageShownContext.Provider value={true}>
          <TasksPage />
        </TasksPageShownContext.Provider>
      </MemoryRouter>
    </TestIntlProvider>,
  );

  // Even BEFORE any /tasks/server/counts resolves, /tasks/server? must already have fired in parallel.
  await waitFor(() => {
    assert.ok(
      requestedUrls.some((u) => u.startsWith("/tasks/server?")),
      `expected /tasks/server? to start in parallel with counts, got: ${requestedUrls.join(", ")}`,
    );
  });
  // Rows render immediately without waiting for counts.
  await waitFor(() => {
    assert.ok(getByTestId("tasks-page-list-all"));
  });
  // First-screen gate opens and boot_timing reports real content_ms once initial data settles.
  await waitFor(() => {
    assert.equal(firstScreenOpened, true, "TasksPage must open first-screen gate after initial load settles");
    assert.equal(bootEvents.length, 1, "TasksPage must report slock.web.boot_timing once initial data settles");
  });
  assert.equal(bootEvents[0]!.landing, "tasks");
  assert.equal(typeof bootEvents[0]!.content_ms, "number");

  // Resolve initial counts.
  await act(async () => {
    for (const resolve of pendingCountsResolvers.splice(0)) resolve();
    await new Promise((r) => setTimeout(r, 20));
  });

  const countsBeforeSwitch = requestedUrls.filter((u) => u.startsWith("/tasks/server/counts")).length;
  // Switch to 我的 and back to 全部: doneSince must stay stable so mineUnfiltered counts are NOT re-requested.
  fireEvent.click(getByTestId("tasks-page-tab-mine"));
  await new Promise((r) => setTimeout(r, 20));
  const countsAfterMine = requestedUrls.filter((u) => u.startsWith("/tasks/server/counts")).length;
  assert.equal(countsAfterMine, countsBeforeSwitch, "switching to 我的 must not regenerate doneSince or re-fetch counts");

  // Trigger a liveRevision bump while on empty 我的: empty lanes (count === 0) must NOT fire spurious list fetches.
  const listCallsBeforeLive = requestedUrls.filter((u) => u.startsWith("/tasks/server?")).length;
  await act(async () => {
    useTaskStore.setState((s) => ({ liveRevision: s.liveRevision + 1 }));
    await new Promise((r) => setTimeout(r, 20));
  });
  const listCallsAfterLive = requestedUrls.filter((u) => u.startsWith("/tasks/server?")).length;
  assert.equal(listCallsAfterLive, listCallsBeforeLive, "liveRevision bump must not refetch 0-count lanes");
});

test("TasksPage bundles unfiltered 全部 and 我的 counts into 1 /tasks/server/counts?mine_done_since request when server supports mine", async () => {
  useAuthStore.setState({ user: { id: "user-1", name: "artea", displayName: "Artea" } as never });
  useServerStore.setState({ current: { id: "srv-1", slug: "acme", name: "Acme", role: "owner" } as never });

  const requestedUrls: string[] = [];
  const task1 = makeTask("t-200", 200);
  api.get = vi.fn((url: string) => {
    requestedUrls.push(url);
    if (url.startsWith("/tasks/server/counts")) {
      return Promise.resolve({
        data: {
          counts: { backlog: 1, todo: 2, in_progress: 3, done: 4, closed: 0 },
          relations: { assigned_to_me: 2, created_by_me: 1, from_my_message: 1 },
          mine: { assigned: 2, created: 1, from_my_message: 2 },
        },
      });
    }
    if (url.startsWith("/tasks/server?")) {
      return Promise.resolve({ data: { tasks: [task1], next_cursor: null } });
    }
    return Promise.resolve({ data: {} });
  }) as typeof api.get;

  const { getByTestId } = render(
    <TestIntlProvider>
      <MemoryRouter initialEntries={["/s/acme/tasks?tab=all"]}>
        <TasksPageShownContext.Provider value={true}>
          <TasksPage />
        </TasksPageShownContext.Provider>
      </MemoryRouter>
    </TestIntlProvider>,
  );

  await waitFor(() => {
    assert.equal(getByTestId("tasks-page-total").textContent, "10");
  });
  await new Promise((r) => setTimeout(r, 20));

  const countUrls = requestedUrls.filter((u) => u.startsWith("/tasks/server/counts"));
  assert.equal(countUrls.length, 1, `expected 1 bundled counts request, got: ${countUrls.join(", ")}`);
  assert.ok(countUrls[0]!.includes("mine_done_since="), `expected mine_done_since param, got: ${countUrls[0]}`);
  assert.ok(getByTestId("tasks-page-tab-mine").textContent?.includes("5"), "mine tab badge reflects mine.assigned + created + from_my_message");

  // Switching to 我的 reuses the bundled counts with 0 additional /counts requests.
  fireEvent.click(getByTestId("tasks-page-tab-mine"));
  await waitFor(() => {
    assert.equal(getByTestId("tasks-page-total").textContent, "5");
  });
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(
    requestedUrls.filter((u) => u.startsWith("/tasks/server/counts")).length,
    1,
    "switching to 我的 must not issue additional /counts requests",
  );
});

test("LoadMoreSentinel defers 500px look-ahead fetch when scroll container overflows at scrollTop=0 until user scrolls", async () => {
  const { LoadMoreSentinel } = await import("../src/components/task/tasksPage/LoadMoreSentinel");
  const OriginalIO = globalThis.IntersectionObserver;
  let callback: IntersectionObserverCallback | null = null;
  globalThis.IntersectionObserver = class FakeIntersectionObserver {
    constructor(cb: IntersectionObserverCallback) { callback = cb; }
    observe() {}
    unobserve() {}
    disconnect() {}
    takeRecords() { return []; }
    root = null;
    rootMargin = "";
    thresholds = [];
  } as unknown as typeof IntersectionObserver;

  try {
    const root = document.createElement("div");
    let scrollTop = 0;
    let clientHeight = 948;
    let scrollHeight = 1403;
    Object.defineProperty(root, "scrollTop", { get: () => scrollTop, set: (v: number) => { scrollTop = v; }, configurable: true });
    Object.defineProperty(root, "clientHeight", { get: () => clientHeight, configurable: true });
    Object.defineProperty(root, "scrollHeight", { get: () => scrollHeight, configurable: true });
    const rootRef = { current: root };

    let loadCalls = 0;
    const { rerender } = render(
      <TestIntlProvider>
        <LoadMoreSentinel onLoadMore={() => { loadCalls += 1; }} loading={false} failed={false} rootRef={rootRef} testId="sentinel" />
      </TestIntlProvider>,
    );

    // Idle at top on 1080p screen (1403 > 948 + 64): intersection must NOT fire page 2 yet.
    callback?.([{ isIntersecting: true } as IntersectionObserverEntry], {} as IntersectionObserver);
    assert.equal(loadCalls, 0, "must not auto-fetch page 2 while idle at scrollTop=0 with overflowing content");

    // As soon as the user scrolls even a few pixels, the deferred look-ahead fires immediately.
    scrollTop = 12;
    fireEvent.scroll(root);
    assert.equal(loadCalls, 1, "must fetch page 2 as soon as user starts scrolling");

    // Short list / 4K viewport where rows do NOT overflow the fold (1403 <= 1600 + 64): fires immediately at scrollTop=0.
    scrollTop = 0;
    clientHeight = 1600;
    scrollHeight = 1403;
    rerender(
      <TestIntlProvider>
        <LoadMoreSentinel onLoadMore={() => { loadCalls += 1; }} loading={true} failed={false} rootRef={rootRef} testId="sentinel" />
      </TestIntlProvider>,
    );
    rerender(
      <TestIntlProvider>
        <LoadMoreSentinel onLoadMore={() => { loadCalls += 1; }} loading={false} failed={false} rootRef={rootRef} testId="sentinel" />
      </TestIntlProvider>,
    );
    callback?.([{ isIntersecting: true } as IntersectionObserverEntry], {} as IntersectionObserver);
    assert.equal(loadCalls, 2, "must auto-fill when initial page does not fill viewport");
  } finally {
    globalThis.IntersectionObserver = OriginalIO;
  }
});
