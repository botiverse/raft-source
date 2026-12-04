import { useMemo } from "react";
import { currentTimeMs } from "@botiverse/raft-shared";
import type { TaskWaitingOnYou } from "@botiverse/raft-shared";
import { InboxRow } from "../src/features/thread/InboxRow";
import { TaskWaitingStatusOpenContext } from "../src/features/thread/taskWaitingDetail";
import { useAgentStore } from "../src/store/agentStore";
import { useAuthStore } from "../src/store/authStore";
import { useChannelStore } from "../src/store/channelStore";
import type { Channel } from "../src/store/channelStore";
import type { ConversationInboxItem } from "../src/store/inboxStore";
import type { RowSwipeProps } from "../src/features/thread/inboxRowShared";
import { useServerStore } from "../src/store/serverStore";
import { useTaskStore } from "../src/store/taskStore";
import type { Task, TaskStatus } from "../src/store/taskStore";
import { normalizeTaskConversationRow } from "../src/utils/taskConversation";
import fixtureData from "../../visual-testing/shared/fixtureData.json";

// "Waiting on you" on a task's Activity row (task_waiting_on_you_v0, server
// slock #16759): the real InboxRow over task rows as GET /channels/inbox
// serves them, `waiting` and all, with the task store primed as the task
// lists leave it. A waiting task's status chip says "Waiting on you" in its
// status's colour. A list of Activity rows (light, dark, a 390px phone), the
// chip's tooltip open over its row, and a muted channel's waiting row. React
// only, no parity gate.

export const TASK_WAITING_ON_YOU_CASE_IDS = [
  "components.activity.task-waiting.list",
  "components.activity.task-waiting.list.dark",
  "components.activity.task-waiting.list.phone",
  "components.activity.task-waiting.hover-card",
  "components.activity.task-waiting.muted",
] as const;
export type TaskWaitingOnYouCaseId = (typeof TASK_WAITING_ON_YOU_CASE_IDS)[number];

export function isTaskWaitingOnYouCase(caseId: string): caseId is TaskWaitingOnYouCaseId {
  return (TASK_WAITING_ON_YOU_CASE_IDS as readonly string[]).includes(caseId);
}

const SERVER_ID = fixtureData.server.id;
const OWNER = fixtureData.humans.owner;
const MINUTE = 60_000;

function ago(ms: number): string {
  return new Date(currentTimeMs() - ms).toISOString();
}

function channel(id: string, name: string, over: Partial<Channel> = {}): Channel {
  return { id, serverId: SERVER_ID, name, description: null, type: "channel", createdAt: "2026-11-01T00:00:00.000Z", joined: true, ...over };
}

const CHANNELS = [
  channel("visual-wait-launch", "launch-week"),
  channel("visual-wait-web", "web"),
  channel("visual-wait-growth", "growth"),
  channel("visual-wait-ops", "ops", { activityMuted: true } as Partial<Channel>),
];

type TaskSpec = {
  n: number;
  channelId: string;
  title: string;
  status: TaskStatus;
  holder: { id: string; name: string } | null;
  preview: string;
  sender: string;
  at: number;
  unread?: number;
  waiting?: TaskWaitingOnYou;
};

const ME = { id: OWNER.id, name: OWNER.displayName };

const SPECS: Record<string, TaskSpec> = {
  assigned: {
    n: 46, channelId: "visual-wait-launch", title: "Ship the release notes", status: "in_progress", holder: ME,
    preview: "The draft is in the doc, could you do the last pass?", sender: "Bugen", at: 18 * MINUTE, unread: 2,
    waiting: { since: ago(2 * 60 * MINUTE), via: "assign", assignedBy: { type: "user", id: "visual-wait-bugen", name: "Bugen" }, reason: "You know the release script best; Martin is out until Monday" },
  },
  claimed: {
    n: 12, channelId: "visual-wait-web", title: "Fix the login redirect loop", status: "todo", holder: ME,
    preview: "Repro steps are in the first message", sender: "Mira", at: 50 * MINUTE,
    waiting: { since: ago(45 * MINUTE), via: "claim", assignedBy: null, reason: null },
  },
  other: {
    n: 31, channelId: "visual-wait-growth", title: "Update the pricing page", status: "in_review", holder: { id: "visual-wait-mira", name: "Mira" },
    preview: "Screenshots attached", sender: "Mira", at: 3 * 60 * MINUTE,
  },
  muted: {
    n: 8, channelId: "visual-wait-ops", title: "Rotate the staging certificates", status: "todo", holder: ME,
    preview: "Expires on Friday", sender: "Otter", at: 70 * MINUTE,
    waiting: { since: ago(26 * 60 * MINUTE), via: "assign", assignedBy: { type: "agent", id: "visual-wait-otter", name: "Otter" }, reason: "The cert job needs a person to approve it" },
  },
};

function taskOf(key: string, spec: TaskSpec): Task {
  return {
    id: `visual-wait-task-${key}`, messageId: `visual-wait-anchor-${key}`, channelId: spec.channelId, taskNumber: spec.n, title: spec.title,
    status: spec.status, claimedByType: spec.holder ? "user" : null, claimedById: spec.holder?.id ?? null, claimedByName: spec.holder?.name ?? null,
    conversationChannelId: `visual-wait-conv-${key}`, createdById: "visual-wait-bugen", createdByType: "user",
    createdAt: "2026-11-20T00:00:00.000Z", updatedAt: ago(spec.at),
  } as Task;
}

/** The row as GET /channels/inbox serves it (`kind: "task"`), folded as the store folds it. */
function rowOf(key: string, spec: TaskSpec): ConversationInboxItem {
  const ch = CHANNELS.find((c) => c.id === spec.channelId)!;
  const unread = spec.unread ?? 0;
  return normalizeTaskConversationRow({
    kind: "task", threadChannelId: `visual-wait-conv-${key}`, parentMessageId: null, parentChannelId: ch.id, parentChannelName: ch.name,
    parentChannelType: "channel", parentMessagePreview: spec.title, parentMessageSenderType: "user", parentMessageSenderId: "",
    latestActivityPreview: spec.preview, latestActivitySenderType: "user", latestActivitySenderId: `visual-wait-${spec.sender.toLowerCase()}`,
    latestActivitySenderName: spec.sender, latestActivityMessageId: `visual-wait-m-${key}`, latestActivitySeq: "9",
    firstUnreadMessageId: unread ? `visual-wait-m-${key}` : null, firstMentionMessageId: null, replyCount: 3,
    lastActivityAt: ago(spec.at), lastReplyAt: ago(spec.at), unreadCount: unread, hasMention: false,
    taskId: `visual-wait-task-${key}`, taskNumber: spec.n, taskTitle: spec.title, taskStatus: spec.status, taskClaimedByName: spec.holder?.name ?? null,
    ...(spec.waiting ? { waiting: spec.waiting } : {}),
  }) as unknown as ConversationInboxItem;
}

function primeTaskWaiting() {
  useServerStore.setState({
    current: { id: SERVER_ID, name: fixtureData.server.name, avatarUrl: null, slug: fixtureData.server.slug, ownerId: OWNER.id, plan: "pro", role: "owner" },
    members: [],
  } as never);
  useAuthStore.setState({ user: { id: OWNER.id, name: OWNER.name, displayName: OWNER.displayName, email: OWNER.email } } as never);
  useAgentStore.setState({ agents: [], loading: false, loadAgents: async () => {} } as never);
  useChannelStore.setState({ channels: CHANNELS, dmChannels: [], loungeChannels: [], channelActivity: {} } as never);
  const tasks = Object.entries(SPECS).map(([key, spec]) => taskOf(key, spec));
  const byChannel: Record<string, Task[]> = {};
  for (const task of tasks) (byChannel[task.channelId] ??= []).push(task);
  useTaskStore.setState({
    tasks: [], serverTasks: [], tasksByChannelId: byChannel,
    loadedByChannelId: Object.fromEntries(CHANNELS.map((c) => [c.id, true])),
  } as never);
}

const ignore = () => {};
const LIST_ROWS = ["assigned", "claimed", "other"];
const HOVER_ROWS = ["assigned"];
const MUTED_ROWS = ["muted", "other"];
/** A phone's rows swipe (closed here): no Done button at rest, as in Activity on a phone. */
const PHONE_SWIPE: RowSwipeProps = {
  open: false,
  onOpenChange: ignore,
  actions: { hiddenKeys: new Set(), done: ignore, unfollow: ignore, mute: ignore },
};

function Rows({ keys, phone }: { keys: readonly string[]; phone: boolean }) {
  return (
    <div className="flex flex-col gap-0.5 py-2">
      {keys.map((key) => (
        <InboxRow key={key} item={rowOf(key, SPECS[key]!)} swipe={phone ? PHONE_SWIPE : undefined} filter="all" searchQuery="" onOpen={ignore} onDone={ignore} onContextMenu={ignore} onLongPress={ignore} />
      ))}
    </div>
  );
}

export function TaskWaitingOnYouCase({ caseId }: { caseId: TaskWaitingOnYouCaseId }) {
  useMemo(() => primeTaskWaiting(), []);
  const phone = caseId.endsWith(".phone");
  const width = phone ? "w-[390px]" : "w-[440px]";
  const keys = caseId.endsWith(".muted") ? MUTED_ROWS : caseId.endsWith(".hover-card") ? HOVER_ROWS : LIST_ROWS;
  return (
    <main className="min-h-dvh bg-layer-canvas font-display text-foreground">
      {/* The hover card's room above its row: it opens above the chip. */}
      <div data-visual-case={caseId} className={`${width} bg-layer-canvas ${caseId.endsWith(".hover-card") ? "pt-24" : ""}`}>
        <TaskWaitingStatusOpenContext.Provider value={caseId.endsWith(".hover-card")}>
          <Rows keys={keys} phone={phone} />
        </TaskWaitingStatusOpenContext.Provider>
      </div>
    </main>
  );
}
