import { isManuallyUnread } from "./manualUnreadSkip";

/**
 * A conversation Activity opened on its own (on arrival, the one opened last
 * time) shows its messages without reading them: auto-read is held for that
 * one conversation until the person acts in it (stdrc, #proj-chat 0b6ad97d).
 * The read paths ask `isAutoReadHeld(id)` with the id they are about to read:
 * messageStore's read queue (channel load, scroll to the bottom, live appends,
 * thread live replies) and ThreadPanel before it clears a thread's unread on
 * mount. Any other conversation reads as usual. A channel the person marked
 * unread while in it (store/manualUnreadSkip) answers held too, without taking
 * this one slot.
 *
 * `releaseAutoRead({ read: true })` is the person acting in the conversation:
 * the holder's callback then reads it the way an explicit open does. Leaving
 * it (another row, closing it, another page) releases without reading. A
 * `manual` hold (a thread's Mark as Unread) is not ended by scrolling or
 * swiping in it (activityVisit).
 */
let heldId: string | null = null;
let heldManual = false;
let onRead: (() => void) | null = null;
let onEnd: (() => void) | null = null;

/** Holds auto-read for one conversation: a channel or DM id, or a thread's channel id. */
export function holdAutoRead(id: string, hooks: { read: () => void; end?: () => void; manual?: boolean }): void {
  releaseAutoRead({ read: false });
  heldId = id;
  heldManual = hooks.manual ?? false;
  onRead = hooks.read;
  onEnd = hooks.end ?? null;
}

/** Whether auto-read is held for this conversation (this slot, or a channel marked unread while in it). */
export function isAutoReadHeld(id: string | null | undefined): boolean {
  return (heldId !== null && id === heldId) || isManuallyUnread(id);
}

export function heldAutoReadId(): string | null {
  return heldId;
}

/** Whether the held conversation was marked unread by the person (not reopened by Activity). */
export function isAutoReadHoldManual(): boolean {
  return heldId !== null && heldManual;
}

export function releaseAutoRead({ read }: { read: boolean }): void {
  if (heldId === null) return;
  heldId = null;
  heldManual = false;
  const readCallback = onRead;
  const endCallback = onEnd;
  onRead = null;
  onEnd = null;
  endCallback?.();
  if (read) readCallback?.();
}
