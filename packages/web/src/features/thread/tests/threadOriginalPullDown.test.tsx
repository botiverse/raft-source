import assert from "node:assert/strict";
import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { useCallback, useMemo, useRef, useState } from "react";
import { MemoryRouter } from "react-router-dom";
import { TASK_WAITING_ON_YOU_FEATURE_FLAG_KEY } from "@botiverse/raft-shared";

import { ThreadPanelHeader } from "../ThreadPanelHeader";
import type { ThreadOriginalPull } from "../ThreadPanelHeader";
import type { ThreadHeaderOriginal } from "../threadHeaderTitle";
import { summarizeThreadTasks, useThreadTaskSummary } from "../threadTaskSummary";
import { useThreadOriginalPanel } from "../useThreadOriginalPanel";
import { useShortcutLayer } from "../../shortcuts/useShortcutLayer";
import TaskChipList from "../../../components/task/TaskChipList";
import MessageItem from "../../../components/message/MessageItem";
import { foldCompletedTasks } from "../../../components/task/taskDoneFold";
import type { Channel } from "../../../store/channelStore";
import type { Message } from "../../../store/messageStore";
import type { Task } from "../../../store/taskStore";
import { useServerStore } from "../../../store/serverStore";
import { resetServerFeatureFlagsForTests, setServerFeatureFlagForTests } from "../../../store/serverFeatureFlags";
import { registerShellRouter } from "../../../workspace/openObject";
import type { PaneObjectRef } from "../../../workspace/openObject";
import { TestIntlProvider } from "../../../../tests/helpers/intl";

// #triage:#659 (artin approved the design, #triage:f48843a2): once a thread's first message has scrolled away, the
// head's subtitle sums up its tasks ("3 tasks · 1 waiting on you") and the title, with a chevron on every thread,
// pulls the message and its tasks down over the replies (the task details' pull-down and its closing rules). Done
// and Closed tasks fold into one row while any task is open, under the message and in the pull-down.

const CHANNEL_ID = "ch-ops";
const PARENT_ID = "msg-root";
const SERVER_ID = "server-1";
const ME = "user-me";
const ORIGINAL: ThreadHeaderOriginal = { state: "shown", sender: "Jacky", text: "We need a shared library" };
const CHANNEL = { id: CHANNEL_ID, name: "ops", type: "channel" } as unknown as Channel;
const PARENT = {
  id: PARENT_ID, channelId: CHANNEL_ID, senderType: "user", senderId: "user-jacky",
  content: "We need a shared library\nfor Dan and me", createdAt: "2026-11-27T09:12:00.000Z",
} as Message;

function task(taskNumber: number, over: Partial<Task> = {}): Task {
  return {
    id: `task-${taskNumber}`, messageId: `anchor-${taskNumber}`, sourceMessageId: PARENT_ID, channelId: CHANNEL_ID, taskNumber,
    title: `Task ${taskNumber}`, status: "todo", claimedByType: "agent", claimedById: "agent-kirby", claimedByName: "Kirby",
    createdById: "user-jacky", createdByType: "user", createdAt: "2026-11-27T09:14:00.000Z", updatedAt: "2026-11-27T09:14:00.000Z",
    ...over,
  } as Task;
}
const DONE_39 = task(39, { status: "done" });
const CLOSED_40 = task(40, { status: "closed" });
const OPEN_41 = task(41, { status: "in_progress" });
const MINE_42 = task(42, { status: "todo", claimedByType: "user", claimedById: ME, claimedByName: "Me" });
const MIXED = [DONE_39, CLOSED_40, OPEN_41, MINE_42];

beforeEach(() => {
  resetServerFeatureFlagsForTests();
  useServerStore.setState({ current: { id: SERVER_ID } } as never);
  setServerFeatureFlagForTests(SERVER_ID, TASK_WAITING_ON_YOU_FEATURE_FLAG_KEY, true);
});
afterEach(() => {
  cleanup();
  resetServerFeatureFlagsForTests();
});

/**
 * The head over the replies, wired as AuthenticatedThreadPanel wires them (its open state is the panel's own hook),
 * under the thread panel's Esc layer as useThreadSelectionActions pushes it (capture phase: Esc closes the thread);
 * the test says when the root leaves and which thread is shown.
 */
function Harness({ tasks, onJump, onCloseThread }: { tasks: readonly Task[]; onJump?: () => void; onCloseThread?: () => void }) {
  const regionRef = useRef<HTMLDivElement>(null);
  const [outOfView, setOutOfView] = useState(false);
  const [threadKey, setThreadKey] = useState("thread-a");
  const [shownOpen, setOpen] = useThreadOriginalPanel(threadKey, outOfView, regionRef);
  useShortcutLayer("panel", true, { phase: "capture", onEscape: () => void onCloseThread?.() });
  const summary = useThreadTaskSummary(tasks, ME);
  const originalPull = useMemo<ThreadOriginalPull>(() => ({
    message: PARENT, sender: { name: "Jacky", type: "human", avatarUrl: null }, tasks, summary, open: shownOpen, onOpenChange: setOpen,
  }), [shownOpen, summary, tasks]);
  const jump = useCallback(async () => { onJump?.(); }, [onJump]);
  const noop = useCallback(() => {}, []);
  const messages = useMemo<Message[]>(() => [], []);
  return (
    <>
      <ThreadPanelHeader
        headerLeading={null}
        headerDrag={undefined}
        presentation="side"
        mobileBackHandler={noop}
        handleClose={noop}
        closeButtonClassName="flex"
        jumpToThreadStart={jump}
        parentChannelId={CHANNEL_ID}
        parentMessageId={PARENT_ID}
        threadChannelId={null}
        parentChannel={CHANNEL}
        messages={messages}
        historyLimited={false}
        hiddenThreadHistory={null}
        displayedParentThreadSummary={{ threadChannelId: "th-1", replyCount: 48, lastReplyAt: null, participantIds: [], unreadCount: 0, firstUnreadMessageId: null }}
        loading={false}
        repliesLoadFailed={false}
        handleOpenParentChannelAction={noop}
        handleOpenThreadSearch={noop}
        allowExpand={false}
        original={ORIGINAL}
        originalOutOfView={outOfView}
        originalPull={originalPull}
      />
      <div ref={regionRef} data-testid="replies">reply</div>
      <button type="button" data-testid="root-away" onClick={() => setOutOfView(true)} />
      <button type="button" data-testid="root-back" onClick={() => setOutOfView(false)} />
      <button type="button" data-testid="outside">composer</button>
      <button type="button" data-testid="thread-b" onClick={() => setThreadKey("thread-b")} />
      <button type="button" data-testid="thread-a" onClick={() => setThreadKey("thread-a")} />
    </>
  );
}

function renderHead(props: Parameters<typeof Harness>[0]) {
  return render(
    <TestIntlProvider>
      <MemoryRouter>
        <Harness {...props} />
      </MemoryRouter>
    </TestIntlProvider>,
  );
}

const title = () => screen.getByTestId("thread-scroll-to-top");
const panel = () => screen.queryByTestId("thread-original-pull-down");
function scrollAway() {
  fireEvent.click(screen.getByTestId("root-away"));
}
function openPanel() {
  scrollAway();
  fireEvent.click(title());
  assert.ok(panel(), "the pull-down is open");
}

test("the subtitle sums up the tasks once the root has scrolled away: open ones, then those waiting on you", () => {
  renderHead({ tasks: MIXED });
  assert.ok(screen.queryByTestId("thread-header-task-summary") === null, "nothing at the top: the tasks are in view");
  scrollAway();
  const subtitle = screen.getByTestId("thread-header-subtitle").textContent;
  assert.equal(subtitle, "#ops · 48 replies · 2 tasks · 1 waiting on you");
  assert.match(screen.getByTestId("thread-header-task-waiting").className, /text-attention-strong/);
});

test("only the parts that apply: no tasks, all done, none waiting, or Waiting on you off on the Server", () => {
  const { unmount } = renderHead({ tasks: [] });
  scrollAway();
  assert.equal(screen.getByTestId("thread-header-subtitle").textContent, "#ops · 48 replies");
  unmount();
  renderHead({ tasks: [DONE_39, CLOSED_40] });
  scrollAway();
  assert.equal(screen.getByTestId("thread-header-subtitle").textContent, "#ops · 48 replies · All tasks done");
  cleanup();
  setServerFeatureFlagForTests(SERVER_ID, TASK_WAITING_ON_YOU_FEATURE_FLAG_KEY, false);
  renderHead({ tasks: MIXED });
  scrollAway();
  assert.equal(screen.getByTestId("thread-header-subtitle").textContent, "#ops · 48 replies · 2 tasks");
});

test("the summary counts: Done and Closed aren't open; waiting is the reader's open task, only where it is shown", () => {
  assert.deepEqual(summarizeThreadTasks(MIXED, ME, true), { open: 2, total: 4, waitingOnYou: 1, waitingTasks: [MINE_42] });
  assert.deepEqual(summarizeThreadTasks(MIXED, ME, false), { open: 2, total: 4, waitingOnYou: 0, waitingTasks: [] });
  assert.deepEqual(summarizeThreadTasks([task(1, { status: "done", claimedByType: "user", claimedById: ME })], ME, true), { open: 0, total: 1, waitingOnYou: 0, waitingTasks: [] });
  assert.deepEqual(summarizeThreadTasks(MIXED, null, true).waitingOnYou, 0);
});

describe("\"N waiting on you\" goes to what waits on the reader (#triage:#818)", () => {
  let opened: PaneObjectRef[] = [];
  let unregister: () => void = () => {};
  beforeEach(() => {
    opened = [];
    unregister = registerShellRouter((ref) => {
      opened.push(ref);
      return true;
    });
  });
  afterEach(() => unregister());

  test("one task waiting: the count is a button that opens that task's conversation, not the pull-down", () => {
    renderHead({ tasks: MIXED });
    scrollAway();
    const waiting = screen.getByTestId("thread-header-task-waiting");
    assert.equal(waiting.tagName, "BUTTON", "a native button: in the tab order, Enter and Space press it");
    assert.equal(waiting.textContent, "1 waiting on you");
    assert.match(waiting.className, /text-attention-strong/, "still in the attention ink");
    assert.match(waiting.className, /hover:underline/, "underlines on hover, as the channel link beside it");
    fireEvent.click(waiting);
    assert.deepEqual(opened.map((ref) => ref.kind === "task" ? ref.taskId : ref.kind), ["task-42"]);
    assert.ok(panel() === null, "the task opens; the pull-down stays closed");
  });

  test("several waiting: the count opens the pull-down with the message's tasks, and opens no task by itself", () => {
    const MINE_43 = task(43, { status: "in_progress", claimedByType: "user", claimedById: ME, claimedByName: "Me" });
    renderHead({ tasks: [...MIXED, MINE_43] });
    scrollAway();
    const waiting = screen.getByTestId("thread-header-task-waiting");
    assert.equal(waiting.textContent, "2 waiting on you");
    fireEvent.click(waiting);
    assert.deepEqual(opened, []);
    assert.ok(panel(), "the pull-down is open");
    assert.equal(title().getAttribute("aria-expanded"), "true");
    const ids = within(screen.getByTestId("thread-original-pull-down-tasks")).getAllByTestId("message-task-chip").map((row) => row.getAttribute("data-task-id"));
    assert.ok(ids.includes("task-42") && ids.includes("task-43"), "both waiting tasks are in the list");
  });
});

test("every thread's title gets the chevron once it names the root, with tasks or without, and pulls it down", () => {
  renderHead({ tasks: [] });
  assert.ok(screen.queryByTestId("thread-title-chevron") === null, "at the top the title is Thread, no chevron");
  assert.equal(title().getAttribute("aria-expanded"), null);
  scrollAway();
  assert.ok(screen.getByTestId("thread-title-chevron"));
  assert.equal(title().getAttribute("aria-expanded"), "false");
  fireEvent.click(title());
  assert.equal(title().getAttribute("aria-expanded"), "true");
  assert.equal(title().getAttribute("aria-controls"), screen.getByTestId("task-head-pull-down").id);
  assert.ok(screen.getByRole("region", { name: "First message and its tasks" }) === screen.getByTestId("task-head-pull-down"), "the panel is the named region");
  assert.match(screen.getByTestId("thread-original-pull-down-text").textContent ?? "", /We need a shared library/);
  assert.match(screen.getByTestId("thread-original-pull-down-text").className, /line-clamp-3/);
  // Part of the head (it hangs from its bottom edge): a clipped column masks what follows the head, never the head.
  assert.ok(screen.getByTestId("task-head-pull-down").closest('[data-slot="panel-header"]') !== null, "inside the head");
  // Over the search bar and the composer (they share the head's chrome layer and come later), only while open.
  const head = screen.getByTestId("task-head-pull-down").closest('[data-slot="panel-header"]')!;
  assert.match(head.className, /(^|\s)z-cover(\s|$)/);
  assert.match(head.className, /(^|\s)max-md:z-cover(\s|$)/, "the phone's sticky head too");
  assert.doesNotMatch(head.className, /(^|\s)z-chrome(\s|$)/);
  assert.ok(head.hasAttribute("data-head-pull-down") || head.querySelector("[data-head-pull-down]") !== null, "marked as over the row");
  assert.equal(screen.getByTestId("thread-original-pull-down-empty").textContent, "No tasks from this message yet");
  fireEvent.click(title());
  assert.match(head.className, /(^|\s)z-chrome(\s|$)/, "back on the chrome layer once closed");
});

test("the pull-down lists the root's tasks with the completed ones folded, and opening it doesn't scroll", () => {
  let jumps = 0;
  renderHead({ tasks: MIXED, onJump: () => { jumps += 1; } });
  openPanel();
  assert.equal(jumps, 0, "the title no longer scrolls once it names the root");
  const list = within(screen.getByTestId("thread-original-pull-down-tasks"));
  assert.deepEqual(list.getAllByTestId("message-task-chip").map((row) => row.getAttribute("data-task-id")), ["task-41", "task-42"]);
  const fold = list.getByTestId("message-task-chip-done-fold");
  assert.equal(fold.textContent, "2 completed");
  assert.equal(fold.getAttribute("aria-expanded"), "false");
  fireEvent.click(fold);
  assert.equal(fold.getAttribute("aria-expanded"), "true");
  assert.deepEqual(list.getAllByTestId("message-task-chip").map((row) => row.getAttribute("data-task-id")), ["task-41", "task-42", "task-39", "task-40"]);
  assert.ok(panel(), "unfolding stays in the panel");
});

test("Jump to this message (the chevrons-up at the sender line's end) closes the pull-down and scrolls back to the root, once", () => {
  let jumps = 0;
  renderHead({ tasks: MIXED, onJump: () => { jumps += 1; } });
  openPanel();
  const jump = screen.getByTestId("thread-original-pull-down-jump");
  assert.equal(jump.getAttribute("aria-label"), "Jump to this message");
  fireEvent.click(jump);
  assert.ok(panel() === null);
  assert.equal(jumps, 1, "the message under the button doesn't jump a second time");
});

test("a tap on the message itself closes the pull-down and scrolls back to the root (#proj-mobile:e5d7dd27)", () => {
  let jumps = 0;
  renderHead({ tasks: [], onJump: () => { jumps += 1; } });
  openPanel();
  assert.ok(screen.queryByText("Jump to this message") === null, "no text link left at the panel's end");
  fireEvent.click(screen.getByTestId("thread-original-pull-down-text"));
  assert.ok(panel() === null);
  assert.equal(jumps, 1);
});

test("a drag that selects some of the message's words doesn't jump: the reader is copying", () => {
  let jumps = 0;
  renderHead({ tasks: [], onJump: () => { jumps += 1; } });
  openPanel();
  const text = screen.getByTestId("thread-original-pull-down-text");
  const range = document.createRange();
  range.selectNodeContents(text);
  const selection = window.getSelection()!;
  selection.removeAllRanges();
  selection.addRange(range);
  fireEvent.click(text);
  assert.ok(panel(), "the panel stays open");
  assert.equal(jumps, 0);
  selection.removeAllRanges();
});

test("a task row in the pull-down opens the task, not the jump", () => {
  let jumps = 0;
  renderHead({ tasks: MIXED, onJump: () => { jumps += 1; } });
  openPanel();
  fireEvent.click(within(screen.getByTestId("thread-original-pull-down-tasks")).getAllByTestId("message-task-chip")[0]!);
  assert.equal(jumps, 0);
});

test("it closes on a second tap on the title, Esc, a press outside, scrolling the replies, and the root coming back", () => {
  renderHead({ tasks: MIXED });
  openPanel();
  fireEvent.click(title());
  assert.ok(panel() === null, "second tap");

  fireEvent.click(title());
  fireEvent.keyDown(screen.getByTestId("task-head-pull-down"), { key: "Escape" });
  assert.ok(panel() === null, "Esc in the panel");
  assert.ok(document.activeElement === title(), "focus back on the title");

  fireEvent.click(title());
  fireEvent.keyDown(title(), { key: "Escape" });
  assert.ok(panel() === null, "Esc on the title");

  fireEvent.click(title());
  fireEvent.pointerDown(screen.getByTestId("outside"));
  assert.ok(panel() === null, "a press outside");

  fireEvent.click(title());
  fireEvent.wheel(screen.getByTestId("replies"));
  assert.ok(panel() === null, "scrolling the replies");

  fireEvent.click(title());
  fireEvent.touchMove(screen.getByTestId("replies"));
  assert.ok(panel() === null, "a finger moving the replies");

  fireEvent.click(title());
  fireEvent.click(screen.getByTestId("root-back"));
  assert.ok(panel() === null, "the root back in view");
  fireEvent.click(screen.getByTestId("root-away"));
  assert.ok(panel() === null, "and it stays closed when the root leaves again");
});

test("Esc closes the pull-down only, not the thread under it; the next Esc closes the thread", () => {
  let threadCloses = 0;
  renderHead({ tasks: MIXED, onCloseThread: () => { threadCloses += 1; } });
  openPanel();
  fireEvent.keyDown(screen.getByTestId("task-head-pull-down"), { key: "Escape" });
  assert.ok(panel() === null, "Esc in the panel closes it");
  assert.equal(threadCloses, 0, "and leaves the thread open");
  fireEvent.click(title());
  fireEvent.keyDown(title(), { key: "Escape" });
  assert.ok(panel() === null, "Esc on the title closes it");
  assert.equal(threadCloses, 0);
  fireEvent.keyDown(title(), { key: "Escape" });
  assert.equal(threadCloses, 1, "with the pull-down closed, Esc closes the thread as before");
});

test("an open pull-down belongs to its thread: switching away closes it, and coming back doesn't reopen it", () => {
  renderHead({ tasks: MIXED });
  openPanel();
  fireEvent.click(screen.getByTestId("thread-b"));
  assert.ok(panel() === null, "another thread shows none");
  fireEvent.click(screen.getByTestId("thread-a"));
  assert.ok(panel() === null, "back in the first, still closed");
});

test("a press inside the pull-down keeps it open", () => {
  renderHead({ tasks: MIXED });
  openPanel();
  fireEvent.pointerDown(screen.getByTestId("thread-original-pull-down-text"));
  assert.ok(panel());
});

describe("the done fold (TaskChipList foldDone)", () => {
  function renderList(tasks: readonly Task[], foldDone: boolean) {
    return render(
      <TestIntlProvider>
        <TaskChipList tasks={tasks} onOpenTask={() => {}} foldDone={foldDone} />
      </TestIntlProvider>,
    );
  }
  const ids = () => screen.getAllByTestId("message-task-chip").map((row) => row.getAttribute("data-task-id"));

  test("while a task is open, Done and Closed fold behind one row after the open ones", () => {
    renderList(MIXED, true);
    assert.deepEqual(ids(), ["task-41", "task-42"]);
    assert.equal(screen.getByTestId("message-task-chip-done-fold").textContent, "2 completed");
    fireEvent.click(screen.getByTestId("message-task-chip-done-fold"));
    assert.deepEqual(ids(), ["task-41", "task-42", "task-39", "task-40"]);
    fireEvent.click(screen.getByTestId("message-task-chip-done-fold"));
    assert.deepEqual(ids(), ["task-41", "task-42"]);
  });

  test("nothing folds where every task is completed, none is, or the list doesn't fold (the Tasks panel)", () => {
    const { unmount } = renderList([DONE_39, CLOSED_40], true);
    assert.deepEqual(ids(), ["task-39", "task-40"]);
    assert.ok(screen.queryByTestId("message-task-chip-done-fold") === null);
    unmount();
    renderList(MIXED, false);
    assert.deepEqual(ids(), ["task-39", "task-40", "task-41", "task-42"]);
    assert.ok(screen.queryByTestId("message-task-chip-done-fold") === null);
    assert.equal(foldCompletedTasks([OPEN_41, MINE_42]), null);
  });

  // #triage:#761: a channel's (or a DM's) message folds its list the same way as the thread's first message.
  test("a channel timeline message: 2 open + 4 done show 2 rows and \"4 completed\", opened in place; all done shows all", () => {
    const channelMessage = { ...PARENT, id: "msg-channel" } as Message;
    const open = [OPEN_41, MINE_42];
    const done = [DONE_39, CLOSED_40, task(43, { status: "done" }), task(44, { status: "closed" })];
    const renderMessage = (linkedTasks: readonly Task[]) => render(
      <TestIntlProvider>
        <MemoryRouter>
          <MessageItem message={channelMessage} mentionMap={new Map()} channels={[CHANNEL]} linkedTasks={linkedTasks} />
        </MemoryRouter>
      </TestIntlProvider>,
    );
    const { unmount } = renderMessage([...done, ...open]);
    assert.deepEqual(ids(), ["task-41", "task-42"]);
    assert.equal(screen.getByTestId("message-task-chip-done-fold").textContent, "4 completed");
    fireEvent.click(screen.getByTestId("message-task-chip-done-fold"));
    assert.deepEqual(ids(), ["task-41", "task-42", "task-39", "task-40", "task-43", "task-44"]);
    unmount();
    renderMessage(done);
    assert.deepEqual(ids(), ["task-39", "task-40", "task-43", "task-44"]);
    assert.ok(screen.queryByTestId("message-task-chip-done-fold") === null);
  });
});
