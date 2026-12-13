// The workspace tabs shell's root, in its own chunk: see workspace/WorkspaceShellEntry.tsx for the architecture.
import "./moduleList";

import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { useIntl } from "react-intl";
import { useLocation } from "react-router-dom";
import { useShallow } from "zustand/react/shallow";
import { PaneGrid } from "@botiverse/raft-ui/wip";
import type { PaneGridCell } from "@botiverse/raft-ui/wip";

import ColumnResizeHandle from "../../components/ui/ColumnResizeHandle";
import type { ColumnWidthSource } from "../../components/ui/ColumnResizeHandle";
import { WORKSPACE_SHELL_COLUMNS, workspaceShellHosts } from "../../components/layout/rowPlan";
import type { RowPlan } from "../../components/layout/rowPlan";
import { expandedRegion, isWorkspaceShellRegion, restoreRowExpand, toggleRowExpand, useRowPlanStore } from "../../components/layout/rowPlanStore";
import type { WorkspaceShellPlanColumn } from "../../components/layout/rowPlanStore";
import { COLUMN_BOUNDS } from "../../lib/panelBounds";
import { getColumnWidth, useColumnWidth } from "../../store/columnWidthStore";
import { resizeObserverOf } from "../../utils/ownerDocument";
import { useWorkspaceTabKeysShown } from "../workspaceTabKeysShown";
import { setWorkspaceShellMounted } from "../workspaceShellShown";
import { resolveSearchOverlayBackground } from "../../features/search/searchOverlayLocation";
import { signedInPersonId, useAuthStore } from "../../store/authStore";
import { useServerStore } from "../../store/serverStore";
import { registerShellRouter } from "../openObject";
import type { TabId } from "../tabId";
import { anchorKeyOf } from "./anchorKey";
import { isShellEscape, runShellEscapeStep, runTabEscape } from "./escape";
import { keepFocusThroughMerge, trackPaneFocus } from "./keepFocus";
import { routeOpen } from "./routeOpen";
import { ShellDrag } from "./shellDrag";
import { useShellKeys } from "./shellKeys";
import { ShellPane } from "./ShellPane";
import { foldedPanes, onScreenPane, publishFolds, publishMerges, shownFrontOf, useSqueezeStore } from "./squeeze";
import { TabHost } from "./TabHost";
import { isPaneFocusEvent, tabOfKeyEvent } from "./tabState";
import {
  columnsOf,
  focusWorkspacePane,
  maximizedPaneOf,
  placeOf,
  setWorkspaceAnchor,
  setWorkspaceColumnWidth,
  setWorkspacePaneHeights,
  setWorkspacePaneMaximized,
  setWorkspaceTabsScope,
  useWorkspaceTabsStore,
  WORKSPACE_PANE_MIN_HEIGHT,
} from "./tabsStore";
import type { AnchorTabs, ShellColumn as ShellColumnState } from "./tabsStore";

/** As the row's other columns right of the conversation (the Apps page's App, ConnectedAppDetail). */
const COLUMN_CLASS = "relative flex min-h-0 shrink-0 flex-col border-l border-line-seam bg-layer-canvas";
/** A merged column (squeeze.ts): out of the row's flow and out of sight, still laid out. */
const MERGED_CLASS = "invisible absolute! inset-y-0 left-0 pointer-events-none";
/** A stacked pane's height before its column was measured (jsdom; the first frame). */
const UNMEASURED_PANE_HEIGHT = 400;
/** A folded pane's tab bar before it was measured (`--header-height` with a mouse). */
const UNMEASURED_BAR_HEIGHT = 44;
/** A pane narrower than this gets the compact tab bar (tabs-and-panes.md, Squeezed panes keep their titles). */
const COMPACT_PANE_WIDTH = 280;
const NO_PLAN_COLUMNS: readonly WorkspaceShellPlanColumn[] = [];
const NO_TABS: readonly TabId[] = [];

export function WorkspaceShell() {
  useShellScope();
  useEffect(() => registerShellRouter(routeOpen), []);
  useShellFocus();
  useEffect(() => trackPaneFocus(), []);
  useShellEscape();
  useShellKeys();
  // The keyboard shortcuts panel lists the shell's keys while it is mounted.
  useLayoutEffect(() => {
    useWorkspaceTabKeysShown.setState({ shown: true });
    return () => useWorkspaceTabKeysShown.setState({ shown: false });
  }, []);
  // The shell's own entries on the boot path (Open as tab in the thread column's head) show while it is mounted.
  useLayoutEffect(() => {
    setWorkspaceShellMounted(true);
    return () => setWorkspaceShellMounted(false);
  }, []);
  const anchor = useWorkspaceTabsStore((s) => s.anchor);
  const entry = useWorkspaceTabsStore((s) => (s.anchor ? s.anchors[s.anchor] : undefined));
  // The drag (a tab, or an object from a message) lives while the shell does: an object can land with no pane yet.
  return (
    <ShellDrag>
      {anchor && entry && entry.panes.length > 0 ? <ShellColumns anchor={anchor} entry={entry} /> : null}
      <TabHosts />
    </ShellDrag>
  );
}

/** The person, server and main anchor the tabs belong to, from the app's stores and the address. */
function useShellScope() {
  const userId = useAuthStore((s) => signedInPersonId(s));
  const serverId = useServerStore((s) => s.current?.id ?? null);
  const location = useLocation();
  const pathname = (resolveSearchOverlayBackground(location) ?? location).pathname;
  // oxlint-disable-next-line react-doctor/no-derived-state-effect -- syncs the shell's own store (loads the scope's kept tabs)
  useLayoutEffect(() => {
    setWorkspaceTabsScope(userId, serverId);
  }, [serverId, userId]);
  // oxlint-disable-next-line react-doctor/no-derived-state-effect -- syncs the shell's own store (the router reads it outside React)
  useLayoutEffect(() => {
    setWorkspaceAnchor(anchorKeyOf(pathname));
  }, [pathname]);
  useLayoutEffect(() => () => {
    setWorkspaceAnchor(null);
  }, []);
}

/**
 * The current anchor's panes (tabs-and-panes.md, Panes and columns), while it has tabs: up to 4 columns, each a
 * column of the row (rowPlan WORKSPACE_SHELL_COLUMNS, one key per place, planned by ChannelSideArea from
 * `workspaceShellColumns`), at its own saved width (the shell's store, per anchor; the detail column's by default),
 * with a seam on its left that trades width along the row like any column's (ColumnResizeHandle with the shell's
 * width as its `source`). In each column a vertical PaneGrid stacks its panes, each at least 200px tall, their
 * dragged heights saved per anchor too.
 *
 * Maximize: the maximized pane's column is the row's expanded region (rule 5, the Expand it replaces): it takes the
 * row, its column's other panes are hidden by its PaneGrid, and the other columns are hidden (kept mounted, so
 * their tabs' elements, their fixed frames' slots included, stay where they are: hidden, counted hidden by
 * FrameHost) and out of the plan. The row restored any other way (another region expanded, a seam drag) restores
 * the pane too.
 *
 * Squeezed (tabs-and-panes.md, Squeezed panes keep their titles; squeeze.ts): the columns give way as the row's
 * others do, by the plan; at its last step a column grouped with the shell column left of it is merged (rowPlan
 * `workspaceShellHosts`): it stays in the plan, mounted and hidden, and its panes' tabs follow its host's top pane's
 * own after a divider. A merged tab chosen there is laid into that pane's body (a fixed frame's slot moves with it),
 * and is its own pane's front tab, as if chosen in its column. In a column split top and bottom too short for every
 * pane's 200px, the panes used longest ago fold to their tab bars; a column narrower than 280px gives its panes the
 * compact tab bar. None of the presentation is stored. The row itself never scrolls sideways (index.css
 * `.thread-layout-container`, `overflow: clip`), and focus moved by a merge goes back without scrolling.
 */
function ShellColumns({ anchor, entry }: { anchor: string; entry: AnchorTabs }) {
  const columns = useMemo(() => columnsOf(entry.panes).slice(0, WORKSPACE_SHELL_COLUMNS.length), [entry.panes]);
  const maximized = maximizedPaneOf(entry);
  const maximizedColumn = maximized ? columns.findIndex((column) => column.panes.some((pane) => pane.id === maximized)) : -1;
  // The detail column's remembered width, for a column nobody has dragged yet.
  const fallbackWidth = useColumnWidth("detail");
  const widths = columns.map((column) => entry.sizes?.columns[column.id] ?? fallbackWidth);
  const signature = columns.map((column, index) => (maximizedColumn < 0 || index === maximizedColumn ? `${index}:${widths[index]}` : "")).join(",");
  const planColumns = useMemo<readonly WorkspaceShellPlanColumn[]>(() => signature.split(",").filter(Boolean).map((part) => {
    const [index, saved] = part.split(":");
    return { key: WORKSPACE_SHELL_COLUMNS[Number(index)]!, saved: Number(saved) };
  }), [signature]);
  useLayoutEffect(() => {
    useRowPlanStore.setState({ workspaceShellColumns: planColumns });
  }, [planColumns]);
  useLayoutEffect(() => () => useRowPlanStore.setState({ workspaceShellColumns: NO_PLAN_COLUMNS }), []);
  useMaximizeExpandsRow(anchor, maximizedColumn >= 0 ? WORKSPACE_SHELL_COLUMNS[maximizedColumn]! : null);
  const squeezed = useMemo(() => (maximized ? entry.panes.filter((pane) => pane.id !== maximized).flatMap((pane) => pane.tabIds) : []), [entry.panes, maximized]);
  // At the row's last step, the columns merged into the shell column left of them (none while a pane is maximized:
  // the other columns are out of the plan then, and on restore the narrow presentation applies again).
  const plan = useRowPlanStore((s) => s.plan);
  const hostsKey = (maximized ? columns.map((_, index) => index) : workspaceShellHosts(plan, columns.length)).join(",");
  const merges = useMemo(() => {
    const hosts = hostsKey.split(",").map(Number);
    const merged: Record<string, TabId[]> = {};
    const hostOf: Record<string, string> = {};
    columns.forEach((column, index) => {
      const host = hosts[index] ?? index;
      if (host === index) return;
      const hostPane = columns[host]!.panes[0]!.id;
      for (const pane of column.panes) {
        hostOf[pane.id] = hostPane;
        (merged[hostPane] ??= []).push(...pane.tabIds);
      }
    });
    return { hosts, merged, hostOf };
  }, [columns, hostsKey]);
  useLayoutEffect(() => publishMerges(merges.merged, merges.hostOf), [merges]);
  // A column merging or coming back takes the focus from what had it there: it goes back, without scrolling.
  const mergeKey = Object.entries(merges.hostOf).map(([pane, host]) => `${pane}>${host}`).join(",");
  const laidMerges = useRef(mergeKey);
  useLayoutEffect(() => {
    if (mergeKey === laidMerges.current) return;
    laidMerges.current = mergeKey;
    keepFocusThroughMerge();
  }, [mergeKey]);
  useLayoutEffect(() => () => publishMerges({}, {}), []);
  const shown = useSqueezeStore((s) => s.shown);
  // The merged tabs chosen, each shown in its host's body: their own panes leave them there.
  const away = useMemo(() => Object.values(shown), [shown]);
  return (
    <>
      {columns.map((column, index) => {
        const top = column.panes[0]!.id;
        const merged = merges.hosts[index] !== index;
        return (
          <ShellColumn
            key={column.id}
            anchor={anchor}
            column={column}
            index={index}
            // Merged, out of sight, it keeps the width its host shows, so its tabs' content doesn't reflow (a scroll
            // offset clamped) while it waits there, nor when one is shown in the host.
            width={merged ? groupWidthOf(plan, WORKSPACE_SHELL_COLUMNS[index]!) ?? widths[index]! : widths[index]!}
            hidden={maximizedColumn >= 0 && index !== maximizedColumn}
            merged={merged}
            maximized={maximizedColumn === index ? maximized : null}
            focusedPane={entry.focusedPane}
            heights={entry.sizes?.panes}
            squeezed={squeezed}
            mergedTabs={merges.merged[top] ?? NO_TABS}
            shown={shown[top] ?? null}
            away={away}
          />
        );
      })}
    </>
  );
}

/** The width the row's plan gives the column holding unit `key` (its group's), if it is in the plan. */
function groupWidthOf(plan: RowPlan | null, key: string): number | undefined {
  if (!plan) return undefined;
  const unit = plan.units.findIndex((each) => each.key === key);
  const group = plan.groups.findIndex((each) => each.includes(unit));
  return unit < 0 || group < 0 ? undefined : plan.widths[group];
}

/**
 * The maximized pane's column is the row's expanded region (rowPlanStore `toggleRowExpand`); restoring it restores
 * the row. The other way: the row restored or another region expanded while this one was (its own Expand, a seam
 * drag, a thread opening) restores the pane, for the anchor still on screen.
 */
function useMaximizeExpandsRow(anchor: string, region: string | null) {
  useLayoutEffect(() => {
    const now = expandedRegion();
    if (region) {
      if (now !== region) toggleRowExpand(region);
    } else if (isWorkspaceShellRegion(now)) {
      restoreRowExpand();
    }
  }, [anchor, region]);
  useEffect(() => {
    if (!region) return undefined;
    return useRowPlanStore.subscribe((state, previous) => {
      if (previous.expanded !== region || state.expanded === region) return;
      // oxlint-disable-next-line react-doctor/no-event-handler -- a store subscription syncing the row's expansion back to the shell's store, not a React event
      if (useWorkspaceTabsStore.getState().anchor === anchor) setWorkspacePaneMaximized(anchor, null);
    });
  }, [anchor, region]);
}

/** One column of panes, a column of the row. */
function ShellColumn({ anchor, column, index, width, hidden, merged, maximized, focusedPane, heights, squeezed, mergedTabs, shown, away }: {
  anchor: string;
  column: ShellColumnState;
  index: number;
  width: number;
  /** Out of sight while another column's pane is maximized: out of the plan too. */
  hidden: boolean;
  /** Merged into the shell column left of it (squeeze.ts): out of sight, still in the plan. */
  merged: boolean;
  maximized: string | null;
  focusedPane: string | null;
  heights: Record<string, number> | undefined;
  /** While this column's pane is maximized: the other panes' tabs. */
  squeezed: readonly TabId[];
  /** The tabs of the columns merged into this one, after its top pane's own. */
  mergedTabs: readonly TabId[];
  /** The merged tab chosen to show in its top pane. */
  shown: TabId | null;
  /** Every merged tab chosen, shown in another column's pane. */
  away: readonly TabId[];
}) {
  const { formatMessage } = useIntl();
  const [element, setElement] = useState<HTMLDivElement | null>(null);
  const { width: measuredWidth, height, bar } = useElementSize(element);
  const compact = measuredWidth > 0 && measuredWidth < COMPACT_PANE_WIDTH;
  // Too short for every pane's 200px: the panes used longest ago fold to their tab bars (not while maximized).
  const used = useSqueezeStore((s) => s.used);
  const paneIds = column.panes.map((pane) => pane.id);
  const foldedKey = (maximized ? [] : foldedPanes(paneIds, height, used, bar || UNMEASURED_BAR_HEIGHT)).join(",");
  const paneIdsKey = paneIds.join(",");
  useLayoutEffect(() => {
    const panes = paneIdsKey.split(",");
    publishFolds(panes, foldedKey ? foldedKey.split(",") : []);
    return () => publishFolds(panes, []);
  }, [foldedKey, paneIdsKey]);
  const columnId = column.id;
  const source = useMemo<ColumnWidthSource>(() => {
    const get = () => useWorkspaceTabsStore.getState().anchors[anchor]?.sizes?.columns[columnId] ?? getColumnWidth("detail");
    return {
      width,
      min: COLUMN_BOUNDS.detail.min,
      contentMin: COLUMN_BOUNDS.detail.contentMin,
      get,
      preview: (next) => setWorkspaceColumnWidth(anchor, columnId, next, false),
      commit: (next) => setWorkspaceColumnWidth(anchor, columnId, next ?? get(), true),
      reset: () => setWorkspaceColumnWidth(anchor, columnId, null),
    };
  }, [anchor, columnId, width]);
  // Each pane's saved height; one nobody dragged shares what the others leave. A folded pane is its tab bar (and the
  // seam above it), and the open ones share the rest in proportion.
  const folded = foldedKey ? foldedKey.split(",") : [];
  const barSize = (at: number) => (bar || UNMEASURED_BAR_HEIGHT) + (at > 0 ? 1 : 0);
  const known = column.panes.map((pane) => (folded.includes(pane.id) ? undefined : heights?.[pane.id]));
  const open = column.panes.length - folded.length;
  const fixedTotal = column.panes.reduce((total, pane, at) => total + (folded.includes(pane.id) ? barSize(at) : 0), 0);
  const room = height - fixedTotal;
  const missing = known.filter((value, at) => value === undefined && !folded.includes(column.panes[at]!.id)).length;
  const rest = Math.max(0, room - known.reduce<number>((total, value) => total + (value ?? 0), 0));
  const base = column.panes.map((pane, at) => (folded.includes(pane.id) ? 0 : known[at] ?? (height > 0 ? Math.max(WORKSPACE_PANE_MIN_HEIGHT, rest / Math.max(1, missing)) : UNMEASURED_PANE_HEIGHT)));
  const openTotal = base.reduce((total, value) => total + value, 0);
  const scale = folded.length > 0 && openTotal > 0 ? room / openTotal : 1;
  const sizes = column.panes.map((pane, at) => (folded.includes(pane.id) ? barSize(at) : base[at]! * scale)).join(",");
  const openMin = folded.length > 0 && open === 1 ? Math.max(0, Math.min(WORKSPACE_PANE_MIN_HEIGHT, room)) : WORKSPACE_PANE_MIN_HEIGHT;
  const cells = useMemo<PaneGridCell[]>(() => {
    const each = sizes.split(",").map(Number);
    const foldedIds = foldedKey ? foldedKey.split(",") : [];
    return column.panes.map((pane, at) => ({
      id: pane.id,
      size: each[at]!,
      min: openMin,
      fixed: foldedIds.includes(pane.id),
      content: (
        <ShellPane
          anchor={anchor}
          pane={pane}
          focused={pane.id === focusedPane}
          maximized={pane.id === maximized}
          squeezed={pane.id === maximized ? squeezed : at === 0 ? mergedTabs : NO_TABS}
          shown={at === 0 && !maximized ? shown : null}
          away={away}
          barHidden={merged}
          folded={foldedIds.includes(pane.id)}
          compact={compact}
        />
      ),
    }));
  }, [anchor, away, column.panes, compact, focusedPane, foldedKey, maximized, merged, mergedTabs, openMin, shown, sizes, squeezed]);
  const gridMessages = useMemo(() => ({ resize: formatMessage({ id: "workspace.tabs.resizePanes" }) }), [formatMessage]);
  // Laid out again from the saved sizes when the panes change, a pane is maximized or restored, folds or unfolds, or
  // once measured.
  const layoutKey = `${column.panes.map((pane) => pane.id).join("|")}/${maximized ?? ""}/${height > 0 ? "m" : "u"}/${foldedKey}`;
  // Only what people dragged is saved: never a folded pane's tab-bar height.
  const onResize = useMemo(() => (sizes: Record<string, number>) => {
    const folds = foldedKey ? foldedKey.split(",") : [];
    setWorkspacePaneHeights(anchor, Object.fromEntries(Object.entries(sizes).filter(([id]) => !folds.includes(id))));
  }, [anchor, foldedKey]);
  const key = WORKSPACE_SHELL_COLUMNS[index]!;
  return (
    <div
      ref={setElement}
      className={merged ? `${COLUMN_CLASS} ${MERGED_CLASS}` : COLUMN_CLASS}
      // Kept mounted, out of sight (Tailwind's preflight: `[hidden]` is display none): its tabs' elements stay put.
      hidden={hidden}
      // Merged, it stays in the plan, laid out but unseen and out of reach, as rowLayout keeps a column that is a tab
      // not shown (index.css `[data-row-tab-hidden]`, which it sets on it too): its tabs' scroll offsets stay.
      inert={merged}
      data-workspace-merged={merged ? "" : undefined}
      // Its remembered width; in the planned row, the width the row gives it (rowLayout `--row-width`).
      style={{ width }}
      data-row-column={hidden ? undefined : key}
      data-workspace-shell=""
      data-workspace-column={column.id}
      data-testid="workspace-shell"
    >
      {hidden || merged ? null : (
        <ColumnResizeHandle
          column="detail"
          edge="left"
          ownBorder
          source={source}
          label={formatMessage({ id: "workspace.tabs.resizeColumn" })}
          data-testid="workspace-shell-resize"
        />
      )}
      <PaneGrid
        orientation="vertical"
        className="min-h-0 flex-1"
        cells={cells}
        layoutKey={layoutKey}
        maximized={maximized}
        onResize={onResize}
        messages={gridMessages}
      />
    </div>
  );
}

interface ElementSize {
  width: number;
  height: number;
  /** Its first tab bar's height (a folded pane's), 0 until measured. */
  bar: number;
}

const UNMEASURED: ElementSize = { width: 0, height: 0, bar: 0 };

/**
 * `element`'s width and height in px as laid out, and its first tab bar's height, kept up to date; 0 until measured
 * (and where there is no layout). Hidden (`display: none`: a column out of sight while another column's pane is
 * maximized) it keeps the size it had, so the column's `layoutKey` doesn't change and its PaneGrid doesn't
 * lay its panes out anew out of sight.
 */
function useElementSize(element: HTMLElement | null): ElementSize {
  const [size, setSize] = useState<ElementSize>(UNMEASURED);
  useLayoutEffect(() => {
    if (!element) return undefined;
    const measure = () => {
      if (element.getClientRects().length === 0) return;
      const box = element.getBoundingClientRect();
      const bar = element.querySelector<HTMLElement>("[data-slot=tab-bar]")?.getBoundingClientRect().height ?? 0;
      const next = { width: Math.round(box.width), height: Math.round(box.height), bar: Math.round(bar) };
      setSize((now) => (now.width === next.width && now.height === next.height && (now.bar === next.bar || next.bar === 0) ? now : { ...next, bar: next.bar || now.bar }));
    };
    measure();
    const Observer = resizeObserverOf(element);
    const observer = Observer ? new Observer(measure) : null;
    observer?.observe(element);
    return () => observer?.disconnect();
  }, [element]);
  return size;
}

/**
 * Every tab's Provider and host, mounted once for the tab's life: one list at
 * the shell's level, keyed by TabId, never inside a pane. A channel's tabs
 * mount the first time it is visited this session and stay mounted (only the
 * current channel's at boot). Hosts render no box of their own: what they
 * draw goes into their tab's elements through portals.
 */
function TabHosts() {
  const tabIds = useWorkspaceTabsStore(useShallow((s) => Object.values(s.tabs).filter((tab) => s.mounted[tab.anchor]).map((tab) => tab.tabId)));
  if (tabIds.length === 0) return null;
  return (
    <div hidden data-workspace-tab-hosts="">
      {tabIds.map((tabId) => <TabHost key={tabId} tabId={tabId} />)}
    </div>
  );
}

/** The current anchor's pane `el` is in, if any. */
function paneOfElement(el: Element | null): string | null {
  return el?.closest("[data-workspace-pane]")?.getAttribute("data-workspace-pane") ?? null;
}

/**
 * The focused pane (tabs-and-panes.md, Keyboard): a press or a focus in a pane
 * focuses it (ShellPane's and TabHost's React handlers); one anywhere else
 * leaves no pane focused. Focus going into a frame inside a pane focuses that
 * pane (the window blurs; the frame is the active element).
 */
function useShellFocus() {
  useEffect(() => {
    const elsewhere = (event: Event) => {
      if (isPaneFocusEvent(event)) return;
      const { anchor } = useWorkspaceTabsStore.getState();
      if (!anchor) return;
      const target = event.target instanceof Element ? event.target : null;
      focusWorkspacePane(anchor, paneOfElement(target));
    };
    let blurTimer: number | undefined;
    const onBlur = () => {
      window.clearTimeout(blurTimer);
      // The frame becomes the active element as the window blurs; read it once the focus has moved.
      blurTimer = window.setTimeout(() => {
        const active = document.activeElement;
        const { anchor } = useWorkspaceTabsStore.getState();
        if (!anchor || !(active instanceof HTMLIFrameElement)) return;
        const pane = paneOfElement(active);
        if (pane) focusWorkspacePane(anchor, pane);
      }, 0);
    };
    document.addEventListener("pointerdown", elsewhere);
    document.addEventListener("focusin", elsewhere);
    window.addEventListener("blur", onBlur);
    return () => {
      window.clearTimeout(blurTimer);
      document.removeEventListener("pointerdown", elsewhere);
      document.removeEventListener("focusin", elsewhere);
      window.removeEventListener("blur", onBlur);
    };
  }, []);
}

/** The tab an Escape is for: the front tab of the pane it was pressed in (or, with focus nowhere, the focused pane). */
function escapeTab(event: KeyboardEvent): TabId | null {
  const state = useWorkspaceTabsStore.getState();
  const { anchor } = state;
  if (!anchor) return null;
  const entry = state.anchors[anchor];
  const fromTab = tabOfKeyEvent(event);
  const { shown } = useSqueezeStore.getState();
  if (fromTab) {
    // A merged tab chosen where it is merged is in front there.
    if (Object.values(shown).includes(fromTab)) return fromTab;
    const place = placeOf(state, fromTab);
    return place && place.anchor === anchor ? place.pane.front : null;
  }
  const target = event.target instanceof Element ? event.target : null;
  const nowhere = !target || target === document.body || target === document.documentElement;
  const paneId = nowhere ? entry?.focusedPane ?? null : paneOfElement(target);
  const pane = onScreenPane(entry?.panes.find((each) => each.id === paneId) ?? null, entry?.panes ?? []);
  return pane ? shownFrontOf(pane) : null;
}

/**
 * Escape (tabs-and-panes.md, Escape; tabModule.ts (8)): after the page's own
 * handlers (this listens on the document, in the bubble phase), skipping a key
 * already taken and IME composition, the focused tab's stack top-down, then
 * the shell's own step (none in PR 1).
 */
function useShellEscape() {
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (!isShellEscape(event)) return;
      const tabId = escapeTab(event);
      if (!tabId) return;
      if (runTabEscape(tabId, event) || runShellEscapeStep()) event.preventDefault();
    };
    // keydown-global-exempt: the workspace shell's Escape chain for the focused pane's front tab; bubble phase, after the page's own handlers, and it acts only on a key nothing took
    document.addEventListener("keydown", onKeyDown);
    return () => document.removeEventListener("keydown", onKeyDown);
  }, []);
}
