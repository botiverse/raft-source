import { useLayoutEffect, useRef, useState } from "react";
import { MESSAGE_DELETE_UNDO_TOAST_CLASS } from "./messageDeleteUndo";

/** Room left between the row and the toast above it. */
const GAP_PX = 8;

/**
 * While a toast about a delete shows (Undo, Deleted, a refusal), the row it is about ("You deleted this
 * message") stays in sight above it (#proj-chat:#65, Kirby): toasts sit just
 * above the composer, so they cover the conversation's last rows, and the
 * last row is the usual one to delete. When the toast covers the row, this
 * gives back how much room to leave under the row (a spacer the row draws
 * after itself) and scrolls the row clear of the toast; 0 otherwise, and
 * once the toast is gone the spacer goes with it.
 */
export function useRowAboveUndoToast(rowId: string, toastSeq: number): number {
  const [room, setRoom] = useState(0);
  /** The room given last (the measure reads it: the row sits that much higher). */
  const roomRef = useRef(0);
  useLayoutEffect(() => {
    if (!toastSeq) {
      roomRef.current = 0;
      setRoom(0);
      return;
    }
    // The toast mounts after the confirm closes; measure once it has laid out.
    let frame = 0;
    let tries = 0;
    const measure = () => {
      const row = document.getElementById(rowId);
      const toasts = [...document.querySelectorAll(`.${MESSAGE_DELETE_UNDO_TOAST_CLASS}`)];
      if (!row || toasts.length === 0) {
        if (tries++ < 30) frame = requestAnimationFrame(measure);
        return;
      }
      // The highest of them (one replacing another may still be leaving). The
      // room already given has lifted the row; without it the row sits that much lower.
      const toastTop = Math.min(...toasts.map((toast) => toast.getBoundingClientRect().top));
      const overlap = row.getBoundingClientRect().bottom + roomRef.current - (toastTop - GAP_PX);
      const next = overlap > 0 ? Math.ceil(overlap) : 0;
      roomRef.current = next;
      setRoom(next);
      // Once the spacer is drawn, the list scrolls the row (and its room) into view.
      if (next > 0) frame = requestAnimationFrame(() => document.getElementById(rowId)?.scrollIntoView({ block: "nearest" }));
    };
    frame = requestAnimationFrame(measure);
    return () => cancelAnimationFrame(frame);
  }, [rowId, toastSeq]);
  return room;
}
