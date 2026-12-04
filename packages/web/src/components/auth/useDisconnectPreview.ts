import type { SecurityRevokePreview, SecurityRevokePreviewTotals } from "@botiverse/raft-shared";
import { useEffect, useReducer, useRef } from "react";

/** undefined: still reading; null: the read failed (the caller keeps its general warning). */
export type DisconnectPreviewState = SecurityRevokePreview | null | undefined;
/** The reset page's: also totals only, for a person with two-step verification on. */
export type PasswordDisconnectPreviewState = SecurityRevokePreview | SecurityRevokePreviewTotals | null | undefined;

/**
 * Reads `load` once per `key` (a new key reads again; null skips the read).
 * The answer of an earlier key never lands after a later one.
 */
type Read<T> = { key: string | null; preview: T | null | undefined };
type ReadEvent<T> = { type: "closed" } | { type: "answered"; key: string; preview: T | null };

function readReducer<T>(state: Read<T>, event: ReadEvent<T>): Read<T> {
  if (event.type === "closed") return state.key === null ? state : { key: null, preview: undefined };
  return { key: event.key, preview: event.preview };
}

export function useDisconnectPreview<T extends SecurityRevokePreview | SecurityRevokePreviewTotals>(key: string | null, load: () => Promise<T | null>): T | null | undefined {
  const [state, dispatch] = useReducer(readReducer<T>, { key: null, preview: undefined });
  // `load` is read for `key`: a caller's new closure for the same key does not read again.
  const loadRef = useRef(load);
  useEffect(() => {
    loadRef.current = load;
  }, [load]);
  useEffect(() => {
    // Closed: forget the answer, so reopening never shows one the server no longer stands behind.
    if (key === null) {
      dispatch({ type: "closed" });
      return;
    }
    let cancelled = false;
    loadRef.current().then((preview) => {
      if (!cancelled) dispatch({ type: "answered", key, preview });
    }, () => {
      if (!cancelled) dispatch({ type: "answered", key, preview: null });
    });
    return () => {
      cancelled = true;
    };
  }, [key]);
  return state.key === key ? state.preview : undefined;
}
