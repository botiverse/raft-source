import { createContext, useContext } from "react";
import { useMediaQuery } from "../../../hooks/effectPrimitives";
import { RowColumnSlotContext } from "../../../components/layout/rowColumnSlot";
import { ROW_PAIR_WIDTH } from "../../../components/layout/rowPlan";
import { useRowPlanStore } from "../../../components/layout/rowPlanStore";

/** The desktop layout begins here (raft-design responsive.md); below it the details are the page. */
const DESKTOP_QUERY = "(min-width: 768px)";

/**
 * Where an App's details open (ConnectedAppDetail). The Apps page is a host:
 * its details are a column beside the list, a column of MainLayout's row as
 * the Tasks page's task is (rowPlan APPS_PAGE_APP: the detail column's saved
 * width, its seam dragged down to 160px, the row's Expand), or, where the
 * page's region can't hold the list's 360px and the details' 360px side by
 * side (a phone, a region under 720px), a layer over the list, with Back
 * (raft-design responsive.md, navigation.md "Opening an item"). Without a
 * host (Settings › Applications, whose content is one scrolling column with
 * no row to share), they are a centred dialog.
 */
export type AppDetailHost = {
  placement: AppDetailPlacement;
  /**
   * Where focus goes when the details close and what opened them is gone or was never there (a link opened them):
   * places to try in order, the App's card first, then the list.
   */
  fallbackFocus: (appKey: string) => ReadonlyArray<HTMLElement | null>;
};

export type AppDetailPlacement = {
  /** `beside`: a column right of the list; `cover`: over the list, which stays mounted under it. */
  mode: "beside" | "cover";
  /** MainLayout's slot for a page's own column of the row; undefined outside MainLayout (the column then stands in the page). */
  rowSlot: HTMLElement | null | undefined;
};

export const AppDetailHostContext = createContext<AppDetailHost | null>(null);

/** The row's room: what its planned columns share (rowPlan's widths add up to it); null where the row isn't planned. */
function rowRoom(widths: readonly number[] | undefined): number | null {
  return widths ? widths.reduce((total, width) => total + width, 0) : null;
}

/**
 * Where the Apps page's details stand now. Beside the list from 768px while the row's room (the region the page and
 * its column share) is at least 720px, the list's 360 plus the details' 360; under it they cover the list. The room
 * doesn't change with the details' own column (the row's width is the window's less the rail and the sidebar), so
 * opening them never flips it.
 */
export function useAppDetailPlacement(): AppDetailPlacement {
  // A window without matchMedia (a test's) is a desktop one.
  const desktop = useMediaQuery(DESKTOP_QUERY, true);
  const rowSlot = useContext(RowColumnSlotContext);
  const room = useRowPlanStore((s) => rowRoom(s.plan?.widths));
  const beside = desktop && (room === null || room >= ROW_PAIR_WIDTH - 0.5);
  return { mode: beside ? "beside" : "cover", rowSlot };
}
