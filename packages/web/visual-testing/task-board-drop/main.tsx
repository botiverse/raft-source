import { StrictMode, useMemo } from "react";
import { ScrollArea } from "@botiverse/raft-ui";
import ReactDOM from "react-dom/client";
import api from "../../src/api/client";
import { TasksBoardView } from "../../src/components/task/tasksPage/TasksBoardView";
import { boardCountsFilters, NO_PAGE_FILTERS } from "../../src/components/task/tasksPage/tasksPageModel";
import { useTaskCounts } from "../../src/components/task/tasksPage/useTasksPageData";
import type { TaskSelection } from "../../src/components/task/tasksPage/useTaskSelection";
import { preloadInitialLocaleMessages } from "../../src/i18n/preloadLocaleMessages";
import { useAuthStore } from "../../src/store/authStore";
import { useServerStore } from "../../src/store/serverStore";
import type { Task, TaskStatus } from "../../src/store/taskStore";
import { VisualTestingRoot } from "../VisualTestingRoot";
import "../../src/index.css";

// The Tasks page's board (TasksBoardView) on a stubbed API: Todo and In progress hold 40 cards each, newest activity
// first, so a column is longer than the window (it scrolls on its own), and Todo also an unassigned card on top (`todo-unassigned`: moved to
// In progress, it is claimed). A status write (PATCH /tasks/:id/status) or claim (PATCH /tasks/:id/claim) answers
// after ANSWER_MS, as a server does, or with ?fail=1 refuses it (409). The columns' counts are read from the stub
// (GET /tasks/server/counts) as the Tasks page reads them (useTaskCounts); no realtime echo ever comes. Driven by packages/visual-testing/tests/taskBoardDrop.spec.ts. <html data-case-ready>
// once the cards are on screen; <html data-writes="N"> counts the answered writes, <html data-last-write> names the last.
const params = new URLSearchParams(window.location.search);
const FAIL = params.get("fail") === "1";
const ANSWER_MS = 600;
const VIEWER = "user-1";
// Older than any drop: the activity sort puts a moved card first.
const START = Date.now() - 60 * 60_000;

function makeTask(status: TaskStatus, index: number, number: number, claimed = true): Task {
  const at = new Date(START - index * 60_000).toISOString();
  return {
    id: claimed ? `${status}-${index}` : `${status}-unassigned`, messageId: null as never, channelId: "ch-1", channelName: "general", channelType: "channel",
    taskNumber: number, title: `${status === "todo" ? "Todo" : "Doing"} ${index}`, description: null, status,
    createdByType: "user", createdById: VIEWER, createdByName: "Artea",
    ...(claimed
      ? { claimedByType: "user", claimedById: VIEWER, claimedByName: "Artea", claimedAt: at }
      : { claimedByType: null, claimedById: null, claimedByName: null, claimedAt: null }),
    completedAt: null, createdAt: at, updatedAt: at, lastActivityAt: at, activityAt: at, revision: 1, isLegacy: false,
    source: "tasks", sourceMessageId: null, sourceRecorded: false, conversationReplyCount: 0,
  } as Task;
}

const tasks = new Map<string, Task>();
for (let index = 0; index < 40; index += 1) {
  for (const [offset, status] of [[0, "todo"], [100, "in_progress"]] as const) {
    const task = makeTask(status, index, offset + index + 1);
    tasks.set(task.id, task);
  }
}
const unassigned = makeTask("todo", -1, 99, false);
tasks.set(unassigned.id, unassigned);

let writes = 0;
const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
api.get = (async (url: string) => {
  const query = new URLSearchParams(url.split("?")[1] ?? "");
  if (url.startsWith("/tasks/server/counts")) {
    const counts: Record<string, number> = {};
    for (const task of tasks.values()) counts[task.status] = (counts[task.status] ?? 0) + 1;
    return { data: { counts, relations: {} } };
  }
  if (url.startsWith("/tasks/server")) {
    const statuses = (query.get("status") ?? "").split(",").filter(Boolean);
    const rows = [...tasks.values()]
      .filter((task) => statuses.length === 0 || statuses.includes(task.status))
      .sort((a, b) => Date.parse(b.activityAt!) - Date.parse(a.activityAt!));
    return { data: { tasks: rows, next_cursor: null } };
  }
  return { data: {} };
}) as typeof api.get;
api.patch = (async (url: string, body?: { status?: TaskStatus }) => {
  const [, id, kind] = /^\/tasks\/([^/]+)\/(status|claim)$/.exec(url) ?? [];
  await wait(ANSWER_MS);
  writes += 1;
  document.documentElement.dataset.writes = String(writes);
  document.documentElement.dataset.lastWrite = kind ?? url;
  if (!id || FAIL) throw Object.assign(new Error("Request failed with status code 409"), { response: { status: 409, data: {} } });
  const now = new Date().toISOString();
  // The server refuses an unassigned task moved to In progress by status: that move is a claim.
  const current = tasks.get(id)!;
  if (kind === "status" && body?.status === "in_progress" && !current.claimedById) {
    throw Object.assign(new Error("Request failed with status code 400"), { response: { status: 400, data: {} } });
  }
  const claim = kind === "claim" ? { status: "in_progress" as const, claimedByType: "user" as const, claimedById: VIEWER, claimedByName: "Artea", claimedAt: now } : { status: body!.status! };
  const task = { ...current, ...claim, lastActivityAt: now, activityAt: now, updatedAt: now };
  tasks.set(id, task);
  return { data: { task } };
}) as typeof api.patch;

useAuthStore.setState({ user: { id: VIEWER, name: "artea", displayName: "Artea" } as never });
useServerStore.setState({ current: { id: "srv-1", slug: "acme", name: "Acme", role: "owner" } as never });

const NONE: ReadonlySet<string> = new Set();
const noop = () => {};
const SELECTION: TaskSelection = {
  selected: NONE, selecting: false, isSelected: () => false, onSelect: noop,
  clear: noop, setAll: noop, add: noop, remove: noop, lastPicked: () => null,
} as unknown as TaskSelection;

function Board() {
  const countFilters = useMemo(() => boardCountsFilters("all", NO_PAGE_FILTERS)[0]!, []);
  const counts = useTaskCounts(countFilters);
  return (
    // As the Tasks page's (TasksPage): the ScrollArea scrolls the board sideways, the board is its height, and each
    // column scrolls up and down on its own (BoardColumnCards).
    <ScrollArea orientation="horizontal" data-testid="board-scroller" className="h-screen bg-layer-canvas" contentClassName="flex h-full flex-col p-4">
      <TasksBoardView
        tab="all"
        filters={NO_PAGE_FILTERS}
        sort="activity"
        columns={counts.data?.statuses ?? null}
        countCurrent={counts.current}
        openTask={noop}
        currentTaskId={null}
        selection={SELECTION}
        onMoveSelected={noop}
      />
    </ScrollArea>
  );
}

const start = () => {
  ReactDOM.createRoot(document.getElementById("root")!).render(
    <StrictMode>
      <VisualTestingRoot mode="light">
        <Board />
      </VisualTestingRoot>
    </StrictMode>,
  );
  const settle = () => {
    if (!document.querySelector('[data-task-id="in_progress-0"]') || !document.querySelector('[data-task-id="todo-0"]')) {
      requestAnimationFrame(settle);
      return;
    }
    document.documentElement.setAttribute("data-case-ready", "");
  };
  requestAnimationFrame(settle);
};
const ready = preloadInitialLocaleMessages();
if (ready) void ready.then(start);
else start();
