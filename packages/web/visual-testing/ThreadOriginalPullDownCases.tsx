import { useMemo } from "react";
import { TASK_WAITING_ON_YOU_FEATURE_FLAG_KEY, currentTimeMs } from "@botiverse/raft-shared";
import { ThreadPanelHeader } from "../src/features/thread/ThreadPanelHeader";
import type { ThreadOriginalPull } from "../src/features/thread/ThreadPanelHeader";
import { useThreadTaskSummary } from "../src/features/thread/threadTaskSummary";
import TaskChipList from "../src/components/task/TaskChipList";
import { TaskConversationBar } from "../src/components/task/TaskConversationDialog";
import { useAgentStore } from "../src/store/agentStore";
import { useAuthStore } from "../src/store/authStore";
import type { Channel } from "../src/store/channelStore";
import type { Message } from "../src/store/messageStore";
import { useServerStore } from "../src/store/serverStore";
import type { Task, TaskStatus } from "../src/store/taskStore";
import { setServerFeatureFlagForTests } from "../src/store/serverFeatureFlags";
import fixtureData from "../../visual-testing/shared/fixtureData.json";

// The thread head's task summary and pull-down (#triage:#659, artin's approval in #triage:f48843a2): the real
// ThreadPanelHeader in a 400px thread column once the first message has scrolled away. `.closed`: the subtitle sums
// up the tasks ("2 个任务 · 1 个等你") and the title has its chevron. `.open` (and `.dark`): the title pulled the
// message and its tasks down over the replies, Done and Closed folded into one row. `.no-tasks`: a thread without
// tasks still pulls its message down. `.before`: the same head as it was (no summary, no chevron).
// `components.thread.task-list.fold`: the list under the thread's first message, folded the same way.
// `components.task.head-pull-down.open`: a task's bar with its head pulled down, Back to the top (chevrons-up) at the
// end of its title row (#proj-mobile:e5d7dd27). React only.

export const THREAD_ORIGINAL_PULL_DOWN_CASE_IDS = [
  "components.thread.original-pull-down.closed",
  "components.thread.original-pull-down.open",
  "components.thread.original-pull-down.open.dark",
  "components.thread.original-pull-down.no-tasks",
  "components.thread.original-pull-down.before",
  "components.thread.task-list.fold",
  "components.task.head-pull-down.open",
] as const;
export type ThreadOriginalPullDownCaseId = (typeof THREAD_ORIGINAL_PULL_DOWN_CASE_IDS)[number];

export function isThreadOriginalPullDownCase(caseId: string): caseId is ThreadOriginalPullDownCaseId {
  return (THREAD_ORIGINAL_PULL_DOWN_CASE_IDS as readonly string[]).includes(caseId);
}

const SERVER_ID = fixtureData.server.id;
const OWNER = fixtureData.humans.owner;
const CINDY = fixtureData.agents.cindy;
const CHANNEL_ID = "visual-pull-ops";
const PARENT_ID = "visual-pull-root";
const CHANNEL = { id: CHANNEL_ID, serverId: SERVER_ID, name: "ops", type: "channel", joined: true } as unknown as Channel;
const PARENT = {
  id: PARENT_ID, channelId: CHANNEL_ID, senderType: "user", senderId: "visual-human-jiacheng",
  content: "@Cindy 我们需要一个共享的地方，我和 Dan 可以一起放资料和文件。现在的表格也乱了：价格列是文字，没法算；有几列已经没人用。顺便看看 Cloudflare 那边怎么接。",
  createdAt: new Date(currentTimeMs() - 6 * 60 * 60_000).toISOString(),
} as Message;

function task(taskNumber: number, title: string, status: TaskStatus, mine = false): Task {
  return {
    id: `visual-pull-task-${taskNumber}`, messageId: `visual-pull-anchor-${taskNumber}`, sourceMessageId: PARENT_ID, channelId: CHANNEL_ID,
    taskNumber, title, status,
    claimedByType: mine ? "user" : "agent", claimedById: mine ? OWNER.id : CINDY.id, claimedByName: mine ? OWNER.displayName : CINDY.displayName,
    conversationChannelId: `visual-pull-conv-${taskNumber}`, conversationReplyCount: taskNumber % 5 + 2,
    createdById: "visual-human-jiacheng", createdByType: "user", createdAt: "2026-11-27T01:00:00.000Z", updatedAt: "2026-11-27T01:00:00.000Z",
  } as Task;
}
const TASKS: readonly Task[] = [
  task(39, "整理现有的共享文件夹结构", "done"),
  task(40, "表格里删掉 “When we qualified” 这一列", "closed"),
  task(41, "搭一个我和 Dan 都能放资料的共享库", "in_progress"),
  task(42, "价格列改成数字，按币种换算成美元", "todo", true),
];
const NO_TASKS: readonly Task[] = [];

function primeStores() {
  useServerStore.setState({
    current: { id: SERVER_ID, name: fixtureData.server.name, avatarUrl: null, slug: fixtureData.server.slug, ownerId: OWNER.id, plan: "pro", role: "owner" },
    members: [],
  } as never);
  useAuthStore.setState({ user: { id: OWNER.id, name: OWNER.name, displayName: OWNER.displayName, email: OWNER.email } } as never);
  useAgentStore.setState({ agents: [{ id: CINDY.id, name: CINDY.name, displayName: CINDY.displayName, avatarUrl: null, status: "active" }], loading: false, loadAgents: async () => {} } as never);
  setServerFeatureFlagForTests(SERVER_ID, TASK_WAITING_ON_YOU_FEATURE_FLAG_KEY, true);
}

const noop = () => {};
const SENDER = { name: "Jiacheng", type: "human", avatarUrl: null } as const;
const THREAD_SUMMARY = { threadChannelId: "visual-pull-thread", replyCount: 48, lastReplyAt: null, participantIds: [], unreadCount: 0, firstUnreadMessageId: null };
const ORIGINAL = { state: "shown", sender: "Jiacheng", text: "@Cindy 我们需要一个共享的地方，我和 Dan 可以一起放资料和文件。" } as const;
const jump = async () => {};
const MESSAGES: Message[] = [];
const REPLY_LINES = [
  "Cindy: 价格列改好了：原来的文字保留在“原始价格”里，新的数字列在旁边。你看下换算结果对不对？",
  "Jiacheng: 有几行是空的？",
  "Cindy: 空的是原来就没填价格的 6 行，我标成了“待补”。",
  "Dan: 共享库里我放了两个合同，能看到。",
  "Cindy: 附件上限我设成了 100MB，再大的会提示。",
];

function Column({ tasks, pull, open }: { tasks: readonly Task[]; pull: boolean; open: boolean }) {
  // A still frame: the case's state is fixed, so closing asks nothing of it.
  const summary = useThreadTaskSummary(tasks, OWNER.id);
  const originalPull = useMemo<ThreadOriginalPull>(() => ({
    message: PARENT, sender: SENDER, tasks, summary, open, onOpenChange: noop,
  }), [open, summary, tasks]);
  return (
    <div className="relative flex h-[560px] w-[400px] flex-col overflow-hidden border-l border-line-seam bg-layer-canvas">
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
        messages={MESSAGES}
        historyLimited={false}
        hiddenThreadHistory={null}
        displayedParentThreadSummary={THREAD_SUMMARY}
        loading={false}
        repliesLoadFailed={false}
        handleOpenParentChannelAction={noop}
        handleOpenThreadSearch={noop}
        allowExpand={false}
        original={ORIGINAL}
        originalOutOfView
        originalPull={pull ? originalPull : null}
      />
      <div className="flex min-h-0 flex-1 flex-col gap-4 px-5 py-4 text-body text-foreground">
        {REPLY_LINES.map((line) => <p key={line}>{line}</p>)}
      </div>
    </div>
  );
}

const NULL_COMMAND = { current: null };
const PULLED_TASK = { ...TASKS[2]!, channelName: "ops", channelType: "channel", description: "Dan 和我都要能放资料和文件。" } as Task;

function TaskColumn() {
  return (
    <div className="relative flex h-[560px] w-[400px] flex-col overflow-hidden border-l border-line-seam bg-layer-canvas">
      <TaskConversationBar
        task={PULLED_TASK}
        conversationChannelId={null}
        onClose={noop}
        onLeave={noop}
        mobile={false}
        searchCommandRef={NULL_COMMAND}
        startCommandRef={NULL_COMMAND}
        headInView={false}
        headPanelOpen
        onHeadPanelOpenChange={noop}
        onOpenProfile={noop}
      />
      <div className="flex min-h-0 flex-1 flex-col gap-4 px-5 py-4 text-body text-foreground">
        {REPLY_LINES.map((line) => <p key={line}>{line}</p>)}
      </div>
    </div>
  );
}

export function ThreadOriginalPullDownCase({ caseId }: { caseId: ThreadOriginalPullDownCaseId }) {
  useMemo(() => primeStores(), []);
  return (
    <main className="min-h-dvh bg-layer-canvas font-display text-foreground">
      <div data-visual-case={caseId} className="w-fit bg-layer-canvas">
        {caseId === "components.task.head-pull-down.open" ? <TaskColumn /> : caseId === "components.thread.task-list.fold" ? (
          <div className="w-[400px] px-5 py-4">
            <TaskChipList tasks={TASKS} onOpenTask={noop} foldDone />
          </div>
        ) : (
          <Column
            tasks={caseId.endsWith(".no-tasks") ? NO_TASKS : TASKS}
            pull={!caseId.endsWith(".before")}
            open={caseId.includes(".open") || caseId.endsWith(".no-tasks")}
          />
        )}
      </div>
    </main>
  );
}
