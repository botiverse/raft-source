import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useChannelStore } from "../../../store/channelStore";
import { useMessageStore } from "../../../store/messageStore";
import { isScopeMarkedUnread } from "../../../store/markedUnreadStore";
import { useThreadStore } from "../../../store/threadStore";
import { sidebarBulkMoveUpdate } from "../../../store/sidebarSections";
import type { SidebarBulkMoveTarget } from "../../../store/sidebarSections";
import { summarizeParentThreadUnread } from "../../../utils/threadUnreadByParent";
import { sidebarCustomContainerId, SIDEBAR_CHANNELS_CONTAINER_ID, SIDEBAR_DMS_CONTAINER_ID, SIDEBAR_JOINT_CHANNELS_CONTAINER_ID, SIDEBAR_PINNED_CONTAINER_ID } from "../../../components/layout/sidebarDnd";
import { agentLoungeUnreadNow } from "../../../components/agent/agentLounge";
import { showToast } from "../../../components/toastBridge";
import { useFocusRestore } from "../../../hooks/useFocusRestore";
import { useShortcutLayer } from "../../shortcuts/useShortcutLayer";
import {
  addSidebarSelectionKey,
  isSidebarSelecting,
  orderedSidebarSelection,
  SIDEBAR_SELECTION_OFF,
  sidebarSelectionForServer,
  sidebarVisibleRowOrder,
  toggleSidebarSectionSelection,
} from "../selection/sidebarSelection";
import type { SidebarSelectionSection } from "../selection/sidebarSelection";
import { showSidebarBulkMoveToast } from "../selection/sidebarBulkMoveToast";
import { sidebarRowButton } from "../sidebarContextMenu";
import { sidebarSelectionEntry } from "../selection/sidebarSelectionEntries";
import type { SidebarSelectionEntry } from "../selection/sidebarSelectionEntries";
import type { SidebarData } from "./useSidebarData";
import type { SidebarViewState } from "./useSidebarViewState";
import type { SidebarItems } from "./useSidebarItems";
import type { SidebarProjection } from "./useSidebarProjection";

/** One choice of the bar's Move to menu. */
export interface SidebarSelectionMoveTarget {
  key: string;
  target: SidebarBulkMoveTarget;
  label: string;
  emoji: string | null;
  /** Every ticked row is in it already. */
  current: boolean;
}

/** The channels a confirmed bulk Leave will leave, and how many ticked rows it leaves alone. */
export interface SidebarSelectionLeaveConfirm {
  channels: Array<{ id: string; name: string }>;
  skipped: number;
}

const HOME_SECTION_KEYS = new Set(["system:joint", "system:channels", "system:dms"]);

/* oxlint-disable react-hooks/exhaustive-deps -- the dependency arrays are the single Sidebar component's
 * (#proj-frontend:#27). What the rule misses here are the useState setters and useRef objects of earlier
 * Sidebar hooks, which are stable across renders. */
/**
 * Multi-select mode (selection/sidebarSelection.ts) over what the sidebar
 * shows: the rows in order (a Shift-click's run, the arrow keys), each
 * section's rows (its box), the ticked rows as the bar's actions read them,
 * and the actions. Any action that completes ends the mode; so do Escape, ×
 * and a switch to another server. A move says what it did in a toast with
 * Undo (selection/sidebarBulkMoveToast.ts).
 */
export function useSidebarSelection(data: SidebarData, view: SidebarViewState, items: SidebarItems, projection: SidebarProjection) {
  const {
    formatMessage, serverId, customSections, sectionOrder, sectionPlacements, updateSidebarOrder, leaveChannel,
    sidebarScrollRef, sidebarSelection, setSidebarSelection, sidebarSelectionOrderRef,
  } = data;
  const {
    collapsed, collapsedCustomSections, setCollapsed, setCollapsedCustomSections, setSectionDialog,
    showChatRail, showSettingsRail, showComputersRail,
  } = view;
  const { pinnedRefs, agentDmChannelId, agentLoungeByAgentId } = items;
  const { sidebarDndDisplayItems, sidebarDndBaseProjection } = projection;
  // Only where the Chat sections are drawn: in Settings or Computers the rows and the bar
  // are not on screen, so nothing there is the mode's (it is back with the sections).
  const selecting = isSidebarSelecting(sidebarSelection) && showChatRail && !showSettingsRail && !showComputersRail;

  // The sections top to bottom, each with its rows and whether it is folded.
  const selectionSections = useMemo(() => sectionOrder.map((key): SidebarSelectionSection & { key: string } => {
    const [containerId, folded] = key === "system:pinned" ? [SIDEBAR_PINNED_CONTAINER_ID, collapsed.pinned]
      : key === "system:joint" ? [SIDEBAR_JOINT_CHANNELS_CONTAINER_ID, collapsed.jointChannels]
      : key === "system:channels" ? [SIDEBAR_CHANNELS_CONTAINER_ID, collapsed.channels]
      : key === "system:dms" ? [SIDEBAR_DMS_CONTAINER_ID, collapsed.agents]
      : [sidebarCustomContainerId(key), collapsedCustomSections[key] === true];
    return { key, rows: sidebarDndBaseProjection[containerId] ?? [], collapsed: folded };
  }), [collapsed, collapsedCustomSections, sectionOrder, sidebarDndBaseProjection]);
  const visibleOrder = useMemo(() => sidebarVisibleRowOrder(selectionSections), [selectionSections]);
  useEffect(() => {
    sidebarSelectionOrderRef.current = visibleOrder;
  }, [visibleOrder]);

  // Sections and placements are a server's own: another server starts with no selection.
  useEffect(() => {
    setSidebarSelection(SIDEBAR_SELECTION_OFF);
  }, [serverId]);

  // The ticked rows the sidebar lists, in its order. A ticked row that is gone (left elsewhere,
  // a DM closed, archived by someone else) is not among them: it drops out of the count and the actions.
  const selectedKeys = useMemo(
    () => orderedSidebarSelection(sidebarSelection.keys, selectionSections),
    [selectionSections, sidebarSelection.keys],
  );
  const selectedEntries = useMemo(() => {
    const context = { pinnedRefs, agentDmChannelId, agentLoungeByAgentId };
    return selectedKeys.flatMap((key): SidebarSelectionEntry[] => {
      const item = sidebarDndDisplayItems.get(key);
      return item ? [sidebarSelectionEntry(key, item, context)] : [];
    });
  }, [agentDmChannelId, agentLoungeByAgentId, pinnedRefs, selectedKeys, sidebarDndDisplayItems]);
  const selectedCount = selectedEntries.length;

  // Where each row is shown, as a sectionOrder key: what Move to checks and Pin / Unpin reads.
  const sectionKeyOfRow = useMemo(() => {
    const byRow = new Map<string, string>();
    for (const section of selectionSections) for (const row of section.rows) byRow.set(row, section.key);
    return byRow;
  }, [selectionSections]);
  const allShownIn = useCallback((matches: (sectionKey: string) => boolean) => (
    selectedCount > 0 && selectedEntries.every((entry) => {
      const sectionKey = sectionKeyOfRow.get(entry.key);
      return sectionKey !== undefined && matches(sectionKey);
    })
  ), [sectionKeyOfRow, selectedCount, selectedEntries]);
  const allPinned = allShownIn((sectionKey) => sectionKey === "system:pinned");

  // Focus goes back to the row the selection started from, when ending it left focus nowhere
  // (× or an action in the bar): a row focused by Escape keeps it.
  const startedFrom = selecting ? sidebarSelection.origin : null;
  const originRef = useRef<string | null>(null);
  const restoreFocus = useFocusRestore(() => [sidebarRowButton(sidebarScrollRef.current, originRef.current), sidebarScrollRef.current]);
  // Said to a screen reader once selecting was ended by hand (the live region below).
  const [endedByHand, setEndedByHand] = useState(false);
  const endSelection = useCallback(() => {
    originRef.current = startedFrom;
    setSidebarSelection(SIDEBAR_SELECTION_OFF);
    setEndedByHand(true);
    restoreFocus();
  }, [restoreFocus, startedFrom]);
  // Esc ends selecting once nothing over it takes the key: the app's menus and dialogs are layers of
  // their own (the innermost gets it), and the bar's own menus (Move to, More) close on it first.
  useShortcutLayer("selection", selecting, {
    onEscape: () => {
      if (sidebarScrollRef.current?.ownerDocument.querySelector("[role='menu']")) return false;
      endSelection();
    },
  });

  // Said to a screen reader once: how the mode works on entering, and that it ended.
  const announcement = selecting
    ? formatMessage({ id: "layout.sidebar.selection.entered" })
    : endedByHand ? formatMessage({ id: "layout.sidebar.selection.ended" }) : "";

  const toggleSectionSelection = useCallback((rows: readonly string[]) => {
    setSidebarSelection((previous) => toggleSidebarSectionSelection(sidebarSelectionForServer(previous, serverId), rows));
  }, [serverId]);

  // ↑ ↓ move focus row to row while selecting; with Shift the row landed on is ticked too.
  const handleSelectionKeyDown = useCallback((event: React.KeyboardEvent<HTMLElement>) => {
    if ((event.key !== "ArrowDown" && event.key !== "ArrowUp") || event.metaKey || event.ctrlKey || event.altKey) return;
    const target = event.target instanceof Element ? event.target.closest<HTMLElement>("[data-sidebar-drag-item]") : null;
    const from = target?.dataset.sidebarDragItem;
    if (!from) return;
    const order = sidebarSelectionOrderRef.current;
    const next = order[order.indexOf(from) + (event.key === "ArrowDown" ? 1 : -1)];
    if (order.indexOf(from) < 0 || next === undefined) return;
    event.preventDefault();
    sidebarRowButton(sidebarScrollRef.current, next)?.focus();
    if (event.shiftKey) setSidebarSelection((previous) => addSidebarSelectionKey(sidebarSelectionForServer(previous, serverId), next));
  }, [serverId]);

  const moveTargets = useMemo<SidebarSelectionMoveTarget[]>(() => [
    {
      key: "home",
      target: { kind: "home" },
      label: formatMessage({ id: "layout.sidebar.selection.defaultSection" }),
      emoji: null,
      current: allShownIn((sectionKey) => HOME_SECTION_KEYS.has(sectionKey)),
    },
    {
      key: "pinned",
      target: { kind: "pinned" },
      label: formatMessage({ id: "layout.sidebar.pinned" }),
      emoji: null,
      current: allPinned,
    },
    ...customSections
      .slice()
      .sort((a, b) => sectionOrder.indexOf(a.id) - sectionOrder.indexOf(b.id))
      .map((section): SidebarSelectionMoveTarget => ({
        key: section.id,
        target: { kind: "custom", sectionId: section.id },
        label: section.name,
        emoji: section.emoji,
        current: allShownIn((sectionKey) => sectionKey === section.id),
      })),
  ], [allPinned, allShownIn, customSections, formatMessage, sectionOrder]);

  // Move to: one write for the whole selection; the mode ends and the toast offers Undo.
  const moveSelectionTo = useCallback((target: SidebarBulkMoveTarget) => {
    if (!serverId || selectedEntries.length === 0) return;
    const result = sidebarBulkMoveUpdate({ pinned: pinnedRefs, sectionPlacements }, selectedEntries, target);
    endSelection();
    if (Object.keys(result.update).length > 0) void updateSidebarOrder(result.update);
    // A folded section the rows went into unfolds (for now: only a head's click writes the choice).
    if (result.moved.length > 0 && target.kind === "pinned") setCollapsed((previous) => (previous.pinned ? { ...previous, pinned: false } : previous));
    if (result.moved.length > 0 && target.kind === "custom") {
      const { sectionId } = target;
      setCollapsedCustomSections((previous) => (previous[sectionId] ? { ...previous, [sectionId]: false } : previous));
    }
    const section = target.kind === "custom" ? customSections.find((candidate) => candidate.id === target.sectionId) : undefined;
    showSidebarBulkMoveToast({
      result,
      sectionLabel: target.kind === "home" ? null
        : target.kind === "pinned" ? formatMessage({ id: "layout.sidebar.pinned" })
        : [section?.emoji, section?.name].filter(Boolean).join(" "),
      serverId,
      formatMessage,
    });
  }, [customSections, endSelection, formatMessage, pinnedRefs, sectionPlacements, selectedEntries, serverId, updateSidebarOrder]);
  // Pin; Unpin once every ticked row is pinned (a mix pins the rest). Both are moves, with their Undo.
  const togglePinSelection = useCallback(() => {
    moveSelectionTo(allPinned ? { kind: "home" } : { kind: "pinned" });
  }, [allPinned, moveSelectionTo]);
  // New section: the section dialog, which creates it with the ticked rows in it (useSidebarDnd
  // `createCustomSection`). The mode ends when it is created, not when the dialog is left.
  const createSectionWithSelection = useCallback(() => {
    if (selectedEntries.length === 0) return;
    setSectionDialog({ mode: "create", moveEntries: selectedEntries });
  }, [selectedEntries]);

  // Mark as read: every conversation a ticked row stands for that has something unread, as the
  // row menu's Mark as read does for one row.
  const markSelectionRead = useCallback(() => {
    const messages = useMessageStore.getState();
    const threads = useThreadStore.getState().followedThreads;
    const reload = () => {
      void useMessageStore.getState().loadUnreadCounts();
    };
    let count = 0;
    for (const entry of selectedEntries) {
      let unreadRow = false;
      for (const target of entry.readTargets) {
        // A Lounge's unread is its row's (the threads followed there), not its channel's own count.
        const lounge = target.lounge ? agentLoungeUnreadNow(target.lounge) : null;
        const unread = (lounge ? lounge.unread > 0 || lounge.mentioned : (messages.unreadCounts[target.id] ?? 0) > 0 || messages.mentionFlags[target.id] === true)
          || isScopeMarkedUnread(target.id)
          || (target.threads && summarizeParentThreadUnread(threads, target.id).count > 0);
        if (!unread) continue;
        unreadRow = true;
        void (target.threads ? messages.markConversationRead(target.id) : messages.markRead(target.id)).catch(reload);
      }
      if (unreadRow) count += 1;
    }
    endSelection();
    showToast({ title: formatMessage({ id: "layout.sidebar.selection.markedRead" }, { count }) });
  }, [endSelection, formatMessage, selectedEntries]);

  // Leave asks first, naming what it will leave and how many rows it leaves alone.
  // The channels it names are the server's it was asked on: on any other server there is no question open
  // (a switch behind the dialog closes it, and confirming can't leave another server's channels).
  const [leaveAsked, setLeaveAsked] = useState<{ serverId: typeof serverId; confirm: SidebarSelectionLeaveConfirm } | null>(null);
  const leaveConfirm = leaveAsked && leaveAsked.serverId === serverId ? leaveAsked.confirm : null;
  const leaveCount = useMemo(() => selectedEntries.filter((entry) => entry.leaveChannel).length, [selectedEntries]);
  const askLeaveSelection = useCallback(() => {
    const channels = selectedEntries.flatMap((entry) => (entry.leaveChannel ? [entry.leaveChannel] : []));
    if (channels.length === 0) return;
    setLeaveAsked({ serverId, confirm: { channels, skipped: selectedEntries.length - channels.length } });
  }, [selectedEntries, serverId]);
  const closeLeaveConfirm = useCallback(() => setLeaveAsked(null), []);
  const confirmLeaveSelection = useCallback(async () => {
    if (!leaveConfirm) return;
    const ids = leaveConfirm.channels.map((channel) => channel.id);
    await Promise.all(ids.map((id) => leaveChannel(id)));
    // The store's leave reports nothing: a channel still joined is one the server refused.
    const stillJoined = new Set(useChannelStore.getState().channels.filter((channel) => channel.joined === true).map((channel) => channel.id));
    const failed = ids.filter((id) => stillJoined.has(id)).length;
    endSelection();
    showToast({
      title: formatMessage({ id: "layout.sidebar.selection.left" }, { count: ids.length - failed, failed }),
      type: failed === ids.length ? "error" : undefined,
    });
  }, [endSelection, formatMessage, leaveChannel, leaveConfirm]);

  return {
    selecting, selectedKeys: sidebarSelection.keys, selectedCount, announcement, endSelection,
    toggleSectionSelection, handleSelectionKeyDown, moveTargets, moveSelectionTo, allPinned, togglePinSelection,
    createSectionWithSelection, markSelectionRead, leaveCount, askLeaveSelection, leaveConfirm, closeLeaveConfirm,
    confirmLeaveSelection,
  };
}

export type SidebarSelection = ReturnType<typeof useSidebarSelection>;
