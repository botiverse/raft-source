/**
 * The task's module for the workspace tabs shell (#proj-workspace:#473; design:
 * the tabs artifact, task part v15 (v16 for legacy tasks), toolbar rule 9.2; types and contract:
 * workspace/tabModule.ts). The shell's list of modules registers it
 * (registerTaskTabModule, loaded only with the flag on): nothing imports this
 * file at startup, and registering changes nothing until the shell reads the
 * registry. The module never reads the flag.
 *
 * - Identity: the task (`taskId`). What the open adds (the message to land on)
 *   follows the latest open: `TabState.openSeq` names the jump, so the same
 *   message opened again jumps and highlights again.
 * - Label: the task's status icon, its ref (`#channel:#7`, `dm:@Martin:#7`) and
 *   its title, live.
 * - Row: today's task bar (TaskConversationBar, `inTab`): its followers, its
 *   own ⋯ and its pull-down; no `objectMenu`.
 * - New: the unread of the task's conversation (its followed row), read once
 *   the tab is on screen; while the tab is hidden its body's read paths wait
 *   (the surface's `isShown`), and another surface showing it reads as usual.
 * - Can't open: loading while the task loads; deleted or not visible to this
 *   person (its channel's list without it, or refused: 403 / 404; its channel
 *   no longer this person's to read, learned while the tab is open:
 *   channelAccessLoss, taskTabReads.ts), the one unavailable look with
 *   today's copy; the list failed otherwise (offline, 5xx), Try again;
 *   deleted from this tab, closed. A joint channel's read-only discussion opens: the body shows it.
 * - Where: the rules, for every task. A legacy task (`ref.legacy`, from the old
 *   task list: no conversation, and nothing here asks for one) is a tab like the
 *   others (design v16, task kinds #4): the same row, without what needs a
 *   conversation (Follow), and in the body its head and one line saying it has
 *   no discussion, no composer. A status or assignee change gives it a
 *   conversation (the server's); the live task then reads as any other.
 * - Background: inline (the default).
 *
 * The row and the body are the task conversation's own code, off the first
 * download (TaskConversationDialog.tsx's TaskTabToolRow and TaskTabContent); what is here is the per-tab surface and what
 * the tab's label needs.
 */
import { Suspense, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { useIntl } from "react-intl";
import { Button, TaskStatusIcon } from "@botiverse/raft-ui";
import { ThreadIcon } from "@botiverse/ricons";

import { deferredPanel } from "../../../boot/deferredUi";
import { TaskSurfaceContext, useTaskSurfaceAnchor } from "../../../features/thread/taskSurface";
import { createTaskTabSurface } from "../../../features/thread/taskTabSurface";
import type { TaskTabOpen, TaskTabSurface } from "../../../features/thread/taskTabSurface";
import { useServerStore } from "../../../store/serverStore";
import { registerShownTaskConversation } from "../../../store/shownTaskConversations";
import { useTaskStore } from "../../../store/taskStore";
import { isAutoReadHeld } from "../../../store/autoReadHold";
import { useThreadStore } from "../../../store/threadStore";
import type { TaskObjectRef } from "../../../workspace/openObject";
import { useTabChannelAccessWatch, useTabChannelLost } from "../../../workspace/tabChannelAccess";
import { registerTabModule } from "../../../workspace/tabModule";
import type { TabAvailability, TabContentProps, TabLabel, TabModule, TabNew, TabProviderProps, TabToolRowProps } from "../../../workspace/tabModule";
import { loadTaskConversationDialog } from "../taskConversationDialogChunk";
import { toRuiTaskStatus } from "../taskStatusUi";
import { findKnownTaskById } from "../useTaskConversationTask";
import { TaskConversationModelContext, useTaskConversationModel } from "../useTaskConversationModel";
import { useTaskConversationRef } from "../useTaskConversationRef";
import EmptyState from "../../ui/EmptyState";
import { followedTaskRow, useTaskChannelList, useTaskChannelListRetry } from "./taskTabReads";
import { TaskTabSurfaceContext, useTaskTabSurface } from "./taskTabSurfaceContext";

// The task conversation's chunk (taskConversationDialogChunk.ts), the dialog's own: one download for both.
const DeferredToolRow = deferredPanel(() => loadTaskConversationDialog().then((module) => ({ default: module.TaskTabToolRow })));
const DeferredContent = deferredPanel(() => loadTaskConversationDialog().then((module) => ({ default: module.TaskTabContent })));

const LOADING: TabAvailability = { state: "loading" };
const READY: TabAvailability = { state: "ready" };
const CLOSED: TabAvailability = { state: "closed" };

function openOf(ref: TaskObjectRef): TaskTabOpen {
  return { taskId: ref.taskId, parentChannelId: ref.channelId, conversationChannelId: ref.conversationChannelId ?? null, focusedMessageId: ref.focusedMessageId ?? null };
}

/** The conversation's state on the tab's surface, for the row and the body (useTaskConversationModel). */
function TaskTabModel({ children }: { children: TabProviderProps<"task">["children"] }) {
  const model = useTaskConversationModel({ appProfiles: false });
  return <TaskConversationModelContext value={model}>{children}</TaskConversationModelContext>;
}

/**
 * One per tab, for its life: the tab's own task surface (taskTabSurface.ts),
 * the same task opened again, and the tab's conversation among those shown
 * (shownTaskConversations: on screen it is read, as the dialog's).
 */
function TaskTabProvider({ tab, children }: TabProviderProps<"task">) {
  // The shell tells a module of an open, and of being on screen, only through TabState (workspace/tabModule.ts): the
  // effects below follow it; there is no event of this module's to move them to.
  // oxlint-disable-next-line react-doctor/no-event-handler -- see above
  const [surface] = useState(() => createTaskTabSurface(openOf(tab.ref), tab.openSeq, useServerStore.getState().current?.slug ?? null, tab.visible));
  const seenSeq = useRef(tab.openSeq);
  useEffect(() => {
    if (tab.openSeq === seenSeq.current) return;
    seenSeq.current = tab.openSeq;
    surface.reopen(openOf(tab.ref), tab.openSeq);
  }, [surface, tab.openSeq, tab.ref]);

  useLayoutEffect(() => registerShownTaskConversation({
    current: () => {
      const anchor = surface.getAnchor();
      return { taskId: anchor.taskId ?? "", parentChannelId: anchor.parentChannelId, threadChannelId: anchor.threadChannelId, visible: surface.isShown() };
    },
    onDeleted: surface.markDeleted,
  }), [surface]);
  // Whether the tab is seen, before paint: its body's read paths ask (taskSurface.ts `isShown`), and so do the
  // registry's readers (a reply landing just after the tab hides isn't counted read).
  const { visible, openSeq } = tab;
  useLayoutEffect(() => {
    surface.setShown(visible);
  }, [surface, visible]);
  // On screen, what's new is read (today's clear): when it comes into view, when it is opened again, when its
  // followed row turns unread. By the followed row, so a conversation not bound here is read too.
  const taskId = surface.getAnchor().taskId ?? null;
  // oxlint-disable-next-line react-doctor/no-event-handler -- TabState.visible: "clear what's new once true" (tabModule.ts)
  const threadChannelId = useSyncExternalStore(surface.subscribe, () => surface.getAnchor().threadChannelId);
  const unreadRowId = useThreadStore((s) => {
    const row = followedTaskRow(s.followedThreads, taskId, threadChannelId);
    return row && row.unreadCount > 0 ? row.threadChannelId : null;
  });
  useEffect(() => {
    if (!visible || !unreadRowId || isAutoReadHeld(unreadRowId)) return;
    useThreadStore.getState().clearThreadUnread(unreadRowId);
  }, [openSeq, unreadRowId, visible]);
  useTaskChannelListRetry(surface);
  useTabChannelAccessWatch(surface.getAnchor().parentChannelId, visible, openSeq);

  return (
    <TaskTabSurfaceContext value={surface}>
      <TaskSurfaceContext value={surface}>
        <TaskTabModel>{children}</TaskTabModel>
      </TaskSurfaceContext>
    </TaskTabSurfaceContext>
  );
}

function useTaskTabTask() {
  const taskId = useTaskSurfaceAnchor((anchor) => anchor?.taskId ?? null);
  return useTaskStore((s) => findKnownTaskById(s, taskId));
}

function useTaskTabLabel(): TabLabel {
  const task = useTaskTabTask();
  const prefix = useTaskConversationRef(task);
  const gone = useTaskTabGone();
  const noAccess = useTaskTabChannelLost();
  const status = task?.status ?? null;
  const title = task?.title ?? null;
  return useMemo<TabLabel>(() => (status && title !== null && !gone && !noAccess
    ? { source: "object", icon: <TaskStatusIcon status={toRuiTaskStatus(status)} />, title, ...(prefix ? { prefix } : {}) }
    // Can't open: the kind's plain icon and no title (a status would say something of it).
    : { source: "object", icon: <ThreadIcon />, title: null }), [gone, noAccess, prefix, status, title]);
}

function useTaskTabGone() {
  const surface = useTaskTabSurface();
  return useSyncExternalStore(surface.subscribe, surface.getGone);
}

function useTaskTabChannelLost(): boolean {
  return useTabChannelLost(useTaskTabSurface().getAnchor().parentChannelId);
}

/** The followed row of the task's conversation counts what's new in it (as the Tasks list's unread pixel reads it). */
function useTaskTabNew(): TabNew {
  const anchor = useTaskSurfaceAnchor();
  const taskId = anchor?.taskId ?? null;
  const threadChannelId = anchor?.threadChannelId ?? null;
  const count = useThreadStore((s) => followedTaskRow(s.followedThreads, taskId, threadChannelId)?.unreadCount ?? 0);
  return useMemo<TabNew>(() => (count > 0 ? { count } : null), [count]);
}

/** Its channel's task list didn't load (offline, 5xx): said so in place, with Try again (not an endless skeleton). */
function TaskTabListFailed({ surface }: { surface: TaskTabSurface }) {
  const { formatMessage } = useIntl();
  const onRetry = useCallback(() => surface.setListRead("unknown"), [surface]);
  return (
    <EmptyState
      className="flex flex-1 flex-col items-center justify-center"
      icon={<ThreadIcon width={36} height={36} />}
      title={formatMessage({ id: "task.page.loadFailed" })}
      action={(
        <Button type="button" size="md" variant="outline" onClick={onRetry} data-testid="task-tab-list-retry">
          {formatMessage({ id: "task.page.retry" })}
        </Button>
      )}
      data-testid="task-tab-list-failed"
    />
  );
}

function useTaskTabAvailability(): TabAvailability {
  const { formatMessage } = useIntl();
  const surface = useTaskTabSurface();
  const gone = useTaskTabGone();
  const noAccess = useTaskTabChannelLost();
  const task = useTaskTabTask();
  const list = useTaskChannelList(surface.getAnchor().parentChannelId);
  const listRead = useSyncExternalStore(surface.subscribe, surface.getListRead);
  const unavailable = useMemo<TabAvailability>(() => ({ state: "unavailable", message: formatMessage({ id: "layout.main.taskUnavailable" }) }), [formatMessage]);
  const failed = useMemo<TabAvailability>(() => ({
    state: "actionable",
    view: () => <TaskTabListFailed surface={surface} />,
  }), [surface]);
  if (gone === "closed") return CLOSED;
  if (gone === "deleted" || noAccess) return unavailable;
  if (task) return READY;
  // Its channel's tasks read without it: gone, or not this person's to see. A failed read: why, asked again by the
  // Provider (useTaskChannelListRetry): refused is the same look; anything else is Try again.
  if (list === "read") return unavailable;
  if (list === "failed") {
    if (listRead === "refused") return unavailable;
    if (listRead === "failed" || listRead === "ok") return failed;
  }
  return LOADING;
}

/** The row's code arrives with the conversation's chunk. */
function TaskTabToolRowSlot(props: TabToolRowProps<"task">) {
  return (
    <Suspense fallback={null}>
      <DeferredToolRow {...props} />
    </Suspense>
  );
}

/** The body's code arrives with the conversation's chunk. */
function TaskTabContentSlot(props: TabContentProps<"task">) {
  return (
    <Suspense fallback={null}>
      <DeferredContent {...props} />
    </Suspense>
  );
}

/** The row while the task opens, or opens at all: none on the can't-open look. */
function useTaskTabHasToolRow(): boolean {
  const { state } = useTaskTabAvailability();
  return state === "ready" || state === "loading";
}

/** The task's module (workspace/tabModule.ts). Registered by the shell's list of modules, never at startup. */
export const taskTabModule: TabModule<"task"> = {
  key: (ref) => ref.taskId,
  useLabel: useTaskTabLabel,
  ToolRow: TaskTabToolRowSlot,
  useHasToolRow: useTaskTabHasToolRow,
  useNew: useTaskTabNew,
  useAvailability: useTaskTabAvailability,
  Provider: TaskTabProvider,
  Content: TaskTabContentSlot,
};

/** Register the task's module (the shell's moduleList.ts calls it); returns the unregister. */
export function registerTaskTabModule(): () => void {
  return registerTabModule("task", taskTabModule);
}
