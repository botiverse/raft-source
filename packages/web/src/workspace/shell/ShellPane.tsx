import { useCallback, useLayoutEffect, useMemo, useState } from "react";
import type { FocusEvent, MouseEvent, PointerEvent } from "react";
import { useIntl } from "react-intl";
import { useShallow } from "zustand/react/shallow";
import { useDraggable } from "@dnd-kit/core";
import {
  ContextMenuContent,
  ContextMenuItem,
  ContextMenuItemLabel,
  ContextMenuSeparator,
  ContextMenuShortcut,
  ContextMenuSubmenu,
  ContextMenuSubmenuTrigger,
  useLocated,
} from "@botiverse/raft-ui";
import { PaneBody, PaneRoot, Tab, TAB_DROP_GAP, TabBar } from "@botiverse/raft-ui/wip";
import type { TabBarMessages, TabMessages, TabProps } from "@botiverse/raft-ui/wip";
import { ArrowLeft, ArrowRight, ArrowRightLeft, ArrowRightToLine, Columns2, CopyX, Maximize2, Minimize2, RotateCcw, Rows2, SquareX, X } from "lucide-react";

import { useShortcutBinding } from "../../features/shortcuts/useShortcutBinding";
import { isElectronDesktopShell } from "../../utils/desktopShell";

import { asTabId } from "../tabId";
import type { TabId } from "../tabId";
import { tabModuleFor } from "../tabModule";
import type { TabLabel, TabModule } from "../tabModule";
import type { PaneObjectKind } from "../openObject";
import { addNewTab } from "../newTab/newTabFocus";
import { keepScrollOffsets, layPaneTabs, tabElementId, tabPanelId } from "./tabElements";
import { handTabFocus, markPaneFocusEvent, takeHandedFocus, useTabState } from "./tabState";
import { closeTabFromStrip, keepFocusThrough } from "./keepFocus";
import { chooseMergedTab, maximizeTargetOf, showMergedTab, toggleMaximizeShowing, useSqueezeStore } from "./squeeze";
import { useShellDrag } from "./shellDropTarget";
import { useLocatedPane } from "./shellKeys";
import {
  closeOtherWorkspaceTabs,
  closeWorkspacePane,
  closeWorkspaceTabsToRight,
  focusWorkspacePane,
  frontWorkspaceTab,
  moveWorkspaceTabToNeighbour,
  placeOf,
  reopenClosedWorkspaceTab,
  setWorkspacePaneMaximized,
  splitWorkspaceTab,
  tabMenuStateOf,
  toggleWorkspacePaneMaximized,
  useWorkspaceTabsStore,
} from "./tabsStore";
import type { PublishedTab, ShellPane as ShellPaneState, ShellTab } from "./tabsStore";

const NO_TABS: readonly TabId[] = [];
const NO_SHELL_TABS: readonly (ShellTab | undefined)[] = [];

/**
 * One pane (raft-design tabs-and-panes.md, Structure): raft-ui's PaneRoot, its
 * TabBar of Tabs, the front tab's tool row, and PaneBody. The tool row is the
 * shell's own slot, not raft-ui's PaneToolRow: each module's ToolRow is
 * today's whole head of its object. It sits above the body (and the fixed
 * frame layer) and never clips what hangs below it (a task's pulled-down head
 * is `absolute top-full`).
 *
 * The bar ends with + (a New tab at the end of this pane, #proj-workspace:#490)
 * and Maximize (pressed, as Restore, while maximized; a double click on its
 * empty part does the same). While
 * this pane is maximized, every other pane's tabs follow its own after a
 * divider, dimmed (`squeezed`): choosing one restores the layout and shows it.
 * Each tab is a drag handle (shellDrag.tsx); a tab dragged over this bar opens
 * a gap where it will land (`insertAt` among its own tabs, `mergedInsertAt`
 * among the merged ones).
 *
 * Squeezed (tabs-and-panes.md, Squeezed panes keep their titles; squeeze.ts):
 * the top pane of a column others merged into shows their tabs after the
 * divider (TabBar `merged`), whole tabs as its own are: in the same fit and
 * All tabs, each with its ×, menu and drag. The one chosen (`shown`) is the
 * bar's front and is laid into this body, and its own pane leaves it here
 * (`away`). A merged column's panes draw no tab bar (their tabs are in the
 * host's). A folded pane is its tab bar alone: its row and body stay mounted,
 * hidden. A pane under 280px has the compact bar. A right-click only opens the
 * tab's menu: it never counts as using the pane, so it never folds or unfolds
 * one.
 */
export function ShellPane({ anchor, pane, focused, maximized, squeezed, shown = null, away = NO_TABS, barHidden = false, folded = false, compact = false }: {
  anchor: string;
  pane: ShellPaneState;
  focused: boolean;
  /** This pane is the maximized one. */
  maximized: boolean;
  /** While it is: the other panes' tabs, in their order (dimmed). Else the tabs of the columns merged into this pane's. */
  squeezed: readonly TabId[];
  /** The merged tab chosen to show here, in front. */
  shown?: TabId | null;
  /** Merged tabs chosen, each shown in the pane it is merged into: none is laid here. */
  away?: readonly TabId[];
  /** Its column is merged into another: no tab bar (its tabs are there). */
  barHidden?: boolean;
  /** Folded to its tab bar. */
  folded?: boolean;
  /** Under 280px wide: the compact tab bar. */
  compact?: boolean;
}) {
  const { formatMessage } = useIntl();
  // Callback refs: a slot element replaced (a remount of PaneBody) gets the tabs laid into it again.
  const [toolRow, setToolRow] = useState<HTMLDivElement | null>(null);
  const [body, setBody] = useState<HTMLDivElement | null>(null);
  // Its own tabs but those shown in another pane, and the merged tab chosen here.
  const laid = useMemo(() => {
    const own = pane.tabIds.filter((tabId) => !away.includes(tabId));
    return shown && !own.includes(shown) ? [...own, shown] : own;
  }, [away, pane.tabIds, shown]);
  const shownFront = shown ?? pane.front;
  useLayoutEffect(() => {
    if (toolRow && body) layPaneTabs(toolRow, body, laid, shownFront);
  }, [body, laid, shownFront, toolRow]);
  // The pane unmounts (PaneGrid laid out anew: split down, a pane closing, maximize, restore; or another channel), its
  // slot and the tabs' bodies in it with it: their scroll offsets, which the browser drops, are kept for layPaneTabs
  // to put back. The slot itself is only ever replaced with the pane (PaneBody has no key of its own).
  useLayoutEffect(() => {
    if (!body) return undefined;
    return () => keepScrollOffsets(body);
  }, [body]);
  // A press anywhere in the pane focuses it (tabs-and-panes.md, Keyboard). Not a right-click or a menu's
  // items: they only open the tab's menu. Nor anything in a folded pane: using it unfolds it, which lays the column
  // out anew, so only choosing one of its tabs does, once the click has landed (`front`, `unfoldOnClick`).
  const focusPane = useCallback((event: PointerEvent | FocusEvent) => {
    markPaneFocusEvent(event.nativeEvent);
    if (folded || opensMenuOnly(event)) return;
    focusWorkspacePane(anchor, pane.id);
  }, [anchor, folded, pane.id]);
  // Unfolds this folded pane as the pane used now, the keyboard following the tab into the column laid out anew.
  const unfold = useCallback((tabId: TabId | null) => {
    keepFocusThrough(() => focusWorkspacePane(anchor, pane.id), { tabId });
  }, [anchor, pane.id]);
  // A click (or Enter) on the folded pane's front tab, which chooses nothing new: it unfolds the pane too. The front
  // tab is the one the bar shows in front: a merged tab chosen here, else its own.
  const unfoldOnClick = useCallback((event: MouseEvent) => {
    if (!folded || !(event.target instanceof Element)) return;
    if (event.target.closest("[data-tab-close], [role=menu]")) return;
    const tab = event.target.closest<HTMLElement>("[data-slot=tab]");
    const value = tab?.getAttribute("data-tab-value");
    if (value && value === shownFront && !tab!.hasAttribute("data-squeezed")) unfold(asTabId(value));
  }, [folded, shownFront, unfold]);
  const own = pane.tabIds;
  // A tab of this pane comes to the front (its own, again, in place of a merged one chosen); a merged tab shows here,
  // chosen as in its own pane (its pane's front tab, that pane used and so unfolded in its column); another pane's
  // (squeezed while this one is maximized) restores the layout first.
  const front = useCallback((value: string) => {
    const tabId = asTabId(value);
    if (own.includes(tabId)) {
      showMergedTab(pane.id, null);
      frontWorkspaceTab(tabId);
      // Choosing a tab of a folded pane unfolds it: it is the pane used now.
      if (folded) unfold(tabId);
      return;
    }
    if (!maximized && squeezed.includes(tabId)) {
      chooseMergedTab(pane.id, tabId);
      if (folded) unfold(tabId);
      else focusWorkspacePane(anchor, pane.id);
      return;
    }
    const place = placeOf(useWorkspaceTabsStore.getState(), tabId);
    keepFocusThrough(() => {
      setWorkspacePaneMaximized(anchor, null);
      frontWorkspaceTab(tabId);
      if (place) focusWorkspacePane(anchor, place.pane.id);
    }, { tabId });
  }, [anchor, folded, maximized, own, pane.id, squeezed, unfold]);
  // Its × or Delete / Backspace on it: the focus goes to the pane's tab in front then.
  const close = useCallback((value: string) => closeTabFromStrip(asTabId(value)), []);
  // + : a New tab at the end of this pane, in front, its field focused (tabs-and-panes.md, New tab).
  const newTab = useCallback(() => {
    addNewTab(anchor, { pane: pane.id });
  }, [anchor, pane.id]);
  // Showing a merged tab, Maximize maximizes that tab's own pane, with it in front (squeeze.ts).
  const toggleMaximize = useCallback(() => {
    keepFocusThrough(() => toggleMaximizeShowing(pane.id), { paneId: maximizeTargetOf(pane.id), content: true });
  }, [pane.id]);
  const tabs = useWorkspaceTabsStore(useShallow((s) => pane.tabIds.map((tabId) => s.tabs[tabId])));
  const published = useWorkspaceTabsStore(useShallow((s) => pane.tabIds.map((tabId) => s.published[tabId])));
  const squeezedPublished = useWorkspaceTabsStore(useShallow((s) => squeezed.map((tabId) => s.published[tabId])));
  // Not maximized, `squeezed` is the columns merged into this one: whole tabs of this bar (TabBar `merged`).
  const merging = !maximized && squeezed.length > 0;
  const mergedTabs = useWorkspaceTabsStore(useShallow((s) => (merging ? squeezed.map((tabId) => s.tabs[tabId]) : NO_SHELL_TABS)));
  // A tab dragged over this bar: where it lands (the line, among its own tabs or the merged ones), and the tabs from
  // there slide apart.
  const dragged = useShellDrag((s) => s.tabId);
  const drop = useShellDrag(useShallow((s) => (s.target?.kind === "bar" && s.target.paneId === pane.id && !s.target.refusal ? { bar: s.target.barIndex, merged: s.target.mergedIndex, index: s.target.drop.index, next: s.target.next } : null)));
  const located = useLocatedPane((s) => (s.paneId === pane.id ? s.seq : null));
  const isLocated = useLocated(located);
  const cantOpen = formatMessage({ id: "workspace.tabs.cantOpen" });
  const messages = useTabMessages();
  // While maximized: the other panes' tabs, dimmed (no ×, never in front; choosing one restores the layout).
  const squeezedTabs = useMemo(() => (maximized && squeezed.length > 0 ? squeezed.map((tabId, index) => (
    <Tab
      key={tabId}
      value={tabId}
      squeezed
      {...tabLabelProps(squeezedPublished[index], cantOpen)}
      messages={messages.tab}
      data-testid="workspace-tab-squeezed"
    />
  )) : undefined), [cantOpen, maximized, messages.tab, squeezed, squeezedPublished]);
  // The merged tabs other than the dragged one, in order: those from the one the line is before slide apart.
  const mergedNext = drop?.merged != null ? drop.next : undefined;
  const mergedNodes = useMemo(() => {
    if (!merging) return undefined;
    const others = dragged ? squeezed.filter((tabId) => tabId !== dragged) : squeezed;
    const slide = mergedNext === undefined ? -1 : mergedNext ? others.indexOf(mergedNext) : others.length;
    return squeezed.map((tabId, index) => {
      const tab = mergedTabs[index];
      if (!tab) return null;
      const info = squeezedPublished[index];
      const place = tabId === dragged ? -1 : others.indexOf(tabId);
      return (
        <PaneTab
          key={tabId}
          tab={tab}
          value={tabId}
          {...tabLabelProps(info, cantOpen)}
          unread={info?.fresh?.count}
          unreadDot={info?.fresh?.dot === true}
          onClose={close}
          messages={messages.tab}
          shift={slide >= 0 && place >= slide ? TAB_DROP_GAP : undefined}
        />
      );
    });
  }, [cantOpen, close, dragged, merging, mergedNext, mergedTabs, messages.tab, squeezed, squeezedPublished]);
  let otherIndex = 0;
  return (
    <PaneRoot
      focused={focused}
      // routeOpen reads it (WORKSPACE_PANE_ATTRIBUTE): an open from inside this pane lands here.
      data-workspace-pane={pane.id}
      data-maximized={maximized ? "" : undefined}
      data-folded={folded ? "" : undefined}
      data-located={isLocated ? "" : undefined}
      // ⌘↩ (registry "maximize-pane") while focus is in the pane.
      data-shortcut-scope="workspacePane"
      onPointerDownCapture={focusPane}
      onFocusCapture={focusPane}
      onClick={folded ? unfoldOnClick : undefined}
      data-testid="workspace-pane"
    >
      {barHidden ? null : (
        <TabBar
          label={formatMessage({ id: "workspace.tabs.label" })}
          value={shownFront ?? ""}
          onValueChange={front}
          density={compact ? "compact" : "regular"}
          messages={messages.bar}
          maximized={maximized}
          onNewTab={newTab}
          onToggleMaximize={toggleMaximize}
          onEmptyDoubleClick={toggleMaximize}
          insertAt={drop?.bar ?? null}
          mergedInsertAt={drop?.merged ?? null}
          merged={mergedNodes}
          squeezed={squeezedTabs}
          data-testid="workspace-tab-bar"
        >
          {pane.tabIds.map((tabId, index) => {
            const tab = tabs[index];
            if (!tab) return null;
            const info = published[index];
            // Its place among the bar's tabs other than the dragged one: the tabs at or after the drop slide apart.
            const place = tabId === dragged ? -1 : otherIndex++;
            return (
              <PaneTab
                key={tabId}
                tab={tab}
                value={tabId}
                {...tabLabelProps(info, cantOpen)}
                unread={info?.fresh?.count}
                unreadDot={info?.fresh?.dot === true}
                onClose={close}
                messages={messages.tab}
                shift={drop?.bar != null && place >= drop.index ? TAB_DROP_GAP : undefined}
              />
            );
          })}
        </TabBar>
      )}
      {/* Folded: the bar alone; the front tab's row and body stay mounted, hidden (its scroll offsets kept, tabElements). */}
      <div ref={setToolRow} className="relative z-control shrink-0" hidden={folded} data-workspace-tool-row="" />
      <PaneBody ref={setBody} hidden={folded} data-workspace-pane-body="" />
    </PaneRoot>
  );
}

type PaneTabProps = Pick<TabProps, "value" | "source" | "icon" | "title" | "prefix" | "pageTitle" | "insecure" | "waitingSignIn" | "unread" | "unreadDot" | "onClose" | "messages" | "shift"> & {
  tab: ShellTab;
};

/** A press or a focus that only opens a tab's menu: a right-click, or a menu's own items. */
function opensMenuOnly(event: PointerEvent | FocusEvent): boolean {
  if ("button" in event && event.button === 2) return true;
  return event.target instanceof Element && event.target.closest("[role=menu]") !== null;
}

/** raft-ui's Tab and TabBar words, translated. */
function useTabMessages(): { tab: Partial<TabMessages>; bar: Partial<TabBarMessages> } {
  const { formatMessage } = useIntl();
  return useMemo(() => {
    const unread = (count: number) => formatMessage({ id: "workspace.tabs.unread" }, { count });
    const unreadDot = formatMessage({ id: "workspace.tabs.unreadDot" });
    const allTabs = formatMessage({ id: "workspace.tabs.allTabs" });
    return {
      tab: {
        unread,
        unreadDot,
        waitingSignIn: formatMessage({ id: "workspace.tabs.waitingSignIn" }),
        close: (name: string) => formatMessage({ id: "workspace.tabs.closeNamed" }, { title: name }),
        menu: (name: string) => formatMessage({ id: "workspace.tabs.menuName" }, { name }),
        notSecure: formatMessage({ id: "workspace.tabs.notSecure" }),
      },
      bar: {
        allTabs,
        allTabsName: ({ count, hiddenNew }: { count: number; hiddenNew: boolean }) => formatMessage({ id: hiddenNew ? "workspace.tabs.allTabsNameNew" : "workspace.tabs.allTabsName" }, { count }),
        allTabsTooltip: ({ hiddenNew }: { hiddenNew: boolean }) => (hiddenNew ? formatMessage({ id: "workspace.tabs.allTabsTooltipNew" }) : allTabs),
        allTabsHeading: (count: number) => formatMessage({ id: "workspace.tabs.allTabsHeading" }, { count }),
        unread,
        unreadDot,
        newTab: formatMessage({ id: "workspace.newTab.title" }),
        newTabTooltip: formatMessage({ id: "workspace.newTab.title" }),
        maximize: formatMessage({ id: "workspace.tabs.maximize" }),
        maximizeTooltip: formatMessage({ id: "workspace.tabs.maximize" }),
        restore: formatMessage({ id: "workspace.tabs.restore" }),
        restoreTooltip: formatMessage({ id: "workspace.tabs.restore" }),
      },
    };
  }, [formatMessage]);
}

/**
 * One tab in the bar: raft-ui's Tab, linked to its body (`aria-controls`), with
 * its menu. It takes the props All tabs reads (value, title, icon, unread) as
 * its own, as TabBar asks of a component wrapping Tab. The tab itself is the
 * drag handle (shellDrag.tsx): only the sensors' listeners go on it, not
 * dnd-kit's attributes, so it stays the tablist's tab (one Tab stop).
 */
function PaneTab({ tab, ...props }: PaneTabProps) {
  const tabId = tab.tabId;
  const menuHandsFocus = useCallback(() => takeHandedFocus(tabId), [tabId]);
  const menu = useMemo(() => <TabMenu tab={tab} />, [tab]);
  const { setNodeRef, listeners, isDragging } = useDraggable({ id: tabId });
  return (
    <Tab
      {...props}
      {...listeners}
      ref={setNodeRef}
      dragging={isDragging}
      id={tabElementId(tabId)}
      aria-controls={tabPanelId(tabId)}
      // Opened again: the located highlight, once (tabs-and-panes.md, Opening an object).
      located={tab.openSeq > 1 ? tab.openSeq : null}
      menu={menu}
      menuHandsFocus={menuHandsFocus}
      data-testid="workspace-tab"
      data-tab-kind={tab.kind}
    />
  );
}

/** (1) What the tab says, as raft-ui's Tab takes it. While the object can't open, no title: one neutral name. */
function tabLabelProps(info: PublishedTab | undefined, cantOpen: string): Pick<TabProps, "source" | "icon" | "title" | "prefix" | "pageTitle" | "insecure" | "waitingSignIn"> {
  const label: TabLabel | undefined = info?.label;
  if (!label) return { source: "object", icon: null, title: "" };
  if (info?.availability === "unavailable" || (label.source === "object" && label.title === null)) {
    return { source: "object", icon: label.icon, title: cantOpen };
  }
  if (label.source === "object") return { source: "object", icon: label.icon, title: label.title ?? cantOpen, prefix: label.prefix };
  if (label.source === "site") return { source: "site", icon: label.icon, title: label.title, pageTitle: label.pageTitle, insecure: label.insecure };
  return { source: "app", icon: label.icon, title: label.title, waitingSignIn: label.waitingSignIn };
}

/**
 * The tab's menu (tabs-and-panes.md, Two menus), in the page's order: a page's
 * own items first (its module's `objectMenu` at `tabMenu`), then Move to
 * another pane (Move to the left pane, Move to the right pane, Split right,
 * Split down) · Maximize or Restore · Close · Close others · Close to the
 * right · Close pane · Reopen closed tab. No Pin tab: the shell has no pinned
 * tabs (#proj-workspace:#489), so every tab is closed alike. An item the tab
 * can't do stays in its place, disabled (tabsStore `tabMenuStateOf`). Menus are
 * 240px to 320px wide (raft-ui Tab's menu; the submenu here). It renders in
 * raft-ui's Tab, outside the module's Provider: module items read by `tab.tabId`.
 */
function TabMenu({ tab }: { tab: ShellTab }) {
  const { formatMessage } = useIntl();
  const tabId = tab.tabId;
  const state = useTabState(tabId);
  const menu = useWorkspaceTabsStore(useShallow((s) => {
    const found = tabMenuStateOf(s, tabId);
    if (!found) return null;
    const { disabled, ...counts } = found;
    return { ...counts, ...disabled };
  }));
  const desktop = isElectronDesktopShell();
  const maximizeKeys = useShortcutBinding("maximize-pane").menuText;
  const closeKeys = useShortcutBinding("close-tab").menuText;
  const reopenKeys = useShortcutBinding("reopen-tab").menuText;
  const module = tabModuleFor(tab.kind) as TabModule<PaneObjectKind> | undefined;
  const objectMenu = module?.objectMenu;
  const Items = objectMenu?.at === "tabMenu" ? objectMenu.Items : null;
  const handFocus = useCallback(() => handTabFocus(tabId), [tabId]);
  // The menu doesn't put the focus back on the tab it closes: the pane's tab in front then takes it (closeTabFromStrip).
  // Its TabId comes back with Reopen closed tab: the hand-off is cleared once the menu is gone, read or not.
  const close = useCallback(() => {
    handTabFocus(tabId);
    closeTabFromStrip(tabId);
    if (typeof requestAnimationFrame !== "undefined") requestAnimationFrame(() => takeHandedFocus(tabId));
  }, [tabId]);
  const closeOthers = useCallback(() => closeOtherWorkspaceTabs(tabId), [tabId]);
  const closeRight = useCallback(() => closeWorkspaceTabsToRight(tabId), [tabId]);
  const anchor = tab.anchor;
  const reopen = useCallback(() => {
    reopenClosedWorkspaceTab(anchor);
  }, [anchor]);
  // Moving, splitting and maximizing lay the pane out anew: the keyboard follows the tab to where it is now, or stays
  // in its content where it was there before the menu (its reply box, #proj-workspace:#493 A11).
  const moving = useCallback((change: () => void) => {
    handTabFocus(tabId);
    keepFocusThrough(change, { tabId, content: true });
  }, [tabId]);
  const moveLeft = useCallback(() => moving(() => moveWorkspaceTabToNeighbour(tabId, "left")), [moving, tabId]);
  const moveRight = useCallback(() => moving(() => moveWorkspaceTabToNeighbour(tabId, "right")), [moving, tabId]);
  const splitRight = useCallback(() => moving(() => splitWorkspaceTab(tabId, "right")), [moving, tabId]);
  const splitDown = useCallback(() => moving(() => splitWorkspaceTab(tabId, "down")), [moving, tabId]);
  const toggleMaximize = useCallback(() => moving(() => {
    const place = placeOf(useWorkspaceTabsStore.getState(), tabId);
    if (!place) return;
    // Shown where it is merged (squeeze.ts): its own pane is maximized, with it in front.
    const { shown } = useSqueezeStore.getState();
    const host = Object.keys(shown).find((paneId) => shown[paneId] === tabId);
    if (host) toggleMaximizeShowing(host);
    else toggleWorkspacePaneMaximized(place.pane.id);
  }), [moving, tabId]);
  const closePane = useCallback(() => {
    const place = placeOf(useWorkspaceTabsStore.getState(), tabId);
    if (place) closeWorkspacePane(place.pane.id);
  }, [tabId]);
  const [moveOpen, setMoveOpen] = useState(false);
  const openMove = useCallback(() => setMoveOpen(true), []);
  if (!menu) return null;
  const moveLabel = formatMessage({ id: "workspace.tabs.menu.move" });
  return (
    <>
      {Items && state ? (
        <>
          <Items tab={state} handFocus={handFocus} />
          {/* Hidden when the module's items rendered nothing (a web frame's page has none): then it leads the menu. */}
          <ContextMenuSeparator className="first:hidden" data-testid="workspace-tab-menu-module-separator" />
        </>
      ) : null}
      <ContextMenuSubmenu open={moveOpen} onOpenChange={setMoveOpen}>
        {/* Hover or ArrowRight opens it (raft-ui); a click on its row too. */}
        <ContextMenuSubmenuTrigger disabled={menu.move} onClick={openMove} data-testid="workspace-tab-menu-move">
          <ArrowRightLeft />
          <ContextMenuItemLabel>{moveLabel}</ContextMenuItemLabel>
        </ContextMenuSubmenuTrigger>
        <ContextMenuContent aria-label={moveLabel} className="max-w-80 min-w-60" data-testid="workspace-tab-menu-move-menu">
          <ContextMenuItem disabled={menu.moveLeft} onClick={moveLeft} data-testid="workspace-tab-menu-move-left">
            <ArrowLeft />
            {formatMessage({ id: "workspace.tabs.menu.moveLeft" })}
          </ContextMenuItem>
          <ContextMenuItem disabled={menu.moveRight} onClick={moveRight} data-testid="workspace-tab-menu-move-right">
            <ArrowRight />
            {formatMessage({ id: "workspace.tabs.menu.moveRight" })}
          </ContextMenuItem>
          <ContextMenuSeparator />
          <ContextMenuItem disabled={menu.splitRight} onClick={splitRight} data-testid="workspace-tab-menu-split-right">
            <Columns2 />
            {formatMessage({ id: "workspace.tabs.menu.splitRight" })}
          </ContextMenuItem>
          <ContextMenuItem disabled={menu.splitDown} onClick={splitDown} data-testid="workspace-tab-menu-split-down">
            <Rows2 />
            {formatMessage({ id: "workspace.tabs.menu.splitDown" })}
          </ContextMenuItem>
        </ContextMenuContent>
      </ContextMenuSubmenu>
      <ContextMenuItem onClick={toggleMaximize} data-testid="workspace-tab-menu-maximize">
        {menu.maximized ? <Minimize2 /> : <Maximize2 />}
        <ContextMenuItemLabel>{formatMessage({ id: menu.maximized ? "workspace.tabs.restore" : "workspace.tabs.maximize" })}</ContextMenuItemLabel>
        {maximizeKeys ? <ContextMenuShortcut aria-hidden="true">{maximizeKeys}</ContextMenuShortcut> : null}
      </ContextMenuItem>
      <ContextMenuSeparator />
      <ContextMenuItem onClick={close} data-testid="workspace-tab-menu-close">
        <X />
        <ContextMenuItemLabel>{formatMessage({ id: "workspace.tabs.menu.close" })}</ContextMenuItemLabel>
        {desktop && closeKeys ? <ContextMenuShortcut aria-hidden="true">{closeKeys}</ContextMenuShortcut> : null}
      </ContextMenuItem>
      {/* Close others and Close to the right: the built-in browser's tab menu's icons for them (BrowserTabMenuItems). */}
      <ContextMenuItem disabled={menu.others === 0} onClick={closeOthers} data-testid="workspace-tab-menu-close-others">
        <CopyX />
        {formatMessage({ id: "workspace.tabs.menu.closeOthers" })}
      </ContextMenuItem>
      <ContextMenuItem disabled={menu.right === 0} onClick={closeRight} data-testid="workspace-tab-menu-close-right">
        <ArrowRightToLine />
        {formatMessage({ id: "workspace.tabs.menu.closeRight" })}
      </ContextMenuItem>
      <ContextMenuItem disabled={menu.closePane} onClick={closePane} data-testid="workspace-tab-menu-close-pane">
        <SquareX />
        {formatMessage({ id: "workspace.tabs.menu.closePane" })}
      </ContextMenuItem>
      <ContextMenuSeparator />
      <ContextMenuItem disabled={menu.closed === 0} onClick={reopen} data-testid="workspace-tab-menu-reopen">
        <RotateCcw />
        <ContextMenuItemLabel>{formatMessage({ id: "workspace.tabs.menu.reopenClosed" })}</ContextMenuItemLabel>
        {desktop && reopenKeys ? <ContextMenuShortcut aria-hidden="true">{reopenKeys}</ContextMenuShortcut> : null}
      </ContextMenuItem>
    </>
  );
}
