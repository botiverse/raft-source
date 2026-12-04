import { useCallback, useRef, useState } from "react";
import type { ReactNode, RefCallback } from "react";
import { useIntl } from "react-intl";
import { ArrowDownUp, ChevronDown, CircleCheck, Inbox, LayoutGrid, List, X } from "lucide-react";
import {
  Button,
  PickerTriggerButton,
  SegmentedControl,
  SegmentedControlItem,
  SegmentedControlLabel,
  Select,
  SelectContent,
  SelectIcon,
  SelectItem,
  SelectItemIndicator,
  SelectItemText,
  SelectList,
  SelectTrigger,
  TasksPanelToolbar,
} from "@botiverse/raft-ui";

import { FilterStrip } from "../../components/ui/FilterStrip";
import { ToolbarLabelTooltip } from "../../components/ui/ToolbarLabelTooltip";
import { ICONS_ONLY_GROUP_CLASS, useIconsOnlyWhenWrapped } from "../../hooks/useIconsOnlyWhenWrapped";
import { ARTIFACT_HOME_DEFAULT_SORT, ARTIFACT_HOME_SORTS } from "./artifactDashboardPrefs";
import type { ArtifactDashboardView, ArtifactHomeSort } from "./artifactDashboardPrefs";
import { ARTIFACT_HOME_STATUS_FILTERS } from "./artifactHomeDateGroups";
import type { ArtifactHomeStatusFilter } from "./artifactHomeDateGroups";

const SORT_LABEL_IDS = {
  opened: "artifacts.dashboard.sort.opened",
  updated: "artifacts.dashboard.sort.updated",
} as const satisfies Record<ArtifactHomeSort, string>;

const STATUS_LABEL_IDS = {
  unsettled: "artifacts.dashboard.status.unsettled",
  all: "artifacts.dashboard.status.all",
  settled: "artifacts.dashboard.status.settled",
} as const satisfies Record<ArtifactHomeStatusFilter, string>;

/**
 * Below 560px toolbar width (e.g. a 360px `contentMin` column beside a split viewer or clipped in Focus Mode,
 * `#394` / `patterns/responsive.md` "The toolbar over a list" step 3), even all-icon controls exceed one row:
 * the filters move onto a second horizontal scrolling `FilterStrip` line with their labels restored, instead of
 * stacking into 3-4 rows. Wide desktop (1440px) and 820px (`771px` toolbar) stay on the single 44px row.
 */
const COMPACT_TOOLBAR_MAX_WIDTH = 560;

function useCompactToolbar(phone: boolean): [boolean, RefCallback<HTMLDivElement>] {
  const [narrowContainer, setNarrowContainer] = useState(false);
  const cleanup = useRef<(() => void) | undefined>(undefined);
  const ref = useCallback<RefCallback<HTMLDivElement>>((node) => {
    cleanup.current?.();
    cleanup.current = undefined;
    const view = node?.ownerDocument.defaultView;
    if (!node || !view) return;
    const update = () => {
      const width = node.getBoundingClientRect().width;
      if (width > 0) setNarrowContainer(width < COMPACT_TOOLBAR_MAX_WIDTH);
    };
    update();
    if ("ResizeObserver" in view) {
      const observer = new view.ResizeObserver(update);
      observer.observe(node);
      cleanup.current = () => observer.disconnect();
    }
  }, []);
  return [phone || narrowContainer, ref];
}

/**
 * The Artifacts home toolbar (#362), rendered as row 2 directly under `PanelHeader`:
 * - When wide (`>= 560px` and `!phone`), one `TasksPanelToolbar` row (44px with its 1px seam
 *   when unwrapped) holding Search, filters, Clear filters, Sort, and Grid/List.
 * - On phone or a narrow split/clipped column (`< 560px`, e.g. 360px `contentMin`), the compact
 *   2-row toolbar (`FilterStrip`) under `PanelHeader` (never 3-4 stacked lines).
 */
export function DashboardToolbar({ search, filters, clear, sort, view, phone }: {
  search: ReactNode;
  filters: ReactNode;
  clear: (() => void) | null;
  /** None while the server fixes the order. */
  sort: ReactNode;
  view: ReactNode;
  phone: boolean;
}) {
  const { formatMessage } = useIntl();
  const clearLabel = formatMessage({ id: "artifacts.dashboard.clearFilters" });
  const iconsOnlyWhenWrapped = useIconsOnlyWhenWrapped<HTMLDivElement>();
  const [compact, toolbarRef] = useCompactToolbar(phone);
  return compact ? (
    <TasksPanelToolbar ref={toolbarRef} className="@container/artifacts-bar flex flex-col items-stretch gap-2 px-(--column-margin) @max-md/tasks:px-(--column-margin)" data-testid="artifacts-all-toolbar">
      <div className="flex min-w-0 items-center gap-2 [&>[role=search]]:max-w-none">
        {search}
        <div className="flex shrink-0 items-center gap-2">
          {sort}
          <div className="md:pointer-fine:-my-[3px]">{view}</div>
        </div>
      </div>
      <FilterStrip testId="artifacts-all-filter-strip">
        {filters}
        {clear ? (
          <Button type="button" size="icon-md" variant="ghost" className="shrink-0" aria-label={clearLabel} onClick={clear} data-testid="artifacts-all-toolbar-clear">
            <X aria-hidden />
          </Button>
        ) : null}
      </FilterStrip>
    </TasksPanelToolbar>
  ) : (
    // With a fine pointer, one row of controls makes the header height, 44px with its 1px seam.
    <TasksPanelToolbar ref={toolbarRef} className="@container/artifacts-bar flex items-start gap-2 px-(--column-margin) @max-md/tasks:px-(--column-margin) md:pointer-fine:pt-(--header-air) md:pointer-fine:pb-[calc(var(--header-air)-1px)]" data-testid="artifacts-all-toolbar">
      <div ref={iconsOnlyWhenWrapped} className={`flex min-w-40 flex-1 flex-wrap items-center gap-2 pt-[3px] md:pointer-fine:pt-0 ${ICONS_ONLY_GROUP_CLASS}`} data-testid="artifacts-all-toolbar-filters">
        {search}
        {filters}
        {clear ? (
          <ToolbarLabelTooltip label={clearLabel}>
            <Button type="button" size="md" variant="ghost" onClick={clear} data-testid="artifacts-all-toolbar-clear">
              <X aria-hidden className="hidden" data-toolbar-icon-only="" />
              <span data-toolbar-label="">{clearLabel}</span>
            </Button>
          </ToolbarLabelTooltip>
        ) : null}
      </div>
      <div className="flex shrink-0 items-center gap-2">
        {sort}
        <div className="md:pointer-fine:-my-[3px]">{view}</div>
      </div>
    </TasksPanelToolbar>
  );
}

/**
 * Grid or list: a SegmentedControl at the toolbar's end, grid first.
 */
export function ViewToggle({ view, onChange }: { view: ArtifactDashboardView; onChange: (view: ArtifactDashboardView) => void }) {
  const { formatMessage } = useIntl();
  return (
    <SegmentedControl<ArtifactDashboardView> value={view} onValueChange={onChange} iconsOnlyBelow="md" aria-label={formatMessage({ id: "artifacts.dashboard.view.label" })} data-testid="artifacts-dashboard-view">
      <SegmentedControlItem value="grid" aria-label={formatMessage({ id: "artifacts.dashboard.view.grid" })} data-testid="artifacts-dashboard-view-grid">
        <LayoutGrid aria-hidden />
        <SegmentedControlLabel className="@max-[40rem]/artifacts-bar:sr-only">{formatMessage({ id: "artifacts.dashboard.view.grid" })}</SegmentedControlLabel>
      </SegmentedControlItem>
      <SegmentedControlItem value="list" aria-label={formatMessage({ id: "artifacts.dashboard.view.list" })} data-testid="artifacts-dashboard-view-list">
        <List aria-hidden />
        <SegmentedControlLabel className="@max-[40rem]/artifacts-bar:sr-only">{formatMessage({ id: "artifacts.dashboard.view.list" })}</SegmentedControlLabel>
      </SegmentedControlItem>
    </SegmentedControl>
  );
}

/**
 * Settled status filter: Unsettled (default) / All / Settled.
 * Shown only when the settled feature is active.
 */
export function StatusPicker({ status, onChange }: {
  status: ArtifactHomeStatusFilter;
  onChange: (status: ArtifactHomeStatusFilter) => void;
}) {
  const { formatMessage } = useIntl();
  const change = useCallback((next: ArtifactHomeStatusFilter | null) => {
    if (next !== null) onChange(next);
  }, [onChange]);
  const valueLabel = formatMessage({ id: STATUS_LABEL_IDS[status] });
  const name = formatMessage({ id: "artifacts.dashboard.status.label" }, { status: valueLabel });
  return (
    <Select<ArtifactHomeStatusFilter> value={status} onValueChange={change}>
      <ToolbarLabelTooltip label={name}>
        <SelectTrigger
          aria-label={name}
          data-testid="artifacts-all-status"
          render={<PickerTriggerButton data-has-value={status === "all" ? undefined : ""} className="shrink-0" />}
        >
          <CircleCheck aria-hidden size={14} />
          <span data-toolbar-label={status === "all" ? "" : undefined}>{name}</span>
          <SelectIcon>
            <ChevronDown aria-hidden size={12} />
          </SelectIcon>
        </SelectTrigger>
      </ToolbarLabelTooltip>
      <SelectContent align="start">
        <SelectList>
          {ARTIFACT_HOME_STATUS_FILTERS.map((option) => (
            <SelectItem key={option} value={option} data-testid={`artifacts-all-status-${option}`}>
              <SelectItemText>{formatMessage({ id: STATUS_LABEL_IDS[option] })}</SelectItemText>
              <SelectItemIndicator />
            </SelectItem>
          ))}
        </SelectList>
      </SelectContent>
    </Select>
  );
}

/**
 * The list's sort, the only control that orders it.
 */
export function SortPicker({ sort, onChange }: { sort: ArtifactHomeSort; onChange: (sort: ArtifactHomeSort) => void }) {
  const { formatMessage } = useIntl();
  const change = useCallback((next: ArtifactHomeSort | null) => {
    if (next !== null) onChange(next);
  }, [onChange]);
  const label = formatMessage({ id: SORT_LABEL_IDS[sort] });
  const name = formatMessage({ id: "artifacts.dashboard.sort.label" }, { sort: label });
  return (
    <Select<ArtifactHomeSort> value={sort} onValueChange={change}>
      <ToolbarLabelTooltip label={name}>
        <SelectTrigger
          aria-label={name}
          data-testid="artifacts-all-sort"
          render={<PickerTriggerButton data-has-value={sort === ARTIFACT_HOME_DEFAULT_SORT ? undefined : ""} className="shrink-0" />}
        >
          <ArrowDownUp aria-hidden size={14} />
          <span className="max-md:hidden @max-[56rem]/artifacts-bar:hidden" data-toolbar-label="">{label}</span>
          <SelectIcon>
            <ChevronDown aria-hidden size={12} />
          </SelectIcon>
        </SelectTrigger>
      </ToolbarLabelTooltip>
      <SelectContent align="end">
        <SelectList>
          {ARTIFACT_HOME_SORTS.map((option) => (
            <SelectItem key={option} value={option} data-testid={`artifacts-all-sort-${option}`}>
              <SelectItemText>{formatMessage({ id: SORT_LABEL_IDS[option] })}</SelectItemText>
              <SelectItemIndicator />
            </SelectItem>
          ))}
        </SelectList>
      </SelectContent>
    </Select>
  );
}

/**
 * 和我有关: one press and it is on, another and it is off, with an applied filter's
 * look while on.
 */
export function RelevantToggle({ on, count, onChange }: { on: boolean; count: number | null; onChange: (on: boolean) => void }) {
  const { formatMessage } = useIntl();
  const toggle = useCallback(() => onChange(!on), [on, onChange]);
  const name = formatMessage({ id: "artifacts.dashboard.relevant" });
  return (
    <ToolbarLabelTooltip label={name}>
      <PickerTriggerButton type="button" aria-pressed={on} data-has-value={on ? "" : undefined} onClick={toggle} data-testid="artifacts-all-relevant">
        <Inbox size={14} aria-hidden />
        <span data-toolbar-label="">{name}</span>
        {count !== null && count > 0 ? <span className="font-mono text-mono-meta font-bold text-foreground" data-testid="artifacts-all-relevant-count">{count}</span> : null}
      </PickerTriggerButton>
    </ToolbarLabelTooltip>
  );
}
