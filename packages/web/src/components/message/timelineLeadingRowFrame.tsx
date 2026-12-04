import type { CSSProperties, ReactNode } from "react";
import type { VirtualListMeasuredRef } from "@botiverse/raft-ui";
import type { MessageTimelineLeadingRow } from "./messageTimelineShared";

// A leading row's wrapper: the list's measured element. A size change while
// it is above the view (the boundary's "Loading older", the parent's
// reactions) is scrolled away by the list, like any row's.
export function LeadingRowFrame({
  domRef,
  style,
  rowKey,
  kind,
  children,
}: {
  domRef: VirtualListMeasuredRef | null;
  style: CSSProperties | undefined;
  rowKey: string;
  kind: MessageTimelineLeadingRow["kind"];
  children: ReactNode;
}) {
  return (
    <div
      ref={domRef ?? undefined}
      style={style}
      data-timeline-row-key={rowKey}
      data-timeline-row-kind={kind}
    >
      {children}
    </div>
  );
}
