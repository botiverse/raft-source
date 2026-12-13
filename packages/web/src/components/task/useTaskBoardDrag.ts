import { TASK_STATUSES } from "@botiverse/raft-shared";
import type { TaskDropData, TaskMoveDetails } from "@botiverse/raft-ui";
import type { DragCancelEvent, DragEndEvent, DragOverEvent, DragStartEvent } from "@dnd-kit/core";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useIntl } from "react-intl";

import { useTaskStore } from "../../store/taskStore";
import type { Task, TaskStatus } from "../../store/taskStore";
import { showToast } from "../toastBridge";
import { moveTaskOptimistically } from "./taskBoardOptimisticMove";
import { useTaskChannelWriteCheck } from "./taskChannelWrite";
import { TASK_STATUS_UI, canEditTaskStatus, getTaskStatusOptions } from "./taskStatusUi";

/** Focuses a board card by task id; false while it isn't mounted. */
export function focusMovedTaskCard(taskId: string, root: ParentNode = document): boolean {
  const card = root.querySelector<HTMLElement>(
    `[data-testid="task-board-draggable-card"][data-task-id="${CSS.escape(taskId)}"]`,
  );
  if (!card) return false;
  card.focus({ preventScroll: false });
  return true;
}

/** The Backlog column's heading: where the reason popover of a dropped card hangs. */
export function backlogColumnHeading(): HTMLElement | null {
  return document.querySelector<HTMLElement>('[data-testid="task-board-column-backlog"] [data-slot="task-board-column-trigger"]');
}

/** What a board drop target carries: the column's status, and the card's id
 *  when the target is a card. Only the status matters to slock: cards are
 *  ordered by number, not by hand. */
export type BoardDropData = { status: TaskStatus; taskId?: string };

function isBoardDropData(value: TaskDropData | undefined): value is BoardDropData {
  return value != null && (TASK_STATUSES as readonly unknown[]).includes(value.status);
}

/** A card the person dropped in another column, until that column has shown it (BoardColumnCards). */
export type TaskBoardOwnMove = { taskId: string; status: TaskStatus };

/**
 * Board drag and drop (raft-ui TaskDnd). The dragged card is drawn in the
 * overlay (`previewTask`: with the status of the column it is over, while that
 * column takes it) and stays in its own column, dimmed, until the drop. A drop
 * moves the card at once (moveTaskOptimistically), so the overlay glides into
 * its new place, and moves it back if the server refuses. A drop on Backlog
 * from another column asks for a reason first (`backlogDrop`): the card is
 * back in its own column meanwhile, and stays there unless the person confirms.
 *
 * `ownMoveRef` names the card the person just dropped and the column it went
 * to: that column scrolls the card into view once it is there
 * (BoardColumnCards). The person's own scroll, press or key on the board
 * before then (`cancelRevealProps`) leaves it where it lands.
 */
export function useTaskBoardDrag({ tasks, currentUserId, canManageServer }: {
  tasks: Task[];
  currentUserId: string | undefined;
  canManageServer: boolean;
}) {
  const { formatMessage } = useIntl();
  const updateTaskStatus = useTaskStore((s) => s.updateTaskStatus);
  const canWriteChannel = useTaskChannelWriteCheck();
  const [activeTaskId, setActiveTaskId] = useState<string | null>(null);
  const [moveAnnouncement, setMoveAnnouncement] = useState("");
  // The status of the column the dragged card is over, while that column takes it.
  const [overStatus, setOverStatus] = useState<TaskStatus | null>(null);
  const ownMoveRef = useRef<TaskBoardOwnMove | null>(null);
  const activeTask = activeTaskId == null ? undefined : tasks.find((task) => task.id === activeTaskId);
  const previewTask = useMemo(
    () => (activeTask && overStatus && overStatus !== activeTask.status ? { ...activeTask, status: overStatus } : activeTask),
    [activeTask, overStatus],
  );
  // Each status the dragged card may move to; its own column takes it back.
  const allowedDropStatuses = useCallback((task: Task): Set<TaskStatus> => {
    if (!canEditTaskStatus(task, currentUserId, canManageServer, canWriteChannel(task.channelId))) return new Set();
    return new Set([task.status, ...getTaskStatusOptions(task, currentUserId, canManageServer).map((o) => o.id)]);
  }, [currentUserId, canManageServer, canWriteChannel]);
  // A card that can't move somewhere can still be picked up, so each column
  // it won't take can say why: a historical joint task, or a status this task
  // doesn't have (Backlog on a legacy task).
  const blockedReasons = useMemo<Partial<Record<TaskStatus, string>>>(() => {
    if (!activeTask) return {};
    const allowed = allowedDropStatuses(activeTask);
    const from = formatMessage({ id: TASK_STATUS_UI[activeTask.status].labelId });
    const reasons: Partial<Record<TaskStatus, string>> = {};
    for (const status of TASK_STATUSES) {
      if (allowed.has(status)) continue;
      reasons[status] = activeTask.readOnlyReason
        ? formatMessage({ id: "task.permissions.historicalJoint" })
        : formatMessage(
          { id: "task.status.cannotMoveFromTo" },
          { from, to: formatMessage({ id: TASK_STATUS_UI[status].labelId }) },
        );
    }
    return reasons;
  }, [activeTask, allowedDropStatuses, formatMessage]);

  const isDropAllowed = useCallback(
    (activeId: string | number, _overId: string | number, overData: TaskDropData | undefined) => {
      if (!isBoardDropData(overData)) return false;
      const task = tasks.find((t) => t.id === String(activeId));
      return task != null && allowedDropStatuses(task).has(overData.status);
    },
    [tasks, allowedDropStatuses],
  );

  // After a keyboard drop the card remounts (in its new column once the move
  // lands), so focus goes back to it; a pointer drop leaves focus alone.
  const keyboardDragRef = useRef(false);
  const [focusRequest, setFocusRequest] = useState<{ taskId: string; status: TaskStatus } | null>(null);
  const handleDragStart = useCallback(({ active, activatorEvent }: DragStartEvent) => {
    keyboardDragRef.current = activatorEvent instanceof KeyboardEvent;
    ownMoveRef.current = null;
    setActiveTaskId(String(active.id));
    setOverStatus(null);
  }, []);
  const handleDragOver = useCallback(({ active, over }: DragOverEvent) => {
    const data = over?.data.current as TaskDropData | undefined;
    setOverStatus(over && isDropAllowed(active.id, over.id, data) && isBoardDropData(data) ? data.status : null);
  }, [isDropAllowed]);
  const handleDragFinish = useCallback(({ active }: DragEndEvent | DragCancelEvent) => {
    setActiveTaskId(null);
    setOverStatus(null);
    if (!keyboardDragRef.current) return;
    keyboardDragRef.current = false;
    const task = tasks.find((t) => t.id === String(active.id));
    // A move replaces this with the target column once the server accepts it.
    if (task) setFocusRequest({ taskId: task.id, status: task.status });
  }, [tasks]);
  useEffect(() => {
    if (!focusRequest) return;
    // Wait until the store shows the card in the column it lands in.
    const task = tasks.find((t) => t.id === focusRequest.taskId);
    if (task?.status !== focusRequest.status) return;
    const frame = requestAnimationFrame(() => {
      if (focusMovedTaskCard(focusRequest.taskId)) setFocusRequest(null);
    });
    return () => cancelAnimationFrame(frame);
  }, [focusRequest, tasks]);

  const announceMove = useCallback((task: Task, status: TaskStatus) => {
    setMoveAnnouncement(formatMessage(
      { id: "task.board.movedAnnouncement" },
      { taskNumber: task.taskNumber, status: formatMessage({ id: TASK_STATUS_UI[status].labelId }) },
    ));
  }, [formatMessage]);

  const [backlogPrompt, setBacklogPrompt] = useState<{ taskId: string; fromKeyboard: boolean; open: boolean } | null>(null);

  /**
   * Turns an allowed drop into a status update, shown at once and undone if
   * the server refuses it. A drop in the card's own column is a no-op. The
   * move is announced once the server accepts it.
   */
  const handleMove = useCallback(
    async ({ activeId, overData }: TaskMoveDetails) => {
      if (!isBoardDropData(overData)) return;
      const targetStatus = overData.status;
      const task = tasks.find((t) => t.id === String(activeId));
      if (!task || task.status === targetStatus) return;
      const fromKeyboard = keyboardDragRef.current;
      if (targetStatus === "backlog") {
        // onDragEnd comes right after this: focus belongs to the popover now, not the card.
        keyboardDragRef.current = false;
        setBacklogPrompt({ taskId: task.id, fromKeyboard, open: true });
        return;
      }
      // The write first: it reads the task as it is to choose its path (an
      // unassigned To-do to In progress is the viewer's claim), then the card moves.
      const write = updateTaskStatus(task.channelId, task.id, targetStatus);
      const move = moveTaskOptimistically(task.id, targetStatus, {
        beforeWrite: () => {
          const own = { taskId: task.id, status: targetStatus };
          ownMoveRef.current = own;
          // The card lands in its column in this change; one that doesn't show it by then (folded, filtered out) is
          // not chased later, when a re-read or an unfolded column brings the card in.
          requestAnimationFrame(() => requestAnimationFrame(() => {
            if (ownMoveRef.current === own) ownMoveRef.current = null;
          }));
        },
      });
      try {
        await write;
        move?.accept();
        announceMove(task, targetStatus);
        if (fromKeyboard) setFocusRequest({ taskId: task.id, status: targetStatus });
      } catch (err) {
        // A refused move is not revealed: the card goes home where it was.
        if (ownMoveRef.current?.taskId === task.id) ownMoveRef.current = null;
        move?.undo();
        console.error("Drag-drop status update failed:", err);
        // The card goes back to its own column: say why it moved back (#wg-task-v2:#41).
        showToast({ title: formatMessage({ id: "task.board.moveFailed" }), type: "error" });
      }
    },
    [tasks, updateTaskStatus, announceMove, formatMessage],
  );

  const backlogPromptTask = backlogPrompt ? tasks.find((task) => task.id === backlogPrompt.taskId) : undefined;
  const closeBacklogPrompt = useCallback((moved: boolean) => {
    setBacklogPrompt((prev) => prev && { ...prev, open: false });
    if (!backlogPrompt || !backlogPromptTask) return;
    if (moved) announceMove(backlogPromptTask, "backlog");
    // A cancelled drop gives focus back to the card, in the column it never left.
    if (backlogPrompt.fromKeyboard) {
      setFocusRequest({ taskId: backlogPrompt.taskId, status: moved ? "backlog" : backlogPromptTask.status });
    }
  }, [backlogPrompt, backlogPromptTask, announceMove]);

  // The person scrolls, presses or types on the board: a dropped card not shown yet is left where it lands.
  const cancelRevealProps = useMemo(() => {
    const cancel = () => {
      ownMoveRef.current = null;
    };
    return { onWheelCapture: cancel, onPointerDownCapture: cancel, onTouchStartCapture: cancel, onKeyDownCapture: cancel };
  }, []);

  return {
    activeTaskId,
    activeTask,
    previewTask,
    ownMoveRef,
    cancelRevealProps,
    moveAnnouncement,
    blockedReasons,
    isDropAllowed,
    handleDragStart,
    handleDragOver,
    handleDragFinish,
    handleMove,
    backlogPrompt: backlogPromptTask ? { task: backlogPromptTask, open: !!backlogPrompt?.open } : null,
    closeBacklogPrompt,
  };
}
