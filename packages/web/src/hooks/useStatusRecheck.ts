import { useCallback, useEffect, useRef, useState } from "react";

// #587 rule 1: a status the page can look up itself is checked by the page.
// Check once when the person comes back to the tab (or the window, for links
// the desktop app opens in the system browser) and, while the status is still
// waiting, every `intervalMs` while the tab is visible. A manual "Check again"
// runs the same check; `check` is told which kind it is, so a failed
// automatic check can keep the last good state.
//
// Checks run one at a time, so answers arrive in order. A check asked for
// while one runs is not dropped: one more runs when the current one settles,
// so a press right after finishing setup elsewhere never gets an answer
// fetched before it. (An automatic trigger within 100 ms of the running
// check's start is the same moment, e.g. focus and visibilitychange together,
// and adds nothing.) `check` must settle: give its request a timeout.
//
// `enabled: false` turns off every automatic check (a status that has
// reached its end, or a person who can't run the check); a press still works.
//
// `initial` runs the first check on mount (as an automatic one: with nothing
// shown yet, `check` reports its failure anyway).
//
// `checking` is true while a manual check runs, or an automatic one has taken
// longer than a second; quick automatic checks stay silent.
const SLOW_AUTOMATIC_CHECK_MS = 1000;
// focus and visibilitychange arrive within a few ms of each other.
const SAME_MOMENT_MS = 100;

export function useStatusRecheck({ check, waiting, intervalMs, initial = false, enabled = true }: {
  check: (manual: boolean) => Promise<unknown>;
  waiting: boolean;
  intervalMs?: number;
  initial?: boolean;
  enabled?: boolean;
}): { checking: boolean; recheck: () => void } {
  const [checking, setChecking] = useState(false);
  const checkRef = useRef(check);
  useEffect(() => { checkRef.current = check; }, [check]);
  // When the running check started, or null when none runs.
  const runningSince = useRef<number | null>(null);
  // A check asked for mid-flight: null when none, else whether any was manual.
  const queued = useRef<boolean | null>(null);
  const unmounted = useRef(false);
  useEffect(() => {
    unmounted.current = false;
    return () => {
      unmounted.current = true;
      queued.current = null;
    };
  }, []);

  const run = useCallback(function start(manual: boolean) {
    if (unmounted.current) return;
    if (manual) setChecking(true);
    if (runningSince.current !== null) {
      if (!manual && Date.now() - runningSince.current < SAME_MOMENT_MS) return;
      queued.current = (queued.current ?? false) || manual;
      return;
    }
    runningSince.current = Date.now();
    const slow = manual ? undefined : setTimeout(() => setChecking(true), SLOW_AUTOMATIC_CHECK_MS);
    void Promise.resolve()
      .then(() => checkRef.current(manual))
      .then(() => undefined, () => undefined)
      .finally(() => {
        clearTimeout(slow);
        runningSince.current = null;
        const next = queued.current;
        queued.current = null;
        if (next === null) setChecking(false);
        else start(next);
      });
  }, []);

  const initialRef = useRef(initial);
  const enabledRef = useRef(enabled);
  useEffect(() => { enabledRef.current = enabled; }, [enabled]);

  useEffect(() => {
    if (!initialRef.current || !enabledRef.current) return;
    const id = setTimeout(() => run(false), 0);
    return () => clearTimeout(id);
  }, [run]);

  useEffect(() => {
    const onVisibilityChange = () => {
      if (enabledRef.current && document.visibilityState === "visible") run(false);
    };
    const onFocus = () => {
      if (enabledRef.current) run(false);
    };
    document.addEventListener("visibilitychange", onVisibilityChange);
    window.addEventListener("focus", onFocus);
    return () => {
      document.removeEventListener("visibilitychange", onVisibilityChange);
      window.removeEventListener("focus", onFocus);
    };
  }, [run]);

  useEffect(() => {
    if (!enabled || !waiting || !intervalMs) return;
    const id = setInterval(() => {
      if (document.visibilityState === "visible") run(false);
    }, intervalMs);
    return () => clearInterval(id);
  }, [enabled, waiting, intervalMs, run]);

  const recheck = useCallback(() => run(true), [run]);
  return { checking, recheck };
}
