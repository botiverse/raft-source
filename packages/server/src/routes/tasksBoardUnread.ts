/**
 * Tasks board unread marker (#triage:#751): adds `conversationUnreadCount` to
 * the rows of a paginated page. The marker never fails the board: if the
 * unread read throws, it is logged and the page goes out without the field.
 */
export async function withBoardUnread<T extends { id: string }>(
  tasks: readonly T[],
  readUnreadByTask: (taskIds: string[]) => Promise<ReadonlyMap<string, number>>,
  warn: (message: string, err: unknown) => void = (message, err) => console.warn(message, err),
): Promise<Array<T | (T & { conversationUnreadCount: number })>> {
  if (tasks.length === 0) return [...tasks];
  let unreadByTask: ReadonlyMap<string, number>;
  try {
    unreadByTask = await readUnreadByTask(tasks.map((task) => task.id));
  } catch (err) {
    warn("[tasks] board unread marker read failed; page sent without it:", err);
    return [...tasks];
  }
  if (unreadByTask.size === 0) return [...tasks];
  return tasks.map((task) => {
    const unread = unreadByTask.get(task.id);
    return unread === undefined ? task : { ...task, conversationUnreadCount: unread };
  });
}
