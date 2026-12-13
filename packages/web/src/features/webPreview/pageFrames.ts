import { useCallback, useEffect, useRef, useState } from "react";

/**
 * A page's frame on the shared frame host layer (#proj-workspace:#467/#470; design 第 9.1 版 / artifact v16, module
 * table, row "存活与 Esc"): pages live in the fixed layer and are never reparented; the layer keeps at most 8 hidden
 * ones and unloads the one unseen longest (reloaded when it shows again); a page never unloads while it shows or
 * while it is busy. On the web only web pages are frames (no App tabs there, v16); Raft Desktop's pages are
 * its built-in browser's native views.
 *
 * Busy is the first load. A page that never finishes loading must not stay busy, and so unevictable, for ever: it
 * stops being busy after PAGE_FIRST_LOAD_BUSY_MS (#470 follow-up).
 */
export const PAGE_FIRST_LOAD_BUSY_MS = 15_000;

/**
 * The first-load busy flag of a frame whose layer entry id is `hostedId`: busy until its load event or
 * `firstLoadBusyMs`, whichever comes first; busy again for a new id (a reload). Once the layer evicts it there is no
 * frame, so it isn't busy and no timer runs. The frame comes back as a fresh one when its tab shows again and is busy
 * from that moment, with the whole `firstLoadBusyMs`; counting from the eviction would leave a tab shown again later
 * loading unprotected (#proj-workspace:#479). `onLoad` and `frameRef` go on the iframe, `onEvict` on the entry.
 */
export type FirstLoadBusy = {
  busy: boolean;
  onLoad: () => void;
  onEvict: () => void;
  /** The iframe's ref: the frame mounting again after an eviction starts its first load over. */
  frameRef: (frame: HTMLIFrameElement | null) => void;
};

export function useFirstLoadBusy(hostedId: string, firstLoadBusyMs = PAGE_FIRST_LOAD_BUSY_MS): FirstLoadBusy {
  const [settledId, setSettledId] = useState<string | null>(null);
  // Evicted and not shown again yet: no frame, so not busy and no give-up timer.
  const [evicted, setEvicted] = useState(false);
  const evictedRef = useRef(false);
  // Bumped when the fresh frame mounts, so the give-up timer starts over from then.
  const [round, setRound] = useState(0);
  const onLoad = useCallback(() => setSettledId(hostedId), [hostedId]);
  const onEvict = useCallback(() => {
    evictedRef.current = true;
    setEvicted(true);
  }, []);
  const frameRef = useCallback((frame: HTMLIFrameElement | null) => {
    if (!frame || !evictedRef.current) return;
    evictedRef.current = false;
    setEvicted(false);
    setSettledId(null);
    setRound((n) => n + 1);
  }, []);
  const busy = !evicted && settledId !== hostedId;
  useEffect(() => {
    if (!busy) return;
    const timer = setTimeout(() => setSettledId(hostedId), firstLoadBusyMs);
    return () => clearTimeout(timer);
  }, [busy, firstLoadBusyMs, hostedId, round]);
  return { busy, onLoad, onEvict, frameRef };
}
