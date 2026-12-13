import "./helpers/domSetup";
import "./helpers/installResizeObserver";
import assert from "node:assert/strict";
import { act, cleanup, fireEvent, render, renderHook, waitFor } from "@testing-library/react";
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

const toasts = vi.hoisted(() => [] as Array<{ title: unknown; type?: unknown }>);
vi.mock("../src/components/toastBridge", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/components/toastBridge")>()),
  showToast: (toast: { title: unknown; type?: unknown }) => {
    toasts.push(toast);
    return null;
  },
}));

const { default: api } = await import("../src/api/client");
const { __resetBootTimingForTest, markBootMilestone, startBootTiming } = await import("../src/boot/bootTiming");
const { __resetDeferredUiForTest, afterFirstScreen, armFirstScreenGate } = await import("../src/boot/deferredUi");
const { useAuthStore } = await import("../src/store/authStore");
const { useServerStore } = await import("../src/store/serverStore");
const { useTaskStore } = await import("../src/store/taskStore");
const { useChannelStore } = await import("../src/store/channelStore");
const { default: TaskCard } = await import("../src/components/task/TaskCard");
const { useTasksPageStore } = await import("../src/store/tasksPageStore");
const { default: TaskChipList } = await import("../src/components/task/TaskChipList");
const { TasksPage } = await import("../src/components/task/tasksPage/TasksPage");
const { lanePageSizeFor, LANE_PAGE_SIZE, SUMMARY_LANE_PAGE_SIZE } = await import("../src/components/task/tasksPage/tasksPageModel");
const { TasksPageShownContext } = await import("../src/components/task/tasksPage/tasksPageShown");
const { TestIntlProvider } = await import("./helpers/intl");
const { TaskDndProvider, TaskDragOverlay } = await import("@botiverse/raft-ui");
const { BoardColumn } = await import("../src/components/task/TasksPanel");
const { useTaskBoardDrag } = await import("../src/components/task/useTaskBoardDrag");
const { MOVE_IN_FLIGHT_CAP_MS, moveTaskOptimistically, resetTaskMovesInFlightForTest, useTaskMovesInFlight } = await import("../src/components/task/taskBoardOptimisticMove");
const { BoardColumnCards } = await import("../src/components/task/BoardColumnCards");
const { layOutTimelinesInDomTests } = await import("./helpers/timelineRowsInDomTests");
import type { Task, TaskStatus } from "../src/store/taskStore";
import type { TaskBoardOwnMove } from "../src/components/task/useTaskBoardDrag";
import type { Channel } from "../src/store/channelStore";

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
  // A board move a test left unanswered must not hold the next test's columns.
  resetTaskMovesInFlightForTest();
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

  // On a touch screen an idle row has no box gutter and starts at the row's inset; with a mouse the gutter stays
  // (jsdom has no media queries: the cell's state attribute and the gutter's / button's variant classes carry it).
  const assertTouchGutter = (rowIndex: number, shown: boolean) => {
    const row = getAllByTestId("tasks-page-row")[rowIndex]!;
    assert.equal(row.hasAttribute("data-selecting"), shown, `row ${rowIndex} data-selecting`);
    assert.ok(row.classList.contains("group/select"));
    const gutter = row.querySelector<HTMLElement>("[data-select-gutter]")!;
    for (const token of ["pl-3", "md:pointer-fine:pl-2", "pointer-coarse:hidden", "pointer-coarse:group-data-[selecting]/select:flex"]) {
      assert.ok(gutter.classList.contains(token), `gutter has ${token}`);
    }
    const button = row.querySelector<HTMLElement>('[data-testid="message-task-chip"]')!;
    for (const token of ["pl-2", "pointer-coarse:pl-[var(--compact-row-inset,0.75rem)]", "pointer-coarse:group-data-[selecting]/select:pl-2"]) {
      assert.ok(button.classList.contains(token), `row button has ${token}`);
    }
  };
  assertTouchGutter(0, false);
  assertTouchGutter(1, false);

  // Hovering a row mounts the real raft-ui checkbox for that row only; it is not selecting, so its touch gutter stays off.
  fireEvent.pointerEnter(getAllByTestId("tasks-page-row")[0]!);
  assert.equal(container.querySelectorAll('[data-slot="message-multi-select-checkbox"]').length, 1);
  assertTouchGutter(0, false);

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
  // Selecting (a long press on touch): every row has its gutter.
  assertTouchGutter(0, true);
  assertTouchGutter(1, true);

  // A selected row keeps its gutter even outside selecting; the others don't.
  rerender(
    <TestIntlProvider>
      <TaskChipList
        tasks={tasks}
        onOpenTask={() => {}}
        variant="page"
        selection={{ selecting: false, isSelected: (id) => id === "t-2", onSelect }}
      />
    </TestIntlProvider>,
  );
  assertTouchGutter(0, false);
  assertTouchGutter(1, true);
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

test("TasksPageToolbar holds the filters' order and Clear all while a filter menu is open, and settles both on close", async () => {
  useAuthStore.setState({ user: { id: "user-1", name: "artea", displayName: "Artea" } as never });
  const { TasksPageToolbar } = await import("../src/components/task/tasksPage/TasksPageToolbar");
  const { mergedMessages } = await import("../src/i18n/messages");
  const { DEFAULT_LOCALE } = await import("../src/i18n/locale");
  const messages = mergedMessages(DEFAULT_LOCALE);
  const { useState } = await import("react");
  const noop = () => {};
  function Harness() {
    const [assignees, setAssignees] = useState<string[]>([]);
    const filters = { query: "", channelIds: [], statuses: [], creators: [], assignees } as never;
    return (
      <TasksPageToolbar
        tab="all" onTabChange={noop} tabCounts={{ mine: 0, all: 0 }} query="" onQueryChange={noop}
        filters={filters} setChannelIds={noop} setStatuses={noop} setCreators={noop} setAssignees={setAssignees}
        onClearFilters={() => setAssignees([])} sort="activity" onSortChange={noop} view="list" onViewChange={noop}
        onNewTask={noop} className=""
      />
    );
  }
  const { getByTestId, queryByTestId, getByRole } = render(<TestIntlProvider><Harness /></TestIntlProvider>);
  const chipOrder = () => Array.from(getByTestId("tasks-page-filters").querySelectorAll("[data-slot=tag-filter]"))
    .map((el) => el.getAttribute("data-testid"));
  const trigger = (key: string) => getByTestId(`tasks-page-filter-${key}-trigger`);
  // The trigger's name lists the filter's values (Raft DS › TagFilter); unset it is the filter's name.
  const assigneeName = () => trigger("assignee").getAttribute("aria-label") ?? "";
  const before = ["tasks-page-filter-channel", "tasks-page-filter-status", "tasks-page-filter-creator", "tasks-page-filter-assignee"];
  assert.deepEqual(chipOrder(), before);

  fireEvent.click(trigger("assignee"));
  const unassigned = await waitFor(() => getByRole("option", { name: messages["task.filter.unassigned"] }));
  fireEvent.click(unassigned);
  await waitFor(() => assert.match(assigneeName(), /^Assignee: Unassigned$/));
  assert.deepEqual(chipOrder(), before, "an open menu keeps every chip where it stands");
  assert.ok(queryByTestId("tasks-page-clear-filters") === null, "Clear all waits for the menu to close");

  // A second value in the same open menu still moves nothing.
  fireEvent.click(getByRole("option", { name: messages["task.filter.assignedToMe"] }));
  await waitFor(() => assert.match(assigneeName(), /^Assignee: Unassigned, Assigned to me$/));
  assert.deepEqual(chipOrder(), before);
  assert.ok(queryByTestId("tasks-page-clear-filters") === null, "Clear all absent");

  // Escape closes it: the applied chip leads and Clear all shows, in the same update.
  fireEvent.keyDown(document.activeElement ?? document.body, { key: "Escape" });
  await waitFor(() => assert.equal(chipOrder()[0], "tasks-page-filter-assignee"));
  assert.ok(getByTestId("tasks-page-clear-filters"));

  // Emptying the chip in a reopened menu keeps it first and Clear all shown until the menu closes.
  fireEvent.click(trigger("assignee"));
  fireEvent.click(await waitFor(() => getByRole("option", { name: messages["task.filter.unassigned"] })));
  fireEvent.click(getByRole("option", { name: messages["task.filter.assignedToMe"] }));
  await waitFor(() => assert.equal(assigneeName(), "Assignee"));
  assert.equal(chipOrder()[0], "tasks-page-filter-assignee");
  assert.ok(getByTestId("tasks-page-clear-filters"));
  // Pressing another chip (open A, then open B): A closes, B opens, and nothing moves until B closes too.
  const channel = trigger("channel");
  fireEvent.pointerDown(channel);
  fireEvent.mouseDown(channel);
  fireEvent.pointerUp(channel);
  fireEvent.mouseUp(channel);
  fireEvent.click(channel);
  await waitFor(() => assert.equal(channel.getAttribute("aria-expanded"), "true"));
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(chipOrder()[0], "tasks-page-filter-assignee", "B's menu open: still held");
  assert.ok(getByTestId("tasks-page-clear-filters"));
  fireEvent.keyDown(document.activeElement ?? document.body, { key: "Escape" });
  await waitFor(() => assert.deepEqual(chipOrder(), before));
  assert.ok(queryByTestId("tasks-page-clear-filters") === null, "Clear all goes once nothing is applied and no menu is open");

  // A press outside closes a menu too, and the chips settle once that press is over.
  fireEvent.click(trigger("assignee"));
  fireEvent.click(await waitFor(() => getByRole("option", { name: messages["task.filter.unassigned"] })));
  await waitFor(() => assert.match(assigneeName(), /^Assignee: Unassigned$/));
  assert.deepEqual(chipOrder(), before);
  fireEvent.pointerDown(document.body);
  fireEvent.mouseDown(document.body);
  fireEvent.pointerUp(document.body);
  fireEvent.mouseUp(document.body);
  fireEvent.click(document.body);
  await waitFor(() => assert.equal(chipOrder()[0], "tasks-page-filter-assignee"));
  assert.ok(getByTestId("tasks-page-clear-filters"));

  // A menu that closes in the middle of a press (a touch closes it before the tap's click) holds until that press is
  // over, so the tap is not taken by a chip that moved under the finger.
  fireEvent.click(trigger("assignee"));
  fireEvent.click(await waitFor(() => getByRole("option", { name: messages["task.filter.unassigned"] })));
  await waitFor(() => assert.equal(assigneeName(), "Assignee"));
  fireEvent.pointerDown(document.body);
  fireEvent.keyDown(document.activeElement ?? document.body, { key: "Escape" });
  await waitFor(() => assert.equal(trigger("assignee").getAttribute("aria-expanded"), "false"));
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(chipOrder()[0], "tasks-page-filter-assignee", "held while the press is under way");
  assert.ok(getByTestId("tasks-page-clear-filters"));
  fireEvent.pointerUp(document.body);
  fireEvent.click(document.body);
  await waitFor(() => assert.deepEqual(chipOrder(), before));
  assert.ok(queryByTestId("tasks-page-clear-filters") === null, "settled once the press is over");
});

test("TasksPageToolbar's filters are TagFilters: a tag per value, the trigger naming every value with the list mark", async () => {
  useAuthStore.setState({ user: { id: "user-1", name: "artea", displayName: "Artea" } as never });
  useServerStore.setState({ members: [
    { userId: "user-1", name: "artea", displayName: "Artea" },
    { userId: "user-2", name: "kbot", displayName: "Kirby" },
  ] as never });
  useChannelStore.setState({ channels: [
    { id: "ch-a", name: "design", type: "channel", joined: true },
    { id: "ch-b", name: "ops", type: "channel", joined: true },
  ] as Channel[], dmChannels: [] });
  const { TasksPageToolbar } = await import("../src/components/task/tasksPage/TasksPageToolbar");
  const { mergedMessages } = await import("../src/i18n/messages");
  const { DEFAULT_LOCALE } = await import("../src/i18n/locale");
  const messages = mergedMessages(DEFAULT_LOCALE);
  const noop = () => {};
  const filters = {
    query: "", channelIds: ["ch-a", "ch-b"], statuses: ["todo", "in_progress"],
    creators: ["user:user-1", "user:user-2"], assignees: ["unassigned", "user:user-1"],
  } as never;
  try {
    const { getByTestId, getByRole, queryByRole, queryByPlaceholderText } = render(
      <TestIntlProvider>
        <TasksPageToolbar
          tab="all" onTabChange={noop} tabCounts={{ mine: 0, all: 0 }} query="" onQueryChange={noop}
          filters={filters} setChannelIds={noop} setStatuses={noop} setCreators={noop} setAssignees={noop}
          onClearFilters={noop} sort="activity" onSortChange={noop} view="list" onViewChange={noop}
          onNewTask={noop} className=""
        />
      </TestIntlProvider>,
    );
    const name = (key: string) => getByTestId(`tasks-page-filter-${key}-trigger`).getAttribute("aria-label");
    // Every value, joined by the catalog's list mark, never "and"; a shortcut's value says its own word, not a name.
    assert.equal(name("channel"), "Channels & DMs: #design, #ops");
    assert.equal(name("status"), `Status: ${messages["task.status.todo"]}, ${messages["task.status.inProgress"]}`);
    assert.equal(name("creator"), "Creator: Created by me, Kirby");
    assert.equal(name("assignee"), "Assignee: Unassigned, Assigned to me");
    // jsdom has no layout, so each shows its first tag (+N for the rest); its × names it.
    assert.ok(getByRole("button", { name: "Remove #design" }));
    assert.ok(getByRole("button", { name: `Remove ${messages["task.status.todo"]}` }));
    assert.ok(getByRole("button", { name: "Remove Created by me" }));
    assert.ok(getByRole("button", { name: "Remove Unassigned" }));
    // Its clear × names its filter.
    assert.ok(getByRole("button", { name: "Clear Assignee" }));
    assert.ok(getByRole("button", { name: "Clear Status" }));
    for (const key of ["channel", "status", "creator", "assignee"]) {
      assert.ok(getByTestId(`tasks-page-filter-${key}`).hasAttribute("data-active"), `${key} applied keeps itself in view`);
    }

    // Status, five fixed values: no search, each row its status.
    fireEvent.click(getByTestId("tasks-page-filter-status-trigger"));
    await waitFor(() => getByRole("option", { name: messages["task.status.backlog"] }));
    assert.ok(queryByPlaceholderText(messages["ui.tagFilter.searchPlaceholder"]) === null, "status has no search");
    fireEvent.keyDown(document.activeElement ?? document.body, { key: "Escape" });

    // Creator: "Created by me" leads, and the viewer is not also a person in the list.
    fireEvent.click(getByTestId("tasks-page-filter-creator-trigger"));
    await waitFor(() => getByRole("option", { name: "Created by me" }));
    assert.ok(queryByPlaceholderText(messages["ui.tagFilter.searchPlaceholder"]), "people are searched");
    assert.ok(getByRole("option", { name: "Kirby" }));
    assert.ok(queryByRole("option", { name: "Artea" }) === null, "the viewer is only the shortcut");

    // A person is found by name or @handle, with or without the @; the viewer finds "Created by me" by their own name.
    const searchBox = queryByPlaceholderText(messages["ui.tagFilter.searchPlaceholder"])!;
    for (const text of ["@kbot", "kbot", "kir"]) {
      fireEvent.change(searchBox, { target: { value: text } });
      await waitFor(() => assert.ok(queryByRole("option", { name: "Kirby" }), `"${text}" finds Kirby`));
      assert.ok(queryByRole("option", { name: "Created by me" }) === null, `"${text}" is not the viewer`);
    }
    for (const text of ["Artea", "@artea"]) {
      fireEvent.change(searchBox, { target: { value: text } });
      await waitFor(() => assert.ok(queryByRole("option", { name: "Created by me" }), `"${text}" finds the me row`));
      assert.ok(queryByRole("option", { name: "Kirby" }) === null, `"${text}" is not Kirby`);
    }
  } finally {
    cleanup();
    useServerStore.setState({ members: [] as never });
    useChannelStore.setState({ channels: [], dmChannels: [] });
  }
});

// --- Board drag and drop (useTaskBoardDrag, BoardColumn, BoardColumnCards) ---

function boardDragHook(tasks: () => Task[], currentUserId = "user-2") {
  return renderHook(() => useTaskBoardDrag({ tasks: tasks(), currentUserId, canManageServer: false }), {
    wrapper: ({ children }) => <TestIntlProvider>{children}</TestIntlProvider>,
  });
}

function storedTask(id: string): Task {
  return useTaskStore.getState().serverTasks.find((task) => task.id === id)!;
}

test("a board drop moves the card at once, to the top of its new column, and back if the server refuses", async () => {
  toasts.length = 0;
  const originalUpdate = useTaskStore.getState().updateTaskStatus;
  const task = makeTask("t-1", 1);
  useTaskStore.setState({ serverTasks: [task] });
  const writes: Array<{ statusWhenCalled: TaskStatus; settle: (ok: boolean) => void }> = [];
  useTaskStore.setState({
    updateTaskStatus: (_channelId, taskId) => new Promise<void>((resolve, reject) => {
      // The write reads the task as it was (an unassigned To-do to In progress is a claim): before the card moves.
      writes.push({ statusWhenCalled: storedTask(taskId).status, settle: (ok) => (ok ? resolve() : reject(new Error("409"))) });
    }),
  });
  const consoleError = vi.spyOn(console, "error").mockImplementation(() => {});
  try {
    const { result } = boardDragHook(() => useTaskStore.getState().serverTasks);
    const inFlight = renderHook(() => useTaskMovesInFlight());
    let move!: Promise<void>;
    act(() => {
      move = result.current.handleMove({ activeId: "t-1", overId: "task-status:in_progress", overData: { status: "in_progress" }, placement: "before" });
    });
    assert.equal(writes.length, 1);
    assert.equal(writes[0]!.statusWhenCalled, "todo", "the write chooses its path from the task before the move");
    const moved = storedTask("t-1");
    assert.equal(moved.status, "in_progress", "the card is in its new column before the server answers");
    assert.equal(moved.activityAt, undefined, "the server's activity time replaces the optimistic one outright");
    assert.ok(Date.parse(moved.lastActivityAt!) > Date.parse(task.activityAt!), "its activity time is now: the top of an activity-sorted column");
    assert.deepEqual(result.current.ownMoveRef.current, { taskId: "t-1", status: "in_progress" }, "the new column is told to show the person's own move");
    assert.equal(inFlight.result.current, true, "the columns don't re-read against the old counts meanwhile");
    assert.equal(useTaskStore.getState().liveRevision, 0, "the counts are not read again before the server writes the move");

    await act(async () => {
      writes[0]!.settle(false);
      await move;
    });
    const back = storedTask("t-1");
    assert.equal(back.status, "todo", "a refused move puts the card back");
    assert.deepEqual(toasts.map((toast) => toast.type), ["error"], "and says so: the card moved back for a reason");
    assert.equal(back.activityAt, task.activityAt);
    assert.equal(back.lastActivityAt, task.lastActivityAt);
    assert.equal(inFlight.result.current, false);
    assert.equal(result.current.ownMoveRef.current, null, "a refused move is not shown: the card is not chased home");

    act(() => {
      move = result.current.handleMove({ activeId: "t-1", overId: "task-status:done", overData: { status: "done" }, placement: "before" });
    });
    assert.deepEqual(result.current.ownMoveRef.current, { taskId: "t-1", status: "done" });
    // No column here shows the card: past the next frames it is not chased later (a re-read, a column unfolded).
    await new Promise<void>((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))));
    assert.equal(result.current.ownMoveRef.current, null, "a move no column showed at once is not revealed later");
    // The person's own scroll, press or key on the board leaves a card not shown yet where it lands.
    result.current.ownMoveRef.current = { taskId: "t-1", status: "done" };
    act(() => result.current.cancelRevealProps.onWheelCapture());
    assert.equal(result.current.ownMoveRef.current, null, "the person's own scroll cancels the reveal");
    await act(async () => {
      writes[1]!.settle(true);
      await move;
    });
    assert.equal(storedTask("t-1").status, "done", "an accepted move stays");
    assert.equal(toasts.length, 1, "an accepted move says nothing more");
    assert.equal(inFlight.result.current, false, "an accepted move settles");
    assert.equal(useTaskStore.getState().liveRevision, 1, "and the counts are read again, without waiting for the realtime echo");

    // Backlog asks why first: the card stays home meanwhile.
    act(() => {
      void result.current.handleMove({ activeId: "t-1", overId: "task-status:backlog", overData: { status: "backlog" }, placement: "before" });
    });
    assert.equal(storedTask("t-1").status, "done");
    assert.equal(writes.length, 2);
  } finally {
    consoleError.mockRestore();
    useTaskStore.setState({ updateTaskStatus: originalUpdate });
  }
});

test("the drag preview shows the status of the column it is over, only while that column takes the card", () => {
  const task = makeTask("t-1", 1);
  const lockedTask = { ...makeTask("t-2", 2), readOnlyReason: "historical_joint_task" as const };
  const { result } = boardDragHook(() => [task, lockedTask]);
  const over = (id: string, status: TaskStatus | null) => act(() => {
    result.current.handleDragOver({
      active: { id },
      over: status ? { id: `task-status:${status}`, data: { current: { status } } } : null,
    } as never);
  });
  act(() => result.current.handleDragStart({ active: { id: "t-1" }, activatorEvent: new MouseEvent("pointerdown") } as never));
  assert.equal(result.current.previewTask?.status, "todo");
  over("t-1", "in_progress");
  assert.equal(result.current.previewTask?.status, "in_progress");
  over("t-1", null);
  assert.equal(result.current.previewTask?.status, "todo", "off every column: its own status again");
  over("t-1", "done");
  act(() => result.current.handleDragFinish({ active: { id: "t-1" } } as never));
  assert.equal(result.current.previewTask, undefined);

  // A card no column takes keeps its own status over each of them.
  act(() => result.current.handleDragStart({ active: { id: "t-2" }, activatorEvent: new MouseEvent("pointerdown") } as never));
  over("t-2", "in_progress");
  assert.equal(result.current.previewTask?.status, "todo");
});

// Guards the regression where the column took the dragged card out while the overlay carried it (so the drop had no
// place to glide to and the card vanished until the server answered): the old board passed the column the dragged
// card's id (`activeTaskId`) and the column left it out. The prop is passed still, as the old caller did, so this test
// fails on a column that filters it again.
const OLD_CALLER_PROPS = { activeTaskId: "t-1" } as object;

test("a board column keeps the dragged card in place, dimmed, while it is dragged", async () => {
  const tasks = [makeTask("t-1", 1), makeTask("t-2", 2)];
  // A view tall enough for every card: jsdom lays nothing out, so the column's list would mount a card or two.
  const restoreLayout = layOutTimelinesInDomTests();
  try {
  const { container } = render(
    <TestIntlProvider>
      <TaskDndProvider>
        <div>
          <BoardColumn
            status="todo"
            collapsed={false}
            onToggleCollapsed={() => {}}
            statusTasks={tasks}
            {...OLD_CALLER_PROPS}
            blockedReason={undefined}
            openTask={() => {}}
            isChannelMode={false}
          />
        </div>
        <TaskDragOverlay container={null}>{null}</TaskDragOverlay>
      </TaskDndProvider>
    </TestIntlProvider>,
  );
  // The column's list mounts its cards once it has read its height (a microtask after the first render).
  const card = await waitFor(() => {
    const found = container.querySelector<HTMLElement>('[data-testid="task-board-draggable-card"][data-task-id="t-1"]');
    assert.ok(found, "the column's cards are mounted");
    return found;
  });
  card.focus();
  fireEvent.keyDown(card, { key: " ", code: "Space" });
  await waitFor(() => assert.equal(card.getAttribute("data-dragging"), "true"));
  assert.ok(card.isConnected, "the dragged card stays in its column");
  assert.equal(card.getAttribute("data-drag-origin"), "", "dimmed in its place while the overlay carries it");
  assert.equal(container.querySelectorAll('[data-testid="task-board-draggable-card"]').length, 2);
  // jsdom has no layout, so no collision puts the card over a column: the column's fill (`data-drag-into`) is checked
  // in a real browser (packages/visual-testing/tests/taskBoardDrop.spec.ts).
  fireEvent.keyDown(card, { key: "Escape", code: "Escape" });
  } finally {
    restoreLayout();
  }
});

/**
 * A board column's scroller (raft-ui VirtualList, 500px tall) with a scroll position of its own: jsdom keeps none, and
 * lays nothing out, so every card is the list's estimate. `scrolls` lists each position the list scrolled to.
 */
/** A frame and a task: a VirtualList jump to a row is no longer replayed. */
const jumpLapsed = () => new Promise<void>((resolve) => requestAnimationFrame(() => setTimeout(resolve)));

function columnScroller(container: HTMLElement) {
  const list = container.querySelector<HTMLElement>('[data-testid="task-virtual-window"]')!;
  let top = 0;
  const scrolls: number[] = [];
  Object.defineProperty(list, "scrollTop", { configurable: true, get: () => top, set: (value: number) => { top = value; } });
  list.scrollTo = ((options: ScrollToOptions | number, y?: number) => {
    top = typeof options === "number" ? y ?? top : options.top ?? top;
    scrolls.push(top);
  }) as typeof list.scrollTo;
  list.scrollBy = ((options: ScrollToOptions | number, y?: number) => {
    top += typeof options === "number" ? y ?? 0 : options.top ?? 0;
  }) as typeof list.scrollBy;
  return {
    scrolls,
    top: () => top,
    /** The person scrolls the column to `value`. */
    scrollTo: (value: number) => {
      top = value;
      fireEvent.scroll(list);
    },
  };
}

test("a board column shows the card the person dropped in it, scrolling only as far as needed, and holds the rows in view for other changes", async () => {
  const restoreLayout = layOutTimelinesInDomTests(500);
  try {
    const ownMoveRef = { current: null as TaskBoardOwnMove | null };
    const column = (items: Task[]) => (
      <BoardColumnCards tasks={items} renderTask={(task) => <span>{task.title}</span>} gap={8} status="in_progress" ownMoveRef={ownMoveRef} />
    );
    const base = Array.from({ length: 40 }, (_, index) => makeTask(`t-${index}`, index));
    const { container, rerender } = render(column(base));
    const scroller = columnScroller(container);

    // At the top, the card dropped here lands first, in view: no scrolling.
    ownMoveRef.current = { taskId: "y", status: "in_progress" };
    rerender(column([makeTask("y", 100), ...base]));
    assert.equal(ownMoveRef.current, null, "the column has shown the move");
    assert.deepEqual(scroller.scrolls, [], "a moved card already in view is not scrolled to");
    assert.equal(scroller.top(), 0);
    // The list holds a jump to a row for a frame and a task (it replays it as rows are measured): let it lapse.
    await jumpLapsed();

    // A card dropped in another column is that column's to show.
    ownMoveRef.current = { taskId: "x", status: "done" };
    rerender(column([makeTask("x", 101), makeTask("y", 100), ...base]));
    assert.deepEqual(ownMoveRef.current, { taskId: "x", status: "done" });
    ownMoveRef.current = null;

    // Scrolled down, someone else's card lands above the view: the rows in view stay (the scroll follows them).
    scroller.scrollTo(2000);
    rerender(column([makeTask("w", 102), makeTask("x", 101), makeTask("y", 100), ...base]));
    assert.ok(scroller.top() > 2000, `the rows in view are held in place (scrollTop ${scroller.top()})`);
    assert.deepEqual(scroller.scrolls, [], "and nothing is scrolled to");

    // Scrolled down, the card the person drops here lands above the view, outside the rows mounted: it is scrolled to,
    // at the top edge, after the list has held its rows in place for the same change.
    scroller.scrollTo(2000);
    ownMoveRef.current = { taskId: "z", status: "in_progress" };
    rerender(column([makeTask("z", 103), makeTask("w", 102), makeTask("x", 101), makeTask("y", 100), ...base]));
    assert.equal(ownMoveRef.current, null);
    assert.ok(scroller.scrolls.length > 0 && scroller.top() < 116, `the moved card, first in the column, is in view (scrollTop ${scroller.top()})`);
  } finally {
    restoreLayout();
  }
});

/** Status writes held until the test answers them (the board's updateTaskStatus). */
function heldWrites() {
  const original = useTaskStore.getState().updateTaskStatus;
  const answers: Array<(ok: boolean) => void> = [];
  useTaskStore.setState({
    updateTaskStatus: () => new Promise<void>((resolve, reject) => {
      answers.push((ok) => (ok ? resolve() : reject(new Error("409"))));
    }),
  });
  const consoleError = vi.spyOn(console, "error").mockImplementation(() => {});
  return {
    answers,
    restore: () => {
      consoleError.mockRestore();
      useTaskStore.setState({ updateTaskStatus: original, tasks: [], tasksByChannelId: {} });
    },
  };
}

test("a refused board move is undone in each copy of the task, keeping what only that copy holds and a reply since, but never over a newer change", async () => {
  const held = heldWrites();
  try {
    const task = makeTask("t-1", 1);
    // The channel's copy has the description (a full row); the server list's is a summary.
    const channelCopy = { ...task, description: "Only the channel's copy has this" };
    useTaskStore.setState({ serverTasks: [task], tasksByChannelId: { "ch-1": [channelCopy] } });
    const { result } = boardDragHook(() => useTaskStore.getState().serverTasks);
    const drop = (status: TaskStatus) => {
      let move!: Promise<void>;
      act(() => {
        move = result.current.handleMove({ activeId: "t-1", overId: `task-status:${status}`, overData: { status }, placement: "before" });
      });
      return move;
    };
    const channelTask = () => useTaskStore.getState().tasksByChannelId["ch-1"]![0]!;

    // A reply lands while the move waits (its activity time moves locally); then the server refuses.
    let move = drop("in_progress");
    assert.equal(channelTask().status, "in_progress");
    assert.equal(channelTask().description, "Only the channel's copy has this", "each copy is patched, not replaced");
    const replyAt = new Date(Date.now() + 60_000).toISOString();
    act(() => useTaskStore.getState().bumpTaskConversationReplyCount("t-1", replyAt));
    await act(async () => {
      held.answers[0]!(false);
      await move;
    });
    assert.equal(storedTask("t-1").status, "todo", "a reply since doesn't keep a refused move");
    assert.equal(storedTask("t-1").activityAt, replyAt, "the reply's activity time stays");
    assert.equal(storedTask("t-1").conversationReplyCount, 1);
    assert.equal(channelTask().status, "todo");
    assert.equal(channelTask().description, "Only the channel's copy has this");

    // A realtime change to the same status lands before the refusal (someone else's move, its own activity time):
    // only the stamp tells it from this move's, and it is newer, so it stays.
    move = drop("done");
    const serverAt = new Date(Date.now() + 120_000).toISOString();
    act(() => useTaskStore.getState().upsertTask({ ...storedTask("t-1"), status: "done", activityAt: serverAt, lastActivityAt: serverAt, revision: 2 }));
    await act(async () => {
      held.answers[1]!(false);
      await move;
    });
    assert.equal(storedTask("t-1").status, "done", "a refusal doesn't undo a newer realtime change");
    assert.equal(storedTask("t-1").lastActivityAt, serverAt);
  } finally {
    held.restore();
  }
});

test("a board move with no answer stops holding the columns back after a while; its late answer still settles once", () => {
  vi.useFakeTimers();
  try {
    useTaskStore.setState({ serverTasks: [makeTask("t-1", 1)] });
    const inFlight = renderHook(() => useTaskMovesInFlight());
    let move!: ReturnType<typeof moveTaskOptimistically>;
    let other!: ReturnType<typeof moveTaskOptimistically>;
    act(() => {
      move = moveTaskOptimistically("t-1", "done");
      other = moveTaskOptimistically("t-1", "in_progress");
    });
    assert.equal(inFlight.result.current, true);
    act(() => vi.advanceTimersByTime(MOVE_IN_FLIGHT_CAP_MS));
    assert.equal(inFlight.result.current, false, "a hung write doesn't hold the counts back for good");
    // The late answer: settling again changes nothing, and a later move is counted as before.
    act(() => move!.accept());
    act(() => other!.accept());
    let next!: ReturnType<typeof moveTaskOptimistically>;
    act(() => {
      next = moveTaskOptimistically("t-1", "todo");
    });
    assert.equal(inFlight.result.current, true, "settling twice doesn't count a later move out");
    act(() => next!.accept());
    assert.equal(inFlight.result.current, false);
  } finally {
    vi.useRealTimers();
  }
});

/**
 * The Tasks page lists the reader's own DMs' tasks (#triage:#726): a DM's own
 * name is internal, so its rows name the peer (`dm:@martin:#3`, `@martin`), and
 * the channel filter offers the reader's DMs by peer.
 */

const DM_ID = "dm-1";
const CHANNEL_ID = "ch-1";

function makeDmBoardTask(id: string, channel: Pick<Task, "channelId" | "channelName" | "channelType">, num: number): Task {
  const now = "2026-11-23T12:00:00.000Z";
  return {
    id, messageId: null, ...channel, taskNumber: num, title: `Task ${num}`, description: null, status: "todo",
    createdByType: "user", createdById: "user-2", createdByName: "martin", claimedByType: null, claimedById: null,
    claimedByName: null, claimedAt: null, completedAt: null, createdAt: now, updatedAt: now, lastActivityAt: now,
    activityAt: now, revision: 1, isLegacy: false, source: "tasks", sourceMessageId: null, sourceRecorded: false,
    conversationReplyCount: 0,
  } as Task;
}

const dmTask = makeDmBoardTask("t-dm", { channelId: DM_ID, channelName: "internal-dm-name", channelType: "dm" }, 3);
const channelTask = makeDmBoardTask("t-ch", { channelId: CHANNEL_ID, channelName: "design", channelType: "channel" }, 7);

describe("Tasks page: the reader's own DM tasks (#triage:#726)", () => {
  beforeEach(() => {
    useChannelStore.setState({
      channels: [{ id: CHANNEL_ID, name: "design", type: "channel", joined: true } as Channel],
      dmChannels: [{ id: DM_ID, name: "internal-dm-name", type: "dm", peerType: "user", peerId: "user-2", peerName: "martin", peerDisplayName: "Martin K" } as Channel],
    });
  });

  afterEach(() => {
    cleanup();
    useChannelStore.setState({ channels: [], dmChannels: [] });
    useTaskStore.setState({ serverTasks: [] });
  });

  test("a DM task's row on the Tasks page names its peer, never the DM's internal name", () => {
    const { getAllByTestId, container } = render(
      <TestIntlProvider>
        <TaskChipList tasks={[channelTask, dmTask]} onOpenTask={() => {}} variant="page" showChannel />
      </TestIntlProvider>,
    );
    const refs = getAllByTestId("message-task-chip-number").map((el) => el.textContent);
    assert.ok(refs[0]?.includes("#design:#7"), refs[0]);
    assert.ok(refs[1]?.includes("dm:@martin:#3"), refs[1]);
    assert.deepEqual(getAllByTestId("message-task-chip-channel").map((el) => el.textContent), ["#design", "@martin"]);
    assert.ok(!container.textContent?.includes("internal-dm-name"));
  });

  test("a DM task's board card names its peer", () => {
    const { container } = render(
      <TestIntlProvider>
        <TaskCard task={dmTask} onOpen={() => {}} />
      </TestIntlProvider>,
    );
    assert.ok(container.textContent?.includes("@martin"), container.textContent ?? "");
    assert.ok(!container.textContent?.includes("internal-dm-name"));
  });

  test("the channel filter offers the reader's DMs by peer, found by name or display name", async () => {
    const { TasksPageToolbar } = await import("../src/components/task/tasksPage/TasksPageToolbar");
    const setChannelIds = vi.fn();
    const noop = () => {};
    const filters = { query: "", channelIds: [], statuses: [], creators: [], assignees: [] } as never;
    const { getByTestId, getByText, getByPlaceholderText, queryByText } = render(
      <TestIntlProvider>
        <TasksPageToolbar
          tab="all" onTabChange={noop} tabCounts={{ mine: 0, all: 0 }} query="" onQueryChange={noop}
          filters={filters} setChannelIds={setChannelIds} setStatuses={noop} setCreators={noop} setAssignees={noop}
          onClearFilters={noop} sort="activity" onSortChange={noop} view="list" onViewChange={noop}
          onNewTask={noop} className=""
        />
      </TestIntlProvider>,
    );
    fireEvent.click(getByTestId("tasks-page-filter-channel-trigger"));
    await waitFor(() => getByText("@martin"));
    assert.ok(getByText("#design"));
    fireEvent.click(getByText("@martin"));
    assert.deepEqual(setChannelIds.mock.calls[0]?.[0], [DM_ID]);

    const { mergedMessages } = await import("../src/i18n/messages");
    const { DEFAULT_LOCALE } = await import("../src/i18n/locale");
    fireEvent.change(getByPlaceholderText(mergedMessages(DEFAULT_LOCALE)["ui.tagFilter.searchPlaceholder"]!), { target: { value: "Martin K" } });
    await waitFor(() => assert.ok(queryByText("#design") === null, "a channel not matching the search is filtered out"));
    assert.ok(getByText("@martin"));
  });

  test("the channel filter is named for channels and DMs, and lists them under their own headings", async () => {
    const { TasksPageToolbar } = await import("../src/components/task/tasksPage/TasksPageToolbar");
    const { mergedMessages } = await import("../src/i18n/messages");
    const { DEFAULT_LOCALE } = await import("../src/i18n/locale");
    const messages = mergedMessages(DEFAULT_LOCALE);
    const noop = () => {};
    const filters = { query: "", channelIds: [], statuses: [], creators: [], assignees: [] } as never;
    const { getByTestId, getByText, getByRole, queryByRole, getByPlaceholderText } = render(
      <TestIntlProvider>
        <TasksPageToolbar
          tab="all" onTabChange={noop} tabCounts={{ mine: 0, all: 0 }} query="" onQueryChange={noop}
          filters={filters} setChannelIds={noop} setStatuses={noop} setCreators={noop} setAssignees={noop}
          onClearFilters={noop} sort="activity" onSortChange={noop} view="list" onViewChange={noop}
          onNewTask={noop} className=""
        />
      </TestIntlProvider>,
    );
    const trigger = getByTestId("tasks-page-filter-channel-trigger");
    assert.ok(trigger.textContent?.includes(messages["task.filter.channels"]!), trigger.textContent ?? "");
    fireEvent.click(trigger);
    await waitFor(() => getByText("@martin"));

    const channelsGroup = getByRole("group", { name: messages["task.filter.channels.groupChannels"] });
    const dmsGroup = getByRole("group", { name: messages["task.filter.channels.groupDms"] });
    assert.ok(channelsGroup.textContent?.includes("#design"));
    assert.ok(!channelsGroup.textContent?.includes("@martin"));
    assert.ok(dmsGroup.textContent?.includes("@martin"));
    assert.ok(channelsGroup.compareDocumentPosition(dmsGroup) & Node.DOCUMENT_POSITION_FOLLOWING, "channels come before DMs");

    // A group searched empty drops out, heading and all.
    fireEvent.change(getByPlaceholderText(messages["ui.tagFilter.searchPlaceholder"]!), { target: { value: "martin" } });
    await waitFor(() => assert.ok(queryByRole("group", { name: messages["task.filter.channels.groupChannels"] }) === null, "the channels group drops out"));
    assert.ok(getByRole("group", { name: messages["task.filter.channels.groupDms"] }));
  });

  test("the channel filter offers the Lounges that hold the tasks, held here or not, named and drawn as Lounges; none with Lounges off", async () => {
    const { TasksPageToolbar } = await import("../src/components/task/tasksPage/TasksPageToolbar");
    const { useAgentStore } = await import("../src/store/agentStore");
    const { AGENT_LOUNGE_FLAG_KEY, resetServerFeatureFlagsForTests, setServerFeatureFlagForTests } = await import("../src/store/serverFeatureFlags");
    const { mergedMessages } = await import("../src/i18n/messages");
    const { DEFAULT_LOCALE } = await import("../src/i18n/locale");
    const messages = mergedMessages(DEFAULT_LOCALE);
    useServerStore.setState({ current: { id: "server-1", name: "S", slug: "s", role: "member" } } as never);
    useAgentStore.setState({ agents: [
      { id: "agent-kate", name: "kate", displayName: "Kate", status: "active" },
      { id: "ab12cd34-0000-4000-8000-000000000001", name: "wren", displayName: "Wren", status: "active" },
    ] } as never);
    // Kate's Lounge is known only from her DM row's summary; the other only by its reserved name. Neither is in loungeChannels.
    useChannelStore.setState({
      loungeChannels: [],
      dmlessLounges: [],
      dmChannels: [
        ...useChannelStore.getState().dmChannels,
        { id: "dm-kate", name: "dm-kate", type: "dm", peerType: "agent", peerId: "agent-kate", peerName: "kate", lounge: { channelId: "lounge-kate", joined: false, unreadCount: 0, mentionCount: 0 } } as Channel,
      ],
    } as never);
    useTaskStore.setState({
      serverTasks: [
        channelTask,
        makeDmBoardTask("t-kate", { channelId: "lounge-kate", channelName: "_lounge-kate-1234", channelType: "channel" }, 4),
        // Wren's: known only by its reserved name, which names an agent this client has.
        makeDmBoardTask("t-wren", { channelId: "c1000000-lounge-wren", channelName: "_lounge-wren-ab12", channelType: "channel" }, 5),
        // Two Lounges of deleted agents both made from "gone": named from the slug, told apart.
        makeDmBoardTask("t-gone-1", { channelId: "f1110000-lounge-gone", channelName: "_lounge-gone-5678", channelType: "channel" }, 6),
        makeDmBoardTask("t-gone-2", { channelId: "f2220000-lounge-gone", channelName: "_lounge-gone-9abc", channelType: "channel" }, 7),
      ],
    });
    const noop = () => {};
    const setChannelIds = vi.fn();
    const filters = { query: "", channelIds: [], statuses: [], creators: [], assignees: [] } as never;
    const toolbar = (
      <TestIntlProvider>
        <TasksPageToolbar
          tab="all" onTabChange={noop} tabCounts={{ mine: 0, all: 0 }} query="" onQueryChange={noop}
          filters={filters} setChannelIds={setChannelIds} setStatuses={noop} setCreators={noop} setAssignees={noop}
          onClearFilters={noop} sort="activity" onSortChange={noop} view="list" onViewChange={noop}
          onNewTask={noop} className=""
        />
      </TestIntlProvider>
    );
    try {
      // Lounges off: the filter is as it was.
      const off = render(toolbar);
      fireEvent.click(off.getByTestId("tasks-page-filter-channel-trigger"));
      await waitFor(() => off.getByText("#design"));
      assert.ok(off.queryByRole("group", { name: messages["task.filter.channels.groupLounges"] }) === null, "no Lounges heading while Lounges are off");
      assert.ok(off.queryByText("Kate's Lounge") === null);
      off.unmount();

      setServerFeatureFlagForTests("server-1", AGENT_LOUNGE_FLAG_KEY, true);
      const { getByTestId, getByText, getByRole } = render(toolbar);
      fireEvent.click(getByTestId("tasks-page-filter-channel-trigger"));
      await waitFor(() => getByText("Kate's Lounge"));
      const lounges = getByRole("group", { name: messages["task.filter.channels.groupLounges"] });
      assert.deepEqual(
        Array.from(lounges.querySelectorAll("[role='option']"), (option) => option.textContent),
        ["gone's Lounge (f111)", "gone's Lounge (f222)", "Kate's Lounge", "Wren's Lounge"],
        "each Lounge by its agent's title (the agent read off the reserved name when needed, else the name the slug was made from), no two alike, never the slug or a bare \"Lounge\"",
      );
      assert.ok(lounges.querySelector("[data-testid='lounge-avatar-badge']") !== null, "the agent's face with the Lounge mark");
      const dms = getByRole("group", { name: messages["task.filter.channels.groupDms"] });
      assert.ok(dms.compareDocumentPosition(lounges) & Node.DOCUMENT_POSITION_FOLLOWING, "Lounges come after channels and DMs");
      fireEvent.click(getByText("Kate's Lounge"));
      assert.deepEqual(setChannelIds.mock.calls[0]?.[0], ["lounge-kate"]);
    } finally {
      resetServerFeatureFlagsForTests();
      useServerStore.setState({ current: null } as never);
      useAgentStore.setState({ agents: [] } as never);
    }
  });

  test("a live DM task lands on the server board's list, as a channel task does", () => {
    useTaskStore.setState({ serverTasks: [] });
    useTaskStore.getState().upsertTask(dmTask);
    useTaskStore.getState().upsertTask(channelTask);
    assert.deepEqual(useTaskStore.getState().serverTasks.map((task) => task.id), [dmTask.id, channelTask.id]);
  });
});
