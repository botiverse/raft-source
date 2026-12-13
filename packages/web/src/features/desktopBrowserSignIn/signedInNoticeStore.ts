import { useCallback, useEffect, useState } from "react";
import { create } from "zustand";

/** How long a notice stays once shown, while the pointer or the focus isn't on it (Kirby c0992fb0: 5 s). */
export const SIGNED_IN_NOTICE_MS = 5_000;
/** Its fade, in and out. */
export const SIGNED_IN_NOTICE_FADE_MS = 200;

/** A sign-in Raft made for a page without asking (the consent sheet skipped), shown beside that page. */
export interface SignedInNotice {
  /** The App's name: the rail item's tooltip says it (the address row already names the App to the eye). */
  app: string;
  /** Tells one sign-in's notice from the next in the same place (each one starts its own five seconds). */
  key: number;
}

interface SignedInNoticeState {
  /**
   * By where it shows: a built-in browser tab's id (its address row), or a rail-owned browser's owner
   * (railBrowserOwner: the App's rail item, its page having no Raft bar over it).
   */
  byPlace: Record<string, SignedInNotice>;
  show: (place: string, app: string) => void;
  /** Ends that notice, and only that one: a later sign-in in the same place keeps its own. */
  end: (place: string, key: number) => void;
}

let nextKey = 1;

/**
 * The "Signed in with Raft" notices (#proj-workspace:#496, Kirby c0992fb0 / f1c95da2): set by
 * DesktopBrowserSignInHost when it signs a page in without the sheet, drawn by SignedInWithRaftNotice in the address
 * row above a built-in browser tab's page, or by RailAppSignedInCheck on the rail item of an App in the main area.
 * Never over the page: a toast there hid the page's native view for its whole life, so the page took no press.
 */
export const useSignedInNoticeStore = create<SignedInNoticeState>((set) => ({
  byPlace: {},
  show: (place, app) => set((state) => ({ byPlace: { ...state.byPlace, [place]: { app, key: nextKey++ } } })),
  end: (place, key) => set((state) => {
    if (state.byPlace[place]?.key !== key) return state;
    const { [place]: _ended, ...rest } = state.byPlace;
    return { byPlace: rest };
  }),
}));

/**
 * A shown notice's life: drawn transparent first ("in"), then "shown"; after SIGNED_IN_NOTICE_MS with nothing holding
 * it, "out", and gone from the store SIGNED_IN_NOTICE_FADE_MS later. `hold(true)` keeps it (and brings it back while
 * it fades); `hold(false)` starts its time over. Mount it keyed by the notice, so a second sign-in in the same place
 * starts over.
 */
export function useSignedInNoticeLife(place: string, key: number): { phase: "in" | "shown" | "out"; hold: (on: boolean) => void } {
  const end = useSignedInNoticeStore((s) => s.end);
  const [appeared, setAppeared] = useState(false);
  const [held, setHeld] = useState(false);
  const [expired, setExpired] = useState(false);
  useEffect(() => {
    const frame = requestAnimationFrame(() => setAppeared(true));
    return () => cancelAnimationFrame(frame);
  }, []);
  useEffect(() => {
    if (held) return;
    const timer = setTimeout(() => setExpired(true), SIGNED_IN_NOTICE_MS);
    return () => clearTimeout(timer);
  }, [held]);
  useEffect(() => {
    if (!expired) return;
    const timer = setTimeout(() => end(place, key), SIGNED_IN_NOTICE_FADE_MS);
    return () => clearTimeout(timer);
  }, [end, expired, key, place]);
  const hold = useCallback((on: boolean) => {
    setHeld(on);
    if (on) setExpired(false);
  }, []);
  return { phase: !appeared ? "in" : expired ? "out" : "shown", hold };
}

/** The notice of the rail-owned browser `owner` (an App in the main area: its rail item's check), or null. */
export function useRailSignedInNotice(owner: string | null): SignedInNotice | null {
  return useSignedInNoticeStore((s) => (owner ? s.byPlace[owner] ?? null : null));
}
