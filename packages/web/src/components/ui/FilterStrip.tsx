import { useCallback } from "react";
import type { FocusEvent, ReactNode } from "react";
import { ScrollArea, useOverflowEdges } from "@botiverse/raft-ui";

/**
 * A phone's row of filters: their text is never cut, so a row that doesn't fit
 * scrolls sideways, its scrollbar hidden, the side that hides more fading
 * (`mask-fade-x`, Raft DS › Spacing › Edges fade). The phone toolbars of
 * Artifacts and Computers use it (Raft DS › Select › Filters), as the Apps
 * toolbar's filter strip; a candidate for raft-ui. raft-ui's `useOverflowEdges`
 * (as TabsList) keeps `data-overflow` current on every scroll, resize and change
 * of what is in the row, so the fade is gone at the end, and a vertical wheel
 * scrolls it. A button that takes
 * focus comes into view clear of the 24px fade (`scroll-px-6`). The row's 44px of
 * padding is its buttons' hit area, which a scroller would otherwise clip.
 *
 * The scroller is a horizontal raft-ui ScrollArea set up as raft-ui's strip of
 * composer attachments: a small scrollbar only while it scrolls, no tab stop of
 * its own (each filter is one). The row and its padding are its content.
 */
export function FilterStrip({ children, testId }: { children: ReactNode; testId?: string }) {
  const ref = useOverflowEdges<HTMLDivElement>();
  const reveal = useCallback((event: FocusEvent<HTMLDivElement>) => {
    // Optional: not every environment lays out (jsdom has no scrollIntoView).
    event.target.scrollIntoView?.({ block: "nearest", inline: "nearest" });
  }, []);
  return (
    <ScrollArea
      ref={ref}
      onFocus={reveal}
      orientation="horizontal"
      overscroll="contain"
      size="small"
      trigger="scroll"
      tabIndex={-1}
      className="-mx-1 -my-1.5 min-w-0 scroll-px-6 mask-fade-x"
      contentClassName="flex items-center gap-2 px-1 py-1.5"
      data-testid={testId}
    >
      {children}
    </ScrollArea>
  );
}
