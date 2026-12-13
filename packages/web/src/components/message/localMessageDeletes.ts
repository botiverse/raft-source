import { useMemo } from "react";
import { create } from "zustand";
import type { Message } from "../../store/messageStore";

// What this device shows as deleted before the server has it (#proj-chat:#65):
//
// - `forEveryone`: a delete for everyone waiting for its Undo, or on its way.
//   The row shows its notice ("You deleted this message") at once; the store's
//   `deletedAt` is not touched until the server answers, since it never goes
//   away once set (STICKY_MESSAGE_FACT_KEYS) and Undo must bring the message back.
// - `hiddenForMe`: deleted for me, waiting, on its way or done. Lists leave the
//   message out (as the server's reads do: messageMutationClient.ts), except a
//   thread root with replies, which keeps one line "You deleted this message
//   (only for you)" (the server's placeholder, `hiddenForMe`, once it answers).
//
// Both are this device's only; the server's answer or a refusal ends them
// (messageDeleteUndo.ts).

interface LocalMessageDeletesState {
  /** Message id -> the local time its delete for everyone was confirmed (ISO). */
  forEveryone: Readonly<Record<string, string>>;
  /** Message ids hidden for me on this device. */
  hiddenForMe: Readonly<Record<string, true>>;
  /**
   * Message id -> a number that changes with each toast about its delete
   * (Undo, Deleted, a refusal) while one shows; absent when none
   * does. The row keeps clear of it: useRowAboveUndoToast.
   */
  rowToast: Readonly<Record<string, number>>;
}

export const useLocalMessageDeletes = create<LocalMessageDeletesState>(() => ({
  forEveryone: {},
  hiddenForMe: {},
  rowToast: {},
}));

function without<T>(record: Readonly<Record<string, T>>, id: string): Record<string, T> {
  if (!(id in record)) return record as Record<string, T>;
  const next = { ...record };
  delete next[id];
  return next;
}

export function markDeletedForEveryoneLocally(messageId: string, atIso: string): void {
  useLocalMessageDeletes.setState((state) => ({ forEveryone: { ...state.forEveryone, [messageId]: atIso } }));
}

export function clearDeletedForEveryoneLocally(messageId: string): void {
  useLocalMessageDeletes.setState((state) => ({ forEveryone: without(state.forEveryone, messageId) }));
}

export function markHiddenForMe(messageId: string): void {
  useLocalMessageDeletes.setState((state) => ({ hiddenForMe: { ...state.hiddenForMe, [messageId]: true } }));
}

export function clearHiddenForMe(messageId: string): void {
  useLocalMessageDeletes.setState((state) => ({ hiddenForMe: without(state.hiddenForMe, messageId) }));
}

/** The session ended: nothing of these is the next person's (the same tab, maybe the same server). */
export function forgetLocalMessageDeletes(): void {
  useLocalMessageDeletes.setState({ forEveryone: {}, hiddenForMe: {}, rowToast: {} });
}

/** A toast about this message's delete is showing (`seq`, new for each), or none (null). */
export function setRowToast(messageId: string, seq: number | null): void {
  useLocalMessageDeletes.setState((state) => ({
    rowToast: seq !== null ? { ...state.rowToast, [messageId]: seq } : without(state.rowToast, messageId),
  }));
}

/** Which toast about this message's delete is showing (changes with each), or 0 for none. */
export function useRowToast(messageId: string): number {
  return useLocalMessageDeletes((state) => state.rowToast[messageId] ?? 0);
}

export function useHiddenForMe(messageId: string): boolean {
  return useLocalMessageDeletes((state) => state.hiddenForMe[messageId] === true);
}

/**
 * Whether a message read straight from the store (not through a list, which
 * leaves it out) is one this person deleted for themselves: on this device
 * (waiting for its Undo, or sent), or the server's placeholder for it. Such a
 * reader shows "You deleted this message (only for you)", muted, in its place
 * (a task's source).
 */
export function useShownHiddenForMe(messageId: string | null, message: Pick<Message, "hiddenForMe"> | null | undefined): boolean {
  const here = useLocalMessageDeletes((state) => (messageId ? state.hiddenForMe[messageId] === true : false));
  return here || message?.hiddenForMe === true;
}

/**
 * A list's messages as this device shows them: a delete for everyone still
 * waiting reads as deleted (so grouping and the row draw its notice), and a
 * message hidden for me is left out, unless `keepHidden` says it stays (a
 * thread root with replies, which draws its own line). The same array back
 * when nothing applies, so a list's memos hold.
 */
export function applyLocalMessageDeletes<T extends Pick<Message, "id" | "deletedAt" | "hiddenForMe">>(
  messages: T[],
  state: Pick<LocalMessageDeletesState, "forEveryone" | "hiddenForMe">,
  keepHidden?: (message: T) => boolean,
): T[] {
  const { forEveryone, hiddenForMe } = state;
  let changed = false;
  const next: T[] = [];
  for (const message of messages) {
    if (hiddenForMe[message.id] && message.hiddenForMe !== true && !keepHidden?.(message)) {
      changed = true;
      continue;
    }
    const localDeletedAt = forEveryone[message.id];
    if (localDeletedAt && !message.deletedAt) {
      changed = true;
      next.push({ ...message, deletedAt: localDeletedAt });
      continue;
    }
    next.push(message);
  }
  return changed ? next : messages;
}

/** `applyLocalMessageDeletes` for a list component. */
export function useLocalMessageDeletesApplied<T extends Pick<Message, "id" | "deletedAt" | "hiddenForMe">>(
  messages: T[],
  keepHidden?: (message: T) => boolean,
): T[] {
  const forEveryone = useLocalMessageDeletes((state) => state.forEveryone);
  const hiddenForMe = useLocalMessageDeletes((state) => state.hiddenForMe);
  return useMemo(
    () => applyLocalMessageDeletes(messages, { forEveryone, hiddenForMe }, keepHidden),
    [forEveryone, hiddenForMe, keepHidden, messages],
  );
}
