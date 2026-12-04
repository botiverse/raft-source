import type { Task } from "../../store/taskStore";

const COMPLETED_STATUSES: ReadonlySet<Task["status"]> = new Set<Task["status"]>(["done", "closed"]);

/**
 * The thread list's fold: the open tasks (in their order), then the Done and
 * Closed ones behind one row. Null where there is nothing to fold or nothing
 * would be left above the fold (every task completed: the list shows them all).
 */
export function foldCompletedTasks(tasks: readonly Task[]): { open: Task[]; completed: Task[] } | null {
  const open: Task[] = [];
  const completed: Task[] = [];
  for (const task of tasks) (COMPLETED_STATUSES.has(task.status) ? completed : open).push(task);
  return open.length > 0 && completed.length > 0 ? { open, completed } : null;
}
