import { useEffect } from "react";

import { isBootTimingReported, markBootMilestone } from "../boot/bootTiming";
import { openFirstScreenGate } from "../boot/deferredUi";
import { pageView, useViewSwitchPaint } from "./viewSwitchSpan";
import type { NonConversationPageSurface, ViewListState } from "./viewSwitchSpan";

/**
 * Unified performance lifecycle hook for non-conversation core server pages
 * (Tasks, Activity, Artifacts, Computers, Members, Saved):
 *
 * 1. Ends in-flight `web.view.switch` spans once the page renders data (or
 *    fails), giving every rail switch the same real-user latency breakdown
 *    channels already have (`cache`, `requests`, `bytes`, `ttfb_ms`, `render_ms`).
 * 2. Marks `slock.web.boot_timing`'s `content` milestone on direct landings so
 *    real-user `content_ms` reflects actual data readiness rather than `frame_ms`.
 * 3. Opens the first-screen gate (`openFirstScreenGate`) as soon as initial
 *    data settles instead of holding deferred work for the 4s fallback timer.
 */
export function usePagePerformance(
  surface: NonConversationPageSurface,
  state: ViewListState,
  options?: { viewKey?: string; enabled?: boolean },
): void {
  const enabled = options?.enabled !== false;
  useViewSwitchPaint(enabled ? (options?.viewKey ?? pageView(surface)) : null, state);
  const settled = enabled && state !== "pending";
  useEffect(() => {
    if (!settled) return;
    if (!isBootTimingReported()) markBootMilestone("content");
    openFirstScreenGate();
  }, [settled]);
}
