import { Children, useEffect, useState } from "react";
import type { ReactNode } from "react";
import { ScrollArea, useOverflowEdges } from "@botiverse/raft-ui";

/**
 * Cards (>=250px) and phone rows (>=320px) always fit 4 compact-row slots
 * (<=132px) without overflowing. Desktop list rows can narrow down to 96px
 * (`RACK_SLOTS_MIN_PX`) or less on offline rows, so callers pass `inlineMaxSlots={1}`
 * there to keep horizontal scrolling active whenever 2+ slots could overflow.
 */
const DEFAULT_INLINE_STRIP_MAX_SLOTS = 4;

function ScrollableRackSlotStrip({ testId, hideScrollbar, children }: {
  testId: string;
  hideScrollbar: boolean;
  children: ReactNode;
}) {
  // Defer useOverflowEdges until after the initial commit frame so mounting
  // many strips does not force synchronous read/write layout thrashing inside
  // React's ref callback commit pass.
  const [overflowReady, setOverflowReady] = useState(() => typeof requestAnimationFrame !== "function");
  useEffect(() => {
    if (overflowReady) return undefined;
    const id = requestAnimationFrame(() => setOverflowReady(true));
    return () => cancelAnimationFrame(id);
  }, [overflowReady]);

  // A vertical wheel stays with the rack's list: a row's strip doesn't take it.
  const ref = useOverflowEdges<HTMLDivElement>({ enabled: overflowReady, wheel: false });

  return (
    <ScrollArea
      ref={ref}
      orientation="horizontal"
      overscroll="contain"
      size="small"
      trigger={hideScrollbar ? "scroll" : "hover"}
      tabIndex={-1}
      className="relative z-raised -m-1 w-fit max-w-[calc(100%+0.5rem)] min-w-0 mask-fade-x"
      contentClassName="flex items-center gap-1 p-1"
      data-testid={testId}
    >
      {children}
    </ScrollArea>
  );
}

/**
 * A computer row's agent slots on one line that scrolls sideways when there
 * are more than fit, so every row keeps the rack's height. A side with more
 * slots beyond it fades out (raft-ui `mask-fade-x`, 24px, on the side
 * `data-overflow` names, kept current by raft-ui's `useOverflowEdges`), so a cut avatar reads as "more this way" rather
 * than as a clipped one. The padding keeps the focus ring and the activity
 * light inside the scroll box; the negative margin keeps the first avatar on
 * the column's edge. Above its row's stretched link (ComputersRack) and only
 * as wide as its slots, so the strip still scrolls and the room beside it
 * still opens the computer.
 *
 * A horizontal raft-ui ScrollArea, set up as raft-ui's own strip of composer
 * attachments: a small overlay scrollbar that takes no height, and no tab
 * stop of its own (each slot is one, and comes into view when focused).
 */
export function RackSlotStrip({ testId, hideScrollbar = false, inlineMaxSlots = DEFAULT_INLINE_STRIP_MAX_SLOTS, children }: {
  testId: string;
  /** A card's strip: its scrollbar shows only while it scrolls (ScrollArea
   *  `trigger="scroll"`), not on hover over the card. The fade says there is
   *  more; a trackpad, shift+wheel or Tab (a focused slot scrolls into view)
   *  reaches it. */
  hideScrollbar?: boolean;
  /** Maximum slots rendered without a horizontal ScrollArea (caller tightens when narrow). */
  inlineMaxSlots?: number;
  children: ReactNode;
}) {
  if (Children.count(children) <= inlineMaxSlots) {
    return (
      <div
        className="relative z-raised -m-1 flex w-fit max-w-[calc(100%+0.5rem)] min-w-0 items-center gap-1 p-1"
        data-testid={testId}
      >
        {children}
      </div>
    );
  }
  return <ScrollableRackSlotStrip testId={testId} hideScrollbar={hideScrollbar}>{children}</ScrollableRackSlotStrip>;
}
