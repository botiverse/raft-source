import { useCallback, useEffect, useMemo, useRef } from "react";

// The element is the source of truth for its time: written outside a component's render scope.
function writeTime(element: HTMLVideoElement, seconds: number) {
  const end = Number.isFinite(element.duration) ? element.duration : seconds;
  element.currentTime = Math.min(Math.max(seconds, 0), end);
}

/**
 * Seeks that wait for the one in flight: while the video is still seeking, only the latest target is
 * kept, and it is written when that seek lands (`seeked`). A held `.` or a dragged scrubber asks for
 * a seek every few milliseconds, and writing currentTime again before the last seek lands leaves
 * Chromium stuck seeking or thrashes its media pipeline (Aw Snap / error code 11,
 * videoTimestampSeekCoalesce.ts). `target(now)` is where the video is going: the base of the next step.
 * With no seek waiting it is `now()`, the time of the frame on screen (raft-ui getCurrentTime), not
 * `currentTime`: paused, the picture can show a frame after the clock's (raft-design patterns/video.md).
 */
export function useSettledSeek(element: HTMLVideoElement | null): { seek: (seconds: number) => void; target: (now: () => number) => number } {
  const pending = useRef<number | null>(null);
  useEffect(() => {
    if (!element) return undefined;
    const onSeeked = () => {
      const next = pending.current;
      pending.current = null;
      if (next !== null) writeTime(element, next);
    };
    element.addEventListener("seeked", onSeeked);
    return () => {
      element.removeEventListener("seeked", onSeeked);
      pending.current = null;
    };
  }, [element]);
  const seek = useCallback((seconds: number) => {
    if (!element || !Number.isFinite(seconds)) return;
    if (element.seeking) pending.current = seconds;
    else writeTime(element, seconds);
  }, [element]);
  const target = useCallback((now: () => number) => pending.current ?? now(), []);
  return useMemo(() => ({ seek, target }), [seek, target]);
}

// The element is the source of truth for its speed: written outside a component's render scope.
function keepRate(element: HTMLVideoElement) {
  element.defaultPlaybackRate = element.playbackRate;
}

/**
 * Keep the speed the person chose (the menu, < >) for the next source too: a refreshed media URL (a new
 * src) loads at the element's default rate, so the default follows every change.
 */
export function useKeepPlaybackRate(element: HTMLVideoElement | null): void {
  useEffect(() => {
    if (!element) return undefined;
    const sync = () => keepRate(element);
    element.addEventListener("ratechange", sync);
    return () => element.removeEventListener("ratechange", sync);
  }, [element]);
}
