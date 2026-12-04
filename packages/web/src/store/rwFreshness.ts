import { create } from "zustand";

// Task #164. The unread and Activity reads come from RisingWave. While it is
// overloaded the server answers either with a remembered body marked
// `X-Raft-Stale` (routes/rwStaleRead.ts) or, with nothing remembered, 503
// `rw_overloaded`. Either way the client keeps what it shows and updates it
// silently when a clean answer arrives (the "may be out of date" notice was
// dropped, artin #triage:#517). This store is that state, per read:
// - `summary`: the cross-server unread summary (rail / switcher dots);
// - `unread`: this server's channel unread counts;
// - `inbox`: the Activity list;
// - `followed`: the followed threads with unread replies.
//
// `fresh`: the last answer was a clean 200. `stale`: what is shown may be old
// (an `X-Raft-Stale` answer, or values seeded from the last saved copy before
// any answer). `unavailable`: the read failed (a 503 that survived the retry,
// a 5xx, no network); whatever was shown before stays. An unavailable answer
// that says RisingWave is not configured (503 `rw_unconfigured`) also keeps its
// code: that read will not catch up on its own, so the notice says the counts
// are temporarily unavailable (StaleCountsNotice, the only notice left).

export type RwSurface = "summary" | "unread" | "inbox" | "followed";
export type RwFreshness = "fresh" | "stale" | "unavailable";
/** The typed RisingWave failure codes of a 5xx body (server routes/errorResponse.ts). */
export type RwUnavailableCode = "rw_overloaded" | "rw_unconfigured" | "rw_read_failed";

export type RwSurfaceState = {
  freshness: RwFreshness;
  /** The server said so (a stale or failed answer), not only "seeded from the saved copy, no answer yet". */
  confirmed: boolean;
  /**
   * The store that keeps this read's values has stored an answer of the
   * server's since the read started over (markRwAnswered): what it holds
   * came from the server and has followed it live since, where before it is
   * empty or the saved copy. Said by that store when it stores the values,
   * not by the transport: an answer it drops (superseded, another server's)
   * stores nothing. A later failed read leaves it true.
   */
  answered: boolean;
  /** The server's `Retry-After` hint (ms) from the last stale or failed answer. */
  retryAfterMs: number | null;
  /** The RisingWave code of the last failed answer, when it carried one. */
  code: RwUnavailableCode | null;
};

export const RW_SURFACES: readonly RwSurface[] = ["summary", "unread", "inbox", "followed"];

const FRESH: RwSurfaceState = { freshness: "fresh", confirmed: false, answered: false, retryAfterMs: null, code: null };

type RwFreshnessState = {
  surfaces: Record<RwSurface, RwSurfaceState>;
};

const initialSurfaces = (): Record<RwSurface, RwSurfaceState> => ({
  summary: FRESH,
  unread: FRESH,
  inbox: FRESH,
  followed: FRESH,
});

export const useRwFreshnessStore = create<RwFreshnessState>(() => ({ surfaces: initialSurfaces() }));

function setSurface(surface: RwSurface, next: RwSurfaceState): void {
  useRwFreshnessStore.setState((state) => {
    const current = state.surfaces[surface];
    if (
      current.freshness === next.freshness
      && current.confirmed === next.confirmed
      && current.answered === next.answered
      && current.retryAfterMs === next.retryAfterMs
      && current.code === next.code
    ) return state;
    return { surfaces: { ...state.surfaces, [surface]: next } };
  });
}

const answeredAlready = (surface: RwSurface): boolean => useRwFreshnessStore.getState().surfaces[surface].answered;

/** The store of this read's values has stored an answer of the server's (RwSurfaceState.answered). */
export function markRwAnswered(surface: RwSurface): void {
  const current = useRwFreshnessStore.getState().surfaces[surface];
  if (!current.answered) setSurface(surface, { ...current, answered: true });
}

/** A clean 200: what is shown is current. */
export function markRwFresh(surface: RwSurface): void {
  setSurface(surface, { freshness: "fresh", confirmed: true, answered: answeredAlready(surface), retryAfterMs: null, code: null });
}

/** An answer the server marked `X-Raft-Stale`. */
export function markRwStale(surface: RwSurface, retryAfterMs: number | null = null): void {
  setSurface(surface, { freshness: "stale", confirmed: true, answered: answeredAlready(surface), retryAfterMs, code: null });
}

/** The read failed; the last values stay. */
export function markRwUnavailable(
  surface: RwSurface,
  retryAfterMs: number | null = null,
  code: RwUnavailableCode | null = null,
): void {
  setSurface(surface, { freshness: "unavailable", confirmed: true, answered: answeredAlready(surface), retryAfterMs, code });
}

/** Values seeded from the saved copy, before any answer: stale, but not confirmed by the server. */
export function markRwSeeded(surface: RwSurface): void {
  const current = useRwFreshnessStore.getState().surfaces[surface];
  if (current.confirmed) return;
  setSurface(surface, { freshness: "stale", confirmed: false, answered: false, retryAfterMs: null, code: null });
}

/** A server switch or sign-out: the server-scoped reads start over (the cross-server summary only on sign-out). */
export function resetRwFreshness(surfaces: readonly RwSurface[] = RW_SURFACES): void {
  useRwFreshnessStore.setState((state) => {
    const next = { ...state.surfaces };
    for (const surface of surfaces) next[surface] = FRESH;
    return { surfaces: next };
  });
}

/**
 * True when one of these reads failed because RisingWave is not configured (503 `rw_unconfigured`,
 * listed): the stale-counts notice stays away and the inbox says unavailable rather than stale.
 */
export function isRwUnconfigured(surfaces: Record<RwSurface, RwSurfaceState>, of: readonly RwSurface[]): boolean {
  return of.some((surface) => surfaces[surface].freshness === "unavailable" && surfaces[surface].code === "rw_unconfigured");
}

export function useRwUnconfigured(of: readonly RwSurface[]): boolean {
  return useRwFreshnessStore((state) => isRwUnconfigured(state.surfaces, of));
}
