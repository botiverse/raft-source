import { useSyncExternalStore } from "react";

import { noteSummaryPageTouched } from "../../store/serverTaskMerge";
import { useTaskStore } from "../../store/taskStore";
import type { Task, TaskStatus } from "../../store/taskStore";

type TaskLists = { tasks: Task[]; serverTasks: Task[]; tasksByChannelId: Record<string, Task[]> };

/** Each list's own copy of the task changed by `change` (null: left as it is); a list without it is returned as is. */
function patchLists(state: TaskLists, taskId: string, channelId: string, change: (item: Task, list: string) => Task | null): TaskLists {
  const patch = (list: Task[], name: string) => {
    let hit = false;
    const next = list.map((item) => {
      if (item.id !== taskId) return item;
      const changed = change(item, name);
      if (!changed) return item;
      hit = true;
      return changed;
    });
    return hit ? next : list;
  };
  const channelTasks = state.tasksByChannelId[channelId];
  const nextChannelTasks = channelTasks ? patch(channelTasks, "channel") : undefined;
  return {
    tasks: patch(state.tasks, "tasks"),
    serverTasks: patch(state.serverTasks, "server"),
    tasksByChannelId: nextChannelTasks && nextChannelTasks !== channelTasks
      ? { ...state.tasksByChannelId, [channelId]: nextChannelTasks }
      : state.tasksByChannelId,
  };
}

// Board moves shown but not answered yet. While any is, a Tasks page column
// skips one re-read only: the one it starts when its cards disagree with the
// server's count (useMergedTasksLanes `disagrees`). That count is from before
// the move, and a re-read started now could come back from before the write and
// hide the moved card until the answer. Its other reads (a listed task it
// doesn't know, its first page, the next page) still run, and one that comes
// back from before the write can still put the card back in its old column
// until the answer or the realtime echo lands.
let movesInFlight = 0;
/** An unanswered move stops holding the counts back after this long (axios has no timeout; the answer still applies). */
export const MOVE_IN_FLIGHT_CAP_MS = 15_000;
const movesListeners = new Set<() => void>();
function setMovesInFlight(next: number) {
  movesInFlight = next;
  for (const listener of movesListeners) listener();
}
function subscribeMovesInFlight(listener: () => void) {
  movesListeners.add(listener);
  return () => {
    movesListeners.delete(listener);
  };
}
const readMovesInFlight = () => movesInFlight;

/** For tests: no move in flight. */
export function resetTaskMovesInFlightForTest() {
  setMovesInFlight(0);
}

/** Whether a board move is shown and not answered yet (moveTaskOptimistically until `settle`). */
export function useTaskMovesInFlight(): boolean {
  return useSyncExternalStore(subscribeMovesInFlight, readMovesInFlight, readMovesInFlight) > 0;
}

/**
 * What a shown move leaves to its caller: `accept` once the server has
 * written it (settles, and the counts are read again: the realtime echo may
 * never come), `undo` if it refused (settles too).
 */
export interface OptimisticTaskMove {
  accept: () => void;
  undo: () => void;
}

function findTask(state: TaskLists, taskId: string): Task | undefined {
  return state.serverTasks.find((task) => task.id === taskId) ?? state.tasks.find((task) => task.id === taskId);
}

/**
 * A board drop, shown before the server answers: the task takes `status` and
 * its activity time is now, so the activity sort puts it where the server
 * will (the top of its new column). Each copy the store holds (the server
 * list, the channel's, the open channel's) is patched in place, keeping the
 * fields only it has. The stamp goes on `lastActivityAt` with `activityAt`
 * cleared (taskActivityAt reads them in that order), so the server's answer
 * replaces it outright: `activityAt` only ever moves forward in a merge
 * (serverTaskMerge.mergeTaskFields), and a client clock ahead of the server's
 * would otherwise keep the card above its real place.
 *
 * A live change, so the Tasks page places the card again; `liveRevision` is
 * not moved yet: the counts are read again once the server has written the
 * move (`accept`, or its realtime echo, upsertTask), not before. Until the move
 * settles (`accept`, `undo`, or MOVE_IN_FLIGHT_CAP_MS without an answer), the
 * page's columns skip the re-read they would start because their cards
 * disagree with the old counts (useTaskMovesInFlight; its other reads still run).
 *
 * `undo`, for a failed write: each copy still showing this move
 * (its status and this exact stamp) gets its status and activity time back; a copy
 * something newer replaced (the server's answer, a realtime event) is left
 * alone, and an activity time moved locally since (a reply) is kept. Null
 * when the store doesn't hold the task (nothing to settle). `beforeWrite` runs
 * just before the move's write (the board marks the card as the person's own
 * move, for its new column to show it: BoardColumnCards); the undo is not
 * marked, so the card is not chased home.
 */
export function moveTaskOptimistically(
  taskId: string,
  status: TaskStatus,
  { beforeWrite, now = Date.now() }: { beforeWrite?: () => void; now?: number } = {},
): OptimisticTaskMove | null {
  const found = findTask(useTaskStore.getState(), taskId);
  if (!found || found.status === status) return null;
  const { channelId } = found;
  const stamp = new Date(now).toISOString();
  const previous = new Map<string, Task>();
  let settled = false;
  const settle = () => {
    if (settled) return;
    settled = true;
    clearTimeout(cap);
    setMovesInFlight(Math.max(0, movesInFlight - 1));
  };
  const cap = setTimeout(settle, MOVE_IN_FLIGHT_CAP_MS);
  setMovesInFlight(movesInFlight + 1);
  beforeWrite?.();
  noteSummaryPageTouched(taskId);
  useTaskStore.setState((state) => patchLists(state, taskId, channelId, (item, list) => {
    previous.set(list, item);
    return { ...item, status, activityAt: undefined, lastActivityAt: stamp };
  }));
  const undo = () => {
    let undone = false;
    const next = patchLists(useTaskStore.getState(), taskId, channelId, (item, list) => {
      const before = previous.get(list);
      if (!before || item.status !== status || item.lastActivityAt !== stamp) return null;
      undone = true;
      return { ...item, status: before.status, lastActivityAt: before.lastActivityAt, activityAt: item.activityAt ?? before.activityAt };
    });
    if (undone) {
      noteSummaryPageTouched(taskId);
      useTaskStore.setState(next);
    }
    settle();
  };
  const accept = () => {
    settle();
    useTaskStore.setState((state) => ({ liveRevision: state.liveRevision + 1 }));
  };
  return { accept, undo };
}
