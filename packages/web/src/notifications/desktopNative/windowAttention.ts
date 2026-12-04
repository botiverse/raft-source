// Whether the user is in front of the Raft Desktop window, from the shell's
// window-activity facts (raftDesktop.getWindowActivity / onWindowActivity).
//
// Subscribe first; an older async initial snapshot must not overwrite a later
// hide/focus event. `onChange` hears only real native states (never the
// "unknown" default), so a consumer that reports attention outward cannot
// report a guess. `away` (idle or screen locked) and the raw state (its
// system-wide last-input time and screen lock) are passed along for the
// presence report (notifications/presenceReport.ts), which reports them
// whatever the window's focus.

import { isDesktopWindowAttended } from "@botiverse/raft-shared";
import type { DesktopSystemResume, DesktopWindowActivity } from "@botiverse/raft-shared";

/** Matches main's AWAY_POLL_MS (30 s) when pulling activity on secondary server views. */
export const SECONDARY_VIEW_ACTIVITY_POLL_MS = 30_000;

export interface WindowActivityBridge {
  getWindowActivity?: () => Promise<DesktopWindowActivity | null>;
  onWindowActivity?: (handler: (state: DesktopWindowActivity) => void) => () => void;
  onFocusChange?: (handler: (focused: boolean) => void) => () => void;
  onSystemResume?: (handler: (event: DesktopSystemResume) => void) => () => void;
  serverViews?: { readonly serverId: string | null };
}

/** Settled follow-up check after companion-window focus transitions. */
const FOCUS_SETTLE_DELAY_MS = 75;

export interface WindowAttentionTimers {
  setInterval(handler: () => void, ms: number): unknown;
  clearInterval(handle: unknown): void;
  setTimeout?(handler: () => void, ms: number): unknown;
  clearTimeout?(handle: unknown): void;
}

const defaultTimers: WindowAttentionTimers = {
  setInterval: (handler, ms) => globalThis.setInterval(handler, ms),
  clearInterval: (handle) => globalThis.clearInterval(handle as ReturnType<typeof globalThis.setInterval>),
  setTimeout: (handler, ms) => globalThis.setTimeout(handler, ms),
  clearTimeout: (handle) => globalThis.clearTimeout(handle as ReturnType<typeof globalThis.setTimeout>),
};

export interface WindowAttention {
  isAttended(): boolean;
  dispose(): void;
}

export function observeWindowAttention(
  bridge: WindowActivityBridge,
  onChange?: (attended: boolean, away: boolean, state: DesktopWindowActivity) => void,
  options?: {
    timers?: WindowAttentionTimers;
    doc?: Pick<Document, "addEventListener" | "removeEventListener">;
    win?: Pick<Window, "addEventListener" | "removeEventListener">;
  },
): WindowAttention {
  let disposed = false;
  let hasSnapshot = false;
  let revision = -1;
  let attended = true; // unknown: avoid surprising notifications before the snapshot
  let awayState = false;
  let lockedState = false;
  const accept = (state: DesktopWindowActivity | null) => {
    if (disposed || !state || state.revision < revision) return;
    const nextAttended = isDesktopWindowAttended(state);
    const nextAway = state.away === true;
    const nextLocked = state.locked === true;
    if (
      hasSnapshot
      && state.revision === revision
      && nextAttended === attended
      && nextAway === awayState
      && nextLocked === lockedState
    ) {
      return;
    }
    hasSnapshot = true;
    revision = state.revision;
    attended = nextAttended;
    awayState = nextAway;
    lockedState = nextLocked;
    onChange?.(attended, nextAway, state);
  };
  const pull = () => {
    void bridge.getWindowActivity?.().then(accept).catch(() => { /* wait for the next native event */ });
  };
  const stops: Array<() => void> = [];
  const unsubscribe = bridge.onWindowActivity?.(accept);
  if (unsubscribe) stops.push(unsubscribe);

  // Secondary server pages (`serverViews.serverId !== null`) do not receive
  // `app:window-activity` pushes from main; pull `getWindowActivity` on native
  // focus/resume pushes, document visibility/focus transitions, and the 30 s
  // idle cadence so away, locked and attended states stay fresh.
  const secondaryView = typeof bridge.serverViews?.serverId === "string" && bridge.serverViews.serverId.length > 0;
  if (secondaryView && typeof bridge.getWindowActivity === "function") {
    const timers = options?.timers ?? defaultTimers;
    const doc = options?.doc ?? (typeof document !== "undefined" ? document : undefined);
    const win = options?.win ?? (typeof window !== "undefined" ? window : undefined);
    let settleTimer: unknown = null;
    const clearSettle = () => {
      if (settleTimer !== null) {
        (timers.clearTimeout ?? defaultTimers.clearTimeout!)(settleTimer);
        settleTimer = null;
      }
    };
    const pullAndSettle = () => {
      pull();
      clearSettle();
      settleTimer = (timers.setTimeout ?? defaultTimers.setTimeout!)(() => {
        settleTimer = null;
        pull();
      }, FOCUS_SETTLE_DELAY_MS);
    };
    stops.push(clearSettle);
    const offFocus = bridge.onFocusChange?.(() => pullAndSettle());
    if (offFocus) stops.push(offFocus);
    const offResume = bridge.onSystemResume?.(() => pull());
    if (offResume) stops.push(offResume);
    if (doc) {
      doc.addEventListener("visibilitychange", pull);
      stops.push(() => doc.removeEventListener("visibilitychange", pull));
    }
    if (win) {
      win.addEventListener("focus", pull);
      win.addEventListener("blur", pullAndSettle);
      stops.push(() => {
        win.removeEventListener("focus", pull);
        win.removeEventListener("blur", pullAndSettle);
      });
    }
    const interval = timers.setInterval(pull, SECONDARY_VIEW_ACTIVITY_POLL_MS);
    stops.push(() => timers.clearInterval(interval));
  }

  pull();
  return {
    isAttended: () => attended,
    dispose: () => {
      disposed = true;
      for (const stop of stops) stop();
    },
  };
}
