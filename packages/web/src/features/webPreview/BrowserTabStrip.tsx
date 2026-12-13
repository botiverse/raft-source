import { useCallback, useEffect, useMemo, useRef } from "react";
import type { KeyboardEvent, MouseEvent } from "react";
import { useIntl } from "react-intl";
import { ChevronDown, Plus, Volume2, VolumeX, X } from "lucide-react";
import type { DesktopWebPreviewTabsBridge } from "@botiverse/raft-shared";
import { DndContext, PointerSensor, closestCenter, useSensor, useSensors } from "@dnd-kit/core";
import type { DragEndEvent } from "@dnd-kit/core";
import { SortableContext, horizontalListSortingStrategy, useSortable } from "@dnd-kit/sortable";
import { restrictToHorizontalAxis, restrictToParentElement } from "@dnd-kit/modifiers";
import { CSS } from "@dnd-kit/utilities";
import {
  ContextMenu,
  ContextMenuContent,
  ContextMenuTrigger,
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
  PanelAction,
  Spinner,
  Tabs,
  TabsLabel,
  TabsList,
  TabsTab,
} from "@botiverse/raft-ui";

import Tooltip from "../../components/ui/Tooltip";
import { MediaInUseIcon } from "./mediaInUseIcon";
import { mediaMessageId, NO_MEDIA } from "./browserSitePermissions";
import { PINNED_TAB_WIDTH, splitBrowserTabs, TAB_MIN_WIDTH } from "./browserHeadFit";
import { BrowserTabIcon } from "./BrowserTabIcon";
import { BROWSER_MAX_TABS, browserTabLabel, canPinBrowserTab, useBrowserTabsStore } from "./browserTabsStore";
import type { BrowserTab } from "./browserTabsStore";
import { BrowserTabMenuItems } from "./BrowserTabMenuItems";
import type { BrowserTabMenu } from "./BrowserTabMenuItems";
import { useTabSpinner } from "./useTabSpinner";
import { trackWebPreviewAction } from "../../analytics/webPreview";

/**
 * The built-in browser's tab strip (the side-window prototype's "Browser +
 * Artifact" row; the switch chip's mock is its picture): the tabs (raft-ui
 * Tabs, the one in front selected), More tabs where they don't all fit, then
 * New tab.
 *
 * - A tab shows its icon (BrowserTabIcon: an installed App's registered icon,
 *   else the page's own favicon as Raft Desktop fetched it, else a laptop for a
 *   page on this computer or the local network, else a globe), then the page's
 *   title, else its host. The tabs behind narrow down to
 *   TAB_MIN_WIDTH before any goes under More tabs; the one in front keeps its
 *   title (168px at most). While its page loads, the icon's place holds
 *   raft-ui's Spinner (the tab is `aria-busy`); the title and the × stay.
 * - Anatomy: every tab is [icon][title][close], the × at the trailing edge
 *   in every state (in front, behind, empty, loading); a tab behind shows it
 *   under the pointer, in that same place. Also Delete or Backspace on the
 *   focused tab, and a middle click. raft-ui's Tabs has no closable tab, so the ×
 *   is a small button laid over the tab (a sibling, not nested in it).
 * - Keys: the row is a tab list (Base UI): arrow keys, Home and End move the
 *   focus, Enter or Space brings the focused tab to the front.
 * - Order: drag a tab along the row to move it (dnd-kit's sortable, as the
 *   rail's tabs: a drag starts past 6px, so a click still selects); from the
 *   keyboard, Ctrl/Cmd+Shift+PageUp / PageDown (or ← / →) moves the focused
 *   tab one place, a browser's own keys. Space stays the tab's own key.
 * - Pinned tabs (#proj-workspace:#297) lead the row: the icon alone
 *   (PINNED_TAB_WIDTH; the title is the tooltip and the accessible name), no
 *   × (Close is in the menu and on Delete, as a browser's), and they move
 *   among themselves only, as the others do among theirs (two sortable
 *   groups in the one row).
 * - A tab's menu (right-click; the context-menu key or Shift+F10 on the
 *   focused tab, the browser's own `contextmenu`): raft-ui's ContextMenu,
 *   BrowserTabMenuItems (BrowserTabMenuItems.tsx, shared with the page tab). A tab under More tabs has none: brought to the row, it has.
 * - The speaker (#proj-workspace:#299, as Chrome's): a tab whose page plays
 *   sound, or that the person muted, shows a speaker before its ×; a click
 *   mutes or unmutes it (crossed out while muted). As the ×, it is a small
 *   button laid over the tab, the pointer's way; the menu's Mute tab /
 *   Unmute tab is the keyboard's, and a pinned tab's (its speaker takes the
 *   icon's place). Only on a shell that can mute a tab (`setMuted`).
 */
const DND_MODIFIERS = [restrictToHorizontalAxis, restrictToParentElement];
const POINTER_SENSOR_OPTIONS = { activationConstraint: { distance: 6 } };
type DragId = { id: unknown };

function TabClose({ label, active, onClose }: { label: string; active: boolean; onClose: () => void }) {
  const close = useCallback((event: MouseEvent) => {
    event.stopPropagation();
    onClose();
  }, [onClose]);
  return (
    <button
      type="button"
      // The tab's own key closes it (Delete); this is the pointer's way.
      tabIndex={-1}
      aria-label={label}
      onClick={close}
      // One place in every state (#proj-workspace:#296): the trailing edge. A tab behind shows it under the pointer.
      className={`z-raised mr-1.5 flex size-5 cursor-pointer items-center justify-center justify-self-end rounded-sticker border-0 bg-transparent p-0 hover:bg-fill-medium ${active ? "text-sticker-ink" : "invisible text-foreground-muted group-hover/tab:visible"}`}
      data-testid="web-preview-tab-close"
    >
      <X className="size-3.5" aria-hidden />
    </button>
  );
}

function TabMute({ label, muted, active, onToggle }: { label: string; muted: boolean; active: boolean; onToggle: () => void }) {
  const toggle = useCallback((event: MouseEvent) => {
    event.stopPropagation();
    onToggle();
  }, [onToggle]);
  const Icon = muted ? VolumeX : Volume2;
  return (
    <button
      type="button"
      // The menu's Mute tab is the keyboard's way; this is the pointer's.
      tabIndex={-1}
      aria-label={label}
      onClick={toggle}
      // Just before the × (its 20px and 6px from the edge), in every state: the tab says it plays whether in front or not.
      className={`z-raised mr-7 flex size-5 cursor-pointer items-center justify-center justify-self-end rounded-sticker border-0 bg-transparent p-0 hover:bg-fill-medium ${active ? "text-sticker-ink" : "text-foreground-muted"}`}
      data-testid="web-preview-tab-mute"
      data-muted={muted ? "" : undefined}
    >
      <Icon className="size-3.5" aria-hidden />
    </button>
  );
}

function StripTab({ tab, active, menu, onMove, measure }: { tab: BrowserTab; active: boolean; menu: BrowserTabMenu; onMove: (tabId: string, to: "left" | "right") => void; measure?: (element: HTMLElement | null) => void }) {
  const { setNodeRef, listeners, transform, transition, isDragging } = useSortable({ id: tab.id });
  const slotRef = useCallback((element: HTMLElement | null) => {
    setNodeRef(element);
    measure?.(element);
  }, [measure, setNodeRef]);
  const { formatMessage } = useIntl();
  const label = browserTabLabel(tab) ?? formatMessage({ id: "webPreview.newTab" });
  const pinned = tab.pinned === true;
  const media = tab.media ?? NO_MEDIA;
  const inUse = media.length > 0;
  const muted = tab.muted === true;
  const spinner = useTabSpinner(tab.loading, tab.loadStart);
  // The speaker: the page plays sound, or the person muted it (crossed out, as Chrome's, until unmuted).
  const speaker = menu.onMute !== null && tab.url !== null && (tab.audible === true || muted);
  const Speaker = muted ? VolumeX : Volume2;
  const onMute = menu.onMute;
  const toggleMute = useCallback(() => {
    if (!onMute) return;
    trackWebPreviewAction(muted ? "unmute" : "mute", "tab");
    onMute(tab.id, !muted);
  }, [muted, onMute, tab.id]);
  const onClose = menu.onClose;
  const handleKeyDown = useCallback((event: KeyboardEvent) => {
    const move = (event.ctrlKey || event.metaKey) && event.shiftKey
      ? (event.key === "PageUp" || event.key === "ArrowLeft" ? "left" : event.key === "PageDown" || event.key === "ArrowRight" ? "right" : null)
      : null;
    if (move) {
      event.preventDefault();
      event.stopPropagation();
      onMove(tab.id, move);
      return;
    }
    if (event.key !== "Delete" && event.key !== "Backspace") return;
    event.preventDefault();
    trackWebPreviewAction("close", "tab");
    onClose(tab.id, true);
  }, [onClose, onMove, tab.id]);
  const handleAuxClick = useCallback((event: MouseEvent) => {
    if (event.button !== 1) return;
    event.preventDefault();
    trackWebPreviewAction("close", "tab");
    onClose(tab.id, false);
  }, [onClose, tab.id]);
  const close = useCallback(() => {
    trackWebPreviewAction("close", "tab");
    onClose(tab.id, false);
  }, [onClose, tab.id]);
  const slotStyle = pinned
    ? { width: PINNED_TAB_WIDTH, transform: CSS.Translate.toString(transform), transition }
    : { ...(active ? { flexShrink: 0 } : { minWidth: TAB_MIN_WIDTH }), transform: CSS.Translate.toString(transform), transition };
  const tabNode = (
    <TabsTab
      value={tab.id}
      // A pinned tab shows no title: its tooltip and its name say it. Any other keeps its address as the hint.
      title={pinned ? undefined : tab.url ?? undefined}
      aria-label={pinned ? formatMessage({ id: "webPreview.pinnedTab" }, { title: label }) : undefined}
      aria-keyshortcuts="Delete Control+Shift+PageUp Control+Shift+PageDown Shift+F10"
      aria-busy={tab.loading || undefined}
      onKeyDown={handleKeyDown}
      onAuxClick={handleAuxClick}
      className={pinned
        ? "w-full min-w-0 shrink justify-center px-0"
        : `w-full min-w-0 shrink justify-start px-2.5 ${speaker ? "pr-12" : "pr-7"} *:data-[slot=tabs-tab-content]:min-w-0 *:data-[slot=tabs-tab-content]:flex-1`}
      data-testid="web-preview-tab"
      data-pinned={pinned ? "" : undefined}
    >
      {spinner ? <Spinner size="xs" aria-hidden="true" data-testid="web-preview-tab-loading" /> : pinned && (inUse || speaker) ? null : <BrowserTabIcon url={tab.url} favicon={tab.favicon} />}
      {/* A pinned tab has room for one icon: its speaker takes the page's icon's place (its menu mutes it). */}
      {pinned && speaker && !inUse && !spinner ? (
        <span role="img" aria-label={formatMessage({ id: muted ? "webPreview.tabMuted" : "webPreview.tabAudible" })} className="flex shrink-0" data-testid="web-preview-tab-speaker">
          <Speaker aria-hidden />
        </span>
      ) : null}
      {pinned ? null : <TabsLabel className="block min-w-0 truncate" data-testid="web-preview-tab-label">{label}</TabsLabel>}
      {/* The page uses the microphone or the camera (the shell gave it one): said on its tab, as a recording light. */}
      {inUse ? (
        <span role="img" aria-label={formatMessage({ id: mediaMessageId("webPreview.siteSettings.inUse", media) })} className="flex shrink-0" data-testid="web-preview-tab-media">
          <MediaInUseIcon media={media} className="text-danger-strong" />
        </span>
      ) : null}
    </TabsTab>
  );
  return (
    <ContextMenu>
      <ContextMenuTrigger
        render={(
          <span
            ref={slotRef}
            className={`group/tab grid items-center *:col-start-1 *:row-start-1 ${pinned ? "flex-none" : "max-w-[168px] flex-[0_1_auto]"} ${isDragging ? "z-raised" : ""}`}
            style={slotStyle}
            {...listeners}
            data-testid="web-preview-tab-slot"
            data-tab-id={tab.id}
          />
        )}
      >
        {pinned ? <Tooltip content={label}>{tabNode}</Tooltip> : tabNode}
        {!pinned && speaker ? <TabMute label={formatMessage({ id: muted ? "webPreview.unmuteTab" : "webPreview.muteTab" }, { title: label })} muted={muted} active={active} onToggle={toggleMute} /> : null}
        {pinned ? null : <TabClose label={formatMessage({ id: "webPreview.closeTab" }, { title: label })} active={active} onClose={close} />}
      </ContextMenuTrigger>
      <ContextMenuContent aria-label={label} data-testid="web-preview-tab-menu">
        <BrowserTabMenuItems tab={tab} menu={menu} />
      </ContextMenuContent>
    </ContextMenu>
  );
}

/** A tab the row has no room for, in More tabs: picking it brings it to the front (and into the row). */
function MoreTab({ tab, onSelect }: { tab: BrowserTab; onSelect: (tabId: string) => void }) {
  const { formatMessage } = useIntl();
  const pick = useCallback(() => onSelect(tab.id), [onSelect, tab.id]);
  return (
    <DropdownMenuItem onClick={pick} title={tab.url ?? undefined} data-testid="web-preview-more-tab">
      <BrowserTabIcon url={tab.url} favicon={tab.favicon} />
      <span className="max-w-[240px] min-w-0 truncate">{browserTabLabel(tab) ?? formatMessage({ id: "webPreview.newTab" })}</span>
    </DropdownMenuItem>
  );
}

export function BrowserTabStrip({ bridge, conversationId, tabs, activeId, tabsShown, measureFront }: {
  bridge: DesktopWebPreviewTabsBridge;
  conversationId: string;
  tabs: readonly BrowserTab[];
  activeId: string;
  /** How many tabs the row has room for (browserHeadFit); the rest go under More tabs. */
  tabsShown: number;
  /** Measures the tab in front, for the fit. */
  measureFront: (element: HTMLElement | null) => void;
}) {
  const { formatMessage } = useIntl();
  const activate = useBrowserTabsStore((s) => s.activate);
  const closeTab = useBrowserTabsStore((s) => s.closeTab);
  const newTab = useBrowserTabsStore((s) => s.newTab);
  const moveTab = useBrowserTabsStore((s) => s.moveTab);
  const pinTab = useBrowserTabsStore((s) => s.pinTab);
  const unpinTab = useBrowserTabsStore((s) => s.unpinTab);
  const duplicateTab = useBrowserTabsStore((s) => s.duplicateTab);
  const closeOtherTabs = useBrowserTabsStore((s) => s.closeOtherTabs);
  const closeTabsToRight = useBrowserTabsStore((s) => s.closeTabsToRight);
  const canPin = useBrowserTabsStore((s) => canPinBrowserTab(s, conversationId));
  const sensors = useSensors(useSensor(PointerSensor, POINTER_SENSOR_OPTIONS));
  const move = useCallback((tabId: string, to: string) => moveTab(conversationId, tabId, to), [conversationId, moveTab]);
  // A drag is read out in the rail tabs' own words (the same gesture, already in every locale). The keyboard's
  // move has no announcement of its own: the focus stays on the tab it moved.
  const accessibility = useMemo(() => {
    const nameOf = (id: unknown) => {
      const tab = tabs.find((candidate) => candidate.id === id);
      return (tab && browserTabLabel(tab)) ?? formatMessage({ id: "webPreview.newTab" });
    };
    return {
      screenReaderInstructions: { draggable: "" },
      announcements: {
        onDragStart: ({ active }: { active: DragId }) => formatMessage({ id: "layout.leftRail.dragPickedUp" }, { name: nameOf(active.id) }),
        onDragOver: ({ active, over }: { active: DragId; over: DragId | null }) => (over
          ? formatMessage({ id: "layout.leftRail.dragOver" }, { name: nameOf(active.id), target: nameOf(over.id) })
          : formatMessage({ id: "layout.leftRail.dragNotOver" }, { name: nameOf(active.id) })),
        onDragEnd: ({ active, over }: { active: DragId; over: DragId | null }) => (over
          ? formatMessage({ id: "layout.leftRail.dragDroppedAt" }, { name: nameOf(active.id), target: nameOf(over.id) })
          : formatMessage({ id: "layout.leftRail.dragDropped" }, { name: nameOf(active.id) })),
        onDragCancel: ({ active }: { active: DragId }) => formatMessage({ id: "layout.leftRail.dragCancelled" }, { name: nameOf(active.id) }),
      },
    };
  }, [formatMessage, tabs]);
  const onDragEnd = useCallback((event: DragEndEvent) => {
    if (event.over && event.active.id !== event.over.id) move(String(event.active.id), String(event.over.id));
  }, [move]);
  const stripRef = useRef<HTMLDivElement | null>(null);
  // A tab closed by its key took the focus with it: the tab now in front takes it.
  const refocus = useRef(false);
  useEffect(() => {
    if (!refocus.current) return;
    refocus.current = false;
    stripRef.current?.querySelector<HTMLElement>(`[data-tab-id="${activeId}"] [role="tab"]`)?.focus();
  }, [activeId, tabs.length]);
  const close = useCallback((tabId: string, byKey: boolean) => {
    refocus.current = byKey;
    closeTab(conversationId, tabId);
  }, [closeTab, conversationId]);
  const select = useCallback((tabId: string) => activate(conversationId, tabId), [activate, conversationId]);
  const add = useCallback(() => newTab(conversationId), [conversationId, newTab]);
  const { row, more } = splitBrowserTabs(tabs, activeId, tabsShown);
  // Two groups in the one row: a tab is sorted among its own kind, so none crosses the line between them.
  const pinnedRow = useMemo(() => row.filter((tab) => tab.pinned), [row]);
  const ownRow = useMemo(() => row.filter((tab) => !tab.pinned), [row]);
  const pinnedIds = useMemo(() => pinnedRow.map((tab) => tab.id), [pinnedRow]);
  const ownIds = useMemo(() => ownRow.map((tab) => tab.id), [ownRow]);
  const full = tabs.length >= BROWSER_MAX_TABS;
  const pins = bridge.list?.pins === true;
  const menu = useMemo<BrowserTabMenu>(() => ({
    pins,
    room: !full,
    canPin,
    own: tabs.filter((tab) => !tab.pinned).map((tab) => tab.id),
    onReload: (tabId) => bridge.reload(tabId),
    onDuplicate: (tabId) => duplicateTab(conversationId, tabId),
    onPin: (tabId, pinned) => (pinned ? pinTab : unpinTab)(conversationId, tabId),
    onClose: close,
    onCloseOthers: (tabId) => closeOtherTabs(conversationId, tabId),
    onCloseRight: (tabId) => closeTabsToRight(conversationId, tabId),
    onMute: bridge.setMuted ? (tabId, muted) => bridge.setMuted?.(tabId, muted) : null,
  }), [bridge, canPin, close, closeOtherTabs, closeTabsToRight, conversationId, duplicateTab, full, pinTab, pins, tabs, unpinTab]);
  const stripTab = (tab: BrowserTab) => (
    <StripTab key={tab.id} tab={tab} active={tab.id === activeId} menu={menu} onMove={move} measure={tab.id === activeId ? measureFront : undefined} />
  );
  const moreLabel = formatMessage({ id: "webPreview.moreTabs" });
  const newLabel = formatMessage({ id: "webPreview.newTab" });
  return (
    <div ref={stripRef} className="flex min-w-0 flex-[0_1_auto] items-center gap-1" data-testid="web-preview-tab-strip">
      <Tabs<string> value={activeId} onValueChange={select} className="w-auto min-w-0 flex-[0_1_auto]" data-testid="web-preview-tabs">
        {/* The row keeps 4px inside it for the focus ring and gives it back
            with a negative margin (raft-ui 0.105.0): 100% + 8px keeps the
            tabs where w-full put them. */}
        <TabsList aria-label={formatMessage({ id: "webPreview.tabs" })} className="w-[calc(100%+8px)] overflow-hidden">
          <DndContext sensors={sensors} collisionDetection={closestCenter} modifiers={DND_MODIFIERS} accessibility={accessibility} onDragEnd={onDragEnd}>
            <SortableContext items={pinnedIds} strategy={horizontalListSortingStrategy}>
              {pinnedRow.map(stripTab)}
            </SortableContext>
            <SortableContext items={ownIds} strategy={horizontalListSortingStrategy}>
              {ownRow.map(stripTab)}
            </SortableContext>
          </DndContext>
        </TabsList>
      </Tabs>
      {more.length > 0 ? (
        <DropdownMenu>
          <Tooltip content={moreLabel}>
            <DropdownMenuTrigger render={(
              <PanelAction aria-label={moreLabel} data-testid="web-preview-more-tabs">
                <ChevronDown />
              </PanelAction>
            )} />
          </Tooltip>
          <DropdownMenuContent side="bottom" align="start" data-testid="web-preview-more-tabs-list">
            {more.map((tab) => <MoreTab key={tab.id} tab={tab} onSelect={select} />)}
          </DropdownMenuContent>
        </DropdownMenu>
      ) : null}
      {/* At the cap it stays focusable, so its tooltip can say why it does nothing. */}
      <Tooltip content={full ? formatMessage({ id: "webPreview.tabLimit" }, { count: BROWSER_MAX_TABS }) : newLabel}>
        <PanelAction
          aria-label={newLabel}
          onClick={add}
          disabled={full}
          focusableWhenDisabled
          className="data-disabled:cursor-default data-disabled:text-foreground-disabled data-disabled:hover:bg-transparent data-disabled:active:bg-transparent"
          data-testid="web-preview-new-tab"
        >
          <Plus />
        </PanelAction>
      </Tooltip>
    </div>
  );
}
