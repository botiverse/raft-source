import { useThreadStore } from "../../store/threadStore";
import { taskView, threadView, useViewSwitchPaint } from "../../observability/viewSwitchSpan";
import type { ViewListState } from "../../observability/viewSwitchSpan";
import { useTaskSurfaceAnchor } from "./taskSurface";

export interface ThreadRepliesShown {
  threadChannelId: string | null;
  /** The thread channel the replies on screen were loaded for (set with the load's first state). */
  repliesFor: string | null;
  loading: boolean;
  failed: boolean;
  /** The thread's channel is still being looked up, or that failed. */
  resolving: boolean;
  resolveFailed: boolean;
  /** Replies are on screen (`content` of `web.view.switch`). */
  hasReplies: boolean;
}

export interface ThreadViewSwitchTarget {
  parentMessageId: string | null;
  parentTaskId: string | null;
  isTaskModalSurface: boolean;
}

export interface ThreadViewSwitchOverrides {
  resolving?: boolean;
  resolveFailed?: boolean;
}

/** What the replies show, for `web.view.switch`: "Loading replies…" and the lookup shell are pending; no thread channel (no replies yet) is data. */
export function threadRepliesState(shown: ThreadRepliesShown): ViewListState {
  if (shown.failed || shown.resolveFailed) return "error";
  if (shown.resolving) return "pending";
  if (!shown.threadChannelId) return "data";
  return shown.loading || shown.repliesFor !== shown.threadChannelId ? "pending" : "data";
}

/** View key for a side thread or task conversation panel (null when unkeyed). */
export function threadSurfaceViewKey(target: ThreadViewSwitchTarget): string | null {
  if (target.parentTaskId) return taskView(target.parentTaskId);
  if (target.isTaskModalSurface) return target.parentMessageId ? taskView(target.parentMessageId) : null;
  return target.parentMessageId ? threadView(target.parentMessageId) : null;
}

/** End hook of `web.view.switch` for a side thread's or task conversation's replies (observability/viewSwitchSpan.ts). */
export function useThreadViewSwitch(
  target: ThreadViewSwitchTarget,
  shown: Omit<ThreadRepliesShown, "resolving" | "resolveFailed">,
  overrides?: ThreadViewSwitchOverrides,
): void {
  const isTaskSurface = target.parentTaskId !== null || target.isTaskModalSurface;
  // A task conversation's lookup is its task surface's (the task dialog's slot by default; taskSurface.ts).
  const taskResolving = useTaskSurfaceAnchor((anchor) => anchor?.loading ?? false);
  const taskResolveFailed = useTaskSurfaceAnchor((anchor) => (anchor?.error ?? null) !== null);
  const threadResolving = useThreadStore((s) => s.openThreadLoading);
  const threadResolveFailed = useThreadStore((s) => s.openThreadError !== null);
  const resolvingFromStore = isTaskSurface ? taskResolving : threadResolving;
  const resolveFailedFromStore = isTaskSurface ? taskResolveFailed : threadResolveFailed;
  const resolving = overrides?.resolving ?? resolvingFromStore;
  const resolveFailed = overrides?.resolveFailed ?? resolveFailedFromStore;
  useViewSwitchPaint(
    threadSurfaceViewKey(target),
    threadRepliesState({ ...shown, resolving, resolveFailed }),
    // The replies are fetched by the thread/task conversation's channel id, often not known at the click.
    shown.threadChannelId,
    shown.hasReplies ? "messages" : "empty",
  );
}
