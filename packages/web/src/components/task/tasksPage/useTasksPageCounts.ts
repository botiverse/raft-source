import { useCallback, useMemo } from "react";

import type { ViewMode } from "../tasksViewMode";
import type { BoardStatus, ServerTaskBoardFilters, ServerTaskCounts } from "./tasksPageApi";
import { BOARD_STATUSES } from "./tasksPageApi";
import {
  NO_PAGE_FILTERS,
  assignedSectionFilters,
  boardColumns,
  boardCountsFilters,
  hasToolbarFilter,
  serverFiltersOf,
  startedSectionFilters,
} from "./tasksPageModel";
import type { MineSection, PageFilters, TasksPageTab } from "./tasksPageModel";
import { totalOf, useTaskCounts } from "./useTasksPageData";

export interface TasksPageCounts {
  /** The tabs' numbers, under no filter: 我的's two sections, and every task (全部). */
  tabs: Record<TasksPageTab, number | null>;
  /** What the current view shows under its filters (the head's N); null while searching. */
  shown: number | null;
  /**
   * A search narrows the view: the counts take no search (`q` is not sent; a count of a search is the server's
   * costliest read), so the view's numbers are not read: `shown`, `sections` and `columns` stay null and the lists
   * show what they read.
   */
  searching: boolean;
  /** 我的 list: each section's total. */
  sections: Record<MineSection, number> | null;
  /** Board: each column's total. */
  columns: Record<BoardStatus, number> | null;
  /** The numbers are the server's for the live changes so far (a lane re-reads to agree with them). */
  current: boolean;
  /** The counts could not be read (after retries). */
  failed: boolean;
  retry: () => void;
}

function sum(...values: (number | null)[]): number | null {
  return values.some((value) => value === null) ? null : values.reduce<number>((total, value) => total + value!, 0);
}

function columnsOf(counts: readonly (ServerTaskCounts | null)[]): Record<BoardStatus, number> | null {
  if (counts.some((entry) => entry === null)) return null;
  const columns = { backlog: 0, todo: 0, in_progress: 0, done: 0, closed: 0 } satisfies Record<BoardStatus, number>;
  for (const entry of counts) for (const status of BOARD_STATUSES) columns[status] += entry!.statuses[status];
  return columns;
}

/**
 * The Tasks page's numbers, every one the server's count: the tabs (no
 * filter), the head's N under the filters, the 我的 sections and the board's
 * columns. The filter sets are those of the lanes (tasksPageModel), so each
 * number counts exactly the rows its lane pages through. A read is shared by
 * every caller of the same filter set (tasksPageStore).
 *
 * Unfiltered board + `我的` tab totals (and unfiltered `我的` sections) come
 * from a single `/tasks/server/counts?mine_done_since=<doneSince>` request; if
 * an older server omits `mine`, this falls back to the three individual
 * relation counts transparently.
 */
export function useTasksPageCounts(tab: TasksPageTab, view: ViewMode, filters: PageFilters, doneSince: string): TasksPageCounts {
  // The tabs, under no filter — bundled into one request with `mine_done_since`.
  const allWithMineFilters = useMemo<ServerTaskBoardFilters>(() => ({ mineDoneSince: doneSince }), [doneSince]);
  const allTotal = useTaskCounts(allWithMineFilters);
  const needLegacyUnfilteredMine = allTotal.data !== null && allTotal.data.mine === undefined;
  const mineUnfiltered = useMemo(
    () => [assignedSectionFilters(NO_PAGE_FILTERS), ...startedSectionFilters(NO_PAGE_FILTERS, doneSince)],
    [doneSince],
  );
  const mineA = useTaskCounts(needLegacyUnfilteredMine ? mineUnfiltered[0]! : null);
  const mineB = useTaskCounts(needLegacyUnfilteredMine ? mineUnfiltered[1]! : null);
  const mineC = useTaskCounts(needLegacyUnfilteredMine ? mineUnfiltered[2]! : null);

  // The view, under its filters: reuse `allTotal` when unfiltered, bundle filtered
  // `我的` list counts (no explicit status filter) into one request, or fall back to
  // per-relation counts. None for a search.
  const searching = filters.query !== "";
  const toolbarFiltered = hasToolbarFilter(filters);
  const boardHasNonStatusFilter = filters.channelIds.length > 0 || filters.creators.length > 0 || filters.assignees.length > 0;
  const viewReusesAllTotal = !searching && (
    (view === "list" && !toolbarFiltered)
    || (view === "board" && tab === "all" && !boardHasNonStatusFilter)
  );
  const viewBundlesFilteredMine = !searching && view === "list" && tab === "mine" && toolbarFiltered && filters.statuses.length === 0;
  const bundledFilteredMineFilters = useMemo<ServerTaskBoardFilters | null>(
    () => (viewBundlesFilteredMine ? { ...serverFiltersOf(filters), mineDoneSince: doneSince } : null),
    [doneSince, filters, viewBundlesFilteredMine],
  );
  const bundledFilteredMine = useTaskCounts(bundledFilteredMineFilters);
  const needLegacyFilteredMine = viewBundlesFilteredMine && bundledFilteredMine.data !== null && bundledFilteredMine.data.mine === undefined;

  const viewFilters = useMemo<ServerTaskBoardFilters[]>(() => {
    if (searching || viewReusesAllTotal) return [];
    if (viewBundlesFilteredMine) {
      return needLegacyFilteredMine ? [assignedSectionFilters(filters), ...startedSectionFilters(filters, doneSince)] : [];
    }
    if (view === "board") return boardCountsFilters(tab, filters);
    if (tab === "all") return [serverFiltersOf(filters)];
    return [assignedSectionFilters(filters), ...startedSectionFilters(filters, doneSince)];
  }, [doneSince, filters, needLegacyFilteredMine, searching, tab, view, viewBundlesFilteredMine, viewReusesAllTotal]);
  const slotA = useTaskCounts(viewFilters[0] ?? null);
  const slotB = useTaskCounts(viewFilters[1] ?? null);
  const slotC = useTaskCounts(viewFilters[2] ?? null);
  const slots = [slotA, slotB, slotC].slice(0, viewFilters.length);

  const unfilteredMine = allTotal.data?.mine ?? null;
  const unfilteredAssigned = unfilteredMine ? unfilteredMine.assigned : totalOf(mineA.data);
  const unfilteredStarted = unfilteredMine
    ? unfilteredMine.created + unfilteredMine.from_my_message
    : sum(totalOf(mineB.data), totalOf(mineC.data));

  const tabs: Record<TasksPageTab, number | null> = {
    mine: sum(unfilteredAssigned, unfilteredStarted),
    all: totalOf(allTotal.data),
  };

  let sections: Record<MineSection, number> | null = null;
  let columns: Record<BoardStatus, number> | null = null;
  let shown: number | null;
  if (searching) {
    shown = null;
  } else if (view === "board") {
    const boardData = viewReusesAllTotal ? [allTotal.data] : slots.map((slot) => slot.data);
    columns = columnsOf(boardData);
    shown = columns ? boardColumns(filters).reduce((total, status) => total + columns![status], 0) : null;
  } else if (tab === "all") {
    shown = totalOf(viewReusesAllTotal ? allTotal.data : (slots[0]?.data ?? null));
  } else if (viewReusesAllTotal) {
    sections = unfilteredAssigned === null || unfilteredStarted === null
      ? null
      : { assigned: unfilteredAssigned, started: unfilteredStarted };
    shown = sum(unfilteredAssigned, unfilteredStarted);
  } else if (viewBundlesFilteredMine && !needLegacyFilteredMine) {
    const filteredMine = bundledFilteredMine.data?.mine ?? null;
    const assigned = filteredMine ? filteredMine.assigned : null;
    const started = filteredMine ? filteredMine.created + filteredMine.from_my_message : null;
    sections = assigned === null || started === null ? null : { assigned, started };
    shown = sum(assigned, started);
  } else {
    const assigned = totalOf(slots[0]?.data ?? null);
    const started = sum(totalOf(slots[1]?.data ?? null), totalOf(slots[2]?.data ?? null));
    sections = assigned === null || started === null ? null : { assigned, started };
    shown = sum(assigned, started);
  }

  const activeLegacyUnfiltered = needLegacyUnfilteredMine ? [mineA, mineB, mineC] : [];
  const activeViewEntries = viewReusesAllTotal
    ? [allTotal, ...(tab === "mine" ? activeLegacyUnfiltered : [])]
    : viewBundlesFilteredMine
      ? (needLegacyFilteredMine ? [bundledFilteredMine, ...slots] : [bundledFilteredMine])
      : slots;
  const activeAll = [
    allTotal,
    ...activeLegacyUnfiltered,
    ...(bundledFilteredMineFilters ? [bundledFilteredMine] : []),
    ...slots,
  ];
  const retry = useCallback(() => {
    for (const entry of [allTotal, mineA, mineB, mineC, bundledFilteredMine, slotA, slotB, slotC]) {
      if (entry.failed) entry.retry();
    }
  }, [allTotal, bundledFilteredMine, mineA, mineB, mineC, slotA, slotB, slotC]);
  return {
    tabs,
    shown,
    searching,
    sections,
    columns,
    current: activeAll.every((entry) => entry.current),
    failed: !searching && activeViewEntries.some((entry) => entry.failed && !entry.data),
    retry,
  };
}
