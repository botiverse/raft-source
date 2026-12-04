import { useLayoutEffect, useMemo, useState } from "react";
import type { ReactNode } from "react";
import { RowColumnSlotContext } from "../src/components/layout/rowColumnSlot";
import { useRowLayout, useRowPlan } from "../src/components/layout/rowLayout";
import { withAppsPageAppColumn } from "../src/components/layout/rowPlan";
import type { PlanColumn } from "../src/components/layout/rowPlan";
import { useRowPlanStore } from "../src/components/layout/rowPlanStore";
import { COLUMN_BOUNDS } from "../src/lib/panelBounds";
import { useColumnWidth } from "../src/store/columnWidthStore";

const NO_COLUMNS: PlanColumn[] = [];

/**
 * The Apps page in MainLayout's row, as far as its details use it (App detail v6): the page in the conversation's
 * column, the slot a page's own column is portaled into, and the row planned and laid out by the real rowLayout
 * (ChannelSideArea's part: the details' column while it stands in the row, at the detail column's width). So the
 * cases show the details as the app does: their column's width, its seam, the row's Expand and the list's strip.
 * `width`: the row's own width where it is narrower than the window (a region under 720px: the details cover the list).
 */
export function AppsRowHarness({ children, width }: { children: ReactNode; width?: number }) {
  const [row, setRow] = useState<HTMLElement | null>(null);
  const [slot, setSlot] = useState<HTMLElement | null>(null);
  const [available, setAvailable] = useState(0);
  useLayoutEffect(() => {
    if (!row) return undefined;
    const measure = () => setAvailable(row.getBoundingClientRect().width);
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(row);
    return () => observer.disconnect();
  }, [row]);
  const appsPageOpen = useRowPlanStore((s) => s.appsPageOpen);
  const detailWidth = useColumnWidth("detail");
  const columns = useMemo(
    () => (appsPageOpen ? withAppsPageAppColumn(NO_COLUMNS, { saved: detailWidth, contentMin: COLUMN_BOUNDS.detail.contentMin }) : NO_COLUMNS),
    [appsPageOpen, detailWidth],
  );
  const plan = useRowPlan({ active: available > 0, available, columns, thread: false, forceFold: false, threadExpanded: false }, row);
  useRowLayout(row, available, plan);
  return (
    <div
      ref={setRow}
      className="thread-layout-container relative flex min-h-0 min-w-0 flex-1"
      style={width ? { width, flex: "none" } : undefined}
      data-testid="thread-layout-container"
    >
      <div className="thread-main-column flex min-h-0 min-w-0 flex-1 flex-col overflow-clip" data-main-column="">
        <RowColumnSlotContext.Provider value={slot}>{children}</RowColumnSlotContext.Provider>
      </div>
      <div ref={setSlot} className="contents" data-testid="row-column-slot" />
    </div>
  );
}
