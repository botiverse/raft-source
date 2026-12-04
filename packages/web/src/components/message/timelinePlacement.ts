import { useMemo, useRef } from "react";

export type TimelineAlign = "start" | "center" | "end";

/** A message the timeline put in view by itself, how, and the scroller's height then (null: not read yet). */
interface TimelinePlacement {
  id: string;
  align: TimelineAlign;
  height: number | null;
}

/**
 * The message the timeline last put in view by itself (a focus, a remembered row, a jump asked for) and how,
 * until the reader takes the view over: a touch of the list, a scroll gesture, a reading action, another kind
 * of jump (`clear`). A height change of the scroller before then (chrome arriving late above or below it: the
 * desktop-link banner, an announcement, a taller composer) puts it there again, as a width change keeps its
 * top message (timelineWidthAnchor.ts). Keeping the scrollTop instead can push a centred or end-clamped reply
 * below the fold (#triage:#650).
 *
 * `place` records a placement; `take` reads the scroller's height, keeps it, and gives back the placement when
 * that height differs from the one it was placed at (else null).
 */
export function useTimelinePlacement(listEl: () => HTMLElement | null): {
  place: (id: string, align: TimelineAlign) => void;
  clear: () => void;
  take: (el: HTMLElement) => { id: string; align: TimelineAlign } | null;
} {
  const placed = useRef<TimelinePlacement | null>(null);
  return useMemo(() => ({
    place: (id: string, align: TimelineAlign) => {
      placed.current = { id, align, height: listEl()?.clientHeight ?? null };
    },
    clear: () => {
      placed.current = null;
    },
    take: (el: HTMLElement) => {
      const current = placed.current;
      if (!current) return null;
      const was = current.height;
      current.height = el.clientHeight;
      return was !== null && Math.abs(el.clientHeight - was) >= 0.5 ? { id: current.id, align: current.align } : null;
    },
  }), [listEl]);
}
