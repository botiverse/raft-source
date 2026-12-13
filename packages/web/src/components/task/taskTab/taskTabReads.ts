import { useEffect, useSyncExternalStore } from "react";

import api from "../../../api/client";
import type { TaskTabSurface } from "../../../features/thread/taskTabSurface";
import { useTaskStore } from "../../../store/taskStore";
import type { FollowedThread } from "../../../store/threadStore";

/**
 * The followed row of a task's conversation: by its (local) channel, or by
 * the task (a joint channel's local conversation differs from the task's
 * canonical one; a conversation not bound here yet). What the tab counts as
 * new and what it reads once on screen.
 */
export function followedTaskRow(followedThreads: readonly FollowedThread[], taskId: string | null, threadChannelId: string | null): FollowedThread | null {
  return followedThreads.find((thread) => (
    (threadChannelId !== null && thread.threadChannelId === threadChannelId) || (thread.conversationKind === "task" && !!taskId && thread.taskId === taskId)
  )) ?? null;
}

/**
 * How the tab's task channel list stands: loading, read, or failed (taskStore
 * marks a failed read loaded, and keeps no status). Read once it was loaded
 * and the list is in the store, also while it is read again (a tab already
 * showing its task stays as it is); failed when it was loaded, isn't loading
 * and has no list; else loading. Never read before a load: a live task event
 * (upsertTask) builds a channel's list from one task too.
 */
export function useTaskChannelList(parentChannelId: string | null): "loading" | "read" | "failed" {
  return useTaskStore((s) => {
    if (!parentChannelId || !(s.loadedByChannelId[parentChannelId] ?? false)) return "loading";
    if (s.tasksByChannelId[parentChannelId] !== undefined) return "read";
    return s.loadingByChannelId[parentChannelId] ? "loading" : "failed";
  });
}

/**
 * A failed read of the task's channel list, asked again once by the tab (its
 * Provider) to learn why: 403 / 404 is "not this person's to see, or gone"
 * (the can't-open look); anything else (offline, 5xx) is Try again. An answer
 * reads the list into the store again (loadTasks), as the first open did.
 */
export function useTaskChannelListRetry(surface: TaskTabSurface): void {
  const parentChannelId = surface.getAnchor().parentChannelId;
  const list = useTaskChannelList(parentChannelId);
  const read = useSyncExternalStore(surface.subscribe, surface.getListRead);
  useEffect(() => {
    if (list !== "failed" || read !== "unknown" || !parentChannelId) return;
    surface.setListRead("asking");
    // No cancel: the answer belongs to the tab's surface, which lives as long as the tab.
    api.get(`/tasks/channel/${parentChannelId}`)
      .then(() => {
        surface.setListRead("ok");
        void useTaskStore.getState().loadTasks(parentChannelId);
      })
      .catch((err: unknown) => {
        // refusal-ok: 403 / 404 is the can't-open look; anything else offers Try again.
        const status = (err as { response?: { status?: unknown } } | null)?.response?.status;
        surface.setListRead(status === 403 || status === 404 ? "refused" : "failed");
      });
  }, [list, parentChannelId, read, surface]);
}
