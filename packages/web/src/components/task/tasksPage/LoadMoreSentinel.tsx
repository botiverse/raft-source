import { useEffect, useRef } from "react";
import type { RefObject } from "react";
import { useIntl } from "react-intl";
import { Button } from "@botiverse/raft-ui";

/** How far ahead of the end the next page is read (~12–14 compact rows ahead: avoids firing page 2 on idle initial load of 40 rows, while prefetching as soon as scrolling starts). */
const LOAD_AHEAD_MARGIN = "500px";

/**
 * The end of a group or column of the Tasks page: reaching it (scrolled into
 * view, within a screenful's margin) reads the next page. The observer starts
 * over after every read, so a short page that leaves the end in view reads
 * on. After a failed read it waits for a press instead.
 */
export function LoadMoreSentinel({ onLoadMore, loading, failed, rootRef, testId }: {
  onLoadMore: () => void;
  loading: boolean;
  failed: boolean;
  /** Optional scroll container element; defaults to the enclosing board column's scroller, else the browser viewport. */
  rootRef?: RefObject<Element | null>;
  testId?: string;
}) {
  const { formatMessage } = useIntl();
  const ref = useRef<HTMLDivElement>(null);
  const loadRef = useRef(onLoadMore);
  useEffect(() => {
    loadRef.current = onLoadMore;
  }, [onLoadMore]);

  useEffect(() => {
    const node = ref.current;
    if (!node || loading || failed || typeof IntersectionObserver === "undefined") return;
    // In a board column the column scrolls (BoardColumnCards): the margin ahead is its, not the window's.
    const root = rootRef?.current ?? node.closest<HTMLElement>("[data-task-column-scroller]");
    // If the scroll container already overflows well past the fold (> 64px hidden
    // below) and sits at the very top (scrollTop === 0), defer the 500px
    // look-ahead fetch until the user scrolls: otherwise a 40-row first page on
    // a 1080p+ viewport immediately intersects the 500px margin and triggers an
    // idle Page-2 waterfall (40 -> 80 rows, +1 RTT).
    const isIdleOverflowAtTop = () =>
      root !== null
      && root.scrollTop <= 0
      && root.clientHeight > 0
      && root.scrollHeight > root.clientHeight + 64;

    let deferredUntilScroll = false;
    let onScroll: (() => void) | null = null;
    const clearScrollListener = () => {
      if (root && onScroll) {
        root.removeEventListener("scroll", onScroll);
        onScroll = null;
      }
      deferredUntilScroll = false;
    };

    const observer = new IntersectionObserver((entries) => {
      if (!entries.some((entry) => entry.isIntersecting)) return;
      if (isIdleOverflowAtTop()) {
        if (!deferredUntilScroll && root) {
          deferredUntilScroll = true;
          onScroll = () => {
            if (root.scrollTop > 0) {
              clearScrollListener();
              loadRef.current();
            }
          };
          root.addEventListener("scroll", onScroll, { passive: true });
        }
        return;
      }
      clearScrollListener();
      loadRef.current();
    }, { root, rootMargin: LOAD_AHEAD_MARGIN });
    observer.observe(node);
    return () => {
      clearScrollListener();
      observer.disconnect();
    };
  }, [loading, failed, rootRef]);

  if (failed) {
    return (
      <Button type="button" size="md" variant="outline" className="w-full" onClick={onLoadMore} data-testid={testId}>
        {formatMessage({ id: "task.page.retry" })}
      </Button>
    );
  }
  return (
    <div ref={ref} className="h-px w-full" aria-hidden="true" data-testid={testId} data-loading={loading || undefined} />
  );
}
