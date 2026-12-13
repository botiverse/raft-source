import { useMemo } from "react";
import type { IntlShape } from "react-intl";
import { TASK_WAITING_ON_YOU_FEATURE_FLAG_KEY } from "@botiverse/raft-shared";

import { useServerFeatureFlag } from "../../store/serverFeatureFlags";
import type { Task } from "../../store/taskStore";
import { liveTaskWaitsOn } from "../../utils/taskWaiting";

/** What the head says about the message's tasks. */
export interface ThreadTaskSummary {
  /** Not Done or Closed. */
  open: number;
  total: number;
  /** Open and the reader's (utils/taskWaiting.ts), where "Waiting on you" is on. */
  waitingOnYou: number;
  /** Those tasks, in list order: the waiting count opens the one, or the list for several (#triage:#818). */
  waitingTasks: readonly Task[];
}

const COMPLETED: ReadonlySet<string> = new Set(["done", "closed"]);

export function summarizeThreadTasks(tasks: readonly Task[], viewerId: string | null | undefined, waitingShown: boolean): ThreadTaskSummary {
  let open = 0;
  const waitingTasks: Task[] = [];
  for (const task of tasks) {
    if (COMPLETED.has(task.status)) continue;
    open += 1;
    if (waitingShown && liveTaskWaitsOn(task, viewerId)) waitingTasks.push(task);
  }
  return { open, total: tasks.length, waitingOnYou: waitingTasks.length, waitingTasks };
}

/** The subtitle's task parts after the reply count, only those that apply: none without tasks. */
export function threadTaskSummaryParts(summary: ThreadTaskSummary, formatMessage: IntlShape["formatMessage"]): { tasks: string | null; waiting: string | null } {
  if (summary.total === 0) return { tasks: null, waiting: null };
  return {
    tasks: summary.open > 0
      ? formatMessage({ id: "message.threadPanel.summaryTasks" }, { count: summary.open })
      : formatMessage({ id: "message.threadPanel.summaryTasksDone" }),
    waiting: summary.waitingOnYou > 0 ? formatMessage({ id: "message.threadPanel.summaryWaitingOnYou" }, { count: summary.waitingOnYou }) : null,
  };
}

/** The summary for the reader, "Waiting on you" counted only where the Server has it on (task_waiting_on_you_v0). */
export function useThreadTaskSummary(tasks: readonly Task[], viewerId: string | null | undefined): ThreadTaskSummary {
  const waitingShown = useServerFeatureFlag(TASK_WAITING_ON_YOU_FEATURE_FLAG_KEY, { prefetch: false }).enabled;
  return useMemo(() => summarizeThreadTasks(tasks, viewerId, waitingShown), [tasks, viewerId, waitingShown]);
}
