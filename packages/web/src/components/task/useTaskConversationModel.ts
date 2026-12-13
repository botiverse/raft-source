import { createContext, useCallback, useContext, useEffect, useRef, useState } from "react";
import type { MutableRefObject } from "react";

import api from "../../api/client";
import { useTaskSurface, useTaskSurfaceAnchor } from "../../features/thread/taskSurface";
import type { TaskSurface, TaskSurfaceAnchor } from "../../features/thread/taskSurface";
import { useChannelStore } from "../../store/channelStore";
import { useProfileStore } from "../../store/profileStore";
import type { Task } from "../../store/taskStore";
import { openConversationAgentProfile } from "../../utils/profilePanelUrl";
import type { TaskDiscussionAccess } from "./TaskConversationReadOnly";
import { useTaskConversationTask } from "./useTaskConversationTask";
import { useTaskProfileStack } from "./useTaskProfileStack";

/**
 * What the task conversation's bar and its body share (TaskConversationDialog):
 * the surface's task and conversation, what may be done with its discussion,
 * the commands the bar runs in the timeline (Search in Task, Back to the top),
 * the head's place (in view, pulled down) and the profiles open beside it.
 * The dialog keeps it in its view; a task tab in its Provider, where its row
 * (the bar) and its body (the timeline) both read it.
 */
export interface TaskConversationModel {
  surface: TaskSurface;
  slot: TaskSurfaceAnchor | null;
  task: Task | null;
  discussion: TaskDiscussionAccess;
  conversationChannelId: string | null;
  /** Leaving for a message (Source, Earlier discussion) empties the surface directly: the route change that follows
   *  owns the history entry. */
  leave: () => void;
  /** The timeline's ThreadPanel owns the in-conversation search; the bar's More menu runs it through this ref. */
  searchCommandRef: MutableRefObject<(() => void) | null>;
  /** And its scroll to where the conversation starts, for the pull-down's Back to the top. */
  startCommandRef: MutableRefObject<(() => void) | null>;
  /** Whether any of the head (the timeline's first row) is on screen. */
  headInView: boolean;
  onHeadInViewChange: (inView: boolean) => void;
  /** The head pulled down over the messages, once it has scrolled away. */
  headPanelOpen: boolean;
  setHeadPanelOpen: (open: boolean) => void;
  closeHeadPanel: () => void;
  profiles: ReturnType<typeof useTaskProfileStack>;
  /** An avatar, a sender's name or a mention: the conversation's own profile stack, or the app's (`appProfiles`). */
  openProfile: (kind: "agent" | "human", id: string) => void;
}

/** A task tab's model, from its Provider (the dialog passes its own down as props). */
export const TaskConversationModelContext = createContext<TaskConversationModel | null>(null);

export function useTaskConversationModelContext(): TaskConversationModel | null {
  return useContext(TaskConversationModelContext);
}

/** The app's profile panel (RightPanel, `?profile=`), opened as from a thread's message. */
function openAppProfile(kind: "agent" | "human", id: string, channelId: string | null) {
  const { openProfile } = useProfileStore.getState();
  if (kind === "agent") openConversationAgentProfile(openProfile, id, { openSource: "thread" });
  else openProfile("human", id, { openSource: "thread", channelId });
}

/** The task conversation's state on its task surface (taskSurface.ts). */
export function useTaskConversationModel({ appProfiles }: { appProfiles: boolean }): TaskConversationModel {
  const surface = useTaskSurface();
  const slot = useTaskSurfaceAnchor();
  const bindTaskConversationChannel = surface.bindConversationChannel;
  const task = useTaskConversationTask({ taskId: slot?.taskId ?? null, parentChannelId: slot?.parentChannelId ?? null });
  const channelIsJoint = useChannelStore((s) => (task ? s.channels.find((c) => c.id === task.channelId)?.type === "joint" : false));
  const conversationChannelId = slot?.threadChannelId ?? null;

  // The task DTO names its CANONICAL conversation. Outside a joint channel that
  // is the local one too; a joint channel's local conversation is answered by
  // the (idempotent) ensure endpoint, which only runs for a task that already
  // has a conversation — opening never creates one.
  const canonicalConversationId = task?.conversationChannelId ?? null;
  const joint = task?.channelType === "joint" || channelIsJoint;
  const [unreadable, setUnreadable] = useState<string | null>(null); // `channelId:id` of a task with nothing to read here
  const discussion: TaskDiscussionAccess = !task?.readOnlyReason ? "writable" : unreadable === `${task.channelId}:${task.id}` ? "elsewhere" : "readOnly";
  useEffect(() => {
    if (!task || conversationChannelId || !canonicalConversationId) return;
    if (!joint) {
      bindTaskConversationChannel(task.id, canonicalConversationId);
      return;
    }
    let cancelled = false;
    api.post(`/tasks/${task.id}/conversation`)
      .then(({ data }) => {
        const local = (data as { conversationChannelId?: unknown } | null)?.conversationChannelId;
        if (!cancelled && typeof local === "string" && local) bindTaskConversationChannel(task.id, local);
      })
      .catch((err: unknown) => {
        // refusal-ok: a 403 is nothing to read here (a historical joint task: its discussion stays on the host server).
        const response = (err as { response?: { status?: unknown } } | null)?.response;
        if (response?.status === 403) setUnreadable(`${task.channelId}:${task.id}`);
        else console.error("Failed to resolve the task conversation:", err);
      });
    return () => {
      cancelled = true;
    };
  }, [bindTaskConversationChannel, canonicalConversationId, conversationChannelId, joint, task]);

  const searchCommandRef = useRef<(() => void) | null>(null);
  const startCommandRef = useRef<(() => void) | null>(null);
  // The head scrolls away with the conversation; while it is out of view the
  // bar carries the task's status and pulls the head down over the messages.
  const [headInView, setHeadInView] = useState(true);
  const [headPanelOpen, setHeadPanelOpen] = useState(false);
  const onHeadInViewChange = useCallback((inView: boolean) => {
    setHeadInView(inView);
    // Back in the list, the head needs no panel.
    if (inView) setHeadPanelOpen(false);
  }, []);
  const closeHeadPanel = useCallback(() => setHeadPanelOpen(false), []);
  const profiles = useTaskProfileStack(slot?.taskId ?? null);
  const taskChannelId = task?.channelId ?? null;
  const openAppProfileInTask = useCallback((kind: "agent" | "human", id: string) => openAppProfile(kind, id, taskChannelId), [taskChannelId]);
  return {
    surface,
    slot,
    task,
    discussion,
    conversationChannelId,
    leave: surface.close,
    searchCommandRef,
    startCommandRef,
    headInView,
    onHeadInViewChange,
    headPanelOpen,
    setHeadPanelOpen,
    closeHeadPanel,
    profiles,
    openProfile: appProfiles ? openAppProfileInTask : profiles.open,
  };
}

/** What the bar takes from the model (all but the task, the way out and the presentation). */
export function taskConversationBarProps(model: TaskConversationModel) {
  return {
    conversationChannelId: model.conversationChannelId,
    onLeave: model.leave,
    searchCommandRef: model.searchCommandRef,
    startCommandRef: model.startCommandRef,
    headInView: model.headInView,
    headPanelOpen: model.headPanelOpen,
    onHeadPanelOpenChange: model.setHeadPanelOpen,
    onOpenProfile: model.openProfile,
  };
}
