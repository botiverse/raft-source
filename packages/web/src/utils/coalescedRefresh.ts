/**
 * Coalesces bursts of "something changed, reload X" into one reload.
 *
 * - The first request opens a window of `delayMs`; requests inside it join the
 *   same reload instead of starting their own.
 * - While the page is hidden nothing is fetched: the request is remembered and
 *   runs once the page is visible again (`flushIfPending`).
 *
 * Used for the followed-thread list, which a busy channel would otherwise
 * reload on every reply into a thread that is not in the local list yet.
 */
export type CoalescedRefresh = {
  /** Ask for a reload; coalesced with others in the window, deferred while hidden. */
  request: () => void;
  /**
   * Ask for a reload now (the caller has waited out its own window already):
   * folds in any scheduled or deferred requests, or defers while hidden.
   */
  requestNow: () => void;
  /** Run a reload that was deferred while the page was hidden. */
  flushIfPending: () => void;
  /** Drop any scheduled or deferred reload. */
  cancel: () => void;
};

export function createCoalescedRefresh({
  run,
  delayMs,
  isVisible,
  schedule = (callback, ms) => setTimeout(callback, ms),
  clear = (handle) => clearTimeout(handle as ReturnType<typeof setTimeout>),
}: {
  /** `asks`: how many requests this reload stands for (deferred ones included). */
  run: (asks: number) => void;
  delayMs: number;
  isVisible: () => boolean;
  schedule?: (callback: () => void, ms: number) => unknown;
  clear?: (handle: unknown) => void;
}): CoalescedRefresh {
  let timer: unknown = null;
  let deferred = false;
  let asks = 0;

  const request = () => {
    asks += 1;
    schedule_();
  };
  const requestNow = () => {
    asks += 1;
    if (timer !== null) clear(timer);
    timer = null;
    if (!isVisible()) {
      deferred = true;
      return;
    }
    deferred = false;
    const folded = Math.max(1, asks);
    asks = 0;
    run(folded);
  };
  const schedule_ = () => {
    if (!isVisible()) {
      deferred = true;
      return;
    }
    if (timer !== null) return;
    timer = schedule(() => {
      timer = null;
      if (!isVisible()) {
        deferred = true;
        return;
      }
      const folded = Math.max(1, asks);
      asks = 0;
      run(folded);
    }, delayMs);
  };

  return {
    request,
    requestNow,
    flushIfPending: () => {
      if (!deferred || !isVisible()) return;
      deferred = false;
      schedule_();
    },
    cancel: () => {
      if (timer !== null) clear(timer);
      timer = null;
      deferred = false;
      asks = 0;
    },
  };
}
